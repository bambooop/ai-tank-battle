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

export function createLaikaClone(id: string, name: string, color: string): AbstractPlayer {
  const bot = new LaikaBot(id, name, name);
  return Object.assign(bot, {
    meta: { ...bot.meta, id, name, shortName: name, color, isBoss: false },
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
