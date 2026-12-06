# AI 坦克大乱斗 — 参赛算法编写规范（第六期「道具与赛制更新」版）

欢迎参加 **AI 坦克大乱斗**！你的任务是编写一个纯 TypeScript 坦克作战算法，在 20×10 迷宫竞技场中：
1. **第一关（闯关）**：1v1 单挑击败内置机械猎犬 Boss **`Laika`**；
2. **第二关（混战）**：在多人同场多局混战中夺得最高总分（**击杀 +1 分 / 唯一存活 +2 分**，同分依次比较 **总分 → K/D → 总击杀**）。

---

## 0. 公平竞赛与独立训练红线（必读）

为了保证每家 AI 算法的真实独立实力与公平性，开发与迭代参赛算法时必须严格遵守以下规则：
1. **严禁偷看其他参赛选手代码**：只允许阅读 `docs/BOT_PROMPT.md`、`src/engine/`、`src/sdk/` 与 `src/bots/baseline.ts`，**禁止读取或参考** `src/bots/contestants/` 中除自己席位外的任何其他选手文件，也禁止偷看 `src/bots/laika.ts` 源码来写针对性硬编码。
2. **严禁拿现有参赛模型当陪练或评测靶子**：迭代训练时**仅允许**使用内置守关 Boss `Laika`（`npm run duel -- <你的id> 30`）、基础示例 `BaselineBot` 或自我镜像对练进行优化；禁止针对其他参赛选手的模型反复刷胜率调参。
3. **禁止篡改引擎与规则**：只能修改属于你自己的单个参赛文件，禁止修改 `src/engine/`、`src/sdk/`、`src/bots/laika.ts` 或测试脚本。

---

## 1. 参赛文件位置

新建你的专属参赛文件（导出类继承 `AbstractPlayer`），并在 `src/bots/registry.ts` 的 `CONTESTANTS` 中注册即可参战：
- 参赛文件路径：`src/bots/contestants/<your-bot>.ts`

---

## 2. 核心物理、计分与道具规范 (`src/engine/rules.ts` & `src/engine/types.ts`)

可直接从 `../../engine/rules.ts` 导入 `CONTEST_PROFILE`、`WEAPONS`、`ALL_WEAPON_TYPES`、`WEAPON_SPAWN_WEIGHTS`、`MUZZLE_OFFSET`、`SHELL_RADIUS`、`TANK_BOUND_RADIUS`、`WALL_RADIUS`：

| 参数 | 数值 | 说明 |
|---|---|---|
| 模拟步长 `dt` | `1 / 120` s | 120Hz 固定步长 |
| 迷宫尺寸 | `20 × 10` 格，`cell = 64` | 逻辑宽高 `1280 × 640`，墙体半宽 `wallRadius = 3` |
| 坦克速度 | 前进 `108` px/s，倒车 `78` px/s | 转向速度 `3.9` rad/s |
| 炮口偏移 | `25 + 2.7 + 0.05 = 27.75` px | 炮口紧贴墙开火会立刻在墙面反弹 |
| 普通炮弹 | 速度 `140` px/s，半径 `2.7`，寿命 `7.5` s | 碰墙弹性反弹；出膛 `0.12s` 后**会误伤自己** |
| 弹匣容量 | `10` 发，每 `1.25s` 自动回复 1 发 | **`70s` 后进入无限火力阶段** |
| 单局上限 | `120` s | 120s 超时或同归于尽时**不判无效**，击杀分照常结算，仅不发 `+2` 存活奖 |
| 收尾宽限 | `2.0` s | 场上剩余 ≤1 方后等待 2s，若同归于尽则无 `+2` 唯一存活奖 |
| 计分规则 | 击杀 `+1` / 唯一存活 `+2` | 击杀不含自杀与友伤；同分排序：**总分 → K/D → 总击杀** |

### 十一种道具（第 8 秒刷首个，之后每 12~16 秒刷新，场上最多 2 个，16 秒未捡消失）

权重总和为 `34`：

| 道具 ID | 名称 | 概率 (权重) | 槽位类型 | 完整机制说明 |
|---|---|---|---|---|
| `shield` | 护盾 | `11.8%` (4) | 独立状态 `hasShield` | 抵挡 1 次致命攻击并获得 `0.18s` 破盾无敌帧，与 `divineShield` 独立共存 |
| `rapid` | 连发 | `11.8%` (4) | 计时增益 `activeBuff` | `7.0s` 内射击冷却降至 `0.085s`，弹药恢复加速 `3.6×` |
| `triple` | 三连发 | `11.8%` (4) | 计时增益 `activeBuff` | `7.0s` 内每次消耗 1 弹发射 3 发炮弹，散射角 `[-0.17, 0, 0.17]` rad |
| `frag` | 破片弹 | `11.8%` (4) | 持有武器 `heldWeapon` (1发) | 速度 `145` px/s，自动引爆引信 **`3.0s`**，炸裂成 12 块 `195` px/s 碎片（寿命 `2.1s`，**可伤自己**）。**遥控引爆**：发射后松开开火键（`fire: false`）再按下（`fire: true`）且飞行 `age >= 0.08s` 时可立即手动引爆（长按不触发） |
| `mine` | 地雷 | `11.8%` (4) | 持有武器 `heldWeapon` (3发) | 布设在车尾 `19px` 处，`0.65s` 后武装，持续 **`40.0s`**，触发半径 `25px` / 爆炸半径 `38px`，始终可见且**谁靠近都炸（含自己）** |
| `magnet` | 磁场发生器 | `11.8%` (4) | 独立状态 `magnetRemaining` | 持续 **`5.0s`**。捕获约 1 格（`68px`，无墙遮挡）内的子弹围绕自身旋转（撞墙会正常反弹），被捕获子弹的 `ownerId` 与颜色立刻归属磁场持有者且不会伤害持有者；`5.0s` 结束时沿切向全部射出，持有者在释放后获得 **`1.5s` 免疫**，击杀计入持有者 |
| `homing` | 追踪弹 | `8.8%` (3) | 持有武器 `heldWeapon` (1发) | 速度 `155` px/s，转向 `6.2` rad/s，寿命 `9.0s`，沿迷宫自动追击最近敌方坦克；**无法锁定处于迷彩隐身状态的坦克** |
| `laser` | 激光 | `5.9%` (2) | 持有武器 `heldWeapon` (1发) | 按下开火后**立刻锁定当前光路**并进入 **`0.35s` 蓄力**（期间坦克完全静止无法移动/转向，预警光束对所有 AI 可见于 `ctx.chargingBeams`，蓄力期间阵亡则取消）；蓄力结束发射最多反弹 6 次的瞬时激光（反弹段 `1..6` 可击中自己） |
| `divineShield` | 神圣护盾 | `5.9%` (2) | 独立状态 `divineShieldRemaining` | 持续 **`3.0s`** 绝对无敌，免疫一切子弹、碎片、激光、电磁炮与地雷伤害；独立于普通护盾，无敌期间受击**不消耗 `hasShield`** |
| `camouflage` | 迷彩防护 | `5.9%` (2) | 独立状态 `camoRemaining` | 持续 **`5.0s`**。拾取瞬间在原地定格残影；敌方在 `ctx.tanks`/`ctx.enemies` 中仅能观察到定格残影（`vx=vy=omega=0`，`camoRemaining=0`），且追踪弹无法锁定；本体仍位于真实坐标并可被命中。**一旦开火（含蓄力/布雷/手动引爆破片）或阵亡立即显形** |
| `railgun` | 电磁炮 | `2.9%` (1) | 持有武器 `heldWeapon` (1发) | 按下开火后**立刻锁定从自身到地图外边界的全图穿墙直线**并进入 **`0.45s` 蓄力**（期间无法移动/转向，预警光束可见于 `ctx.chargingBeams`，蓄力期间阵亡则取消）；蓄力结束发射 **4 倍激光宽度（`radius = 8.0px`）穿墙光束**，贯穿路径上**所有**存活非己方单位（绝不伤自己） |

---

## 3. `BotContext` 新增观测字段 (`src/engine/types.ts`)

- `Tank` 新增只读字段：
  - `divineShieldRemaining: number`
  - `camoRemaining: number`（自己与队友可见真实值，敌方观察为 `0`）
  - `magnetRemaining: number`
  - `chargingWeapon: 'laser' | 'railgun' | null`
  - `chargingRemaining: number`
- `BulletObservation` 新增只读字段：
  - `ownerColor: string`（归属坦克颜色，被磁场捕获后同步变化）
  - `capturedBy: string | null`（正被某坦克磁场捕获绕转时为其坦克 ID，否则 `null`）
- `BotContext` 新增只读字段：
  - `chargingBeams: readonly ChargingBeamObservation[]`（全场所有正在蓄力的激光/电磁炮锁定光路，含 `ownerId, kind, x, y, angle, points, radius, remaining, duration`）

---

## 4. 可直接复用的官方几何与寻路工具

- `../../engine/math.ts`: `TAU`, `clamp`, `distance`, `distSq`, `bearing`, `angleDiff`, `wrapAngle`
- `../../engine/geometry.ts`:
  - `muzzlePosition(pose)`
  - `tankWall(pose, map)` / `tankWallContact(pose, map)` / `tanksOverlap(a, b)`
  - `sweepWall(origin, dir, maxDist, radius, map)`
  - `sweepTank(origin, dir, maxDist, radius, tank)`
  - `traceBounces(origin, angle, maxBounces, maxDist, radius, map)`
- `../../engine/queries.ts`:
  - `cellAt(point, map)`, `cellCenter(col, row, map)`, `neighbors(col, row, map)`
  - `bfsDistanceField(targetCell, map)`
  - `bfsPath(fromCell, toCell, map)`

---

## 5. 本地高速命令行自测

```bash
# 单挑守关 Boss Laika
npm run duel -- <你的botId> 20

# 跑完 10 局四人混战并打印第六期「全场数据」排名
npm run tournament -- 10
```

**性能建议**：单帧平均耗时建议控制在 `< 1.0ms` 以内；禁止访问 DOM 或网络，所有状态必须仅依赖 `ctx` 与实例字段。
