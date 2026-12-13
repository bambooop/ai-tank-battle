declare const process: {
  argv: string[];
  exit(code?: number): never;
};

import { TankSimulation } from '../src/engine/simulation.ts';
import { CONTEST_PROFILE, compareMatchStats, computeKdRatio } from '../src/engine/rules.ts';
import { LaikaBot } from '../src/bots/laika.ts';
import { EliteLaikaBot } from '../src/bots/elite-laika.ts';
import {
  ALL_BOTS,
  buildFourTankRoster,
  createEliteLaikaClone,
  createLaikaClone,
  getBotById,
} from '../src/bots/registry.ts';
import type { ContestantMatchStats, RoundEvent } from '../src/engine/types.ts';

function runHeadlessRound(sim: TankSimulation): void {
  while (!sim.getOutcome().finished) {
    sim.step();
  }
}

function cmdDuel(args: string[]): void {
  const useEliteBoss = args.includes('--elite');
  const pos = args.filter((a) => !a.startsWith('--'));
  const botId = pos[0] ?? 'gemini4neon';
  const rounds = Math.max(1, Number(pos[1] ?? 10) || 10);
  const baseSeed = Number(pos[2] ?? 202601) || 202601;

  const entry = getBotById(botId);
  if (!entry) {
    console.error(`Unknown bot "${botId}". Available: ${ALL_BOTS.map((b) => b.id).join(', ')}`);
    process.exit(1);
  }

  let challengerWins = 0;
  let laikaWins = 0;
  let draws = 0;
  let totalShots = 0;
  let totalDur = 0;
  let cAvgMs = 0;
  let lAvgMs = 0;
  const bossLabel = useEliteBoss ? 'Elite Laika' : 'Laika';

  console.log(`\n=== 第一关 · 闯关评测: ${entry.meta.name} vs ${bossLabel} (${rounds} 局, seed=${baseSeed}) ===\n`);

  for (let r = 0; r < rounds; r++) {
    const challenger = entry.id === 'laika'
      ? createLaikaClone('laika_challenger', 'Laika-Challenger', '#e87d2e')
      : entry.id === 'elite_laika' && useEliteBoss
      ? createEliteLaikaClone('elite_challenger', 'Elite-Challenger', '#06b6d4', '精英A')
      : entry.create();
    const laika = useEliteBoss ? new EliteLaikaBot() : new LaikaBot();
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
  const botsArg = args.find((a) => a.startsWith('--bots='));
  const selectedIds = botsArg
    ? botsArg
        .slice('--bots='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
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
    : buildFourTankRoster(selectedIds);

  const stats = new Map<string, ContestantMatchStats>();
  for (const p of roster) {
    stats.set(p.meta.id, {
      id: p.meta.id,
      name: p.meta.name,
      shortName: p.meta.shortName,
      color: p.meta.color,
      score: 0,
      wins: 0,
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
      s.score += t.kills * CONTEST_PROFILE.scoring.killPoints;
      if (out.winnerId === t.id) {
        s.wins = (s.wins ?? 0) + 1;
        s.score += CONTEST_PROFILE.scoring.survivorBonus;
      }
    }

    const winner = out.winnerId
      ? stats.get(out.winnerId)?.shortName ?? out.winnerId
      : out.timedOut
      ? '超时结束'
      : '同归于尽';
    console.log(`  第 ${String(r + 1).padStart(2)} 局 | ${winner.padEnd(18)} | 用时 ${out.duration.toFixed(1).padStart(5)}s`);
  }

  const ranked = Array.from(stats.values()).sort(compareMatchStats);

  console.log('\n==================== 全场数据 (第六期计分) ====================');
  console.log('选手                      | 总分 | 吃鸡 | 击杀 | 阵亡 |  K/D  | 击杀/开火');
  console.log('--------------------------+------+------+------+------+-------+----------');
  for (const s of ranked) {
    const kd = computeKdRatio(s.kills, s.deaths).toFixed(2);
    const rate = s.shots > 0 ? `${((s.kills / s.shots) * 100).toFixed(1)}%` : '0.0%';
    console.log(
      `${s.name.padEnd(25)} | ${String(s.score).padStart(4)} | ${String(s.wins ?? 0).padStart(4)} | ${String(s.kills).padStart(4)} | ${String(s.deaths).padStart(4)} | ${kd.padStart(5)} | ${rate.padStart(8)}`
    );
  }
  console.log('===============================================================');
  console.log('计分：击杀 +1 分 · 唯一存活 +2 分 · 同分排序：总分 -> K/D -> 总击杀\n');
}

function cmdSwarm(args: string[]): void {
  const isFfa = args.includes('--ffa');
  const useElite = args.includes('--elite');
  const useMixed = args.includes('--mixed');
  const friendlyFire = args.includes('--ff') || isFfa;
  const positional = args.filter((a) => !a.startsWith('--'));
  const botId = positional[0] ?? 'gemini4neon';
  const count = Math.max(2, Number(positional[1] ?? 20) || 20);
  const rounds = Math.max(1, Number(positional[2] ?? 10) || 10);
  const baseSeed = Number(positional[3] ?? 55500) || 55500;

  const entry = getBotById(botId);
  if (!entry) {
    console.error(`Unknown bot "${botId}". Available: ${ALL_BOTS.map((b) => b.id).join(', ')}`);
    process.exit(1);
  }

  const modeLabel = isFfa
    ? `1v${count} 内斗混战 (FFA)`
    : friendlyFire
    ? `1v${count} 不内斗专打 (真实流弹 FF=ON)`
    : `1v${count} 纯粹集火死斗 (无友伤 FF=OFF)`;

  console.log(`\n=== 极限压力评测 · ${entry.meta.name} ${modeLabel} (${rounds} 局, seed=${baseSeed}) ===\n`);

  let wins = 0;
  let totalKills = 0;
  let maxKills = 0;
  let totalDur = 0;
  let totalShots = 0;
  let totalPickups = 0;
  let totalSelfKills = 0;
  let totalAvgMs = 0;

  for (let r = 0; r < rounds; r++) {
    const hero =
      entry.id === 'laika'
        ? createLaikaClone('laika_hero', 'Laika-Hero', '#8f44d8')
        : entry.id === 'elite_laika'
        ? createEliteLaikaClone('elite_hero', 'Elite-Hero', '#06b6d4', '精英王')
        : entry.create();
    const hunters = Array.from({ length: count }, (_, idx) => {
      const isEliteHunter = useElite || (useMixed && idx % 4 === 0);
      return isEliteHunter
        ? createEliteLaikaClone(`elite_hunter_${idx + 1}`, `E${idx + 1}`, '#b91c1c', `E${idx + 1}`)
        : createLaikaClone(`hunter_${idx + 1}`, `L${idx + 1}`, '#333742');
    });
    const players = [hero, ...hunters];
    const teams: Record<string, string> | undefined = isFfa
      ? undefined
      : Object.fromEntries([
          [hero.meta.id, 'solo'],
          ...hunters.map((h) => [h.meta.id, 'hunters']),
        ]);

    const sim = new TankSimulation({
      seed: baseSeed + r * 313,
      roundIndex: r,
      players,
      maxDurationSec: 180,
      teams,
      friendlyFire,
    });

    let heroDeathTime = -1;
    let heroKiller: string | null = null;
    let heroPickups = 0;
    let heroShieldBreaks = 0;
    let hunterAliveAtDeath = count;
    let hunterNonHeroDeaths = 0;

    while (!sim.getOutcome().finished) {
      const evs: RoundEvent[] = sim.step();
      for (const ev of evs) {
        if (ev.type === 'pickup' && ev.tankId === hero.meta.id) heroPickups++;
        if (ev.type === 'shield_break' && ev.tankId === hero.meta.id) heroShieldBreaks++;
        if (ev.type === 'kill') {
          if (ev.victimId === hero.meta.id) {
            heroDeathTime = sim.time;
            heroKiller = ev.killerId;
            hunterAliveAtDeath = sim.getTanks().filter((t) => t.id !== hero.meta.id && t.alive).length;
          } else if (ev.killerId !== hero.meta.id) {
            hunterNonHeroDeaths++;
          }
        }
      }
    }

    const out = sim.getOutcome();
    const hTank = sim.getTanks().find((t) => t.id === hero.meta.id)!;
    const hStat = sim.getRunnerStats(hero.meta.id);
    const won = out.winnerId === hero.meta.id;
    if (won) wins++;
    const selfKill = heroKiller === hero.meta.id;
    if (selfKill) totalSelfKills++;

    totalKills += hTank.kills;
    if (hTank.kills > maxKills) maxKills = hTank.kills;
    totalDur += won ? out.duration : heroDeathTime >= 0 ? heroDeathTime : out.duration;
    totalShots += hTank.shots;
    totalPickups += heroPickups;
    totalAvgMs += hStat.avgMs;

    const statusStr = won ? '🏆 全歼获胜' : selfKill ? '💀 自杀阵亡' : `💥 阵亡(余${String(hunterAliveAtDeath).padStart(2)})`;
    const surv = won ? out.duration : heroDeathTime >= 0 ? heroDeathTime : out.duration;
    console.log(
      `  第 ${String(r + 1).padStart(2)} 局 | ${statusStr} | 击杀 ${String(hTank.kills).padStart(2)}/${count} | 存活 ${surv.toFixed(1).padStart(5)}s | 开火 ${String(hTank.shots).padStart(3)} | 道具 ${heroPickups} | 破盾 ${heroShieldBreaks} | 敌误伤 ${String(hunterNonHeroDeaths).padStart(2)} | ${hStat.avgMs.toFixed(2)}ms`
    );
  }

  console.log('\n--- 1v' + count + ' 汇总 ---');
  console.log(`  全歼胜率: ${wins}/${rounds} (${((wins / rounds) * 100).toFixed(1)}%)`);
  console.log(`  场均击杀: ${(totalKills / rounds).toFixed(2)}/${count} (单局最高 ${maxKills}/${count})`);
  console.log(`  平均存活: ${(totalDur / rounds).toFixed(1)}s | 总开火: ${totalShots} | 总捡道具: ${totalPickups} | 自杀: ${totalSelfKills}`);
  console.log(`  单帧平均耗时: ${(totalAvgMs / rounds).toFixed(2)}ms\n`);
}

const [, , sub, ...rest] = process.argv;
if (sub === 'duel') {
  cmdDuel(rest);
} else if (sub === 'tournament') {
  cmdTournament(rest);
} else if (sub === 'swarm') {
  cmdSwarm(rest);
} else {
  console.log('Usage:');
  console.log(`  npm run duel -- <${ALL_BOTS.map((b) => b.id).join('|')}> [rounds=10] [seed]`);
  console.log('  npm run tournament -- [rounds=10] [seed] [--laika-mirror]');
  console.log('  npm run swarm -- <bot> [count=20] [rounds=10] [seed] [--ff|--ffa]');
}
