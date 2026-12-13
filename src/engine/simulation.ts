import {
  ALL_WEAPON_TYPES,
  CONTEST_PROFILE,
  MUZZLE_OFFSET,
  SHELL_RADIUS,
  TANK_BOUND_RADIUS,
  TANK_HALF_WIDTH,
  WEAPONS,
  WEAPON_SPAWN_TOTAL_WEIGHT,
  WEAPON_SPAWN_WEIGHTS,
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
  BounceTrace,
  BulletKind,
  BulletObservation,
  CamoGhostObservation,
  ChargingBeamObservation,
  ChargingWeaponType,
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
  TankPose,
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
  divineShieldRemaining: number;
  camoRemaining: number;
  camoSnapshot: TankPose | null;
  magnetRemaining: number;
  chargingWeapon: ChargingWeaponType | null;
  chargingRemaining: number;
  prevFire: boolean;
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
  capturedBy: string | null;
  orbitAngle: number;
  orbitRadius: number;
  orbitDir: 1 | -1;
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

interface MutableChargingBeam {
  id: number;
  ownerId: string;
  kind: ChargingWeaponType;
  color: string;
  x: number;
  y: number;
  angle: number;
  points: Point[];
  radius: number;
  remaining: number;
  duration: number;
  laserTrace: BounceTrace | null;
  railEndDist: number;
}

interface MutableLaser {
  id: number;
  ownerId: string;
  kind: ChargingWeaponType;
  color: string;
  radius: number;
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
  private tankById: Map<string, MutableTank> = new Map();
  private bullets: MutableBullet[] = [];
  private mines: MutableMine[] = [];
  private pickups: MutablePickup[] = [];
  private chargingBeams: MutableChargingBeam[] = [];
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
    timedOut: false,
    duration: 0,
  };

  constructor(options: SimulationOptions) {
    this.seed = options.seed;
    this.roundIndex = options.roundIndex;
    this.maxDurationSec = options.maxDurationSec ?? CONTEST_PROFILE.maxRoundDuration;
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

      const mt: MutableTank = {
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
        divineShieldRemaining: 0,
        camoRemaining: 0,
        camoSnapshot: null,
        magnetRemaining: 0,
        chargingWeapon: null,
        chargingRemaining: 0,
        prevFire: false,
        kills: 0,
        deaths: 0,
        shots: 0,
      };
      this.tanks.push(mt);
      this.tankById.set(mt.id, mt);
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
      ownerColor: this.tankById.get(b.ownerId)?.color ?? '#202229',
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
      capturedBy: b.capturedBy,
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

  getChargingBeams(): readonly ChargingBeamObservation[] {
    return this.chargingBeams.map((cb) => ({
      id: cb.id,
      ownerId: cb.ownerId,
      kind: cb.kind,
      color: cb.color,
      x: cb.x,
      y: cb.y,
      angle: cb.angle,
      points: cb.points,
      radius: cb.radius,
      remaining: Math.max(0, cb.remaining),
      duration: cb.duration,
    }));
  }

  getCamoGhosts(): readonly CamoGhostObservation[] {
    const ghosts: CamoGhostObservation[] = [];
    for (const t of this.tanks) {
      if (t.alive && t.camoRemaining > 0 && t.camoSnapshot) {
        ghosts.push({
          tankId: t.id,
          color: t.color,
          isBoss: t.isBoss,
          x: t.camoSnapshot.x,
          y: t.camoSnapshot.y,
          angle: t.camoSnapshot.angle,
          remaining: t.camoRemaining,
        });
      }
    }
    return ghosts;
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

  private snapshotTank(t: MutableTank, maskCamo: boolean): Tank {
    if (maskCamo && t.alive && t.camoRemaining > 0 && t.camoSnapshot) {
      return {
        id: t.id,
        name: t.name,
        shortName: t.shortName,
        color: t.color,
        isBoss: t.isBoss,
        isHuman: t.isHuman,
        team: t.team,
        x: t.camoSnapshot.x,
        y: t.camoSnapshot.y,
        angle: t.camoSnapshot.angle,
        vx: 0,
        vy: 0,
        omega: 0,
        alive: t.alive,
        ammo: t.ammo,
        ammoProgress: t.ammoProgress,
        fireCooldown: t.fireCooldown,
        hasShield: t.hasShield,
        activeBuff: t.activeBuff,
        buffRemaining: t.buffRemaining,
        heldWeapon: t.heldWeapon,
        heldCharges: t.heldCharges,
        shieldInvuln: t.shieldInvuln,
        divineShieldRemaining: t.divineShieldRemaining,
        camoRemaining: 0,
        magnetRemaining: t.magnetRemaining,
        chargingWeapon: t.chargingWeapon,
        chargingRemaining: t.chargingRemaining,
        kills: t.kills,
        deaths: t.deaths,
        shots: t.shots,
      };
    }
    return {
      id: t.id,
      name: t.name,
      shortName: t.shortName,
      color: t.color,
      isBoss: t.isBoss,
      isHuman: t.isHuman,
      team: t.team,
      x: t.x,
      y: t.y,
      angle: t.angle,
      vx: t.vx,
      vy: t.vy,
      omega: t.omega,
      alive: t.alive,
      ammo: t.ammo,
      ammoProgress: t.ammoProgress,
      fireCooldown: t.fireCooldown,
      hasShield: t.hasShield,
      activeBuff: t.activeBuff,
      buffRemaining: t.buffRemaining,
      heldWeapon: t.heldWeapon,
      heldCharges: t.heldCharges,
      shieldInvuln: t.shieldInvuln,
      divineShieldRemaining: t.divineShieldRemaining,
      camoRemaining: t.camoRemaining,
      magnetRemaining: t.magnetRemaining,
      chargingWeapon: t.chargingWeapon,
      chargingRemaining: t.chargingRemaining,
      kills: t.kills,
      deaths: t.deaths,
      shots: t.shots,
    };
  }

  private breakCamo(t: MutableTank): void {
    if (t.camoRemaining > 0) {
      t.camoRemaining = 0;
      t.camoSnapshot = null;
    }
  }

  /** Advance simulation by one fixed 1/120s tick. Returns events generated this tick. */
  step(): RoundEvent[] {
    if (this.outcome.finished) return [];

    const events: RoundEvent[] = [];
    const dt = this.dt;
    this.tick++;
    this.time = this.tick * dt;

    // 1) Snapshot observations once per tick so all bots see simultaneous state
    const bulletObs = this.getBullets();
    const mineObs: MineObservation[] = this.mines.map((m) => ({ ...m }));
    const pickupObs = this.getPickups();
    const chargingObs = this.getChargingBeams();
    const anyCamo = this.tanks.some((t) => t.alive && t.camoRemaining > 0 && t.camoSnapshot !== null);
    const trueTankObs: Tank[] = this.tanks.map((t) => this.snapshotTank(t, false));
    const maskedTankObs: Tank[] | null = anyCamo
      ? this.tanks.map((t) => this.snapshotTank(t, true))
      : null;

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

      // Build observer-specific tank array when Camouflage is active (enemies see frozen snapshot!)
      let observedTanks: readonly Tank[];
      if (!maskedTankObs) {
        observedTanks = trueTankObs;
      } else {
        const arr: Tank[] = new Array(this.tanks.length);
        for (let j = 0; j < this.tanks.length; j++) {
          const other = this.tanks[j];
          const canSeeTrue = j === i || this.isTeammate(t.id, other.id);
          arr[j] = canSeeTrue ? trueTankObs[j] : maskedTankObs[j];
        }
        observedTanks = arr;
      }

      const ctx: BotContext = {
        tick: this.tick,
        time: this.time,
        dt,
        unlimitedAmmo: this.unlimitedAmmo,
        friendlyFire: this.friendlyFire,
        map: this.map,
        self: trueTankObs[i],
        tanks: observedTanks,
        enemies: observedTanks.filter(
          (other) => other.id !== t.id && other.alive && !this.isTeammate(t.id, other.id)
        ),
        bullets: bulletObs,
        mines: mineObs,
        pickups: pickupObs,
        chargingBeams: chargingObs,
      };
      const cmd = runner.nextCommand(ctx);
      commands.set(t.id, cmd);
      this.debugByTank.set(t.id, cmd.debug);
    }

    // 2) Update tank cooldowns, buffs, Episode 6 statuses, ammo, movement, and wall contacts
    for (const t of this.tanks) {
      if (!t.alive) continue;

      if (t.fireCooldown > 0) t.fireCooldown = Math.max(0, t.fireCooldown - dt);
      if (t.shieldInvuln > 0) t.shieldInvuln = Math.max(0, t.shieldInvuln - dt);
      if (t.divineShieldRemaining > 0) {
        t.divineShieldRemaining = Math.max(0, t.divineShieldRemaining - dt);
      }
      if (t.camoRemaining > 0) {
        t.camoRemaining = Math.max(0, t.camoRemaining - dt);
        if (t.camoRemaining <= 0) t.camoSnapshot = null;
      }
      if (t.magnetRemaining > 0) {
        t.magnetRemaining = Math.max(0, t.magnetRemaining - dt);
      }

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
        const rate = t.activeBuff === 'rapid' ? WEAPONS.rapid.reloadMultiplier : 1.0;
        t.ammoProgress += (dt * rate) / CONTEST_PROFILE.ammoReloadTime;
        while (t.ammoProgress >= 1 && t.ammo < CONTEST_PROFILE.maxAmmo) {
          t.ammoProgress -= 1;
          t.ammo++;
        }
        if (t.ammo >= CONTEST_PROFILE.maxAmmo) {
          t.ammoProgress = 0;
        }
      }

      // Laser & Railgun charge-up immobilizes the firing tank!
      if (t.chargingWeapon !== null) {
        t.vx = 0;
        t.vy = 0;
        t.omega = 0;
        continue;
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
          const aPinned = a.chargingWeapon !== null;
          const bPinned = b.chargingWeapon !== null;
          if (!aPinned) {
            a.x -= nx * (bPinned ? push * 2 : push);
            a.y -= ny * (bPinned ? push * 2 : push);
            const ca = tankWallContact(a, this.map);
            a.x = ca.x;
            a.y = ca.y;
          }
          if (!bPinned) {
            b.x += nx * (aPinned ? push * 2 : push);
            b.y += ny * (aPinned ? push * 2 : push);
            const cb = tankWallContact(b, this.map);
            b.x = cb.x;
            b.y = cb.y;
          }
        }
      }
    }

    // 4) Advance charging Laser / Railgun beams (cancel if owner died, fire when remaining <= 0)
    this.updateChargingBeams(dt, events);

    // 5) Firing & Frag rising-edge manual remote detonation
    for (const t of this.tanks) {
      if (!t.alive) continue;
      const cmd = commands.get(t.id);
      const firePressed = Boolean(cmd?.fire);
      const fireRisingEdge = firePressed && !t.prevFire;
      t.prevFire = firePressed;

      if (t.chargingWeapon !== null) continue;

      // Episode 6 Frag manual remote detonation: release fire then press fire again
      if (fireRisingEdge && this.tryManualDetonateFrag(t, events)) {
        continue;
      }

      if (firePressed && t.fireCooldown <= 0) {
        this.tryFire(t, events);
      }
    }

    // 6) Update pickups (weighted spawning, collection, 16s expiry)
    this.updatePickups(dt, events);

    // 7) Update bullets (magnet capture/orbit/release, ricochets, homing steering, frag fuse, hits)
    this.updateBullets(dt, events);

    // 8) Update mines (40s life, arming, proximity detonation)
    this.updateMines(dt, events);

    // 9) Clean up any charging beams whose owners were killed during steps 5-8
    this.pruneDeadChargingBeams();

    // 10) Update laser & railgun beam fade effects
    for (let i = this.lasers.length - 1; i >= 0; i--) {
      this.lasers[i].age += dt;
      if (this.lasers[i].age >= this.lasers[i].duration) {
        this.lasers.splice(i, 1);
      }
    }

    // 11) Check round completion (2.0s post-kill grace period, or 120s timeout)
    const aliveTanks = this.tanks.filter((t) => t.alive);
    const roundDecided = this.teams ? this.getAliveTeams().size <= 1 : aliveTanks.length <= 1;
    if (roundDecided) {
      if (this.endGraceTimer === null) {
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
            timedOut: false,
            duration: this.time,
          };
          events.push({ type: 'round_end', winnerId, isDraw: winnerId === null, timedOut: false });
        }
      }
    } else if (this.time >= this.maxDurationSec) {
      // Episode 6: 120s timeout ends round cleanly — kill points still count, no +2 survivor bonus
      this.outcome = {
        finished: true,
        winnerId: null,
        isDraw: true,
        timedOut: true,
        duration: this.time,
      };
      events.push({ type: 'round_end', winnerId: null, isDraw: true, timedOut: true });
    }

    return events;
  }

  private tryManualDetonateFrag(t: MutableTank, events: RoundEvent[]): boolean {
    const shardsToSpawn: MutableBullet[] = [];
    let detonatedAny = false;

    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      if (
        b.kind === 'frag' &&
        b.ownerId === t.id &&
        b.capturedBy === null &&
        b.age >= WEAPONS.frag.manualDetonateMinAge
      ) {
        this.spawnFragShards(b, shardsToSpawn, events);
        this.bullets.splice(i, 1);
        detonatedAny = true;
      }
    }

    if (!detonatedAny) return false;
    this.breakCamo(t);
    t.fireCooldown = Math.max(t.fireCooldown, 0.15);
    for (const s of shardsToSpawn) this.bullets.push(s);
    return true;
  }

  private spawnFragShards(
    b: MutableBullet,
    out: MutableBullet[],
    events: RoundEvent[]
  ): void {
    events.push({ type: 'frag_explode', x: b.x, y: b.y });
    const count = WEAPONS.frag.shards;
    for (let s = 0; s < count; s++) {
      const ang = (s / count) * Math.PI * 2;
      out.push({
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
        selfHitGrace: 0, // Shards can immediately hit anyone including owner
        targetId: null,
        capturedBy: null,
        orbitAngle: 0,
        orbitRadius: 0,
        orbitDir: 1,
        trail: [],
      });
    }
  }

  private tryFire(t: MutableTank, events: RoundEvent[]): void {
    // Priority 1: Held special weapon (laser / railgun / homing / frag / mine)
    if (t.heldWeapon && t.heldCharges > 0) {
      const weapon = t.heldWeapon;
      this.breakCamo(t);
      t.shots++;

      if (weapon === 'laser') {
        t.heldCharges = 0;
        t.heldWeapon = null;
        this.startLaserCharge(t, events);
        return;
      }

      if (weapon === 'railgun') {
        t.heldCharges = 0;
        t.heldWeapon = null;
        this.startRailgunCharge(t, events);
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

    this.breakCamo(t);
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

  private startLaserCharge(owner: MutableTank, events: RoundEvent[]): void {
    const origin = { x: owner.x, y: owner.y };
    const trace = traceBounces(
      origin,
      owner.angle,
      WEAPONS.laser.maxBounces,
      WEAPONS.laser.maxRange,
      WEAPONS.laser.radius,
      this.map
    );
    const pts = trace.points.map((p) => ({ x: p.x, y: p.y }));
    owner.chargingWeapon = 'laser';
    owner.chargingRemaining = WEAPONS.laser.chargeTime;
    owner.vx = 0;
    owner.vy = 0;
    owner.omega = 0;

    this.chargingBeams.push({
      id: this.nextEntityId++,
      ownerId: owner.id,
      kind: 'laser',
      color: WEAPONS.laser.color,
      x: owner.x,
      y: owner.y,
      angle: owner.angle,
      points: pts,
      radius: WEAPONS.laser.radius,
      remaining: WEAPONS.laser.chargeTime,
      duration: WEAPONS.laser.chargeTime,
      laserTrace: trace,
      railEndDist: 0,
    });

    const m = muzzlePosition(owner);
    events.push({
      type: 'charge_start',
      tankId: owner.id,
      kind: 'laser',
      x: m.x,
      y: m.y,
      angle: owner.angle,
    });
  }

  private computeOuterBorderDist(origin: Point, angle: number): number {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    let tx = Infinity;
    let ty = Infinity;
    if (dx > 1e-9) tx = (this.map.width - origin.x) / dx;
    else if (dx < -1e-9) tx = -origin.x / dx;
    if (dy > 1e-9) ty = (this.map.height - origin.y) / dy;
    else if (dy < -1e-9) ty = -origin.y / dy;
    return Math.max(0, Math.min(tx, ty));
  }

  private startRailgunCharge(owner: MutableTank, events: RoundEvent[]): void {
    const origin = { x: owner.x, y: owner.y };
    const endDist = this.computeOuterBorderDist(origin, owner.angle);
    const endPt = {
      x: origin.x + Math.cos(owner.angle) * endDist,
      y: origin.y + Math.sin(owner.angle) * endDist,
    };
    const startPt = endDist > MUZZLE_OFFSET ? muzzlePosition(owner) : origin;

    owner.chargingWeapon = 'railgun';
    owner.chargingRemaining = WEAPONS.railgun.chargeTime;
    owner.vx = 0;
    owner.vy = 0;
    owner.omega = 0;

    this.chargingBeams.push({
      id: this.nextEntityId++,
      ownerId: owner.id,
      kind: 'railgun',
      color: WEAPONS.railgun.color,
      x: owner.x,
      y: owner.y,
      angle: owner.angle,
      points: [startPt, endPt],
      radius: WEAPONS.railgun.radius,
      remaining: WEAPONS.railgun.chargeTime,
      duration: WEAPONS.railgun.chargeTime,
      laserTrace: null,
      railEndDist: endDist,
    });

    const m = muzzlePosition(owner);
    events.push({
      type: 'charge_start',
      tankId: owner.id,
      kind: 'railgun',
      x: m.x,
      y: m.y,
      angle: owner.angle,
    });
  }

  private updateChargingBeams(dt: number, events: RoundEvent[]): void {
    for (let i = this.chargingBeams.length - 1; i >= 0; i--) {
      const cb = this.chargingBeams[i];
      const owner = this.tankById.get(cb.ownerId);
      if (!owner || !owner.alive) {
        if (owner) {
          owner.chargingWeapon = null;
          owner.chargingRemaining = 0;
        }
        this.chargingBeams.splice(i, 1);
        continue;
      }

      cb.remaining -= dt;
      owner.chargingRemaining = Math.max(0, cb.remaining);

      if (cb.remaining <= 0) {
        this.chargingBeams.splice(i, 1);
        owner.chargingWeapon = null;
        owner.chargingRemaining = 0;
        if (cb.kind === 'laser') {
          owner.fireCooldown = 0.35;
          this.fireLockedLaser(owner, cb, events);
        } else {
          owner.fireCooldown = 0.4;
          this.fireLockedRailgun(owner, cb, events);
        }
      }
    }
  }

  private pruneDeadChargingBeams(): void {
    for (let i = this.chargingBeams.length - 1; i >= 0; i--) {
      const cb = this.chargingBeams[i];
      const owner = this.tankById.get(cb.ownerId);
      if (!owner || !owner.alive) {
        if (owner) {
          owner.chargingWeapon = null;
          owner.chargingRemaining = 0;
        }
        this.chargingBeams.splice(i, 1);
      }
    }
  }

  private fireLockedLaser(
    owner: MutableTank,
    cb: MutableChargingBeam,
    events: RoundEvent[]
  ): void {
    const origin = { x: cb.x, y: cb.y };
    const trace =
      cb.laserTrace ??
      traceBounces(
        origin,
        cb.angle,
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
        // Ignore owner on outgoing segment 0; bounces 1..6 CAN hit owner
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
        beamPoints.push(
          firstSegHitDist > MUZZLE_OFFSET
            ? muzzlePosition({ x: cb.x, y: cb.y, angle: cb.angle })
            : origin
        );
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
      kind: 'laser',
      color: WEAPONS.laser.color,
      radius: WEAPONS.laser.radius,
      points: beamPoints,
      age: 0,
      duration: WEAPONS.laser.effectDuration,
    });

    const m = muzzlePosition({ x: cb.x, y: cb.y, angle: cb.angle });
    events.push({ type: 'fire', tankId: owner.id, kind: 'laser', x: m.x, y: m.y, angle: cb.angle });

    if (hitVictim) {
      this.damageTank(hitVictim, owner.id, events);
    }
  }

  private fireLockedRailgun(
    owner: MutableTank,
    cb: MutableChargingBeam,
    events: RoundEvent[]
  ): void {
    const origin = { x: cb.x, y: cb.y };
    const dir = { x: Math.cos(cb.angle), y: Math.sin(cb.angle) };
    const endDist = cb.railEndDist;
    const endPt = {
      x: origin.x + dir.x * endDist,
      y: origin.y + dir.y * endDist,
    };
    const startPt =
      endDist > MUZZLE_OFFSET ? muzzlePosition({ x: cb.x, y: cb.y, angle: cb.angle }) : origin;

    // Hits ALL living tanks along the full-map wall-piercing 4x-width beam (never hits self!)
    const hitVictims: MutableTank[] = [];
    for (const candidate of this.tanks) {
      if (!candidate.alive) continue;
      if (candidate.id === owner.id) continue;
      if (!this.friendlyFire && this.isTeammate(owner.id, candidate.id)) continue;
      const h = sweepTank(origin, dir, endDist, WEAPONS.railgun.radius, candidate);
      if (h.hit) {
        hitVictims.push(candidate);
      }
    }

    this.lasers.push({
      id: this.nextEntityId++,
      ownerId: owner.id,
      kind: 'railgun',
      color: WEAPONS.railgun.color,
      radius: WEAPONS.railgun.radius,
      points: [startPt, endPt],
      age: 0,
      duration: WEAPONS.railgun.effectDuration,
    });

    events.push({
      type: 'fire',
      tankId: owner.id,
      kind: 'railgun',
      x: startPt.x,
      y: startPt.y,
      angle: cb.angle,
    });

    for (const victim of hitVictims) {
      this.damageTank(victim, owner.id, events);
    }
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
      // Muzzle jammed against a wall: reflect cleanly at contact point so shells never clip through walls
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
      capturedBy: null,
      orbitAngle: 0,
      orbitRadius: 0,
      orbitDir: 1,
      trail: [{ x: sx, y: sy }],
    });
  }

  private updatePickups(dt: number, events: RoundEvent[]): void {
    // Expire uncollected pickups after 16s
    for (let i = this.pickups.length - 1; i >= 0; i--) {
      this.pickups[i].age += dt;
      if (this.pickups[i].age >= this.pickups[i].life) {
        this.pickups.splice(i, 1);
      }
    }

    // Spawn new pickups according to exact cadence:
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

  private pickWeightedWeapon(): WeaponType {
    let roll = this.rng.next() * WEAPON_SPAWN_TOTAL_WEIGHT;
    for (const w of ALL_WEAPON_TYPES) {
      roll -= WEAPON_SPAWN_WEIGHTS[w];
      if (roll <= 0) return w;
    }
    return ALL_WEAPON_TYPES[ALL_WEAPON_TYPES.length - 1];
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
    const type: WeaponType = this.pickWeightedWeapon();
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
    if (type === 'divineShield') {
      t.divineShieldRemaining = WEAPONS.divineShield.duration;
      return;
    }
    if (type === 'camouflage') {
      t.camoRemaining = WEAPONS.camouflage.duration;
      t.camoSnapshot = { x: t.x, y: t.y, angle: t.angle };
      return;
    }
    if (type === 'magnet') {
      t.magnetRemaining = WEAPONS.magnet.duration;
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

  private tryMagnetCapture(b: MutableBullet): void {
    if (b.capturedBy !== null) return;
    let bestHolder: MutableTank | null = null;
    let bestDist: number = WEAPONS.magnet.radius;

    for (const t of this.tanks) {
      if (!t.alive || t.magnetRemaining <= 0) continue;
      // Do not immediately yank freshly fired own bullets out of own muzzle
      if (b.ownerId === t.id && b.age < b.selfHitGrace) continue;
      const d = distance(t, b);
      if (d <= bestDist) {
        // Ensure bullet isn't on the opposite side of a solid maze wall
        if (d > 2) {
          const dir = { x: (b.x - t.x) / d, y: (b.y - t.y) / d };
          if (sweepWall({ x: t.x, y: t.y }, dir, d, b.radius, this.map).hit) continue;
        }
        bestDist = d;
        bestHolder = t;
      }
    }

    if (!bestHolder) return;
    b.capturedBy = bestHolder.id;
    b.ownerId = bestHolder.id;
    b.targetId = null;
    b.orbitAngle = Math.atan2(b.y - bestHolder.y, b.x - bestHolder.x);
    b.orbitRadius = clamp(
      bestDist,
      TANK_BOUND_RADIUS + b.radius + 7,
      WEAPONS.magnet.orbitRadius + 10
    );
    // Pick orbit spin matching bullet's incoming angular momentum around holder
    const rx = b.x - bestHolder.x;
    const ry = b.y - bestHolder.y;
    const cross = rx * b.vy - ry * b.vx;
    b.orbitDir = cross >= 0 ? 1 : -1;
    // Extend life so captured shells survive the orbit and launch cleanly on release
    if (b.kind !== 'frag') {
      b.life = Math.max(b.life, b.age + bestHolder.magnetRemaining + 2.5);
    } else {
      b.life = Math.max(b.life, b.age + bestHolder.magnetRemaining + 0.8);
    }
  }

  private stepCapturedBullet(
    b: MutableBullet,
    holder: MutableTank,
    dt: number,
    events: RoundEvent[]
  ): boolean {
    // Advance smooth orbit around holder, bouncing off walls cleanly if corridor is narrow
    b.orbitAngle = wrapAngle(
      b.orbitAngle + b.orbitDir * WEAPONS.magnet.orbitAngularSpeed * dt
    );
    const targetR = WEAPONS.magnet.orbitRadius;
    b.orbitRadius += (targetR - b.orbitRadius) * Math.min(1, 8 * dt);

    const desiredX = holder.x + Math.cos(b.orbitAngle) * b.orbitRadius;
    const desiredY = holder.y + Math.sin(b.orbitAngle) * b.orbitRadius;
    const dx = desiredX - b.x;
    const dy = desiredY - b.y;
    const stepLen = Math.hypot(dx, dy);

    if (stepLen > 1e-4) {
      const dir = { x: dx / stepLen, y: dy / stepLen };
      const wallHit = sweepWall({ x: b.x, y: b.y }, dir, stepLen, b.radius, this.map);
      const segLen = wallHit.hit ? wallHit.dist : stepLen;

      // Captured bullets cannot harm their magnet holder, but CAN damage enemies on contact
      let hitTank: MutableTank | null = null;
      let hitDist = segLen;
      for (const t of this.tanks) {
        if (!t.alive || t.id === holder.id) continue;
        if (!this.friendlyFire && this.isTeammate(holder.id, t.id)) continue;
        const th = sweepTank({ x: b.x, y: b.y }, dir, hitDist, b.radius, t);
        if (th.hit && th.dist <= hitDist) {
          hitDist = th.dist;
          hitTank = t;
        }
      }

      if (hitTank) {
        b.x += dir.x * hitDist;
        b.y += dir.y * hitDist;
        this.damageTank(hitTank, holder.id, events);
        return true; // bullet consumed
      }

      if (wallHit.hit) {
        b.x = wallHit.point.x + wallHit.normal.x * 0.2;
        b.y = wallHit.point.y + wallHit.normal.y * 0.2;
        b.orbitDir = b.orbitDir === 1 ? -1 : 1;
        b.orbitAngle = Math.atan2(b.y - holder.y, b.x - holder.x);
        b.bounces++;
        events.push({ type: 'bounce', x: b.x, y: b.y });
      } else {
        b.x = desiredX;
        b.y = desiredY;
      }
    }

    // Tangential release velocity always stays synchronized with orbit direction
    b.angle = wrapAngle(b.orbitAngle + b.orbitDir * (Math.PI / 2));
    b.vx = Math.cos(b.angle) * b.speed;
    b.vy = Math.sin(b.angle) * b.speed;
    return false;
  }

  private updateBullets(dt: number, events: RoundEvent[]): void {
    const newlySpawnedShards: MutableBullet[] = [];

    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      b.age += dt;

      // Check Magnet capture / orbit / release
      if (b.capturedBy !== null) {
        const holder = this.tankById.get(b.capturedBy);
        if (!holder || !holder.alive || holder.magnetRemaining <= 0) {
          // Release captured bullet with 1.5s immunity for the magnet user
          b.capturedBy = null;
          b.selfHitGrace = Math.max(b.selfHitGrace, b.age + WEAPONS.magnet.releaseImmunity);
        } else {
          const consumed = this.stepCapturedBullet(b, holder, dt, events);
          if (consumed) {
            this.bullets.splice(i, 1);
            continue;
          }
          if (b.kind === 'homing' || b.kind === 'frag') {
            if (this.tick % 2 === 0) {
              b.trail.push({ x: b.x, y: b.y });
              if (b.trail.length > 18) b.trail.shift();
            }
          }
          continue;
        }
      } else {
        this.tryMagnetCapture(b);
        if (b.capturedBy !== null) {
          const holder = this.tankById.get(b.capturedBy);
          if (holder && holder.alive && holder.magnetRemaining > 0) {
            const consumed = this.stepCapturedBullet(b, holder, dt, events);
            if (consumed) {
              this.bullets.splice(i, 1);
              continue;
            }
            continue;
          }
        }
      }

      // Homing missile BFS steering toward nearest visible living enemy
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

      // Check expiry or Frag 3.0s auto-detonation
      if (b.age >= b.life) {
        if (b.kind === 'frag') {
          this.spawnFragShards(b, newlySpawnedShards, events);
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
    // Episode 6: Homing missiles CANNOT lock onto camouflaged tanks!
    const enemies = this.tanks.filter(
      (t) =>
        t.alive &&
        t.id !== b.ownerId &&
        t.camoRemaining <= 0 &&
        !this.isTeammate(b.ownerId, t.id)
    );
    if (enemies.length === 0) {
      b.targetId = null;
      return;
    }

    const myCell = cellAt(b, this.map);
    const fromMissileField = bfsDistanceField(myCell, this.map);
    let bestTarget: MutableTank | null = null;
    let bestDist = Infinity;

    for (const e of enemies) {
      const ec = cellAt(e, this.map);
      const steps = fromMissileField[ec.row * this.map.cols + ec.col];
      const metric = steps >= 0 ? steps * this.map.cell + distance(b, e) * 0.25 : Infinity;
      if (metric < bestDist) {
        bestDist = metric;
        bestTarget = e;
      }
    }

    if (!bestTarget) return;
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
      const ec = cellAt(bestTarget, this.map);
      const bestField = bfsDistanceField(ec, this.map);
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

    // Episode 6 Divine Shield: absolute 3s invulnerability, does NOT consume single-hit hasShield!
    if (victim.divineShieldRemaining > 0) {
      events.push({ type: 'divine_block', tankId: victim.id, x: victim.x, y: victim.y });
      return;
    }

    if (victim.hasShield) {
      victim.hasShield = false;
      victim.shieldInvuln = WEAPONS.shield.invulnOnBreak;
      events.push({ type: 'shield_break', tankId: victim.id, x: victim.x, y: victim.y });
      return;
    }

    victim.alive = false;
    victim.deaths++;
    this.breakCamo(victim);
    victim.chargingWeapon = null;
    victim.chargingRemaining = 0;

    this.deadMarkers.push({
      x: victim.x,
      y: victim.y,
      tankId: victim.id,
      color: victim.color,
    });

    // Kills exclude self-kills and friendly-fire kills
    if (attackerId && attackerId !== victim.id && !this.isTeammate(attackerId, victim.id)) {
      const killer = this.tankById.get(attackerId);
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
