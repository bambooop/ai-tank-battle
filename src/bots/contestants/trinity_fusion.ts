import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import { closestPointOnSegment, tankWallContact } from '../../engine/geometry.ts';
import { angleDiff, bearing, clamp, distance, distSq, wrapAngle } from '../../engine/math.ts';
import { neighbors } from '../../engine/queries.ts';
import { CONTEST_PROFILE, MUZZLE_OFFSET, SHELL_RADIUS, TANK_HALF_LENGTH, TANK_HALF_WIDTH, WEAPONS } from '../../engine/rules.ts';
import type { BotContext, BulletObservation, ContestantMetadata, Decision, MineObservation, Point, ReadonlyGameMap, Tank, TankPose, WeaponType } from '../../engine/types.ts';

export const TRINITY_FUSION_META: ContestantMetadata = {
  id: 'trinity_fusion',
  name: 'Trinity Fusion',
  shortName: 'Fusion',
  subtitle: 'Gemini × GPT 6.3 × Opus',
  color: '#06b6d4',
};

const STEP_TICKS = 4;
const STEP = STEP_TICKS * CONTEST_PROFILE.dt;
const TURN = CONTEST_PROFILE.turn;
const REACH = MUZZLE_OFFSET + CONTEST_PROFILE.shellSpeed * 3.1;
const SAMPLES = 60;

type Pose = { x: number; y: number; angle: number };
type Control = { drive: number; heading: number };
type Plan = Control & { until: number; next?: Plan };
type Seeker = Pose & { safe: number; remaining: number; magnet: number };
type Path = Pose & Control & { cost: number; end: number; parent?: Path; seekers?: Seeker[] };
type Threat = Point & { radius: number; weight: number };
type Beam = { from: Point; dx: number; dy: number; length: number; radius: number };
type Frame = { threats: Threat[]; beams: Beam[] };
type Forecast = { frames: Frame[]; seekers?: Seeker[] };
type Motion = { vx: number; vy: number; turn: number; steady: number };
type Objective = Control & { goal: Point; target?: Tank; range: number; visible: boolean; aiming: boolean };

function nextPose(self: TankPose, drive: number, turn: number, map: ReadonlyGameMap): TankPose {
  const angle = wrapAngle(self.angle + turn * TURN * CONTEST_PROFILE.dt);
  const step = drive * (drive > 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed) * CONTEST_PROFILE.dt;
  const contact = tankWallContact({ x: self.x + Math.cos(angle) * step, y: self.y + Math.sin(angle) * step, angle }, map);
  return { x: contact.x, y: contact.y, angle };
}

function segBox(ox: number, oy: number, dx: number, dy: number, length: number,
    pose: TankPose, cosine: number, sine: number, radius: number, start = 0): number {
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

class Arena {
  readonly local: ReadonlyGameMap[] = [];
  readonly centers: Point[] = [];
  readonly links: number[][] = [];
  private readonly fields: Int16Array[] = [];
  private readonly paths: Int16Array[] = [];
  private readonly corners: Uint8Array;
  private readonly queue: Int16Array;
  private readonly cell: number;
  private readonly cols: number;
  private mines: readonly MineObservation[] = [];
  hit = Infinity;
  normalX = 0;
  normalY = 0;

  constructor(readonly map: ReadonlyGameMap, readonly royale: boolean, readonly swarm: boolean) {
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
        this.links.push(neighbors(col, row, map).map(next => next.row * cols + next.col));
        const reach = cell / 2 + 24;
        this.local.push({ ...map, walls: walls.filter(wall => center.x + reach >= wall.x1 &&
          center.x - reach <= wall.x2 && center.y + reach >= wall.y1 && center.y - reach <= wall.y2) });
      }
    }
  }

  index(point: Point): number {
    return clamp(Math.floor(point.y / this.cell) * this.cols + Math.floor(point.x / this.cell), 0, this.centers.length - 1);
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
    return length < 0.001 || !this.ray(from.x, from.y, (to.x - from.x) / length, (to.y - from.y) / length, length, radius);
  }

  updateMines(mines: readonly MineObservation[]): void {
    if (mines.length !== this.mines.length || mines.some((mine, index) => mine.id !== this.mines[index].id)) {
      this.paths.length = 0;
      this.mines = mines;
    }
  }

  safeLane(from: Point, to: Point, escaping = false): boolean {
    for (const mine of this.mines) {
      const closest = closestPointOnSegment(mine.x, mine.y, from.x, from.y, to.x, to.y);
      if (closest.distSq >= (mine.triggerRadius + (this.royale ? 11 : 9)) ** 2) continue;
      if (!escaping || closest.distSq < distSq(from, mine) - 0.01 || distSq(to, mine) <= distSq(from, mine)) return false;
    }
    return true;
  }

  field(goal: number, avoidMines = false): Int16Array {
    const mined = avoidMines && this.mines.length > 0;
    const cache = mined ? this.paths : this.fields;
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
        if (field[next] < field[key] && this.safeLane(this.centers[key], this.centers[next])) { best = next; break; }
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
    const point = this.clear(missile, target, radius + 1) ? target :
      this.centers[this.downhill(this.index(missile), this.field(this.index(target)))];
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
    const walls = this.local[Math.floor(pose.y / this.cell) * this.cols + Math.floor(pose.x / this.cell)].walls;
    const extentX = 11.5 * Math.abs(cosine) + 10.5 * Math.abs(sine) + 6;
    const extentY = 11.5 * Math.abs(sine) + 10.5 * Math.abs(cosine) + 6;
    for (const wall of walls) {
      if (pose.x + extentX <= wall.x1 || pose.x - extentX >= wall.x2 ||
          pose.y + extentY <= wall.y1 || pose.y - extentY >= wall.y2) continue;
      if (wall.horizontal && pose.x >= wall.x1 + 17 && pose.x <= wall.x2 - 17) {
        pose.y = wall.y1 + (pose.y < wall.y1 ? -extentY : extentY);
      } else if (!wall.horizontal && pose.y >= wall.y1 + 17 && pose.y <= wall.y2 - 17) {
        pose.x = wall.x1 + (pose.x < wall.x1 ? -extentX : extentX);
      } else {
        const contact = tankWallContact(pose, this.local[Math.floor(pose.y / this.cell) * this.cols + Math.floor(pose.x / this.cell)]);
        pose.x = contact.x;
        pose.y = contact.y;
        return;
      }
    }
  }
}

function lead(enemy: Tank, time: number, arena: Arena, motion?: Motion): Pose {
  const duration = clamp(time - enemy.chargingRemaining, 0, 0.45);
  const pose = { x: enemy.x, y: enemy.y, angle: enemy.angle };
  const steps = Math.ceil(duration / 0.09);
  const turn = motion && enemy.omega * motion.turn > 1 ? motion.turn * 0.76 : 0;
  const vx = motion ? enemy.vx * 0.82 + motion.vx * 0.18 : enemy.vx;
  const vy = motion ? enemy.vy * 0.82 + motion.vy * 0.18 : enemy.vy;
  for (let index = 0; index < steps; index++) {
    const arc = turn * (index + 0.5) * duration / steps;
    pose.x += (vx * Math.cos(arc) - vy * Math.sin(arc)) * duration / steps;
    pose.y += (vy * Math.cos(arc) + vx * Math.sin(arc)) * duration / steps;
    pose.angle += enemy.omega * duration / steps;
    arena.slide(pose, Math.cos(pose.angle), Math.sin(pose.angle));
  }
  return pose;
}

type Contacts = Map<string, Tank>;

type Lock = { pose: TankPose; cosine: number; sine: number; duration: number; hit: boolean };

function projectBullet(ctx: BotContext, arena: Arena, bullet: BulletObservation, frames: Frame[], immune: number,
    contacts: Contacts, start: number, lock?: Lock): void {
  const { self } = ctx;
  const own = bullet.ownerId === self.id;
  const grace = own ? (bullet.kind === 'homing' ? WEAPONS.homing.selfHitGrace :
    bullet.kind === 'shard' ? 0 : CONTEST_PROFILE.selfHitGrace) - bullet.age : 0;
  const safe = Math.max(immune, grace, self.magnetRemaining);
  const finish = Math.min(lock?.duration ?? SAMPLES * STEP, bullet.remaining + ctx.dt);
  if (safe > finish || distSq(self, bullet) > ((bullet.speed + 108) * finish + 52) ** 2) return;
  const target = bullet.kind === 'homing' && bullet.targetId && contacts.get(bullet.targetId);
  if (target) {
    const missile = { x: bullet.x, y: bullet.y, angle: bullet.angle };
    const ahead = lead(target, 0.28, arena);
    for (let index = Math.floor(start); index < SAMPLES && index * STEP < finish; index++) {
      const time = (index + 1) * STEP;
      arena.chase(missile, time < 0.14 ? target : ahead);
      if (time >= safe && distSq(missile, self) < (time * CONTEST_PROFILE.speed + 52) ** 2) {
        frames[index].threats.push({ x: missile.x, y: missile.y, radius: bullet.radius + Math.min(9, time * 9), weight: own ? 1.25 : 1 });
      }
    }
    return;
  }
  let originX = bullet.x;
  let originY = bullet.y;
  let dx = Math.cos(bullet.angle);
  let dy = Math.sin(bullet.angle);
  let elapsed = start * STEP;
  let index = Math.floor(start);
  const frag = bullet.kind === 'frag';
  for (let bounce = 0; bounce < 18 && elapsed < finish - 1e-7; bounce++) {
    const hit = arena.ray(originX, originY, dx, dy, (finish - elapsed) * bullet.speed, bullet.radius);
    const length = arena.hit;
    const end = elapsed + length / bullet.speed;
    if (lock && end >= safe && segBox(originX, originY, dx, dy, length, lock.pose, lock.cosine, lock.sine,
        bullet.radius, Math.max(0, safe - elapsed - ctx.dt) * bullet.speed) < Infinity) {
      lock.hit = true;
      return;
    }
    for (; index < SAMPLES && (index + 1) * STEP <= end + 1e-7; index++) {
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

function orbit(ctx: BotContext, arena: Arena, bullet: BulletObservation, frames: Frame[], immune: number,
    holder: Tank, contacts: Contacts, lock?: Lock): void {
  const { dt, self } = ctx;
  const duration = lock?.duration ?? STEP * SAMPLES;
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
    if (lock && time >= immune && segBox(point.x, point.y, dx / length, dy / length, arena.hit,
        lock.pose, lock.cosine, lock.sine, bullet.radius) < Infinity) lock.hit = true;
    point.x += dx / length * arena.hit + arena.normalX * 0.2;
    point.y += dy / length * arena.hit + arena.normalY * 0.2;
    if (hit) {
      angle = bearing(center, point);
      spin = -spin;
    }
    if (tick % STEP_TICKS === 0 && time >= immune && distSq(point, self) < (108 * time + 65) ** 2) {
      frames[tick / STEP_TICKS - 1].threats.push({ ...point, radius: bullet.radius, weight: time < 0.35 ? 1 : 0.02 });
    }
  }
  if (ticks * dt < duration) projectBullet(ctx, arena, { ...bullet, ...point, capturedBy: null,
    angle: angle + spin * Math.PI / 2 }, frames, immune, contacts, ticks / STEP_TICKS, lock);
}

function anticipate(ctx: BotContext, arena: Arena, frames: Frame[]): void {
  const { self } = ctx;
  const immune = Math.max(self.shieldInvuln, self.magnetRemaining, self.divineShieldRemaining);
  if (immune > 0.8 || self.camoRemaining > 0.2) return;
  for (const enemy of ctx.enemies) {
    if (enemy.chargingWeapon || enemy.fireCooldown > (arena.royale ? 0.32 : 0.18) || enemy.heldWeapon === 'mine' ||
        (!enemy.ammo && !enemy.heldWeapon && !ctx.unlimitedAmmo) || distSq(self, enemy) > (arena.royale ? 220 : 193) ** 2) continue;
    const range = distance(enemy, self);
    if (arena.royale && !self.hasShield && range < 180 && arena.clear(self, enemy)) {
      const ready = Math.abs(angleDiff(enemy.angle, bearing(enemy, self))) < 1.2;
      const radius = enemy.magnetRemaining > 0.2 ? 87 : ready ? 76 : 42;
      for (let index = 2; index < 26; index += 3) {
        const time = (index + 1) * STEP;
        if (time < Math.max(enemy.fireCooldown, immune)) continue;
        frames[index].threats.push({ x: enemy.x + enemy.vx * Math.min(0.24, time), y: enemy.y + enemy.vy * Math.min(0.24, time),
          radius, weight: ready ? 0.00036 : 0.00012 });
      }
    }
    const target = lead(self, Math.min(0.36, (range - 28) / 140), arena);
    const ahead = bearing(enemy, target);
    const turn = angleDiff(enemy.angle, ahead);
    const angle = enemy.angle + clamp(turn, -enemy.fireCooldown * TURN, enemy.fireCooldown * TURN);
    const tracking = Math.abs(angleDiff(angle, ahead)) * range < 21;
    if (!tracking || (distSq(target, self) < 100 && range > (arena.royale ? 135 : 115))) continue;
    const muzzle = { x: enemy.x + enemy.vx * enemy.fireCooldown, y: enemy.y + enemy.vy * enemy.fireCooldown };
    const dir = { x: Math.cos(angle), y: Math.sin(angle) };
    arena.ray(muzzle.x, muzzle.y, dir.x, dir.y, range + 55, SHELL_RADIUS);
    const wallDistance = arena.hit;
    if (wallDistance < range - 34) continue;
    const moving = distSq(target, self) > 150;
    const weight = arena.royale ? (moving ? 0.0021 : 0.0011) * (self.hasShield ? 0.3 : 1) :
      (moving ? 0.0014 : 0.00065) * (self.hasShield ? 0.4 : 1);
    for (let index = 0; index < 32; index++) {
      const time = STEP * (index + 1);
      if (time < enemy.fireCooldown || time < immune) continue;
      const travel = MUZZLE_OFFSET + (time - enemy.fireCooldown) * CONTEST_PROFILE.shellSpeed;
      if (travel > wallDistance) break;
      if (Math.abs(range - travel) > time * CONTEST_PROFILE.speed + 35) continue;
      frames[index].threats.push({ x: muzzle.x + dir.x * travel, y: muzzle.y + dir.y * travel,
        radius: SHELL_RADIUS + 1, weight });
    }
  }
}

function forecast(ctx: BotContext, arena: Arena, released: Map<number, number>, contacts: Contacts, lock?: Lock): Forecast {
  const { self } = ctx;
  const immune = Math.max(self.shieldInvuln, self.divineShieldRemaining);
  const frames: Frame[] = Array.from({ length: SAMPLES }, () => ({ threats: [], beams: [] }));
  let seekers: Seeker[] | undefined;
  for (const bullet of ctx.bullets) {
    if (bullet.capturedBy === self.id) continue;
    if (bullet.capturedBy) {
      const holder = contacts.get(bullet.capturedBy);
      if (holder) orbit(ctx, arena, bullet, frames, immune, holder, contacts, lock);
      continue;
    }
    if (bullet.kind === 'homing' &&
        (bullet.targetId === self.id || (bullet.targetId === null && bullet.ownerId !== self.id && self.camoRemaining <= 0)) &&
        distSq(self, bullet) < (arena.royale ? 380 : 460) ** 2) {
      (seekers ??= []).push({ x: bullet.x, y: bullet.y, angle: bullet.angle, safe: immune,
        magnet: self.magnetRemaining, remaining: bullet.remaining });
      continue;
    }
    const safe = bullet.ownerId === self.id ? Math.max(immune, (released.get(bullet.id) ?? 0) - ctx.time) : immune;
    projectBullet(ctx, arena, bullet, frames, safe, contacts, 0, lock);
  }
  for (const mine of ctx.mines) {
    if (distSq(self, mine) > (CONTEST_PROFILE.speed * STEP * SAMPLES + mine.blastRadius + 15) ** 2) continue;
    const nearEnemy = ctx.enemies.some(enemy => distSq(mine, enemy) < 65 ** 2);
    for (let index = 0; index < SAMPLES; index++) {
      const time = (index + 1) * STEP;
      if (time >= Math.max(immune, mine.armRemaining - STEP) && time < mine.life - mine.age + STEP) {
        frames[index].threats.push({ x: mine.x, y: mine.y, radius: mine.triggerRadius / 2 + 1, weight: 1 });
        if (nearEnemy) frames[index].threats.push({ x: mine.x, y: mine.y, radius: mine.blastRadius - TANK_HALF_WIDTH, weight: 0.003 });
      }
    }
  }
  for (const beam of ctx.chargingBeams) {
    if (beam.ownerId === self.id || immune > beam.remaining + ctx.dt) continue;
    const index = Math.max(0, Math.round(beam.remaining / STEP) - 1);
    for (let segment = 1; segment < beam.points.length; segment++) {
      const from = segment === 1 ? beam : beam.points[segment - 1];
      const to = beam.points[segment];
      if (closestPointOnSegment(self.x, self.y, from.x, from.y, to.x, to.y).distSq < 10000) {
        const length = distance(from, to);
        if (length > 0.001) frames[index].beams.push({ from, dx: (to.x - from.x) / length,
          dy: (to.y - from.y) / length, length, radius: beam.radius });
      }
    }
  }
  anticipate(ctx, arena, frames);
  return { frames, seekers };
}

function risk(frame: Frame, pose: Pose, cosine: number, sine: number, royale: boolean): number {
  let cost = 0;
  for (const threat of frame.threats) {
    const dx = threat.x - pose.x;
    const dy = threat.y - pose.y;
    if (Math.abs(dx) > 36 + threat.radius || Math.abs(dy) > 36 + threat.radius) continue;
    const gap = Math.max(Math.abs(dx * cosine + dy * sine) - TANK_HALF_LENGTH,
      Math.abs(dy * cosine - dx * sine) - TANK_HALF_WIDTH) - threat.radius;
    if (gap < (royale ? 0.95 : 0.6)) cost += (10000 - gap * 30) * threat.weight;
    else if (gap < (royale ? 5 : 4)) cost += ((royale ? 5.5 : 4.5) - gap) ** 2 * (royale ? 7 : 6) * threat.weight;
    else if (gap < (royale ? 17 : 15)) cost += ((royale ? 17 : 15) - gap) ** 2 * (royale ? 0.026 : 0.018) * threat.weight;
  }
  for (const beam of frame.beams) {
    if (segBox(beam.from.x, beam.from.y, beam.dx, beam.dy, beam.length, pose, cosine, sine, beam.radius + 1.3) < Infinity) cost += 11000;
    else if (segBox(beam.from.x, beam.from.y, beam.dx, beam.dy, beam.length, pose, cosine, sine, beam.radius + 5) < Infinity) cost += 24;
  }
  return cost;
}

function safeCharge(ctx: BotContext, arena: Arena, pose: TankPose, duration: number, released: Map<number, number>, contacts: Contacts): boolean {
  const { self } = ctx;
  const unfreezePad = self.hasShield || self.divineShieldRemaining > duration ? 0 : 0.08;
  const lock = { pose, duration: duration + ctx.dt + unfreezePad, cosine: Math.cos(pose.angle), sine: Math.sin(pose.angle), hit: false };
  const { frames, seekers } = forecast(ctx, arena, released, contacts, lock);
  if (lock.hit) return false;
  for (let index = 0; index < Math.min(SAMPLES, Math.ceil(lock.duration / STEP)); index++) {
    if (risk(frames[index], pose, lock.cosine, lock.sine, arena.royale) >= 9000) return false;
  }
  if (seekers) for (const missile of seekers) {
    for (let time = ctx.dt; time <= Math.min(missile.remaining, lock.duration) + 1e-6; time += ctx.dt) {
      if (time < missile.magnet && distSq(missile, pose) < WEAPONS.magnet.radius ** 2 && arena.clear(pose, missile, WEAPONS.homing.radius)) break;
      const originX = missile.x;
      const originY = missile.y;
      arena.chase(missile, pose, ctx.dt);
      if (time >= missile.safe && segBox(originX, originY, missile.x - originX, missile.y - originY,
          1, pose, lock.cosine, lock.sine, WEAPONS.homing.radius) < Infinity) return false;
    }
  }
  return true;
}

function simulate(path: Path, start: number, frames: Frame[], arena: Arena, limit: number): void {
  if (path.parent?.seekers) path.seekers = path.parent.seekers.map(missile => ({ ...missile }));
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
    let cost = risk(frames[index], path, cosine, sine, arena.royale);
    if (path.seekers) for (const missile of path.seekers) {
      if (index * STEP >= missile.remaining) continue;
      arena.chase(missile, path);
      if ((index + 1) * STEP < missile.magnet && distSq(missile, path) < WEAPONS.magnet.radius ** 2 &&
          arena.clear(path, missile, WEAPONS.homing.radius)) {
        missile.remaining = 0;
        continue;
      }
      if ((index + 1) * STEP >= missile.safe) {
        const dx = missile.x - path.x;
        const dy = missile.y - path.y;
        const gap = Math.max(Math.abs(dx * cosine + dy * sine) - TANK_HALF_LENGTH,
          Math.abs(dy * cosine - dx * sine) - TANK_HALF_WIDTH) - WEAPONS.homing.radius;
        if (gap < 1) cost += 10000;
        else if (gap < 11) cost += (11 - gap) ** 2 * 0.5;
        if (gap < 105) {
          const closing = -dx * Math.cos(missile.angle) - dy * Math.sin(missile.angle);
          if (closing > 0) cost += (105 - gap) * 0.045 * closing ** 2 / Math.max(1, dx * dx + dy * dy);
        }
      }
    }
    if (cost >= 9000) {
      path.cost += 100000 + (SAMPLES - index) * 1800 + cost * 0.1;
      return;
    }
    path.cost += cost * (1 - index / (SAMPLES + 3)) ** 2;
    if (path.cost > limit) return;
  }
}

function dodge(ctx: BotContext, arena: Arena, forecast: Forecast, objective: Objective, previous?: Plan, pass = 0): Plan {
  const { self, tick } = ctx;
  const { frames, seekers } = forecast;
  const refine = pass > 0;
  const rescue = pass === 2;
  const nominal: Plan = { heading: objective.heading, drive: objective.drive, until: tick + SAMPLES * STEP_TICKS };
  if (!seekers && !frames.some(frame => frame.threats.length || frame.beams.length)) return nominal;
  const root: Path = { x: self.x, y: self.y, angle: self.angle, drive: 0, heading: self.angle, cost: 0, end: 0, seekers };
  const intended = { ...root, drive: nominal.drive, heading: nominal.heading, end: SAMPLES, parent: root };
  simulate(intended, 0, frames, arena, Infinity);
  if (intended.cost < 2) return nominal;

  while (previous && previous.until <= tick) previous = previous.next;
  let best = nominal;
  let lowest = intended.cost;
  if (previous) {
    const saved = { ...root, cost: 1, seekers: seekers?.map(missile => ({ ...missile })) };
    let segment: Plan | undefined = previous;
    while (segment && saved.cost < lowest && saved.cost < 100000) {
      const start = saved.end;
      saved.end = segment.next ? Math.ceil((segment.until - tick) / STEP_TICKS) : SAMPLES;
      saved.drive = segment.drive;
      saved.heading = segment.heading;
      simulate(saved, start, frames, arena, lowest);
      segment = segment.next;
    }
    if (saved.cost < 1.8 && saved.end === SAMPLES && Math.abs(angleDiff(previous.heading, nominal.heading)) < 0.06 &&
        previous.drive === nominal.drive) return previous;
    if (saved.cost < lowest) {
      lowest = saved.cost;
      best = previous;
    }
  }

  let frontier = [root];
  const crowded = ctx.enemies.length > 1 || ctx.bullets.length > 14;
  const breadth = rescue ? (seekers ? 24 : 56) : arena.royale ? (seekers ? (refine ? 16 : 9) : refine ? 42 : crowded ? 18 : 13) :
    (seekers ? (refine ? 11 : 6) : refine ? 28 : crowded ? 11 : 8);
  let winner: Path | undefined;
  const stages = rescue ? [1, 3, 6, 10, 15, 21, 28, 36, 45, 53, SAMPLES] :
    arena.royale ? (refine ? [2, 5, 9, 14, 20, 27, 34, 42, 51, SAMPLES] : [5, 12, 21, 31, 43, 52, SAMPLES]) :
    (refine ? [3, 7, 12, 18, 25, 33, 41, 50, SAMPLES] : [6, 14, 24, 36, 48, SAMPLES]);
  for (const end of stages) {
    const candidates: Path[] = [];
    let fallback: Path | undefined;
    for (const parent of frontier) {
      const extend = (drive: number, heading: number) => {
        const offset = Math.abs(angleDiff(heading, objective.heading));
        const deviation = Math.abs(drive - objective.drive) * 1.3 + Math.min(1.6, offset) * (objective.aiming ? 4 : 1.8);
        const switchCost = parent === root && previous ? Math.abs(previous.drive - drive) * 0.65 +
          Math.min(1, Math.abs(angleDiff(previous.heading, heading))) : 0;
        const cost = parent.cost + (deviation * (parent === root ? 1 : 0.13) + switchCost) * (refine ? 0.08 : 1);
        if (cost >= lowest) return;
        const path = { x: parent.x, y: parent.y, angle: parent.angle, parent, heading, drive, cost, end };
        simulate(path, parent.end, frames, arena, lowest);
        if (path.cost >= lowest) return;
        if (path.cost >= 100000) {
          if (!fallback || path.cost < fallback.cost) fallback = path;
        } else if (end === SAMPLES) {
          lowest = path.cost;
          winner = path;
        } else candidates.push(path);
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
    candidates.sort((first, second) => first.cost - second.cost);
    frontier = [];
    const separation = rescue ? Math.min(24, end * 0.75) : arena.royale ? (refine ? Math.min(36, end * 1.5) : end <= 6 ? 15 : 59) :
      (refine ? Math.min(48, end * 2) : end <= 6 ? 24 : 90);
    const angleGap = rescue ? 0.12 : arena.royale ? (refine ? 0.2 : 0.33) : (refine ? 0.26 : 0.38);
    for (const path of candidates) {
      const duplicate = frontier.some(other => distSq(other, path) < separation && Math.abs(angleDiff(other.angle, path.angle)) < angleGap);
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
  if (lowest >= 100000 && !refine) return dodge(ctx, arena, forecast, objective, plan, 1);
  if (pass === 1 && !self.hasShield && lowest >= 100000 + (SAMPLES - 24) * 1800) {
    return dodge(ctx, arena, forecast, objective, plan, 2);
  }
  if (rescue && lowest >= 100000 && previous) return previous;
  return plan;
}

function sweptEscape(ctx: BotContext, arena: Arena, plan: Plan, released: Map<number, number>, contacts: Contacts): Plan {
  const { self, dt, bullets, mines, chargingBeams, tick } = ctx;
  const immune = Math.max(self.shieldInvuln, self.divineShieldRemaining);
  if (self.hasShield || immune > STEP) return plan;
  const bulletSafe = Math.max(immune, self.magnetRemaining);
  const hasNearBullet = bulletSafe <= STEP && bullets.some(bullet => !bullet.capturedBy &&
    distSq(self, bullet) < (bullet.kind === 'homing' || bullet.kind === 'shard' ? 48 : 38) ** 2);
  if (!hasNearBullet && !chargingBeams.some(beam => beam.remaining <= STEP + 1e-7) &&
      !mines.some(mine => mine.armRemaining < STEP && distSq(self, mine) < 45 ** 2)) return plan;

  const paths: Beam[][] = [];
  const homingSeeds: Seeker[] = [];
  for (const bullet of bullets) {
    if (!bullet.capturedBy && bullet.kind === 'homing' &&
        (bullet.targetId === self.id || (bullet.targetId === null && bullet.ownerId !== self.id && self.camoRemaining <= 0)) &&
        distSq(self, bullet) < 85 ** 2) {
      const own = bullet.ownerId === self.id;
      const grace = own ? WEAPONS.homing.selfHitGrace - bullet.age : 0;
      const safe = own ? Math.max(bulletSafe, grace, (released.get(bullet.id) ?? 0) - ctx.time) : bulletSafe;
      homingSeeds.push({ x: bullet.x, y: bullet.y, angle: bullet.angle, safe, magnet: self.magnetRemaining, remaining: bullet.remaining });
    }
  }
  const nearMines = mines.filter(m => distSq(self, m) < 88 ** 2);
  const nearBeams: Array<{ fireTick: number; from: Point; dx: number; dy: number; length: number; radius: number }> = [];
  for (const beam of chargingBeams) {
    if (beam.ownerId === self.id || beam.remaining > 6 * STEP + dt) continue;
    let fireTick = 0;
    for (let remaining = beam.remaining; remaining > dt; remaining -= dt) fireTick++;
    if ((fireTick + 1) * dt < immune) continue;
    for (let segment = 1; segment < beam.points.length; segment++) {
      const from = segment === 1 ? beam : beam.points[segment - 1];
      const to = beam.points[segment];
      if (closestPointOnSegment(self.x, self.y, from.x, from.y, to.x, to.y).distSq < 95 ** 2) {
        const length = distance(from, to);
        if (length > 0.001) nearBeams.push({ fireTick, from, dx: (to.x - from.x) / length, dy: (to.y - from.y) / length, length, radius: beam.radius });
      }
    }
  }

  const trace = (ticks: number) => {
    paths.length = ticks;
    for (let index = 0; index < ticks; index++) paths[index] = [];
    for (const bullet of bullets) {
      if (bullet.capturedBy ||
          distSq(self, bullet) > (28 + (bullet.speed + CONTEST_PROFILE.speed) * ticks * dt) ** 2) continue;
      const own = bullet.ownerId === self.id;
      const homing = bullet.kind === 'homing';
      if (homing && (bullet.targetId === self.id || (bullet.targetId === null && !own && self.camoRemaining <= 0))) continue;
      const target = homing && bullet.targetId && contacts.get(bullet.targetId);
      const grace = own && bullet.kind !== 'shard' ? (homing ? WEAPONS.homing.selfHitGrace : CONTEST_PROFILE.selfHitGrace) - bullet.age : 0;
      const safe = own ? Math.max(bulletSafe, grace, (released.get(bullet.id) ?? 0) - ctx.time) : bulletSafe;
      if (safe > ticks * dt) continue;
      if (target) {
        const missile = { x: bullet.x, y: bullet.y, angle: bullet.angle };
        for (let index = 0; index < ticks && index * dt < bullet.remaining; index++) {
          const from = { x: missile.x, y: missile.y };
          arena.chase(missile, target, dt);
          if ((index + 1) * dt >= safe) paths[index].push({ from, dx: missile.x - from.x, dy: missile.y - from.y, length: 1, radius: bullet.radius });
        }
        continue;
      }
      let { x, y, radius } = bullet;
      let dx = Math.cos(bullet.angle);
      let dy = Math.sin(bullet.angle);
      for (let index = 0; index < ticks && index * dt < bullet.remaining; index++) {
        let travel = bullet.speed * dt;
        for (let part = 0; part < 4 && travel > 1e-4; part++) {
          const hit = arena.ray(x, y, dx, dy, travel, radius);
          const length = arena.hit;
          if ((index + 1) * dt >= safe) paths[index].push({ from: { x, y }, dx, dy, length, radius });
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
    const seekers = homingSeeds.length ? homingSeeds.map(s => ({ ...s })) : undefined;
    for (let index = 0; index < paths.length; index++) {
      const turn = clamp(angleDiff(pose.angle, heading) / (TURN * dt), -1, 1);
      pose = nextPose(pose, drive, turn, arena.local[arena.index(pose)]);
      const cosine = Math.cos(pose.angle);
      const sine = Math.sin(pose.angle);
      const time = (index + 1) * dt;
      let gap = 8;
      for (const { from, dx, dy, length, radius } of paths[index]) {
        if (segBox(from.x, from.y, dx, dy, length, pose, cosine, sine, radius) < Infinity) return index;
        const relX = from.x - pose.x;
        const relY = from.y - pose.y;
        gap = Math.min(gap, Math.max(Math.abs(relX * cosine + relY * sine) - TANK_HALF_LENGTH,
          Math.abs(relY * cosine - relX * sine) - TANK_HALF_WIDTH) - radius);
      }
      if (seekers) {
        for (const missile of seekers) {
          if (time > missile.remaining) continue;
          const ox = missile.x;
          const oy = missile.y;
          if (time < missile.magnet && distSq(missile, pose) < WEAPONS.magnet.radius ** 2 && arena.clear(pose, missile, WEAPONS.homing.radius)) {
            missile.remaining = 0;
            continue;
          }
          arena.chase(missile, pose, dt);
          if (time >= missile.safe) {
            const mdx = missile.x - ox;
            const mdy = missile.y - oy;
            const mlen = Math.hypot(mdx, mdy);
            if (mlen > 1e-4 && segBox(ox, oy, mdx / mlen, mdy / mlen, mlen, pose, cosine, sine, WEAPONS.homing.radius) < Infinity) return index;
            const rx = missile.x - pose.x;
            const ry = missile.y - pose.y;
            gap = Math.min(gap, Math.max(Math.abs(rx * cosine + ry * sine) - TANK_HALF_LENGTH,
              Math.abs(ry * cosine - rx * sine) - TANK_HALF_WIDTH) - WEAPONS.homing.radius);
          }
        }
      }
      for (const mine of nearMines) {
        if (time < immune || time <= mine.armRemaining + 1e-7 || time >= mine.life - mine.age) continue;
        const rx = mine.x - pose.x;
        const ry = mine.y - pose.y;
        const mgap = Math.max(Math.abs(rx * cosine + ry * sine) - TANK_HALF_LENGTH,
          Math.abs(ry * cosine - rx * sine) - TANK_HALF_WIDTH) - mine.triggerRadius * 0.5;
        if (mgap < 0.5 || rx * rx + ry * ry <= mine.triggerRadius * mine.triggerRadius) return index;
      }
      for (const beam of nearBeams) {
        if (index === beam.fireTick &&
            segBox(beam.from.x, beam.from.y, beam.dx, beam.dy, beam.length, pose, cosine, sine, beam.radius + 1) < Infinity) return index;
      }
      clearance += gap;
    }
    return paths.length + clearance / (9 * paths.length);
  };
  trace(STEP_TICKS);
  let best = survival(plan.drive, plan.heading);
  if (best >= STEP_TICKS) return plan;
  trace(6 * STEP_TICKS);
  let escape = plan;
  for (const drive of [plan.drive, 1, -1, 0, 0.65, -0.65, 0.3, -0.3]) {
    for (const heading of [plan.heading, self.angle, self.angle - 0.13, self.angle + 0.13, self.angle - 0.8, self.angle + 0.8]) {
      const score = survival(drive, heading);
      if (score > best) {
        best = score;
        escape = { drive, heading, until: tick + STEP_TICKS, next: plan };
      }
    }
  }
  return escape;
}

function returnsToSelf(from: TankPose, cosine: number, sine: number, originX: number, originY: number,
    dx: number, dy: number, length: number, traveled: number, radius: number, laser: boolean): boolean {
  if (!laser && traveled > 275) return false;
  const start = laser ? 0 : Math.max(0, MUZZLE_OFFSET + 14 - traveled);
  const margin = laser ? 0.3 : traveled < 110 ? 9 : 4;
  return segBox(originX, originY, dx, dy, length, from, cosine, sine, radius + margin, start) < Infinity;
}

function shotValue(ctx: BotContext, arena: Arena, from: TankPose, angle: number, target: Tank, prediction: Pose, crossing = false): number {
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
    if (bounce && returnsToSelf(from, cosine, sine, originX, originY, dx, dy, length, traveled, radius, laser)) return -1;
    const start = bounce || laser ? 0 : MUZZLE_OFFSET;
    for (let model = 0; model < (crossing ? 1 : 2); model++) {
      const point = model ? target : prediction;
      const relX = point.x - originX;
      const relY = point.y - originY;
      const along = relX * dx + relY * dy;
      if (along < start - 27 || along > length + 27) continue;
      const error = Math.abs(relX * dy - relY * dx);
      if (error > 27) continue;
      const contact = segBox(originX, originY, dx, dy, length, point, Math.cos(point.angle), Math.sin(point.angle), radius, start);
      if (contact === Infinity) continue;
      const flight = laser ? WEAPONS.laser.chargeTime : Math.max(0, (traveled + contact - MUZZLE_OFFSET) / speed);
      if (Math.max(target.divineShieldRemaining, target.shieldInvuln) > flight + ctx.dt ||
          (!laser && target.magnetRemaining > Math.max(0, flight - 0.42))) continue;
      const penalty = arena.swarm ? (ctx.enemies.length > 1 ? 0.155 : 0.122) : 0.118;
      const value = 108 - 1.72 * error - (laser ? 0.023 : penalty) * (traveled + contact) - (arena.swarm ? 7 : 6) * bounce - 10 * model;
      best = Math.max(best, value);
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

function aim(ctx: BotContext, target: Tank, arena: Arena, visible: boolean, range: number, motion?: Motion): number | undefined {
  const { self } = ctx;
  const laser = self.heldWeapon === 'laser';
  const speed = self.heldWeapon === 'frag' ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
  const flight = laser ? WEAPONS.laser.chargeTime : Math.max(0, (range - MUZZLE_OFFSET - 14) / speed);
  if (range > (laser ? WEAPONS.laser.maxRange : REACH) || target.divineShieldRemaining > flight + (laser ? 0 : 0.25) ||
      (!laser && target.magnetRemaining > Math.max(0, flight - 0.15))) return;
  const steady = motion && motion.steady > 16 && visible && !laser && self.shots % 3 !== 0;
  let prediction = lead(target, laser ? flight : Math.min(flight, steady ? 0.45 : 0.14 + (self.shots % 3) * 0.1), arena, motion);
  if (steady) prediction = lead(target, (distance(self, prediction) - MUZZLE_OFFSET - 12) / speed, arena, motion);
  const direct = bearing(self, prediction);
  const toward = bearing(self, target);
  let best = 0;
  let angle: number | undefined;
  const consider = (candidate: number, bonus = 0) => {
    const value = shotValue(ctx, arena, self, candidate, target, prediction);
    if (value <= 0) return;
    const score = value + bonus - Math.abs(angleDiff(self.angle, candidate)) * (visible ? 11 : 14);
    if (score > best) {
      best = score;
      angle = candidate;
    }
  };
  const sweep = arena.royale ? Math.min(0.15, 17 / range) : Math.min(0.13, 14 / range);
  const spread = (self.shots % 3 - 1) * sweep * (steady || range < 85 ? 0.25 : 1);
  consider(direct + (laser ? 0 : spread), laser ? 6 : 23);
  consider(direct);
  consider(toward);
  if (best < 85 && range < 430) {
    const radius = laser ? WEAPONS.laser.radius : self.heldWeapon === 'frag' ? WEAPONS.frag.radius : SHELL_RADIUS;
    for (const wall of ctx.map.walls) {
      if (wall.x1 > Math.max(self.x, target.x) + 130 || wall.x2 < Math.min(self.x, target.x) - 130 ||
          wall.y1 > Math.max(self.y, target.y) + 130 || wall.y2 < Math.min(self.y, target.y) - 130) continue;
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
      consider(Math.atan2(dy, dx), self.shots % 3 === 2 ? 18 : 0);
    }
  }
  if (best < 44 && (range < 350 || laser)) {
    const count = laser ? 144 : 48;
    const shift = (Math.floor(ctx.tick / 8) % 4) * 0.25;
    for (let index = 0; index < count; index++) consider(toward + (index + shift) * Math.PI * 2 / count);
  }
  return best > (visible || laser ? 19 : 32) ? angle : undefined;
}

function railAim(ctx: BotContext, arena: Arena, movement: Map<Tank, Motion>): Objective | undefined {
  const { self } = ctx;
  const targets = ctx.enemies.filter(enemy => enemy.divineShieldRemaining <= WEAPONS.railgun.chargeTime);
  const predicted = targets.map(enemy => lead(enemy, WEAPONS.railgun.chargeTime, arena, movement.get(enemy)));
  let best = -Infinity;
  let choice: Objective | undefined;
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index];
    const point = predicted[index];
    const range = distance(self, point);
    const direct = bearing(self, point);
    for (const offset of [0, 11, -11]) {
      const heading = direct + offset / Math.max(30, range);
      const dx = Math.cos(heading);
      const dy = Math.sin(heading);
      let score = -Math.abs(angleDiff(self.angle, heading)) * 8 - Math.abs(offset) * 0.8;
      let hitEnemy: Tank | undefined;
      let hitPoint: Pose | undefined;
      for (let other = 0; other < targets.length; other++) {
        const pose = predicted[other];
        if (segBox(self.x, self.y, dx, dy, Infinity, pose, Math.cos(pose.angle), Math.sin(pose.angle), WEAPONS.railgun.radius) === Infinity) continue;
        const enemy = targets[other];
        if (!hitEnemy) {
          hitEnemy = enemy;
          hitPoint = pose;
        }
        score += (enemy.hasShield ? 34 : 100) + (enemy.chargingWeapon ? 44 : distSq(enemy, pose) < 25 ? 23 : 0);
        if (segBox(self.x, self.y, dx, dy, Infinity, enemy, Math.cos(enemy.angle), Math.sin(enemy.angle), 6) < Infinity) score += 14;
      }
      if (hitEnemy && hitPoint && score > best) {
        best = score;
        choice = { drive: 0, heading, target: hitEnemy, goal: hitPoint, visible: true, range: distance(self, hitPoint), aiming: true };
      }
    }
  }
  return choice;
}

const VALUES: Record<WeaponType, number> = {
  shield: 10, magnet: 12, railgun: 12, homing: 10, divineShield: 10, camouflage: 8,
  rapid: 5, triple: 4, laser: 5, frag: 4, mine: -5,
};

function pressure(point: Point, enemies: readonly Tank[], arena: Arena): number {
  let forceX = 0;
  let forceY = 0;
  let total = 0;
  let count = 0;
  for (const enemy of enemies) {
    const square = distSq(enemy, point);
    if (square > 305 ** 2 || !arena.clear(point, enemy)) continue;
    const range = Math.max(1, Math.sqrt(square));
    const weight = (335 - range) / 200 * (enemy.chargingWeapon ? 0.35 : 1);
    total += weight;
    forceX += weight * (enemy.x - point.x) / range;
    forceY += weight * (enemy.y - point.y) / range;
    count++;
  }
  return count < 2 ? 0 : total - Math.sqrt(forceX * forceX + forceY * forceY) + (count - 1) * 0.4;
}

function destination(ctx: BotContext, arena: Arena, movement: Map<Tank, Motion>): Objective {
  const { self, enemies, pickups } = ctx;
  if (!enemies.length) return { goal: self, range: Infinity, visible: false, drive: 0, heading: self.angle, aiming: false };
  if (self.heldWeapon === 'railgun') {
    const rail = railAim(ctx, arena, movement);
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
    const dangerous = multi && !safe && (enemy.heldWeapon === 'homing' || enemy.heldWeapon === 'railgun' ||
      enemy.activeBuff === 'rapid' || enemy.activeBuff === 'triple');
    const cost = dist * 0.6 + steps * 26 + (sight ? -135 : 0) - (opening ? 85 : 0) - (distracted ? 48 : 0) +
      Math.abs(angleDiff(self.angle, bearing(self, enemy))) * 34 + (enemy.hasShield ? 40 : 0) +
      Math.min(2, Math.max(enemy.divineShieldRemaining, enemy.magnetRemaining)) * 110 + (dangerous && !sight ? 110 : 0);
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
    const value = VALUES[pickup.type];
    const isHeldPickup = pickup.type === 'laser' || pickup.type === 'railgun' || pickup.type === 'homing' || pickup.type === 'frag' || pickup.type === 'mine';
    if (value < 0 || (self.hasShield && pickup.type === 'shield') ||
        (isHeldPickup && self.heldWeapon !== null && value <= VALUES[self.heldWeapon]) ||
        (visible && range < (value >= 10 ? 138 : 270))) continue;
    const key = arena.index(pickup);
    const steps = field[key];
    const arrival = Math.max(0, Math.max(steps * 57, distance(self, pickup)) - 28) / 102 + 0.08 * steps;
    if (arrival >= pickup.remaining || steps > value + 2) continue;
    const race = arena.field(key, true);
    let closest = Infinity;
    for (const enemy of enemies) closest = Math.min(closest, race[arena.index(enemy)] + distance(enemy, pickup) / 240);
    const margin = closest - steps - distance(self, pickup) / 240;
    if (margin < -0.4 || (visible && range < 270 && margin <= 0)) continue;
    const gain = value - steps + Math.min(2, margin) - (visible && range < 270 ? 3 : 0) -
      (multi && !safe ? pressure(pickup, enemies, arena) * 2 : 0);
    if (gain > utility) {
      utility = gain;
      goal = pickup;
    }
  }
  let waypoint = arena.route(self, goal);
  let flank = false;
  if (multi && !safe && (!visible || range > 90)) {
    const exposure = pressure(self, enemies, arena);
    let danger = pressure(waypoint, enemies, arena);
    if (exposure > 0.65 || danger > 1) {
      const route = arena.field(arena.index(goal), true);
      danger = Math.max(danger, exposure);
      for (const key of arena.links[origin]) {
        const center = arena.centers[key];
        if (!arena.safeLane(self, center) || !arena.clear(self, center, 16)) continue;
        const cost = pressure(center, enemies, arena) + 0.21 * (route[key] - route[origin] + 1) +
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
  const canAim = goal === target && self.heldWeapon !== 'mine' && self.heldWeapon !== 'homing' && self.heldWeapon !== 'railgun' &&
    (!arena.swarm || self.camoRemaining <= 0.6 || self.heldWeapon === 'laser' || (visible && range < 108)) &&
    (self.heldWeapon || self.ammo || ctx.unlimitedAmmo) && self.fireCooldown < 0.38;
  const facing = canAim ? aim(ctx, target, arena, visible, range, movement.get(target)) : undefined;
  if (facing !== undefined && (!flank || Math.abs(angleDiff(self.angle, facing)) < 0.3)) {
    const exposed = visible && range < 180 && Math.abs(angleDiff(target.angle, bearing(target, self))) > 1.85;
    const spacing = arena.swarm ? (multi ? 236 : 212) : arena.royale ? 205 : 192;
    const keep = safe ? (arena.swarm || !arena.royale ? 60 : 65) : exposed || target.chargingWeapon ?
      (arena.royale ? 95 : 90) : target.ammo > 0 ? spacing : arena.royale ? 135 : 120;
    const drive = range < keep - 10 || target.magnetRemaining > 0.35 ? -1 :
      range > keep + 75 && Math.abs(angleDiff(self.angle, facing)) < 0.55 ? 0.7 : 0;
    return { goal: waypoint, target, visible, range, aiming: true, heading: facing, drive };
  }
  if (!flank && visible && !safe && range < 165 && goal === target && self.heldWeapon !== 'mine' && self.heldWeapon !== 'homing') {
    const back = bearing(self, target);
    const facingAway = Math.abs(angleDiff(self.angle, back)) > 1.7;
    return { goal: self, target, visible, range, aiming: false, heading: facingAway ? back + Math.PI : back, drive: facingAway ? 1 : -1 };
  }
  const diff = Math.abs(angleDiff(self.angle, heading));
  if (flank && diff > 1.95) return { goal: waypoint, target, visible, range, aiming: false, heading: heading + Math.PI, drive: -1 };
  return { goal: waypoint, target, visible, range, aiming: false, heading, drive: diff < 0.95 ? 1 : diff < 1.4 ? 0.35 : 0 };
}

export class TrinityFusionContestant extends AbstractPlayer {
  private arena?: Arena;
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

  constructor() {
    super(TRINITY_FUSION_META);
  }

  override onRoundStart(_roundIndex: number, _seed: number): void {
    this.arena = this.objective = this.control = undefined;
    this.contacts.clear();
    this.tracks.clear();
    this.movement.clear();
    this.released.clear();
    this.approaches.clear();
    this.prevFire = false;
    this.lastFrag = -1;
    this.lastWeapon = null;
    this.lastBullet = this.lastBeam = this.nextGoal = this.nextPlan = 0;
  }

  private observe(ctx: BotContext): BulletObservation | undefined {
    this.contacts.clear();
    this.movement.clear();
    for (const enemy of ctx.enemies) {
      this.contacts.set(enemy.id, enemy);
      let motion = this.tracks.get(enemy.id);
      if (!motion) {
        motion = { vx: enemy.vx, vy: enemy.vy, turn: enemy.omega, steady: 0 };
        this.tracks.set(enemy.id, motion);
      } else {
        motion.steady = (enemy.vx - motion.vx) ** 2 + (enemy.vy - motion.vy) ** 2 < 14 ** 2 &&
          enemy.vx ** 2 + enemy.vy ** 2 > 45 ** 2 ? motion.steady + 1 : 0;
        motion.vx += (enemy.vx - motion.vx) * 0.14;
        motion.vy += (enemy.vy - motion.vy) * 0.14;
        motion.turn += (enemy.omega - motion.turn) * 0.14;
      }
      this.movement.set(enemy, motion);
    }
    let frag: BulletObservation | undefined;
    for (const bullet of ctx.bullets) {
      if (bullet.capturedBy === ctx.self.id) this.released.set(bullet.id, ctx.time + ctx.dt + WEAPONS.magnet.releaseImmunity);
      else if (bullet.capturedBy) this.released.delete(bullet.id);
      else if (bullet.kind === 'frag' && bullet.ownerId === ctx.self.id) frag = bullet;
    }
    return frag;
  }

  private detonate(ctx: BotContext, arena: Arena, frag: BulletObservation, pose: TankPose): boolean {
    if (this.lastFrag !== frag.id) {
      this.lastFrag = frag.id;
      this.approaches.clear();
    }
    let trigger = false;
    for (const enemy of ctx.enemies) {
      const square = distSq(enemy, frag);
      const previous = this.approaches.get(enemy.id) ?? Infinity;
      this.approaches.set(enemy.id, square);
      if (enemy.divineShieldRemaining > 0.05 || enemy.magnetRemaining > 0) continue;
      if ((square < 46 ** 2 || (square < 84 ** 2 && square > previous)) && arena.clear(frag, enemy, WEAPONS.frag.shardRadius)) trigger = true;
    }
    return trigger && !this.prevFire && frag.age >= WEAPONS.frag.manualDetonateMinAge &&
      (distSq(frag, pose) > 116 ** 2 || ctx.self.divineShieldRemaining > 0.2 || !arena.clear(frag, pose, WEAPONS.frag.shardRadius));
  }

  private crossingShot(ctx: BotContext, arena: Arena, objective: Objective, pose: TankPose): boolean {
    const { self, enemies } = ctx;
    if (self.heldWeapon || self.activeBuff === 'triple' || self.camoRemaining > 0 || self.magnetRemaining > 0 ||
        (!self.ammo && !ctx.unlimitedAmmo)) return false;
    const primary = objective.target && this.contacts.get(objective.target.id);
    const committed = objective.aiming && Math.abs(angleDiff(pose.angle, objective.heading)) < TURN * CONTEST_PROFILE.fireCooldown;
    for (const enemy of enemies) {
      const focused = enemy === primary;
      const square = distSq(pose, enemy);
      if (square > (focused ? 65 : 185) ** 2 || enemy.magnetRemaining > 0 || enemy.divineShieldRemaining > 0) continue;
      if (!focused && (enemies.length < 2 || (square > 65 ** 2 && (committed || (!ctx.unlimitedAmmo && self.ammo < 4))))) continue;
      const flight = (Math.sqrt(square) - MUZZLE_OFFSET - TANK_HALF_WIDTH) / CONTEST_PROFILE.shellSpeed;
      const prediction = lead(enemy, clamp(flight, ctx.dt, 0.36), arena, this.movement.get(enemy));
      if (shotValue(ctx, arena, pose, pose.angle, enemy, prediction, true) > (focused ? 86 : 70)) return true;
    }
    return false;
  }

  private shoot(ctx: BotContext, arena: Arena, objective: Objective, pose: TankPose): boolean {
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
      return moving > (pursuit ? 25 : 57) && !arena.ray(pose.x, pose.y, cosine, sine, pursuit ? 31 : 46, 15);
    }
    const estFlight = Math.max(0, (range - MUZZLE_OFFSET - 14) / (self.heldWeapon === 'frag' ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed));
    if (!rail && !laser && (target.magnetRemaining > Math.max(0, estFlight - 0.15) || (self.magnetRemaining > 0 && range > 62))) return false;
    if (self.heldWeapon === 'homing') {
      return range < 615 && target.divineShieldRemaining <= Math.max(0, (range - 55) / WEAPONS.homing.speed) &&
        Math.abs(angleDiff(pose.angle, bearing(pose, objective.goal))) < 0.5 &&
        !arena.ray(pose.x, pose.y, cosine, sine, 63, WEAPONS.homing.radius + 0.4);
    }
    const aligned = objective.aiming && Math.abs(angleDiff(pose.angle, objective.heading)) <= Math.min(0.17, 9 / Math.max(1, range));
    if (!aligned && (!arena.swarm || self.heldWeapon || range > 170 || self.camoRemaining > 0.5 ||
        Math.abs(angleDiff(pose.angle, bearing(pose, target))) * range > 27)) return false;
    if (rail) {
      let hitsAny = false;
      for (const en of ctx.enemies) {
        if (en.divineShieldRemaining > WEAPONS.railgun.chargeTime) continue;
        const pred = lead(en, WEAPONS.railgun.chargeTime, arena, this.movement.get(en));
        if (segBox(pose.x, pose.y, cosine, sine, Infinity, pred, Math.cos(pred.angle), Math.sin(pred.angle), WEAPONS.railgun.radius) < Infinity) {
          hitsAny = true;
          break;
        }
      }
      if (!hitsAny) return false;
      return safeCharge(ctx, arena, pose, WEAPONS.railgun.chargeTime, this.released, this.contacts);
    }
    if (self.camoRemaining > 0.6 && range > 125 && !laser) return false;
    if (self.ammo < 3 && range > (arena.swarm ? 225 : 270) && !self.heldWeapon && !ctx.unlimitedAmmo) return false;
    const prediction = lead(target, laser ? WEAPONS.laser.chargeTime : Math.min(0.29, (range - 28) / 140), arena, this.movement.get(target));
    const scatter = !self.heldWeapon && self.activeBuff === 'triple' ? WEAPONS.triple.scatter : [0];
    let best = 0;
    for (const offset of scatter) {
      const score = shotValue(ctx, arena, pose, pose.angle + offset, target, prediction);
      if (score < 0) return false;
      best = Math.max(best, score);
    }
    const minimum = !aligned ? 60 : laser ? 20 : arena.swarm ? (ctx.enemies.length >= 2 ? 35 : 26) : ctx.enemies.length >= 2 ? 30 : 20;
    return best > minimum && (!laser || safeCharge(ctx, arena, pose, WEAPONS.laser.chargeTime, this.released, this.contacts));
  }

  override decide(ctx: BotContext): Decision {
    const { self, tick, bullets, chargingBeams } = ctx;
    if (!self.alive) return { throttle: 0, turn: 0, fire: false };
    const arena = this.arena ??= new Arena(ctx.map, ctx.tanks.length > 2, ctx.tanks.length > 6);
    const frag = this.observe(ctx);
    if (self.chargingWeapon) {
      this.prevFire = false;
      return { throttle: 0, turn: 0, fire: false };
    }
    const bulletId = bullets[bullets.length - 1]?.id ?? 0;
    const beamId = chargingBeams[chargingBeams.length - 1]?.id ?? 0;
    if (!this.objective || tick >= this.nextGoal || this.lastWeapon !== self.heldWeapon ||
        (this.objective.target && !this.contacts.has(this.objective.target.id))) {
      arena.updateMines(ctx.mines);
      this.objective = destination(ctx, arena, this.movement);
      this.nextGoal = tick + (this.objective.range < 200 || self.heldWeapon === 'railgun' ? 4 : 8);
      this.nextPlan = tick;
      this.lastWeapon = self.heldWeapon;
    }
    const objective = this.objective;
    if (!this.control || tick >= this.nextPlan || beamId !== this.lastBeam || bulletId > this.lastBullet) {
      const hazards = bullets.length || ctx.mines.length || chargingBeams.length || (objective.visible && objective.range < 193) ||
        (arena.swarm && (objective.range < 220 || ctx.enemies.length > 1));
      this.control = hazards ? dodge(ctx, arena, forecast(ctx, arena, this.released, this.contacts), objective, this.control) :
        { drive: objective.drive, heading: objective.heading, until: tick + STEP_TICKS };
      if (bullets.length || chargingBeams.length || ctx.mines.length) {
        this.control = sweptEscape(ctx, arena, this.control, this.released, this.contacts);
      }
      this.lastBullet = bulletId;
      this.lastBeam = beamId;
      this.nextPlan = tick + (arena.swarm && (chargingBeams.length || objective.range < 95) ? 2 : STEP_TICKS);
    }
    const { drive, heading } = this.control;
    const turn = clamp(angleDiff(self.angle, heading) / (TURN * ctx.dt), -1, 1);
    let fire = false;
    if (frag || self.fireCooldown <= ctx.dt) {
      const pose = nextPose(self, drive, turn, arena.local[arena.index(self)]);
      fire = frag ? this.detonate(ctx, arena, frag, pose) :
        this.shoot(ctx, arena, objective, pose) || this.crossingShot(ctx, arena, objective, pose);
      if (fire) this.nextGoal = tick + 1;
    }
    this.prevFire = fire;
    return { throttle: drive, turn, fire };
  }
}
