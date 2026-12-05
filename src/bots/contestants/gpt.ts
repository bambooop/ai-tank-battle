import { BaselineBot } from '../baseline.ts';
import type { ContestantMetadata } from '../../engine/types.ts';

export const GPT_META: ContestantMetadata = {
  id: 'gpt',
  name: 'GPT-6.1 Sol Max',
  shortName: 'GPT-6.1 Sol',
  subtitle: 'Max',
  color: '#ffffff',
};

/**
 * Contestant Slot #2: GPT (White)
 * Replace this class body with GPT's self-authored AI algorithm!
 * See `docs/BOT_PROMPT.md` for the complete SDK specification and `npm run duel -- gpt` benchmark.
 */
export class GptContestant extends BaselineBot {
  constructor() {
    super(GPT_META);
  }
}
