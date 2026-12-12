import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import type {
  BotContext,
  BulletObservation,
  ContestantMetadata,
  Decision,
  ReadonlyGameMap,
  Tank,
  Wall,
  WeaponType,
} from '../../engine/types.ts';
import { MUZZLE_OFFSET } from '../../engine/rules.ts';
import { tankWallContact } from '../../engine/geometry.ts';

export const CLAUDE55OPUS_META: ContestantMetadata = {
  id: 'claude55opus',
  name: 'Claude 5.5 Opus',
  shortName: 'Opus 5.5',
  subtitle: 'Anthropic Contestant',
  color: '#d97757',
};

// ───────────────────────────── Constants ─────────────────────────────
const DT = 1 / 120;
const SPEED = 108;
const REV_SPEED = 78;
const TURN_RATE = 3.9;
const SHELL_SPEED = 140;
const SHELL_R = 2.7;
const HL = 14.5; // tank half length
const HW = 13.5; // tank half width
const MUZZLE = MUZZLE_OFFSET;
const TANK_COLL_R = 14; // circle approximation for wall push-out in predictions

const SAMPLE_TICKS = 4;
const SDT = SAMPLE_TICKS * DT; // 0.025s
const K = 54; // samples → 1.8s horizon
const MAXB = 120;
const K_CROWD = 45;
const SEG_STRIDE = 7;
const MAX_SEGS = 16;
const TAU = Math.PI * 2;

function wrap(a: number): number {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Ray/segment vs oriented box (local half extents hx, hy). Returns entry distance or -1. */
function segBox(
  x0: number, y0: number, dx: number, dy: number, len: number,
  cx: number, cy: number, ca: number, sa: number, hx: number, hy: number
): number {
  const rx = x0 - cx;
  const ry = y0 - cy;
  const ox = rx * ca + ry * sa;
  const oy = -rx * sa + ry * ca;
  const ldx = dx * ca + dy * sa;
  const ldy = -dx * sa + dy * ca;
  if (ox <= hx && ox >= -hx && oy <= hy && oy >= -hy) return 0;
  let tmin = 0;
  let tmax = len;
  if (ldx > -1e-9 && ldx < 1e-9) {
    if (ox < -hx || ox > hx) return -1;
  } else {
    let t1 = (-hx - ox) / ldx;
    let t2 = (hx - ox) / ldx;
    if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }
  if (ldy > -1e-9 && ldy < 1e-9) {
    if (oy < -hy || oy > hy) return -1;
  } else {
    let t1 = (-hy - oy) / ldy;
    let t2 = (hy - oy) / ldy;
    if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }
  return tmin;
}

/** Point-to-segment squared distance. */
function segDistSq(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  let t = 0;
  if (l2 > 1e-9) {
    t = ((px - x1) * dx + (py - y1) * dy) / l2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const ex = px - (x1 + dx * t);
  const ey = py - (y1 + dy * t);
  return ex * ex + ey * ey;
}

// ───────────────────────────── Fast grid geometry ─────────────────────────────
class Grid {
  readonly cols: number;
  readonly rows: number;
  readonly cell: number;
  readonly h: Uint8Array;
  readonly v: Uint8Array;
  readonly k: Uint8Array;
  hitT = 0;
  hitNx = 0;
  hitNy = 0;
  px = 0;
  py = 0;
  private best = 0;
  private bnx = 0;
  private bny = 0;

  constructor(map: ReadonlyGameMap) {
    const cols = map.cols;
    const rows = map.rows;
    this.cols = cols;
    this.rows = rows;
    this.cell = map.cell;
    this.h = new Uint8Array((rows + 1) * cols);
    this.v = new Uint8Array(rows * (cols + 1));
    this.k = new Uint8Array((rows + 1) * (cols + 1));
    for (let r = 0; r <= rows; r++) {
      const row = map.hWalls[r];
      for (let c = 0; c < cols; c++) this.h[r * cols + c] = row && row[c] ? 1 : 0;
    }
    for (let r = 0; r < rows; r++) {
      const row = map.vWalls[r];
      for (let c = 0; c <= cols; c++) this.v[r * (cols + 1) + c] = row && row[c] ? 1 : 0;
    }
    for (let j = 0; j <= rows; j++) {
      for (let i = 0; i <= cols; i++) {
        let any = 0;
        if (i > 0 && this.h[j * cols + i - 1]) any = 1;
        if (i < cols && this.h[j * cols + i]) any = 1;
        if (j > 0 && this.v[(j - 1) * (cols + 1) + i]) any = 1;
        if (j < rows && this.v[j * (cols + 1) + i]) any = 1;
        this.k[j * (cols + 1) + i] = any;
      }
    }
  }

  open(c: number, r: number, d: number): boolean {
    const cols = this.cols;
    switch (d) {
      case 0: return r > 0 && !this.h[r * cols + c];
      case 1: return r < this.rows - 1 && !this.h[(r + 1) * cols + c];
      case 2: return c > 0 && !this.v[r * (cols + 1) + c];
      default: return c < cols - 1 && !this.v[r * (cols + 1) + c + 1];
    }
  }

  private corner(ox: number, oy: number, dx: number, dy: number, cx: number, cy: number, R: number): void {
    const fx = ox - cx;
    const fy = oy - cy;
    const b = fx * dx + fy * dy;
    const c = fx * fx + fy * fy - R * R;
    if (c <= 0) {
      const d = Math.sqrt(fx * fx + fy * fy);
      if (d > 1e-6) {
        const nx = fx / d;
        const ny = fy / d;
        if (dx * nx + dy * ny < -1e-6 && 0 < this.best) {
          this.best = 0;
          this.bnx = nx;
          this.bny = ny;
        }
      }
      return;
    }
    if (b > 0) return;
    const disc = b * b - c;
    if (disc < 0) return;
    const t = -b - Math.sqrt(disc);
    if (t < 0 || t >= this.best) return;
    const nx = (ox + dx * t - cx) / R;
    const ny = (oy + dy * t - cy) / R;
    if (dx * nx + dy * ny >= 0) return;
    this.best = t;
    this.bnx = nx;
    this.bny = ny;
  }

  /** Circle (radius r) sweep along unit dir. Sets hitT/hitNx/hitNy. */
  ray(ox: number, oy: number, dx: number, dy: number, maxDist: number, r: number): boolean {
    const cell = this.cell;
    const cols = this.cols;
    const rows = this.rows;
    const R = r + 3;
    let c = Math.floor(ox / cell);
    let rr = Math.floor(oy / cell);
    if (c < 0) c = 0; else if (c >= cols) c = cols - 1;
    if (rr < 0) rr = 0; else if (rr >= rows) rr = rows - 1;
    const stepC = dx > 0 ? 1 : -1;
    const stepR = dy > 0 ? 1 : -1;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    let tMaxX = adx > 1e-12 ? (dx > 0 ? ((c + 1) * cell - ox) / dx : (c * cell - ox) / dx) : Infinity;
    let tMaxY = ady > 1e-12 ? (dy > 0 ? ((rr + 1) * cell - oy) / dy : (rr * cell - oy) / dy) : Infinity;
    const tDX = adx > 1e-12 ? cell / adx : Infinity;
    const tDY = ady > 1e-12 ? cell / ady : Infinity;
    this.best = Infinity;
    this.bnx = 0;
    this.bny = 0;
    const h = this.h;
    const v = this.v;
    const kk = this.k;
    const c1 = cols + 1;
    for (let iter = 0; iter < 80; iter++) {
      const x0 = c * cell;
      const x1 = x0 + cell;
      const y0 = rr * cell;
      const y1 = y0 + cell;
      if (dy < 0 && h[rr * cols + c]) {
        const t = (y0 + R - oy) / dy;
        if (t >= -1e-6 && t < this.best) {
          const tt = t > 0 ? t : 0;
          const hx = ox + dx * tt;
          if (hx >= x0 && hx <= x1) { this.best = tt; this.bnx = 0; this.bny = 1; }
        }
      } else if (dy > 0 && h[(rr + 1) * cols + c]) {
        const t = (y1 - R - oy) / dy;
        if (t >= -1e-6 && t < this.best) {
          const tt = t > 0 ? t : 0;
          const hx = ox + dx * tt;
          if (hx >= x0 && hx <= x1) { this.best = tt; this.bnx = 0; this.bny = -1; }
        }
      }
      if (dx < 0 && v[rr * c1 + c]) {
        const t = (x0 + R - ox) / dx;
        if (t >= -1e-6 && t < this.best) {
          const tt = t > 0 ? t : 0;
          const hy = oy + dy * tt;
          if (hy >= y0 && hy <= y1) { this.best = tt; this.bnx = 1; this.bny = 0; }
        }
      } else if (dx > 0 && v[rr * c1 + c + 1]) {
        const t = (x1 - R - ox) / dx;
        if (t >= -1e-6 && t < this.best) {
          const tt = t > 0 ? t : 0;
          const hy = oy + dy * tt;
          if (hy >= y0 && hy <= y1) { this.best = tt; this.bnx = -1; this.bny = 0; }
        }
      }
      if (kk[rr * c1 + c]) this.corner(ox, oy, dx, dy, x0, y0, R);
      if (kk[rr * c1 + c + 1]) this.corner(ox, oy, dx, dy, x1, y0, R);
      if (kk[(rr + 1) * c1 + c]) this.corner(ox, oy, dx, dy, x0, y1, R);
      if (kk[(rr + 1) * c1 + c + 1]) this.corner(ox, oy, dx, dy, x1, y1, R);
      const tExit = tMaxX < tMaxY ? tMaxX : tMaxY;
      if (this.best <= tExit || tExit > maxDist) break;
      if (tMaxX < tMaxY) {
        c += stepC;
        tMaxX += tDX;
        if (c < 0 || c >= cols) break;
      } else {
        rr += stepR;
        tMaxY += tDY;
        if (rr < 0 || rr >= rows) break;
      }
    }
    if (this.best <= maxDist) {
      this.hitT = this.best;
      this.hitNx = this.bnx;
      this.hitNy = this.bny;
      return true;
    }
    this.hitT = maxDist;
    this.hitNx = 0;
    this.hitNy = 0;
    return false;
  }

  /** True if any wall surface lies within R of (x, y). */
  nearWall(x: number, y: number, R: number): boolean {
    const cell = this.cell;
    const cols = this.cols;
    let c = Math.floor(x / cell);
    let r = Math.floor(y / cell);
    if (c < 0 || c >= cols || r < 0 || r >= this.rows) return true;
    const x0 = c * cell;
    const y0 = r * cell;
    const fx = x - x0;
    const fy = y - y0;
    const c1 = cols + 1;
    if (fy < R && this.h[r * cols + c]) return true;
    if (cell - fy < R && this.h[(r + 1) * cols + c]) return true;
    if (fx < R && this.v[r * c1 + c]) return true;
    if (cell - fx < R && this.v[r * c1 + c + 1]) return true;
    const R2 = R * R;
    const gx = cell - fx;
    const gy = cell - fy;
    if (fx * fx + fy * fy < R2 && this.k[r * c1 + c]) return true;
    if (gx * gx + fy * fy < R2 && this.k[r * c1 + c + 1]) return true;
    if (fx * fx + gy * gy < R2 && this.k[(r + 1) * c1 + c]) return true;
    if (gx * gx + gy * gy < R2 && this.k[(r + 1) * c1 + c + 1]) return true;
    return false;
  }

  /** Local wall subset (3x3 neighbourhood) as a mini map for exact OBB resolution. */
  localMap(x: number, y: number): ReadonlyGameMap | null {
    const c = clamp(Math.floor(x / this.cell), 0, this.cols - 1);
    const r = clamp(Math.floor(y / this.cell), 0, this.rows - 1);
    const i = r * this.cols + c;
    let m = this.locals[i];
    if (m === undefined) {
      m = this.buildLocal(c, r);
      this.locals[i] = m;
    }
    return m;
  }

  private locals: (ReadonlyGameMap | null | undefined)[] = [];

  private buildLocal(c: number, r: number): ReadonlyGameMap | null {
    const walls: Wall[] = [];
    const cell = this.cell;
    const cols = this.cols;
    for (let rr = r - 1; rr <= r + 2; rr++) {
      for (let cc = c - 1; cc <= c + 1; cc++) {
        if (rr < 0 || rr > this.rows || cc < 0 || cc >= cols) continue;
        if (this.h[rr * cols + cc]) {
          walls.push({ x1: cc * cell, y1: rr * cell, x2: (cc + 1) * cell, y2: rr * cell, horizontal: true });
        }
      }
    }
    for (let rr = r - 1; rr <= r + 1; rr++) {
      for (let cc = c - 1; cc <= c + 2; cc++) {
        if (rr < 0 || rr >= this.rows || cc < 0 || cc > cols) continue;
        if (this.v[rr * (cols + 1) + cc]) {
          walls.push({ x1: cc * cell, y1: rr * cell, x2: cc * cell, y2: (rr + 1) * cell, horizontal: false });
        }
      }
    }
    return {
      cols: this.cols,
      rows: this.rows,
      cell,
      width: this.cols * cell,
      height: this.rows * cell,
      wallRadius: 3,
      walls,
      hWalls: [],
      vWalls: [],
    };
  }

  /** Push a circle out of nearby walls. Result in px/py. */
  pushOut(x: number, y: number, rad: number): void {
    const cell = this.cell;
    const cols = this.cols;
    let c = Math.floor(x / cell);
    let r = Math.floor(y / cell);
    if (c < 0) c = 0; else if (c >= cols) c = cols - 1;
    if (r < 0) r = 0; else if (r >= this.rows) r = this.rows - 1;
    const R = rad + 3;
    const x0 = c * cell;
    const y0 = r * cell;
    const x1 = x0 + cell;
    const y1 = y0 + cell;
    const c1 = cols + 1;
    if (this.h[r * cols + c] && y - y0 < R) y = y0 + R;
    if (this.h[(r + 1) * cols + c] && y1 - y < R) y = y1 - R;
    if (this.v[r * c1 + c] && x - x0 < R) x = x0 + R;
    if (this.v[r * c1 + c + 1] && x1 - x < R) x = x1 - R;
    const R2 = R * R;
    for (let q = 0; q < 4; q++) {
      const cx = q & 1 ? x1 : x0;
      const cy = q & 2 ? y1 : y0;
      const ki = (q & 2 ? r + 1 : r) * c1 + (q & 1 ? c + 1 : c);
      if (!this.k[ki]) continue;
      const ddx = x - cx;
      const ddy = y - cy;
      const d2 = ddx * ddx + ddy * ddy;
      if (d2 < R2 && d2 > 1e-9) {
        const d = Math.sqrt(d2);
        x = cx + (ddx / d) * R;
        y = cy + (ddy / d) * R;
      }
    }
    this.px = x;
    this.py = y;
  }
}

// ───────────────────────────── Bot types ─────────────────────────────
interface Shot {
  angle: number;
  tof: number;
  targetId: string;
  score: number;
}

const PICKUP_VALUE: Record<WeaponType, number> = {
  shield: 3.0,
  divineShield: 2.6,
  rapid: 2.0,
  triple: 2.6,
  laser: 2.4,
  railgun: 3.0,
  homing: 2.2,
  frag: 1.4,
  mine: 0.6,
  magnet: 1.6,
  camouflage: 1.6,
};

// Candidate maneuvers for the safety layer: [thr, turn, switchSample, thr2, turn2]
const MANEUVERS: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [1, 0, 99, 0, 0], [1, 1, 99, 0, 0], [1, -1, 99, 0, 0], [0, 0, 99, 0, 0], [0, 1, 99, 0, 0], [0, -1, 99, 0, 0],
  [-1, 0, 99, 0, 0], [-1, 1, 99, 0, 0], [-1, -1, 99, 0, 0], [1, 0.5, 99, 0, 0], [1, -0.5, 99, 0, 0],
  [-1, 0.5, 99, 0, 0], [-1, -0.5, 99, 0, 0],
  [0, 1, 9, 1, 0], [0, -1, 9, 1, 0], [0, 1, 9, -1, 0], [0, -1, 9, -1, 0],
  [1, 1, 8, 1, 0], [1, -1, 8, 1, 0], [-1, 1, 8, -1, 0], [-1, -1, 8, -1, 0],
  [1, 0, 10, -1, 0], [-1, 0, 10, 1, 0],
  // fine-grained jinks / stutters / pivot-then-go (movement finesse)
  [1, 1, 4, 1, 0], [1, -1, 4, 1, 0], [-1, 1, 4, -1, 0], [-1, -1, 4, -1, 0],
  [1, 0, 5, -1, 0], [-1, 0, 5, 1, 0],
];
const MANEUVERS_CROWD = 23;

/**
 * Claude 5.5 Opus — predictive dodger + ricochet sniper.
 *  1) Hazard layer: predicts every nearby bullet/mine/charging beam over a 1.1s horizon and
 *     simulates candidate maneuvers, picking the safest one closest to the strategic intent.
 *  2) Offense layer: full-circle ricochet search (up to 5 bounces) against motion-predicted enemy
 *     hitboxes, rejecting suicidal paths; fires only with a confirmed solution.
 *  3) Strategy layer: BFS maze navigation, pickup valuation, special-weapon usage.
 */
export class Claude55OpusContestant extends AbstractPlayer {
  private grid: Grid | null = null;
  private mapRef: ReadonlyGameMap | null = null;
  private fieldCache = new Map<number, Int16Array>();

  // trace scratch
  private segs = new Float64Array(SEG_STRIDE * MAX_SEGS);
  private segN = 0;

  // hazard scratch
  private bX = new Float32Array(MAXB * (K + 1));
  private bY = new Float32Array(MAXB * (K + 1));
  private bRad = new Float32Array(MAXB);
  private bFrom = new Int16Array(MAXB);
  private bTo = new Int16Array(MAXB);
  private bN = 0;
  private mineX: number[] = [];
  private mineY: number[] = [];
  private mineArm: number[] = [];
  private zoneX: number[] = [];
  private zoneY: number[] = [];
  private zoneR: number[] = [];
  private beamK: number[] = [];
  private beamPts: number[][] = [];
  private beamRad: number[] = [];

  // pose scratch
  private pX = new Float64Array(K + 1);
  private pY = new Float64Array(K + 1);
  private pC = new Float64Array(K + 1);
  private pS = new Float64Array(K + 1);

  // state
  private prevFire = false;
  private lastShot: Shot | null = null;
  private lastAimTick = -999;
  private stuckTicks = 0;
  private unstickUntil = 0;
  private unstickTurn = 1;
  private unstickDir = 1;
  private lastThrOut = 0;
  private lastX = 0;
  private lastY = 0;
  private heldSince = 0;
  private lastHeld: string | null = null;
  private fragPrevDist = Infinity;
  private evalFirst = 0;
  private planThr0 = 0;
  private planTurn0 = 0;
  private escCells: number[] = [];
  private escPar: number[] = [];
  private escDep: number[] = [];
  private escWps: number[] = [];
  private dbgIntent = 0;
  private dbgChosen = 0;
  private lastPlanId = -1;
  private evalSoft = 0;
  private kEff = K;

  constructor() {
    super(CLAUDE55OPUS_META);
  }

  override onRoundStart(_roundIndex: number, _seed: number): void {
    this.grid = null;
    this.mapRef = null;
    this.fieldCache = new Map();
    this.segN = 0;
    this.bN = 0;
    this.prevFire = false;
    this.lastShot = null;
    this.lastAimTick = -999;
    this.stuckTicks = 0;
    this.unstickUntil = 0;
    this.unstickTurn = 1;
    this.unstickDir = 1;
    this.lastThrOut = 0;
    this.lastX = 0;
    this.lastY = 0;
    this.heldSince = 0;
    this.lastHeld = null;
    this.fragPrevDist = Infinity;
    this.lastPlanId = -1;
    this.kEff = K;
  }

  // ───────────────────────── geometry helpers ─────────────────────────
  private field(c: number, r: number): Int16Array {
    const g = this.grid!;
    const key = r * g.cols + c;
    const cached = this.fieldCache.get(key);
    if (cached) return cached;
    const total = g.cols * g.rows;
    const dist = new Int16Array(total).fill(-1);
    const q = new Int16Array(total);
    let head = 0;
    let tail = 0;
    dist[key] = 0;
    q[tail++] = key;
    while (head < tail) {
      const idx = q[head++];
      const cc = idx % g.cols;
      const rr = (idx - cc) / g.cols;
      const nd = dist[idx] + 1;
      for (let d = 0; d < 4; d++) {
        if (!g.open(cc, rr, d)) continue;
        const ni = d === 0 ? idx - g.cols : d === 1 ? idx + g.cols : d === 2 ? idx - 1 : idx + 1;
        if (dist[ni] === -1) {
          dist[ni] = nd;
          q[tail++] = ni;
        }
      }
    }
    this.fieldCache.set(key, dist);
    return dist;
  }

  private cellOf(x: number, y: number): number {
    const g = this.grid!;
    const c = clamp(Math.floor(x / g.cell), 0, g.cols - 1);
    const r = clamp(Math.floor(y / g.cell), 0, g.rows - 1);
    return r * g.cols + c;
  }

  private pathDist(ax: number, ay: number, bx: number, by: number): number {
    const g = this.grid!;
    const bi = this.cellOf(bx, by);
    const f = this.field(bi % g.cols, Math.floor(bi / g.cols));
    const d = f[this.cellOf(ax, ay)];
    return d < 0 ? 999 : d;
  }

  /** Trace a circle path with bounces into this.segs. */
  private trace(ox: number, oy: number, dx: number, dy: number, R: number, maxDist: number, maxBounces: number): number {
    const g = this.grid!;
    const s = this.segs;
    let n = 0;
    let cum = 0;
    let x = ox;
    let y = oy;
    for (let b = 0; b <= maxBounces && n < MAX_SEGS; b++) {
      const rem = maxDist - cum;
      if (rem <= 1e-6) break;
      const hit = g.ray(x, y, dx, dy, rem, R);
      const len = g.hitT;
      const o = n * SEG_STRIDE;
      s[o] = x; s[o + 1] = y; s[o + 2] = dx; s[o + 3] = dy; s[o + 4] = len; s[o + 5] = cum; s[o + 6] = b;
      n++;
      cum += len;
      if (!hit) break;
      const nx = g.hitNx;
      const ny = g.hitNy;
      x = x + dx * len + nx * 0.08;
      y = y + dy * len + ny * 0.08;
      const vn = dx * nx + dy * ny;
      dx -= 2 * vn * nx;
      dy -= 2 * vn * ny;
      const l = Math.hypot(dx, dy);
      if (l > 1e-9) { dx /= l; dy /= l; }
    }
    this.segN = n;
    return n;
  }

  private losClear(ax: number, ay: number, bx: number, by: number, r: number): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    const d = Math.hypot(dx, dy);
    if (d < 1e-6) return true;
    return !this.grid!.ray(ax, ay, dx / d, dy / d, d, r);
  }

  // ───────────────────────── hazard model ─────────────────────────
  private buildHazards(ctx: BotContext): void {
    const self = ctx.self;
    const g = this.grid!;
    this.bN = 0;
    const s = this.segs;
    const horizon = this.kEff * SDT;
    for (let i = 0; i < ctx.bullets.length && this.bN < MAXB; i++) {
      const b = ctx.bullets[i];
      if (b.capturedBy !== null) {
        if (b.capturedBy !== self.id) {
          const holder = ctx.tanks.find((t) => t.id === b.capturedBy);
          if (holder) {
            this.zoneX.push(holder.x);
            this.zoneY.push(holder.y);
            this.zoneR.push(34 + b.radius + 2);
          }
        }
        continue;
      }
      const own = b.ownerId === self.id;
      const reach = b.speed * horizon + 40;
      const ddx = b.x - self.x;
      const ddy = b.y - self.y;
      if (ddx * ddx + ddy * ddy > reach * reach) continue;
      const grace = b.kind === 'shard' ? 0 : b.kind === 'homing' ? 0.22 : 0.12;
      const lifeLeft = Math.max(0, b.life - b.age);
      const travel = b.speed * Math.min(horizon, lifeLeft);
      const n = this.trace(b.x, b.y, Math.cos(b.angle), Math.sin(b.angle), b.radius, travel + 0.01, 10);
      const j = this.bN++;
      const base = j * (K + 1);
      let seg = 0;
      let from = K + 1;
      let to = 0;
      for (let k = 1; k <= this.kEff; k++) {
        const t = k * SDT;
        if (t > lifeLeft) break;
        if (own && b.age + t < grace) continue;
        const d = b.speed * t;
        while (seg < n - 1 && s[(seg + 1) * SEG_STRIDE + 5] <= d) seg++;
        const o = seg * SEG_STRIDE;
        let u = d - s[o + 5];
        if (u > s[o + 4]) u = s[o + 4];
        this.bX[base + k] = s[o] + s[o + 2] * u;
        this.bY[base + k] = s[o + 1] + s[o + 3] * u;
        if (k < from) from = k;
        to = k;
      }
      this.bFrom[j] = from;
      this.bTo[j] = to;
      let rad = b.radius + 1.5;
      if (!own && b.kind === 'homing') rad += 6;
      if (!own && b.kind === 'frag') {
        rad += 4;
        // explosion zone around frag current position (enemy can remote-detonate)
        this.zoneX.push(b.x);
        this.zoneY.push(b.y);
        this.zoneR.push(46);
      }
      this.bRad[j] = rad;
      if (from > to) this.bN--;
    }
    for (const m of ctx.mines) {
      const dx = m.x - self.x;
      const dy = m.y - self.y;
      if (dx * dx + dy * dy > 200 * 200) continue;
      this.mineX.push(m.x);
      this.mineY.push(m.y);
      this.mineArm.push(m.armed ? 0 : m.armRemaining);
    }
    for (const cb of ctx.chargingBeams) {
      if (cb.ownerId === self.id) continue;
      const kk = Math.max(1, Math.round(cb.remaining / SDT));
      if (kk > this.kEff) continue;
      const pts: number[] = [];
      for (const p of cb.points) pts.push(p.x, p.y);
      this.beamK.push(kk);
      this.beamPts.push(pts);
      this.beamRad.push(cb.radius + 20);
    }
    void g;
  }

  private clearHazards(): void {
    this.mineX.length = 0;
    this.mineY.length = 0;
    this.mineArm.length = 0;
    this.zoneX.length = 0;
    this.zoneY.length = 0;
    this.zoneR.length = 0;
    this.beamK.length = 0;
    this.beamPts.length = 0;
    this.beamRad.length = 0;
  }

  /** Simulate my pose (two-phase controls); fills pX/pY/pC/pS. Uses exact OBB wall resolution on local walls. */
  private simPoses(self: Tank, thr: number, turn: number, k1 = K + 1, thr2 = 0, turn2 = 0): void {
    const g = this.grid!;
    let x = self.x;
    let y = self.y;
    let a = self.angle;
    let spd = thr >= 0 ? thr * SPEED : thr * REV_SPEED;
    let dA = turn * TURN_RATE * SDT;
    let dS = spd * SDT;
    for (let k = 1; k <= this.kEff; k++) {
      if (k === k1) {
        spd = thr2 >= 0 ? thr2 * SPEED : thr2 * REV_SPEED;
        dA = turn2 * TURN_RATE * SDT;
        dS = spd * SDT;
      }
      a += dA;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      x += ca * dS;
      y += sa * dS;
      const lm = g.nearWall(x, y, 23.2) ? g.localMap(x, y) : null;
      if (lm) {
        const res = tankWallContact({ x, y, angle: a }, lm);
        x = res.x;
        y = res.y;
      }
      this.pX[k] = x;
      this.pY[k] = y;
      this.pC[k] = ca;
      this.pS[k] = sa;
    }
  }

  /** Closed-loop plan: follow waypoint list (x,y pairs) forward or reverse, then hold. Fills poses + first controls. */
  private simPlan(self: Tank, wps: number[], reverse: boolean): void {
    const g = this.grid!;
    let x = self.x;
    let y = self.y;
    let a = self.angle;
    let wi = 0;
    const nw = wps.length >> 1;
    for (let k = 1; k <= this.kEff; k++) {
      let thr = 0;
      let turn = 0;
      while (wi < nw) {
        const ddx = wps[wi * 2] - x;
        const ddy = wps[wi * 2 + 1] - y;
        if (ddx * ddx + ddy * ddy < (wi === nw - 1 ? 36 : 196)) wi++;
        else break;
      }
      if (wi < nw) {
        const ddx = wps[wi * 2] - x;
        const ddy = wps[wi * 2 + 1] - y;
        let desired = Math.atan2(ddy, ddx);
        if (reverse) desired += Math.PI;
        const diff = wrap(desired - a);
        const ad = Math.abs(diff);
        turn = clamp(diff * 5, -1, 1);
        thr = ad < 0.35 ? 1 : ad < 0.9 ? 0.55 : ad < 1.5 ? 0.15 : 0;
        if (reverse) thr = -thr;
      }
      if (k === 1) {
        this.planThr0 = thr;
        this.planTurn0 = turn;
      }
      a += turn * TURN_RATE * SDT;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const dS = (thr >= 0 ? thr * SPEED : thr * REV_SPEED) * SDT;
      x += ca * dS;
      y += sa * dS;
      const lm = g.nearWall(x, y, 23.2) ? g.localMap(x, y) : null;
      if (lm) {
        const res = tankWallContact({ x, y, angle: a }, lm);
        x = res.x;
        y = res.y;
      }
      this.pX[k] = x;
      this.pY[k] = y;
      this.pC[k] = ca;
      this.pS[k] = sa;
    }
  }

  /** Evaluate the current pose sequence. Sets evalFirst (first hit sample, K+1 = safe) and evalSoft. */
  private evalPoses(margin: number): void {
    let first = K + 1;
    let soft = 0;
    const bN = this.bN;
    for (let k = 1; k <= this.kEff && k < first; k++) {
      const x = this.pX[k];
      const y = this.pY[k];
      const c = this.pC[k];
      const s = this.pS[k];
      const w = k < 9 ? 1.0 : k < 18 ? 0.6 : 0.35;
      for (let j = 0; j < bN; j++) {
        if (k < this.bFrom[j] || k > this.bTo[j]) continue;
        const idx = j * (K + 1) + k;
        const dx = this.bX[idx] - x;
        if (dx > 34 || dx < -34) continue;
        const dy = this.bY[idx] - y;
        if (dy > 34 || dy < -34) continue;
        const lx = dx * c + dy * s;
        const ly = -dx * s + dy * c;
        const r = this.bRad[j] + margin;
        const ex = Math.abs(lx) - (HL + r);
        const ey = Math.abs(ly) - (HW + r);
        if (ex < 0 && ey < 0) {
          first = k;
          break;
        }
        const e = ex > ey ? ex : ey;
        if (e < 10) soft += (10 - e) * 0.08 * w;
      }
      if (first <= k) break;
      for (let m = 0; m < this.mineX.length; m++) {
        if (this.mineArm[m] > k * SDT + 0.05) continue;
        const dx = this.mineX[m] - x;
        const dy = this.mineY[m] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < 31 * 31) {
          first = k;
          break;
        }
        const lx = Math.abs(dx * c + dy * s);
        const ly = Math.abs(-dx * s + dy * c);
        if (lx < HL + 14 && ly < HW + 14) {
          first = k;
          break;
        }
        if (d2 < 50 * 50) soft += 0.3 * w;
      }
      if (first <= k) break;
      for (let z = 0; z < this.zoneX.length; z++) {
        const dx = this.zoneX[z] - x;
        const dy = this.zoneY[z] - y;
        const rr = this.zoneR[z] + 16;
        if (dx * dx + dy * dy < rr * rr) soft += 0.25 * w;
      }
      for (let bi = 0; bi < this.beamK.length; bi++) {
        const bk = this.beamK[bi];
        if (k < bk - 1 || k > bk + 1) continue;
        const pts = this.beamPts[bi];
        const rr = this.beamRad[bi] + margin;
        for (let p = 0; p + 3 < pts.length; p += 2) {
          if (segDistSq(x, y, pts[p], pts[p + 1], pts[p + 2], pts[p + 3]) < rr * rr) {
            first = k;
            break;
          }
        }
        if (first <= k) break;
      }
    }
    this.evalFirst = first;
    this.evalSoft = soft;
  }

  private chooseSafe(self: Tank, ithr: number, iturn: number): [number, number, boolean] {
    if (this.bN === 0 && this.mineX.length === 0 && this.beamK.length === 0 && this.zoneX.length === 0) {
      this.dbgIntent = K + 1;
      this.dbgChosen = K + 1;
      this.lastPlanId = -1;
      return [ithr, iturn, false];
    }
    let bestThr = ithr;
    let bestTurn = iturn;
    let bestScore = -Infinity;
    let intentFirst = 0;
    let bestFirst = 0;
    let bestId = -1;
    const nMan = this.kEff === K ? MANEUVERS.length : MANEUVERS_CROWD;
    for (let i = -1; i < nMan; i++) {
      const m = i < 0 ? null : MANEUVERS[i];
      const thr = m ? m[0] : ithr;
      const turn = m ? m[1] : iturn;
      if (m) this.simPoses(self, thr, turn, m[2], m[3], m[4]);
      else this.simPoses(self, thr, turn);
      this.evalPoses(2.0);
      const first = this.evalFirst;
      if (i < 0) {
        intentFirst = first;
        if (first > K && this.evalSoft < 0.4) {
          bestThr = thr;
          bestTurn = turn;
          bestScore = first * 10;
          bestFirst = first;
          bestId = -1;
          break;
        }
      }
      const dev = Math.abs(thr - ithr) * 0.5 + Math.abs(turn - iturn) * 0.3;
      const keep = i >= 0 && i === this.lastPlanId && first <= K ? 4 : 0;
      const score = first * 10 - this.evalSoft - dev - (i < 0 ? 0 : 0.2) + keep;
      if (score > bestScore) {
        bestScore = score;
        bestThr = thr;
        bestTurn = turn;
        bestFirst = first;
        bestId = i;
      }
      // good-enough early exit: a fully clean, low-deviation dodge cannot be meaningfully beaten
      if (nMan > MANEUVERS_CROWD && bestFirst > K && bestScore >= (K + 1) * 10 - 0.9) break;
    }
    // Closed-loop escape plans along BFS paths to nearby cells (around corners) when no clean option exists
    if (bestFirst <= K || bestScore < (K + 1) * 10 - 3) {
      const g = this.grid!;
      const ci = this.cellOf(self.x, self.y);
      const cand = this.escCells;
      const par = this.escPar;
      const dep = this.escDep;
      cand.length = 0;
      par.length = 0;
      dep.length = 0;
      cand.push(ci);
      par.push(-1);
      dep.push(0);
      for (let h = 0; h < cand.length; h++) {
        if (dep[h] >= 3) continue;
        const cur = cand[h];
        const cc = cur % g.cols;
        const rr = (cur - cc) / g.cols;
        for (let d = 0; d < 4; d++) {
          if (!g.open(cc, rr, d)) continue;
          const nx = d === 0 ? cur - g.cols : d === 1 ? cur + g.cols : d === 2 ? cur - 1 : cur + 1;
          if (cand.indexOf(nx) >= 0) continue;
          cand.push(nx);
          par.push(h);
          dep.push(dep[h] + 1);
        }
      }
      const wps = this.escWps;
      for (let q = 0; q < cand.length; q++) {
        // build waypoint list (cell centres from first step to target)
        wps.length = 0;
        let h = q;
        while (h > 0) {
          const c = cand[h] % g.cols;
          const r = (cand[h] - c) / g.cols;
          wps.push((r + 0.5) * g.cell, (c + 0.5) * g.cell);
          h = par[h];
        }
        if (q === 0) wps.push((Math.floor(ci / g.cols) + 0.5) * g.cell, ((ci % g.cols) + 0.5) * g.cell);
        wps.reverse(); // now pairs are (x, y) in path order
        for (let rev = 0; rev < 2; rev++) {
          if (rev === 1 && dep[q] > 1) continue;
          this.simPlan(self, wps, rev === 1);
          this.evalPoses(2.0);
          const pid = 1000 + cand[q] * 2 + rev;
          const keep = pid === this.lastPlanId ? 4 : 0;
          const score = this.evalFirst * 10 - this.evalSoft - 0.6 + keep;
          if (score > bestScore) {
            bestScore = score;
            bestThr = this.planThr0;
            bestTurn = this.planTurn0;
            bestFirst = this.evalFirst;
            bestId = pid;
          }
        }
      }
    }
    this.dbgIntent = intentFirst;
    this.dbgChosen = bestFirst;
    this.lastPlanId = bestId;
    return [bestThr, bestTurn, intentFirst <= K];
  }

  // ───────────────────────── offense ─────────────────────────
  /**
   * Evaluate a shell fired from pose (x, y, ang). Returns hit info or null.
   * Uses enemy motion prediction (clamped) and a tolerance that grows with time of flight.
   */
  private evalShot(
    ctx: BotContext, x: number, y: number, ang: number, maxDist: number, maxBounces: number,
    speed: number, radius: number, enemies: readonly Tank[], strict: boolean
  ): Shot | null {
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    const n = this.trace(x, y, dx, dy, radius, maxDist, maxBounces);
    const s = this.segs;
    const self = ctx.self;
    const sc = Math.cos(self.angle);
    const ss = Math.sin(self.angle);
    const graceDist = MUZZLE + speed * 0.14;
    let bestHit: Shot | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < n; i++) {
      const o = i * SEG_STRIDE;
      const x0 = s[o];
      const y0 = s[o + 1];
      const sdx = s[o + 2];
      const sdy = s[o + 3];
      const len = s[o + 4];
      const cum = s[o + 5];
      if (cum > bestDist) break;
      for (let e = 0; e < enemies.length; e++) {
        const en = enemies[e];
        // closest approach param to current enemy centre
        const rx = en.x - x0;
        const ry = en.y - y0;
        let u = rx * sdx + ry * sdy;
        if (u < -40 || u > len + 40) continue;
        const perp = Math.abs(rx * sdy - ry * sdx);
        if (perp > 70) continue;
        u = clamp(u, 0, len);
        const tof = Math.max(0, (cum + u - MUZZLE) / speed);
        const lead = Math.min(tof, 0.45);
        let cx = en.x + en.vx * lead;
        let cy = en.y + en.vy * lead;
        this.grid!.pushOut(cx, cy, TANK_COLL_R);
        cx = this.grid!.px;
        cy = this.grid!.py;
        const tol = strict ? Math.min(7, 1 + tof * 4) : Math.min(5, tof * 3);
        const ca = Math.cos(en.angle);
        const sa = Math.sin(en.angle);
        const hx = HL + radius - tol;
        const hy = HW + radius - tol;
        const t1 = segBox(x0, y0, sdx, sdy, len, cx, cy, ca, sa, hx, hy);
        if (t1 < 0) continue;
        if (strict) {
          // must also hit the stationary hypothesis for long flights (robustness vs. dodging)
          if (tof > 0.5) {
            const t2 = segBox(x0, y0, sdx, sdy, len, en.x, en.y, ca, sa, hx + 4, hy + 4);
            if (t2 < 0 && Math.hypot(en.vx, en.vy) < 20) continue;
          }
        }
        const dist = cum + t1;
        if (dist < bestDist) {
          bestDist = dist;
          bestHit = { angle: ang, tof: Math.max(0, (dist - MUZZLE) / speed), targetId: en.id, score: 0 };
        }
      }
    }
    if (!bestHit) return null;
    // self-hit check: before reaching target, the path must not cross our own hull after grace
    if (this.selfCross(n, speed, self.x, self.y, sc, ss, HL + radius + 4, HW + radius + 4, bestDist)) return null;
    return bestHit;
  }

  /**
   * Does the traced path (this.segs, n segments, fired from my centre) overlap my hull at any path
   * distance between the end of self-hit grace and maxD?
   */
  private selfCross(n: number, speed: number, cx: number, cy: number, ca: number, sa: number, hx: number, hy: number, maxD: number): boolean {
    const s = this.segs;
    const len0 = s[4];
    const spawn = n > 1 && len0 < MUZZLE ? len0 : MUZZLE;
    const graceDist = spawn + speed * 0.105;
    for (let i = 0; i < n; i++) {
      const o = i * SEG_STRIDE;
      const cum = s[o + 5];
      const len = s[o + 4];
      if (cum > maxD) break;
      if (cum + len < graceDist) continue;
      if (!this.segBoxIv(s[o], s[o + 1], s[o + 2], s[o + 3], len, cx, cy, ca, sa, hx, hy)) continue;
      const a = cum + this.ivMin;
      const b = cum + this.ivMax;
      if (b >= graceDist && a <= maxD) return true;
    }
    return false;
  }

  private ivMin = 0;
  private ivMax = 0;
  private segBoxIv(x0: number, y0: number, dx: number, dy: number, len: number, cx: number, cy: number, ca: number, sa: number, hx: number, hy: number): boolean {
    const rx = x0 - cx;
    const ry = y0 - cy;
    const ox = rx * ca + ry * sa;
    const oy = -rx * sa + ry * ca;
    const ldx = dx * ca + dy * sa;
    const ldy = -dx * sa + dy * ca;
    let tmin = 0;
    let tmax = len;
    if (ldx > -1e-9 && ldx < 1e-9) {
      if (ox < -hx || ox > hx) return false;
    } else {
      let t1 = (-hx - ox) / ldx;
      let t2 = (hx - ox) / ldx;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return false;
    }
    if (ldy > -1e-9 && ldy < 1e-9) {
      if (oy < -hy || oy > hy) return false;
    } else {
      let t1 = (-hy - oy) / ldy;
      let t2 = (hy - oy) / ldy;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return false;
    }
    this.ivMin = tmin;
    this.ivMax = tmax;
    return true;
  }

  /** Check whether a just-fired shell (missing everything) would come back at us soon. */
  private returnsToSelf(self: Tank, x: number, y: number, ang: number, horizonDist: number): boolean {
    const n = this.trace(x, y, Math.cos(ang), Math.sin(ang), SHELL_R, horizonDist, 8);
    return this.selfCross(n, SHELL_SPEED, self.x, self.y, Math.cos(self.angle), Math.sin(self.angle), HL + 16, HW + 16, horizonDist);
  }

  private nearBuf: Tank[] = [];
  /** Up to `cap` enemies within `range`, nearest first (keeps per-frame cost bounded in 20-tank games). */
  private nearestEnemies(self: Tank, enemies: readonly Tank[], range: number, cap: number): readonly Tank[] {
    const out = this.nearBuf;
    out.length = 0;
    if (enemies.length <= cap) {
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        const dx = e.x - self.x;
        const dy = e.y - self.y;
        if (dx * dx + dy * dy < range * range) out.push(e);
      }
      return out;
    }
    const ds: number[] = [];
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      const dx = e.x - self.x;
      const dy = e.y - self.y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= range * range) continue;
      let j = out.length;
      if (j >= cap && d2 >= ds[cap - 1]) continue;
      out.splice(j, 0, e);
      ds.splice(j, 0, d2);
      while (j > 0 && ds[j - 1] > ds[j]) {
        const td = ds[j]; ds[j] = ds[j - 1]; ds[j - 1] = td;
        const te = out[j]; out[j] = out[j - 1]; out[j - 1] = te;
        j--;
      }
      if (out.length > cap) { out.length = cap; ds.length = cap; }
    }
    return out;
  }

  private aimSearch(ctx: BotContext, enemies: readonly Tank[]): Shot | null {
    const self = ctx.self;
    const N = 120;
    let best: Shot | null = null;
    let bestCost = Infinity;
    const near = this.nearestEnemies(self, enemies, 620, 5);
    if (near.length === 0) return null;
    const consider = (ang: number) => {
      const shot = this.evalShot(ctx, self.x, self.y, ang, 560, 5, SHELL_SPEED, SHELL_R, near, true);
      if (!shot) return;
      const rot = Math.abs(wrap(ang - self.angle)) / TURN_RATE;
      const cost = rot * 1.2 + shot.tof * 0.8;
      if (cost < bestCost) {
        if (shot.tof >= 0.3 && this.returnsToSelf(self, self.x, self.y, ang, 520)) return;
        bestCost = cost;
        shot.score = cost;
        best = shot;
      }
    };
    for (let i = 0; i < N; i++) consider((i / N) * TAU - Math.PI);
    for (const e of near) {
      const b = Math.atan2(e.y - self.y, e.x - self.x);
      consider(b);
      consider(b + 0.02);
      consider(b - 0.02);
    }
    // refine around current heading (cheap immediate shots)
    for (let i = -4; i <= 4; i++) consider(self.angle + i * 0.012);
    return best;
  }

  // ───────────────────────── navigation ─────────────────────────
  /** Returns waypoint toward target point via BFS + string pulling. */
  private navPoint(self: Tank, tx: number, ty: number): [number, number] {
    const g = this.grid!;
    const ti = this.cellOf(tx, ty);
    const f = this.field(ti % g.cols, Math.floor(ti / g.cols));
    let ci = this.cellOf(self.x, self.y);
    if (f[ci] <= 0) return [tx, ty];
    const cells: number[] = [];
    let guard = 0;
    while (f[ci] > 0 && guard++ < 6) {
      const cc = ci % g.cols;
      const rr = (ci - cc) / g.cols;
      let next = -1;
      for (let d = 0; d < 4; d++) {
        if (!g.open(cc, rr, d)) continue;
        const ni = d === 0 ? ci - g.cols : d === 1 ? ci + g.cols : d === 2 ? ci - 1 : ci + 1;
        if (f[ni] === f[ci] - 1) { next = ni; break; }
      }
      if (next < 0) break;
      cells.push(next);
      ci = next;
    }
    let wx = tx;
    let wy = ty;
    if (cells.length > 0) {
      const c0 = cells[0] % g.cols;
      const r0 = Math.floor(cells[0] / g.cols);
      wx = (c0 + 0.5) * g.cell;
      wy = (r0 + 0.5) * g.cell;
      for (let i = cells.length - 1; i >= 1; i--) {
        const cc = cells[i] % g.cols;
        const rr = Math.floor(cells[i] / g.cols);
        const px = (cc + 0.5) * g.cell;
        const py = (rr + 0.5) * g.cell;
        if (this.losClear(self.x, self.y, px, py, this.kEff === K ? 16 : 13)) {
          wx = px;
          wy = py;
          break;
        }
      }
      if (f[cells[cells.length - 1]] === 0 && cells.length <= 1 && this.losClear(self.x, self.y, tx, ty, 13)) {
        wx = tx;
        wy = ty;
      }
    }
    return [wx, wy];
  }

  private steerTo(self: Tank, wx: number, wy: number, maxThr = 1): [number, number] {
    const desired = Math.atan2(wy - self.y, wx - self.x);
    const diff = wrap(desired - self.angle);
    const ad = Math.abs(diff);
    const turn = clamp(diff * 5, -1, 1);
    // smooth speed/turn coupling: keep momentum through bends instead of stop-and-pivot
    const thr = this.kEff !== K
      ? (ad < 0.35 ? maxThr : ad < 0.9 ? 0.55 * maxThr : ad < 1.5 ? 0.15 : 0)
      : ad < 0.3 ? maxThr : clamp(1.15 * Math.cos(ad) - 0.1, 0, 1) * maxThr;
    return [thr, turn];
  }

  // ───────────────────────── main ─────────────────────────
  override decide(ctx: BotContext): Decision {
    const self = ctx.self;
    if (!self.alive) return { throttle: 0, turn: 0, fire: false };
    if (this.mapRef !== ctx.map || !this.grid) {
      this.mapRef = ctx.map;
      this.grid = new Grid(ctx.map);
      this.fieldCache = new Map();
    }
    if (self.chargingWeapon !== null) {
      this.prevFire = false;
      return { throttle: 0, turn: 0, fire: false };
    }
    const enemies = ctx.enemies;

    // shorter horizon in crowded games keeps 20-tank frame time bounded
    this.kEff = enemies.length > 5 ? K_CROWD : K;
    this.clearHazards();
    this.buildHazards(ctx);

    // stuck detection
    const moved = Math.hypot(self.x - this.lastX, self.y - this.lastY);
    this.lastX = self.x;
    this.lastY = self.y;

    if (self.heldWeapon !== this.lastHeld) {
      this.lastHeld = self.heldWeapon;
      this.heldSince = ctx.time;
    }

    let ithr = 0;
    let iturn = 0;
    let wantFire = false;
    let fireAngleCheck = true; // whether fire must be validated by shell trace
    let mode = 'idle';

    // ── own frag in flight: remote detonation ──
    let myFrag: BulletObservation | null = null;
    for (const b of ctx.bullets) {
      if (b.kind === 'frag' && b.ownerId === self.id && b.capturedBy === null) { myFrag = b; break; }
    }
    let detonate = false;
    if (myFrag) {
      let dmin = Infinity;
      for (const e of enemies) dmin = Math.min(dmin, Math.hypot(e.x - myFrag.x, e.y - myFrag.y));
      const dSelf = Math.hypot(self.x - myFrag.x, self.y - myFrag.y);
      if (myFrag.age >= 0.1 && dSelf > 70 && (dmin < 42 || (dmin < 85 && dmin > this.fragPrevDist + 0.3))) {
        detonate = true;
      }
      this.fragPrevDist = dmin;
    } else {
      this.fragPrevDist = Infinity;
    }

    // ── target selection ──
    let target: Tank | null = null;
    let targetPD = Infinity;
    for (const e of enemies) {
      const pd = this.pathDist(self.x, self.y, e.x, e.y) + Math.hypot(e.x - self.x, e.y - self.y) / 400;
      if (pd < targetPD) { targetPD = pd; target = e; }
    }

    // ── special weapons ──
    const held = self.heldWeapon;
    let specialFire = false;
    if (held && self.heldCharges > 0 && target && !myFrag) {
      const r = this.useHeld(ctx, held, enemies, target);
      if (r) {
        ithr = r[0];
        iturn = r[1];
        specialFire = r[2];
        mode = 'special-' + held;
        fireAngleCheck = false;
      }
    }

    // ── offense: aim search ──
    let shot: Shot | null = null;
    if (mode === 'idle' && !held && enemies.length > 0) {
      if (ctx.tick - this.lastAimTick >= 3 || !this.lastShot) {
        this.lastShot = this.aimSearch(ctx, enemies);
        this.lastAimTick = ctx.tick;
      }
      shot = this.lastShot;
      if (shot && shot.score < 1.6) {
        const diff = wrap(shot.angle - self.angle);
        iturn = clamp(diff * 28, -1, 1);
        ithr = 0;
        mode = 'aim';
      }
    }

    // ── navigation ──
    if (mode === 'idle') {
      let goal: [number, number] | null = null;
      const pk = this.choosePickup(ctx, enemies);
      if (pk) {
        goal = pk;
        mode = 'pickup';
      } else if (target) {
        goal = [target.x, target.y];
        mode = 'hunt';
      }
      if (goal) {
        const [wx, wy] = this.navPoint(self, goal[0], goal[1]);
        const st = this.steerTo(self, wx, wy);
        ithr = st[0];
        iturn = st[1];
        // when hunting and close with line of sight, don't ram: hover
        if (mode === 'hunt' && target) {
          const d = Math.hypot(target.x - self.x, target.y - self.y);
          if (d < 110 && this.losClear(self.x, self.y, target.x, target.y, 3)) {
            ithr = Math.min(ithr, 0);
            const diff = wrap(Math.atan2(target.y - self.y, target.x - self.x) - self.angle);
            iturn = clamp(diff * 6, -1, 1);
          }
        }
      }
    }

    // ── unstick ── (reverse away while rotating the nose toward the desired heading)
    if (ctx.time < this.unstickUntil) {
      ithr = -this.unstickDir;
      iturn = this.unstickTurn;
    } else if (Math.abs(this.lastThrOut) > 0.4 && Math.abs(ithr) > 0.4 && moved < 0.15) {
      this.stuckTicks++;
      if (this.stuckTicks > 18) {
        this.unstickUntil = ctx.time + 0.3;
        this.unstickDir = this.lastThrOut > 0 ? 1 : -1;
        this.unstickTurn = iturn > 0.05 ? 1 : iturn < -0.05 ? -1 : (ctx.tick & 1) ? 1 : -1;
        this.stuckTicks = 0;
      }
    } else {
      this.stuckTicks = 0;
    }

    // ── safety layer ──
    const [thr, turn, endangered] = this.chooseSafe(self, ithr, iturn);
    // laser / railgun charging immobilises us: only start the charge if standing still is safe
    if (specialFire && (held === 'laser' || held === 'railgun')) {
      if (endangered || thr !== ithr || turn !== iturn) specialFire = false;
      else if (this.bN > 0 || this.mineX.length > 0 || this.beamK.length > 0) {
        this.simPoses(self, 0, 0);
        this.evalPoses(3.0);
        const need = Math.ceil(((held === 'laser' ? 0.35 : 0.45) + 0.2) / SDT);
        if (this.evalFirst <= need) specialFire = false;
      }
    }

    // ── firing ──
    let fire = false;
    if (myFrag) {
      fire = detonate && !this.prevFire;
    } else if (specialFire) {
      fire = true;
    } else if (!held && self.magnetRemaining <= 0 && enemies.length > 0 && self.fireCooldown <= DT + 1e-9 && (ctx.unlimitedAmmo || self.ammo > 0)) {
      const na = self.angle + turn * TURN_RATE * DT;
      const spd = thr >= 0 ? thr * SPEED : thr * REV_SPEED;
      const nx = self.x + Math.cos(na) * spd * DT;
      const ny = self.y + Math.sin(na) * spd * DT;
      const s2 = this.evalShot(ctx, nx, ny, na, 560, 5, SHELL_SPEED, SHELL_R, this.nearestEnemies(self, enemies, 620, 6), true);
      if (s2 && s2.tof < 1.9) {
        let ownNear = 0;
        for (const b of ctx.bullets) {
          if (b.ownerId === self.id && b.capturedBy === null && Math.abs(b.x - self.x) < 260 && Math.abs(b.y - self.y) < 260) ownNear++;
        }
        const crowdOk = ownNear < 3 || s2.tof < 0.55;
        let safe = !this.returnsToSelf(self, nx, ny, na, 520) || s2.tof < 0.3;
        if (safe && self.activeBuff === 'triple') {
          safe = !this.returnsToSelf(self, nx, ny, na + 0.17, 420) && !this.returnsToSelf(self, nx, ny, na - 0.17, 420);
        }
        if (safe && crowdOk) fire = true;
      }
      void fireAngleCheck;
      void wantFire;
    }
    this.prevFire = fire;
    this.lastThrOut = thr;
    return { throttle: thr, turn, fire, debug: { mode } };
  }

  private choosePickup(ctx: BotContext, enemies: readonly Tank[]): [number, number] | null {
    const self = ctx.self;
    let best: [number, number] | null = null;
    let bestScore = 0.4;
    for (const p of ctx.pickups) {
      let val = PICKUP_VALUE[p.type];
      if (p.type === 'shield' && self.hasShield) val = 0.3;
      if ((p.type === 'rapid' || p.type === 'triple') && self.activeBuff && self.buffRemaining > 2) val *= 0.3;
      if (
        (p.type === 'laser' || p.type === 'railgun' || p.type === 'homing' || p.type === 'frag' || p.type === 'mine') &&
        self.heldWeapon !== null
      ) val *= 0.2;
      const md = this.pathDist(self.x, self.y, p.x, p.y);
      if (md > 12) continue;
      const travel = (md * 64) / 95 + 0.4;
      if (travel > p.remaining) continue;
      let ed = 999;
      for (const e of enemies) ed = Math.min(ed, this.pathDist(e.x, e.y, p.x, p.y));
      if (ed + 1 < md) continue;
      const score = val - md * 0.18;
      if (score > bestScore) {
        bestScore = score;
        best = [p.x, p.y];
      }
    }
    return best;
  }

  /** Special weapon usage. Returns [throttle, turn, fire] or null to fall back to default behaviour. */
  private useHeld(ctx: BotContext, held: string, enemies: readonly Tank[], target: Tank): [number, number, boolean] | null {
    const self = ctx.self;
    const ready = self.fireCooldown <= DT + 1e-9;
    if (held === 'mine') {
      // drop mines while moving through corridors when an enemy is around, or just dump them
      const d = Math.hypot(target.x - self.x, target.y - self.y);
      const holdT = ctx.time - this.heldSince;
      if (ready && (d < 260 || holdT > 4) && !this.prevFire) {
        // only drop if the mine will not be right where we're going: we're moving forward
        if (Math.hypot(self.vx, self.vy) > 40) return this.navToTarget(self, target, true);
      }
      return null;
    }
    if (held === 'railgun') {
      let bestAng = 0;
      let bestCount = 0;
      for (const e of enemies) {
        const lead = 0.45;
        const px = e.x + e.vx * lead * 0.6;
        const py = e.y + e.vy * lead * 0.6;
        const ang = Math.atan2(py - self.y, px - self.x);
        let count = 0;
        const dx = Math.cos(ang);
        const dy = Math.sin(ang);
        for (const o of enemies) {
          const rx = o.x - self.x;
          const ry = o.y - self.y;
          if (rx * dx + ry * dy < 0) continue;
          if (Math.abs(rx * dy - ry * dx) < 8 + HW - 2) count++;
        }
        if (count > bestCount) { bestCount = count; bestAng = ang; }
      }
      if (bestCount > 0) {
        const diff = wrap(bestAng - self.angle);
        const turn = clamp(diff * 28, -1, 1);
        // fire if current heading (after this tick) keeps targets in beam
        const na = self.angle + turn * TURN_RATE * DT;
        const dx = Math.cos(na);
        const dy = Math.sin(na);
        let ok = false;
        for (const o of enemies) {
          const rx = o.x + o.vx * 0.2 - self.x;
          const ry = o.y + o.vy * 0.2 - self.y;
          if (rx * dx + ry * dy < 0) continue;
          const perp = Math.abs(rx * dy - ry * dx);
          const rx2 = o.x - self.x;
          const ry2 = o.y - self.y;
          const perp2 = Math.abs(rx2 * dy - ry2 * dx);
          if (perp < 8 + HW - 3 && perp2 < 8 + HW - 1) ok = true;
        }
        return [0, turn, ok && ready && !this.prevFire];
      }
      return null;
    }
    if (held === 'laser') {
      if (ctx.tick - this.lastAimTick >= 3 || !this.lastShot) {
        this.lastShot = this.laserSearch(ctx, enemies);
        this.lastAimTick = ctx.tick;
      }
      const shot = this.lastShot;
      if (shot) {
        const diff = wrap(shot.angle - self.angle);
        const turn = clamp(diff * 28, -1, 1);
        let fire = false;
        if (Math.abs(diff) < 0.03 && ready && !this.prevFire) {
          fire = this.laserHits(ctx, self.x, self.y, self.angle, enemies);
        }
        return [0, turn, fire];
      }
      return null;
    }
    if (held === 'homing') {
      const pd = this.pathDist(self.x, self.y, target.x, target.y);
      if (pd <= 9) {
        const [wx, wy] = this.navPoint(self, target.x, target.y);
        const desired = Math.atan2(wy - self.y, wx - self.x);
        const diff = wrap(desired - self.angle);
        const turn = clamp(diff * 10, -1, 1);
        const clear = !this.grid!.ray(self.x, self.y, Math.cos(self.angle), Math.sin(self.angle), 60, 4);
        return [Math.abs(diff) < 0.5 ? 0.6 : 0, turn, Math.abs(diff) < 0.25 && clear && ready && !this.prevFire];
      }
      return null;
    }
    if (held === 'frag') {
      const near = enemies.filter((e) => Math.hypot(e.x - self.x, e.y - self.y) < 380);
      if (near.length === 0) return null;
      if (ctx.tick - this.lastAimTick >= 3 || !this.lastShot) {
        let best: Shot | null = null;
        for (let i = 0; i < 72; i++) {
          const ang = (i / 72) * TAU - Math.PI;
          const s = this.evalShot(ctx, self.x, self.y, ang, 380, 2, 145, 3.8, near, false);
          if (s && s.tof < 2.4) {
            s.score = Math.abs(wrap(ang - self.angle)) / TURN_RATE + s.tof * 0.5;
            if (!best || s.score < best.score) best = s;
          }
        }
        for (const e of near) {
          const ang = Math.atan2(e.y - self.y, e.x - self.x);
          const s = this.evalShot(ctx, self.x, self.y, ang, 380, 2, 145, 3.8, near, false);
          if (s && s.tof < 2.4) {
            s.score = Math.abs(wrap(ang - self.angle)) / TURN_RATE + s.tof * 0.5;
            if (!best || s.score < best.score) best = s;
          }
        }
        this.lastShot = best;
        this.lastAimTick = ctx.tick;
      }
      const shot = this.lastShot;
      if (shot) {
        const diff = wrap(shot.angle - self.angle);
        const turn = clamp(diff * 28, -1, 1);
        return [0, turn, Math.abs(diff) < 0.06 && ready && !this.prevFire];
      }
      return null;
    }
    return null;
  }

  private navToTarget(self: Tank, target: Tank, fire: boolean): [number, number, boolean] {
    const [wx, wy] = this.navPoint(self, target.x, target.y);
    const st = this.steerTo(self, wx, wy);
    return [st[0], st[1], fire];
  }

  private laserHits(ctx: BotContext, x: number, y: number, ang: number, enemies: readonly Tank[]): boolean {
    const n = this.trace(x, y, Math.cos(ang), Math.sin(ang), 2.0, 3200, 6);
    const s = this.segs;
    const self = ctx.self;
    const sc = Math.cos(self.angle);
    const ss = Math.sin(self.angle);
    for (let i = 0; i < n; i++) {
      const o = i * SEG_STRIDE;
      let bestT = s[o + 4];
      let victimEnemy = false;
      let victimSelf = false;
      for (const e of enemies) {
        const ca = Math.cos(e.angle);
        const sa = Math.sin(e.angle);
        const px = e.x + e.vx * 0.35;
        const py = e.y + e.vy * 0.35;
        const t1 = segBox(s[o], s[o + 1], s[o + 2], s[o + 3], s[o + 4], px, py, ca, sa, HL - 1, HW - 1);
        const t2 = segBox(s[o], s[o + 1], s[o + 2], s[o + 3], s[o + 4], e.x, e.y, ca, sa, HL - 1, HW - 1);
        if (t1 >= 0 && t2 >= 0) {
          const t = Math.min(t1, t2);
          if (t < bestT) { bestT = t; victimEnemy = true; victimSelf = false; }
        }
      }
      if (s[o + 6] >= 1) {
        const t = segBox(s[o], s[o + 1], s[o + 2], s[o + 3], s[o + 4], self.x, self.y, sc, ss, HL + 4, HW + 4);
        if (t >= 0 && t <= bestT) { victimSelf = true; victimEnemy = false; bestT = t; }
      }
      if (victimSelf) return false;
      if (victimEnemy) return true;
    }
    return false;
  }

  private laserSearch(ctx: BotContext, enemies: readonly Tank[]): Shot | null {
    const self = ctx.self;
    let best: Shot | null = null;
    const N = 180;
    for (let i = 0; i < N; i++) {
      const ang = (i / N) * TAU - Math.PI;
      if (this.laserHits(ctx, self.x, self.y, ang, enemies)) {
        const score = Math.abs(wrap(ang - self.angle));
        if (!best || score < best.score) best = { angle: ang, tof: 0, targetId: '', score };
      }
    }
    return best;
  }
}
