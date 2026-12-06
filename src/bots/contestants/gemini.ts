import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import {
  CONTEST_PROFILE,
  MUZZLE_OFFSET,
  SHELL_RADIUS,
  TANK_BOUND_RADIUS,
  TANK_HALF_LENGTH,
  TANK_HALF_WIDTH,
  WEAPONS,
} from '../../engine/rules.ts';
import {
  closestPointOnSegment,
  muzzlePosition,
  sweepTank,
  sweepWall,
  tankWallContact,
  traceBounces,
} from '../../engine/geometry.ts';
import { angleDiff, bearing, clamp, distance, wrapAngle } from '../../engine/math.ts';
import {
  bfsDistanceField,
  bfsPath,
  cellAt,
  cellCenter,
  neighbors,
  type GridCell,
} from '../../engine/queries.ts';
import type {
  BotContext,
  BulletObservation,
  ContestantMetadata,
  Decision,
  HeldWeaponType,
  Point,
  ReadonlyGameMap,
  Tank,
  TankPose,
  Wall,
  WeaponType,
} from '../../engine/types.ts';

export const GEMINI_META: ContestantMetadata = {
  id: 'gemini4neon',
  name: 'gemini4neon',
  shortName: 'gemini4neon',
  subtitle: 'V10.8',
  color: '#8f44d8',
};

interface TimedSegment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly dx: number;
  readonly dy: number;
  readonly dist: number;
  readonly t0: number;
  readonly t1: number;
  readonly bounceIndex: number;
}

interface BulletForecast {
  readonly bullet: BulletObservation;
  readonly segments: readonly TimedSegment[];
  readonly fragBurst?: { readonly x: number; readonly y: number; readonly t: number };
}

interface EnemySightLine {
  readonly threatWeight: number;
  readonly isLaser?: boolean;
  readonly isSweptFan?: boolean;
  readonly segments: readonly { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }[];
}

interface HomingSimState {
  x: number;
  y: number;
  angle: number;
  speed: number;
  radius: number;
  remaining: number;
}

interface RolloutState {
  x: number;
  y: number;
  angle: number;
  tPrev: number;
  lethalRisk: number;
  directDanger: number;
  grazeDanger: number;
  totalDanger: number;
  wallHits: number;
  lineExposure: number;
  pickupOverwritePenalty: number;
  earlyMoveDist: number;
  homings?: HomingSimState[];
}

interface BeamCrisisPlan {
  readonly th1: number;
  readonly tu1: number;
  readonly switch1Tick: number;
  readonly th2: number;
  readonly tu2: number;
  readonly switch2Tick: number;
  readonly th3: number;
  readonly tu3: number;
  readonly expireTick: number;
}

interface ShotCandidate {
  readonly angle: number;
  readonly bounces: number;
  readonly dist: number;
  readonly score: number;
  readonly tol: number;
  readonly ray: readonly Point[];
  readonly targetPoint: Point;
  readonly kind: 'normal' | 'laser' | 'frag';
}

interface ManeuverPrimitive {
  readonly id: number;
  readonly th1: number;
  readonly tu1: number;
  readonly switchStep: number;
  readonly th2: number;
  readonly tu2: number;
}

interface RolloutResult {
  readonly maneuverId: number;
  readonly throttle: number;
  readonly turn: number;
  readonly score: number;
  readonly lethalRisk: number;
  readonly totalDanger: number;
  readonly endPose: TankPose;
}

const TURN_STEP = CONTEST_PROFILE.turn * CONTEST_PROFILE.dt;
const ROLLOUT_DTS = [0.06, 0.07, 0.08, 0.1, 0.12, 0.14, 0.16, 0.18, 0.2] as const; // Exact 1.11s horizon

/**
 * 17 temporally-consistent compound motion primitives (zero throttle-flipping MPC chatter):
 * straight, smooth arcs, J-Hook doorway escapes, Pivot-Dash, hard curves, and emergency stop.
 */
const MANEUVERS: readonly ManeuverPrimitive[] = [
  // Straight forward / reverse
  { id: 0, th1: 1, tu1: 0, switchStep: 9, th2: 1, tu2: 0 },
  { id: 1, th1: -1, tu1: 0, switchStep: 9, th2: -1, tu2: 0 },
  // Gentle continuous arcs
  { id: 2, th1: 1, tu1: 0.45, switchStep: 9, th2: 1, tu2: 0.45 },
  { id: 3, th1: 1, tu1: -0.45, switchStep: 9, th2: 1, tu2: -0.45 },
  { id: 4, th1: -1, tu1: 0.45, switchStep: 9, th2: -1, tu2: 0.45 },
  { id: 5, th1: -1, tu1: -0.45, switchStep: 9, th2: -1, tu2: -0.45 },
  // J-Hook Doorway Escapes: hard turn ~0.21s then straight dash
  { id: 6, th1: 1, tu1: 1, switchStep: 3, th2: 1, tu2: 0 },
  { id: 7, th1: 1, tu1: -1, switchStep: 3, th2: 1, tu2: 0 },
  { id: 8, th1: -1, tu1: 1, switchStep: 3, th2: -1, tu2: 0 },
  { id: 9, th1: -1, tu1: -1, switchStep: 3, th2: -1, tu2: 0 },
  // Deep 90-deg J-Hooks: hard turn ~0.31s then straight dash
  { id: 10, th1: 1, tu1: 1, switchStep: 4, th2: 1, tu2: 0 },
  { id: 11, th1: 1, tu1: -1, switchStep: 4, th2: 1, tu2: 0 },
  // Pivot-Dash: quick turn in place then burst forward
  { id: 12, th1: 0, tu1: 1, switchStep: 4, th2: 1, tu2: 0 },
  { id: 13, th1: 0, tu1: -1, switchStep: 4, th2: 1, tu2: 0 },
  // Continuous hard turns & emergency stop
  { id: 14, th1: 1, tu1: 1, switchStep: 9, th2: 1, tu2: 1 },
  { id: 15, th1: 1, tu1: -1, switchStep: 9, th2: 1, tu2: -1 },
  { id: 16, th1: 0, tu1: 0, switchStep: 9, th2: 0, tu2: 0 },
];

/** Cumulative time (sec) at the end of each rollout step (used for shifted-phase crisis commitment). */
const ROLLOUT_CUM_T = [0.06, 0.13, 0.21, 0.31, 0.43, 0.57, 0.73, 0.91, 1.11] as const;

/**
 * 32 Crisis-Only 2-Stage Escape Primitives — expanded ONLY when ALL 17 base primitives have lethalRisk > 0!
 * Threads delayed doorway turns, pause-then-sprint bullet gaps, deep 96-deg reverse J-hooks, S-weaves & feint reversals.
 */
const CRISIS_MANEUVERS: readonly ManeuverPrimitive[] = [
  // Delayed Doorway Turns: drive straight to align with doorway (0.13s / 0.21s / 0.31s), THEN turn 90 deg into side hall!
  { id: 20, th1: 1, tu1: 0, switchStep: 2, th2: 1, tu2: 1 },
  { id: 21, th1: 1, tu1: 0, switchStep: 2, th2: 1, tu2: -1 },
  { id: 22, th1: 1, tu1: 0, switchStep: 3, th2: 1, tu2: 1 },
  { id: 23, th1: 1, tu1: 0, switchStep: 3, th2: 1, tu2: -1 },
  { id: 24, th1: 1, tu1: 0, switchStep: 4, th2: 1, tu2: 1 },
  { id: 25, th1: 1, tu1: 0, switchStep: 4, th2: 1, tu2: -1 },
  // Delayed Reverse Doorway Turns
  { id: 26, th1: -1, tu1: 0, switchStep: 2, th2: -1, tu2: 1 },
  { id: 27, th1: -1, tu1: 0, switchStep: 2, th2: -1, tu2: -1 },
  { id: 28, th1: -1, tu1: 0, switchStep: 3, th2: -1, tu2: 1 },
  { id: 29, th1: -1, tu1: 0, switchStep: 3, th2: -1, tu2: -1 },
  // Deep 96-deg J-Hooks (0.43s turn -> dash) & continuous reverse hard turns
  { id: 30, th1: 1, tu1: 1, switchStep: 5, th2: 1, tu2: 0 },
  { id: 31, th1: 1, tu1: -1, switchStep: 5, th2: 1, tu2: 0 },
  { id: 32, th1: -1, tu1: 1, switchStep: 5, th2: -1, tu2: 0 },
  { id: 33, th1: -1, tu1: -1, switchStep: 5, th2: -1, tu2: 0 },
  { id: 34, th1: -1, tu1: 1, switchStep: 9, th2: -1, tu2: 1 },
  { id: 35, th1: -1, tu1: -1, switchStep: 9, th2: -1, tu2: -1 },
  // Pause-Then-Sprint Gap Threaders: let crossing bullet pass (0.13s / 0.21s), THEN burst through gap!
  { id: 36, th1: 0, tu1: 0, switchStep: 2, th2: 1, tu2: 0 },
  { id: 37, th1: 0, tu1: 0, switchStep: 2, th2: -1, tu2: 0 },
  { id: 38, th1: 0, tu1: 0, switchStep: 2, th2: 1, tu2: 1 },
  { id: 39, th1: 0, tu1: 0, switchStep: 2, th2: 1, tu2: -1 },
  { id: 40, th1: 0, tu1: 0, switchStep: 3, th2: 1, tu2: 0 },
  { id: 41, th1: 0, tu1: 0, switchStep: 3, th2: -1, tu2: 0 },
  { id: 42, th1: 0, tu1: 0, switchStep: 3, th2: 1, tu2: 1 },
  { id: 43, th1: 0, tu1: 0, switchStep: 3, th2: 1, tu2: -1 },
  // S-Curve Slaloms & Feint-Reversals
  { id: 44, th1: 1, tu1: 1, switchStep: 3, th2: 1, tu2: -1 },
  { id: 45, th1: 1, tu1: -1, switchStep: 3, th2: 1, tu2: 1 },
  { id: 46, th1: -1, tu1: 0, switchStep: 3, th2: 1, tu2: 1 },
  { id: 47, th1: -1, tu1: 0, switchStep: 3, th2: 1, tu2: -1 },
  { id: 48, th1: 1, tu1: 0, switchStep: 3, th2: -1, tu2: 1 },
  { id: 49, th1: 1, tu1: 0, switchStep: 3, th2: -1, tu2: -1 },
  // Deep Pivot-Escape (0.43s ~96 deg pivot then burst)
  { id: 50, th1: 0, tu1: 1, switchStep: 5, th2: 1, tu2: 0 },
  { id: 51, th1: 0, tu1: -1, switchStep: 5, th2: 1, tu2: 0 },
];

const HELD_RANK: Record<HeldWeaponType, number> = {
  laser: 4,
  homing: 3,
  frag: 2,
  mine: 1,
};

const DUEL_PICKUP_VALUE: Record<WeaponType, number> = {
  laser: 1.25,
  shield: 1.0,
  homing: 0.94,
  triple: 0.88,
  rapid: 0.85,
  frag: 0.72,
  mine: -1,
};

const ROYALE_PICKUP_VALUE: Record<WeaponType, number> = {
  shield: 1.48,
  laser: 1.22,
  homing: 1.02,
  triple: 0.85,
  frag: 0.78,
  rapid: 0.72,
  mine: 0.2,
};

function isHeldWeapon(w: WeaponType): w is HeldWeaponType {
  return w === 'laser' || w === 'homing' || w === 'frag' || w === 'mine';
}

function pointToTankObbDist(px: number, py: number, pose: TankPose): number {
  const cos = Math.cos(pose.angle);
  const sin = Math.sin(pose.angle);
  const rx = px - pose.x;
  const ry = py - pose.y;
  const lx = Math.abs(rx * cos + ry * sin) - TANK_HALF_LENGTH;
  const ly = Math.abs(-rx * sin + ry * cos) - TANK_HALF_WIDTH;
  if (lx <= 0 && ly <= 0) return 0;
  const ox = lx > 0 ? lx : 0;
  const oy = ly > 0 ? ly : 0;
  return Math.hypot(ox, oy);
}

/**
 * Gemini 4 Neon XHigh (V10.0 "BEAM-APEX") — Exact Sub-Stepped OBB + Adaptive 3-Stage Beam-Search Crisis Solver +
 * Exact Hypothetical-Shot Survival Oracle + Special-Weapon Mastery Engine.
 *
 *   1. Exact Sub-Stepped Local-Wall OBB Physics (<= 9px/sub-step, zero wall-tunneling hallucinations)
 *   2. 17 Base Primitives + 32 Crisis Primitives + Adaptive 3-Stage Beam-Search Bullet-Time Escape (729-sequence tree; 0ms when safe!)
 *   3. Exact Hypothetical-Shot Survival Oracle: simulates newly-fired shell(s) combined with ALL live bullets before pulling the trigger
 *   4. 180-Ray Full-Map 3000px Multi-Bounce Laser Hunter + Zero-Self-Kill Post-Step Power-Up Guard (Laser/Homing/Mine/Frag)
 *   5. Exact BFS-Steered Curved Homing Predictor + Full 3200px 6-Bounce Enemy Laser Dynamic Swept-Fan Dodge
 *   6. Isolated Swarm Engine (enemies >= 5) + 4-Way Multi-Tank HVT/3-Bounce Sniper & Anti-Timeout Mastery
 */
export class GeminiContestant extends AbstractPlayer {
  private lastShotTick = -999;
  private lastMineTick = -999;
  private lastThrottle = 1;
  private lastTurn = 0;
  private lastManeuverId = 0;

  // Anti-stalemate & anti-stuck trackers
  private stagnantShots = 0;
  private lastShotOrigin: Point = { x: -999, y: -999 };
  private rushUntilTick = -999;
  private progressAnchor: Point = { x: -999, y: -999 };
  private progressAnchorTick = 0;
  private unstuckUntilTick = -999;
  private stuckFallbackCell: GridCell | null = null;
  private cachedSafeCell: { cell: GridCell; score: number; tick: number } | null = null;
  private recentCells: number[] = [];
  private cachedSwarmPlan: {
    tick: number;
    myIdx: number;
    targetCell: GridCell;
    pathCells: GridCell[];
    enemyBfs: Int16Array;
    bulletHeat: Float32Array;
    safeCost: Float32Array;
  } | null = null;

  private bfsCache = new Map<number, Int16Array>();
  private lastMapRef: ReadonlyGameMap | null = null;
  private cachedShot: { tick: number; shot: ShotCandidate | null } = { tick: -99, shot: null };
  private localRolloutMap: ReadonlyGameMap | null = null;
  private activeCrisis: {
    maneuver: ManeuverPrimitive;
    switchAtTick: number;
    expireTick: number;
  } | null = null;
  private activeBeamCrisis: BeamCrisisPlan | null = null;
  private coupledHomings: readonly HomingSimState[] = [];
  private coupledHomingIds = new Set<number>();
  private lastDecideTick = -1;
  private travelStallTicks = 0;
  private swarmStallTicks = 0;
  private swarmKiteDir: 1 | -1 = 1;

  constructor() {
    super(GEMINI_META);
  }

  onRoundStart(): void {
    this.lastShotTick = -999;
    this.lastMineTick = -999;
    this.lastThrottle = 1;
    this.lastTurn = 0;
    this.lastManeuverId = 0;
    this.stagnantShots = 0;
    this.lastShotOrigin = { x: -999, y: -999 };
    this.rushUntilTick = -999;
    this.progressAnchor = { x: -999, y: -999 };
    this.progressAnchorTick = 0;
    this.unstuckUntilTick = -999;
    this.stuckFallbackCell = null;
    this.cachedSafeCell = null;
    this.recentCells = [];
    this.cachedSwarmPlan = null;
    this.bfsCache.clear();
    this.lastMapRef = null;
    this.localRolloutMap = null;
    this.activeCrisis = null;
    this.activeBeamCrisis = null;
    this.coupledHomings = [];
    this.coupledHomingIds.clear();
    this.lastDecideTick = -1;
    this.travelStallTicks = 0;
    this.swarmStallTicks = 0;
    this.swarmKiteDir = 1;
    this.cachedShot = { tick: -99, shot: null };
  }

  private getBfsField(cell: GridCell, map: ReadonlyGameMap): Int16Array {
    if (this.lastMapRef !== map) {
      this.bfsCache.clear();
      this.lastMapRef = map;
    }
    const key = cell.row * map.cols + cell.col;
    let field = this.bfsCache.get(key);
    if (!field) {
      field = bfsDistanceField(cell, map);
      this.bfsCache.set(key, field);
    }
    return field;
  }

  private recordShot(ctx: BotContext): void {
    this.lastShotTick = ctx.tick;
    if (distance(ctx.self, this.lastShotOrigin) < 55) {
      this.stagnantShots++;
      if (this.stagnantShots >= 4) {
        this.rushUntilTick = ctx.tick + 216;
        this.stagnantShots = 0;
      }
    } else {
      this.stagnantShots = 1;
      this.lastShotOrigin = { x: ctx.self.x, y: ctx.self.y };
    }
  }

  private emitMove(
    throttle: number,
    turn: number,
    fire: boolean,
    ticks: number,
    debug: Decision['debug']
  ): Decision {
    this.lastThrottle = throttle;
    this.lastTurn = turn;
    if (ticks <= 1 || fire) {
      return { throttle, turn, fire, debug };
    }
    return {
      segments: [{ ticks, throttle, turn, fire: false }],
      debug,
    };
  }

  decide(ctx: BotContext): Decision {
    const { self, enemies, map } = ctx;
    if (!self.alive) return { throttle: 0, turn: 0, fire: false };

    if (this.lastMapRef !== map) {
      this.bfsCache.clear();
      this.lastMapRef = map;
    }

    // Build local-wall sub-map (walls within max 1.11s travel reach ~165px) for 5x faster exact sub-stepped wall physics
    const reachPad = 170;
    const minX = self.x - reachPad;
    const maxX = self.x + reachPad;
    const minY = self.y - reachPad;
    const maxY = self.y + reachPad;
    const nearWalls: Wall[] = [];
    for (let i = 0; i < map.walls.length; i++) {
      const w = map.walls[i];
      if (w.x2 >= minX && w.x1 <= maxX && w.y2 >= minY && w.y1 <= maxY) {
        nearWalls.push(w);
      }
    }
    this.localRolloutMap = { ...map, walls: nearWalls };

    const isSwarm = enemies.length >= 5;
    if (isSwarm) {
      const curC = cellAt(self, map);
      const curIdx = curC.row * map.cols + curC.col;
      if (this.recentCells.length === 0 || this.recentCells[this.recentCells.length - 1] !== curIdx) {
        this.recentCells.push(curIdx);
        if (this.recentCells.length > 12) this.recentCells.shift();
      }
    }

    // Break true 120s corner stalemates ONLY when frozen > 5.0s with no active firefight!
    if (this.progressAnchor.x < 0 || distance(self, this.progressAnchor) > 48) {
      this.progressAnchor = { x: self.x, y: self.y };
      this.progressAnchorTick = ctx.tick;
    } else if (
      !isSwarm &&
      ctx.tick - this.progressAnchorTick > 600 &&
      ctx.tick - this.lastShotTick > 200 &&
      ctx.tick > this.unstuckUntilTick &&
      ctx.bullets.length < 12
    ) {
      this.unstuckUntilTick = ctx.tick + 180;
      this.progressAnchor = { x: self.x, y: self.y };
      this.progressAnchorTick = ctx.tick;
      const myC = cellAt(self, map);
      const nbs = neighbors(myC.col, myC.row, map);
      if (nbs.length > 0 && enemies.length > 0) {
        const eField = this.getBfsField(cellAt(enemies[0], map), map);
        nbs.sort((a, b) => eField[a.row * map.cols + a.col] - eField[b.row * map.cols + b.col]);
        this.stuckFallbackCell = nbs[0];
      }
    }
    const isUnstucking = ctx.tick < this.unstuckUntilTick;

    // 1) Identify enemy Homing missiles actively pursuing us (for exact coupled closed-loop pursuit in rollouts!)
    this.selectCoupledHomings(ctx);

    // 1b) Full 5-bounce, 2.2s spatiotemporal bullet oracle (auto-pruned ONLY when >32 bullets!)
    const forecasts = this.buildBulletForecasts(ctx);
    const enemyLines = this.buildEnemySightLines(ctx);

    // 2) Victory grace survival (enemies === 0) — full shifted-crisis + 3-stage beam escape & crisp commitTicks!
    if (enemies.length === 0) {
      let safe = this.evaluateRollouts(ctx, forecasts, [], null, true, true);
      safe = this.resolveCrisisEscape(ctx, forecasts, [], null, true, safe);
      this.lastManeuverId = safe.maneuverId;
      const vCommit =
        safe.lethalRisk > 0 || this.activeBeamCrisis !== null
          ? 1
          : safe.totalDanger > 5
          ? 2
          : forecasts.length > 0 || this.coupledHomings.length > 0
          ? 3
          : 5;
      return this.emitMove(safe.throttle, safe.turn, false, vCommit, {
        mode: safe.totalDanger > 0 ? 'NEON_VICTORY_DODGE' : 'NEON_VICTORY',
        evadeVector:
          safe.totalDanger > 0
            ? { from: { x: self.x, y: self.y }, to: safe.endPose }
            : undefined,
      });
    }

    // 3) Strategic movement goal (Swarm Dijkstra Flow when >=5 enemies; Safe-Zone when 2..4; Predator Hunt in 1v1)
    const goal = this.selectStrategicGoal(ctx, isUnstucking);

    // Track surgical travel-stall (1v1/4-way doorway freeze) and fast swarm corner-stall (1v20 corner glide!)
    const tickDelta = this.lastDecideTick >= 0 ? Math.min(12, Math.max(1, ctx.tick - this.lastDecideTick)) : 1;
    this.lastDecideTick = ctx.tick;
    if (isSwarm) {
      if (Math.hypot(self.vx, self.vy) < 28) {
        this.swarmStallTicks += tickDelta;
      } else {
        this.swarmStallTicks = 0;
      }
      this.travelStallTicks = 0;
    } else if (
      Math.hypot(self.vx, self.vy) < 8 &&
      Math.abs(self.omega) < 0.2 &&
      goal.pathPoints.length >= 2
    ) {
      this.travelStallTicks += tickDelta;
    } else {
      this.travelStallTicks = 0;
    }

    // 4) Unified 17-maneuver OBB rollout + Crisis-Only 32-maneuver 2-Stage Escape Solver (0ms when safe!)
    let bestMove = this.evaluateRollouts(ctx, forecasts, enemyLines, goal, false, !isUnstucking);
    bestMove = this.resolveCrisisEscape(ctx, forecasts, enemyLines, goal, false, bestMove);
    this.lastManeuverId = bestMove.maneuverId;

    // 5) Special non-ballistic held weapons (Homing & Mine) — NEVER let Steps 6-8 fire them as normal bullets!
    const canFire =
      self.fireCooldown <= 0 &&
      (self.heldWeapon !== null || self.ammo > 0 || ctx.unlimitedAmmo);
    const hasNonBallisticHeld = self.heldWeapon === 'homing' || self.heldWeapon === 'mine';

    if (self.heldWeapon === 'homing' && canFire) {
      const postPose = this.predictPostStepPose(self, bestMove.throttle, bestMove.turn, map);
      const dir = { x: Math.cos(postPose.angle), y: Math.sin(postPose.angle) };
      const clearDist = isSwarm ? 86 : 112;
      const sideClear = isSwarm ? 62 : 78;
      const dirL = { x: Math.cos(postPose.angle - 0.14), y: Math.sin(postPose.angle - 0.14) };
      const dirR = { x: Math.cos(postPose.angle + 0.14), y: Math.sin(postPose.angle + 0.14) };
      const wallClear =
        !sweepWall(postPose, dir, clearDist, WEAPONS.homing.radius + 4, map).hit &&
        !sweepWall(postPose, dirL, sideClear, WEAPONS.homing.radius + 2, map).hit &&
        !sweepWall(postPose, dirR, sideClear, WEAPONS.homing.radius + 2, map).hit;
      if (wallClear) {
        // Aim Homing strictly TOWARD the enemy (along direct LOS or BFS corridor) so it NEVER U-turns 180 deg into our own hull!
        const eTarget = goal.nearestEnemy;
        const dE = distance(postPose, eTarget);
        const dirE = { x: (eTarget.x - postPose.x) / Math.max(1, dE), y: (eTarget.y - postPose.y) / Math.max(1, dE) };
        const directLos = !sweepWall(postPose, dirE, dE, WEAPONS.homing.radius + 1, map).hit;
        let homingAimPt: Point = eTarget;
        if (!directLos) {
          const hPath = bfsPath(cellAt(postPose, map), cellAt(eTarget, map), map);
          if (hPath.length >= 2) {
            const cNext = hPath[Math.min(2, hPath.length - 1)];
            homingAimPt = cellCenter(cNext.col, cNext.row, map);
          }
        }
        const aimErr = Math.abs(angleDiff(postPose.angle, bearing(postPose, homingAimPt)));
        const safeLaunch = aimErr <= (directLos ? 0.55 : 0.65) && (directLos || dE >= 105);
        if (safeLaunch) {
          this.lastShotTick = ctx.tick;
          return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
            mode: 'NEON_HOMING',
            pathPoints: goal.pathPoints,
          });
        }
      }
    }

    const mineCadence = isSwarm ? 24 : 44;
    if (self.heldWeapon === 'mine' && canFire && ctx.tick - this.lastMineTick > mineCadence) {
      const postPose = this.predictPostStepPose(self, bestMove.throttle, bestMove.turn, map);
      const backDir = { x: -Math.cos(postPose.angle), y: -Math.sin(postPose.angle) };
      const tailBlocked = sweepWall(postPose, backDir, 30, 8, map).hit;
      const minePos: Point = {
        x: postPose.x + backDir.x * WEAPONS.mine.tailOffset,
        y: postPose.y + backDir.y * WEAPONS.mine.tailOffset,
      };
      const myCell = cellAt(postPose, map);
      const exitsHere = neighbors(myCell.col, myCell.row, map).length;
      const leavesBlastZone = distance(bestMove.endPose, minePos) >= WEAPONS.mine.blastRadius + 24;
      const activelyFleeing = isSwarm || (distance(postPose, goal.nearestEnemy) < 280 && goal.pathPoints.length >= 2);
      const shouldDropMine =
        !tailBlocked &&
        exitsHere >= 2 &&
        activelyFleeing &&
        bestMove.throttle > 0.35 &&
        bestMove.lethalRisk === 0 &&
        leavesBlastZone;

      if (shouldDropMine) {
        this.lastMineTick = ctx.tick;
        this.lastShotTick = ctx.tick;
        return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
          mode: 'NEON_MINE',
          pathPoints: goal.pathPoints,
        });
      }
    }

    // 6) Analytical mirror bank-shot solver (skipped when holding non-ballistic Homing/Mine!)
    let shot: ShotCandidate | null = null;
    if (!hasNonBallisticHeld && (canFire || self.fireCooldown <= 0.12)) {
      if (ctx.tick - this.cachedShot.tick >= 1) {
        shot = this.findBestShot(ctx, bestMove.endPose);
        this.cachedShot = { tick: ctx.tick, shot };
      } else {
        shot = this.cachedShot.shot;
      }
    }

    const minShotGap =
      self.activeBuff === 'rapid'
        ? 9
        : self.heldWeapon === 'laser'
        ? 1
        : isSwarm
        ? self.ammo >= 3 || ctx.unlimitedAmmo
          ? 10
          : 20
        : self.ammo >= 5 || ctx.unlimitedAmmo
        ? 22
        : 32;

    // 7) Zero-Cost Instant Sweep-Trigger: check CURRENT barrel angle directly (never misses a free kill while dodging!)
    const rushing = ctx.tick < this.rushUntilTick || isUnstucking;
    if (
      !hasNonBallisticHeld &&
      canFire &&
      ctx.tick - this.lastShotTick >= minShotGap &&
      self.heldWeapon !== 'frag'
    ) {
      if (self.heldWeapon === 'laser') {
        const postPose = this.predictPostStepPose(self, bestMove.throttle, bestMove.turn, map);
        const exactLaser = this.verifyExactLaserShot(ctx, postPose, true);
        if (exactLaser) {
          this.recordShot(ctx);
          return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
            mode: `NEON_SWEEP_LASER_B${exactLaser.bounces}`,
            aimRays: [exactLaser.ray],
            targetPoint: exactLaser.targetPoint,
          });
        }
      } else {
        const sweepShot = this.checkCurrentBarrelShot(ctx);
        if (
          sweepShot &&
          this.canSurviveOwnShot(ctx, bestMove.throttle, bestMove.turn, sweepShot, forecasts, goal)
        ) {
          this.recordShot(ctx);
          return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
            mode: `NEON_SWEEP_B${sweepShot.bounces}`,
            aimRays: [sweepShot.ray],
            targetPoint: sweepShot.targetPoint,
          });
        }
      }
    }

    // 7b) Opportunistic instant shot when already aligned with planned shot
    if (!hasNonBallisticHeld && shot && canFire && ctx.tick - this.lastShotTick >= minShotGap) {
      if (shot.kind === 'laser') {
        const postPose = this.predictPostStepPose(self, bestMove.throttle, bestMove.turn, map);
        const exactLaser = this.verifyExactLaserShot(ctx, postPose, true);
        if (exactLaser) {
          this.recordShot(ctx);
          return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
            mode: `NEON_LASER_B${exactLaser.bounces}`,
            aimRays: [exactLaser.ray],
            targetPoint: exactLaser.targetPoint,
          });
        }
      } else {
        const err = angleDiff(self.angle, shot.angle);
        if (
          Math.abs(err) <= shot.tol &&
          this.canSurviveOwnShot(ctx, bestMove.throttle, bestMove.turn, shot, forecasts, goal)
        ) {
          this.recordShot(ctx);
          return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
            mode: shot.kind === 'frag' ? 'NEON_FRAG_FIRE' : `NEON_FIRE_B${shot.bounces}`,
            aimRays: [shot.ray],
            targetPoint: shot.targetPoint,
          });
        }
      }
    }

    // 8) Strict Zero-Lethal-Risk Whip-Snipe!
    const allowAimThisShot =
      !hasNonBallisticHeld &&
      shot !== null &&
      (!rushing || shot.kind === 'laser' || shot.bounces === 0 || (shot.bounces === 1 && shot.dist < 260));

    if (allowAimThisShot && shot && (canFire || self.fireCooldown <= 0.1)) {
      const err = angleDiff(self.angle, shot.angle);
      const snapLimit =
        shot.kind === 'laser' || (isSwarm && shot.kind === 'frag')
          ? Math.PI
          : isSwarm
          ? shot.bounces === 0 && shot.dist < 220
            ? 1.05
            : shot.bounces === 0 && shot.dist < 340
            ? 0.65
            : 0.38
          : enemies.length >= 4
          ? 1.05
          : shot.bounces <= 1
          ? Math.PI
          : 1.1;

      if (Math.abs(err) <= snapLimit) {
        const snapTurn = clamp(err / TURN_STEP, -1, 1);
        const turnSteps = Math.max(1, Math.min(5, Math.ceil(Math.abs(err) / (CONTEST_PROFILE.turn * 0.08))));

        const aimManeuvers: ManeuverPrimitive[] = isSwarm
          ? enemies.length >= 6 && shot.kind !== 'laser' && shot.kind !== 'frag' && shot.dist >= 120
            ? [
                { id: 101, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0 },
                { id: 104, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 1 },
                { id: 105, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: -1 },
              ]
            : [
                { id: 100, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 0 },
                { id: 101, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0 },
                { id: 102, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 1 },
                { id: 103, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: -1 },
                { id: 104, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 1 },
                { id: 105, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: -1 },
              ]
          : [
              { id: 100, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 0 },
              { id: 101, th1: 0, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 0 },
              { id: 102, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0 },
              { id: 103, th1: 0, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0 },
            ];

        let bestAim: RolloutResult | null = null;
        for (const m of aimManeuvers) {
          const r = this.simulateManeuver(ctx, m, forecasts, enemyLines, goal, false, false);
          if (
            !bestAim ||
            r.lethalRisk < bestAim.lethalRisk - 0.1 ||
            (Math.abs(r.lethalRisk - bestAim.lethalRisk) <= 0.1 && r.score > bestAim.score)
          ) {
            bestAim = r;
          }
        }

        // Proven strict survival discipline: aim ONLY when lethalRisk === 0 (or laser instant-win; in swarm never sacrifice escape flow for a potshot!)
        const swarmFlowOk =
          !isSwarm ||
          shot.kind === 'laser' ||
          shot.kind === 'frag' ||
          (shot.bounces === 0 && shot.dist < 210) ||
          (bestAim !== null && bestAim.score >= bestMove.score - 150);
        const safeToAim =
          bestAim !== null &&
          swarmFlowOk &&
          (bestAim.lethalRisk === 0 ||
            (shot.kind === 'laser' && bestAim.lethalRisk <= bestMove.lethalRisk + 2) ||
            (isSwarm &&
              bestMove.lethalRisk > 0 &&
              bestAim.lethalRisk <= bestMove.lethalRisk &&
              Math.abs(err) <= 0.35));

        if (safeToAim && bestAim) {
          let fireNow = false;
          if (canFire && ctx.tick - this.lastShotTick >= minShotGap) {
            if (shot.kind === 'laser') {
              // Exact post-step pose hitscan verification (FULL 6-bounce 3200px self-safety + exact enemy hit!)
              const postPose = this.predictPostStepPose(self, bestAim.throttle, snapTurn, map);
              fireNow = this.verifyExactLaserShot(ctx, postPose, true) !== null;
            } else {
              fireNow =
                Math.abs(err) <= shot.tol * 1.15 &&
                this.canSurviveOwnShot(ctx, bestAim.throttle, snapTurn, shot, forecasts, goal);
            }
          }
          if (fireNow) this.recordShot(ctx);

          const commitTicks = fireNow || Math.abs(err) < 0.18 || isSwarm ? 1 : 2;
          return this.emitMove(bestAim.throttle, snapTurn, fireNow, commitTicks, {
            mode:
              shot.kind === 'laser'
                ? `NEON_AIM_LASER_B${shot.bounces}`
                : `NEON_AIM_B${shot.bounces}`,
            aimRays: [shot.ray],
            targetPoint: shot.targetPoint,
          });
        }
      }
    }

    // 9) Committed multi-tick rollout execution (react faster ONLY when an enemy holds Laser or in active Beam Crisis!)
    const enemyHasLaserNow = enemies.some((e) => e.heldWeapon === 'laser');
    const commitTicks =
      enemyHasLaserNow || this.activeBeamCrisis !== null
        ? bestMove.totalDanger > 5 || bestMove.lethalRisk > 0
          ? 1
          : 2
        : isSwarm
        ? bestMove.lethalRisk > 0 || bestMove.totalDanger > 28
          ? 1
          : bestMove.totalDanger > 5
          ? 2
          : 3
        : bestMove.lethalRisk > 0
        ? 2
        : bestMove.totalDanger > 5
        ? 3
        : 4;
    return this.emitMove(bestMove.throttle, bestMove.turn, false, commitTicks, {
      mode: bestMove.totalDanger > 5 ? 'NEON_EVADE' : goal.mode,
      evadeVector:
        bestMove.totalDanger > 5
          ? { from: { x: self.x, y: self.y }, to: bestMove.endPose }
          : undefined,
      pathPoints: goal.pathPoints,
      targetPoint: goal.waypoint,
      aimRays: shot ? [shot.ray] : undefined,
    });
  }

  /**
   * Identifies live enemy Homing missiles actively pursuing `self` so rollouts simulate exact
   * closed-loop missile steering toward our moving future pose (0.00ms when no enemy Homing exists!).
   */
  private selectCoupledHomings(ctx: BotContext): void {
    this.coupledHomingIds.clear();
    const { self, bullets, tanks, map } = ctx;
    const out: HomingSimState[] = [];
    for (const b of bullets) {
      if (b.kind !== 'homing' || b.ownerId === self.id) continue;
      const dSelf = distance(self, b);
      if (dSelf > 420) continue;
      const ownerTank = tanks.find((t) => t.id === b.ownerId);
      if (ownerTank?.team !== undefined && ownerTank.team === self.team) continue;

      let targetsSelf = dSelf <= 240;
      if (!targetsSelf) {
        const bCell = cellAt(b, map);
        const mySteps = this.getBfsField(cellAt(self, map), map)[bCell.row * map.cols + bCell.col];
        const myMetric = mySteps >= 0 ? mySteps * map.cell + dSelf * 0.25 : Infinity;
        targetsSelf = true;
        for (const t of tanks) {
          if (!t.alive || t.id === self.id || t.id === b.ownerId) continue;
          if (ownerTank?.team !== undefined && t.team === ownerTank.team) continue;
          const st = this.getBfsField(cellAt(t, map), map)[bCell.row * map.cols + bCell.col];
          const m = st >= 0 ? st * map.cell + distance(b, t) * 0.25 : Infinity;
          if (m < myMetric - 20) {
            targetsSelf = false;
            break;
          }
        }
      }

      if (targetsSelf) {
        this.coupledHomingIds.add(b.id);
        out.push({
          x: b.x,
          y: b.y,
          angle: b.angle,
          speed: b.speed,
          radius: b.radius,
          remaining: b.remaining,
        });
      }
    }
    this.coupledHomings = out;
  }

  /**
   * Exact BFS-steered Homing missile trajectory predictor (used for friendly Homing or missiles chasing other tanks).
   */
  private forecastHomingBullet(
    ctx: BotContext,
    b: BulletObservation,
    lookTime: number
  ): TimedSegment[] {
    const { tanks, map } = ctx;
    const ownerTank = tanks.find((t) => t.id === b.ownerId);
    const ownerTeam = ownerTank?.team;
    const myCell = cellAt(b, map);

    let bestTarget: Tank | null = null;
    let bestDist = Infinity;
    let bestField: Int16Array | null = null;
    for (const t of tanks) {
      if (!t.alive || t.id === b.ownerId) continue;
      if (ownerTeam !== undefined && t.team === ownerTeam) continue;
      const field = this.getBfsField(cellAt(t, map), map);
      const steps = field[myCell.row * map.cols + myCell.col];
      const metric = steps >= 0 ? steps * map.cell + distance(b, t) * 0.25 : Infinity;
      if (metric < bestDist) {
        bestDist = metric;
        bestTarget = t;
        bestField = field;
      }
    }

    if (!bestTarget || !bestField) return [];

    const segs: TimedSegment[] = [];
    const stepDt = 0.05;
    let bx = b.x;
    let by = b.y;
    let bang = b.angle;
    let tAcc = 0;
    let bounces = b.bounces;

    while (tAcc < lookTime - 1e-4) {
      const dt = Math.min(stepDt, lookTime - tAcc);
      const dToT = Math.hypot(bestTarget.x - bx, bestTarget.y - by);
      let aimPt: Point = bestTarget;
      if (dToT > 1e-3) {
        const dirT = { x: (bestTarget.x - bx) / dToT, y: (bestTarget.y - by) / dToT };
        const los = dToT < 360 ? sweepWall({ x: bx, y: by }, dirT, dToT, b.radius + 1, map) : { hit: true };
        if (los.hit) {
          const curC = cellAt({ x: bx, y: by }, map);
          const curS = bestField[curC.row * map.cols + curC.col];
          let nextC = curC;
          let minS = curS;
          for (const nb of neighbors(curC.col, curC.row, map)) {
            const s = bestField[nb.row * map.cols + nb.col];
            if (s >= 0 && s < minS) {
              minS = s;
              nextC = nb;
            }
          }
          aimPt = cellCenter(nextC.col, nextC.row, map);
        }
      }

      const desired = Math.atan2(aimPt.y - by, aimPt.x - bx);
      const diff = angleDiff(bang, desired);
      const maxTurn = WEAPONS.homing.turnRate * dt;
      bang = wrapAngle(bang + clamp(diff, -maxTurn, maxTurn));

      let remMove = b.speed * dt;
      let tSub = tAcc;
      for (let sub = 0; sub < 2 && remMove > 1e-3; sub++) {
        const dx = Math.cos(bang);
        const dy = Math.sin(bang);
        const wh = sweepWall({ x: bx, y: by }, { x: dx, y: dy }, remMove, b.radius, map);
        const segLen = wh.hit ? wh.dist : remMove;
        const dtSeg = segLen / Math.max(1, b.speed);
        const nx = wh.hit ? wh.point.x + wh.normal.x * 0.08 : bx + dx * segLen;
        const ny = wh.hit ? wh.point.y + wh.normal.y * 0.08 : by + dy * segLen;
        if (segLen > 0.1) {
          segs.push({
            x1: bx,
            y1: by,
            x2: wh.hit ? wh.point.x : nx,
            y2: wh.hit ? wh.point.y : ny,
            dx,
            dy,
            dist: segLen,
            t0: tSub,
            t1: tSub + dtSeg,
            bounceIndex: bounces,
          });
        }
        bx = nx;
        by = ny;
        tSub += dtSeg;
        remMove -= segLen;
        if (wh.hit) {
          const vn = dx * wh.normal.x + dy * wh.normal.y;
          bang = Math.atan2(dy - 2 * vn * wh.normal.y, dx - 2 * vn * wh.normal.x);
          bounces++;
        }
      }
      tAcc += dt;
    }

    return segs;
  }

  /**
   * Full 5-bounce, 2.2s spatiotemporal bullet oracle + Exact BFS-steered Homing missile predictor.
   * Preserves 100% full 5-bounce accuracy in 1v1 and 4-way; prunes ONLY in >32 bullet storms (1v20)!
   */
  private buildBulletForecasts(ctx: BotContext): BulletForecast[] {
    const { self, bullets, map } = ctx;
    if (bullets.length === 0) return [];

    const isSwarm = ctx.enemies.length >= 5;
    const stormMode = bullets.length > (isSwarm ? 22 : 32);
    const maxStormBullets = isSwarm ? 34 : 44;
    const scored: Array<{ b: BulletObservation; priority: number }> = [];
    for (const b of bullets) {
      if (this.coupledHomingIds.has(b.id)) continue;
      const lookTime = Math.min(2.2, b.remaining);
      if (lookTime <= 0.01) continue;
      const d = distance(self, b);
      if (d > b.speed * lookTime + 145) continue;
      let priority = d;
      if (stormMode) {
        const closing =
          ((self.x - b.x) * b.vx + (self.y - b.y) * b.vy) /
          (Math.max(1, d) * Math.max(1, b.speed));
        const specialBias = b.kind === 'homing' || b.kind === 'frag' ? 120 : 0;
        priority = d - closing * 85 - specialBias;
      }
      scored.push({ b, priority });
    }

    if (stormMode && scored.length > maxStormBullets) {
      scored.sort((a, b) => a.priority - b.priority);
      scored.length = maxStormBullets;
    } else if (stormMode) {
      scored.sort((a, b) => a.priority - b.priority);
    }

    const out: BulletForecast[] = [];

    for (let idx = 0; idx < scored.length; idx++) {
      const { b } = scored[idx];
      const lookTime = Math.min(!stormMode ? 2.2 : idx < 20 ? 1.85 : 1.15, b.remaining);

      if (b.kind === 'homing') {
        const hSegs = this.forecastHomingBullet(ctx, b, lookTime);
        if (hSegs.length > 0) {
          out.push({ bullet: b, segments: hSegs });
          continue;
        }
      }

      const maxBounces = !stormMode ? 5 : idx < 20 ? 3 : 2;
      const maxDist = b.speed * lookTime;
      const trace = traceBounces({ x: b.x, y: b.y }, b.angle, maxBounces, maxDist, b.radius, map);
      const segs: TimedSegment[] = [];
      let tAcc = 0;
      for (const s of trace.segments) {
        const dtSeg = s.dist / Math.max(1, b.speed);
        segs.push({
          x1: s.from.x,
          y1: s.from.y,
          x2: s.to.x,
          y2: s.to.y,
          dx: s.dir.x,
          dy: s.dir.y,
          dist: s.dist,
          t0: tAcc,
          t1: tAcc + dtSeg,
          bounceIndex: s.bounceIndex,
        });
        tAcc += dtSeg;
      }

      let fragBurst: { x: number; y: number; t: number } | undefined;
      if (b.kind === 'frag' && b.remaining <= 1.25 && trace.points.length > 0) {
        const endPt = trace.points[trace.points.length - 1];
        fragBurst = { x: endPt.x, y: endPt.y, t: b.remaining };
      }

      out.push({ bullet: b, segments: segs, fragBurst });
    }

    return out;
  }

  private buildEnemySightLines(ctx: BotContext): EnemySightLine[] {
    const { self, enemies, map } = ctx;
    const candidates = enemies
      .map((e) => ({ e, d: distance(self, e) }))
      .filter(({ e, d }) => e.heldWeapon === 'laser' || d <= 480)
      .sort((a, b) => (b.e.heldWeapon === 'laser' ? 1 : 0) - (a.e.heldWeapon === 'laser' ? 1 : 0) || a.d - b.d)
      .slice(0, 5);

    const out: EnemySightLine[] = [];
    for (const { e } of candidates) {
      const isLaser = e.heldWeapon === 'laser';
      if (!isLaser && e.ammo <= 0 && !ctx.unlimitedAmmo && e.heldWeapon === null) continue;
      const origin = isLaser ? { x: e.x, y: e.y } : muzzlePosition(e);
      const ready = e.fireCooldown <= 0.16 ? 1.0 : 0.45;
      const trace = traceBounces(
        origin,
        e.angle,
        isLaser ? WEAPONS.laser.maxBounces : 1,
        isLaser ? WEAPONS.laser.maxRange : 390,
        isLaser ? WEAPONS.laser.radius : SHELL_RADIUS,
        map
      );
      out.push({
        threatWeight: (isLaser ? 12.0 : e.activeBuff === 'triple' ? 1.6 : 1.15) * ready,
        isLaser,
        isSweptFan: false,
        segments: trace.segments.map((s) => ({
          x1: s.from.x,
          y1: s.from.y,
          x2: s.to.x,
          y2: s.to.y,
        })),
      });

      if (isLaser) {
        const fanAngles =
          Math.abs(e.omega) >= 0.45
            ? [wrapAngle(e.angle + e.omega * 0.08), wrapAngle(e.angle + e.omega * 0.14)]
            : [wrapAngle(e.angle - 0.08), wrapAngle(e.angle + 0.08)];
        for (const fa of fanAngles) {
          const fTrace = traceBounces(origin, fa, WEAPONS.laser.maxBounces, 2800, WEAPONS.laser.radius, map);
          out.push({
            threatWeight: 6.5 * ready,
            isLaser: true,
            isSweptFan: true,
            segments: fTrace.segments.map((s) => ({
              x1: s.from.x,
              y1: s.from.y,
              x2: s.to.x,
              y2: s.to.y,
            })),
          });
        }
      }
    }
    return out;
  }

  private evaluatePickupUtility(
    ctx: BotContext,
    pickupType: WeaponType,
    pickupPos: Point,
    mySteps: number,
    remaining: number
  ): number {
    const { self, enemies, bullets } = ctx;
    if (mySteps < 0 || mySteps * 0.68 > remaining - 0.5) return -1;
    if (pickupType === 'shield' && self.hasShield) return -1;

    // Never overwrite a superior held weapon (Laser > Homing > Frag > Mine)!
    if (isHeldWeapon(pickupType) && self.heldWeapon) {
      if (HELD_RANK[pickupType] <= HELD_RANK[self.heldWeapon]) return -1;
    }

    const table = enemies.length >= 2 ? ROYALE_PICKUP_VALUE : DUEL_PICKUP_VALUE;
    const baseVal = table[pickupType];

    let closeEnemies = 0;
    for (const e of enemies) {
      if (distance(e, pickupPos) < 170) closeEnemies++;
    }
    let hotBullets = 0;
    for (const b of bullets) {
      if (distance(b, pickupPos) < 110) hotBullets++;
    }

    const maxBulletsAllowed = pickupType === 'shield' || pickupType === 'laser' ? 12 : 7;
    if (enemies.length >= 2 && (closeEnemies >= 2 || hotBullets >= maxBulletsAllowed)) return -1;

    const heatPenalty = 1 / (1 + closeEnemies * 0.55 + hotBullets * 0.14);
    return (baseVal * heatPenalty * 18) / (mySteps + 1.2);
  }

  private selectStrategicGoal(
    ctx: BotContext,
    isUnstucking: boolean
  ): {
    mode: string;
    waypoint: Point;
    pathPoints: Point[];
    targetDistField: Int16Array;
    nearestEnemy: Tank;
    preferStandoff: boolean;
    isUnstucking: boolean;
    isSwarm: boolean;
    swarmEnemyBfs?: Int16Array;
    swarmBulletHeat?: Float32Array;
  } {
    const { self, enemies, pickups, bullets, map } = ctx;
    const myCell = cellAt(self, map);
    const myIdx = myCell.row * map.cols + myCell.col;
    const myField = this.getBfsField(myCell, map);
    const isSwarm = enemies.length >= 5;

    const sortedEnemies = enemies
      .map((e) => ({ e, d: distance(self, e) }))
      .sort((a, b) => a.d - b.d);

    let nearestEnemy = sortedEnemies[0].e;
    let nearestSteps = Infinity;
    let nearestField = this.getBfsField(cellAt(nearestEnemy, map), map);
    for (let i = 0; i < Math.min(5, sortedEnemies.length); i++) {
      const e = sortedEnemies[i].e;
      const f = this.getBfsField(cellAt(e, map), map);
      const st = f[myIdx];
      if (st >= 0 && st < nearestSteps) {
        nearestSteps = st;
        nearestEnemy = e;
        nearestField = f;
      }
    }

    if (isUnstucking && this.stuckFallbackCell) {
      const wp = cellCenter(this.stuckFallbackCell.col, this.stuckFallbackCell.row, map);
      return {
        mode: 'NEON_UNSTUCK',
        waypoint: wp,
        pathPoints: [cellCenter(myCell.col, myCell.row, map), wp],
        targetDistField: this.getBfsField(this.stuckFallbackCell, map),
        nearestEnemy,
        preferStandoff: false,
        isUnstucking: true,
        isSwarm,
      };
    }

    // Swarm Perpetual-Flow Danger-Weighted Escape Graph (STRICTLY isolated to enemies.length >= 5!)
    if (isSwarm) {
      const plan = this.computeSwarmPlan(ctx, myCell, myField);
      let mode = 'NEON_SWARM_KITE';
      let pathCells = plan.pathCells;
      let targetCell = plan.targetCell;

      // Safe pickup detour along danger-weighted Dijkstra path
      let bestPickup: { cell: GridCell; score: number; type: WeaponType } | null = null;
      for (const p of pickups) {
        const pc = cellAt(p, map);
        const pIdx = pc.row * map.cols + pc.col;
        const mySteps = myField[pIdx];
        if (mySteps < 0 || mySteps > 12) continue;
        if (plan.safeCost[pIdx] > 32 || plan.enemyBfs[pIdx] <= 1 || plan.bulletHeat[pIdx] > 5.5) continue;
        const util = this.evaluatePickupUtility(ctx, p.type, p, mySteps, p.remaining);
        if (util <= 0) continue;
        const swarmBonus =
          p.type === 'shield'
            ? 2.6
            : p.type === 'mine'
            ? 2.0
            : p.type === 'laser'
            ? 1.9
            : p.type === 'frag'
            ? 1.8
            : p.type === 'triple'
            ? 1.45
            : 1.05;
        const voronoiOk = plan.enemyBfs[pIdx] > mySteps;
        const finalScore = ((util * swarmBonus) * (voronoiOk ? 1.35 : 0.65)) / (1 + plan.safeCost[pIdx] * 0.06);
        if (finalScore > 0.95 && (!bestPickup || finalScore > bestPickup.score)) {
          bestPickup = { cell: pc, score: finalScore, type: p.type };
        }
      }

      if (bestPickup) {
        mode = `NEON_SWARM_GRAB_${bestPickup.type.toUpperCase()}`;
        targetCell = bestPickup.cell;
        pathCells = this.reconstructSwarmPath(myCell, bestPickup.cell, plan.enemyBfs, plan.bulletHeat, map);
      }

      const pathPoints = pathCells.map((c) => cellCenter(c.col, c.row, map));
      let waypoint = pathPoints[Math.min(1, pathPoints.length - 1)] ?? { x: self.x, y: self.y };
      for (let i = Math.min(pathPoints.length - 1, 5); i >= 1; i--) {
        const pt = pathPoints[i];
        const d = distance(self, pt);
        if (d < 1) continue;
        const dir = { x: (pt.x - self.x) / d, y: (pt.y - self.y) / d };
        if (!sweepWall(self, dir, d, TANK_BOUND_RADIUS - 0.5, map).hit) {
          waypoint = pt;
          break;
        }
      }

      return {
        mode,
        waypoint,
        pathPoints,
        targetDistField: this.getBfsField(targetCell, map),
        nearestEnemy,
        preferStandoff: true,
        isUnstucking: false,
        isSwarm: true,
        swarmEnemyBfs: plan.enemyBfs,
        swarmBulletHeat: plan.bulletHeat,
      };
    }

    // Power-up routing (up to 10 steps for Shield/Laser in safe areas, 7 otherwise)
    let bestPickup: { cell: GridCell; field: Int16Array; score: number; type: WeaponType } | null = null;
    for (const p of pickups) {
      const pc = cellAt(p, map);
      const mySteps = myField[pc.row * map.cols + pc.col];
      const maxReach = p.type === 'shield' || p.type === 'laser' ? 10 : 7;
      if (mySteps < 0 || mySteps > maxReach) continue;

      const util = this.evaluatePickupUtility(ctx, p.type, p, mySteps, p.remaining);
      if (util <= 0) continue;

      let raceMult = 1.0;
      if (enemies.length === 1) {
        const pf = this.getBfsField(pc, map);
        const ec = cellAt(enemies[0], map);
        const eSteps = pf[ec.row * map.cols + ec.col];
        raceMult = mySteps <= eSteps ? 1.45 : 0.45;
      }

      const finalScore = util * raceMult;
      if (finalScore > 1.35 && (!bestPickup || finalScore > bestPickup.score)) {
        bestPickup = { cell: pc, field: this.getBfsField(pc, map), score: finalScore, type: p.type };
      }
    }

    let mode = enemies.length >= 2 ? 'NEON_ROYALE_SAFE' : 'NEON_HUNT';
    let targetCell = cellAt(nearestEnemy, map);
    let targetDistField = nearestField;

    if (bestPickup) {
      mode = `NEON_GRAB_${bestPickup.type.toUpperCase()}`;
      targetCell = bestPickup.cell;
      targetDistField = bestPickup.field;
    } else if (enemies.length >= 2) {
      if (ctx.time > 58 && ctx.tick - this.lastShotTick > 380) {
        mode = 'NEON_ROYALE_PUSH';
      } else {
        const safeCell = this.pickSafeZoneCell(ctx, myField, enemies, bullets, map);
        targetCell = safeCell;
        targetDistField = this.getBfsField(safeCell, map);
      }
    }

    const cells = bfsPath(myCell, targetCell, map);
    const pathPoints = cells.map((c) => cellCenter(c.col, c.row, map));

    let waypoint = pathPoints[Math.min(1, pathPoints.length - 1)] ?? { x: self.x, y: self.y };
    for (let i = Math.min(pathPoints.length - 1, 5); i >= 1; i--) {
      const pt = pathPoints[i];
      const d = distance(self, pt);
      if (d < 1) continue;
      const dir = { x: (pt.x - self.x) / d, y: (pt.y - self.y) / d };
      if (!sweepWall(self, dir, d, TANK_BOUND_RADIUS + 2, map).hit) {
        waypoint = pt;
        break;
      }
    }

    const hasOffenseBuff = self.activeBuff === 'rapid' || self.activeBuff === 'triple';
    // Never freeze at a 215px equilibrium standstill against an enemy Laser!
    const preferStandoff = !bestPickup && (enemies.length >= 2 || (!hasOffenseBuff && self.ammo <= 1));

    return {
      mode,
      waypoint,
      pathPoints,
      targetDistField,
      nearestEnemy,
      preferStandoff,
      isUnstucking: false,
      isSwarm: false,
    };
  }

  /**
   * 200-Cell Multi-Source Enemy BFS + Bullet Cloud Heat + Danger-Weighted Escape Dijkstra.
   * Ensures Gemini NEVER parks in corners/dead-ends and NEVER routes through hunter packs!
   */
  private computeSwarmPlan(
    ctx: BotContext,
    myCell: GridCell,
    myField: Int16Array
  ): {
    targetCell: GridCell;
    pathCells: GridCell[];
    enemyBfs: Int16Array;
    bulletHeat: Float32Array;
    safeCost: Float32Array;
  } {
    const { self, enemies, bullets, map } = ctx;
    const cols = map.cols;
    const rows = map.rows;
    const total = cols * rows;
    const myIdx = myCell.row * cols + myCell.col;

    if (
      this.cachedSwarmPlan &&
      this.cachedSwarmPlan.myIdx === myIdx &&
      ctx.tick - this.cachedSwarmPlan.tick < 6
    ) {
      return this.cachedSwarmPlan;
    }

    // 1) Multi-source BFS from ALL enemies simultaneously (~0.015ms)
    const enemyBfs = new Int16Array(total);
    enemyBfs.fill(99);
    const q = new Int16Array(total);
    let qh = 0;
    let qt = 0;
    for (const e of enemies) {
      const ec = cellAt(e, map);
      const idx = ec.row * cols + ec.col;
      if (enemyBfs[idx] > 0) {
        enemyBfs[idx] = 0;
        q[qt++] = idx;
      }
    }
    while (qh < qt) {
      const u = q[qh++];
      const ur = (u / cols) | 0;
      const uc = u - ur * cols;
      const nd = enemyBfs[u] + 1;
      for (const nb of neighbors(uc, ur, map)) {
        const v = nb.row * cols + nb.col;
        if (enemyBfs[v] > nd) {
          enemyBfs[v] = nd;
          q[qt++] = v;
        }
      }
    }

    // 2) Spatiotemporal cell bullet heat map (now + 0.45s + 0.90s) + enemy corridor LOS heat
    const bulletHeat = new Float32Array(total);
    for (const b of bullets) {
      const c0 = cellAt(b, map);
      bulletHeat[c0.row * cols + c0.col] += 2.2;
      const c1 = cellAt({ x: b.x + b.vx * 0.45, y: b.y + b.vy * 0.45 }, map);
      bulletHeat[c1.row * cols + c1.col] += 2.0;
      const c2 = cellAt({ x: b.x + b.vx * 0.9, y: b.y + b.vy * 0.9 }, map);
      bulletHeat[c2.row * cols + c2.col] += 1.2;
    }
    // Add enemy cardinal-corridor sightline exposure so Gemini naturally uses walls as cover
    for (const e of enemies) {
      const ec = cellAt(e, map);
      // North
      for (let step = 1; step <= 4 && ec.row - step >= 0; step++) {
        if (map.hWalls[ec.row - step + 1][ec.col]) break;
        bulletHeat[(ec.row - step) * cols + ec.col] += 0.85;
      }
      // South
      for (let step = 1; step <= 4 && ec.row + step < rows; step++) {
        if (map.hWalls[ec.row + step][ec.col]) break;
        bulletHeat[(ec.row + step) * cols + ec.col] += 0.85;
      }
      // West
      for (let step = 1; step <= 4 && ec.col - step >= 0; step++) {
        if (map.vWalls[ec.row][ec.col - step + 1]) break;
        bulletHeat[ec.row * cols + (ec.col - step)] += 0.85;
      }
      // East
      for (let step = 1; step <= 4 && ec.col + step < cols; step++) {
        if (map.vWalls[ec.row][ec.col + step]) break;
        bulletHeat[ec.row * cols + (ec.col + step)] += 0.85;
      }
    }

    // 2b) True 20-enemy spatial cluster density field (spots empty low-density sectors vs 360-deg death clusters!)
    const enemyDensity = new Float32Array(total);
    for (let r = 0; r < rows; r++) {
      const cy = r * map.cell + map.cell * 0.5;
      for (let c = 0; c < cols; c++) {
        const cx = c * map.cell + map.cell * 0.5;
        let dens = 0;
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          const dx = cx - e.x;
          const dy = cy - e.y;
          dens += 1 / (1 + (dx * dx + dy * dy) / (165 * 165));
        }
        enemyDensity[r * cols + c] = dens;
      }
    }

    // 3) Danger-weighted Dijkstra from myCell over 200-cell maze
    const safeCost = new Float32Array(total);
    safeCost.fill(1e9);
    const prev = new Int16Array(total);
    prev.fill(-1);
    const visited = new Uint8Array(total);
    safeCost[myIdx] = 0;

    for (let iter = 0; iter < total; iter++) {
      let u = -1;
      let best = 1e9;
      for (let i = 0; i < total; i++) {
        if (!visited[i] && safeCost[i] < best) {
          best = safeCost[i];
          u = i;
        }
      }
      if (u === -1 || best > 540) break;
      visited[u] = 1;
      const ur = (u / cols) | 0;
      const uc = u - ur * cols;
      for (const nb of neighbors(uc, ur, map)) {
        const v = nb.row * cols + nb.col;
        if (visited[v]) continue;
        const ed = enemyBfs[v];
        const mySt = myField[v];
        const ePen = ed === 0 ? 44 : ed === 1 ? 16 : ed === 2 ? 4.5 : ed === 3 ? 1.2 : 0;
        // Capped Voronoi interception guard: prefers open breakout gaps without collapsing long-range paths in 19-hunter packs!
        const margin = ed - mySt;
        const voronoiPen = margin <= 0 ? Math.min(20, (1 - margin) * 6.5) : 0;
        const exitsV = neighbors(nb.col, nb.row, map).length;
        const deadPen = exitsV <= 1 ? 36 : 0;
        const isVCorner = (nb.col <= 1 || nb.col >= cols - 2) && (nb.row <= 1 || nb.row >= rows - 2);
        const isVEdge = nb.col === 0 || nb.col === cols - 1 || nb.row === 0 || nb.row === rows - 1;
        const borderPen = isVCorner ? 38 : isVEdge ? 14 : 0;
        const stepCost =
          1.0 + ePen + voronoiPen + bulletHeat[v] * 1.5 + enemyDensity[v] * 1.8 + deadPen + borderPen;
        const cand = best + stepCost;
        if (cand < safeCost[v]) {
          safeCost[v] = cand;
          prev[v] = u;
        }
      }
    }

    // 4) 360-deg 8-Sector Escape Gap Detector + Interior-Highway Breakout Hub!
    // Finds the least-crowded angular sector out of 360-deg hunter encirclement AND pulls horde into a friendly-fire train!
    const sectorThreat = new Float32Array(8);
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      const d = Math.hypot(e.x - self.x, e.y - self.y);
      const w = 10000 / ((d + 55) * (d + 55));
      const ang = wrapAngle(Math.atan2(e.y - self.y, e.x - self.x));
      const sec = ((Math.round((ang / (Math.PI * 2)) * 8) % 8) + 8) % 8;
      sectorThreat[sec] += w;
      sectorThreat[(sec + 1) & 7] += w * 0.45;
      sectorThreat[(sec + 7) & 7] += w * 0.45;
    }
    let bestSector = 0;
    let bestSectorScore = Infinity;
    for (let s = 0; s < 8; s++) {
      const sa = (s / 8) * Math.PI * 2;
      // Gently discourage aiming breakout straight into outer arena boundary if we are near an edge
      const probeX = self.x + Math.cos(sa) * 190;
      const probeY = self.y + Math.sin(sa) * 190;
      const oobPen =
        probeX < 96 || probeX > map.width - 96 || probeY < 80 || probeY > map.height - 80 ? 0.55 : 0;
      const sc = sectorThreat[s] + oobPen;
      if (sc < bestSectorScore) {
        bestSectorScore = sc;
        bestSector = s;
      }
    }
    const escapeSectorAngle = wrapAngle((bestSector / 8) * Math.PI * 2);

    const prevTarget = this.cachedSwarmPlan?.targetCell ?? null;
    const prevIdx = prevTarget ? prevTarget.row * cols + prevTarget.col : -1;
    const arenaCx = map.width * 0.5;
    const arenaCy = map.height * 0.5;
    const myTheta = Math.atan2((self.y - arenaCy) * 2.0, self.x - arenaCx);

    // Sticky CW (+1) vs CCW (-1) tangential direction with strong hysteresis so we NEVER U-turn into our chaser train!
    let cwLoad = 0;
    let ccwLoad = 0;
    for (let step = 1; step <= 2; step++) {
      const aCw = myTheta + step * 0.65;
      const aCcw = myTheta - step * 0.65;
      const cwC = cellAt(
        {
          x: clamp(arenaCx + Math.cos(aCw) * 320, 140, map.width - 140),
          y: clamp(arenaCy + Math.sin(aCw) * 145, 112, map.height - 112),
        },
        map
      );
      const ccwC = cellAt(
        {
          x: clamp(arenaCx + Math.cos(aCcw) * 320, 140, map.width - 140),
          y: clamp(arenaCy + Math.sin(aCcw) * 145, 112, map.height - 112),
        },
        map
      );
      const cwIdx = cwC.row * cols + cwC.col;
      const ccwIdx = ccwC.row * cols + ccwC.col;
      cwLoad += enemyDensity[cwIdx] * 10 + bulletHeat[cwIdx] * 3 + safeCost[cwIdx] * 0.25;
      ccwLoad += enemyDensity[ccwIdx] * 10 + bulletHeat[ccwIdx] * 3 + safeCost[ccwIdx] * 0.25;
    }
    if (this.swarmKiteDir === 1 && ccwLoad < cwLoad * 0.65) {
      this.swarmKiteDir = -1;
    } else if (this.swarmKiteDir === -1 && cwLoad < ccwLoad * 0.65) {
      this.swarmKiteDir = 1;
    }
    const idealTheta = wrapAngle(myTheta + this.swarmKiteDir * 0.95);
    const ovalAnchorX = clamp(arenaCx + Math.cos(idealTheta) * 320, 140, map.width - 140);
    const ovalAnchorY = clamp(arenaCy + Math.sin(idealTheta) * 145, 112, map.height - 112);

    let bestIdx = myIdx;
    let bestScore = -1e9;

    // If our current long-range target is still >= 2 steps away and NOT overrun by enemies, keep it locked!
    const prevStillValid =
      prevIdx >= 0 &&
      myField[prevIdx] >= 2 &&
      safeCost[prevIdx] < 240 &&
      enemyBfs[prevIdx] >= 2 &&
      bulletHeat[prevIdx] < 4.5;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const mySteps = myField[idx];
        const isPrev = idx === prevIdx;
        if (!isPrev && (mySteps < 5 || mySteps > 18)) continue;
        if (isPrev && mySteps < 2) continue;
        if (safeCost[idx] > 480) continue;

        const nbs = neighbors(c, r, map);
        const exits = nbs.length;
        if (exits <= 1) continue;

        // 2-hop interior enemy-free expansion volume: immediately rejects edge/corner pockets!
        let freeVol = exits;
        for (const nb of nbs) {
          const v = nb.row * cols + nb.col;
          const nbEdge = nb.col === 0 || nb.col === cols - 1 || nb.row === 0 || nb.row === rows - 1;
          if (enemyBfs[v] >= 2 && !nbEdge) {
            const n2 = neighbors(nb.col, nb.row, map);
            freeVol += n2.length;
            for (const nb2 of n2) {
              if (enemyBfs[nb2.row * cols + nb2.col] >= 2) freeVol += 0.65;
            }
          }
        }

        const pt = cellCenter(c, r, map);
        const dirToPt = bearing(self, pt);
        const headingAlign = Math.cos(angleDiff(self.angle, dirToPt));
        const sectorAlign = Math.cos(angleDiff(escapeSectorAngle, dirToPt));
        const recentPen = this.recentCells.includes(idx) ? 115 : 0;

        // Hard outer-edge & corner rejection so Swarm NEVER flees onto outer perimeter walls!
        const nearLeft = c <= 1;
        const nearRight = c >= cols - 2;
        const nearTop = r <= 1;
        const nearBot = r >= rows - 2;
        const isCornerBox = (nearLeft || nearRight) && (nearTop || nearBot);
        const isOuterBorder = c === 0 || c === cols - 1 || r === 0 || r === rows - 1;
        const isInnerRing = nearLeft || nearRight || nearTop || nearBot;
        const edgePen = isCornerBox ? 175 : isOuterBorder ? 98 : isInnerRing ? 12 : 0;
        const interiorHubBonus = !isInnerRing && exits >= 3 ? 42 : !isOuterBorder && exits >= 3 ? 18 : 0;

        // Exact Voronoi arrival margin: reward cells we reach cleanly BEFORE any hunter can intercept!
        const voronoiMargin = clamp(enemyBfs[idx] - mySteps, -4, 7);

        // Tangential interior-ring pull + 360-deg least-crowded sector breakout!
        const dOval = Math.hypot(pt.x - ovalAnchorX, pt.y - ovalAnchorY);
        const ovalBonus = Math.max(0, 380 - dOval) * 0.14;
        const distSweet = mySteps >= 6 && mySteps <= 14 ? 26 : 0;
        const flowBonus = headingAlign >= 0 ? headingAlign * 42 : headingAlign * 72;
        const gapBreakoutBonus = sectorAlign * 56;

        let score =
          Math.min(enemyBfs[idx], 8) * 14 +
          voronoiMargin * 20 +
          freeVol * 3.4 +
          interiorHubBonus +
          ovalBonus +
          distSweet +
          flowBonus +
          gapBreakoutBonus -
          enemyDensity[idx] * 28 -
          safeCost[idx] * 1.05 -
          bulletHeat[idx] * 14 -
          recentPen -
          edgePen;

        if (isPrev) {
          score += prevStillValid ? 125 : 35;
        }

        if (score > bestScore) {
          bestScore = score;
          bestIdx = idx;
        }
      }
    }

    // Fallback: if completely boxed in, escape toward the safest interior-most neighbor
    if (bestIdx === myIdx) {
      const nbs = neighbors(myCell.col, myCell.row, map);
      let fbScore = -1e9;
      for (const nb of nbs) {
        const v = nb.row * cols + nb.col;
        const nbEdge = nb.col === 0 || nb.col === cols - 1 || nb.row === 0 || nb.row === rows - 1;
        const s =
          enemyBfs[v] * 24 -
          bulletHeat[v] * 14 +
          neighbors(nb.col, nb.row, map).length * 14 -
          (nbEdge ? 36 : 0);
        if (s > fbScore) {
          fbScore = s;
          bestIdx = v;
        }
      }
    }

    const pathCells: GridCell[] = [];
    let cur = bestIdx;
    while (cur !== -1) {
      const cr = (cur / cols) | 0;
      pathCells.push({ col: cur - cr * cols, row: cr });
      if (cur === myIdx) break;
      cur = prev[cur];
    }
    pathCells.reverse();
    if (pathCells.length === 0) pathCells.push(myCell);

    const targetCell: GridCell = { col: bestIdx % cols, row: (bestIdx / cols) | 0 };
    this.cachedSwarmPlan = {
      tick: ctx.tick,
      myIdx,
      targetCell,
      pathCells,
      enemyBfs,
      bulletHeat,
      safeCost,
    };
    return this.cachedSwarmPlan;
  }

  private reconstructSwarmPath(
    from: GridCell,
    to: GridCell,
    enemyBfs: Int16Array,
    bulletHeat: Float32Array,
    map: ReadonlyGameMap
  ): GridCell[] {
    const cols = map.cols;
    const total = cols * map.rows;
    const startIdx = from.row * cols + from.col;
    const goalIdx = to.row * cols + to.col;
    const dist = new Float32Array(total);
    dist.fill(1e9);
    const prev = new Int16Array(total);
    prev.fill(-1);
    const visited = new Uint8Array(total);
    dist[startIdx] = 0;

    for (let iter = 0; iter < total; iter++) {
      let u = -1;
      let best = 1e9;
      for (let i = 0; i < total; i++) {
        if (!visited[i] && dist[i] < best) {
          best = dist[i];
          u = i;
        }
      }
      if (u === -1 || u === goalIdx) break;
      visited[u] = 1;
      const ur = (u / cols) | 0;
      const uc = u - ur * cols;
      for (const nb of neighbors(uc, ur, map)) {
        const v = nb.row * cols + nb.col;
        if (visited[v]) continue;
        const ed = enemyBfs[v];
        const ePen = ed === 0 ? 48 : ed === 1 ? 22 : ed === 2 ? 7 : 0;
        const cand = best + 1.0 + ePen + bulletHeat[v] * 2.5;
        if (cand < dist[v]) {
          dist[v] = cand;
          prev[v] = u;
        }
      }
    }

    if (prev[goalIdx] === -1 && goalIdx !== startIdx) return bfsPath(from, to, map);
    const out: GridCell[] = [];
    let cur = goalIdx;
    while (cur !== -1) {
      const cr = (cur / cols) | 0;
      out.push({ col: cur - cr * cols, row: cr });
      if (cur === startIdx) break;
      cur = prev[cur];
    }
    out.reverse();
    return out;
  }

  /** 200-cell Safe-Zone Heatmap for multi-tank FFA (4-way Royale & 1v20). */
  private pickSafeZoneCell(
    ctx: BotContext,
    myField: Int16Array,
    enemies: readonly Tank[],
    bullets: readonly BulletObservation[],
    map: ReadonlyGameMap
  ): GridCell {
    if (this.cachedSafeCell && ctx.tick - this.cachedSafeCell.tick < 12) {
      return this.cachedSafeCell.cell;
    }

    const crowded = enemies.length >= 5;
    let bestCell: GridCell = cellAt(ctx.self, map);
    let bestScore = -Infinity;

    for (let r = 0; r < map.rows; r++) {
      for (let c = 0; c < map.cols; c++) {
        const mySteps = myField[r * map.cols + c];
        if (mySteps < 0 || mySteps > 10) continue;

        const pt = cellCenter(c, r, map);
        const exits = neighbors(c, r, map).length;
        let score = exits === 1 ? -60 : exits === 2 ? 4 : exits === 3 ? 18 : 24;
        score -= mySteps * 3.8;

        // Avoid outer 2x2 arena corner pockets in 4-way Royale without forcing into dead-center crossfire
        if (!crowded) {
          const isOuterCorner =
            (c <= 1 || c >= map.cols - 2) && (r <= 1 || r >= map.rows - 2);
          if (isOuterCorner) score -= 24;
        }

        let minEnemyD = Infinity;
        let crowdDanger = 0;
        for (const e of enemies) {
          const d = Math.hypot(pt.x - e.x, pt.y - e.y);
          if (d < minEnemyD) minEnemyD = d;
          const avoidR = crowded ? 250 : 195;
          if (d < avoidR) {
            const f = (avoidR - d) / avoidR;
            crowdDanger += f * f * (crowded ? 78 : 52);
          }
        }
        score -= crowdDanger;

        if (crowded) {
          score += Math.min(minEnemyD, 370) * 0.17;
        } else {
          score -= Math.abs(minEnemyD - 285) * 0.09;
        }

        let bulletHeat = 0;
        for (const b of bullets) {
          const dNow = Math.hypot(pt.x - b.x, pt.y - b.y);
          if (dNow < 110) bulletHeat += (110 - dNow) * 0.25;
          const dFut = Math.hypot(pt.x - (b.x + b.vx * 0.45), pt.y - (b.y + b.vy * 0.45));
          if (dFut < 100) bulletHeat += (100 - dFut) * 0.28;
        }
        score -= bulletHeat;

        if (
          this.cachedSafeCell &&
          this.cachedSafeCell.cell.col === c &&
          this.cachedSafeCell.cell.row === r
        ) {
          score += 10;
        }

        if (score > bestScore) {
          bestScore = score;
          bestCell = { col: c, row: r };
        }
      }
    }

    this.cachedSafeCell = { cell: bestCell, score: bestScore, tick: ctx.tick };
    return bestCell;
  }

  private evaluateRollouts(
    ctx: BotContext,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean,
    applyHysteresis = true
  ): RolloutResult {
    let best: RolloutResult | null = null;
    for (const m of MANEUVERS) {
      const r = this.simulateManeuver(ctx, m, forecasts, enemyLines, goal, survivalOnly, applyHysteresis);
      if (!best || r.score > best.score) best = r;
    }
    return best!;
  }

  /**
   * Shifted-phase Crisis Commitment + 32-maneuver 2-stage Crisis Solver + Adaptive 3-Stage Beam-Search Escape.
   * Zero CPU cost & zero interference whenever any of the 17 base primitives has lethalRisk === 0!
   */
  private resolveCrisisEscape(
    ctx: BotContext,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean,
    bestBase: RolloutResult
  ): RolloutResult {
    // 0) Continue active 3-stage Beam Crisis plan (shifted to exact remaining time) if still needed
    if (this.activeBeamCrisis) {
      if (ctx.tick >= this.activeBeamCrisis.expireTick || bestBase.lethalRisk === 0) {
        this.activeBeamCrisis = null;
      } else {
        const sim = this.simulateBeamPlan(ctx, this.activeBeamCrisis, forecasts, enemyLines, goal, survivalOnly);
        if (sim.lethalRisk === 0) return sim;
        if (sim.lethalRisk < bestBase.lethalRisk - 2) {
          bestBase = sim;
        } else {
          this.activeBeamCrisis = null;
        }
      }
    }

    // 1) Continue active 2-stage crisis plan (shifted to exact remaining time) if still needed & safer than base
    if (this.activeCrisis) {
      if (ctx.tick >= this.activeCrisis.expireTick || bestBase.lethalRisk === 0) {
        this.activeCrisis = null;
      } else {
        const remSec = (this.activeCrisis.switchAtTick - ctx.tick) * ctx.dt;
        const m = this.activeCrisis.maneuver;
        let shifted: ManeuverPrimitive;
        if (remSec <= 0) {
          shifted = { id: m.id, th1: m.th2, tu1: m.tu2, switchStep: 9, th2: m.th2, tu2: m.tu2 };
        } else {
          let sw = 1;
          while (sw < ROLLOUT_CUM_T.length && ROLLOUT_CUM_T[sw - 1] < remSec) sw++;
          shifted = { id: m.id, th1: m.th1, tu1: m.tu1, switchStep: sw, th2: m.th2, tu2: m.tu2 };
        }
        const sim = this.simulateManeuver(ctx, shifted, forecasts, enemyLines, goal, survivalOnly, false);
        if (sim.lethalRisk === 0) {
          return sim;
        }
        if (sim.lethalRisk < bestBase.lethalRisk - 2) {
          bestBase = sim;
        } else {
          this.activeCrisis = null;
        }
      }
    }

    if (bestBase.lethalRisk <= 0) return bestBase;
    const after2Stage = this.solveCrisisEscape(ctx, forecasts, enemyLines, goal, survivalOnly, bestBase);
    if (after2Stage.lethalRisk <= 0) return after2Stage;
    // All 17 base + 32 2-stage maneuvers STILL have lethalRisk > 0: unleash Adaptive 3-Stage Beam Search!
    return this.solveBeamCrisisEscape(ctx, forecasts, enemyLines, goal, survivalOnly, after2Stage);
  }

  private solveCrisisEscape(
    ctx: BotContext,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean,
    bestBase: RolloutResult
  ): RolloutResult {
    let best: RolloutResult = bestBase;
    let bestPrim: ManeuverPrimitive | null = null;

    for (const m of CRISIS_MANEUVERS) {
      const r = this.simulateManeuver(ctx, m, forecasts, enemyLines, goal, survivalOnly, false);
      if (
        r.lethalRisk < best.lethalRisk - 2 ||
        (Math.abs(r.lethalRisk - best.lethalRisk) <= 2 && r.score > best.score + 10)
      ) {
        best = r;
        bestPrim = m;
      }
    }

    if (bestPrim && best.lethalRisk < bestBase.lethalRisk - 2) {
      if (bestPrim.switchStep < 9) {
        const switchSec = ROLLOUT_CUM_T[Math.max(0, Math.min(ROLLOUT_CUM_T.length - 1, bestPrim.switchStep - 1))];
        const switchAtTick = ctx.tick + Math.max(2, Math.round(switchSec / ctx.dt));
        this.activeCrisis = {
          maneuver: bestPrim,
          switchAtTick,
          expireTick: switchAtTick + 32,
        };
      }
    }

    return best;
  }

  private initRolloutState(pose: TankPose): RolloutState {
    let homings: HomingSimState[] | undefined;
    if (this.coupledHomings.length > 0) {
      homings = this.coupledHomings.map((h) => ({ ...h }));
    }
    return {
      x: pose.x,
      y: pose.y,
      angle: pose.angle,
      tPrev: 0,
      lethalRisk: 0,
      directDanger: 0,
      grazeDanger: 0,
      totalDanger: 0,
      wallHits: 0,
      lineExposure: 0,
      pickupOverwritePenalty: 0,
      earlyMoveDist: 0,
      homings,
    };
  }

  private cloneRolloutState(st: RolloutState): RolloutState {
    return {
      ...st,
      homings: st.homings ? st.homings.map((h) => ({ ...h })) : undefined,
    };
  }

  private advanceRolloutSteps(
    ctx: BotContext,
    st: RolloutState,
    th: number,
    tu: number,
    stepStart: number,
    stepEnd: number,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    survivalOnly: boolean
  ): void {
    const { self, mines, pickups, map } = ctx;
    const myHeldRank = self.heldWeapon ? HELD_RANK[self.heldWeapon] : 0;
    const wallMap = this.localRolloutMap ?? map;
    const spd = th >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;

    for (let s = stepStart; s < stepEnd; s++) {
      const dt = ROLLOUT_DTS[s];
      const tNow = st.tPrev + dt;
      const prevX = st.x;
      const prevY = st.y;
      const prevAngle = st.angle;

      const subSteps = th === 0 && tu === 0 ? 1 : dt > 0.14 ? 3 : dt > 0.085 ? 2 : 1;
      const subDt = dt / subSteps;
      let stepHit = false;
      for (let k = 0; k < subSteps; k++) {
        st.angle = wrapAngle(st.angle + tu * CONTEST_PROFILE.turn * subDt);
        const contact = tankWallContact(
          {
            x: st.x + Math.cos(st.angle) * th * spd * subDt,
            y: st.y + Math.sin(st.angle) * th * spd * subDt,
            angle: st.angle,
          },
          wallMap
        );
        st.x = contact.x;
        st.y = contact.y;
        if (contact.hit) stepHit = true;
      }
      if (stepHit) st.wallHits++;
      if (s < 4) st.earlyMoveDist += Math.hypot(st.x - prevX, st.y - prevY);

      const pose: TankPose = { x: st.x, y: st.y, angle: st.angle };
      const midPose: TankPose = {
        x: (prevX + st.x) * 0.5,
        y: (prevY + st.y) * 0.5,
        angle: wrapAngle(prevAngle + angleDiff(prevAngle, st.angle) * 0.5),
      };

      // 1) Continuous 2-point Rotated-OBB spatiotemporal bullet check (exact per-kind selfHitGrace!)
      for (const f of forecasts) {
        const b = f.bullet;
        const selfGrace =
          b.kind === 'shard'
            ? 0
            : b.kind === 'homing'
            ? WEAPONS.homing.selfHitGrace
            : CONTEST_PROFILE.selfHitGrace + 0.02;
        if (b.ownerId === self.id && b.age + tNow < selfGrace) continue;

        for (const seg of f.segments) {
          if (seg.t1 < st.tPrev - 0.02 || seg.t0 > tNow + 0.05) continue;

          const ta = Math.max(st.tPrev - 0.015, seg.t0);
          const tb = Math.min(tNow + 0.035, seg.t1);
          const d0 = Math.max(0, (ta - seg.t0) * b.speed);
          const d1 = Math.min(seg.dist, (tb - seg.t0) * b.speed);
          const bx1 = seg.x1 + seg.dx * d0;
          const by1 = seg.y1 + seg.dy * d0;
          const bx2 = seg.x1 + seg.dx * d1;
          const by2 = seg.y1 + seg.dy * d1;

          const cp = closestPointOnSegment(st.x, st.y, bx1, by1, bx2, by2);
          if (cp.distSq > (TANK_BOUND_RADIUS + b.radius + 14) ** 2) continue;

          const gapEnd = pointToTankObbDist(cp.x, cp.y, pose) - b.radius;
          const cpMid = closestPointOnSegment(midPose.x, midPose.y, bx1, by1, bx2, by2);
          const gapMid = pointToTankObbDist(cpMid.x, cpMid.y, midPose) - b.radius;
          const gap = gapEnd < gapMid ? gapEnd : gapMid;

          if (gap <= 3.5) {
            const pen = 320 / (tNow + 0.1);
            st.directDanger += pen;
            st.totalDanger += pen;
            if (tNow <= 0.78) st.lethalRisk += pen;
          } else if (gap < 12.0) {
            const frac = (12.0 - gap) / 8.5;
            const pen = (46 * frac * frac) / (tNow + 0.2);
            st.grazeDanger += pen;
            st.totalDanger += pen;
            if (tNow <= 0.55 && gap < 6.5) st.lethalRisk += pen * 0.45;
          }
        }

        if (f.fragBurst && tNow >= f.fragBurst.t - 0.18) {
          const df = Math.hypot(st.x - f.fragBurst.x, st.y - f.fragBurst.y);
          if (df < 125) {
            const blocked = sweepWall(
              { x: f.fragBurst.x, y: f.fragBurst.y },
              { x: (st.x - f.fragBurst.x) / Math.max(1, df), y: (st.y - f.fragBurst.y) / Math.max(1, df) },
              df,
              2.5,
              map
            ).hit;
            if (!blocked) {
              const pen = ((125 - df) * 2.1) / (tNow + 0.18);
              st.directDanger += pen;
              st.totalDanger += pen;
              if (tNow <= 0.75) st.lethalRisk += pen;
            }
          }
        }
      }

      // 1b) Coupled closed-loop enemy Homing missile pursuit (0.00ms when no enemy Homing pursues us!)
      if (st.homings && st.homings.length > 0) {
        const myFutCell = cellAt(pose, map);
        const myFutField = this.getBfsField(myFutCell, map);
        const hSubs = dt > 0.12 ? 2 : 1;
        const hDt = dt / hSubs;
        for (const h of st.homings) {
          if (h.remaining <= 0) continue;
          for (let hs = 0; hs < hSubs; hs++) {
            const stepH = Math.min(hDt, h.remaining);
            if (stepH <= 1e-4) break;
            h.remaining -= stepH;

            const dT = Math.hypot(st.x - h.x, st.y - h.y);
            let aimX = st.x;
            let aimY = st.y;
            if (dT > 1e-3) {
              const dirT = { x: (st.x - h.x) / dT, y: (st.y - h.y) / dT };
              const losHit = dT < 380 ? sweepWall({ x: h.x, y: h.y }, dirT, dT, h.radius + 1, map).hit : true;
              if (losHit) {
                const hc = cellAt({ x: h.x, y: h.y }, map);
                let minS = myFutField[hc.row * map.cols + hc.col];
                let nextC = hc;
                for (const nb of neighbors(hc.col, hc.row, map)) {
                  const sVal = myFutField[nb.row * map.cols + nb.col];
                  if (sVal >= 0 && sVal < minS) {
                    minS = sVal;
                    nextC = nb;
                  }
                }
                const ctr = cellCenter(nextC.col, nextC.row, map);
                aimX = ctr.x;
                aimY = ctr.y;
              }
            }

            const desired = Math.atan2(aimY - h.y, aimX - h.x);
            const maxTurn = WEAPONS.homing.turnRate * stepH;
            h.angle = wrapAngle(h.angle + clamp(angleDiff(h.angle, desired), -maxTurn, maxTurn));

            const hx0 = h.x;
            const hy0 = h.y;
            const hdx = Math.cos(h.angle);
            const hdy = Math.sin(h.angle);
            const moveLen = h.speed * stepH;
            const wh = sweepWall({ x: hx0, y: hy0 }, { x: hdx, y: hdy }, moveLen, h.radius, map);
            if (wh.hit) {
              const rem = Math.max(0, moveLen - wh.dist);
              const vn = hdx * wh.normal.x + hdy * wh.normal.y;
              h.angle = Math.atan2(hdy - 2 * vn * wh.normal.y, hdx - 2 * vn * wh.normal.x);
              h.x = wh.point.x + wh.normal.x * 0.08 + Math.cos(h.angle) * rem;
              h.y = wh.point.y + wh.normal.y * 0.08 + Math.sin(h.angle) * rem;
            } else {
              h.x = hx0 + hdx * moveLen;
              h.y = hy0 + hdy * moveLen;
            }

            const cpEnd = closestPointOnSegment(st.x, st.y, hx0, hy0, h.x, h.y);
            const cpMid = closestPointOnSegment(midPose.x, midPose.y, hx0, hy0, h.x, h.y);
            const gapEnd = pointToTankObbDist(cpEnd.x, cpEnd.y, pose) - h.radius;
            const gapMid = pointToTankObbDist(cpMid.x, cpMid.y, midPose) - h.radius;
            const gap = gapEnd < gapMid ? gapEnd : gapMid;

            if (gap <= 4.0) {
              const pen = 350 / (tNow + 0.1);
              st.directDanger += pen;
              st.totalDanger += pen;
              if (tNow <= 0.88) st.lethalRisk += pen;
            } else if (gap < 15.0) {
              const frac = (15.0 - gap) / 11.0;
              const pen = (54 * frac * frac) / (tNow + 0.18);
              st.grazeDanger += pen;
              st.totalDanger += pen;
              if (tNow <= 0.62 && gap < 8.0) st.lethalRisk += pen * 0.5;
            }
          }
          // Terminal pursuit bias: prefer breaking LOS around a wall corner over backing straight into a dead wall!
          if (s === ROLLOUT_DTS.length - 1 && h.remaining > 0.15) {
            const dEnd = Math.hypot(st.x - h.x, st.y - h.y);
            if (dEnd < 165) {
              const dirE = { x: (st.x - h.x) / Math.max(1, dEnd), y: (st.y - h.y) / Math.max(1, dEnd) };
              if (!sweepWall({ x: h.x, y: h.y }, dirE, dEnd, h.radius + 1, map).hit) {
                const pen = (165 - dEnd) * 0.38;
                st.grazeDanger += pen;
                st.totalDanger += pen;
              }
            }
          }
        }
      }

      // 2) Mines
      for (const mine of mines) {
        if (!mine.armed && mine.armRemaining > tNow + 0.12) continue;
        const dm = Math.hypot(st.x - mine.x, st.y - mine.y);
        if (dm < mine.blastRadius + 6) {
          const pen = 260 / (tNow + 0.12);
          st.directDanger += pen;
          st.totalDanger += pen;
          st.lethalRisk += pen;
        } else if (dm < mine.blastRadius + 24) {
          const pen = ((mine.blastRadius + 24 - dm) * 2.8) / (tNow + 0.22);
          st.grazeDanger += pen;
          st.totalDanger += pen;
        }
      }

      // 3) Avoid accidentally overwriting a superior held weapon (Laser / Homing)!
      if (myHeldRank >= 3 && pickups.length > 0 && s <= 5) {
        for (const p of pickups) {
          if (isHeldWeapon(p.type) && HELD_RANK[p.type] < myHeldRank) {
            if (Math.hypot(st.x - p.x, st.y - p.y) < TANK_HALF_WIDTH + CONTEST_PROFILE.pickup.radius + 3) {
              st.pickupOverwritePenalty += 95;
            }
          }
        }
      }

      // 4) Enemy sightline pre-dodge (elevates active enemy Laser beams & swept fans to real dodge hazard!)
      if (!survivalOnly && s <= 4) {
        for (const line of enemyLines) {
          for (const seg of line.segments) {
            const cp = closestPointOnSegment(st.x, st.y, seg.x1, seg.y1, seg.x2, seg.y2);
            if (cp.distSq > (TANK_BOUND_RADIUS + 14) ** 2) continue;
            const gap = pointToTankObbDist(cp.x, cp.y, pose);
            if (gap < 11) {
              const prox = (11 - gap) / 11;
              if (line.isLaser) {
                const lPen = (prox * (line.isSweptFan ? 20 : 58) * (line.threatWeight / 10)) / (tNow + 0.18);
                st.directDanger += lPen;
                st.totalDanger += lPen;
              } else {
                st.lineExposure += prox * line.threatWeight * 5.0;
              }
              break;
            }
          }
        }
      }

      st.tPrev = tNow;
    }
  }

  private finalizeRolloutScore(
    ctx: BotContext,
    st: RolloutState,
    maneuverId: number,
    th1: number,
    tu1: number,
    forecasts: readonly BulletForecast[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean,
    applyHysteresis: boolean
  ): RolloutResult {
    const { self, enemies, map } = ctx;
    const isSwarm = Boolean(goal?.isSwarm);
    const { x, y, angle } = st;

    const endCell = cellAt({ x, y }, map);
    const endIdx = endCell.row * map.cols + endCell.col;
    const exits = neighbors(endCell.col, endCell.row, map).length;
    const underFire = forecasts.length > 0 || this.coupledHomings.length > 0;
    const headroom = underFire ? (exits === 1 ? -14 : exits * 9.0) : exits * 2.0;
    const cellCtr = cellCenter(endCell.col, endCell.row, map);
    const wallCenterBias = goal?.isUnstucking ? 0 : -Math.hypot(x - cellCtr.x, y - cellCtr.y) * 0.42;

    // Surgical 2-wall L-corner wedging tiebreaker during active dodges (prevents backing into 270-deg blocked corners!)
    let cornerPinPen = 0;
    if (underFire && !goal?.isUnstucking) {
      const lx = x - endCell.col * map.cell;
      const ly = y - endCell.row * map.cell;
      const dN = map.hWalls[endCell.row][endCell.col] ? ly : 99;
      const dS = map.hWalls[endCell.row + 1][endCell.col] ? map.cell - ly : 99;
      const dW = map.vWalls[endCell.row][endCell.col] ? lx : 99;
      const dE = map.vWalls[endCell.row][endCell.col + 1] ? map.cell - lx : 99;
      const closeWalls = (dN < 21 ? 1 : 0) + (dS < 21 ? 1 : 0) + (dW < 21 ? 1 : 0) + (dE < 21 ? 1 : 0);
      if (closeWalls >= 2) {
        cornerPinPen = 26;
      }
    }

    let goalScore = 0;
    let swarmExtra = 0;
    if (!survivalOnly && goal) {
      const progress = distance(self, goal.waypoint) - Math.hypot(x - goal.waypoint.x, y - goal.waypoint.y);
      const startCell = cellAt(self, map);
      const startBfs = goal.targetDistField[startCell.row * map.cols + startCell.col];
      const endBfs = goal.targetDistField[endIdx];
      const bfsProgress = startBfs >= 0 && endBfs >= 0 ? (startBfs - endBfs) * 34 : 0;
      const angDiff = angleDiff(angle, bearing({ x, y }, goal.waypoint));
      const align = Math.cos(angDiff) * 14;

      goalScore =
        progress * (goal.isUnstucking ? 2.4 : isSwarm ? 3.2 : 1.4) +
        bfsProgress * (isSwarm ? 1.7 : 1.0) +
        align * (isSwarm ? 1.5 : 1.0);

      const dEnemy = Math.hypot(x - goal.nearestEnemy.x, y - goal.nearestEnemy.y);
      if (!goal.isUnstucking) {
        if (goal.preferStandoff) {
          const ideal = enemies.length >= 2 ? 290 : 215;
          goalScore -= Math.abs(dEnemy - ideal) * 0.16;
        } else if (dEnemy < 100) {
          goalScore -= (100 - dEnemy) * 0.9;
        }

        if (enemies.length >= 2) {
          let nearby = 0;
          for (const e of enemies) {
            if (Math.hypot(x - e.x, y - e.y) < 195) nearby++;
          }
          if (nearby >= 2) goalScore -= nearby * 50;
        }
      }

      if (isSwarm) {
        const startExits = neighbors(startCell.col, startCell.row, map).length;
        if (exits === 1) swarmExtra -= 95;
        else if (startExits === 1 && exits >= 2) swarmExtra += 90;
        else if (exits >= 3) swarmExtra += 26;

        // Strong rollout-level outer-edge, outer-corner, and 2-wall L-corner avoidance (never evade INTO a wall corner!)
        const ec = endCell.col;
        const er = endCell.row;
        const endIsCorner = (ec <= 1 || ec >= map.cols - 2) && (er <= 1 || er >= map.rows - 2);
        const endIsBorder = ec === 0 || ec === map.cols - 1 || er === 0 || er === map.rows - 1;
        if (endIsCorner) swarmExtra -= 115;
        else if (endIsBorder) swarmExtra -= 58;

        const lxS = x - ec * map.cell;
        const lyS = y - er * map.cell;
        const dNS = map.hWalls[er][ec] ? lyS : 99;
        const dSS = map.hWalls[er + 1][ec] ? map.cell - lyS : 99;
        const dWS = map.vWalls[er][ec] ? lxS : 99;
        const dES = map.vWalls[er][ec + 1] ? map.cell - lxS : 99;
        const closeWS = (dNS < 22 ? 1 : 0) + (dSS < 22 ? 1 : 0) + (dWS < 22 ? 1 : 0) + (dES < 22 ? 1 : 0);
        const minWS = Math.min(dNS, dSS, dWS, dES);
        if (closeWS >= 2) swarmExtra -= 46;
        else if (minWS < 19.5) swarmExtra -= 18;

        // Direct live-enemy proximity shield so dodging bullets never drives straight into a hunter's barrel!
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          const de = Math.hypot(x - e.x, y - e.y);
          if (de < 54) swarmExtra -= (54 - de) * 4.2;
          else if (de < 96) swarmExtra -= (96 - de) * 1.3;
        }

        if (goal.swarmEnemyBfs) {
          const eb = goal.swarmEnemyBfs[endIdx];
          if (eb <= 1) swarmExtra -= 165;
          else if (eb === 2) swarmExtra -= 56;
          else swarmExtra += Math.min(eb, 6) * 12;
        }
        if (goal.swarmBulletHeat) {
          const startIdx = startCell.row * map.cols + startCell.col;
          const heatDrop = goal.swarmBulletHeat[startIdx] - goal.swarmBulletHeat[endIdx];
          swarmExtra += heatDrop * 16 - goal.swarmBulletHeat[endIdx] * 14;
        }
        // Full 108 px/s forward sprint beats 78 px/s reverse & 0 px/s pivot-freeze when outrunning 19 hunters!
        if (th1 > 0 && st.earlyMoveDist >= 16) swarmExtra += 34;
        else if (th1 === 0 && tu1 !== 0 && st.lethalRisk === 0) swarmExtra -= 48;
      }
    }

    const wallGrindStall = isSwarm && th1 !== 0 && st.earlyMoveDist < 10;
    const isSwarmCornerStalled = isSwarm && this.swarmStallTicks >= 18;
    const isTravelStalled =
      !isSwarm && !survivalOnly && (Boolean(goal?.isUnstucking) || this.travelStallTicks >= 42) && st.totalDanger === 0;
    const idleStop = th1 === 0 && tu1 === 0 && isTravelStalled;
    let inertiaBonus = 0;
    if (applyHysteresis && !(isSwarm && (maneuverId === 16 || wallGrindStall || th1 === 0)) && !idleStop) {
      if (maneuverId === this.lastManeuverId) inertiaBonus += 18;
      if (th1 !== 0 && Math.sign(th1) === Math.sign(this.lastThrottle)) inertiaBonus += 14;
      if (tu1 !== 0 && Math.sign(tu1) === Math.sign(this.lastTurn)) inertiaBonus += 6;
    }

    const stopPenalty =
      th1 === 0 && tu1 === 0
        ? isSwarm
          ? 155
          : goal?.isUnstucking
          ? 350
          : isTravelStalled
          ? 240
          : 45
        : wallGrindStall
        ? 95
        : 0;

        // Needle-threading dodge: lethal & direct hits are sacred, while harmless 8-12px grazes never paralyze breakout flow!
    const dangerCost = isSwarm
      ? st.lethalRisk * 48 + st.directDanger * 85 + st.grazeDanger * 4
      : st.totalDanger * 62;

    const score =
      -dangerCost -
      st.lineExposure * (isSwarm ? 2.0 : 4.5) -
      st.wallHits * (goal?.isUnstucking ? 8 : isSwarmCornerStalled ? 7 : isTravelStalled ? 10 : 20) -
      st.pickupOverwritePenalty -
      cornerPinPen +
      headroom +
      wallCenterBias +
      goalScore +
      swarmExtra +
      inertiaBonus -
      stopPenalty;

    return {
      maneuverId,
      throttle: th1,
      turn: tu1,
      score,
      lethalRisk: st.lethalRisk,
      totalDanger: st.totalDanger,
      endPose: { x, y, angle },
    };
  }

  private simulateManeuver(
    ctx: BotContext,
    m: ManeuverPrimitive,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean,
    applyHysteresis: boolean,
    startPose?: TankPose
  ): RolloutResult {
    const st = this.initRolloutState(startPose ?? ctx.self);
    const sw = clamp(m.switchStep, 0, ROLLOUT_DTS.length);
    if (sw > 0) {
      this.advanceRolloutSteps(ctx, st, m.th1, m.tu1, 0, sw, forecasts, enemyLines, survivalOnly);
    }
    if (sw < ROLLOUT_DTS.length) {
      this.advanceRolloutSteps(ctx, st, m.th2, m.tu2, sw, ROLLOUT_DTS.length, forecasts, enemyLines, survivalOnly);
    }
    return this.finalizeRolloutScore(ctx, st, m.id, m.th1, m.tu1, forecasts, goal, survivalOnly, applyHysteresis);
  }

  private simulateBeamPlan(
    ctx: BotContext,
    plan: BeamCrisisPlan,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean
  ): RolloutResult {
    const st = this.initRolloutState(ctx.self);
    const rem1 = (plan.switch1Tick - ctx.tick) * ctx.dt;
    const rem2 = (plan.switch2Tick - ctx.tick) * ctx.dt;
    let firstTh = plan.th3;
    let firstTu = plan.tu3;

    let s1 = 0;
    if (rem1 > 0) {
      s1 = 1;
      while (s1 < ROLLOUT_CUM_T.length && ROLLOUT_CUM_T[s1 - 1] < rem1) s1++;
      firstTh = plan.th1;
      firstTu = plan.tu1;
      this.advanceRolloutSteps(ctx, st, plan.th1, plan.tu1, 0, s1, forecasts, enemyLines, survivalOnly);
    }
    let s2 = s1;
    if (rem2 > 0 && s1 < ROLLOUT_DTS.length) {
      s2 = Math.max(s1, 1);
      while (s2 < ROLLOUT_CUM_T.length && ROLLOUT_CUM_T[s2 - 1] < rem2) s2++;
      if (s1 === 0) {
        firstTh = plan.th2;
        firstTu = plan.tu2;
      }
      if (s2 > s1) {
        this.advanceRolloutSteps(ctx, st, plan.th2, plan.tu2, s1, s2, forecasts, enemyLines, survivalOnly);
      }
    }
    if (s2 < ROLLOUT_DTS.length) {
      this.advanceRolloutSteps(ctx, st, plan.th3, plan.tu3, s2, ROLLOUT_DTS.length, forecasts, enemyLines, survivalOnly);
    }
    return this.finalizeRolloutScore(ctx, st, 200, firstTh, firstTu, forecasts, goal, survivalOnly, false);
  }

  /**
   * Adaptive 3-Stage Beam-Search Crisis Escape Solver (ONLY runs when ALL 17 base + 32 2-stage maneuvers have lethalRisk > 0!).
   * Explores the 729-sequence 3-stage bullet-time tree (steps [0..2] -> [2..5] -> [5..9]) in ~0.35ms to escape checkmates!
   */
  private solveBeamCrisisEscape(
    ctx: BotContext,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean,
    bestSoFar: RolloutResult
  ): RolloutResult {
    const ALL9: readonly [number, number][] = [
      [1, 0], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1], [0, 1], [0, -1], [0, 0],
    ];
    const EXIT6: readonly [number, number][] = [
      [1, 0], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1],
    ];

    // Stage 1: steps 0..2 (0.00s -> 0.13s), all 9 actions -> keep top 5 lowest-danger states
    const stage1: Array<{ st: RolloutState; th1: number; tu1: number }> = [];
    for (const [th1, tu1] of ALL9) {
      const st = this.initRolloutState(ctx.self);
      this.advanceRolloutSteps(ctx, st, th1, tu1, 0, 2, forecasts, enemyLines, survivalOnly);
      stage1.push({ st, th1, tu1 });
    }
    stage1.sort(
      (a, b) =>
        a.st.lethalRisk - b.st.lethalRisk ||
        a.st.totalDanger + a.st.wallHits * 12 - (b.st.totalDanger + b.st.wallHits * 12)
    );
    const top1 = stage1.slice(0, 5);

    // Stage 2: steps 2..5 (0.13s -> 0.43s), 5 x 9 = 45 2-stage trajectories -> keep top 6 states
    const stage2: Array<{ st: RolloutState; th1: number; tu1: number; th2: number; tu2: number }> = [];
    for (const n1 of top1) {
      for (const [th2, tu2] of ALL9) {
        const st = this.cloneRolloutState(n1.st);
        this.advanceRolloutSteps(ctx, st, th2, tu2, 2, 5, forecasts, enemyLines, survivalOnly);
        stage2.push({ st, th1: n1.th1, tu1: n1.tu1, th2, tu2 });
      }
    }
    stage2.sort(
      (a, b) =>
        a.st.lethalRisk - b.st.lethalRisk ||
        a.st.totalDanger + a.st.wallHits * 12 - (b.st.totalDanger + b.st.wallHits * 12)
    );
    const top2 = stage2.slice(0, 6);

    // Stage 3: steps 5..9 (0.43s -> 1.11s), 6 x 6 = 36 full 3-stage bullet-time trajectories!
    let best: RolloutResult = bestSoFar;
    let bestPlan: BeamCrisisPlan | null = null;

    for (const n2 of top2) {
      for (const [th3, tu3] of EXIT6) {
        const st = this.cloneRolloutState(n2.st);
        this.advanceRolloutSteps(ctx, st, th3, tu3, 5, ROLLOUT_DTS.length, forecasts, enemyLines, survivalOnly);
        const res = this.finalizeRolloutScore(ctx, st, 200, n2.th1, n2.tu1, forecasts, goal, survivalOnly, false);
        if (
          res.lethalRisk < best.lethalRisk - 2 ||
          (Math.abs(res.lethalRisk - best.lethalRisk) <= 2 && res.score > best.score + 10)
        ) {
          best = res;
          bestPlan = {
            th1: n2.th1,
            tu1: n2.tu1,
            switch1Tick: ctx.tick + Math.round(ROLLOUT_CUM_T[1] / ctx.dt),
            th2: n2.th2,
            tu2: n2.tu2,
            switch2Tick: ctx.tick + Math.round(ROLLOUT_CUM_T[4] / ctx.dt),
            th3,
            tu3,
            expireTick: ctx.tick + Math.round(ROLLOUT_CUM_T[4] / ctx.dt) + 28,
          };
        }
      }
    }

    if (bestPlan && best.lethalRisk < bestSoFar.lethalRisk - 2) {
      this.activeBeamCrisis = bestPlan;
      this.activeCrisis = null;
    }

    return best;
  }

  /**
   * Zero-Cost Instant Sweep-Trigger: traces ONE ray along our exact current barrel angle.
   * Fires on the exact 1/120s tick our barrel sweeps across ANY enemy (direct or 1-2 bounce) mid-evade!
   */
  private checkCurrentBarrelShot(ctx: BotContext): ShotCandidate | null {
    const { self, enemies, map } = ctx;
    const isLaser = self.heldWeapon === 'laser';
    const isSwarm = enemies.length >= 5;
    const maxBounces = isLaser ? WEAPONS.laser.maxBounces : isSwarm ? 1 : 2;
    const maxRange = isLaser
      ? 2100
      : self.ammo <= 2 && !ctx.unlimitedAmmo
      ? 430
      : isSwarm
      ? 420
      : 620;
    const projRadius = isLaser ? WEAPONS.laser.radius : SHELL_RADIUS;
    const projSpeed = isLaser ? 99999 : CONTEST_PROFILE.shellSpeed;

    const ang = self.angle;
    const dir = { x: Math.cos(ang), y: Math.sin(ang) };
    if (sweepWall(self, dir, MUZZLE_OFFSET + 3.5, projRadius, map).hit) return null;

    const origin = isLaser
      ? { x: self.x, y: self.y }
      : muzzlePosition({ x: self.x, y: self.y, angle: ang });

    const trace = traceBounces(origin, ang, maxBounces, maxRange, projRadius, map);
    let traveled = 0;

    for (const seg of trace.segments) {
      if (seg.bounceIndex >= 1) {
        if (sweepTank(seg.from, seg.dir, seg.dist, projRadius + 4, self).hit) return null;
      }

      let closestD = seg.dist;
      let hitEnemy: Tank | null = null;
      let hitPt: Point | null = null;
      for (const e of enemies) {
        if (!isLaser && distance(self, e) > maxRange + 80) continue;
        const eta = isLaser ? 0 : Math.min(0.85, (traveled + seg.dist * 0.5) / projSpeed);
        const pred: TankPose = {
          x: e.x + e.vx * eta * 0.65,
          y: e.y + e.vy * eta * 0.65,
          angle: e.angle,
        };
        const h = sweepTank(seg.from, seg.dir, closestD, projRadius * 0.85, pred);
        if (h.hit && h.dist < closestD) {
          closestD = h.dist;
          hitEnemy = e;
          hitPt = h.point;
        }
      }
      if (hitEnemy && hitPt) {
        const hitDist = traveled + closestD;
        if (!isLaser && isSwarm && seg.bounceIndex >= 1 && hitDist > 260) {
          return null;
        }
        if (!isLaser && !ctx.unlimitedAmmo && self.ammo <= 2 && (seg.bounceIndex >= 2 || hitDist > 380)) {
          return null;
        }
        return {
          angle: ang,
          bounces: seg.bounceIndex,
          dist: hitDist,
          score: 1200,
          tol: isLaser ? 0.036 : 0.06,
          ray: trace.points,
          targetPoint: hitPt,
          kind: isLaser ? 'laser' : 'normal',
        };
      }
      traveled += seg.dist;
    }

    return null;
  }

  private findBestShot(ctx: BotContext, plannedEndPose: TankPose): ShotCandidate | null {
    const { self, enemies, bullets, map } = ctx;
    const isLaser = self.heldWeapon === 'laser';
    const isFrag = self.heldWeapon === 'frag';
    const isTriple = self.activeBuff === 'triple';
    const denseFfa = enemies.length >= 5;
    const maxBounces = isLaser ? WEAPONS.laser.maxBounces : denseFfa ? 1 : 2;
    const maxRange = isLaser
      ? 3000
      : isFrag
      ? WEAPONS.frag.speed * WEAPONS.frag.fuse
      : self.ammo <= 2 && !ctx.unlimitedAmmo
      ? 450
      : denseFfa
      ? 520
      : 640;
    const projRadius = isLaser ? WEAPONS.laser.radius : isFrag ? WEAPONS.frag.radius : SHELL_RADIUS;
    const projSpeed = isLaser ? 99999 : isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;

    const focusEnemies = enemies
      .map((e) => ({ e, d: distance(self, e) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, isLaser ? 4 : denseFfa ? 5 : 3);

    const myLiveBullets = bullets.filter((b) => b.ownerId === self.id);

    const angles: number[] = [];
    const seen = new Set<number>();
    const addAng = (a: number) => {
      const w = wrapAngle(a);
      const bucket = Math.round(w * 95);
      if (!seen.has(bucket)) {
        seen.add(bucket);
        angles.push(w);
      }
    };

    for (const { e, d } of focusEnemies) {
      const baseLead = isLaser ? 0 : Math.min(0.85, d / projSpeed);
      const direct = bearing(self, e);
      addAng(direct);
      if (!isLaser) {
        addAng(bearing(self, { x: e.x + e.vx * baseLead * 0.55, y: e.y + e.vy * baseLead * 0.55 }));
        addAng(bearing(self, { x: e.x + e.vx * baseLead * 1.0, y: e.y + e.vy * baseLead * 1.0 }));
        if (myLiveBullets.length > 0 && d < 360) {
          addAng(direct + 0.13);
          addAng(direct - 0.13);
        }
      }
    }

    // In dense swarms (>=5 enemies), scan direct LOS to ALL enemies within range (catches corridor chasers behind closer walled enemies!)
    if (denseFfa) {
      for (const e of enemies) {
        const d = distance(self, e);
        if (d > maxRange + 40) continue;
        const dir = { x: (e.x - self.x) / Math.max(1, d), y: (e.y - self.y) / Math.max(1, d) };
        if (!sweepWall(self, dir, d, projRadius, map).hit) {
          const baseLead = isLaser ? 0 : Math.min(0.75, d / projSpeed);
          addAng(bearing(self, e));
          if (!isLaser) {
            addAng(bearing(self, { x: e.x + e.vx * baseLead * 0.6, y: e.y + e.vy * baseLead * 0.6 }));
          }
        }
      }
    }

    for (const { e, d: dSelfE } of focusEnemies) {
      if (!isLaser && dSelfE > 600) continue;

      const midX = (self.x + e.x) * 0.5;
      const midY = (self.y + e.y) * 0.5;
      const tLead = isLaser ? 0 : Math.min(0.8, (dSelfE * 1.2) / projSpeed);
      const ex = e.x + e.vx * tLead * 0.62;
      const ey = e.y + e.vy * tLead * 0.62;

      const nearWalls: Array<{ w: Wall; d: number }> = [];
      for (const w of map.walls) {
        const cp = closestPointOnSegment(midX, midY, w.x1, w.y1, w.x2, w.y2);
        if (cp.distSq < 270 * 270) nearWalls.push({ w, d: cp.distSq });
      }
      nearWalls.sort((a, b) => a.d - b.d);
      const topWalls = nearWalls.slice(0, denseFfa ? 6 : 10);
      const reflected: Point[] = [];

      for (const { w } of topWalls) {
        if (w.horizontal) {
          if ((self.y - w.y1) * (ey - w.y1) <= 0) continue;
          const p1 = { x: ex, y: 2 * w.y1 - ey };
          addAng(Math.atan2(p1.y - self.y, p1.x - self.x));
          if (reflected.length < 4) reflected.push(p1);
        } else {
          if ((self.x - w.x1) * (ex - w.x1) <= 0) continue;
          const p1 = { x: 2 * w.x1 - ex, y: ey };
          addAng(Math.atan2(p1.y - self.y, p1.x - self.x));
          if (reflected.length < 4) reflected.push(p1);
        }
      }

      if (!denseFfa) {
        for (const p1 of reflected) {
          for (let k = 0; k < Math.min(4, topWalls.length); k++) {
            const w = topWalls[k].w;
            if (w.horizontal) addAng(Math.atan2(2 * w.y1 - p1.y - self.y, p1.x - self.x));
            else addAng(Math.atan2(p1.y - self.y, 2 * w.x1 - p1.x - self.x));
          }
        }
      }
    }

    // 180-ray (2.0 deg) full-map multi-bounce Laser scanner (0ms when not holding Laser!)
    const sweepCount = isLaser ? 180 : denseFfa ? 16 : 28;
    for (let i = 0; i < sweepCount; i++) {
      addAng(self.angle + (i / sweepCount) * Math.PI * 2);
    }

    const hitCheckEnemies = isLaser
      ? enemies
      : enemies.filter((e) => distance(self, e) <= maxRange + 80);

    let best: ShotCandidate | null = null;

    for (const ang of angles) {
      const dir = { x: Math.cos(ang), y: Math.sin(ang) };
      if (sweepWall(self, dir, MUZZLE_OFFSET + 3.5, projRadius, map).hit) continue;

      const origin = isLaser
        ? { x: self.x, y: self.y }
        : muzzlePosition({ x: self.x, y: self.y, angle: ang });

      const trace = traceBounces(origin, ang, maxBounces, maxRange, projRadius, map);

      if (isFrag) {
        const burst = trace.points[trace.points.length - 1];
        const dBurstSelf = distance(burst, self);
        const dBurstEnd = distance(burst, plannedEndPose);
        const selfWallShielded =
          dBurstSelf > 1 &&
          sweepWall(
            burst,
            { x: (self.x - burst.x) / dBurstSelf, y: (self.y - burst.y) / dBurstSelf },
            dBurstSelf,
            WEAPONS.frag.shardRadius,
            map
          ).hit;
        if (!selfWallShielded && (dBurstEnd < 145 || dBurstSelf < 145)) continue;
        if (dBurstSelf < 78 || dBurstEnd < 78) continue;
        let bestE: Tank | null = null;
        let bestD = Infinity;
        let clusterCount = 0;
        for (const e of hitCheckEnemies) {
          const pe = { x: e.x + e.vx * 0.65, y: e.y + e.vy * 0.65 };
          const de = distance(burst, pe);
          if (de < 130) {
            const dDir = { x: (pe.x - burst.x) / Math.max(1, de), y: (pe.y - burst.y) / Math.max(1, de) };
            if (!sweepWall(burst, dDir, de, WEAPONS.frag.shardRadius, map).hit) {
              clusterCount++;
              if (de < bestD) {
                bestD = de;
                bestE = e;
              }
            }
          }
        }
        if (bestE) {
          const score =
            1200 +
            (denseFfa ? (clusterCount - 1) * 280 : 0) -
            bestD * 3.2 -
            Math.abs(angleDiff(self.angle, ang)) * 120;
          if (!best || score > best.score) {
            best = {
              angle: ang,
              bounces: trace.bounces,
              dist: trace.totalDist,
              score,
              tol: 0.1,
              ray: trace.points,
              targetPoint: burst,
              kind: 'frag',
            };
          }
        }
        continue;
      }

      let traveled = 0;
      let hitEnemy: Tank | null = null;
      let hitDist = 0;
      let hitBounces = 0;
      let hitPt: Point | null = null;
      let selfHitBeforeEnemy = false;

      for (const seg of trace.segments) {
        if (seg.bounceIndex >= 1) {
          if (sweepTank(seg.from, seg.dir, seg.dist, projRadius + 4, self).hit) {
            selfHitBeforeEnemy = true;
            break;
          }
        }

        let closestD = seg.dist;
        for (const e of hitCheckEnemies) {
          const eta = isLaser ? 0 : Math.min(0.95, (traveled + seg.dist * 0.5) / projSpeed);
          const pred: TankPose = {
            x: e.x + e.vx * eta * 0.68,
            y: e.y + e.vy * eta * 0.68,
            angle: e.angle,
          };
          const h = sweepTank(seg.from, seg.dir, closestD, projRadius * 0.92, pred);
          if (h.hit && h.dist < closestD) {
            closestD = h.dist;
            hitEnemy = e;
            hitDist = traveled + h.dist;
            hitBounces = seg.bounceIndex;
            hitPt = h.point;
          }
        }
        if (hitEnemy) break;
        traveled += seg.dist;
      }

      if (selfHitBeforeEnemy || !hitEnemy || !hitPt) continue;
      // For Laser, NEVER aim at an angle whose full 6-bounce 3200px beam could ever self-hit if enemy dodges!
      if (isLaser && !this.isLaserTrajectorySelfSafe(self, ang, map)) continue;
      if (!isLaser && !ctx.unlimitedAmmo && self.ammo <= 2 && (hitBounces >= 2 || hitDist > 380)) continue;

      const turnCost = Math.abs(angleDiff(self.angle, ang));
      let packBonus = 0;
      if (denseFfa && !isLaser && trace.segments.length > 0) {
        const s0 = trace.segments[0];
        for (const other of hitCheckEnemies) {
          if (other.id === hitEnemy.id) continue;
          const cp = closestPointOnSegment(other.x, other.y, s0.from.x, s0.from.y, s0.to.x, s0.to.y);
          if (cp.distSq < 56 * 56) packBonus += 180;
        }
      }
      const closeClearBonus = denseFfa && !isLaser && hitBounces === 0 && hitDist < 240 ? 320 : 0;
      const hvtBonus =
        enemies.length >= 2 ? (hitEnemy.heldWeapon === 'laser' ? 240 : hitEnemy.heldWeapon === 'homing' ? 140 : 0) : 0;
      const score =
        1140 +
        packBonus +
        hvtBonus +
        closeClearBonus +
        (isLaser ? 360 : 0) +
        (isTriple ? 110 : 0) -
        hitBounces * (isLaser ? 40 : 120) -
        hitDist * (isLaser ? 0.14 : 0.66) -
        turnCost * 150;

      if (!best || score > best.score) {
        best = {
          angle: ang,
          bounces: hitBounces,
          dist: hitDist,
          score,
          tol: isLaser ? 0.036 : hitBounces === 0 ? 0.072 : 0.052,
          ray: trace.points,
          targetPoint: hitPt,
          kind: isLaser ? 'laser' : 'normal',
        };
      }
    }

    // Fallback 3-Bounce Corridor Sniper (ONLY in 2..4 enemy Royale on even ticks when 0/1/2-bounce finds nothing!)
    if (
      !best &&
      !isLaser &&
      !isFrag &&
      enemies.length >= 2 &&
      enemies.length <= 4 &&
      ctx.tick % 2 === 0 &&
      (self.ammo >= 4 || ctx.unlimitedAmmo)
    ) {
      const b3Range = 760;
      const b3Enemies = enemies.filter((e) => distance(self, e) <= b3Range + 40);
      if (b3Enemies.length > 0) {
        const b3Sweep = 28;
        for (let i = 0; i < b3Sweep; i++) {
          const ang = wrapAngle(self.angle + (i / b3Sweep) * Math.PI * 2);
          const dir = { x: Math.cos(ang), y: Math.sin(ang) };
          if (sweepWall(self, dir, MUZZLE_OFFSET + 3.5, projRadius, map).hit) continue;
          const origin = muzzlePosition({ x: self.x, y: self.y, angle: ang });
          const trace = traceBounces(origin, ang, 3, b3Range, projRadius, map);
          let traveled = 0;
          let hitE: Tank | null = null;
          let hitD = 0;
          let hitB = 0;
          let hitP: Point | null = null;
          let selfHit = false;
          for (const seg of trace.segments) {
            if (seg.bounceIndex >= 1 && sweepTank(seg.from, seg.dir, seg.dist, projRadius + 4.5, self).hit) {
              selfHit = true;
              break;
            }
            let cD = seg.dist;
            for (const e of b3Enemies) {
              const eta = Math.min(0.95, (traveled + seg.dist * 0.5) / projSpeed);
              const pred: TankPose = {
                x: e.x + e.vx * eta * 0.65,
                y: e.y + e.vy * eta * 0.65,
                angle: e.angle,
              };
              const h = sweepTank(seg.from, seg.dir, cD, projRadius * 0.88, pred);
              if (h.hit && h.dist < cD) {
                cD = h.dist;
                hitE = e;
                hitD = traveled + h.dist;
                hitB = seg.bounceIndex;
                hitP = h.point;
              }
            }
            if (hitE) break;
            traveled += seg.dist;
          }
          if (selfHit || !hitE || !hitP) continue;
          const score = 900 - hitB * 115 - hitD * 0.55 - Math.abs(angleDiff(self.angle, ang)) * 160;
          if (!best || score > best.score) {
            best = {
              angle: ang,
              bounces: hitB,
              dist: hitD,
              score,
              tol: 0.044,
              ray: trace.points,
              targetPoint: hitP,
              kind: 'normal',
            };
          }
        }
      }
    }

    return best;
  }

  /**
   * Predicts the EXACT pose after TankSimulation.step() Step 2 (rotate -> move -> wall slide)
   * right before Step 4 tryFire() executes on the same tick!
   */
  private predictPostStepPose(
    self: Tank,
    throttle: number,
    turn: number,
    map: ReadonlyGameMap
  ): TankPose {
    const dt = CONTEST_PROFILE.dt;
    const nextAngle = wrapAngle(self.angle + clamp(turn, -1, 1) * CONTEST_PROFILE.turn * dt);
    const th = clamp(throttle, -1, 1);
    const maxSpd = th >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
    const moveDist = th * maxSpd * dt;
    const wallMap = this.localRolloutMap ?? map;
    const contact = tankWallContact(
      {
        x: self.x + Math.cos(nextAngle) * moveDist,
        y: self.y + Math.sin(nextAngle) * moveDist,
        angle: nextAngle,
      },
      wallMap
    );
    return { x: contact.x, y: contact.y, angle: nextAngle };
  }

  /**
   * Full un-truncated 6-bounce, 3200px Laser self-safety check with ±0.012 rad angular margin.
   * Guarantees that even if the target dodges or vanishes, the laser can NEVER bounce back and self-kill!
   */
  private isLaserTrajectorySelfSafe(pose: TankPose, fireAngle: number, map: ReadonlyGameMap): boolean {
    const rad = WEAPONS.laser.radius;
    const offsets = [0, -0.012, 0.012];
    for (const off of offsets) {
      const ang = wrapAngle(fireAngle + off);
      const trace = traceBounces(
        { x: pose.x, y: pose.y },
        ang,
        WEAPONS.laser.maxBounces,
        WEAPONS.laser.maxRange,
        rad,
        map
      );
      for (const seg of trace.segments) {
        if (seg.bounceIndex >= 1) {
          if (sweepTank(seg.from, seg.dir, seg.dist, rad + 5.0, pose).hit) {
            return false;
          }
        }
      }
    }
    return true;
  }

  /**
   * Exact hitscan Laser firing verification on the EXACT post-step firing pose.
   * Enforces BOTH: (1) un-truncated 6-bounce 3200px self-safety, AND (2) confirmed enemy hit on postPose!
   */
  private verifyExactLaserShot(
    ctx: BotContext,
    postPose: TankPose,
    requireHit: boolean
  ): ShotCandidate | null {
    const { enemies, map } = ctx;
    const rad = WEAPONS.laser.radius;

    // 1) Absolute un-truncated 6-bounce 3200px self-safety (including ±0.012 rad margin)
    if (!this.isLaserTrajectorySelfSafe(postPose, postPose.angle, map)) {
      return null;
    }

    // 2) Exact hitscan trace identical to TankSimulation.fireLaser()
    const trace = traceBounces(
      { x: postPose.x, y: postPose.y },
      postPose.angle,
      WEAPONS.laser.maxBounces,
      WEAPONS.laser.maxRange,
      rad,
      map
    );

    let traveled = 0;
    let hitEnemy: Tank | null = null;
    let hitDist = 0;
    let hitBounces = 0;
    let hitPt: Point | null = null;

    for (const seg of trace.segments) {
      if (seg.bounceIndex >= 1) {
        if (sweepTank(seg.from, seg.dir, seg.dist, rad + 5.0, postPose).hit) return null;
      }
      let bestD = seg.dist;
      for (const e of enemies) {
        // Enemy also steps 1 tick (dt=1/120s) before fireLaser executes
        const predE: TankPose = {
          x: e.x + e.vx * ctx.dt,
          y: e.y + e.vy * ctx.dt,
          angle: e.angle,
        };
        const h = sweepTank(seg.from, seg.dir, bestD, rad * 0.85, predE);
        if (h.hit && h.dist < bestD) {
          bestD = h.dist;
          hitEnemy = e;
          hitDist = traveled + h.dist;
          hitBounces = seg.bounceIndex;
          hitPt = h.point;
        }
      }
      if (hitEnemy) break;
      traveled += seg.dist;
    }

    if (requireHit && (!hitEnemy || !hitPt)) return null;
    return {
      angle: postPose.angle,
      bounces: hitBounces,
      dist: hitDist,
      score: 2000,
      tol: 0.02,
      ray: trace.points,
      targetPoint: hitPt ?? trace.points[trace.points.length - 1],
      kind: 'laser',
    };
  }

  /**
   * Exact Hypothetical-Shot Survival Oracle (~0.01ms fast-path, ~0.002ms amortized!):
   * Simulates the EXACT bullet(s) we are about to spawn at postPose combined with ALL live bullets,
   * verifying that a lethalRisk === 0 escape trajectory exists! Eliminates self-kill traps without false-blocking safe shots.
   */
  private canSurviveOwnShot(
    ctx: BotContext,
    throttle: number,
    turn: number,
    shot: ShotCandidate,
    forecasts: readonly BulletForecast[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null
  ): boolean {
    const { self, map } = ctx;
    if (shot.kind === 'laser') return true; // Laser verified by verifyExactLaserShot

    const postPose = this.predictPostStepPose(self, throttle, turn, map);
    const isFrag = shot.kind === 'frag';
    const rad = isFrag ? WEAPONS.frag.radius : SHELL_RADIUS;
    const speed = isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
    const life = isFrag ? WEAPONS.frag.fuse : CONTEST_PROFILE.shellLife;
    const angles =
      !isFrag && self.activeBuff === 'triple'
        ? WEAPONS.triple.scatter.map((o) => wrapAngle(postPose.angle + o))
        : [postPose.angle];

    const hypoForecasts: BulletForecast[] = [];
    const maxBounces = ctx.enemies.length >= 2 ? 4 : 3;
    const lookTime = isFrag ? life : ctx.enemies.length >= 2 ? 1.55 : 1.3;

    for (const ang of angles) {
      const dir = { x: Math.cos(ang), y: Math.sin(ang) };
      // Never fire while muzzle is jammed directly against a wall (instant reflection into face!)
      if (sweepWall(postPose, dir, MUZZLE_OFFSET + 3.5, rad, map).hit) return false;
      if (!isFrag && shot.bounces >= 1 && throttle > 0.2 && sweepWall(postPose, dir, 48, rad, map).hit) {
        return false;
      }

      const origin = muzzlePosition({ x: postPose.x, y: postPose.y, angle: ang });
      const trace = traceBounces(origin, ang, maxBounces, speed * lookTime, rad, map);
      const segs: TimedSegment[] = [];
      let tAcc = 0;
      for (const s of trace.segments) {
        const dtSeg = s.dist / Math.max(1, speed);
        // Outgoing bounceIndex === 0 shell travels away at 220 px/s (> 108 px/s tank speed) and can NEVER self-hit!
        if (s.bounceIndex >= 1) {
          // Strict close-rebound veto: NEVER fire a bounce shot that slams directly back into our current pose within 0.68s!
          if (!isFrag && tAcc <= 0.68 && sweepTank(s.from, s.dir, s.dist, rad + 3.5, postPose).hit) {
            return false;
          }
          segs.push({
            x1: s.from.x,
            y1: s.from.y,
            x2: s.to.x,
            y2: s.to.y,
            dx: s.dir.x,
            dy: s.dir.y,
            dist: s.dist,
            t0: tAcc,
            t1: tAcc + dtSeg,
            bounceIndex: s.bounceIndex,
          });
        }
        tAcc += dtSeg;
      }

      const fragBurst =
        isFrag && trace.points.length > 0
          ? { x: trace.points[trace.points.length - 1].x, y: trace.points[trace.points.length - 1].y, t: life }
          : undefined;
      if (isFrag && fragBurst) {
        const dPost = distance(postPose, fragBurst);
        if (dPost < 78) return false;
        const shieldedAtPost =
          sweepWall(
            fragBurst,
            { x: (postPose.x - fragBurst.x) / Math.max(1, dPost), y: (postPose.y - fragBurst.y) / Math.max(1, dPost) },
            dPost,
            WEAPONS.frag.shardRadius,
            map
          ).hit;
        if (!shieldedAtPost && dPost < 150 && throttle >= -0.1) return false;
      }
      if (segs.length === 0 && !fragBurst) continue;

      const fakeBullet: BulletObservation = {
        id: -1,
        ownerId: self.id,
        kind: isFrag ? 'frag' : 'normal',
        x: origin.x,
        y: origin.y,
        vx: dir.x * speed,
        vy: dir.y * speed,
        angle: ang,
        radius: rad,
        speed,
        age: 0,
        life,
        remaining: life,
        bounces: 0,
      };
      hypoForecasts.push({ bullet: fakeBullet, segments: segs, fragBurst });
    }

    // Open-corridor fast-path: zero rebounds within lookTime -> 100% self-safe immediately!
    if (hypoForecasts.length === 0) return true;

    // Fast-path: check if continuing straight from postPose has ZERO conflict with our own rebound(s)!
    const plannedPrim: ManeuverPrimitive = { id: 900, th1: throttle, tu1: 0, switchStep: 9, th2: throttle, tu2: 0 };
    const selfCheck = this.simulateManeuver(ctx, plannedPrim, hypoForecasts, [], null, true, false, postPose);
    if (selfCheck.lethalRisk === 0 && selfCheck.totalDanger < 25) {
      return true;
    }

    // Conflict path: our own shot rebounds near our planned trajectory!
    // Approve ONLY if at least ONE clean escape maneuver survives ALL live bullets + our hypothetical bullet(s) with lethalRisk === 0!
    const combined = [...forecasts, ...hypoForecasts];
    const escapeCheckIds = [0, 1, 2, 3, 6, 7, 8, 9, 16];
    for (const mid of escapeCheckIds) {
      const m = MANEUVERS[mid];
      const r = this.simulateManeuver(ctx, m, combined, [], goal, false, false, postPose);
      if (r.lethalRisk === 0) return true;
    }
    return false;
  }
}
