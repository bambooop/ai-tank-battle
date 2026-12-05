import { BaselineBot } from '../baseline.ts';
import type { ContestantMetadata } from '../../engine/types.ts';

export const CLAUDE_META: ContestantMetadata = {
  id: 'claude',
  name: 'Claude Opus 5.5 Max',
  shortName: 'Claude Opus 5.5',
  subtitle: 'Max',
  color: '#e87d2e',
};

/**
 * Contestant Slot #1: Claude (Orange)
 * Replace this class body with Claude's self-authored AI algorithm!
 * See `docs/BOT_PROMPT.md` for the complete SDK specification and `npm run duel -- claude` benchmark.
 */
export class ClaudeContestant extends BaselineBot {
  constructor() {
    super(CLAUDE_META);
  }
}
