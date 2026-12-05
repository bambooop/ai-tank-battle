import type { TankShape, WeaponType } from './types.ts';

export const CONTEST_PROFILE = {
  tickRate: 120,
  dt: 1 / 120,
  cols: 20,
  rows: 10,
  cell: 64,
  wallRadius: 3,
  speed: 108,
  reverseSpeed: 78,
  turn: 3.9,
  barrelLength: 25,
  shellSpeed: 140,
  shellRadius: 2.7,
  shellLife: 7.5,
  maxAmmo: 10,
  ammoReloadTime: 1.25,
  fireCooldown: 0.22,
  selfHitGrace: 0.12,
  unlimitedAt: 70,
  roundEndGrace: 2.0,
  pickup: {
    firstSpawnAt: 8.0,
    intervalMin: 12.0,
    intervalMax: 16.0,
    maxOnField: 2,
    despawnAfter: 16.0,
    radius: 15,
  },
} as const;

export const WEAPONS = {
  shield: {
    id: 'shield' as const,
    name: '护盾',
    desc: '挡一次攻击，挡完消失',
    color: '#2ea8e6',
    invulnOnBreak: 0.18,
  },
  rapid: {
    id: 'rapid' as const,
    name: '连发',
    desc: '7 秒内开火飞快',
    color: '#d9ad26',
    duration: 7.0,
    cooldown: 0.085,
    reloadMultiplier: 3.6,
  },
  triple: {
    id: 'triple' as const,
    name: '三连发',
    desc: '7 秒内一次打 3 发',
    color: '#24c45c',
    duration: 7.0,
    cooldown: 0.28,
    scatter: [-0.17, 0, 0.17] as readonly number[],
  },
  laser: {
    id: 'laser' as const,
    name: '激光',
    desc: '瞬间射出光束，最多反弹 6 次',
    color: '#df205c',
    charges: 1,
    maxBounces: 6,
    maxRange: 3200,
    radius: 2.0,
    effectDuration: 0.36,
  },
  homing: {
    id: 'homing' as const,
    name: '追踪弹',
    desc: '顺着迷宫追最近的敌人',
    color: '#d45500',
    charges: 1,
    speed: 155,
    turnRate: 6.2,
    life: 9.0,
    radius: 3.6,
    selfHitGrace: 0.22,
  },
  frag: {
    id: 'frag' as const,
    name: '破片弹',
    desc: '飞 1.1 秒后炸成 12 块碎片',
    color: '#14b885',
    charges: 1,
    speed: 145,
    fuse: 1.1,
    radius: 3.8,
    shards: 12,
    shardSpeed: 195,
    shardLife: 2.1,
    shardRadius: 2.2,
  },
  mine: {
    id: 'mine' as const,
    name: '地雷',
    desc: '放在车尾，谁靠近都炸',
    color: '#283044',
    charges: 3,
    cooldown: 0.35,
    armDelay: 0.65,
    triggerRadius: 25,
    blastRadius: 38,
    life: 45.0,
    tailOffset: 19,
  },
} as const;

export const ALL_WEAPON_TYPES: readonly WeaponType[] = [
  'shield',
  'rapid',
  'triple',
  'laser',
  'homing',
  'frag',
  'mine',
];

export const BARREL_LENGTH = CONTEST_PROFILE.barrelLength;
export const SHELL_RADIUS = CONTEST_PROFILE.shellRadius;
export const WALL_RADIUS = CONTEST_PROFILE.wallRadius;
export const MUZZLE_OFFSET = BARREL_LENGTH + SHELL_RADIUS + 0.05;

/**
 * Local-space tank collision & visual rounded-box shapes (+x is forward / cannon direction).
 * Main hull + left/right treads, matching the Tank Trouble proportions inside a CELL=64 corridor.
 */
export const TANK_HALF_LENGTH = 14.5;
export const TANK_HALF_WIDTH = 13.5;
export const TANK_CORNER_RADIUS = 3.0;
export const TANK_BOUND_RADIUS = Math.hypot(TANK_HALF_LENGTH, TANK_HALF_WIDTH);

export const TANK_SHAPES: readonly TankShape[] = [
  // Central hull
  { x: -12, y: -8.5, w: 24, h: 17, r: 3.5 },
  // Left tread
  { x: -14.5, y: -13.5, w: 29, h: 5.5, r: 2.5 },
  // Right tread
  { x: -14.5, y: 8.0, w: 29, h: 5.5, r: 2.5 },
];
