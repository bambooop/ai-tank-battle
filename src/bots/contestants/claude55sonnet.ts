import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import type {
  BotContext,
  ChargingBeamObservation,
  ContestantMetadata,
  Decision,
  ReadonlyGameMap,
  Tank,
} from '../../engine/types.ts';
import { traceBounces } from '../../engine/geometry.ts';
import { bfsDistanceField } from '../../engine/queries.ts';

export const CLAUDE55SONNET_META: ContestantMetadata = {
  id: 'claude55sonnet',
  name: 'Claude 5.5 Sonnet',
  shortName: 'Claude 5.5',
  subtitle: 'Anthropic Contestant',
  color: '#d97757',
};

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------
const PI = Math.PI;
const TWO_PI = Math.PI * 2;
const TICK_DT = 1 / 120;
const MAX_SPEED = 108;
const REV_SPEED = 78;
const TURN_RATE = 3.9;
const BODY_R = 17;
const WALL_R = 3;
const SHELL_R = 2.7;
const SHELL_OFF = WALL_R + SHELL_R;
const SHELL_SPEED = 140;
const MUZZLE = 27.75;
const SELF_R = 19;

const K = 12; // lookahead steps
const STEP_DT = 0.05; // seconds per lookahead step
const HORIZON = K * STEP_DT;
const MAX_THREATS = 40;
const MAX_MINES = 24;
const MAX_BEAMS = 8;

// candidate controls: [throttle, turn]
const CAND_T = [0, 1, 1, 1, 1, 1, 0, 0, -1, -1, -1, 0.5, 0.5];
const CAND_U = [0, 0, -1, 1, -0.4, 0.4, -1, 1, 0, -1, 1, -1, 1];
const STATIC_CANDS = CAND_T.length;

function wrap(a: number): number {
  while (a > PI) a -= TWO_PI;
  while (a < -PI) a += TWO_PI;
  return a;
}

function clampN(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function segDist2(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const ex = x1 - x0;
  const ey = y1 - y0;
  const l2 = ex * ex + ey * ey;
  let t = l2 > 1e-9 ? ((px - x0) * ex + (py - y0) * ey) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = x0 + ex * t - px;
  const qy = y0 + ey * t - py;
  return qx * qx + qy * qy;
}

function pickupValue(type: string, self: Tank): number {
  let v: number;
  switch (type) {
    case 'railgun': v = 5.5; break;
    case 'divineShield': v = 3.8; break;
    case 'laser': v = 3.6; break;
    case 'homing': v = 3.4; break;
    case 'magnet': v = 3.2; break;
    case 'triple': v = 3.2; break;
    case 'frag': v = 3.0; break;
    case 'rapid': v = 3.0; break;
    case 'camouflage': v = 2.6; break;
    case 'mine': v = 2.2; break;
    case 'shield': v = self.hasShield ? 0.6 : 3.6; break;
    default: v = 1; break;
  }
  const held = type === 'railgun' || type === 'laser' || type === 'homing' || type === 'frag' || type === 'mine';
  if (held && self.heldWeapon !== null && type !== 'railgun') v *= 0.45;
  if ((type === 'rapid' || type === 'triple') && self.activeBuff !== null && self.buffRemaining > 3) v *= 0.5;
  if (type === 'divineShield' && self.divineShieldRemaining > 0) v *= 0.3;
  if (type === 'camouflage' && self.camoRemaining > 0) v *= 0.3;
  if (type === 'magnet' && self.magnetRemaining > 0) v *= 0.3;
  return v;
}

// ---------------------------------------------------------------------------
// contestant
// ---------------------------------------------------------------------------
export class Claude55SonnetContestant extends AbstractPlayer {
  // static map knowledge (rebuilt from map.walls)
  gridMap: ReadonlyGameMap | null = null;
  cols = 20;
  rows = 10;
  cell = 64;
  width = 1280;
  height = 640;
  hW: Uint8Array = new Uint8Array(0);
  vW: Uint8Array = new Uint8Array(0);

  // scratch buffers
  buf = new Float64Array(64);
  lastWallHit = false;
  thrX = new Float64Array(MAX_THREATS * K);
  thrY = new Float64Array(MAX_THREATS * K);
  thrR = new Float64Array(MAX_THREATS);
  thrW = new Float64Array(MAX_THREATS);
  thrCount = 0;
  mnX = new Float64Array(MAX_MINES);
  mnY = new Float64Array(MAX_MINES);
  mnA = new Float64Array(MAX_MINES);
  mineCount = 0;
  beamRef: ChargingBeamObservation[] = [];
  beamTh = new Float64Array(MAX_BEAMS);
  beamCount = 0;
  posX = new Float64Array(K + 1);
  posY = new Float64Array(K + 1);

  // distance fields
  field: Int16Array | null = null;
  fieldKey = -1;
  fieldMap: ReadonlyGameMap | null = null;
  gf: Int16Array | null = null;
  gfKey = -1;
  gfMap: ReadonlyGameMap | null = null;
  wpX = 0;
  wpY = 0;

  // behaviour state
  rng = 1;
  targetId = '';
  roamCol = -1;
  roamRow = -1;
  roamUntil = 0;
  lastFire = false;
  heldType: string | null = null;
  heldSince = 0;
  stuckX = 0;
  stuckY = 0;
  stuckTime = 0;
  unstickUntil = 0;
  unstickDir = 1;
  lastCand = -1;
  idleDanger = 0;
  outT = 0;
  outU = 0;

  // bounce-shot cache
  bnTick = -100;
  bnId = '';
  bnKind = '';
  bnAngle = Number.NaN;
  bnLen = 0;
  bnTx = 0;
  bnTy = 0;

  constructor() {
    super(CLAUDE55SONNET_META);
  }

  override onRoundStart(_roundIndex: number, _seed: number): void {
    this.rng = ((_seed | 0) ^ 0x9e3779b1) >>> 0 || 1;
    this.gridMap = null;
    this.field = null;
    this.fieldKey = -1;
    this.fieldMap = null;
    this.gf = null;
    this.gfKey = -1;
    this.gfMap = null;
    this.targetId = '';
    this.roamCol = -1;
    this.roamRow = -1;
    this.roamUntil = 0;
    this.lastFire = false;
    this.heldType = null;
    this.heldSince = 0;
    this.stuckX = 0;
    this.stuckY = 0;
    this.stuckTime = 0;
    this.unstickUntil = 0;
    this.unstickDir = 1;
    this.lastCand = -1;
    this.idleDanger = 0;
    this.outT = 0;
    this.outU = 0;
    this.bnTick = -100;
    this.bnId = '';
    this.bnKind = '';
    this.bnAngle = Number.NaN;
    this.thrCount = 0;
    this.mineCount = 0;
    this.beamCount = 0;
  }

  override decide(ctx: BotContext): Decision {
    try {
      return this.think(ctx);
    } catch {
      this.lastFire = false;
      return { throttle: 0, turn: 0, fire: false };
    }
  }

  // -------------------------------------------------------------------------
  // utilities
  // -------------------------------------------------------------------------
  rand(): number {
    let x = this.rng;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.rng = x === 0 ? 1 : x;
    return (this.rng >>> 0) / 4294967296;
  }

  ensureGrid(map: ReadonlyGameMap): void {
    if (this.gridMap === map) return;
    this.gridMap = map;
    this.cols = map.cols;
    this.rows = map.rows;
    this.cell = map.cell;
    this.width = map.width;
    this.height = map.height;
    const cols = this.cols;
    const rows = this.rows;
    const cell = this.cell;
    this.hW = new Uint8Array((rows + 1) * cols);
    this.vW = new Uint8Array(rows * (cols + 1));
    for (let c = 0; c < cols; c++) {
      this.hW[c] = 1;
      this.hW[rows * cols + c] = 1;
    }
    for (let r = 0; r < rows; r++) {
      this.vW[r * (cols + 1)] = 1;
      this.vW[r * (cols + 1) + cols] = 1;
    }
    const walls = map.walls;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const ddx = Math.abs(w.x2 - w.x1);
      const ddy = Math.abs(w.y2 - w.y1);
      if (ddx >= ddy) {
        const r = Math.round((w.y1 + w.y2) / 2 / cell);
        if (r < 0 || r > rows) continue;
        const a = Math.round(Math.min(w.x1, w.x2) / cell);
        const b = Math.round(Math.max(w.x1, w.x2) / cell);
        for (let c = a; c < b; c++) if (c >= 0 && c < cols) this.hW[r * cols + c] = 1;
      } else {
        const c = Math.round((w.x1 + w.x2) / 2 / cell);
        if (c < 0 || c > cols) continue;
        const a = Math.round(Math.min(w.y1, w.y2) / cell);
        const b = Math.round(Math.max(w.y1, w.y2) / cell);
        for (let r = a; r < b; r++) if (r >= 0 && r < rows) this.vW[r * (cols + 1) + c] = 1;
      }
    }
  }

  /** Fast grid bounce tracer. Writes polyline points into this.buf, returns point count. */
  trace(x0: number, y0: number, ang: number, maxLen: number, maxB: number, off: number): number {
    const buf = this.buf;
    const cell = this.cell;
    const cols = this.cols;
    const rows = this.rows;
    let x = x0;
    let y = y0;
    let dx = Math.cos(ang);
    let dy = Math.sin(ang);
    let c = Math.floor(x / cell);
    let r = Math.floor(y / cell);
    if (c < 0) c = 0;
    else if (c >= cols) c = cols - 1;
    if (r < 0) r = 0;
    else if (r >= rows) r = rows - 1;
    buf[0] = x;
    buf[1] = y;
    let n = 1;
    let left = maxLen;
    let bounces = 0;
    this.lastWallHit = false;
    for (let it = 0; it < 48 && left > 1e-6; it++) {
      let tx = Infinity;
      let ty = Infinity;
      let wallX = false;
      let wallY = false;
      if (dx > 1e-9) {
        const line = (c + 1) * cell;
        wallX = this.vW[r * (cols + 1) + c + 1] === 1;
        tx = ((wallX ? line - off : line) - x) / dx;
        if (tx < 0) tx = 0;
      } else if (dx < -1e-9) {
        const line = c * cell;
        wallX = this.vW[r * (cols + 1) + c] === 1;
        tx = ((wallX ? line + off : line) - x) / dx;
        if (tx < 0) tx = 0;
      }
      if (dy > 1e-9) {
        const line = (r + 1) * cell;
        wallY = this.hW[(r + 1) * cols + c] === 1;
        ty = ((wallY ? line - off : line) - y) / dy;
        if (ty < 0) ty = 0;
      } else if (dy < -1e-9) {
        const line = r * cell;
        wallY = this.hW[r * cols + c] === 1;
        ty = ((wallY ? line + off : line) - y) / dy;
        if (ty < 0) ty = 0;
      }
      const t = tx < ty ? tx : ty;
      if (t >= left) {
        x += dx * left;
        y += dy * left;
        buf[2 * n] = x;
        buf[2 * n + 1] = y;
        n++;
        left = 0;
        break;
      }
      x += dx * t;
      y += dy * t;
      left -= t;
      if (tx <= ty) {
        if (wallX) {
          buf[2 * n] = x;
          buf[2 * n + 1] = y;
          n++;
          if (bounces >= maxB) {
            this.lastWallHit = true;
            break;
          }
          bounces++;
          dx = -dx;
        } else {
          c += dx > 0 ? 1 : -1;
        }
      } else {
        if (wallY) {
          buf[2 * n] = x;
          buf[2 * n + 1] = y;
          n++;
          if (bounces >= maxB) {
            this.lastWallHit = true;
            break;
          }
          bounces++;
          dy = -dy;
        } else {
          r += dy > 0 ? 1 : -1;
        }
      }
      if (n > 28) break;
    }
    if (n < 2) {
      buf[2] = x;
      buf[3] = y;
      n = 2;
    }
    return n;
  }

  pointAt(n: number, s: number, ox: Float64Array, oy: Float64Array, idx: number): void {
    const b = this.buf;
    let acc = 0;
    for (let i = 0; i < n - 1; i++) {
      const x0 = b[2 * i];
      const y0 = b[2 * i + 1];
      const x1 = b[2 * i + 2];
      const y1 = b[2 * i + 3];
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (acc + len >= s) {
        const f = len > 1e-9 ? (s - acc) / len : 0;
        ox[idx] = x0 + (x1 - x0) * f;
        oy[idx] = y0 + (y1 - y0) * f;
        return;
      }
      acc += len;
    }
    ox[idx] = b[2 * (n - 1)];
    oy[idx] = b[2 * (n - 1) + 1];
  }

  /** Check polyline in buf against target and self. Returns arclength of target hit or -1. */
  evalPath(n: number, tx: number, ty: number, hitR: number, sx: number, sy: number): number {
    const b = this.buf;
    let acc = 0;
    const hr2 = hitR * hitR;
    const sr2 = SELF_R * SELF_R;
    for (let i = 0; i < n - 1; i++) {
      const x0 = b[2 * i];
      const y0 = b[2 * i + 1];
      const x1 = b[2 * i + 2];
      const y1 = b[2 * i + 3];
      const ex = x1 - x0;
      const ey = y1 - y0;
      const l2 = ex * ex + ey * ey;
      if (l2 < 1e-9) continue;
      const len = Math.sqrt(l2);
      let tt = ((tx - x0) * ex + (ty - y0) * ey) / l2;
      tt = tt < 0 ? 0 : tt > 1 ? 1 : tt;
      let qx = x0 + ex * tt - tx;
      let qy = y0 + ey * tt - ty;
      const hitT = qx * qx + qy * qy <= hr2;
      let ss = ((sx - x0) * ex + (sy - y0) * ey) / l2;
      ss = ss < 0 ? 0 : ss > 1 ? 1 : ss;
      qx = x0 + ex * ss - sx;
      qy = y0 + ey * ss - sy;
      const hitS = i > 0 && qx * qx + qy * qy <= sr2;
      if (hitT && hitS) return ss < tt ? -1 : acc + tt * len;
      if (hitS) return -1;
      if (hitT) return acc + tt * len;
      acc += len;
    }
    return -1;
  }

  blocked(x: number, y: number, rad: number): boolean {
    const cell = this.cell;
    const cols = this.cols;
    const rows = this.rows;
    const lim = rad + WALL_R;
    if (x < lim || y < lim || x > this.width - lim || y > this.height - lim) return true;
    const lim2 = lim * lim;
    const c0 = Math.floor(x / cell);
    const r0 = Math.floor(y / cell);
    for (let ci = c0; ci <= c0 + 1; ci++) {
      const dx = x - ci * cell;
      if (dx * dx >= lim2) continue;
      for (let rr = r0 - 1; rr <= r0 + 1; rr++) {
        if (rr < 0 || rr >= rows) continue;
        if (this.vW[rr * (cols + 1) + ci] !== 1) continue;
        const y0 = rr * cell;
        const y1 = y0 + cell;
        const cy = y < y0 ? y0 : y > y1 ? y1 : y;
        const dy = y - cy;
        if (dx * dx + dy * dy < lim2) return true;
      }
    }
    for (let ri = r0; ri <= r0 + 1; ri++) {
      const dy = y - ri * cell;
      if (dy * dy >= lim2) continue;
      for (let cc = c0 - 1; cc <= c0 + 1; cc++) {
        if (cc < 0 || cc >= cols) continue;
        if (this.hW[ri * cols + cc] !== 1) continue;
        const x0 = cc * cell;
        const x1 = x0 + cell;
        const cx = x < x0 ? x0 : x > x1 ? x1 : x;
        const dx = x - cx;
        if (dx * dx + dy * dy < lim2) return true;
      }
    }
    return false;
  }

  cellIndexCol(x: number): number {
    return clampN(Math.floor(x / this.cell), 0, this.cols - 1);
  }

  cellIndexRow(y: number): number {
    return clampN(Math.floor(y / this.cell), 0, this.rows - 1);
  }

  /** Sets this.wpX/wpY to the next waypoint toward goal cell. Returns false when unreachable. */
  pathStep(self: Tank, gc: number, gr: number, map: ReadonlyGameMap): boolean {
    const cols = this.cols;
    const cell = this.cell;
    const key = gr * cols + gc;
    if (this.gf === null || this.gfKey !== key || this.gfMap !== map) {
      this.gf = bfsDistanceField({ col: gc, row: gr }, map);
      this.gfKey = key;
      this.gfMap = map;
    }
    const f = this.gf;
    const c = this.cellIndexCol(self.x);
    const r = this.cellIndexRow(self.y);
    const cur = f[r * cols + c];
    if (cur < 0) {
      this.wpX = (gc + 0.5) * cell;
      this.wpY = (gr + 0.5) * cell;
      return false;
    }
    if (cur === 0) {
      this.wpX = (gc + 0.5) * cell;
      this.wpY = (gr + 0.5) * cell;
      return true;
    }
    const n1 = this.bestNeighbor(f, c, r);
    if (n1 < 0) {
      this.wpX = (gc + 0.5) * cell;
      this.wpY = (gr + 0.5) * cell;
      return false;
    }
    const c1 = n1 % cols;
    const r1 = (n1 - c1) / cols;
    let wc = c1;
    let wr = r1;
    if (f[n1] > 0) {
      const n2 = this.bestNeighbor(f, c1, r1);
      if (n2 >= 0) {
        const c2 = n2 % cols;
        const r2 = (n2 - c2) / cols;
        if ((c2 - c1 === c1 - c && r2 - r1 === r1 - r)) {
          wc = c2;
          wr = r2;
        }
      }
    }
    this.wpX = (wc + 0.5) * cell;
    this.wpY = (wr + 0.5) * cell;
    return true;
  }

  bestNeighbor(f: Int16Array, c: number, r: number): number {
    const cols = this.cols;
    const rows = this.rows;
    const cur = f[r * cols + c];
    let best = -1;
    let bv = cur;
    if (c + 1 < cols && this.vW[r * (cols + 1) + c + 1] !== 1) {
      const v = f[r * cols + c + 1];
      if (v >= 0 && v < bv) { bv = v; best = r * cols + c + 1; }
    }
    if (c - 1 >= 0 && this.vW[r * (cols + 1) + c] !== 1) {
      const v = f[r * cols + c - 1];
      if (v >= 0 && v < bv) { bv = v; best = r * cols + c - 1; }
    }
    if (r + 1 < rows && this.hW[(r + 1) * cols + c] !== 1) {
      const v = f[(r + 1) * cols + c];
      if (v >= 0 && v < bv) { bv = v; best = (r + 1) * cols + c; }
    }
    if (r - 1 >= 0 && this.hW[r * cols + c] !== 1) {
      const v = f[(r - 1) * cols + c];
      if (v >= 0 && v < bv) { bv = v; best = (r - 1) * cols + c; }
    }
    return best;
  }

  /** Is there a clean straight shell path from our muzzle toward (tx,ty)? Returns aim angle or NaN. */
  directAngle(self: Tank, tx: number, ty: number, tvx: number, tvy: number, lead: number): number {
    const dist0 = Math.hypot(tx - self.x, ty - self.y);
    const t = Math.min(dist0 / SHELL_SPEED, 0.8) * lead;
    let px = tx + tvx * t;
    let py = ty + tvy * t;
    for (let pass = 0; pass < 2; pass++) {
      let a = Math.atan2(py - self.y, px - self.x);
      const mx = self.x + Math.cos(a) * MUZZLE;
      const my = self.y + Math.sin(a) * MUZZLE;
      a = Math.atan2(py - my, px - mx);
      const d = Math.hypot(px - mx, py - my);
      this.trace(mx, my, a, d, 0, SHELL_OFF);
      if (!this.lastWallHit) return a;
      if (lead === 0) break;
      px = tx;
      py = ty;
    }
    return Number.NaN;
  }

  /** Scan angles for bouncing shots that reach the target. Stores result in bn* cache. */
  scanBounce(
    self: Tank, tx: number, ty: number, id: string, kind: string,
    maxB: number, maxLen: number, hitR: number, off: number, tick: number,
  ): void {
    this.bnTick = tick;
    this.bnId = id;
    this.bnKind = kind;
    this.bnTx = tx;
    this.bnTy = ty;
    this.bnAngle = Number.NaN;
    this.bnLen = 0;
    const NA = 120;
    let bestScore = 1e18;
    for (let i = 0; i < NA; i++) {
      const a = (i * TWO_PI) / NA;
      const mx = self.x + Math.cos(a) * MUZZLE;
      const my = self.y + Math.sin(a) * MUZZLE;
      const n = this.trace(mx, my, a, maxLen, maxB, off);
      const s = this.evalPath(n, tx, ty, hitR, self.x, self.y);
      if (s < 0) continue;
      const sc = s + (n - 2) * 90;
      if (sc < bestScore) {
        bestScore = sc;
        this.bnAngle = a;
        this.bnLen = s + MUZZLE;
      }
    }
  }

  /** Verify a bouncing shot using the official tracer. */
  verifyBounce(self: Tank, map: ReadonlyGameMap, angle: number, tx: number, ty: number, hitR: number, maxB: number, maxLen: number, radius: number): boolean {
    const mx = self.x + Math.cos(angle) * MUZZLE;
    const my = self.y + Math.sin(angle) * MUZZLE;
    const bt = traceBounces({ x: mx, y: my }, angle, maxB, maxLen, radius, map);
    const pts = bt.points;
    if (pts.length < 2) return false;
    const lim = (hitR + 5) * (hitR + 5);
    for (let i = 0; i < pts.length - 1; i++) {
      if (segDist2(tx, ty, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) <= lim) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // hazard modelling
  // -------------------------------------------------------------------------
  buildThreats(ctx: BotContext, self: Tank): void {
    let cnt = 0;
    const bl = ctx.bullets;
    for (let i = 0; i < bl.length && cnt < MAX_THREATS; i++) {
      const b = bl[i];
      if (b.capturedBy === self.id) continue;
      const sp = Math.hypot(b.vx, b.vy);
      if (sp < 5) continue;
      const reach = sp * HORIZON + 48;
      const dx = b.x - self.x;
      const dy = b.y - self.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > reach * reach) continue;
      if (b.ownerId === self.id) {
        const g = b.kind === 'homing' ? 0.3 : b.kind === 'shard' ? 0 : 0.16;
        if (b.age < g) continue;
      }
      const base = cnt * K;
      let rad = b.radius + 17.5;
      let w = 1;
      if (b.kind === 'frag') { rad += 14; w = 1.3; }
      if (b.kind === 'homing') { rad += 3; w = 1.2; }
      if (b.kind === 'homing' && b.targetId === self.id) {
        const dist = Math.sqrt(d2) || 1;
        const ux = -dx / dist;
        const uy = -dy / dist;
        for (let k = 1; k <= K; k++) {
          this.thrX[base + k - 1] = b.x + ux * sp * STEP_DT * k;
          this.thrY[base + k - 1] = b.y + uy * sp * STEP_DT * k;
        }
      } else {
        const n = this.trace(b.x, b.y, Math.atan2(b.vy, b.vx), sp * HORIZON, 2, SHELL_OFF);
        for (let k = 1; k <= K; k++) this.pointAt(n, sp * STEP_DT * k, this.thrX, this.thrY, base + k - 1);
      }
      this.thrR[cnt] = rad;
      this.thrW[cnt] = w;
      cnt++;
    }
    this.thrCount = cnt;
  }

  buildHazards(ctx: BotContext, self: Tank): void {
    let mc = 0;
    const ms = ctx.mines;
    for (let i = 0; i < ms.length && mc < MAX_MINES; i++) {
      const m = ms[i];
      const dx = m.x - self.x;
      const dy = m.y - self.y;
      if (dx * dx + dy * dy > 150 * 150) continue;
      this.mnX[mc] = m.x;
      this.mnY[mc] = m.y;
      this.mnA[mc] = m.armed ? 0 : m.armRemaining;
      mc++;
    }
    this.mineCount = mc;
    let bc = 0;
    const bs = ctx.chargingBeams;
    for (let i = 0; i < bs.length && bc < MAX_BEAMS; i++) {
      const bm = bs[i];
      if (bm.ownerId === self.id) continue;
      const pts = bm.points;
      let md = 1e18;
      for (let j = 0; j < pts.length - 1; j++) {
        const d = segDist2(self.x, self.y, pts[j].x, pts[j].y, pts[j + 1].x, pts[j + 1].y);
        if (d < md) md = d;
      }
      const th = bm.radius + 20;
      if (md > (th + 75) * (th + 75)) continue;
      this.beamRef[bc] = bm;
      this.beamTh[bc] = th;
      bc++;
    }
    this.beamCount = bc;
  }

  // -------------------------------------------------------------------------
  // motion planner: sample constant controls, simulate 0.6 s, score
  // -------------------------------------------------------------------------
  chooseMove(
    ctx: BotContext, self: Tank,
    wx: number, wy: number, wProg: number,
    aim: number, wAim: number, desired: number, hold: boolean, crowdW: number,
  ): void {
    const enemies = ctx.enemies;
    const immune = Math.max(self.divineShieldRemaining, self.shieldInvuln);
    const dmgScale = self.hasShield ? 0.55 : 1;
    const startBlocked = this.blocked(self.x, self.y, BODY_R);
    const P0 = Math.hypot(self.x - wx, self.y - wy);
    const hasDesired = desired === desired;
    const turnStar = hasDesired
      ? clampN(wrap(desired - self.angle) / (TURN_RATE * STEP_DT), -1, 1)
      : 0;
    const hasAim = aim === aim;
    const nC = STATIC_CANDS + 2;
    let bestScore = -1e18;
    let bestT = 0;
    let bestU = 0;
    let bestIdx = 0;
    for (let ci = 0; ci < nC; ci++) {
      let th: number;
      let u: number;
      if (ci < STATIC_CANDS) {
        th = CAND_T[ci];
        u = CAND_U[ci];
      } else if (ci === STATIC_CANDS) {
        th = 1;
        u = turnStar;
      } else {
        th = 0;
        u = turnStar;
      }
      let x = self.x;
      let y = self.y;
      let a = self.angle;
      let danger = 0;
      let wallHits = 0;
      let minePen = 0;
      let alignErr = 0;
      const sp = th >= 0 ? th * MAX_SPEED : th * REV_SPEED;
      const turnStep = u * TURN_RATE * STEP_DT;
      this.posX[0] = x;
      this.posY[0] = y;
      for (let k = 1; k <= K; k++) {
        a += turnStep;
        if (sp !== 0) {
          const nx = x + Math.cos(a) * sp * STEP_DT;
          const ny = y + Math.sin(a) * sp * STEP_DT;
          if (!startBlocked && this.blocked(nx, ny, BODY_R)) {
            wallHits++;
          } else {
            x = nx;
            y = ny;
          }
        }
        this.posX[k] = x;
        this.posY[k] = y;
        if (k === 1 && hasDesired) alignErr = Math.abs(wrap(a - desired));
        const tk = k * STEP_DT;
        if (tk > immune) {
          for (let i = 0; i < this.thrCount; i++) {
            const idx = i * K + k - 1;
            const dx = x - this.thrX[idx];
            const dy = y - this.thrY[idx];
            const d2 = dx * dx + dy * dy;
            const R = this.thrR[i];
            if (d2 < R * R) danger += this.thrW[i] * 10 * dmgScale;
            else if (d2 < (R + 10) * (R + 10)) danger += 1.2;
          }
        }
        if (this.mineCount > 0 && tk > self.divineShieldRemaining) {
          for (let i = 0; i < this.mineCount; i++) {
            if (this.mnA[i] > tk + 0.25) continue;
            const dx = x - this.mnX[i];
            const dy = y - this.mnY[i];
            if (dx * dx + dy * dy < 44 * 44) minePen += 14;
          }
        }
      }
      // charging beams
      let beamPen = 0;
      for (let bi = 0; bi < this.beamCount; bi++) {
        const bm = this.beamRef[bi];
        const kb = clampN(Math.round(bm.remaining / STEP_DT), 1, K);
        if (kb * STEP_DT <= immune) continue;
        const px = this.posX[kb];
        const py = this.posY[kb];
        const th2 = this.beamTh[bi] * this.beamTh[bi];
        const pts = bm.points;
        for (let j = 0; j < pts.length - 1; j++) {
          if (segDist2(px, py, pts[j].x, pts[j].y, pts[j + 1].x, pts[j + 1].y) < th2) {
            beamPen += 90;
            break;
          }
        }
      }
      let s = 0;
      if (wProg > 0) {
        const P1 = Math.hypot(x - wx, y - wy);
        s += (wProg * (P0 - P1)) / 66;
        if (th < 0) s -= 1.2 * -th;
        const hErr = Math.abs(wrap(a - Math.atan2(wy - y, wx - x)));
        s -= 0.6 * (th >= 0 ? hErr : PI - hErr) * (wProg / 7);
      } else if (th !== 0) {
        s -= 0.25 * Math.abs(th);
      }
      if (hasAim && wAim > 0) s -= alignErr * wAim;
      else if (hasDesired && wProg > 0 && th >= 0) s -= alignErr * 0.5;
      s -= danger + wallHits * 2.5 + minePen + beamPen;
      if (crowdW > 0) {
        let cp = 0;
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          if (!e.alive) continue;
          const dx = x - (e.x + e.vx * 0.25);
          const dy = y - (e.y + e.vy * 0.25);
          const d2 = dx * dx + dy * dy;
          if (d2 < 130 * 130) cp += (130 - Math.sqrt(d2)) / 130;
        }
        s -= cp * crowdW;
      }
      if (hold && th !== 0) s -= 0.2;
      if (ci === this.lastCand) s += 0.25;
      if (ci === 0) this.idleDanger = danger + beamPen + minePen;
      if (s > bestScore) {
        bestScore = s;
        bestT = th;
        bestU = u;
        bestIdx = ci;
      }
    }
    this.outT = bestT;
    this.outU = bestU;
    this.lastCand = bestIdx;
  }

  // -------------------------------------------------------------------------
  // main brain
  // -------------------------------------------------------------------------
  think(ctx: BotContext): Decision {
    const self = ctx.self;
    if (!self.alive) {
      this.lastFire = false;
      return { throttle: 0, turn: 0, fire: false };
    }
    const map = ctx.map;
    this.ensureGrid(map);
    const cols = this.cols;
    const cell = this.cell;
    const t = ctx.time;

    if (self.chargingWeapon !== null) {
      this.lastFire = false;
      return { throttle: 0, turn: 0, fire: false };
    }

    // own distance field
    const myCol = this.cellIndexCol(self.x);
    const myRow = this.cellIndexRow(self.y);
    const myKey = myRow * cols + myCol;
    if (this.field === null || this.fieldKey !== myKey || this.fieldMap !== map) {
      this.field = bfsDistanceField({ col: myCol, row: myRow }, map);
      this.fieldKey = myKey;
      this.fieldMap = map;
    }
    const field = this.field;

    // held-weapon bookkeeping
    const hw = self.heldWeapon;
    if (hw !== this.heldType) {
      this.heldType = hw;
      this.heldSince = t;
    }
    const stale = hw !== null && t - this.heldSince > 6;

    const enemies = ctx.enemies;
    let alive = 0;
    for (let i = 0; i < enemies.length; i++) if (enemies[i].alive) alive++;
    const ffa = alive >= 4;

    // ---- target selection --------------------------------------------------
    let target: Tank | null = null;
    let targetPath = 1e9;
    let targetDist = 1e9;
    let bestSc = -1e18;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (!e.alive) continue;
      const d = Math.hypot(e.x - self.x, e.y - self.y);
      const pd = field[this.cellIndexRow(e.y) * cols + this.cellIndexCol(e.x)];
      const pathPx = pd >= 0 ? pd * cell : d * 2.5;
      let sc = -pathPx;
      if (d < 520) {
        const a = Math.atan2(e.y - self.y, e.x - self.x);
        this.trace(self.x + Math.cos(a) * MUZZLE, self.y + Math.sin(a) * MUZZLE, a, Math.max(d - MUZZLE, 1), 0, SHELL_OFF);
        if (!this.lastWallHit) sc += 140;
      }
      if (e.chargingWeapon !== null) sc += 80;
      if (e.divineShieldRemaining > 0.3) sc -= 400;
      if (!e.hasShield) sc += 20;
      if (e.id === this.targetId) sc += 60;
      if (sc > bestSc) {
        bestSc = sc;
        target = e;
        targetPath = pathPx;
        targetDist = d;
      }
    }
    this.targetId = target !== null ? target.id : '';

    // ---- pickups -----------------------------------------------------------
    let pickCol = -1;
    let pickRow = -1;
    let pickX = 0;
    let pickY = 0;
    {
      let bestPick = -1e18;
      const pk = ctx.pickups;
      for (let i = 0; i < pk.length; i++) {
        const p = pk[i];
        const val = pickupValue(p.type, self);
        const pc = this.cellIndexCol(p.x);
        const pr = this.cellIndexRow(p.y);
        const pd = field[pr * cols + pc];
        if (pd < 0) continue;
        const pathPx = pd * cell + Math.hypot(p.x - ((pc + 0.5) * cell), p.y - ((pr + 0.5) * cell));
        const eta = (pathPx / MAX_SPEED) * 1.25;
        if (eta > p.remaining - 0.3) continue;
        if (pathPx > 150 + val * 95) continue;
        let contested = false;
        for (let j = 0; j < enemies.length; j++) {
          const e = enemies[j];
          if (!e.alive) continue;
          if (Math.hypot(e.x - p.x, e.y - p.y) < pathPx * 0.55) { contested = true; break; }
        }
        if (contested) continue;
        const sc = val * 100 - pathPx;
        if (sc > bestPick) {
          bestPick = sc;
          pickCol = pc;
          pickRow = pr;
          pickX = p.x;
          pickY = p.y;
        }
      }
    }

    // ---- weapon / aim logic ------------------------------------------------
    let aim = Number.NaN;
    let aimTol = 0.04;
    let aimDist = 0;
    let freeFire = false; // fire without alignment (mine, homing)
    let chargeWeapon = false;
    let bounceShot = false;
    let bounceKind = '';
    let bounceMaxB = 3;
    let bounceLen = 700;
    let bounceR = SHELL_R;
    let pursueAngle = Number.NaN;
    const ammoOk = ctx.unlimitedAmmo || self.ammo >= 1;
    const camo = self.camoRemaining > 0;

    // detect own frag in flight
    let fragFlying = false;
    let detonate = false;
    {
      const bl = ctx.bullets;
      for (let i = 0; i < bl.length; i++) {
        const b = bl[i];
        if (b.kind !== 'frag' || b.ownerId !== self.id || b.capturedBy !== null) continue;
        fragFlying = true;
        if (b.age < 0.1) continue;
        const ds = Math.hypot(b.x - self.x, b.y - self.y);
        if (ds < 85) continue;
        for (let j = 0; j < enemies.length; j++) {
          const e = enemies[j];
          if (!e.alive) continue;
          if (Math.hypot(e.x - b.x, e.y - b.y) <= 58) { detonate = true; break; }
        }
      }
    }

    const useNormal = hw === null || hw === 'frag' || (stale && hw !== 'railgun');

    if (!fragFlying) {
      if (hw === 'railgun') {
        let bestA = Number.NaN;
        let bestCnt = 0;
        let bestD = 1e18;
        const lt = 0.27;
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          if (!e.alive || e.divineShieldRemaining > 0.2) continue;
          const px = e.x + e.vx * lt;
          const py = e.y + e.vy * lt;
          const a = Math.atan2(py - self.y, px - self.x);
          const d = Math.hypot(px - self.x, py - self.y);
          const ca = Math.cos(a);
          const sa = Math.sin(a);
          let cnt = 0;
          for (let j = 0; j < enemies.length; j++) {
            const f = enemies[j];
            if (!f.alive || f.divineShieldRemaining > 0.2) continue;
            const fx = f.x + f.vx * lt - self.x;
            const fy = f.y + f.vy * lt - self.y;
            const along = fx * ca + fy * sa;
            const lat = Math.abs(-fx * sa + fy * ca);
            if (along > 0 && lat <= 15) cnt++;
          }
          if (cnt > bestCnt || (cnt === bestCnt && d < bestD)) {
            bestCnt = cnt;
            bestD = d;
            bestA = a;
          }
        }
        if (bestA === bestA) {
          aim = bestA;
          aimDist = bestD;
          aimTol = clampN(Math.atan2(9, bestD), 0.012, 0.08);
          chargeWeapon = true;
        }
      } else if (hw === 'laser' && !stale && target !== null && !camo) {
        chargeWeapon = true;
        const lead = 0.17;
        const px = target.x + target.vx * lead;
        const py = target.y + target.vy * lead;
        const a = Math.atan2(py - self.y, px - self.x);
        const d = Math.hypot(px - self.x, py - self.y);
        const mx = self.x + Math.cos(a) * MUZZLE;
        const my = self.y + Math.sin(a) * MUZZLE;
        const n = this.trace(mx, my, a, 1600, 6, 5);
        const s = this.evalPath(n, px, py, 14, self.x, self.y);
        if (s >= 0) {
          aim = a;
          aimDist = d;
          aimTol = clampN(Math.atan2(8, s + MUZZLE), 0.012, 0.07);
        } else {
          if (this.bnId !== target.id || this.bnKind !== 'laser' || ctx.tick - this.bnTick >= 5 ||
              Math.hypot(target.x - this.bnTx, target.y - this.bnTy) > 12) {
            this.scanBounce(self, px, py, target.id, 'laser', 6, 1600, 14, 5, ctx.tick);
          }
          if (this.bnAngle === this.bnAngle && this.bnKind === 'laser') {
            aim = this.bnAngle;
            aimDist = d;
            aimTol = clampN(Math.atan2(7, this.bnLen), 0.012, 0.05);
          }
        }
      } else if (hw === 'mine') {
        let ownNear = false;
        for (let i = 0; i < this.mineCount; i++) {
          if (Math.hypot(this.mnX[i] - self.x, this.mnY[i] - self.y) < 90) { ownNear = true; break; }
        }
        if (!ownNear && self.fireCooldown <= 0.03) {
          if (target !== null && targetDist < 230) {
            const behind = Math.abs(wrap(self.angle - Math.atan2(target.y - self.y, target.x - self.x)));
            if (behind > 1.9 || targetPath < 140) freeFire = true;
          } else if (stale) {
            freeFire = true;
          }
        }
      } else if (hw === 'homing' && !stale && target !== null && !camo) {
        // computed after the waypoint is known (needs pursuit heading); flag here
        bounceKind = 'homing';
      }
    }

    if (!fragFlying && useNormal === true && !chargeWeapon && !freeFire && bounceKind !== 'homing') {
      if (target !== null) {
        // frag launcher prefers closer standoff, else standard shell solution
        let a = this.directAngle(self, target.x, target.y, target.vx, target.vy, 0.6);
        let at = target;
        let ad = targetDist;
        if (a !== a) {
          let bd = 1e18;
          for (let i = 0; i < enemies.length; i++) {
            const e = enemies[i];
            if (!e.alive || e.divineShieldRemaining > 0.3) continue;
            const d = Math.hypot(e.x - self.x, e.y - self.y);
            if (d > 430 || d >= bd) continue;
            const a2 = this.directAngle(self, e.x, e.y, e.vx, e.vy, 0.6);
            if (a2 === a2) { bd = d; a = a2; at = e; ad = d; }
          }
        }
        if (a === a) {
          aim = a;
          aimDist = ad;
          aimTol = clampN(Math.atan2(11, Math.max(ad, 30)), 0.03, 0.2);
          if (hw === 'frag' && (ad < 100 || ad > 380)) aim = Number.NaN;
          if (at.divineShieldRemaining > 0.3) aim = Number.NaN;
        } else {
          const spd = Math.hypot(target.vx, target.vy);
          if (hw !== 'frag' && (spd < 45 || target.chargingWeapon !== null) && target.divineShieldRemaining < 0.3) {
            if (this.bnId !== target.id || this.bnKind !== 'shell' || ctx.tick - this.bnTick >= 5 ||
                Math.hypot(target.x - this.bnTx, target.y - this.bnTy) > 12) {
              this.scanBounce(self, target.x, target.y, target.id, 'shell', 3, 700, 15, SHELL_OFF, ctx.tick);
            }
            if (this.bnAngle === this.bnAngle && this.bnKind === 'shell') {
              aim = this.bnAngle;
              aimDist = Math.hypot(target.x - self.x, target.y - self.y);
              aimTol = clampN(Math.atan2(8, this.bnLen), 0.012, 0.05);
              bounceShot = true;
              bounceMaxB = 3;
              bounceLen = 700;
              bounceR = SHELL_R;
            }
          }
        }
      }
    }

    // ---- movement goal -----------------------------------------------------
    let wx = self.x;
    let wy = self.y;
    let wProg = 0;
    let wAim = 0;
    let hold = false;
    let desired = Number.NaN;
    const aimValid = aim === aim;

    const goPick = pickCol >= 0 && !(aimValid && aimDist < 160 && target !== null && targetDist < 160);
    if (chargeWeapon && aimValid) {
      wAim = 8;
      hold = true;
    } else if (goPick) {
      if (pickCol === myCol && pickRow === myRow) {
        wx = pickX;
        wy = pickY;
      } else {
        this.pathStep(self, pickCol, pickRow, map);
        wx = this.wpX;
        wy = this.wpY;
      }
      wProg = 10;
      if (aimValid) wAim = 3;
    } else if (target !== null && !(ffa && targetPath > 9 * cell && !aimValid)) {
      const tcol = this.cellIndexCol(target.x);
      const trow = this.cellIndexRow(target.y);
      if (aimValid && aimDist < 420) {
        wAim = 7;
        if (aimDist > 270 || (ammoOk === false && !ctx.unlimitedAmmo)) {
          this.pathStep(self, tcol, trow, map);
          wx = this.wpX;
          wy = this.wpY;
          wProg = aimDist > 270 ? 4 : 0;
        } else {
          hold = true;
        }
        if (camo && aimDist > 120) {
          wProg = 6;
          this.pathStep(self, tcol, trow, map);
          wx = this.wpX;
          wy = this.wpY;
          hold = false;
        }
      } else {
        this.pathStep(self, tcol, trow, map);
        wx = this.wpX;
        wy = this.wpY;
        wProg = 7;
        if (aimValid) wAim = 2.5;
      }
    } else {
      // roam
      if (this.roamCol < 0 || t > this.roamUntil || field[this.roamRow * cols + this.roamCol] <= 0) {
        let bestRc = myCol;
        let bestRr = myRow;
        let bestMin = -1;
        for (let tries = 0; tries < 4; tries++) {
          const rc = Math.floor(this.rand() * cols);
          const rr = Math.floor(this.rand() * this.rows);
          if (field[rr * cols + rc] < 0) continue;
          let mn = 1e18;
          for (let i = 0; i < enemies.length; i++) {
            const e = enemies[i];
            if (!e.alive) continue;
            const d = Math.hypot(e.x - (rc + 0.5) * cell, e.y - (rr + 0.5) * cell);
            if (d < mn) mn = d;
          }
          if (mn > bestMin) { bestMin = mn; bestRc = rc; bestRr = rr; }
        }
        this.roamCol = bestRc;
        this.roamRow = bestRr;
        this.roamUntil = t + 6;
      }
      this.pathStep(self, this.roamCol, this.roamRow, map);
      wx = this.wpX;
      wy = this.wpY;
      wProg = 5;
      if (aimValid) wAim = 5;
    }

    pursueAngle = Math.atan2(wy - self.y, wx - self.x);
    if (aimValid) desired = aim;
    else if (wProg > 0) desired = pursueAngle;

    // homing launch decision (needs pursuit heading)
    if (bounceKind === 'homing' && self.fireCooldown <= 0.03 && target !== null && targetPath < 14 * cell) {
      if (Math.abs(wrap(self.angle - pursueAngle)) < 0.9) freeFire = true;
    }

    // ---- hazards & motion --------------------------------------------------
    this.buildThreats(ctx, self);
    this.buildHazards(ctx, self);
    const crowdW = ffa ? 2.2 : 0.4;
    this.chooseMove(ctx, self, wx, wy, wProg, aim, wAim, desired, hold, crowdW);

    let throttle = this.outT;
    let turn = this.outU;

    // ---- fire decision -----------------------------------------------------
    let fire = false;
    const predAngle = wrap(self.angle + turn * TURN_RATE * TICK_DT);
    const safeToCharge = this.idleDanger < 6;
    if (fragFlying) {
      fire = detonate ? !this.lastFire : false;
    } else if (freeFire) {
      fire = true;
    } else if (aimValid && ammoOk) {
      const err = Math.abs(wrap(predAngle - aim));
      if (err <= aimTol) {
        fire = true;
        if (chargeWeapon && !safeToCharge) fire = false;
        if (self.fireCooldown > 0.05 && hw !== null && !useNormal) fire = false;
        if (camo && hw !== 'railgun' && aimDist > 170) fire = false;
        if (hw === null || useNormal) {
          if (!ctx.unlimitedAmmo && self.ammo <= 2 && aimDist > 210 && self.activeBuff === null) fire = false;
          if (aimDist > 520) fire = false;
        }
        if (fire && bounceShot) {
          fire = this.verifyBounce(self, map, aim, this.bnTx, this.bnTy, 15, bounceMaxB, bounceLen, bounceR);
          if (!fire) this.bnTick = -100;
        }
      }
    }
    this.lastFire = fire;

    // ---- stuck recovery ----------------------------------------------------
    if (t - this.stuckTime >= 0.5) {
      const moved = Math.hypot(self.x - this.stuckX, self.y - this.stuckY);
      if (moved < 5 && wProg > 0 && t > this.unstickUntil + 0.3) {
        this.unstickUntil = t + 0.45;
        this.unstickDir = this.rand() < 0.5 ? -1 : 1;
      }
      this.stuckX = self.x;
      this.stuckY = self.y;
      this.stuckTime = t;
    }
    if (t < this.unstickUntil && this.idleDanger < 20) {
      throttle = -1;
      turn = this.unstickDir;
    }

    return { throttle, turn, fire };
  }
}
