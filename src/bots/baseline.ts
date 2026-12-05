import { AbstractPlayer } from '../sdk/abstract-player.ts';
import { sweepWall } from '../engine/geometry.ts';
import { angleDiff, bearing, clamp, distance } from '../engine/math.ts';
import { bfsPath, cellAt, cellCenter } from '../engine/queries.ts';
import type { BotContext, ContestantMetadata, Decision } from '../engine/types.ts';

/**
 * Minimal ~40-line starter bot used for Laika unit benchmarks and as an SDK example.
 * New AI contestants should create a file in `src/bots/contestants/<your-bot>.ts`
 * and register it in `src/bots/registry.ts`.
 */
export class BaselineBot extends AbstractPlayer {
  constructor(meta: ContestantMetadata) {
    super(meta);
  }

  decide(ctx: BotContext): Decision {
    const { self, enemies, map } = ctx;
    if (!self.alive || enemies.length === 0) return { throttle: 0, turn: 0, fire: false };

    // Pick nearest living enemy
    let target = enemies[0];
    let bestD = distance(self, target);
    for (const e of enemies) {
      const d = distance(self, e);
      if (d < bestD) {
        bestD = d;
        target = e;
      }
    }

    // Direct line-of-sight check
    const toTargetAng = bearing(self, target);
    const dir = { x: Math.cos(toTargetAng), y: Math.sin(toTargetAng) };
    const losBlocked = sweepWall(self, dir, bestD, 3, map).hit;

    if (!losBlocked && bestD < 420) {
      const diff = angleDiff(self.angle, toTargetAng);
      return {
        throttle: bestD > 160 ? 0.65 : 0,
        turn: clamp(diff * 4, -1, 1),
        fire: Math.abs(diff) < 0.14 && self.fireCooldown <= 0,
      };
    }

    // Follow BFS path toward enemy
    const path = bfsPath(cellAt(self, map), cellAt(target, map), map);
    const nextCell = path[Math.min(1, path.length - 1)];
    const wp = cellCenter(nextCell.col, nextCell.row, map);
    const diff = angleDiff(self.angle, bearing(self, wp));

    return {
      throttle: Math.abs(diff) < 1.1 ? 0.9 : 0.2,
      turn: clamp(diff * 3.2, -1, 1),
      fire: false,
    };
  }
}
