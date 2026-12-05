export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Wall {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly horizontal: boolean;
}

export interface TankPose {
  readonly x: number;
  readonly y: number;
  readonly angle: number;
}

export interface TankShape {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly r: number;
}

export type WeaponType =
  | 'shield'
  | 'rapid'
  | 'triple'
  | 'laser'
  | 'homing'
  | 'frag'
  | 'mine';

export type HeldWeaponType = 'laser' | 'homing' | 'frag' | 'mine';
export type TimedBuffType = 'rapid' | 'triple';
export type BulletKind = 'normal' | 'homing' | 'frag' | 'shard';

export interface Tank {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly color: string;
  readonly isBoss?: boolean;
  readonly isHuman?: boolean;
  readonly team?: string;
  readonly x: number;
  readonly y: number;
  readonly angle: number;
  readonly vx: number;
  readonly vy: number;
  readonly omega: number;
  readonly alive: boolean;
  readonly ammo: number;
  readonly ammoProgress: number;
  readonly fireCooldown: number;
  readonly hasShield: boolean;
  readonly activeBuff: TimedBuffType | null;
  readonly buffRemaining: number;
  readonly heldWeapon: HeldWeaponType | null;
  readonly heldCharges: number;
  readonly shieldInvuln: number;
  readonly kills: number;
  readonly deaths: number;
  readonly shots: number;
}

export interface BulletObservation {
  readonly id: number;
  readonly ownerId: string;
  readonly kind: BulletKind;
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly angle: number;
  readonly radius: number;
  readonly speed: number;
  readonly age: number;
  readonly life: number;
  readonly remaining: number;
  readonly bounces: number;
  readonly targetId?: string | null;
}

export interface MineObservation {
  readonly id: number;
  readonly ownerId: string;
  readonly x: number;
  readonly y: number;
  readonly armed: boolean;
  readonly armRemaining: number;
  readonly triggerRadius: number;
  readonly blastRadius: number;
  readonly age: number;
  readonly life: number;
}

export interface PickupObservation {
  readonly id: number;
  readonly type: WeaponType;
  readonly x: number;
  readonly y: number;
  readonly age: number;
  readonly life: number;
  readonly remaining: number;
}

export interface LaserBeamEffect {
  readonly id: number;
  readonly ownerId: string;
  readonly color: string;
  readonly points: readonly Point[];
  readonly age: number;
  readonly duration: number;
}

export interface DeadMarker {
  readonly x: number;
  readonly y: number;
  readonly tankId: string;
  readonly color: string;
}

export interface ReadonlyGameMap {
  readonly cols: number;
  readonly rows: number;
  readonly cell: number;
  readonly width: number;
  readonly height: number;
  readonly wallRadius: number;
  readonly walls: readonly Wall[];
  /** hWalls[r][c] is true if there is a horizontal wall on top edge of cell (c, r), r in [0..rows], c in [0..cols-1] */
  readonly hWalls: readonly (readonly boolean[])[];
  /** vWalls[r][c] is true if there is a vertical wall on left edge of cell (c, r), r in [0..rows-1], c in [0..cols] */
  readonly vWalls: readonly (readonly boolean[])[];
}

export interface CollisionHit {
  readonly hit: boolean;
  readonly dist: number;
  readonly point: Point;
  readonly normal: Point;
  readonly wall?: Wall;
}

export interface BounceTrace {
  readonly points: readonly Point[];
  readonly segments: readonly {
    readonly from: Point;
    readonly to: Point;
    readonly dir: Point;
    readonly dist: number;
    readonly bounceIndex: number;
  }[];
  readonly totalDist: number;
  readonly bounces: number;
}

export interface DecisionSegment {
  readonly ticks: number;
  readonly throttle: number; // -1..1
  readonly turn: number; // -1..1
  readonly fire: boolean;
}

export interface BotDebugInfo {
  readonly mode?: string;
  readonly aimRays?: readonly (readonly Point[])[];
  readonly evadeVector?: { readonly from: Point; readonly to: Point };
  readonly pathPoints?: readonly Point[];
  readonly targetPoint?: Point;
}

export interface Decision {
  readonly throttle?: number; // -1..1
  readonly turn?: number; // -1..1
  readonly fire?: boolean;
  readonly segments?: readonly DecisionSegment[];
  readonly debug?: BotDebugInfo;
}

export interface BotContext {
  readonly tick: number;
  readonly time: number;
  readonly dt: number;
  readonly unlimitedAmmo: boolean;
  readonly map: ReadonlyGameMap;
  readonly self: Tank;
  readonly tanks: readonly Tank[];
  readonly enemies: readonly Tank[];
  readonly bullets: readonly BulletObservation[];
  readonly mines: readonly MineObservation[];
  readonly pickups: readonly PickupObservation[];
}

export type RoundEvent =
  | { readonly type: 'fire'; readonly tankId: string; readonly kind: BulletKind | 'laser' | 'mine'; readonly x: number; readonly y: number; readonly angle: number }
  | { readonly type: 'bounce'; readonly x: number; readonly y: number }
  | { readonly type: 'pickup'; readonly tankId: string; readonly weapon: WeaponType; readonly x: number; readonly y: number }
  | { readonly type: 'shield_break'; readonly tankId: string; readonly x: number; readonly y: number }
  | { readonly type: 'frag_explode'; readonly x: number; readonly y: number }
  | { readonly type: 'mine_explode'; readonly x: number; readonly y: number }
  | { readonly type: 'kill'; readonly victimId: string; readonly killerId: string | null; readonly x: number; readonly y: number; readonly color: string }
  | { readonly type: 'round_end'; readonly winnerId: string | null; readonly isDraw: boolean };

export interface RoundOutcome {
  readonly finished: boolean;
  readonly winnerId: string | null;
  readonly winnerTeam?: string | null;
  readonly isDraw: boolean;
  readonly duration: number;
}

export interface ContestantMetadata {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly subtitle?: string;
  readonly color: string;
  readonly isBoss?: boolean;
  readonly isHuman?: boolean;
}

export interface ContestantMatchStats {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly color: string;
  readonly isBoss?: boolean;
  readonly isHuman?: boolean;
  score: number;
  kills: number;
  deaths: number;
  shots: number;
  totalTimeSec: number;
}
