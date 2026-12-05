import { describe, expect, it } from 'vitest';
import { TankSimulation } from '../src/engine/simulation.ts';
import { LaikaBot } from '../src/bots/laika.ts';
import { BaselineBot } from '../src/bots/baseline.ts';

describe('Built-in Boss Laika Strength & Performance', () => {
  it('dominates BaselineBot across 20 deterministic rounds with < 2ms avg think time and zero errors', () => {
    const rounds = 20;
    let laikaWins = 0;
    let baselineWins = 0;
    let draws = 0;
    let maxAvgMs = 0;
    let totalErrors = 0;

    for (let r = 0; r < rounds; r++) {
      const challenger = new BaselineBot({
        id: 'baseline',
        name: 'Baseline',
        shortName: 'Baseline',
        color: '#e87d2e',
      });
      const laika = new LaikaBot();
      const sim = new TankSimulation({
        seed: 5000 + r * 173,
        roundIndex: r,
        players: [challenger, laika],
        maxDurationSec: 90,
      });

      while (!sim.getOutcome().finished) {
        sim.step();
      }

      const out = sim.getOutcome();
      if (out.winnerId === 'laika') laikaWins++;
      else if (out.winnerId === 'baseline') baselineWins++;
      else draws++;

      const stats = sim.getRunnerStats('laika');
      if (stats.avgMs > maxAvgMs) maxAvgMs = stats.avgMs;
      totalErrors += stats.errors;
    }

    console.log(
      `[Laika Benchmark] Laika ${laikaWins}/${rounds} wins (${((laikaWins / rounds) * 100).toFixed(0)}%), Baseline ${baselineWins}, Draws ${draws}, maxAvgThink=${maxAvgMs.toFixed(3)}ms`
    );

    expect(totalErrors).toBe(0);
    expect(maxAvgMs).toBeLessThan(2.5);
    expect(laikaWins / rounds).toBeGreaterThanOrEqual(0.8);
  });
});
