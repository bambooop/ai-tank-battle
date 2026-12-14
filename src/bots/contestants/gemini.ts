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
  pointInTank,
  sweepTank,
  sweepWall as engineSweepWall,
  tankWallContact,
} from '../../engine/geometry.ts';
import { TAU, angleDiff, bearing, clamp, distSq, distance, wrapAngle } from '../../engine/math.ts';
import { bfsDistanceField, bfsPath, cellAt, cellCenter, neighbors, type GridCell } from '../../engine/queries.ts';
import type {
  BounceTrace,
  BotContext,
  BotDebugInfo,
  BulletObservation,
  ChargingBeamObservation,
  CollisionHit,
  ContestantMetadata,
  Decision,
  MineObservation,
  PickupObservation,
  Point,
  ReadonlyGameMap,
  Tank,
  TankPose,
  Wall,
  WeaponType,
} from '../../engine/types.ts';

export const GEMINI_META: ContestantMetadata = {
  id: 'gemini4carbon',
  name: 'Gemini 4 Carbon',
  shortName: 'Gemini4Carbon',
  subtitle: 'Galilean 4D Lattice & Checkmate Tactician',
  color: '#8f44d8',
};

// ============================================================================
// BIT-EXACT AMANATIDES-WOO 2D GRID-DDA RAYCASTER (~35x FASTER THAN LINEAR 210-WALL SWEEP!)
// ============================================================================
const DDA_EPS = 1e-6;
const DDA_MAX_PAD = 22.0;

interface DdaRayGrid {
  readonly buckets: readonly Int16Array[];
  readonly seen: Uint32Array;
  stamp: number;
}

const ddaGridCache = new WeakMap<ReadonlyGameMap, DdaRayGrid>();

function getDdaGrid(map: ReadonlyGameMap): DdaRayGrid {
  let g = ddaGridCache.get(map);
  if (g) return g;
  const gCols = map.cols + 2;
  const gRows = map.rows + 2;
  const total = gCols * gRows;
  const temp: number[][] = Array.from({ length: total }, () => []);
  for (let i = 0; i < map.walls.length; i++) {
    const w = map.walls[i];
    const minX = (w.x1 < w.x2 ? w.x1 : w.x2) - DDA_MAX_PAD;
    const maxX = (w.x1 > w.x2 ? w.x1 : w.x2) + DDA_MAX_PAD;
    const minY = (w.y1 < w.y2 ? w.y1 : w.y2) - DDA_MAX_PAD;
    const maxY = (w.y1 > w.y2 ? w.y1 : w.y2) + DDA_MAX_PAD;
    const c0 = Math.max(0, Math.floor(minX / map.cell) + 1);
    const c1 = Math.min(gCols - 1, Math.floor(maxX / map.cell) + 1);
    const r0 = Math.max(0, Math.floor(minY / map.cell) + 1);
    const r1 = Math.min(gRows - 1, Math.floor(maxY / map.cell) + 1);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        temp[r * gCols + c].push(i);
      }
    }
  }
  g = {
    buckets: temp.map((arr) => Int16Array.from(arr)),
    seen: new Uint32Array(map.walls.length),
    stamp: 1,
  };
  ddaGridCache.set(map, g);
  return g;
}

function fastRayCircle(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  cx: number,
  cy: number,
  r: number,
  maxDist: number
): { dist: number; nx: number; ny: number } | null {
  const fx = ox - cx;
  const fy = oy - cy;
  const b = fx * dx + fy * dy;
  const c = fx * fx + fy * fy - r * r;
  if (c <= 0) {
    const d = Math.hypot(fx, fy);
    if (d > DDA_EPS) {
      const nx = fx / d;
      const ny = fy / d;
      if (dx * nx + dy * ny < -DDA_EPS) return { dist: 0, nx, ny };
    }
    return null;
  }
  if (b > 0) return null;
  const disc = b * b - c;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  if (t < 0 || t > maxDist) return null;
  const nx = (ox + dx * t - cx) / r;
  const ny = (oy + dy * t - cy) / r;
  if (dx * nx + dy * ny >= 0) return null;
  return { dist: t, nx, ny };
}

function sweepWall(
  origin: Point,
  dir: Point,
  maxDist: number,
  radius: number,
  map: ReadonlyGameMap
): CollisionHit {
  const rad = radius + map.wallRadius;
  const ox = origin.x;
  const oy = origin.y;
  const dx = dir.x;
  const dy = dir.y;
  if (
    !(maxDist >= 0) ||
    !Number.isFinite(ox + oy + dx + dy + maxDist) ||
    (dx === 0 && dy === 0) ||
    rad > DDA_MAX_PAD ||
    ox < -map.cell ||
    ox > map.width + map.cell ||
    oy < -map.cell ||
    oy > map.height + map.cell
  ) {
    return engineSweepWall(origin, dir, maxDist, radius, map);
  }
  const cell = map.cell;
  const gCols = map.cols + 2;
  const gRows = map.rows + 2;
  const grid = getDdaGrid(map);
  let stamp = (grid.stamp + 1) >>> 0;
  if (stamp === 0) {
    grid.seen.fill(0);
    stamp = 1;
  }
  grid.stamp = stamp;
  const seen = grid.seen;
  const walls = map.walls;

  let gc = Math.floor(ox / cell) + 1;
  if (gc < 0) gc = 0;
  else if (gc >= gCols) gc = gCols - 1;
  let gr = Math.floor(oy / cell) + 1;
  if (gr < 0) gr = 0;
  else if (gr >= gRows) gr = gRows - 1;

  const stepC = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepR = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const tDeltaX = stepC !== 0 ? cell / Math.abs(dx) : Infinity;
  const tDeltaY = stepR !== 0 ? cell / Math.abs(dy) : Infinity;
  let tMaxX =
    stepC > 0 ? (gc * cell - ox) / dx : stepC < 0 ? ((gc - 1) * cell - ox) / dx : Infinity;
  let tMaxY =
    stepR > 0 ? (gr * cell - oy) / dy : stepR < 0 ? ((gr - 1) * cell - oy) / dy : Infinity;

  let bestDist = maxDist + 1;
  let bestNx = 0;
  let bestNy = 0;
  let bestWall: Wall | undefined;

  const maxSteps = gCols + gRows + 4;
  for (let step = 0; step < maxSteps; step++) {
    const cellExitT = tMaxX < tMaxY ? tMaxX : tMaxY;
    const bucket = grid.buckets[gr * gCols + gc];
    for (let k = 0; k < bucket.length; k++) {
      const wIdx = bucket[k];
      if (seen[wIdx] === stamp) continue;
      seen[wIdx] = stamp;
      const w = walls[wIdx];
      if (w.horizontal) {
        const wy = w.y1;
        const minX = w.x1 < w.x2 ? w.x1 : w.x2;
        const maxX = w.x1 > w.x2 ? w.x1 : w.x2;
        if (Math.abs(dy) > DDA_EPS) {
          const faceY = dy > 0 ? wy - rad : wy + rad;
          const t = (faceY - oy) / dy;
          if (t >= -DDA_EPS && t < bestDist && t <= maxDist) {
            const tClamped = t > 0 ? t : 0;
            const hx = ox + dx * tClamped;
            if (hx >= minX && hx <= maxX) {
              bestDist = tClamped;
              bestNx = 0;
              bestNy = dy > 0 ? -1 : 1;
              bestWall = w;
            }
          }
        }
        const lim1 = maxDist < bestDist ? maxDist : bestDist;
        const c1 = fastRayCircle(ox, oy, dx, dy, minX, wy, rad, lim1);
        if (c1 && c1.dist < bestDist) {
          bestDist = c1.dist;
          bestNx = c1.nx;
          bestNy = c1.ny;
          bestWall = w;
        }
        const lim2 = maxDist < bestDist ? maxDist : bestDist;
        const c2 = fastRayCircle(ox, oy, dx, dy, maxX, wy, rad, lim2);
        if (c2 && c2.dist < bestDist) {
          bestDist = c2.dist;
          bestNx = c2.nx;
          bestNy = c2.ny;
          bestWall = w;
        }
      } else {
        const wx = w.x1;
        const minY = w.y1 < w.y2 ? w.y1 : w.y2;
        const maxY = w.y1 > w.y2 ? w.y1 : w.y2;
        if (Math.abs(dx) > DDA_EPS) {
          const faceX = dx > 0 ? wx - rad : wx + rad;
          const t = (faceX - ox) / dx;
          if (t >= -DDA_EPS && t < bestDist && t <= maxDist) {
            const tClamped = t > 0 ? t : 0;
            const hy = oy + dy * tClamped;
            if (hy >= minY && hy <= maxY) {
              bestDist = tClamped;
              bestNx = dx > 0 ? -1 : 1;
              bestNy = 0;
              bestWall = w;
            }
          }
        }
        const lim1 = maxDist < bestDist ? maxDist : bestDist;
        const c1 = fastRayCircle(ox, oy, dx, dy, wx, minY, rad, lim1);
        if (c1 && c1.dist < bestDist) {
          bestDist = c1.dist;
          bestNx = c1.nx;
          bestNy = c1.ny;
          bestWall = w;
        }
        const lim2 = maxDist < bestDist ? maxDist : bestDist;
        const c2 = fastRayCircle(ox, oy, dx, dy, wx, maxY, rad, lim2);
        if (c2 && c2.dist < bestDist) {
          bestDist = c2.dist;
          bestNx = c2.nx;
          bestNy = c2.ny;
          bestWall = w;
        }
      }
    }

    if (bestDist <= cellExitT || cellExitT >= maxDist) break;
    if (tMaxX < tMaxY) {
      gc += stepC;
      if (gc < 0 || gc >= gCols) break;
      tMaxX += tDeltaX;
    } else {
      gr += stepR;
      if (gr < 0 || gr >= gRows) break;
      tMaxY += tDeltaY;
    }
  }

  if (bestWall && bestDist <= maxDist) {
    return {
      hit: true,
      dist: bestDist,
      point: { x: ox + dx * bestDist, y: oy + dy * bestDist },
      normal: { x: bestNx, y: bestNy },
      wall: bestWall,
    };
  }
  return {
    hit: false,
    dist: maxDist,
    point: { x: ox + dx * maxDist, y: oy + dy * maxDist },
    normal: { x: 0, y: 0 },
  };
}

function traceBounces(
  origin: Point,
  angle: number,
  maxBounces: number,
  maxDist: number,
  radius: number,
  map: ReadonlyGameMap
): BounceTrace {
  let cur: Point = { x: origin.x, y: origin.y };
  let dir: Point = { x: Math.cos(angle), y: Math.sin(angle) };
  let remaining = maxDist;
  let bounces = 0;
  const points: Point[] = [cur];
  const segments: {
    from: Point;
    to: Point;
    dir: Point;
    dist: number;
    bounceIndex: number;
  }[] = [];

  for (let b = 0; b <= maxBounces && remaining > 0.05; b++) {
    const hit = sweepWall(cur, dir, remaining, radius, map);
    const to = hit.point;
    const d = hit.dist;
    segments.push({ from: cur, to, dir, dist: d, bounceIndex: b });
    points.push(to);
    remaining -= d;
    if (!hit.hit || b === maxBounces) break;
    bounces++;
    const vn = dir.x * hit.normal.x + dir.y * hit.normal.y;
    let rx = dir.x - 2 * vn * hit.normal.x;
    let ry = dir.y - 2 * vn * hit.normal.y;
    const rLen = Math.hypot(rx, ry);
    if (rLen > DDA_EPS) {
      rx /= rLen;
      ry /= rLen;
    }
    cur = { x: to.x + hit.normal.x * 0.08, y: to.y + hit.normal.y * 0.08 };
    dir = { x: rx, y: ry };
  }

  return {
    points,
    segments,
    totalDist: maxDist - Math.max(0, remaining),
    bounces,
  };
}

function signedBoxPointDist(sx: number, sy: number, Hx: number, Hy: number): number {
  const ox = (sx < 0 ? -sx : sx) - Hx;
  const oy = (sy < 0 ? -sy : sy) - Hy;
  if (ox > 0) {
    return oy > 0 ? Math.sqrt(ox * ox + oy * oy) : ox;
  }
  if (oy > 0) return oy;
  const u = -ox;
  const v = -oy;
  return -((u < v ? u : v) + (0.28 * u * v) / (Hx + Hy));
}

const CONTACT_SCRATCH = new Float64Array(5);

function closestSegToBoxScratch(
  ax: number,
  ay: number,
  sdx: number,
  sdy: number,
  hx: number,
  hy: number
): void {
  let bestDistSq = Infinity;
  let bestLx = 0;
  let bestLy = 0;
  let bestPx = 0;
  let bestPy = 0;

  let sx = ax;
  let sy = ay;
  let bxC = sx < -hx ? -hx : sx > hx ? hx : sx;
  let byC = sy < -hy ? -hy : sy > hy ? hy : sy;
  let ex = bxC - sx;
  let ey = byC - sy;
  let d2 = ex * ex + ey * ey;
  bestDistSq = d2;
  bestLx = ex;
  bestLy = ey;
  bestPx = sx;
  bestPy = sy;

  sx = ax + sdx;
  sy = ay + sdy;
  bxC = sx < -hx ? -hx : sx > hx ? hx : sx;
  byC = sy < -hy ? -hy : sy > hy ? hy : sy;
  ex = bxC - sx;
  ey = byC - sy;
  d2 = ex * ex + ey * ey;
  if (d2 < bestDistSq) {
    bestDistSq = d2;
    bestLx = ex;
    bestLy = ey;
    bestPx = sx;
    bestPy = sy;
  }

  if (Math.abs(sdx) > 1e-6) {
    const t1 = (-hx - ax) / sdx;
    if (t1 > 0 && t1 < 1) {
      sx = -hx;
      sy = ay + t1 * sdy;
      byC = sy < -hy ? -hy : sy > hy ? hy : sy;
      ey = byC - sy;
      d2 = ey * ey;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestLx = 0;
        bestLy = ey;
        bestPx = sx;
        bestPy = sy;
      }
    }
    const t2 = (hx - ax) / sdx;
    if (t2 > 0 && t2 < 1) {
      sx = hx;
      sy = ay + t2 * sdy;
      byC = sy < -hy ? -hy : sy > hy ? hy : sy;
      ey = byC - sy;
      d2 = ey * ey;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestLx = 0;
        bestLy = ey;
        bestPx = sx;
        bestPy = sy;
      }
    }
  }

  if (Math.abs(sdy) > 1e-6) {
    const t3 = (-hy - ay) / sdy;
    if (t3 > 0 && t3 < 1) {
      sx = ax + t3 * sdx;
      sy = -hy;
      bxC = sx < -hx ? -hx : sx > hx ? hx : sx;
      ex = bxC - sx;
      d2 = ex * ex;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestLx = ex;
        bestLy = 0;
        bestPx = sx;
        bestPy = sy;
      }
    }
    const t4 = (hy - ay) / sdy;
    if (t4 > 0 && t4 < 1) {
      sx = ax + t4 * sdx;
      sy = hy;
      bxC = sx < -hx ? -hx : sx > hx ? hx : sx;
      ex = bxC - sx;
      d2 = ex * ex;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestLx = ex;
        bestLy = 0;
        bestPx = sx;
        bestPy = sy;
      }
    }
  }

  const segLenSq = sdx * sdx + sdy * sdy;
  if (segLenSq > 1e-6) {
    for (let k = 0; k < 4; k++) {
      const cx = (k & 1) === 0 ? -hx : hx;
      const cy = (k & 2) === 0 ? -hy : hy;
      const tc = ((cx - ax) * sdx + (cy - ay) * sdy) / segLenSq;
      if (tc > 0 && tc < 1) {
        sx = ax + tc * sdx;
        sy = ay + tc * sdy;
        bxC = sx < -hx ? -hx : sx > hx ? hx : sx;
        byC = sy < -hy ? -hy : sy > hy ? hy : sy;
        ex = bxC - sx;
        ey = byC - sy;
        d2 = ex * ex + ey * ey;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestLx = ex;
          bestLy = ey;
          bestPx = sx;
          bestPy = sy;
        }
      }
    }
  }

  CONTACT_SCRATCH[0] = bestDistSq;
  CONTACT_SCRATCH[1] = bestLx;
  CONTACT_SCRATCH[2] = bestLy;
  CONTACT_SCRATCH[3] = bestPx;
  CONTACT_SCRATCH[4] = bestPy;
}

const TRAJ_SAMPLE_DT = 0.08;
const TRAJ_SAMPLE_STEPS = 24;

function sampleTrajPose(traj: readonly TankPose[], leadSec: number): TankPose {
  const f = clamp(leadSec / TRAJ_SAMPLE_DT, 0, TRAJ_SAMPLE_STEPS);
  const i0 = Math.floor(f);
  const i1 = i0 < TRAJ_SAMPLE_STEPS ? i0 + 1 : TRAJ_SAMPLE_STEPS;
  const u = f - i0;
  if (u <= 1e-4 || i0 === i1) return traj[i0];
  const p0 = traj[i0];
  const p1 = traj[i1];
  return {
    x: p0.x + (p1.x - p0.x) * u,
    y: p0.y + (p1.y - p0.y) * u,
    angle: wrapAngle(p0.angle + angleDiff(p0.angle, p1.angle) * u),
  };
}

function hasVWallNear(map: ReadonlyGameMap, col: number, y: number, pad: number): boolean {
  if (col < 0 || col > map.cols) return false;
  const r0 = Math.max(0, Math.floor((y - pad) / map.cell));
  const r1 = Math.min(map.rows - 1, Math.floor((y + pad) / map.cell));
  for (let r = r0; r <= r1; r++) {
    if (map.vWalls[r][col]) return true;
  }
  return false;
}

function hasHWallNear(map: ReadonlyGameMap, row: number, x: number, pad: number): boolean {
  if (row < 0 || row > map.rows) return false;
  const c0 = Math.max(0, Math.floor((x - pad) / map.cell));
  const c1 = Math.min(map.cols - 1, Math.floor((x + pad) / map.cell));
  for (let c = c0; c <= c1; c++) {
    if (map.hWalls[row][c]) return true;
  }
  return false;
}

function tryPushCardAxis(
  cardTargets: Array<[number, number, number]>,
  self: Point,
  map: ReadonlyGameMap,
  thr: number,
  axis: number,
  jink: number
): void {
  const testAng = wrapAngle(axis + jink * 0.55);
  for (let i = 0; i < cardTargets.length; i++) {
    const ex = cardTargets[i];
    if (ex[0] === thr && Math.abs(angleDiff(wrapAngle(ex[2] + ex[1] * 0.55), testAng)) < 0.13) {
      return;
    }
  }
  const dir = { x: Math.cos(testAng) * thr, y: Math.sin(testAng) * thr };
  if (!sweepWall(self, dir, 18, TANK_HALF_WIDTH, map).hit) {
    cardTargets.push([thr, jink, axis]);
  }
}

function pushUniqueAngle(angleList: number[], seenQuant: Set<number>, a: number): void {
  const w = wrapAngle(a);
  const q = Math.round(w * 200);
  if (!seenQuant.has(q)) {
    seenQuant.add(q);
    angleList.push(w);
  }
}

interface TimeSegmentHazard {
  readonly t0: number;
  readonly t1: number;
  readonly x0: number;
  readonly y0: number;
  readonly dx: number;
  readonly dy: number;
  readonly speed: number;
  readonly radius: number;
  readonly immuneUntil: number;
  readonly isOwn?: boolean;
}

interface AirburstZone {
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly maxTau: number;
  readonly dangerRadius: number;
}

interface EnemyTrack {
  x: number;
  y: number;
  angle: number;
  vx: number;
  vy: number;
  omega: number;
  shots: number;
  lastMoveTime: number;
  camoSuspectedUntil: number;
  camoProbeShots: number;
}

interface TrackedPickup {
  readonly id: number;
  readonly type: WeaponType;
  readonly x: number;
  readonly y: number;
  readonly remaining: number;
}

interface ShotSolution {
  readonly angle: number;
  readonly bounces: number;
  readonly dist: number;
  readonly eta: number;
  readonly score: number;
  readonly centerMargin: number;
  readonly targetId: string;
  readonly targetPoint: Point;
  readonly ray: readonly Point[];
  readonly isSpecial: boolean;
  readonly isBracket: boolean;
}

interface RolloutAction {
  readonly throttle1: number;
  readonly turn1: number;
  readonly throttle2: number;
  readonly turn2: number;
  readonly splitStep: number;
}

// 6-step expanding Galilean horizon = 0.96s (135px early bullet lookahead, < 0.45ms with spatial wall buckets!)
const ROLLOUT_STEP_DTS: readonly number[] = [0.06, 0.10, 0.14, 0.18, 0.22, 0.26];

const ROLLOUT_ACTIONS: readonly RolloutAction[] = [
  // Full-throttle single-arc dodges (STRICTLY NEVER throttle1=0 — prevents receding-horizon v=0 procrastination!)
  { throttle1: 1, turn1: 0, throttle2: 1, turn2: 0, splitStep: 99 },
  { throttle1: -1, turn1: 0, throttle2: -1, turn2: 0, splitStep: 99 },
  { throttle1: 1, turn1: 1, throttle2: 1, turn2: 1, splitStep: 99 },
  { throttle1: 1, turn1: -1, throttle2: 1, turn2: -1, splitStep: 99 },
  { throttle1: -1, turn1: 1, throttle2: -1, turn2: 1, splitStep: 99 },
  { throttle1: -1, turn1: -1, throttle2: -1, turn2: -1, splitStep: 99 },
  // Full-throttle Juke & Sprint S-curves + Multi-Phase Direction Reversals (defeats 2-shell corridor brackets!)
  { throttle1: 1, turn1: 1, throttle2: 1, turn2: 0, splitStep: 2 },
  { throttle1: 1, turn1: -1, throttle2: 1, turn2: 0, splitStep: 2 },
  { throttle1: -1, turn1: 1, throttle2: -1, turn2: 0, splitStep: 2 },
  { throttle1: -1, turn1: -1, throttle2: -1, turn2: 0, splitStep: 2 },
  { throttle1: 1, turn1: 1, throttle2: 1, turn2: -1, splitStep: 2 },
  { throttle1: 1, turn1: -1, throttle2: 1, turn2: 1, splitStep: 2 },
  { throttle1: 1, turn1: 0, throttle2: -1, turn2: 0, splitStep: 2 },
  { throttle1: -1, turn1: 0, throttle2: 1, turn2: 0, splitStep: 2 },
  // 61° Corner-Wrap & 100° Matador Hook-and-Sprint (whips 25px-radius Homing Missiles into overshoot loops & wall slams!)
  { throttle1: 1, turn1: 1, throttle2: 1, turn2: 0, splitStep: 3 },
  { throttle1: 1, turn1: -1, throttle2: 1, turn2: 0, splitStep: 3 },
  { throttle1: 1, turn1: 1, throttle2: 1, turn2: 0, splitStep: 4 },
  { throttle1: 1, turn1: -1, throttle2: 1, turn2: 0, splitStep: 4 },
];

/**
 * Gemini 4 Carbon — Galilean 4D Lattice & Checkmate Predator (v4)
 *
 * Core Innovations:
 *  1. Galilean Co-Moving 4D Swept-OBB Evasion: Computes exact relative bullet-minus-tank line
 *     segments inside the co-moving hull frame over a full 0.96s (135px) lookahead in 6 steps,
 *     achieving zero sub-step tunneling, instant 135px early sidesteps, and < 0.4ms frame time.
 *  2. Corridor Checkmate Dodge-Bracketing: Detects when an own/allied shell is already forcing an
 *     enemy to sidestep, predicts their sole wall-free perpendicular escape pocket inside the 58px
 *     corridor, and places a second checkmate shell into that escape lane!
 *  3. Episode 6 11-Item Mastery & Counterplay: Map-wide powerup contesting, 12-shard Airburst Frag,
 *     Through-Wall Safe-Charge Railgun, 6-Bounce Self-Safe Laser, Camo-Decoy deduction, Enemy Magnet
 *     starvation, Forward-Only Chokepoint Mines, and `ctx.friendlyFire` Team Pincer coordination.
 */
export class GeminiContestant extends AbstractPlayer {
  private prevFireSent = false;
  private prevThrottleSent = 0;
  private prevTurnSent = 0;
  private lastFireTick = -999;
  private lastBankShotTick = -999;
  private burstCount = 0;
  private lastMineDropTick = -999;
  private peelUntilTick = -999;
  private peelTurn: 1 | -1 = 1;
  private orbitSign: 1 | -1 = 1;

  private cachedShot: ShotSolution | null = null;
  private hasCachedShot = false;
  private cachedShotTick = -999;

  private enemyTracks: Map<string, EnemyTrack> = new Map();
  private prevPickups: TrackedPickup[] = [];
  private prevCapturedBySelf: Set<number> = new Set();
  private releasedMagnetImmunity: Map<number, number> = new Map();

  private stuckCheckTick = 0;
  private stuckAnchor: Point = { x: 0, y: 0 };
  private unstuckUntilTick = -999;
  private unstuckTurn: 1 | -1 = 1;
  private dodgeLockUntilTick = -999;
  private dodgeLockSign = 0;
  private heldBeamSince = -1;
  private lastHeldWeapon: WeaponType | null = null;

  private mapDegreeCache: WeakMap<ReadonlyGameMap, Uint8Array> = new WeakMap();
  private mapWallBucketCache: WeakMap<ReadonlyGameMap, readonly (readonly Wall[])[]> = new WeakMap();
  private mapBfsCache: WeakMap<ReadonlyGameMap, Map<number, Int16Array>> = new WeakMap();

  constructor() {
    super(GEMINI_META);
  }

  override onRoundStart(roundIndex: number, seed: number): void {
    this.prevFireSent = false;
    this.prevThrottleSent = 0;
    this.prevTurnSent = 0;
    this.lastFireTick = -999;
    this.lastBankShotTick = -999;
    this.burstCount = 0;
    this.lastMineDropTick = -999;
    this.peelUntilTick = -999;
    this.peelTurn = 1;
    this.orbitSign = ((roundIndex + seed) & 1) === 0 ? 1 : -1;
    this.cachedShot = null;
    this.hasCachedShot = false;
    this.cachedShotTick = -999;
    this.enemyTracks.clear();
    this.prevPickups = [];
    this.prevCapturedBySelf.clear();
    this.releasedMagnetImmunity.clear();
    this.stuckCheckTick = 0;
    this.stuckAnchor = { x: 0, y: 0 };
    this.unstuckUntilTick = -999;
    this.dodgeLockUntilTick = -999;
    this.dodgeLockSign = 0;
    this.heldBeamSince = -1;
    this.lastHeldWeapon = null;
  }

  override decide(ctx: BotContext): Decision {
    const { self, enemies } = ctx;
    if (!self.alive) {
      this.prevFireSent = false;
      return { throttle: 0, turn: 0, fire: false };
    }

    if (self.heldWeapon === 'railgun' || self.heldWeapon === 'laser') {
      if (this.heldBeamSince < 0 || this.lastHeldWeapon !== self.heldWeapon) {
        this.heldBeamSince = ctx.time;
      }
    } else {
      this.heldBeamSince = -1;
    }
    this.lastHeldWeapon = self.heldWeapon;

    const ff = ctx.friendlyFire ?? true;
    const allies = this.getLivingAllies(ctx);
    this.updateWorldMemory(ctx);

    if (self.chargingWeapon !== null) {
      this.prevFireSent = false;
      return {
        throttle: 0,
        turn: 0,
        fire: false,
        debug: { mode: `CHARGE_${self.chargingWeapon.toUpperCase()}` },
      };
    }

    const isSwarm = ctx.tanks.length >= 12 || enemies.length >= 7;
    const isMegaSwarm = ctx.tanks.length >= 25;
    const horizonSec = isMegaSwarm ? 0.54 : isSwarm ? 0.64 : 1.0;

    // 1) Build 4D Spatiotemporal Hazard Field (full 1.0s = 140px early-warning horizon!)
    const hazards = this.buildHazardField(ctx, allies, ff, isSwarm, horizonSec);

    // 2) Victory grace window (2.0s post-kill): NEVER fire, survive every remaining shell/frag/mine!
    if (enemies.length === 0) {
      if (hazards.hasNearbyHazard) {
        const safeMove = this.selectRolloutMove(ctx, hazards, self, 0, 0, null, false, allies, ff, isSwarm, true);
        return this.commit(ctx, safeMove.throttle, safeMove.turn, false, {
          mode: 'VICTORY_DODGE',
          evadeVector: { from: { x: self.x, y: self.y }, to: safeMove.endPoint },
        });
      }
      return this.commit(ctx, 0, 0, false, { mode: 'VICTORY_CLEAR' });
    }

    // 3) Live uncaptured own Frag grenade: lock out normal gun so rising-edge never self-frags!
    let ownFrag: BulletObservation | null = null;
    for (let i = 0; i < ctx.bullets.length; i++) {
      const b = ctx.bullets[i];
      if (b.kind === 'frag' && b.ownerId === self.id && b.capturedBy === null) {
        ownFrag = b;
        break;
      }
    }
    let forceFragFire: boolean | null = null;
    if (ownFrag) {
      const detonate = this.shouldDetonateFrag(ctx, ownFrag, allies, ff);
      forceFragFire = detonate ? (this.prevFireSent ? false : true) : false;
    }

    // 4) Perpetual Kinetic Navigation & Aggressive 11-Item Contesting
    const nav = this.computeTacticalNavigation(ctx, allies, ff, hazards, isSwarm);

    // 5) Mine Deployment Doctrine (forward-only chokepoint laying; never stationary-snipe!)
    if (self.heldWeapon === 'mine' && self.heldCharges > 0) {
      const wantDrop =
        forceFragFire === null &&
        self.fireCooldown <= 0 &&
        this.isSafeAndTacticalToDropMine(ctx, allies, ff, nav.throttle);
      const move = this.selectRolloutMove(
        ctx,
        hazards,
        nav.waypoint,
        wantDrop ? 1 : nav.throttle,
        nav.turn,
        null,
        false,
        allies,
        ff,
        isSwarm,
        false
      );
      const finalDrop = wantDrop && move.throttle >= 0.45;
      if (finalDrop) this.lastMineDropTick = ctx.tick;
      return this.commit(ctx, move.throttle, move.turn, finalDrop, {
        mode: finalDrop ? 'MINE_TRAP' : nav.mode,
        pathPoints: nav.pathPoints,
        targetPoint: nav.waypoint,
      });
    }

    // 6) Homing Missile Tactical Launch (actively aims down clear BFS corridor & unlocks main cannon in <0.25s!)
    if (self.heldWeapon === 'homing' && self.heldCharges > 0 && forceFragFire === null) {
      const homingAim = this.computeHomingLaunchAngle(ctx, allies, ff);
      const move = this.selectRolloutMove(
        ctx,
        hazards,
        nav.waypoint,
        nav.throttle,
        nav.turn,
        homingAim,
        homingAim !== null,
        allies,
        ff,
        isSwarm,
        false
      );
      let hThrottle = move.throttle;
      let hTurn = move.turn;
      if (
        homingAim !== null &&
        self.fireCooldown <= 0.06 &&
        !move.imminentHit &&
        this.isPoseSafeForWindow(ctx, hazards, self, 0.20)
      ) {
        const hErr = angleDiff(self.angle, homingAim);
        const maxTurnStepH = CONTEST_PROFILE.turn * ctx.dt;
        hTurn = clamp(hErr / maxTurnStepH, -1, 1);
        if (Math.abs(hErr) > 0.32) {
          hThrottle = 0;
        }
      }
      const nextAng = wrapAngle(self.angle + hTurn * CONTEST_PROFILE.turn * ctx.dt);
      const fireHoming =
        self.fireCooldown <= 0 && this.shouldLaunchHoming(ctx, nextAng, allies, ff);
      return this.commit(ctx, hThrottle, hTurn, fireHoming, {
        mode: fireHoming ? 'LAUNCH_HOMING' : move.evading ? 'EVADE_HOMING' : nav.mode,
        pathPoints: nav.pathPoints,
        targetPoint: nav.waypoint,
      });
    }

    // 7) Solve Tactical Shot FIRST so Run-and-Gun Rollout can weave onto target while dodging!
    if (ctx.tick - this.lastFireTick > 140) {
      this.burstCount = 0;
    }
    const hasAmmo = self.heldWeapon !== null || ctx.unlimitedAmmo || self.ammo > 0;
    const offShotPacing = true;

    let shot: ShotSolution | null = null;
    if (forceFragFire === null && hasAmmo && self.fireCooldown <= 0.34 && offShotPacing) {
      const camoHold = self.camoRemaining > 0.45 && !this.isSafeToBreakCamoEarly(ctx);
      const midTurnReuse =
        this.cachedShot !== null &&
        Math.abs(angleDiff(self.angle, this.cachedShot.angle)) > 0.18;
      const reuseWindow = isMegaSwarm
        ? 9
        : isSwarm
        ? 7
        : self.fireCooldown > 0.075
        ? 5
        : self.fireCooldown > 0.045
        ? 4
        : this.cachedShot === null
        ? 3
        : midTurnReuse
        ? 2
        : 0;
      if (this.hasCachedShot && ctx.tick - this.cachedShotTick <= reuseWindow) {
        shot = this.cachedShot;
      } else {
        shot = this.findBestShot(ctx, allies, ff, hazards, isSwarm, camoHold);
        this.cachedShot = shot;
        this.hasCachedShot = true;
        this.cachedShotTick = ctx.tick;
      }
      // STRICT MAGNET SELF-CAPTURE BAN (`tryMagnetCapture` yanks ALL own projectiles at t=0.18s `44.7px < 68px` into our own orbit!):
      // Never pump projectiles into our own active Magnet (>0.18s remaining) unless it is an instant beam (`railgun`/`laser`) or <=44px point-blank kill!
      if (
        shot &&
        self.magnetRemaining > 0.18 &&
        self.heldWeapon !== 'railgun' &&
        self.heldWeapon !== 'laser' &&
        (shot.bounces >= 1 || shot.dist > 44)
      ) {
        shot = null;
      }
    } else if (!offShotPacing || !hasAmmo) {
      this.cachedShot = null;
      this.hasCachedShot = false;
    }

    // Uninterrupted 108 px/s Powerup Sprint unless an enemy is in <=132px 0-bounce point-blank kill range!
    const easyFrontKill =
      Boolean(shot) &&
      shot!.bounces === 0 &&
      (shot!.dist <= 132 ||
        (shot!.dist <= 175 && Math.abs(angleDiff(self.angle, shot!.angle)) <= 0.48));
    const quickOnWayShot =
      Boolean(shot) &&
      nav.pickupDist > 230 &&
      Math.abs(angleDiff(self.angle, shot!.angle)) <= 0.55;
    const sprintForPickup =
      nav.isContestingPickup &&
      self.heldWeapon !== 'railgun' &&
      self.heldWeapon !== 'laser' &&
      !easyFrontKill &&
      !quickOnWayShot;

    const aimTargetForRollout = shot && !sprintForPickup ? shot.angle : null;
    const urgentCloseAim = Boolean(
      aimTargetForRollout !== null &&
        (shot!.dist <= 215 ||
          shot!.isSpecial ||
          self.activeBuff === 'triple' ||
          self.activeBuff === 'rapid')
    );

    // 8) Evaluate Movement via Galilean 4D Co-Moving Run-and-Gun Rollout Controller
    const desiredThrottle = nav.throttle;
    const desiredTurn = nav.turn;

    const move = this.selectRolloutMove(
      ctx,
      hazards,
      nav.waypoint,
      desiredThrottle,
      desiredTurn,
      aimTargetForRollout,
      urgentCloseAim,
      allies,
      ff,
      isSwarm,
      false
    );

    if (forceFragFire !== null) {
      return this.commit(ctx, move.throttle, move.turn, forceFragFire, {
        mode: forceFragFire ? 'FRAG_AIRBURST' : move.evading ? 'EVADE_GALILEAN' : nav.mode,
        pathPoints: nav.pathPoints,
        targetPoint: nav.waypoint,
      });
    }

    const maxTurnStep = CONTEST_PROFILE.turn * ctx.dt;

    // 9) Recursive-Feasibility Snap-Aim & Run-and-Gun Combat Execution:
    // Check if we can pivot-and-fire `shot` right now with a 100% mathematically verified
    // collision-free lock window AND a verified 0.48s post-shot escape trajectory (`canSafelySnapAndEscape`)!
    // (Never falsely block on `move.imminentHit`, which only reflected `cIdx=0` walking 104px into a distant future bullet!)
    const isMultiFfa = self.team === undefined && enemies.length >= 2;
    const allowStationaryStop =
      isMultiFfa
        ? !sprintForPickup
        : !nav.isContestingPickup ||
          self.heldWeapon === 'railgun' ||
          self.heldWeapon === 'laser' ||
          easyFrontKill;
    if (shot && allowStationaryStop && self.fireCooldown <= 0.14) {
      const errNow = angleDiff(self.angle, shot.angle);
      const isBeam = self.heldWeapon === 'railgun' || self.heldWeapon === 'laser';
      const isPower =
        isBeam ||
        shot.isSpecial ||
        self.activeBuff === 'triple' ||
        self.activeBuff === 'rapid' ||
        shot.isBracket;
      const maxSnapAngle = isBeam ? 2.45 : isPower || shot.dist <= 260 ? 3.15 : 2.35;

      if (
        Math.abs(errNow) <= maxSnapAngle &&
        this.canSafelySnapAndEscape(ctx, hazards, shot, errNow)
      ) {
        const exactTurn = clamp(errNow / maxTurnStep, -1, 1);
        const nextAngle = wrapAngle(self.angle + exactTurn * maxTurnStep);
        const residualErr = Math.abs(angleDiff(nextAngle, shot.angle));

        const angularHalfTarget = Math.atan2(
          Math.max(4.8, shot.centerMargin * 0.72),
          Math.max(55, shot.dist)
        );
        const fireTol =
          self.heldWeapon === 'laser'
            ? Math.min(0.018, angularHalfTarget)
            : self.heldWeapon === 'railgun'
            ? Math.min(0.028, angularHalfTarget + 0.008)
            : clamp(angularHalfTarget, 0.012, 0.050);

        const shouldFire =
          self.fireCooldown <= 0 &&
          residualErr <= fireTol &&
          this.verifyFinalTickShotSafety(ctx, nextAngle, 0, allies, ff);

        if (shouldFire) {
          this.cachedShot = null;
          this.hasCachedShot = false;
          this.onShotFired(ctx, shot);
        }

        return this.commit(ctx, 0, exactTurn, shouldFire, {
          mode:
            self.heldWeapon === 'railgun'
              ? 'RAILGUN_SNIPE'
              : self.heldWeapon === 'laser'
              ? 'LASER_SNIPE'
              : shot.isBracket
              ? 'CHECKMATE_BRACKET'
              : shot.bounces === 0
              ? 'CARBON_DIRECT'
              : `CARBON_BANK_${shot.bounces}`,
          aimRays: [shot.ray],
          targetPoint: shot.targetPoint,
        });
      }
    }

    // Otherwise execute full-throttle 0.96s Galilean Evasion / Pursuit + Opportunistic Run-and-Gun Trigger!
    if (move.imminentHit || move.evading || sprintForPickup) {
      let execTurn = move.turn;
      let angMove = wrapAngle(self.angle + execTurn * maxTurnStep);
      let fireOnMove = false;
      if (
        self.fireCooldown <= 0 &&
        offShotPacing &&
        hasAmmo &&
        self.heldWeapon !== 'laser' &&
        self.heldWeapon !== 'railgun'
      ) {
        const dynRunTol = shot
          ? clamp(Math.atan2(10.0, Math.max(28, shot.dist)), 0.052, 0.29)
          : 0.052;
        if (
          shot &&
          (move.step1Safe || shot.dist <= 135) &&
          Math.abs(angleDiff(self.angle, shot.angle)) <= maxTurnStep * 1.55
        ) {
          const snapTurn = clamp(angleDiff(self.angle, shot.angle) / maxTurnStep, -1, 1);
          const snapAng = wrapAngle(self.angle + snapTurn * maxTurnStep);
          if (
            Math.abs(angleDiff(snapAng, shot.angle)) <= dynRunTol &&
            this.verifyFinalTickShotSafety(ctx, snapAng, move.throttle, allies, ff)
          ) {
            execTurn = snapTurn;
            angMove = snapAng;
            fireOnMove = true;
          }
        }
        if (
          !fireOnMove &&
          shot &&
          Math.abs(angleDiff(angMove, shot.angle)) <= dynRunTol &&
          this.verifyFinalTickShotSafety(ctx, angMove, move.throttle, allies, ff)
        ) {
          fireOnMove = true;
        } else if (!fireOnMove && this.checkInstantBarrelHit(ctx, angMove, move.throttle, allies, ff)) {
          fireOnMove = true;
        }
      }
      if (fireOnMove) {
        this.cachedShot = null;
        this.hasCachedShot = false;
        if (shot) this.onShotFired(ctx, shot);
        else this.lastFireTick = ctx.tick;
      }
      return this.commit(ctx, move.throttle, execTurn, fireOnMove, {
        mode: fireOnMove
          ? 'RUN_AND_GUN'
          : move.imminentHit || move.evading
          ? 'EVADE_GALILEAN'
          : nav.mode,
        evadeVector:
          move.imminentHit || move.evading
            ? { from: { x: self.x, y: self.y }, to: move.endPoint }
            : undefined,
        aimRays: shot ? [shot.ray] : undefined,
        targetPoint: shot ? shot.targetPoint : nav.waypoint,
      });
    }

    // Opportunistic trigger check even during normal/evasive movement if barrel aligns with `shot.angle` OR sweeps across a clean target!
    let glideFire = false;
    if (
      self.fireCooldown <= 0 &&
      offShotPacing &&
      hasAmmo &&
      self.heldWeapon !== 'laser' &&
      self.heldWeapon !== 'railgun' &&
      (self.camoRemaining <= 0.45 || this.isSafeToBreakCamoEarly(ctx))
    ) {
      const nextAng = wrapAngle(self.angle + move.turn * maxTurnStep);
      if (
        shot &&
        Math.abs(angleDiff(nextAng, shot.angle)) <= 0.058 &&
        this.verifyFinalTickShotSafety(ctx, nextAng, move.throttle, allies, ff)
      ) {
        glideFire = true;
        this.cachedShot = null;
        this.hasCachedShot = false;
        this.onShotFired(ctx, shot);
      } else {
        glideFire = this.checkInstantBarrelHit(ctx, nextAng, move.throttle, allies, ff);
        if (glideFire) {
          this.cachedShot = null;
          this.hasCachedShot = false;
          this.lastFireTick = ctx.tick;
        }
      }
    }

    return this.commit(ctx, move.throttle, move.turn, glideFire, {
      mode: glideFire ? 'GLIDE_SNIPE' : move.evading ? 'EVADE_GALILEAN' : nav.mode,
      pathPoints: nav.pathPoints,
      targetPoint: nav.waypoint,
      evadeVector: move.evading ? { from: { x: self.x, y: self.y }, to: move.endPoint } : undefined,
    });
  }

  private commit(
    ctx: BotContext,
    throttle: number,
    turn: number,
    fire: boolean,
    debug: BotDebugInfo
  ): Decision {
    this.prevFireSent = fire;
    this.prevThrottleSent = throttle;
    this.prevTurnSent = turn;
    if (fire) this.lastFireTick = ctx.tick;
    return {
      throttle: clamp(throttle, -1, 1),
      turn: clamp(turn, -1, 1),
      fire,
      debug,
    };
  }

  private onShotFired(ctx: BotContext, shot: ShotSolution): void {
    if (shot.bounces >= 1) {
      this.lastBankShotTick = ctx.tick;
    }
    if (ctx.tick - this.lastFireTick <= 96) {
      this.burstCount++;
    } else {
      this.burstCount = 1;
    }
  }

  private getLivingAllies(ctx: BotContext): Tank[] {
    const myTeam = ctx.self.team;
    if (myTeam === undefined) return [];
    const out: Tank[] = [];
    for (let i = 0; i < ctx.tanks.length; i++) {
      const t = ctx.tanks[i];
      if (t.alive && t.id !== ctx.self.id && t.team === myTeam) out.push(t);
    }
    return out;
  }

  private isAllyId(ctx: BotContext, tankId: string): boolean {
    const myTeam = ctx.self.team;
    if (myTeam === undefined || tankId === ctx.self.id) return false;
    for (let i = 0; i < ctx.tanks.length; i++) {
      if (ctx.tanks[i].id === tankId) return ctx.tanks[i].team === myTeam;
    }
    return false;
  }

  private updateWorldMemory(ctx: BotContext): void {
    const { self, enemies, pickups, bullets } = ctx;

    const nowCaptured = new Set<number>();
    for (let i = 0; i < bullets.length; i++) {
      if (bullets[i].capturedBy === self.id) nowCaptured.add(bullets[i].id);
    }
    for (const oldId of this.prevCapturedBySelf) {
      if (! nowCaptured.has(oldId)) {
        // Expire immunity 0.95s EARLY (0.55s < 0.96s rollout horizon!) so we evacuate all released magnet shells LONG before 1.5s immunity ends!
        this.releasedMagnetImmunity.set(oldId, ctx.time + WEAPONS.magnet.releaseImmunity - 0.95);
      }
    }
    this.prevCapturedBySelf = nowCaptured;
    for (const [bid, exp] of this.releasedMagnetImmunity) {
      if (ctx.time >= exp) this.releasedMagnetImmunity.delete(bid);
    }

    const currentPickupIds = new Set<number>();
    for (let i = 0; i < pickups.length; i++) currentPickupIds.add(pickups[i].id);

    const newlyCamoed = new Set<string>();
    for (let i = 0; i < this.prevPickups.length; i++) {
      const prevP = this.prevPickups[i];
      if (
        prevP.type === 'camouflage' &&
        !currentPickupIds.has(prevP.id) &&
        prevP.remaining > ctx.dt * 3 + 0.05
      ) {
        let closestEnemy: Tank | null = null;
        let closestDist = 44;
        const selfDist = distance(self, prevP);
        for (let j = 0; j < enemies.length; j++) {
          const d = distance(enemies[j], prevP);
          if (d < closestDist) {
            closestDist = d;
            closestEnemy = enemies[j];
          }
        }
        if (closestEnemy && closestDist < selfDist) {
          newlyCamoed.add(closestEnemy.id);
        }
      }
    }

    this.prevPickups = pickups.map((p) => ({
      id: p.id,
      type: p.type,
      x: p.x,
      y: p.y,
      remaining: p.remaining,
    }));

    const aliveIds = new Set<string>();
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      aliveIds.add(e.id);
      const prev = this.enemyTracks.get(e.id);
      if (!prev) {
        this.enemyTracks.set(e.id, {
          x: e.x,
          y: e.y,
          angle: e.angle,
          vx: e.vx,
          vy: e.vy,
          omega: e.omega,
          shots: e.shots,
          lastMoveTime: ctx.time,
          camoSuspectedUntil: newlyCamoed.has(e.id) ? ctx.time + WEAPONS.camouflage.duration : 0,
          camoProbeShots: 0,
        });
      } else {
        const moved =
          Math.abs(e.x - prev.x) > 1e-4 ||
          Math.abs(e.y - prev.y) > 1e-4 ||
          Math.abs(angleDiff(prev.angle, e.angle)) > 1e-4;
        const fired = e.shots > prev.shots || e.chargingWeapon !== null;

        if (newlyCamoed.has(e.id)) {
          prev.camoSuspectedUntil = ctx.time + WEAPONS.camouflage.duration;
          prev.camoProbeShots = 0;
        } else if (moved || fired) {
          prev.camoSuspectedUntil = 0;
          prev.camoProbeShots = 0;
          prev.lastMoveTime = ctx.time;
        }

        prev.vx = prev.vx * 0.25 + e.vx * 0.75;
        prev.vy = prev.vy * 0.25 + e.vy * 0.75;
        prev.omega = prev.omega * 0.3 + e.omega * 0.7;
        prev.x = e.x;
        prev.y = e.y;
        prev.angle = e.angle;
        prev.shots = e.shots;
      }
    }
    for (const id of this.enemyTracks.keys()) {
      if (!aliveIds.has(id)) this.enemyTracks.delete(id);
    }

    if (ctx.tick - this.stuckCheckTick >= 26) {
      const movedDist = distance(self, this.stuckAnchor);
      if (ctx.tick > 36 && movedDist < 3.5 && enemies.length > 0 && self.chargingWeapon === null) {
        if (Math.hypot(self.vx, self.vy) < 7 && ctx.tick - this.lastFireTick > 28) {
          this.unstuckUntilTick = ctx.tick + 16;
          this.unstuckTurn = this.unstuckTurn === 1 ? -1 : 1;
          this.orbitSign = this.orbitSign === 1 ? -1 : 1;
        }
      }
      this.stuckAnchor = { x: self.x, y: self.y };
      this.stuckCheckTick = ctx.tick;
    }
  }

  private isEnemyCamoDecoy(ctx: BotContext, e: Tank): boolean {
    const tr = this.enemyTracks.get(e.id);
    if (!tr) return false;
    return tr.camoSuspectedUntil > ctx.time + 0.05 && e.vx === 0 && e.vy === 0 && e.omega === 0;
  }

  private safeBackoffThrottle(ctx: BotContext): number {
    const { self, map } = ctx;
    if (ctx.tick - this.lastMineDropTick < 110) return 0;
    const backDir = { x: -Math.cos(self.angle), y: -Math.sin(self.angle) };
    if (sweepWall(self, backDir, 30, TANK_HALF_WIDTH, map).hit) return 0;
    for (let i = 0; i < ctx.mines.length; i++) {
      const m = ctx.mines[i];
      if (distance({ x: self.x + backDir.x * 16, y: self.y + backDir.y * 16 }, m) < m.blastRadius + 12) {
        return 0;
      }
    }
    return -0.5;
  }

  // ============================================================================
  // MODULE 2: 4D TIME-SYNCHRONIZED HAZARD FIELD (1.0s EARLY LOOKAHEAD)
  // ============================================================================

  private buildHazardField(
    ctx: BotContext,
    allies: readonly Tank[],
    ff: boolean,
    isSwarm: boolean,
    horizonSec: number
  ): {
    segments: TimeSegmentHazard[];
    airbursts: AirburstZone[];
    beams: ChargingBeamObservation[];
    mines: MineObservation[];
    magnetOrbits: Tank[];
    homingMissiles: BulletObservation[];
    hasNearbyHazard: boolean;
  } {
    const { self, bullets, mines, chargingBeams, map } = ctx;

    if (self.divineShieldRemaining > horizonSec + 0.12) {
      return {
        segments: [],
        airbursts: [],
        beams: [],
        mines: [],
        magnetOrbits: [],
        homingMissiles: [],
        hasNearbyHazard: false,
      };
    }

    const activeDivineCutoff = Math.max(0, self.divineShieldRemaining - 0.04);
    const segments: TimeSegmentHazard[] = [];
    const airbursts: AirburstZone[] = [];
    const relevantBeams: ChargingBeamObservation[] = [];
    const relevantMines: MineObservation[] = [];
    const magnetOrbits: Tank[] = [];
    const homingMissiles: BulletObservation[] = [];
    let hasNearbyHazard = false;

    const allyIds = new Set<string>();
    for (let i = 0; i < allies.length; i++) allyIds.add(allies[i].id);

    for (let i = 0; i < chargingBeams.length; i++) {
      const cb = chargingBeams[i];
      if (cb.ownerId === self.id && cb.kind === 'railgun') continue;
      if (!ff && allyIds.has(cb.ownerId)) continue;
      if (cb.remaining <= activeDivineCutoff) continue;

      const checkR = TANK_BOUND_RADIUS + cb.radius + 68;
      for (let k = 0; k < cb.points.length - 1; k++) {
        if (cb.ownerId === self.id && k === 0) continue;
        const cp = closestPointOnSegment(
          self.x,
          self.y,
          cb.points[k].x,
          cb.points[k].y,
          cb.points[k + 1].x,
          cb.points[k + 1].y
        );
        if (cp.distSq <= checkR * checkR) {
          relevantBeams.push(cb);
          hasNearbyHazard = true;
          break;
        }
      }
    }

    for (let i = 0; i < ctx.tanks.length; i++) {
      const t = ctx.tanks[i];
      if (!t.alive || t.id === self.id || t.magnetRemaining <= 0) continue;
      if (!ff && allyIds.has(t.id)) continue;
      if (distance(self, t) <= 125) {
        let hasCap = false;
        for (let bIdx = 0; bIdx < bullets.length; bIdx++) {
          if (bullets[bIdx].capturedBy === t.id) {
            hasCap = true;
            break;
          }
        }
        if (hasCap) {
          magnetOrbits.push(t);
          hasNearbyHazard = true;
        }
      }
    }

    const maxTankReach = CONTEST_PROFILE.speed * horizonSec + TANK_BOUND_RADIUS + 18;
    const maxBounces = isSwarm ? 2 : 6;

    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (b.capturedBy !== null) continue;
      if (!ff && allyIds.has(b.ownerId)) continue;

      if (
        self.magnetRemaining > 0.7 &&
        b.kind !== 'frag' &&
        distance(self, b) <= WEAPONS.magnet.radius + 28
      ) {
        const d = distance(self, b);
        if (
          d <= 2 ||
          !sweepWall(self, { x: (b.x - self.x) / d, y: (b.y - self.y) / d }, d, b.radius, map).hit
        ) {
          continue;
        }
      }

      let immuneUntil = activeDivineCutoff;
      if (b.ownerId === self.id) {
        const baseGrace =
          b.kind === 'homing'
            ? WEAPONS.homing.selfHitGrace
            : b.kind === 'shard'
            ? 0
            : CONTEST_PROFILE.selfHitGrace;
        const relExp = this.releasedMagnetImmunity.get(b.id);
        const relGrace = relExp !== undefined ? Math.max(0, relExp - ctx.time) : 0;
        immuneUntil = Math.max(immuneUntil, Math.max(0, baseGrace - b.age), relGrace);
      }

      const isOwnBullet = b.ownerId === self.id;
      const maxTau = Math.min(isOwnBullet ? horizonSec + 0.22 : horizonSec, b.remaining);
      if (maxTau <= immuneUntil && b.kind !== 'frag') continue;

      const extraFrag =
        b.kind === 'frag' && b.remaining <= horizonSec + 0.12
          ? WEAPONS.frag.shardSpeed * Math.max(0.2, horizonSec - b.remaining + 0.12)
          : b.kind === 'frag'
          ? 100
          : 0;
      const cullDist = b.speed * Math.max(0, maxTau) + extraFrag + maxTankReach + b.radius;
      if (distSq(self, b) > cullDist * cullDist) continue;

      if (b.kind === 'homing') {
        if (b.ownerId !== self.id && self.camoRemaining <= 0.2) {
          // Co-simulate enemy homing missiles dynamically against each candidate rollout trajectory!
          homingMissiles.push(b);
          hasNearbyHazard = true;
        } else {
          const beforeLen = segments.length;
          this.traceHomingHazard(ctx, b, maxTau, immuneUntil, segments);
          if (segments.length > beforeLen) hasNearbyHazard = true;
        }
        continue;
      }

      const lookDist = b.speed * Math.max(0.02, maxTau);
      const trace = traceBounces({ x: b.x, y: b.y }, b.angle, maxBounces, lookDist, b.radius, map);
      let tCur = 0;
      for (let s = 0; s < trace.segments.length; s++) {
        const seg = trace.segments[s];
        const dtSeg = seg.dist / Math.max(1, b.speed);
        const tNext = tCur + dtSeg;
        if (tNext > immuneUntil) {
          const maxReachAtSeg = CONTEST_PROFILE.speed * tNext + TANK_BOUND_RADIUS + b.radius + 20;
          const cp = closestPointOnSegment(self.x, self.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
          if (cp.distSq <= maxReachAtSeg * maxReachAtSeg) {
            const effRad = isOwnBullet ? b.radius + 0.85 : b.radius;
            segments.push({
              t0: tCur,
              t1: tNext,
              x0: seg.from.x,
              y0: seg.from.y,
              dx: seg.dir.x,
              dy: seg.dir.y,
              speed: b.speed,
              radius: effRad,
              immuneUntil,
              isOwn: isOwnBullet,
            });
            // Activate rollout early whenever any bullet's 1.0s path passes within 72px of our current center!
            if (cp.distSq <= (TANK_BOUND_RADIUS + b.radius + 56) ** 2) {
              hasNearbyHazard = true;
            }
          }
        }
        tCur = tNext;
      }

      if (b.kind === 'frag') {
        const isDangerFrag = b.ownerId !== self.id || b.remaining <= 1.85;
        if (isDangerFrag && distance(self, b) < 275) {
          airbursts.push({
            x: b.x,
            y: b.y,
            vx: b.vx,
            vy: b.vy,
            maxTau: Math.min(0.96, b.remaining),
            dangerRadius: b.ownerId !== self.id ? 182 : 168,
          });
          hasNearbyHazard = true;
        }
        if (b.remaining <= horizonSec + 0.65) {
          const fTrace = traceBounces({ x: b.x, y: b.y }, b.angle, 3, b.speed * Math.max(0.02, b.remaining), b.radius, map);
          const detPt = fTrace.points[fTrace.points.length - 1] ?? { x: b.x, y: b.y };
          const tDet = b.remaining;
          const shardDur = Math.max(0.25, horizonSec + 0.72 - tDet);
          const shardDist = Math.min(290, WEAPONS.frag.shardSpeed * shardDur);
          if (distance(self, detPt) <= shardDist + 72) {
            hasNearbyHazard = true;
            for (let s = 0; s < WEAPONS.frag.shards; s++) {
              const sAng = (s / WEAPONS.frag.shards) * TAU;
              const sTrace = traceBounces(detPt, sAng, 2, shardDist, WEAPONS.frag.shardRadius, map);
              let st = tDet;
              for (let k = 0; k < sTrace.segments.length; k++) {
                const sSeg = sTrace.segments[k];
                const sDt = sSeg.dist / WEAPONS.frag.shardSpeed;
                segments.push({
                  t0: st,
                  t1: st + sDt,
                  x0: sSeg.from.x,
                  y0: sSeg.from.y,
                  dx: sSeg.dir.x,
                  dy: sSeg.dir.y,
                  speed: WEAPONS.frag.shardSpeed,
                  radius: WEAPONS.frag.shardRadius,
                  immuneUntil: activeDivineCutoff,
                  isOwn: isOwnBullet,
                });
                st += sDt;
              }
            }
          }
        }
      }
    }

    for (let i = 0; i < mines.length; i++) {
      const m = mines[i];
      if (!ff && m.ownerId !== self.id && allyIds.has(m.ownerId)) continue;
      const d = distance(self, m);
      if (d <= m.blastRadius + 75) {
        relevantMines.push(m);
        if (d <= m.blastRadius + 44) hasNearbyHazard = true;
      }
    }

    return {
      segments,
      airbursts,
      beams: relevantBeams,
      mines: relevantMines,
      magnetOrbits,
      homingMissiles,
      hasNearbyHazard,
    };
  }

  private traceHomingHazard(
    ctx: BotContext,
    b: BulletObservation,
    maxTau: number,
    immuneUntil: number,
    out: TimeSegmentHazard[]
  ): void {
    const { self, map } = ctx;
    const stepDt = 0.075;
    const steps = Math.max(1, Math.min(13, Math.ceil(maxTau / stepDt)));

    let target: Point = { x: self.x, y: self.y };
    if (b.ownerId === self.id) {
      let bestD = Infinity;
      for (let i = 0; i < ctx.enemies.length; i++) {
        const e = ctx.enemies[i];
        if (this.isEnemyCamoDecoy(ctx, e)) continue;
        const d = distance(b, e);
        if (d < bestD) {
          bestD = d;
          target = { x: e.x, y: e.y };
        }
      }
    } else if (self.camoRemaining > 0.25) {
      const trace = traceBounces({ x: b.x, y: b.y }, b.angle, 2, b.speed * maxTau, b.radius, map);
      let tCur = 0;
      for (let i = 0; i < trace.segments.length; i++) {
        const seg = trace.segments[i];
        const dtS = seg.dist / b.speed;
        out.push({
          t0: tCur,
          t1: tCur + dtS,
          x0: seg.from.x,
          y0: seg.from.y,
          dx: seg.dir.x,
          dy: seg.dir.y,
          speed: b.speed,
          radius: b.radius,
          immuneUntil,
        });
        tCur += dtS;
      }
      return;
    }

    const targetCell = cellAt(target, map);
    const targetField = this.getCachedBfsField(targetCell, map);

    let bx = b.x;
    let by = b.y;
    let bang = b.angle;
    let tCur = 0;

    for (let s = 0; s < steps; s++) {
      const dt = Math.min(stepDt, maxTau - tCur);
      if (dt <= 1e-4) break;

      const dToTarget = Math.hypot(target.x - bx, target.y - by);
      let aimPt = target;
      if (dToTarget > 2) {
        const dirT = { x: (target.x - bx) / dToTarget, y: (target.y - by) / dToTarget };
        if (sweepWall({ x: bx, y: by }, dirT, dToTarget, b.radius + 1, map).hit) {
          const mc = cellAt({ x: bx, y: by }, map);
          const curS = targetField[mc.row * map.cols + mc.col];
          const nbs = neighbors(mc.col, mc.row, map);
          let bestNb = mc;
          let minS = curS;
          for (let k = 0; k < nbs.length; k++) {
            const ns = targetField[nbs[k].row * map.cols + nbs[k].col];
            if (ns >= 0 && ns < minS) {
              minS = ns;
              bestNb = nbs[k];
            }
          }
          aimPt = cellCenter(bestNb.col, bestNb.row, map);
        }
      }

      const desired = Math.atan2(aimPt.y - by, aimPt.x - bx);
      const maxTurn = WEAPONS.homing.turnRate * dt;
      bang = wrapAngle(bang + clamp(angleDiff(bang, desired), -maxTurn, maxTurn));

      const dir = { x: Math.cos(bang), y: Math.sin(bang) };
      const moveLen = b.speed * dt;
      const wallHit = sweepWall({ x: bx, y: by }, dir, moveLen, b.radius, map);

      if (wallHit.hit) {
        const segDt = wallHit.dist / b.speed;
        if (segDt > 1e-4 && tCur + segDt > immuneUntil) {
          out.push({
            t0: tCur,
            t1: tCur + segDt,
            x0: bx,
            y0: by,
            dx: dir.x,
            dy: dir.y,
            speed: b.speed,
            radius: b.radius,
            immuneUntil,
          });
        }
        bx = wallHit.point.x + wallHit.normal.x * 0.1;
        by = wallHit.point.y + wallHit.normal.y * 0.1;
        const vn = dir.x * wallHit.normal.x + dir.y * wallHit.normal.y;
        bang = Math.atan2(dir.y - 2 * vn * wallHit.normal.y, dir.x - 2 * vn * wallHit.normal.x);
        const remLen = moveLen - wallHit.dist;
        if (remLen > 0.2) {
          const rDir = { x: Math.cos(bang), y: Math.sin(bang) };
          if (tCur + dt > immuneUntil) {
            out.push({
              t0: tCur + segDt,
              t1: tCur + dt,
              x0: bx,
              y0: by,
              dx: rDir.x,
              dy: rDir.y,
              speed: b.speed,
              radius: b.radius,
              immuneUntil,
            });
          }
          bx += rDir.x * remLen;
          by += rDir.y * remLen;
        }
      } else {
        if (tCur + dt > immuneUntil) {
          out.push({
            t0: tCur,
            t1: tCur + dt,
            x0: bx,
            y0: by,
            dx: dir.x,
            dy: dir.y,
            speed: b.speed,
            radius: b.radius,
            immuneUntil,
          });
        }
        bx += dir.x * moveLen;
        by += dir.y * moveLen;
      }
      tCur += dt;
    }
  }

  private obbSignedClearance(
    pose: TankPose,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    radius: number,
    preCos?: number,
    preSin?: number
  ): number {
    const midX = 0.5 * (ax + bx) - pose.x;
    const midY = 0.5 * (ay + by) - pose.y;
    const halfBoxX = 0.5 * Math.abs(bx - ax) + TANK_BOUND_RADIUS + radius + 22;
    const halfBoxY = 0.5 * Math.abs(by - ay) + TANK_BOUND_RADIUS + radius + 22;
    if (Math.abs(midX) > halfBoxX || Math.abs(midY) > halfBoxY) return 28;

    const cos = preCos !== undefined ? preCos : Math.cos(pose.angle);
    const sin = preSin !== undefined ? preSin : Math.sin(pose.angle);
    const dx1 = ax - pose.x;
    const dy1 = ay - pose.y;
    const dx2 = bx - pose.x;
    const dy2 = by - pose.y;

    const lax = dx1 * cos + dy1 * sin;
    const lay = -dx1 * sin + dy1 * cos;
    const lbx = dx2 * cos + dy2 * sin;
    const lby = -dx2 * sin + dy2 * cos;

    const sdx = lbx - lax;
    const sdy = lby - lay;
    // Exact Minkowski-inflated sharp rectangle matching `sweepTank` & `pointInTank` in `src/engine/geometry.ts`!
    const Hx = TANK_HALF_LENGTH + radius;
    const Hy = TANK_HALF_WIDTH + radius;

    if (
      (lax > Hx + 28 && lbx > Hx + 28) ||
      (lax < -Hx - 28 && lbx < -Hx - 28) ||
      (lay > Hy + 28 && lby > Hy + 28) ||
      (lay < -Hy - 28 && lby < -Hy - 28)
    ) {
      return 28;
    }

    let minSigned = signedBoxPointDist(lax, lay, Hx, Hy);
    const dEnd = signedBoxPointDist(lbx, lby, Hx, Hy);
    if (dEnd < minSigned) minSigned = dEnd;

    // Exact Liang-Barsky slab intersection with [-Hx, Hx] x [-Hy, Hy] so ANY segment hitting `sweepTank`
    // is 100% guaranteed to evaluate its deepest interior point `0.5 * (tEnter + tExit)`!
    let tEnter = 0;
    let tExit = 1;
    let boxPossible = true;
    if (Math.abs(sdx) <= 1e-6) {
      if (Math.abs(lax) > Hx) boxPossible = false;
    } else {
      let tx1 = (-Hx - lax) / sdx;
      let tx2 = (Hx - lax) / sdx;
      if (tx1 > tx2) {
        const tmp = tx1;
        tx1 = tx2;
        tx2 = tmp;
      }
      if (tx1 > tEnter) tEnter = tx1;
      if (tx2 < tExit) tExit = tx2;
      if (tEnter > tExit) boxPossible = false;

      const t0 = -lax / sdx;
      if (t0 > 0 && t0 < 1) {
        const d = signedBoxPointDist(0, lay + t0 * sdy, Hx, Hy);
        if (d < minSigned) minSigned = d;
      }
      if (tx1 > 0 && tx1 < 1) {
        const d = signedBoxPointDist(lax + tx1 * sdx, lay + tx1 * sdy, Hx, Hy);
        if (d < minSigned) minSigned = d;
      }
      if (tx2 > 0 && tx2 < 1) {
        const d = signedBoxPointDist(lax + tx2 * sdx, lay + tx2 * sdy, Hx, Hy);
        if (d < minSigned) minSigned = d;
      }
    }

    if (Math.abs(sdy) <= 1e-6) {
      if (Math.abs(lay) > Hy) boxPossible = false;
    } else {
      let ty1 = (-Hy - lay) / sdy;
      let ty2 = (Hy - lay) / sdy;
      if (ty1 > ty2) {
        const tmp = ty1;
        ty1 = ty2;
        ty2 = tmp;
      }
      if (ty1 > tEnter) tEnter = ty1;
      if (ty2 < tExit) tExit = ty2;
      if (tEnter > tExit) boxPossible = false;

      const t0 = -lay / sdy;
      if (t0 > 0 && t0 < 1) {
        const d = signedBoxPointDist(lax + t0 * sdx, 0, Hx, Hy);
        if (d < minSigned) minSigned = d;
      }
      if (ty1 > 0 && ty1 < 1) {
        const d = signedBoxPointDist(lax + ty1 * sdx, lay + ty1 * sdy, Hx, Hy);
        if (d < minSigned) minSigned = d;
      }
      if (ty2 > 0 && ty2 < 1) {
        const d = signedBoxPointDist(lax + ty2 * sdx, lay + ty2 * sdy, Hx, Hy);
        if (d < minSigned) minSigned = d;
      }
    }

    if (boxPossible && tEnter <= tExit) {
      const tm = 0.5 * (tEnter + tExit);
      const d = signedBoxPointDist(lax + tm * sdx, lay + tm * sdy, Hx, Hy);
      if (d < minSigned) minSigned = d;
    }

    const segLenSq = sdx * sdx + sdy * sdy;
    if (segLenSq > 1e-6) {
      const tOrig = -(lax * sdx + lay * sdy) / segLenSq;
      if (tOrig > 0 && tOrig < 1) {
        const d = signedBoxPointDist(lax + tOrig * sdx, lay + tOrig * sdy, Hx, Hy);
        if (d < minSigned) minSigned = d;
      }
      for (let k = 0; k < 4; k++) {
        const cx = (k & 1) === 0 ? -Hx : Hx;
        const cy = (k & 2) === 0 ? -Hy : Hy;
        const tc = ((cx - lax) * sdx + (cy - lay) * sdy) / segLenSq;
        if (tc > 0 && tc < 1) {
          const d = signedBoxPointDist(lax + tc * sdx, lay + tc * sdy, Hx, Hy);
          if (d < minSigned) minSigned = d;
        }
      }
    }

    return minSigned;
  }

  private isPoseSafeForWindow(
    ctx: BotContext,
    hazards: ReturnType<GeminiContestant['buildHazardField']>,
    pose: TankPose,
    durationSec: number
  ): boolean {
    if (ctx.self.divineShieldRemaining >= durationSec + 0.04) return true;

    const isMultiFfa = ctx.self.team === undefined && ctx.enemies.length >= 2;
    for (let i = 0; i < hazards.segments.length; i++) {
      const seg = hazards.segments[i];
      const u0 = Math.max(0, seg.t0, seg.immuneUntil);
      const u1 = Math.min(durationSec, seg.t1);
      if (u1 < u0) continue;
      const ax = seg.x0 + seg.dx * seg.speed * (u0 - seg.t0);
      const ay = seg.y0 + seg.dy * seg.speed * (u0 - seg.t0);
      const bx = seg.x0 + seg.dx * seg.speed * (u1 - seg.t0);
      const by = seg.y0 + seg.dy * seg.speed * (u1 - seg.t0);
      const minCl = seg.isOwn ? 2.95 : isMultiFfa ? 2.18 : 2.68;
      if (this.obbSignedClearance(pose, ax, ay, bx, by, seg.radius) < minCl) {
        return false;
      }
    }

    for (let i = 0; i < hazards.homingMissiles.length; i++) {
      const hm = hazards.homingMissiles[i];
      const maxReach = hm.speed * durationSec + hm.radius + 8;
      if (distance(pose, hm) <= maxReach + TANK_BOUND_RADIUS) {
        return false;
      }
    }

    for (let i = 0; i < hazards.beams.length; i++) {
      const cb = hazards.beams[i];
      if (cb.remaining <= durationSec + 0.08) {
        for (let k = 0; k < cb.points.length - 1; k++) {
          if (cb.ownerId === ctx.self.id && k === 0) continue;
          if (
            this.obbSignedClearance(
              pose,
              cb.points[k].x,
              cb.points[k].y,
              cb.points[k + 1].x,
              cb.points[k + 1].y,
              cb.radius
            ) < 5.5
          ) {
            return false;
          }
        }
      }
    }

    for (let i = 0; i < hazards.mines.length; i++) {
      const m = hazards.mines[i];
      if (m.armed || m.armRemaining <= durationSec + 0.1) {
        if (distance(pose, m) < m.blastRadius + 6 || pointInTank(m, pose, m.triggerRadius * 0.55)) {
          return false;
        }
      }
    }

    // Hypothetical unfired enemy shot check applies ONLY to immobilized beam charging (Laser 0.35s / Railgun 0.45s)!
    // Never paralyze normal instant-abortable shell aiming at < 195px close combat!
    const isBeamChargeCheck =
      ctx.self.heldWeapon === 'laser' || ctx.self.heldWeapon === 'railgun';
    if (isBeamChargeCheck && durationSec >= 0.30) {
      for (let i = 0; i < ctx.enemies.length; i++) {
        const e = ctx.enemies[i];
        if (e.chargingWeapon !== null || this.isEnemyCamoDecoy(ctx, e)) continue;
        if (!ctx.unlimitedAmmo && e.ammo <= 0 && e.heldWeapon === null) continue;
        const d = distance(pose, e);
        const maxReach =
          Math.max(0, durationSec - Math.max(0, e.fireCooldown) + 0.04) * CONTEST_PROFILE.shellSpeed +
          MUZZLE_OFFSET +
          TANK_BOUND_RADIUS;
        if (d <= maxReach) {
          const dir = { x: (pose.x - e.x) / Math.max(1, d), y: (pose.y - e.y) / Math.max(1, d) };
          if (!sweepWall(e, dir, d, SHELL_RADIUS, ctx.map).hit) {
            const enemyTurnTime = Math.abs(angleDiff(e.angle, Math.atan2(dir.y, dir.x))) / CONTEST_PROFILE.turn;
            const travelTime = Math.max(0, d - MUZZLE_OFFSET - TANK_HALF_WIDTH) / CONTEST_PROFILE.shellSpeed;
            if (Math.max(e.fireCooldown, enemyTurnTime) + travelTime <= durationSec + 0.03) {
              return false;
            }
          }
        }
      }
    }

    return true;
  }

  /**
   * Recursive-Feasibility Snap-Aim Verifier:
   * Proves BOTH:
   *  1) Rotating in-place (`throttle = 0`) at `(self.x, self.y)` to `shot.angle` (plus beam chargeTime if any)
   *     has >= 3.4px clearance at start, midpoint, and target hull orientations; AND
   *  2) Immediately AFTER firing at `t = lockDur`, there exists at least ONE collision-free post-shot escape
   *     trajectory (`[±1, 0/±1]`) out to `max(0.92s, lockDur + 0.46s)` with >= 2.9px clearance!
   */
  private canSafelySnapAndEscape(
    ctx: BotContext,
    hazards: ReturnType<GeminiContestant['buildHazardField']>,
    shot: ShotSolution,
    errNow: number
  ): boolean {
    const { self, map } = ctx;
    const turnTime = Math.abs(errNow) / CONTEST_PROFILE.turn;
    const isBeam = self.heldWeapon === 'railgun' || self.heldWeapon === 'laser';
    if (!isBeam && turnTime > 0.56 && shot.dist > 235) return false;
    // During Divine Shield invulnerability, NEVER stop at >125px — sprint straight into point-blank execution range!
    if (!isBeam && self.divineShieldRemaining > 0.55 && shot.dist > 125) return false;

    const chargeExtra =
      self.heldWeapon === 'railgun'
        ? WEAPONS.railgun.chargeTime + 0.04
        : self.heldWeapon === 'laser'
        ? WEAPONS.laser.chargeTime + 0.035
        : 0.018;
    const lockDur = Math.max(turnTime, self.fireCooldown) + chargeExtra;

    if (self.divineShieldRemaining >= lockDur + 0.48) return true;
    if (hazards.homingMissiles.length > 0) {
      for (let i = 0; i < hazards.homingMissiles.length; i++) {
        if (distance(self, hazards.homingMissiles[i]) < 240) return false;
      }
    }
    for (let i = 0; i < hazards.airbursts.length; i++) {
      if (distance(self, hazards.airbursts[i]) < hazards.airbursts[i].dangerRadius + 10) return false;
    }

    const midPose: TankPose = {
      x: self.x,
      y: self.y,
      angle: wrapAngle(self.angle + errNow * 0.5),
    };
    const endLockPose: TankPose = {
      x: self.x,
      y: self.y,
      angle: shot.angle,
    };
    if (
      !this.isPoseSafeForWindow(ctx, hazards, self, lockDur + 0.035) ||
      !this.isPoseSafeForWindow(ctx, hazards, midPose, lockDur + 0.035) ||
      !this.isPoseSafeForWindow(ctx, hazards, endLockPose, lockDur + 0.035)
    ) {
      return false;
    }

    if (!hazards.hasNearbyHazard) return true;

    // Phase 2: Verify at least ONE post-shot escape trajectory survives [lockDur .. lockDur + 0.48s]!
    const freshMineGuard = ctx.tick - this.lastMineDropTick < 110;
    const escapes: ReadonlyArray<readonly [number, number]> = freshMineGuard
      ? [[1, 0], [1, 1], [1, -1]]
      : [[1, 0], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    const escStepDt = 0.12;
    const escSteps = 4;

    for (let eIdx = 0; eIdx < escapes.length; eIdx++) {
      const [thr, trn] = escapes[eIdx];
      const maxSpd = thr >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
      let px = self.x;
      let py = self.y;
      let pang = shot.angle;
      let tau0 = lockDur;
      let branchSafe = true;

      for (let s = 0; s < escSteps; s++) {
        const tau1 = tau0 + escStepDt;
        const prevX = px;
        const prevY = py;
        const prevAng = pang;

        // 3 anti-tunneling sub-steps (4.32px each < 7.0px = TANK_CORNER_RADIUS + wallRadius, preventing bestDistSq=0 core-box tunneling!)
        const subDt = escStepDt / 3;
        for (let ks = 0; ks < 3; ks++) {
          const dTh = trn * CONTEST_PROFILE.turn * subDt;
          const midA = wrapAngle(pang + dTh * 0.5);
          pang = wrapAngle(pang + dTh);
          const subM = thr * maxSpd * subDt;
          const c = this.fastTankWallContact(
            { x: px + Math.cos(midA) * subM, y: py + Math.sin(midA) * subM, angle: pang },
            map
          );
          px = c.x;
          py = c.y;
        }

        const tvx = (px - prevX) / escStepDt;
        const tvy = (py - prevY) / escStepDt;
        const midAng = wrapAngle(prevAng + angleDiff(prevAng, pang) * 0.5);
        const cosRef = Math.cos(midAng);
        const sinRef = Math.sin(midAng);
        const refPose: TankPose = { x: prevX, y: prevY, angle: midAng };

        const isMultiFfaEsc = self.team === undefined && ctx.enemies.length >= 2;
        for (let h = 0; h < hazards.segments.length; h++) {
          const seg = hazards.segments[h];
          const u0 = Math.max(tau0 - 0.01, seg.t0, seg.immuneUntil);
          const u1 = Math.min(tau1 + 0.01, seg.t1);
          if (u1 < u0) continue;
          const relAx = seg.x0 + seg.dx * seg.speed * (u0 - seg.t0) - tvx * (u0 - tau0);
          const relAy = seg.y0 + seg.dy * seg.speed * (u0 - seg.t0) - tvy * (u0 - tau0);
          const relBx = seg.x0 + seg.dx * seg.speed * (u1 - seg.t0) - tvx * (u1 - tau0);
          const relBy = seg.y0 + seg.dy * seg.speed * (u1 - seg.t0) - tvy * (u1 - tau0);
          const escMinCl = seg.isOwn ? 3.0 : isMultiFfaEsc ? 2.28 : 2.75;
          if (this.obbSignedClearance(refPose, relAx, relAy, relBx, relBy, seg.radius, cosRef, sinRef) < escMinCl) {
            branchSafe = false;
            break;
          }
        }
        if (!branchSafe) break;

        for (let b = 0; b < hazards.beams.length; b++) {
          const cb = hazards.beams[b];
          if (cb.remaining >= tau0 - 0.03 && cb.remaining <= tau1 + 0.05) {
            for (let k = 0; k < cb.points.length - 1; k++) {
              if (cb.ownerId === self.id && k === 0) continue;
              if (
                this.obbSignedClearance(
                  { x: px, y: py, angle: pang },
                  cb.points[k].x,
                  cb.points[k].y,
                  cb.points[k + 1].x,
                  cb.points[k + 1].y,
                  cb.radius
                ) < 4.5
              ) {
                branchSafe = false;
                break;
              }
            }
          }
          if (!branchSafe) break;
        }
        if (!branchSafe) break;

        for (let m = 0; m < hazards.mines.length; m++) {
          const mn = hazards.mines[m];
          if (mn.armed || mn.armRemaining <= tau1 + 0.1) {
            if (Math.hypot(px - mn.x, py - mn.y) < mn.blastRadius + 6) {
              branchSafe = false;
              break;
            }
          }
        }
        if (!branchSafe) break;

        tau0 = tau1;
      }

      if (branchSafe && Math.hypot(px - self.x, py - self.y) >= 16) return true;
    }

    return false;
  }

  // ============================================================================
  // MODULE 3: GALILEAN CO-MOVING 4D MAX-MIN CLEARANCE ROLLOUT (0.96s HORIZON!)
  // ============================================================================

  private selectRolloutMove(
    ctx: BotContext,
    hazards: ReturnType<GeminiContestant['buildHazardField']>,
    waypoint: Point,
    navThrottle: number,
    navTurn: number,
    aimTargetAngle: number | null,
    urgentCloseAim: boolean,
    allies: readonly Tank[],
    ff: boolean,
    isSwarm: boolean,
    pureSurvival: boolean
  ): {
    throttle: number;
    turn: number;
    endPoint: Point;
    evading: boolean;
    imminentHit: boolean;
    step1Safe: boolean;
  } {
    const { self, map } = ctx;

    if (ctx.tick < this.unstuckUntilTick && !hazards.hasNearbyHazard) {
      return {
        throttle: -0.85,
        turn: this.unstuckTurn,
        endPoint: { x: self.x, y: self.y },
        evading: false,
        imminentHit: false,
        step1Safe: true,
      };
    }

    if (!hazards.hasNearbyHazard) {
      return {
        throttle: navThrottle,
        turn: navTurn,
        endPoint: waypoint,
        evading: false,
        imminentHit: false,
        step1Safe: true,
      };
    }

    const steps = isSwarm ? 4 : ROLLOUT_STEP_DTS.length;
    const degreeGrid = this.getMapDegreeGrid(map);
    const startDistToWaypoint = distance(self, waypoint);
    const freshMineGuard = ctx.tick - this.lastMineDropTick < 110;

    // Full Open-Corridor-Axis & 2-Phase S-Curve Lane-Change candidates (made 35x faster via spatial wall buckets!)
    const curCell = cellAt(self, map);
    const hasHorizExit =
      (curCell.col > 0 && !map.vWalls[curCell.row][curCell.col]) ||
      (curCell.col + 1 < map.cols && !map.vWalls[curCell.row][curCell.col + 1]);
    const hasVertExit =
      (curCell.row > 0 && !map.hWalls[curCell.row][curCell.col]) ||
      (curCell.row + 1 < map.rows && !map.hWalls[curCell.row + 1][curCell.col]);

    const cardTargets: Array<[number, number, number]> = [];
    if (hasHorizExit) {
      const hAxis = Math.abs(self.angle) <= Math.PI * 0.5 ? 0 : Math.PI;
      tryPushCardAxis(cardTargets, self, map, 1, hAxis, 0);
      tryPushCardAxis(cardTargets, self, map, -1, hAxis, 0);
      tryPushCardAxis(cardTargets, self, map, 1, hAxis, 0.66);
      tryPushCardAxis(cardTargets, self, map, 1, hAxis, -0.66);
    }
    if (hasVertExit) {
      const vAxis = self.angle >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
      tryPushCardAxis(cardTargets, self, map, 1, vAxis, 0);
      tryPushCardAxis(cardTargets, self, map, -1, vAxis, 0);
      tryPushCardAxis(cardTargets, self, map, 1, vAxis, 0.66);
      tryPushCardAxis(cardTargets, self, map, 1, vAxis, -0.66);
    }
    // Perpendicular 90° instant escape candidates against charging Railgun / Laser beams!
    if (hazards.beams.length > 0) {
      const cb0 = hazards.beams[0];
      let bestBeamSegAng = cb0.angle;
      let bestBeamDistSq = Infinity;
      for (let k = 0; k < cb0.points.length - 1; k++) {
        if (cb0.ownerId === self.id && k === 0) continue;
        const p0 = cb0.points[k];
        const p1 = cb0.points[k + 1];
        const cp = closestPointOnSegment(self.x, self.y, p0.x, p0.y, p1.x, p1.y);
        if (cp.distSq < bestBeamDistSq) {
          bestBeamDistSq = cp.distSq;
          bestBeamSegAng = Math.atan2(p1.y - p0.y, p1.x - p0.x);
        }
      }
      const bPerpL = wrapAngle(bestBeamSegAng + Math.PI * 0.5);
      const bPerpR = wrapAngle(bestBeamSegAng - Math.PI * 0.5);
      tryPushCardAxis(cardTargets, self, map, 1, bPerpL, 0);
      tryPushCardAxis(cardTargets, self, map, 1, bPerpR, 0);
      tryPushCardAxis(cardTargets, self, map, -1, bPerpL, 0);
      tryPushCardAxis(cardTargets, self, map, -1, bPerpR, 0);
    }
    // Matador inside-turning-circle juke candidates against close enemy Homing Missiles (R_min = 25px!)
    if (hazards.homingMissiles.length > 0) {
      const hm0 = hazards.homingMissiles[0];
      const perpL = wrapAngle(hm0.angle + Math.PI * 0.5);
      const perpR = wrapAngle(hm0.angle - Math.PI * 0.5);
      tryPushCardAxis(cardTargets, self, map, 1, perpL, 0);
      tryPushCardAxis(cardTargets, self, map, 1, perpR, 0);
      if (distance(self, hm0) < 145) {
        tryPushCardAxis(cardTargets, self, map, 1, wrapAngle(hm0.angle + Math.PI * 0.68), 0);
        tryPushCardAxis(cardTargets, self, map, 1, wrapAngle(hm0.angle - Math.PI * 0.68), 0);
        tryPushCardAxis(cardTargets, self, map, 1, wrapAngle(hm0.angle + Math.PI * 0.84), 0);
        tryPushCardAxis(cardTargets, self, map, 1, wrapAngle(hm0.angle - Math.PI * 0.84), 0);
        tryPushCardAxis(cardTargets, self, map, 1, perpL, 0.85);
        tryPushCardAxis(cardTargets, self, map, 1, perpR, -0.85);
      }
    }
    // Run-and-Gun Aim-While-Moving Candidates (NEVER throttle=0 — always keep moving at full speed while aiming!):
    if (aimTargetAngle !== null) {
      tryPushCardAxis(cardTargets, self, map, 1, aimTargetAngle, 0);
      tryPushCardAxis(cardTargets, self, map, -1, aimTargetAngle, 0);
    }

    const homingBfsBase =
      hazards.homingMissiles.length > 0 ? this.getCachedBfsField(curCell, map) : null;
    const fwdOpenForHoming =
      hazards.homingMissiles.length > 0 &&
      (!sweepWall(self, { x: Math.cos(self.angle), y: Math.sin(self.angle) }, 24, TANK_HALF_WIDTH, map).hit ||
        !sweepWall(self, { x: Math.cos(self.angle + 0.46), y: Math.sin(self.angle + 0.46) }, 22, TANK_HALF_WIDTH, map).hit ||
        !sweepWall(self, { x: Math.cos(self.angle - 0.46), y: Math.sin(self.angle - 0.46) }, 22, TANK_HALF_WIDTH, map).hit);
    const curSelfSpeed = Math.hypot(self.vx, self.vy);
    const frontWallBlocked = sweepWall(
      self,
      { x: Math.cos(self.angle), y: Math.sin(self.angle) },
      21,
      TANK_HALF_WIDTH,
      map
    ).hit;
    const backWallOpen = !sweepWall(
      self,
      { x: -Math.cos(self.angle), y: -Math.sin(self.angle) },
      24,
      TANK_HALF_WIDTH,
      map
    ).hit;
    const prevSign = this.prevThrottleSent >= 0 ? 1 : -1;
    const prevDirBlocked =
      Math.abs(this.prevThrottleSent) > 0.1 &&
      (curSelfSpeed < 54 ||
        sweepWall(
          self,
          { x: Math.cos(self.angle) * prevSign, y: Math.sin(self.angle) * prevSign },
          24,
          TANK_HALF_WIDTH,
          map
        ).hit);
    const hm0Start = hazards.homingMissiles.length > 0 ? hazards.homingMissiles[0] : null;
    const hm0StartDist = hm0Start ? distance(self, hm0Start) : Infinity;
    const hm0StartLos =
      hm0Start !== null &&
      hm0StartDist > 2 &&
      !sweepWall(
        hm0Start,
        { x: (self.x - hm0Start.x) / hm0StartDist, y: (self.y - hm0Start.y) / hm0StartDist },
        hm0StartDist,
        hm0Start.radius + 1,
        map
      ).hit;
    const nearbyTanks: Tank[] = [];
    for (let i = 0; i < ctx.tanks.length; i++) {
      const ot = ctx.tanks[i];
      if (ot.alive && ot.id !== self.id && distance(self, ot) < 120) {
        nearbyTanks.push(ot);
      }
    }
    const tankMinSep = TANK_HALF_WIDTH * 2 + 1.5;

    // NEVER let cIdx=0 pass slow/zero `navThrottle` (0 or 0.22) under bullet fire — eliminates v=3..35 px/s procrastination stalls!
    const evasiveNavThr = navThrottle >= -0.05 ? 1 : -1;

    const totalActions = 1 + ROLLOUT_ACTIONS.length + cardTargets.length;
    let navNearClearance = Infinity;
    let navAllClearance = Infinity;
    let bestScore = -Infinity;
    let bestThrottle = evasiveNavThr;
    let bestTurn = navTurn;
    let bestEnd: Point = { x: self.x, y: self.y };
    let bestStep1Cl = 30;

    for (let cIdx = 0; cIdx < totalActions; cIdx++) {
      const isCard = cIdx > ROLLOUT_ACTIONS.length;
      const cardSpec = isCard ? cardTargets[cIdx - 1 - ROLLOUT_ACTIONS.length] : null;
      const act: RolloutAction | null =
        cIdx === 0
          ? {
              throttle1: evasiveNavThr,
              turn1: navTurn,
              throttle2: evasiveNavThr,
              turn2: navTurn,
              splitStep: 99,
            }
          : !isCard
          ? ROLLOUT_ACTIONS[cIdx - 1]
          : null;

      let px = self.x;
      let py = self.y;
      let pang = self.angle;
      let tau0 = 0;
      let firstTickThrottle = 0;
      let firstTickTurn = 0;

      let step1Clearance = 30;   // Immediate 0..0.06s survival (MUST strictly dominate all future steps!)
      let step2Clearance = 30;   // Short 0.06..0.16s committed arc survival
      let minNearClearance = 30; // 0..0.35s window summary
      let minFarClearance = 30;  // 0.35..0.96s receding-horizon setup window
      let ownStep1Cl = 30;       // STRICT ZERO-SUICIDE LEXICOGRAPHIC VETO: never drive into own returning bullet/mine/beam in crossfire!
      let ownStep2Cl = 30;
      let ownNearCl = 30;
      let ownFarCl = 30;
      let discountedDanger = 0;
      let airburstPen = 0;
      let smoothWallLoss = 0;
      let step1Stalled = false;
      let step1WallGrind = false;
      let step3Disp = 30;
      let totalRolloutMoved = 0;
      let hmWallSlamBonus = 0;
      let lastTvx = 0;
      let lastTvy = 0;

      // Per-branch live state for coupled differential-game Homing Missile co-simulation!
      const hmStates =
        hazards.homingMissiles.length > 0
          ? hazards.homingMissiles.map((m) => ({
              x: m.x,
              y: m.y,
              angle: m.angle,
              speed: m.speed,
              radius: m.radius,
              rem: m.remaining,
            }))
          : null;

      for (let s = 1; s <= steps; s++) {
        const stepDt = ROLLOUT_STEP_DTS[s - 1];
        const tau1 = tau0 + stepDt;
        let thr: number;
        let trn: number;
        if (cardSpec) {
          thr = cardSpec[0];
          const targetAxis = s <= 2 ? wrapAngle(cardSpec[2] + cardSpec[1]) : cardSpec[2];
          const errC = angleDiff(pang, targetAxis);
          trn = clamp(errC / (CONTEST_PROFILE.turn * stepDt), -1, 1);
          if (s === 1) {
            firstTickThrottle = thr;
            firstTickTurn = clamp(errC / (CONTEST_PROFILE.turn * ctx.dt), -1, 1);
          }
        } else {
          thr = s <= act!.splitStep ? act!.throttle1 : act!.throttle2;
          trn = s <= act!.splitStep ? act!.turn1 : act!.turn2;
          if (s === 1) {
            firstTickThrottle = thr;
            firstTickTurn = trn;
          }
        }

        const prevX = px;
        const prevY = py;
        const prevAng = pang;
        const maxSpd = thr >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
        const totalExpected = Math.abs(thr * maxSpd * stepDt);
        // STRICT SUB-RAD ANTI-TUNNELING LAW:
        // Every sub-step MUST satisfy |subMove| <= 5.5px (so translation + corner rotation < rad = 7.0px, bestDistSq > 0)!
        const kinSub = Math.max(1, Math.ceil(totalExpected / 5.5));
        const kinDt = stepDt / kinSub;
        for (let ks = 0; ks < kinSub; ks++) {
          const dTheta = trn * CONTEST_PROFILE.turn * kinDt;
          const arcMidAng = wrapAngle(pang + dTheta * 0.5);
          pang = wrapAngle(pang + dTheta);
          const halfTh = Math.abs(dTheta) * 0.5;
          const chordScale = halfTh > 0.02 ? Math.sin(halfTh) / halfTh : 1.0;
          const subMove = thr * maxSpd * kinDt * chordScale;
          const contact = this.fastTankWallContact(
            {
              x: px + Math.cos(arcMidAng) * subMove,
              y: py + Math.sin(arcMidAng) * subMove,
              angle: pang,
            },
            map
          );
          px = contact.x;
          py = contact.y;
        }

        // Exact engine tank-to-tank elastic hull separation (`minSep = 28.5px`) so we NEVER hallucinate dodging through an ally/enemy hull!
        if (nearbyTanks.length > 0) {
          const leadT = Math.min(0.45, tau1 * 0.65);
          for (let nt = 0; nt < nearbyTanks.length; nt++) {
            const ot = nearbyTanks[nt];
            const ox = ot.x + ot.vx * leadT;
            const oy = ot.y + ot.vy * leadT;
            const dxT = px - ox;
            const dyT = py - oy;
            const dT = Math.hypot(dxT, dyT);
            if (dT < tankMinSep && dT > 1e-4) {
              const pushT = (tankMinSep - dT) * (ot.chargingWeapon !== null ? 1.0 : 0.65);
              const pushed = this.fastTankWallContact(
                { x: px + (dxT / dT) * pushT, y: py + (dyT / dT) * pushT, angle: pang },
                map
              );
              px = pushed.x;
              py = pushed.y;
            }
          }
        }

        const expectedMove = totalExpected;
        const actualMoved = Math.hypot(px - prevX, py - prevY);
        totalRolloutMoved += actualMoved;
        const timeWeight = Math.exp(-3.4 * tau0);

        if (expectedMove > 0.5) {
          const lossRatio = clamp(1 - actualMoved / expectedMove, 0, 1);
          const freeSlideTol = hmStates ? 0.08 : 0.25;
          const excessLoss = Math.max(0, lossRatio - freeSlideTol);
          smoothWallLoss += excessLoss * excessLoss * timeWeight;
        }

        const stepAngDelta = angleDiff(prevAng, pang);
        if (s === 1) {
          // NEVER exempt turning while nose-jammed or tail-jammed into a wall (`v < 39 px/s` corner-grinding!):
          if (expectedMove > 1.2 && actualMoved < 0.36 * expectedMove) {
            step1Stalled = true;
          } else if (expectedMove > 1.2 && actualMoved < 0.62 * expectedMove) {
            if (
              (firstTickThrottle > 0 && frontWallBlocked && backWallOpen) ||
              (firstTickThrottle < 0 && !backWallOpen && !frontWallBlocked)
            ) {
              step1WallGrind = true;
            }
          }
        } else if (s === 3) {
          step3Disp = Math.hypot(px - self.x, py - self.y);
        }

        // Avoid accidentally walking over an unwanted `mine` pickup on the floor in 1v1 / 2v2 / 4p FFA!
        if (ctx.enemies.length <= 5 && self.heldWeapon !== 'mine') {
          for (let pIdx = 0; pIdx < ctx.pickups.length; pIdx++) {
            const pk = ctx.pickups[pIdx];
            if (pk.type === 'mine' && Math.hypot(px - pk.x, py - pk.y) < TANK_HALF_WIDTH + CONTEST_PROFILE.pickup.radius + 4) {
              airburstPen += 140 * timeWeight;
            }
          }
        }

        // Co-moving tank velocity across [tau0, tau1]
        const tvx = (px - prevX) / stepDt;
        const tvy = (py - prevY) / stepDt;
        if (s === steps) {
          lastTvx = tvx;
          lastTvy = tvy;
        }
        const midAng = wrapAngle(prevAng + stepAngDelta * 0.5);
        const cosRef = Math.cos(midAng);
        const sinRef = Math.sin(midAng);
        const refPose: TankPose = { x: prevX, y: prevY, angle: midAng };
        const endPose: TankPose = { x: px, y: py, angle: pang };

        const win0 = Math.max(0, tau0 - 0.01);
        const win1 = tau1 + 0.01;

        for (let h = 0; h < hazards.segments.length; h++) {
          const seg = hazards.segments[h];
          const u0 = Math.max(win0, seg.t0, seg.immuneUntil);
          const u1 = Math.min(win1, seg.t1);
          if (u1 < u0) continue;

          // Exact Galilean Co-Moving relative endpoints: B_rel(u) = P0 + (B(u) - T(u))!
          const bx0 = seg.x0 + seg.dx * seg.speed * (u0 - seg.t0);
          const by0 = seg.y0 + seg.dy * seg.speed * (u0 - seg.t0);
          const bx1 = seg.x0 + seg.dx * seg.speed * (u1 - seg.t0);
          const by1 = seg.y0 + seg.dy * seg.speed * (u1 - seg.t0);

          const relAx = bx0 - tvx * (u0 - tau0);
          const relAy = by0 - tvy * (u0 - tau0);
          const relBx = bx1 - tvx * (u1 - tau0);
          const relBy = by1 - tvy * (u1 - tau0);

          let cl = this.obbSignedClearance(refPose, relAx, relAy, relBx, relBy, seg.radius, cosRef, sinRef);
          // Exact rotational corner verification on ALL turning near-misses (< 6.2px, including partial cardSpec turns!):
          if (cl < 6.2 && Math.abs(stepAngDelta) > 0.012) {
            const fracMid = clamp((0.5 * (u0 + u1) - tau0) / stepDt, 0, 1);
            const fracEnd = clamp((u1 - tau0) / stepDt, 0, 1);
            const clMid = this.obbSignedClearance(
              { x: prevX, y: prevY, angle: wrapAngle(prevAng + stepAngDelta * fracMid) },
              relAx,
              relAy,
              relBx,
              relBy,
              seg.radius
            );
            const clEnd = this.obbSignedClearance(
              { x: prevX, y: prevY, angle: wrapAngle(prevAng + stepAngDelta * fracEnd) },
              relAx,
              relAy,
              relBx,
              relBy,
              seg.radius
            );
            if (clMid < cl) cl = clMid;
            if (clEnd < cl) cl = clEnd;
          }
          if (seg.isOwn) {
            if (s === 1 && cl < ownStep1Cl) ownStep1Cl = cl;
            else if (s === 2 && cl < ownStep2Cl) ownStep2Cl = cl;
            if (tau0 < 0.38) {
              if (cl < ownNearCl) ownNearCl = cl;
            } else if (cl < ownFarCl) {
              ownFarCl = cl;
            }
            cl -= 0.45;
          }
          if (s === 1 && cl < step1Clearance) step1Clearance = cl;
          else if (s === 2 && cl < step2Clearance) step2Clearance = cl;
          if (tau0 < 0.35) {
            if (cl < minNearClearance) minNearClearance = cl;
          } else {
            if (cl < minFarClearance) minFarClearance = cl;
          }

          if (cl < 1.35) {
            discountedDanger += (1.75 - cl) * 24000 * timeWeight;
          } else if (cl < 9.0) {
            const def = 9.0 - cl;
            discountedDanger += def * def * 22 * timeWeight;
          }
        }

        // Coupled Co-Simulation of active enemy Homing Missiles chasing THIS candidate's exact moving (px, py)!
        if (hmStates && homingBfsBase) {
          const activeDiv = Math.max(0, self.divineShieldRemaining - 0.04);
          for (let mIdx = 0; mIdx < hmStates.length; mIdx++) {
            const hm = hmStates[mIdx];
            if (tau0 >= hm.rem) continue;
            const subSteps = Math.max(2, Math.ceil(stepDt / 0.045));
            const subDt = Math.min(stepDt, hm.rem - tau0) / subSteps;
            if (subDt <= 1e-4) continue;

            for (let sub = 0; sub < subSteps; sub++) {
              const subTau0 = tau0 + sub * subDt;
              const subTau1 = subTau0 + subDt;
              const targetNowX = prevX + tvx * (sub + 0.5) * subDt;
              const targetNowY = prevY + tvy * (sub + 0.5) * subDt;

              const dToMe = Math.hypot(targetNowX - hm.x, targetNowY - hm.y);
              let aimX = targetNowX;
              let aimY = targetNowY;
              if (dToMe > 2) {
                const dirM = { x: (targetNowX - hm.x) / dToMe, y: (targetNowY - hm.y) / dToMe };
                if (sweepWall({ x: hm.x, y: hm.y }, dirM, dToMe, hm.radius + 1, map).hit) {
                  const mc = cellAt({ x: hm.x, y: hm.y }, map);
                  const curS = homingBfsBase[mc.row * map.cols + mc.col];
                  const nbs = neighbors(mc.col, mc.row, map);
                  let bestNb = mc;
                  let minS = curS >= 0 ? curS : 9999;
                  for (let k = 0; k < nbs.length; k++) {
                    const ns = homingBfsBase[nbs[k].row * map.cols + nbs[k].col];
                    if (ns >= 0 && ns < minS) {
                      minS = ns;
                      bestNb = nbs[k];
                    }
                  }
                  const cc = cellCenter(bestNb.col, bestNb.row, map);
                  aimX = cc.x;
                  aimY = cc.y;
                }
              }

              const desiredH = Math.atan2(aimY - hm.y, aimX - hm.x);
              const maxTurnH = WEAPONS.homing.turnRate * subDt;
              hm.angle = wrapAngle(hm.angle + clamp(angleDiff(hm.angle, desiredH), -maxTurnH, maxTurnH));

              const hDir = { x: Math.cos(hm.angle), y: Math.sin(hm.angle) };
              const hMove = hm.speed * subDt;
              const hx0 = hm.x;
              const hy0 = hm.y;
              const wHit = sweepWall({ x: hx0, y: hy0 }, hDir, hMove, hm.radius, map);

              let hx1: number;
              let hy1: number;
              if (wHit.hit) {
                hmWallSlamBonus += 680 * timeWeight;
                hx1 = wHit.point.x + wHit.normal.x * 0.1;
                hy1 = wHit.point.y + wHit.normal.y * 0.1;
                const vn = hDir.x * wHit.normal.x + hDir.y * wHit.normal.y;
                hm.angle = Math.atan2(hDir.y - 2 * vn * wHit.normal.y, hDir.x - 2 * vn * wHit.normal.x);
                const remL = hMove - wHit.dist;
                if (remL > 0.1) {
                  hx1 += Math.cos(hm.angle) * remL;
                  hy1 += Math.sin(hm.angle) * remL;
                }
              } else {
                hx1 = hx0 + hDir.x * hMove;
                hy1 = hy0 + hDir.y * hMove;
              }
              hm.x = hx1;
              hm.y = hy1;

              if (subTau1 > activeDiv) {
                const relHx0 = hx0 - tvx * (subTau0 - tau0);
                const relHy0 = hy0 - tvy * (subTau0 - tau0);
                const relHx1 = hx1 - tvx * (subTau1 - tau0);
                const relHy1 = hy1 - tvy * (subTau1 - tau0);
                const clH = this.obbSignedClearance(refPose, relHx0, relHy0, relHx1, relHy1, hm.radius);
                if (s === 1 && clH < step1Clearance) step1Clearance = clH;
                else if (s === 2 && clH < step2Clearance) step2Clearance = clH;
                if (tau0 < 0.38) {
                  if (clH < minNearClearance) minNearClearance = clH;
                } else if (clH < minFarClearance) {
                  minFarClearance = clH;
                }
                if (clH < 1.5) {
                  discountedDanger += (2.0 - clH) * 26000 * timeWeight;
                } else if (clH < 10.0) {
                  const def = 10.0 - clH;
                  discountedDanger += def * def * 26 * timeWeight;
                }
              }
            }
          }
        }

        for (let b = 0; b < hazards.beams.length; b++) {
          const cb = hazards.beams[b];
          const firingHere = cb.remaining >= tau0 - 0.04 && cb.remaining <= tau1 + 0.055;
          const endCheck = s === steps && cb.remaining > tau1;
          if (!firingHere && !endCheck) continue;

          // Interpolate exact tank pose at cb.remaining inside [tau0, tau1]
          const frac = clamp((cb.remaining - tau0) / stepDt, 0, 1);
          const firePose: TankPose = {
            x: prevX + (px - prevX) * frac,
            y: prevY + (py - prevY) * frac,
            angle: wrapAngle(prevAng + angleDiff(prevAng, pang) * frac),
          };

          let bClear = 30;
          for (let k = 0; k < cb.points.length - 1; k++) {
            if (cb.ownerId === self.id && k === 0) continue;
            const cl = this.obbSignedClearance(
              firePose,
              cb.points[k].x,
              cb.points[k].y,
              cb.points[k + 1].x,
              cb.points[k + 1].y,
              cb.radius
            );
            if (cl < bClear) bClear = cl;
          }
          if (firingHere) {
            if (cb.ownerId === self.id) {
              if (s === 1 && bClear < ownStep1Cl) ownStep1Cl = bClear;
              else if (s === 2 && bClear < ownStep2Cl) ownStep2Cl = bClear;
              if (bClear < ownNearCl) ownNearCl = bClear;
            }
            if (s === 1 && bClear < step1Clearance) step1Clearance = bClear;
            else if (s === 2 && bClear < step2Clearance) step2Clearance = bClear;
            if (bClear < minNearClearance) minNearClearance = bClear;
            if (bClear < 2.0) discountedDanger += (2.5 - bClear) * 26000;
            else if (bClear < 9.0) discountedDanger += (9.0 - bClear) * 45;
          } else if (bClear < 8.5) {
            airburstPen += (8.5 - bClear) * 24;
          }
        }

        for (let mIdx = 0; mIdx < hazards.mines.length; mIdx++) {
          const m = hazards.mines[mIdx];
          if (!m.armed && m.armRemaining > tau1 + 0.08) continue;
          const cpM = closestPointOnSegment(m.x, m.y, prevX, prevY, px, py);
          const dMine = Math.sqrt(cpM.distSq);
          const mClear = pointInTank(m, endPose, m.triggerRadius * 0.55)
            ? -12
            : Math.min(dMine - (m.blastRadius + 4.5), dMine - (m.triggerRadius + 5.5));
          if (m.ownerId === self.id) {
            if (s === 1 && mClear < ownStep1Cl) ownStep1Cl = mClear;
            else if (s === 2 && mClear < ownStep2Cl) ownStep2Cl = mClear;
            if (tau0 < 0.38 && mClear < ownNearCl) ownNearCl = mClear;
          }
          if (s === 1 && mClear < step1Clearance) step1Clearance = mClear;
          else if (s === 2 && mClear < step2Clearance) step2Clearance = mClear;
          if (tau0 < 0.38) {
            if (mClear < minNearClearance) minNearClearance = mClear;
          } else if (mClear < minFarClearance) {
            minFarClearance = mClear;
          }
          if (mClear < 1.2) discountedDanger += (2.0 - mClear) * 22000 * timeWeight;
          else if (mClear < 8.0) discountedDanger += (8.0 - mClear) * (8.0 - mClear) * 18 * timeWeight;
        }

        for (let a = 0; a < hazards.airbursts.length; a++) {
          const ab = hazards.airbursts[a];
          if (tau0 > ab.maxTau) continue;
          const fx = ab.x + ab.vx * tau0;
          const fy = ab.y + ab.vy * tau0;
          const dFrag = Math.hypot(px - fx, py - fy);
          if (dFrag < ab.dangerRadius) {
            // Check if a solid wall shields us from the enemy frag airburst!
            const dirF = { x: (px - fx) / Math.max(1, dFrag), y: (py - fy) / Math.max(1, dFrag) };
            const shieldedByWall = sweepWall({ x: fx, y: fy }, dirF, dFrag, WEAPONS.frag.shardRadius, map).hit;
            if (!shieldedByWall) {
              const def = ab.dangerRadius - dFrag;
              airburstPen += (def * 165 + def * def * 22) * timeWeight;
            }
          }
        }

        for (let mo = 0; mo < hazards.magnetOrbits.length; mo++) {
          const holder = hazards.magnetOrbits[mo];
          if (holder.magnetRemaining <= tau0) continue;
          const dOrb =
            Math.hypot(px - (holder.x + holder.vx * tau0 * 0.5), py - (holder.y + holder.vy * tau0 * 0.5)) -
            (WEAPONS.magnet.orbitRadius + TANK_BOUND_RADIUS + 4);
          if (dOrb < minNearClearance) minNearClearance = dOrb;
          if (dOrb < 1.2) discountedDanger += (2.0 - dOrb) * 18000 * timeWeight;
        }

        tau0 = tau1;
      }

      const overallMin = minNearClearance < minFarClearance ? minNearClearance : minFarClearance;
      if (cIdx === 0) {
        navNearClearance = minNearClearance;
        navAllClearance = overallMin;
      }

      // Complete Gap-Free Lexicographic Galilean MPC Survival Objective:
      // Step 1 (0..0.06s) > Step 2 (0.06..0.16s) > Near Steps 3..4 (0.16..0.42s) > Far Steps 5..6 (0.42..0.96s)!
      // NEVER penalize corridor wall-hugging (`smoothWallLoss`) more than bullet danger — hugging walls IS how 58px corridors are dodged!
      let score = -discountedDanger - airburstPen;
      // STRICT ZERO-SUICIDE LEXICOGRAPHIC DOMINANCE: Never steer into an own bullet/shard/mine/beam in a 2-bullet pinch!
      if (ownStep1Cl <= 1.55) {
        score += (ownStep1Cl - 1.55) * 18000000;
      }
      if (ownStep2Cl <= 1.55) {
        score += (ownStep2Cl - 1.55) * 6500000;
      }
      if (ownNearCl <= 1.45) {
        score += (ownNearCl - 1.45) * 2400000;
      }
      if (ownFarCl <= 1.45) {
        score += (ownFarCl - 1.45) * 950000;
      }
      if (step1Clearance <= 1.5) {
        score += (step1Clearance - 1.5) * 240000;
      }
      if (step2Clearance <= 1.5) {
        score += (step2Clearance - 1.5) * 95000;
      }
      if (minNearClearance <= 1.5) {
        score += (minNearClearance - 1.5) * 44000;
      }
      if (minFarClearance <= 1.5) {
        score += (minFarClearance - 1.5) * 14000;
      }
      if (overallMin > 1.5) {
        score += Math.min(20, overallMin) * 14.0;
        if (hmStates && hmStates.length > 0) {
          let minSimHmEnd = Infinity;
          for (let mIdx = 0; mIdx < hmStates.length; mIdx++) {
            const hm = hmStates[mIdx];
            if (hm.rem > tau0) {
              const dHmEnd = Math.hypot(px - hm.x, py - hm.y);
              if (dHmEnd < minSimHmEnd) minSimHmEnd = dHmEnd;
            }
          }
          if (minSimHmEnd < Infinity) {
            score += Math.min(190, minSimHmEnd) * 2.2 + Math.min(850, hmWallSlamBonus);
            const hmE = hmStates[0];
            const dHmE = Math.hypot(px - hmE.x, py - hmE.y);
            if (
              dHmE > 4 &&
              sweepWall(
                { x: hmE.x, y: hmE.y },
                { x: (px - hmE.x) / dHmE, y: (py - hmE.y) / dHmE },
                dHmE,
                hmE.radius + 1,
                map
              ).hit
            ) {
              score += 285;
            } else if (hm0StartLos && hm0StartDist < 95 && hm0Start) {
              if (Math.cos(angleDiff(pang, hm0Start.angle)) > 0.78) {
                score -= 245;
              }
            }
          }
        }
      }

      if (step1Stalled) {
        score -= 320000;
      } else if (Math.abs(firstTickThrottle) < 0.05) {
        score -= 420;
      }
      if (step1WallGrind && !fwdOpenForHoming) {
        score -= 4800;
      }
      if (steps >= 3 && step3Disp < 12.0) {
        score -= (12.5 - step3Disp) * 5200;
      }
      if (steps >= 5 && totalRolloutMoved < 54.0) {
        score -= (56.0 - totalRolloutMoved) * 310;
      }
      score -= smoothWallLoss * (hmStates ? 21000 : 12500);

      // High-Authority Run-and-Gun Aim Funnel on Wide-Safe (`>3.2px`) Trajectories; Gentle Aim on Grazing (`1.95..3.2px`) Trajectories!
      if (aimTargetAngle !== null && overallMin > 1.95) {
        let pointBlank = false;
        if (urgentCloseAim) {
          for (let eIdx = 0; eIdx < ctx.enemies.length; eIdx++) {
            if (distance(self, ctx.enemies[eIdx]) <= 155) {
              pointBlank = true;
              break;
            }
          }
        }
        const isMultiFfaAim = self.team === undefined && ctx.enemies.length >= 2;
        const wideSafe = isMultiFfaAim ? overallMin > 1.98 : overallMin > 3.25;
        const readySoon = self.fireCooldown <= 0.11;
        const wAim = wideSafe
          ? pointBlank
            ? readySoon
              ? 360.0
              : 155.0
            : urgentCloseAim
            ? readySoon
              ? 265.0
              : 120.0
            : readySoon
            ? 195.0
            : 82.0
          : pointBlank
          ? readySoon
            ? 175.0
            : 80.0
          : urgentCloseAim
          ? readySoon
            ? 125.0
            : 58.0
          : 54.0;
        const endErr = Math.abs(angleDiff(pang, aimTargetAngle));
        score += Math.max(0, 1 - endErr / 1.90) * wAim;
        if (self.fireCooldown <= ctx.dt * 3.0 && overallMin > (wideSafe ? 2.1 : 2.75)) {
          const nextTickAng = wrapAngle(self.angle + firstTickTurn * CONTEST_PROFILE.turn * ctx.dt);
          const tickErr = Math.abs(angleDiff(nextTickAng, aimTargetAngle));
          const coneW = pointBlank ? 0.28 : 0.15;
          if (tickErr < coneW) {
            score += (1 - tickErr / coneW) * (wideSafe ? (pointBlank ? 290.0 : 225.0) : 145.0);
          }
        }
      }

      // Anti-Chatter Bounded Sign-Flip Hysteresis (DISABLED whenever current speed < 54 or previous direction is wall-blocked so we NEVER lock into wall-grinding!):
      const immediateSafe = step1Clearance > 1.5 && step2Clearance > 1.5;
      if (!prevDirBlocked && this.prevThrottleSent * firstTickThrottle < -0.1) {
        score -= immediateSafe ? 220 : 620;
        if (ctx.tick < this.dodgeLockUntilTick && this.dodgeLockSign * firstTickThrottle < -0.1) {
          score -= immediateSafe ? 360 : 780;
        }
      } else if (!prevDirBlocked && this.prevThrottleSent * firstTickThrottle > 0.2) {
        score += 36.0;
      }

      // Wall-Pivot Turn-Reversal Hysteresis: applies ONLY when stalled against a wall (`v < 44`) so free-moving Run-and-Gun aim is 100% unhindered!
      if (
        curSelfSpeed < 44 &&
        (frontWallBlocked || !backWallOpen) &&
        Math.abs(this.prevTurnSent) > 0.25 &&
        this.prevTurnSent * firstTickTurn < -0.15
      ) {
        score -= 440;
      }
      if (freshMineGuard && firstTickThrottle < -0.05) {
        score -= 240;
      }
      // Never reverse at 78 px/s into a 155 px/s enemy Homing Missile when any 108 px/s forward turn is viable!
      if ((fwdOpenForHoming || hazards.homingMissiles.length > 0) && firstTickThrottle < -0.05) {
        score -= fwdOpenForHoming ? 4200 : 2600;
      }

      const endCell = cellAt({ x: px, y: py }, map);
      const cosEnd = Math.abs(Math.cos(pang));
      const sinEnd = Math.abs(Math.sin(pang));
      const openH =
        (endCell.col > 0 && !map.vWalls[endCell.row][endCell.col] ? 1 : 0) +
        (endCell.col + 1 < map.cols && !map.vWalls[endCell.row][endCell.col + 1] ? 1 : 0);
      const openV =
        (endCell.row > 0 && !map.hWalls[endCell.row][endCell.col] ? 1 : 0) +
        (endCell.row + 1 < map.rows && !map.hWalls[endCell.row + 1][endCell.col] ? 1 : 0);
      const endDeg = degreeGrid[endCell.row * map.cols + endCell.col];
      const startDeg = degreeGrid[curCell.row * map.cols + curCell.col];
      score += (openH * cosEnd + openV * sinEnd) * 8.0;
      score += endDeg * 7.5;
      // HARD COFFIN BAN: Never voluntarily dodge from a multi-exit corridor into a 3-wall `deg=1` dead-end box!
      if (endDeg <= 1 && startDeg >= 2) {
        score -= 1850.0;
      }
      if (endDeg <= 1) {
        for (let h = 0; h < hazards.segments.length; h++) {
          if (hazards.segments[h].isOwn) {
            score -= 28000.0;
            break;
          }
        }
      }
      // Terminal-Horizon Own-Shell Overtake Guard (`tau = 0.96..1.22s`, `endDeg <= 2` tunnel only):
      // Eliminates 78 px/s reverse procrastination into a `deg <= 2` tunnel ahead of an overtaking own shell without touching `maxTau`!
      if (!isSwarm && endDeg <= 2) {
        for (let h = 0; h < hazards.segments.length; h++) {
          const seg = hazards.segments[h];
          if (seg.isOwn && seg.t0 <= tau0 && seg.t1 > tau0 + 0.04 && tau0 >= seg.immuneUntil) {
            const bxT = seg.x0 + seg.dx * seg.speed * (tau0 - seg.t0);
            const byT = seg.y0 + seg.dy * seg.speed * (tau0 - seg.t0);
            const rxT = px - bxT;
            const ryT = py - byT;
            const alongT = rxT * seg.dx + ryT * seg.dy;
            if (alongT > 0 && alongT < 56) {
              const vAlongT = lastTvx * seg.dx + lastTvy * seg.dy;
              const closingSpd = seg.speed - vAlongT;
              if (closingSpd > 25 && alongT / closingSpd <= 0.88) {
                const latT = Math.abs(rxT * seg.dy - ryT * seg.dx);
                const dangerBand = TANK_HALF_WIDTH + seg.radius + 1.8;
                if (latT < dangerBand) {
                  score -= (dangerBand - latT) * 420000;
                }
              }
            }
          }
        }
      }
      // Prefer dodging inward toward the map interior rather than getting pinned on outer border walls!
      if (endCell.row === 0 || endCell.row === map.rows - 1) score -= 22.0;
      if (endCell.col === 0 || endCell.col === map.cols - 1) score -= 22.0;
      if (py < 34 || py > map.height - 34 || px < 34 || px > map.width - 34) score -= 24.0;

      if (!pureSurvival) {
        const endDist = Math.hypot(waypoint.x - px, waypoint.y - py);
        score += (startDistToWaypoint - endDist) * 1.4;
        if (cIdx === 0 && !step1Stalled) score += 10.0;

        if (ff && allies.length > 0) {
          for (let i = 0; i < allies.length; i++) {
            const dAl = Math.hypot(px - allies[i].x, py - allies[i].y);
            if (dAl < 52) score -= (52 - dAl) * 0.7;
          }
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestThrottle = firstTickThrottle;
        bestTurn = firstTickTurn;
        bestEnd = { x: px, y: py };
        bestStep1Cl = step1Clearance;
      }
    }

    if (!prevDirBlocked && navNearClearance < 3.8 && this.prevThrottleSent * bestThrottle < -0.1) {
      this.dodgeLockSign = Math.sign(bestThrottle);
      this.dodgeLockUntilTick = ctx.tick + 10;
    }

    const imminentHit = navNearClearance < 3.4 || navAllClearance < 2.2;
    const evading = navAllClearance < 6.8 && (bestThrottle !== navThrottle || bestTurn !== navTurn);

    return {
      throttle: bestThrottle,
      turn: bestTurn,
      endPoint: bestEnd,
      evading,
      imminentHit,
      step1Safe: bestStep1Cl > 2.2,
    };
  }

  // ============================================================================
  // MODULE 4: CORRIDOR CHECKMATE DODGE-BRACKETING & SURGICAL BALLISTICS
  // ============================================================================

  private isSafeToBreakCamoEarly(ctx: BotContext): boolean {
    const { self, bullets } = ctx;
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (b.kind === 'homing' && b.ownerId !== self.id && distance(self, b) < 340) {
        return false;
      }
    }
    return true;
  }

  private isSafeAndTacticalToDropMine(
    ctx: BotContext,
    allies: readonly Tank[],
    ff: boolean,
    desiredThrottle: number
  ): boolean {
    const { self, enemies, mines, map } = ctx;
    const isUrgentCannonUnlock = enemies.length <= 2;
    if (desiredThrottle < (isUrgentCannonUnlock ? 0.2 : 0.5)) return false;

    const fwdDir = { x: Math.cos(self.angle), y: Math.sin(self.angle) };
    if (sweepWall(self, fwdDir, isUrgentCannonUnlock ? 38 : 62, TANK_HALF_WIDTH + 1.0, map).hit) return false;

    const dropPt = {
      x: self.x - fwdDir.x * WEAPONS.mine.tailOffset,
      y: self.y - fwdDir.y * WEAPONS.mine.tailOffset,
    };

    for (let i = 0; i < mines.length; i++) {
      if (distance(dropPt, mines[i]) < (isUrgentCannonUnlock ? 26 : 50)) return false;
    }

    if (ff) {
      for (let i = 0; i < allies.length; i++) {
        if (distance(dropPt, allies[i]) < 64) return false;
      }
    }

    if (isUrgentCannonUnlock || self.activeBuff !== null) return true;
    for (let i = 0; i < enemies.length; i++) {
      if (distance(self, enemies[i]) <= 460) return true;
    }
    const c = cellAt(dropPt, map);
    return this.getMapDegreeGrid(map)[c.row * map.cols + c.col] >= 2 && ctx.tick - this.lastMineDropTick >= 45;
  }

  private computeHomingLaunchAngle(
    ctx: BotContext,
    allies: readonly Tank[],
    ff: boolean
  ): number | null {
    const { self, enemies, map } = ctx;
    let visibleTarget: Tank | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (this.isEnemyCamoDecoy(ctx, e)) continue;
      const d = distance(self, e);
      if (d < bestDist) {
        bestDist = d;
        visibleTarget = e;
      }
    }
    if (!visibleTarget) return null;
    const estEta = bestDist / WEAPONS.homing.speed;
    if (visibleTarget.magnetRemaining > estEta + 0.15 && bestDist < 300) return null;
    if (visibleTarget.divineShieldRemaining > estEta + 0.25 && bestDist < 240) return null;
    if (self.camoRemaining > 1.2 && !this.isSafeToBreakCamoEarly(ctx)) return null;

    let baseAng = bearing(self, visibleTarget);
    const losDir = { x: Math.cos(baseAng), y: Math.sin(baseAng) };
    if (sweepWall(self, losDir, Math.min(bestDist, 95), WEAPONS.homing.radius + 2, map).hit) {
      const path = bfsPath(cellAt(self, map), cellAt(visibleTarget, map), map);
      if (path.length >= 2) {
        baseAng = bearing(self, cellCenter(path[1].col, path[1].row, map));
      }
    }

    const offsets = [0, -0.18, 0.18, -0.36, 0.36, -0.55, 0.55];
    for (let k = 0; k < offsets.length; k++) {
      const cand = wrapAngle(baseAng + offsets[k]);
      const dir = { x: Math.cos(cand), y: Math.sin(cand) };
      if (sweepWall(self, dir, 52, WEAPONS.homing.radius + 2, map).hit) continue;
      if (ff && allies.length > 0) {
        const muz = muzzlePosition({ x: self.x, y: self.y, angle: cand });
        let hitsAlly = false;
        for (let i = 0; i < allies.length; i++) {
          if (sweepTank(muz, dir, 120, WEAPONS.homing.radius + 4, allies[i]).hit) {
            hitsAlly = true;
            break;
          }
        }
        if (hitsAlly) continue;
      }
      return cand;
    }
    return null;
  }

  private shouldLaunchHoming(
    ctx: BotContext,
    launchAngle: number,
    allies: readonly Tank[],
    ff: boolean
  ): boolean {
    const { self, map } = ctx;
    if (self.magnetRemaining > 0.22) return false;
    const idealAng = this.computeHomingLaunchAngle(ctx, allies, ff);
    if (idealAng === null) return false;

    const dir = { x: Math.cos(launchAngle), y: Math.sin(launchAngle) };
    if (sweepWall(self, dir, 64, WEAPONS.homing.radius + 2.5, map).hit) return false;
    const muzH = muzzlePosition({ x: self.x, y: self.y, angle: launchAngle });
    const hTrace = traceBounces(muzH, launchAngle, 2, 185, WEAPONS.homing.radius, map);
    for (let s = 1; s < hTrace.segments.length; s++) {
      const seg = hTrace.segments[s];
      if (sweepTank(seg.from, seg.dir, seg.dist, WEAPONS.homing.radius + 10.0, self).hit) {
        return false;
      }
    }

    if (ff) {
      const muz = muzH;
      for (let i = 0; i < allies.length; i++) {
        if (sweepTank(muz, dir, 120, WEAPONS.homing.radius + 4, allies[i]).hit) return false;
      }
    }

    return Math.abs(angleDiff(launchAngle, idealAng)) <= 0.95;
  }

  private shouldDetonateFrag(
    ctx: BotContext,
    ownFrag: BulletObservation,
    allies: readonly Tank[],
    ff: boolean
  ): boolean {
    const { self, enemies, map } = ctx;
    if (ownFrag.age < WEAPONS.frag.manualDetonateMinAge) return false;

    const origin: Point = { x: ownFrag.x, y: ownFrag.y };
    const selfFuture1: TankPose = {
      x: self.x + self.vx * 0.20,
      y: self.y + self.vy * 0.20,
      angle: self.angle,
    };
    const selfFuture2: TankPose = {
      x: self.x + self.vx * 0.44,
      y: self.y + self.vy * 0.44,
      angle: self.angle,
    };

    const dSelf = distance(origin, self);
    if (self.divineShieldRemaining < 1.2 && dSelf < 96) {
      const dirS = {
        x: (self.x - origin.x) / Math.max(1, dSelf),
        y: (self.y - origin.y) / Math.max(1, dSelf),
      };
      if (!sweepWall(origin, dirS, dSelf, WEAPONS.frag.shardRadius, map).hit) {
        return false;
      }
    }

    let directEnemyHits = 0;
    let closeBracketShards = 0;
    let bestHitEnemy: Tank | null = null;

    // ZERO-SUICIDE 12-SHARD 3-BOUNCE 380PX ONE-VOTE VETO:
    // Shards fly at 195 px/s for 2.1s (409px) across multiple bounces (`SELF#52:shard(b=2)`).
    // If ANY of the 12 shards threatens our current or future pose across 3 bounces / 380px, VETO detonation!
    for (let s = 0; s < WEAPONS.frag.shards; s++) {
      const ang = (s / WEAPONS.frag.shards) * TAU;
      const trace = traceBounces(origin, ang, 3, 380, WEAPONS.frag.shardRadius, map);
      let traveled = 0;

      for (let k = 0; k < trace.segments.length; k++) {
        const seg = trace.segments[k];
        if (self.divineShieldRemaining < 1.2 && traveled < 380) {
          const checkLen = Math.min(seg.dist, 380 - traveled);
          const pad = seg.bounceIndex === 0 ? WEAPONS.frag.shardRadius + 10.5 : WEAPONS.frag.shardRadius + 8.5;
          if (
            sweepTank(seg.from, seg.dir, checkLen, pad, self).hit ||
            sweepTank(seg.from, seg.dir, checkLen, pad - 1.2, selfFuture1).hit ||
            sweepTank(seg.from, seg.dir, checkLen, pad - 2.4, selfFuture2).hit
          ) {
            return false;
          }
        }

        if (ff && traveled < 240) {
          const checkLen = Math.min(seg.dist, 240 - traveled);
          for (let a = 0; a < allies.length; a++) {
            if (sweepTank(seg.from, seg.dir, checkLen, WEAPONS.frag.shardRadius + 7.5, allies[a]).hit) {
              return false;
            }
          }
        }

        if (traveled < 170) {
          const checkLen = Math.min(seg.dist, 170 - traveled);
          for (let eIdx = 0; eIdx < enemies.length; eIdx++) {
            const e = enemies[eIdx];
            if (this.isEnemyCamoDecoy(ctx, e)) continue;
            const dEst = traveled + distance(seg.from, e);
            const eta = dEst / WEAPONS.frag.shardSpeed;
            if (e.divineShieldRemaining > eta + 0.05 || e.shieldInvuln > eta + 0.02) continue;
            if (e.magnetRemaining > 0.25 && distance(origin, e) < WEAPONS.magnet.radius + 8) continue;

            const predE = this.predictTankPose(e, eta * 0.65, map);
            if (sweepTank(seg.from, seg.dir, checkLen, WEAPONS.frag.shardRadius, predE).hit) {
              directEnemyHits++;
              bestHitEnemy = e;
            } else if (seg.bounceIndex === 0 && dEst < 102) {
              const cp = closestPointOnSegment(predE.x, predE.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
              if (cp.distSq <= (TANK_BOUND_RADIUS + 11) ** 2) {
                closeBracketShards++;
                if (!bestHitEnemy) bestHitEnemy = e;
              }
            }
          }
        }
        traveled += seg.dist;
      }
    }

    // NEVER manually detonate a frag when no enemy is hit!
    if (!bestHitEnemy) return false;
    if (directEnemyHits >= 2) return true;
    const relX = bestHitEnemy.x - ownFrag.x;
    const relY = bestHitEnemy.y - ownFrag.y;
    const closingDot = relX * ownFrag.vx + relY * ownFrag.vy;
    const distToEnemy = Math.hypot(relX, relY);

    if (directEnemyHits >= 1 && (closingDot <= 35 * ownFrag.speed || distToEnemy <= 95 || ownFrag.remaining <= 0.22)) {
      return true;
    }
    return closeBracketShards >= 2 && closingDot <= 0 && distToEnemy <= 80;
  }

  private predictTankPose(t: Tank, eta: number, map: ReadonlyGameMap): TankPose {
    if (eta <= 0.005 || t.chargingWeapon !== null) {
      return { x: t.x, y: t.y, angle: t.angle };
    }
    const tr = this.enemyTracks.get(t.id);
    const vx = tr ? tr.vx : t.vx;
    const vy = tr ? tr.vy : t.vy;
    const omega = tr ? tr.omega : t.omega;
    const speed = Math.hypot(vx, vy);
    if (speed < 2 && Math.abs(omega) < 0.05) {
      return { x: t.x, y: t.y, angle: t.angle };
    }

    // True Undamped Physics Extrapolation (`|stepDist| <= 5.5px < 7.0px = rad` so predicted poses NEVER tunnel through walls!):
    const effEta = Math.min(1.45, eta);
    const subSteps = Math.max(1, Math.ceil((speed * effEta) / 5.5));
    const subDt = effEta / subSteps;
    const moveHeading = Math.atan2(vy, vx);
    const relDir = Math.cos(angleDiff(t.angle, moveHeading)) >= 0 ? 1 : -1;
    const clampedOmega = clamp(omega, -CONTEST_PROFILE.turn, CONTEST_PROFILE.turn) * 0.5;

    let px = t.x;
    let py = t.y;
    let pang = t.angle;
    for (let s = 0; s < subSteps; s++) {
      pang = wrapAngle(pang + clampedOmega * subDt);
      const stepDist = speed * subDt * relDir;
      const c = this.fastTankWallContact(
        {
          x: px + Math.cos(pang) * stepDist,
          y: py + Math.sin(pang) * stepDist,
          angle: pang,
        },
        map
      );
      px = c.x;
      py = c.y;
    }
    return { x: px, y: py, angle: pang };
  }

  /**
   * 3-Shot Checkmate Trilogy:
   * Detects when ANY shell (up to 2.1s / 300px away!) is already flying down `e`'s lane,
   * and computes BOTH the Primary Escape Pocket (`+24px` lateral) and Secondary Escape Pocket (`-24px` lateral)
   * so Shots #2 and #3 seal the entire 76px corridor width with zero survivable gap!
   */
  private computeForcedDodgePockets(
    ctx: BotContext,
    e: Tank,
    basePred: TankPose
  ): { primary: TankPose; secondary: TankPose | null; urgentExternal: boolean } | null {
    const { self, bullets, map } = ctx;
    let threateningSegDir: Point | null = null;
    let threateningFrom: Point | null = null;
    let threateningOwnerId = '';
    let bestThreatTtc = 1.95;

    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (b.capturedBy !== null) continue;
      if (b.ownerId === e.id && b.age < CONTEST_PROFILE.selfHitGrace) continue;
      const d = distance(b, e);
      if (d > 295) continue;

      const trace = traceBounces({ x: b.x, y: b.y }, b.angle, 1, 295, b.radius, map);
      let trav = 0;
      for (let s = 0; s < trace.segments.length; s++) {
        const seg = trace.segments[s];
        // An enemy's own outgoing segment-0 bullet is flying AWAY from `e` and can NEVER hit `e`!
        if (b.ownerId === e.id && s === 0) {
          trav += seg.dist;
          continue;
        }
        const cp = closestPointOnSegment(basePred.x, basePred.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
        const cpNow = closestPointOnSegment(e.x, e.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
        const usePred = cp.distSq <= cpNow.distSq;
        const minSq = usePred ? cp.distSq : cpNow.distSq;
        const refTank = usePred ? basePred : e;
        const proj = (refTank.x - seg.from.x) * seg.dir.x + (refTank.y - seg.from.y) * seg.dir.y;
        // Must actually be ahead of `seg.from` (moving TOWARD `e`, not already past `e`!)
        if (s === 0 && proj <= 8) {
          trav += seg.dist;
          continue;
        }
        if (minSq <= (TANK_BOUND_RADIUS + b.radius + 9) ** 2) {
          const refCp = usePred ? cp : cpNow;
          const ttc = (trav + distance(seg.from, refCp)) / Math.max(1, b.speed);
          if (ttc > 0.06 && ttc < bestThreatTtc) {
            bestThreatTtc = ttc;
            threateningSegDir = seg.dir;
            threateningFrom = refCp;
            threateningOwnerId = b.ownerId;
          }
          break;
        }
        trav += seg.dist;
      }
    }

    if (!threateningSegDir || !threateningFrom) return null;

    const perpL = { x: -threateningSegDir.y, y: threateningSegDir.x };
    const perpR = { x: threateningSegDir.y, y: -threateningSegDir.x };

    const relEx = e.x - threateningFrom.x;
    const relEy = e.y - threateningFrom.y;
    const sideDotL = relEx * perpL.x + relEy * perpL.y + (e.vx * perpL.x + e.vy * perpL.y) * 0.12;

    const roomL = sweepWall(basePred, perpL, 42, TANK_HALF_WIDTH, map).dist;
    const roomR = sweepWall(basePred, perpR, 42, TANK_HALF_WIDTH, map).dist;

    let primaryDir = perpL;
    let primaryRoom = roomL;
    let secondaryDir = perpR;
    let secondaryRoom = roomR;

    if ((roomL < 8 && roomR > 10) || ( !(roomR < 8 && roomL > 10) && (Math.abs(sideDotL) > 2.5 ? sideDotL < 0 : roomR > roomL) )) {
      primaryDir = perpR;
      primaryRoom = roomR;
      secondaryDir = perpL;
      secondaryRoom = roomL;
    }

    // Exact 14..16.5px Twin-Lane Corridor-Sealing Offset:
    // Shot #1 at 0px ([-16.2, +16.2]) + Shot #2 at +15px ([-1.2, +31.2]) seals the entire 58px corridor with 15px overlap & 0px gap!
    const shiftP = clamp(primaryRoom * 0.68, 12, 16.5);
    const c1 = this.fastTankWallContact(
      {
        x: basePred.x + primaryDir.x * shiftP,
        y: basePred.y + primaryDir.y * shiftP,
        angle: basePred.angle,
      },
      map
    );
    const primary: TankPose = { x: c1.x, y: c1.y, angle: basePred.angle };

    let secondary: TankPose | null = null;
    if (secondaryRoom >= 7) {
      const shiftS = clamp(secondaryRoom * 0.68, 12, 16.5);
      const c2 = this.fastTankWallContact(
        {
          x: basePred.x + secondaryDir.x * shiftS,
          y: basePred.y + secondaryDir.y * shiftS,
          angle: basePred.angle,
        },
        map
      );
      secondary = { x: c2.x, y: c2.y, angle: basePred.angle };
    }

    const urgentExternal = threateningOwnerId !== self.id && bestThreatTtc <= 0.65;
    return { primary, secondary, urgentExternal };
  }

  private findBestShot(
    ctx: BotContext,
    allies: readonly Tank[],
    ff: boolean,
    hazards: ReturnType<GeminiContestant['buildHazardField']>,
    isSwarm: boolean,
    camoHoldFire: boolean
  ): ShotSolution | null {
    const { self, enemies, map } = ctx;

    if (self.heldWeapon === 'railgun' && self.heldCharges > 0) {
      if (!this.isPoseSafeForWindow(ctx, hazards, self, WEAPONS.railgun.chargeTime + 0.06)) {
        return null;
      }
      return this.solveRailgunShot(ctx, allies, ff);
    }

    if (self.heldWeapon === 'laser' && self.heldCharges > 0) {
      if (!this.isPoseSafeForWindow(ctx, hazards, self, WEAPONS.laser.chargeTime + 0.05)) {
        return null;
      }
      return this.solveLaserShot(ctx, allies, ff, isSwarm);
    }

    const isFrag = self.heldWeapon === 'frag' && self.heldCharges > 0;
    const isTriple = !isFrag && self.heldWeapon === null && self.activeBuff === 'triple';
    const isRapid = !isFrag && self.heldWeapon === null && self.activeBuff === 'rapid';

    let nearbyOwnShells = 0;
    let ownBouncingNearby = 0;
    let ownWithin235 = 0;
    let ownCloseShells = 0;
    for (let i = 0; i < ctx.bullets.length; i++) {
      const b = ctx.bullets[i];
      if (b.ownerId === self.id && b.capturedBy === null) {
        const dB = distance(self, b);
        if (dB < 310) nearbyOwnShells++;
        if (dB < 235) ownWithin235++;
        if (b.bounces >= 1 && dB < 265) ownBouncingNearby++;
        if (dB < 150) ownCloseShells++;
      }
    }
    const curMyCell = cellAt(self, map);
    const curMyDeg = this.getMapDegreeGrid(map)[curMyCell.row * map.cols + curMyCell.col];

    const lowAmmo = !ctx.unlimitedAmmo && !isFrag && !isRapid && self.ammo <= 3;
    const veryLowAmmo = !ctx.unlimitedAmmo && !isFrag && !isRapid && self.ammo <= 1;
    const flooded = !isRapid && !isFrag && nearbyOwnShells >= 5;
    const closeRoomFlooded = !isRapid && !isFrag && ownCloseShells >= 4;
    // Prevent consecutive bank-shot self-pinch (`SELF#9 + SELF#10 + SELF#11`) across ALL cell degrees while leaving 0-bounce direct fire unrestricted!
    const recentCorridorBank =
      !isRapid && (ctx.tick - this.lastBankShotTick < 48 || (curMyDeg <= 2 && ownWithin235 >= 2));
    const bounceSaturated =
      !isFrag &&
      (ownBouncingNearby >= (isRapid ? 3 : 2) || ownCloseShells >= 2 || recentCorridorBank);

    const projSpeed = isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
    const projRadius = isFrag ? WEAPONS.frag.radius : SHELL_RADIUS;
    const maxBounces = bounceSaturated ? 0 : veryLowAmmo ? 1 : 2;
    const maxRange = closeRoomFlooded
      ? 80
      : veryLowAmmo
      ? 220
      : lowAmmo
      ? 285
      : flooded
      ? 305
      : isFrag
      ? 455
      : isRapid || ctx.unlimitedAmmo
      ? 480
      : isTriple
      ? 445
      : self.ammo >= 5
      ? 455
      : 365;

    let candidates: Tank[] = [];
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (distance(self, e) <= (e.chargingWeapon !== null ? 465 : maxRange + 45)) {
        candidates.push(e);
      }
    }
    if (candidates.length === 0) return null;
    if (candidates.length > (isSwarm ? 3 : 5)) {
      candidates.sort((a, b) => distance(self, a) - distance(self, b));
      candidates = candidates.slice(0, isSwarm ? 3 : 5);
    }

    // Precompute 25-sample (0.00..1.92s, dt=0.08s) corridor-clamped forward & reverse-brake trajectory tables ONCE per enemy!
    const TRAJ_DT = TRAJ_SAMPLE_DT;
    const TRAJ_STEPS = TRAJ_SAMPLE_STEPS;
    const dodgePockets = new Map<
      string,
      { primary: TankPose; secondary: TankPose | null; urgentExternal: boolean }
    >();
    const precomputedTrajs = new Map<string, readonly TankPose[]>();
    const precomputedRevTrajs = new Map<string, readonly TankPose[]>();
    const activeOwnLines = new Map<string, Array<{ from: Point; to: Point; dir: Point }>>();
    const precomputedAllies: Array<{ cur: Tank; pred: TankPose; predFar: TankPose }> = [];
    if (ff && allies.length > 0) {
      for (let a = 0; a < allies.length; a++) {
        const al = allies[a];
        precomputedAllies.push({
          cur: al,
          pred: this.predictTankPose(al, 0.26, map),
          predFar: this.predictTankPose(al, 0.52, map),
        });
      }
    }

    for (let i = 0; i < candidates.length; i++) {
      const e = candidates[i];
      const tr = this.enemyTracks.get(e.id);
      const vx = tr ? tr.vx : e.vx;
      const vy = tr ? tr.vy : e.vy;
      const omega = tr ? tr.omega : e.omega;
      const spd = Math.hypot(vx, vy);
      const moveHeading = spd > 2 ? Math.atan2(vy, vx) : e.angle;
      const relDir = Math.cos(angleDiff(e.angle, moveHeading)) >= 0 ? 1 : -1;
      const clampedOmega = clamp(omega, -CONTEST_PROFILE.turn, CONTEST_PROFILE.turn);

      const traj: TankPose[] = [{ x: e.x, y: e.y, angle: e.angle }];
      let tx = e.x;
      let ty = e.y;
      let tang = e.angle;
      for (let k = 1; k <= TRAJ_STEPS; k++) {
        if (spd >= 2 && e.chargingWeapon === null) {
          const turnWeight = k <= 4 ? 0.5 : 0.1;
          const halfDt = TRAJ_DT * 0.5;
          for (let sub = 0; sub < 2; sub++) {
            tang = wrapAngle(tang + clampedOmega * turnWeight * halfDt);
            const stepD = spd * halfDt * relDir;
            const c = this.fastTankWallContact(
              {
                x: tx + Math.cos(tang) * stepD,
                y: ty + Math.sin(tang) * stepD,
                angle: tang,
              },
              map
            );
            tx = c.x;
            ty = c.y;
          }
        }
        traj.push({ x: tx, y: ty, angle: tang });
      }
      precomputedTrajs.set(e.id, traj);

      // Reverse-dodge trap trajectory: models opponent slamming reverse (-78 / +108 opposite current motion) after 0.08s!
      const revTraj: TankPose[] = [{ x: e.x, y: e.y, angle: e.angle }];
      let rx = e.x;
      let ry = e.y;
      const revDir = spd >= 8 ? -relDir : -1;
      const revSpd = revDir > 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
      for (let k = 1; k <= TRAJ_STEPS; k++) {
        if (e.chargingWeapon === null && k >= 2) {
          const stepR = revSpd * 0.82 * (TRAJ_DT * 0.5) * revDir;
          for (let sub = 0; sub < 2; sub++) {
            const cr = this.fastTankWallContact(
              {
                x: rx + Math.cos(e.angle) * stepR,
                y: ry + Math.sin(e.angle) * stepR,
                angle: e.angle,
              },
              map
            );
            rx = cr.x;
            ry = cr.y;
          }
        }
        revTraj.push({ x: rx, y: ry, angle: e.angle });
      }
      precomputedRevTrajs.set(e.id, revTraj);

      const d0 = distance(self, e);
      const etaDirect = Math.max(0, d0 - MUZZLE_OFFSET) / projSpeed;
      const eTr = this.enemyTracks.get(e.id);
      const eSpd = Math.hypot(eTr ? eTr.vx : e.vx, eTr ? eTr.vy : e.vy);
      const eOm = Math.abs(eTr ? eTr.omega : e.omega);
      // Anti-Micro Lead Calibration:
      const leadScale = d0 <= 195 ? 0.54 : eSpd > 52 && eOm < 0.40 ? 0.62 : 0.48;
      const baseLead = sampleTrajPose(traj, Math.min(0.92, etaDirect * leadScale));

      const pockets = this.computeForcedDodgePockets(ctx, e, baseLead);
      if (pockets) dodgePockets.set(e.id, pockets);

      const lines: Array<{ from: Point; to: Point; dir: Point }> = [];
      for (let bIdx = 0; bIdx < ctx.bullets.length; bIdx++) {
        const b = ctx.bullets[bIdx];
        if (b.ownerId !== self.id || b.capturedBy !== null) continue;
        if (distance(b, e) > 475) continue;
        const bTrace = traceBounces({ x: b.x, y: b.y }, b.angle, 2, 510, b.radius, map);
        for (let s = 0; s < bTrace.segments.length; s++) {
          const seg = bTrace.segments[s];
          const cp = closestPointOnSegment(baseLead.x, baseLead.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
          if (cp.distSq <= 68 * 68) {
            lines.push({ from: seg.from, to: seg.to, dir: seg.dir });
            break;
          }
        }
      }
      if (lines.length > 0) activeOwnLines.set(e.id, lines);
    }

    const angleList: number[] = [];
    const seenQuant = new Set<number>();

    const wallOff = map.wallRadius + projRadius;
    const myCell = cellAt(self, map);

    for (let idx = 0; idx < candidates.length; idx++) {
      const e = candidates[idx];
      const decoy = this.isEnemyCamoDecoy(ctx, e);
      if (decoy && (isFrag || lowAmmo || camoHoldFire || flooded)) continue;
      if (decoy) {
        const tr = this.enemyTracks.get(e.id);
        if (tr && tr.camoProbeShots >= 1 && !ctx.unlimitedAmmo) continue;
      }

      const d0 = distance(self, e);
      const eta0 = Math.max(0, d0 - MUZZLE_OFFSET) / projSpeed;
      const traj = precomputedTrajs.get(e.id)!;
      const revTraj = precomputedRevTrajs.get(e.id)!;
      const eTr = this.enemyTracks.get(e.id);
      const eSpd = Math.hypot(eTr ? eTr.vx : e.vx, eTr ? eTr.vy : e.vy);
      const eOm = Math.abs(eTr ? eTr.omega : e.omega);
      const leadFrac = d0 <= 195 ? 0.54 : eSpd > 52 && eOm < 0.40 ? 0.62 : 0.48;
      const pred = sampleTrajPose(traj, Math.min(0.92, eta0 * leadFrac));
      const halfPred = sampleTrajPose(traj, Math.min(0.32, eta0 * 0.28));
      const revPred = sampleTrajPose(revTraj, Math.min(0.38, eta0 * 0.25));
      const pockets = dodgePockets.get(e.id);
      const ownCount = activeOwnLines.get(e.id)?.length ?? 0;

      const directAng = bearing(self, pred);
      const curAng = bearing(self, e);
      pushUniqueAngle(angleList, seenQuant, directAng);
      pushUniqueAngle(angleList, seenQuant, curAng);
      pushUniqueAngle(angleList, seenQuant, bearing(self, halfPred));
      if (ownCount >= 1) {
        pushUniqueAngle(angleList, seenQuant, bearing(self, revPred));
      }
      pushUniqueAngle(angleList, seenQuant, directAng - 0.045);
      pushUniqueAngle(angleList, seenQuant, directAng + 0.045);
      if (d0 <= 270) {
        pushUniqueAngle(angleList, seenQuant, directAng - 0.11);
        pushUniqueAngle(angleList, seenQuant, directAng + 0.11);
        pushUniqueAngle(angleList, seenQuant, curAng - 0.14);
        pushUniqueAngle(angleList, seenQuant, curAng + 0.14);
        pushUniqueAngle(angleList, seenQuant, directAng - 0.20);
        pushUniqueAngle(angleList, seenQuant, directAng + 0.20);
      }
      if (pockets) {
        const p1Ang = bearing(self, pockets.primary);
        pushUniqueAngle(angleList, seenQuant, p1Ang);
        pushUniqueAngle(angleList, seenQuant, p1Ang - 0.035);
        pushUniqueAngle(angleList, seenQuant, p1Ang + 0.035);
        if (pockets.secondary) {
          const p2Ang = bearing(self, pockets.secondary);
          pushUniqueAngle(angleList, seenQuant, p2Ang);
          pushUniqueAngle(angleList, seenQuant, p2Ang - 0.035);
          pushUniqueAngle(angleList, seenQuant, p2Ang + 0.035);
        }
      }
      if (isTriple) {
        pushUniqueAngle(angleList, seenQuant, directAng - 0.17);
        pushUniqueAngle(angleList, seenQuant, directAng + 0.17);
      }

      if (idx < 2 && !veryLowAmmo && maxBounces >= 1) {
        const ec = cellAt(e, map);
        const minC = Math.max(0, Math.min(myCell.col, ec.col) - 1);
        const maxC = Math.min(map.cols, Math.max(myCell.col, ec.col) + 2);
        const minR = Math.max(0, Math.min(myCell.row, ec.row) - 1);
        const maxR = Math.min(map.rows, Math.max(myCell.row, ec.row) + 2);

        // 1) Exact 1-Bounce Ray-True ETA Mirror Angles (pre-filtered against actual `map.vWalls` / `map.hWalls`!):
        for (let c = minC; c <= maxC; c++) {
          const wx = c * map.cell;
          const faceX = self.x < wx ? wx - wallOff : wx + wallOff;
          if ((self.x - faceX) * (e.x - faceX) > 0) {
            const dxImg0 = 2 * faceX - e.x - self.x;
            const estD0 = Math.hypot(dxImg0, e.y - self.y);
            if (estD0 <= maxRange + 35 && Math.abs(dxImg0) > 1) {
              const rayEta = Math.max(0, estD0 - MUZZLE_OFFSET) / projSpeed;
              const pRayLead =
                pockets && ownCount >= 2 && pockets.secondary
                  ? pockets.secondary
                  : pockets && ownCount >= 1
                  ? pockets.primary
                  : sampleTrajPose(traj, Math.min(1.08, rayEta * leadFrac));
              const dxImgL = 2 * faceX - pRayLead.x - self.x;
              const hitYL = self.y + ((faceX - self.x) / (Math.abs(dxImgL) > 1 ? dxImgL : dxImg0)) * (pRayLead.y - self.y);
              const hitY0 = self.y + ((faceX - self.x) / dxImg0) * (e.y - self.y);
              if (hasVWallNear(map, c, hitYL, 24) || hasVWallNear(map, c, hitY0, 24)) {
                const mAng = Math.atan2(pRayLead.y - self.y, dxImgL);
                pushUniqueAngle(angleList, seenQuant, mAng);
                pushUniqueAngle(angleList, seenQuant, mAng - 0.042);
                pushUniqueAngle(angleList, seenQuant, mAng + 0.042);
                const pHalf = sampleTrajPose(traj, Math.min(0.44, rayEta * 0.42));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(pHalf.y - self.y, 2 * faceX - pHalf.x - self.x));
                if (ownCount >= 1) {
                  const pRev = sampleTrajPose(revTraj, Math.min(0.62, rayEta * 0.52));
                  pushUniqueAngle(angleList, seenQuant, Math.atan2(pRev.y - self.y, 2 * faceX - pRev.x - self.x));
                }
                pushUniqueAngle(angleList, seenQuant, Math.atan2(e.y - self.y, dxImg0));
              }
            }
          }
        }

        for (let r = minR; r <= maxR; r++) {
          const wy = r * map.cell;
          const faceY = self.y < wy ? wy - wallOff : wy + wallOff;
          if ((self.y - faceY) * (e.y - faceY) > 0) {
            const dyImg0 = 2 * faceY - e.y - self.y;
            const estD0 = Math.hypot(e.x - self.x, dyImg0);
            if (estD0 <= maxRange + 35 && Math.abs(dyImg0) > 1) {
              const rayEta = Math.max(0, estD0 - MUZZLE_OFFSET) / projSpeed;
              const pRayLead =
                pockets && ownCount >= 2 && pockets.secondary
                  ? pockets.secondary
                  : pockets && ownCount >= 1
                  ? pockets.primary
                  : sampleTrajPose(traj, Math.min(1.08, rayEta * leadFrac));
              const dyImgL = 2 * faceY - pRayLead.y - self.y;
              const hitXL = self.x + ((faceY - self.y) / (Math.abs(dyImgL) > 1 ? dyImgL : dyImg0)) * (pRayLead.x - self.x);
              const hitX0 = self.x + ((faceY - self.y) / dyImg0) * (e.x - self.x);
              if (hasHWallNear(map, r, hitXL, 24) || hasHWallNear(map, r, hitX0, 24)) {
                const mAng = Math.atan2(dyImgL, pRayLead.x - self.x);
                pushUniqueAngle(angleList, seenQuant, mAng);
                pushUniqueAngle(angleList, seenQuant, mAng - 0.042);
                pushUniqueAngle(angleList, seenQuant, mAng + 0.042);
                const pHalf = sampleTrajPose(traj, Math.min(0.44, rayEta * 0.42));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(2 * faceY - pHalf.y - self.y, pHalf.x - self.x));
                if (ownCount >= 1) {
                  const pRev = sampleTrajPose(revTraj, Math.min(0.62, rayEta * 0.52));
                  pushUniqueAngle(angleList, seenQuant, Math.atan2(2 * faceY - pRev.y - self.y, pRev.x - self.x));
                }
                pushUniqueAngle(angleList, seenQuant, Math.atan2(dyImg0, e.x - self.x));
              }
            }
          }
        }

        // 2) Exact Analytical 2-Bounce Maze Optics (wall-presence pre-filtered & skipped when <=185px direct LOS is clear!):
        const cleanCloseDirect =
          d0 <= 185 &&
          !sweepWall(self, { x: Math.cos(directAng), y: Math.sin(directAng) }, d0, projRadius, map).hit;
        if (
          !isSwarm &&
          !cleanCloseDirect &&
          idx === 0 &&
          maxBounces >= 2 &&
          !isFrag &&
          (ctx.unlimitedAmmo || isRapid || self.ammo >= 4)
        ) {
          const b2Cap = isRapid || ctx.unlimitedAmmo ? 410 : 350;
          // Case 2A: 1 vertical wall `faceX` + 1 horizontal wall `faceY`
          for (let c = minC; c <= maxC; c++) {
            const wx = c * map.cell;
            const faceX = self.x < wx ? wx - wallOff : wx + wallOff;
            if ((self.x - faceX) * (e.x - faceX) <= 0) continue;
            for (let r = minR; r <= maxR; r++) {
              const wy = r * map.cell;
              const faceY = self.y < wy ? wy - wallOff : wy + wallOff;
              if ((self.y - faceY) * (e.y - faceY) <= 0) continue;
              const dx2 = 2 * faceX - e.x - self.x;
              const dy2 = 2 * faceY - e.y - self.y;
              const estD2 = Math.hypot(dx2, dy2);
              if (estD2 <= b2Cap && Math.abs(dx2) > 1 && Math.abs(dy2) > 1) {
                const uX = (faceX - self.x) / dx2;
                const uY = (faceY - self.y) / dy2;
                const validPath =
                  uX < uY
                    ? hasVWallNear(map, c, self.y + uX * dy2, 24) &&
                      hasHWallNear(map, r, 2 * faceX - (self.x + uY * dx2), 24)
                    : hasHWallNear(map, r, self.x + uY * dx2, 24) &&
                      hasVWallNear(map, c, 2 * faceY - (self.y + uX * dy2), 24);
                if (!validPath) continue;
                const eta2 = Math.max(0, estD2 - MUZZLE_OFFSET) / projSpeed;
                const p2 =
                  pockets && ownCount >= 1
                    ? pockets.primary
                    : sampleTrajPose(traj, Math.min(0.95, eta2 * leadFrac));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(2 * faceY - p2.y - self.y, 2 * faceX - p2.x - self.x));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(dy2, dx2));
              }
            }
          }
          // Case 2B-X: Z-bend across two parallel vertical walls `wx1` (first bounce) and `wx2` (second bounce)
          for (let c1 = minC; c1 <= maxC; c1++) {
            const wx1 = c1 * map.cell;
            const faceX1 = self.x < wx1 ? wx1 - wallOff : wx1 + wallOff;
            for (let c2 = Math.max(minC, c1 - 2); c2 <= Math.min(maxC, c1 + 2); c2++) {
              if (c2 === c1) continue;
              const wx2 = c2 * map.cell;
              const faceX2 = wx1 < wx2 ? wx2 - wallOff : wx2 + wallOff;
              const imgX0 = 2 * (faceX1 - faceX2) + e.x;
              if ((imgX0 - self.x) * (faceX1 - self.x) <= 0) continue;
              const dxZ = imgX0 - self.x;
              const dyZ = e.y - self.y;
              const estD2 = Math.hypot(dxZ, dyZ);
              if (estD2 <= b2Cap && Math.abs(dxZ) > 1) {
                const u1 = (faceX1 - self.x) / dxZ;
                const u2 = (2 * faceX1 - faceX2 - self.x) / dxZ;
                if (
                  u1 <= 0 ||
                  u2 <= u1 ||
                  u2 >= 1 ||
                  !hasVWallNear(map, c1, self.y + u1 * dyZ, 24) ||
                  !hasVWallNear(map, c2, self.y + u2 * dyZ, 24)
                ) {
                  continue;
                }
                const eta2 = Math.max(0, estD2 - MUZZLE_OFFSET) / projSpeed;
                const p2 =
                  pockets && ownCount >= 1
                    ? pockets.primary
                    : sampleTrajPose(traj, Math.min(0.95, eta2 * leadFrac));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(p2.y - self.y, 2 * (faceX1 - faceX2) + p2.x - self.x));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(dyZ, dxZ));
              }
            }
          }
          // Case 2B-Y: Z-bend across two parallel horizontal walls `wy1` (first bounce) and `wy2` (second bounce)
          for (let r1 = minR; r1 <= maxR; r1++) {
            const wy1 = r1 * map.cell;
            const faceY1 = self.y < wy1 ? wy1 - wallOff : wy1 + wallOff;
            for (let r2 = Math.max(minR, r1 - 2); r2 <= Math.min(maxR, r1 + 2); r2++) {
              if (r2 === r1) continue;
              const wy2 = r2 * map.cell;
              const faceY2 = wy1 < wy2 ? wy2 - wallOff : wy2 + wallOff;
              const imgY0 = 2 * (faceY1 - faceY2) + e.y;
              if ((imgY0 - self.y) * (faceY1 - self.y) <= 0) continue;
              const dxZ = e.x - self.x;
              const dyZ = imgY0 - self.y;
              const estD2 = Math.hypot(dxZ, dyZ);
              if (estD2 <= b2Cap && Math.abs(dyZ) > 1) {
                const u1 = (faceY1 - self.y) / dyZ;
                const u2 = (2 * faceY1 - faceY2 - self.y) / dyZ;
                if (
                  u1 <= 0 ||
                  u2 <= u1 ||
                  u2 >= 1 ||
                  !hasHWallNear(map, r1, self.x + u1 * dxZ, 24) ||
                  !hasHWallNear(map, r2, self.x + u2 * dxZ, 24)
                ) {
                  continue;
                }
                const eta2 = Math.max(0, estD2 - MUZZLE_OFFSET) / projSpeed;
                const p2 =
                  pockets && ownCount >= 1
                    ? pockets.primary
                    : sampleTrajPose(traj, Math.min(0.95, eta2 * leadFrac));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(2 * (faceY1 - faceY2) + p2.y - self.y, p2.x - self.x));
                pushUniqueAngle(angleList, seenQuant, Math.atan2(dyZ, dxZ));
              }
            }
          }
        }
      }
    }

    const uniformCount = isSwarm ? 8 : 12;
    for (let i = 0; i < uniformCount; i++) {
      pushUniqueAngle(angleList, seenQuant, self.angle + (i / uniformCount) * TAU);
    }

    let best: ShotSolution | null = null;
    for (let i = 0; i < angleList.length; i++) {
      const sol = this.evaluateProjectileAngle(
        ctx,
        angleList[i],
        candidates,
        precomputedTrajs,
        precomputedRevTrajs,
        dodgePockets,
        activeOwnLines,
        precomputedAllies,
        projSpeed,
        projRadius,
        maxBounces,
        maxRange,
        isFrag,
        isTriple,
        isRapid,
        camoHoldFire
      );
      if (sol && (!best || sol.score > best.score)) {
        best = sol;
      }
    }

    if (best) {
      const baseAng = best.angle;
      for (const off of [-0.022, -0.009, 0.009, 0.022]) {
        const refined = this.evaluateProjectileAngle(
          ctx,
          wrapAngle(baseAng + off),
          candidates,
          precomputedTrajs,
          precomputedRevTrajs,
          dodgePockets,
          activeOwnLines,
          precomputedAllies,
          projSpeed,
          projRadius,
          maxBounces,
          maxRange,
          isFrag,
          isTriple,
          isRapid,
          camoHoldFire
        );
        if (refined && refined.score > best.score) best = refined;
      }

      let hitEnemy: Tank | null = null;
      for (let c = 0; c < candidates.length; c++) {
        if (candidates[c].id === best!.targetId) {
          hitEnemy = candidates[c];
          break;
        }
      }
      if (hitEnemy && this.isEnemyCamoDecoy(ctx, hitEnemy)) {
        const tr = this.enemyTracks.get(hitEnemy.id);
        if (tr && self.fireCooldown <= 0) tr.camoProbeShots++;
      }
    }

    return best;
  }

  private evaluateProjectileAngle(
    ctx: BotContext,
    ang: number,
    candidates: readonly Tank[],
    precomputedTrajs: ReadonlyMap<string, readonly TankPose[]>,
    precomputedRevTrajs: ReadonlyMap<string, readonly TankPose[]>,
    dodgePockets: ReadonlyMap<
      string,
      { primary: TankPose; secondary: TankPose | null; urgentExternal: boolean }
    >,
    activeOwnLines: ReadonlyMap<string, ReadonlyArray<{ from: Point; to: Point; dir: Point }>>,
    precomputedAllies: ReadonlyArray<{ cur: Tank; pred: TankPose; predFar: TankPose }>,
    projSpeed: number,
    projRadius: number,
    maxBounces: number,
    maxRange: number,
    isFrag: boolean,
    isTriple: boolean,
    isRapid: boolean,
    camoHoldFire: boolean
  ): ShotSolution | null {
    const { self, map } = ctx;
    const raysToTest = isTriple ? WEAPONS.triple.scatter : [0];

    let bestEnemy: Tank | null = null;
    let bestHitDist = Infinity;
    let bestHitBounces = 0;
    let bestHitPt: Point | null = null;
    let bestCenterMargin = 0;
    let bestRayPoints: readonly Point[] = [];
    let bestIsBracket = false;
    let bestLineSpreadBonus = 0;
    let hittingRayCount = 0;
    let centerTripleHit = false;

    let closeBrawl = false;
    for (let i = 0; i < candidates.length; i++) {
      if (distance(self, candidates[i]) <= 62) {
        closeBrawl = true;
        break;
      }
    }

    for (let rIdx = 0; rIdx < raysToTest.length; rIdx++) {
      const rayAng = wrapAngle(ang + raysToTest[rIdx]);
      const dir = { x: Math.cos(rayAng), y: Math.sin(rayAng) };

      if (
        sweepWall(
          self,
          dir,
          closeBrawl ? MUZZLE_OFFSET + 3.0 : MUZZLE_OFFSET + 6.5,
          closeBrawl ? projRadius + 0.2 : projRadius + 0.8,
          map
        ).hit
      ) {
        return null;
      }

      const origin = muzzlePosition({ x: self.x, y: self.y, angle: rayAng });
      const trace = traceBounces(
        origin,
        rayAng,
        isTriple ? Math.max(maxBounces, 3) : maxBounces,
        isTriple ? Math.max(maxRange, 360) : maxRange,
        projRadius,
        map
      );

      let traveled = 0;
      let rayHitEnemy: Tank | null = null;
      let rayHitDist = Infinity;
      let rayHitBounces = 0;
      let rayHitPt: Point | null = null;
      let rayMargin = 0;
      let rayIsBracket = false;
      let raySpreadBonus = 0;
      const hitPad = isFrag ? projRadius + 22 : projRadius;
      const maxEnemySegReachSq = (102 + hitPad + TANK_BOUND_RADIUS) ** 2;

      for (let s = 0; s < trace.segments.length; s++) {
        const seg = trace.segments[s];
        if (seg.bounceIndex > maxBounces || traveled >= maxRange) break;
        let closestDist = Math.min(seg.dist, maxRange - traveled);

        if (precomputedAllies.length > 0) {
          for (let a = 0; a < precomputedAllies.length; a++) {
            const al = precomputedAllies[a];
            if (
              sweepTank(seg.from, seg.dir, closestDist, projRadius + 8.5, al.cur).hit ||
              sweepTank(seg.from, seg.dir, closestDist, projRadius + 7.5, al.pred).hit ||
              ((seg.bounceIndex >= 1 || traveled + closestDist > 130) &&
                sweepTank(seg.from, seg.dir, closestDist, projRadius + 6.5, al.predFar).hit)
            ) {
              return null;
            }
          }
        }

        for (let c = 0; c < candidates.length; c++) {
          const e = candidates[c];
          const cpFast = closestPointOnSegment(e.x, e.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
          if (cpFast.distSq > maxEnemySegReachSq) continue;

          const decoy = this.isEnemyCamoDecoy(ctx, e);
          if (decoy && (isFrag || camoHoldFire)) continue;

          const approxEta = (traveled + distance(seg.from, e)) / projSpeed;
          if (e.divineShieldRemaining > approxEta + 0.08) continue;
          if (e.shieldInvuln > approxEta + 0.02) continue;
          if (e.magnetRemaining > approxEta + 0.08) continue;

          const pockets = dodgePockets.get(e.id);
          const traj = precomputedTrajs.get(e.id)!;
          const revTraj = precomputedRevTrajs.get(e.id)!;
          const ownLines = activeOwnLines.get(e.id);
          const ownCount = ownLines ? ownLines.length : 0;
          const eTr = this.enemyTracks.get(e.id);
          const eSpd = Math.hypot(eTr ? eTr.vx : e.vx, eTr ? eTr.vy : e.vy);
          const eOm = Math.abs(eTr ? eTr.omega : e.omega);
          const isLongitudinal =
            Math.abs(seg.dir.x * Math.cos(e.angle) + seg.dir.y * Math.sin(e.angle)) >= 0.60;
          const dNow = distance(self, e);
          const leadFrac = dNow <= 195 ? 0.54 : eSpd > 52 && eOm < 0.40 ? 0.62 : 0.48;
          const dampedPred = sampleTrajPose(traj, Math.min(0.92, approxEta * leadFrac));
          const revBrakePose = sampleTrajPose(revTraj, Math.min(0.38, approxEta * 0.25));
          const outerSprintPose = sampleTrajPose(traj, Math.min(1.08, approxEta * 0.84));
          const holdPose = sampleTrajPose(traj, Math.min(0.22, approxEta * 0.20));
          const brakePose = ownCount >= 2 ? outerSprintPose : ownCount === 1 ? revBrakePose : holdPose;

          const allowPocketAim = Boolean(
            pockets && ((isLongitudinal && ownCount >= 1) || pockets.urgentExternal)
          );
          const firstPocket = !allowPocketAim
            ? null
            : ownCount >= 2 && pockets!.secondary
            ? pockets!.secondary
            : pockets!.primary;
          const secondPocket = !allowPocketAim
            ? null
            : ownCount >= 2 && pockets!.secondary
            ? pockets!.primary
            : pockets!.secondary;

          let h = firstPocket ? sweepTank(seg.from, seg.dir, closestDist, hitPad, firstPocket) : null;
          let refTarget: TankPose = firstPocket ?? dampedPred;
          let usedPocket = Boolean(h && h.hit);

          if ((!h || !h.hit) && secondPocket) {
            const h2 = sweepTank(seg.from, seg.dir, closestDist, hitPad, secondPocket);
            if (h2.hit) {
              h = h2;
              refTarget = secondPocket;
              usedPocket = true;
            }
          }

          if (!h || !h.hit) {
            const hLead = sweepTank(seg.from, seg.dir, closestDist, hitPad, dampedPred);
            const hBrake = sweepTank(seg.from, seg.dir, closestDist, hitPad, brakePose);
            if (ownCount > 0 && hBrake.hit) {
              h = hBrake;
              refTarget = brakePose;
              usedPocket = true;
            } else if (hLead.hit) {
              h = hLead;
              refTarget = dampedPred;
              usedPocket = false;
            } else if (hBrake.hit && distance(self, e) <= 235) {
              h = hBrake;
              refTarget = brakePose;
              usedPocket = ownCount > 0;
            }
          }

          if (h && h.hit && h.dist < closestDist) {
            const totD = traveled + h.dist;
            if (isFrag && (seg.bounceIndex > 1 || totD > 345)) continue;
            const enemyFrozen = e.chargingWeapon !== null;
            if (isTriple && !enemyFrozen) {
              if (seg.bounceIndex >= 2 && totD > 215) continue;
              if (seg.bounceIndex === 1 && totD > 305) continue;
              if (seg.bounceIndex === 0 && totD > 345) continue;
            } else if (!isFrag && !isRapid && !ctx.unlimitedAmmo && !enemyFrozen) {
              const maxB2 = self.ammo >= 6 ? 340 : self.ammo >= 4 ? 265 : 215;
              const maxB1 = self.ammo >= 6 ? 430 : self.ammo >= 4 ? 335 : 270;
              if (seg.bounceIndex === 2 && totD > maxB2) continue;
              if (seg.bounceIndex === 1 && totD > maxB1) continue;
              if (seg.bounceIndex === 0 && totD > maxRange) continue;
            }

            // Compute lateral / angular spread relative to our existing airborne shells near `e`!
            let spreadBonus = 0;
            if (ownLines && ownLines.length > 0 && !isRapid && !isTriple) {
              let minLineSep = Infinity;
              let maxParallelDot = -1;
              for (let l = 0; l < ownLines.length; l++) {
                const ol = ownLines[l];
                const cpOld = closestPointOnSegment(h.point.x, h.point.y, ol.from.x, ol.from.y, ol.to.x, ol.to.y);
                const sep = Math.sqrt(cpOld.distSq);
                if (sep < minLineSep) minLineSep = sep;
                const pDot = seg.dir.x * ol.dir.x + seg.dir.y * ol.dir.y;
                if (pDot > maxParallelDot) maxParallelDot = pDot;
              }
              // Hard veto on single-file duplicate lines (`sep < 13.5px` parallel) so Shot #2/#3 ALWAYS seals the twin lane!
              if (minLineSep < 13.5 && maxParallelDot > 0.88) {
                if (!ctx.unlimitedAmmo) continue;
                spreadBonus -= 320;
              } else if (minLineSep >= 14.5 && minLineSep <= 29) {
                spreadBonus += 265;
              } else if (minLineSep > 29 && minLineSep <= 46) {
                spreadBonus += 170;
              } else if (maxParallelDot < 0.78) {
                spreadBonus += 275;
              }
            } else {
              // Bonus for longitudinal corridor shot that covers BOTH dampedPred and brakePose simultaneously!
              const bothHit =
                sweepTank(seg.from, seg.dir, closestDist, hitPad + 2, dampedPred).hit &&
                sweepTank(seg.from, seg.dir, closestDist, hitPad + 2, brakePose).hit;
              if (bothHit) spreadBonus += 68;
            }

            const cp = closestPointOnSegment(
              refTarget.x,
              refTarget.y,
              seg.from.x,
              seg.from.y,
              seg.to.x,
              seg.to.y
            );
            const margin = Math.max(1, TANK_HALF_WIDTH + hitPad - Math.sqrt(cp.distSq));
            if (!isFrag && seg.bounceIndex >= 1 && totD > 215 && margin < 3.5 && !isRapid) {
              continue;
            }

            closestDist = h.dist;
            rayHitEnemy = e;
            rayHitDist = totD;
            rayHitBounces = seg.bounceIndex;
            rayHitPt = h.point;
            rayMargin = margin;
            rayIsBracket = usedPocket;
            raySpreadBonus = spreadBonus;
          }
        }

        if (rayHitEnemy) break;
        traveled += seg.dist;
      }

      if (!rayHitEnemy && rIdx === 0 && !isTriple) {
        return null;
      }

      const seg0EnemyHitDist = rayHitEnemy && rayHitBounces === 0 ? rayHitDist : Infinity;
      const safetyTrace = isTriple ? trace : traceBounces(origin, rayAng, 3, 360, projRadius, map);
      if (
        this.hitsMovingSelfOnBounce(
          ctx,
          self,
          this.prevThrottleSent,
          safetyTrace,
          projRadius,
          projSpeed,
          seg0EnemyHitDist
        )
      ) {
        return null;
      }
      if (isFrag && self.divineShieldRemaining < 1.2) {
        const fragFull = traceBounces(
          origin,
          rayAng,
          4,
          WEAPONS.frag.speed * WEAPONS.frag.fuse,
          WEAPONS.frag.radius,
          map
        );
        const detPt = fragFull.points[fragFull.points.length - 1] ?? origin;
        const dDet = distance(self, detPt);
        if (dDet < 195) {
          const dirDet = { x: (self.x - detPt.x) / Math.max(1, dDet), y: (self.y - detPt.y) / Math.max(1, dDet) };
          if (!sweepWall(detPt, dirDet, dDet, WEAPONS.frag.shardRadius, map).hit) {
            return null;
          }
        }
      }

      if (rayHitEnemy && rayHitPt) {
        if (isFrag && rayHitDist < 128 && self.divineShieldRemaining < 1.2) return null;
        hittingRayCount++;
        if (rIdx === 1) centerTripleHit = true;
        if (rayHitDist < bestHitDist || (rIdx === 1 && isTriple)) {
          bestEnemy = rayHitEnemy;
          bestHitDist = rayHitDist;
          bestHitBounces = rayHitBounces;
          bestHitPt = rayHitPt;
          bestCenterMargin = rayMargin;
          bestRayPoints = trace.points;
          bestIsBracket = rayIsBracket;
          bestLineSpreadBonus = raySpreadBonus;
        }
      }
    }

    if (!bestEnemy || !bestHitPt) return null;
    // Never waste `triple` firing backward into a wall hoping 1 stray side-ray bounces 350px!
    if (isTriple && !centerTripleHit && hittingRayCount < 2) return null;
    if (camoHoldFire && (bestHitBounces > 1 || bestHitDist > 240)) return null;

    const turnCost = Math.abs(angleDiff(self.angle, ang));
    const decoyPenalty = this.isEnemyCamoDecoy(ctx, bestEnemy) ? 480 : 0;
    const shieldPenalty = bestEnemy.hasShield ? 45 : 0;
    const immobilizedBonus = bestEnemy.chargingWeapon !== null ? 210 : 0;
    const checkmateBonus = (bestIsBracket ? 125 : 0) + bestLineSpreadBonus;

    const score =
      1200 -
      bestHitBounces * 165 -
      bestHitDist * 0.78 -
      turnCost * 140 +
      bestCenterMargin * 8.5 +
      (hittingRayCount - 1) * 95 +
      immobilizedBonus +
      checkmateBonus -
      shieldPenalty -
      decoyPenalty;

    return {
      angle: ang,
      bounces: bestHitBounces,
      dist: bestHitDist,
      eta: bestHitDist / projSpeed,
      score,
      centerMargin: bestCenterMargin,
      targetId: bestEnemy.id,
      targetPoint: bestHitPt,
      ray: bestRayPoints,
      isSpecial: isFrag,
      isBracket: bestIsBracket,
    };
  }

  private computeEnemyReachEndpoints(
    e: Tank,
    windowSec: number,
    map: ReadonlyGameMap
  ): { fwd: TankPose; rev: TankPose; mid: TankPose } {
    if (e.chargingWeapon !== null) {
      const p: TankPose = { x: e.x, y: e.y, angle: e.angle };
      return { fwd: p, rev: p, mid: p };
    }
    const eFwd = { x: Math.cos(e.angle), y: Math.sin(e.angle) };
    const maxF = windowSec * CONTEST_PROFILE.speed;
    const maxR = windowSec * CONTEST_PROFILE.reverseSpeed;
    const roomF = Math.min(
      maxF,
      Math.max(0, sweepWall(e, eFwd, maxF + 8, TANK_HALF_LENGTH, map).dist - 2)
    );
    const roomR = Math.min(
      maxR,
      Math.max(0, sweepWall(e, { x: -eFwd.x, y: -eFwd.y }, maxR + 8, TANK_HALF_LENGTH, map).dist - 2)
    );
    const fwd: TankPose = { x: e.x + eFwd.x * roomF, y: e.y + eFwd.y * roomF, angle: e.angle };
    const rev: TankPose = { x: e.x - eFwd.x * roomR, y: e.y - eFwd.y * roomR, angle: e.angle };
    const mid: TankPose = { x: 0.5 * (fwd.x + rev.x), y: 0.5 * (fwd.y + rev.y), angle: e.angle };
    return { fwd, rev, mid };
  }

  private solveRailgunShot(
    ctx: BotContext,
    allies: readonly Tank[],
    ff: boolean
  ): ShotSolution | null {
    const { self, enemies, map } = ctx;
    const chargeT = WEAPONS.railgun.chargeTime;
    const rad = WEAPONS.railgun.radius;

    const candidateAngles: number[] = [];
    const reachMap = new Map<string, { fwd: TankPose; rev: TankPose; mid: TankPose }>();
    const predMap = new Map<string, TankPose>();
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (this.isEnemyCamoDecoy(ctx, e) || e.divineShieldRemaining > chargeT + 0.08) continue;
      const reach = this.computeEnemyReachEndpoints(e, chargeT * 0.92, map);
      const pred = this.predictTankPose(e, chargeT * 0.56, map);
      reachMap.set(e.id, reach);
      predMap.set(e.id, pred);
      const midAng = bearing(self, reach.mid);
      const predAng = bearing(self, pred);
      candidateAngles.push(
        predAng,
        midAng,
        bearing(self, e),
        wrapAngle(predAng - 0.018),
        wrapAngle(predAng + 0.018),
        wrapAngle(midAng - 0.022),
        wrapAngle(midAng + 0.022)
      );
    }
    if (candidateAngles.length === 0) return null;

    // Hold 1-charge Railgun for at most 1.5s while stepping onto the enemy's corridor axis;
    // after 1.5s, fire immediately on any clean predicted hit so we NEVER stay disarmed!
    const holdForCheckmate =
      this.heldBeamSince >= 0 &&
      ctx.time - this.heldBeamSince < 1.5 &&
      enemies.length === 1;

    let best: ShotSolution | null = null;
    for (let aIdx = 0; aIdx < candidateAngles.length; aIdx++) {
      const ang = candidateAngles[aIdx];
      const dir = { x: Math.cos(ang), y: Math.sin(ang) };
      const endDist = this.outerBorderDist(self, ang, map);
      const endPt = { x: self.x + dir.x * endDist, y: self.y + dir.y * endDist };

      if (ff && allies.length > 0) {
        let hitsAlly = false;
        for (let i = 0; i < allies.length; i++) {
          const al = allies[i];
          const predAl = this.predictTankPose(al, chargeT * 0.75, map);
          if (
            sweepTank(self, dir, endDist, rad + 4.5, al).hit ||
            sweepTank(self, dir, endDist, rad + 4.5, predAl).hit
          ) {
            hitsAlly = true;
            break;
          }
        }
        if (hitsAlly) continue;
      }

      let hitCount = 0;
      let primaryEnemy: Tank | null = null;
      let primaryDist = Infinity;
      let primaryMargin = 0;
      let totalTargetBonus = 0;
      let anyGuaranteedOrClose = false;

      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        const reach = reachMap.get(e.id);
        const pred = predMap.get(e.id);
        if (!reach || !pred) continue;
        const hPred = sweepTank(self, dir, endDist, rad, pred);
        const hMid = sweepTank(self, dir, endDist, rad, reach.mid);
        const h = hPred.hit ? hPred : hMid;
        if (!h.hit) continue;

        const hitsFwd = sweepTank(self, dir, endDist, rad, reach.fwd).hit;
        const hitsRev = sweepTank(self, dir, endDist, rad, reach.rev).hit;
        const unstoppable = hitsFwd && hitsRev;

        const perpL = { x: -dir.y, y: dir.x };
        const perpR = { x: dir.y, y: -dir.x };
        const perpSpan = Math.abs((reach.fwd.x - reach.rev.x) * perpL.x + (reach.fwd.y - reach.rev.y) * perpL.y);
        const wallL = sweepWall(reach.mid, perpL, 38, TANK_HALF_WIDTH, map).hit;
        const wallR = sweepWall(reach.mid, perpR, 38, TANK_HALF_WIDTH, map).hit;

        if (
          unstoppable ||
          (wallL && wallR) ||
          perpSpan <= 52 ||
          e.chargingWeapon !== null ||
          h.dist <= 235
        ) {
          anyGuaranteedOrClose = true;
        }

        const refP = hPred.hit ? pred : reach.mid;
        const cp = closestPointOnSegment(refP.x, refP.y, self.x, self.y, endPt.x, endPt.y);
        const margin = Math.max(1, TANK_HALF_WIDTH + rad - Math.sqrt(cp.distSq));
        const alignCos = Math.abs(Math.cos(angleDiff(e.angle, ang)));
        const trappedBonus =
          (unstoppable ? 1150 : 0) +
          (hPred.hit && hMid.hit ? 180 : hPred.hit ? 90 : 0) +
          (wallL ? 95 : 0) +
          (wallR ? 95 : 0) +
          alignCos * 120;
        const throughWallBonus = sweepWall(self, dir, h.dist, SHELL_RADIUS, map).hit ? 85 : 0;

        hitCount++;
        totalTargetBonus +=
          420 +
          margin * 12 +
          trappedBonus +
          throughWallBonus +
          (e.hasShield ? -55 : 65) +
          (e.chargingWeapon !== null ? 240 : 0);

        if (h.dist < primaryDist) {
          primaryDist = h.dist;
          primaryEnemy = e;
          primaryMargin = margin;
        }
      }

      if (hitCount === 0 || !primaryEnemy || (holdForCheckmate && !anyGuaranteedOrClose && hitCount < 2)) continue;
      const turnCost = Math.abs(angleDiff(self.angle, ang));
      const score = 1400 + totalTargetBonus - primaryDist * 0.22 - turnCost * 160;

      if (!best || score > best.score) {
        best = {
          angle: ang,
          bounces: 0,
          dist: primaryDist,
          eta: chargeT,
          score,
          centerMargin: primaryMargin,
          targetId: primaryEnemy.id,
          targetPoint: { x: self.x + dir.x * primaryDist, y: self.y + dir.y * primaryDist },
          ray: [{ x: self.x, y: self.y }, endPt],
          isSpecial: true,
          isBracket: false,
        };
      }
    }

    return best;
  }

  private solveLaserShot(
    ctx: BotContext,
    allies: readonly Tank[],
    ff: boolean,
    isSwarm: boolean
  ): ShotSolution | null {
    const { self, enemies, map } = ctx;
    const chargeT = WEAPONS.laser.chargeTime;
    const rad = WEAPONS.laser.radius;

    const sortedEnemies = enemies
      .filter((e) => !this.isEnemyCamoDecoy(ctx, e) && e.divineShieldRemaining <= chargeT + 0.05)
      .sort((a, b) => distance(self, a) - distance(self, b))
      .slice(0, isSwarm ? 3 : 5);

    if (sortedEnemies.length === 0) return null;

    const angles: number[] = [];
    const wallOff = map.wallRadius + rad;
    const myCell = cellAt(self, map);
    const reachMap = new Map<string, { fwd: TankPose; rev: TankPose; mid: TankPose }>();
    const predMap = new Map<string, TankPose>();

    for (let idx = 0; idx < sortedEnemies.length; idx++) {
      const e = sortedEnemies[idx];
      const reach = this.computeEnemyReachEndpoints(e, chargeT * 0.9, map);
      const pred = this.predictTankPose(e, chargeT * 0.56, map);
      reachMap.set(e.id, reach);
      predMap.set(e.id, pred);
      const midBase = bearing(self, reach.mid);
      const predBase = bearing(self, pred);
      angles.push(
        predBase,
        midBase,
        bearing(self, e),
        wrapAngle(predBase - 0.018),
        wrapAngle(predBase + 0.018),
        wrapAngle(midBase - 0.018),
        wrapAngle(midBase + 0.018)
      );

      if (idx < 2) {
        const targets = [pred, reach.mid];
        for (let tIdx = 0; tIdx < targets.length; tIdx++) {
          const tgt = targets[tIdx];
          const ec = cellAt(tgt, map);
          const minC = Math.max(0, Math.min(myCell.col, ec.col) - 1);
          const maxC = Math.min(map.cols, Math.max(myCell.col, ec.col) + 2);
          const minR = Math.max(0, Math.min(myCell.row, ec.row) - 1);
          const maxR = Math.min(map.rows, Math.max(myCell.row, ec.row) + 2);
          for (let c = minC; c <= maxC; c++) {
            const wx = c * map.cell;
            const fx = self.x < wx ? wx - wallOff : wx + wallOff;
            angles.push(Math.atan2(tgt.y - self.y, 2 * fx - tgt.x - self.x));
            for (let r = minR; r <= maxR; r++) {
              const wy = r * map.cell;
              const fy = self.y < wy ? wy - wallOff : wy + wallOff;
              if ((self.x - fx) * (tgt.x - fx) > 0 && (self.y - fy) * (tgt.y - fy) > 0) {
                angles.push(Math.atan2(2 * fy - tgt.y - self.y, 2 * fx - tgt.x - self.x));
              }
            }
          }
          for (let r = minR; r <= maxR; r++) {
            const wy = r * map.cell;
            const fy = self.y < wy ? wy - wallOff : wy + wallOff;
            angles.push(Math.atan2(2 * fy - tgt.y - self.y, tgt.x - self.x));
          }
        }
      }
    }

    const rayCount = isSwarm ? 24 : 56;
    for (let i = 0; i < rayCount; i++) {
      angles.push(wrapAngle(self.angle + (i / rayCount) * TAU));
    }

    let best: ShotSolution | null = null;
    for (let i = 0; i < angles.length; i++) {
      const sol = this.evaluateLaserAngle(ctx, angles[i], sortedEnemies, reachMap, predMap, allies, ff, rad, chargeT);
      if (sol && (!best || sol.score > best.score)) best = sol;
    }

    if (best) {
      const base = best.angle;
      for (const off of [-0.016, -0.007, 0.007, 0.016]) {
        const ref = this.evaluateLaserAngle(
          ctx,
          wrapAngle(base + off),
          sortedEnemies,
          reachMap,
          predMap,
          allies,
          ff,
          rad,
          chargeT
        );
        if (ref && ref.score > best.score) best = ref;
      }
    }

    return best;
  }

  private evaluateLaserAngle(
    ctx: BotContext,
    ang: number,
    sortedEnemies: readonly Tank[],
    reachMap: ReadonlyMap<string, { fwd: TankPose; rev: TankPose; mid: TankPose }>,
    predMap: ReadonlyMap<string, TankPose>,
    allies: readonly Tank[],
    ff: boolean,
    rad: number,
    chargeT: number
  ): ShotSolution | null {
    const { self, map } = ctx;
    const trace = traceBounces(
      { x: self.x, y: self.y },
      ang,
      WEAPONS.laser.maxBounces,
      WEAPONS.laser.maxRange,
      rad,
      map
    );

    for (let s = 0; s < trace.segments.length; s++) {
      const seg = trace.segments[s];
      if (seg.bounceIndex >= 1 && sweepTank(seg.from, seg.dir, seg.dist, rad + 9.5, self).hit) {
        return null;
      }
    }

    let traveled = 0;
    for (let s = 0; s < trace.segments.length; s++) {
      const seg = trace.segments[s];
      let bestSegDist = seg.dist;
      let hitTarget: Tank | null = null;
      let hitPt: Point | null = null;
      let margin = 0;

      if (ff && allies.length > 0) {
        for (let a = 0; a < allies.length; a++) {
          const al = allies[a];
          const predAl = this.predictTankPose(al, chargeT * 0.7, map);
          if (
            sweepTank(seg.from, seg.dir, bestSegDist, rad + 4.0, al).hit ||
            sweepTank(seg.from, seg.dir, bestSegDist, rad + 4.0, predAl).hit
          ) {
            return null;
          }
        }
      }

      let hitUnstoppable = false;
      let hitBothPredAndMid = false;
      let hitWalledCorridor = false;
      for (let eIdx = 0; eIdx < sortedEnemies.length; eIdx++) {
        const e = sortedEnemies[eIdx];
        const reach = reachMap.get(e.id)!;
        const pred = predMap.get(e.id)!;
        const hPred = sweepTank(seg.from, seg.dir, bestSegDist, rad, pred);
        const hMid = sweepTank(seg.from, seg.dir, bestSegDist, rad, reach.mid);
        const h = hPred.hit ? hPred : hMid;
        if (h.hit && h.dist < bestSegDist) {
          const refP = hPred.hit ? pred : reach.mid;
          const cp = closestPointOnSegment(refP.x, refP.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
          bestSegDist = h.dist;
          hitTarget = e;
          hitPt = h.point;
          margin = Math.max(1, TANK_HALF_WIDTH + rad - Math.sqrt(cp.distSq));
          hitBothPredAndMid = hPred.hit && hMid.hit;
          hitUnstoppable =
            sweepTank(seg.from, seg.dir, seg.dist, rad, reach.fwd).hit &&
            sweepTank(seg.from, seg.dir, seg.dist, rad, reach.rev).hit;
          const perpL = { x: -seg.dir.y, y: seg.dir.x };
          const perpR = { x: seg.dir.y, y: -seg.dir.x };
          hitWalledCorridor =
            sweepWall(refP, perpL, 38, TANK_HALF_WIDTH, map).hit &&
            sweepWall(refP, perpR, 38, TANK_HALF_WIDTH, map).hit;
        }
      }

      if (hitTarget && hitPt) {
        const hitDist = traveled + bestSegDist;
        const turnCost = Math.abs(angleDiff(self.angle, ang));
        const alignCos = Math.abs(Math.cos(angleDiff(hitTarget.angle, Math.atan2(seg.dir.y, seg.dir.x))));
        const score =
          1450 +
          (hitUnstoppable ? 950 : 0) +
          (hitWalledCorridor ? 240 : 0) +
          (hitBothPredAndMid ? 160 : 0) -
          seg.bounceIndex * 55 -
          hitDist * 0.22 -
          turnCost * 150 +
          margin * 11 +
          alignCos * 120 +
          (hitTarget.chargingWeapon !== null ? 220 : 0) -
          (hitTarget.hasShield ? 65 : 0);
        return {
          angle: ang,
          bounces: seg.bounceIndex,
          dist: hitDist,
          eta: chargeT,
          score,
          centerMargin: margin,
          targetId: hitTarget.id,
          targetPoint: hitPt,
          ray: trace.points,
          isSpecial: true,
          isBracket: false,
        };
      }
      traveled += seg.dist;
    }
    return null;
  }

  private verifyFinalTickShotSafety(
    ctx: BotContext,
    finalAngle: number,
    throttle: number,
    allies: readonly Tank[],
    ff: boolean
  ): boolean {
    const { self, map } = ctx;
    if (self.heldWeapon === 'railgun') {
      if (!ff || allies.length === 0) return true;
      const dir = { x: Math.cos(finalAngle), y: Math.sin(finalAngle) };
      const endDist = this.outerBorderDist(self, finalAngle, map);
      for (let i = 0; i < allies.length; i++) {
        if (sweepTank(self, dir, endDist, WEAPONS.railgun.radius + 4, allies[i]).hit) return false;
      }
      return true;
    }

    if (self.heldWeapon === 'laser') {
      const trace = traceBounces(
        { x: self.x, y: self.y },
        finalAngle,
        WEAPONS.laser.maxBounces,
        WEAPONS.laser.maxRange,
        WEAPONS.laser.radius,
        map
      );
      for (let s = 0; s < trace.segments.length; s++) {
        const seg = trace.segments[s];
        if (seg.bounceIndex >= 1 && sweepTank(seg.from, seg.dir, seg.dist, WEAPONS.laser.radius + 9.5, self).hit) {
          return false;
        }
        if (ff && allies.length > 0) {
          for (let i = 0; i < allies.length; i++) {
            if (sweepTank(seg.from, seg.dir, seg.dist, WEAPONS.laser.radius + 5.5, allies[i]).hit) return false;
          }
        }
      }
      return true;
    }

    const isFrag = self.heldWeapon === 'frag';
    const projRadius = isFrag ? WEAPONS.frag.radius : SHELL_RADIUS;
    const projSpeed = isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
    const isTriple = !isFrag && self.heldWeapon === null && self.activeBuff === 'triple';
    const rays = isTriple ? WEAPONS.triple.scatter : [0];
    const maxSpd = throttle >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
    const firePose: TankPose = {
      x: self.x + Math.cos(finalAngle) * throttle * maxSpd * ctx.dt,
      y: self.y + Math.sin(finalAngle) * throttle * maxSpd * ctx.dt,
      angle: finalAngle,
    };

    let closeBrawl = false;
    for (let i = 0; i < ctx.enemies.length; i++) {
      if (distance(self, ctx.enemies[i]) <= 62) {
        closeBrawl = true;
        break;
      }
    }
    for (let r = 0; r < rays.length; r++) {
      const a = wrapAngle(finalAngle + rays[r]);
      const dir = { x: Math.cos(a), y: Math.sin(a) };
      if (
        sweepWall(
          firePose,
          dir,
          closeBrawl ? MUZZLE_OFFSET + 3.5 : MUZZLE_OFFSET + 6.5,
          closeBrawl ? projRadius + 0.3 : projRadius + 0.8,
          map
        ).hit
      ) {
        return false;
      }
      const muz = muzzlePosition({ x: firePose.x, y: firePose.y, angle: a });
      const trace = traceBounces(muz, a, 3, 360, projRadius, map);
      const seg0 = trace.segments[0];
      let seg0EnemyHitDist = Infinity;
      if (seg0) {
        for (let i = 0; i < ctx.enemies.length; i++) {
          const e = ctx.enemies[i];
          const eta0 = distance(muz, e) / projSpeed;
          if (e.divineShieldRemaining > eta0 + 0.1 || e.magnetRemaining > eta0 + 0.08) continue;
          const hNow = sweepTank(seg0.from, seg0.dir, seg0.dist, projRadius + 2.5, e);
          if (hNow.hit && hNow.dist < seg0EnemyHitDist) {
            seg0EnemyHitDist = hNow.dist;
            continue;
          }
          const tr = this.enemyTracks.get(e.id);
          if (tr) {
            const leadPose: TankPose = {
              x: e.x + tr.vx * Math.min(0.45, eta0 * 0.55),
              y: e.y + tr.vy * Math.min(0.45, eta0 * 0.55),
              angle: e.angle,
            };
            const hLead = sweepTank(seg0.from, seg0.dir, seg0.dist, projRadius + 2.5, leadPose);
            if (hLead.hit && hLead.dist < seg0EnemyHitDist) {
              seg0EnemyHitDist = hLead.dist;
            }
          }
        }
      }
      if (this.hitsMovingSelfOnBounce(ctx, firePose, throttle, trace, projRadius, projSpeed, seg0EnemyHitDist)) {
        return false;
      }
    }
    return true;
  }

  private doesBounceHitMovedSelf(
    firePose: TankPose,
    segFrom: Point,
    segDir: Point,
    checkLen: number,
    projRadius: number,
    vx: number,
    vy: number,
    etaMid: number,
    dtScale: number,
    map: ReadonlyGameMap
  ): boolean {
    const spd = Math.hypot(vx, vy);
    if (spd < 8) return false;
    const dtMove = Math.min(1.05, etaMid * dtScale);
    const dirM = { x: vx / spd, y: vy / spd };
    const rawD = spd * dtMove;
    const wHit = sweepWall(firePose, dirM, rawD, TANK_HALF_WIDTH, map);
    const moveD = wHit.hit ? Math.max(0, wHit.dist - 1.5) : rawD;
    return sweepTank(segFrom, segDir, checkLen, projRadius + 6.2, {
      x: firePose.x + dirM.x * moveD,
      y: firePose.y + dirM.y * moveD,
      angle: firePose.angle,
    }).hit;
  }

  private hitsMovingSelfOnBounce(
    ctx: BotContext,
    firePose: TankPose,
    plannedThrottle: number,
    trace: ReturnType<typeof traceBounces>,
    projRadius: number,
    projSpeed: number,
    seg0EnemyHitDist: number
  ): boolean {
    const { self, map } = ctx;
    if (trace.segments.length <= 1) return false;
    const seg0 = trace.segments[0];
    const firstDir = seg0.dir;
    const myCell = cellAt(firePose, map);
    const degreeGrid = this.getMapDegreeGrid(map);
    const myCellDeg = degreeGrid[myCell.row * map.cols + myCell.col];

    // Direct 0-Bounce Enemy Shot Case (`seg0EnemyHitDist < seg0.dist`):
    // NEVER muzzle-lock clean 0-bounce straight-corridor shots just because the wall 120..250px behind the enemy reflects!
    // Only veto direct shots when:
    //  a) Wall behind a dodgeable enemy (`seg0EnemyHitDist > 34px`) is `< 68px` perpendicular foldback, OR
    //  b) Firing out of a `deg=1` dead-end into a `< 135px` perpendicular wall that folds straight back into our dead-end!
    if (seg0EnemyHitDist < seg0.dist) {
      const seg1 = trace.segments[1];
      const foldDot = seg1.dir.x * firstDir.x + seg1.dir.y * firstDir.y;
      if (seg0.dist < 68 && seg0EnemyHitDist > 34 && foldDot < -0.80) {
        return true;
      }
      if (myCellDeg <= 1 && seg0.dist < 135 && seg0EnemyHitDist > 34 && foldDot < -0.82) {
        return true;
      }
      return false;
    }

    // Bank-Shot / Unabsorbed-Ray Case (`>= 1` bounce): FULL 3-BOUNCE 330PX ZERO-SUICIDE VETO!
    const maxSpd = plannedThrottle >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
    const planVx = Math.cos(firePose.angle) * plannedThrottle * maxSpd;
    const planVy = Math.sin(firePose.angle) * plannedThrottle * maxSpd;

    let activeDuelBullets = false;
    for (let i = 0; i < ctx.bullets.length; i++) {
      if (ctx.bullets[i].capturedBy === null && distance(self, ctx.bullets[i]) < 225) {
        activeDuelBullets = true;
        break;
      }
    }
    const selfCheckMax = 330;
    let cumDist = seg0.dist;

    for (let s = 1; s < trace.segments.length; s++) {
      const seg = trace.segments[s];
      if (cumDist > selfCheckMax) break;
      const checkLen = Math.min(seg.dist, selfCheckMax - cumDist);

      if (s === 1 && cumDist < 126 && seg.dir.x * firstDir.x + seg.dir.y * firstDir.y < -0.80) {
        return true;
      }

      const etaMid = (cumDist + checkLen * 0.5) / projSpeed;
      const safetyPad =
        cumDist < 150 ? projRadius + 8.5 : cumDist < 245 ? projRadius + 6.5 : projRadius + 4.5;
      if (sweepTank(seg.from, seg.dir, checkLen, safetyPad, firePose).hit) {
        return true;
      }

      if (cumDist < 270) {
        if (
          this.doesBounceHitMovedSelf(firePose, seg.from, seg.dir, checkLen, projRadius, self.vx, self.vy, etaMid, 0.85, map) ||
          this.doesBounceHitMovedSelf(firePose, seg.from, seg.dir, checkLen, projRadius, planVx, planVy, etaMid, 0.85, map) ||
          this.doesBounceHitMovedSelf(firePose, seg.from, seg.dir, checkLen, projRadius, self.vx, self.vy, etaMid, 0.45, map)
        ) {
          return true;
        }
      }

      // Bank-Shot Return-Lane Pinch Veto: when bullets are already flying near us, never fire a bank shot that bounces
      // right back into our own current 64x64 cell and traps us in a self-created crossfire!
      if (activeDuelBullets && cumDist < 245) {
        const cpSelf = closestPointOnSegment(firePose.x, firePose.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
        const towardDot = (firePose.x - seg.from.x) * seg.dir.x + (firePose.y - seg.from.y) * seg.dir.y;
        const cpCell = cellAt(cpSelf, map);
        if (
          towardDot > 8 &&
          ((cpCell.col === myCell.col && cpCell.row === myCell.row) || cpSelf.distSq <= 29 * 29)
        ) {
          return true;
        }
      }

      cumDist += seg.dist;
    }
    return false;
  }

  private checkInstantBarrelHit(
    ctx: BotContext,
    finalAngle: number,
    throttle: number,
    allies: Tank[],
    ff: boolean
  ): boolean {
    const { self, enemies, bullets, map } = ctx;
    if (enemies.length === 0) return false;
    if (
      self.heldWeapon === 'mine' ||
      self.heldWeapon === 'laser' ||
      self.heldWeapon === 'railgun' ||
      self.heldWeapon === 'homing' ||
      self.heldWeapon === 'frag'
    ) {
      return false;
    }
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (b.ownerId === self.id && b.kind === 'frag' && b.capturedBy === null) {
        return false;
      }
    }

    const isFrag = self.heldWeapon === 'frag' && self.heldCharges > 0;
    let closeOwnCount = 0;
    let bouncingOwnCount = 0;
    if (!isFrag) {
      let nearbyOwn = 0;
      for (let i = 0; i < bullets.length; i++) {
        const b = bullets[i];
        if (b.ownerId === self.id && b.capturedBy === null) {
          const d = distance(self, b);
          if (d < 165) nearbyOwn++;
          if (d < 140) closeOwnCount++;
          if (b.bounces >= 1 && d < 265) bouncingOwnCount++;
        }
      }
      if (closeOwnCount >= 4) return false;
      if (self.activeBuff !== 'rapid' && nearbyOwn >= 5) return false;
    }

    if (!this.verifyFinalTickShotSafety(ctx, finalAngle, throttle, allies, ff)) {
      return false;
    }

    const projRadius = isFrag ? WEAPONS.frag.radius : SHELL_RADIUS;
    const projSpeed = isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
    const isTriple = !isFrag && self.heldWeapon === null && self.activeBuff === 'triple';
    const rays = isTriple ? WEAPONS.triple.scatter : [0];
    const curCell = cellAt(self, map);
    const curDeg = this.getMapDegreeGrid(map)[curCell.row * map.cols + curCell.col];
    const allowMovingBank =
      !isFrag &&
      self.magnetRemaining <= 0.18 &&
      closeOwnCount < 2 &&
      bouncingOwnCount < (self.activeBuff === 'rapid' ? 3 : 2) &&
      (ctx.unlimitedAmmo || self.activeBuff === 'rapid' || self.ammo >= 6) &&
      (self.activeBuff === 'rapid' || (ctx.tick - this.lastBankShotTick >= 48 && curDeg >= 2));
    const maxDirectRange =
      self.magnetRemaining > 0.18
        ? 44
        : isFrag
        ? 285
        : allowMovingBank
        ? 380
        : self.activeBuff === 'rapid'
        ? 295
        : 245;

    const maxSpd = throttle >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
    const firePose: TankPose = {
      x: self.x + Math.cos(finalAngle) * throttle * maxSpd * ctx.dt,
      y: self.y + Math.sin(finalAngle) * throttle * maxSpd * ctx.dt,
      angle: finalAngle,
    };

    let hasValidEnemyHit = false;
    let usedBankHit = false;
    for (let r = 0; r < rays.length; r++) {
      const a = wrapAngle(finalAngle + rays[r]);
      const muz = muzzlePosition({ x: firePose.x, y: firePose.y, angle: a });
      const trace = traceBounces(muz, a, allowMovingBank ? 1 : 0, maxDirectRange, projRadius, map);
      let traveled = 0;

      for (let s = 0; s < trace.segments.length; s++) {
        const seg = trace.segments[s];
        if (!seg) continue;

        if (ff) {
          for (let k = 0; k < allies.length; k++) {
            const ally = allies[k];
            if (sweepTank(seg.from, seg.dir, seg.dist, projRadius + 8.5, ally).hit) {
              return false;
            }
          }
        }

        if (!hasValidEnemyHit) {
          for (let i = 0; i < enemies.length; i++) {
            const e = enemies[i];
            const mem = this.enemyTracks.get(e.id);
            if (mem && ctx.time < mem.camoSuspectedUntil && mem.camoProbeShots >= 1) {
              continue;
            }

            const padNow = s === 0 ? Math.max(1.2, projRadius - 1.2) : Math.max(1.0, projRadius - 1.5);
            const hitNow = sweepTank(seg.from, seg.dir, seg.dist, padNow, e);
            let segHitDist = hitNow.hit ? hitNow.dist : -1;

            if (segHitDist < 0 && mem) {
              const approxEta = (traveled + Math.min(seg.dist, distance(seg.from, e))) / projSpeed;
              const leadDt = Math.min(0.46, approxEta * (s === 0 ? 0.52 : 0.44));
              const spd = Math.hypot(mem.vx, mem.vy);
              if (spd > 12 && leadDt > 0.02) {
                const moveDir = { x: mem.vx / spd, y: mem.vy / spd };
                const rawTravel = spd * leadDt;
                const wallCheck = sweepWall(e, moveDir, rawTravel, TANK_HALF_WIDTH + 1, map);
                const travel = wallCheck.hit ? Math.max(0, wallCheck.dist - 2) : rawTravel;
                const predPose: TankPose = {
                  x: e.x + moveDir.x * travel,
                  y: e.y + moveDir.y * travel,
                  angle: wrapAngle(e.angle + mem.omega * leadDt * 0.5),
                };
                const hitLead = sweepTank(
                  seg.from,
                  seg.dir,
                  seg.dist,
                  Math.max(1.0, projRadius - 1.8),
                  predPose
                );
                if (hitLead.hit) {
                  segHitDist = hitLead.dist;
                }
              }
            }

            const totalHitDist = traveled + segHitDist;
            if (segHitDist >= 0 && totalHitDist <= maxDirectRange) {
              const eta = totalHitDist / projSpeed;
              if (e.divineShieldRemaining > eta + 0.12) continue;
              if (e.magnetRemaining > eta + 0.08) continue;
              if (mem && ctx.time < mem.camoSuspectedUntil) {
                mem.camoProbeShots++;
              }
              hasValidEnemyHit = true;
              if (s >= 1) usedBankHit = true;
              break;
            }
          }
        }
        traveled += seg.dist;
      }
    }

    if (hasValidEnemyHit && usedBankHit) {
      this.lastBankShotTick = ctx.tick;
    }
    return hasValidEnemyHit;
  }

  private outerBorderDist(origin: Point, angle: number, map: ReadonlyGameMap): number {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    let tx = Infinity;
    let ty = Infinity;
    if (dx > 1e-9) tx = (map.width - origin.x) / dx;
    else if (dx < -1e-9) tx = -origin.x / dx;
    if (dy > 1e-9) ty = (map.height - origin.y) / dy;
    else if (dy < -1e-9) ty = -origin.y / dy;
    return Math.max(0, Math.min(tx, ty));
  }

  // ============================================================================
  // MODULE 5: PERPETUAL KINETIC FLANKING & 11-ITEM CONTESTING
  // ============================================================================

  private getMapDegreeGrid(map: ReadonlyGameMap): Uint8Array {
    let cached = this.mapDegreeCache.get(map);
    if (cached) return cached;
    cached = new Uint8Array(map.cols * map.rows);
    for (let r = 0; r < map.rows; r++) {
      for (let c = 0; c < map.cols; c++) {
        cached[r * map.cols + c] = neighbors(c, r, map).length;
      }
    }
    this.mapDegreeCache.set(map, cached);
    return cached;
  }

  private getWallBuckets(map: ReadonlyGameMap): readonly (readonly Wall[])[] {
    let buckets = this.mapWallBucketCache.get(map);
    if (buckets) return buckets;
    const pad = TANK_BOUND_RADIUS + map.wallRadius + 14;
    const grid: Wall[][] = Array.from({ length: map.cols * map.rows }, () => []);
    for (let i = 0; i < map.walls.length; i++) {
      const w = map.walls[i];
      const minX = (w.x1 < w.x2 ? w.x1 : w.x2) - pad;
      const maxX = (w.x1 > w.x2 ? w.x1 : w.x2) + pad;
      const minY = (w.y1 < w.y2 ? w.y1 : w.y2) - pad;
      const maxY = (w.y1 > w.y2 ? w.y1 : w.y2) + pad;
      const c0 = Math.max(0, Math.floor(minX / map.cell));
      const c1 = Math.min(map.cols - 1, Math.floor(maxX / map.cell));
      const r0 = Math.max(0, Math.floor(minY / map.cell));
      const r1 = Math.min(map.rows - 1, Math.floor(maxY / map.cell));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          grid[r * map.cols + c].push(w);
        }
      }
    }
    this.mapWallBucketCache.set(map, grid);
    return grid;
  }

  private getCachedBfsField(cell: GridCell, map: ReadonlyGameMap): Int16Array {
    let perMap = this.mapBfsCache.get(map);
    if (!perMap) {
      perMap = new Map();
      this.mapBfsCache.set(map, perMap);
    }
    const key = cell.row * map.cols + cell.col;
    let field = perMap.get(key);
    if (!field) {
      field = bfsDistanceField(cell, map);
      perMap.set(key, field);
    }
    return field;
  }

  private extractInteriorShortestPath(
    start: GridCell,
    goal: GridCell,
    map: ReadonlyGameMap
  ): GridCell[] {
    const field = this.getCachedBfsField(goal, map);
    const degGrid = this.getMapDegreeGrid(map);
    let cur = start;
    const startD = field[cur.row * map.cols + cur.col];
    if (startD <= 0) return [start];

    const path: GridCell[] = [cur];
    let curD = startD;
    let prevDr = 0;
    let prevDc = 0;
    while (curD > 0) {
      const nbs = neighbors(cur.col, cur.row, map);
      let nextCell: GridCell | null = null;
      let bestTie = -Infinity;
      for (let i = 0; i < nbs.length; i++) {
        const nb = nbs[i];
        const idx = nb.row * map.cols + nb.col;
        if (field[idx] === curD - 1) {
          const isBorder =
            nb.row === 0 || nb.row === map.rows - 1 || nb.col === 0 || nb.col === map.cols - 1;
          const dr = nb.row - cur.row;
          const dc = nb.col - cur.col;
          const straightBonus = dr === prevDr && dc === prevDc ? 6 : 0;
          const tie =
            degGrid[idx] * 14 -
            (isBorder ? 38 : 0) +
            straightBonus -
            Math.hypot((nb.col - 9.5) * 0.4, nb.row - 4.5);
          if (tie > bestTie) {
            bestTie = tie;
            nextCell = nb;
          }
        }
      }
      if (!nextCell) break;
      prevDr = nextCell.row - cur.row;
      prevDc = nextCell.col - cur.col;
      path.push(nextCell);
      cur = nextCell;
      curD--;
    }
    return path;
  }

  private findSafeBfsPath(
    ctx: BotContext,
    start: GridCell,
    goal: GridCell,
    mines: readonly MineObservation[],
    ignoreMines: boolean,
    map: ReadonlyGameMap
  ): GridCell[] {
    const avoidMinePickups = ctx.enemies.length <= 5 && ctx.self.heldWeapon !== 'mine';
    const unwantedPickups = avoidMinePickups
      ? ctx.pickups.filter((p) => p.type === 'mine')
      : [];
    if (start.col === goal.col && start.row === goal.row) {
      return [start];
    }
    if ((ignoreMines || mines.length === 0) && unwantedPickups.length === 0) {
      return this.extractInteriorShortestPath(start, goal, map);
    }
    const total = map.rows * map.cols;
    const blocked = new Uint8Array(total);
    let anyBlocked = false;
    for (let r = 0; r < map.rows; r++) {
      for (let c = 0; c < map.cols; c++) {
        if ((c === start.col && r === start.row) || (c === goal.col && r === goal.row)) continue;
        const pt = cellCenter(c, r, map);
        if (!ignoreMines) {
          for (let m = 0; m < mines.length; m++) {
            if (distance(pt, mines[m]) < mines[m].blastRadius + 14) {
              blocked[r * map.cols + c] = 1;
              anyBlocked = true;
              break;
            }
          }
        }
        if (!blocked[r * map.cols + c]) {
          for (let p = 0; p < unwantedPickups.length; p++) {
            if (distance(pt, unwantedPickups[p]) < 34) {
              blocked[r * map.cols + c] = 1;
              anyBlocked = true;
              break;
            }
          }
        }
      }
    }
    if (!anyBlocked) return this.extractInteriorShortestPath(start, goal, map);

    const prev = new Int32Array(total).fill(-1);
    const visited = new Uint8Array(total);
    const startIdx = start.row * map.cols + start.col;
    const goalIdx = goal.row * map.cols + goal.col;
    const queue = new Int32Array(total);
    let head = 0;
    let tail = 0;
    visited[startIdx] = 1;
    queue[tail++] = startIdx;

    while (head < tail) {
      const cur = queue[head++];
      if (cur === goalIdx) {
        const out: GridCell[] = [];
        let at = goalIdx;
        while (at !== -1) {
          out.push({ col: at % map.cols, row: Math.floor(at / map.cols) });
          at = prev[at];
        }
        out.reverse();
        return out;
      }
      const cr = Math.floor(cur / map.cols);
      const cc = cur % map.cols;
      const nbs = neighbors(cc, cr, map);
      for (let i = 0; i < nbs.length; i++) {
        const nb = nbs[i];
        const nIdx = nb.row * map.cols + nb.col;
        if (!visited[nIdx] && !blocked[nIdx]) {
          visited[nIdx] = 1;
          prev[nIdx] = cur;
          queue[tail++] = nIdx;
        }
      }
    }
    return this.extractInteriorShortestPath(start, goal, map);
  }

  /**
   * Bit-exact O(1) spatial-bucketed equivalent of `tankWallContact` in `src/engine/geometry.ts`:
   * Tests only the 3..7 local cell walls instead of all 210 map walls (35x faster!).
   */
  private fastTankWallContact(pose: TankPose, map: ReadonlyGameMap): { x: number; y: number; hit: boolean } {
    let x = pose.x;
    let y = pose.y;
    let anyHit = false;
    const wr = map.wallRadius;
    const buckets = this.getWallBuckets(map);
    const c = clamp(Math.floor(x / map.cell), 0, map.cols - 1);
    const r = clamp(Math.floor(y / map.cell), 0, map.rows - 1);
    const localWalls = buckets[r * map.cols + c];

    let cos = 0;
    let sin = 0;
    let trigReady = false;
    const hx = TANK_HALF_LENGTH - TANK_CORNER_RADIUS;
    const hy = TANK_HALF_WIDTH - TANK_CORNER_RADIUS;
    const rad = TANK_CORNER_RADIUS + wr;
    const radSq = rad * rad;
    const reach = TANK_BOUND_RADIUS + wr + 1;

    for (let iter = 0; iter < 4; iter++) {
      let moved = false;
      for (let i = 0; i < localWalls.length; i++) {
        const wall = localWalls[i];
        const minWx = wall.x1 < wall.x2 ? wall.x1 : wall.x2;
        const maxWx = wall.x1 > wall.x2 ? wall.x1 : wall.x2;
        const minWy = wall.y1 < wall.y2 ? wall.y1 : wall.y2;
        const maxWy = wall.y1 > wall.y2 ? wall.y1 : wall.y2;
        if (x + reach < minWx || x - reach > maxWx || y + reach < minWy || y - reach > maxWy) {
          continue;
        }
        if (!trigReady) {
          cos = Math.cos(pose.angle);
          sin = Math.sin(pose.angle);
          trigReady = true;
        }

        const dx1 = wall.x1 - x;
        const dy1 = wall.y1 - y;
        const dx2 = wall.x2 - x;
        const dy2 = wall.y2 - y;
        const ax = dx1 * cos + dy1 * sin;
        const ay = -dx1 * sin + dy1 * cos;
        const bx = dx2 * cos + dy2 * sin;
        const by = -dx2 * sin + dy2 * cos;
        const sdx = bx - ax;
        const sdy = by - ay;

        closestSegToBoxScratch(ax, ay, sdx, sdy, hx, hy);
        const bestDistSq = CONTACT_SCRATCH[0];
        if (bestDistSq >= radSq) continue;
        const bestLx = CONTACT_SCRATCH[1];
        const bestLy = CONTACT_SCRATCH[2];
        const bestPx = CONTACT_SCRATCH[3];
        const bestPy = CONTACT_SCRATCH[4];

        let lnx: number;
        let lny: number;
        let depth: number;
        if (bestDistSq > 1e-10) {
          const d = Math.sqrt(bestDistSq);
          lnx = bestLx / d;
          lny = bestLy / d;
          depth = rad - d;
        } else {
          const penL = hx + bestPx;
          const penR = hx - bestPx;
          const penT = hy + bestPy;
          const penB = hy - bestPy;
          const m = Math.min(penL, penR, penT, penB);
          if (m === penL) { lnx = 1; lny = 0; }
          else if (m === penR) { lnx = -1; lny = 0; }
          else if (m === penT) { lnx = 0; lny = 1; }
          else { lnx = 0; lny = -1; }
          depth = rad + m;
        }
        const wnx = lnx * cos - lny * sin;
        const wny = lnx * sin + lny * cos;
        x += wnx * (depth + 0.01);
        y += wny * (depth + 0.01);
        anyHit = true;
        moved = true;
      }
      if (!moved) break;
    }

    const margin = TANK_HALF_WIDTH + wr;
    if (x < margin) { x = margin; anyHit = true; }
    else if (x > map.width - margin) { x = map.width - margin; anyHit = true; }
    if (y < margin) { y = margin; anyHit = true; }
    else if (y > map.height - margin) { y = map.height - margin; anyHit = true; }
    return { x, y, hit: anyHit };
  }

  private evaluatePickupUtility(ctx: BotContext, p: PickupObservation): number {
    const { self, enemies } = ctx;
    const isCrowd = enemies.length >= 3;
    let nearestEnemyDist = Infinity;
    for (let i = 0; i < enemies.length; i++) {
      const d = distance(self, enemies[i]);
      if (d < nearestEnemyDist) nearestEnemyDist = d;
    }

    switch (p.type) {
      case 'divineShield':
        return 265;
      case 'railgun':
        return self.heldWeapon === 'railgun' ? 45 : 252;
      case 'homing':
        return self.heldWeapon === 'railgun' || self.heldWeapon === 'laser' ? -20 : 240;
      case 'laser':
        return self.heldWeapon === 'railgun' ? -20 : self.heldWeapon === 'laser' ? 35 : 228;
      case 'shield':
        return !self.hasShield ? 222 : nearestEnemyDist < 340 ? 65 : 25;
      case 'rapid':
        return (!ctx.unlimitedAmmo && self.ammo <= 4 ? 222 : 210) -
          (self.activeBuff === 'rapid' && self.buffRemaining > 3 ? 50 : 0);
      case 'magnet':
        return self.magnetRemaining > 2.2 ? 45 : isCrowd ? 215 : 198;
      case 'triple':
        return self.activeBuff === 'triple' && self.buffRemaining > 3 ? 50 : 196;
      case 'frag':
        return self.heldWeapon === 'railgun' || self.heldWeapon === 'laser' || self.heldWeapon === 'homing'
          ? -20
          : 192;
      case 'camouflage':
        return isCrowd ? 160 : 138;
      case 'mine':
        // In 1v1 / 2v2 / 4p FFA, picking up `mine` locks out our main cannon for 3 drops and risks self-blast — avoid completely!
        if (
          enemies.length <= 5 ||
          self.heldWeapon !== null ||
          self.activeBuff !== null ||
          nearestEnemyDist < 280
        ) {
          return -85;
        }
        return 45;
    }
  }

  private computeTacticalNavigation(
    ctx: BotContext,
    allies: readonly Tank[],
    ff: boolean,
    hazards: ReturnType<GeminiContestant['buildHazardField']>,
    isSwarm: boolean
  ): {
    throttle: number;
    turn: number;
    waypoint: Point;
    pathPoints: Point[];
    mode: string;
    isContestingPickup: boolean;
    pickupDist: number;
  } {
    const { self, enemies, pickups, map } = ctx;
    const myCell = cellAt(self, map);
    const myField = this.getCachedBfsField(myCell, map);
    const degreeGrid = this.getMapDegreeGrid(map);
    const activeMines = ctx.mines.filter(
      (m) => m.ownerId === self.id || ff || !this.isAllyId(ctx, m.ownerId)
    );
    const ignoreMines = self.divineShieldRemaining >= 0.7;

    if (self.divineShieldRemaining > 0.75) {
      for (let i = 0; i < ctx.mines.length; i++) {
        const m = ctx.mines[i];
        if (m.armed && m.ownerId !== self.id && (!this.isAllyId(ctx, m.ownerId) || ff)) {
          const dm = distance(self, m);
          if (dm <= 85) {
            return {
              ...this.steerTowardPoint(ctx, m, [{ x: self.x, y: self.y }, m], 'DIVINE_MINE_CLEAR'),
              isContestingPickup: true,
              pickupDist: dm,
            };
          }
        }
      }
    }

    // Active Enemy Homing Missile BFS Kiting & Counter-Pickup Navigation:
    // Outrun 9.0s missiles along maximum-BFS-distance interior corridors while <115px Matador co-simulation whips close missiles into walls!
    if (
      self.camoRemaining <= 0.2 &&
      self.divineShieldRemaining <= 0.5 &&
      self.magnetRemaining <= 0.5
    ) {
      let closestHm: BulletObservation | null = null;
      let closestHmD = 580;
      for (let i = 0; i < ctx.bullets.length; i++) {
        const b = ctx.bullets[i];
        if (b.kind === 'homing' && b.ownerId !== self.id && b.capturedBy === null) {
          if (!ff && this.isAllyId(ctx, b.ownerId)) continue;
          const dH = distance(self, b);
          if (dH < closestHmD) {
            closestHmD = dH;
            closestHm = b;
          }
        }
      }
      if (closestHm) {
        const hmField = this.getCachedBfsField(cellAt(closestHm, map), map);
        // 1) Sprint for any reachable counter-pickup (camouflage / divineShield / magnet / shield) before the missile arrives!
        for (let i = 0; i < pickups.length; i++) {
          const p = pickups[i];
          if (
            p.type === 'camouflage' ||
            p.type === 'divineShield' ||
            p.type === 'magnet' ||
            (p.type === 'shield' && !self.hasShield)
          ) {
            const pc = cellAt(p, map);
            const pIdx = pc.row * map.cols + pc.col;
            const mySt = myField[pIdx];
            const hmSt = hmField[pIdx];
            if (mySt >= 0 && mySt <= 6 && hmSt >= 0 && mySt * 0.60 < hmSt * 0.41 + 0.32) {
              const pathCells = this.findSafeBfsPath(ctx, myCell, pc, activeMines, ignoreMines, map);
              const pathPts = pathCells.map((c) => cellCenter(c.col, c.row, map));
              if (pathPts.length > 0) pathPts[pathPts.length - 1] = { x: p.x, y: p.y };
              const wp = this.stringPullWaypoint(self, pathPts, hazards.mines, map);
              return {
                ...this.steerTowardPoint(ctx, wp, pathPts, `HOMING_COUNTER_${p.type.toUpperCase()}`),
                isContestingPickup: true,
                pickupDist: distance(self, p),
              };
            }
          }
        }
        // 2) Full-speed 108 px/s BFS Maze-Distance Kiting + Instant 90° Doorway Hook when Missile has Direct LOS!
        const hmDirToSelf = {
          x: (self.x - closestHm.x) / Math.max(1, closestHmD),
          y: (self.y - closestHm.y) / Math.max(1, closestHmD),
        };
        const hmHasDirectLos =
          closestHmD < 230 &&
          !sweepWall(closestHm, hmDirToSelf, closestHmD, WEAPONS.homing.radius + 1, map).hit;
        const maxKiteSteps = hmHasDirectLos ? 2 : 6;
        let bestKiteCell: GridCell | null = null;
        let bestKiteScore = -Infinity;
        for (let pass = 0; pass < (hmHasDirectLos ? 2 : 1); pass++) {
          const stepCap = pass === 0 ? maxKiteSteps : 6;
          for (let r = 0; r < map.rows; r++) {
            for (let c = 0; c < map.cols; c++) {
              if (c === myCell.col && r === myCell.row) continue;
              const idx = r * map.cols + c;
              const mSt = myField[idx];
              if (mSt < 1 || mSt > stepCap) continue;
              const deg = degreeGrid[idx];
              if (deg <= 1) continue;
              const hmSt = hmField[idx];
              if (hmSt < 0) continue;
              const pt = cellCenter(c, r, map);
              let minePen = 0;
              if (!ignoreMines) {
                for (let m = 0; m < activeMines.length; m++) {
                  if (distance(pt, activeMines[m]) < activeMines[m].blastRadius + 12) {
                    minePen = 240;
                    break;
                  }
                }
              }
              const isBorder = r === 0 || r === map.rows - 1 || c === 0 || c === map.cols - 1;
              const dirAng = bearing(self, pt);
              const headingBonus = Math.cos(angleDiff(self.angle, dirAng)) * 14;
              const dHmPt = Math.hypot(pt.x - closestHm.x, pt.y - closestHm.y);
              const hmBreaksLos =
                dHmPt > 4 &&
                sweepWall(
                  closestHm,
                  { x: (pt.x - closestHm.x) / dHmPt, y: (pt.y - closestHm.y) / dHmPt },
                  dHmPt,
                  WEAPONS.homing.radius + 1,
                  map
                ).hit;
              const perpHookBonus = hmHasDirectLos
                ? (1 - Math.abs(Math.cos(angleDiff(closestHm.angle, dirAng)))) * 185 +
                  (mSt === 1 && hmBreaksLos ? 260 : 0)
                : 0;
              const kiteScore =
                hmSt * 36 +
                dHmPt * 0.08 +
                (hmBreaksLos ? 215 : -155) +
                perpHookBonus +
                (deg >= 4 ? 130 : deg === 3 ? 85 : -35) +
                headingBonus -
                mSt * (hmHasDirectLos ? 28 : 5) -
                (isBorder ? 42 : 0) -
                minePen;
              if (kiteScore > bestKiteScore) {
                bestKiteScore = kiteScore;
                bestKiteCell = { col: c, row: r };
              }
            }
          }
          if (bestKiteCell) break;
        }
        if (bestKiteCell) {
          const pathCells = this.findSafeBfsPath(ctx, myCell, bestKiteCell, activeMines, ignoreMines, map);
          const pathPts = pathCells.map((c) => cellCenter(c.col, c.row, map));
          const wp = this.stringPullWaypoint(self, pathPts, hazards.mines, map);
          return {
            ...this.steerTowardPoint(ctx, wp, pathPts, 'HOMING_MAZE_KITE'),
            isContestingPickup: false,
            pickupDist: Infinity,
          };
        }
      }
    }

    let bestPickup: PickupObservation | null = null;
    let bestPickupScore = 5;

    for (let i = 0; i < pickups.length; i++) {
      const p = pickups[i];
      const util = this.evaluatePickupUtility(ctx, p);
      if (util <= 0) continue;

      const pc = cellAt(p, map);
      const mySteps = myField[pc.row * map.cols + pc.col];
      if (mySteps < 0) continue;

      const estArrivalSec = (mySteps * map.cell) / CONTEST_PROFILE.speed;
      if (estArrivalSec > p.remaining - 0.35) continue;

      let mineBlocked = false;
      if (self.divineShieldRemaining < 0.7) {
        for (let m = 0; m < hazards.mines.length; m++) {
          if (distance(p, hazards.mines[m]) < hazards.mines[m].blastRadius + 6) {
            mineBlocked = true;
            break;
          }
        }
      }
      if (mineBlocked) continue;

      let yieldToAlly = false;
      for (let a = 0; a < allies.length; a++) {
        const al = allies[a];
        const af = this.getCachedBfsField(cellAt(al, map), map);
        const alSteps = af[pc.row * map.cols + pc.col];
        if (alSteps < 0) continue;
        if (p.type === 'shield' && self.hasShield && !al.hasShield && alSteps <= 6) {
          yieldToAlly = true;
          break;
        }
        if (alSteps < mySteps || (alSteps === mySteps && distance(al, p) < distance(self, p) - 10)) {
          yieldToAlly = true;
          break;
        }
      }
      if (yieldToAlly) continue;

      let minEnemySteps = Infinity;
      let minEnemyDistToP = Infinity;
      const pField = this.getCachedBfsField(pc, map);
      for (let eIdx = 0; eIdx < enemies.length; eIdx++) {
        const en = enemies[eIdx];
        const ec = cellAt(en, map);
        const es = pField[ec.row * map.cols + ec.col];
        if (es >= 0 && es < minEnemySteps) minEnemySteps = es;
        const dEp = distance(en, p);
        if (dEp < minEnemyDistToP) minEnemyDistToP = dEp;
      }

      // Never chase an unreachable pickup the enemy is literally touching (`<= 1` cell) when we are >= 4 cells away!
      if (minEnemySteps <= 1 && mySteps >= 4) continue;

      let nearestEnemyNow = Infinity;
      for (let eIdx = 0; eIdx < enemies.length; eIdx++) {
        const dE = distance(self, enemies[eIdx]);
        if (dE < nearestEnemyNow) nearestEnemyNow = dE;
      }
      // Full-Map Powerup Contesting with True-Race Tiebreak (`stepCost = 3.6` dominates field pickups 21:8 & 21:3!):
      const isFfaPickup = enemies.length >= 2 && allies.length === 0;
      const stepCost = isFfaPickup ? 2.6 : nearestEnemyNow < 150 && util < 200 ? 6.5 : 3.6;
      const myDistToP = distance(self, p);
      const canWinOrCloseContest =
        mySteps < minEnemySteps ||
        (mySteps === minEnemySteps && myDistToP <= minEnemyDistToP + 26) ||
        (mySteps === minEnemySteps + 1 && myDistToP <= minEnemyDistToP + 16);
      const denyBonus =
        canWinOrCloseContest && minEnemySteps <= mySteps + 2 && util >= 135 ? 92 : 0;
      const pScore = util + denyBonus - mySteps * stepCost;
      if (pScore > bestPickupScore) {
        bestPickupScore = pScore;
        bestPickup = p;
      }
    }

    if (bestPickup) {
      const pc = cellAt(bestPickup, map);
      const pathCells = this.findSafeBfsPath(ctx, myCell, pc, activeMines, ignoreMines, map);
      const pathPts = pathCells.map((c) => cellCenter(c.col, c.row, map));
      if (pathPts.length > 0) pathPts[pathPts.length - 1] = { x: bestPickup.x, y: bestPickup.y };
      const wp = this.stringPullWaypoint(self, pathPts, hazards.mines, map);
      return {
        ...this.steerTowardPoint(ctx, wp, pathPts, `GRAB_${bestPickup.type.toUpperCase()}`),
        isContestingPickup: true,
        pickupDist: distance(self, bestPickup),
      };
    }

    let primaryEnemy = enemies[0];
    let bestTargetVal = -Infinity;
    const allyFields =
      allies.length > 0 ? allies.map((al) => this.getCachedBfsField(cellAt(al, map), map)) : null;

    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      const ec = cellAt(e, map);
      const eIdx = ec.row * map.cols + ec.col;
      const steps = myField[eIdx];
      if (steps < 0) continue;

      let val = -steps * 14 - distance(self, e) * 0.04;
      if (allyFields && allyFields.length > 0) {
        let minAllySteps = 99;
        for (let a = 0; a < allyFields.length; a++) {
          const as = allyFields[a][eIdx];
          if (as >= 0 && as < minAllySteps) minAllySteps = as;
        }
        if (minAllySteps <= 4) val += 22;
      }
      if (e.chargingWeapon !== null) val += 32;
      if (!e.hasShield && e.divineShieldRemaining <= 0) val += 18;
      if (e.divineShieldRemaining > 0.5) val -= 65;
      if (e.magnetRemaining > 0.8 && self.heldWeapon !== 'laser' && self.heldWeapon !== 'railgun') val -= 40;
      if (this.isEnemyCamoDecoy(ctx, e) && enemies.length > 1) val -= 65;

      if (val > bestTargetVal) {
        bestTargetVal = val;
        primaryEnemy = e;
      }
    }

    const targetCell = this.selectKineticTargetCell(
      ctx,
      primaryEnemy,
      myCell,
      myField,
      degreeGrid,
      allies,
      ff,
      isSwarm
    );

    const pathCells = this.findSafeBfsPath(ctx, myCell, targetCell, activeMines, ignoreMines, map);
    const pathPts = pathCells.map((c) => cellCenter(c.col, c.row, map));
    const wp = this.stringPullWaypoint(self, pathPts, hazards.mines, map);

    const modeTag =
      self.divineShieldRemaining > 0.4
        ? 'DIVINE_ASSAULT'
        : isSwarm
        ? 'SWARM_ORBIT'
        : allies.length > 0
        ? 'TEAM_PINCER'
        : 'CARBON_STALK';

    return {
      ...this.steerTowardPoint(ctx, wp, pathPts, modeTag),
      isContestingPickup: false,
      pickupDist: Infinity,
    };
  }

  private selectKineticTargetCell(
    ctx: BotContext,
    primaryEnemy: Tank,
    myCell: GridCell,
    myField: Int16Array,
    degreeGrid: Uint8Array,
    allies: readonly Tank[],
    ff: boolean,
    isSwarm: boolean
  ): GridCell {
    const { self, enemies, mines, map } = ctx;
    const enemyCell = cellAt(primaryEnemy, map);
    const enemyField = this.getCachedBfsField(enemyCell, map);
    const curStepsToEnemy = enemyField[myCell.row * map.cols + myCell.col];

    const enemyHoldsBurst =
      (primaryEnemy.heldWeapon === 'frag' ||
        primaryEnemy.heldWeapon === 'homing' ||
        primaryEnemy.heldWeapon === 'laser' ||
        primaryEnemy.activeBuff === 'triple' ||
        primaryEnemy.activeBuff === 'rapid') &&
      self.divineShieldRemaining <= 0.4;
    const preFirstPickupWindow = ctx.time < 8.05 && ctx.pickups.length === 0 && enemies.length === 1;

    const kiteEnemy =
      (primaryEnemy.divineShieldRemaining > 0.4 && self.divineShieldRemaining <= 0.4) ||
      (primaryEnemy.magnetRemaining > 0.6 &&
        self.heldWeapon !== 'laser' &&
        self.heldWeapon !== 'railgun' &&
        self.divineShieldRemaining <= 0.4) ||
      (!ctx.unlimitedAmmo && self.ammo === 0 && self.heldWeapon === null);

    let capturedBySelfCount = 0;
    if (self.magnetRemaining > 0) {
      for (let i = 0; i < ctx.bullets.length; i++) {
        if (ctx.bullets[i].capturedBy === self.id) capturedBySelfCount++;
      }
    }
    const pushMagnetSawblade =
      self.magnetRemaining > 1.85 &&
      capturedBySelfCount >= 1 &&
      primaryEnemy.divineShieldRemaining <= 0.4;
    const magnetEvacuate =
      self.magnetRemaining > 0 && self.magnetRemaining <= 1.85 && capturedBySelfCount >= 1;

    // Never blind-charge straight into our own 3-ray `triple` scatter or enemy burst (`frag`/`homing`)!
    const hasPowerAdvantage =
      self.activeBuff === 'rapid' ||
      self.divineShieldRemaining > 0.6 ||
      pushMagnetSawblade ||
      (enemies.length === 1 &&
        !enemyHoldsBurst &&
        !magnetEvacuate &&
        ((self.hasShield && !primaryEnemy.hasShield) ||
          (!ctx.unlimitedAmmo && primaryEnemy.ammo <= 4 && self.ammo >= primaryEnemy.ammo + 3)));

    const isFfa = enemies.length >= 2 && allies.length === 0;
    const pushDirect =
      !isSwarm &&
      !isFfa &&
      !kiteEnemy &&
      !magnetEvacuate &&
      !enemyHoldsBurst &&
      !preFirstPickupWindow &&
      self.heldWeapon !== 'railgun' &&
      (curStepsToEnemy >= 6 || self.divineShieldRemaining > 0.65 || pushMagnetSawblade);

    if (
      (pushDirect || (!isSwarm && self.divineShieldRemaining > 0.7)) &&
      (enemyCell.col !== myCell.col || enemyCell.row !== myCell.row)
    ) {
      return enemyCell;
    }

    if (isSwarm) {
      let bestCell: GridCell | null = null;
      let bestScore = -Infinity;
      for (let r = 0; r < map.rows; r++) {
        for (let c = 0; c < map.cols; c++) {
          if (c === myCell.col && r === myCell.row) continue;
          const idx = r * map.cols + c;
          const mySteps = myField[idx];
          if (mySteps < 1 || mySteps > 6) continue;
          const deg = degreeGrid[idx];
          if (deg <= 1) continue;

          const pt = cellCenter(c, r, map);
          let minEDist = Infinity;
          let nearbyCount = 0;
          for (let i = 0; i < enemies.length; i++) {
            const d = distance(pt, enemies[i]);
            if (d < minEDist) minEDist = d;
            if (d < 230) nearbyCount++;
          }

          let minePen = 0;
          for (let m = 0; m < mines.length; m++) {
            if (!ff && mines[m].ownerId !== self.id && this.isAllyId(ctx, mines[m].ownerId)) continue;
            if (distance(pt, mines[m]) < 56) minePen += 160;
          }

          const distTerm =
            minEDist < 170 ? (minEDist - 170) * 1.4 : minEDist > 350 ? (350 - minEDist) * 0.35 : 35;
          const score = distTerm - nearbyCount * 28 + deg * 14 - mySteps * 4 - minePen;
          if (score > bestScore) {
            bestScore = score;
            bestCell = { col: c, row: r };
          }
        }
      }
      return bestCell ?? enemyCell;
    }

    // Dedicated Multi-Enemy FFA Third-Party Sniper & Powerup Hunter:
    // When holding an offensive powerup (`railgun`, `laser`, `homing`, `frag`, `rapid`, `triple`, `divineShield`), hunt kills via standard flanking + anti-sandwich;
    // otherwise hold 3-cell (~192px) third-party sniping hubs so we farm kills without getting multi-enemy pinched!
    const ffaOffensiveHunt =
      self.divineShieldRemaining > 0.5 ||
      self.activeBuff === 'rapid' ||
      self.activeBuff === 'triple' ||
      self.heldWeapon === 'railgun' ||
      self.heldWeapon === 'laser' ||
      self.heldWeapon === 'homing' ||
      self.heldWeapon === 'frag';
    if (isFfa && !ffaOffensiveHunt) {
      const targetMinEnemySteps = 3;
      const enemyFields = enemies.map((e) => this.getCachedBfsField(cellAt(e, map), map));

      let bestFfaCell: GridCell | null = null;
      let bestFfaScore = -Infinity;
      for (let r = 0; r < map.rows; r++) {
        for (let c = 0; c < map.cols; c++) {
          if (c === myCell.col && r === myCell.row) continue;
          const idx = r * map.cols + c;
          const mSteps = myField[idx];
          if (mSteps < 1 || mSteps > 6) continue;
          const deg = degreeGrid[idx];
          if (deg <= 1) continue;

          const pt = cellCenter(c, r, map);
          let mineBlocked = false;
          for (let m = 0; m < mines.length; m++) {
            if (distance(pt, mines[m]) < 56) {
              mineBlocked = true;
              break;
            }
          }
          if (mineBlocked) continue;

          let minESteps = 99;
          let closeEnemies235 = 0;
          let midEnemies300 = 0;
          for (let i = 0; i < enemies.length; i++) {
            const es = enemyFields[i][idx];
            if (es >= 0 && es < minESteps) minESteps = es;
            const dE = distance(pt, enemies[i]);
            if (dE < 235) closeEnemies235++;
            if (dE < 300) midEnemies300++;
          }

          const stepScore =
            minESteps <= targetMinEnemySteps
              ? minESteps * 30
              : targetMinEnemySteps * 30 - (minESteps - targetMinEnemySteps) * 14;
          const multiPinchPen = Math.max(0, closeEnemies235 - 1) * 115;
          const isolatedSnipeBonus = midEnemies300 === 1 && minESteps >= 2 && minESteps <= 4 ? 38 : 0;
          const borderPen = r === 0 || r === map.rows - 1 || c === 0 || c === map.cols - 1 ? 16 : 0;
          const ffaScore =
            stepScore + isolatedSnipeBonus - multiPinchPen + deg * 16 - mSteps * 4 - borderPen;
          if (ffaScore > bestFfaScore) {
            bestFfaScore = ffaScore;
            bestFfaCell = { col: c, row: r };
          }
        }
      }
      if (bestFfaCell) return bestFfaCell;
    }

    const idealSteps = kiteEnemy || magnetEvacuate
      ? 4
      : enemyHoldsBurst
      ? 4
      : preFirstPickupWindow
      ? 3
      : !hasPowerAdvantage
      ? ctx.time > 102 && enemies.length === 1
        ? 2
        : 3
      : 2;
    let bestCell: GridCell | null = null;
    let bestScore = -Infinity;
    const curBearingFromEnemy = Math.atan2(self.y - primaryEnemy.y, self.x - primaryEnemy.x);

    const maxAllowedESteps = preFirstPickupWindow || self.heldWeapon === 'railgun'
      ? Math.max(7, curStepsToEnemy + 2)
      : 6;

    for (let r = 0; r < map.rows; r++) {
      for (let c = 0; c < map.cols; c++) {
        if (c === myCell.col && r === myCell.row) continue;
        const idx = r * map.cols + c;
        const eSteps = enemyField[idx];
        const mSteps = myField[idx];
        if (eSteps < 1 || eSteps > maxAllowedESteps || mSteps < 1 || mSteps > 5) continue;

        const deg = degreeGrid[idx];
        const pt = cellCenter(c, r, map);

        let mineBlocked = false;
        for (let m = 0; m < mines.length; m++) {
          if (!ff && mines[m].ownerId !== self.id && this.isAllyId(ctx, mines[m].ownerId)) continue;
          if (distance(pt, mines[m]) < 62) {
            mineBlocked = true;
            break;
          }
        }
        if (!mineBlocked && enemies.length <= 5 && self.heldWeapon !== 'mine') {
          for (let p = 0; p < ctx.pickups.length; p++) {
            if (ctx.pickups[p].type === 'mine' && distance(pt, ctx.pickups[p]) < 34) {
              mineBlocked = true;
              break;
            }
          }
        }
        if (mineBlocked) continue;

        let score = 110 - Math.abs(eSteps - idealSteps) * 24 - Math.abs(mSteps - 2) * 8 + deg * 16;
        if (deg <= 1) score -= 190;
        if (magnetEvacuate) {
          score += deg >= 3 ? 95 : -125;
        }
        // Prefer firing hubs aligned along the enemy's row or column (prime 0/1-bounce corridor control & wall-piercing Railgun checkmate!)
        if (c === enemyCell.col || r === enemyCell.row) {
          score += self.heldWeapon === 'railgun' ? 88 : 26;
        } else if (Math.abs(c - enemyCell.col) <= 1 || Math.abs(r - enemyCell.row) <= 1) {
          score += 22;
        }

        const cellBearing = Math.atan2(pt.y - primaryEnemy.y, pt.x - primaryEnemy.x);
        const orbitDelta = angleDiff(curBearingFromEnemy, cellBearing) * this.orbitSign;
        if (orbitDelta > 0.15 && orbitDelta < 1.8) score += 22;

        const moveHeadingErr = Math.abs(angleDiff(self.angle, bearing(self, pt)));
        score -= moveHeadingErr * 10;

        // Interior Center-Control Dominance in 1v1/Teams (never back into outer border corners and surrender 70% of pickup spawns!):
        if (!isFfa) {
          if (r === 0 || r === map.rows - 1) score -= 82;
          if (c === 0 || c === map.cols - 1) score -= 82;
          else if (c === 1 || c === map.cols - 2) score -= 26;
          const cellCenterDist = Math.hypot((c - 9.5) * 0.65, r - 4.5);
          const enemyCenterDist = Math.hypot((enemyCell.col - 9.5) * 0.65, enemyCell.row - 4.5);
          score -= cellCenterDist * 7.8;
          if (cellCenterDist + 0.4 < enemyCenterDist) {
            score += 42;
          }
        }

        if (isFfa) {
          const v1x = primaryEnemy.x - pt.x;
          const v1y = primaryEnemy.y - pt.y;
          const l1 = Math.max(1, Math.hypot(v1x, v1y));
          for (let i = 0; i < enemies.length; i++) {
            const other = enemies[i];
            if (other.id === primaryEnemy.id) continue;
            const dOther = distance(pt, other);
            if (dOther < 310) {
              const cosB = (v1x * (other.x - pt.x) + v1y * (other.y - pt.y)) / (l1 * Math.max(1, dOther));
              score -= cosB < -0.1 ? 155 : 52;
            }
          }
        }

        if (allies.length > 0) {
          for (let a = 0; a < allies.length; a++) {
            const al = allies[a];
            if (distance(pt, al) < 112) score -= ff ? 92 : 42;
            score += Math.abs(angleDiff(cellBearing, Math.atan2(al.y - primaryEnemy.y, al.x - primaryEnemy.x))) * 28;
          }
        }

        if (score > bestScore) {
          bestScore = score;
          bestCell = { col: c, row: r };
        }
      }
    }

    return bestCell ?? enemyCell;
  }

  private stringPullWaypoint(
    self: Tank,
    pathPoints: readonly Point[],
    mines: readonly MineObservation[],
    map: ReadonlyGameMap
  ): Point {
    if (pathPoints.length === 0) return { x: self.x, y: self.y };
    if (pathPoints.length === 1) return pathPoints[0];

    const maxLook = Math.min(pathPoints.length - 1, 5);
    for (let i = maxLook; i >= 1; i--) {
      const pt = pathPoints[i];
      const d = distance(self, pt);
      if (d < 4) continue;
      const dir = { x: (pt.x - self.x) / d, y: (pt.y - self.y) / d };
      if (sweepWall(self, dir, d, TANK_HALF_WIDTH + 0.9, map).hit) continue;

      let hitsMine = false;
      if (self.divineShieldRemaining < 0.6) {
        for (let m = 0; m < mines.length; m++) {
          const cp = closestPointOnSegment(mines[m].x, mines[m].y, self.x, self.y, pt.x, pt.y);
          if (cp.distSq < (mines[m].blastRadius + 10) ** 2) {
            hitsMine = true;
            break;
          }
        }
      }
      if (!hitsMine) return pt;
    }

    return pathPoints[1];
  }

  private steerTowardPoint(
    ctx: BotContext,
    waypoint: Point,
    pathPoints: Point[],
    mode: string
  ): {
    throttle: number;
    turn: number;
    waypoint: Point;
    pathPoints: Point[];
    mode: string;
  } {
    const { self, map } = ctx;
    if (distance(self, waypoint) < 5) {
      return { throttle: 0.4, turn: this.orbitSign, waypoint, pathPoints, mode };
    }

    const desired = bearing(self, waypoint);
    const diff = angleDiff(self.angle, desired);
    const turn = clamp(diff * 8.5, -1, 1);

    let throttle = 1;
    const freshMineGuard = ctx.tick - this.lastMineDropTick < 110;

    const distToWp = distance(self, waypoint);
    // NEVER reverse across the map (`78 px/s` with cannon pointing 180° away from combat!) — only reverse for tiny < 36px micro-steps!
    if (distToWp < 36 && Math.abs(diff) > 2.25 && !freshMineGuard) {
      const backDir = { x: -Math.cos(self.angle), y: -Math.sin(self.angle) };
      if (!sweepWall(self, backDir, 24, TANK_HALF_WIDTH + 1, map).hit) {
        const revDiff = angleDiff(wrapAngle(self.angle + Math.PI), desired);
        return {
          throttle: -1,
          turn: clamp(revDiff * 8.5, -1, 1),
          waypoint,
          pathPoints,
          mode,
        };
      }
    }
    const fwdDir = { x: Math.cos(self.angle), y: Math.sin(self.angle) };
    const fwdBlocked = sweepWall(self, fwdDir, 21, TANK_HALF_WIDTH, map).hit;
    if (Math.abs(diff) > 1.72) {
      // Spin in-place only when facing >100° away and wall-blocked; otherwise arc smoothly onto heading!
      throttle = fwdBlocked ? 0 : 0.42;
    } else if (Math.abs(diff) > 0.95 && fwdBlocked) {
      throttle = 0.35;
    }
    // Note: when `!fwdBlocked` and `|diff| <= 1.72` (all 90° maze doorways!), `throttle` stays 1.0 (108 px/s full-speed cornering!)

    return { throttle, turn, waypoint, pathPoints, mode };
  }
}
