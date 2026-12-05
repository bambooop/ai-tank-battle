declare const process: {
  argv: string[];
  exit(code?: number): never;
};

import { TankSimulation } from '../src/engine/simulation.ts';
import { LaikaBot } from '../src/bots/laika.ts';
import {
  createLaikaClone,
  FOUR_CONTESTANTS,
  getBotById,
} from '../src/bots/registry.ts';
import type { ContestantMatchStats } from '../src/engine/types.ts';

function runHeadlessRound(sim: TankSimulation): void {
  while (!sim.getOutcome().finished) {
    sim.step();
  }
}

function cmdDuel(args: string[]): void {
  const botId = args[0] ?? 'claude';
  const rounds = Math.max(1, Number(args[1] ?? 10) || 10);
  const baseSeed = Number(args[2] ?? 202601) || 202601;

  const entry = getBotById(botId);
  if (!entry) {
    console.error(`Unknown bot "${botId}". Available: claude, gpt, gemini, deepseek, laika`);
    process.exit(1);
  }

  let challengerWins = 0;
  let laikaWins = 0;
  let draws = 0;
  let totalShots = 0;
  let totalDur = 0;
  let cAvgMs = 0;
  let lAvgMs = 0;

  console.log(`\n=== 第一关 · 闯关评测: ${entry.meta.name} vs Laika (${rounds} 局, seed=${baseSeed}) ===\n`);

  for (let r = 0; r < rounds; r++) {
    const challenger = entry.id === 'laika'
      ? createLaikaClone('laika_challenger', 'Laika-Challenger', '#e87d2e')
      : entry.create();
    const laika = new LaikaBot();
    const sim = new TankSimulation({
      seed: baseSeed + r * 137,
      roundIndex: r,
      players: [challenger, laika],
      maxDurationSec: 120,
    });

    runHeadlessRound(sim);
    const out = sim.getOutcome();
    const cTank = sim.getTanks().find((t) => t.id === challenger.meta.id)!;
    const lTank = sim.getTanks().find((t) => t.id === laika.meta.id)!;
    const cStat = sim.getRunnerStats(challenger.meta.id);
    const lStat = sim.getRunnerStats(laika.meta.id);

    totalShots += cTank.shots;
    totalDur += out.duration;
    cAvgMs += cStat.avgMs;
    lAvgMs += lStat.avgMs;

    let tag = '平局';
    if (out.winnerId === challenger.meta.id) {
      challengerWins++;
      tag = `${challenger.meta.shortName} 胜`;
    } else if (out.winnerId === laika.meta.id) {
      laikaWins++;
      tag = 'Laika 胜';
    } else {
      draws++;
    }

    console.log(
      `  第 ${String(r + 1).padStart(2)} 局 | ${tag.padEnd(18)} | 用时 ${out.duration.toFixed(1).padStart(5)}s | 开火 ${cTank.shots} vs ${lTank.shots} | 耗时 ${cStat.avgMs.toFixed(3)}ms / ${lStat.avgMs.toFixed(3)}ms`
    );
  }

  console.log('\n--- 汇总结果 ---');
  console.log(`  ${entry.meta.name}: ${challengerWins} 胜 (${((challengerWins / rounds) * 100).toFixed(1)}%)`);
  console.log(`  Laika: ${laikaWins} 胜 (${((laikaWins / rounds) * 100).toFixed(1)}%)`);
  console.log(`  平局: ${draws}`);
  console.log(`  平均单局时长: ${(totalDur / rounds).toFixed(1)}s | 挑战者总开火: ${totalShots}`);
  console.log(`  单帧平均思考耗时: 挑战者 ${(cAvgMs / rounds).toFixed(3)}ms | Laika ${(lAvgMs / rounds).toFixed(3)}ms\n`);
}

function cmdTournament(args: string[]): void {
  const isMirror = args.includes('--laika-mirror');
  const numericArgs = args.filter((a) => !a.startsWith('--'));
  const rounds = Math.max(1, Number(numericArgs[0] ?? 10) || 10);
  const baseSeed = Number(numericArgs[1] ?? 202610) || 202610;

  const roster = isMirror
    ? [
        createLaikaClone('laika_orange', 'Laika · 烈焰', '#e87d2e'),
        createLaikaClone('laika_white', 'Laika · 苍白', '#ffffff'),
        createLaikaClone('laika_purple', 'Laika · 幽紫', '#8f44d8'),
        createLaikaClone('laika_blue', 'Laika · 霜蓝', '#3485e6'),
      ]
    : FOUR_CONTESTANTS.map((c) => c.create());

  const stats = new Map<string, ContestantMatchStats>();
  for (const p of roster) {
    stats.set(p.meta.id, {
      id: p.meta.id,
      name: p.meta.name,
      shortName: p.meta.shortName,
      color: p.meta.color,
      score: 0,
      kills: 0,
      deaths: 0,
      shots: 0,
      totalTimeSec: 0,
    });
  }

  console.log(`\n=== 第二关 · 四人混战 (${rounds} 局, seed=${baseSeed}${isMirror ? ', 4x Laika' : ''}) ===\n`);

  for (let r = 0; r < rounds; r++) {
    const sim = new TankSimulation({
      seed: baseSeed + r * 251,
      roundIndex: r,
      players: roster,
      maxDurationSec: 120,
    });
    runHeadlessRound(sim);
    const out = sim.getOutcome();

    for (const t of sim.getTanks()) {
      const s = stats.get(t.id)!;
      s.kills += t.kills;
      s.deaths += t.deaths;
      s.shots += t.shots;
      s.totalTimeSec += out.duration;
      if (out.winnerId === t.id) s.score += 1;
    }

    const winner = out.winnerId ? stats.get(out.winnerId)?.shortName ?? out.winnerId : '平局';
    console.log(`  第 ${String(r + 1).padStart(2)} 局 | ${winner.padEnd(18)} | 用时 ${out.duration.toFixed(1).padStart(5)}s`);
  }

  const ranked = Array.from(stats.values()).sort((a, b) =>
    b.score !== a.score ? b.score - a.score : b.kills - a.kills
  );

  console.log('\n==================== 全场数据 ====================');
  console.log('选手                      | 得分 | 击杀 | 阵亡 | 开火 | 击杀/开火');
  console.log('--------------------------+------+------+------+------+----------');
  for (const s of ranked) {
    const rate = s.shots > 0 ? `${((s.kills / s.shots) * 100).toFixed(1)}%` : '0.0%';
    console.log(
      `${s.name.padEnd(25)} | ${String(s.score).padStart(4)} | ${String(s.kills).padStart(4)} | ${String(s.deaths).padStart(4)} | ${String(s.shots).padStart(4)} | ${rate.padStart(8)}`
    );
  }
  console.log('==================================================');
  console.log('注：开火 = 发射次数（含特殊武器），击杀不含自杀\n');
}

const [, , sub, ...rest] = process.argv;
if (sub === 'duel') {
  cmdDuel(rest);
} else if (sub === 'tournament') {
  cmdTournament(rest);
} else {
  console.log('Usage:');
  console.log('  npm run duel -- <claude|gpt|gemini|deepseek|laika> [rounds=10] [seed]');
  console.log('  npm run tournament -- [rounds=10] [seed] [--laika-mirror]');
}
