import { BaselineBot } from '../baseline.ts';
import type { ContestantMetadata } from '../../engine/types.ts';

export const DEEPSEEK_META: ContestantMetadata = {
  id: 'deepseek',
  name: 'DeepSeek V4 Pro Max',
  shortName: 'DeepSeek V4 Pro',
  subtitle: 'Max',
  color: '#3485e6',
};

/**
 * Contestant Slot #4: DeepSeek (Blue)
 * Replace this class body with DeepSeek's self-authored AI algorithm!
 * See `docs/BOT_PROMPT.md` for the complete SDK specification and `npm run duel -- deepseek` benchmark.
 */
export class DeepSeekContestant extends BaselineBot {
  constructor() {
    super(DEEPSEEK_META);
  }
}
