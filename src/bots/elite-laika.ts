import { AbstractPlayer } from '../sdk/abstract-player.ts';
import { closestPointOnSegment, tankWallContact } from '../engine/geometry.ts';
import { angleDiff, bearing, clamp, distance, distSq, wrapAngle } from '../engine/math.ts';
import { neighbors } from '../engine/queries.ts';
import {
  CONTEST_PROFILE,
  MUZZLE_OFFSET,
  SHELL_RADIUS,
  TANK_HALF_LENGTH,
  TANK_HALF_WIDTH,
  WEAPONS,
} from '../engine/rules.ts';
import type {
  BotContext,
  BulletObservation,
  ContestantMetadata,
  Decision,
  MineObservation,
  Point,
  ReadonlyGameMap,
  Tank,
  TankPose,
  WeaponType,
} from '../engine/types.ts';

export const ELITE_LAIKA_META: ContestantMetadata = {
  id: 'elite_laika',
  name: 'Elite Laika · 精英猎犬',
  shortName: '精英Laika',
  subtitle: 'Apex Cyber-Hound Boss',
  color: '#b91c1c',
  isBoss: true,
};

const STEP_TICKS = 4;
const STEP = STEP_TICKS * CONTEST_PROFILE.dt;
const TURN = CONTEST_PROFILE.turn;
const REACH = MUZZLE_OFFSET + CONTEST_PROFILE.shellSpeed * 3.15;
const SAMPLES_DUEL = 60;
const SAMPLES_ROYALE = 56;
const SAMPLES_MEGA = 24;

type Pose = { x: number; y: number; angle: number };
type Control = { drive: number; heading: number };
type Plan = Control & { until: number; next?: Plan };
type Seeker = Pose & { safe: number; remaining: number; magnet: number };
type PathNode = Pose & Control & { cost: number; end: number; parent?: PathNode; seekers?: Seeker[] };
type Threat = Point & { radius: number; weight: number };
type BeamSeg = { from: Point; dx: number; dy: number; length: number; radius: number };
type Frame = { threats: Threat[]; beams: BeamSeg[] };
type Forecast = { frames: Frame[]; seekers?: Seeker[]; samples: number };
type Motion = { vx: number; vy: number; turn: number; steady: number };
type Objective = Control & {
  goal: Point;
  target?: Tank;
  range: number;
  visible: boolean;
  aiming: boolean;
  mode: string;
};
type Contacts = Map<string, Tank>;
type ChargeLock = { pose: TankPose; cosine: number; sine: number; duration: number; hit: boolean };

function nextPose(self: TankPose, drive: number, turn: number, map: ReadonlyGameMap): TankPose {
  const angle = wrapAngle(self.angle + turn * TURN * CONTEST_PROFILE.dt);
  const step = drive * (drive > 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed) * CONTEST_PROFILE.dt;
  const contact = tankWallContact(
    { x: self.x + Math.cos(angle) * step, y: self.y + Math.sin(angle) * step, angle },
    map
  );
  return { x: contact.x, y: contact.y, angle };
}

function segBox(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  length: number,
  pose: TankPose,
  cosine: number,
  sine: number,
  radius: number,
  start = 0
): number {
  const relX = ox - pose.x;
  const relY = oy - pose.y;
  const along = relX * cosine + relY * sine;
  const across = relY * cosine - relX * sine;
  const forward = dx * cosine + dy * sine;
  const lateral = dy * cosine - dx * sine;
  const halfLength = TANK_HALF_LENGTH + radius;
  const halfWidth = TANK_HALF_WIDTH + radius;
  if (Math.abs(forward) < 1e-9) {
    if (Math.abs(along) > halfLength) return Infinity;
  } else {
    const extent = forward > 0 ? halfLength : -halfLength;
    start = Math.max(start, (-extent - along) / forward);
    length = Math.min(length, (extent - along) / forward);
    if (start > length) return Infinity;
  }
  if (Math.abs(lateral) < 1e-9) {
    if (Math.abs(across) > halfWidth) return Infinity;
  } else {
    const extent = lateral > 0 ? halfWidth : -halfWidth;
    start = Math.max(start, (-extent - across) / lateral);
    length = Math.min(length, (extent - across) / lateral);
  }
  return start <= length ? start : Infinity;
}

/**
 * Shared immutable per-map spatial grid & BFS cache.
 * Allows 1..50 Elite Laikas on the same map to share precomputed wall submaps,
 * DDA raytracing tables, and BFS distance fields with zero redundant memory or setup time!
 */
class SharedHoundArena {
  readonly local: ReadonlyGameMap[] = [];
  readonly centers: Point[] = [];
  readonly links: number[][] = [];
  private readonly fields: Int16Array[] = [];
  private mineSig = '';
  private mineList: readonly MineObservation[] = [];
  private readonly mineFields: Int16Array[] = [];
  private readonly corners: Uint8Array;
  private readonly queue: Int16Array;
  private readonly cell: number;
  private readonly cols: number;
  hit = Infinity;
  normalX = 0;
  normalY = 0;

  constructor(readonly map: ReadonlyGameMap) {
    const { cols, rows, cell, walls, hWalls, vWalls } = map;
    this.cols = cols;
    this.cell = cell;
    this.queue = new Int16Array(cols * rows);
    this.corners = new Uint8Array((cols + 1) * (rows + 1));
    for (let row = 0; row <= rows; row++) {
      for (let col = 0; col <= cols; col++) {
        if (hWalls[row][col] || hWalls[row][col - 1] || vWalls[row]?.[col] || vWalls[row - 1]?.[col]) {
          this.corners[row * (cols + 1) + col] = 1;
        }
        if (row === rows || col === cols) continue;
        const center = { x: (col + 0.5) * cell, y: (row + 0.5) * cell };
        this.centers.push(center);
        this.links.push(neighbors(col, row, map).map((next) => next.row * cols + next.col));
        const reach = cell / 2 + 24;
        this.local.push({
          ...map,
          walls: walls.filter(
            (wall) =>
              center.x + reach >= wall.x1 &&
              center.x - reach <= wall.x2 &&
              center.y + reach >= wall.y1 &&
              center.y - reach <= wall.y2
          ),
        });
      }
    }
  }

  index(point: Point): number {
    return clamp(
      Math.floor(point.y / this.cell) * this.cols + Math.floor(point.x / this.cell),
      0,
      this.centers.length - 1
    );
  }

  private corner(ox: number, oy: number, dx: number, dy: number, radius: number): void {
    const dot = ox * dx + oy * dy;
    if (dot >= 0) return;
    const square = ox * ox + oy * oy;
    const offset = square - radius * radius;
    if (offset <= 0) {
      const length = Math.sqrt(square);
      if (length < 1e-6 || dot >= -1e-6 * length || this.hit <= 0) return;
      this.hit = 0;
      this.normalX = ox / length;
      this.normalY = oy / length;
      return;
    }
    const disc = dot * dot - offset;
    if (disc <= 0) return;
    const travel = -dot - Math.sqrt(disc);
    if (travel >= this.hit) return;
    this.hit = travel;
    this.normalX = (ox + travel * dx) / radius;
    this.normalY = (oy + travel * dy) / radius;
  }

  ray(ox: number, oy: number, dx: number, dy: number, limit: number, radius: number): boolean {
    const { cell, cols, corners, map } = this;
    const buffer = radius + map.wallRadius;
    let col = Math.floor(ox / cell);
    let row = Math.floor(oy / cell);
    const stepX = dx > 0 ? 1 : -1;
    const stepY = dy > 0 ? 1 : -1;
    const invX = Math.abs(dx) > 1e-6 ? 1 / Math.abs(dx) : Infinity;
    const invY = Math.abs(dy) > 1e-6 ? 1 / Math.abs(dy) : Infinity;
    let exitX = invX === Infinity ? Infinity : ((dx > 0 ? col + 1 : col) * cell - ox) / dx;
    let exitY = invY === Infinity ? Infinity : ((dy > 0 ? row + 1 : row) * cell - oy) / dy;
    this.hit = Infinity;
    this.normalX = this.normalY = 0;
    while (row >= 0 && row < map.rows && col >= 0 && col < cols) {
      const left = col * cell;
      const top = row * cell;
      if (map.hWalls[dy > 0 ? row + 1 : row][col]) {
        const travel = exitY - buffer * invY;
        if (travel >= -1e-6 && travel < this.hit) {
          const cross = ox + dx * Math.max(0, travel);
          if (cross >= left && cross <= left + cell) {
            this.hit = Math.max(0, travel);
            this.normalX = 0;
            this.normalY = -stepY;
          }
        }
      }
      if (map.vWalls[row][dx > 0 ? col + 1 : col]) {
        const travel = exitX - buffer * invX;
        if (travel >= -1e-6 && travel < this.hit) {
          const cross = oy + dy * Math.max(0, travel);
          if (cross >= top && cross <= top + cell) {
            this.hit = Math.max(0, travel);
            this.normalX = -stepX;
            this.normalY = 0;
          }
        }
      }
      const key = row * (cols + 1) + col;
      if (corners[key]) this.corner(ox - left, oy - top, dx, dy, buffer);
      if (corners[key + 1]) this.corner(ox - left - cell, oy - top, dx, dy, buffer);
      if (corners[key + cols + 1]) this.corner(ox - left, oy - top - cell, dx, dy, buffer);
      if (corners[key + cols + 2]) this.corner(ox - left - cell, oy - top - cell, dx, dy, buffer);
      if (Math.min(exitX, exitY) >= Math.min(this.hit, limit)) break;
      if (exitX < exitY) {
        col += stepX;
        exitX += cell * invX;
      } else {
        row += stepY;
        exitY += cell * invY;
      }
    }
    if (this.hit <= limit) return true;
    this.hit = limit;
    this.normalX = this.normalY = 0;
    return false;
  }

  clear(from: Point, to: Point, radius: number = SHELL_RADIUS): boolean {
    const length = Math.sqrt(distSq(from, to));
    return (
      length < 0.001 ||
      !this.ray(from.x, from.y, (to.x - from.x) / length, (to.y - from.y) / length, length, radius)
    );
  }

  syncMines(mines: readonly MineObservation[]): void {
    const sig = mines.length === 0 ? '' : mines.map((m) => m.id).join(',');
    if (sig !== this.mineSig) {
      this.mineSig = sig;
      this.mineList = mines;
      this.mineFields.length = 0;
    }
  }

  safeLane(from: Point, to: Point, escaping = false): boolean {
    for (const mine of this.mineList) {
      const closest = closestPointOnSegment(mine.x, mine.y, from.x, from.y, to.x, to.y);
      if (closest.distSq >= (mine.triggerRadius + 10) ** 2) continue;
      if (!escaping || closest.distSq < distSq(from, mine) - 0.01 || distSq(to, mine) <= distSq(from, mine)) {
        return false;
      }
    }
    return true;
  }

  field(goal: number, avoidMines = false): Int16Array {
    const mined = avoidMines && this.mineList.length > 0;
    const cache = mined ? this.mineFields : this.fields;
    if (cache[goal]) return cache[goal];
    const steps = new Int16Array(this.centers.length).fill(1000);
    steps[goal] = 0;
    let count = 1;
    this.queue[0] = goal;
    for (let head = 0; head < count; head++) {
      const key = this.queue[head];
      for (const next of this.links[key]) {
        if (steps[next] !== 1000 || (mined && !this.safeLane(this.centers[key], this.centers[next]))) continue;
        steps[next] = steps[key] + 1;
        this.queue[count++] = next;
      }
    }
    cache[goal] = steps;
    return steps;
  }

  downhill(key: number, field: Int16Array): number {
    for (const next of this.links[key]) if (field[next] < field[key]) return next;
    return key;
  }

  route(from: Point, to: Point): Point {
    if (this.clear(from, to, 18) && this.safeLane(from, to, true)) return to;
    const goal = this.index(to);
    let key = this.index(from);
    const field = this.field(goal, true);
    if (field[key] >= 1000) {
      let best = Infinity;
      let point = from;
      for (const next of this.links[key]) {
        const center = this.centers[next];
        if (this.safeLane(from, center, true) && this.clear(from, center, 16) && this.field(goal)[next] < best) {
          best = this.field(goal)[next];
          point = center;
        }
      }
      return point;
    }
    let waypoint = this.centers[key];
    for (let count = 0; key !== goal && count < 6; count++) {
      let best = key;
      for (const next of this.links[key]) {
        if (field[next] < field[key] && this.safeLane(this.centers[key], this.centers[next])) {
          best = next;
          break;
        }
      }
      if (best === key) break;
      key = best;
      const center = this.centers[key];
      if (this.clear(from, center, 18) && this.safeLane(from, center, true)) waypoint = center;
    }
    return this.safeLane(from, waypoint, true) ? waypoint : from;
  }

  chase(missile: Pose, target: Point, step = STEP): void {
    const { radius, turnRate, speed } = WEAPONS.homing;
    const point = this.clear(missile, target, radius + 1)
      ? target
      : this.centers[this.downhill(this.index(missile), this.field(this.index(target)))];
    const turn = clamp(angleDiff(missile.angle, bearing(missile, point)), -turnRate * step, turnRate * step);
    const angle = missile.angle + turn * (0.5 + CONTEST_PROFILE.dt / (2 * step));
    missile.angle += turn;
    let dx = Math.cos(angle);
    let dy = Math.sin(angle);
    let advance = speed * step;
    for (let bounce = 0; bounce < 4 && advance > 0.0001; bounce++) {
      const hit = this.ray(missile.x, missile.y, dx, dy, advance, radius);
      missile.x += dx * this.hit + this.normalX * 0.08;
      missile.y += dy * this.hit + this.normalY * 0.08;
      if (!hit) break;
      advance -= this.hit;
      const dot = 2 * (dx * this.normalX + dy * this.normalY);
      dx -= this.normalX * dot;
      dy -= this.normalY * dot;
      missile.angle = Math.atan2(dy, dx);
    }
  }

  slide(pose: Pose, cosine: number, sine: number): void {
    const idx = clamp(
      Math.floor(pose.y / this.cell) * this.cols + Math.floor(pose.x / this.cell),
      0,
      this.local.length - 1
    );
    const walls = this.local[idx].walls;
    const extentX = 11.5 * Math.abs(cosine) + 10.5 * Math.abs(sine) + 6;
    const extentY = 11.5 * Math.abs(sine) + 10.5 * Math.abs(cosine) + 6;
    for (const wall of walls) {
      if (
        pose.x + extentX <= wall.x1 ||
        pose.x - extentX >= wall.x2 ||
        pose.y + extentY <= wall.y1 ||
        pose.y - extentY >= wall.y2
      ) {
        continue;
      }
      if (wall.horizontal && pose.x >= wall.x1 + 17 && pose.x <= wall.x2 - 17) {
        pose.y = wall.y1 + (pose.y < wall.y1 ? -extentY : extentY);
      } else if (!wall.horizontal && pose.y >= wall.y1 + 17 && pose.y <= wall.y2 - 17) {
        pose.x = wall.x1 + (pose.x < wall.x1 ? -extentX : extentX);
      } else {
        const contact = tankWallContact(pose, this.local[idx]);
        pose.x = contact.x;
        pose.y = contact.y;
        return;
      }
    }
  }
}

const SHARED_ARENAS = new WeakMap<ReadonlyGameMap, SharedHoundArena>();

function getSharedArena(map: ReadonlyGameMap): SharedHoundArena {
  let arena = SHARED_ARENAS.get(map);
  if (!arena) {
    arena = new SharedHoundArena(map);
    SHARED_ARENAS.set(map, arena);
  }
  return arena;
}

function getAllies(ctx: BotContext): Tank[] {
  const myTeam = ctx.self.team;
  if (!myTeam) return [];
  const out: Tank[] = [];
  for (const t of ctx.tanks) {
    if (t.alive && t.id !== ctx.self.id && t.team === myTeam) out.push(t);
  }
  return out;
}

function lead(enemy: Tank, time: number, arena: SharedHoundArena, motion?: Motion): Pose {
  const duration = clamp(time - enemy.chargingRemaining, 0, 0.45);
  const pose = { x: enemy.x, y: enemy.y, angle: enemy.angle };
  const steps = Math.ceil(duration / 0.09);
  const turn = motion && enemy.omega * motion.turn > 1 ? motion.turn * 0.76 : 0;
  const vx = motion ? enemy.vx * 0.82 + motion.vx * 0.18 : enemy.vx;
  const vy = motion ? enemy.vy * 0.82 + motion.vy * 0.18 : enemy.vy;
  for (let index = 0; index < steps; index++) {
    const arc = (turn * (index + 0.5) * duration) / steps;
    pose.x += ((vx * Math.cos(arc) - vy * Math.sin(arc)) * duration) / steps;
    pose.y += ((vy * Math.cos(arc) + vx * Math.sin(arc)) * duration) / steps;
    pose.angle += (enemy.omega * duration) / steps;
    arena.slide(pose, Math.cos(pose.angle), Math.sin(pose.angle));
  }
  return pose;
}

function projectBullet(
  ctx: BotContext,
  arena: SharedHoundArena,
  bullet: BulletObservation,
  frames: Frame[],
  samples: number,
  immune: number,
  contacts: Contacts,
  startFrame: number,
  lock?: ChargeLock
): void {
  const { self } = ctx;
  const own = bullet.ownerId === self.id;
  const grace = own
    ? (bullet.kind === 'homing'
        ? WEAPONS.homing.selfHitGrace
        : bullet.kind === 'shard'
        ? 0
        : CONTEST_PROFILE.selfHitGrace) - bullet.age
    : 0;
  const safe = Math.max(immune, grace, self.magnetRemaining);
  const finish = Math.min(lock?.duration ?? samples * STEP, bullet.remaining + ctx.dt);
  if (safe > finish || distSq(self, bullet) > ((bullet.speed + 108) * finish + 52) ** 2) return;

  const target = bullet.kind === 'homing' && bullet.targetId && contacts.get(bullet.targetId);
  if (target) {
    const missile = { x: bullet.x, y: bullet.y, angle: bullet.angle };
    const ahead = lead(target, 0.28, arena);
    for (let index = Math.max(0, Math.ceil(startFrame)); index < samples && index * STEP < finish; index++) {
      const time = (index + 1) * STEP;
      const ox = missile.x;
      const oy = missile.y;
      arena.chase(missile, time < 0.14 ? target : ahead);
      if (lock && time >= safe) {
        const mdx = missile.x - ox;
        const mdy = missile.y - oy;
        const mlen = Math.hypot(mdx, mdy);
        if (
          mlen > 1e-4 &&
          segBox(ox, oy, mdx / mlen, mdy / mlen, mlen, lock.pose, lock.cosine, lock.sine, bullet.radius) < Infinity
        ) {
          lock.hit = true;
          return;
        }
      }
      if (time >= safe && distSq(missile, self) < (time * CONTEST_PROFILE.speed + 52) ** 2) {
        frames[index].threats.push({
          x: missile.x,
          y: missile.y,
          radius: bullet.radius + Math.min(9, time * 9),
          weight: own ? 1.25 : 1,
        });
      }
    }
    return;
  }

  let originX = bullet.x;
  let originY = bullet.y;
  let dx = Math.cos(bullet.angle);
  let dy = Math.sin(bullet.angle);
  let elapsed = startFrame * STEP;
  let index = Math.max(0, Math.ceil(startFrame - 1e-7));
  const frag = bullet.kind === 'frag';
  for (let bounce = 0; bounce < 16 && elapsed < finish - 1e-7; bounce++) {
    const hit = arena.ray(originX, originY, dx, dy, (finish - elapsed) * bullet.speed, bullet.radius);
    const length = arena.hit;
    const end = elapsed + length / bullet.speed;
    if (
      lock &&
      end >= safe &&
      segBox(
        originX,
        originY,
        dx,
        dy,
        length,
        lock.pose,
        lock.cosine,
        lock.sine,
        bullet.radius,
        Math.max(0, safe - elapsed - ctx.dt) * bullet.speed
      ) < Infinity
    ) {
      lock.hit = true;
      return;
    }
    for (; index < samples && (index + 1) * STEP <= end + 1e-7; index++) {
      const time = (index + 1) * STEP;
      if (time < safe) continue;
      const travel = (time - elapsed) * bullet.speed;
      const pointX = originX + travel * dx;
      const pointY = originY + travel * dy;
      if ((pointX - self.x) ** 2 + (pointY - self.y) ** 2 > (108 * time + (frag ? 85 : 50)) ** 2) continue;
      frames[index].threats.push({ x: pointX, y: pointY, radius: bullet.radius, weight: own ? 1.25 : 1 });
      if (frag && (!own || bullet.remaining - time < 0.2)) {
        frames[index].threats.push({ x: pointX, y: pointY, radius: 40, weight: 0.03 });
      }
    }
    if (!hit) break;
    elapsed = end;
    originX += dx * length + arena.normalX * 0.08;
    originY += dy * length + arena.normalY * 0.08;
    const dot = 2 * (dx * arena.normalX + dy * arena.normalY);
    dx -= dot * arena.normalX;
    dy -= dot * arena.normalY;
  }
}

function orbit(
  ctx: BotContext,
  arena: SharedHoundArena,
  bullet: BulletObservation,
  frames: Frame[],
  samples: number,
  immune: number,
  holder: Tank,
  contacts: Contacts,
  lock?: ChargeLock
): void {
  const { dt, self } = ctx;
  const duration = lock?.duration ?? STEP * samples;
  if (distSq(self, holder) > (duration * (bullet.speed + 108) + 100) ** 2) return;
  const ticks = Math.max(0, Math.ceil(holder.magnetRemaining / dt - 1e-7) - 1);
  const point = { x: bullet.x, y: bullet.y };
  const center = { x: holder.x, y: holder.y, angle: holder.angle };
  let angle = bearing(holder, point);
  let spin = Math.sin(bullet.angle - angle) >= 0 ? 1 : -1;
  let radius = clamp(distance(holder, point), 27 + bullet.radius, WEAPONS.magnet.orbitRadius + 10);
  for (let tick = 1; tick <= ticks && tick * dt <= duration; tick++) {
    const time = tick * dt;
    if (time <= 0.4) {
      center.x += holder.vx * dt;
      center.y += holder.vy * dt;
      center.angle += holder.omega * dt;
      arena.slide(center, Math.cos(center.angle), Math.sin(center.angle));
    }
    angle += spin * WEAPONS.magnet.orbitAngularSpeed * dt;
    radius += (WEAPONS.magnet.orbitRadius - radius) * 8 * dt;
    const dx = center.x + Math.cos(angle) * radius - point.x;
    const dy = center.y + Math.sin(angle) * radius - point.y;
    const length = Math.max(1e-6, Math.sqrt(dx * dx + dy * dy));
    const hit = arena.ray(point.x, point.y, dx / length, dy / length, length, bullet.radius);
    if (
      lock &&
      time >= immune &&
      segBox(point.x, point.y, dx / length, dy / length, arena.hit, lock.pose, lock.cosine, lock.sine, bullet.radius) <
        Infinity
    ) {
      lock.hit = true;
    }
    point.x += (dx / length) * arena.hit + arena.normalX * 0.2;
    point.y += (dy / length) * arena.hit + arena.normalY * 0.2;
    if (hit) {
      angle = bearing(center, point);
      spin = -spin;
    }
    if (tick % STEP_TICKS === 0 && time >= immune && distSq(point, self) < (108 * time + 65) ** 2) {
      const fIdx = tick / STEP_TICKS - 1;
      if (fIdx >= 0 && fIdx < samples) {
        frames[fIdx].threats.push({ ...point, radius: bullet.radius, weight: time < 0.35 ? 1 : 0.02 });
      }
    }
  }
  if (ticks * dt < duration) {
    projectBullet(
      ctx,
      arena,
      { ...bullet, ...point, capturedBy: null, angle: angle + (spin * Math.PI) / 2 },
      frames,
      samples,
      immune,
      contacts,
      ticks / STEP_TICKS,
      lock
    );
  }
}

function anticipate(ctx: BotContext, arena: SharedHoundArena, frames: Frame[], samples: number, royale: boolean): void {
  const { self } = ctx;
  const immune = Math.max(self.shieldInvuln, self.magnetRemaining, self.divineShieldRemaining);
  if (immune > 0.8 || self.camoRemaining > 0.2) return;
  for (const enemy of ctx.enemies) {
    if (
      enemy.chargingWeapon ||
      enemy.fireCooldown > (royale ? 0.32 : 0.18) ||
      enemy.heldWeapon === 'mine' ||
      (!enemy.ammo && !enemy.heldWeapon && !ctx.unlimitedAmmo) ||
      distSq(self, enemy) > (royale ? 220 : 193) ** 2
    ) {
      continue;
    }
    const range = distance(enemy, self);
    if (royale && !self.hasShield && range < 180 && arena.clear(self, enemy)) {
      const ready = Math.abs(angleDiff(enemy.angle, bearing(enemy, self))) < 1.2;
      const radius = enemy.magnetRemaining > 0.2 ? 87 : ready ? 76 : 42;
      for (let index = 2; index < Math.min(26, samples); index += 3) {
        const time = (index + 1) * STEP;
        if (time < Math.max(enemy.fireCooldown, immune)) continue;
        frames[index].threats.push({
          x: enemy.x + enemy.vx * Math.min(0.24, time),
          y: enemy.y + enemy.vy * Math.min(0.24, time),
          radius,
          weight: ready ? 0.00036 : 0.00012,
        });
      }
    }
    const target = lead(self, Math.min(0.36, (range - 28) / 140), arena);
    const ahead = bearing(enemy, target);
    const turn = angleDiff(enemy.angle, ahead);
    const angle = enemy.angle + clamp(turn, -enemy.fireCooldown * TURN, enemy.fireCooldown * TURN);
    const tracking = Math.abs(angleDiff(angle, ahead)) * range < 21;
    if (!tracking || (distSq(target, self) < 100 && range > (royale ? 135 : 115))) continue;
    const muzzle = { x: enemy.x + enemy.vx * enemy.fireCooldown, y: enemy.y + enemy.vy * enemy.fireCooldown };
    const dir = { x: Math.cos(angle), y: Math.sin(angle) };
    arena.ray(muzzle.x, muzzle.y, dir.x, dir.y, range + 55, SHELL_RADIUS);
    const wallDistance = arena.hit;
    if (wallDistance < range - 34) continue;
    const moving = distSq(target, self) > 150;
    const weight = royale
      ? (moving ? 0.0021 : 0.0011) * (self.hasShield ? 0.3 : 1)
      : (moving ? 0.0014 : 0.00065) * (self.hasShield ? 0.4 : 1);
    for (let index = 0; index < Math.min(32, samples); index++) {
      const time = STEP * (index + 1);
      if (time < enemy.fireCooldown || time < immune) continue;
      const travel = MUZZLE_OFFSET + (time - enemy.fireCooldown) * CONTEST_PROFILE.shellSpeed;
      if (travel > wallDistance) break;
      if (Math.abs(range - travel) > time * CONTEST_PROFILE.speed + 35) continue;
      frames[index].threats.push({
        x: muzzle.x + dir.x * travel,
        y: muzzle.y + dir.y * travel,
        radius: SHELL_RADIUS + 1,
        weight,
      });
    }
  }
}

function isHarmlessAllyHazard(ctx: BotContext, ownerId: string | null): boolean {
  if (ctx.friendlyFire !== false || !ownerId || !ctx.self.team || ownerId === ctx.self.id) return false;
  for (const t of ctx.tanks) {
    if (t.id === ownerId) return t.team === ctx.self.team;
  }
  return false;
}

function getSampleBudget(aliveTanks: number): number {
  return aliveTanks > 20
    ? 16
    : aliveTanks > 6
    ? SAMPLES_MEGA
    : aliveTanks > 2
    ? SAMPLES_ROYALE
    : SAMPLES_DUEL;
}

function forecast(
  ctx: BotContext,
  arena: SharedHoundArena,
  released: Map<number, number>,
  contacts: Contacts,
  royale: boolean,
  aliveTanks: number,
  lock?: ChargeLock
): Forecast {
  const { self } = ctx;
  const samples = getSampleBudget(aliveTanks);
  const immune = Math.max(self.shieldInvuln, self.divineShieldRemaining);
  const frames: Frame[] = Array.from({ length: samples }, () => ({ threats: [], beams: [] }));
  let seekers: Seeker[] | undefined;

  for (const bullet of ctx.bullets) {
    if (bullet.capturedBy === self.id) continue;
    if (bullet.capturedBy) {
      if (isHarmlessAllyHazard(ctx, bullet.capturedBy)) continue;
      const holder = contacts.get(bullet.capturedBy);
      if (holder) orbit(ctx, arena, bullet, frames, samples, immune, holder, contacts, lock);
      continue;
    }
    if (isHarmlessAllyHazard(ctx, bullet.ownerId)) continue;
    const isEnemyOrUncaptured = bullet.ownerId !== self.id;
    if (
      bullet.kind === 'homing' &&
      (bullet.targetId === self.id ||
        (bullet.targetId === null &&
          isEnemyOrUncaptured &&
          self.camoRemaining <= 0 &&
          !(self.team && contacts.get(bullet.ownerId)?.team === self.team))) &&
      distSq(self, bullet) < (royale ? 380 : 460) ** 2
    ) {
      (seekers ??= []).push({
        x: bullet.x,
        y: bullet.y,
        angle: bullet.angle,
        safe: immune,
        magnet: self.magnetRemaining,
        remaining: bullet.remaining,
      });
      continue;
    }
    const safe = bullet.ownerId === self.id ? Math.max(immune, (released.get(bullet.id) ?? 0) - ctx.time) : immune;
    projectBullet(ctx, arena, bullet, frames, samples, safe, contacts, 0, lock);
  }

  for (const mine of ctx.mines) {
    if (isHarmlessAllyHazard(ctx, mine.ownerId)) continue;
    if (distSq(self, mine) > (CONTEST_PROFILE.speed * STEP * samples + mine.blastRadius + 15) ** 2) continue;
    const nearEnemy = ctx.enemies.some((enemy) => distSq(mine, enemy) < 65 ** 2);
    for (let index = 0; index < samples; index++) {
      const time = (index + 1) * STEP;
      if (time >= Math.max(immune, mine.armRemaining - STEP) && time < mine.life - mine.age + STEP) {
        frames[index].threats.push({ x: mine.x, y: mine.y, radius: mine.triggerRadius / 2 + 1, weight: 1 });
        if (nearEnemy) {
          frames[index].threats.push({ x: mine.x, y: mine.y, radius: mine.blastRadius - TANK_HALF_WIDTH, weight: 0.003 });
        }
      }
    }
  }

  for (const beam of ctx.chargingBeams) {
    if (beam.ownerId === self.id || isHarmlessAllyHazard(ctx, beam.ownerId) || immune > beam.remaining + ctx.dt) continue;
    const index = clamp(Math.round(beam.remaining / STEP) - 1, 0, samples - 1);
    for (let segment = 1; segment < beam.points.length; segment++) {
      const from = segment === 1 ? beam : beam.points[segment - 1];
      const to = beam.points[segment];
      if (closestPointOnSegment(self.x, self.y, from.x, from.y, to.x, to.y).distSq < 10000) {
        const length = distance(from, to);
        if (length > 0.001) {
          frames[index].beams.push({
            from,
            dx: (to.x - from.x) / length,
            dy: (to.y - from.y) / length,
            length,
            radius: beam.radius,
          });
        }
      }
    }
  }

  anticipate(ctx, arena, frames, samples, royale);
  return { frames, seekers, samples };
}

function risk(frame: Frame, pose: Pose, cosine: number, sine: number, royale: boolean): number {
  let cost = 0;
  for (const threat of frame.threats) {
    const dx = threat.x - pose.x;
    const dy = threat.y - pose.y;
    if (Math.abs(dx) > 36 + threat.radius || Math.abs(dy) > 36 + threat.radius) continue;
    const gap =
      Math.max(
        Math.abs(dx * cosine + dy * sine) - TANK_HALF_LENGTH,
        Math.abs(dy * cosine - dx * sine) - TANK_HALF_WIDTH
      ) - threat.radius;
    if (gap < (royale ? 0.95 : 0.65)) cost += (10000 - gap * 30) * threat.weight;
    else if (gap < (royale ? 5 : 4.2)) cost += ((royale ? 5.5 : 4.7) - gap) ** 2 * (royale ? 7 : 6) * threat.weight;
    else if (gap < (royale ? 17 : 15)) cost += ((royale ? 17 : 15) - gap) ** 2 * (royale ? 0.026 : 0.019) * threat.weight;
  }
  for (const beam of frame.beams) {
    if (segBox(beam.from.x, beam.from.y, beam.dx, beam.dy, beam.length, pose, cosine, sine, beam.radius + 1.3) < Infinity) {
      cost += 11000;
    } else if (
      segBox(beam.from.x, beam.from.y, beam.dx, beam.dy, beam.length, pose, cosine, sine, beam.radius + 5) < Infinity
    ) {
      cost += 24;
    }
  }
  return cost;
}

function safeCharge(
  ctx: BotContext,
  arena: SharedHoundArena,
  pose: TankPose,
  duration: number,
  released: Map<number, number>,
  contacts: Contacts,
  royale: boolean
): boolean {
  const { self } = ctx;
  const pad = self.hasShield || self.divineShieldRemaining > duration ? 0 : 0.08;
  const lock: ChargeLock = {
    pose,
    duration: duration + ctx.dt + pad,
    cosine: Math.cos(pose.angle),
    sine: Math.sin(pose.angle),
    hit: false,
  };
  const { frames, seekers, samples } = forecast(ctx, arena, released, contacts, royale, 1 + ctx.enemies.length, lock);
  if (lock.hit) return false;
  for (let index = 0; index < Math.min(samples, Math.ceil(lock.duration / STEP)); index++) {
    if (risk(frames[index], pose, lock.cosine, lock.sine, royale) >= 9000) return false;
  }
  if (seekers) {
    for (const missile of seekers) {
      for (let time = ctx.dt; time <= Math.min(missile.remaining, lock.duration) + 1e-6; time += ctx.dt) {
        if (
          time < missile.magnet &&
          distSq(missile, pose) < WEAPONS.magnet.radius ** 2 &&
          arena.clear(pose, missile, WEAPONS.homing.radius)
        ) {
          break;
        }
        const ox = missile.x;
        const oy = missile.y;
        arena.chase(missile, pose, ctx.dt);
        if (
          time >= missile.safe &&
          segBox(ox, oy, missile.x - ox, missile.y - oy, 1, pose, lock.cosine, lock.sine, WEAPONS.homing.radius) <
            Infinity
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function simulatePath(
  path: PathNode,
  start: number,
  frames: Frame[],
  samples: number,
  arena: SharedHoundArena,
  royale: boolean,
  limit: number
): void {
  if (path.parent?.seekers) path.seekers = path.parent.seekers.map((m) => ({ ...m }));
  const travel = path.drive * STEP * (path.drive >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed);
  for (let index = start; index < path.end; index++) {
    const turn = clamp(angleDiff(path.angle, path.heading), -TURN * STEP, TURN * STEP);
    path.angle += turn;
    const cosine = Math.cos(path.angle);
    const sine = Math.sin(path.angle);
    if (travel || turn) {
      path.x += (cosine + sine * turn * 0.375) * travel;
      path.y += (sine - cosine * turn * 0.375) * travel;
      arena.slide(path, cosine, sine);
    }
    let cost = risk(frames[index], path, cosine, sine, royale);
    if (path.seekers) {
      for (const missile of path.seekers) {
        if (index * STEP >= missile.remaining) continue;
        arena.chase(missile, path);
        if (
          (index + 1) * STEP < missile.magnet &&
          distSq(missile, path) < WEAPONS.magnet.radius ** 2 &&
          arena.clear(path, missile, WEAPONS.homing.radius)
        ) {
          missile.remaining = 0;
          continue;
        }
        if ((index + 1) * STEP >= missile.safe) {
          const dx = missile.x - path.x;
          const dy = missile.y - path.y;
          const gap =
            Math.max(
              Math.abs(dx * cosine + dy * sine) - TANK_HALF_LENGTH,
              Math.abs(dy * cosine - dx * sine) - TANK_HALF_WIDTH
            ) - WEAPONS.homing.radius;
          if (gap < 1) cost += 10000;
          else if (gap < 11) cost += (11 - gap) ** 2 * 0.5;
          if (gap < 105) {
            const closing = -dx * Math.cos(missile.angle) - dy * Math.sin(missile.angle);
            if (closing > 0) cost += ((105 - gap) * 0.045 * closing ** 2) / Math.max(1, dx * dx + dy * dy);
          }
        }
      }
    }
    if (cost >= 9000) {
      path.cost += 100000 + (samples - index) * 1800 + cost * 0.1;
      return;
    }
    path.cost += cost * (1 - index / (samples + 3)) ** 2;
    if (path.cost > limit) return;
  }
}

function buildStages(samples: number, refine: boolean, rescue: boolean): number[] {
  const base = rescue
    ? [1, 3, 6, 10, 15, 21, 28, 36, 45, 53]
    : refine
    ? [2, 5, 9, 14, 20, 27, 34, 42, 51]
    : [5, 12, 21, 31, 43, 52];
  const out = base.filter((s) => s < samples);
  out.push(samples);
  return out;
}

function dodge(
  ctx: BotContext,
  arena: SharedHoundArena,
  fc: Forecast,
  objective: Objective,
  royale: boolean,
  megaSwarm: boolean,
  previous?: Plan,
  pass = 0
): Plan {
  const { self, tick } = ctx;
  const { frames, seekers, samples } = fc;
  const refine = pass > 0;
  const rescue = pass === 2;
  const nominal: Plan = { heading: objective.heading, drive: objective.drive, until: tick + samples * STEP_TICKS };
  if (!seekers && !frames.some((f) => f.threats.length || f.beams.length)) return nominal;

  const root: PathNode = {
    x: self.x,
    y: self.y,
    angle: self.angle,
    drive: 0,
    heading: self.angle,
    cost: 0,
    end: 0,
    seekers,
  };
  const intended = { ...root, drive: nominal.drive, heading: nominal.heading, end: samples, parent: root };
  simulatePath(intended, 0, frames, samples, arena, royale, Infinity);
  if (intended.cost < 2) return nominal;

  while (previous && previous.until <= tick) previous = previous.next;
  let best = nominal;
  let lowest = intended.cost;
  if (previous) {
    const saved = { ...root, cost: 1, seekers: seekers?.map((m) => ({ ...m })) };
    let segment: Plan | undefined = previous;
    while (segment && saved.cost < lowest && saved.cost < 100000) {
      const start = saved.end;
      saved.end = segment.next ? Math.min(samples, Math.ceil((segment.until - tick) / STEP_TICKS)) : samples;
      saved.drive = segment.drive;
      saved.heading = segment.heading;
      simulatePath(saved, start, frames, samples, arena, royale, lowest);
      segment = segment.next;
    }
    if (
      saved.cost < 1.8 &&
      saved.end === samples &&
      Math.abs(angleDiff(previous.heading, nominal.heading)) < 0.06 &&
      previous.drive === nominal.drive
    ) {
      return previous;
    }
    if (saved.cost < lowest) {
      lowest = saved.cost;
      best = previous;
    }
  }

  let frontier = [root];
  const crowded = ctx.enemies.length > 1 || ctx.bullets.length > 14;
  const breadth = megaSwarm
    ? samples <= 16
      ? refine
        ? 8
        : 5
      : refine
      ? 11
      : 6
    : rescue
    ? seekers
      ? 22
      : 52
    : royale
    ? seekers
      ? refine
        ? 15
        : 9
      : refine
      ? 38
      : crowded
      ? 16
      : 12
    : seekers
    ? refine
      ? 12
      : 7
    : refine
    ? 30
    : crowded
    ? 12
    : 9;

  let winner: PathNode | undefined;
  const stages = buildStages(samples, refine, rescue);
  for (const end of stages) {
    const candidates: PathNode[] = [];
    let fallback: PathNode | undefined;
    for (const parent of frontier) {
      const extend = (drive: number, heading: number) => {
        const offset = Math.abs(angleDiff(heading, objective.heading));
        const deviation =
          Math.abs(drive - objective.drive) * 1.3 + Math.min(1.6, offset) * (objective.aiming ? 4 : 1.8);
        const switchCost =
          parent === root && previous
            ? Math.abs(previous.drive - drive) * 0.65 + Math.min(1, Math.abs(angleDiff(previous.heading, heading)))
            : 0;
        const cost = parent.cost + (deviation * (parent === root ? 1 : 0.13) + switchCost) * (refine ? 0.08 : 1);
        if (cost >= lowest) return;
        const path: PathNode = {
          x: parent.x,
          y: parent.y,
          angle: parent.angle,
          parent,
          heading,
          drive,
          cost,
          end,
        };
        simulatePath(path, parent.end, frames, samples, arena, royale, lowest);
        if (path.cost >= lowest) return;
        if (path.cost >= 100000) {
          if (!fallback || path.cost < fallback.cost) fallback = path;
        } else if (end === samples) {
          lowest = path.cost;
          winner = path;
        } else {
          candidates.push(path);
        }
      };

      if (parent === root && previous) extend(previous.drive, previous.heading);
      extend(objective.drive, objective.heading);
      if (refine && end <= 12) {
        for (const drive of [-0.5, 0.5]) {
          extend(drive, parent.angle);
          extend(drive, parent.angle - 0.8);
          extend(drive, parent.angle + 0.8);
        }
      }
      for (const drive of [1, -1, 0]) {
        if (drive !== objective.drive) extend(drive, objective.heading);
        extend(drive, parent.angle);
        extend(drive, parent.angle + 1.63);
        extend(drive, parent.angle - 1.63);
        if ((parent === root || refine) && drive) {
          const angle = refine ? 0.23 : 0.36;
          extend(drive, parent.angle + angle);
          extend(drive, parent.angle - angle);
        }
      }
    }
    if (!candidates.length) {
      if (!winner && fallback) {
        winner = fallback;
        lowest = fallback.cost;
      }
      break;
    }
    candidates.sort((a, b) => a.cost - b.cost);
    frontier = [];
    const separation = rescue
      ? Math.min(24, end * 0.75)
      : royale
      ? refine
        ? Math.min(36, end * 1.5)
        : end <= 6
        ? 15
        : 59
      : refine
      ? Math.min(48, end * 2)
      : end <= 6
      ? 24
      : 90;
    const angleGap = rescue ? 0.12 : royale ? (refine ? 0.2 : 0.33) : refine ? 0.26 : 0.38;
    for (const path of candidates) {
      const duplicate = frontier.some(
        (other) => distSq(other, path) < separation && Math.abs(angleDiff(other.angle, path.angle)) < angleGap
      );
      if (!duplicate) frontier.push(path);
      if (frontier.length === breadth) break;
    }
  }

  let next: Plan | undefined;
  while (winner?.parent) {
    next = { drive: winner.drive, heading: winner.heading, until: tick + winner.end * STEP_TICKS, next };
    winner = winner.parent;
  }
  const plan = next ?? best;
  if (lowest >= 100000 && !refine) return dodge(ctx, arena, fc, objective, royale, megaSwarm, plan, 1);
  if (pass === 1 && !megaSwarm && !self.hasShield && lowest >= 100000 + (samples - 24) * 1800) {
    return dodge(ctx, arena, fc, objective, royale, megaSwarm, plan, 2);
  }
  if (rescue && lowest >= 100000 && previous) return previous;
  return plan;
}

function sweptEscape(
  ctx: BotContext,
  arena: SharedHoundArena,
  plan: Plan,
  released: Map<number, number>,
  megaSwarm: boolean
): Plan {
  const { self, dt, bullets, mines, chargingBeams, tick } = ctx;
  const hardImmune = Math.max(self.shieldInvuln, self.divineShieldRemaining);
  if (self.hasShield || hardImmune > STEP) return plan;

  const bulletImmune = Math.max(hardImmune, self.magnetRemaining);
  const nearBullet =
    bulletImmune <= STEP &&
    bullets.some(
      (b) =>
        !b.capturedBy &&
        !isHarmlessAllyHazard(ctx, b.ownerId) &&
        distSq(self, b) < (b.kind === 'homing' || b.kind === 'shard' ? 48 : 38) ** 2
    );
  const nearMine = mines.some(
    (m) => !isHarmlessAllyHazard(ctx, m.ownerId) && m.armRemaining <= STEP && distSq(self, m) < 42 ** 2
  );
  const nearBeam = chargingBeams.some(
    (bm) =>
      bm.ownerId !== self.id &&
      !isHarmlessAllyHazard(ctx, bm.ownerId) &&
      bm.remaining <= STEP + dt &&
      bm.points.some((pt, i) =>
        i > 0
          ? closestPointOnSegment(self.x, self.y, bm.points[i - 1].x, bm.points[i - 1].y, pt.x, pt.y).distSq <
            (32 + bm.radius) ** 2
          : false
      )
  );
  if (!nearBullet && !nearMine && !nearBeam) return plan;

  const paths: BeamSeg[][] = [];
  const homingSeeds: Seeker[] = [];
  for (const b of bullets) {
    if (!b.capturedBy && b.kind === 'homing' && !isHarmlessAllyHazard(ctx, b.ownerId) && distSq(self, b) < 88 ** 2) {
      const own = b.ownerId === self.id;
      const grace = own ? WEAPONS.homing.selfHitGrace - b.age : 0;
      const safe = own ? Math.max(bulletImmune, grace, (released.get(b.id) ?? 0) - ctx.time) : bulletImmune;
      homingSeeds.push({
        x: b.x,
        y: b.y,
        angle: b.angle,
        safe,
        magnet: self.magnetRemaining,
        remaining: b.remaining,
      });
    }
  }
  const activeMines = mines.filter((m) => !isHarmlessAllyHazard(ctx, m.ownerId) && distSq(self, m) < 86 ** 2);
  const activeBeams: Array<{ fireTick: number; from: Point; dx: number; dy: number; length: number; radius: number }> =
    [];
  for (const bm of chargingBeams) {
    if (bm.ownerId === self.id || isHarmlessAllyHazard(ctx, bm.ownerId) || bm.remaining > 6 * STEP + dt) continue;
    const fireTick = Math.max(0, Math.ceil(bm.remaining / dt - 1e-7) - 1);
    for (let s = 1; s < bm.points.length; s++) {
      const from = bm.points[s - 1];
      const to = bm.points[s];
      if (closestPointOnSegment(self.x, self.y, from.x, from.y, to.x, to.y).distSq < 92 ** 2) {
        const len = distance(from, to);
        if (len > 0.001) {
          activeBeams.push({
            fireTick,
            from,
            dx: (to.x - from.x) / len,
            dy: (to.y - from.y) / len,
            length: len,
            radius: bm.radius,
          });
        }
      }
    }
  }

  const trace = (ticks: number) => {
    paths.length = ticks;
    for (let i = 0; i < ticks; i++) paths[i] = [];
    for (const b of bullets) {
      if (
        b.capturedBy ||
        b.kind === 'homing' ||
        isHarmlessAllyHazard(ctx, b.ownerId) ||
        distSq(self, b) > (28 + (b.speed + CONTEST_PROFILE.speed) * ticks * dt) ** 2
      ) {
        continue;
      }
      const own = b.ownerId === self.id;
      const grace = own && b.kind !== 'shard' ? CONTEST_PROFILE.selfHitGrace - b.age : 0;
      const safe = own ? Math.max(bulletImmune, grace, (released.get(b.id) ?? 0) - ctx.time) : bulletImmune;
      if (safe > ticks * dt) continue;
      let { x, y } = b;
      const { radius } = b;
      let dx = Math.cos(b.angle);
      let dy = Math.sin(b.angle);
      for (let i = 0; i < ticks && i * dt < b.remaining; i++) {
        let travel = b.speed * dt;
        for (let part = 0; part < 4 && travel > 1e-4; part++) {
          const hit = arena.ray(x, y, dx, dy, travel, radius);
          const length = arena.hit;
          if ((i + 1) * dt >= safe) paths[i].push({ from: { x, y }, dx, dy, length, radius });
          x += dx * length + arena.normalX * 0.08;
          y += dy * length + arena.normalY * 0.08;
          if (!hit) break;
          travel -= length;
          const dot = 2 * (dx * arena.normalX + dy * arena.normalY);
          dx -= dot * arena.normalX;
          dy -= dot * arena.normalY;
        }
      }
    }
  };

  const survival = (drive: number, heading: number): number => {
    let pose: TankPose = self;
    let clearance = 0;
    const seekers = homingSeeds.length ? homingSeeds.map((s) => ({ ...s })) : undefined;
    for (let index = 0; index < paths.length; index++) {
      const turn = clamp(angleDiff(pose.angle, heading) / (TURN * dt), -1, 1);
      pose = nextPose(pose, drive, turn, arena.local[arena.index(pose)]);
      const cosine = Math.cos(pose.angle);
      const sine = Math.sin(pose.angle);
      const time = (index + 1) * dt;
      let gap = 8;

      for (const bm of activeBeams) {
        if (
          index === bm.fireTick &&
          time >= hardImmune &&
          segBox(bm.from.x, bm.from.y, bm.dx, bm.dy, bm.length, pose, cosine, sine, bm.radius + 0.8) < Infinity
        ) {
          return index;
        }
      }
      for (const { from, dx, dy, length, radius } of paths[index]) {
        if (segBox(from.x, from.y, dx, dy, length, pose, cosine, sine, radius) < Infinity) return index;
        const relX = from.x - pose.x;
        const relY = from.y - pose.y;
        gap = Math.min(
          gap,
          Math.max(
            Math.abs(relX * cosine + relY * sine) - TANK_HALF_LENGTH,
            Math.abs(relY * cosine - relX * sine) - TANK_HALF_WIDTH
          ) - radius
        );
      }
      if (seekers) {
        for (const m of seekers) {
          if (time > m.remaining) continue;
          if (
            time <= m.magnet &&
            distSq(m, pose) < WEAPONS.magnet.radius ** 2 &&
            arena.clear(pose, m, WEAPONS.homing.radius)
          ) {
            m.remaining = 0;
            continue;
          }
          const ox = m.x;
          const oy = m.y;
          arena.chase(m, pose, dt);
          if (time >= m.safe) {
            const mdx = m.x - ox;
            const mdy = m.y - oy;
            const mlen = Math.hypot(mdx, mdy);
            if (
              mlen > 1e-4 &&
              segBox(ox, oy, mdx / mlen, mdy / mlen, mlen, pose, cosine, sine, WEAPONS.homing.radius) < Infinity
            ) {
              return index;
            }
          }
        }
      }
      for (const mine of activeMines) {
        if (time < Math.max(hardImmune, mine.armRemaining) || time >= mine.life - mine.age) continue;
        const rx = mine.x - pose.x;
        const ry = mine.y - pose.y;
        const mgap =
          Math.max(
            Math.abs(rx * cosine + ry * sine) - TANK_HALF_LENGTH,
            Math.abs(ry * cosine - rx * sine) - TANK_HALF_WIDTH
          ) -
          mine.triggerRadius * 0.5;
        if (mgap <= 0.2 || rx * rx + ry * ry <= mine.triggerRadius * mine.triggerRadius) return index;
      }
      clearance += gap;
    }
    return paths.length + clearance / (9 * paths.length);
  };

  trace(STEP_TICKS);
  let best = survival(plan.drive, plan.heading);
  if (best >= STEP_TICKS) return plan;
  trace((megaSwarm ? 3 : 6) * STEP_TICKS);
  let escape = plan;
  const drives = megaSwarm ? [plan.drive, 1, -1, 0] : [plan.drive, 1, -1, 0, 0.65, -0.65, 0.3, -0.3];
  const headings = [
    plan.heading,
    self.angle,
    self.angle - 0.13,
    self.angle + 0.13,
    self.angle - 0.8,
    self.angle + 0.8,
  ];
  for (const drive of drives) {
    for (const heading of headings) {
      const score = survival(drive, heading);
      if (score > best) {
        best = score;
        escape = { drive, heading, until: tick + STEP_TICKS, next: plan };
      }
    }
  }
  return escape;
}

function hitsSelfOrAlly(
  from: TankPose,
  cosine: number,
  sine: number,
  allies: readonly Tank[],
  originX: number,
  originY: number,
  dx: number,
  dy: number,
  length: number,
  traveled: number,
  radius: number,
  laser: boolean,
  bounce: number,
  maxDist: number
): boolean {
  if (bounce > 0 && (laser || traveled <= 275)) {
    const start = laser ? 0 : Math.max(0, MUZZLE_OFFSET + 14 - traveled);
    const margin = laser ? 0.3 : traveled < 110 ? 9 : 4;
    if (segBox(originX, originY, dx, dy, Math.min(length, maxDist - traveled), from, cosine, sine, radius + margin, start) < Infinity) {
      return true;
    }
  }
  if (allies.length > 0 && traveled < maxDist) {
    const segLim = Math.min(length, maxDist - traveled);
    const start = bounce === 0 && !laser ? MUZZLE_OFFSET : 0;
    for (const ally of allies) {
      if (Math.abs(ally.x - originX) > segLim + 40 || Math.abs(ally.y - originY) > segLim + 40) continue;
      if (
        segBox(
          originX,
          originY,
          dx,
          dy,
          segLim,
          ally,
          Math.cos(ally.angle),
          Math.sin(ally.angle),
          radius + 3,
          start
        ) < Infinity
      ) {
        return true;
      }
    }
  }
  return false;
}

function shotValue(
  ctx: BotContext,
  arena: SharedHoundArena,
  from: TankPose,
  angle: number,
  target: Tank,
  prediction: Pose,
  allies: readonly Tank[],
  swarm: boolean
): number {
  const { self } = ctx;
  const laser = self.heldWeapon === 'laser';
  const frag = self.heldWeapon === 'frag';
  const radius = laser ? WEAPONS.laser.radius : frag ? WEAPONS.frag.radius : SHELL_RADIUS;
  const speed = frag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
  const reach = laser ? WEAPONS.laser.maxRange : frag ? MUZZLE_OFFSET + speed * WEAPONS.frag.fuse : REACH;
  const limit = laser ? WEAPONS.laser.maxBounces : 6;
  const cosine = Math.cos(from.angle);
  const sine = Math.sin(from.angle);
  let dx = Math.cos(angle);
  let dy = Math.sin(angle);
  let originX = from.x;
  let originY = from.y;
  let traveled = 0;
  let best = 0;

  for (let bounce = 0; bounce <= limit && traveled < reach; bounce++) {
    const hit = arena.ray(originX, originY, dx, dy, reach - traveled, radius);
    const length = arena.hit;
    if (!laser && !bounce && length < MUZZLE_OFFSET + 1) return -1;
    const start = bounce || laser ? 0 : MUZZLE_OFFSET;
    let hitDistOnSeg = length;

    for (let model = 0; model < 2; model++) {
      const point = model ? target : prediction;
      const relX = point.x - originX;
      const relY = point.y - originY;
      const along = relX * dx + relY * dy;
      if (along < start - 27 || along > length + 27) continue;
      const error = Math.abs(relX * dy - relY * dx);
      if (error > 27) continue;
      const contact = segBox(
        originX,
        originY,
        dx,
        dy,
        length,
        point,
        Math.cos(point.angle),
        Math.sin(point.angle),
        radius,
        start
      );
      if (contact === Infinity) continue;
      const flight = laser ? WEAPONS.laser.chargeTime : Math.max(0, (traveled + contact - MUZZLE_OFFSET) / speed);
      if (
        Math.max(target.divineShieldRemaining, target.shieldInvuln) > flight + ctx.dt ||
        (!laser && target.magnetRemaining > Math.max(0, flight - 0.42))
      ) {
        continue;
      }
      hitDistOnSeg = Math.min(hitDistOnSeg, contact);
      const penalty = swarm ? (ctx.enemies.length > 1 ? 0.152 : 0.122) : 0.116;
      const value =
        109 -
        1.7 * error -
        (laser ? 0.023 : penalty) * (traveled + contact) -
        (swarm ? 7 : 6) * bounce -
        10 * model;
      best = Math.max(best, value);
    }

    if (
      hitsSelfOrAlly(
        from,
        cosine,
        sine,
        allies,
        originX,
        originY,
        dx,
        dy,
        length,
        traveled,
        radius,
        laser,
        bounce,
        traveled + hitDistOnSeg
      )
    ) {
      return -1;
    }

    if (!hit || (!laser && best && traveled + length > 275)) break;
    originX += dx * length + arena.normalX * 0.08;
    originY += dy * length + arena.normalY * 0.08;
    traveled += length;
    const dot = 2 * (dx * arena.normalX + dy * arena.normalY);
    dx -= dot * arena.normalX;
    dy -= dot * arena.normalY;
  }
  return best;
}

function aimHound(
  ctx: BotContext,
  target: Tank,
  arena: SharedHoundArena,
  allies: readonly Tank[],
  visible: boolean,
  range: number,
  royale: boolean,
  swarm: boolean,
  megaSwarm: boolean,
  motion?: Motion
): number | undefined {
  const { self } = ctx;
  const laser = self.heldWeapon === 'laser';
  const speed = self.heldWeapon === 'frag' ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
  const flight = laser ? WEAPONS.laser.chargeTime : Math.max(0, (range - MUZZLE_OFFSET - 14) / speed);
  if (
    range > (laser ? WEAPONS.laser.maxRange : REACH) ||
    target.divineShieldRemaining > flight + (laser ? 0 : 0.25) ||
    (!laser && target.magnetRemaining > Math.max(0, flight - 0.15))
  ) {
    return undefined;
  }
  const steady = motion && motion.steady > 15 && visible && !laser && self.shots % 3 !== 0;
  let prediction = lead(
    target,
    laser ? flight : Math.min(flight, steady ? 0.45 : 0.14 + (self.shots % 3) * 0.1),
    arena,
    motion
  );
  if (steady) prediction = lead(target, (distance(self, prediction) - MUZZLE_OFFSET - 12) / speed, arena, motion);

  const direct = bearing(self, prediction);
  const toward = bearing(self, target);
  let best = 0;
  let angle: number | undefined;
  const consider = (candidate: number, bonus = 0) => {
    const value = shotValue(ctx, arena, self, candidate, target, prediction, allies, swarm);
    if (value <= 0) return;
    const score = value + bonus - Math.abs(angleDiff(self.angle, candidate)) * (visible ? 11 : 14);
    if (score > best) {
      best = score;
      angle = candidate;
    }
  };

  const sweep = royale ? Math.min(0.15, 17 / range) : Math.min(0.135, 14.5 / range);
  const spread = ((self.shots % 3) - 1) * sweep * (steady || range < 85 ? 0.25 : 1);
  consider(direct + (laser ? 0 : spread), laser ? 6 : 23);
  consider(direct);
  consider(toward);

  if (best < 85 && range < 435) {
    const radius = laser ? WEAPONS.laser.radius : self.heldWeapon === 'frag' ? WEAPONS.frag.radius : SHELL_RADIUS;
    for (const wall of ctx.map.walls) {
      if (
        wall.x1 > Math.max(self.x, target.x) + 130 ||
        wall.x2 < Math.min(self.x, target.x) - 130 ||
        wall.y1 > Math.max(self.y, target.y) + 130 ||
        wall.y2 < Math.min(self.y, target.y) - 130
      ) {
        continue;
      }
      const near = wall.horizontal ? self.y - wall.y1 : self.x - wall.x1;
      const far = wall.horizontal ? prediction.y - wall.y1 : prediction.x - wall.x1;
      if (near * far <= 0 || Math.abs(near) + Math.abs(far) > 410) continue;
      const buffer = Math.sign(near) * (radius + ctx.map.wallRadius);
      const reflected = 2 * (buffer - far);
      const dx = prediction.x - self.x + (wall.horizontal ? 0 : reflected);
      const dy = prediction.y - self.y + (wall.horizontal ? reflected : 0);
      const fraction = (buffer - near) / (wall.horizontal ? dy : dx);
      const hitX = self.x + fraction * dx;
      const hitY = self.y + fraction * dy;
      if (wall.horizontal ? hitX < wall.x1 || hitX > wall.x2 : hitY < wall.y1 || hitY > wall.y2) continue;
      consider(Math.atan2(dy, dx), self.shots % 3 === 2 ? 19 : 0);
    }
  }

  if (best < 44 && (range < (megaSwarm ? 260 : 355) || laser)) {
    const count = laser ? (megaSwarm ? 48 : 144) : megaSwarm ? 16 : 52;
    const shift = (Math.floor(ctx.tick / 8) % 4) * 0.25;
    for (let index = 0; index < count; index++) {
      consider(toward + ((index + shift) * Math.PI * 2) / count);
    }
  }
  return best > (visible || laser ? 19 : 31) ? angle : undefined;
}

function railAim(
  ctx: BotContext,
  arena: SharedHoundArena,
  allies: readonly Tank[],
  movement: Map<Tank, Motion>
): Objective | undefined {
  const { self } = ctx;
  const targets = ctx.enemies.filter((e) => e.divineShieldRemaining <= WEAPONS.railgun.chargeTime);
  if (!targets.length) return undefined;
  const predicted = targets.map((e) => lead(e, WEAPONS.railgun.chargeTime, arena, movement.get(e)));
  let best = -Infinity;
  let choice: Objective | undefined;

  for (let index = 0; index < targets.length; index++) {
    const point = predicted[index];
    const range = distance(self, point);
    const direct = bearing(self, point);
    for (const offset of [0, 11, -11]) {
      const heading = direct + offset / Math.max(30, range);
      const dx = Math.cos(heading);
      const dy = Math.sin(heading);

      let hitsAlly = false;
      for (const ally of allies) {
        if (
          segBox(
            self.x,
            self.y,
            dx,
            dy,
            Infinity,
            ally,
            Math.cos(ally.angle),
            Math.sin(ally.angle),
            WEAPONS.railgun.radius + 3
          ) < Infinity
        ) {
          hitsAlly = true;
          break;
        }
      }
      if (hitsAlly) continue;

      let score = -Math.abs(angleDiff(self.angle, heading)) * 8 - Math.abs(offset) * 0.8;
      let hitEnemy: Tank | undefined;
      let hitPose: Pose | undefined;
      for (let other = 0; other < targets.length; other++) {
        const pose = predicted[other];
        if (
          segBox(self.x, self.y, dx, dy, Infinity, pose, Math.cos(pose.angle), Math.sin(pose.angle), WEAPONS.railgun.radius) ===
          Infinity
        ) {
          continue;
        }
        const enemy = targets[other];
        if (!hitEnemy) {
          hitEnemy = enemy;
          hitPose = pose;
        }
        score += (enemy.hasShield ? 34 : 100) + (enemy.chargingWeapon ? 44 : distSq(enemy, pose) < 25 ? 23 : 0);
        if (segBox(self.x, self.y, dx, dy, Infinity, enemy, Math.cos(enemy.angle), Math.sin(enemy.angle), 6) < Infinity) {
          score += 14;
        }
      }
      if (hitEnemy && hitPose && score > best) {
        best = score;
        choice = {
          drive: 0,
          heading,
          target: hitEnemy,
          goal: hitPose,
          visible: true,
          range: distance(self, hitPose),
          aiming: true,
          mode: 'APEX_RAILGUN',
        };
      }
    }
  }
  return choice;
}

const PICKUP_VALUES: Record<WeaponType, number> = {
  shield: 10,
  magnet: 12,
  railgun: 12,
  homing: 10,
  divineShield: 11,
  camouflage: 8,
  rapid: 5,
  triple: 4,
  laser: 5,
  frag: 4,
  mine: -5,
};

function crossfirePressure(point: Point, enemies: readonly Tank[], arena: SharedHoundArena): number {
  let fx = 0;
  let fy = 0;
  let total = 0;
  let count = 0;
  for (const enemy of enemies) {
    const sq = distSq(enemy, point);
    if (sq > 305 ** 2 || !arena.clear(point, enemy)) continue;
    const range = Math.max(1, Math.sqrt(sq));
    const weight = ((335 - range) / 200) * (enemy.chargingWeapon ? 0.35 : 1);
    total += weight;
    fx += (weight * (enemy.x - point.x)) / range;
    fy += (weight * (enemy.y - point.y)) / range;
    count++;
  }
  return count < 2 ? 0 : total - Math.sqrt(fx * fx + fy * fy) + (count - 1) * 0.4;
}

function chooseObjective(
  ctx: BotContext,
  arena: SharedHoundArena,
  packAllies: readonly Tank[],
  fireAllies: readonly Tank[],
  movement: Map<Tank, Motion>,
  royale: boolean,
  swarm: boolean,
  megaSwarm: boolean
): Objective {
  const { self, enemies, pickups } = ctx;
  if (!enemies.length) {
    return { goal: self, range: Infinity, visible: false, drive: 0, heading: self.angle, aiming: false, mode: 'IDLE' };
  }
  if (self.heldWeapon === 'railgun') {
    const rail = railAim(ctx, arena, fireAllies, movement);
    if (rail) return rail;
  }

  const origin = arena.index(self);
  const field = arena.field(origin, true);
  const safe = Math.max(self.magnetRemaining, self.divineShieldRemaining, self.camoRemaining) > 0.75 || self.hasShield;
  const multi = enemies.length >= 2;

  let target = enemies[0];
  let visible = false;
  let best = Infinity;
  let range = Infinity;
  for (const enemy of enemies) {
    const dist = distance(self, enemy);
    const sight = dist < 530 && arena.clear(self, enemy);
    const opening = sight && (enemy.chargingWeapon || (!enemy.ammo && !enemy.heldWeapon && !ctx.unlimitedAmmo));
    const distracted = multi && sight && Math.abs(angleDiff(enemy.angle, bearing(enemy, self))) > 1.65;
    const steps = Math.min(field[arena.index(enemy)], 30);
    const dangerous =
      multi &&
      !safe &&
      (enemy.heldWeapon === 'homing' ||
        enemy.heldWeapon === 'railgun' ||
        enemy.activeBuff === 'rapid' ||
        enemy.activeBuff === 'triple');
    const cost =
      dist * 0.6 +
      steps * 26 +
      (sight ? -135 : 0) -
      (opening ? 85 : 0) -
      (distracted ? 48 : 0) +
      Math.abs(angleDiff(self.angle, bearing(self, enemy))) * 34 +
      (enemy.hasShield ? 40 : 0) +
      Math.min(2, Math.max(enemy.divineShieldRemaining, enemy.magnetRemaining)) * 110 +
      (dangerous && !sight ? 110 : 0);
    if (cost < best) {
      target = enemy;
      best = cost;
      visible = sight;
      range = dist;
    }
  }

  let goal: Point = target;
  let utility = 0;
  for (const pickup of pickups) {
    const value = PICKUP_VALUES[pickup.type];
    const isHeld =
      pickup.type === 'laser' ||
      pickup.type === 'railgun' ||
      pickup.type === 'homing' ||
      pickup.type === 'frag' ||
      pickup.type === 'mine';
    if (
      value < 0 ||
      (self.hasShield && pickup.type === 'shield') ||
      (isHeld && self.heldWeapon !== null && value <= PICKUP_VALUES[self.heldWeapon]) ||
      (visible && range < (value >= 10 ? 115 : 215))
    ) {
      continue;
    }
    const key = arena.index(pickup);
    const steps = field[key];
    const arrival = Math.max(0, Math.max(steps * 57, distance(self, pickup)) - 28) / 102 + 0.08 * steps;
    const maxSteps = Math.round(value * (multi ? 1.35 : 1.85)) + 3;
    if (arrival >= pickup.remaining - 0.45 || steps > maxSteps) continue;
    const race = arena.field(key, true);
    let closest = Infinity;
    for (const enemy of enemies) {
      closest = Math.min(closest, race[arena.index(enemy)] + distance(enemy, pickup) / 240);
    }
    let allyClosest = Infinity;
    for (const ally of packAllies) {
      allyClosest = Math.min(allyClosest, race[arena.index(ally)] + distance(ally, pickup) / 240);
    }
    const myDistSteps = steps + distance(self, pickup) / 240;
    // Yield pickup cleanly if a pack ally is clearly closer and no enemy will steal it first
    if (allyClosest + 0.8 < myDistSteps && allyClosest <= closest) continue;
    const margin = closest - myDistSteps;
    if (margin < (value >= 10 && !multi ? -0.65 : -0.35) || (visible && range < 230 && margin <= 0)) continue;
    const gain =
      value * (multi ? 1.55 : 1.95) -
      steps * 0.92 +
      Math.min(3.5, margin * 1.15) -
      (visible && range < 245 ? 3.2 : 0) -
      (multi && !safe ? crossfirePressure(pickup, enemies, arena) * 2.1 : 0);
    if (gain > utility) {
      utility = gain;
      goal = pickup;
    }
  }

  let waypoint = arena.route(self, goal);
  let flank = false;

  // Wolf-pack anti-stacking & crossfire flanking
  if (packAllies.length > 0 && goal === target && !visible) {
    const routeField = arena.field(arena.index(goal), true);
    let bestStepScore = Infinity;
    for (const nb of arena.links[origin]) {
      const center = arena.centers[nb];
      if (!arena.safeLane(self, center) || !arena.clear(self, center, 16)) continue;
      let allyCrowd = 0;
      for (const ally of packAllies) {
        const d2 = distSq(ally, center);
        if (d2 < 72 ** 2) allyCrowd += (72 - Math.sqrt(d2)) * 0.035;
      }
      const s = routeField[nb] + allyCrowd;
      if (s < bestStepScore) {
        bestStepScore = s;
        if (allyCrowd > 0.6) waypoint = center;
      }
    }
  }

  if (multi && !safe && (!visible || range > 90)) {
    const exposure = crossfirePressure(self, enemies, arena);
    let danger = crossfirePressure(waypoint, enemies, arena);
    if (exposure > 0.65 || danger > 1) {
      const route = arena.field(arena.index(goal), true);
      danger = Math.max(danger, exposure);
      for (const key of arena.links[origin]) {
        const center = arena.centers[key];
        if (!arena.safeLane(self, center) || !arena.clear(self, center, 16)) continue;
        const cost =
          crossfirePressure(center, enemies, arena) +
          0.21 * (route[key] - route[origin] + 1) +
          (arena.links[key].length === 1 ? 0.38 : 0);
        if (cost + 0.3 < danger) {
          danger = cost;
          waypoint = center;
          flank = true;
        }
      }
    }
  }

  const heading = bearing(self, waypoint);
  const canAim =
    goal === target &&
    self.heldWeapon !== 'mine' &&
    self.heldWeapon !== 'homing' &&
    self.heldWeapon !== 'railgun' &&
    (!swarm || self.camoRemaining <= 0.6 || self.heldWeapon === 'laser' || (visible && range < 108)) &&
    (self.heldWeapon || self.ammo || ctx.unlimitedAmmo) &&
    self.fireCooldown < 0.38;
  const facing = canAim
    ? aimHound(ctx, target, arena, fireAllies, visible, range, royale, swarm, megaSwarm, movement.get(target))
    : undefined;

  if (facing !== undefined && (!flank || Math.abs(angleDiff(self.angle, facing)) < 0.3)) {
    const exposed = visible && range < 180 && Math.abs(angleDiff(target.angle, bearing(target, self))) > 1.85;
    const spacing = swarm ? (multi ? 228 : 206) : royale ? 202 : 190;
    const keep = safe
      ? swarm || !royale
        ? 58
        : 64
      : exposed || target.chargingWeapon
      ? royale
        ? 94
        : 88
      : target.ammo > 0
      ? spacing
      : royale
      ? 132
      : 118;
    const drive =
      range < keep - 10 || target.magnetRemaining > 0.35
        ? -1
        : range > keep + 72 && Math.abs(angleDiff(self.angle, facing)) < 0.55
        ? 0.72
        : 0;
    return { goal: waypoint, target, visible, range, aiming: true, heading: facing, drive, mode: 'APEX_SNIPE' };
  }

  if (
    !flank &&
    visible &&
    !safe &&
    range < 165 &&
    goal === target &&
    self.heldWeapon !== 'mine' &&
    self.heldWeapon !== 'homing'
  ) {
    const back = bearing(self, target);
    const facingAway = Math.abs(angleDiff(self.angle, back)) > 1.7;
    return {
      goal: self,
      target,
      visible,
      range,
      aiming: false,
      heading: facingAway ? back + Math.PI : back,
      drive: facingAway ? 1 : -1,
      mode: 'COBRA_PEEL',
    };
  }

  const diff = Math.abs(angleDiff(self.angle, heading));
  if (flank && diff > 1.95) {
    return {
      goal: waypoint,
      target,
      visible,
      range,
      aiming: false,
      heading: heading + Math.PI,
      drive: -1,
      mode: 'PACK_FLANK',
    };
  }
  return {
    goal: waypoint,
    target,
    visible,
    range,
    aiming: false,
    heading,
    drive: diff < 0.95 ? 1 : diff < 1.4 ? 0.35 : 0,
    mode: goal === target ? 'APEX_HUNT' : 'GRAB_ITEM',
  };
}

/**
 * Elite Laika — "The Apex Crimson Hound"
 *
 * 100% fair standard `AbstractPlayer` Boss (identical speed, hull, cooldowns, and sensors to all contestants).
 * Combines shared zero-copy spatial DDA grids, 120Hz sub-step trajectory beam evasion,
 * pack friendly-fire discipline, multi-bounce OBB sniping, and full Episode 6 11-weapon mastery.
 */
export class EliteLaikaBot extends AbstractPlayer {
  private objective?: Objective;
  private control?: Plan;
  private readonly contacts: Contacts = new Map();
  private readonly tracks = new Map<string, Motion>();
  private readonly movement = new Map<Tank, Motion>();
  private readonly released = new Map<number, number>();
  private readonly approaches = new Map<string, number>();
  private prevFire = false;
  private lastFrag = -1;
  private lastBullet = 0;
  private lastBeam = 0;
  private lastWeapon: Tank['heldWeapon'] = null;
  private nextGoal = 0;
  private nextPlan = 0;
  private readonly stagger: number;

  constructor(
    id = ELITE_LAIKA_META.id,
    name = ELITE_LAIKA_META.name,
    shortName = ELITE_LAIKA_META.shortName,
    color = ELITE_LAIKA_META.color
  ) {
    super({
      id,
      name,
      shortName,
      subtitle: ELITE_LAIKA_META.subtitle,
      color,
      isBoss: true,
    });
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
    this.stagger = Math.abs(h) % 4;
  }

  override onRoundStart(_roundIndex: number, _seed: number): void {
    this.objective = this.control = undefined;
    this.contacts.clear();
    this.tracks.clear();
    this.movement.clear();
    this.released.clear();
    this.approaches.clear();
    this.prevFire = false;
    this.lastFrag = -1;
    this.lastWeapon = null;
    this.lastBullet = this.lastBeam = 0;
    this.nextGoal = this.stagger;
    this.nextPlan = this.stagger;
  }

  private observe(ctx: BotContext): BulletObservation | undefined {
    this.contacts.clear();
    this.movement.clear();
    for (const t of ctx.tanks) {
      if (t.alive && t.id !== ctx.self.id) this.contacts.set(t.id, t);
    }
    for (const enemy of ctx.enemies) {
      let motion = this.tracks.get(enemy.id);
      if (!motion) {
        motion = { vx: enemy.vx, vy: enemy.vy, turn: enemy.omega, steady: 0 };
        this.tracks.set(enemy.id, motion);
      } else {
        motion.steady =
          (enemy.vx - motion.vx) ** 2 + (enemy.vy - motion.vy) ** 2 < 14 ** 2 &&
          enemy.vx ** 2 + enemy.vy ** 2 > 45 ** 2
            ? motion.steady + 1
            : 0;
        motion.vx += (enemy.vx - motion.vx) * 0.14;
        motion.vy += (enemy.vy - motion.vy) * 0.14;
        motion.turn += (enemy.omega - motion.turn) * 0.14;
      }
      this.movement.set(enemy, motion);
    }
    let frag: BulletObservation | undefined;
    for (const bullet of ctx.bullets) {
      if (bullet.capturedBy === ctx.self.id) {
        this.released.set(bullet.id, ctx.time + ctx.dt + WEAPONS.magnet.releaseImmunity);
      } else if (bullet.capturedBy) {
        this.released.delete(bullet.id);
      } else if (bullet.kind === 'frag' && bullet.ownerId === ctx.self.id) {
        frag = bullet;
      }
    }
    return frag;
  }

  private detonateFrag(
    ctx: BotContext,
    arena: SharedHoundArena,
    frag: BulletObservation,
    pose: TankPose,
    allies: readonly Tank[]
  ): boolean {
    if (this.lastFrag !== frag.id) {
      this.lastFrag = frag.id;
      this.approaches.clear();
    }
    let trigger = false;
    for (const enemy of ctx.enemies) {
      const sq = distSq(enemy, frag);
      const prev = this.approaches.get(enemy.id) ?? Infinity;
      this.approaches.set(enemy.id, sq);
      if (enemy.divineShieldRemaining > 0.05 || enemy.magnetRemaining > 0) continue;
      if ((sq < 46 ** 2 || (sq < 84 ** 2 && sq > prev)) && arena.clear(frag, enemy, WEAPONS.frag.shardRadius)) {
        trigger = true;
      }
    }
    if (!trigger || this.prevFire || frag.age < WEAPONS.frag.manualDetonateMinAge) return false;
    const safeSelf =
      distSq(frag, pose) > 116 ** 2 ||
      ctx.self.divineShieldRemaining > 0.2 ||
      !arena.clear(frag, pose, WEAPONS.frag.shardRadius);
    if (!safeSelf) return false;
    for (const ally of allies) {
      if (
        ally.divineShieldRemaining <= 0.15 &&
        distSq(frag, ally) < 96 ** 2 &&
        arena.clear(frag, ally, WEAPONS.frag.shardRadius)
      ) {
        return false;
      }
    }
    return true;
  }

  private shouldShoot(
    ctx: BotContext,
    arena: SharedHoundArena,
    objective: Objective,
    pose: TankPose,
    allies: readonly Tank[],
    royale: boolean,
    swarm: boolean
  ): boolean {
    const { self } = ctx;
    const target = objective.target && this.contacts.get(objective.target.id);
    if (!target || (!self.heldWeapon && !self.ammo && !ctx.unlimitedAmmo)) return false;

    const range = distance(pose, target);
    const rail = self.heldWeapon === 'railgun';
    const laser = self.heldWeapon === 'laser';
    const cosine = Math.cos(pose.angle);
    const sine = Math.sin(pose.angle);

    if (self.heldWeapon === 'mine') {
      const pursuit = range < 125 && Math.abs(angleDiff(pose.angle, bearing(pose, target))) > 2.1;
      const moving = self.vx * cosine + self.vy * sine;
      if (moving <= (pursuit ? 25 : 57) || arena.ray(pose.x, pose.y, cosine, sine, pursuit ? 31 : 46, 15)) {
        return false;
      }
      return !allies.some((a) => distSq(pose, a) < 58 ** 2);
    }

    const estFlight = Math.max(
      0,
      (range - MUZZLE_OFFSET - 14) / (self.heldWeapon === 'frag' ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed)
    );
    if (!rail && !laser && (target.magnetRemaining > Math.max(0, estFlight - 0.15) || (self.magnetRemaining > 0 && range > 62))) {
      return false;
    }

    if (self.heldWeapon === 'homing') {
      return (
        range < 615 &&
        target.divineShieldRemaining <= Math.max(0, (range - 55) / WEAPONS.homing.speed) &&
        Math.abs(angleDiff(pose.angle, bearing(pose, objective.goal))) < 0.5 &&
        !arena.ray(pose.x, pose.y, cosine, sine, 63, WEAPONS.homing.radius + 0.4)
      );
    }

    const aligned =
      objective.aiming && Math.abs(angleDiff(pose.angle, objective.heading)) <= Math.min(0.17, 9 / Math.max(1, range));

    if (rail) {
      if (!aligned) return false;
      for (const ally of allies) {
        if (
          segBox(
            pose.x,
            pose.y,
            cosine,
            sine,
            Infinity,
            ally,
            Math.cos(ally.angle),
            Math.sin(ally.angle),
            WEAPONS.railgun.radius + 3
          ) < Infinity
        ) {
          return false;
        }
      }
      let hitsEnemy = false;
      for (const en of ctx.enemies) {
        if (en.divineShieldRemaining > WEAPONS.railgun.chargeTime) continue;
        const pred = lead(en, WEAPONS.railgun.chargeTime, arena, this.movement.get(en));
        if (
          segBox(
            pose.x,
            pose.y,
            cosine,
            sine,
            Infinity,
            pred,
            Math.cos(pred.angle),
            Math.sin(pred.angle),
            WEAPONS.railgun.radius
          ) < Infinity
        ) {
          hitsEnemy = true;
          break;
        }
      }
      return hitsEnemy && safeCharge(ctx, arena, pose, WEAPONS.railgun.chargeTime, this.released, this.contacts, royale);
    }

    if (self.camoRemaining > 0.6 && range > 125 && !laser) return false;
    const scatter = !self.heldWeapon && self.activeBuff === 'triple' ? WEAPONS.triple.scatter : [0];
    const evalCandidate = (en: Tank, pred: Pose): number => {
      let best = 0;
      for (const offset of scatter) {
        const score = shotValue(ctx, arena, pose, pose.angle + offset, en, pred, allies, swarm);
        if (score < 0) return -1;
        best = Math.max(best, score);
      }
      return best;
    };

    const canShootPrimary =
      aligned ||
      (ctx.enemies.length >= 2 &&
        !self.heldWeapon &&
        range <= 170 &&
        self.camoRemaining <= 0.5 &&
        Math.abs(angleDiff(pose.angle, bearing(pose, target))) * range <= 27);

    if (canShootPrimary && (self.heldWeapon || ctx.unlimitedAmmo || self.ammo >= 3 || range <= (swarm ? 225 : 270))) {
      const pred = lead(
        target,
        laser ? WEAPONS.laser.chargeTime : Math.min(0.29, Math.max(0, (range - 28) / 140)),
        arena,
        this.movement.get(target)
      );
      const best = evalCandidate(target, pred);
      const minimum = !aligned ? 58 : laser ? 20 : swarm ? (ctx.enemies.length >= 2 ? 34 : 26) : ctx.enemies.length >= 2 ? 29 : 20;
      if (
        best > minimum &&
        (!laser || safeCharge(ctx, arena, pose, WEAPONS.laser.chargeTime, this.released, this.contacts, royale))
      ) {
        return true;
      }
    }

    // Multi-enemy opportunistic secondary execution
    if (
      !self.heldWeapon &&
      ctx.enemies.length >= 2 &&
      self.camoRemaining <= 0.5 &&
      self.magnetRemaining <= 0 &&
      (ctx.unlimitedAmmo || self.ammo >= 3)
    ) {
      let checked = 0;
      for (const en of ctx.enemies) {
        if (en === target || en.divineShieldRemaining > 0.05) continue;
        const d2 = distSq(pose, en);
        if (d2 > 340 ** 2) continue;
        if (++checked > 5) break;
        const d = Math.sqrt(d2);
        const flight = Math.max(0, (d - MUZZLE_OFFSET - 14) / CONTEST_PROFILE.shellSpeed);
        if (en.magnetRemaining > Math.max(0, flight - 0.15)) continue;
        const pred = lead(en, Math.min(0.28, flight), arena, this.movement.get(en));
        if (evalCandidate(en, pred) > 46) return true;
      }
    }
    return false;
  }

  override decide(ctx: BotContext): Decision {
    const { self, tick, bullets, chargingBeams } = ctx;
    if (!self.alive) return { throttle: 0, turn: 0, fire: false };

    const packAllies = getAllies(ctx);
    const fireAllies = ctx.friendlyFire !== false ? packAllies : [];
    const aliveTanks = 1 + ctx.enemies.length + packAllies.length;
    const royale = aliveTanks > 2;
    const swarm = aliveTanks > 6;
    const megaSwarm = aliveTanks > 6 || bullets.length > 24;

    const arena = getSharedArena(ctx.map);
    const frag = this.observe(ctx);
    if (self.chargingWeapon) {
      this.prevFire = false;
      return { throttle: 0, turn: 0, fire: false };
    }

    const bulletId = bullets[bullets.length - 1]?.id ?? 0;
    const beamId = chargingBeams[chargingBeams.length - 1]?.id ?? 0;

    if (
      !this.objective ||
      tick >= this.nextGoal ||
      this.lastWeapon !== self.heldWeapon ||
      (this.objective.target && (!this.contacts.has(this.objective.target.id) || this.contacts.get(this.objective.target.id)?.team === self.team))
    ) {
      arena.syncMines(ctx.mines);
      this.objective = chooseObjective(ctx, arena, packAllies, fireAllies, this.movement, royale, swarm, megaSwarm);
      const goalCadence = megaSwarm ? 12 : this.objective.range < 200 || self.heldWeapon === 'railgun' ? 4 : 8;
      this.nextGoal = tick + goalCadence;
      if (!megaSwarm) this.nextPlan = tick;
      this.lastWeapon = self.heldWeapon;
    }

    const objective = this.objective;
    const urgentNewBullet =
      bulletId > this.lastBullet &&
      (!megaSwarm
        ? true
        : bullets.some(
            (b) =>
              b.id > this.lastBullet &&
              b.ownerId !== self.id &&
              !isHarmlessAllyHazard(ctx, b.ownerId) &&
              distSq(self, b) < 145 ** 2 &&
              (self.x - b.x) * Math.cos(b.angle) + (self.y - b.y) * Math.sin(b.angle) > 0
          ));

    if (!this.control || tick >= this.nextPlan || beamId !== this.lastBeam || urgentNewBullet) {
      const hazards =
        bullets.length > 0 ||
        ctx.mines.length > 0 ||
        chargingBeams.length > 0 ||
        (objective.visible && objective.range < 193) ||
        (swarm && (objective.range < 220 || ctx.enemies.length > 1));
      this.control = hazards
        ? dodge(
            ctx,
            arena,
            forecast(ctx, arena, this.released, this.contacts, royale, aliveTanks),
            objective,
            royale,
            megaSwarm,
            this.control
          )
        : { drive: objective.drive, heading: objective.heading, until: tick + STEP_TICKS };
      this.control = sweptEscape(ctx, arena, this.control, this.released, megaSwarm);
      this.lastBullet = bulletId;
      this.lastBeam = beamId;
      this.nextPlan = tick + (megaSwarm ? STEP_TICKS + 1 : swarm && (chargingBeams.length || objective.range < 95) ? 2 : STEP_TICKS);
    }

    const { drive, heading } = this.control;
    const turn = clamp(angleDiff(self.angle, heading) / (TURN * ctx.dt), -1, 1);
    let fire = false;
    if (frag || self.fireCooldown <= ctx.dt) {
      const pose = nextPose(self, drive, turn, arena.local[arena.index(self)]);
      fire = frag
        ? this.detonateFrag(ctx, arena, frag, pose, fireAllies)
        : this.shouldShoot(ctx, arena, objective, pose, fireAllies, royale, swarm);
      if (fire) this.nextGoal = tick + (megaSwarm ? 4 : 1);
    }
    this.prevFire = fire;

    if (ctx.tanks.length <= 8) {
      return {
        throttle: drive,
        turn,
        fire,
        debug: { mode: objective.mode, targetPoint: objective.goal },
      };
    }
    return { throttle: drive, turn, fire };
  }
}
