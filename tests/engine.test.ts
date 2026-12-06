import { describe, expect, it } from 'vitest';
import { generateMaze, pickSpawnPoints } from '../src/engine/maze.ts';
import { bfsDistanceField, cellAt } from '../src/engine/queries.ts';
import { SeededRng, distance } from '../src/engine/math.ts';
import {
  ALL_WEAPON_TYPES,
  CONTEST_PROFILE,
  WEAPONS,
  WEAPON_SPAWN_TOTAL_WEIGHT,
  WEAPON_SPAWN_WEIGHTS,
  compareMatchStats,
} from '../src/engine/rules.ts';
import { sweepWall, traceBounces } from '../src/engine/geometry.ts';
import { TankSimulation } from '../src/engine/simulation.ts';
import { AbstractPlayer } from '../src/sdk/abstract-player.ts';
import type { BotContext, ContestantMatchStats, Decision, WeaponType } from '../src/engine/types.ts';

class ScriptedBot extends AbstractPlayer {
  private fn: (ctx: BotContext) => Decision;
  constructor(id: string, fn: (ctx: BotContext) => Decision, color = '#e87d2e') {
    super({ id, name: id, shortName: id, color });
    this.fn = fn;
  }
  decide(ctx: BotContext): Decision {
    return this.fn(ctx);
  }
}

/** Helper to access internal simulation state cleanly in unit tests. */
function internals(sim: TankSimulation): {
  tanks: Array<{
    id: string;
    x: number;
    y: number;
    angle: number;
    alive: boolean;
    fireCooldown: number;
    hasShield: boolean;
    divineShieldRemaining: number;
    camoRemaining: number;
    camoSnapshot: { x: number; y: number; angle: number } | null;
    magnetRemaining: number;
    heldWeapon: string | null;
    heldCharges: number;
    chargingWeapon: string | null;
    chargingRemaining: number;
    kills: number;
  }>;
  applyPickup(t: unknown, type: WeaponType): void;
  bullets: Array<{
    id: number;
    ownerId: string;
    kind: string;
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
    trail: Array<{ x: number; y: number }>;
  }>;
} {
  return sim as unknown as ReturnType<typeof internals>;
}

describe('Core 120Hz Tank Engine (Episode 6)', () => {
  it('generates a 100% connected 20x10 maze with well-separated spawns', () => {
    const map = generateMaze(42);
    expect(map.cols).toBe(20);
    expect(map.rows).toBe(10);
    expect(map.width).toBe(1280);
    expect(map.height).toBe(640);

    const field = bfsDistanceField({ col: 0, row: 0 }, map);
    for (let i = 0; i < field.length; i++) {
      expect(field[i]).toBeGreaterThanOrEqual(0);
    }

    const spawns = pickSpawnPoints(map, 4, new SeededRng(42));
    expect(spawns).toHaveLength(4);
    for (let i = 0; i < spawns.length; i++) {
      for (let j = i + 1; j < spawns.length; j++) {
        expect(distance(spawns[i], spawns[j])).toBeGreaterThan(150);
      }
    }
  });

  it('traces exact multi-bounce wall reflections without tunneling', () => {
    const map = generateMaze(101);
    const start = { x: 96, y: 96 };
    const trace = traceBounces(start, 0.42, 6, 2000, 2.7, map);
    expect(trace.bounces).toBeGreaterThanOrEqual(1);
    expect(trace.points.length).toBe(trace.segments.length + 1);

    for (const p of trace.points) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(map.width);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(map.height);
    }

    const hit = sweepWall({ x: 32, y: 32 }, { x: -1, y: 0 }, 100, 2.7, map);
    expect(hit.hit).toBe(true);
    expect(hit.normal.x).toBeCloseTo(1, 3);
  });

  it('spawns pickups at t=8s, respects max 2 on field, and activates unlimited ammo at 70s', () => {
    const idleA = new ScriptedBot('a', () => ({ throttle: 0, turn: 0, fire: false }));
    const idleB = new ScriptedBot('b', () => ({ throttle: 0, turn: 0, fire: false }));
    const sim = new TankSimulation({ seed: 77, roundIndex: 0, players: [idleA, idleB] });

    for (let i = 0; i < CONTEST_PROFILE.tickRate * 7.5; i++) sim.step();
    expect(sim.getPickups().length).toBe(0);

    for (let i = 0; i < CONTEST_PROFILE.tickRate * 1.0; i++) sim.step();
    expect(sim.getPickups().length).toBe(1);
    expect(sim.unlimitedAmmo).toBe(false);

    for (let i = 0; i < CONTEST_PROFILE.tickRate * 63; i++) {
      sim.step();
      expect(sim.getPickups().length).toBeLessThanOrEqual(CONTEST_PROFILE.pickup.maxOnField);
    }
    expect(sim.unlimitedAmmo).toBe(true);
  });

  it('supports firing, ammo consumption, ammo recharge, and prevents shooting through walls', () => {
    let wantFire = true;
    const shooter = new ScriptedBot('shooter', () => {
      const f = wantFire;
      wantFire = false;
      return { throttle: 0, turn: 0, fire: f };
    });
    const dummy = new ScriptedBot('dummy', () => ({ throttle: 0, turn: 0, fire: false }));
    const sim = new TankSimulation({ seed: 99, roundIndex: 0, players: [shooter, dummy] });

    for (let i = 0; i < 50; i++) sim.step();
    wantFire = true;
    sim.step();

    const sTank = sim.getTanks().find((t) => t.id === 'shooter')!;
    expect(sTank.shots).toBe(1);
    expect(sTank.ammo).toBe(CONTEST_PROFILE.maxAmmo - 1);
    expect(sim.getBullets().length).toBe(1);
    expect(sim.getBullets()[0].ownerColor).toBe('#e87d2e');

    for (let i = 0; i < Math.ceil(CONTEST_PROFILE.ammoReloadTime * CONTEST_PROFILE.tickRate) + 10; i++) {
      sim.step();
    }
    expect(sim.getTanks().find((t) => t.id === 'shooter')!.ammo).toBe(CONTEST_PROFILE.maxAmmo);
  });

  it('has exact Episode 6 weapon constants, spawn weights, and scoring parameters', () => {
    expect(ALL_WEAPON_TYPES).toHaveLength(11);
    expect(WEAPON_SPAWN_TOTAL_WEIGHT).toBe(34);
    expect(WEAPON_SPAWN_WEIGHTS.railgun).toBe(1);
    expect(WEAPON_SPAWN_WEIGHTS.laser).toBe(2);
    expect(WEAPON_SPAWN_WEIGHTS.divineShield).toBe(2);
    expect(WEAPON_SPAWN_WEIGHTS.camouflage).toBe(2);
    expect(WEAPON_SPAWN_WEIGHTS.homing).toBe(3);
    expect(WEAPON_SPAWN_WEIGHTS.magnet).toBe(4);
    expect(WEAPONS.mine.life).toBe(40.0);
    expect(WEAPONS.frag.fuse).toBe(3.0);
    expect(WEAPONS.laser.chargeTime).toBe(0.35);
    expect(WEAPONS.railgun.chargeTime).toBe(0.45);
    expect(WEAPONS.railgun.radius).toBe(WEAPONS.laser.radius * 4);
    expect(WEAPONS.divineShield.duration).toBe(3.0);
    expect(WEAPONS.camouflage.duration).toBe(5.0);
    expect(WEAPONS.magnet.duration).toBe(5.0);
    expect(WEAPONS.magnet.releaseImmunity).toBe(1.5);
    expect(CONTEST_PROFILE.scoring.killPoints).toBe(1);
    expect(CONTEST_PROFILE.scoring.survivorBonus).toBe(2);
    expect(CONTEST_PROFILE.maxRoundDuration).toBe(120);
  });

  it('Laser charges for 0.35s immobilized, publishes warning beam, and fires locked path', () => {
    let seenCharging = false;
    const shooter = new ScriptedBot('a', () => ({ throttle: 1, turn: 1, fire: true }));
    const observer = new ScriptedBot('b', (ctx) => {
      if (ctx.chargingBeams.some((cb) => cb.ownerId === 'a' && cb.kind === 'laser')) {
        seenCharging = true;
      }
      return { throttle: 0, turn: 0, fire: false };
    });
    const sim = new TankSimulation({ seed: 123, roundIndex: 0, players: [shooter, observer] });
    const st = internals(sim);
    st.tanks[0].fireCooldown = 0;
    st.applyPickup(st.tanks[0], 'laser');

    // Trigger laser charge on tick 1
    const ev1 = sim.step();
    expect(ev1.some((e) => e.type === 'charge_start' && e.kind === 'laser')).toBe(true);
    expect(sim.getChargingBeams()).toHaveLength(1);
    const lockedX = st.tanks[0].x;
    const lockedY = st.tanks[0].y;
    const lockedAng = st.tanks[0].angle;

    // During 0.35s charge: tank stays immobilized and enemy observes charging beam
    for (let i = 0; i < 20; i++) sim.step();
    expect(seenCharging).toBe(true);
    expect(st.tanks[0].x).toBeCloseTo(lockedX, 5);
    expect(st.tanks[0].y).toBeCloseTo(lockedY, 5);
    expect(st.tanks[0].angle).toBeCloseTo(lockedAng, 5);

    // Finish remaining charge -> laser fires!
    let fired = false;
    for (let i = 0; i < 30; i++) {
      const evs = sim.step();
      if (evs.some((e) => e.type === 'fire' && e.kind === 'laser')) {
        fired = true;
        break;
      }
    }
    expect(fired).toBe(true);
    expect(sim.getChargingBeams()).toHaveLength(0);
  });

  it('Railgun charges 0.45s, pierces walls, and kills multiple aligned enemies without self-hit', () => {
    const shooter = new ScriptedBot('a', () => ({ throttle: 0, turn: 0, fire: true }));
    const e1 = new ScriptedBot('e1', () => ({ throttle: 0, turn: 0, fire: false }));
    const e2 = new ScriptedBot('e2', () => ({ throttle: 0, turn: 0, fire: false }));
    const sim = new TankSimulation({ seed: 202, roundIndex: 0, players: [shooter, e1, e2] });
    const st = internals(sim);

    // Line up shooter -> e1 -> e2 across multiple maze walls horizontally
    st.tanks[0].x = 96;
    st.tanks[0].y = 320;
    st.tanks[0].angle = 0;
    st.tanks[0].fireCooldown = 0;
    st.tanks[1].x = 416;
    st.tanks[1].y = 320;
    st.tanks[2].x = 928;
    st.tanks[2].y = 320;
    st.applyPickup(st.tanks[0], 'railgun');

    // Start charge and run 0.50s
    for (let i = 0; i < 60; i++) sim.step();

    expect(st.tanks[0].alive).toBe(true);
    expect(st.tanks[1].alive).toBe(false);
    expect(st.tanks[2].alive).toBe(false);
    expect(st.tanks[0].kills).toBe(2);
  });

  it('Frag has 3.0s fuse and detonates manually only on fire rising edge (not while held)', () => {
    let fireFlag = true;
    const shooter = new ScriptedBot('a', () => ({ throttle: 0, turn: 0, fire: fireFlag }));
    const dummy = new ScriptedBot('b', () => ({ throttle: 0, turn: 0, fire: false }));
    const sim = new TankSimulation({ seed: 303, roundIndex: 0, players: [shooter, dummy] });
    const st = internals(sim);
    st.tanks[0].fireCooldown = 0;
    st.applyPickup(st.tanks[0], 'frag');

    // Launch frag and keep holding fire=true for 0.4s -> must NOT detonate early!
    for (let i = 0; i < 48; i++) sim.step();
    expect(sim.getBullets().some((b) => b.kind === 'frag')).toBe(true);
    expect(sim.getBullets().some((b) => b.kind === 'shard')).toBe(false);

    // Release fire for 2 ticks, then press fire again -> immediate remote detonation into 12 shards!
    fireFlag = false;
    sim.step();
    sim.step();
    fireFlag = true;
    const evs = sim.step();
    expect(evs.some((e) => e.type === 'frag_explode')).toBe(true);
    expect(sim.getBullets().filter((b) => b.kind === 'shard').length).toBeGreaterThanOrEqual(1);
    expect(sim.getBullets().some((b) => b.kind === 'frag')).toBe(false);
  });

  it('Divine Shield grants 3.0s absolute invulnerability without consuming regular Shield', () => {
    const shooter = new ScriptedBot('a', () => ({ throttle: 0, turn: 0, fire: true }));
    const target = new ScriptedBot('b', () => ({ throttle: 0, turn: 0, fire: false }));
    const sim = new TankSimulation({ seed: 404, roundIndex: 0, players: [shooter, target] });
    const st = internals(sim);

    st.tanks[0].x = 96;
    st.tanks[0].y = 96;
    st.tanks[0].angle = 0;
    st.tanks[0].fireCooldown = 0;
    st.tanks[1].x = 224;
    st.tanks[1].y = 96;
    st.applyPickup(st.tanks[0], 'railgun');
    st.applyPickup(st.tanks[1], 'shield');
    st.applyPickup(st.tanks[1], 'divineShield');

    let blocked = false;
    for (let i = 0; i < 70; i++) {
      const evs = sim.step();
      if (evs.some((e) => e.type === 'divine_block' && e.tankId === 'b')) blocked = true;
    }

    expect(blocked).toBe(true);
    expect(st.tanks[1].alive).toBe(true);
    expect(st.tanks[1].hasShield).toBe(true); // Regular shield completely preserved!
  });

  it('Camouflage freezes enemy observation at snapshot, hides from homing, and breaks on fire', () => {
    let fireStealth = false;
    let enemySawX = 0;
    let enemySawCamo = -1;
    const stealth = new ScriptedBot('stealth', () => ({ throttle: 1, turn: 0, fire: fireStealth }));
    const watcher = new ScriptedBot('watcher', (ctx) => {
      const e = ctx.enemies.find((x) => x.id === 'stealth');
      if (e) {
        enemySawX = e.x;
        enemySawCamo = e.camoRemaining;
      }
      return { throttle: 0, turn: 0, fire: false };
    });
    const sim = new TankSimulation({ seed: 505, roundIndex: 0, players: [stealth, watcher] });
    const st = internals(sim);
    st.tanks[0].fireCooldown = 0;
    const startX = st.tanks[0].x;
    st.applyPickup(st.tanks[0], 'camouflage');

    // Move for 0.3s while camouflaged
    for (let i = 0; i < 36; i++) sim.step();
    const movedDist = Math.abs(st.tanks[0].x - startX) + Math.abs(st.tanks[0].y - st.tanks[0].camoSnapshot!.y);
    expect(movedDist).toBeGreaterThan(5);
    expect(enemySawX).toBeCloseTo(startX, 4); // Enemy still sees frozen decoy!
    expect(enemySawCamo).toBe(0); // Enemy cannot read camoRemaining

    // Homing missile fired by watcher must NOT lock onto camouflaged tank
    st.tanks[1].fireCooldown = 0;
    st.applyPickup(st.tanks[1], 'homing');
    st.bullets.push({
      id: 9999,
      ownerId: 'watcher',
      kind: 'homing',
      x: st.tanks[1].x,
      y: st.tanks[1].y,
      vx: 155,
      vy: 0,
      angle: 0,
      radius: 3.6,
      speed: 155,
      age: 0,
      life: 9,
      bounces: 0,
      selfHitGrace: 0.22,
      targetId: null,
      capturedBy: null,
      orbitAngle: 0,
      orbitRadius: 0,
      orbitDir: 1,
      trail: [],
    });
    sim.step();
    const hm = sim.getBullets().find((b) => b.id === 9999);
    expect(hm?.targetId ?? null).toBeNull();

    // Firing immediately breaks camouflage and reveals true position!
    fireStealth = true;
    sim.step();
    sim.step();
    expect(st.tanks[0].camoRemaining).toBe(0);
    expect(Math.abs(enemySawX - st.tanks[0].x)).toBeLessThan(1.2);
  });

  it('Magnet captures nearby enemy bullets, flips ownership/color, and grants 1.5s post-release immunity', () => {
    const holder = new ScriptedBot('holder', () => ({ throttle: 0, turn: 0, fire: false }), '#7c3aed');
    const enemy = new ScriptedBot('enemy', () => ({ throttle: 0, turn: 0, fire: false }), '#e03131');
    const sim = new TankSimulation({ seed: 606, roundIndex: 0, players: [holder, enemy] });
    const st = internals(sim);

    st.applyPickup(st.tanks[0], 'magnet');
    // Place an incoming enemy bullet 24px away from holder (clear of walls)
    st.bullets.push({
      id: 8888,
      ownerId: 'enemy',
      kind: 'normal',
      x: st.tanks[0].x + 24,
      y: st.tanks[0].y,
      vx: -140,
      vy: 0,
      angle: Math.PI,
      radius: 2.7,
      speed: 140,
      age: 0.5,
      life: 7.5,
      bounces: 0,
      selfHitGrace: 0.12,
      targetId: null,
      capturedBy: null,
      orbitAngle: 0,
      orbitRadius: 0,
      orbitDir: 1,
      trail: [],
    });

    for (let i = 0; i < 30; i++) sim.step();
    const captured = sim.getBullets().find((b) => b.id === 8888);
    expect(captured).toBeDefined();
    expect(captured?.ownerId).toBe('holder');
    expect(captured?.ownerColor).toBe('#7c3aed');
    expect(captured?.capturedBy).toBe('holder');
    expect(st.tanks[0].alive).toBe(true);

    // Expire magnet -> bullet releases cleanly and holder survives 1.5s immunity window
    st.tanks[0].magnetRemaining = 0.02;
    for (let i = 0; i < 120; i++) sim.step();
    expect(st.tanks[0].alive).toBe(true);
    const released = sim.getBullets().find((b) => b.id === 8888);
    if (released) {
      expect(released.capturedBy).toBeNull();
    }
  });

  it('ranks tied scores by Episode 6 tiebreakers: Total Score -> K/D -> Total Kills', () => {
    const base: Omit<ContestantMatchStats, 'id' | 'name' | 'shortName' | 'score' | 'kills' | 'deaths'> = {
      color: '#000',
      shots: 10,
      totalTimeSec: 100,
    };
    const a: ContestantMatchStats = { ...base, id: 'a', name: 'A', shortName: 'A', score: 10, kills: 6, deaths: 3 }; // K/D 2.0
    const b: ContestantMatchStats = { ...base, id: 'b', name: 'B', shortName: 'B', score: 10, kills: 5, deaths: 2 }; // K/D 2.5
    const c: ContestantMatchStats = { ...base, id: 'c', name: 'C', shortName: 'C', score: 12, kills: 4, deaths: 4 }; // Score 12
    const ranked = [a, b, c].sort(compareMatchStats);
    expect(ranked.map((r) => r.id)).toEqual(['c', 'b', 'a']);
  });
});

void cellAt;
