import { BaselineBot } from '../baseline.ts';
import type { ContestantMetadata } from '../../engine/types.ts';

export const GEMINI_META: ContestantMetadata = {
  id: 'gemini',
  name: 'Gemini 4 Argon High',
  shortName: 'Gemini 4 Argon',
  subtitle: 'High',
  color: '#8f44d8',
};

/**
 * Contestant Slot #3: Gemini (Purple)
 * Replace this class body with Gemini's self-authored AI algorithm!
 * See `docs/BOT_PROMPT.md` for the complete SDK specification and `npm run duel -- gemini` benchmark.
 */
export class GeminiContestant extends BaselineBot {
  constructor() {
    super(GEMINI_META);
  }
}
