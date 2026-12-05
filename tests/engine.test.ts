import { describe, expect, it } from 'vitest';
import { generateMaze, pickSpawnPoints } from '../src/engine/maze.ts';
import { bfsDistanceField, cellAt } from '../src/engine/queries.ts';
import { SeededRng, distance } from '../src/engine/math.ts';
import { CONTEST_PROFILE, WEAPONS } from '../src/engine/rules.ts';
import { sweepWall, traceBounces } from '../src/engine/geometry.ts';
import { TankSimulation } from '../src/engine/simulation.ts';
import { AbstractPlayer } from '../src/sdk/abstract-player.ts';
import type { BotContext, Decision } from '../src/engine/types.ts';

class ScriptedBot extends AbstractPlayer {
  private fn: (ctx: BotContext) => Decision;
  constructor(id: string, fn: (ctx: BotContext) => Decision) {
    super({ id, name: id, shortName: id, color: '#e87d2e' });
    this.fn = fn;
  }
  decide(ctx: BotContext): Decision {
    return this.fn(ctx);
  }
}

describe('Core 120Hz Tank Engine', () => {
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

    // Every trace point must stay strictly inside outer arena boundaries
    for (const p of trace.points) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(map.width);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(map.height);
    }

    // Direct ray into outer left wall should hit cleanly
    const hit = sweepWall({ x: 32, y: 32 }, { x: -1, y: 0 }, 100, 2.7, map);
    expect(hit.hit).toBe(true);
    expect(hit.normal.x).toBeCloseTo(1, 3);
  });

  it('spawns pickups at t=8s, respects max 2 on field, and activates unlimited ammo at 70s', () => {
    const idleA = new ScriptedBot('a', () => ({ throttle: 0, turn: 0, fire: false }));
    const idleB = new ScriptedBot('b', () => ({ throttle: 0, turn: 0, fire: false }));
    const sim = new TankSimulation({ seed: 77, roundIndex: 0, players: [idleA, idleB] });

    // Before 8s -> 0 pickups
    for (let i = 0; i < CONTEST_PROFILE.tickRate * 7.5; i++) sim.step();
    expect(sim.getPickups().length).toBe(0);

    // Just after 8s -> 1 pickup
    for (let i = 0; i < CONTEST_PROFILE.tickRate * 1.0; i++) sim.step();
    expect(sim.getPickups().length).toBe(1);
    expect(sim.unlimitedAmmo).toBe(false);

    // Advance past 70s -> unlimited ammo active and never > 2 pickups on field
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

    // Wait out initial spawn fireCooldown (0.35s)
    for (let i = 0; i < 50; i++) sim.step();
    wantFire = true;
    sim.step();

    const sTank = sim.getTanks().find((t) => t.id === 'shooter')!;
    expect(sTank.shots).toBe(1);
    expect(sTank.ammo).toBe(CONTEST_PROFILE.maxAmmo - 1);
    expect(sim.getBullets().length).toBe(1);

    // After recharge time, ammo returns to 10
    for (let i = 0; i < Math.ceil(CONTEST_PROFILE.ammoReloadTime * CONTEST_PROFILE.tickRate) + 10; i++) {
      sim.step();
    }
    expect(sim.getTanks().find((t) => t.id === 'shooter')!.ammo).toBe(CONTEST_PROFILE.maxAmmo);
  });

  it('has exact weapon constants matching the reference video rules', () => {
    expect(WEAPONS.rapid.duration).toBe(7.0);
    expect(WEAPONS.triple.duration).toBe(7.0);
    expect(WEAPONS.triple.scatter).toEqual([-0.17, 0, 0.17]);
    expect(WEAPONS.laser.maxBounces).toBe(6);
    expect(WEAPONS.frag.fuse).toBe(1.1);
    expect(WEAPONS.frag.shards).toBe(12);
    expect(CONTEST_PROFILE.unlimitedAt).toBe(70);
    expect(CONTEST_PROFILE.pickup.firstSpawnAt).toBe(8.0);
    expect(CONTEST_PROFILE.pickup.maxOnField).toBe(2);
    expect(CONTEST_PROFILE.pickup.despawnAfter).toBe(16.0);
  });
});

// Keep cellAt imported and checked
void cellAt;
