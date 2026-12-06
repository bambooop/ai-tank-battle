import type { ContestantMatchStats, TankShape, WeaponType } from './types.ts';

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
  maxRoundDuration: 120,
  roundEndGrace: 2.0,
  scoring: {
    killPoints: 1,
    survivorBonus: 2,
  },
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
    desc: '挡一次致命攻击，挡完消失（与神圣护盾独立）',
    color: '#2ea8e6',
    invulnOnBreak: 0.18,
    spawnWeight: 4,
  },
  rapid: {
    id: 'rapid' as const,
    name: '连发',
    desc: '7 秒内开火飞快，弹药恢复加速 3.6×',
    color: '#d9ad26',
    duration: 7.0,
    cooldown: 0.085,
    reloadMultiplier: 3.6,
    spawnWeight: 4,
  },
  triple: {
    id: 'triple' as const,
    name: '三连发',
    desc: '7 秒内一次消耗 1 弹打 3 发散射炮弹',
    color: '#24c45c',
    duration: 7.0,
    cooldown: 0.28,
    scatter: [-0.17, 0, 0.17] as readonly number[],
    spawnWeight: 4,
  },
  laser: {
    id: 'laser' as const,
    name: '激光',
    desc: '蓄力 0.35 秒锁定光路（期间不可移动），发射最多反弹 6 次的瞬时激光',
    color: '#df205c',
    charges: 1,
    chargeTime: 0.35,
    maxBounces: 6,
    maxRange: 3200,
    radius: 2.0,
    effectDuration: 0.36,
    spawnWeight: 2,
  },
  homing: {
    id: 'homing' as const,
    name: '追踪弹',
    desc: '沿迷宫自动拐弯追击最近敌人（无法锁定迷彩隐身目标）',
    color: '#d45500',
    charges: 1,
    speed: 155,
    turnRate: 6.2,
    life: 9.0,
    radius: 3.6,
    selfHitGrace: 0.22,
    spawnWeight: 3,
  },
  frag: {
    id: 'frag' as const,
    name: '破片弹',
    desc: '飞 3 秒后炸成 12 块碎片；飞行中松开再按开火键可提前遥控引爆',
    color: '#14b885',
    charges: 1,
    speed: 145,
    fuse: 3.0,
    manualDetonateMinAge: 0.08,
    radius: 3.8,
    shards: 12,
    shardSpeed: 195,
    shardLife: 2.1,
    shardRadius: 2.2,
    spawnWeight: 4,
  },
  mine: {
    id: 'mine' as const,
    name: '地雷',
    desc: '放在车尾，持续 40 秒，谁靠近都炸（含自己）',
    color: '#283044',
    charges: 3,
    cooldown: 0.35,
    armDelay: 0.65,
    triggerRadius: 25,
    blastRadius: 38,
    life: 40.0,
    tailOffset: 19,
    spawnWeight: 4,
  },
  divineShield: {
    id: 'divineShield' as const,
    name: '神圣护盾',
    desc: '3 秒内绝对无敌，免疫一切伤害且不消耗普通护盾',
    color: '#f59e0b',
    duration: 3.0,
    spawnWeight: 2,
  },
  camouflage: {
    id: 'camouflage' as const,
    name: '迷彩防护',
    desc: '5 秒内敌方仅见原地定格残影，且追踪弹无法锁定（开火即显形）',
    color: '#65a30d',
    duration: 5.0,
    spawnWeight: 2,
  },
  magnet: {
    id: 'magnet' as const,
    name: '磁场发生器',
    desc: '5 秒内捕获约 1 格内子弹绕身旋转并归己所有，结束时射出（1.5 秒免疫）',
    color: '#7c3aed',
    duration: 5.0,
    radius: 68,
    orbitRadius: 34,
    orbitAngularSpeed: 5.4,
    releaseImmunity: 1.5,
    spawnWeight: 4,
  },
  railgun: {
    id: 'railgun' as const,
    name: '电磁炮',
    desc: '蓄力 0.45 秒锁定全图直线（期间不可移动），发射 4 倍宽度穿墙光束贯穿所有目标',
    color: '#2563eb',
    charges: 1,
    chargeTime: 0.45,
    radius: 8.0,
    effectDuration: 0.45,
    spawnWeight: 1,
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
  'divineShield',
  'camouflage',
  'magnet',
  'railgun',
];

/** Exact Episode 6 weighted spawn table (total = 34): 4/34=11.8%, 3/34=8.8%, 2/34=5.9%, 1/34=2.9%. */
export const WEAPON_SPAWN_WEIGHTS: Readonly<Record<WeaponType, number>> = {
  shield: WEAPONS.shield.spawnWeight,
  rapid: WEAPONS.rapid.spawnWeight,
  triple: WEAPONS.triple.spawnWeight,
  frag: WEAPONS.frag.spawnWeight,
  mine: WEAPONS.mine.spawnWeight,
  magnet: WEAPONS.magnet.spawnWeight,
  homing: WEAPONS.homing.spawnWeight,
  laser: WEAPONS.laser.spawnWeight,
  divineShield: WEAPONS.divineShield.spawnWeight,
  camouflage: WEAPONS.camouflage.spawnWeight,
  railgun: WEAPONS.railgun.spawnWeight,
};

export const WEAPON_SPAWN_TOTAL_WEIGHT = ALL_WEAPON_TYPES.reduce(
  (acc, w) => acc + WEAPON_SPAWN_WEIGHTS[w],
  0
);

export function computeKdRatio(kills: number, deaths: number): number {
  return deaths > 0 ? kills / deaths : kills;
}

/** Episode 6 official tiebreaker order: Total Points -> K/D -> Total Kills -> Fewest Deaths. */
export function compareMatchStats(a: ContestantMatchStats, b: ContestantMatchStats): number {
  if (b.score !== a.score) return b.score - a.score;
  const kdDiff = computeKdRatio(b.kills, b.deaths) - computeKdRatio(a.kills, a.deaths);
  if (Math.abs(kdDiff) > 1e-9) return kdDiff;
  if (b.kills !== a.kills) return b.kills - a.kills;
  return a.deaths - b.deaths;
}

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
