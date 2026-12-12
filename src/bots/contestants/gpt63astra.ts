import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import { closestPointOnSegment, sweepTank, sweepWall, tankWallContact, traceBounces } from '../../engine/geometry.ts';
import { angleDiff, bearing, clamp, distance, distSq, wrapAngle } from '../../engine/math.ts';
import { bfsDistanceField, bfsPath, cellAt, cellCenter, neighbors } from '../../engine/queries.ts';
import { CONTEST_PROFILE, MUZZLE_OFFSET, SHELL_RADIUS, TANK_HALF_LENGTH, TANK_HALF_WIDTH, WEAPONS } from '../../engine/rules.ts';
import type { BotContext, BulletObservation, ContestantMetadata, Decision, Point, ReadonlyGameMap, Tank, TankPose } from '../../engine/types.ts';

export const GPT63ASTRA_META: ContestantMetadata = {
  id: 'gpt6.3astra',
  name: 'GPT 6.3 Astra',
  shortName: 'GPT 6.3',
  subtitle: 'OpenAI Contestant',
  color: '#f59e0b',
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
type Path = Pose & Control & { cost: number; end: number; parent?: Path; seeker?: Seeker };
type Threat = Point & { radius: number; weight: number };
type Beam = { from: Point; to: Point; radius: number };
type Frame = { threats: Threat[]; beams: Beam[] };
type Forecast = { frames: Frame[]; seeker?: Seeker };
type Motion = { vx: number; vy: number; turn: number; steady: number };
type Objective = Control & { goal: Point; target?: Tank; range: number; visible: boolean; aiming: boolean };

function clear(from: Point, to: Point, map: ReadonlyGameMap, radius: number = SHELL_RADIUS): boolean {
  const length = distance(from, to);
  if (length < 0.01) return true;
  return !sweepWall(from, { x: (to.x - from.x) / length, y: (to.y - from.y) / length }, length, radius, map).hit;
}

function nextPose(self: Tank, drive: number, turn: number, map: ReadonlyGameMap): TankPose {
  const angle = wrapAngle(self.angle + turn * TURN * CONTEST_PROFILE.dt);
  const step = drive * (drive > 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed) * CONTEST_PROFILE.dt;
  const contact = tankWallContact({ x: self.x + Math.cos(angle) * step, y: self.y + Math.sin(angle) * step, angle }, map);
  return { x: contact.x, y: contact.y, angle };
}

function route(from: Point, goal: Point, map: ReadonlyGameMap): Point {
  if (clear(from, goal, map, 18)) return goal;
  const path = bfsPath(cellAt(from, map), cellAt(goal, map), map);
  for (let index = Math.min(path.length - 1, 5); index >= 0; index--) {
    const cell = path[index];
    const point = cellCenter(cell.col, cell.row, map);
    if (clear(from, point, map, 18) || index === 0) {
      if (index === 0 && path.length > 1 && distSq(from, point) < 100) {
        return cellCenter(path[1].col, path[1].row, map);
      }
      return point;
    }
  }
  return goal;
}

class Arena {
  private readonly map: ReadonlyGameMap;
  private readonly local: ReadonlyGameMap[] = [];
  private readonly nearby: ReadonlyGameMap[] = [];
  private readonly views: ReadonlyGameMap[] = [];
  private readonly cols: number;
  private readonly cell: number;

  constructor(map: ReadonlyGameMap) {
    this.map = map;
    this.cols = map.cols;
    this.cell = map.cell;
    for (let row = 0; row < map.rows; row++) {
      for (let col = 0; col < map.cols; col++) {
        const center = cellCenter(col, row, map);
        const nearby = (reach: number) => map.walls.filter(wall =>
          center.x + reach >= wall.x1 && center.x - reach <= wall.x2 &&
          center.y + reach >= wall.y1 && center.y - reach <= wall.y2);
        this.local.push({ ...map, walls: nearby(map.cell / 2 + 24) });
        this.nearby.push({ ...map, walls: nearby(map.cell * 1.5 + 8) });
        this.views.push({ ...map, walls: nearby(map.cell / 2 + 245) });
      }
    }
  }

  view(point: Point): ReadonlyGameMap {
    return this.views[clamp(Math.floor(point.y / this.cell) * this.cols + Math.floor(point.x / this.cell), 0, this.views.length - 1)];
  }

  chase(missile: Pose, target: Point): void {
    const index = clamp(Math.floor(missile.y / this.cell) * this.cols + Math.floor(missile.x / this.cell), 0, this.local.length - 1);
    const reach = Math.max(Math.abs(missile.x - target.x), Math.abs(missile.y - target.y));
    const map = reach < this.cell - 8 ? this.local[index] : reach < this.cell * 2 - 8 ? this.nearby[index] :
      reach > 230 ? this.map : this.views[index];
    const { radius, turnRate, speed } = WEAPONS.homing;
    let point = target;
    if (!clear(missile, target, map, radius + 1)) {
      const cell = cellAt(missile, map);
      const field = bfsDistanceField(cellAt(target, map), this.map);
      let next = cell;
      for (const neighbor of neighbors(cell.col, cell.row, map)) {
        if (field[neighbor.row * map.cols + neighbor.col] < field[next.row * map.cols + next.col]) next = neighbor;
      }
      point = cellCenter(next.col, next.row, map);
    }
    const turn = clamp(angleDiff(missile.angle, bearing(missile, point)), -turnRate * STEP, turnRate * STEP);
    const angle = missile.angle + turn * 0.625;
    missile.angle += turn;
    const dir = { x: Math.cos(angle), y: Math.sin(angle) };
    const hit = sweepWall(missile, dir, speed * STEP, radius, this.local[index]);
    missile.x = hit.point.x;
    missile.y = hit.point.y;
    if (hit.hit) {
      const dot = 2 * (dir.x * hit.normal.x + dir.y * hit.normal.y);
      dir.x -= hit.normal.x * dot;
      dir.y -= hit.normal.y * dot;
      missile.angle = Math.atan2(dir.y, dir.x);
      missile.x += hit.normal.x * 0.08 + dir.x * (speed * STEP - hit.dist);
      missile.y += hit.normal.y * 0.08 + dir.y * (speed * STEP - hit.dist);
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

function projectBullet(ctx: BotContext, arena: Arena, bullet: BulletObservation, frames: Frame[], immune: number, start = 0): void {
  const { self } = ctx;
  const own = bullet.ownerId === self.id;
  if (bullet.capturedBy || distSq(self, bullet) > ((bullet.speed + 108) * SAMPLES * STEP + 38) ** 2) return;
  const grace = own ? (bullet.kind === 'homing' ? WEAPONS.homing.selfHitGrace :
    bullet.kind === 'shard' ? 0 : CONTEST_PROFILE.selfHitGrace) - bullet.age : 0;
  const safe = Math.max(immune, grace, self.magnetRemaining);
  const target = bullet.kind === 'homing' && ctx.enemies.find(enemy => enemy.id === bullet.targetId);
  if (target) {
    const missile = { x: bullet.x, y: bullet.y, angle: bullet.angle };
    const ahead = lead(target, 0.28, arena);
    for (let index = start; index < SAMPLES && index * STEP < bullet.remaining; index++) {
      const time = (index + 1) * STEP;
      arena.chase(missile, time < 0.14 ? target : ahead);
      if (time >= safe && distSq(missile, self) < (time * CONTEST_PROFILE.speed + 52) ** 2) {
        frames[index].threats.push({ x: missile.x, y: missile.y, radius: bullet.radius + Math.min(9, time * 9), weight: own ? 1.25 : 1 });
      }
    }
    return;
  }
  const point = { x: bullet.x, y: bullet.y };
  const dir = { x: Math.cos(bullet.angle), y: Math.sin(bullet.angle) };
  const homing = bullet.kind === 'homing' && bullet.targetId === self.id;
  let straight = 0;
  let normal: Point | null = null;
  for (let index = start; index < SAMPLES; index++) {
    const time = (index + 1) * STEP;
    if (time > bullet.remaining + STEP) break;
    if (homing) {
      const angle = Math.atan2(dir.y, dir.x);
      const delta = clamp(angleDiff(angle, bearing(point, self)), -STEP * 6.2, STEP * 6.2);
      dir.x = Math.cos(angle + delta);
      dir.y = Math.sin(angle + delta);
      straight = 0;
    }
    let advance = bullet.speed * STEP;
    for (let bounce = 0; advance > 0.0001 && bounce < 5; bounce++) {
      if (straight <= 0.0001) {
        const hit = sweepWall(point, dir, Math.min(230, (SAMPLES - index) * advance + 1), bullet.radius, arena.view(point));
        straight = hit.dist;
        normal = hit.hit ? hit.normal : null;
      }
      const travel = Math.min(straight, advance);
      point.x += travel * dir.x;
      point.y += travel * dir.y;
      advance -= travel;
      straight -= travel;
      if (straight <= 0.0001 && normal) {
        const dot = 2 * (dir.x * normal.x + dir.y * normal.y);
        dir.x -= dot * normal.x;
        dir.y -= dot * normal.y;
        point.x += normal.x * 0.08;
        point.y += normal.y * 0.08;
      }
    }
    if (time < safe || distSq(point, self) > (108 * time + 52) ** 2) continue;
    frames[index].threats.push({ x: point.x, y: point.y, radius: bullet.radius + (homing ? Math.min(15, time * 25) : 0), weight: own ? 1.25 : 1 });
    if (bullet.kind === 'frag' && (!own || bullet.remaining - time < 0.2)) {
      frames[index].threats.push({ x: point.x, y: point.y, radius: 40, weight: 0.03 });
    }
  }
}

function orbit(ctx: BotContext, arena: Arena, bullet: BulletObservation, frames: Frame[], immune: number): void {
  const holder = ctx.enemies.find(enemy => enemy.id === bullet.capturedBy);
  if (!holder || distSq(ctx.self, holder) > 300 ** 2) return;
  const start = Math.floor(holder.magnetRemaining / STEP);
  const point = { x: bullet.x, y: bullet.y };
  let angle = bearing(holder, point);
  let spin = Math.sin(bullet.angle - angle) >= 0 ? 1 : -1;
  let radius = distance(holder, point);
  for (let index = 0; index < Math.min(start, SAMPLES); index++) {
    const time = (index + 1) * STEP;
    const center = { x: holder.x + holder.vx * Math.min(time, 0.35), y: holder.y + holder.vy * Math.min(time, 0.35) };
    angle += spin * WEAPONS.magnet.orbitAngularSpeed * STEP;
    radius += (WEAPONS.magnet.orbitRadius - radius) * 0.24;
    const dx = center.x + Math.cos(angle) * radius - point.x;
    const dy = center.y + Math.sin(angle) * radius - point.y;
    const length = Math.max(0.001, Math.hypot(dx, dy));
    const hit = sweepWall(point, { x: dx / length, y: dy / length }, length, bullet.radius, arena.view(point));
    point.x = hit.point.x + hit.normal.x * 0.2;
    point.y = hit.point.y + hit.normal.y * 0.2;
    if (hit.hit) {
      angle = bearing(center, point);
      spin = -spin;
    }
    if (time >= immune) frames[index].threats.push({ ...point, radius: bullet.radius, weight: time < 0.28 ? 1 : 0.012 });
  }
  if (start < SAMPLES) projectBullet(ctx, arena, { ...bullet, ...point, capturedBy: null,
    angle: angle + spin * Math.PI / 2 }, frames, immune, start);
}

function anticipate(ctx: BotContext, arena: Arena, frames: Frame[]): void {
  const { self } = ctx;
  const immune = Math.max(self.shieldInvuln, self.magnetRemaining, self.divineShieldRemaining);
  if (immune > 0.8 || self.camoRemaining > 0.2) return;
  for (const enemy of ctx.enemies) {
    if (enemy.chargingWeapon || enemy.fireCooldown > 0.18 || enemy.heldWeapon === 'mine' ||
        (!enemy.ammo && !enemy.heldWeapon && !ctx.unlimitedAmmo) || distSq(self, enemy) > 193 ** 2) continue;
    const range = distance(enemy, self);
    const target = lead(self, Math.min(0.36, (range - 28) / 140), arena);
    const ahead = bearing(enemy, target);
    const turn = angleDiff(enemy.angle, ahead);
    const angle = enemy.angle + clamp(turn, -enemy.fireCooldown * TURN, enemy.fireCooldown * TURN);
    const tracking = Math.abs(angleDiff(angle, ahead)) * range < 21;
    if (!tracking || (distSq(target, self) < 100 && range > 115)) continue;
    const muzzle = { x: enemy.x + enemy.vx * enemy.fireCooldown, y: enemy.y + enemy.vy * enemy.fireCooldown };
    const dir = { x: Math.cos(angle), y: Math.sin(angle) };
    const wall = sweepWall(muzzle, dir, range + 55, SHELL_RADIUS, arena.view(enemy));
    if (wall.dist < range - 34) continue;
    const weight = (distSq(target, self) > 150 ? 0.0014 : 0.00065) * (self.hasShield ? 0.4 : 1);
    for (let index = 0; index < 32; index++) {
      const time = STEP * (index + 1);
      if (time < enemy.fireCooldown || time < immune) continue;
      const travel = MUZZLE_OFFSET + (time - enemy.fireCooldown) * CONTEST_PROFILE.shellSpeed;
      if (travel > wall.dist) break;
      if (Math.abs(range - travel) > time * CONTEST_PROFILE.speed + 35) continue;
      frames[index].threats.push({ x: muzzle.x + dir.x * travel, y: muzzle.y + dir.y * travel,
        radius: SHELL_RADIUS + 1, weight });
    }
  }
}

function forecast(ctx: BotContext, arena: Arena, released: Map<number, number>): Forecast {
  const { self } = ctx;
  const immune = Math.max(self.shieldInvuln, self.divineShieldRemaining);
  const frames: Frame[] = Array.from({ length: SAMPLES }, () => ({ threats: [], beams: [] }));
  let locked: BulletObservation | undefined;
  for (const bullet of ctx.bullets) {
    if (bullet.kind === 'homing' && bullet.targetId === self.id && !bullet.capturedBy &&
        distSq(self, bullet) < (locked ? distSq(self, locked) : 230 ** 2)) locked = bullet;
  }
  for (const bullet of ctx.bullets) {
    if (bullet === locked) continue;
    if (bullet.capturedBy === self.id) released.set(bullet.id, ctx.time + ctx.dt + WEAPONS.magnet.releaseImmunity);
    else if (bullet.capturedBy) {
      released.delete(bullet.id);
      orbit(ctx, arena, bullet, frames, immune);
    }
    projectBullet(ctx, arena, bullet, frames, Math.max(immune, (released.get(bullet.id) ?? 0) - ctx.time));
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
        frames[index].beams.push({ from, to, radius: beam.radius });
      }
    }
  }
  anticipate(ctx, arena, frames);
  return { frames, seeker: locked && { x: locked.x, y: locked.y, angle: locked.angle,
    safe: immune, magnet: self.magnetRemaining, remaining: locked.remaining } };
}

function risk(frame: Frame, pose: Pose, cosine: number, sine: number): number {
  let cost = 0;
  for (const threat of frame.threats) {
    const dx = threat.x - pose.x;
    const dy = threat.y - pose.y;
    if (Math.abs(dx) > 36 + threat.radius || Math.abs(dy) > 36 + threat.radius) continue;
    const gap = Math.max(Math.abs(dx * cosine + dy * sine) - TANK_HALF_LENGTH,
      Math.abs(dy * cosine - dx * sine) - TANK_HALF_WIDTH) - threat.radius;
    if (gap < 0.6) cost += (10000 - gap * 30) * threat.weight;
    else if (gap < 4) cost += (4.5 - gap) ** 2 * 6 * threat.weight;
    else if (gap < 15) cost += (15 - gap) ** 2 * 0.018 * threat.weight;
  }
  for (const beam of frame.beams) {
    const dx = beam.to.x - beam.from.x;
    const dy = beam.to.y - beam.from.y;
    const length = Math.sqrt(dx * dx + dy * dy);
    if (length < 0.001) continue;
    const width = ((TANK_HALF_LENGTH + beam.radius) * Math.abs(dy * cosine - dx * sine) +
      (TANK_HALF_WIDTH + beam.radius) * Math.abs(dx * cosine + dy * sine)) / length;
    const gap = Math.sqrt(closestPointOnSegment(pose.x, pose.y, beam.from.x, beam.from.y, beam.to.x, beam.to.y).distSq) - width;
    if (gap < 1) cost += 11000 - gap * 50;
    else if (gap < 7) cost += (7 - gap) ** 2;
  }
  return cost;
}

function lead(enemy: Tank, time: number, arena: Arena, motion?: Motion): Point {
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

function shotValue(ctx: BotContext, from: TankPose, angle: number, target: Tank, prediction: Point, radius: number): number {
  const beam = ctx.self.heldWeapon === 'laser';
  const ray = traceBounces(from, angle, beam ? WEAPONS.laser.maxBounces : 5, beam ? WEAPONS.laser.maxRange : REACH, radius, ctx.map);
  let best = 0;
  let traveled = 0;
  for (const segment of ray.segments) {
    const { dir, dist, bounceIndex } = segment;
    if (!beam && !bounceIndex && dist < MUZZLE_OFFSET + 1) return -1;
    if (bounceIndex > 0 && (beam || traveled < 280)) {
      const near = closestPointOnSegment(from.x, from.y, segment.from.x, segment.from.y, segment.to.x, segment.to.y);
      if (beam ? sweepTank(segment.from, dir, dist, radius, from).hit : near.distSq < (traveled < 110 ? 32 : 24) ** 2) return -1;
    }
    for (const point of [prediction, target]) {
      const dx = point.x - segment.from.x;
      const dy = point.y - segment.from.y;
      const along = clamp(dx * dir.x + dy * dir.y, 0, dist);
      const miss = Math.hypot(dx - along * dir.x, dy - along * dir.y);
      if (miss > 25) continue;
      const length = traveled + along;
      const flight = beam ? WEAPONS.laser.chargeTime : (length - MUZZLE_OFFSET) / CONTEST_PROFILE.shellSpeed;
      if (target.divineShieldRemaining > flight || (!beam && target.magnetRemaining > Math.max(0, flight - 0.45))) continue;
      const score = 106 - 1.95 * miss - 0.115 * length - 6 * bounceIndex - (point === target ? 9 : 0);
      best = Math.max(best, score);
    }
    traveled += dist;
  }
  return best;
}

function aim(ctx: BotContext, target: Tank, arena: Arena, visible: boolean, range: number, motion?: Motion): number | undefined {
  const { self, map } = ctx;
  const laser = self.heldWeapon === 'laser';
  const rail = self.heldWeapon === 'railgun';
  const beam = rail || laser;
  const speed = self.heldWeapon === 'frag' ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;
  const flight = laser ? WEAPONS.laser.chargeTime : rail ? WEAPONS.railgun.chargeTime : Math.max(0, (range - MUZZLE_OFFSET - 14) / speed);
  const steady = motion && motion.steady > 18 && visible && !beam && self.shots % 3 !== 0;
  let prediction = lead(target, beam ? flight : Math.min(flight, steady ? 0.45 : 0.14 + (self.shots % 3) * 0.1), arena, motion);
  if (steady) prediction = lead(target, (distance(self, prediction) - MUZZLE_OFFSET - 12) / speed, arena, motion);
  if (rail) return bearing(self, prediction);
  if (range > (beam ? 700 : REACH) || target.divineShieldRemaining > flight + 0.3 ||
      (!beam && target.magnetRemaining > flight)) return;
  const radius = laser ? WEAPONS.laser.radius : self.heldWeapon === 'frag' ? WEAPONS.frag.radius : SHELL_RADIUS;
  let best = 0;
  let angle: number | undefined;
  const consider = (candidate: number, bonus = 0) => {
    const score = shotValue(ctx, self, candidate, target, prediction, radius);
    if (score <= 0) return;
    const value = score + bonus - Math.abs(angleDiff(self.angle, candidate)) * (visible ? 12 : 16);
    if (value > best) {
      best = value;
      angle = candidate;
    }
  };
  const direct = bearing(self, prediction);
  const spread = (self.shots % 3 - 1) * Math.min(0.13, 14 / range) * (steady || range < 85 ? 0.25 : 1);
  consider(direct + (beam ? 0 : spread), beam ? 5 : 22);
  consider(direct);
  consider(bearing(self, target));
  const targetAngle = bearing(self, target);
  if (best < 80 && range < 405) {
    const buffer = radius + map.wallRadius;
    for (const wall of map.walls) {
      if (wall.x1 > Math.max(self.x, target.x) + 130 || wall.x2 < Math.min(self.x, target.x) - 130 ||
          wall.y1 > Math.max(self.y, target.y) + 130 || wall.y2 < Math.min(self.y, target.y) - 130) continue;
      const near = wall.horizontal ? self.y - wall.y1 : self.x - wall.x1;
      const far = wall.horizontal ? prediction.y - wall.y1 : prediction.x - wall.x1;
      if (near * far <= 0 || Math.abs(near) + Math.abs(far) > 385) continue;
      const reflected = 2 * (Math.sign(near) * buffer - far);
      const dx = prediction.x - self.x + (wall.horizontal ? 0 : reflected);
      const dy = prediction.y - self.y + (wall.horizontal ? reflected : 0);
      const frac = (Math.sign(near) * buffer - near) / (wall.horizontal ? dy : dx);
      const hitX = self.x + frac * dx;
      const hitY = self.y + frac * dy;
      if (wall.horizontal ? hitX < wall.x1 || hitX > wall.x2 : hitY < wall.y1 || hitY > wall.y2) continue;
      consider(Math.atan2(dy, dx), self.shots % 3 === 2 ? 22 : 0);
    }
  }
  if (best < 35 && range < 285) {
    for (let index = -8; index <= 8; index++) consider(targetAngle + index * 0.105);
  }
  return best > (visible || beam ? 20 : 31) ? angle : undefined;
}

function destination(ctx: BotContext, arena: Arena, movement: Map<string, Motion>): Objective {
  const { self, enemies, map, pickups } = ctx;
  if (!enemies.length) return { goal: self, range: Infinity, visible: false, drive: 0, heading: self.angle, aiming: false };
  const field = bfsDistanceField(cellAt(self, map), map);
  const steps = (point: Point) => field[Math.floor(point.y / map.cell) * map.cols + Math.floor(point.x / map.cell)];
  let target = enemies[0];
  let visible = false;
  let best = Infinity;
  let range = Infinity;
  for (const enemy of enemies) {
    const dist = distance(self, enemy);
    const sight = dist < 510 && clear(self, enemy, map);
    const opening = sight && (enemy.chargingWeapon || (!enemy.ammo && !enemy.heldWeapon && !ctx.unlimitedAmmo));
    const cost = dist * 0.6 + steps(enemy) * 26 + (sight ? -135 : 0) - (opening ? 75 : 0) +
      Math.abs(angleDiff(self.angle, bearing(self, enemy))) * 34 + (enemy.hasShield ? 35 : 0) +
      Math.min(2, Math.max(enemy.divineShieldRemaining, enemy.magnetRemaining)) * 90;
    if (cost < best) {
      target = enemy;
      best = cost;
      visible = sight;
      range = dist;
    }
  }
  let goal: Point = target;
  if (!visible || range > 285) {
    let utility = 0;
    for (const pickup of pickups) {
      const value = pickup.type === 'shield' || pickup.type === 'magnet' || pickup.type === 'railgun' ? 9 :
        pickup.type === 'homing' || pickup.type === 'divineShield' || pickup.type === 'camouflage' ? 7 :
        pickup.type === 'rapid' ? 4 : pickup.type === 'mine' ? -4 : 2;
      const cost = steps(pickup);
      const gain = Math.min(value, pickup.remaining * 1.25) - cost + Math.min(2, steps(target) * 0.3);
      if (gain > utility) {
        utility = gain;
        goal = pickup;
      }
    }
  }
  const waypoint = route(self, goal, map);
  const heading = bearing(self, waypoint);
  const canAim = self.heldWeapon !== 'mine' && (self.heldWeapon || self.ammo || ctx.unlimitedAmmo) && self.fireCooldown < 0.38;
  const facing = canAim ? aim(ctx, target, arena, visible, range, movement.get(target.id)) : undefined;
  const safe = Math.max(self.magnetRemaining, self.divineShieldRemaining, self.camoRemaining) > 0.75 || self.hasShield;
  if (facing !== undefined) {
    const exposed = visible && range < 180 && Math.abs(angleDiff(target.angle, bearing(target, self))) > 1.85;
    const keep = safe ? 65 : exposed || target.chargingWeapon ? 95 : target.ammo > 0 ? 205 : 135;
    const drive = range < keep - 10 || target.magnetRemaining > 0.35 ? -1 :
      range > keep + 75 && Math.abs(angleDiff(self.angle, facing)) < 0.55 ? 0.7 : 0;
    return { goal: waypoint, target, visible, range, aiming: true, heading: facing, drive };
  }
  if (visible && !safe && range < 165 && self.heldWeapon !== 'mine') {
    const back = bearing(self, target);
    const facingAway = Math.abs(angleDiff(self.angle, back)) > 1.7;
    return { goal: self, target, visible, range, aiming: false, heading: facingAway ? back + Math.PI : back, drive: facingAway ? 1 : -1 };
  }
  const diff = Math.abs(angleDiff(self.angle, heading));
  return { goal: waypoint, target, visible, range, aiming: false, heading, drive: diff < 0.95 ? 1 : diff < 1.4 ? 0.35 : 0 };
}

function simulate(path: Path, start: number, frames: Frame[], arena: Arena, limit: number): void {
  if (path.parent?.seeker) path.seeker = { ...path.parent.seeker };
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
    let cost = risk(frames[index], path, cosine, sine);
    if (path.seeker && index * STEP < path.seeker.remaining) {
      const missile = path.seeker;
      arena.chase(missile, path);
      if ((index + 1) * STEP < missile.magnet && distSq(missile, path) < WEAPONS.magnet.radius ** 2 &&
          clear(path, missile, arena.view(path), WEAPONS.homing.radius)) path.seeker = undefined;
      if (path.seeker && (index + 1) * STEP >= missile.safe) {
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

function dodge(ctx: BotContext, arena: Arena, forecast: Forecast, objective: Objective, previous?: Plan, refine = false): Plan {
  const { self, tick } = ctx;
  const { frames, seeker } = forecast;
  const nominal: Plan = { heading: objective.heading, drive: objective.drive, until: tick + SAMPLES * STEP_TICKS };
  if (!seeker && !frames.some(frame => frame.threats.length || frame.beams.length)) return nominal;
  const root: Path = { x: self.x, y: self.y, angle: self.angle, drive: 0, heading: self.angle, cost: 0, end: 0, seeker };
  const intended = { ...root, drive: nominal.drive, heading: nominal.heading, end: SAMPLES, parent: root };
  simulate(intended, 0, frames, arena, Infinity);
  if (intended.cost < 2) return nominal;

  while (previous && previous.until <= tick) previous = previous.next;
  let best = nominal;
  let lowest = intended.cost;
  if (previous) {
    const saved = { ...root, cost: 1, seeker: seeker && { ...seeker } };
    let segment: Plan | undefined = previous;
    while (segment && saved.cost < lowest && saved.cost < 100000) {
      const start = saved.end;
      saved.end = segment.next ? Math.ceil((segment.until - tick) / STEP_TICKS) : SAMPLES;
      saved.drive = segment.drive;
      saved.heading = segment.heading;
      simulate(saved, start, frames, arena, lowest);
      segment = segment.next;
    }
    if (saved.cost < lowest) {
      lowest = saved.cost;
      best = previous;
    }
  }

  let frontier = [root];
  const crowded = ctx.enemies.length > 1 || ctx.bullets.length > 14;
  const breadth = seeker ? (refine ? 12 : 8) : refine ? 34 : crowded ? 14 : 9;
  let winner: Path | undefined;
  const stages = refine ? [3, 7, 12, 18, 25, 33, 41, 50, SAMPLES] : [6, 14, 24, 36, 48, SAMPLES];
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
    for (const path of candidates) {
      const duplicate = frontier.some(other => distSq(other, path) < (refine ? Math.min(48, end * 2) : end <= 6 ? 24 : 90) &&
        Math.abs(angleDiff(other.angle, path.angle)) < (refine ? 0.26 : 0.38));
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
  if (lowest >= 100000 && !refine) return dodge(ctx, arena, forecast, objective, plan, true);
  return plan;
}

export class Gpt63AstraContestant extends AbstractPlayer {
  private arena?: Arena;
  private objective?: Objective;
  private control?: Plan;
  private released = new Map<number, number>();
  private movement = new Map<string, Motion>();
  private nextPlan = 0;
  private nextGoal = 0;
  private lastBullet = 0;
  private lastBeam = 0;

  constructor() {
    super(GPT63ASTRA_META);
  }

  override onRoundStart(_roundIndex: number, _seed: number): void {
    this.arena = undefined;
    this.objective = undefined;
    this.control = undefined;
    this.released.clear();
    this.movement.clear();
    this.nextPlan = 0;
    this.nextGoal = 0;
    this.lastBullet = 0;
    this.lastBeam = 0;
  }

  private shoot(ctx: BotContext, arena: Arena, objective: Objective, pose: TankPose): boolean {
    const { self, bullets, map } = ctx;
    const { target, range } = objective;
    if (!target || !ctx.enemies.length) return false;
    const frag = bullets.find(bullet => bullet.kind === 'frag' && !bullet.capturedBy && bullet.ownerId === self.id);
    if (frag) return frag.age >= WEAPONS.frag.manualDetonateMinAge && distance(frag, self) > 92 &&
        (ctx.enemies.some(enemy => distSq(frag, enemy) < 53 ** 2) || frag.remaining < 0.42);
    if (self.fireCooldown > ctx.dt || (!self.heldWeapon && !self.ammo && !ctx.unlimitedAmmo)) return false;
    if (self.magnetRemaining > 0 && range > 62 && self.heldWeapon !== 'laser' && self.heldWeapon !== 'railgun') return false;
    if (self.heldWeapon === 'mine') return self.vx * Math.cos(self.angle) + self.vy * Math.sin(self.angle) > 80 &&
      clear(pose, { x: pose.x + 48 * Math.cos(pose.angle), y: pose.y + 48 * Math.sin(pose.angle) }, map, 15);
    if (self.heldWeapon === 'homing') {
      return (range < 570 || objective.visible) && Math.abs(angleDiff(pose.angle, bearing(pose, objective.goal))) < 0.77 &&
        clear(pose, { x: pose.x + 60 * Math.cos(pose.angle), y: pose.y + 60 * Math.sin(pose.angle) }, map, 4);
    }
    if (!objective.aiming || Math.abs(angleDiff(pose.angle, objective.heading)) > Math.min(0.17, 9 / range)) return false;
    const rail = self.heldWeapon === 'railgun';
    const laser = self.heldWeapon === 'laser';
    if (rail || laser) {
      if (bullets.some(bullet => distSq(bullet, self) < 112 ** 2 && bullet.capturedBy !== self.id)) return false;
      if (rail) return true;
    }
    if (self.camoRemaining > 0.6 && range > 125 && !laser) return false;
    if (self.ammo < 3 && range > 270 && !self.heldWeapon && !ctx.unlimitedAmmo) return false;
    const prediction = lead(target, laser ? WEAPONS.laser.chargeTime : Math.min(0.23, (range - 28) / 140), arena, this.movement.get(target.id));
    const radius = laser ? WEAPONS.laser.radius : self.heldWeapon === 'frag' ? WEAPONS.frag.radius : SHELL_RADIUS;
    const scatter = !self.heldWeapon && self.activeBuff === 'triple' ? WEAPONS.triple.scatter : [0];
    let value = 0;
    for (const offset of scatter) {
      const score = shotValue(ctx, pose, pose.angle + offset, target, prediction, radius);
      if (score < 0) return false;
      value = Math.max(value, score);
    }
    return value > 20;
  }

  override decide(ctx: BotContext): Decision {
    const { self, tick, map, bullets, chargingBeams } = ctx;
    if (!self.alive || self.chargingWeapon) return { throttle: 0, turn: 0, fire: false };
    const arena = this.arena ??= new Arena(map);
    for (const enemy of ctx.enemies) {
      const motion = this.movement.get(enemy.id);
      if (!motion) {
        this.movement.set(enemy.id, { vx: enemy.vx, vy: enemy.vy, turn: enemy.omega, steady: 0 });
        continue;
      }
      motion.steady = (enemy.vx - motion.vx) ** 2 + (enemy.vy - motion.vy) ** 2 < 14 ** 2 &&
        enemy.vx ** 2 + enemy.vy ** 2 > 45 ** 2 ? motion.steady + 1 : 0;
      motion.vx += (enemy.vx - motion.vx) * 0.14;
      motion.vy += (enemy.vy - motion.vy) * 0.14;
      motion.turn += (enemy.omega - motion.turn) * 0.14;
    }
    const bulletId = bullets[bullets.length - 1]?.id ?? 0;
    const beamId = chargingBeams[chargingBeams.length - 1]?.id ?? 0;
    if (!this.objective || tick >= this.nextGoal || (this.objective.target && !ctx.enemies.some(enemy => enemy.id === this.objective?.target?.id))) {
      this.objective = destination(ctx, arena, this.movement);
      this.nextGoal = tick + (this.objective.range < 200 ? 4 : 8);
      this.nextPlan = tick;
    }
    const objective = this.objective;
    if (!this.control || tick >= this.nextPlan || beamId !== this.lastBeam || bulletId > this.lastBullet) {
      const hazards = bullets.length || ctx.mines.length || chargingBeams.length || (objective.visible && objective.range < 193);
      this.control = hazards ? dodge(ctx, arena, forecast(ctx, arena, this.released), objective, this.control) :
        { drive: objective.drive, heading: objective.heading, until: tick + 4 };
      this.lastBullet = bulletId;
      this.lastBeam = beamId;
      this.nextPlan = tick + 4;
    }
    const { drive, heading } = this.control;
    const turn = clamp(angleDiff(self.angle, heading) / (TURN * ctx.dt), -1, 1);
    let fire = false;
    if (self.fireCooldown <= ctx.dt || bullets.some(bullet => bullet.kind === 'frag' && bullet.ownerId === self.id)) {
      fire = this.shoot(ctx, arena, objective, nextPose(self, drive, turn, arena.view(self)));
      if (fire) this.nextGoal = tick + 1;
    }
    return { throttle: drive, turn, fire };
  }
}
