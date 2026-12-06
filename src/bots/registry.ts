import { AbstractPlayer, type BotFactory } from '../sdk/abstract-player.ts';
import { LaikaBot } from './laika.ts';
import { GeminiContestant, GEMINI_META } from './contestants/gemini.ts';
import type { ContestantMetadata } from '../engine/types.ts';

export interface RegisteredBot {
  readonly id: string;
  readonly meta: ContestantMetadata;
  readonly create: BotFactory;
}

/** Real AI contestants currently registered in the arena (no placeholder bots). */
export const CONTESTANTS: readonly RegisteredBot[] = [
  { id: 'gemini4neon', meta: GEMINI_META, create: () => new GeminiContestant() },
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
  const normalized = id === 'gemini' ? 'gemini4neon' : id;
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

/** Build a 4-tank tournament roster from real CONTESTANTS, filling remaining slots with Laika clones. */
export function buildFourTankRoster(): AbstractPlayer[] {
  const roster: AbstractPlayer[] = CONTESTANTS.slice(0, 4).map((c) => c.create());
  const fillers: Array<[string, string, string]> = [
    ['laika', 'Laika', '#333742'],
    ['laika_orange', 'Laika · 烈焰', '#e87d2e'],
    ['laika_blue', 'Laika · 霜蓝', '#3485e6'],
    ['laika_white', 'Laika · 苍白', '#ffffff'],
  ];
  let idx = 0;
  while (roster.length < 4 && idx < fillers.length) {
    const [id, name, color] = fillers[idx++];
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

/** Build a 20-tank Free-For-All (不分敌我) Battle Royale roster: all registered CONTESTANTS + Laika fillers up to 20. */
export function buildTwentyTankFfaRoster(): AbstractPlayer[] {
  const roster: AbstractPlayer[] = CONTESTANTS.map((c) => c.create());
  for (let i = 1; roster.length < 20; i++) {
    const color = FFA20_PALETTE[(i - 1) % FFA20_PALETTE.length];
    roster.push(createLaikaClone(`laika_ffa_${i}`, `Laika #${i}`, color, `#${i}`));
  }
  return roster;
}

/**
 * Build a 20-tank Targeted Hunter-Swarm roster:
 * - Includes ALL registered AI models in CONTESTANTS (gemini4neon + any future models).
 * - Remaining slots up to 20 are Laika hunters sharing team `'hunters'` so they ONLY target
 *   the contestant models (never aiming at other hunters), while `friendlyFire: true` keeps
 *   all bullets/lasers/mines lethal to every tank on the field.
 */
export function buildTwentyTankHuntRoster(): {
  players: AbstractPlayer[];
  teams: Record<string, string>;
  targetIds: string[];
} {
  const players: AbstractPlayer[] = CONTESTANTS.map((c) => c.create());
  const teams: Record<string, string> = {};
  const targetIds: string[] = [];

  for (const p of players) {
    teams[p.meta.id] = p.meta.id;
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
