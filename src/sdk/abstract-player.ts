import type {
  BotContext,
  BotDebugInfo,
  ContestantMetadata,
  Decision,
  DecisionSegment,
  Tank,
} from '../engine/types.ts';
import { clamp } from '../engine/math.ts';

/**
 * Base class for all AI tank contestants (matching the reference video's AbstractPlayer SDK).
 * Implement `decide(ctx)` returning either:
 *   - Immediate controls: `{ throttle: -1..1, turn: -1..1, fire: boolean }`
 *   - Or a multi-tick plan: `{ segments: [{ ticks, throttle, turn, fire }, ...] }`
 */
export abstract class AbstractPlayer {
  readonly meta: ContestantMetadata;

  constructor(meta: ContestantMetadata) {
    this.meta = meta;
  }

  /** Optional lifecycle hook called at the start of every round. */
  onRoundStart(_roundIndex: number, _seed: number): void {
    // Override if the bot maintains per-round state
  }

  /** Called whenever a new decision is required (every tick unless executing a multi-tick segment plan). */
  abstract decide(ctx: BotContext): Decision;
}

export interface SafeStepCommand {
  throttle: number;
  turn: number;
  fire: boolean;
  debug?: BotDebugInfo;
}

/**
 * Wraps an AbstractPlayer so exceptions or invalid outputs degrade gracefully to neutral
 * (never stalling the match) and transparently executes multi-tick DecisionSegment plans.
 */
export class SafeBotRunner {
  readonly player: AbstractPlayer;
  private planQueue: Array<{ remaining: number; throttle: number; turn: number; fire: boolean }> = [];
  private lastDebug: BotDebugInfo | undefined;
  public totalThinkMs = 0;
  public thinkCalls = 0;
  public errorCount = 0;

  constructor(player: AbstractPlayer) {
    this.player = player;
  }

  reset(roundIndex: number, seed: number): void {
    this.planQueue = [];
    this.lastDebug = undefined;
    try {
      this.player.onRoundStart(roundIndex, seed);
    } catch {
      this.errorCount++;
    }
  }

  hasPendingPlan(): boolean {
    return this.planQueue.length > 0;
  }

  consumePending(): SafeStepCommand {
    const seg = this.planQueue[0];
    seg.remaining--;
    if (seg.remaining <= 0) {
      this.planQueue.shift();
    }
    return {
      throttle: seg.throttle,
      turn: seg.turn,
      fire: seg.fire,
      debug: this.lastDebug,
    };
  }

  nextCommand(ctx: BotContext): SafeStepCommand {
    if (this.planQueue.length > 0) {
      return this.consumePending();
    }

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let decision: Decision | null = null;
    try {
      decision = this.player.decide(ctx);
    } catch {
      this.errorCount++;
      return { throttle: 0, turn: 0, fire: false };
    } finally {
      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this.totalThinkMs += t1 - t0;
      this.thinkCalls++;
    }

    if (!decision) {
      return { throttle: 0, turn: 0, fire: false };
    }

    this.lastDebug = decision.debug;

    if (decision.segments && decision.segments.length > 0) {
      for (const s of decision.segments) {
        const ticks = Math.max(1, Math.min(60, Math.floor(s.ticks)));
        this.planQueue.push({
          remaining: ticks,
          throttle: sanitizeNum(s.throttle),
          turn: sanitizeNum(s.turn),
          fire: Boolean(s.fire),
        });
      }
      return this.nextCommand(ctx);
    }

    return {
      throttle: sanitizeNum(decision.throttle ?? 0),
      turn: sanitizeNum(decision.turn ?? 0),
      fire: Boolean(decision.fire),
      debug: this.lastDebug,
    };
  }
}

function sanitizeNum(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return clamp(v, -1, 1);
}

export type BotFactory = () => AbstractPlayer;
export type { BotContext, Decision, DecisionSegment, Tank };
