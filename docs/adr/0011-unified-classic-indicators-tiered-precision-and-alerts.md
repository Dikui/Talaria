---
status: accepted
---

# ADR-0011：统一经典技术指标共享引擎、分层精度边界与通用指标预警（修订 ADR-0004、ADR-0008、ADR-0009 §3）

## 背景与决定

在 [ADR-0008](./0008-vela-workspace-shell-and-layer-taxonomy.md) 与 [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md) 下，工作台将 Vela 原生内置的 ~106 项经典技术指标标记为「仅看盘 / View Only」，而将 `plugins/` 中的 11 项微结构/市场结构/信号插件标记为「核心·可预警 / Core · Alertable」。该二分法源于此前 `@luxalgo/vela` 尚为外部预编译包、且 [ADR-0004](./0004-isomorphic-typescript-plugin-architecture.md) 要求所有指标一律使用 `decimal.js` 的历史约束。

随着 `@talaria/vela` 已收编为内部工作区源码包，且分析显示经典技术指标本身已是零 DOM、零 I/O 的纯函数（`ClassicIndicatorSpec`），继续维持「仅看盘 vs 核心·可预警」人为割裂会导致常用指标（EMA、VWAP、RSI、MACD、ATR、Supertrend、布林带等）无法驱动 7×24 后台 `Alert`、无法在 `Evidence Snapshot` 中被 `External Agent` 读取参数与序列值、也无法由 `Research Tool` 执行同源历史扫描。参照 NautilusTrader、Hummingbot 与 TradingView 等成熟系统的行业实践，我们在严格保留 [ADR-0002](./0002-six-module-dag-and-permission-gateway.md) 六模块单向依赖 DAG 与 [ADR-0005](./0005-phase1-non-execution-scope-and-execution-seam.md) 执行隔离的前提下，做出以下四项正式决定（并同步局部微调 [ADR-0001](./0001-electron-typescript-single-language-stack.md) 的全量禁浮点表述）：

### 1. 抽离零 I/O L0 共享包 `@talaria/classic-indicators`

- **单一真相源纯计算包**：将原本位于 `packages/vela` 中的纯单标的 OHLCV 经典指标公式、`ClassicIndicatorSpec` 定义（约 102 项）、元数据与本地化键（`MessageLike`）以及共享调色板/辅助函数，抽离为私有 L0 零 I/O 工作区包 `packages/classic-indicators`（`@talaria/classic-indicators`）。
- **静态纯净红线**：`@talaria/classic-indicators` 严禁引入任何 `node:*`、磁盘、网络、`Date.now()` 墙钟、DOM/Canvas API 或外部 `@luxalgo/*` 依赖；静态边界门禁允许 `@talaria/vela`、`@talaria/core` 与 `@talaria/research` 消费该包。
- **双端同源执行与按需适配器**：
  - `@talaria/vela` 直接消费 `@talaria/classic-indicators` 维持 60fps 画布渲染（支持主图/副图叠加、填充带 `bands`、参考水平 `levels`、折线 `polylines`、偏移与形成中 K 线实时更新）；
  - `Deterministic Core` 与 `Research Tool` 通过**单一统一核心适配器**将单标的 `ClassicIndicatorSpec` 按 `TalariaPlugin` 契约按需包装接入（未挂图、未设活跃 `Alert` 且未运行扫描时消耗零后台 CPU）；
  - **多实例执行与向后兼容快照**：支持按「实例标识 + 规范化参数」在实时图表上下文与 `Snapshot Plugin Context` 中同时运行同指标多实例（如 `EMA 20` / `EMA 50` / `EMA 200`）；扩展后的 `Snapshot Plugin Context` 保持 SHA-256 校验与旧快照回放向后兼容。

### 2. 对齐 NautilusTrader / Hummingbot 的分层精度边界与两规则判定铁律

用**机械可验证的分层精度边界**替代“所有指标一刀切使用 `decimal.js`”，由 `scripts/check-boundaries.mjs` 静态强制执行：

- **严格 `decimal.js` 零浮点区（`noRawFloat: true`，绝不放宽）**：
  - `Data Foundation`（冷热库与 `DECIMAL` Parquet）；
  - `Instrument` `tickSize` / `stepSize` 规格与步长量化；
  - `Execution Seam`（订单、仓位、手续费、保证金与两阶段账本）；
  - 全部精确市场结构、永续微结构与交易信号插件（如 `bos-choch`、`fvg`、`swing-key-level`、`confluence-band`、`liquidation-clusters`、`orderflow-cvd`、`orderbook-liquidity`、`perp-derivatives`、`liquidation-flow`、`bos-pullback`、`structure-touch`）；
  - 全部 `HUMAN` 与 `AI` 热加载 `Plugin`（`plugins/` 目录）。
- **统计 `number` 显式豁免区（仅限 `@talaria/classic-indicators`）**：
  - `@talaria/classic-indicators` 在内部连续统计公式（含 `Math.sqrt`、`Math.log`、`Math.exp` 等初等函数）中使用原生 IEEE-754 `number`，并在输入边界将来自 `Point-in-Time Snapshot` 的闭合 `BarRecord` OHLCV `DecimalStr` 统一转换喂入；
  - 因 `Workbench`、`Deterministic Core`、`Snapshot Chart Replay` 与 `Research Tool` 运行同一份 V8 纯函数，实时求值、快照固化与历史回放保持逐位一致，同时避免 JS 运行时为 100+ 统计指标分配海量 `Decimal` 对象带来的性能与 GC 开销。
- **新增指标两规则机械判定铁律**：
  1. **纯单标的连续 OHLCV 统计公式**（平滑、振荡器、通道类近似连续指标）→ 放入 `@talaria/classic-indicators`（使用 `number` + 9 位小数比较舍入）。
  2. **其余任何需求**（涉及非 OHLCV 数据如资金费率/OI/盘口/强平或跨周期防前视、精确价格/结构边界判定、资金/成交量账本计算、交易信号判定，或任何人工/`AI` 热加载 `Plugin`）→ 编写 `plugins/` 中的 `Plugin`，强制使用 `decimal.js` 并受 `noRawFloat: true` 静态门禁约束。

### 3. 对齐 TradingView 的 9 位小数比较消抖与通用 `indicator_condition` 预警

- **标准化 9 位小数比较舍入**：借鉴 TradingView Pine Script 比较消抖机制，`@talaria/classic-indicators` 提供统一比较原语（`roundIndicatorValue9`、`compareIndicatorValues`、`detectSeriesCrossing`），在执行阈值比较或上下穿判定前将双侧操作数统一舍入至 9 位小数，消除 IEEE-754 尾数微小漂移导致的假交叉或边界抖动。
- **通用指标条件契约（`indicator_condition`）**：扩展 `AlertCondition` 联合类型，支持任意经典或核心指标输出序列与常数阈值、K 线价格字段（`open` / `high` / `low` / `close`）或另一指标输出线之间的 `cross_above`、`cross_below`、`gt`、`lt` 条件：
  - **严格收盘确认（`evaluationMode: "on_bar_close"`）**：`indicator_condition` 仅在已收盘 K 线上求值（基于 `prevClosedBar` 与 `closedBar` 状态判定交叉），触发时固化 `Evidence Snapshot` 与 `Snapshot Plugin Context` 并发送 `Wakeup Event`；盘中形成期（`on_tick`）触价继续由 `price_cross_*` 与 `overlay_touch` 承担，不在 `indicator_condition` 范围内。
  - **规则独立拥有参数快照**：每条 `Alert` 规则的 `series` 操作数内嵌一份独立的参数快照（`params`），使交易员在图表上临时调整某条视觉指标参数时，不会静默篡改后台 7×24 运行中的预警规则。

### 4. 取消「仅看盘 / 核心·可预警」二分，保留四大功能分类与自然物理例外

- **移除双轨能力徽章**：从工作台 `/` 指标弹窗、列表、搜索过滤器与图例操作中移除「仅看盘 / 核心·可预警」标签及二等公民隔离提示；所有单标的经典指标均为可预警、可固化证据快照、可离线研究扫描的一等公民。
- **保留 4 大正交功能 Tab 与 `Output Source` 隔离**：继续沿用「**市场数据 / 技术指标 / 市场结构 / 交易信号**」四大交易功能 Tab 与 `Output Source`（`HUMAN` / `SCRIPT` / `AI`）三类来源标签（`内置` / `人工` / `AI`）及其隔离规则。
- **按定义保留自然物理例外**：
  - `volume` 归属**市场数据**（客观市场成交事实，而非公式衍生指标）；
  - `vpvr` 保留为图面视口交互工具（其统计区间物理依赖当前屏幕缩放视口，无头后台守护进程不存在屏幕视口）；
  - 双标的 `correlation-coefficient` 与 `correlation-log` 在核心多标的供数链路接入前，显式标注为跨标的例外指标。

### 5. 对既往 ADR 的显式修订声明

- **修订 [ADR-0004](./0004-isomorphic-typescript-plugin-architecture.md)**（及局部微调 [ADR-0001](./0001-electron-typescript-single-language-stack.md)）：将“所有指标一律强制 `decimal.js`”修订为上述**分层精度边界 + 两规则判定铁律**，`decimal.js` 仍对数据底座、标的步长、执行边界、结构/微结构/信号插件及全部热加载插件严格强制。
- **修订 [ADR-0008](./0008-vela-workspace-shell-and-layer-taxonomy.md)（§3、§4、§6）**：废止将单标的经典 OHLCV 技术指标划入“第 2 类纯看盘辅助永不进预警、快照与研究”的前后端双轨边界及原第 2/3 类 3 题判据，改为共享 L0 `@talaria/classic-indicators` 同源驱动（同时保留 Vela 画布渲染能力及 `vpvr` / `correlation-*` 自然物理例外）。
- **修订 [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md) §3**：删除 `仅看盘` vs `核心·可预警` 能力徽章及“106 项研究仅限前端”的限制，保留四大功能分类 Tab、`Output Source` 三类来源隔离以及 `volume` / `vpvr` / `correlation-*` 物理例外。

## 考虑过的备选方案

- **将 ~102 个经典指标全量重写为 `decimal.js` 插件**：在无原生十进制值类型与运算符重载的 TypeScript/V8 中带来高昂对象分配与 GC 开销，且 `sqrt`/`log`/`exp` 仍需数学近似或回退浮点，投入产出比与运行时性能均不如分层精度架构（同 QuantConnect LEAN 仍需借道 `double` 计算统计函数的反向印证）。
- **继续保留「仅看盘 vs 核心·可预警」二分，仅手工把少数几个热门指标搬回后端**：治标不治本，无法响应交易员对任意经典指标设置交叉/阈值预警与历史扫描的需求，且再次引入双份参数与口径维护负担。
- **在服务端启动无头浏览器/Canvas 跑 Vela 指标**：违反六模块无头守护进程纯净边界，引入沉重资源占用与不确定性。

## 后果

- **正面**：消除持续困扰交易员与外部智能体的「仅看盘 vs 核心」割裂，~102 项经典指标一次编写同时覆盖 60fps 图表渲染、7×24 收盘预警、`Evidence Snapshot` 固化、MCP 读取与 `Research Tool` 离线扫描；保留了热路径性能与核心金融/结构精度安全性。
- **约束与成本**：需在 `scripts/check-boundaries.mjs` 中显式维护 `@talaria/classic-indicators` 的零 I/O / 零 DOM / 统计 `number` 豁免边界，并保持对 `core`、`data-foundation`、`plugin-sdk` 与 `plugins/` 的 `noRawFloat: true` 高压门禁；同时需要在工作台与核心回放中维护多实例参数隔离与向后兼容的快照结构。

## 演进修订（2026-12-28）

- **规格数量口径校准**：当前 `@talaria/classic-indicators` 的 `classicSpecs` 含 **106** 项规格（剔除 2 项双标的 `correlation-*` 后，共 **104** 项单标的规格经统一适配器接入 `Deterministic Core` 与 `Research Tool`；`volume`、`vpvr` 作为前端物理例外位于适配器之外）。
- **负偏移经典指标后台隔离（见 [ADR-0018](./0018-dual-availability-timestamps-replay-modes-and-phase2-sim-scope.md)）**：一目均衡表迟行线（`-25`）、居中 DPO 等带负偏移或居中的经典指标在看盘画布保留绘制，但在后台桥接（预警、快照与回测）剔除固定负偏移输出序列并钳制/禁用负 `offset` 与 `centered` 参数，保证未来追加不变性。
