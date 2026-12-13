import { AbstractPlayer, type BotFactory } from '../sdk/abstract-player.ts';
import { LaikaBot } from './laika.ts';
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

/** Real AI contestants currently registered in the arena (no placeholder bots). */
export const CONTESTANTS: readonly RegisteredBot[] = [
  { id: 'gemini4neon', meta: GEMINI_META, create: () => new GeminiContestant() },
  { id: 'gpt6.2astra', meta: GPT62ASTRA_META, create: () => new Gpt62AstraContestant() },
  { id: 'claude55opus', meta: CLAUDE55OPUS_META, create: () => new Claude55OpusContestant() },
  { id: 'gpt6.3astra', meta: GPT63ASTRA_META, create: () => new Gpt63AstraContestant() },
  { id: 'trinity_fusion', meta: TRINITY_FUSION_META, create: () => new TrinityFusionContestant() },
];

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

export const ALL_BOTS: readonly RegisteredBot[] = [...CONTESTANTS, LAIKA_ENTRY];

export function getBotById(id: string): RegisteredBot | undefined {
  const normalized =
    id === 'gemini'
      ? 'gemini4neon'
      : id === 'gpt' || id === 'gpt62astra'
      ? 'gpt6.2astra'
      : id === 'claude' || id === 'claude55' || id === 'opus' || id === 'opus5.5' || id === 'claude5.5opus'
      ? 'claude55opus'
      : id === 'gpt6.3' || id === 'gpt63' || id === 'gpt63astra' || id === 'astra6.3'
      ? 'gpt6.3astra'
      : id === 'fusion' || id === 'trinity' || id === 'trinity-fusion' || id === 'trinity_fusion'
      ? 'trinity_fusion'
      : id;
  return ALL_BOTS.find((b) => b.id === normalized);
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

const FFA20_PALETTE = [
  '#e87d2e', '#3485e6', '#2ecc71', '#e03131', '#f59f00',
  '#12b886', '#f06595', '#5c7cfa', '#82c91e', '#fd7e14',
  '#22b8cf', '#fa5252', '#40c057', '#fab005', '#4c6ef5',
  '#e64980', '#15aabf', '#94d82d', '#ffffff',
];

function pickContestantBots(selectedIds?: readonly string[]): RegisteredBot[] {
  if (!selectedIds || selectedIds.length === 0) return [...CONTESTANTS];
  const wanted = new Set(selectedIds);
  const picked = CONTESTANTS.filter((c) => wanted.has(c.id));
  return picked.length > 0 ? picked : CONTESTANTS.slice(0, 1);
}

/**
 * Build a 20-tank Free-For-All (or Allied Models vs FFA) roster:
 * - Includes selected CONTESTANTS (defaults to all) + Laika fillers up to 20.
 * - When `allySelected` is true and >= 2 models are selected, those models share team `'models_ally'`
 *   while every Laika filler remains solo (`teams[id] = id`).
 */
export function buildTwentyTankFfaRoster(
  selectedIds?: readonly string[],
  allySelected = false
): {
  players: AbstractPlayer[];
  teams?: Record<string, string>;
  targetIds: string[];
} {
  const chosen = pickContestantBots(selectedIds);
  const players: AbstractPlayer[] = chosen.map((c) => c.create());
  const targetIds = players.map((p) => p.meta.id);
  const useAlly = allySelected && players.length >= 2;
  const teams: Record<string, string> | undefined = useAlly ? {} : undefined;

  if (teams) {
    for (const p of players) teams[p.meta.id] = 'models_ally';
  }

  for (let i = 1; players.length < 20; i++) {
    const color = FFA20_PALETTE[(i - 1) % FFA20_PALETTE.length];
    const id = `laika_ffa_${i}`;
    players.push(createLaikaClone(id, `Laika #${i}`, color, `#${i}`));
    if (teams) teams[id] = id;
  }

  return { players, teams, targetIds };
}

/**
 * Build a 20-tank Targeted Hunter-Swarm roster:
 * - Includes selected CONTESTANTS (defaults to all; auto-supports any future models).
 * - When `allySelected` is true and >= 2 models are selected, those models share team `'models_ally'`;
 *   otherwise each model is solo (`teams[id] = id`).
 * - Remaining slots up to 20 are Laika hunters sharing team `'hunters'` so they ONLY target
 *   the contestant models, while `friendlyFire: true` keeps all bullets/lasers/mines lethal to everyone.
 */
export function buildTwentyTankHuntRoster(
  selectedIds?: readonly string[],
  allySelected = false
): {
  players: AbstractPlayer[];
  teams: Record<string, string>;
  targetIds: string[];
} {
  const chosen = pickContestantBots(selectedIds);
  const players: AbstractPlayer[] = chosen.map((c) => c.create());
  const teams: Record<string, string> = {};
  const targetIds: string[] = [];
  const useAlly = allySelected && players.length >= 2;

  for (const p of players) {
    teams[p.meta.id] = useAlly ? 'models_ally' : p.meta.id;
    targetIds.push(p.meta.id);
  }

  for (let i = 1; players.length < 20; i++) {
    const color = FFA20_PALETTE[(i - 1) % FFA20_PALETTE.length];
    const id = `hunter_${i}`;
    players.push(createLaikaClone(id, `猎犬 #${i}`, color, `H${i}`));
    teams[id] = 'hunters';
  }

  return { players, teams, targetIds };
}
