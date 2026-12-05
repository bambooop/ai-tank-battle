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
  id: 'gemini',
  name: 'Gemini 4 Neon XHigh',
  shortName: 'Gemini 4 Neon',
  subtitle: 'XHigh',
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
  readonly segments: readonly { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }[];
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

const HELD_RANK: Record<HeldWeaponType, number> = {
  laser: 4,
  homing: 3,
  frag: 2,
  mine: 1,
};

const DUEL_PICKUP_VALUE: Record<WeaponType, number> = {
  laser: 1.15,
  shield: 1.0,
  homing: 0.94,
  triple: 0.88,
  rapid: 0.85,
  frag: 0.72,
  mine: 0.45,
};

const ROYALE_PICKUP_VALUE: Record<WeaponType, number> = {
  shield: 1.48,
  laser: 1.22,
  homing: 1.02,
  triple: 0.85,
  frag: 0.78,
  rapid: 0.72,
  mine: 0.62,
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
 * Gemini 4 Neon XHigh (V6) — Unified Pareto-Optimal Duel + Multi-Tank FFA Engine.
 *
 *   1. Full 5-Bounce 2.2s Spatiotemporal Bullet Oracle (auto-prunes cleanly ONLY in >32 bullet storms)
 *   2. 21 Unified Compound OBB Rollout Primitives (J-Hooks, Pivot-Dash, S-Curve Crossfire Breaks)
 *      with zero-chatter multi-tick commitment & hysteresis
 *   3. 200-Cell Safe-Zone Heatmap for multi-tank FFA (4-way & 1v20) with instant 1v1 Predator handoff
 *   4. Power-Up Tier Protection (never overwrites Laser/Homing) + Dynamic FFA Shield Priority
 *   5. Analytical Mirror-Image 0/1/2-Bounce Sniper + 6-Bounce Laser + Zero-Stalemate Doorway Breaker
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

  private bfsCache = new Map<number, Int16Array>();
  private lastMapRef: ReadonlyGameMap | null = null;
  private cachedShot: { tick: number; shot: ShotCandidate | null } = { tick: -99, shot: null };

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
    this.bfsCache.clear();
    this.lastMapRef = null;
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

    // Break true 120s corner stalemates ONLY when frozen > 5.0s with no active firefight!
    if (this.progressAnchor.x < 0 || distance(self, this.progressAnchor) > 48) {
      this.progressAnchor = { x: self.x, y: self.y };
      this.progressAnchorTick = ctx.tick;
    } else if (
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

    // 1) Full 5-bounce, 2.2s spatiotemporal bullet oracle (auto-pruned ONLY when >32 bullets!)
    const forecasts = this.buildBulletForecasts(ctx);
    const enemyLines = this.buildEnemySightLines(ctx);

    // 2) Victory grace survival (enemies === 0)
    if (enemies.length === 0) {
      const safe = this.evaluateRollouts(ctx, forecasts, [], null, true, true);
      this.lastManeuverId = safe.maneuverId;
      return this.emitMove(safe.throttle, safe.turn, false, safe.totalDanger > 0 ? 3 : 5, {
        mode: safe.totalDanger > 0 ? 'NEON_VICTORY_DODGE' : 'NEON_VICTORY',
        evadeVector:
          safe.totalDanger > 0
            ? { from: { x: self.x, y: self.y }, to: safe.endPose }
            : undefined,
      });
    }

    // 3) Strategic movement goal (Safe-Zone Heatmap when >=2 enemies; full Predator Hunt in 1v1!)
    const goal = this.selectStrategicGoal(ctx, isUnstucking);

    // 4) Unified 21-maneuver OBB rollout (includes J-Hooks & S-Curves with full hysteresis!)
    const bestMove = this.evaluateRollouts(ctx, forecasts, enemyLines, goal, false, !isUnstucking);
    this.lastManeuverId = bestMove.maneuverId;

    // 5) Special instant weapons (Homing with 95px guard; tactical Mine at chokes & anti-chase)
    const canFire =
      self.fireCooldown <= 0 &&
      (self.heldWeapon !== null || self.ammo > 0 || ctx.unlimitedAmmo);

    if (self.heldWeapon === 'homing' && canFire) {
      const dir = { x: Math.cos(self.angle), y: Math.sin(self.angle) };
      if (!sweepWall(self, dir, 95, WEAPONS.homing.radius + 3, map).hit) {
        this.lastShotTick = ctx.tick;
        return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
          mode: 'NEON_HOMING',
          pathPoints: goal.pathPoints,
        });
      }
    }

    if (self.heldWeapon === 'mine' && canFire && ctx.tick - this.lastMineTick > 105) {
      const nearestD = Math.min(...enemies.map((e) => distance(self, e)));
      const tailBlocked = sweepWall(
        self,
        { x: -Math.cos(self.angle), y: -Math.sin(self.angle) },
        28,
        8,
        map
      ).hit;
      const myCell = cellAt(self, map);
      const isJunction = neighbors(myCell.col, myCell.row, map).length >= 3;
      const nearPickup = ctx.pickups.some((p) => distance(self, p) < 42);
      const shouldDropMine =
        !tailBlocked &&
        bestMove.throttle > 0.3 &&
        bestMove.lethalRisk === 0 &&
        ((nearestD < 220 && nearestD > 55) || (isJunction && nearestD < 360) || nearPickup);

      if (shouldDropMine) {
        this.lastMineTick = ctx.tick;
        this.lastShotTick = ctx.tick;
        return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
          mode: 'NEON_MINE',
          pathPoints: goal.pathPoints,
        });
      }
    }

    // 6) Analytical mirror bank-shot solver (top 3 enemies pruned in dense FFA)
    let shot: ShotCandidate | null = null;
    if (canFire || self.fireCooldown <= 0.12) {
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
        : self.ammo >= 5 || ctx.unlimitedAmmo
        ? 22
        : 32;

    // 7) Opportunistic instant shot when already aligned (works mid-evade & mid-1v20!)
    const rushing = ctx.tick < this.rushUntilTick || isUnstucking;
    if (shot && canFire && ctx.tick - this.lastShotTick >= minShotGap) {
      const err = angleDiff(self.angle, shot.angle);
      if (Math.abs(err) <= shot.tol && this.isImmediateFireSafe(ctx, self.angle, shot)) {
        this.recordShot(ctx);
        return this.emitMove(bestMove.throttle, bestMove.turn, true, 1, {
          mode:
            shot.kind === 'laser'
              ? `NEON_LASER_B${shot.bounces}`
              : shot.kind === 'frag'
              ? 'NEON_FRAG_FIRE'
              : `NEON_FIRE_B${shot.bounces}`,
          aimRays: [shot.ray],
          targetPoint: shot.targetPoint,
        });
      }
    }

    // 8) Strict Zero-Lethal-Risk Whip-Snipe!
    const allowAimThisShot =
      shot !== null &&
      (!rushing || shot.kind === 'laser' || shot.bounces === 0 || (shot.bounces === 1 && shot.dist < 260));

    if (allowAimThisShot && shot && (canFire || self.fireCooldown <= 0.1)) {
      const err = angleDiff(self.angle, shot.angle);
      const snapLimit =
        shot.kind === 'laser'
          ? Math.PI
          : enemies.length >= 8
          ? 0.68 // Stay agile in opening 21-tank storm; take quick kills without halting!
          : enemies.length >= 4
          ? 1.05
          : shot.bounces <= 1
          ? Math.PI
          : 1.1;

      if (Math.abs(err) <= snapLimit) {
        const snapTurn = clamp(err / TURN_STEP, -1, 1);
        const turnSteps = Math.max(1, Math.min(5, Math.ceil(Math.abs(err) / (CONTEST_PROFILE.turn * 0.08))));

        const aimManeuvers: ManeuverPrimitive[] = [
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

        // Proven strict survival discipline: aim ONLY when lethalRisk === 0 (or laser instant-win)!
        const safeToAim =
          bestAim !== null &&
          (bestAim.lethalRisk === 0 ||
            (shot.kind === 'laser' && bestAim.lethalRisk <= bestMove.lethalRisk + 2));

        if (safeToAim && bestAim) {
          const fireNow =
            canFire &&
            ctx.tick - this.lastShotTick >= minShotGap &&
            Math.abs(err) <= shot.tol * 1.15 &&
            this.isImmediateFireSafe(ctx, self.angle, shot);
          if (fireNow) this.recordShot(ctx);

          const commitTicks = fireNow || Math.abs(err) < 0.18 ? 1 : 2;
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

    // 9) Committed multi-tick rollout execution
    const commitTicks = bestMove.lethalRisk > 0 ? 2 : bestMove.totalDanger > 5 ? 3 : 4;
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
   * Full 5-bounce, 2.2s spatiotemporal bullet oracle.
   * Preserves 100% full 5-bounce accuracy in 1v1 and 4-way; prunes ONLY in >32 bullet storms (1v20)!
   */
  private buildBulletForecasts(ctx: BotContext): BulletForecast[] {
    const { self, bullets, map } = ctx;
    if (bullets.length === 0) return [];

    const stormMode = bullets.length > 32;
    const scored: Array<{ b: BulletObservation; dist: number }> = [];
    for (const b of bullets) {
      const lookTime = Math.min(2.2, b.remaining);
      if (lookTime <= 0.01) continue;
      const d = distance(self, b);
      if (d > b.speed * lookTime + 145) continue;
      scored.push({ b, dist: d });
    }

    if (stormMode && scored.length > 28) {
      scored.sort((a, b) => a.dist - b.dist);
      scored.length = 28;
    }

    const maxBounces = stormMode ? 3 : 5;
    const out: BulletForecast[] = [];

    for (const { b } of scored) {
      const lookTime = Math.min(stormMode ? 1.6 : 2.2, b.remaining);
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
      const trace = traceBounces(origin, e.angle, isLaser ? 3 : 1, isLaser ? 920 : 390, SHELL_RADIUS, map);
      const ready = e.fireCooldown <= 0.14 ? 1.0 : 0.45;
      out.push({
        threatWeight: (isLaser ? 3.4 : e.activeBuff === 'triple' ? 1.6 : 1.15) * ready,
        segments: trace.segments.map((s) => ({
          x1: s.from.x,
          y1: s.from.y,
          x2: s.to.x,
          y2: s.to.y,
        })),
      });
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
  } {
    const { self, enemies, pickups, bullets, map } = ctx;
    const myCell = cellAt(self, map);
    const myIdx = myCell.row * map.cols + myCell.col;
    const myField = this.getBfsField(myCell, map);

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
      const safeCell = this.pickSafeZoneCell(ctx, myField, enemies, bullets, map);
      targetCell = safeCell;
      targetDistField = this.getBfsField(safeCell, map);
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

    const enemyHasLaser = enemies.some((e) => e.heldWeapon === 'laser');
    const preferStandoff = !bestPickup && (enemies.length >= 2 || enemyHasLaser || self.ammo <= 1);

    return {
      mode,
      waypoint,
      pathPoints,
      targetDistField,
      nearestEnemy,
      preferStandoff,
      isUnstucking: false,
    };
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
        let score = exits === 1 ? -55 : exits === 2 ? 4 : exits === 3 ? 16 : 22;
        score -= mySteps * 3.8;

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

  private simulateManeuver(
    ctx: BotContext,
    m: ManeuverPrimitive,
    forecasts: readonly BulletForecast[],
    enemyLines: readonly EnemySightLine[],
    goal: ReturnType<GeminiContestant['selectStrategicGoal']> | null,
    survivalOnly: boolean,
    applyHysteresis: boolean
  ): RolloutResult {
    const { self, mines, pickups, enemies, map } = ctx;
    let x = self.x;
    let y = self.y;
    let angle = self.angle;
    let tPrev = 0;

    let lethalRisk = 0;
    let totalDanger = 0;
    let wallHits = 0;
    let lineExposure = 0;
    let pickupOverwritePenalty = 0;

    const myHeldRank = self.heldWeapon ? HELD_RANK[self.heldWeapon] : 0;

    for (let s = 0; s < ROLLOUT_DTS.length; s++) {
      const dt = ROLLOUT_DTS[s];
      const tNow = tPrev + dt;
      const th = s < m.switchStep ? m.th1 : m.th2;
      const tu = s < m.switchStep ? m.tu1 : m.tu2;

      const prevX = x;
      const prevY = y;
      const prevAngle = angle;

      angle = wrapAngle(angle + tu * CONTEST_PROFILE.turn * dt);
      const spd = th >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
      const contact = tankWallContact(
        { x: x + Math.cos(angle) * th * spd * dt, y: y + Math.sin(angle) * th * spd * dt, angle },
        map
      );
      x = contact.x;
      y = contact.y;
      if (contact.hit) wallHits++;

      const pose: TankPose = { x, y, angle };
      const midPose: TankPose = {
        x: (prevX + x) * 0.5,
        y: (prevY + y) * 0.5,
        angle: wrapAngle(prevAngle + angleDiff(prevAngle, angle) * 0.5),
      };

      // 1) Continuous 2-point Rotated-OBB spatiotemporal bullet check
      for (const f of forecasts) {
        const b = f.bullet;
        if (b.ownerId === self.id && b.age + tNow < CONTEST_PROFILE.selfHitGrace + 0.02) continue;

        for (const seg of f.segments) {
          if (seg.t1 < tPrev - 0.02 || seg.t0 > tNow + 0.05) continue;

          const ta = Math.max(tPrev - 0.015, seg.t0);
          const tb = Math.min(tNow + 0.035, seg.t1);
          const d0 = Math.max(0, (ta - seg.t0) * b.speed);
          const d1 = Math.min(seg.dist, (tb - seg.t0) * b.speed);
          const bx1 = seg.x1 + seg.dx * d0;
          const by1 = seg.y1 + seg.dy * d0;
          const bx2 = seg.x1 + seg.dx * d1;
          const by2 = seg.y1 + seg.dy * d1;

          const cp = closestPointOnSegment(x, y, bx1, by1, bx2, by2);
          if (cp.distSq > (TANK_BOUND_RADIUS + b.radius + 14) ** 2) continue;

          const gapEnd = pointToTankObbDist(cp.x, cp.y, pose) - b.radius;
          const cpMid = closestPointOnSegment(midPose.x, midPose.y, bx1, by1, bx2, by2);
          const gapMid = pointToTankObbDist(cpMid.x, cpMid.y, midPose) - b.radius;
          const gap = gapEnd < gapMid ? gapEnd : gapMid;

          if (gap <= 3.5) {
            const pen = 320 / (tNow + 0.1);
            totalDanger += pen;
            if (tNow <= 0.78) lethalRisk += pen;
          } else if (gap < 12.0) {
            const frac = (12.0 - gap) / 8.5;
            const pen = (46 * frac * frac) / (tNow + 0.2);
            totalDanger += pen;
            if (tNow <= 0.55 && gap < 6.5) lethalRisk += pen * 0.45;
          }
        }

        if (f.fragBurst && tNow >= f.fragBurst.t - 0.18) {
          const df = Math.hypot(x - f.fragBurst.x, y - f.fragBurst.y);
          if (df < 125) {
            const blocked = sweepWall(
              { x: f.fragBurst.x, y: f.fragBurst.y },
              { x: (x - f.fragBurst.x) / Math.max(1, df), y: (y - f.fragBurst.y) / Math.max(1, df) },
              df,
              2.5,
              map
            ).hit;
            if (!blocked) {
              const pen = ((125 - df) * 2.1) / (tNow + 0.18);
              totalDanger += pen;
              if (tNow <= 0.75) lethalRisk += pen;
            }
          }
        }
      }

      // 2) Mines
      for (const mine of mines) {
        if (!mine.armed && mine.armRemaining > tNow + 0.12) continue;
        const dm = Math.hypot(x - mine.x, y - mine.y);
        if (dm < mine.blastRadius + 6) {
          const pen = 260 / (tNow + 0.12);
          totalDanger += pen;
          lethalRisk += pen;
        } else if (dm < mine.blastRadius + 24) {
          totalDanger += ((mine.blastRadius + 24 - dm) * 2.8) / (tNow + 0.22);
        }
      }

      // 3) Avoid accidentally overwriting a superior held weapon (Laser / Homing)!
      if (myHeldRank >= 3 && pickups.length > 0 && s <= 5) {
        for (const p of pickups) {
          if (isHeldWeapon(p.type) && HELD_RANK[p.type] < myHeldRank) {
            if (Math.hypot(x - p.x, y - p.y) < TANK_HALF_WIDTH + CONTEST_PROFILE.pickup.radius + 3) {
              pickupOverwritePenalty += 95;
            }
          }
        }
      }

      // 4) Enemy sightline pre-dodge
      if (!survivalOnly && s <= 4) {
        for (const line of enemyLines) {
          for (const seg of line.segments) {
            const cp = closestPointOnSegment(x, y, seg.x1, seg.y1, seg.x2, seg.y2);
            if (cp.distSq > (TANK_BOUND_RADIUS + 14) ** 2) continue;
            const gap = pointToTankObbDist(cp.x, cp.y, pose);
            if (gap < 11) {
              lineExposure += ((11 - gap) / 11) * line.threatWeight * 5.0;
              break;
            }
          }
        }
      }

      tPrev = tNow;
    }

    const endCell = cellAt({ x, y }, map);
    const exits = neighbors(endCell.col, endCell.row, map).length;
    const headroom = exits * (forecasts.length > 0 ? 9.0 : 2.0);
    const cellCtr = cellCenter(endCell.col, endCell.row, map);
    const wallCenterBias = goal?.isUnstucking ? 0 : -Math.hypot(x - cellCtr.x, y - cellCtr.y) * 0.42;

    let goalScore = 0;
    if (!survivalOnly && goal) {
      const progress = distance(self, goal.waypoint) - Math.hypot(x - goal.waypoint.x, y - goal.waypoint.y);
      const startCell = cellAt(self, map);
      const startBfs = goal.targetDistField[startCell.row * map.cols + startCell.col];
      const endBfs = goal.targetDistField[endCell.row * map.cols + endCell.col];
      const bfsProgress = startBfs >= 0 && endBfs >= 0 ? (startBfs - endBfs) * 34 : 0;
      const align = Math.cos(angleDiff(angle, bearing({ x, y }, goal.waypoint))) * 14;

      goalScore = progress * (goal.isUnstucking ? 2.4 : 1.4) + bfsProgress + align;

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
    }

    let inertiaBonus = 0;
    if (applyHysteresis) {
      if (m.id === this.lastManeuverId) inertiaBonus += 18;
      if (m.th1 !== 0 && Math.sign(m.th1) === Math.sign(this.lastThrottle)) inertiaBonus += 14;
      if (m.tu1 !== 0 && Math.sign(m.tu1) === Math.sign(this.lastTurn)) inertiaBonus += 6;
    }

    const stopPenalty = m.th1 === 0 && m.tu1 === 0 ? 45 : 0;

    const score =
      -totalDanger * 62 -
      lineExposure * 4.5 -
      wallHits * (goal?.isUnstucking ? 8 : 20) -
      pickupOverwritePenalty +
      headroom +
      wallCenterBias +
      goalScore +
      inertiaBonus -
      stopPenalty;

    return {
      maneuverId: m.id,
      throttle: m.th1,
      turn: m.tu1,
      score,
      lethalRisk,
      totalDanger,
      endPose: { x, y, angle },
    };
  }

  private findBestShot(ctx: BotContext, plannedEndPose: TankPose): ShotCandidate | null {
    const { self, enemies, bullets, map } = ctx;
    const isLaser = self.heldWeapon === 'laser';
    const isFrag = self.heldWeapon === 'frag';
    const isTriple = self.activeBuff === 'triple';
    const denseFfa = enemies.length >= 5;
    const maxBounces = isLaser ? WEAPONS.laser.maxBounces : denseFfa ? 1 : 2;
    const maxRange = isLaser
      ? 1900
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
      .slice(0, isLaser ? 4 : 3);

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

    const sweepCount = isLaser ? 72 : denseFfa ? 16 : 28;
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
        if (distance(burst, plannedEndPose) < 115 || distance(burst, self) < 115) continue;
        let bestE: Tank | null = null;
        let bestD = Infinity;
        for (const e of hitCheckEnemies) {
          const pe = { x: e.x + e.vx * 0.65, y: e.y + e.vy * 0.65 };
          const de = distance(burst, pe);
          if (de < 130 && de < bestD) {
            const dDir = { x: (pe.x - burst.x) / Math.max(1, de), y: (pe.y - burst.y) / Math.max(1, de) };
            if (!sweepWall(burst, dDir, de, WEAPONS.frag.shardRadius, map).hit) {
              bestD = de;
              bestE = e;
            }
          }
        }
        if (bestE) {
          const score = 1200 - bestD * 3.2 - Math.abs(angleDiff(self.angle, ang)) * 120;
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
      if (!isLaser && !ctx.unlimitedAmmo && self.ammo <= 2 && (hitBounces >= 2 || hitDist > 380)) continue;

      const turnCost = Math.abs(angleDiff(self.angle, ang));
      const score =
        1140 +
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

    return best;
  }

  private isImmediateFireSafe(ctx: BotContext, fireAngle: number, shot: ShotCandidate): boolean {
    const { self, map } = ctx;
    const isLaser = shot.kind === 'laser';
    const rad = isLaser ? WEAPONS.laser.radius : SHELL_RADIUS;
    const angles =
      shot.kind === 'normal' && self.activeBuff === 'triple'
        ? WEAPONS.triple.scatter.map((o) => wrapAngle(fireAngle + o))
        : [fireAngle];

    for (const ang of angles) {
      const dir = { x: Math.cos(ang), y: Math.sin(ang) };
      if (sweepWall(self, dir, MUZZLE_OFFSET + 3.5, rad, map).hit) return false;

      const origin = isLaser
        ? { x: self.x, y: self.y }
        : muzzlePosition({ x: self.x, y: self.y, angle: ang });

      const checkDist = isLaser
        ? Math.min(shot.dist + 20, WEAPONS.laser.maxRange)
        : Math.max(Math.min(shot.dist, 420), CONTEST_PROFILE.shellSpeed * 0.6);

      const trace = traceBounces(origin, ang, isLaser ? WEAPONS.laser.maxBounces : 2, checkDist, rad, map);
      for (const seg of trace.segments) {
        if (seg.bounceIndex >= 1) {
          if (sweepTank(seg.from, seg.dir, seg.dist, rad + 3.5, self).hit) return false;
        }
      }
    }

    return true;
  }
}
