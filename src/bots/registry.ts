import { AbstractPlayer, type BotFactory } from '../sdk/abstract-player.ts';
import { LaikaBot } from './laika.ts';
import { ClaudeContestant, CLAUDE_META } from './contestants/claude.ts';
import { GptContestant, GPT_META } from './contestants/gpt.ts';
import { GeminiContestant, GEMINI_META } from './contestants/gemini.ts';
import { DeepSeekContestant, DEEPSEEK_META } from './contestants/deepseek.ts';
import type { ContestantMetadata } from '../engine/types.ts';

export interface RegisteredBot {
  readonly id: string;
  readonly meta: ContestantMetadata;
  readonly create: BotFactory;
}

export const FOUR_CONTESTANTS: readonly RegisteredBot[] = [
  { id: 'claude', meta: CLAUDE_META, create: () => new ClaudeContestant() },
  { id: 'gpt', meta: GPT_META, create: () => new GptContestant() },
  { id: 'gemini', meta: GEMINI_META, create: () => new GeminiContestant() },
  { id: 'deepseek', meta: DEEPSEEK_META, create: () => new DeepSeekContestant() },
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

export const ALL_BOTS: readonly RegisteredBot[] = [...FOUR_CONTESTANTS, LAIKA_ENTRY];

export function getBotById(id: string): RegisteredBot | undefined {
  return ALL_BOTS.find((b) => b.id === id);
}

export function createLaikaClone(id: string, name: string, color: string): AbstractPlayer {
  const bot = new LaikaBot(id, name, name);
  return Object.assign(bot, {
    meta: { ...bot.meta, id, name, shortName: name, color, isBoss: false },
  });
}
