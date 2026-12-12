import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import {
  CONTEST_PROFILE,
  MUZZLE_OFFSET,
  SHELL_RADIUS,
  TANK_BOUND_RADIUS,
  TANK_CORNER_RADIUS,
  TANK_HALF_LENGTH,
  TANK_HALF_WIDTH,
  WEAPONS,
} from '../../engine/rules.ts';
import {
  closestPointOnSegment,
  muzzlePosition,
  sweepTank,
  sweepWall,
} from '../../engine/geometry.ts';
import {
  angleDiff,
  bearing,
  clamp,
  distance,
  wrapAngle,
} from '../../engine/math.ts';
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
  PickupObservation,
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
  subtitle: 'V13.2',
  color: '#8f44d8',
};

const EPS = 1e-6;
const WALL_HX = TANK_HALF_LENGTH - TANK_CORNER_RADIUS;
const WALL_HY = TANK_HALF_WIDTH - TANK_CORNER_RADIUS;
const WALL_CANDS = new Float64Array(10);

interface BoxWall {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

interface IndexedWall {
  readonly wall: Wall;
  readonly idx: number;
  readonly horiz: boolean;
  readonly c: number;
  readonly min: number;
  readonly max: number;
}

interface FastBounceSeg {
  readonly from: Point;
  readonly to: Point;
  readonly dir: Point;
  readonly dist: number;
  readonly bounceIndex: number;
}

interface FastBounceTrace {
  readonly points: Point[];
  readonly segments: FastBounceSeg[];
  readonly totalDist: number;
  readonly bounces: number;
}

interface TimedSeg {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly dx: number;
  readonly dy: number;
  readonly dist: number;
  readonly t0: number;
  readonly t1: number;
  readonly bounceIndex: number;
}

interface BulletOracle {
  readonly bullet: BulletObservation;
  readonly segs: readonly TimedSeg[];
  readonly fragBurst?: { readonly x: number; readonly y: number; readonly t: number };
}

interface SightHazard {
  readonly weight: number;
  readonly isLaser: boolean;
  readonly isFan: boolean;
  readonly segs: readonly {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  }[];
}

interface ActiveBulletSeg {
  readonly x1: number;
  readonly y1: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly bvx: number;
  readonly bvy: number;
  readonly t0: number;
  readonly t1: number;
  readonly radius: number;
  readonly pad: number;
  readonly padSq: number;
  readonly minSelfT: number; // <0 if enemy bullet, else minimum tNow when self can be hit
}

interface ActiveFragBurst {
  readonly x: number;
  readonly y: number;
  readonly t: number;
}

interface ActiveSightSeg {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly weight: number;
  readonly isLaser: boolean;
  readonly isFan: boolean;
}

interface ActiveChargingSeg {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly radius: number;
  readonly remaining: number;
}

interface RolloutCache {
  readonly bSegs: readonly ActiveBulletSeg[];
  readonly frags: readonly ActiveFragBurst[];
  readonly sSegs: readonly ActiveSightSeg[];
  readonly cSegs: readonly ActiveChargingSeg[];
}

interface HomingState {
  x: number;
  y: number;
  angle: number;
  speed: number;
  radius: number;
  remaining: number;
}

interface EnemyTrack {
  readonly enemy: Tank;
  readonly poses: readonly TankPose[];
}

interface ShotPlan {
  readonly angle: number;
  readonly bounces: number;
  readonly dist: number;
  readonly score: number;
  readonly tol: number;
  readonly ray: readonly Point[];
  readonly targetPoint: Point;
  readonly kind: 'normal' | 'laser' | 'frag' | 'railgun' | 'homing';
  readonly targetEnemyId: string;
  readonly isPincer?: boolean;
}

interface Primitive {
  readonly id: number;
  readonly th1: number;
  readonly tu1: number;
  readonly switchStep: number;
  readonly th2: number;
  readonly tu2: number;
  readonly isAim?: boolean;
  readonly aimAngle?: number;
  readonly pursueMode?: 'fwd' | 'pivot' | 'rev';
}

interface SimState {
  x: number;
  y: number;
  angle: number;
  tPrev: number;
  lethal: number;
  direct: number;
  graze: number;
  total: number;
  wallHits: number;
  lineExp: number;
  grabbedTargetPickup: boolean;
  overwritePen: number;
  earlyDist: number;
  homings?: HomingState[];
}

interface EvalResult {
  readonly id: number;
  readonly th: number;
  readonly tu: number;
  readonly score: number;
  readonly lethal: number;
  readonly direct: number;
  readonly total: number;
  readonly endPose: TankPose;
  readonly isAim: boolean;
}

interface BeamPlan {
  readonly th1: number;
  readonly tu1: number;
  readonly sw1Tick: number;
  readonly th2: number;
  readonly tu2: number;
  readonly sw2Tick: number;
  readonly th3: number;
  readonly tu3: number;
  readonly expireTick: number;
}

interface GoalPlan {
  readonly mode: string;
  readonly waypoint: Point;
  readonly pathPoints: Point[];
  readonly distField: Int16Array;
  readonly nearestEnemy: Tank;
  readonly targetPickup: PickupObservation | null;
  readonly preferStandoff: boolean;
  readonly isSwarm: boolean;
  readonly swarmEnemyBfs?: Int16Array;
  readonly swarmBulletHeat?: Float32Array;
}

const TURN_STEP = CONTEST_PROFILE.turn * CONTEST_PROFILE.dt;
const PICKUP_GRAB_RADIUS = TANK_HALF_WIDTH + CONTEST_PROFILE.pickup.radius - 0.5; // 28.0px (exact engine is 28.5px)
const ROLL_DTS = [0.06, 0.07, 0.08, 0.1, 0.12, 0.14, 0.16, 0.18, 0.2] as const; // 1.11s crisp horizon
const ROLL_CUM = [0.06, 0.13, 0.21, 0.31, 0.43, 0.57, 0.73, 0.91, 1.11] as const;
const TRACK_T = [0.0, 0.18, 0.36, 0.58, 0.84, 1.12] as const;

/** Strictly temporally-consistent base motion primitives (zero receding-horizon Zeno chatter!) */
const BASE_PRIMS: readonly Primitive[] = [
  { id: 0, th1: 1, tu1: 0, switchStep: 9, th2: 1, tu2: 0 },
  { id: 1, th1: -1, tu1: 0, switchStep: 9, th2: -1, tu2: 0 },
  { id: 2, th1: 1, tu1: 0.45, switchStep: 9, th2: 1, tu2: 0.45 },
  { id: 3, th1: 1, tu1: -0.45, switchStep: 9, th2: 1, tu2: -0.45 },
  { id: 4, th1: -1, tu1: 0.45, switchStep: 9, th2: -1, tu2: 0.45 },
  { id: 5, th1: -1, tu1: -0.45, switchStep: 9, th2: -1, tu2: -0.45 },
  { id: 6, th1: 1, tu1: 1, switchStep: 3, th2: 1, tu2: 0 },
  { id: 7, th1: 1, tu1: -1, switchStep: 3, th2: 1, tu2: 0 },
  { id: 8, th1: -1, tu1: 1, switchStep: 3, th2: -1, tu2: 0 },
  { id: 9, th1: -1, tu1: -1, switchStep: 3, th2: -1, tu2: 0 },
  { id: 10, th1: 1, tu1: 1, switchStep: 4, th2: 1, tu2: 0 },
  { id: 11, th1: 1, tu1: -1, switchStep: 4, th2: 1, tu2: 0 },
  { id: 12, th1: 0, tu1: 1, switchStep: 4, th2: 1, tu2: 0 },
  { id: 13, th1: 0, tu1: -1, switchStep: 4, th2: 1, tu2: 0 },
  { id: 14, th1: 1, tu1: 1, switchStep: 2, th2: 1, tu2: 0 },
  { id: 15, th1: 1, tu1: -1, switchStep: 2, th2: 1, tu2: 0 },
  { id: 16, th1: 0, tu1: 0, switchStep: 9, th2: 0, tu2: 0 },
];

/** Crisis-only 2-stage escapes (expanded ONLY when ALL base primitives have lethal > 0!) */
const CRISIS_PRIMS: readonly Primitive[] = [
  { id: 20, th1: 1, tu1: 0, switchStep: 2, th2: 1, tu2: 1 },
  { id: 21, th1: 1, tu1: 0, switchStep: 2, th2: 1, tu2: -1 },
  { id: 22, th1: 1, tu1: 0, switchStep: 3, th2: 1, tu2: 1 },
  { id: 23, th1: 1, tu1: 0, switchStep: 3, th2: 1, tu2: -1 },
  { id: 24, th1: -1, tu1: 0, switchStep: 2, th2: -1, tu2: 1 },
  { id: 25, th1: -1, tu1: 0, switchStep: 2, th2: -1, tu2: -1 },
  { id: 26, th1: -1, tu1: 0, switchStep: 3, th2: -1, tu2: 1 },
  { id: 27, th1: -1, tu1: 0, switchStep: 3, th2: -1, tu2: -1 },
  { id: 28, th1: 1, tu1: 1, switchStep: 5, th2: 1, tu2: 0 },
  { id: 29, th1: 1, tu1: -1, switchStep: 5, th2: 1, tu2: 0 },
  { id: 30, th1: -1, tu1: 1, switchStep: 5, th2: -1, tu2: 0 },
  { id: 31, th1: -1, tu1: -1, switchStep: 5, th2: -1, tu2: 0 },
  { id: 32, th1: -1, tu1: 1, switchStep: 9, th2: -1, tu2: 1 },
  { id: 33, th1: -1, tu1: -1, switchStep: 9, th2: -1, tu2: -1 },
  { id: 34, th1: 0, tu1: 0, switchStep: 2, th2: 1, tu2: 0 },
  { id: 35, th1: 0, tu1: 0, switchStep: 2, th2: -1, tu2: 0 },
  { id: 36, th1: 0, tu1: 0, switchStep: 2, th2: 1, tu2: 1 },
  { id: 37, th1: 0, tu1: 0, switchStep: 2, th2: 1, tu2: -1 },
  { id: 38, th1: 0, tu1: 0, switchStep: 3, th2: 1, tu2: 0 },
  { id: 39, th1: 0, tu1: 0, switchStep: 3, th2: -1, tu2: 0 },
  { id: 40, th1: 1, tu1: 1, switchStep: 3, th2: 1, tu2: -1 },
  { id: 41, th1: 1, tu1: -1, switchStep: 3, th2: 1, tu2: 1 },
  { id: 42, th1: -1, tu1: 0, switchStep: 3, th2: 1, tu2: 1 },
  { id: 43, th1: -1, tu1: 0, switchStep: 3, th2: 1, tu2: -1 },
  { id: 44, th1: 1, tu1: 0, switchStep: 3, th2: -1, tu2: 1 },
  { id: 45, th1: 1, tu1: 0, switchStep: 3, th2: -1, tu2: -1 },
  { id: 46, th1: 0, tu1: 1, switchStep: 5, th2: 1, tu2: 0 },
  { id: 47, th1: 0, tu1: -1, switchStep: 5, th2: 1, tu2: 0 },
  { id: 48, th1: 1, tu1: 1, switchStep: 9, th2: 1, tu2: 1 },
  { id: 49, th1: 1, tu1: -1, switchStep: 9, th2: 1, tu2: -1 },
];

const HELD_RANK: Record<HeldWeaponType, number> = {
  railgun: 5,
  laser: 4,
  homing: 3,
  frag: 2,
  mine: 1,
};

const DUEL_PICKUP_VAL: Record<WeaponType, number> = {
  railgun: 2.35,
  divineShield: 2.15,
  laser: 1.8,
  homing: 1.72,
  magnet: 1.68,
  shield: 1.6,
  camouflage: 1.48,
  triple: 1.15,
  rapid: 1.1,
  frag: 1.08,
  mine: 0.25,
};

const ROYALE_PICKUP_VAL: Record<WeaponType, number> = {
  divineShield: 2.4,
  railgun: 2.25,
  magnet: 1.98,
  shield: 1.88,
  homing: 1.72,
  laser: 1.68,
  camouflage: 1.62,
  frag: 1.12,
  triple: 1.05,
  rapid: 0.95,
  mine: 0.35,
};

function isHeldWeapon(w: WeaponType): w is HeldWeaponType {
  return w === 'railgun' || w === 'laser' || w === 'homing' || w === 'frag' || w === 'mine';
}

function isPowerPickup(w: WeaponType): boolean {
  return (
    w === 'railgun' ||
    w === 'divineShield' ||
    w === 'laser' ||
    w === 'magnet' ||
    w === 'shield' ||
    w === 'camouflage' ||
    w === 'homing'
  );
}

function obbDistFast(px: number, py: number, tx: number, ty: number, cos: number, sin: number): number {
  const dx = px - tx;
  const dy = py - ty;
  const lx = dx * cos + dy * sin;
  const ly = -dx * sin + dy * cos;
  const ox = Math.max(0, Math.abs(lx) - TANK_HALF_LENGTH);
  const oy = Math.max(0, Math.abs(ly) - TANK_HALF_WIDTH);
  return Math.hypot(ox, oy);
}

/** Zero-alloc scalar ray-vs-tank-OBB hit distance (-1 on miss). Bit-exact with engine sweepTank. */
function sweepTankDist(
  oxW: number,
  oyW: number,
  dxW: number,
  dyW: number,
  maxDist: number,
  radius: number,
  tx: number,
  ty: number,
  cos: number,
  sin: number
): number {
  const relX = oxW - tx;
  const relY = oyW - ty;
  const ox = relX * cos + relY * sin;
  const oy = -relX * sin + relY * cos;
  const dx = dxW * cos + dyW * sin;
  const dy = -dxW * sin + dyW * cos;
  const hx = TANK_HALF_LENGTH + radius;
  const hy = TANK_HALF_WIDTH + radius;

  if (ox >= -hx && ox <= hx && oy >= -hy && oy <= hy) return 0;

  let tMin = 0;
  let tMax = maxDist;
  if (dx < EPS && dx > -EPS) {
    if (ox < -hx || ox > hx) return -1;
  } else {
    let tx1 = (-hx - ox) / dx;
    let tx2 = (hx - ox) / dx;
    if (tx1 > tx2) {
      const tmp = tx1;
      tx1 = tx2;
      tx2 = tmp;
    }
    if (tx1 > tMin) tMin = tx1;
    if (tx2 < tMax) tMax = tx2;
    if (tMin > tMax) return -1;
  }
  if (dy < EPS && dy > -EPS) {
    if (oy < -hy || oy > hy) return -1;
  } else {
    let ty1 = (-hy - oy) / dy;
    let ty2 = (hy - oy) / dy;
    if (ty1 > ty2) {
      const tmp = ty1;
      ty1 = ty2;
      ty2 = tmp;
    }
    if (ty1 > tMin) tMin = ty1;
    if (ty2 < tMax) tMax = ty2;
    if (tMin > tMax) return -1;
  }
  return tMin >= 0 && tMin <= maxDist ? tMin : -1;
}

/**
 * Gemini4Neon V12.0 — "Sun Tzu 120Hz" Clean-Slate Architecture:
 *  1. Precomputed O(1) cell-wall maps, cell exit/neighbor topology & AABB bullet oracle (<0.4ms/tick!)
 *  2. True 120Hz synchronized ±20ms-padded continuous collision oracle + 2-Stage/Beam Crisis Escape
 *  3. Unified Run-and-Gun Rollouts (aiming & dodging share one objective; zero split-brain freeze!)
 *  4. Sun Tzu Tactics: cover-peeking while reloading, pickup mastery & denial (zero pickup stalling!),
 *     wall-clamped curved lead prediction, wide-envelope + 2-bullet anti-dodge pincer, shield double-tap
 *  5. Isolated 360-deg Voronoi-Highway Swarm Engine for 20-tank battles
 */
export class GeminiContestant extends AbstractPlayer {
  private lastMapRef: ReadonlyGameMap | null = null;
  private cellTankWalls: BoxWall[][] = [];
  private cellExits: Uint8Array = new Uint8Array(0);
  private cellNbrs: GridCell[][] = [];
  private cellWallLists: Wall[][] = [];
  private cellRayWalls: IndexedWall[][] = [];
  private wallStamp: Int32Array = new Int32Array(0);
  private rayStamp = 0;
  // Zero-alloc scratch outputs for resolveWallFast & sweepWallInto
  private wrX = 0;
  private wrY = 0;
  private wrHit = false;
  private swHit = false;
  private swDist = 0;
  private swPx = 0;
  private swPy = 0;
  private swNx = 0;
  private swNy = 0;

  // Scratch rollout cache (pre-filtered reachable segments for O(1) inner loop!)
  private activeCache: RolloutCache = { bSegs: [], frags: [], sSegs: [], cSegs: [] };

  private buildRolloutCache(
    self: Tank,
    oracles: readonly BulletOracle[],
    hazards: readonly {
      readonly weight: number;
      readonly isLaser: boolean;
      readonly isFan: boolean;
      readonly segs: readonly {
        readonly x1: number;
        readonly y1: number;
        readonly x2: number;
        readonly y2: number;
        readonly minX: number;
        readonly maxX: number;
        readonly minY: number;
        readonly maxY: number;
      }[];
    }[],
    centerX: number,
    centerY: number,
    chargingBeams: BotContext['chargingBeams'] = []
  ): RolloutCache {
    const reachB = 162; // tank moves <= 108 * 1.11 = 120px + tankBound(20) + bullet(4) + pad(15)
    const bSegs: ActiveBulletSeg[] = [];
    const frags: ActiveFragBurst[] = [];
    for (let fi = 0; fi < oracles.length; fi++) {
      const f = oracles[fi];
      const b = f.bullet;
      const isSelf = b.ownerId === self.id;
      const grace =
        b.kind === 'shard'
          ? 0
          : b.kind === 'homing'
          ? WEAPONS.homing.selfHitGrace
          : CONTEST_PROFILE.selfHitGrace + 0.02;
      const minSelfT = isSelf ? grace - b.age : -1;
      const pad = TANK_BOUND_RADIUS + b.radius + 15;
      const padSq = pad * pad;
      const segs = f.segs;
      for (let si = 0; si < segs.length; si++) {
        const seg = segs[si];
        if (seg.t0 > 1.14) break;
        if (isSelf && seg.t1 + 0.03 < minSelfT) continue;
        if (
          centerX + reachB < seg.minX ||
          centerX - reachB > seg.maxX ||
          centerY + reachB < seg.minY ||
          centerY - reachB > seg.maxY
        ) {
          continue;
        }
        bSegs.push({
          x1: seg.x1,
          y1: seg.y1,
          minX: seg.minX,
          maxX: seg.maxX,
          minY: seg.minY,
          maxY: seg.maxY,
          bvx: seg.dx * b.speed,
          bvy: seg.dy * b.speed,
          t0: seg.t0,
          t1: seg.t1,
          radius: b.radius,
          pad,
          padSq,
          minSelfT,
        });
      }
      if (f.fragBurst && f.fragBurst.t <= 1.32 && Math.abs(centerX - f.fragBurst.x) < 270 && Math.abs(centerY - f.fragBurst.y) < 270) {
        frags.push(f.fragBurst);
      }
    }

    const reachS = 148;
    const sSegs: ActiveSightSeg[] = [];
    for (let hi = 0; hi < hazards.length; hi++) {
      const hz = hazards[hi];
      for (let si = 0; si < hz.segs.length; si++) {
        const seg = hz.segs[si];
        if (
          centerX + reachS < seg.minX ||
          centerX - reachS > seg.maxX ||
          centerY + reachS < seg.minY ||
          centerY - reachS > seg.maxY
        ) {
          continue;
        }
        sSegs.push({
          x1: seg.x1,
          y1: seg.y1,
          x2: seg.x2,
          y2: seg.y2,
          minX: seg.minX,
          maxX: seg.maxX,
          minY: seg.minY,
          maxY: seg.maxY,
          weight: hz.weight,
          isLaser: hz.isLaser,
          isFan: hz.isFan,
        });
      }
    }
    const cSegs: ActiveChargingSeg[] = [];
    for (let ci = 0; ci < chargingBeams.length; ci++) {
      const cb = chargingBeams[ci];
      if (cb.ownerId === self.id && cb.kind === 'railgun') continue;
      for (let pi = 0; pi < cb.points.length - 1; pi++) {
        if (cb.ownerId === self.id && pi === 0) continue;
        const p0 = cb.points[pi];
        const p1 = cb.points[pi + 1];
        const minX = p0.x < p1.x ? p0.x : p1.x;
        const maxX = p0.x > p1.x ? p0.x : p1.x;
        const minY = p0.y < p1.y ? p0.y : p1.y;
        const maxY = p0.y > p1.y ? p0.y : p1.y;
        if (
          centerX + reachS + cb.radius < minX ||
          centerX - reachS - cb.radius > maxX ||
          centerY + reachS + cb.radius < minY ||
          centerY - reachS - cb.radius > maxY
        ) {
          continue;
        }
        cSegs.push({
          x1: p0.x,
          y1: p0.y,
          x2: p1.x,
          y2: p1.y,
          minX,
          maxX,
          minY,
          maxY,
          radius: cb.radius,
          remaining: cb.remaining,
        });
      }
    }
    return { bSegs, frags, sSegs, cSegs };
  }
  private lastShotTick = -999;
  private lastMineTick = -999;
  private prevFireSent = false;
  private lastManeuverId = 0;
  private lastThrottle = 1;
  private lastTurn = 0;
  private lastDecideTick = -1;
  private travelStallTicks = 0;
  private swarmStallTicks = 0;
  private swarmKiteDir: 1 | -1 = 1;
  private recentCells: number[] = [];
  private lastCellIdx = -1;
  private sameCellTicks = 0;
  private spinTicks = 0;
  private myCapturedBulletIds = new Set<number>();
  private magnetImmuneUntil = new Map<number, number>();

  private cachedSafeCell: { cell: GridCell; score: number; tick: number } | null = null;
  private cachedShot: { tick: number; shot: ShotPlan | null } = { tick: -99, shot: null };
  private cachedSwarm: {
    tick: number;
    myIdx: number;
    targetCell: GridCell;
    pathCells: GridCell[];
    enemyBfs: Int16Array;
    bulletHeat: Float32Array;
    safeCost: Float32Array;
  } | null = null;

  private activeCrisis: { prim: Primitive; swTick: number; expireTick: number } | null = null;
  private activeBeam: BeamPlan | null = null;
  private coupledHomings: HomingState[] = [];
  private coupledHomingIds = new Set<number>();

  constructor() {
    super(GEMINI_META);
  }

  onRoundStart(): void {
    this.lastShotTick = -999;
    this.lastMineTick = -999;
    this.prevFireSent = false;
    this.lastManeuverId = 0;
    this.lastThrottle = 1;
    this.lastTurn = 0;
    this.lastDecideTick = -1;
    this.travelStallTicks = 0;
    this.swarmStallTicks = 0;
    this.swarmKiteDir = 1;
    this.recentCells = [];
    this.lastCellIdx = -1;
    this.sameCellTicks = 0;
    this.spinTicks = 0;
    this.myCapturedBulletIds.clear();
    this.magnetImmuneUntil.clear();
    this.cachedSafeCell = null;
    this.cachedShot = { tick: -99, shot: null };
    this.cachedSwarm = null;
    this.activeCrisis = null;
    this.activeBeam = null;
    this.coupledHomings = [];
    this.coupledHomingIds.clear();
  }

  private ensureMapPrecomp(map: ReadonlyGameMap): void {
    if (this.lastMapRef === map) return;
    this.lastMapRef = map;
    const total = map.cols * map.rows;
    const cellTankWalls: BoxWall[][] = new Array(total);
    const cellExits = new Uint8Array(total);
    const cellNbrs: GridCell[][] = new Array(total);
    const cellWallLists: Wall[][] = new Array(total);
    const cellRayWalls: IndexedWall[][] = new Array(total);
    const pad = TANK_BOUND_RADIUS + map.wallRadius + 3;
    const rayPad = 12;
    const mirrorPad = 285;
    const indexedWalls: IndexedWall[] = map.walls.map((w, idx) =>
      w.horizontal
        ? { wall: w, idx, horiz: true, c: w.y1, min: Math.min(w.x1, w.x2), max: Math.max(w.x1, w.x2) }
        : { wall: w, idx, horiz: false, c: w.x1, min: Math.min(w.y1, w.y2), max: Math.max(w.y1, w.y2) }
    );
    const boxWalls: BoxWall[] = map.walls.map((w) => ({
      x1: w.x1,
      y1: w.y1,
      x2: w.x2,
      y2: w.y2,
      minX: w.x1 < w.x2 ? w.x1 : w.x2,
      maxX: w.x1 > w.x2 ? w.x1 : w.x2,
      minY: w.y1 < w.y2 ? w.y1 : w.y2,
      maxY: w.y1 > w.y2 ? w.y1 : w.y2,
    }));

    for (let r = 0; r < map.rows; r++) {
      const y0 = r * map.cell - pad;
      const y1 = (r + 1) * map.cell + pad;
      const ry0 = r * map.cell - rayPad;
      const ry1 = (r + 1) * map.cell + rayPad;
      const cy = (r + 0.5) * map.cell;
      for (let c = 0; c < map.cols; c++) {
        const idx = r * map.cols + c;
        const x0 = c * map.cell - pad;
        const x1 = (c + 1) * map.cell + pad;
        const rx0 = c * map.cell - rayPad;
        const rx1 = (c + 1) * map.cell + rayPad;
        const cx = (c + 0.5) * map.cell;
        const tw: BoxWall[] = [];
        const mw: Wall[] = [];
        const rw: IndexedWall[] = [];
        for (let i = 0; i < indexedWalls.length; i++) {
          const iw = indexedWalls[i];
          const bw = boxWalls[i];
          const w = iw.wall;
          if (bw.maxX >= x0 && bw.minX <= x1 && bw.maxY >= y0 && bw.minY <= y1) tw.push(bw);
          if (w.x2 >= cx - mirrorPad && w.x1 <= cx + mirrorPad && w.y2 >= cy - mirrorPad && w.y1 <= cy + mirrorPad) {
            mw.push(w);
          }
          if (iw.horiz) {
            if (iw.c >= ry0 && iw.c <= ry1 && iw.max >= rx0 && iw.min <= rx1) rw.push(iw);
          } else {
            if (iw.c >= rx0 && iw.c <= rx1 && iw.max >= ry0 && iw.min <= ry1) rw.push(iw);
          }
        }
        cellTankWalls[idx] = tw;
        cellWallLists[idx] = mw;
        cellRayWalls[idx] = rw;
        const nbs = neighbors(c, r, map);
        cellNbrs[idx] = nbs;
        cellExits[idx] = nbs.length;
      }
    }
    this.cellTankWalls = cellTankWalls;
    this.cellExits = cellExits;
    this.cellNbrs = cellNbrs;
    this.cellWallLists = cellWallLists;
    this.cellRayWalls = cellRayWalls;
    this.wallStamp = new Int32Array(map.walls.length);
    this.rayStamp = 0;
  }

  /** Zero-alloc bit-exact 2D Grid DDA raycast (writes to swHit/swDist/swPx/swPy/swNx/swNy). */
  private sweepWallInto(
    ox: number,
    oy: number,
    dx: number,
    dy: number,
    maxDist: number,
    radius: number,
    map: ReadonlyGameMap
  ): void {
    const rad = radius + map.wallRadius;
    if (rad > 11.5 || ox < 0 || ox >= map.width || oy < 0 || oy >= map.height) {
      const h = sweepWall({ x: ox, y: oy }, { x: dx, y: dy }, maxDist, radius, map);
      this.swHit = h.hit;
      this.swDist = h.dist;
      this.swPx = h.point.x;
      this.swPy = h.point.y;
      this.swNx = h.normal.x;
      this.swNy = h.normal.y;
      return;
    }

    const cell = map.cell;
    const cols = map.cols;
    const rows = map.rows;
    const radSq = rad * rad;

    let c = (ox / cell) | 0;
    let r = (oy / cell) | 0;
    if (c < 0) c = 0;
    else if (c >= cols) c = cols - 1;
    if (r < 0) r = 0;
    else if (r >= rows) r = rows - 1;

    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const absDx = dx < 0 ? -dx : dx;
    const absDy = dy < 0 ? -dy : dy;
    const tDeltaX = absDx > 1e-9 ? cell / absDx : 1e18;
    const tDeltaY = absDy > 1e-9 ? cell / absDy : 1e18;
    let tMaxX = dx > 1e-9 ? ((c + 1) * cell - ox) / dx : dx < -1e-9 ? (c * cell - ox) / dx : 1e18;
    let tMaxY = dy > 1e-9 ? ((r + 1) * cell - oy) / dy : dy < -1e-9 ? (r * cell - oy) / dy : 1e18;

    let bestDist = maxDist + 1;
    let bestNx = 0;
    let bestNy = 0;
    let found = false;

    const stamp = ++this.rayStamp;
    if (stamp > 2000000000) {
      this.wallStamp.fill(0);
      this.rayStamp = 1;
    }
    const curStamp = this.rayStamp;
    const wallStamp = this.wallStamp;
    const grid = this.cellRayWalls;

    while (c >= 0 && c < cols && r >= 0 && r < rows) {
      const list = grid[r * cols + c];
      for (let i = 0; i < list.length; i++) {
        const iw = list[i];
        if (wallStamp[iw.idx] === curStamp) continue;
        wallStamp[iw.idx] = curStamp;

        if (iw.horiz) {
          const wy = iw.c;
          const minX = iw.min;
          const maxX = iw.max;
          if (absDy > EPS) {
            const faceY = dy > 0 ? wy - rad : wy + rad;
            const t = (faceY - oy) / dy;
            if (t >= -EPS && t < bestDist && t <= maxDist) {
              const tc = t > 0 ? t : 0;
              const hx = ox + dx * tc;
              if (hx >= minX && hx <= maxX) {
                bestDist = tc;
                bestNx = 0;
                bestNy = dy > 0 ? -1 : 1;
                found = true;
              }
            }
          }
          for (let cap = 0; cap < 2; cap++) {
            const cx = cap === 0 ? minX : maxX;
            const limit = bestDist < maxDist ? bestDist : maxDist;
            const fx = ox - cx;
            const fy = oy - wy;
            const b = fx * dx + fy * dy;
            const cc = fx * fx + fy * fy - radSq;
            if (cc <= 0) {
              const d = Math.hypot(fx, fy);
              if (d > EPS) {
                const nx = fx / d;
                const ny = fy / d;
                if (dx * nx + dy * ny < -EPS && 0 < bestDist) {
                  bestDist = 0;
                  bestNx = nx;
                  bestNy = ny;
                  found = true;
                }
              }
            } else if (b <= 0) {
              const disc = b * b - cc;
              if (disc >= 0) {
                const t = -b - Math.sqrt(disc);
                if (t >= 0 && t <= limit && t < bestDist) {
                  const nx = (ox + dx * t - cx) / rad;
                  const ny = (oy + dy * t - wy) / rad;
                  if (dx * nx + dy * ny < 0) {
                    bestDist = t;
                    bestNx = nx;
                    bestNy = ny;
                    found = true;
                  }
                }
              }
            }
          }
        } else {
          const wx = iw.c;
          const minY = iw.min;
          const maxY = iw.max;
          if (absDx > EPS) {
            const faceX = dx > 0 ? wx - rad : wx + rad;
            const t = (faceX - ox) / dx;
            if (t >= -EPS && t < bestDist && t <= maxDist) {
              const tc = t > 0 ? t : 0;
              const hy = oy + dy * tc;
              if (hy >= minY && hy <= maxY) {
                bestDist = tc;
                bestNx = dx > 0 ? -1 : 1;
                bestNy = 0;
                found = true;
              }
            }
          }
          for (let cap = 0; cap < 2; cap++) {
            const cy = cap === 0 ? minY : maxY;
            const limit = bestDist < maxDist ? bestDist : maxDist;
            const fx = ox - wx;
            const fy = oy - cy;
            const b = fx * dx + fy * dy;
            const cc = fx * fx + fy * fy - radSq;
            if (cc <= 0) {
              const d = Math.hypot(fx, fy);
              if (d > EPS) {
                const nx = fx / d;
                const ny = fy / d;
                if (dx * nx + dy * ny < -EPS && 0 < bestDist) {
                  bestDist = 0;
                  bestNx = nx;
                  bestNy = ny;
                  found = true;
                }
              }
            } else if (b <= 0) {
              const disc = b * b - cc;
              if (disc >= 0) {
                const t = -b - Math.sqrt(disc);
                if (t >= 0 && t <= limit && t < bestDist) {
                  const nx = (ox + dx * t - wx) / rad;
                  const ny = (oy + dy * t - cy) / rad;
                  if (dx * nx + dy * ny < 0) {
                    bestDist = t;
                    bestNx = nx;
                    bestNy = ny;
                    found = true;
                  }
                }
              }
            }
          }
        }
      }

      const tExit = tMaxX < tMaxY ? tMaxX : tMaxY;
      if (found && bestDist <= tExit - 1e-6) break;
      if (tExit >= maxDist) break;
      if (tMaxX < tMaxY) {
        tMaxX += tDeltaX;
        c += stepX;
      } else {
        tMaxY += tDeltaY;
        r += stepY;
      }
    }

    if (found && bestDist <= maxDist) {
      this.swHit = true;
      this.swDist = bestDist;
      this.swPx = ox + dx * bestDist;
      this.swPy = oy + dy * bestDist;
      this.swNx = bestNx;
      this.swNy = bestNy;
    } else {
      this.swHit = false;
      this.swDist = maxDist;
      this.swPx = ox + dx * maxDist;
      this.swPy = oy + dy * maxDist;
      this.swNx = 0;
      this.swNy = 0;
    }
  }

  private sweepWallFast(
    ox: number,
    oy: number,
    dx: number,
    dy: number,
    maxDist: number,
    radius: number,
    map: ReadonlyGameMap
  ): { hit: boolean; dist: number; px: number; py: number; nx: number; ny: number } {
    this.sweepWallInto(ox, oy, dx, dy, maxDist, radius, map);
    return { hit: this.swHit, dist: this.swDist, px: this.swPx, py: this.swPy, nx: this.swNx, ny: this.swNy };
  }

  private traceBouncesFast(
    ox: number,
    oy: number,
    angle: number,
    maxBounces: number,
    maxDist: number,
    radius: number,
    map: ReadonlyGameMap
  ): FastBounceTrace {
    let cx = ox;
    let cy = oy;
    let dx = Math.cos(angle);
    let dy = Math.sin(angle);
    let remaining = maxDist;
    let bounces = 0;

    const points: Point[] = [{ x: cx, y: cy }];
    const segments: FastBounceSeg[] = [];

    for (let b = 0; b <= maxBounces && remaining > 0.05; b++) {
      this.sweepWallInto(cx, cy, dx, dy, remaining, radius, map);
      const d = this.swDist;
      const toPt: Point = { x: this.swPx, y: this.swPy };
      segments.push({ from: { x: cx, y: cy }, to: toPt, dir: { x: dx, y: dy }, dist: d, bounceIndex: b });
      points.push(toPt);
      remaining -= d;

      if (!this.swHit || b === maxBounces) break;

      bounces++;
      const vn = dx * this.swNx + dy * this.swNy;
      let rx = dx - 2 * vn * this.swNx;
      let ry = dy - 2 * vn * this.swNy;
      const rLen = Math.hypot(rx, ry);
      if (rLen > EPS) {
        rx /= rLen;
        ry /= rLen;
      }
      cx = this.swPx + this.swNx * 0.08;
      cy = this.swPy + this.swNy * 0.08;
      dx = rx;
      dy = ry;
    }

    return { points, segments, totalDist: maxDist - Math.max(0, remaining), bounces };
  }

  /** Zero-alloc bit-exact tank-wall separation (0/50,000 diffs vs tankWallContact, 13.7x faster!). */
  private resolveWallFast(x: number, y: number, cos: number, sin: number, map: ReadonlyGameMap): void {
    const cellSz = map.cell;
    const cols = map.cols;
    const rows = map.rows;
    const cc = x < 0 ? 0 : x >= map.width ? cols - 1 : (x / cellSz) | 0;
    const rr = y < 0 ? 0 : y >= map.height ? rows - 1 : (y / cellSz) | 0;
    const lx = x - cc * cellSz;
    const ly = y - rr * cellSz;
    if (lx > 23.4 && lx < 40.6 && ly > 23.4 && ly < 40.6) {
      this.wrX = x;
      this.wrY = y;
      this.wrHit = false;
      return;
    }

    const wr = map.wallRadius;
    const reach = TANK_BOUND_RADIUS + wr + 1;
    const rad = TANK_CORNER_RADIUS + wr;
    const radSq = rad * rad;
    const walls = this.cellTankWalls[rr * cols + cc];
    const wLen = walls.length;
    let anyHit = false;

    for (let iter = 0; iter < 4; iter++) {
      let moved = false;
      for (let i = 0; i < wLen; i++) {
        const w = walls[i];
        if (x + reach < w.minX || x - reach > w.maxX || y + reach < w.minY || y - reach > w.maxY) continue;

        const dx1 = w.x1 - x;
        const dy1 = w.y1 - y;
        const dx2 = w.x2 - x;
        const dy2 = w.y2 - y;
        const ax = dx1 * cos + dy1 * sin;
        const ay = -dx1 * sin + dy1 * cos;
        const bx = dx2 * cos + dy2 * sin;
        const by = -dx2 * sin + dy2 * cos;

        const sdx = bx - ax;
        const sdy = by - ay;
        let nC = 2;
        WALL_CANDS[0] = 0;
        WALL_CANDS[1] = 1;

        if (sdx > EPS || sdx < -EPS) {
          const t1 = (-WALL_HX - ax) / sdx;
          const t2 = (WALL_HX - ax) / sdx;
          if (t1 > 0 && t1 < 1) WALL_CANDS[nC++] = t1;
          if (t2 > 0 && t2 < 1) WALL_CANDS[nC++] = t2;
        }
        if (sdy > EPS || sdy < -EPS) {
          const t3 = (-WALL_HY - ay) / sdy;
          const t4 = (WALL_HY - ay) / sdy;
          if (t3 > 0 && t3 < 1) WALL_CANDS[nC++] = t3;
          if (t4 > 0 && t4 < 1) WALL_CANDS[nC++] = t4;
        }
        const segLenSq = sdx * sdx + sdy * sdy;
        if (segLenSq > EPS) {
          let tc = ((-WALL_HX - ax) * sdx + (-WALL_HY - ay) * sdy) / segLenSq;
          if (tc > 0 && tc < 1) WALL_CANDS[nC++] = tc;
          tc = ((-WALL_HX - ax) * sdx + (WALL_HY - ay) * sdy) / segLenSq;
          if (tc > 0 && tc < 1) WALL_CANDS[nC++] = tc;
          tc = ((WALL_HX - ax) * sdx + (-WALL_HY - ay) * sdy) / segLenSq;
          if (tc > 0 && tc < 1) WALL_CANDS[nC++] = tc;
          tc = ((WALL_HX - ax) * sdx + (WALL_HY - ay) * sdy) / segLenSq;
          if (tc > 0 && tc < 1) WALL_CANDS[nC++] = tc;
        }

        let bestDistSq = 1e18;
        let bestLx = 0;
        let bestLy = 0;
        let bestPx = 0;
        let bestPy = 0;
        for (let k = 0; k < nC; k++) {
          const t = WALL_CANDS[k];
          const sx = ax + t * sdx;
          const sy = ay + t * sdy;
          const bxC = sx < -WALL_HX ? -WALL_HX : sx > WALL_HX ? WALL_HX : sx;
          const byC = sy < -WALL_HY ? -WALL_HY : sy > WALL_HY ? WALL_HY : sy;
          const ex = bxC - sx;
          const ey = byC - sy;
          const d2 = ex * ex + ey * ey;
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            bestLx = ex;
            bestLy = ey;
            bestPx = sx;
            bestPy = sy;
          }
        }

        if (bestDistSq >= radSq) continue;

        let lnx: number;
        let lny: number;
        let depth: number;
        if (bestDistSq > 1e-10) {
          const d = Math.sqrt(bestDistSq);
          lnx = bestLx / d;
          lny = bestLy / d;
          depth = rad - d;
        } else {
          const pL = WALL_HX + bestPx;
          const pR = WALL_HX - bestPx;
          const pT = WALL_HY + bestPy;
          const pB = WALL_HY - bestPy;
          const m = Math.min(pL, pR, pT, pB);
          if (m === pL) {
            lnx = 1;
            lny = 0;
          } else if (m === pR) {
            lnx = -1;
            lny = 0;
          } else if (m === pT) {
            lnx = 0;
            lny = 1;
          } else {
            lnx = 0;
            lny = -1;
          }
          depth = rad + m;
        }
        const push = depth + 0.01;
        x += (lnx * cos - lny * sin) * push;
        y += (lnx * sin + lny * cos) * push;
        anyHit = true;
        moved = true;
      }
      if (!moved) break;
    }

    const margin = TANK_HALF_WIDTH + wr;
    if (x < margin) {
      x = margin;
      anyHit = true;
    } else if (x > map.width - margin) {
      x = map.width - margin;
      anyHit = true;
    }
    if (y < margin) {
      y = margin;
      anyHit = true;
    } else if (y > map.height - margin) {
      y = map.height - margin;
      anyHit = true;
    }

    this.wrX = x;
    this.wrY = y;
    this.wrHit = anyHit;
  }

  private predictPostStepPose(self: Tank, throttle: number, turn: number, map: ReadonlyGameMap): TankPose {
    const dt = CONTEST_PROFILE.dt;
    const th = clamp(throttle, -1, 1);
    const tu = clamp(turn, -1, 1);
    const nextAngle = wrapAngle(self.angle + tu * CONTEST_PROFILE.turn * dt);
    const spd = th >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
    const cos = Math.cos(nextAngle);
    const sin = Math.sin(nextAngle);
    this.resolveWallFast(self.x + cos * th * spd * dt, self.y + sin * th * spd * dt, cos, sin, map);
    return { x: this.wrX, y: this.wrY, angle: nextAngle };
  }

  private emit(th: number, tu: number, fire: boolean, ticks: number, debug: Decision['debug']): Decision {
    this.lastThrottle = th;
    this.lastTurn = tu;
    this.prevFireSent = fire;
    if (fire || ticks <= 1) return { throttle: th, turn: tu, fire, debug };
    return { segments: [{ ticks, throttle: th, turn: tu, fire: false }], debug };
  }

  decide(ctx: BotContext): Decision {
    const { self, enemies, map } = ctx;
    if (!self.alive) return { throttle: 0, turn: 0, fire: false };
    if (self.chargingWeapon !== null) {
      this.prevFireSent = false;
      return {
        throttle: 0,
        turn: 0,
        fire: false,
        debug: { mode: `V13_CHARGING_${self.chargingWeapon.toUpperCase()}` },
      };
    }
    this.ensureMapPrecomp(map);

    const isSwarm = enemies.length >= 5;
    const myCell = cellAt(self, map);
    const myIdx = myCell.row * map.cols + myCell.col;
    const tickDelta = this.lastDecideTick >= 0 ? Math.min(12, Math.max(1, ctx.tick - this.lastDecideTick)) : 1;
    this.lastDecideTick = ctx.tick;

    // Track Episode 6 Magnet captured & released bullets (1.5s release immunity!)
    if (this.myCapturedBulletIds.size > 0 || self.magnetRemaining > 0) {
      const stillCaptured = new Set<number>();
      for (let i = 0; i < ctx.bullets.length; i++) {
        const b = ctx.bullets[i];
        if (b.capturedBy === self.id) {
          stillCaptured.add(b.id);
        } else if (this.myCapturedBulletIds.has(b.id) && b.ownerId === self.id) {
          this.magnetImmuneUntil.set(b.id, ctx.time + WEAPONS.magnet.releaseImmunity - 0.08);
        }
      }
      this.myCapturedBulletIds = stillCaptured;
      if (this.magnetImmuneUntil.size > 0) {
        for (const [bid, until] of this.magnetImmuneUntil) {
          if (ctx.time >= until) this.magnetImmuneUntil.delete(bid);
        }
      }
    }

    // Track cell dwell, spin-in-place detection, and recent cell history across ALL modes
    if (myIdx === this.lastCellIdx) {
      this.sameCellTicks += tickDelta;
      if (Math.abs(self.omega) > 2.2) {
        this.spinTicks += tickDelta;
      } else {
        this.spinTicks = Math.max(0, this.spinTicks - tickDelta * 2);
      }
    } else {
      this.lastCellIdx = myIdx;
      this.sameCellTicks = 0;
      this.spinTicks = 0;
      if (this.recentCells.length === 0 || this.recentCells[this.recentCells.length - 1] !== myIdx) {
        this.recentCells.push(myIdx);
        if (this.recentCells.length > (isSwarm ? 12 : 6)) this.recentCells.shift();
      }
    }

    // 1) Coupled closed-loop enemy Homing tracker + Spatiotemporal Bullet Oracle + Sightlines + Charging Beams
    this.selectCoupledHomings(ctx);
    const oracles = this.buildBulletOracles(ctx);
    const hazards = this.buildSightHazards(ctx);
    this.activeCache = this.buildRolloutCache(self, oracles, hazards, self.x, self.y, ctx.chargingBeams);

    // 2) Victory grace survival (enemies === 0): 120Hz pure survival so we never trade a win!
    if (enemies.length === 0) {
      let best = this.evalBase(ctx, oracles, [], null, null, true, true);
      best = this.resolveCrisis(ctx, oracles, [], null, null, true, best);
      this.lastManeuverId = best.id;
      const vCommit = best.lethal > 0 || this.activeBeam !== null || ctx.chargingBeams.length > 0 ? 1 : best.total > 4 ? 2 : 3;
      return this.emit(best.th, best.tu, false, vCommit, {
        mode: best.total > 0 ? 'V13_VICTORY_DODGE' : 'V13_VICTORY',
        evadeVector: best.total > 0 ? { from: self, to: best.endPose } : undefined,
      });
    }

    // 3) Strategic Goal (Sun Tzu Macro + Episode 6 Strong Pickup Priority)
    const goal = this.selectGoal(ctx, myCell, myIdx);

    // Track stall (doorway / corner / spin-in-place unstick)
    const curSpd = Math.hypot(self.vx, self.vy);
    if (isSwarm) {
      this.swarmStallTicks = curSpd < 28 || this.spinTicks >= 60 ? this.swarmStallTicks + tickDelta : 0;
      this.travelStallTicks = 0;
    } else if ((curSpd < 10 && Math.abs(self.omega) < 0.25 && goal.pathPoints.length >= 2) || this.spinTicks >= 55) {
      this.travelStallTicks += tickDelta;
    } else {
      this.travelStallTicks = 0;
    }

    // 4) Firing Opportunity Solver (computed BEFORE unified rollouts so dodging & aiming are ONE brain!)
    // Episode 6 Critical Rule: While our own live Frag is flying, ANY rising-edge fire:true immediately detonates it!
    const ownFrag = ctx.bullets.find(
      (b) =>
        b.kind === 'frag' &&
        b.ownerId === self.id &&
        b.capturedBy === null &&
        b.age >= WEAPONS.frag.manualDetonateMinAge
    );
    const anyOwnFrag =
      ownFrag !== undefined ||
      ctx.bullets.some((b) => b.kind === 'frag' && b.ownerId === self.id && b.capturedBy === null);
    const canFire =
      !anyOwnFrag &&
      self.fireCooldown <= 0 &&
      (self.heldWeapon !== null || self.ammo > 0 || ctx.unlimitedAmmo);
    const nonBallistic = self.heldWeapon === 'homing' || self.heldWeapon === 'mine';

    let shot: ShotPlan | null = null;
    if (!nonBallistic && (canFire || self.fireCooldown <= 0.14)) {
      const prev = this.cachedShot.shot;
      const nearAlign = prev !== null && Math.abs(angleDiff(self.angle, prev.angle)) < 0.14;
      const needFresh =
        self.heldWeapon === 'railgun' ||
        self.heldWeapon === 'laser' ||
        self.heldWeapon === 'frag' ||
        nearAlign ||
        ctx.tick - this.cachedShot.tick >= (isSwarm ? 4 : 3);
      if (needFresh) {
        shot = this.findBestShot(ctx);
        this.cachedShot = { tick: ctx.tick, shot };
      } else {
        shot = prev;
      }
    } else if (self.heldWeapon === 'homing' && canFire && self.camoRemaining <= 0.45) {
      shot = this.findHomingLaunchPlan(ctx, goal.nearestEnemy);
    }

    // 5) Unified Run-and-Gun Rollouts (base + closed-loop pursuit + aim-aligned move primitives!)
    // Never waste movement or spin in place aiming a shot that fails self-survival or charge-survival!
    let aimShot: ShotPlan | null = shot;
    if (aimShot) {
      if (aimShot.kind === 'railgun' || aimShot.kind === 'laser') {
        const cTime = aimShot.kind === 'railgun' ? WEAPONS.railgun.chargeTime : WEAPONS.laser.chargeTime;
        if (!this.canSurviveCharge(ctx, self, cTime, oracles)) aimShot = null;
      } else if (aimShot.kind === 'normal' || aimShot.kind === 'frag') {
        if (Math.abs(angleDiff(self.angle, aimShot.angle)) < 0.28) {
          const fakePost: TankPose = { x: self.x, y: self.y, angle: aimShot.angle };
          const radCheck = aimShot.kind === 'frag' ? WEAPONS.frag.radius : SHELL_RADIUS;
          if (
            this.sweepWallFast(fakePost.x, fakePost.y, Math.cos(aimShot.angle), Math.sin(aimShot.angle), MUZZLE_OFFSET + 3.5, radCheck, map).hit ||
            (aimShot.bounces >= 1 && !this.canSurviveOwnShot(ctx, 0, clamp(angleDiff(self.angle, aimShot.angle) / TURN_STEP, -1, 1), aimShot, oracles, goal))
          ) {
            aimShot = null;
          }
        }
      }
    }
    let best = this.evalUnified(ctx, oracles, hazards, goal, aimShot, false, true);
    best = this.resolveCrisis(ctx, oracles, hazards, goal, aimShot, false, best);
    this.lastManeuverId = best.id;

    // 5.5) Episode 6 Frag Rising-Edge Remote Airburst Detonation!
    if (ownFrag) {
      const dSelf = distance(self, ownFrag);
      const selfWallShielded =
        dSelf >= 75 &&
        this.sweepWallFast(
          ownFrag.x,
          ownFrag.y,
          (self.x - ownFrag.x) / Math.max(1, dSelf),
          (self.y - ownFrag.y) / Math.max(1, dSelf),
          dSelf,
          WEAPONS.frag.shardRadius,
          map
        ).hit;
      const selfSafe = self.divineShieldRemaining > 0.5 || selfWallShielded || dSelf >= 235;
      if (selfSafe) {
        let hitCount = 0;
        let minEnemyD = Infinity;
        for (const e of enemies) {
          const de = distance(ownFrag, e);
          if (de < 130) {
            const blocked = this.sweepWallFast(
              ownFrag.x,
              ownFrag.y,
              (e.x - ownFrag.x) / Math.max(1, de),
              (e.y - ownFrag.y) / Math.max(1, de),
              de,
              WEAPONS.frag.shardRadius,
              map
            ).hit;
            if (!blocked) {
              hitCount++;
              if (de < minEnemyD) minEnemyD = de;
            }
          }
        }
        if (minEnemyD <= 110 || hitCount >= 2) {
          if (!this.prevFireSent) {
            return this.emit(best.th, best.tu, true, 1, {
              mode: 'V13_FRAG_AIRBURST',
              targetPoint: { x: ownFrag.x, y: ownFrag.y },
            });
          }
          // Release fire for 1 tick so rising edge triggers on next tick!
          return this.emit(best.th, best.tu, false, 1, { mode: 'V13_FRAG_PRIME' });
        }
      }
    }

    // Camouflage Discipline: don't break stealth early for a low-value potshot!
    const holdFireForCamo =
      self.camoRemaining > 0.45 &&
      self.heldWeapon !== 'railgun' &&
      self.heldWeapon !== 'laser' &&
      (!shot || shot.bounces >= 1 || shot.dist > 210);

    // 6) Non-ballistic Held Weapons (Homing & Mine)
    if (self.heldWeapon === 'homing' && canFire && !holdFireForCamo) {
      const post = this.predictPostStepPose(self, best.th, best.tu, map);
      const cosP = Math.cos(post.angle);
      const sinP = Math.sin(post.angle);
      const hRad = WEAPONS.homing.radius;
      const clear =
        !this.sweepWallFast(post.x, post.y, cosP, sinP, MUZZLE_OFFSET + 16, hRad + 1.5, map).hit &&
        !this.sweepWallFast(post.x, post.y, Math.cos(post.angle - 0.12), Math.sin(post.angle - 0.12), MUZZLE_OFFSET + 9, hRad + 1, map).hit &&
        !this.sweepWallFast(post.x, post.y, Math.cos(post.angle + 0.12), Math.sin(post.angle + 0.12), MUZZLE_OFFSET + 9, hRad + 1, map).hit;
      if (clear) {
        const tgt = goal.nearestEnemy;
        const waitForDivine = enemies.length === 1 && tgt.divineShieldRemaining > 1.0;
        const dE = distance(post, tgt);
        const los =
          !waitForDivine &&
          !this.sweepWallFast(post.x, post.y, (tgt.x - post.x) / Math.max(1, dE), (tgt.y - post.y) / Math.max(1, dE), dE, hRad + 1, map).hit;
        let aimPt: Point = tgt;
        if (!los) {
          const hp = bfsPath(cellAt(post, map), cellAt(tgt, map), map);
          if (hp.length >= 2) {
            const cn = hp[Math.min(2, hp.length - 1)];
            aimPt = cellCenter(cn.col, cn.row, map);
          }
        }
        const aErr = Math.abs(angleDiff(post.angle, bearing(post, aimPt)));
        if (!waitForDivine && aErr <= (los ? 0.65 : 0.72) && (los || dE >= 75)) {
          this.lastShotTick = ctx.tick;
          return this.emit(best.th, best.tu, true, 1, { mode: 'V13_HOMING', pathPoints: goal.pathPoints });
        }
      }
    }

    const mineGap = isSwarm ? 24 : 46;
    if (self.heldWeapon === 'mine' && canFire && ctx.tick - this.lastMineTick > mineGap) {
      const post = this.predictPostStepPose(self, best.th, best.tu, map);
      const fwdX = Math.cos(post.angle);
      const fwdY = Math.sin(post.angle);
      const backX = -fwdX;
      const backY = -fwdY;
      const tailBlocked = this.sweepWallFast(post.x, post.y, backX, backY, 32, 8, map).hit;
      // Guarantee an open 92px forward runway so we ALWAYS drive cleanly out of blastRadius before arming (0.65s)!
      const frontBlocked = sweepWall(post, { x: fwdX, y: fwdY }, 92, TANK_HALF_WIDTH + 1, map).hit;
      const mPos = { x: post.x + backX * WEAPONS.mine.tailOffset, y: post.y + backY * WEAPONS.mine.tailOffset };
      const cPost = cellAt(post, map);
      const exits = this.cellExits[cPost.row * map.cols + cPost.col];
      const leavesBlast = distance(best.endPose, mPos) >= WEAPONS.mine.blastRadius + 40;
      const dE = distance(post, goal.nearestEnemy);
      const mineNear = ctx.mines.some((m) => Math.hypot(m.x - mPos.x, m.y - mPos.y) < 76);
      // Dump mines safely along open runway to lay traps AND unlock main cannon rapidly (never trapped unarmed!)
      const safeRunway = isSwarm || (!frontBlocked && dE >= 120 && goal.pathPoints.length >= 2);
      const safeToDrop = isSwarm ? best.lethal === 0 : best.total === 0;
      if (!tailBlocked && !mineNear && exits >= 2 && safeRunway && best.th > 0.6 && safeToDrop && leavesBlast) {
        this.lastMineTick = ctx.tick;
        this.lastShotTick = ctx.tick;
        return this.emit(best.th, best.tu, true, 1, { mode: 'V12_MINE', pathPoints: goal.pathPoints });
      }
    }

    // 7) Exact Post-Step Trigger (fires seamlessly on the exact 1/120s tick our moving barrel crosses target!)
    const minShotGap =
      self.activeBuff === 'rapid'
        ? 9
        : self.heldWeapon === 'laser' || self.heldWeapon === 'railgun'
        ? 1
        : isSwarm
        ? self.ammo >= 3 || ctx.unlimitedAmmo
          ? 10
          : 20
        : self.ammo >= 3 || ctx.unlimitedAmmo
        ? 16
        : 26;

    if (!nonBallistic && canFire && !holdFireForCamo && ctx.tick - this.lastShotTick >= minShotGap) {
      const post = this.predictPostStepPose(self, best.th, best.tu, map);
      if (self.heldWeapon === 'railgun') {
        if (
          shot &&
          shot.kind === 'railgun' &&
          Math.abs(angleDiff(post.angle, shot.angle)) <= shot.tol &&
          this.canSurviveCharge(ctx, post, WEAPONS.railgun.chargeTime, oracles)
        ) {
          this.lastShotTick = ctx.tick;
          return this.emit(best.th, best.tu, true, 1, {
            mode: 'V13_RAILGUN',
            aimRays: [shot.ray],
            targetPoint: shot.targetPoint,
          });
        }
      } else if (self.heldWeapon === 'laser') {
        const exactL = this.verifyExactLaser(ctx, post);
        if (exactL && this.canSurviveCharge(ctx, post, WEAPONS.laser.chargeTime, oracles)) {
          this.lastShotTick = ctx.tick;
          return this.emit(best.th, best.tu, true, 1, {
            mode: `V13_LASER_B${exactL.bounces}`,
            aimRays: [exactL.ray],
            targetPoint: exactL.targetPoint,
          });
        }
      } else if (self.heldWeapon === 'frag') {
        if (shot && shot.kind === 'frag') {
          const postErr = Math.abs(angleDiff(post.angle, shot.angle));
          if (postErr <= shot.tol && this.canSurviveOwnShot(ctx, best.th, best.tu, shot, oracles, goal)) {
            this.lastShotTick = ctx.tick;
            return this.emit(best.th, best.tu, true, 1, {
              mode: 'V12_FRAG',
              aimRays: [shot.ray],
              targetPoint: shot.targetPoint,
            });
          }
        }
      } else {
        // Check planned shot first, then instant post-step barrel sweep (run-and-gun mid-dodge kills!)
        if (shot && shot.kind === 'normal') {
          const postErr = Math.abs(angleDiff(post.angle, shot.angle));
          if (
            postErr <= shot.tol * 1.1 &&
            this.canSurviveOwnShot(ctx, best.th, best.tu, shot, oracles, goal)
          ) {
            this.lastShotTick = ctx.tick;
            return this.emit(best.th, best.tu, true, 1, {
              mode: `V12_FIRE_B${shot.bounces}`,
              aimRays: [shot.ray],
              targetPoint: shot.targetPoint,
            });
          }
        }
        const sweep = this.checkBarrelSweep(ctx, post);
        if (sweep && this.canSurviveOwnShot(ctx, best.th, best.tu, sweep, oracles, goal)) {
          this.lastShotTick = ctx.tick;
          return this.emit(best.th, best.tu, true, 1, {
            mode: `V12_SWEEP_B${sweep.bounces}`,
            aimRays: [sweep.ray],
            targetPoint: sweep.targetPoint,
          });
        }
      }
    }

    // 8) True 120Hz Responsive Execution (1 tick in combat/aim/charging/frag/close-pickup, 2-3 ticks calm cruise!)
    const enemyHasBeam = enemies.some((e) => e.heldWeapon === 'laser' || e.heldWeapon === 'railgun');
    const nearPickup = goal.targetPickup !== null && distance(self, goal.targetPickup) < 125;
    const commitTicks =
      best.lethal > 0 ||
      best.isAim ||
      best.total > 4 ||
      enemyHasBeam ||
      ctx.chargingBeams.length > 0 ||
      ownFrag !== undefined ||
      this.activeBeam !== null ||
      this.coupledHomings.length > 0 ||
      nearPickup
        ? 1
        : best.total > 0 || isSwarm || distance(self, goal.nearestEnemy) < 240
        ? 2
        : 3;

    return this.emit(best.th, best.tu, false, commitTicks, {
      mode: best.isAim
        ? shot?.kind === 'railgun'
          ? 'V13_AIM_RAILGUN'
          : shot?.kind === 'laser'
          ? 'V13_AIM_LASER'
          : `V13_AIM_B${shot?.bounces ?? 0}`
        : best.total > 5
        ? 'V13_EVADE'
        : goal.mode,
      evadeVector: best.total > 5 ? { from: self, to: best.endPose } : undefined,
      pathPoints: goal.pathPoints,
      targetPoint: goal.waypoint,
      aimRays: shot ? [shot.ray] : undefined,
    });
  }

  private selectCoupledHomings(ctx: BotContext): void {
    this.coupledHomingIds.clear();
    const out: HomingState[] = [];
    const { self, bullets, tanks, map } = ctx;
    // Episode 6: Homing missiles cannot lock onto us while Camouflage is active!
    if (self.camoRemaining > 0.25) {
      this.coupledHomings = out;
      return;
    }
    for (const b of bullets) {
      if (b.capturedBy !== null) continue;
      if (b.kind !== 'homing') continue;
      if (b.ownerId === self.id) continue;
      if (b.remaining <= 0.02 || distance(self, b) > 540) continue;
      if (b.targetId && b.targetId !== self.id) continue;
      if (!b.targetId) {
        const bCell = cellAt(b, map);
        const myField = bfsDistanceField(cellAt(self, map), map);
        const mySteps = myField[bCell.row * map.cols + bCell.col];
        let closerOther = false;
        for (const t of tanks) {
          if (!t.alive || t.id === b.ownerId || t.id === self.id) continue;
          const f = bfsDistanceField(cellAt(t, map), map);
          const s = f[bCell.row * map.cols + bCell.col];
          if (s >= 0 && (mySteps < 0 || s < mySteps)) {
            closerOther = true;
            break;
          }
        }
        if (closerOther) continue;
      }
      this.coupledHomingIds.add(b.id);
      out.push({ x: b.x, y: b.y, angle: b.angle, speed: b.speed, radius: b.radius, remaining: b.remaining });
      if (out.length >= 2) break;
    }
    this.coupledHomings = out;
  }

  private forecastHoming(ctx: BotContext, b: BulletObservation, lookTime: number): TimedSeg[] {
    const { tanks, map } = ctx;
    const owner = tanks.find((t) => t.id === b.ownerId);
    const ownerTeam = owner?.team;
    const bCell = cellAt(b, map);
    let target: Tank | null = null;
    let bestMetric = Infinity;
    let bestField: Int16Array | null = null;
    for (const t of tanks) {
      if (!t.alive || t.id === b.ownerId) continue;
      if (ownerTeam !== undefined && t.team === ownerTeam) continue;
      const f = bfsDistanceField(cellAt(t, map), map);
      const s = f[bCell.row * map.cols + bCell.col];
      const m = s >= 0 ? s * map.cell + distance(b, t) * 0.25 : Infinity;
      if (m < bestMetric) {
        bestMetric = m;
        target = t;
        bestField = f;
      }
    }
    if (!target || !bestField) return [];

    const segs: TimedSeg[] = [];
    let bx = b.x;
    let by = b.y;
    let bang = b.angle;
    let tAcc = 0;
    let bounces = b.bounces;
    const stepDt = 0.055;
    while (tAcc < lookTime - 1e-4) {
      const dt = Math.min(stepDt, lookTime - tAcc);
      const dT = Math.hypot(target.x - bx, target.y - by);
      let aimPt: Point = target;
      if (dT > 1e-3) {
        const hitW = dT < 360 ? this.sweepWallFast(bx, by, (target.x - bx) / dT, (target.y - by) / dT, dT, b.radius + 1, map).hit : true;
        if (hitW) {
          const cc = cellAt({ x: bx, y: by }, map);
          const idx = cc.row * map.cols + cc.col;
          let minS = bestField[idx];
          let nextC = cc;
          for (const nb of this.cellNbrs[idx]) {
            const sv = bestField[nb.row * map.cols + nb.col];
            if (sv >= 0 && sv < minS) {
              minS = sv;
              nextC = nb;
            }
          }
          aimPt = cellCenter(nextC.col, nextC.row, map);
        }
      }
      const maxTurn = WEAPONS.homing.turnRate * dt;
      bang = wrapAngle(bang + clamp(angleDiff(bang, Math.atan2(aimPt.y - by, aimPt.x - bx)), -maxTurn, maxTurn));
      let rem = b.speed * dt;
      let tSub = tAcc;
      for (let sub = 0; sub < 2 && rem > 1e-3; sub++) {
        const dx = Math.cos(bang);
        const dy = Math.sin(bang);
        const wh = this.sweepWallFast(bx, by, dx, dy, rem, b.radius, map);
        const len = wh.hit ? wh.dist : rem;
        const dtSeg = len / Math.max(1, b.speed);
        const ex = wh.hit ? wh.px : bx + dx * len;
        const ey = wh.hit ? wh.py : by + dy * len;
        if (len > 0.1) {
          segs.push({
            x1: bx,
            y1: by,
            x2: ex,
            y2: ey,
            minX: bx < ex ? bx : ex,
            maxX: bx > ex ? bx : ex,
            minY: by < ey ? by : ey,
            maxY: by > ey ? by : ey,
            dx,
            dy,
            dist: len,
            t0: tSub,
            t1: tSub + dtSeg,
            bounceIndex: bounces,
          });
        }
        bx = wh.hit ? wh.px + wh.nx * 0.08 : ex;
        by = wh.hit ? wh.py + wh.ny * 0.08 : ey;
        tSub += dtSeg;
        rem -= len;
        if (wh.hit) {
          const vn = dx * wh.nx + dy * wh.ny;
          bang = Math.atan2(dy - 2 * vn * wh.ny, dx - 2 * vn * wh.nx);
          bounces++;
        }
      }
      tAcc += dt;
    }
    return segs;
  }

  private buildBulletOracles(ctx: BotContext): BulletOracle[] {
    const { self, bullets, map } = ctx;
    if (bullets.length === 0) return [];
    const isSwarm = ctx.enemies.length >= 5;
    const storm = bullets.length > (isSwarm ? 18 : 30);
    const maxB = isSwarm ? 26 : 42;
    const list: Array<{ b: BulletObservation; prio: number }> = [];

    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (this.coupledHomingIds.has(b.id)) continue;
      // Episode 6 Magnet: our own captured orbiting bullets & 1.5s post-release immune bullets cannot harm us!
      if (b.capturedBy === self.id) continue;
      const immUntil = this.magnetImmuneUntil.get(b.id);
      if (immUntil !== undefined && ctx.time < immUntil) continue;
      // If our Magnet is active and an incoming bullet is right in capture range with clear LOS, it will be absorbed safely!
      if (self.magnetRemaining > 0.45) {
        const dm = distance(self, b);
        if (dm <= WEAPONS.magnet.radius + 10) {
          const blocked = dm > 2 && this.sweepWallFast(self.x, self.y, (b.x - self.x) / dm, (b.y - self.y) / dm, dm, b.radius, map).hit;
          if (!blocked) continue;
        }
      }
      const enemyCaptured = b.capturedBy !== null && b.capturedBy !== self.id;
      const capHolder = enemyCaptured ? ctx.tanks.find((t) => t.id === b.capturedBy) : undefined;
      const capActive = Boolean(capHolder && capHolder.alive && capHolder.magnetRemaining > 0.35);
      const look = capActive ? Math.min(0.24, b.remaining) : Math.min(2.1, b.remaining);
      if (look <= 0.01) continue;
      const d = distance(self, b);
      if (d > b.speed * look + (isSwarm ? 115 : 140)) continue;
      let prio = d;
      if (storm) {
        const closing = ((self.x - b.x) * b.vx + (self.y - b.y) * b.vy) / (Math.max(1, d) * Math.max(1, b.speed));
        prio = d - closing * 85 - (b.kind === 'homing' || b.kind === 'frag' ? 120 : 0);
      }
      list.push({ b, prio });
    }

    if (storm) {
      list.sort((a, b) => a.prio - b.prio);
      if (list.length > maxB) list.length = maxB;
    }

    const out: BulletOracle[] = [];
    for (let i = 0; i < list.length; i++) {
      const b = list[i].b;
      const enemyCaptured = b.capturedBy !== null && b.capturedBy !== self.id;
      const capHolder = enemyCaptured ? ctx.tanks.find((t) => t.id === b.capturedBy) : undefined;
      const capActive = Boolean(capHolder && capHolder.alive && capHolder.magnetRemaining > 0.35);
      const look = capActive
        ? Math.min(0.24, b.remaining)
        : Math.min(!storm ? 2.1 : i < 16 ? 1.65 : 1.15, b.remaining);
      if (b.kind === 'homing' && !capActive) {
        const hSegs = this.forecastHoming(ctx, b, look);
        if (hSegs.length > 0) {
          out.push({ bullet: b, segs: hSegs });
          continue;
        }
      }
      const maxBounces = capActive ? 1 : !storm ? 6 : isSwarm ? (i < 14 ? 4 : 2) : i < 24 ? 5 : 3;
      const trace = this.traceBouncesFast(b.x, b.y, b.angle, maxBounces, b.speed * look, b.radius, map);
      const segs: TimedSeg[] = [];
      let tAcc = 0;
      for (const s of trace.segments) {
        const dtSeg = s.dist / Math.max(1, b.speed);
        const x1 = s.from.x;
        const y1 = s.from.y;
        const x2 = s.to.x;
        const y2 = s.to.y;
        segs.push({
          x1,
          y1,
          x2,
          y2,
          minX: x1 < x2 ? x1 : x2,
          maxX: x1 > x2 ? x1 : x2,
          minY: y1 < y2 ? y1 : y2,
          maxY: y1 > y2 ? y1 : y2,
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
      if (b.kind === 'frag' && b.ownerId !== self.id && b.remaining > 1.25 && !capActive) {
        // Episode 6 Manual Remote-Detonation Frag: enemy can detonate it at ANY instant once age >= 0.08s!
        const dFrag = distance(self, b);
        if (dFrag < 195 && segs.length > 0) {
          const leadT = Math.min(0.28, segs[0].t1);
          fragBurst = {
            x: segs[0].x1 + segs[0].dx * b.speed * leadT,
            y: segs[0].y1 + segs[0].dy * b.speed * leadT,
            t: leadT,
          };
        }
      } else if (b.kind === 'frag' && b.remaining <= 1.25 && trace.points.length > 0) {
        const pt = trace.points[trace.points.length - 1];
        fragBurst = { x: pt.x, y: pt.y, t: b.remaining };
        // Sun Tzu Game-Mechanic Mastery: 0.45s before Frag detonates, inject all 12 EXACT upcoming shard trajectories!
        if (b.remaining <= 0.45 && Math.hypot(self.x - pt.x, self.y - pt.y) < 280) {
          const sSpd = WEAPONS.frag.shardSpeed;
          const sRad = WEAPONS.frag.shardRadius;
          const sLook = 0.72;
          for (let k = 0; k < WEAPONS.frag.shards; k++) {
            const sAng = (k / WEAPONS.frag.shards) * Math.PI * 2;
            const sTrace = this.traceBouncesFast(pt.x, pt.y, sAng, 1, sSpd * sLook, sRad, map);
            const sSegs: TimedSeg[] = [];
            let stAcc = b.remaining;
            for (const ss of sTrace.segments) {
              const sdt = ss.dist / sSpd;
              const sx1 = ss.from.x;
              const sy1 = ss.from.y;
              const sx2 = ss.to.x;
              const sy2 = ss.to.y;
              sSegs.push({
                x1: sx1,
                y1: sy1,
                x2: sx2,
                y2: sy2,
                minX: sx1 < sx2 ? sx1 : sx2,
                maxX: sx1 > sx2 ? sx1 : sx2,
                minY: sy1 < sy2 ? sy1 : sy2,
                maxY: sy1 > sy2 ? sy1 : sy2,
                dx: ss.dir.x,
                dy: ss.dir.y,
                dist: ss.dist,
                t0: stAcc,
                t1: stAcc + sdt,
                bounceIndex: ss.bounceIndex,
              });
              stAcc += sdt;
            }
            out.push({
              bullet: {
                ...b,
                id: -1000 - k,
                kind: 'shard',
                x: pt.x,
                y: pt.y,
                vx: Math.cos(sAng) * sSpd,
                vy: Math.sin(sAng) * sSpd,
                angle: sAng,
                radius: sRad,
                speed: sSpd,
                age: 0,
                life: WEAPONS.frag.shardLife,
                remaining: WEAPONS.frag.shardLife,
              },
              segs: sSegs,
            });
          }
        }
      }
      out.push({ bullet: b, segs, fragBurst });
    }
    return out;
  }

  private buildSightHazards(ctx: BotContext): SightHazard[] {
    const { self, enemies, map } = ctx;
    const cands = enemies
      .map((e) => ({ e, d: distance(self, e) }))
      .filter(({ e, d }) => e.heldWeapon === 'laser' || d <= 460)
      .sort((a, b) => (b.e.heldWeapon === 'laser' ? 1 : 0) - (a.e.heldWeapon === 'laser' ? 1 : 0) || a.d - b.d)
      .slice(0, 5);

    const out: SightHazard[] = [];
    const pack = (segs: readonly FastBounceSeg[]) =>
      segs.map((s) => ({
        x1: s.from.x,
        y1: s.from.y,
        x2: s.to.x,
        y2: s.to.y,
        minX: s.from.x < s.to.x ? s.from.x : s.to.x,
        maxX: s.from.x > s.to.x ? s.from.x : s.to.x,
        minY: s.from.y < s.to.y ? s.from.y : s.to.y,
        maxY: s.from.y > s.to.y ? s.from.y : s.to.y,
      }));

    // Sun Tzu Cover-Peeking: boost enemy sightline avoidance when our own gun is reloading/dry!
    const selfReloading = self.fireCooldown > 0.08 || (self.ammo === 0 && !ctx.unlimitedAmmo && !self.heldWeapon);

    for (const { e } of cands) {
      const isLaser = e.heldWeapon === 'laser';
      if (!isLaser && e.ammo <= 0 && !ctx.unlimitedAmmo && e.heldWeapon === null) continue;
      const origin = isLaser ? { x: e.x, y: e.y } : muzzlePosition(e);
      const ready = e.fireCooldown <= 0.16 ? 1.0 : 0.42;
      const reloadMult = !isLaser && selfReloading ? 1.45 : 1.0;
      const trace = this.traceBouncesFast(
        origin.x,
        origin.y,
        e.angle,
        isLaser ? WEAPONS.laser.maxBounces : 1,
        isLaser ? WEAPONS.laser.maxRange : 400,
        isLaser ? WEAPONS.laser.radius : SHELL_RADIUS,
        map
      );
      out.push({
        weight: (isLaser ? 13.5 : e.activeBuff === 'triple' ? 1.65 : 1.15) * ready * reloadMult,
        isLaser,
        isFan: false,
        segs: pack(trace.segments),
      });
      if (isLaser) {
        // Wide laser sweep fan covering ~60ms of enemy rotation!
        const fans =
          Math.abs(e.omega) >= 0.45
            ? [
                wrapAngle(e.angle + e.omega * 0.06),
                wrapAngle(e.angle + e.omega * 0.13),
                wrapAngle(e.angle - Math.sign(e.omega) * 0.08),
              ]
            : [
                wrapAngle(e.angle - 0.12),
                wrapAngle(e.angle + 0.12),
                wrapAngle(e.angle - 0.24),
                wrapAngle(e.angle + 0.24),
              ];
        for (const fa of fans) {
          const ft = this.traceBouncesFast(origin.x, origin.y, fa, WEAPONS.laser.maxBounces, 2800, WEAPONS.laser.radius, map);
          out.push({ weight: 7.2 * ready, isLaser: true, isFan: true, segs: pack(ft.segments) });
        }
      }
    }
    return out;
  }

  /**
   * Sun Tzu Pickup Mastery + Enemy Denial:
   *  - Understands independent slots (shield / timedBuff / heldWeapon)
   *  - Actively denies enemy access to Laser/Shield/Homing when reachable first (Voronoi race!)
   *  - Never drops target pickup mid-approach due to single stray bullet (eliminates stopping in front of pickups!)
   */
  private scorePickup(
    ctx: BotContext,
    p: PickupObservation,
    mySteps: number,
    enemyMinSteps: number
  ): number {
    const { self, enemies, bullets } = ctx;
    if (mySteps < 0 || mySteps * 0.65 > p.remaining - 0.4) return -1;

    // Never overwrite a superior heldWeapon (Railgun > Laser > Homing > Frag > Mine)
    if (isHeldWeapon(p.type) && self.heldWeapon) {
      if (HELD_RANK[p.type] <= HELD_RANK[self.heldWeapon]) return -1;
    }

    // Independent shield & Episode 6 status slots: shield denial if enemy is racing right onto it!
    const isShieldDeny = p.type === 'shield' && self.hasShield && enemyMinSteps <= 4 && mySteps <= enemyMinSteps;
    if (p.type === 'shield' && self.hasShield && !isShieldDeny) return -1;

    const table = enemies.length >= 2 ? ROYALE_PICKUP_VAL : DUEL_PICKUP_VAL;
    let val = isShieldDeny ? 0.72 : table[p.type];
    if (val <= 0) return -1;

    const powerItem = isPowerPickup(p.type);
    const superItem =
      p.type === 'railgun' ||
      p.type === 'divineShield' ||
      p.type === 'laser' ||
      p.type === 'magnet' ||
      p.type === 'homing';

    // Already within 1-2 steps? Commit hard so we NEVER hesitate/stop right in front of a pickup!
    if (mySteps <= 1) val *= superItem ? 2.2 : 1.8;
    else if (mySteps === 2) val *= superItem ? 1.6 : 1.35;

    // Voronoi Denial Bonus: beating the enemy to strong Episode 6 pickups swings the entire round!
    if ((p.type === 'laser' || p.type === 'railgun') && mySteps > enemyMinSteps + 2) {
      return -1;
    }
    if (powerItem && enemyMinSteps <= 8 && mySteps <= enemyMinSteps + 1) {
      val *= superItem ? 1.75 : 1.5;
    } else if (mySteps > enemyMinSteps + 3) {
      // Enemy is far closer — reduce priority slightly unless very valuable
      val *= superItem ? 0.62 : 0.48;
    }

    let closeEnemies = 0;
    for (const e of enemies) {
      if (distance(e, p) < 155) closeEnemies++;
    }
    let hotBullets = 0;
    for (const b of bullets) {
      if (b.capturedBy === self.id) continue;
      if (distance(b, p) < 95) hotBullets++;
    }

    if (
      enemies.length >= 2 &&
      mySteps > 1 &&
      self.divineShieldRemaining < 0.8 &&
      (closeEnemies >= (superItem ? 3 : 2) && mySteps > enemyMinSteps + 1 || hotBullets >= (superItem ? 16 : powerItem ? 13 : 9))
    ) {
      return -1;
    }

    // Skip pickups sitting right on top of a live mine (unless Divine Shield active)!
    if (self.divineShieldRemaining < 0.6) {
      for (const m of ctx.mines) {
        if (Math.hypot(m.x - p.x, m.y - p.y) < m.blastRadius + 16) return -1;
      }
    }

    const heatPen = self.divineShieldRemaining > 0.7 ? 1 : 1 / (1 + closeEnemies * 0.38 + hotBullets * 0.09);
    return (val * heatPen * (superItem ? 28 : 23)) / (mySteps + 0.9);
  }

  private selectGoal(ctx: BotContext, myCell: GridCell, myIdx: number): GoalPlan {
    const { self, enemies, pickups, bullets, map } = ctx;
    const myField = bfsDistanceField(myCell, map);
    const isSwarm = enemies.length >= 5;

    const sortedE = enemies.map((e) => ({ e, d: distance(self, e) })).sort((a, b) => a.d - b.d);
    let nearestEnemy = sortedE[0].e;
    let nearestSteps = Infinity;
    let nearestField = bfsDistanceField(cellAt(nearestEnemy, map), map);
    for (let i = 0; i < Math.min(5, sortedE.length); i++) {
      const e = sortedE[i].e;
      const f = bfsDistanceField(cellAt(e, map), map);
      const st = f[myIdx];
      if (st >= 0 && st < nearestSteps) {
        nearestSteps = st;
        nearestEnemy = e;
        nearestField = f;
      }
    }

    if (isSwarm) {
      return this.selectSwarmGoal(ctx, myCell, myIdx, myField, nearestEnemy);
    }

    // 1) Pickup Selection with Voronoi enemy race comparison
    let bestP: { p: PickupObservation; cell: GridCell; field: Int16Array; score: number } | null = null;
    for (const p of pickups) {
      const pc = cellAt(p, map);
      const pIdx = pc.row * map.cols + pc.col;
      const mySt = myField[pIdx];
      const maxSteps = isPowerPickup(p.type) ? 22 : 16;
      if (mySt < 0 || mySt > maxSteps) continue;
      let eMin = 99;
      for (const { e } of sortedE.slice(0, 4)) {
        const ef = bfsDistanceField(cellAt(e, map), map);
        const es = ef[pIdx];
        if (es >= 0 && es < eMin) eMin = es;
      }
      const sc = this.scorePickup(ctx, p, mySt, eMin);
      const thresh = isPowerPickup(p.type) ? (enemies.length >= 2 ? 0.85 : 0.72) : enemies.length >= 2 ? 1.35 : 1.0;
      if (sc > thresh && (!bestP || sc > bestP.score)) {
        bestP = { p, cell: pc, field: bfsDistanceField(pc, map), score: sc };
      }
    }

    let mode = enemies.length >= 2 ? 'V12_ROYALE_FLANK' : 'V12_HUNT';
    let targetCell = cellAt(nearestEnemy, map);
    let distField = nearestField;
    let targetPickup: PickupObservation | null = null;

    // Anti-Homing Corner-Whip Override: 155px/s homing missile ALWAYS catches 108px/s tank in straight halls!
    // Route sharply around the nearest 90-deg corner/T-junction that breaks LOS with the missile!
    const laserHolder = enemies.find((e) => e.heldWeapon === 'laser');
    if (this.coupledHomings.length > 0 && (!bestP || myField[bestP.cell.row * map.cols + bestP.cell.col] > 1)) {
      const hm = this.coupledHomings[0];
      let bestC = myCell;
      let bestSc = -1e9;
      for (let r = 0; r < map.rows; r++) {
        for (let c = 0; c < map.cols; c++) {
          const idx = r * map.cols + c;
          const st = myField[idx];
          if (st < 1 || st > 5) continue;
          const ctr = cellCenter(c, r, map);
          const dH = Math.hypot(ctr.x - hm.x, ctr.y - hm.y);
          if (dH < 75) continue;
          const blocked = this.sweepWallFast(hm.x, hm.y, (ctr.x - hm.x) / dH, (ctr.y - hm.y) / dH, dH, WEAPONS.homing.radius + 1, map).hit;
          const ex = this.cellExits[idx];
          const sc = (blocked ? 140 : 0) + (ex >= 3 ? 45 : ex === 1 ? -70 : 0) + Math.min(dH, 280) * 0.28 - st * 22;
          if (sc > bestSc) {
            bestSc = sc;
            bestC = { col: c, row: r };
          }
        }
      }
      mode = 'V12_HOMING_CORNER';
      targetCell = bestC;
      distField = bfsDistanceField(bestC, map);
    } else if (
      laserHolder &&
      self.divineShieldRemaining < 0.5 &&
      (!bestP || !isPowerPickup(bestP.p.type) || myField[bestP.cell.row * map.cols + bestP.cell.col] > 5)
    ) {
      // Sun Tzu Anti-Laser Cover: keep moving behind a solid wall out of direct laser sightline (st >= 1 so NEVER freeze at spd=0!)
      let bestC = myCell;
      let bestSc = -1e9;
      for (let r = 0; r < map.rows; r++) {
        for (let c = 0; c < map.cols; c++) {
          const idx = r * map.cols + c;
          const st = myField[idx];
          if (st < 1 || st > 4) continue;
          const ctr = cellCenter(c, r, map);
          const dL = Math.hypot(ctr.x - laserHolder.x, ctr.y - laserHolder.y);
          const blocked = dL > 1 && this.sweepWallFast(laserHolder.x, laserHolder.y, (ctr.x - laserHolder.x) / dL, (ctr.y - laserHolder.y) / dL, dL, WEAPONS.laser.radius + 1, map).hit;
          const ex = this.cellExits[idx];
          const sc = (blocked ? 130 : -80) + (ex >= 3 ? 32 : ex === 1 ? -45 : 0) + Math.min(dL, 380) * 0.16 - st * 16;
          if (sc > bestSc) {
            bestSc = sc;
            bestC = { col: c, row: r };
          }
        }
      }
      mode = 'V12_LASER_COVER';
      targetCell = bestC;
      distField = bfsDistanceField(bestC, map);
    } else if (bestP) {
      mode = `V13_GRAB_${bestP.p.type.toUpperCase()}`;
      targetCell = bestP.cell;
      distField = bestP.field;
      targetPickup = bestP.p;
    } else if (enemies.length >= 2) {
      // Episode 6 Royale: keep ultra-safe flank/vantage positioning, while NEVER camping in one open cell!
      // Only direct-push on Divine Shield god-mode or long stalemate when enemy is far.
      const noShotTicks = ctx.tick - this.lastShotTick;
      const shouldDirectPush =
        self.divineShieldRemaining > 0.7 ||
        (noShotTicks > (ctx.time > 45 ? 300 : 420) && nearestSteps >= 5);
      if (shouldDirectPush) {
        mode = 'V13_ROYALE_HUNT';
        let huntE = nearestEnemy;
        let huntField = nearestField;
        if (huntE.divineShieldRemaining > 0.8) {
          for (const { e } of sortedE) {
            if (e.divineShieldRemaining <= 0.5) {
              huntE = e;
              huntField = bfsDistanceField(cellAt(e, map), map);
              break;
            }
          }
        }
        targetCell = cellAt(huntE, map);
        distField = huntField;
      } else {
        targetCell = this.pickRoyaleSafeCell(ctx, myField, enemies, bullets, map);
        distField = bfsDistanceField(targetCell, map);
      }
    }

    let cells = bfsPath(myCell, targetCell, map);
    // Sun Tzu Mine-Avoidance Routing: if armed/arming mines exist, detour cleanly AND sync distField!
    if (ctx.mines.length > 0 && cells.length >= 2 && self.divineShieldRemaining < 0.6) {
      const cols = map.cols;
      const total = cols * map.rows;
      const blocked = new Uint8Array(total);
      for (const m of ctx.mines) {
        const mc = cellAt(m, map);
        const mIdx = mc.row * cols + mc.col;
        if (mIdx !== myIdx) blocked[mIdx] = 1;
      }
      const hasMineOnPath = cells.some((c, i) => i > 0 && blocked[c.row * cols + c.col] === 1);
      if (hasMineOnPath) {
        // Compute mine-free reverse BFS distance field from goalIdx so BOTH path AND bfsProg agree!
        const goalIdx = targetCell.row * cols + targetCell.col;
        const detourDist = new Int16Array(total);
        detourDist.fill(-1);
        const q = new Int16Array(total);
        let qh = 0;
        let qt = 0;
        detourDist[goalIdx] = 0;
        q[qt++] = goalIdx;
        while (qh < qt) {
          const u = q[qh++];
          const nd = detourDist[u] + 1;
          for (const nb of this.cellNbrs[u]) {
            const v = nb.row * cols + nb.col;
            if (detourDist[v] === -1 && (!blocked[v] || v === myIdx)) {
              detourDist[v] = nd;
              q[qt++] = v;
            }
          }
        }
        if (detourDist[myIdx] >= 0) {
          const detour: GridCell[] = [myCell];
          let cur = myIdx;
          let curD = detourDist[myIdx];
          let guard = 0;
          while (curD > 0 && guard++ < total) {
            let nextV = -1;
            for (const nb of this.cellNbrs[cur]) {
              const v = nb.row * cols + nb.col;
              if (detourDist[v] === curD - 1) {
                nextV = v;
                break;
              }
            }
            if (nextV < 0) break;
            const rr = (nextV / cols) | 0;
            detour.push({ col: nextV - rr * cols, row: rr });
            cur = nextV;
            curD--;
          }
          if (detour.length >= 2) {
            cells = detour;
            distField = detourDist;
          }
        }
      }
    }
    const pathPoints = cells.map((c) => cellCenter(c.col, c.row, map));
    if (targetPickup && pathPoints.length > 0) {
      // Exact pickup coordinates at the end of path so we NEVER stop short at cell center!
      pathPoints[pathPoints.length - 1] = { x: targetPickup.x, y: targetPickup.y };
    }

    // Never bypass sweepWall for adjacent pickups: if a wall pillar blocks direct line, step cleanly through doorway midpoint!
    let waypoint: Point = pathPoints[Math.min(1, pathPoints.length - 1)] ?? { x: self.x, y: self.y };
    let directFound = false;
    for (let i = Math.min(pathPoints.length - 1, 5); i >= 1; i--) {
      const pt = pathPoints[i];
      const d = distance(self, pt);
      if (d < 1) continue;
      const dir = { x: (pt.x - self.x) / d, y: (pt.y - self.y) / d };
      if (!sweepWall(self, dir, d, TANK_BOUND_RADIUS + 0.5, map).hit) {
        waypoint = pt;
        directFound = true;
        break;
      }
    }
    if (!directFound && cells.length >= 2) {
      // Direct sweep to next cell center / pickup clipped a doorway pillar: steer cleanly through doorway midpoint first!
      const c0 = cellCenter(cells[0].col, cells[0].row, map);
      const c1 = cellCenter(cells[1].col, cells[1].row, map);
      const door = { x: (c0.x + c1.x) * 0.5, y: (c0.y + c1.y) * 0.5 };
      const dDoor = distance(self, door);
      if (dDoor > 10 && !sweepWall(self, { x: (door.x - self.x) / dDoor, y: (door.y - self.y) / dDoor }, dDoor, TANK_BOUND_RADIUS - 1, map).hit) {
        waypoint = door;
      } else {
        waypoint = c0;
      }
    }

    const hasOffenseBuff = self.activeBuff === 'rapid' || self.activeBuff === 'triple' || self.hasShield;
    const preferStandoff =
      !targetPickup &&
      mode !== 'V13_ROYALE_HUNT' &&
      (enemies.length >= 2 || self.heldWeapon === 'mine' || (!hasOffenseBuff && self.ammo <= 1));

    return {
      mode,
      waypoint,
      pathPoints,
      distField,
      nearestEnemy,
      targetPickup,
      preferStandoff,
      isSwarm: false,
    };
  }

  private pickRoyaleSafeCell(
    ctx: BotContext,
    myField: Int16Array,
    enemies: readonly Tank[],
    bullets: readonly BulletObservation[],
    map: ReadonlyGameMap
  ): GridCell {
    if (this.cachedSafeCell && ctx.tick - this.cachedSafeCell.tick < 12 && this.sameCellTicks < 120) {
      return this.cachedSafeCell.cell;
    }
    const myCellNow = cellAt(ctx.self, map);
    const myIdxNow = myCellNow.row * map.cols + myCellNow.col;
    const noShotTicks = ctx.tick - this.lastShotTick;
    const forceMoveOut = this.sameCellTicks >= 110 || noShotTicks >= 240 || this.spinTicks >= 35;
    let bestCell = myCellNow;
    let bestScore = -Infinity;
    for (let r = 0; r < map.rows; r++) {
      for (let c = 0; c < map.cols; c++) {
        const idx = r * map.cols + c;
        const mySt = myField[idx];
        if (mySt < (forceMoveOut ? 1 : 0) || mySt > 10) continue;
        const pt = cellCenter(c, r, map);
        const exits = this.cellExits[idx];
        let sc = (exits === 1 ? -60 : exits === 2 ? 6 : exits === 3 ? 18 : 24) - mySt * 3.5;
        if (idx === myIdxNow) sc -= this.sameCellTicks * 0.35;
        else if (this.recentCells.includes(idx)) sc -= 14;
        const isOuterCorner = (c <= 1 || c >= map.cols - 2) && (r <= 1 || r >= map.rows - 2);
        if (isOuterCorner) sc -= 24;

        let minEnemyD = Infinity;
        let crowdDanger = 0;
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          const d = Math.hypot(pt.x - e.x, pt.y - e.y);
          if (d < minEnemyD) minEnemyD = d;
          if (d < 195) {
            const f = (195 - d) / 195;
            crowdDanger += f * f * 55;
          }
        }
        // Keep safe standoff (~255px normally, tightening to ~215px if no recent shot)
        const idealD = noShotTicks >= 200 ? 215 : 255;
        sc -= crowdDanger + Math.abs(minEnemyD - idealD) * 0.095;

        let bulletHeat = 0;
        for (let i = 0; i < bullets.length; i++) {
          const b = bullets[i];
          const dNow = Math.hypot(pt.x - b.x, pt.y - b.y);
          if (dNow < 110) bulletHeat += (110 - dNow) * 0.25;
          const dFut = Math.hypot(pt.x - (b.x + b.vx * 0.45), pt.y - (b.y + b.vy * 0.45));
          if (dFut < 100) bulletHeat += (100 - dFut) * 0.28;
        }
        sc -= bulletHeat;

        if (ctx.mines.length > 0) {
          for (const m of ctx.mines) {
            if (Math.hypot(pt.x - m.x, pt.y - m.y) < m.blastRadius + 24) {
              sc -= 180;
              break;
            }
          }
        }

        if (
          !forceMoveOut &&
          this.cachedSafeCell &&
          this.cachedSafeCell.cell.col === c &&
          this.cachedSafeCell.cell.row === r
        ) {
          sc += 8;
        }
        if (sc > bestScore) {
          bestScore = sc;
          bestCell = { col: c, row: r };
        }
      }
    }
    this.cachedSafeCell = { cell: bestCell, score: bestScore, tick: ctx.tick };
    return bestCell;
  }

  private selectSwarmGoal(
    ctx: BotContext,
    myCell: GridCell,
    myIdx: number,
    myField: Int16Array,
    nearestEnemy: Tank
  ): GoalPlan {
    const { self, enemies, pickups, bullets, map } = ctx;
    const cols = map.cols;
    const rows = map.rows;
    const total = cols * rows;

    let plan = this.cachedSwarm;
    if (!plan || plan.myIdx !== myIdx || ctx.tick - plan.tick >= 6) {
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
        const nd = enemyBfs[u] + 1;
        for (const nb of this.cellNbrs[u]) {
          const v = nb.row * cols + nb.col;
          if (enemyBfs[v] > nd) {
            enemyBfs[v] = nd;
            q[qt++] = v;
          }
        }
      }

      const bulletHeat = new Float32Array(total);
      for (const b of bullets) {
        const bc = cellAt(b, map);
        const idx = bc.row * cols + bc.col;
        bulletHeat[idx] += 1.5;
        const fx = b.x + b.vx * 0.45;
        const fy = b.y + b.vy * 0.45;
        if (fx >= 0 && fx < map.width && fy >= 0 && fy < map.height) {
          const fc = cellAt({ x: fx, y: fy }, map);
          bulletHeat[fc.row * cols + fc.col] += 1.0;
        }
      }

      const safeCost = new Float32Array(total);
      const parent = new Int16Array(total);
      safeCost.fill(1e9);
      parent.fill(-1);
      const vis = new Uint8Array(total);
      safeCost[myIdx] = 0;

      for (let iter = 0; iter < total; iter++) {
        let u = -1;
        let bestD = 1e9;
        for (let i = 0; i < total; i++) {
          if (!vis[i] && safeCost[i] < bestD) {
            bestD = safeCost[i];
            u = i;
          }
        }
        if (u < 0 || bestD > 520) break;
        vis[u] = 1;
        for (const nb of this.cellNbrs[u]) {
          const v = nb.row * cols + nb.col;
          if (vis[v]) continue;
          const eb = enemyBfs[v];
          const ex = this.cellExits[v];
          const isCorner = (nb.col <= 1 || nb.col >= cols - 2) && (nb.row <= 1 || nb.row >= rows - 2);
          const isBorder = nb.col === 0 || nb.col === cols - 1 || nb.row === 0 || nb.row === rows - 1;
          let step = 1.0 + bulletHeat[v] * 2.4;
          if (eb === 0) step += 62;
          else if (eb === 1) step += 28;
          else if (eb === 2) step += 8;
          if (ex === 1) step += 24;
          else if (ex >= 3) step -= 0.3;
          if (isCorner) step += 18;
          else if (isBorder) step += 9;
          const nc = bestD + Math.max(0.4, step);
          if (nc < safeCost[v]) {
            safeCost[v] = nc;
            parent[v] = u;
          }
        }
      }

      // 8-Sector 360-deg Escape Gap Detector
      const sectorThreat = new Float32Array(8);
      for (const e of enemies) {
        const dx = e.x - self.x;
        const dy = e.y - self.y;
        const d = Math.hypot(dx, dy);
        if (d > 520) continue;
        const ang = Math.atan2(dy, dx);
        const sec = ((Math.floor(((ang + Math.PI) / (Math.PI * 2)) * 8) % 8) + 8) % 8;
        const w = 1 / (d * 0.012 + 0.5);
        sectorThreat[sec] += w;
        sectorThreat[(sec + 1) & 7] += w * 0.35;
        sectorThreat[(sec + 7) & 7] += w * 0.35;
      }
      let bestSec = 0;
      for (let s = 1; s < 8; s++) if (sectorThreat[s] < sectorThreat[bestSec]) bestSec = s;
      const gapAng = ((bestSec + 0.5) / 8) * Math.PI * 2 - Math.PI;
      const gapDx = Math.cos(gapAng);
      const gapDy = Math.sin(gapAng);

      const cx = map.width * 0.5;
      const cy = map.height * 0.5;
      let cwThreat = 0;
      let ccwThreat = 0;
      const rxS = self.x - cx;
      const ryS = self.y - cy;
      const rLen = Math.max(1, Math.hypot(rxS, ryS));
      const cwX = -ryS / rLen;
      const cwY = rxS / rLen;
      for (const e of enemies) {
        const dx = e.x - self.x;
        const dy = e.y - self.y;
        const d = Math.hypot(dx, dy);
        if (d > 420) continue;
        const proj = (dx * cwX + dy * cwY) / Math.max(1, d);
        if (proj > 0.25) cwThreat += 1 / (d + 40);
        else if (proj < -0.25) ccwThreat += 1 / (d + 40);
      }
      if (this.swarmKiteDir === 1 && cwThreat > ccwThreat * 1.45) this.swarmKiteDir = -1;
      else if (this.swarmKiteDir === -1 && ccwThreat > cwThreat * 1.45) this.swarmKiteDir = 1;
      const kiteTx = cwX * this.swarmKiteDir;
      const kiteTy = cwY * this.swarmKiteDir;

      let bestCell = myCell;
      let bestScore = -1e9;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          const scCost = safeCost[idx];
          if (scCost > 360) continue;
          const mySt = myField[idx];
          if (mySt < 3 || mySt > 18) continue;
          const eb = enemyBfs[idx];
          const ex = this.cellExits[idx];
          const ctr = cellCenter(c, r, map);
          const dx = ctr.x - self.x;
          const dy = ctr.y - self.y;
          const d = Math.max(1, Math.hypot(dx, dy));
          const gapAlign = (dx * gapDx + dy * gapDy) / d;
          const kiteAlign = (dx * kiteTx + dy * kiteTy) / d;
          const isCorner = (c <= 1 || c >= cols - 2) && (r <= 1 || r >= rows - 2);
          const isBorder = c === 0 || c === cols - 1 || r === 0 || r === rows - 1;
          const recentPen = this.recentCells.includes(idx) ? 105 : 0;
          const ringNorm = Math.hypot((ctr.x - cx) / 320, (ctr.y - cy) / 145);
          const ringScore = -Math.abs(ringNorm - 0.85) * 42;
          const voronoi = Math.min(eb - mySt, 4) * 14;
          const sc =
            Math.min(eb, 7) * 32 +
            voronoi +
            gapAlign * 52 +
            kiteAlign * 34 +
            ringScore +
            (ex === 1 ? -140 : ex >= 3 ? 52 : 14) -
            (isCorner ? 175 : isBorder ? 95 : 0) -
            bulletHeat[idx] * 24 -
            scCost * 0.72 -
            recentPen;
          if (sc > bestScore) {
            bestScore = sc;
            bestCell = { col: c, row: r };
          }
        }
      }

      const pathCells: GridCell[] = [];
      let cur = bestCell.row * cols + bestCell.col;
      let guard = 0;
      while (cur >= 0 && guard++ < 40) {
        const cr = (cur / cols) | 0;
        pathCells.push({ col: cur - cr * cols, row: cr });
        if (cur === myIdx) break;
        cur = parent[cur];
      }
      pathCells.reverse();
      if (pathCells.length === 0) pathCells.push(myCell);
      plan = { tick: ctx.tick, myIdx, targetCell: bestCell, pathCells, enemyBfs, bulletHeat, safeCost };
      this.cachedSwarm = plan;
    }

    let mode = 'V12_SWARM_FLOW';
    let targetCell = plan.targetCell;
    let pathCells = plan.pathCells;
    let targetPickup: PickupObservation | null = null;

    let bestP: { p: PickupObservation; cell: GridCell; sc: number } | null = null;
    for (const p of pickups) {
      const pc = cellAt(p, map);
      const pIdx = pc.row * cols + pc.col;
      const mySt = myField[pIdx];
      if (mySt < 0 || mySt > 10) continue;
      if (plan.safeCost[pIdx] > 32 || plan.enemyBfs[pIdx] <= 1 || plan.bulletHeat[pIdx] > 5) continue;
      const base = this.scorePickup(ctx, p, mySt, plan.enemyBfs[pIdx]);
      if (base <= 0) continue;
      const mult =
        p.type === 'divineShield'
          ? 3.0
          : p.type === 'railgun'
          ? 2.8
          : p.type === 'shield' || p.type === 'magnet'
          ? 2.45
          : p.type === 'laser' || p.type === 'camouflage'
          ? 2.0
          : p.type === 'mine'
          ? 1.7
          : 1.35;
      const sc = (base * mult) / (1 + plan.safeCost[pIdx] * 0.05);
      if (sc > 1.2 && (!bestP || sc > bestP.sc)) bestP = { p, cell: pc, sc };
    }
    if (bestP) {
      mode = `V12_SWARM_GRAB_${bestP.p.type.toUpperCase()}`;
      targetCell = bestP.cell;
      targetPickup = bestP.p;
      pathCells = bfsPath(myCell, bestP.cell, map);
    }

    const pathPoints = pathCells.map((c) => cellCenter(c.col, c.row, map));
    if (targetPickup && pathPoints.length > 0) {
      pathPoints[pathPoints.length - 1] = { x: targetPickup.x, y: targetPickup.y };
    }
    let waypoint =
      targetPickup && pathPoints.length <= 2
        ? { x: targetPickup.x, y: targetPickup.y }
        : pathPoints[Math.min(1, pathPoints.length - 1)] ?? { x: self.x, y: self.y };
    for (let i = Math.min(pathPoints.length - 1, 5); i >= 1; i--) {
      const pt = pathPoints[i];
      const d = distance(self, pt);
      if (d < 1) continue;
      if (!sweepWall(self, { x: (pt.x - self.x) / d, y: (pt.y - self.y) / d }, d, TANK_BOUND_RADIUS - 0.5, map).hit) {
        waypoint = pt;
        break;
      }
    }

    return {
      mode,
      waypoint,
      pathPoints,
      distField: bfsDistanceField(targetCell, map),
      nearestEnemy,
      targetPickup,
      preferStandoff: true,
      isSwarm: true,
      swarmEnemyBfs: plan.enemyBfs,
      swarmBulletHeat: plan.bulletHeat,
    };
  }

  /**
   * Unified Run-and-Gun Evaluator:
   * Scores the 17 temporally-consistent base primitives AND (when a high-value shot is ready)
   * aim-aligned moving primitives in ONE common objective space (zero split-brain freeze!).
   */
  private evalUnified(
    ctx: BotContext,
    oracles: readonly BulletOracle[],
    hazards: readonly SightHazard[],
    goal: GoalPlan | null,
    shot: ShotPlan | null,
    survivalOnly: boolean,
    hyst: boolean
  ): EvalResult {
    let best = this.evalBase(ctx, oracles, hazards, goal, shot, survivalOnly, hyst);
    if (survivalOnly || !shot || !goal) return best;

    const { self, enemies } = ctx;
    const canFireSoon = self.fireCooldown <= 0.12 && (self.heldWeapon !== null || self.ammo > 0 || ctx.unlimitedAmmo);
    if (!canFireSoon) return best;

    const isSwarm = goal.isSwarm;
    const err = angleDiff(self.angle, shot.angle);
    const snapLimit =
      shot.kind === 'railgun' || shot.kind === 'laser' || shot.kind === 'homing' || (isSwarm && shot.kind === 'frag')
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
        : 1.15;

    if (Math.abs(err) > snapLimit) return best;

    const snapTurn = clamp(err / TURN_STEP, -1, 1);
    const turnSteps = Math.max(1, Math.min(5, Math.ceil(Math.abs(err) / (CONTEST_PROFILE.turn * 0.08))));

    const aimPrims: Primitive[] = isSwarm
      ? enemies.length >= 6 && shot.kind !== 'laser' && shot.kind !== 'frag' && shot.dist >= 120
        ? [
            { id: 101, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0, isAim: true, aimAngle: shot.angle },
            { id: 104, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 1, isAim: true, aimAngle: shot.angle },
            { id: 105, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: -1, isAim: true, aimAngle: shot.angle },
          ]
        : [
            { id: 100, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 0, isAim: true, aimAngle: shot.angle },
            { id: 101, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0, isAim: true, aimAngle: shot.angle },
            { id: 104, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 1, isAim: true, aimAngle: shot.angle },
            { id: 105, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: -1, isAim: true, aimAngle: shot.angle },
          ]
      : [
          { id: 100, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 0, isAim: true, aimAngle: shot.angle },
          { id: 101, th1: 0, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 0, isAim: true, aimAngle: shot.angle },
          { id: 102, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0, isAim: true, aimAngle: shot.angle },
          { id: 103, th1: 0, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 0, isAim: true, aimAngle: shot.angle },
        ];

    const inHotCombat = best.total > 0 || enemies.some((e) => e.heldWeapon === 'laser') || distance(self, goal.nearestEnemy) < 220;
    let bestAim: EvalResult | null = null;
    let bestAimKey = -1e18;
    for (const p of aimPrims) {
      const r = this.simPrim(ctx, p, oracles, hazards, goal, shot, false, false);
      // Prefer moving Run-and-Gun (th1 !== 0) over freezing at spd=0 (th1 === 0) during hot combat or spin!
      const kineticBonus = (inHotCombat || this.spinTicks >= 30) && p.th1 !== 0 ? 60 : 0;
      const key = r.score + kineticBonus;
      if (!bestAim || r.lethal < bestAim.lethal - 0.1 || (Math.abs(r.lethal - bestAim.lethal) <= 0.1 && key > bestAimKey)) {
        bestAim = r;
        bestAimKey = key;
      }
    }
    // If straight follow-through is threatened in 1v1/4-way, try 4 shoot-and-J-hook escape paths!
    if (!isSwarm && bestAim && bestAim.lethal > 0) {
      const hooks: Primitive[] = [
        { id: 106, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: 1, isAim: true, aimAngle: shot.angle },
        { id: 107, th1: -1, tu1: snapTurn, switchStep: turnSteps, th2: -1, tu2: -1, isAim: true, aimAngle: shot.angle },
        { id: 108, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: 1, isAim: true, aimAngle: shot.angle },
        { id: 109, th1: 1, tu1: snapTurn, switchStep: turnSteps, th2: 1, tu2: -1, isAim: true, aimAngle: shot.angle },
      ];
      for (const p of hooks) {
        const r = this.simPrim(ctx, p, oracles, hazards, goal, shot, false, false);
        const key = r.score + (inHotCombat ? 55 : 0);
        if (r.lethal < bestAim.lethal - 0.1 || (Math.abs(r.lethal - bestAim.lethal) <= 0.1 && key > bestAimKey)) {
          bestAim = r;
          bestAimKey = key;
        }
      }
    }

    if (!bestAim) return best;

    // Don't sacrifice a close strong pickup grab for a routine long-range potshot!
    const grabbingClosePickup =
      goal.targetPickup !== null &&
      shot.kind !== 'railgun' &&
      shot.kind !== 'laser' &&
      shot.kind !== 'homing' &&
      distance(self, goal.targetPickup) < (isPowerPickup(goal.targetPickup.type) ? 220 : 135) &&
      (shot.dist > 155 || shot.bounces >= 1);
    if (grabbingClosePickup) return best;

    const isRoyale = enemies.length >= 2 && !isSwarm;
    const swarmOk =
      !isSwarm ||
      shot.kind === 'railgun' ||
      shot.kind === 'laser' ||
      shot.kind === 'homing' ||
      shot.kind === 'frag' ||
      (bestAim.total <= best.total + 8 && ((shot.bounces === 0 && shot.dist < 220) || bestAim.score >= best.score - 140));

    // Strictly take the aim maneuver ONLY when lethal === 0 (or laser/railgun instant-kill)!
    const safeAim =
      swarmOk &&
      (bestAim.lethal === 0 ||
        ((shot.kind === 'laser' || shot.kind === 'railgun') && bestAim.lethal <= best.lethal + 2) ||
        (isSwarm && best.lethal > 0 && bestAim.lethal <= best.lethal && Math.abs(err) <= 0.35));

    if (safeAim) {
      // Unified comparison: kill value beats routine waypoint-chasing while bullet danger STILL dominates!
      const killVal =
        shot.kind === 'railgun'
          ? 1250
          : shot.kind === 'laser'
          ? isSwarm
            ? 900
            : 1100
          : shot.kind === 'homing'
          ? isSwarm
            ? 520
            : 680
          : shot.kind === 'frag'
          ? isSwarm
            ? 450
            : 600
          : isSwarm
          ? shot.bounces === 0 && shot.dist < 220
            ? 220
            : 120
          : isRoyale
          ? shot.bounces === 0 && shot.dist < 230
            ? 500
            : shot.bounces === 0 || (shot.bounces === 1 && shot.dist < 270)
            ? 340
            : 170
          : shot.bounces === 0 && shot.dist < 240
          ? 560
          : shot.bounces === 0 || shot.isPincer || (shot.bounces === 1 && shot.dist < 290)
          ? 380
          : 210;
      if (bestAim.lethal < best.lethal || bestAim.score + killVal >= best.score) {
        return bestAim;
      }
    }

    return best;
  }

  private evalBase(
    ctx: BotContext,
    oracles: readonly BulletOracle[],
    hazards: readonly SightHazard[],
    goal: GoalPlan | null,
    shot: ShotPlan | null,
    survivalOnly: boolean,
    hyst: boolean
  ): EvalResult {
    let best: EvalResult | null = null;
    for (let i = 0; i < BASE_PRIMS.length; i++) {
      const r = this.simPrim(ctx, BASE_PRIMS[i], oracles, hazards, goal, shot, survivalOnly, hyst);
      if (!best || r.score > best.score) best = r;
    }

    // V13.2 Critically-Damped Closed-Loop Waypoint Pursuit (ZERO bang-bang overshoot, ZERO th=0 spinning!)
    if (!survivalOnly && goal) {
      const wpDist = distance(ctx.self, goal.waypoint);
      if (wpDist > 10) {
        const wpBear = bearing(ctx.self, goal.waypoint);
        const err = angleDiff(ctx.self.angle, wpBear);
        const absErr = Math.abs(err);
        // Smooth proportional gain (~0.15 rad dead-smooth band -> never overshoots even with commitTicks=3!)
        const kTurn = CONTEST_PROFILE.turn * 0.04;
        const fwdTu = absErr < 0.03 ? 0 : clamp(err / kTurn, -1, 1);
        const fwdTh = absErr > 1.35 ? 0.35 : absErr > 0.85 ? 0.72 : 1;
        const pFwd: Primitive = {
          id: 50,
          th1: fwdTh,
          tu1: fwdTu,
          switchStep: ROLL_DTS.length,
          th2: 1,
          tu2: 0,
          pursueMode: 'fwd',
        };
        const rFwd = this.simPrim(ctx, pFwd, oracles, hazards, goal, shot, false, hyst);
        if (!best || rFwd.score > best.score) best = rFwd;

        if (absErr > 1.95 && wpDist < 180) {
          const revErr = angleDiff(wrapAngle(ctx.self.angle + Math.PI), wpBear);
          const revTu = Math.abs(revErr) < 0.03 ? 0 : clamp(revErr / kTurn, -1, 1);
          const pRev: Primitive = {
            id: 52,
            th1: -1,
            tu1: revTu,
            switchStep: ROLL_DTS.length,
            th2: -1,
            tu2: 0,
            pursueMode: 'rev',
          };
          const rRev = this.simPrim(ctx, pRev, oracles, hazards, goal, shot, false, hyst);
          if (!best || rRev.score > best.score) best = rRev;
        }
      }
    }

    return best!;
  }

  private resolveCrisis(
    ctx: BotContext,
    oracles: readonly BulletOracle[],
    hazards: readonly SightHazard[],
    goal: GoalPlan | null,
    shot: ShotPlan | null,
    survivalOnly: boolean,
    bestBase: EvalResult
  ): EvalResult {
    if (this.activeBeam) {
      if (ctx.tick >= this.activeBeam.expireTick || bestBase.lethal === 0) {
        this.activeBeam = null;
      } else {
        const sim = this.simBeam(ctx, this.activeBeam, oracles, hazards, goal, shot, survivalOnly);
        if (sim.lethal === 0) return sim;
        if (sim.lethal < bestBase.lethal - 2) bestBase = sim;
        else this.activeBeam = null;
      }
    }

    if (this.activeCrisis) {
      if (ctx.tick >= this.activeCrisis.expireTick || bestBase.lethal === 0) {
        this.activeCrisis = null;
      } else {
        const rem = (this.activeCrisis.swTick - ctx.tick) * ctx.dt;
        const m = this.activeCrisis.prim;
        let shifted: Primitive;
        if (rem <= 0) {
          shifted = { id: m.id, th1: m.th2, tu1: m.tu2, switchStep: 9, th2: m.th2, tu2: m.tu2 };
        } else {
          let sw = 1;
          while (sw < ROLL_CUM.length && ROLL_CUM[sw - 1] < rem) sw++;
          shifted = { id: m.id, th1: m.th1, tu1: m.tu1, switchStep: sw, th2: m.th2, tu2: m.tu2 };
        }
        const sim = this.simPrim(ctx, shifted, oracles, hazards, goal, shot, survivalOnly, false);
        if (sim.lethal === 0) return sim;
        if (sim.lethal < bestBase.lethal - 2) bestBase = sim;
        else this.activeCrisis = null;
      }
    }

    if (bestBase.lethal <= 0) return bestBase;

    // Stage A: 28 2-stage Crisis Escapes
    let best = bestBase;
    let bestP: Primitive | null = null;
    for (let i = 0; i < CRISIS_PRIMS.length; i++) {
      const m = CRISIS_PRIMS[i];
      const r = this.simPrim(ctx, m, oracles, hazards, goal, shot, survivalOnly, false);
      if (r.lethal < best.lethal - 2 || (Math.abs(r.lethal - best.lethal) <= 2 && r.score > best.score + 10)) {
        best = r;
        bestP = m;
      }
    }
    if (bestP && best.lethal < bestBase.lethal - 2 && bestP.switchStep < 9) {
      const swSec = ROLL_CUM[Math.max(0, Math.min(ROLL_CUM.length - 1, bestP.switchStep - 1))];
      const swTick = ctx.tick + Math.max(2, Math.round(swSec / ctx.dt));
      this.activeCrisis = { prim: bestP, swTick, expireTick: swTick + 32 };
    }
    if (best.lethal <= 0) return best;

    // Stage B: Adaptive 3-Stage Beam-Search Escape
    return this.solveBeam(ctx, oracles, hazards, goal, shot, survivalOnly, best);
  }

  private initState(pose: TankPose): SimState {
    return {
      x: pose.x,
      y: pose.y,
      angle: pose.angle,
      tPrev: 0,
      lethal: 0,
      direct: 0,
      graze: 0,
      total: 0,
      wallHits: 0,
      lineExp: 0,
      grabbedTargetPickup: false,
      overwritePen: 0,
      earlyDist: 0,
      homings: this.coupledHomings.length > 0 ? this.coupledHomings.map((h) => ({ ...h })) : undefined,
    };
  }

  private cloneState(st: SimState): SimState {
    return { ...st, homings: st.homings ? st.homings.map((h) => ({ ...h })) : undefined };
  }

  private advanceSteps(
    ctx: BotContext,
    st: SimState,
    th: number,
    tu: number,
    s0: number,
    s1: number,
    oracles: readonly BulletOracle[],
    hazards: readonly SightHazard[],
    targetPickup: PickupObservation | null,
    survivalOnly: boolean,
    aimAngle?: number,
    pursueMode?: 'fwd' | 'pivot' | 'rev',
    pursueGoal?: GoalPlan | null
  ): void {
    const { self, enemies, mines, pickups, map } = ctx;
    const myHeldRank = self.heldWeapon ? HELD_RANK[self.heldWeapon] : 0;
    const baseSpd = th >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
    const cache = this.activeCache;
    const bSegs = cache.bSegs;
    const bLen = bSegs.length;
    const frags = cache.frags;
    const fLen = frags.length;
    const sSegs = cache.sSegs;
    const sLen = sSegs.length;
    const cSegs = cache.cSegs;
    const cLen = cSegs.length;
    const mLen = mines.length;
    const nearEnemies: Tank[] = [];
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (Math.abs(e.x - st.x) < 140 && Math.abs(e.y - st.y) < 140) nearEnemies.push(e);
    }
    const tankMinDist = TANK_HALF_WIDTH * 2 + 1.5;
    const tankMinDistSq = tankMinDist * tankMinDist;
    const constantAngle = tu === 0 && aimAngle === undefined && pursueMode === undefined;
    let cosE = Math.cos(st.angle);
    let sinE = Math.sin(st.angle);
    let pursueIdx = 1;
    let passedWp = false;
    const pursuePts = pursueGoal?.pathPoints;
    if (pursueMode && pursueGoal && pursuePts && pursuePts.length > 1) {
      pursueIdx = 1;
      for (let i = 1; i < pursuePts.length; i++) {
        if (Math.hypot(pursuePts[i].x - pursueGoal.waypoint.x, pursuePts[i].y - pursueGoal.waypoint.y) < 2) {
          pursueIdx = i;
          break;
        }
      }
    }

    for (let s = s0; s < s1; s++) {
      const dt = ROLL_DTS[s];
      const tNow = st.tPrev + dt;
      const prevX = st.x;
      const prevY = st.y;
      const prevAng = st.angle;

      const subSteps = th === 0 && constantAngle ? 1 : dt > 0.14 ? 3 : dt > 0.085 ? 2 : 1;
      const subDt = dt / subSteps;
      let hitW = false;
      for (let k = 0; k < subSteps; k++) {
        let stepTh = th;
        let stepSpd = baseSpd;
        if (pursueMode && pursueGoal) {
          let tx = pursueGoal.waypoint.x;
          let ty = pursueGoal.waypoint.y;
          if (!passedWp && Math.hypot(tx - st.x, ty - st.y) < 16) {
            passedWp = true;
            if (pursuePts && pursueIdx < pursuePts.length - 1) {
              // If waypoint matched pathPoints[pursueIdx], advance; if doorway, target pathPoints[1]!
              if (Math.hypot(pursuePts[pursueIdx].x - tx, pursuePts[pursueIdx].y - ty) < 2) {
                pursueIdx++;
              }
            }
          }
          if (passedWp && pursuePts && pursuePts.length > 0) {
            while (pursueIdx < pursuePts.length - 1 && Math.hypot(pursuePts[pursueIdx].x - st.x, pursuePts[pursueIdx].y - st.y) < 16) {
              pursueIdx++;
            }
            const pt = pursuePts[Math.min(pursueIdx, pursuePts.length - 1)];
            tx = pt.x;
            ty = pt.y;
          }
          const bear = Math.atan2(ty - st.y, tx - st.x);
          const maxTurn = CONTEST_PROFILE.turn * subDt;
          if (pursueMode === 'rev') {
            const revErr = angleDiff(wrapAngle(st.angle + Math.PI), bear);
            st.angle = wrapAngle(st.angle + clamp(revErr, -maxTurn, maxTurn));
            stepTh = -1;
            stepSpd = CONTEST_PROFILE.reverseSpeed;
          } else {
            const err = angleDiff(st.angle, bear);
            st.angle = wrapAngle(st.angle + clamp(err, -maxTurn, maxTurn));
            const absE = Math.abs(err);
            stepTh = absE > 1.35 ? 0.35 : absE > 0.85 ? 0.72 : 1;
            stepSpd = CONTEST_PROFILE.speed;
          }
          cosE = Math.cos(st.angle);
          sinE = Math.sin(st.angle);
        } else if (!constantAngle) {
          if (aimAngle !== undefined) {
            const maxTurn = CONTEST_PROFILE.turn * subDt;
            st.angle = wrapAngle(st.angle + clamp(angleDiff(st.angle, aimAngle), -maxTurn, maxTurn));
          } else {
            st.angle = wrapAngle(st.angle + tu * CONTEST_PROFILE.turn * subDt);
          }
          cosE = Math.cos(st.angle);
          sinE = Math.sin(st.angle);
        }
        let nx = st.x + cosE * stepTh * stepSpd * subDt;
        let ny = st.y + sinE * stepTh * stepSpd * subDt;
        if (nearEnemies.length > 0 && s < 4) {
          for (let ei = 0; ei < nearEnemies.length; ei++) {
            const e = nearEnemies[ei];
            const dx = nx - e.x;
            const dy = ny - e.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < tankMinDistSq && d2 > 1e-4) {
              const d = Math.sqrt(d2);
              const push = tankMinDist - d + 0.2;
              nx += (dx / d) * push;
              ny += (dy / d) * push;
              hitW = true;
            }
          }
        }
        this.resolveWallFast(nx, ny, cosE, sinE, map);
        st.x = this.wrX;
        st.y = this.wrY;
        if (this.wrHit) hitW = true;
      }
      if (hitW) st.wallHits++;
      if (s < 4) st.earlyDist += Math.hypot(st.x - prevX, st.y - prevY);

      const dAng = constantAngle ? 0 : angleDiff(prevAng, st.angle);
      const invDt = 1 / dt;
      const tvx = (st.x - prevX) * invDt;
      const tvy = (st.y - prevY) * invDt;
      const tMinX = prevX < st.x ? prevX : st.x;
      const tMaxX = prevX > st.x ? prevX : st.x;
      const tMinY = prevY < st.y ? prevY : st.y;
      const tMaxY = prevY > st.y ? prevY : st.y;

      // Episode 6 Divine Shield: while absolute invulnerability covers tNow, skip damage penalties!
      const divineCovered = self.divineShieldRemaining > tNow + 0.12;

      // 0) Episode 6 Charging Laser / Railgun Warning Beam Avoidance (top-priority lethal threat!)
      if (!divineCovered && cLen > 0) {
        for (let ci = 0; ci < cLen; ci++) {
          const cs = cSegs[ci];
          if (tNow < cs.remaining - 0.16 && s > 0) continue;
          if (st.tPrev > cs.remaining + 0.08) continue;
          const pad = TANK_BOUND_RADIUS + cs.radius + 10;
          if (st.x + pad < cs.minX || st.x - pad > cs.maxX || st.y + pad < cs.minY || st.y - pad > cs.maxY) {
            continue;
          }
          const cp = closestPointOnSegment(st.x, st.y, cs.x1, cs.y1, cs.x2, cs.y2);
          const gap = obbDistFast(cp.x, cp.y, st.x, st.y, cosE, sinE) - cs.radius;
          if (gap <= 6.5) {
            const pen = 560 / (cs.remaining + 0.06);
            st.direct += pen;
            st.total += pen;
            st.lethal += pen;
          } else if (gap < 18) {
            const frac = (18 - gap) / 11.5;
            const pen = (95 * frac * frac) / (cs.remaining + 0.12);
            st.graze += pen;
            st.total += pen;
          }
        }
      }

      // 1) Flat Pre-Filtered Synchronized ±20ms-Padded Continuous Collision Oracle (zero-alloc, ~10x fewer iterations!)
      for (let si = 0; !divineCovered && si < bLen; si++) {
        const seg = bSegs[si];
        if (seg.minSelfT >= 0 && tNow < seg.minSelfT) continue;
        const ta = seg.t0 > st.tPrev - 0.02 ? seg.t0 : st.tPrev - 0.02;
        const tb = seg.t1 < tNow + 0.025 ? seg.t1 : tNow + 0.025;
        if (tb < ta) continue;
        const pad = seg.pad;
        if (
          tMaxX + pad < seg.minX ||
          tMinX - pad > seg.maxX ||
          tMaxY + pad < seg.minY ||
          tMinY - pad > seg.maxY
        ) {
          continue;
        }

        const bvx = seg.bvx;
        const bvy = seg.bvy;
        const clTa = ta < st.tPrev ? st.tPrev : ta > tNow ? tNow : ta;
        const txA = prevX + tvx * (clTa - st.tPrev);
        const tyA = prevY + tvy * (clTa - st.tPrev);
        const bxA = seg.x1 + bvx * (ta - seg.t0);
        const byA = seg.y1 + bvy * (ta - seg.t0);

        const rx = bxA - txA;
        const ry = byA - tyA;
        const rvx = bvx - tvx;
        const rvy = bvy - tvy;
        const rv2 = rvx * rvx + rvy * rvy;
        const span = tb - ta;
        let u = 0;
        if (rv2 > 1e-4 && span > 0) {
          u = -(rx * rvx + ry * rvy) / rv2;
          if (u < 0) u = 0;
          else if (u > span) u = span;
        }

        const bxS = bxA + bvx * u;
        const byS = byA + bvy * u;
        const tStar = ta + u;
        const fracT = clamp((tStar - st.tPrev) * invDt, 0, 1);
        const txS = prevX + (st.x - prevX) * fracT;
        const tyS = prevY + (st.y - prevY) * fracT;
        const dxS = bxS - txS;
        const dyS = byS - tyS;
        if (dxS * dxS + dyS * dyS > seg.padSq) continue;

        let cosS = cosE;
        let sinS = sinE;
        if (!constantAngle) {
          const angS = wrapAngle(prevAng + dAng * fracT);
          cosS = Math.cos(angS);
          sinS = Math.sin(angS);
        }
        let gap = obbDistFast(bxS, byS, txS, tyS, cosS, sinS) - seg.radius;
        if (gap > 3.5 && gap < 10.5) {
          const g2 = obbDistFast(bxS + bvx * 0.018, byS + bvy * 0.018, txS, tyS, cosS, sinS) - seg.radius;
          if (g2 < gap) gap = g2;
          const g3 = obbDistFast(bxS - bvx * 0.018, byS - bvy * 0.018, txS, tyS, cosS, sinS) - seg.radius;
          if (g3 < gap) gap = g3;
        }

        if (gap <= 3.8) {
          const pen = 320 / (tStar + 0.1);
          st.direct += pen;
          st.total += pen;
          if (tStar <= 0.78) st.lethal += pen;
        } else if (gap < 12.2) {
          const frac = (12.2 - gap) / 8.4;
          const pen = (46 * frac * frac) / (tStar + 0.2);
          st.graze += pen;
          st.total += pen;
          if (tStar <= 0.55 && gap < 6.6) st.lethal += pen * 0.45;
        }
      }

      for (let fi = 0; !divineCovered && fi < fLen; fi++) {
        const fb = frags[fi];
        if (tNow >= fb.t - 0.18) {
          const df = Math.hypot(st.x - fb.x, st.y - fb.y);
          if (df < 128) {
            this.sweepWallInto(fb.x, fb.y, (st.x - fb.x) / Math.max(1, df), (st.y - fb.y) / Math.max(1, df), df, 2.5, map);
            if (!this.swHit) {
              const pen = ((128 - df) * 2.2) / (tNow + 0.18);
              st.direct += pen;
              st.total += pen;
              if (tNow <= 0.78) st.lethal += pen;
            }
          }
        }
      }

      // 1b) Coupled closed-loop enemy Homing missile pursuit
      if (!divineCovered && st.homings && st.homings.length > 0) {
        const midX = (prevX + st.x) * 0.5;
        const midY = (prevY + st.y) * 0.5;
        const midAng = wrapAngle(prevAng + dAng * 0.5);
        const cosM = Math.cos(midAng);
        const sinM = Math.sin(midAng);
        const myFutField = bfsDistanceField(cellAt({ x: st.x, y: st.y }, map), map);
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
              const hitW =
                dT < 380
                  ? this.sweepWallFast(h.x, h.y, (st.x - h.x) / dT, (st.y - h.y) / dT, dT, h.radius + 1, map).hit
                  : true;
              if (hitW) {
                const hc = cellAt({ x: h.x, y: h.y }, map);
                const hIdx = hc.row * map.cols + hc.col;
                let minS = myFutField[hIdx];
                let nextC = hc;
                for (const nb of this.cellNbrs[hIdx]) {
                  const sv = myFutField[nb.row * map.cols + nb.col];
                  if (sv >= 0 && sv < minS) {
                    minS = sv;
                    nextC = nb;
                  }
                }
                const ctr = cellCenter(nextC.col, nextC.row, map);
                aimX = ctr.x;
                aimY = ctr.y;
              }
            }
            const maxTurn = WEAPONS.homing.turnRate * stepH;
            h.angle = wrapAngle(h.angle + clamp(angleDiff(h.angle, Math.atan2(aimY - h.y, aimX - h.x)), -maxTurn, maxTurn));
            const hx0 = h.x;
            const hy0 = h.y;
            const hdx = Math.cos(h.angle);
            const hdy = Math.sin(h.angle);
            const mLen = h.speed * stepH;
            const wh = this.sweepWallFast(hx0, hy0, hdx, hdy, mLen, h.radius, map);
            if (wh.hit) {
              const rem = Math.max(0, mLen - wh.dist);
              const vn = hdx * wh.nx + hdy * wh.ny;
              h.angle = Math.atan2(hdy - 2 * vn * wh.ny, hdx - 2 * vn * wh.nx);
              h.x = wh.px + wh.nx * 0.08 + Math.cos(h.angle) * rem;
              h.y = wh.py + wh.ny * 0.08 + Math.sin(h.angle) * rem;
            } else {
              h.x = hx0 + hdx * mLen;
              h.y = hy0 + hdy * mLen;
            }
            const cpE = closestPointOnSegment(st.x, st.y, hx0, hy0, h.x, h.y);
            const cpM = closestPointOnSegment(midX, midY, hx0, hy0, h.x, h.y);
            const gE = obbDistFast(cpE.x, cpE.y, st.x, st.y, cosE, sinE) - h.radius;
            const gM = obbDistFast(cpM.x, cpM.y, midX, midY, cosM, sinM) - h.radius;
            const gap = gE < gM ? gE : gM;
            if (gap <= 4.0) {
              const pen = 350 / (tNow + 0.1);
              st.direct += pen;
              st.total += pen;
              if (tNow <= 0.88) st.lethal += pen;
            } else if (gap < 15.0) {
              const frac = (15.0 - gap) / 11.0;
              const pen = (54 * frac * frac) / (tNow + 0.18);
              st.graze += pen;
              st.total += pen;
              if (tNow <= 0.62 && gap < 8.0) st.lethal += pen * 0.5;
            }
          }
          if (s === ROLL_DTS.length - 1 && h.remaining > 0.15) {
            const dEnd = Math.hypot(st.x - h.x, st.y - h.y);
            if (dEnd < 185) {
              if (!this.sweepWallFast(h.x, h.y, (st.x - h.x) / Math.max(1, dEnd), (st.y - h.y) / Math.max(1, dEnd), dEnd, h.radius + 1, map).hit) {
                const pen = (185 - dEnd) * 0.55;
                st.graze += pen;
                st.total += pen;
              }
            }
          }
        }
      }

      // 2) Mines (strict blast + trigger avoidance, aware 0.28s before arming!)
      for (let mi = 0; !divineCovered && mi < mLen; mi++) {
        const m = mines[mi];
        if (!m.armed && m.armRemaining > tNow + 0.28) continue;
        const dm = Math.hypot(st.x - m.x, st.y - m.y);
        if (dm < m.blastRadius + 11) {
          const pen = 320 / (tNow + 0.1);
          st.direct += pen;
          st.total += pen;
          st.lethal += pen;
        } else if (dm < m.blastRadius + 28) {
          const pen = ((m.blastRadius + 28 - dm) * 3.4) / (tNow + 0.2);
          st.graze += pen;
          st.total += pen;
        }
      }

      // 3) Pickup Grab Confirmation & Smart Overwrite Detour (ZERO freezing in front of pickups!)
      if (targetPickup && !st.grabbedTargetPickup && s <= 6) {
        if (Math.hypot(st.x - targetPickup.x, st.y - targetPickup.y) <= PICKUP_GRAB_RADIUS) {
          st.grabbedTargetPickup = true;
        }
      }
      if (myHeldRank >= 3 && pickups.length > 0 && s <= 5) {
        for (const p of pickups) {
          if (isHeldWeapon(p.type) && HELD_RANK[p.type] < myHeldRank) {
            if (Math.hypot(st.x - p.x, st.y - p.y) <= PICKUP_GRAB_RADIUS + 2) {
              st.overwritePen += 62;
            }
          }
        }
      }

      // 4) Pre-Filtered Enemy Sightline & Laser Swept-Fan Pre-Dodge
      if (!survivalOnly && s <= 4 && sLen > 0) {
        const lPad = TANK_BOUND_RADIUS + 14;
        const lPadSq = lPad * lPad;
        for (let si = 0; si < sLen; si++) {
          const seg = sSegs[si];
          if (st.x + lPad < seg.minX || st.x - lPad > seg.maxX || st.y + lPad < seg.minY || st.y - lPad > seg.maxY) {
            continue;
          }
          const sdx = seg.x2 - seg.x1;
          const sdy = seg.y2 - seg.y1;
          const lenSq = sdx * sdx + sdy * sdy;
          let tt = 0;
          if (lenSq > EPS) {
            tt = ((st.x - seg.x1) * sdx + (st.y - seg.y1) * sdy) / lenSq;
            if (tt < 0) tt = 0;
            else if (tt > 1) tt = 1;
          }
          const cpx = seg.x1 + tt * sdx;
          const cpy = seg.y1 + tt * sdy;
          const ex = st.x - cpx;
          const ey = st.y - cpy;
          if (ex * ex + ey * ey > lPadSq) continue;
          const gap = obbDistFast(cpx, cpy, st.x, st.y, cosE, sinE);
          if (gap < 11) {
            const prox = (11 - gap) / 11;
            if (seg.isLaser) {
              const lp = (prox * (seg.isFan ? 22 : 62) * (seg.weight / 10)) / (tNow + 0.18);
              st.direct += lp;
              st.total += lp;
            } else {
              st.lineExp += prox * seg.weight * 5.0;
            }
          }
        }
      }

      st.tPrev = tNow;
    }
  }

  private finalizeScore(
    ctx: BotContext,
    st: SimState,
    id: number,
    th1: number,
    tu1: number,
    isAim: boolean,
    oracles: readonly BulletOracle[],
    goal: GoalPlan | null,
    shot: ShotPlan | null,
    survivalOnly: boolean,
    hyst: boolean
  ): EvalResult {
    const { self, enemies, map } = ctx;
    const isSwarm = Boolean(goal?.isSwarm);
    const { x, y, angle } = st;

    const endCell = cellAt({ x, y }, map);
    const endIdx = endCell.row * map.cols + endCell.col;
    const exits = this.cellExits[endIdx];
    const underFire = oracles.length > 0 || this.coupledHomings.length > 0;
    const headroom = underFire ? (exits === 1 ? -16 : exits * 9.5) : exits * 2.2;
    const ctr = cellCenter(endCell.col, endCell.row, map);
    const wallCenterBias = -Math.hypot(x - ctr.x, y - ctr.y) * 0.4;

    // Anti-2-wall L-corner wedging under fire
    let cornerPinPen = 0;
    if (underFire) {
      const lx = x - endCell.col * map.cell;
      const ly = y - endCell.row * map.cell;
      const closeW =
        (map.hWalls[endCell.row][endCell.col] && ly < 21 ? 1 : 0) +
        (map.hWalls[endCell.row + 1][endCell.col] && map.cell - ly < 21 ? 1 : 0) +
        (map.vWalls[endCell.row][endCell.col] && lx < 21 ? 1 : 0) +
        (map.vWalls[endCell.row][endCell.col + 1] && map.cell - lx < 21 ? 1 : 0);
      if (closeW >= 2) cornerPinPen = 26;
    }

    let goalScore = 0;
    let swarmExtra = 0;
    if (!survivalOnly && goal) {
      const progress = distance(self, goal.waypoint) - Math.hypot(x - goal.waypoint.x, y - goal.waypoint.y);
      const startCell = cellAt(self, map);
      const startBfs = goal.distField[startCell.row * map.cols + startCell.col];
      const endBfs = goal.distField[endIdx];
      const bfsProg = startBfs >= 0 && endBfs >= 0 ? (startBfs - endBfs) * 34 : 0;
      const align = Math.cos(angleDiff(angle, bearing({ x, y }, goal.waypoint))) * 14;
      goalScore =
        progress * (isSwarm ? 3.2 : goal.targetPickup ? 1.85 : 1.45) +
        bfsProg * (isSwarm ? 1.7 : 1.0) +
        align * (isSwarm ? 1.5 : 1.0);

      // Explicit pickup sweep-through reward (stronger for Episode 6 power pickups — zero hesitation!)
      if (st.grabbedTargetPickup) {
        goalScore += goal.targetPickup && isPowerPickup(goal.targetPickup.type) ? 195 : 140;
      }

      // Unified Run-and-Gun tiebreaker: while moving/dodging safely, prefer angles facing our firing solution!
      if (shot && st.lethal === 0 && !isSwarm) {
        const aimCos = Math.cos(angleDiff(angle, shot.angle));
        goalScore += aimCos * (shot.kind === 'railgun' || shot.kind === 'laser' ? 40 : 18);
      }

      const dEnemy = Math.hypot(x - goal.nearestEnemy.x, y - goal.nearestEnemy.y);
      if (self.divineShieldRemaining > 0.5 && !goal.targetPickup) {
        // Divine Shield 3s god-mode: press straight in for point-blank kill!
        goalScore -= Math.abs(dEnemy - 85) * 0.34;
      } else if (goal.preferStandoff) {
        const ideal = enemies.length >= 2 ? 290 : 210;
        goalScore -= Math.abs(dEnemy - ideal) * 0.16;
      } else if (self.hasShield && enemies.length === 1 && !goal.targetPickup) {
        // Sun Tzu Shield Aggressive Push: leverage 1-hit armor to press into point-blank execution range!
        goalScore -= Math.abs(dEnemy - 115) * 0.24;
      } else if (dEnemy < 96) {
        goalScore -= (96 - dEnemy) * 0.85;
      }

      if (enemies.length >= 2) {
        let nearby = 0;
        for (const e of enemies) if (Math.hypot(x - e.x, y - e.y) < 195) nearby++;
        if (nearby >= 2) goalScore -= nearby * 50;
      }

      if (isSwarm) {
        const startExits = this.cellExits[startCell.row * map.cols + startCell.col];
        if (exits === 1) swarmExtra -= 95;
        else if (startExits === 1 && exits >= 2) swarmExtra += 90;
        else if (exits >= 3) swarmExtra += 26;

        const ec = endCell.col;
        const er = endCell.row;
        const endCorner = (ec <= 1 || ec >= map.cols - 2) && (er <= 1 || er >= map.rows - 2);
        const endBorder = ec === 0 || ec === map.cols - 1 || er === 0 || er === map.rows - 1;
        if (endCorner) swarmExtra -= 115;
        else if (endBorder) swarmExtra -= 58;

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

        for (let i = 0; i < enemies.length; i++) {
          const de = Math.hypot(x - enemies[i].x, y - enemies[i].y);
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
          const sIdx = startCell.row * map.cols + startCell.col;
          swarmExtra += (goal.swarmBulletHeat[sIdx] - goal.swarmBulletHeat[endIdx]) * 16 - goal.swarmBulletHeat[endIdx] * 14;
        }
        if (th1 > 0 && st.earlyDist >= 16) swarmExtra += 34;
        else if (th1 === 0 && tu1 !== 0 && st.lethal === 0) swarmExtra -= 48;
      }
    }

    // Keep moving! Never let wallGrind force th1=0 freeze in 1v1/4-way; penalize zero-throttle sitting duck under fire!
    const wallGrind = isSwarm && th1 !== 0 && st.earlyDist < 10;
    const swarmStall = isSwarm && this.swarmStallTicks >= 18;
    const travelStall = !isSwarm && !survivalOnly && this.travelStallTicks >= 36 && st.total === 0;
    const enemyHasLaser = enemies.some((e) => e.heldWeapon === 'laser');
    const idleStop = th1 === 0 && tu1 === 0 && (travelStall || Boolean(goal?.targetPickup) || enemyHasLaser);
    let inertia = 0;
    if (hyst && !(isSwarm && (id === 16 || wallGrind || th1 === 0)) && !idleStop) {
      const antiJitter = st.lethal === 0 ? 1.35 : 1.0;
      if (id === this.lastManeuverId) inertia += 16 * antiJitter;
      if (th1 !== 0 && Math.sign(th1) === Math.sign(this.lastThrottle)) inertia += 14 * antiJitter;
      if (tu1 !== 0 && Math.sign(tu1) === Math.sign(this.lastTurn)) inertia += 5;
    }

    const stopPen =
      th1 === 0 && tu1 === 0
        ? isSwarm
          ? 155
          : travelStall || goal?.targetPickup
          ? 240
          : underFire || enemyHasLaser
          ? 110
          : 54
        : th1 === 0 && !isAim && (underFire || enemyHasLaser)
        ? 62
        : wallGrind
        ? 95
        : 0;

    // Anti-spin penalty: if we've already been spinning in the same cell, strongly reward leaving the cell!
    const spinLeavePen =
      !survivalOnly && this.spinTicks >= 45 && endIdx === this.lastCellIdx && st.lethal === 0 ? 75 : 0;

    const dangerCost = isSwarm ? st.lethal * 48 + st.direct * 85 + st.graze * 4 : st.total * 62;
    const score =
      -dangerCost -
      st.lineExp * (isSwarm ? 2.0 : 4.6) -
      st.wallHits * (swarmStall ? 7 : travelStall ? 10 : 20) -
      st.overwritePen -
      cornerPinPen -
      spinLeavePen +
      headroom +
      wallCenterBias +
      goalScore +
      swarmExtra +
      inertia -
      stopPen;

    return {
      id,
      th: th1,
      tu: tu1,
      score,
      lethal: st.lethal,
      direct: st.direct,
      total: st.total,
      endPose: { x, y, angle },
      isAim,
    };
  }

  private simPrim(
    ctx: BotContext,
    m: Primitive,
    oracles: readonly BulletOracle[],
    hazards: readonly SightHazard[],
    goal: GoalPlan | null,
    shot: ShotPlan | null,
    survivalOnly: boolean,
    hyst: boolean,
    startPose?: TankPose
  ): EvalResult {
    const st = this.initState(startPose ?? ctx.self);
    const sw = clamp(m.switchStep, 0, ROLL_DTS.length);
    const tp = goal?.targetPickup ?? null;
    if (sw > 0) this.advanceSteps(ctx, st, m.th1, m.tu1, 0, sw, oracles, hazards, tp, survivalOnly, m.aimAngle, m.pursueMode, goal);
    if (sw < ROLL_DTS.length) this.advanceSteps(ctx, st, m.th2, m.tu2, sw, ROLL_DTS.length, oracles, hazards, tp, survivalOnly);
    return this.finalizeScore(ctx, st, m.id, m.th1, m.tu1, Boolean(m.isAim), oracles, goal, shot, survivalOnly, hyst);
  }

  private simBeam(
    ctx: BotContext,
    plan: BeamPlan,
    oracles: readonly BulletOracle[],
    hazards: readonly SightHazard[],
    goal: GoalPlan | null,
    shot: ShotPlan | null,
    survivalOnly: boolean
  ): EvalResult {
    const st = this.initState(ctx.self);
    const tp = goal?.targetPickup ?? null;
    const r1 = (plan.sw1Tick - ctx.tick) * ctx.dt;
    const r2 = (plan.sw2Tick - ctx.tick) * ctx.dt;
    let fTh = plan.th3;
    let fTu = plan.tu3;
    let s1 = 0;
    if (r1 > 0) {
      s1 = 1;
      while (s1 < ROLL_CUM.length && ROLL_CUM[s1 - 1] < r1) s1++;
      fTh = plan.th1;
      fTu = plan.tu1;
      this.advanceSteps(ctx, st, plan.th1, plan.tu1, 0, s1, oracles, hazards, tp, survivalOnly);
    }
    let s2 = s1;
    if (r2 > 0 && s1 < ROLL_DTS.length) {
      s2 = Math.max(s1, 1);
      while (s2 < ROLL_CUM.length && ROLL_CUM[s2 - 1] < r2) s2++;
      if (s1 === 0) {
        fTh = plan.th2;
        fTu = plan.tu2;
      }
      if (s2 > s1) this.advanceSteps(ctx, st, plan.th2, plan.tu2, s1, s2, oracles, hazards, tp, survivalOnly);
    }
    if (s2 < ROLL_DTS.length) this.advanceSteps(ctx, st, plan.th3, plan.tu3, s2, ROLL_DTS.length, oracles, hazards, tp, survivalOnly);
    return this.finalizeScore(ctx, st, 200, fTh, fTu, false, oracles, goal, shot, survivalOnly, false);
  }

  private solveBeam(
    ctx: BotContext,
    oracles: readonly BulletOracle[],
    hazards: readonly SightHazard[],
    goal: GoalPlan | null,
    shot: ShotPlan | null,
    survivalOnly: boolean,
    bestSoFar: EvalResult
  ): EvalResult {
    const ALL9: readonly [number, number][] = [
      [1, 0], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1], [0, 1], [0, -1], [0, 0],
    ];
    const EXIT6: readonly [number, number][] = [
      [1, 0], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1],
    ];
    const tp = goal?.targetPickup ?? null;

    const st1: Array<{ st: SimState; th1: number; tu1: number }> = [];
    for (const [th1, tu1] of ALL9) {
      const st = this.initState(ctx.self);
      this.advanceSteps(ctx, st, th1, tu1, 0, 2, oracles, hazards, tp, survivalOnly);
      st1.push({ st, th1, tu1 });
    }
    st1.sort((a, b) => a.st.lethal - b.st.lethal || a.st.total + a.st.wallHits * 12 - (b.st.total + b.st.wallHits * 12));
    const top1 = st1.slice(0, 5);

    const st2: Array<{ st: SimState; th1: number; tu1: number; th2: number; tu2: number }> = [];
    for (const n1 of top1) {
      for (const [th2, tu2] of ALL9) {
        const st = this.cloneState(n1.st);
        this.advanceSteps(ctx, st, th2, tu2, 2, 5, oracles, hazards, tp, survivalOnly);
        st2.push({ st, th1: n1.th1, tu1: n1.tu1, th2, tu2 });
      }
    }
    st2.sort((a, b) => a.st.lethal - b.st.lethal || a.st.total + a.st.wallHits * 12 - (b.st.total + b.st.wallHits * 12));
    const top2 = st2.slice(0, 6);

    let best = bestSoFar;
    let bestPlan: BeamPlan | null = null;
    for (const n2 of top2) {
      for (const [th3, tu3] of EXIT6) {
        const st = this.cloneState(n2.st);
        this.advanceSteps(ctx, st, th3, tu3, 5, ROLL_DTS.length, oracles, hazards, tp, survivalOnly);
        const res = this.finalizeScore(ctx, st, 200, n2.th1, n2.tu1, false, oracles, goal, shot, survivalOnly, false);
        if (res.lethal < best.lethal - 2 || (Math.abs(res.lethal - best.lethal) <= 2 && res.score > best.score + 10)) {
          best = res;
          bestPlan = {
            th1: n2.th1,
            tu1: n2.tu1,
            sw1Tick: ctx.tick + Math.round(ROLL_CUM[1] / ctx.dt),
            th2: n2.th2,
            tu2: n2.tu2,
            sw2Tick: ctx.tick + Math.round(ROLL_CUM[4] / ctx.dt),
            th3,
            tu3,
            expireTick: ctx.tick + Math.round(ROLL_CUM[4] / ctx.dt) + 28,
          };
        }
      }
    }
    if (bestPlan && best.lethal < bestSoFar.lethal - 2) {
      this.activeBeam = bestPlan;
      this.activeCrisis = null;
    }
    return best;
  }

  private buildEnemyTrack(e: Tank, map: ReadonlyGameMap): EnemyTrack {
    const spd = Math.hypot(e.vx, e.vy);
    const poses: TankPose[] = [{ x: e.x, y: e.y, angle: e.angle }];
    if (spd < 4 && Math.abs(e.omega) < 0.08) {
      for (let i = 1; i < TRACK_T.length; i++) poses.push(poses[0]);
      return { enemy: e, poses };
    }
    const moveSign = Math.cos(e.angle) * e.vx + Math.sin(e.angle) * e.vy >= -2 ? 1 : -1;
    const clampedSpd = Math.min(moveSign > 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed, spd);
    const baseOmega = clamp(e.omega * 0.45, -2.4, 2.4);
    let x = e.x;
    let y = e.y;
    let angle = e.angle;
    let prevT = 0;
    for (let i = 1; i < TRACK_T.length; i++) {
      const targetT = TRACK_T[i];
      const subDt = (targetT - prevT) * 0.5;
      for (let s = 0; s < 2; s++) {
        angle = wrapAngle(angle + baseOmega * Math.exp(-1.4 * (prevT + (s + 0.5) * subDt)) * subDt);
        const step = clampedSpd * moveSign * subDt;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        this.resolveWallFast(x + cos * step, y + sin * step, cos, sin, map);
        x = this.wrX;
        y = this.wrY;
      }
      poses.push({ x, y, angle });
      prevT = targetT;
    }
    return { enemy: e, poses };
  }

  private sampleTrack(tr: EnemyTrack, t: number): TankPose {
    if (t <= 0) return tr.poses[0];
    const last = TRACK_T.length - 1;
    if (t >= TRACK_T[last]) return tr.poses[last];
    for (let i = 0; i < last; i++) {
      if (t <= TRACK_T[i + 1]) {
        const f = (t - TRACK_T[i]) / (TRACK_T[i + 1] - TRACK_T[i]);
        const a = tr.poses[i];
        const b = tr.poses[i + 1];
        return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, angle: wrapAngle(a.angle + angleDiff(a.angle, b.angle) * f) };
      }
    }
    return tr.poses[last];
  }

  private predictIntercept(
    tr: EnemyTrack,
    seg: { readonly from: Point; readonly dir: Point; readonly dist: number },
    traveled: number,
    projSpeed: number,
    isLaser: boolean
  ): TankPose {
    if (isLaser) return tr.poses[0];
    const e = tr.enemy;
    const dampFn = (eta: number) => (eta <= 0.45 ? 0.72 : Math.max(0.56, 0.72 - (eta - 0.45) * 0.25));
    let proj = clamp((e.x - seg.from.x) * seg.dir.x + (e.y - seg.from.y) * seg.dir.y, 0, seg.dist);
    let eta = Math.min(0.95, (traveled + proj) / projSpeed);
    const p0 = this.sampleTrack(tr, eta * dampFn(eta));
    proj = clamp((p0.x - seg.from.x) * seg.dir.x + (p0.y - seg.from.y) * seg.dir.y, 0, seg.dist);
    eta = Math.min(0.95, (traveled + proj) / projSpeed);
    return this.sampleTrack(tr, eta * dampFn(eta));
  }

  private findHomingLaunchPlan(ctx: BotContext, nearestEnemy: Tank): ShotPlan | null {
    const { self, enemies, map } = ctx;
    if (enemies.length === 1 && nearestEnemy.divineShieldRemaining > 1.0) return null;
    const hRad = WEAPONS.homing.radius;
    let tgt = nearestEnemy;
    if (tgt.divineShieldRemaining > 0.9 && enemies.length >= 2) {
      const alt = enemies.find((e) => e.divineShieldRemaining <= 0.6);
      if (alt) tgt = alt;
    }
    const dE = distance(self, tgt);
    const los =
      dE > 1 &&
      !this.sweepWallFast(self.x, self.y, (tgt.x - self.x) / dE, (tgt.y - self.y) / dE, dE, hRad + 1, map).hit;
    let aimPt: Point = tgt;
    if (!los) {
      const hp = bfsPath(cellAt(self, map), cellAt(tgt, map), map);
      if (hp.length >= 2) {
        const cn = hp[Math.min(2, hp.length - 1)];
        aimPt = cellCenter(cn.col, cn.row, map);
      }
    }
    const baseAng = bearing(self, aimPt);
    const offsets = [0, 0.22, -0.22, 0.45, -0.45];
    for (const off of offsets) {
      const ang = wrapAngle(baseAng + off);
      const clear =
        !this.sweepWallFast(self.x, self.y, Math.cos(ang), Math.sin(ang), MUZZLE_OFFSET + 16, hRad + 1.5, map).hit &&
        !this.sweepWallFast(self.x, self.y, Math.cos(ang - 0.12), Math.sin(ang - 0.12), MUZZLE_OFFSET + 9, hRad + 1, map).hit &&
        !this.sweepWallFast(self.x, self.y, Math.cos(ang + 0.12), Math.sin(ang + 0.12), MUZZLE_OFFSET + 9, hRad + 1, map).hit;
      if (clear) {
        return {
          angle: ang,
          bounces: 0,
          dist: dE,
          score: 1400,
          tol: 0.45,
          ray: [{ x: self.x, y: self.y }, aimPt],
          targetPoint: aimPt,
          kind: 'homing',
          targetEnemyId: tgt.id,
        };
      }
    }
    return null;
  }

  private checkBarrelSweep(ctx: BotContext, shooter: TankPose): ShotPlan | null {
    const { self, enemies, map } = ctx;
    const isSwarm = enemies.length >= 5;
    const maxBounces = isSwarm ? 1 : 2;
    const maxRange = self.ammo <= 2 && !ctx.unlimitedAmmo ? 400 : isSwarm ? 420 : 540;
    const ang = shooter.angle;
    const cosA = Math.cos(ang);
    const sinA = Math.sin(ang);
    if (this.sweepWallFast(shooter.x, shooter.y, cosA, sinA, MUZZLE_OFFSET + 3.5, SHELL_RADIUS, map).hit) return null;
    const ox = shooter.x + cosA * MUZZLE_OFFSET;
    const oy = shooter.y + sinA * MUZZLE_OFFSET;
    const trace = this.traceBouncesFast(ox, oy, ang, maxBounces, maxRange, SHELL_RADIUS, map);
    const tracks: EnemyTrack[] = [];
    for (const e of enemies) {
      if (e.divineShieldRemaining > 0.55 || e.magnetRemaining > 0.45) continue;
      if (distance(shooter, e) <= maxRange + 80) tracks.push(this.buildEnemyTrack(e, map));
    }
    let traveled = 0;
    for (const seg of trace.segments) {
      if (seg.bounceIndex >= 1 && sweepTank(seg.from, seg.dir, seg.dist, SHELL_RADIUS + 4, shooter).hit) return null;
      let bestD = seg.dist;
      let hitE: Tank | null = null;
      let hitP: Point | null = null;
      for (const tr of tracks) {
        const pred = this.predictIntercept(tr, seg, traveled, CONTEST_PROFILE.shellSpeed, false);
        const h = sweepTank(seg.from, seg.dir, bestD, SHELL_RADIUS * 0.85, pred);
        if (h.hit && h.dist < bestD) {
          bestD = h.dist;
          hitE = tr.enemy;
          hitP = h.point;
        }
      }
      if (hitE && hitP) {
        const hitDist = traveled + bestD;
        if (isSwarm && seg.bounceIndex >= 1 && hitDist > 260) return null;
        if (!ctx.unlimitedAmmo && self.activeBuff !== 'rapid') {
          if (self.ammo <= 2 && (seg.bounceIndex >= 2 || hitDist > 380)) return null;
          if (enemies.length >= 2 && !isSwarm && seg.bounceIndex >= 2 && hitDist > 300) return null;
          if (seg.bounceIndex >= 2 && hitDist > 420) return null;
        }
        return {
          angle: ang,
          bounces: seg.bounceIndex,
          dist: hitDist,
          score: 1200,
          tol: 0.06,
          ray: trace.points,
          targetPoint: hitP,
          kind: 'normal',
          targetEnemyId: hitE.id,
        };
      }
      traveled += seg.dist;
    }
    return null;
  }

  private findBestShot(ctx: BotContext): ShotPlan | null {
    const { self, enemies, bullets, pickups, map } = ctx;
    const isRailgun = self.heldWeapon === 'railgun';
    const isLaser = self.heldWeapon === 'laser';
    const isFrag = self.heldWeapon === 'frag';

    // Episode 6 Railgun Solver: full-map wall-piercing 4x-width beam with 0.45s lead & multi-kill collateral optimization!
    if (isRailgun) {
      const validRailEnemies = enemies.filter((e) => e.divineShieldRemaining <= WEAPONS.railgun.chargeTime + 0.08);
      if (validRailEnemies.length === 0) return null;
      const tracks = validRailEnemies.map((e) => ({
        e,
        pred: this.sampleTrack(this.buildEnemyTrack(e, map), WEAPONS.railgun.chargeTime * 0.72),
      }));
      const candAngles: number[] = [];
      for (const { e, pred } of tracks) {
        candAngles.push(bearing(self, pred));
        candAngles.push(bearing(self, e));
      }
      let bestRail: ShotPlan | null = null;
      for (const ang of candAngles) {
        const dir = { x: Math.cos(ang), y: Math.sin(ang) };
        let hitCount = 0;
        let closestD = Infinity;
        let primaryE: Tank | null = null;
        let primaryPt: Point | null = null;
        let bonus = 0;
        for (const { e, pred } of tracks) {
          const h = sweepTank(self, dir, 1500, WEAPONS.railgun.radius * 0.92, pred);
          if (h.hit) {
            hitCount++;
            if (e.chargingWeapon !== null) bonus += 240; // Immobilized charging enemy is a guaranteed kill!
            if (h.dist < closestD) {
              closestD = h.dist;
              primaryE = e;
              primaryPt = h.point;
            }
          }
        }
        if (!primaryE || !primaryPt) continue;
        const turnCost = Math.abs(angleDiff(self.angle, ang));
        const sc = 1800 + (hitCount - 1) * 700 + bonus - closestD * 0.16 - turnCost * 165;
        if (!bestRail || sc > bestRail.score) {
          bestRail = {
            angle: ang,
            bounces: 0,
            dist: closestD,
            score: sc,
            tol: 0.042,
            ray: [{ x: self.x, y: self.y }, primaryPt],
            targetPoint: primaryPt,
            kind: 'railgun',
            targetEnemyId: primaryE.id,
          };
        }
      }
      return bestRail;
    }

    const isTriple = self.activeBuff === 'triple';
    const isRapid = self.activeBuff === 'rapid';
    const isSwarm = enemies.length >= 5;
    const maxBounces = isLaser ? WEAPONS.laser.maxBounces : isSwarm ? 1 : 2;
    const maxRange = isLaser
      ? 3000
      : isFrag
      ? Math.min(460, WEAPONS.frag.speed * WEAPONS.frag.fuse)
      : self.ammo <= 2 && !ctx.unlimitedAmmo
      ? 430
      : isSwarm
      ? 520
      : 600;
    const projRad = isLaser ? WEAPONS.laser.radius : isFrag ? WEAPONS.frag.radius : SHELL_RADIUS;
    const projSpd = isLaser ? 99999 : isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;

    const isRoyale = enemies.length >= 2 && !isSwarm;
    // Episode 6 Fire Discipline: don't waste Laser/Frag/shells on Divine Shield invulnerable tanks,
    // and don't feed free bullets straight into an active enemy Magnet (Laser/Railgun pierce Magnet!).
    const targetableEnemies = enemies.filter((e) => {
      if (isLaser) return e.divineShieldRemaining <= WEAPONS.laser.chargeTime + 0.08;
      if (e.divineShieldRemaining > 0.65) return false;
      if (e.magnetRemaining > 0.45) return false;
      return true;
    });
    if (targetableEnemies.length === 0) return null;
    const rankedEnemies = targetableEnemies.map((e) => ({ e, d: distance(self, e) })).sort((a, b) => a.d - b.d);
    const focus = rankedEnemies.slice(0, isLaser ? 4 : isSwarm ? 5 : 3);
    const inRange = isLaser
      ? targetableEnemies
      : isSwarm
      ? rankedEnemies.filter(({ d }) => d <= maxRange + 80).slice(0, 8).map(({ e }) => e)
      : rankedEnemies.filter(({ d }) => d <= maxRange + 80).map(({ e }) => e);
    const trackMap = new Map<string, EnemyTrack>();
    const tracks: EnemyTrack[] = [];
    for (const e of inRange) {
      const tr = this.buildEnemyTrack(e, map);
      trackMap.set(e.id, tr);
      tracks.push(tr);
    }
    const getTr = (e: Tank) => {
      let tr = trackMap.get(e.id);
      if (!tr) {
        tr = this.buildEnemyTrack(e, map);
        trackMap.set(e.id, tr);
      }
      return tr;
    };

    const myLive = bullets.filter((b) => b.ownerId === self.id);
    // Sun Tzu Real 2-Bullet Pincer Targets + Pickup Ambush Targets (ACTUALLY tested in sweepTank!)
    const pincerTargets: Array<{ enemy: Tank; pose: TankPose; mbAngle: number; forced: boolean }> = [];
    const angles: number[] = [];
    const seen = new Set<number>();
    const add = (a: number) => {
      const w = wrapAngle(a);
      const b = Math.round(w * 95);
      if (!seen.has(b)) {
        seen.add(b);
        angles.push(w);
      }
    };

    for (const { e, d } of focus) {
      const tr = getTr(e);
      const lead = isLaser ? 0 : Math.min(0.9, d / projSpd);
      const direct = bearing(self, e);
      add(direct);
      if (!isLaser) {
        const pMid = this.sampleTrack(tr, lead * 0.55);
        const pFull = this.sampleTrack(tr, lead * 0.88);
        add(bearing(self, pMid));
        add(bearing(self, pFull));
        // Rapid-fire sweeping fan across enemy escape corridor!
        if (isRapid && d < 360) {
          const phase = ((ctx.tick >> 3) % 3) - 1; // -1, 0, +1
          add(bearing(self, pMid) + phase * 0.085);
        }
        // Sun Tzu Pickup Ambush: if enemy is heading toward a nearby pickup, pre-aim the pickup!
        if (!isFrag && pickups.length > 0 && d < 420) {
          const eSpd = Math.hypot(e.vx, e.vy);
          if (eSpd > 25) {
            for (const pk of pickups) {
              const dp = distance(e, pk);
              if (dp > 26 && dp < 200) {
                const dot = ((pk.x - e.x) * e.vx + (pk.y - e.y) * e.vy) / (dp * eSpd);
                if (dot > 0.55) {
                  add(bearing(self, pk));
                  pincerTargets.push({ enemy: e, pose: { x: pk.x, y: pk.y, angle: e.angle }, mbAngle: 99, forced: true });
                }
              }
            }
          }
        }
        // True 2-bullet anti-dodge pincer (1v1 checkmate tool — disabled in 4-way/swarm to avoid boomerang clutter!)
        if (!isFrag && !isRoyale && !isSwarm && myLive.length > 0 && d < 380) {
          for (const mb of myLive) {
            const dmb = distance(mb, e);
            if (dmb < 250 && (e.x - mb.x) * mb.vx + (e.y - mb.y) * mb.vy > 0) {
              const bs = Math.max(1, mb.speed);
              const px = -mb.vy / bs;
              const py = mb.vx / bs;
              const openL = !this.sweepWallFast(pMid.x, pMid.y, -px, -py, 32, 8, map).hit;
              const openR = !this.sweepWallFast(pMid.x, pMid.y, px, py, 32, 8, map).hit;
              const forced = openL !== openR;
              if (openL) {
                const pt = { x: pMid.x - px * 30, y: pMid.y - py * 30, angle: e.angle };
                add(bearing(self, pt));
                pincerTargets.push({ enemy: e, pose: pt, mbAngle: mb.angle, forced });
              }
              if (openR) {
                const pt = { x: pMid.x + px * 30, y: pMid.y + py * 30, angle: e.angle };
                add(bearing(self, pt));
                pincerTargets.push({ enemy: e, pose: pt, mbAngle: mb.angle, forced });
              }
              break;
            }
          }
        }
      }
    }

    if (isSwarm) {
      for (const e of enemies) {
        const d = distance(self, e);
        if (d > maxRange + 40) continue;
        if (!this.sweepWallFast(self.x, self.y, (e.x - self.x) / Math.max(1, d), (e.y - self.y) / Math.max(1, d), d, projRad, map).hit) {
          add(bearing(self, e));
          if (!isLaser) add(bearing(self, this.sampleTrack(getTr(e), Math.min(0.75, d / projSpd) * 0.65)));
        }
      }
    }

    // Analytical 1 & 2-bounce wall mirrors using pre-indexed local walls
    for (const { e, d: dE } of focus) {
      if (!isLaser && dE > 560) continue;
      const tr = getTr(e);
      const pe = isLaser ? e : this.sampleTrack(tr, Math.min(0.85, (dE * 1.18) / projSpd) * 0.66);
      const midCell = cellAt({ x: (self.x + e.x) * 0.5, y: (self.y + e.y) * 0.5 }, map);
      const localWalls = this.cellWallLists[midCell.row * map.cols + midCell.col];
      const rankedW: Array<{ w: Wall; d: number }> = [];
      const mx = (self.x + e.x) * 0.5;
      const my = (self.y + e.y) * 0.5;
      for (let i = 0; i < localWalls.length; i++) {
        const w = localWalls[i];
        const cp = closestPointOnSegment(mx, my, w.x1, w.y1, w.x2, w.y2);
        if (cp.distSq < 270 * 270) rankedW.push({ w, d: cp.distSq });
      }
      rankedW.sort((a, b) => a.d - b.d);
      const topW = rankedW.slice(0, isSwarm ? 6 : 10);
      const refl: Point[] = [];
      for (const { w } of topW) {
        if (w.horizontal) {
          if ((self.y - w.y1) * (pe.y - w.y1) <= 0) continue;
          const p1 = { x: pe.x, y: 2 * w.y1 - pe.y };
          add(Math.atan2(p1.y - self.y, p1.x - self.x));
          if (refl.length < 4) refl.push(p1);
        } else {
          if ((self.x - w.x1) * (pe.x - w.x1) <= 0) continue;
          const p1 = { x: 2 * w.x1 - pe.x, y: pe.y };
          add(Math.atan2(p1.y - self.y, p1.x - self.x));
          if (refl.length < 4) refl.push(p1);
        }
      }
      if (!isSwarm) {
        for (const p1 of refl) {
          for (let k = 0; k < Math.min(4, topW.length); k++) {
            const w = topW[k].w;
            if (w.horizontal) add(Math.atan2(2 * w.y1 - p1.y - self.y, p1.x - self.x));
            else add(Math.atan2(p1.y - self.y, 2 * w.x1 - p1.x - self.x));
          }
        }
      }
    }

    const sweepN = isLaser ? 240 : isSwarm ? 14 : 20;
    for (let i = 0; i < sweepN; i++) add(self.angle + (i / sweepN) * Math.PI * 2);

    const selfCos = Math.cos(self.angle);
    const selfSin = Math.sin(self.angle);
    // Precompute cos/sin for base track poses & pincer targets for zero-alloc inner ray loop!
    const tr0Cos = tracks.map((t) => Math.cos(t.poses[0].angle));
    const tr0Sin = tracks.map((t) => Math.sin(t.poses[0].angle));
    const ptCos = pincerTargets.map((pt) => Math.cos(pt.pose.angle));
    const ptSin = pincerTargets.map((pt) => Math.sin(pt.pose.angle));

    let best: ShotPlan | null = null;
    for (let ai = 0; ai < angles.length; ai++) {
      const ang = angles[ai];
      const cosA = Math.cos(ang);
      const sinA = Math.sin(ang);
      this.sweepWallInto(self.x, self.y, cosA, sinA, MUZZLE_OFFSET + 3.5, projRad, map);
      if (this.swHit) continue;
      const ox0 = isLaser ? self.x : self.x + cosA * MUZZLE_OFFSET;
      const oy0 = isLaser ? self.y : self.y + sinA * MUZZLE_OFFSET;

      if (isFrag) {
        // Episode 6 Remote-Detonation Frag Solver: sample points along the 3s bounce path for optimal airburst!
        const trace = this.traceBouncesFast(ox0, oy0, ang, maxBounces, maxRange, projRad, map);
        let bestAirburst: Point | null = null;
        let hitE: Tank | null = null;
        let bestD = Infinity;
        let cluster = 0;
        let bestTravel = trace.totalDist;

        let segStartDist = 0;
        for (const seg of trace.segments) {
          const steps = Math.max(1, Math.min(4, Math.ceil(seg.dist / 55)));
          for (let si = 1; si <= steps; si++) {
            const frac = si / steps;
            const bx = seg.from.x + seg.dir.x * seg.dist * frac;
            const by = seg.from.y + seg.dir.y * seg.dist * frac;
            const travelD = segStartDist + seg.dist * frac;
            const dS = Math.hypot(bx - self.x, by - self.y);
            if (dS < 125) continue;
            this.sweepWallInto(bx, by, (self.x - bx) / dS, (self.y - by) / dS, dS, WEAPONS.frag.shardRadius, map);
            if (!this.swHit && dS < 235) continue;

            const eta = Math.min(1.8, travelD / WEAPONS.frag.speed);
            let localCluster = 0;
            let localBestD = Infinity;
            let localHitE: Tank | null = null;
            for (const tr of tracks) {
              const pe = this.sampleTrack(tr, eta * 0.65);
              const de = Math.hypot(bx - pe.x, by - pe.y);
              if (de < 115) {
                this.sweepWallInto(bx, by, (pe.x - bx) / Math.max(1, de), (pe.y - by) / Math.max(1, de), de, WEAPONS.frag.shardRadius, map);
                if (!this.swHit) {
                  localCluster++;
                  if (de < localBestD) {
                    localBestD = de;
                    localHitE = tr.enemy;
                  }
                }
              }
            }
            if (localHitE && (localCluster > cluster || (localCluster === cluster && localBestD < bestD))) {
              cluster = localCluster;
              bestD = localBestD;
              hitE = localHitE;
              bestAirburst = { x: bx, y: by };
              bestTravel = travelD;
            }
          }
          segStartDist += seg.dist;
        }
        if (hitE && bestAirburst) {
          const score =
            1260 +
            (cluster - 1) * 320 -
            bestD * 3.0 -
            bestTravel * 0.35 -
            Math.abs(angleDiff(self.angle, ang)) * 120;
          if (!best || score > best.score) {
            best = {
              angle: ang,
              bounces: trace.bounces,
              dist: bestTravel,
              score,
              tol: 0.1,
              ray: trace.points,
              targetPoint: bestAirburst,
              kind: 'frag',
              targetEnemyId: hitE.id,
            };
          }
        }
        continue;
      }

      // Zero-alloc inline scalar bounce tracing — ONLY build ray[] for the ONE winning shot!
      let cx = ox0;
      let cy = oy0;
      let dx = cosA;
      let dy = sinA;
      let rem = maxRange;
      let traveled = 0;
      let hitE: Tank | null = null;
      let hitTrIdx = -1;
      let hitSegOx = 0;
      let hitSegOy = 0;
      let hitSegDx = 0;
      let hitSegDy = 0;
      let hitSegDist = 0;
      let hitD = 0;
      let hitB = 0;
      let hitPx = 0;
      let hitPy = 0;
      let selfHit = false;
      let hitPincer = false;
      let hitPincerForced = false;

      for (let b = 0; b <= maxBounces && rem > 0.05; b++) {
        this.sweepWallInto(cx, cy, dx, dy, rem, projRad, map);
        const segDist = this.swDist;
        const wHit = this.swHit;
        const wx = this.swPx;
        const wy = this.swPy;
        const wnx = this.swNx;
        const wny = this.swNy;

        if (b >= 1 && sweepTankDist(cx, cy, dx, dy, segDist, projRad + 4, self.x, self.y, selfCos, selfSin) >= 0) {
          selfHit = true;
          break;
        }

        const segMinX = (cx < wx ? cx : wx) - 34;
        const segMaxX = (cx > wx ? cx : wx) + 34;
        const segMinY = (cy < wy ? cy : wy) - 34;
        const segMaxY = (cy > wy ? cy : wy) + 34;
        let cD = segDist;

        for (let ti = 0; ti < tracks.length; ti++) {
          const tr = tracks[ti];
          const e0 = tr.enemy;
          // Fast AABB reject (covers up to 110px lead displacement!)
          if (e0.x + 110 < segMinX || e0.x - 110 > segMaxX || e0.y + 110 < segMinY || e0.y - 110 > segMaxY) continue;
          let px: number;
          let py: number;
          let pCos: number;
          let pSin: number;
          if (isLaser) {
            // Episode 6 Laser 0.35s charge lead (predict 0.27s along damped enemy track)
            const lPred = this.sampleTrack(tr, WEAPONS.laser.chargeTime * 0.76);
            px = lPred.x;
            py = lPred.y;
            pCos = Math.cos(lPred.angle);
            pSin = Math.sin(lPred.angle);
          } else {
            const pred = this.predictInterceptScalar(tr, cx, cy, dx, dy, segDist, traveled, projSpd);
            px = pred.x;
            py = pred.y;
            pCos = Math.cos(pred.angle);
            pSin = Math.sin(pred.angle);
          }
          const hd = sweepTankDist(cx, cy, dx, dy, cD, projRad * 0.92, px, py, pCos, pSin);
          if (hd >= 0 && hd < cD) {
            cD = hd;
            hitE = e0;
            hitTrIdx = ti;
            hitSegOx = cx;
            hitSegOy = cy;
            hitSegDx = dx;
            hitSegDy = dy;
            hitSegDist = segDist;
            hitD = traveled + hd;
            hitB = b;
            hitPx = cx + dx * hd;
            hitPy = cy + dy * hd;
            hitPincer = false;
          }
        }

        if (!hitE && !isLaser && pincerTargets.length > 0 && b <= 1) {
          for (let pi = 0; pi < pincerTargets.length; pi++) {
            const pt = pincerTargets[pi];
            if (pt.mbAngle < 50 && b === 0 && Math.abs(angleDiff(ang, pt.mbAngle)) < 0.1) continue;
            if (pt.pose.x < segMinX || pt.pose.x > segMaxX || pt.pose.y < segMinY || pt.pose.y > segMaxY) continue;
            const hd = sweepTankDist(cx, cy, dx, dy, cD, projRad * 0.85, pt.pose.x, pt.pose.y, ptCos[pi], ptSin[pi]);
            if (hd >= 0 && hd < cD && traveled + hd < 360) {
              cD = hd;
              hitE = pt.enemy;
              hitTrIdx = -2;
              hitD = traveled + hd;
              hitB = b;
              hitPx = cx + dx * hd;
              hitPy = cy + dy * hd;
              hitPincer = true;
              hitPincerForced = pt.forced;
            }
          }
        }

        if (hitE) break;
        traveled += segDist;
        rem -= segDist;
        if (!wHit || b === maxBounces) break;
        const vn = dx * wnx + dy * wny;
        let rx = dx - 2 * vn * wnx;
        let ry = dy - 2 * vn * wny;
        const rLen = Math.hypot(rx, ry);
        if (rLen > EPS) {
          rx /= rLen;
          ry /= rLen;
        }
        cx = wx + wnx * 0.08;
        cy = wy + wny * 0.08;
        dx = rx;
        dy = ry;
      }

      if (selfHit || !hitE) continue;
      if (isLaser && !this.isLaserSelfSafe(self, ang, map)) continue;

      let trapBonus = 0;
      if (!isLaser && !isSwarm) {
        const ec = cellAt(hitE, map);
        const eEx = this.cellExits[ec.row * map.cols + ec.col];
        if (eEx === 1) trapBonus = 115;
        else if (eEx === 2 && hitD < 320) trapBonus = 45;
      }

      // Sun Tzu Ammo Discipline: skip ultra-low-probability long B2 shots that clutter the maze with B6/B7 boomerangs!
      if (!isLaser && !ctx.unlimitedAmmo && !isRapid) {
        if (self.ammo <= 2 && (hitB >= 2 || hitD > 380)) continue;
        if (isRoyale && hitB >= 2 && hitD > 300) continue;
        if (hitB >= 2 && hitD > 430 && trapBonus === 0) continue;
      }

      const turnCost = Math.abs(angleDiff(self.angle, ang));
      let envBonus = 0;
      if (!isLaser && !hitPincer && hitTrIdx >= 0) {
        const p0 = tracks[hitTrIdx].poses[0];
        if (sweepTankDist(hitSegOx, hitSegOy, hitSegDx, hitSegDy, hitSegDist, projRad + 5, p0.x, p0.y, tr0Cos[hitTrIdx], tr0Sin[hitTrIdx]) >= 0) {
          envBonus = 80;
        }
      }
      const pincerBonus = hitPincer ? (hitPincerForced ? 145 : 70) : 0;
      const chargeBonus = hitE.chargingWeapon !== null ? 220 : 0;
      const hvt =
        enemies.length >= 2
          ? hitE.heldWeapon === 'railgun'
            ? 280
            : hitE.heldWeapon === 'laser'
            ? 240
            : hitE.heldWeapon === 'homing'
            ? 140
            : 0
          : 0;
      const closeSwarm = isSwarm && !isLaser && hitB === 0 && hitD < 240 ? 320 : 0;
      const score =
        1140 +
        envBonus +
        pincerBonus +
        trapBonus +
        chargeBonus +
        hvt +
        closeSwarm +
        (isLaser ? 360 : 0) +
        (isTriple ? 110 : 0) -
        hitB * (isLaser ? 40 : 120) -
        hitD * (isLaser ? 0.14 : 0.66) -
        turnCost * 150;

      if (!best || score > best.score) {
        best = {
          angle: ang,
          bounces: hitB,
          dist: hitD,
          score,
          tol: isLaser ? 0.036 : hitB === 0 ? 0.072 : 0.052,
          ray: [{ x: ox0, y: oy0 }, { x: hitPx, y: hitPy }],
          targetPoint: { x: hitPx, y: hitPy },
          kind: isLaser ? 'laser' : 'normal',
          targetEnemyId: hitE.id,
          isPincer: hitPincer,
        };
      }
    }

    return best;
  }

  private predictInterceptScalar(
    tr: EnemyTrack,
    ox: number,
    oy: number,
    dx: number,
    dy: number,
    segDist: number,
    traveled: number,
    projSpeed: number
  ): TankPose {
    const e = tr.enemy;
    let proj = clamp((e.x - ox) * dx + (e.y - oy) * dy, 0, segDist);
    let eta = Math.min(0.95, (traveled + proj) / projSpeed);
    let damp = eta <= 0.45 ? 0.72 : Math.max(0.56, 0.72 - (eta - 0.45) * 0.25);
    const p0 = this.sampleTrack(tr, eta * damp);
    proj = clamp((p0.x - ox) * dx + (p0.y - oy) * dy, 0, segDist);
    eta = Math.min(0.95, (traveled + proj) / projSpeed);
    damp = eta <= 0.45 ? 0.72 : Math.max(0.56, 0.72 - (eta - 0.45) * 0.25);
    return this.sampleTrack(tr, eta * damp);
  }

  private isLaserSelfSafe(pose: TankPose, ang: number, map: ReadonlyGameMap): boolean {
    const trace = this.traceBouncesFast(pose.x, pose.y, ang, WEAPONS.laser.maxBounces, WEAPONS.laser.maxRange, WEAPONS.laser.radius, map);
    for (const seg of trace.segments) {
      if (seg.bounceIndex >= 1 && sweepTank(seg.from, seg.dir, seg.dist, WEAPONS.laser.radius + 3.5, pose).hit) {
        return false;
      }
    }
    return true;
  }

  private canSurviveCharge(
    ctx: BotContext,
    post: TankPose,
    chargeTime: number,
    oracles: readonly BulletOracle[]
  ): boolean {
    const { self } = ctx;
    if (self.divineShieldRemaining > chargeTime + 0.08) return true;
    const cos = Math.cos(post.angle);
    const sin = Math.sin(post.angle);
    let hits = 0;
    const cSegs = this.activeCache.cSegs;
    for (let ci = 0; ci < cSegs.length; ci++) {
      const cs = cSegs[ci];
      if (cs.remaining <= chargeTime + 0.08) {
        const cp = closestPointOnSegment(post.x, post.y, cs.x1, cs.y1, cs.x2, cs.y2);
        if (obbDistFast(cp.x, cp.y, post.x, post.y, cos, sin) - cs.radius <= 5.5) hits++;
      }
    }
    const bSegs = this.activeCache.bSegs;
    for (let si = 0; si < bSegs.length; si++) {
      const seg = bSegs[si];
      if (seg.t0 > chargeTime + 0.05) continue;
      if (seg.minSelfT >= 0 && chargeTime < seg.minSelfT) continue;
      const ta = seg.t0 > 0 ? seg.t0 : 0;
      const tb = seg.t1 < chargeTime + 0.05 ? seg.t1 : chargeTime + 0.05;
      if (tb < ta) continue;
      const bx0 = seg.x1 + seg.bvx * (ta - seg.t0);
      const by0 = seg.y1 + seg.bvy * (ta - seg.t0);
      const bx1 = seg.x1 + seg.bvx * (tb - seg.t0);
      const by1 = seg.y1 + seg.bvy * (tb - seg.t0);
      const cp = closestPointOnSegment(post.x, post.y, bx0, by0, bx1, by1);
      if (obbDistFast(cp.x, cp.y, post.x, post.y, cos, sin) - seg.radius <= 3.0) {
        hits++;
      }
    }
    // Also check coupled enemy Homing missiles (excluded from activeCache.bSegs!)
    for (let hi = 0; hi < this.coupledHomings.length; hi++) {
      const hm = this.coupledHomings[hi];
      if (Math.hypot(post.x - hm.x, post.y - hm.y) <= (chargeTime + 0.12) * hm.speed + TANK_BOUND_RADIUS + 18) {
        hits++;
      }
    }
    void oracles;
    return self.hasShield ? hits <= 1 : hits === 0;
  }

  private verifyExactLaser(ctx: BotContext, post: TankPose): ShotPlan | null {
    const { enemies, map } = ctx;
    const trace = this.traceBouncesFast(post.x, post.y, post.angle, WEAPONS.laser.maxBounces, WEAPONS.laser.maxRange, WEAPONS.laser.radius, map);
    for (const seg of trace.segments) {
      if (seg.bounceIndex >= 1 && sweepTank(seg.from, seg.dir, seg.dist, WEAPONS.laser.radius + 3.5, post).hit) {
        return null;
      }
    }
    let traveled = 0;
    for (const seg of trace.segments) {
      let bestD = seg.dist;
      let victim: Tank | null = null;
      let hitP: Point | null = null;
      for (const e of enemies) {
        if (e.divineShieldRemaining > WEAPONS.laser.chargeTime + 0.08) continue;
        // Test 0.27s predicted pose (accounting for 0.35s laser charge delay) + slow-target current pose
        const predPose = this.sampleTrack(this.buildEnemyTrack(e, map), WEAPONS.laser.chargeTime * 0.76);
        const hPred = sweepTank(seg.from, seg.dir, bestD, WEAPONS.laser.radius, predPose);
        const hNow = sweepTank(seg.from, seg.dir, bestD, WEAPONS.laser.radius, e);
        const h = hPred.hit ? hPred : Math.hypot(e.vx, e.vy) < 48 ? hNow : hPred;
        if (h.hit && h.dist < bestD) {
          bestD = h.dist;
          victim = e;
          hitP = h.point;
        }
      }
      if (victim && hitP) {
        if (seg.bounceIndex >= 1) {
          const sh = sweepTank(seg.from, seg.dir, bestD, WEAPONS.laser.radius + 2, post);
          if (sh.hit) return null;
        }
        return {
          angle: post.angle,
          bounces: seg.bounceIndex,
          dist: traveled + bestD,
          score: 2000,
          tol: 0.036,
          ray: trace.points,
          targetPoint: hitP,
          kind: 'laser',
          targetEnemyId: victim.id,
        };
      }
      traveled += seg.dist;
    }
    return null;
  }

  private canSurviveOwnShot(
    ctx: BotContext,
    th: number,
    tu: number,
    shot: ShotPlan,
    oracles: readonly BulletOracle[],
    goal: GoalPlan | null
  ): boolean {
    const { self, map } = ctx;
    if (shot.kind === 'laser' || shot.kind === 'railgun') return true;
    const post = this.predictPostStepPose(self, th, tu, map);
    const isFrag = shot.kind === 'frag';
    const rad = isFrag ? WEAPONS.frag.radius : SHELL_RADIUS;
    const spd = isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
    const life = isFrag ? WEAPONS.frag.fuse : CONTEST_PROFILE.shellLife;
    const angles = !isFrag && self.activeBuff === 'triple' ? WEAPONS.triple.scatter.map((o) => wrapAngle(post.angle + o)) : [post.angle];

    const hypo: BulletOracle[] = [];
    const maxB = 4;
    const look = isFrag ? Math.min(1.65, life) : 1.65;

    for (const ang of angles) {
      const cosA = Math.cos(ang);
      const sinA = Math.sin(ang);
      if (this.sweepWallFast(post.x, post.y, cosA, sinA, MUZZLE_OFFSET + 3.5, rad, map).hit) return false;
      if (!isFrag && shot.bounces >= 1 && th > 0.2 && this.sweepWallFast(post.x, post.y, cosA, sinA, 68, rad, map).hit) return false;

      const ox = post.x + cosA * MUZZLE_OFFSET;
      const oy = post.y + sinA * MUZZLE_OFFSET;
      const trace = this.traceBouncesFast(ox, oy, ang, maxB, spd * look, rad, map);
      const segs: TimedSeg[] = [];
      let tAcc = 0;
      for (const s of trace.segments) {
        const dtSeg = s.dist / Math.max(1, spd);
        if (s.bounceIndex >= 1) {
          if (!isFrag && tAcc <= 0.68 && sweepTank(s.from, s.dir, s.dist, rad + 3.5, post).hit) return false;
          segs.push({
            x1: s.from.x,
            y1: s.from.y,
            x2: s.to.x,
            y2: s.to.y,
            minX: s.from.x < s.to.x ? s.from.x : s.to.x,
            maxX: s.from.x > s.to.x ? s.from.x : s.to.x,
            minY: s.from.y < s.to.y ? s.from.y : s.to.y,
            maxY: s.from.y > s.to.y ? s.from.y : s.to.y,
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
        const dPost = distance(post, fragBurst);
        if (dPost < 118) return false;
        const shielded = this.sweepWallFast(
          fragBurst.x,
          fragBurst.y,
          (post.x - fragBurst.x) / Math.max(1, dPost),
          (post.y - fragBurst.y) / Math.max(1, dPost),
          dPost,
          WEAPONS.frag.shardRadius,
          map
        ).hit;
        if (!shielded && dPost < 235) return false;
      }
      if (segs.length === 0 && !fragBurst) continue;

      hypo.push({
        bullet: {
          id: -1,
          ownerId: self.id,
          ownerColor: self.color,
          kind: isFrag ? 'frag' : 'normal',
          x: ox,
          y: oy,
          vx: cosA * spd,
          vy: sinA * spd,
          angle: ang,
          radius: rad,
          speed: spd,
          age: 0,
          life,
          remaining: life,
          bounces: 0,
          capturedBy: null,
        },
        segs,
        fragBurst,
      });
    }

    if (hypo.length === 0) return true;
    const prevCache = this.activeCache;
    const combined = [...oracles, ...hypo];
    this.activeCache = this.buildRolloutCache(self, combined, [], post.x, post.y);
    let ok = false;
    const planPrim: Primitive = { id: 900, th1: th, tu1: 0, switchStep: 9, th2: th, tu2: 0 };
    const selfChk = this.simPrim(ctx, planPrim, combined, [], null, null, true, false, post);
    if (selfChk.lethal === 0 && selfChk.total < 8) {
      ok = true;
    } else {
      for (const mid of [0, 1, 2, 3, 6, 7, 8, 9, 16]) {
        const r = this.simPrim(ctx, BASE_PRIMS[mid], combined, [], goal, null, false, false, post);
        if (r.lethal === 0 && r.direct === 0) {
          ok = true;
          break;
        }
      }
    }
    this.activeCache = prevCache;
    return ok;
  }
}
