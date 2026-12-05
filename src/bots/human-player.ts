import { AbstractPlayer } from '../sdk/abstract-player.ts';
import { angleDiff, clamp, wrapAngle } from '../engine/math.ts';
import type { BotContext, Decision } from '../engine/types.ts';

export interface HumanInputState {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  fire: boolean;
  /** Optional touch joystick vector (-1..1, -1..1). When active, steers tank smoothly toward stick direction. */
  joyActive: boolean;
  joyX: number;
  joyY: number;
  touchFire: boolean;
}

export function createInitialHumanInput(): HumanInputState {
  return {
    up: false,
    down: false,
    left: false,
    right: false,
    fire: false,
    joyActive: false,
    joyX: 0,
    joyY: 0,
    touchFire: false,
  };
}

/**
 * Human-controlled green "我" tank matching the intro scene of the reference video.
 * Supports both desktop keyboard (WASD / Arrow keys + Space/J/Enter) and mobile touch virtual joystick.
 */
export class HumanPlayer extends AbstractPlayer {
  private input: HumanInputState;
  private fireQueued = false;

  constructor(input: HumanInputState) {
    super({
      id: 'human',
      name: '我 (玩家)',
      shortName: '我',
      subtitle: 'Keyboard & Touch',
      color: '#2ecc71',
      isHuman: true,
    });
    this.input = input;
  }

  queueFire(): void {
    this.fireQueued = true;
  }

  decide(ctx: BotContext): Decision {
    const fire = this.input.fire || this.input.touchFire || this.fireQueued;
    this.fireQueued = false;

    // Touch virtual joystick: intuitive directional steering toward stick heading
    if (this.input.joyActive) {
      const mag = Math.hypot(this.input.joyX, this.input.joyY);
      if (mag > 0.14) {
        const targetAng = Math.atan2(this.input.joyY, this.input.joyX);
        const diff = angleDiff(ctx.self.angle, targetAng);
        // If pointing nearly backwards (>125 deg), reverse smoothly instead of awkward spin
        if (Math.abs(diff) > 2.2) {
          const backDiff = angleDiff(ctx.self.angle, wrapAngle(targetAng + Math.PI));
          return {
            throttle: -clamp(mag, 0.35, 1),
            turn: clamp(backDiff * 3.0, -1, 1),
            fire,
          };
        }
        return {
          throttle: clamp(mag * Math.max(0.25, Math.cos(diff)), 0, 1),
          turn: clamp(diff * 3.2, -1, 1),
          fire,
        };
      }
      return { throttle: 0, turn: 0, fire };
    }

    // Classic Tank Trouble keyboard control
    const throttle = (this.input.up ? 1 : 0) - (this.input.down ? 1 : 0);
    const turn = (this.input.right ? 1 : 0) - (this.input.left ? 1 : 0);
    return { throttle, turn, fire };
  }
}
