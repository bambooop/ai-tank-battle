import { AbstractPlayer, type BotFactory } from '../sdk/abstract-player.ts';
import { LaikaBot } from './laika.ts';
import { EliteLaikaBot, ELITE_LAIKA_META } from './elite-laika.ts';
import { GeminiContestant, GEMINI_META } from './contestants/gemini.ts';
import { Gpt62AstraContestant, GPT62ASTRA_META } from './contestants/gpt62astra.ts';
import { Claude55OpusContestant, CLAUDE55OPUS_META } from './contestants/claude55opus.ts';
import { Gpt63AstraContestant, GPT63ASTRA_META } from './contestants/gpt63astra.ts';
import { TrinityFusionContestant, TRINITY_FUSION_META } from './contestants/trinity_fusion.ts';
import type { ContestantMetadata } from '../engine/types.ts';

export interface RegisteredBot {
  readonly id: string;
  readonly meta: ContestantMetadata;
  readonly create: BotFactory;
}

export type SwarmFillerTier = 'normal' | 'mixed' | 'elite';

export interface TeamFactionDef {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly color: string;
  readonly badgeBg: string;
}

export const TEAM_FACTIONS: readonly TeamFactionDef[] = [
  { id: 'team_red', name: '红方战队', shortName: '红队', color: '#ef4444', badgeBg: 'rgba(239, 68, 68, 0.92)' },
  { id: 'team_blue', name: '蓝方战队', shortName: '蓝队', color: '#3b82f6', badgeBg: 'rgba(59, 130, 246, 0.92)' },
  { id: 'team_green', name: '绿方战队', shortName: '绿队', color: '#10b981', badgeBg: 'rgba(16, 185, 129, 0.92)' },
  { id: 'team_gold', name: '黄方战队', shortName: '黄队', color: '#f59e0b', badgeBg: 'rgba(245, 158, 11, 0.92)' },
];

export interface TeamSlotEntry {
  readonly uid: string;
  readonly botId: string; // 'human' or any ALL_BOTS id
  readonly teamId: string; // 'team_red' | 'team_blue' | 'team_green' | 'team_gold'
}

/** Real AI contestants currently registered in the arena (no placeholder bots). */
export const CONTESTANTS: readonly RegisteredBot[] = [
  { id: 'gemini4carbon', meta: GEMINI_META, create: () => new GeminiContestant() },
  { id: 'gpt6.2astra', meta: GPT62ASTRA_META, create: () => new Gpt62AstraContestant() },
  { id: 'claude55opus', meta: CLAUDE55OPUS_META, create: () => new Claude55OpusContestant() },
  { id: 'gpt6.3astra', meta: GPT63ASTRA_META, create: () => new Gpt63AstraContestant() },
  { id: 'trinity_fusion', meta: TRINITY_FUSION_META, create: () => new TrinityFusionContestant() },
];

export const ELITE_LAIKA_ENTRY: RegisteredBot = {
  id: 'elite_laika',
  meta: ELITE_LAIKA_META,
  create: () => new EliteLaikaBot(),
};

export const LAIKA_ENTRY: RegisteredBot = {
  id: 'laika',
  meta: {
    id: 'laika',
    name: 'Laika',
    shortName: 'Laika',
    subtitle: 'Boss',
    color: '#333742',
    isBoss: true,
  },
  create: () => new LaikaBot(),
};

export const ALL_BOTS: readonly RegisteredBot[] = [...CONTESTANTS, ELITE_LAIKA_ENTRY, LAIKA_ENTRY];

export function isEliteLaikaId(id: string): boolean {
  return id === 'elite_laika' || id.startsWith('elite_');
}

export function getBotById(id: string): RegisteredBot | undefined {
  const normalized =
    id === 'gemini' || id === 'gemini4neon' || id === 'carbon' || id === 'gemini4carbon'
      ? 'gemini4carbon'
      : id === 'gpt' || id === 'gpt62astra'
      ? 'gpt6.2astra'
      : id === 'claude' || id === 'claude55' || id === 'opus' || id === 'opus5.5' || id === 'claude5.5opus'
      ? 'claude55opus'
      : id === 'gpt6.3' || id === 'gpt63' || id === 'gpt63astra' || id === 'astra6.3'
      ? 'gpt6.3astra'
      : id === 'fusion' || id === 'trinity' || id === 'trinity-fusion' || id === 'trinity_fusion'
      ? 'trinity_fusion'
      : id === 'elite' || id === 'elitelaika' || id === 'elite-laika' || id === 'elite_laika'
      ? 'elite_laika'
      : id;
  return ALL_BOTS.find((b) => b.id === normalized);
}

export function clonePlayerWithIdentity(
  bot: AbstractPlayer,
  id: string,
  name: string,
  shortName: string,
  color?: string
): AbstractPlayer {
  return Object.assign(bot, {
    meta: {
      ...bot.meta,
      id,
      name,
      shortName,
      color: color ?? bot.meta.color,
    },
  });
}

export function createLaikaClone(
  id: string,
  name: string,
  color: string,
  shortName: string = name
): AbstractPlayer {
  const bot = new LaikaBot(id, name, shortName);
  return Object.assign(bot, {
    meta: { ...bot.meta, id, name, shortName, color, isBoss: false },
  });
}

export function createEliteLaikaClone(
  id: string,
  name: string,
  color: string = '#b91c1c',
  shortName: string = name
): AbstractPlayer {
  const bot = new EliteLaikaBot(id, name, shortName, color);
  return Object.assign(bot, {
    meta: { ...bot.meta, id, name, shortName, color, isBoss: true },
  });
}

/** Build a 4-tank tournament roster from selected bot IDs (or default CONTESTANTS), filling remaining slots with Laika clones. */
export function buildFourTankRoster(selectedIds?: readonly string[]): AbstractPlayer[] {
  const roster: AbstractPlayer[] = [];
  const usedIds = new Set<string>();

  if (selectedIds && selectedIds.length > 0) {
    for (const rawId of selectedIds) {
      if (roster.length >= 4) break;
      const entry = getBotById(rawId);
      if (!entry || usedIds.has(entry.id)) continue;
      usedIds.add(entry.id);
      roster.push(entry.create());
    }
  } else {
    for (const c of CONTESTANTS.slice(0, 4)) {
      usedIds.add(c.id);
      roster.push(c.create());
    }
  }

  const fillers: Array<[string, string, string]> = [
    ['laika', 'Laika', '#333742'],
    ['laika_orange', 'Laika · 烈焰', '#e87d2e'],
    ['laika_blue', 'Laika · 霜蓝', '#3485e6'],
    ['laika_white', 'Laika · 苍白', '#ffffff'],
  ];
  let idx = 0;
  while (roster.length < 4 && idx < fillers.length) {
    const [id, name, color] = fillers[idx++];
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    roster.push(id === 'laika' ? new LaikaBot() : createLaikaClone(id, name, color));
  }
  return roster;
}

const FFA_PALETTE = [
  '#e87d2e', '#3485e6', '#2ecc71', '#e03131', '#f59f00',
  '#12b886', '#f06595', '#5c7cfa', '#82c91e', '#fd7e14',
  '#22b8cf', '#fa5252', '#40c057', '#fab005', '#4c6ef5',
  '#e64980', '#15aabf', '#94d82d', '#ffffff',
];

function pickSwarmBots(selectedIds?: readonly string[]): RegisteredBot[] {
  if (!selectedIds || selectedIds.length === 0) return [...CONTESTANTS];
  const wanted = new Set(selectedIds);
  const picked = ALL_BOTS.filter((c) => wanted.has(c.id));
  return picked.length > 0 ? picked : CONTESTANTS.slice(0, 1);
}

/**
 * Build a scalable 20..50-tank Free-For-All (or Allied Models vs FFA) roster:
 * - Includes selected models + Normal / Mixed / Elite Laika fillers up to `totalTanks` (default 20, up to 60).
 */
export function buildTwentyTankFfaRoster(
  selectedIds?: readonly string[],
  allySelected = false,
  totalTanks = 20,
  fillerTier: SwarmFillerTier = 'normal'
): {
  players: AbstractPlayer[];
  teams?: Record<string, string>;
  targetIds: string[];
} {
  const chosen = pickSwarmBots(selectedIds);
  const players: AbstractPlayer[] = chosen.map((c) => c.create());
  const targetIds = players.map((p) => p.meta.id);
  const cap = Math.max(players.length + 1, Math.min(60, Math.round(totalTanks)));
  const useAlly = allySelected && players.length >= 2;
  const teams: Record<string, string> | undefined = useAlly ? {} : undefined;

  if (teams) {
    for (const p of players) teams[p.meta.id] = 'models_ally';
  }

  for (let i = 1; players.length < cap; i++) {
    const useElite = fillerTier === 'elite' || (fillerTier === 'mixed' && i % 4 === 1);
    const color = useElite ? '#b91c1c' : FFA_PALETTE[(i - 1) % FFA_PALETTE.length];
    const id = useElite ? `elite_ffa_${i}` : `laika_ffa_${i}`;
    const bot = useElite
      ? createEliteLaikaClone(id, `精英 #${i}`, color, `E${i}`)
      : createLaikaClone(id, `Laika #${i}`, color, `#${i}`);
    players.push(bot);
    if (teams) teams[id] = id;
  }

  return { players, teams, targetIds };
}

/**
 * Build a scalable 20..50-tank Targeted Hunter-Swarm roster:
 * - Remaining slots up to `totalTanks` (default 20, up to 60) are Normal / Mixed / Elite Laika hunters
 *   sharing team `'hunters'` so they ONLY target the selected models, while `friendlyFire: true` keeps live crossfire!
 */
export function buildTwentyTankHuntRoster(
  selectedIds?: readonly string[],
  allySelected = false,
  totalTanks = 20,
  fillerTier: SwarmFillerTier = 'normal'
): {
  players: AbstractPlayer[];
  teams: Record<string, string>;
  targetIds: string[];
} {
  const chosen = pickSwarmBots(selectedIds);
  const players: AbstractPlayer[] = chosen.map((c) => c.create());
  const cap = Math.max(players.length + 1, Math.min(60, Math.round(totalTanks)));
  const teams: Record<string, string> = {};
  const targetIds: string[] = [];
  const useAlly = allySelected && players.length >= 2;

  for (const p of players) {
    teams[p.meta.id] = useAlly ? 'models_ally' : p.meta.id;
    targetIds.push(p.meta.id);
  }

  for (let i = 1; players.length < cap; i++) {
    const useElite = fillerTier === 'elite' || (fillerTier === 'mixed' && i % 4 === 1);
    const color = useElite ? '#b91c1c' : FFA_PALETTE[(i - 1) % FFA_PALETTE.length];
    const id = useElite ? `elite_hunter_${i}` : `hunter_${i}`;
    const bot = useElite
      ? createEliteLaikaClone(id, `精英猎犬 #${i}`, color, `E${i}`)
      : createLaikaClone(id, `猎犬 #${i}`, color, `H${i}`);
    players.push(bot);
    teams[id] = 'hunters';
  }

  return { players, teams, targetIds };
}
