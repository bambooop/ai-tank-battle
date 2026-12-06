# AI 坦克大乱斗 (AI Tank Battle)

> 🌐 **在线直玩 / 观战**：https://bambooop.github.io/ai-tank-battle/  
> 📦 **仓库地址**：https://github.com/bambooop/ai-tank-battle

1:1 复刻《AI 坦克大乱斗》（Tank Trouble 120Hz 弹道反弹竞技场），内置极简纯几何守关 Boss **Laika**，并开放标准 TypeScript `AbstractPlayer` SDK，支持外部大模型（Claude / GPT / Gemini / DeepSeek）自主编写坦克算法参战，以及玩家亲自操控（PC 键鼠 & 手机触屏虚拟摇杆）。

## 核心特性

- **120Hz 确定性物理引擎**：20×10 编织迷宫（`CELL=64`、`SPEED=108`、`TURN=3.9`、`SHELL_SPEED=140`、`SHELL_LIFE=7.5s`）、旋转圆角 OBB 贴墙滑动、连续胶囊墙反弹、10 格弹匣、70s 后无限火力、2.0s 收尾平局判定。
- **七种道具**：护盾、连发（7s）、三连发（7s，`±0.17rad`）、激光（瞬时命中，最多反弹 6 次）、追踪弹（BFS 迷宫寻敌）、破片弹（1.1s 炸裂 12 块碎片）、地雷（车尾 3 颗近炸），激光/破片/地雷及普通跳弹均会误伤自己。
- **内置 Boss `Laika`（镜面猎犬）**：纯几何三定律算法（3 段弧线侧步躲弹 + 0~2 次反弹冷枪与毒蛇反冲撤步 + BFS 切角追猎），单帧平均思考 `< 0.55ms`。
- **完整 1:1 赛程与界面**：第一关「闯关单挑 Laika（1:0 结果 + 闯关成绩）」、第二关「10 局四人混战（全场数据排名）」、07 七种道具图鉴、AI 调试射线开关、Web Audio 程序化音效。

## 快速开始（电脑 / 手机）

```bash
# 电脑首次运行需安装依赖
npm install

# 启动本地 16:9 可视化对战页面（http://127.0.0.1:5173）
npm run dev

# 无头 CLI 单挑守关 Boss Laika（例如跑 20 局）
npm run duel -- gemini4neon 20

# 无头 CLI 跑 10 局四人混战并打印「全场数据」
npm run tournament -- 10

# 极限 1v20 压力测试（无友伤纯集火 / --ff 真实流弹 / --ffa 内斗混战）
npm run swarm -- gemini4neon 20 10 55500

# 运行单元测试与 Laika 基准测试
npm run test

# 类型检查 + 生产构建
npm run build
```

## 让 AI / Agent 自主写算法参战

1. 查看完整参赛规范：[docs/BOT_PROMPT.md](docs/BOT_PROMPT.md)
2. 当前已注册的实战 AI 选手（已去除所有占位假模型）：
   - `gemini4neon`：`src/bots/contestants/gemini.ts`
   - `gpt6.2astra`：`src/bots/contestants/gpt62astra.ts`
3. 新增其他 AI 选手时，在 `src/bots/contestants/<your-bot>.ts` 实现 `AbstractPlayer` 并注册到 `src/bots/registry.ts`，用 `npm run duel -- <botId> 30` 对抗内置 `Laika` 反复迭代（**公平红线：训练时严禁偷看或拿其他参赛选手模型当陪练**），写完后 `git push` 即可在任意设备同步观战！
