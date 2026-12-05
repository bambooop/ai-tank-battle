# AI 坦克大乱斗 — 参赛算法编写规范（供大模型自主写代码用）

欢迎参加 **AI 坦克大乱斗**！你的任务是编写一个纯 TypeScript 坦克作战算法，在 20×10 迷宫竞技场中：
1. **第一关（闯关）**：1v1 单挑击败内置机械猎犬 Boss **`Laika`**；
2. **第二关（混战）**：在 4 人同场 10 局混战中夺得最高存活分（每局最后存活者 +1 分）。

---

## 0. 公平竞赛与独立训练红线（必读）

为了保证每家 AI 算法的真实独立实力与公平性，开发与迭代参赛算法时必须严格遵守以下规则：
1. **严禁偷看其他参赛选手代码**：只允许阅读 `docs/BOT_PROMPT.md`、`src/engine/`、`src/sdk/` 与 `src/bots/baseline.ts`，**禁止读取或参考** `src/bots/contestants/` 中除自己席位外的任何其他选手文件（例如已完成的 `gemini.ts` 等），也禁止偷看 `src/bots/laika.ts` 源码来写针对性硬编码。
2. **严禁拿现有参赛模型当陪练或评测靶子**：迭代训练时**仅允许**使用内置守关 Boss `Laika`（`npm run duel -- <你的id> 30`）、基础示例 `BaselineBot` 或自我镜像对练进行优化；禁止针对其他参赛选手的模型反复刷胜率调参。
3. **禁止篡改引擎与规则**：只能修改属于你自己的单个参赛文件，禁止修改 `src/engine/`、`src/sdk/`、`src/bots/laika.ts` 或测试脚本。

---

## 1. 参赛文件位置

新建你的专属参赛文件（导出类继承 `AbstractPlayer`），并在 `src/bots/registry.ts` 的 `CONTESTANTS` 中注册即可参战（已去除所有占位假模型）：
- 当前已注册选手：`gemini4neon`（`src/bots/contestants/gemini.ts`，**开发其他 AI 时严禁读取或参考此文件**）
- 新增选手示例：`src/bots/contestants/<your-bot>.ts`（例如 `claude.ts` / `gpt.ts` / `deepseek.ts`）

---

## 2. 核心物理与规则常量 (`src/engine/rules.ts`)

可从 `../../engine/rules.ts` 直接导入 `CONTEST_PROFILE`、`WEAPONS`、`MUZZLE_OFFSET`、`SHELL_RADIUS`、`TANK_BOUND_RADIUS`、`WALL_RADIUS`：

| 参数 | 数值 | 说明 |
|---|---|---|
| 模拟步长 `dt` | `1 / 120` s | 120Hz 固定步长 |
| 迷宫尺寸 | `20 × 10` 格，`cell = 64` | 逻辑宽高 `1280 × 640`，墙体半宽 `wallRadius = 3` |
| 坦克速度 | 前进 `108` px/s，倒车 `78` px/s | 转向速度 `3.9` rad/s |
| 炮口偏移 | `25 + 2.7 + 0.05 = 27.75` px | 炮口紧贴墙开火会立刻在墙面反弹 |
| 普通炮弹 | 速度 `140` px/s，半径 `2.7`，寿命 `7.5` s | 碰墙弹性反弹；出膛 `0.12s` 后**会误伤自己** |
| 弹匣容量 | `10` 发，每 `1.25s` 自动回复 1 发 | **`70s` 后进入无限火力阶段** |
| 收尾宽限 | `2.0` s | 场上剩余 ≤1 辆坦克后等待 2s，若同归于尽判「平局」 |

### 七种道具（第 8 秒刷首个，之后每 12~16 秒刷新，场上最多 2 个，16 秒未捡消失）
1. **护盾 (`shield`)**：挡一次致命攻击后消失（破盾给 `0.18s` 保护帧）。
2. **连发 (`rapid`)**：`7s` 内射击冷却降至 `0.085s`，弹药恢复加快 `3.6×`。
3. **三连发 (`triple`)**：`7s` 内每次消耗 1 弹发射 3 发炮弹，散射角 `[-0.17, 0, 0.17]` rad。
4. **激光 (`laser`)**：单发瞬时命中光束，最多反弹 **6 次**，**反弹段会击中自己**！
5. **追踪弹 (`homing`)**：速度 `155` px/s，沿迷宫 BFS 自动拐弯追踪最近敌人。
6. **破片弹 (`frag`)**：飞行 `1.1s` 后炸裂成 **12 块**高速碎片（`195` px/s），**碎片会炸死自己**！
7. **地雷 (`mine`)**：3 颗充能，布设在车尾，`0.65s` 后武装完成，**谁靠近都炸（含自己）**！

---

## 3. 可直接复用的官方几何与寻路工具

为了让你专注于战术思考，无需重写基础几何，可直接导入：
- `../../engine/math.ts`: `TAU`, `clamp`, `distance`, `distSq`, `bearing`, `angleDiff`, `wrapAngle`
- `../../engine/geometry.ts`:
  - `muzzlePosition(pose)`
  - `tankWall(pose, map)` / `tankWallContact(pose, map)` / `tanksOverlap(a, b)`
  - `sweepWall(origin, dir, maxDist, radius, map)` — 精确圆扫掠胶囊墙
  - `sweepTank(origin, dir, maxDist, radius, tank)` — 精确弹道扫掠坦克 OBB
  - `traceBounces(origin, angle, maxBounces, maxDist, radius, map)` — 多段墙壁反弹轨迹
- `../../engine/queries.ts`:
  - `cellAt(point, map)`, `cellCenter(col, row, map)`, `neighbors(col, row, map)`
  - `bfsDistanceField(targetCell, map)` — 极速 200 格全图最短步数场
  - `bfsPath(fromCell, toCell, map)` — 迷宫最短路径

---

## 4. `AbstractPlayer` 接口示例

```ts
import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import type { BotContext, Decision } from '../../engine/types.ts';

export class MyContestant extends AbstractPlayer {
  onRoundStart(roundIndex: number, seed: number): void {
    // 每局开始重置内部状态（可选）
  }

  decide(ctx: BotContext): Decision {
    // 方式 A：单帧即时控制
    return {
      throttle: 1, // -1 (全速倒车) .. 1 (全速前进)
      turn: 0,     // -1 (左转) .. 1 (右转)
      fire: false,
      // 可选：提供 debug 供前端「AI 射线」模式可视化你的思路
      debug: { mode: 'ATTACK' },
    };

    // 方式 B：也可以返回多帧分段规划（减少每帧算力消耗）
    // return { segments: [{ ticks: 4, throttle: 1, turn: -0.5, fire: false }] };
  }
}
```

---

## 5. 本地高速命令行自测

写完算法后，用以下命令在几秒内无头跑完几十局评测并迭代优化：

```bash
# 单挑守关 Boss Laika（默认 10 局，可指定局数与种子）
npm run duel -- <你的botId> 20

# 跑完 10 局四人混战并打印「全场数据」排名
npm run tournament -- 10
```

**性能建议**：单帧平均耗时建议控制在 `< 1.0ms` 以内；禁止访问 DOM 或网络，所有状态必须仅依赖 `ctx` 与实例字段。
