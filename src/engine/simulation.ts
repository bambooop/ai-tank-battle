import {
  ALL_WEAPON_TYPES,
  CONTEST_PROFILE,
  MUZZLE_OFFSET,
  SHELL_RADIUS,
  TANK_HALF_WIDTH,
  WEAPONS,
} from './rules.ts';
import {
  muzzlePosition,
  pointInTank,
  sweepTank,
  sweepWall,
  tankWallContact,
  traceBounces,
} from './geometry.ts';
import { generateMaze, pickSpawnPoints } from './maze.ts';
import { SeededRng, angleDiff, bearing, clamp, distance, wrapAngle } from './math.ts';
import { bfsDistanceField, cellAt, cellCenter, neighbors } from './queries.ts';
import type {
  BotContext,
  BotDebugInfo,
  BulletKind,
  BulletObservation,
  DeadMarker,
  HeldWeaponType,
  LaserBeamEffect,
  MineObservation,
  PickupObservation,
  Point,
  ReadonlyGameMap,
  RoundEvent,
  RoundOutcome,
  Tank,
  TimedBuffType,
  WeaponType,
} from './types.ts';
import { AbstractPlayer, SafeBotRunner } from '../sdk/abstract-player.ts';

interface MutableTank {
  id: string;
  name: string;
  shortName: string;
  color: string;
  isBoss?: boolean;
  isHuman?: boolean;
  team?: string;
  x: number;
  y: number;
  angle: number;
  vx: number;
  vy: number;
  omega: number;
  alive: boolean;
  ammo: number;
  ammoProgress: number;
  fireCooldown: number;
  hasShield: boolean;
  activeBuff: TimedBuffType | null;
  buffRemaining: number;
  heldWeapon: HeldWeaponType | null;
  heldCharges: number;
  shieldInvuln: number;
  kills: number;
  deaths: number;
  shots: number;
}

interface MutableBullet {
  id: number;
  ownerId: string;
  kind: BulletKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  radius: number;
  speed: number;
  age: number;
  life: number;
  bounces: number;
  selfHitGrace: number;
  targetId: string | null;
  trail: Point[];
}

interface MutableMine {
  id: number;
  ownerId: string;
  x: number;
  y: number;
  armed: boolean;
  armRemaining: number;
  triggerRadius: number;
  blastRadius: number;
  age: number;
  life: number;
}

interface MutablePickup {
  id: number;
  type: WeaponType;
  x: number;
  y: number;
  age: number;
  life: number;
}

interface MutableLaser {
  id: number;
  ownerId: string;
  color: string;
  points: Point[];
  age: number;
  duration: number;
}

export interface SimulationOptions {
  readonly seed: number;
  readonly roundIndex: number;
  readonly players: readonly AbstractPlayer[];
  readonly maxDurationSec?: number;
  /** Optional tankId -> teamId map. Teammates are excluded from ctx.enemies and round ends when <= 1 team remains. */
  readonly teams?: Readonly<Record<string, string>>;
  /** Whether bullets/lasers/mines can hit teammates (excluding self). Defaults to true. */
  readonly friendlyFire?: boolean;
}

export class TankSimulation {
  readonly seed: number;
  readonly roundIndex: number;
  readonly map: ReadonlyGameMap;
  readonly dt: number = CONTEST_PROFILE.dt;
  readonly maxDurationSec: number;

  public tick = 0;
  public time = 0;

  private rng: SeededRng;
  private teams?: Readonly<Record<string, string>>;
  private friendlyFire: boolean;
  private runners: Map<string, SafeBotRunner> = new Map();
  private tanks: MutableTank[] = [];
  private bullets: MutableBullet[] = [];
  private mines: MutableMine[] = [];
  private pickups: MutablePickup[] = [];
  private lasers: MutableLaser[] = [];
  private deadMarkers: DeadMarker[] = [];
  private debugByTank: Map<string, BotDebugInfo | undefined> = new Map();

  private nextEntityId = 1;
  private nextPickupAt: number = CONTEST_PROFILE.pickup.firstSpawnAt;
  private endGraceTimer: number | null = null;
  private outcome: RoundOutcome = {
    finished: false,
    winnerId: null,
    isDraw: false,
    duration: 0,
  };

  constructor(options: SimulationOptions) {
    this.seed = options.seed;
    this.roundIndex = options.roundIndex;
    this.maxDurationSec = options.maxDurationSec ?? 180;
    this.teams = options.teams;
    this.friendlyFire = options.friendlyFire ?? true;
    this.rng = new SeededRng(options.seed ^ ((options.roundIndex + 1) * 0x9e3779b1));
    this.map = generateMaze(this.rng.int(1, 0x7fffffff));

    const spawns = pickSpawnPoints(this.map, options.players.length, this.rng);

    for (let i = 0; i < options.players.length; i++) {
      const player = options.players[i];
      const spawn = spawns[i];
      const runner = new SafeBotRunner(player);
      runner.reset(options.roundIndex, options.seed);
      this.runners.set(player.meta.id, runner);

      this.tanks.push({
        id: player.meta.id,
        name: player.meta.name,
        shortName: player.meta.shortName,
        color: player.meta.color,
        isBoss: player.meta.isBoss,
        isHuman: player.meta.isHuman,
        team: this.teams?.[player.meta.id],
        x: spawn.x,
        y: spawn.y,
        angle: spawn.angle,
        vx: 0,
        vy: 0,
        omega: 0,
        alive: true,
        ammo: CONTEST_PROFILE.maxAmmo,
        ammoProgress: 0,
        fireCooldown: 0.35, // Brief spawn guard so round opens cleanly
        hasShield: false,
        activeBuff: null,
        buffRemaining: 0,
        heldWeapon: null,
        heldCharges: 0,
        shieldInvuln: 0,
        kills: 0,
        deaths: 0,
        shots: 0,
      });
    }
  }

  get unlimitedAmmo(): boolean {
    return this.time >= CONTEST_PROFILE.unlimitedAt;
  }

  getOutcome(): RoundOutcome {
    return this.outcome;
  }

  getTanks(): readonly Tank[] {
    return this.tanks;
  }

  getBullets(): readonly BulletObservation[] {
    return this.bullets.map((b) => ({
      id: b.id,
      ownerId: b.ownerId,
      kind: b.kind,
      x: b.x,
      y: b.y,
      vx: b.vx,
      vy: b.vy,
      angle: b.angle,
      radius: b.radius,
      speed: b.speed,
      age: b.age,
      life: b.life,
      remaining: Math.max(0, b.life - b.age),
      bounces: b.bounces,
      targetId: b.targetId,
    }));
  }

  getBulletTrails(): ReadonlyMap<number, readonly Point[]> {
    const out = new Map<number, readonly Point[]>();
    for (const b of this.bullets) {
      if (b.trail.length > 1) out.set(b.id, b.trail);
    }
    return out;
  }

  getMines(): readonly MineObservation[] {
    return this.mines;
  }

  getPickups(): readonly PickupObservation[] {
    return this.pickups.map((p) => ({
      id: p.id,
      type: p.type,
      x: p.x,
      y: p.y,
      age: p.age,
      life: p.life,
      remaining: Math.max(0, p.life - p.age),
    }));
  }

  getLasers(): readonly LaserBeamEffect[] {
    return this.lasers;
  }

  getDeadMarkers(): readonly DeadMarker[] {
    return this.deadMarkers;
  }

  getDebugMap(): ReadonlyMap<string, BotDebugInfo | undefined> {
    return this.debugByTank;
  }

  getRunnerStats(tankId: string): { avgMs: number; errors: number } {
    const r = this.runners.get(tankId);
    if (!r || r.thinkCalls === 0) return { avgMs: 0, errors: r?.errorCount ?? 0 };
    return { avgMs: r.totalThinkMs / r.thinkCalls, errors: r.errorCount };
  }

  private isTeammate(aId: string, bId: string): boolean {
    if (aId === bId || !this.teams) return false;
    const ta = this.teams[aId];
    return ta !== undefined && ta === this.teams[bId];
  }

  private getAliveTeams(): Set<string> {
    const alive = new Set<string>();
    for (const t of this.tanks) {
      if (t.alive) alive.add(t.team ?? t.id);
    }
    return alive;
  }

  /** Advance simulation by one fixed 1/120s tick. Returns events generated this tick. */
  step(): RoundEvent[] {
    if (this.outcome.finished) return [];

    const events: RoundEvent[] = [];
    const dt = this.dt;
    this.tick++;
    this.time = this.tick * dt;

    // 1) Snapshot observations once per tick so all bots see the exact same simultaneous state
    const bulletObs = this.getBullets();
    const mineObs: MineObservation[] = this.mines.map((m) => ({ ...m }));
    const pickupObs = this.getPickups();
    const tankObs: Tank[] = this.tanks.map((t) => ({ ...t }));

    const commands = new Map<string, { throttle: number; turn: number; fire: boolean }>();

    for (let i = 0; i < this.tanks.length; i++) {
      const t = this.tanks[i];
      if (!t.alive) continue;
      const runner = this.runners.get(t.id);
      if (!runner) continue;

      if (runner.hasPendingPlan()) {
        const cmd = runner.consumePending();
        commands.set(t.id, cmd);
        this.debugByTank.set(t.id, cmd.debug);
        continue;
      }

      const ctx: BotContext = {
        tick: this.tick,
        time: this.time,
        dt,
        unlimitedAmmo: this.unlimitedAmmo,
        map: this.map,
        self: tankObs[i],
        tanks: tankObs,
        enemies: tankObs.filter(
          (other) => other.id !== t.id && other.alive && !this.isTeammate(t.id, other.id)
        ),
        bullets: bulletObs,
        mines: mineObs,
        pickups: pickupObs,
      };
      const cmd = runner.nextCommand(ctx);
      commands.set(t.id, cmd);
      this.debugByTank.set(t.id, cmd.debug);
    }

    // 2) Update tank cooldowns, buffs, ammo, movement, and wall contacts
    for (const t of this.tanks) {
      if (!t.alive) continue;

      if (t.fireCooldown > 0) t.fireCooldown = Math.max(0, t.fireCooldown - dt);
      if (t.shieldInvuln > 0) t.shieldInvuln = Math.max(0, t.shieldInvuln - dt);

      if (t.activeBuff) {
        t.buffRemaining -= dt;
        if (t.buffRemaining <= 0) {
          t.activeBuff = null;
          t.buffRemaining = 0;
        }
      }

      // Ammo recharge
      if (this.unlimitedAmmo) {
        t.ammo = CONTEST_PROFILE.maxAmmo;
        t.ammoProgress = 0;
      } else if (t.ammo < CONTEST_PROFILE.maxAmmo) {
        const rate =
          t.activeBuff === 'rapid' ? WEAPONS.rapid.reloadMultiplier : 1.0;
        t.ammoProgress += (dt * rate) / CONTEST_PROFILE.ammoReloadTime;
        while (t.ammoProgress >= 1 && t.ammo < CONTEST_PROFILE.maxAmmo) {
          t.ammoProgress -= 1;
          t.ammo++;
        }
        if (t.ammo >= CONTEST_PROFILE.maxAmmo) {
          t.ammoProgress = 0;
        }
      }

      const cmd = commands.get(t.id) ?? { throttle: 0, turn: 0, fire: false };
      const prevX = t.x;
      const prevY = t.y;

      // Rotate
      const omega = cmd.turn * CONTEST_PROFILE.turn;
      const nextAngle = wrapAngle(t.angle + omega * dt);
      t.angle = nextAngle;
      t.omega = omega;

      // Translate
      const maxSpd = cmd.throttle >= 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
      const moveDist = cmd.throttle * maxSpd * dt;
      t.x += Math.cos(t.angle) * moveDist;
      t.y += Math.sin(t.angle) * moveDist;

      // Wall resolution with smooth sliding
      const contact = tankWallContact({ x: t.x, y: t.y, angle: t.angle }, this.map);
      t.x = contact.x;
      t.y = contact.y;

      t.vx = (t.x - prevX) / dt;
      t.vy = (t.y - prevY) / dt;
    }

    // 3) Tank-to-tank elastic separation
    const minSep = TANK_HALF_WIDTH * 2 + 1.5;
    for (let i = 0; i < this.tanks.length; i++) {
      const a = this.tanks[i];
      if (!a.alive) continue;
      for (let j = i + 1; j < this.tanks.length; j++) {
        const b = this.tanks[j];
        if (!b.alive) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        if (d < minSep && d > 1e-5) {
          const push = (minSep - d) * 0.5;
          const nx = dx / d;
          const ny = dy / d;
          a.x -= nx * push;
          a.y -= ny * push;
          b.x += nx * push;
          b.y += ny * push;
          const ca = tankWallContact(a, this.map);
          a.x = ca.x;
          a.y = ca.y;
          const cb = tankWallContact(b, this.map);
          b.x = cb.x;
          b.y = cb.y;
        }
      }
    }

    // 4) Firing (handles held special weapons, rapid/triple buffs, and normal shells)
    for (const t of this.tanks) {
      if (!t.alive) continue;
      const cmd = commands.get(t.id);
      if (cmd?.fire && t.fireCooldown <= 0) {
        this.tryFire(t, events);
      }
    }

    // 5) Update pickups (spawning, collection, 16s expiry)
    this.updatePickups(dt, events);

    // 6) Update bullets (movement, ricochets, homing steering, frag detonation, tank hits)
    this.updateBullets(dt, events);

    // 7) Update mines (arming, proximity detonation, expiry)
    this.updateMines(dt, events);

    // 8) Update laser beam fade effects
    for (let i = this.lasers.length - 1; i >= 0; i--) {
      this.lasers[i].age += dt;
      if (this.lasers[i].age >= this.lasers[i].duration) {
        this.lasers.splice(i, 1);
      }
    }

    // 9) Check round completion (2.0s post-kill grace period for mutual-kill Draw)
    const aliveTanks = this.tanks.filter((t) => t.alive);
    const roundDecided = this.teams ? this.getAliveTeams().size <= 1 : aliveTanks.length <= 1;
    if (roundDecided) {
      if (this.endGraceTimer === null) {
        // If everyone is already dead simultaneously, shorten grace slightly for snappy draw
        this.endGraceTimer = aliveTanks.length === 0 ? 0.6 : CONTEST_PROFILE.roundEndGrace;
      } else {
        this.endGraceTimer -= dt;
        if (this.endGraceTimer <= 0) {
          const survivors = this.tanks.filter((t) => t.alive);
          const survivingTeams = this.teams ? this.getAliveTeams() : null;
          let winnerId: string | null = null;
          let winnerTeam: string | null = null;
          if (survivingTeams) {
            if (survivingTeams.size === 1) {
              winnerTeam = Array.from(survivingTeams)[0];
              winnerId = survivors.length === 1 ? survivors[0].id : winnerTeam;
            }
          } else {
            winnerId = survivors.length === 1 ? survivors[0].id : null;
          }
          this.outcome = {
            finished: true,
            winnerId,
            winnerTeam,
            isDraw: winnerId === null,
            duration: this.time,
          };
          events.push({ type: 'round_end', winnerId, isDraw: winnerId === null });
        }
      }
    } else if (this.time >= this.maxDurationSec) {
      // Safety cap for headless runs
      this.outcome = {
        finished: true,
        winnerId: null,
        isDraw: true,
        duration: this.time,
      };
      events.push({ type: 'round_end', winnerId: null, isDraw: true });
    }

    return events;
  }

  private tryFire(t: MutableTank, events: RoundEvent[]): void {
    // Priority 1: Held special weapon (laser / homing / frag / mine)
    if (t.heldWeapon && t.heldCharges > 0) {
      const weapon = t.heldWeapon;
      t.shots++;

      if (weapon === 'laser') {
        t.heldCharges = 0;
        t.heldWeapon = null;
        t.fireCooldown = 0.35;
        this.fireLaser(t, events);
        return;
      }

      if (weapon === 'homing') {
        t.heldCharges = 0;
        t.heldWeapon = null;
        t.fireCooldown = 0.3;
        this.spawnProjectile(
          t,
          t.angle,
          'homing',
          WEAPONS.homing.speed,
          WEAPONS.homing.radius,
          WEAPONS.homing.life,
          WEAPONS.homing.selfHitGrace
        );
        const m = muzzlePosition(t);
        events.push({ type: 'fire', tankId: t.id, kind: 'homing', x: m.x, y: m.y, angle: t.angle });
        return;
      }

      if (weapon === 'frag') {
        t.heldCharges = 0;
        t.heldWeapon = null;
        t.fireCooldown = 0.3;
        this.spawnProjectile(
          t,
          t.angle,
          'frag',
          WEAPONS.frag.speed,
          WEAPONS.frag.radius,
          WEAPONS.frag.fuse,
          CONTEST_PROFILE.selfHitGrace
        );
        const m = muzzlePosition(t);
        events.push({ type: 'fire', tankId: t.id, kind: 'frag', x: m.x, y: m.y, angle: t.angle });
        return;
      }

      if (weapon === 'mine') {
        t.heldCharges--;
        if (t.heldCharges <= 0) {
          t.heldWeapon = null;
        }
        t.fireCooldown = WEAPONS.mine.cooldown;
        const rawX = t.x - Math.cos(t.angle) * WEAPONS.mine.tailOffset;
        const rawY = t.y - Math.sin(t.angle) * WEAPONS.mine.tailOffset;
        const dirBack = { x: -Math.cos(t.angle), y: -Math.sin(t.angle) };
        const wallCheck = sweepWall({ x: t.x, y: t.y }, dirBack, WEAPONS.mine.tailOffset, 6, this.map);
        const mx = wallCheck.hit ? wallCheck.point.x + wallCheck.normal.x * 2 : rawX;
        const my = wallCheck.hit ? wallCheck.point.y + wallCheck.normal.y * 2 : rawY;
        this.mines.push({
          id: this.nextEntityId++,
          ownerId: t.id,
          x: mx,
          y: my,
          armed: false,
          armRemaining: WEAPONS.mine.armDelay,
          triggerRadius: WEAPONS.mine.triggerRadius,
          blastRadius: WEAPONS.mine.blastRadius,
          age: 0,
          life: WEAPONS.mine.life,
        });
        events.push({ type: 'fire', tankId: t.id, kind: 'mine', x: mx, y: my, angle: t.angle });
        return;
      }
    }

    // Priority 2: Standard / Rapid / Triple fire (requires ammo unless unlimited)
    if (!this.unlimitedAmmo && t.ammo <= 0) return;

    if (!this.unlimitedAmmo) {
      t.ammo--;
    }
    t.shots++;

    const m = muzzlePosition(t);
    if (t.activeBuff === 'triple') {
      t.fireCooldown = WEAPONS.triple.cooldown;
      for (const offset of WEAPONS.triple.scatter) {
        this.spawnProjectile(
          t,
          wrapAngle(t.angle + offset),
          'normal',
          CONTEST_PROFILE.shellSpeed,
          SHELL_RADIUS,
          CONTEST_PROFILE.shellLife,
          CONTEST_PROFILE.selfHitGrace
        );
      }
      events.push({ type: 'fire', tankId: t.id, kind: 'normal', x: m.x, y: m.y, angle: t.angle });
      return;
    }

    t.fireCooldown =
      t.activeBuff === 'rapid' ? WEAPONS.rapid.cooldown : CONTEST_PROFILE.fireCooldown;
    this.spawnProjectile(
      t,
      t.angle,
      'normal',
      CONTEST_PROFILE.shellSpeed,
      SHELL_RADIUS,
      CONTEST_PROFILE.shellLife,
      CONTEST_PROFILE.selfHitGrace
    );
    events.push({ type: 'fire', tankId: t.id, kind: 'normal', x: m.x, y: m.y, angle: t.angle });
  }

  private spawnProjectile(
    owner: MutableTank,
    angle: number,
    kind: BulletKind,
    speed: number,
    radius: number,
    life: number,
    selfHitGrace: number
  ): void {
    const dir = { x: Math.cos(angle), y: Math.sin(angle) };
    const center = { x: owner.x, y: owner.y };
    const check = sweepWall(center, dir, MUZZLE_OFFSET, radius, this.map);

    let sx: number;
    let sy: number;
    let vx: number;
    let vy: number;
    let finalAngle = angle;
    let bounces = 0;

    if (check.hit) {
      // Muzzle jammed against a wall: reflect cleanly at contact point so shells never clip through walls!
      sx = check.point.x + check.normal.x * 0.15;
      sy = check.point.y + check.normal.y * 0.15;
      const vn = dir.x * check.normal.x + dir.y * check.normal.y;
      const rx = dir.x - 2 * vn * check.normal.x;
      const ry = dir.y - 2 * vn * check.normal.y;
      finalAngle = Math.atan2(ry, rx);
      vx = Math.cos(finalAngle) * speed;
      vy = Math.sin(finalAngle) * speed;
      bounces = 1;
    } else {
      sx = center.x + dir.x * MUZZLE_OFFSET;
      sy = center.y + dir.y * MUZZLE_OFFSET;
      vx = dir.x * speed;
      vy = dir.y * speed;
    }

    this.bullets.push({
      id: this.nextEntityId++,
      ownerId: owner.id,
      kind,
      x: sx,
      y: sy,
      vx,
      vy,
      angle: finalAngle,
      radius,
      speed,
      age: 0,
      life,
      bounces,
      selfHitGrace,
      targetId: null,
      trail: [{ x: sx, y: sy }],
    });
  }

  private fireLaser(owner: MutableTank, events: RoundEvent[]): void {
    const origin = { x: owner.x, y: owner.y };
    const trace = traceBounces(
      origin,
      owner.angle,
      WEAPONS.laser.maxBounces,
      WEAPONS.laser.maxRange,
      WEAPONS.laser.radius,
      this.map
    );

    const beamPoints: Point[] = [];
    let hitVictim: MutableTank | null = null;
    let firstSegHitDist = Infinity;

    for (const seg of trace.segments) {
      let bestDist = seg.dist;
      let hitPoint = seg.to;
      let segVictim: MutableTank | null = null;

      for (const candidate of this.tanks) {
        if (!candidate.alive) continue;
        // Ignore owner on outgoing segment 0; bounces 1..6 CAN hit owner!
        if (candidate.id === owner.id && seg.bounceIndex === 0) continue;
        if (!this.friendlyFire && this.isTeammate(owner.id, candidate.id)) continue;
        const h = sweepTank(seg.from, seg.dir, bestDist, WEAPONS.laser.radius, candidate);
        if (h.hit && h.dist < bestDist) {
          bestDist = h.dist;
          hitPoint = h.point;
          segVictim = candidate;
        }
      }

      if (seg.bounceIndex === 0) {
        firstSegHitDist = bestDist;
        beamPoints.push(firstSegHitDist > MUZZLE_OFFSET ? muzzlePosition(owner) : origin);
      }

      beamPoints.push(hitPoint);
      if (segVictim) {
        hitVictim = segVictim;
        break;
      }
    }

    this.lasers.push({
      id: this.nextEntityId++,
      ownerId: owner.id,
      color: WEAPONS.laser.color,
      points: beamPoints,
      age: 0,
      duration: WEAPONS.laser.effectDuration,
    });

    const m = muzzlePosition(owner);
    events.push({ type: 'fire', tankId: owner.id, kind: 'laser', x: m.x, y: m.y, angle: owner.angle });

    if (hitVictim) {
      this.damageTank(hitVictim, owner.id, events);
    }
  }

  private updatePickups(dt: number, events: RoundEvent[]): void {
    // Expire uncollected pickups after 16s
    for (let i = this.pickups.length - 1; i >= 0; i--) {
      this.pickups[i].age += dt;
      if (this.pickups[i].age >= this.pickups[i].life) {
        this.pickups.splice(i, 1);
      }
    }

    // Spawn new pickups according to exact video cadence:
    // First at 8s, then every 12..16s, max 2 on field simultaneously
    if (this.time >= this.nextPickupAt) {
      if (this.pickups.length < CONTEST_PROFILE.pickup.maxOnField) {
        this.spawnRandomPickup();
      }
      this.nextPickupAt =
        this.time +
        this.rng.range(
          CONTEST_PROFILE.pickup.intervalMin,
          CONTEST_PROFILE.pickup.intervalMax
        );
    }

    // Collection checks
    const pickupDist = TANK_HALF_WIDTH + CONTEST_PROFILE.pickup.radius;
    for (let i = this.pickups.length - 1; i >= 0; i--) {
      const p = this.pickups[i];
      for (const t of this.tanks) {
        if (!t.alive) continue;
        if (distance(t, p) <= pickupDist) {
          this.applyPickup(t, p.type);
          events.push({
            type: 'pickup',
            tankId: t.id,
            weapon: p.type,
            x: p.x,
            y: p.y,
          });
          this.pickups.splice(i, 1);
          break;
        }
      }
    }
  }

  private spawnRandomPickup(): void {
    const candidates: Point[] = [];
    for (let r = 0; r < this.map.rows; r++) {
      for (let c = 0; c < this.map.cols; c++) {
        const pt = cellCenter(c, r, this.map);
        let clear = true;
        for (const t of this.tanks) {
          if (t.alive && distance(t, pt) < this.map.cell * 1.4) {
            clear = false;
            break;
          }
        }
        if (!clear) continue;
        for (const p of this.pickups) {
          if (distance(p, pt) < this.map.cell * 1.5) {
            clear = false;
            break;
          }
        }
        if (clear) candidates.push(pt);
      }
    }
    if (candidates.length === 0) return;

    const pt = this.rng.pick(candidates);
    const type: WeaponType = this.rng.pick(ALL_WEAPON_TYPES);
    this.pickups.push({
      id: this.nextEntityId++,
      type,
      x: pt.x,
      y: pt.y,
      age: 0,
      life: CONTEST_PROFILE.pickup.despawnAfter,
    });
  }

  private applyPickup(t: MutableTank, type: WeaponType): void {
    if (type === 'shield') {
      t.hasShield = true;
      return;
    }
    if (type === 'rapid') {
      t.activeBuff = 'rapid';
      t.buffRemaining = WEAPONS.rapid.duration;
      return;
    }
    if (type === 'triple') {
      t.activeBuff = 'triple';
      t.buffRemaining = WEAPONS.triple.duration;
      return;
    }
    if (type === 'mine') {
      t.heldWeapon = 'mine';
      t.heldCharges = WEAPONS.mine.charges;
      return;
    }
    t.heldWeapon = type;
    t.heldCharges = 1;
  }

  private updateBullets(dt: number, events: RoundEvent[]): void {
    const newlySpawnedShards: MutableBullet[] = [];

    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      b.age += dt;

      // Homing missile BFS steering toward nearest living enemy
      if (b.kind === 'homing') {
        this.steerHomingMissile(b, dt);
      }

      // Advance bullet with continuous wall & tank collision (handles multiple micro-bounces)
      let remainingMove = b.speed * dt;
      let destroyed = false;

      for (let sub = 0; sub < 4 && remainingMove > 1e-4 && !destroyed; sub++) {
        const dir = { x: Math.cos(b.angle), y: Math.sin(b.angle) };
        const wallHit = sweepWall({ x: b.x, y: b.y }, dir, remainingMove, b.radius, this.map);
        const segLen = wallHit.hit ? wallHit.dist : remainingMove;

        // Check tank hits along this sub-segment
        let hitTank: MutableTank | null = null;
        let hitTankDist = segLen;
        for (const t of this.tanks) {
          if (!t.alive) continue;
          if (t.id === b.ownerId && b.age < b.selfHitGrace) continue;
          if (!this.friendlyFire && this.isTeammate(b.ownerId, t.id)) continue;
          const th = sweepTank({ x: b.x, y: b.y }, dir, hitTankDist, b.radius, t);
          if (th.hit && th.dist <= hitTankDist) {
            hitTankDist = th.dist;
            hitTank = t;
          }
        }

        if (hitTank) {
          b.x += dir.x * hitTankDist;
          b.y += dir.y * hitTankDist;
          this.damageTank(hitTank, b.ownerId, events);
          destroyed = true;
          break;
        }

        if (wallHit.hit) {
          b.x = wallHit.point.x + wallHit.normal.x * 0.08;
          b.y = wallHit.point.y + wallHit.normal.y * 0.08;
          const vn = dir.x * wallHit.normal.x + dir.y * wallHit.normal.y;
          const rx = dir.x - 2 * vn * wallHit.normal.x;
          const ry = dir.y - 2 * vn * wallHit.normal.y;
          b.angle = Math.atan2(ry, rx);
          b.vx = Math.cos(b.angle) * b.speed;
          b.vy = Math.sin(b.angle) * b.speed;
          b.bounces++;
          remainingMove -= segLen;
          if (b.kind === 'normal' || b.kind === 'frag') {
            events.push({ type: 'bounce', x: b.x, y: b.y });
          }
        } else {
          b.x += dir.x * remainingMove;
          b.y += dir.y * remainingMove;
          remainingMove = 0;
        }
      }

      if (b.kind === 'homing' || b.kind === 'frag') {
        if (this.tick % 2 === 0) {
          b.trail.push({ x: b.x, y: b.y });
          if (b.trail.length > 18) b.trail.shift();
        }
      }

      if (destroyed) {
        this.bullets.splice(i, 1);
        continue;
      }

      // Check expiry or Frag detonation
      if (b.age >= b.life) {
        if (b.kind === 'frag') {
          events.push({ type: 'frag_explode', x: b.x, y: b.y });
          const count = WEAPONS.frag.shards;
          for (let s = 0; s < count; s++) {
            const ang = (s / count) * Math.PI * 2;
            newlySpawnedShards.push({
              id: this.nextEntityId++,
              ownerId: b.ownerId,
              kind: 'shard',
              x: b.x,
              y: b.y,
              vx: Math.cos(ang) * WEAPONS.frag.shardSpeed,
              vy: Math.sin(ang) * WEAPONS.frag.shardSpeed,
              angle: ang,
              radius: WEAPONS.frag.shardRadius,
              speed: WEAPONS.frag.shardSpeed,
              age: 0,
              life: WEAPONS.frag.shardLife,
              bounces: 0,
              selfHitGrace: 0, // Shards can immediately hit anyone including owner!
              targetId: null,
              trail: [],
            });
          }
        }
        this.bullets.splice(i, 1);
      }
    }

    if (newlySpawnedShards.length > 0) {
      for (const shard of newlySpawnedShards) {
        this.bullets.push(shard);
      }
    }
  }

  private steerHomingMissile(b: MutableBullet, dt: number): void {
    // Pick nearest living enemy by BFS distance
    const enemies = this.tanks.filter(
      (t) => t.alive && t.id !== b.ownerId && !this.isTeammate(b.ownerId, t.id)
    );
    if (enemies.length === 0) return;

    const myCell = cellAt(b, this.map);
    let bestTarget: MutableTank | null = null;
    let bestDist = Infinity;
    let bestField: Int16Array | null = null;

    for (const e of enemies) {
      const ec = cellAt(e, this.map);
      const field = bfsDistanceField(ec, this.map);
      const steps = field[myCell.row * this.map.cols + myCell.col];
      const metric = steps >= 0 ? steps * this.map.cell + distance(b, e) * 0.25 : Infinity;
      if (metric < bestDist) {
        bestDist = metric;
        bestTarget = e;
        bestField = field;
      }
    }

    if (!bestTarget || !bestField) return;
    b.targetId = bestTarget.id;

    // If direct line of sight to target is unobstructed, steer directly at target
    const dToTarget = distance(b, bestTarget);
    const dirToTarget = {
      x: (bestTarget.x - b.x) / Math.max(1e-5, dToTarget),
      y: (bestTarget.y - b.y) / Math.max(1e-5, dToTarget),
    };
    const los = sweepWall(b, dirToTarget, dToTarget, b.radius + 1, this.map);

    let aimPoint: Point;
    if (!los.hit) {
      aimPoint = { x: bestTarget.x, y: bestTarget.y };
    } else {
      // Follow BFS gradient to next cell center
      const curSteps = bestField[myCell.row * this.map.cols + myCell.col];
      const nbs = neighbors(myCell.col, myCell.row, this.map);
      let nextCell = myCell;
      let minS = curSteps;
      for (const nb of nbs) {
        const s = bestField[nb.row * this.map.cols + nb.col];
        if (s >= 0 && s < minS) {
          minS = s;
          nextCell = nb;
        }
      }
      aimPoint = cellCenter(nextCell.col, nextCell.row, this.map);
    }

    const desired = bearing(b, aimPoint);
    const diff = angleDiff(b.angle, desired);
    const maxTurn = WEAPONS.homing.turnRate * dt;
    b.angle = wrapAngle(b.angle + clamp(diff, -maxTurn, maxTurn));
    b.vx = Math.cos(b.angle) * b.speed;
    b.vy = Math.sin(b.angle) * b.speed;
  }

  private updateMines(dt: number, events: RoundEvent[]): void {
    for (let i = this.mines.length - 1; i >= 0; i--) {
      const m = this.mines[i];
      m.age += dt;
      if (m.age >= m.life) {
        this.mines.splice(i, 1);
        continue;
      }
      if (!m.armed) {
        m.armRemaining = Math.max(0, m.armRemaining - dt);
        if (m.armRemaining <= 0) m.armed = true;
        continue;
      }

      // Check proximity trigger against ANY living tank (skip teammates when friendlyFire is off)
      let triggered = false;
      for (const t of this.tanks) {
        if (!t.alive) continue;
        if (!this.friendlyFire && this.isTeammate(m.ownerId, t.id)) continue;
        if (pointInTank(m, t, m.triggerRadius * 0.5) || distance(m, t) <= m.triggerRadius) {
          triggered = true;
          break;
        }
      }

      if (triggered) {
        events.push({ type: 'mine_explode', x: m.x, y: m.y });
        for (const t of this.tanks) {
          if (!t.alive) continue;
          if (!this.friendlyFire && this.isTeammate(m.ownerId, t.id)) continue;
          if (distance(m, t) <= m.blastRadius) {
            this.damageTank(t, m.ownerId, events);
          }
        }
        this.mines.splice(i, 1);
      }
    }
  }

  private damageTank(victim: MutableTank, attackerId: string | null, events: RoundEvent[]): void {
    if (!victim.alive) return;
    if (victim.shieldInvuln > 0) return;

    if (victim.hasShield) {
      victim.hasShield = false;
      victim.shieldInvuln = WEAPONS.shield.invulnOnBreak;
      events.push({ type: 'shield_break', tankId: victim.id, x: victim.x, y: victim.y });
      return;
    }

    victim.alive = false;
    victim.deaths++;
    this.deadMarkers.push({
      x: victim.x,
      y: victim.y,
      tankId: victim.id,
      color: victim.color,
    });

    // Kills exclude self-kills and friendly-fire kills (matches video footnote: 击杀不含自杀)
    if (attackerId && attackerId !== victim.id && !this.isTeammate(attackerId, victim.id)) {
      const killer = this.tanks.find((t) => t.id === attackerId);
      if (killer) killer.kills++;
    }

    events.push({
      type: 'kill',
      victimId: victim.id,
      killerId: attackerId,
      x: victim.x,
      y: victim.y,
      color: victim.color,
    });
  }
}
