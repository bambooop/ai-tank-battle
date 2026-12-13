import { TankSimulation } from '../engine/simulation.ts';
import {
  ALL_WEAPON_TYPES,
  CONTEST_PROFILE,
  WEAPONS,
  WEAPON_SPAWN_TOTAL_WEIGHT,
  WEAPON_SPAWN_WEIGHTS,
  compareMatchStats,
  computeKdRatio,
} from '../engine/rules.ts';
import type { ContestantMatchStats } from '../engine/types.ts';
import { AbstractPlayer } from '../sdk/abstract-player.ts';
import { LaikaBot } from '../bots/laika.ts';
import {
  createInitialHumanInput,
  HumanPlayer,
  type HumanInputState,
} from '../bots/human-player.ts';
import {
  buildFourTankRoster,
  buildTwentyTankFfaRoster,
  buildTwentyTankHuntRoster,
  CONTESTANTS,
  createLaikaClone,
  LAIKA_ENTRY,
} from '../bots/registry.ts';
import { ArenaCanvasRenderer } from '../render/canvas-renderer.ts';
import { laikaSvg, tankSvg, weaponIconSvg } from '../render/icons.ts';
import { SoundEngine } from '../audio/sfx.ts';

type Screen =
  | 'lobby'
  | 'items_guide'
  | 'lineup'
  | 'arena'
  | 'duel_result'
  | 'gauntlet_summary'
  | 'final_stats';

type MatchMode =
  | 'human_vs_laika'
  | 'stage1_gauntlet'
  | 'stage2_royale'
  | 'ai_duel'
  | 'ffa20_royale'
  | 'hunt20_swarm'
  | 'human_royale'
  | 'laika_mirror';

interface DuelRecord {
  challengerName: string;
  challengerShort: string;
  challengerColor: string;
  challengerIsHuman?: boolean;
  challengerWon: boolean;
  laikaWon: boolean;
  isDraw: boolean;
  shots: number;
  duration: number;
}

export class TankBattleApp {
  private root: HTMLElement;
  private screen: Screen = 'lobby';
  private mode: MatchMode = 'stage2_royale';

  // Settings
  private speedMultiplier = 1;
  private paused = false;
  private showDebug = false;
  private showTouchControls = false;
  private baseSeed = Math.floor(Date.now() % 1000000);

  // Audio & Input
  private sfx = new SoundEngine();
  private humanInput: HumanInputState = createInitialHumanInput();
  private activeHumanPlayer: HumanPlayer | null = null;

  // Match State
  private players: AbstractPlayer[] = [];
  private activeTeams: Record<string, string> | undefined = undefined;
  private activeFriendlyFire = true;
  private activeTargetIds = new Set<string>();
  private selectedSwarmIds: string[] = CONTESTANTS.map((c) => c.id);
  private swarmModelsAllied = true;
  private selectedRoyaleIds: string[] = CONTESTANTS.slice(0, 4).map((c) => c.id);
  private selectedHumanOpponents: string[] = [
    ...CONTESTANTS.slice(0, 2).map((c) => c.id),
    'laika',
  ];
  private selectedDuelIds: [string, string] = [
    CONTESTANTS[0]?.id ?? 'laika',
    CONTESTANTS[1]?.id ?? 'laika',
  ];
  private statsMap: Map<string, ContestantMatchStats> = new Map();
  private currentRound = 1;
  private totalRounds = 10;
  private gauntletIndex = 0;
  private duelRecords: DuelRecord[] = [];
  private lastDuelRecord: DuelRecord | null = null;

  // Live Simulation & RAF Loop
  private sim: TankSimulation | null = null;
  private renderer: ArenaCanvasRenderer | null = null;
  private rafId: number | null = null;
  private lastFrameMs = 0;
  private accumulator = 0;
  private bannerText: string | null = null;
  private bannerTimer: number | null = null;
  private hudTickCounter = 0;
  private lastSwarmHudSig = '';

  constructor(root: HTMLElement) {
    this.root = root;
    this.showTouchControls =
      typeof window !== 'undefined' &&
      ('ontouchstart' in window || navigator.maxTouchPoints > 0);
    this.bindGlobalKeyboard();
    this.renderScreen();
  }

  private bindGlobalKeyboard(): void {
    const unlock = () => this.sfx.unlock();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', (e) => {
      unlock();
      if (this.screen !== 'arena') return;
      const code = e.code;
      if (code === 'KeyW' || code === 'ArrowUp') {
        this.humanInput.up = true;
        e.preventDefault();
      } else if (code === 'KeyS' || code === 'ArrowDown') {
        this.humanInput.down = true;
        e.preventDefault();
      } else if (code === 'KeyA' || code === 'ArrowLeft') {
        this.humanInput.left = true;
        e.preventDefault();
      } else if (code === 'KeyD' || code === 'ArrowRight') {
        this.humanInput.right = true;
        e.preventDefault();
      } else if (code === 'Space' || code === 'KeyJ' || code === 'Enter') {
        this.humanInput.fire = true;
        this.activeHumanPlayer?.queueFire();
        e.preventDefault();
      } else if (code === 'KeyP') {
        this.togglePause();
      }
    });

    window.addEventListener('keyup', (e) => {
      const code = e.code;
      if (code === 'KeyW' || code === 'ArrowUp') this.humanInput.up = false;
      else if (code === 'KeyS' || code === 'ArrowDown') this.humanInput.down = false;
      else if (code === 'KeyA' || code === 'ArrowLeft') this.humanInput.left = false;
      else if (code === 'KeyD' || code === 'ArrowRight') this.humanInput.right = false;
      else if (code === 'Space' || code === 'KeyJ' || code === 'Enter') this.humanInput.fire = false;
    });
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.bannerTimer !== null) {
      window.clearTimeout(this.bannerTimer);
      this.bannerTimer = null;
    }
  }

  private startMode(mode: MatchMode): void {
    this.sfx.unlock();
    this.stopLoop();
    this.mode = mode;
    this.paused = false;
    this.baseSeed = (this.baseSeed + 7919) % 999999;
    this.duelRecords = [];
    this.lastDuelRecord = null;
    this.gauntletIndex = 0;
    this.activeTeams = undefined;
    this.activeFriendlyFire = true;
    this.activeTargetIds.clear();

    if (mode === 'human_vs_laika') {
      this.totalRounds = 3;
      this.currentRound = 1;
      const human = new HumanPlayer(this.humanInput);
      this.activeHumanPlayer = human;
      this.setupRoster([human, new LaikaBot()]);
      this.launchRound();
      return;
    }

    if (mode === 'stage1_gauntlet') {
      this.totalRounds = 1;
      this.currentRound = 1;
      this.activeHumanPlayer = null;
      this.startGauntletDuel(0);
      return;
    }

    if (mode === 'stage2_royale') {
      this.totalRounds = 10;
      this.currentRound = 1;
      this.activeHumanPlayer = null;
      this.rebuildRoyaleLineup();
      this.screen = 'lineup';
      this.renderScreen();
      return;
    }

    if (mode === 'ai_duel') {
      this.totalRounds = 10;
      this.currentRound = 1;
      this.activeHumanPlayer = null;
      this.rebuildDuelLineup();
      this.screen = 'lineup';
      this.renderScreen();
      return;
    }

    if (mode === 'ffa20_royale' || mode === 'hunt20_swarm') {
      this.totalRounds = 5;
      this.currentRound = 1;
      this.activeHumanPlayer = null;
      this.rebuildSwarmLineup();
      this.screen = 'lineup';
      this.renderScreen();
      return;
    }

    if (mode === 'human_royale') {
      this.totalRounds = 5;
      this.currentRound = 1;
      const human = new HumanPlayer(this.humanInput);
      this.activeHumanPlayer = human;
      this.rebuildHumanRoyaleLineup();
      this.screen = 'lineup';
      this.renderScreen();
      return;
    }

    if (mode === 'laika_mirror') {
      this.totalRounds = 5;
      this.currentRound = 1;
      this.activeHumanPlayer = null;
      this.setupRoster([
        createLaikaClone('laika_orange', 'Laika · 烈焰', '#e87d2e'),
        createLaikaClone('laika_white', 'Laika · 苍白', '#ffffff'),
        createLaikaClone('laika_purple', 'Laika · 幽紫', '#8f44d8'),
        createLaikaClone('laika_blue', 'Laika · 霜蓝', '#3485e6'),
      ]);
      this.screen = 'lineup';
      this.renderScreen();
    }
  }

  private startGauntletDuel(index: number): void {
    this.gauntletIndex = index;
    this.currentRound = 1;
    this.totalRounds = 1;
    const challenger = CONTESTANTS[index].create();
    this.setupRoster([challenger, new LaikaBot()]);
    this.launchRound();
  }

  private rebuildRoyaleLineup(): void {
    const pool = [...CONTESTANTS, LAIKA_ENTRY];
    const validIds = this.selectedRoyaleIds.filter((id) => pool.some((c) => c.id === id)).slice(0, 4);
    if (validIds.length === 0 && pool.length > 0) {
      validIds.push(pool[0].id);
    }
    this.selectedRoyaleIds = validIds;
    this.setupRoster(buildFourTankRoster(validIds));
  }

  private rebuildHumanRoyaleLineup(): void {
    const human = this.activeHumanPlayer ?? new HumanPlayer(this.humanInput);
    this.activeHumanPlayer = human;
    const pool = [...CONTESTANTS, LAIKA_ENTRY];
    const validIds = this.selectedHumanOpponents.filter((id) => pool.some((c) => c.id === id)).slice(0, 3);
    if (validIds.length === 0) validIds.push('laika');
    this.selectedHumanOpponents = validIds;
    const aiOpponents: AbstractPlayer[] = [];
    const usedIds = new Set<string>();
    for (const id of validIds) {
      const entry = pool.find((x) => x.id === id);
      if (!entry || usedIds.has(entry.id)) continue;
      usedIds.add(entry.id);
      aiOpponents.push(entry.create());
    }
    const fillers: Array<[string, string, string]> = [
      ['laika', 'Laika', '#333742'],
      ['laika_orange', 'Laika · 烈焰', '#e87d2e'],
      ['laika_blue', 'Laika · 霜蓝', '#3485e6'],
    ];
    for (const [id, name, color] of fillers) {
      if (aiOpponents.length >= 3) break;
      if (usedIds.has(id)) continue;
      usedIds.add(id);
      aiOpponents.push(id === 'laika' ? new LaikaBot() : createLaikaClone(id, name, color));
    }
    this.setupRoster([human, ...aiOpponents]);
  }

  private rebuildDuelLineup(): void {
    const pool = [...CONTESTANTS, LAIKA_ENTRY];
    const [aId, bId] = this.selectedDuelIds;
    const entryA = pool.find((x) => x.id === aId) ?? pool[0];
    const entryB = pool.find((x) => x.id === bId && x.id !== entryA.id) ?? pool.find((x) => x.id !== entryA.id) ?? LAIKA_ENTRY;
    this.selectedDuelIds = [entryA.id, entryB.id];
    this.setupRoster([entryA.create(), entryB.create()]);
  }

  private rebuildSwarmLineup(): void {
    const validIds = this.selectedSwarmIds.filter((id) => CONTESTANTS.some((c) => c.id === id));
    if (validIds.length === 0 && CONTESTANTS.length > 0) {
      validIds.push(CONTESTANTS[0].id);
    }
    this.selectedSwarmIds = validIds;
    const ally = this.swarmModelsAllied && validIds.length >= 2;
    const built =
      this.mode === 'hunt20_swarm'
        ? buildTwentyTankHuntRoster(validIds, ally)
        : buildTwentyTankFfaRoster(validIds, ally);
    this.activeTeams = built.teams;
    this.activeFriendlyFire = true;
    this.activeTargetIds = new Set(built.targetIds);
    this.setupRoster(built.players);
  }

  private setupRoster(players: AbstractPlayer[]): void {
    this.players = players;
    this.statsMap.clear();
    for (const p of players) {
      this.statsMap.set(p.meta.id, {
        id: p.meta.id,
        name: p.meta.name,
        shortName: p.meta.shortName,
        color: p.meta.color,
        isBoss: p.meta.isBoss,
        isHuman: p.meta.isHuman,
        score: 0,
        wins: 0,
        kills: 0,
        deaths: 0,
        shots: 0,
        totalTimeSec: 0,
      });
    }
  }

  private launchRound(): void {
    this.stopLoop();
    this.bannerText = null;
    this.accumulator = 0;
    this.hudTickCounter = 0;
    this.lastSwarmHudSig = '';

    this.sim = new TankSimulation({
      seed: this.baseSeed + this.gauntletIndex * 97 + this.currentRound * 131,
      roundIndex: this.currentRound - 1,
      players: this.players,
      teams: this.activeTeams,
      friendlyFire: this.activeFriendlyFire,
    });

    this.screen = 'arena';
    this.renderScreen();

    const canvas = this.root.querySelector<HTMLCanvasElement>('#arenaCanvas');
    if (canvas) {
      this.renderer = new ArenaCanvasRenderer(canvas);
      this.renderer.showDebug = this.showDebug;
      this.renderer.render(this.sim);
    }

    this.lastFrameMs = performance.now();
    this.rafId = requestAnimationFrame((ts) => this.loop(ts));
  }

  private loop(nowMs: number): void {
    if (this.screen !== 'arena' || !this.sim || !this.renderer) return;

    const rawDt = Math.min(0.05, Math.max(0, (nowMs - this.lastFrameMs) / 1000));
    this.lastFrameMs = nowMs;

    if (!this.paused && !this.sim.getOutcome().finished) {
      const effectiveSpeed = this.activeHumanPlayer ? 1 : this.speedMultiplier;
      this.accumulator += rawDt * effectiveSpeed;
      const stepDt = CONTEST_PROFILE.dt;
      let steps = 0;
      const baseCap = this.players.length > 6 ? 4 : 8;
      const maxSteps = Math.max(baseCap, Math.ceil(effectiveSpeed * baseCap));

      while (this.accumulator >= stepDt && steps < maxSteps) {
        const events = this.sim.step();
        this.renderer.ingestEvents(events);
        this.renderer.updateParticles(stepDt);
        this.sfx.playEvents(events);
        this.accumulator -= stepDt;
        steps++;

        if (this.sim.getOutcome().finished) {
          this.handleRoundFinished();
          break;
        }
      }
    } else {
      this.renderer.updateParticles(rawDt);
    }

    this.renderer.showDebug = this.showDebug;
    this.renderer.render(this.sim);

    this.hudTickCounter++;
    if (this.hudTickCounter % 3 === 0) {
      this.updateLiveHud();
    }

    this.rafId = requestAnimationFrame((ts) => this.loop(ts));
  }

  private handleRoundFinished(): void {
    if (!this.sim) return;
    const outcome = this.sim.getOutcome();

    // Accumulate round statistics (Episode 6 scoring: +1 per enemy kill, +2 sole survivor bonus;
    // 120s timeout or mutual kill still awards all kill points with no +2 survivor bonus)
    for (const t of this.sim.getTanks()) {
      const st = this.statsMap.get(t.id);
      if (!st) continue;
      st.kills += t.kills;
      st.deaths += t.deaths;
      st.shots += t.shots;
      st.totalTimeSec += outcome.duration;
      st.score += t.kills * CONTEST_PROFILE.scoring.killPoints;
      if (outcome.winnerId === t.id) {
        st.wins = (st.wins ?? 0) + 1;
        st.score += CONTEST_PROFILE.scoring.survivorBonus;
      }
    }

    const winnerTank = outcome.winnerId
      ? this.sim.getTanks().find((t) => t.id === outcome.winnerId)
      : null;

    if (outcome.winnerTeam === 'models_ally') {
      const aliveAllies = this.sim
        .getTanks()
        .filter((t) => t.alive && this.activeTeams?.[t.id] === 'models_ally');
      for (const tid of this.activeTargetIds) {
        if (tid !== outcome.winnerId) {
          const st = this.statsMap.get(tid);
          if (st) {
            st.wins = (st.wins ?? 0) + 1;
            st.score += CONTEST_PROFILE.scoring.survivorBonus;
          }
        }
      }
      const names = aliveAllies.map((t) => t.shortName).join(' + ');
      this.bannerText =
        aliveAllies.length >= 2
          ? `模型联军 获胜 +2！（${names}）`
          : `${winnerTank ? winnerTank.name : names || '模型联军'} 率联军突围 +2！`;
    } else if (!winnerTank && outcome.winnerTeam === 'hunters') {
      const aliveHunters = this.sim
        .getTanks()
        .filter((t) => t.alive && this.activeTeams?.[t.id] === 'hunters')
        .sort((a, b) => b.kills - a.kills);
      if (aliveHunters[0]) {
        const mvp = this.statsMap.get(aliveHunters[0].id);
        if (mvp) {
          mvp.wins = (mvp.wins ?? 0) + 1;
          mvp.score += CONTEST_PROFILE.scoring.survivorBonus;
        }
      }
      this.bannerText = `围剿军团 获胜（剩余 ${aliveHunters.length} 台）`;
    } else if (outcome.timedOut) {
      this.bannerText = '120 秒超时结束（击杀照常计分）';
    } else if (winnerTank && this.mode === 'hunt20_swarm' && this.activeTargetIds.has(winnerTank.id)) {
      this.bannerText = `${winnerTank.name} 突出重围 +2！`;
    } else {
      this.bannerText = winnerTank ? `${winnerTank.name} 唯一存活 +2` : '同归于尽（击杀照常计分）';
    }
    this.updateLiveHud();
    const bannerEl = this.root.querySelector<HTMLElement>('#roundBanner');
    if (bannerEl) {
      bannerEl.textContent = this.bannerText;
      bannerEl.style.display = 'block';
    }

    // Schedule transition to next round or summary screen
    const delayMs = this.mode === 'stage1_gauntlet' ? 1650 : 2100;
    this.bannerTimer = window.setTimeout(() => {
      if (this.mode === 'stage1_gauntlet') {
        const challenger = this.players[0];
        const cTank = this.sim?.getTanks().find((t) => t.id === challenger.meta.id);
        const rec: DuelRecord = {
          challengerName: challenger.meta.name,
          challengerShort: challenger.meta.shortName,
          challengerColor: challenger.meta.color,
          challengerIsHuman: challenger.meta.isHuman,
          challengerWon: outcome.winnerId === challenger.meta.id,
          laikaWon: outcome.winnerId === 'laika',
          isDraw: outcome.isDraw,
          shots: cTank?.shots ?? 0,
          duration: outcome.duration,
        };
        this.duelRecords.push(rec);
        this.lastDuelRecord = rec;
        this.stopLoop();
        this.screen = 'duel_result';
        this.renderScreen();
        return;
      }

      if (this.currentRound < this.totalRounds) {
        this.currentRound++;
        this.launchRound();
      } else {
        this.stopLoop();
        this.screen = 'final_stats';
        this.renderScreen();
      }
    }, delayMs);
  }

  private togglePause(): void {
    this.paused = !this.paused;
    const btn = this.root.querySelector<HTMLButtonElement>('#btnPause');
    if (btn) btn.textContent = this.paused ? '▶ 继续' : '⏸ 暂停';
  }

  private cycleSpeed(): void {
    const speeds = [0.5, 1, 2, 4];
    const idx = speeds.indexOf(this.speedMultiplier);
    this.speedMultiplier = speeds[(idx + 1) % speeds.length];
    const btn = this.root.querySelector<HTMLButtonElement>('#btnSpeed');
    if (btn) btn.textContent = `⏩ ${this.speedMultiplier}x`;
  }

  private updateLiveHud(): void {
    if (!this.sim) return;
    const tanks = this.sim.getTanks();
    const clockEl = this.root.querySelector<HTMLElement>('#roundClock');
    if (clockEl) {
      const s = Math.floor(this.sim.time);
      const mm = String(Math.floor(s / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      clockEl.textContent = `${mm}:${ss}`;
    }

    // Find current leading live score (> 0) for red highlight
    const roundDone = this.sim.getOutcome().finished;
    let maxScore = 0;
    for (const t of tanks) {
      const st = this.statsMap.get(t.id);
      const liveScore = (st?.score ?? 0) + (roundDone ? 0 : t.kills * CONTEST_PROFILE.scoring.killPoints);
      if (liveScore > maxScore) maxScore = liveScore;
    }

    const isSwarmHud = tanks.length > 6;
    if (isSwarmHud) {
      const aliveEl = this.root.querySelector<HTMLElement>('#swarmAliveNum');
      if (aliveEl) {
        if (this.mode === 'hunt20_swarm') {
          const totalHunters = tanks.filter((t) => this.activeTeams?.[t.id] === 'hunters').length;
          const aliveHunters = tanks.filter((t) => t.alive && this.activeTeams?.[t.id] === 'hunters').length;
          aliveEl.textContent = `${aliveHunters} / ${totalHunters}`;
        } else {
          const aliveCount = tanks.filter((t) => t.alive).length;
          aliveEl.textContent = `${aliveCount} / ${tanks.length}`;
        }
      }

      const ranked = tanks
        .map((t) => {
          const st = this.statsMap.get(t.id);
          const liveKills = roundDone ? 0 : t.kills;
          return {
            t,
            score: (st?.score ?? 0) + liveKills * CONTEST_PROFILE.scoring.killPoints,
            totalKills: (st?.kills ?? 0) + liveKills,
          };
        })
        .sort((a, b) => b.score - a.score || b.totalKills - a.totalKills || (b.t.alive ? 1 : 0) - (a.t.alive ? 1 : 0));

      // Update hero bottom slot
      const hero = tanks[0];
      if (hero) {
        const st = this.statsMap.get(hero.id);
        const score = (st?.score ?? 0) + (roundDone ? 0 : hero.kills * CONTEST_PROFILE.scoring.killPoints);
        const slot = this.root.querySelector<HTMLElement>(`[data-hud-id="${hero.id}"]`);
        if (slot) {
          slot.classList.toggle('dead', !hero.alive);
          const scoreEl = slot.querySelector<HTMLElement>('.hud-score');
          if (scoreEl) {
            scoreEl.textContent = String(score);
            scoreEl.classList.toggle('leader', maxScore > 0 && score === maxScore);
          }
          const segs = slot.querySelectorAll<HTMLElement>('.ammo-seg');
          const filledCount = this.sim.unlimitedAmmo ? CONTEST_PROFILE.maxAmmo : hero.ammo;
          segs.forEach((seg, idx) => {
            const fromBottom = CONTEST_PROFILE.maxAmmo - 1 - idx;
            const isFilled = fromBottom < filledCount;
            seg.classList.toggle('filled', isFilled && !this.sim!.unlimitedAmmo);
            seg.classList.toggle('unlimited', this.sim!.unlimitedAmmo);
          });
        }
      }

      // Only re-render leaderboard SVG DOM when kills/score/alive state actually changes!
      const sig = ranked.map((x) => `${x.t.id}:${x.t.alive ? 1 : 0}:${x.totalKills}:${x.score}`).join('|');
      if (sig === this.lastSwarmHudSig) return;
      this.lastSwarmHudSig = sig;

      // Top-4 compact leaders strip in bottom HUD
      const leadersEl = this.root.querySelector<HTMLElement>('#swarmLeaders');
      if (leadersEl) {
        leadersEl.innerHTML = ranked
          .slice(0, 4)
          .map(({ t, score, totalKills }) => {
            const icon = t.isBoss ? laikaSvg(24) : tankSvg(t.color, 24);
            const isHero = this.activeTargetIds.has(t.id);
            return `
              <div class="swarm-leader-chip ${!t.alive ? 'dead' : ''} ${isHero ? 'hero' : ''}">
                ${icon}
                <div class="swarm-leader-meta">
                  <div class="swarm-leader-name">${t.name}</div>
                  <div class="swarm-leader-stat">${totalKills}杀 · ${score}分</div>
                </div>
              </div>
            `;
          })
          .join('');
      }

      // Right sidebar Top-10 live kill leaderboard (always keeps target models visible!)
      const killListEl = this.root.querySelector<HTMLElement>('#swarmKillList');
      if (killListEl) {
        const top10 = ranked.slice(0, 10);
        for (const tid of this.activeTargetIds) {
          if (!top10.some((x) => x.t.id === tid)) {
            const entry = ranked.find((x) => x.t.id === tid);
            if (entry) top10[top10.length - 1] = entry;
          }
        }
        killListEl.innerHTML = top10
          .map(({ t, totalKills }) => {
            const icon = t.isBoss ? laikaSvg(18) : tankSvg(t.color, 18);
            const isHero = this.activeTargetIds.has(t.id);
            return `
              <div class="kill-item ${!t.alive ? 'dead' : ''} ${isHero ? 'hero' : ''}">
                <div class="kill-badge">${icon}</div>
                <div class="kill-tag">${isHero ? t.shortName : t.shortName}</div>
                <div class="kill-count">${totalKills}</div>
              </div>
            `;
          })
          .join('');
      }
      return;
    }

    for (const t of tanks) {
      const st = this.statsMap.get(t.id);
      const liveKills = roundDone ? 0 : t.kills;
      const totalKills = (st?.kills ?? 0) + liveKills;
      const score = (st?.score ?? 0) + liveKills * CONTEST_PROFILE.scoring.killPoints;

      // Right sidebar kills
      const killRow = this.root.querySelector<HTMLElement>(`[data-kill-id="${t.id}"]`);
      if (killRow) {
        killRow.classList.toggle('dead', !t.alive);
        const cnt = killRow.querySelector<HTMLElement>('.kill-count');
        if (cnt) cnt.textContent = String(totalKills);
      }

      // Bottom HUD slot
      const slot = this.root.querySelector<HTMLElement>(`[data-hud-id="${t.id}"]`);
      if (slot) {
        slot.classList.toggle('dead', !t.alive);
        const scoreEl = slot.querySelector<HTMLElement>('.hud-score');
        if (scoreEl) {
          scoreEl.textContent = String(score);
          scoreEl.classList.toggle('leader', maxScore > 0 && score === maxScore);
        }

        const segs = slot.querySelectorAll<HTMLElement>('.ammo-seg');
        const filledCount = this.sim.unlimitedAmmo ? CONTEST_PROFILE.maxAmmo : t.ammo;
        segs.forEach((seg, idx) => {
          // Bars fill from bottom (idx 9) to top (idx 0) matching video!
          const fromBottom = CONTEST_PROFILE.maxAmmo - 1 - idx;
          const isFilled = fromBottom < filledCount;
          seg.classList.toggle('filled', isFilled && !this.sim!.unlimitedAmmo);
          seg.classList.toggle('unlimited', this.sim!.unlimitedAmmo);
        });
      }
    }
  }

  private renderScreen(): void {
    switch (this.screen) {
      case 'lobby':
        this.renderLobby();
        break;
      case 'items_guide':
        this.renderItemsGuide();
        break;
      case 'lineup':
        this.renderLineup();
        break;
      case 'arena':
        this.renderArena();
        break;
      case 'duel_result':
        this.renderDuelResult();
        break;
      case 'gauntlet_summary':
        this.renderGauntletSummary();
        break;
      case 'final_stats':
        this.renderFinalStats();
        break;
    }
  }

  private renderLobby(): void {
    this.root.innerHTML = `
      <div class="editorial-screen">
        <div class="top-bar-accent"></div>
        <div class="editorial-kicker">ACT 01 · 1:1 复刻版</div>
        <div class="editorial-header-row">
          <div>
            <h1 class="editorial-title">AI 坦克大乱斗</h1>
            <p class="editorial-sub">
              120Hz 固定步长迷宫弹道反弹竞技场 · 11 种道具（含神圣护盾/迷彩/磁场/电磁炮与激光蓄力/破片遥控引爆）· 击杀 +1 分 / 唯一存活 +2 分 · 内置机械猎犬 Boss <strong>Laika</strong> 与标准 <code>AbstractPlayer</code> SDK。
            </p>
          </div>
          <div class="ghost-num">01</div>
        </div>

        <div class="mode-grid">
          <button class="mode-card featured" data-mode="human_vs_laika">
            <div class="mode-card-top">
              <span class="mode-tag">亲自挑战 BOSS</span>
              <span style="font-size:12px;color:#8a8e9c;">3 局</span>
            </div>
            <div class="mode-title">我 vs Laika 单挑</div>
            <div class="mode-desc">
              操控绿色「我」号坦克直面内置机械猎犬 Laika。键盘 WASD/方向键+空格，手机自动显示虚拟摇杆。
            </div>
            <div class="mode-icons">
              ${tankSvg('#2ecc71', 36)}
              <span style="font-weight:900;color:#8a8e9c;margin:0 4px;">VS</span>
              ${laikaSvg(38)}
            </div>
          </button>

          <button class="mode-card" data-mode="stage1_gauntlet">
            <div class="mode-card-top">
              <span class="mode-tag">第一关 · 闯关</span>
              <span style="font-size:12px;color:#8a8e9c;">一局定输赢</span>
            </div>
            <div class="mode-title">${CONTESTANTS.length === 1 ? `${CONTESTANTS[0].meta.shortName} 单挑 Laika` : 'AI 选手轮流单挑 Laika'}</div>
            <div class="mode-desc">
              1:1 复刻视频第一关赛程：已注册的实战 AI 选手（当前：${CONTESTANTS.map((c) => c.meta.shortName).join('、')}）迎战守关 Boss Laika，赛后生成「闯关成绩」。
            </div>
            <div class="mode-icons">
              ${CONTESTANTS.map((c) => tankSvg(c.meta.color, 34)).join('')}
              <span style="font-weight:900;color:#8a8e9c;margin:0 4px;">VS</span>
              ${laikaSvg(36)}
            </div>
          </button>

          <button class="mode-card" data-mode="stage2_royale">
            <div class="mode-card-top">
              <span class="mode-tag">第二关 · 混战</span>
              <span style="font-size:12px;color:#8a8e9c;">共 10 局</span>
            </div>
            <div class="mode-title">${CONTESTANTS.length === 1 ? `${CONTESTANTS[0].meta.shortName} vs 3× Laika 混战` : '四人 AI 10 局大乱斗'}</div>
            <div class="mode-desc">
              1:1 复刻视频第二关：可自由挑选任意 4 位模型同场 10 局混战（缺额自动由 Laika 补位），击杀 +1 分、唯一存活 +2 分，结束后展示「全场数据」。
            </div>
            <div class="mode-icons">
              ${buildFourTankRoster(this.selectedRoyaleIds).map((p) => (p.meta.isBoss ? laikaSvg(34) : tankSvg(p.meta.color, 32))).join('')}
            </div>
          </button>

          ${
            CONTESTANTS.length >= 2
              ? `
          <button class="mode-card featured" data-mode="ai_duel">
            <div class="mode-card-top">
              <span class="mode-tag">巅峰单挑 · 1v1</span>
              <span style="font-size:12px;color:#8a8e9c;">共 10 局</span>
            </div>
            <div class="mode-title">AI 巅峰 1v1 单挑</div>
            <div class="mode-desc">
              任选两位实战 AI 模型（${CONTESTANTS.map((c) => c.meta.shortName).join(' / ')} / Laika）正面 1v1 单挑 10 局！
            </div>
            <div class="mode-icons">
              ${CONTESTANTS.slice(0, 3).map((c) => tankSvg(c.meta.color, 32)).join('')}
            </div>
          </button>`
              : ''
          }

          <button class="mode-card featured" data-mode="ffa20_royale">
            <div class="mode-card-top">
              <span class="mode-tag">极限吃鸡 · 不分敌我</span>
              <span style="font-size:12px;color:#8a8e9c;">共 5 局</span>
            </div>
            <div class="mode-title">20人绝命大乱斗</div>
            <div class="mode-desc">
              20 台坦克同场不分敌我自由混战（${CONTESTANTS.map((c) => c.meta.shortName).join('、')} + ${Math.max(0, 20 - CONTESTANTS.length)} 台各色 Laika 全员互打、无阵营），击杀 +1 分、唯一存活 +2 分！
            </div>
            <div class="mode-icons">
              ${CONTESTANTS.slice(0, 3).map((c) => tankSvg(c.meta.color, 32)).join('')}
              ${tankSvg('#e87d2e', 28)}
              ${tankSvg('#3485e6', 28)}
              <span class="mode-icons-extra">+${Math.max(0, 20 - Math.min(3, CONTESTANTS.length) - 2)}</span>
            </div>
          </button>

          <button class="mode-card featured" data-mode="hunt20_swarm">
            <div class="mode-card-top">
              <span class="mode-tag">终极围剿 · 友伤开启</span>
              <span style="font-size:12px;color:#8a8e9c;">共 5 局</span>
            </div>
            <div class="mode-title">20人猎杀围剿</div>
            <div class="mode-desc">
              ${Math.max(1, 20 - CONTESTANTS.length)} 台猎犬结盟专攻 ${CONTESTANTS.map((c) => c.meta.shortName).join('、')}（自动包含后续新增模型），但全场所有坦克的子弹、激光与地雷依旧互相伤害！
            </div>
            <div class="mode-icons">
              ${CONTESTANTS.slice(0, 3).map((c) => tankSvg(c.meta.color, 32)).join('')}
              <span style="font-weight:900;color:#d6453a;margin:0 4px;">VS</span>
              ${laikaSvg(30)}
              ${tankSvg('#e87d2e', 28)}
              ${tankSvg('#e03131', 28)}
              <span class="mode-icons-extra">×${Math.max(1, 20 - CONTESTANTS.length)}</span>
            </div>
          </button>

          <button class="mode-card" data-mode="laika_mirror">
            <div class="mode-card-top">
              <span class="mode-tag">AI 风格鉴赏</span>
              <span style="font-size:12px;color:#8a8e9c;">5 局</span>
            </div>
            <div class="mode-title">4× Laika 猎犬内战</div>
            <div class="mode-desc">
              四只内置 Laika 同场互飙反弹冷枪与极限侧步闪避，推荐开启「AI 调试射线」观赏极简几何算法的杀伤力。
            </div>
            <div class="mode-icons">
              ${laikaSvg(34)}
              ${tankSvg('#e87d2e', 30)}
              ${tankSvg('#8f44d8', 30)}
              ${tankSvg('#3485e6', 30)}
            </div>
          </button>

          <button class="mode-card" data-mode="human_royale">
            <div class="mode-card-top">
              <span class="mode-tag">玩家混战</span>
              <span style="font-size:12px;color:#8a8e9c;">5 局</span>
            </div>
            <div class="mode-title">我 + 3× 自定义 AI 混战</div>
            <div class="mode-desc">
              亲自加入 20×10 迷宫四人混战，可自由挑选任意 3 位 AI 对手（含 Trinity Fusion、GPT 6.3、Opus 5.5 等）争夺十一种道具。
            </div>
            <div class="mode-icons">
              ${tankSvg('#2ecc71', 32)}
              ${CONTESTANTS.slice(0, 2).map((c) => tankSvg(c.meta.color, 32)).join('')}
              ${laikaSvg(34)}
            </div>
          </button>
        </div>

        <div class="lobby-footer">
          <div class="lobby-controls">
            <button class="btn btn-outline" id="btnItemsGuide">11 十一种道具图鉴</button>
            <button class="toggle-chip ${this.showDebug ? 'active' : ''}" id="btnToggleDebug">
              ${this.showDebug ? '✓' : '○'} AI 调试射线（观察反弹/躲弹）
            </button>
            <button class="toggle-chip ${this.showTouchControls ? 'active' : ''}" id="btnToggleTouch">
              ${this.showTouchControls ? '✓' : '○'} 虚拟摇杆
            </button>
          </div>
          <div class="sdk-hint">
            CLI 评测：<code>npm run duel -- gemini4neon 20</code> · 规范见 <code>docs/BOT_PROMPT.md</code>
          </div>
        </div>

        <div class="corner-bracket corner-bl"></div>
        <div class="corner-bracket corner-br"></div>
      </div>
    `;

    this.root.querySelectorAll<HTMLElement>('[data-mode]').forEach((el) => {
      el.addEventListener('click', () => {
        const m = el.getAttribute('data-mode') as MatchMode;
        this.startMode(m);
      });
    });

    this.root.querySelector('#btnItemsGuide')?.addEventListener('click', () => {
      this.screen = 'items_guide';
      this.renderScreen();
    });

    this.root.querySelector('#btnToggleDebug')?.addEventListener('click', () => {
      this.showDebug = !this.showDebug;
      this.renderLobby();
    });

    this.root.querySelector('#btnToggleTouch')?.addEventListener('click', () => {
      this.showTouchControls = !this.showTouchControls;
      this.renderLobby();
    });
  }

  private renderItemsGuide(): void {
    this.root.innerHTML = `
      <div class="editorial-screen">
        <div class="top-bar-accent"></div>
        <div class="editorial-kicker">第六期 · 道具与赛制更新</div>
        <div class="editorial-header-row">
          <div>
            <h1 class="editorial-title">十一种道具</h1>
          </div>
          <div class="ghost-num">11</div>
        </div>

        <div class="items-grid">
          ${ALL_WEAPON_TYPES.map((w) => {
            const info = WEAPONS[w];
            const pct = ((WEAPON_SPAWN_WEIGHTS[w] / WEAPON_SPAWN_TOTAL_WEIGHT) * 100).toFixed(1);
            return `
              <div class="item-cell">
                <div>${weaponIconSvg(w, 58)}</div>
                <div class="item-meta">
                  <h3>${info.name} <span style="font-size:12px;font-weight:700;color:#8a8e9c;">${pct}%</span></h3>
                  <p>${info.desc}</p>
                </div>
              </div>
            `;
          }).join('')}
          <div class="item-spawn-note">
            第 8 秒刷首个道具，之后每 12~16 秒刷新，场上最多 2 个，16 秒未捡消失；70 秒进入无限火力，120 秒超时结束。<br/><br/>
            <strong>计分赛制：</strong>击杀敌人 +1 分，唯一存活 +2 分；超时或同归于尽时击杀照常计分；同分按 <strong>总分 → K/D → 总击杀</strong> 排序。
          </div>
        </div>

        <div style="margin-top:auto;padding-top:24px;">
          <button class="btn" id="btnBackLobby">← 返回大厅</button>
        </div>

        <div class="corner-bracket corner-bl"></div>
        <div class="corner-bracket corner-br"></div>
      </div>
    `;

    this.root.querySelector('#btnBackLobby')?.addEventListener('click', () => {
      this.screen = 'lobby';
      this.renderScreen();
    });
  }

  private renderLineup(): void {
    const isSwarmMode = this.mode === 'ffa20_royale' || this.mode === 'hunt20_swarm';
    const isAlliedActive = isSwarmMode && this.swarmModelsAllied && this.selectedSwarmIds.length >= 2;
    const fillerCount = Math.max(0, 20 - this.selectedSwarmIds.length);
    const title =
      this.mode === 'hunt20_swarm'
        ? 'AI 坦克大乱斗 · 20人猎杀围剿'
        : this.mode === 'ffa20_royale'
        ? 'AI 坦克大乱斗 · 20人绝命大乱斗'
        : this.mode === 'ai_duel'
        ? 'AI 坦克大乱斗 · 巅峰 1v1 单挑'
        : this.mode === 'laika_mirror'
        ? 'AI 坦克大乱斗 · Laika 猎犬内战'
        : 'AI 坦克大乱斗 · 四人混战';
    const sub =
      this.mode === 'hunt20_swarm'
        ? `${this.totalRounds} 局 · ${fillerCount} 台猎犬专攻所选模型 · ${isAlliedActive ? '所选模型已结盟组队' : '所选模型各自为战'} · 全场子弹互相伤害`
        : this.mode === 'ffa20_royale'
        ? `${this.totalRounds} 局 · ${this.selectedSwarmIds.length} 模型 + ${fillerCount} 台 Laika · ${isAlliedActive ? '所选模型结盟组队（真实流弹）' : '20 台坦克不分敌我混战'}`
        : `${this.totalRounds} 局 · 击杀 +1 分 · 唯一存活 +2 分`;

    const swarmPickerHtml = isSwarmMode
      ? `
        <div class="swarm-picker-bar">
          <div class="swarm-picker-group">
            <span class="swarm-picker-label">出战模型（可任选 1 个或多个）：</span>
            <div class="swarm-picker-chips">
              ${CONTESTANTS.map((c) => {
                const active = this.selectedSwarmIds.includes(c.id);
                return `
                  <button class="swarm-pick-chip ${active ? 'active' : ''}" data-pick-bot="${c.id}">
                    <span class="swarm-pick-dot" style="background:${c.meta.color};"></span>
                    <span>${c.meta.shortName}</span>
                    <span class="swarm-pick-mark">${active ? '✓' : '+'}</span>
                  </button>
                `;
              }).join('')}
            </div>
          </div>
          ${
            this.selectedSwarmIds.length >= 2
              ? `
            <div class="swarm-picker-group">
              <span class="swarm-picker-label">多模型关系：</span>
              <div class="swarm-picker-chips">
                <button class="swarm-ally-toggle ${this.swarmModelsAllied ? 'active' : ''}" data-ally-mode="ally">
                  🤝 结盟组队（不互瞄）
                </button>
                <button class="swarm-ally-toggle ${!this.swarmModelsAllied ? 'active' : ''}" data-ally-mode="solo">
                  ⚔️ 各自为战（互打）
                </button>
              </div>
            </div>`
              : `<div class="swarm-picker-hint">当前单核出战（1v${fillerCount}），多选 2 个及以上模型可切换「结盟组队 / 各自为战」</div>`
          }
        </div>
      `
      : '';

    const isRoyaleMode = this.mode === 'stage2_royale';
    const royalePool = [...CONTESTANTS, LAIKA_ENTRY];
    const royalePickerHtml = isRoyaleMode
      ? `
        <div class="swarm-picker-bar">
          <div class="swarm-picker-group">
            <span class="swarm-picker-label">出战阵容（已选 ${this.selectedRoyaleIds.length}/4 位）：</span>
            <div class="swarm-picker-chips">
              ${royalePool
                .map((c) => {
                  const active = this.selectedRoyaleIds.includes(c.id);
                  return `
                    <button class="swarm-pick-chip ${active ? 'active' : ''}" data-royale-bot="${c.id}">
                      <span class="swarm-pick-dot" style="background:${c.meta.color};"></span>
                      <span>${c.meta.shortName}</span>
                      <span class="swarm-pick-mark">${active ? '✓' : '+'}</span>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
          <div class="swarm-picker-hint">${
            this.selectedRoyaleIds.length >= 4
              ? '已满 4 位：点击其他模型将自动替换最早选中的选手，也可点击已选模型取消'
              : `当前已选 ${this.selectedRoyaleIds.length} 位，剩余 ${4 - this.selectedRoyaleIds.length} 个席位自动由 Laika 补位`
          }</div>
        </div>
      `
      : '';

    const isHumanRoyaleMode = this.mode === 'human_royale';
    const humanRoyalePickerHtml = isHumanRoyaleMode
      ? `
        <div class="swarm-picker-bar">
          <div class="swarm-picker-group">
            <span class="swarm-picker-label">选择 3 位 AI 对手（已选 ${this.selectedHumanOpponents.length}/3 位）：</span>
            <div class="swarm-picker-chips">
              ${royalePool
                .map((c) => {
                  const active = this.selectedHumanOpponents.includes(c.id);
                  return `
                    <button class="swarm-pick-chip ${active ? 'active' : ''}" data-human-opp="${c.id}">
                      <span class="swarm-pick-dot" style="background:${c.meta.color};"></span>
                      <span>${c.meta.shortName}</span>
                      <span class="swarm-pick-mark">${active ? '✓' : '+'}</span>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
          <div class="swarm-picker-hint">${
            this.selectedHumanOpponents.length >= 3
              ? '已满 3 位对手：点击其他模型将替换最早选中的对手'
              : `当前已选 ${this.selectedHumanOpponents.length} 位对手，空位自动由 Laika 补位`
          }</div>
        </div>
      `
      : '';

    const isDuelMode = this.mode === 'ai_duel';
    const duelPool = [...CONTESTANTS, LAIKA_ENTRY];
    const duelPickerHtml = isDuelMode
      ? `
        <div class="swarm-picker-bar">
          <div class="swarm-picker-group">
            <span class="swarm-picker-label">选手 1：</span>
            <div class="swarm-picker-chips">
              ${duelPool
                .map((c) => {
                  const active = this.selectedDuelIds[0] === c.id;
                  return `
                    <button class="swarm-pick-chip ${active ? 'active' : ''}" data-duel-slot="0" data-duel-bot="${c.id}">
                      <span class="swarm-pick-dot" style="background:${c.meta.color};"></span>
                      <span>${c.meta.shortName}</span>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
          <div class="swarm-picker-group">
            <span class="swarm-picker-label">选手 2：</span>
            <div class="swarm-picker-chips">
              ${duelPool
                .map((c) => {
                  const active = this.selectedDuelIds[1] === c.id;
                  return `
                    <button class="swarm-pick-chip ${active ? 'active' : ''}" data-duel-slot="1" data-duel-bot="${c.id}">
                      <span class="swarm-pick-dot" style="background:${c.meta.color};"></span>
                      <span>${c.meta.shortName}</span>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>
        </div>
      `
      : '';

    this.root.innerHTML = `
      <div class="dark-screen">
        <h1 class="dark-title">${title}</h1>
        <p class="dark-sub">${sub}</p>
        ${swarmPickerHtml}
        ${royalePickerHtml}
        ${humanRoyalePickerHtml}
        ${duelPickerHtml}

        <div class="lineup-grid ${isSwarmMode ? 'swarm-lineup' : ''}">
          ${this.players
            .map((p) => {
              const sz = isSwarmMode ? 44 : 96;
              const icon = p.meta.isBoss ? laikaSvg(sz) : tankSvg(p.meta.color, sz);
              const isHero = isSwarmMode && this.activeTargetIds.has(p.meta.id);
              const allyBadge = isHero && isAlliedActive ? '<span class="ally-badge">联军</span>' : '';
              return `
                <div class="lineup-card ${isHero ? 'hero-card' : ''}">
                  ${allyBadge}
                  <div class="lineup-icon-box">${icon}</div>
                  <div class="lineup-accent" style="background:${p.meta.color === '#ffffff' ? '#ffffff' : p.meta.color};"></div>
                  <div class="lineup-name">${p.meta.name}</div>
                  <div class="lineup-tier">${p.meta.subtitle ?? ''}</div>
                </div>
              `;
            })
            .join('')}
        </div>

        <div style="display:flex;gap:12px;">
          <button class="btn btn-red" id="btnStartNow">开始战斗</button>
          <button class="btn btn-dark-outline" id="btnCancelLineup">返回大厅</button>
        </div>
      </div>
    `;

    this.root.querySelectorAll<HTMLElement>('[data-royale-bot]').forEach((el) => {
      el.addEventListener('click', () => {
        const id = el.getAttribute('data-royale-bot');
        if (!id) return;
        const exists = this.selectedRoyaleIds.includes(id);
        if (exists) {
          if (this.selectedRoyaleIds.length <= 1) return;
          this.selectedRoyaleIds = this.selectedRoyaleIds.filter((x) => x !== id);
        } else if (this.selectedRoyaleIds.length >= 4) {
          this.selectedRoyaleIds = [...this.selectedRoyaleIds.slice(1), id];
        } else {
          this.selectedRoyaleIds = [...this.selectedRoyaleIds, id];
        }
        this.rebuildRoyaleLineup();
        this.renderLineup();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-human-opp]').forEach((el) => {
      el.addEventListener('click', () => {
        const id = el.getAttribute('data-human-opp');
        if (!id) return;
        const exists = this.selectedHumanOpponents.includes(id);
        if (exists) {
          if (this.selectedHumanOpponents.length <= 1) return;
          this.selectedHumanOpponents = this.selectedHumanOpponents.filter((x) => x !== id);
        } else if (this.selectedHumanOpponents.length >= 3) {
          this.selectedHumanOpponents = [...this.selectedHumanOpponents.slice(1), id];
        } else {
          this.selectedHumanOpponents = [...this.selectedHumanOpponents, id];
        }
        this.rebuildHumanRoyaleLineup();
        this.renderLineup();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-duel-bot]').forEach((el) => {
      el.addEventListener('click', () => {
        const slot = Number(el.getAttribute('data-duel-slot')) === 1 ? 1 : 0;
        const id = el.getAttribute('data-duel-bot');
        if (!id) return;
        const other: 0 | 1 = slot === 0 ? 1 : 0;
        if (this.selectedDuelIds[other] === id) {
          this.selectedDuelIds = [this.selectedDuelIds[1], this.selectedDuelIds[0]];
        } else {
          const next: [string, string] = [this.selectedDuelIds[0], this.selectedDuelIds[1]];
          next[slot] = id;
          this.selectedDuelIds = next;
        }
        this.rebuildDuelLineup();
        this.renderLineup();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-pick-bot]').forEach((el) => {
      el.addEventListener('click', () => {
        const id = el.getAttribute('data-pick-bot');
        if (!id) return;
        const exists = this.selectedSwarmIds.includes(id);
        if (exists) {
          if (this.selectedSwarmIds.length <= 1) return; // keep at least 1 model
          this.selectedSwarmIds = this.selectedSwarmIds.filter((x) => x !== id);
        } else {
          this.selectedSwarmIds = [...this.selectedSwarmIds, id];
        }
        this.rebuildSwarmLineup();
        this.renderLineup();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-ally-mode]').forEach((el) => {
      el.addEventListener('click', () => {
        this.swarmModelsAllied = el.getAttribute('data-ally-mode') === 'ally';
        this.rebuildSwarmLineup();
        this.renderLineup();
      });
    });

    this.root.querySelector('#btnStartNow')?.addEventListener('click', () => {
      this.launchRound();
    });
    this.root.querySelector('#btnCancelLineup')?.addEventListener('click', () => {
      this.screen = 'lobby';
      this.renderScreen();
    });
  }

  private renderArena(): void {
    const isSwarmHud = this.players.length > 6;
    const stageSub =
      this.mode === 'stage1_gauntlet' || this.mode === 'human_vs_laika'
        ? '第一关 · 闯关'
        : this.mode === 'ai_duel'
        ? '巅峰单挑 · 1v1'
        : this.mode === 'hunt20_swarm'
        ? '终极围剿 · 友伤开启'
        : this.mode === 'ffa20_royale'
        ? '极限吃鸡 · 20人混战'
        : '第二关 · 混战';
    const footerRule =
      this.mode === 'stage1_gauntlet'
        ? '一局定输赢'
        : this.mode === 'ai_duel'
        ? '巅峰单挑 · 1v1'
        : this.mode === 'hunt20_swarm'
        ? '友伤开启 · 活到最后'
        : '击杀 +1 · 存活 +2';

    const showTouch = Boolean(this.activeHumanPlayer && this.showTouchControls);
    const heroPlayer = this.players[0];
    const heroAmmoBars = Array.from({ length: CONTEST_PROFILE.maxAmmo }, () =>
      `<div class="ammo-seg filled"></div>`
    ).join('');

    this.root.innerHTML = `
      <div class="arena-shell">
        <aside class="side-left">
          <div>
            <div class="side-brand">AI 坦克<br/>大乱斗</div>
            <div class="side-stage">${stageSub}</div>
          </div>

          <div class="side-round-box">
            <div class="side-round-num">第${this.currentRound}局</div>
            <div class="side-round-total">共 ${this.totalRounds} 局</div>
            <div class="side-clock" id="roundClock">00:00</div>
          </div>

          <div class="side-controls">
            <button class="side-btn" id="btnPause">${this.paused ? '▶ 继续' : '⏸ 暂停'}</button>
            ${
              this.activeHumanPlayer
                ? ''
                : `<button class="side-btn" id="btnSpeed">⏩ ${this.speedMultiplier}x</button>`
            }
            <button class="side-btn ${this.showDebug ? 'active' : ''}" id="btnDebug">🎯 射线</button>
            <button class="side-btn" id="btnMute">${this.sfx.muted ? '🔇 静音' : '🔊 音效'}</button>
            <button class="side-btn" id="btnRestartRound">↻ 重开本局</button>
            <button class="side-btn" id="btnExitArena">← 大厅</button>
          </div>

          <div class="side-footer-rule">${footerRule}</div>
        </aside>

        <main class="arena-center">
          <div class="canvas-stage">
            <canvas id="arenaCanvas" class="arena-canvas"></canvas>
            <div id="roundBanner" class="round-banner" style="display:none;"></div>
            ${
              this.activeHumanPlayer
                ? `<div class="human-hint-pill">WASD / 方向键移动 · 空格开火</div>`
                : ''
            }
            ${
              showTouch
                ? `
              <div class="touch-layer">
                <div class="joy-base" id="joyBase"><div class="joy-knob" id="joyKnob"></div></div>
                <button class="fire-pad" id="touchFireBtn">开火</button>
              </div>
            `
                : ''
            }
          </div>

          ${
            isSwarmHud && heroPlayer
              ? `
          <footer class="bottom-hud swarm-hud">
            <div class="hud-slot swarm-hero-slot" data-hud-id="${heroPlayer.meta.id}">
              <div class="hud-slot-top">
                <div class="hud-icon">${tankSvg(heroPlayer.meta.color, 64)}</div>
                <div class="hud-score">0</div>
                <div class="ammo-bars">${heroAmmoBars}</div>
              </div>
              <div class="hud-name">${heroPlayer.meta.name}</div>
            </div>
            <div class="swarm-alive-box">
              <div class="swarm-alive-label">${this.mode === 'hunt20_swarm' ? '猎犬剩余' : '场上存活'}</div>
              <div class="swarm-alive-num" id="swarmAliveNum">${
                this.mode === 'hunt20_swarm'
                  ? `${Math.max(1, this.players.length - this.activeTargetIds.size)} / ${Math.max(1, this.players.length - this.activeTargetIds.size)}`
                  : `${this.players.length} / ${this.players.length}`
              }</div>
            </div>
            <div class="swarm-leaders" id="swarmLeaders"></div>
          </footer>
          `
              : `
          <footer class="bottom-hud">
            ${this.players
              .map((p) => {
                const icon = p.meta.isBoss ? laikaSvg(72) : tankSvg(p.meta.color, 72);
                const ammoBars = Array.from({ length: CONTEST_PROFILE.maxAmmo }, () =>
                  `<div class="ammo-seg filled"></div>`
                ).join('');
                return `
                  <div class="hud-slot" data-hud-id="${p.meta.id}">
                    <div class="hud-slot-top">
                      <div class="hud-icon">${icon}</div>
                      <div class="hud-score">0</div>
                      <div class="ammo-bars">${ammoBars}</div>
                    </div>
                    <div class="hud-name">${p.meta.name}</div>
                  </div>
                `;
              })
              .join('')}
          </footer>
          `
          }
        </main>

        <aside class="side-right ${isSwarmHud ? 'swarm-kills' : ''}">
          <div class="kills-title">${isSwarmHud ? '击杀榜' : '击杀'}</div>
          ${
            isSwarmHud
              ? `<div id="swarmKillList" style="display:contents;"></div>`
              : this.players
                  .map((p) => {
                    const icon = p.meta.isBoss ? laikaSvg(30) : tankSvg(p.meta.color, 30);
                    return `
                      <div class="kill-item" data-kill-id="${p.meta.id}">
                        <div class="kill-badge">${icon}</div>
                        <div class="kill-count">0</div>
                      </div>
                    `;
                  })
                  .join('')
          }
        </aside>
      </div>
    `;

    this.root.querySelector('#btnPause')?.addEventListener('click', () => this.togglePause());
    this.root.querySelector('#btnSpeed')?.addEventListener('click', () => this.cycleSpeed());
    this.root.querySelector('#btnDebug')?.addEventListener('click', (e) => {
      this.showDebug = !this.showDebug;
      (e.currentTarget as HTMLElement).classList.toggle('active', this.showDebug);
    });
    this.root.querySelector('#btnMute')?.addEventListener('click', (e) => {
      this.sfx.muted = !this.sfx.muted;
      (e.currentTarget as HTMLElement).textContent = this.sfx.muted ? '🔇 静音' : '🔊 音效';
    });
    this.root.querySelector('#btnRestartRound')?.addEventListener('click', () => {
      this.baseSeed = (this.baseSeed + 313) % 999999;
      this.launchRound();
    });
    this.root.querySelector('#btnExitArena')?.addEventListener('click', () => {
      this.stopLoop();
      this.screen = 'lobby';
      this.renderScreen();
    });

    if (showTouch) {
      this.bindTouchControls();
    }

    this.updateLiveHud();
  }

  private bindTouchControls(): void {
    const joyBase = this.root.querySelector<HTMLElement>('#joyBase');
    const joyKnob = this.root.querySelector<HTMLElement>('#joyKnob');
    const fireBtn = this.root.querySelector<HTMLElement>('#touchFireBtn');

    if (joyBase && joyKnob) {
      let activeId: number | null = null;
      const updateStick = (clientX: number, clientY: number) => {
        const rect = joyBase.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const maxR = rect.width * 0.38;
        let dx = clientX - cx;
        let dy = clientY - cy;
        const d = Math.hypot(dx, dy);
        if (d > maxR) {
          dx = (dx / d) * maxR;
          dy = (dy / d) * maxR;
        }
        joyKnob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
        this.humanInput.joyActive = true;
        this.humanInput.joyX = dx / maxR;
        this.humanInput.joyY = dy / maxR;
      };

      const resetStick = () => {
        activeId = null;
        joyKnob.style.transform = 'translate(-50%, -50%)';
        this.humanInput.joyActive = false;
        this.humanInput.joyX = 0;
        this.humanInput.joyY = 0;
      };

      joyBase.addEventListener('pointerdown', (e) => {
        this.sfx.unlock();
        activeId = e.pointerId;
        joyBase.setPointerCapture(e.pointerId);
        updateStick(e.clientX, e.clientY);
      });
      joyBase.addEventListener('pointermove', (e) => {
        if (e.pointerId === activeId) updateStick(e.clientX, e.clientY);
      });
      joyBase.addEventListener('pointerup', (e) => {
        if (e.pointerId === activeId) resetStick();
      });
      joyBase.addEventListener('pointercancel', resetStick);
    }

    if (fireBtn) {
      fireBtn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.sfx.unlock();
        this.humanInput.touchFire = true;
        this.activeHumanPlayer?.queueFire();
      });
      const release = () => {
        this.humanInput.touchFire = false;
      };
      fireBtn.addEventListener('pointerup', release);
      fireBtn.addEventListener('pointercancel', release);
      fireBtn.addEventListener('pointerleave', release);
    }
  }

  private renderDuelResult(): void {
    const rec = this.lastDuelRecord;
    if (!rec) {
      this.screen = 'lobby';
      this.renderScreen();
      return;
    }

    const leftScore = rec.challengerWon ? 1 : 0;
    const rightScore = rec.laikaWon ? 1 : 0;
    const hasMore = this.gauntletIndex + 1 < CONTESTANTS.length;

    this.root.innerHTML = `
      <div class="editorial-screen">
        <div class="duel-result-center">
          <div class="duel-result-title">闯关结果</div>
          <div class="duel-result-matchup">
            <div class="duel-side">
              ${tankSvg(rec.challengerColor, 150)}
              <div class="duel-side-name">${rec.challengerShort}</div>
            </div>
            <div class="duel-score-big">${leftScore} : ${rightScore}</div>
            <div class="duel-side">
              ${laikaSvg(156)}
              <div class="duel-side-name">Laika</div>
            </div>
          </div>

          <div style="color:#6c707d;font-size:14px;">
            开火 ${rec.shots} 次 · 用时 ${rec.duration.toFixed(1)} 秒
          </div>

          <div style="display:flex;gap:12px;">
            <button class="btn" id="btnNextDuel">
              ${hasMore ? `下一位挑战者 (${CONTESTANTS[this.gauntletIndex + 1].meta.shortName}) →` : '查看闯关成绩 →'}
            </button>
            <button class="btn btn-outline" id="btnDuelHome">返回大厅</button>
          </div>
        </div>
        <div class="corner-bracket corner-bl"></div>
        <div class="corner-bracket corner-br"></div>
      </div>
    `;

    this.root.querySelector('#btnNextDuel')?.addEventListener('click', () => {
      if (hasMore) {
        this.startGauntletDuel(this.gauntletIndex + 1);
      } else {
        this.screen = 'gauntlet_summary';
        this.renderScreen();
      }
    });

    this.root.querySelector('#btnDuelHome')?.addEventListener('click', () => {
      this.screen = 'lobby';
      this.renderScreen();
    });
  }

  private renderGauntletSummary(): void {
    this.root.innerHTML = `
      <div class="dark-screen">
        <h1 class="dark-title">闯关成绩</h1>
        <p class="dark-sub">${
          CONTESTANTS.length === 1
            ? `第一关 · ${CONTESTANTS[0].meta.shortName} 单挑 Laika（一局定输赢）`
            : '第一关 · 各家 AI 轮流单挑 Laika（一局定输赢）'
        }</p>

        <div class="stats-wrap">
          <div class="stats-header" style="grid-template-columns:2.4fr 1fr 0.9fr 1fr;">
            <div>选手</div>
            <div>比分</div>
            <div>开火</div>
            <div>用时</div>
          </div>

          ${this.duelRecords
            .map((r) => {
              const scoreText = `${r.challengerWon ? 1 : 0} : ${r.laikaWon ? 1 : 0}`;
              const color = r.challengerWon ? '#df5b4e' : '#8f95a6';
              return `
                <div class="stats-row" style="grid-template-columns:2.4fr 1fr 0.9fr 1fr;">
                  <div class="stats-row-bar" style="background:${r.challengerColor};"></div>
                  <div class="stats-player-cell">
                    <div class="stats-icon-badge">${tankSvg(r.challengerColor, 32)}</div>
                    <span>${r.challengerName}</span>
                  </div>
                  <div style="color:${color};font-weight:900;font-size:22px;">${scoreText}</div>
                  <div class="stats-muted">${r.shots}</div>
                  <div class="stats-muted">${r.duration.toFixed(1)} 秒</div>
                </div>
              `;
            })
            .join('')}
        </div>

        <div style="display:flex;gap:12px;margin-top:26px;">
          <button class="btn btn-red" id="btnGoStage2">进入第二关 · 四人混战 (10 局) →</button>
          <button class="btn btn-dark-outline" id="btnSummaryHome">返回大厅</button>
        </div>
      </div>
    `;

    this.root.querySelector('#btnGoStage2')?.addEventListener('click', () => {
      this.startMode('stage2_royale');
    });
    this.root.querySelector('#btnSummaryHome')?.addEventListener('click', () => {
      this.screen = 'lobby';
      this.renderScreen();
    });
  }

  private renderFinalStats(): void {
    const rows = Array.from(this.statsMap.values()).sort(compareMatchStats);

    const formatDuration = (sec: number): string => {
      const m = Math.floor(sec / 60);
      const s = Math.round(sec % 60);
      return m > 0 ? `${m} 分 ${s} 秒` : `${sec.toFixed(1)} 秒`;
    };

    this.root.innerHTML = `
      <div class="dark-screen">
        <h1 class="dark-title">全场数据</h1>

        <div class="stats-wrap">
          <div class="stats-header">
            <div></div>
            <div>总分</div>
            <div>击杀</div>
            <div>阵亡</div>
            <div>K/D</div>
            <div class="hide-sm">击杀/开火</div>
            <div class="hide-sm">对局用时</div>
          </div>

          <div class="stats-scroll">
          ${rows
            .map((r, idx) => {
              const kd = computeKdRatio(r.kills, r.deaths).toFixed(2);
              const rate = r.shots > 0 ? `${((r.kills / r.shots) * 100).toFixed(1)}%` : '0.0%';
              const icon = r.isBoss ? laikaSvg(32) : tankSvg(r.color, 32);
              const rankHtml = rows.length > 6 ? `<div class="stats-rank">#${idx + 1}</div>` : '';
              return `
                <div class="stats-row" ${this.activeTargetIds.has(r.id) && rows.length > 6 ? 'style="border:1.5px solid rgba(143,68,216,0.7);"' : ''}>
                  <div class="stats-row-bar" style="background:${r.color};"></div>
                  <div class="stats-player-cell">
                    ${rankHtml}
                    <div class="stats-icon-badge">${icon}</div>
                    <span title="${r.name}">${r.name}</span>
                  </div>
                  <div class="stats-score">${r.score}</div>
                  <div>${r.kills}</div>
                  <div>${r.deaths}</div>
                  <div>${kd}</div>
                  <div class="stats-muted hide-sm">${rate}</div>
                  <div class="stats-muted hide-sm">${formatDuration(r.totalTimeSec)}</div>
                </div>
              `;
            })
            .join('')}
          </div>

          <div class="stats-footnote">计分：击杀 +1 分 · 唯一存活 +2 分（击杀不含自杀与友伤）· 同分排序：总分 → K/D → 总击杀</div>
        </div>

        <div style="display:flex;gap:12px;margin-top:28px;">
          <button class="btn btn-red" id="btnReplay">再来一轮（新迷宫）</button>
          <button class="btn btn-dark-outline" id="btnFinalHome">返回大厅</button>
        </div>
      </div>
    `;

    this.root.querySelector('#btnReplay')?.addEventListener('click', () => {
      this.startMode(this.mode);
    });
    this.root.querySelector('#btnFinalHome')?.addEventListener('click', () => {
      this.screen = 'lobby';
      this.renderScreen();
    });
  }
}

// Keep LAIKA_ENTRY referenced cleanly for future dynamic selectors
void LAIKA_ENTRY;
