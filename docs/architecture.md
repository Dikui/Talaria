# Talaria 系统架构与模块接口规范（v2）

Talaria 是面向日内与波段交易的本机研究与人机协同分析桌面平台，采用 **Electron + TypeScript 单语言六模块架构**（[ADR-0001](./adr/0001-electron-typescript-single-language-stack.md)）。全系统由单一进程内同源 TypeScript 代码驱动：看盘图表、确定性信号预警与离线历史扫描共用同一套 `Data Foundation` 与同构 `Plugin` 实现；`External Agent` 必须经由 `Permission Gateway` 受控接入。

领域术语以根目录 [GLOSSARY.md](../GLOSSARY.md) 为准。v1 历史三语言代码已完整封存于本地 `archive/v1` 分支，供查阅公式与测试样本。

---

## 1. 六模块拓扑与首期边界

### 1.1 系统依赖图（DAG）

全系统严格划分为六个模块，依赖关系必须为单向有向无环图（[ADR-0002](./adr/0002-six-module-dag-and-permission-gateway.md)）：

```mermaid
flowchart TB
  Agent["External Agent（外部智能体）<br/>首期：只读 · 提议草稿<br/>预留：单向停止"]
  Gate["Permission Gateway（权限与接口层 / 唯一在线入口）<br/>身份识别 · 权限门禁 · 系统状态 · 不可变审计 · 标准 MCP"]
  UI["Workbench（界面 / 人）<br/>Electron + Vela 看盘 · 插件图层 · 审阅确认草稿 · 预警通知"]
  Core["Deterministic Core（确定性核心）<br/>首期：插件化指标 / 市场结构 / 信号 · 预警 · 核心事件流<br/>预留：风控 · 执行 · 两阶段账本 · 外部对账（Execution Seam）"]
  Res["Research Tool（研究工具）<br/>离线历史扫描 · 市场结构与信号统计评估"]
  Data["Data Foundation（数据底座 / 唯一数据入口）<br/>币安永续实时流 · SQLite 热缓冲 + Parquet 冷库 · 双时间防前视快照 · 证据快照"]

  Agent --> Gate
  Gate --> UI
  Gate --> Core
  Gate --> Res
  UI --> Core
  Core --> Data
  Res --> Data
```

### 1.2 模块职责与首期范围矩阵

| 模块 | 首期实做职责 | 预留接口槽位（暂不实现业务逻辑） | 禁止越界红线 |
|---|---|---|---|
| `Data Foundation` | 币安默认主市场与主力研究冷库、欧易等多场所独立接入（`BINANCE:...` / `OKX:...`）、按 `Venue Data Capability` 分级下载与增量续更、`Archived Dataset` 与 `Viewing Cache` 物理隔离、断线补取与 `maxGapBars` 零缺口追平（自动入队去重 `"incremental"` `Download Job` 桥接）、`syncLocalDatasets` 增量同步、后台 `Download Job` 队列与进度追踪、统一 `Instrument` 目录（含 `minQty`、`maxQty`、`minNotional`、`leverageBrackets` 与默认 Maker/Taker 费率）、SQLite 热内联 + `DECIMAL(18, s)` Parquet 冷库（已收盘 K 线与衍生品，参见 [ADR-0013](./adr/0013-retire-internal-microstructure-recording.md)）、`(ts_event, ts_available)` 双时间防前视查询、`queryHistoricalRange` 回测批量区间查询与唯一向后兼容的 `Evidence Snapshot` 固化 | 跨市场连接器插槽（美股、Bybit、Coinbase 等） | 不感知图表状态、不感知风控或智能体会话，严禁跨场所混用数据 |
| `Deterministic Core` | 动态加载并执行同构 `Plugin`（精确特征/结构/信号插件 + 经统一适配器按需包装的 `@talaria/classic-indicators` 单标的经典指标，支持多实例独立参数）、支持多周期防前视输入（`extraTimeframes`）与 `signalsSchema` 信号求值；承担在线看盘、7×24 `Alert` 求值、只读 `Snapshot Chart Replay`、将活跃 `PositionRound` 标的纳入常驻 `1m`/衍生品流协调及单线程事件循环；二期在 `Execution Seam` 内实装同源 `decimal.js` 定仓器（`<5ms` `previewSizing`）、七步前置风控流水线（含仅对显式启用 `PAPER_AUTONOMOUS` 的 `paper` 子账户开放且受频次/白名单约束的模拟自治校验）、两阶段十进制复式账本（`execution_ledger.sqlite`）、`PositionRound` 四重保护状态机、`PaperExecutionAdapter`、本机加密凭据与 `execution_outbox`、Binance/OKX 实盘适配器、Fail-Closed 外部对账与健康/回撤熔断联动 | 可选扩展更多实盘场所适配器（Bybit 等） | 不信任原生 JS `number`（除显式隔离于 `@talaria/classic-indicators` 的单标的连续 OHLCV 统计公式外），不承担离线大跨度历史回测统计 |
| `Permission Gateway` | 所有在线交互的唯一网关（本机回环 HTTP/WS + 官方 `@modelcontextprotocol/sdk` MCP Server）、四元组鉴权、系统运行态控制、全量 `Audit Record` 与不可变只追加 `Analysis Conclusion` 库（含 `/api/conclusions` 与 `/api/conclusions/export`）、唤醒非空完成门禁（`resultSummary`/`conclusionId` 校验及事后补交不丢失）、`Proposal Draft` 状态机（含 `trade_plan` 强校验、`DRAFT_STALE` 复核与并发乐观锁）、只减风险快速干预通道、限定 `PAPER_AUTONOMOUS` 模拟子账户的隔离自治通道（`execute_paper_trade_plan` / `intervene_paper_position`）、定仓预演、系统交易模式与 `Latching Stop` 管控、活跃回合与熔断状态变更反向 `Wakeup Event` 与通知分发、MCP 只读账户/持仓/回测工具、`/api/research/backtests` 与 `/api/research/agent-replays`（含匿名硬隔离沙箱 MCP 端点 `/mcp?replaySessionId=<id>` / `x-talaria-replay-session`）、以及 `/api/research/jobs`（含 `BacktestJob`）与 `/api/snapshots/:id/replay` 编排入口 | — | 外部智能体绝对无法直接修改冷库、确认 `trade_plan` 草稿、在 `live` 或 `DRAFT_ONLY` 账户下直接下单或放宽止损、切换模式或解锁 `Latching Stop`；沙箱连接绝对无法跨会话或读取脱敏前的真实标的与时间戳 |
| `Workbench` | Electron 桌面壳（管理后台 `daemon` 与本机 `safeStorage` 加密凭据隔离）、`@talaria/vela/workspace` 主工作台（`交易看盘` + 底部可折叠终端 `ExecutionTerminalDock` / `研究回测` 含确定性回测与 Agent 盯盘回测及自定义 UTC 日期范围 / `账本与复盘` 拆分为交易复盘、复式账本与安全审计对账三子页签）与扩展槽 + React Portal、统一 `/` 指标与插件弹窗、`PositionTool` 图表交易计划手势与 `<5ms` 定仓预演气泡、活跃止损/止盈屏障渲染与拖拽干预（收紧直达快速干预，放宽二次确认）、草稿审阅面板、全成本回测瀑布图与逐笔 `TradeExecution` 图表复盘，以及只读 `Snapshot Chart Replay`（与 `workspace.replay` 及回测复盘严格互斥） | — | **不在前端自行实现特征/结构或策略信号**，严禁直接读取交易所 WS/REST 或冷库文件，严禁在渲染进程持有或访问实盘 API 密钥明文，严禁引入 AGPL-3.0 包（`@luxalgo/vela-pinets`），回放模式禁用下单与干预交互 |
| `Research Tool` | 复用 `Data Foundation` 只读查询、`PluginRegistry` 与 `Deterministic Core` 同源定仓/七步风控/两阶段账本/仓位回合内核，承担过去历史区间的离线结构/信号扫描、防前视一致性审计、事件驱动全成本回测引擎（6 条诚实仿真法则、1m 悲观路径、资金费率与 `Mark Price` 强平、六维成本瀑布）、`AgentReplayManager` 历史盯盘回测（三驱动模式、多轮蒙特卡洛与确定性基线 A/B 对照、`agent_replays.sqlite` 持久化与密钥零落盘）、OOS + embargo / Walk-Forward / 参数邻域平坦度检验，以及 `ResearchJobManager`（含 `ResearchScanJob` 与 `BacktestJob`）异步调度 | — | 不接实时行情流、不发实时预警通知，绝不回写实时核心或冷库状态 |
| `External Agent` | 外部独立运行（任意支持标准 MCP 的宿主），只读快照、核心与账户/持仓/日志/回测状态、提交带证据引用的 `Proposal Draft`（含 `trade_plan` 草稿，需人工确认）、提交只读回测任务以及单向触发 `Latching Stop` | — | 不内置于 Talaria 进程内，无旁路文件或私有接口；严禁直接下单、确认草稿、快速干预或解锁停止态 |

---

## 2. 技术栈与合规边界

| 层面 | 选定技术 | 许可证 | 选型依据与边界约束 |
|---|---|---|---|
| 运行时与语言 | TypeScript + Node.js（守护进程）+ Electron（桌面壳） | MIT | 单语言全栈消除跨语言契约漂移与双份实现（[ADR-0001](./adr/0001-electron-typescript-single-language-stack.md)） |
| 精确数值 | `decimal.js`（配合品牌类型 `DecimalStr` / `DecimalValue`） | MIT | 核心计算、标的步长与冷库边界严禁使用原生浮点 `number` |
| 行情接入 | `ccxt`（原生 TypeScript，默认主市场为币安永续/现货并保留欧易等多场所独立看盘与按能力分级下载） | MIT | 入口处按 `ctVal` 统一换算为币数/USDT、规范 `Instrument` 与 `decimal.js` 定点数，严格按场所隔离 |
| 列存与防前视查询 | `@duckdb/node-api` + Apache Parquet | MIT | 内嵌 C++ 列存查询引擎，使用原生 `ASOF JOIN` 实现精确 `DECIMAL(18, s)` 与双时间防前视查询（[ADR-0003](./adr/0003-duckdb-parquet-bitemporal-data-foundation.md)） |
| 事务状态与审计 | Node 内置 `node:sqlite`（`DatabaseSync`，WAL 模式） | MIT（随 Node.js 运行时） | 零原生编译同步 ACID 事务，承接热数据内联缓冲、核心业务状态与网关审计/草稿库 |
| 外部 Agent 协议 | `@modelcontextprotocol/sdk` | MIT | 官方 TypeScript MCP SDK，替换所有自研桥接脚本与本地临时文件 |
| 桌面布局与图表 | `@talaria/vela/workspace` + `@talaria/vela/plugin`（源码收编自 `LuxAlgo/Vela@0.10.17`，Apache-2.0，替代原 `dockview-react`） | Apache-2.0 | 严格仅引入内部包 `@talaria/vela` / `@talaria/vela-ui`（含 `/workspace` 与 `/plugin`，[ADR-0008](./adr/0008-vela-workspace-shell-and-layer-taxonomy.md)、[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)），**严禁引入**外部 `@luxalgo/vela`、AGPL-3.0 的 `@luxalgo/vela-pinets`（零 AGPL-3.0 包）与直连交易所的 `providers/*`，并按 Apache-2.0 §4(d) 保持可见署名 |

---

## 3. Monorepo 目录结构与静态依赖铁律

### 3.1 目标目录骨架

```text
Talaria/
├── package.json                        # pnpm workspace 根配置与全局检查脚本
├── pnpm-workspace.yaml
├── GLOSSARY.md                         # 唯一领域词汇表
├── VERSION                             # 语义化版本号
├── docs/
│   ├── architecture.md                 # 本文档
│   └── adr/                            # 架构决策记录
├── packages/
│   ├── types/                          # L0 零 I/O：DecimalStr、双时间契约、Instrument、OutputSource、Draft 及 HealthReporter/HealthReader 门面契约
│   ├── plugin-sdk/                     # L0 零 I/O：Plugin 接口、纯计算上下文与渲染原语描述
│   ├── classic-indicators/             # L0 零 I/O：纯 OHLCV 经典指标数学公式、ClassicIndicatorSpec 与 9 位小数比较/交叉工具（@talaria/classic-indicators）
│   ├── health/                         # L1 基础设施支撑层：全局 System Health Monitor、异常去重/防抖/恢复状态机与 health.sqlite 留痕
│   ├── data-foundation/                # 数据底座：ccxt 币安接入、SQLite 热缓冲、Parquet 冷库、DuckDB ASOF 查询与证据快照
│   ├── core/                           # 确定性核心：插件加载器、指标/结构/信号求值、预警引擎、CoreEventStream 与 ExecutionSeam
│   ├── gateway/                        # 权限与接口层：四元组鉴权、系统状态、AuditRecord、Draft 状态机、HTTP/WS 与 MCP Server
│   ├── research/                       # 研究工具：离线历史扫描与结构/信号评估
│   ├── vela-ui/                        # 工作台 UI 基础组件库（@talaria/vela-ui，衍生自 Vela UI 源码）
│   └── vela/                           # 图表引擎与多图工作台内核（@talaria/vela，衍生自 LuxAlgo/Vela 源码）
├── plugins/                            # 可热插拔同构插件目录（每个插件独立子目录）
│   ├── indicators/
│   ├── structures/
│   └── signals/
├── skills/                             # 自包含外部 Agent 交易技能资产（唯一事实源，参见 ADR-0014）
└── apps/
    ├── daemon/                         # 后台常驻服务进程（装配根：托管 DataFoundation + Core + Gateway，并实例化注入唯一 SystemHealthMonitor）
    └── desktop/                        # Electron 桌面工作台（管理 daemon 启停 + VelaWorkspace 主壳 + TalariaGatewayProvider + React Portal 业务面板）
```

### 3.2 静态依赖门禁（由 CI 与本地检查强制）

1. **`types`、`plugin-sdk` 与 `classic-indicators` 绝对纯净**：严禁引入任何磁盘、网络、进程或墙钟副作用模块（`node:fs`、`node:net`、`node:http`、`node:sqlite`、`@duckdb/node-api`、`ccxt`）；`classic-indicators` 同时严禁引入 DOM/Canvas 与外部 `@luxalgo/*` 依赖。
2. **`plugins/` 只依赖 `types` 与 `plugin-sdk`**：插件不得引入内部核心、网关或数据库包，不得调用 `Date.now()` 或发起网络请求，确保相同输入快照下逐字符确定。
3. **严格单向层级**：`data-foundation` 不依赖 `core` / `gateway` / `desktop`；`research` 不依赖 `core` 的在线状态或 `gateway` 写入接口；`desktop` 渲染进程只通过 `gateway` 暴露的受控接口通信，绝不直连冷库或核心内部对象；`vela`、`core` 与 `research` 可单向引入 `@talaria/classic-indicators`。
4. **健康监控支撑层单向隔离**：`packages/health` 仅允许依赖 `@talaria/types`（零业务模块依赖、零网络 I/O）；六大业务包仅通过 `@talaria/types` 的无副作用门面接口（`HealthReporter` / `HealthReader`）交互，不直接引入 `@talaria/health`，仅由装配根 `apps/daemon` 实例化并注入。
5. **分层精度边界（Tiered Precision，[ADR-0011](./adr/0011-unified-classic-indicators-tiered-precision-and-alerts.md)）**：`packages/core`、`packages/data-foundation`、`packages/plugin-sdk`、`packages/types`、`packages/health` 与 `plugins/`（含全部精确特征/结构/信号插件及所有 `HUMAN`/`AI` 热加载插件）强制执行 `noRawFloat: true`，严禁使用原生 `number` 表达价格、数量、保证金或结构边界；唯独 L0 纯统计包 `@talaria/classic-indicators` 获显式统计 `number` 豁免以运行单标的连续 OHLCV 统计公式（在输入边界转换闭合 `BarRecord` 的 `DecimalStr`，并在所有比较与交叉判定中强制执行 9 位小数舍入消抖）。新增指标按两规则机械判定归属：纯单标的连续 OHLCV 统计公式进 `@talaria/classic-indicators`，其余一切（非 OHLCV 数据、精确价位/结构、资金账本、交易信号或人工/`AI` 热加载插件）进 `decimal.js` `Plugin`。

---

## 4. 模块接口契约

### 4.1 数据底座（`Data Foundation`）

作为全系统唯一数据入口，数据底座对所有下游暴露统一的只读与冻结接口（[ADR-0003](./adr/0003-duckdb-parquet-bitemporal-data-foundation.md)、[ADR-0013](./adr/0013-retire-internal-microstructure-recording.md)）：

- **双时间追加契约**：所有持久化行情与衍生品记录必须携带 `ts_event: number`（UTC 毫秒）与 `ts_available: number`（本机确认可读的 UTC 毫秒）。同一 `ts_event` 出现 `Revision` 时，直接追加带更大 `ts_available` 的新记录，严禁原地覆盖。
- **冷热两级存储**：
  - 已收盘的 K 线（含 `quoteVolume` 与 `takerBuyVolume`）、资金费率、标记价格、指数价格、溢价指数、持仓量与多空比先行进入 `data_hot.sqlite`（WAL 同步事务，内联承接小批量写入；高频实时标价/指数按每分钟 1 条及费率结算点节流落库）；
  - 达到批阈值或跨周期切分点时，由单一写入循环导出为按 `(venue, symbol, timeframe/kind, partition)` 组织的不可变 `DECIMAL(18, s)` Parquet 文件，并在同一事务中更新 `data_manifest.sqlite` 清单与清理已落盘热行；
  - 后台 `Download Job` 队列状态持久化于 `downloads.sqlite`，实时汇报百分比进度、覆盖区间与磁盘占用，支持 `listLocalDatasets` 覆盖/缺口盘点与 `syncLocalDatasets` 批量去重 `"incremental"` 同步；
  - 未收盘的实时 K 线与秒级衍生品仅通过内存事件流向界面推送，不进入持久化冷库。
- **防前视与证据快照接口**：

```ts
export interface PitQueryOptions {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTs: number;      // 强制截断条件：ts_available <= cutoffTs
  readonly limitBars: number;
  readonly includeDerivatives: boolean;
}

export interface DataFoundation {
  readonly instruments: InstrumentCatalog;
  subscribeRealtime(instrumentId: string, timeframe: Timeframe): AsyncIterable<MarketTickEvent>;
  listLocalDatasets?(): Promise<readonly LocalDatasetSummary[]>;
  syncLocalDatasets?(input?: SyncLocalDatasetsInput): Promise<IncrementalSyncResult>;
  queryPit(options: PitQueryOptions): Promise<PointInTimeView>;
  freezeEvidenceSnapshot(options: PitQueryOptions, reason: SnapshotReason): Promise<EvidenceSnapshot>;
  getEvidenceSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null>;
}
```

`queryPit` 底层在 DuckDB 中对热表与清单列出的 Parquet 视图统一执行 `ts_available <= cutoffTs` 截断：衍生品通过原生 `ASOF JOIN` 实现回望对齐；`PointInTimeView` 支持按同一 `cutoffTs` 附加只读 `extraTimeframeBars` 以供给多周期插件（[ADR-0007](./adr/0007-multi-timeframe-plugins-and-snapshot-plugin-context.md)）。`queryPit` 前向追平、历史补齐与断线恢复将前景拉取限幅在 `maxGapBars` 内，遇超限缺口时自动入队去重的 `"incremental"` `Download Job` 桥接历史空洞。`freezeEvidenceSnapshot` 是全系统生成 `Evidence Snapshot` 的**唯一代码路径**（人工看盘、预警自动触发、外部智能体分析均调用同一函数，支持附带 `Snapshot Plugin Context` 持久化于 `snapshots.sqlite` 的 `plugin_context_json` 并纳入新快照 SHA-256 完整性校验，同时保持未记录插件上下文的旧快照哈希 100% 向后兼容）。

### 4.2 同构插件（`Plugin`）与确定性核心（`Deterministic Core`）

1. **统一同构插件与共享经典指标引擎**（[ADR-0004](./adr/0004-isomorphic-typescript-plugin-architecture.md)、[ADR-0007](./adr/0007-multi-timeframe-plugins-and-snapshot-plugin-context.md)、[ADR-0011](./adr/0011-unified-classic-indicators-tiered-precision-and-alerts.md)）：
   `plugins/` 目录承载精确 `decimal.js` 特征指标、市场结构与策略信号插件（含内置与人工/`AI` 热加载用户插件）；单标的经典 OHLCV 技术指标（104 项 `ClassicIndicatorSpec`）统一收归 L0 共享包 `@talaria/classic-indicators`，并由单个统一适配器按 `TalariaPlugin` 契约按需注册进 `Deterministic Core` 与 `Research Tool`（支持多实例独立参数执行，未挂载且无活跃预警时不耗后台 CPU）：

```ts
export type PluginKind = "indicator" | "structure" | "signal";

export interface PluginManifest {
  readonly id: string;
  readonly version: string;
  readonly kind: PluginKind;
  readonly displayName: string;
  readonly paramsSchema: Record<string, ParamFieldSpec>;
  readonly seriesSchema?: Readonly<Record<string, PluginSeriesRenderMeta>>;
  readonly signalsSchema?: Readonly<Record<string, PluginSignalSpec>>;
  readonly dataRequirements?: PluginDataRequirements; // 含 extraTimeframes 多周期需求
}

export interface TalariaPlugin<TParams = Record<string, unknown>, TOutput = unknown> {
  readonly manifest: PluginManifest;
  resolveDataRequirements?(params: TParams, primaryTimeframe: Timeframe): PluginDataRequirements;
  compute(ctx: PluginReadonlyContext, params: TParams): TOutput; // 可通过 ctx.getTimeframeBars(tf) 读取已收盘额外周期
  describeChartOverlays?(output: TOutput): readonly ChartOverlayPrimitive[];
}
```

- **动态增删与热插拔**：`plugins/` 下每个插件拥有独立清单与入口文件，启动或触发重载时扫描目录注册并校验 `signalsSchema`、`seriesSchema` 与参数约束；关闭、切换参数或启用某个指标/结构只改配置并重算受影响视图，不重启数据采集流。
- **无前视与多周期上下文**：`PluginReadonlyContext` 只暴露给定 `cutoffTs` 之前的已收盘柱序列、对齐的衍生品数据，以及通过 `ctx.getTimeframeBars(tf)` 暴露的经三重防前视过滤（`isClosed && tsAvailable <= cutoffTs && barCloseTs <= cutoffTs`）的额外周期已收盘 K 线，插件代码无法看到未收盘柱或未来数据。

2. **确定性核心事件循环、通用指标预警、快照回放与预留 `Execution Seam`**：
- **`Deterministic Core` 唯一后台求值与双轨同源**：特征指标、市场结构与策略信号均由 `Deterministic Core` 统一使用 `decimal.js` 计算并向界面投影；单标的经典 OHLCV 指标则由 `@talaria/vela` 与 `Deterministic Core` / `Research Tool` 共用同一份 `@talaria/classic-indicators` 纯函数执行（支持多实例独立参数及 `bands`/`levels`/`polylines` 完整投影；仅视口依赖的 `vpvr` 与双标的 `correlation-*` 按物理定义留在图表侧特例）；
- `DeterministicCore` 以单线程确定性循环接收已收盘柱事件与实时价格阈值事件，按需运行已启用/被预警引用的插件与经典指标适配器，并评估 `price_cross_*`、`overlay_touch`、`plugin_signal` 与通用 **`indicator_condition`**（`LHS op RHS`，支持 `cross_above` / `cross_below` / `gt` / `lt` 对常数、K 线价格或另一指标线，严格在 `on_bar_close` 收盘柱上先经 `roundIndicatorValue9` / `compareIndicatorValues` / `detectSeriesCrossing` 做 9 位小数消抖再判定，且每条规则独立持有 `params` 快照隔离图表临时调参）；触发时自动收集含多实例配置在内的 `Snapshot Plugin Context` 并调用 `DataFoundation.freezeEvidenceSnapshot` 绑定 `ALERT_TRIGGER` 证据；内部 `StreamCoordinator` 将活跃采集订阅集合维护为 `当前看盘焦点 ∪ 启用态 Alert 规则 ∪ Pinned Collector ∪ 活跃 PositionRound 标的(1m)`（其中 `Pinned Collector` 仅限永续标的且受 `MAX_PINNED_COLLECTORS = 10` 上限约束，确保切换图表、持仓期间或无预警时仍持续录制 `1m` 基础柱、标记价、资金费率及衍生品数据）；过去历史区间的批量扫描与胜率统计则严格归属 `Research Tool`；
- `DeterministicCore.computeSnapshotReplay(snapshot)` 对由 `PermissionGateway.replaySnapshot(ctx, snapshotId)` 经 `DataFoundation.getEvidenceSnapshot` 完成 SHA-256 校验的 `Evidence Snapshot` 执行只读同源重算：若快照记录了 `pluginContext`，则严格按当时的插件版本、启停状态与参数重算（标记 `SNAPSHOT_CONTEXT`）；若为未记录插件上下文的历史旧快照，则退回当前插件配置并标记 `CURRENT_CONFIG_FALLBACK`，供工作台显式提示；
- 正式生效的 `Chart Overlay`、插件启用/参数配置、`Alert` 规则与触发历史以及 `Pinned Collector` 清单持久化于核心独享的 `core_state.sqlite`；
- 所有内部状态变化（最新指标/结构集合、预警触发事件、系统保护态）通过单向只读 **`CoreEventStream`** 向 `Permission Gateway` 与界面广播，绝不阻塞热路径；
- **`Execution Seam`（二期正式执行内核，[ADR-0005](./adr/0005-phase1-non-execution-scope-and-execution-seam.md)、[ADR-0012](./adr/0012-phase2-execution-risk-ledger-and-backtest.md)）**：
  - 核心执行引擎 `ExecutionEngine`（在纯研究或显式关闭执行场景下保留 `DisabledExecutionSeam` 占位）托管 `<5ms` 纯函数定仓器（`previewSizing`）、七步前置确定性风控流水线、两阶段十进制复式账本（`execution_ledger.sqlite`）、`PositionRound` 四重保护状态机（`PENDING_ENTRY -> PARTIALLY_FILLED_PROTECTED -> ACTIVE_PROTECTED -> EXITING -> CLOSED | CANCELLED | LIQUIDATED`）、只减风险快速干预通道（`ExecutionIntervention`）、`Trade Journal` 合规拆账日志、实时模拟撮合器 `PaperExecutionAdapter`，以及 Binance USD-M（`/fapi/v1/algoOrder`、`ALGO_UPDATE`）与 OKX v5（`attachAlgoOrds`、`ctVal`、`mgnRatio`）受控实盘适配器和启动/周期 Fail-Closed 外部对账（`reconcileWithVenue`）。
  - 系统交易模式维持 `SystemTradingMode = "ANALYSIS_ONLY" | "ACTIVE" | "REDUCING" | "LATCHED_STOP"`，与 `@talaria/health` `onCriticalHealthAnomaly` 及日内/峰值回撤与连亏熔断器联动。

```ts
export type SystemTradingMode = "ANALYSIS_ONLY" | "ACTIVE" | "REDUCING" | "LATCHED_STOP";

export interface ExecutionSeam {
  readonly mode: SystemTradingMode;
  evaluateRisk(planCandidate: unknown): Promise<ExecutionRiskResult>;
  submitApprovedPlan(approvedPlan: unknown): Promise<unknown>;
  reconcileWithVenue(subAccountId?: string): Promise<unknown>;
  triggerLatchingStop(reason: string, actorId: string): Promise<void>;
  releaseLatchingStop(actorId: string, principal?: Principal): Promise<void>; // 仅允许 HUMAN 身份调用
}
```

### 4.3 权限与接口层（`Permission Gateway`）

`Permission Gateway` 是外部与界面访问系统状态的唯一在线入口（绑定 `127.0.0.1` 随机端口或本地命名管道，启动时以 `0600` 权限发布会话描述文件供桌面端与本地 MCP 客户端连接）。

- **身份与权限判定表**：

| 身份（Principal） | 只读快照 / 核心状态 | 图表编辑 / 确认或丢弃草稿 | 提交 `Proposal Draft` | 模拟盘隔离自治（`paper_agent.*`） | 触发离线扫描 | `Latching Stop` 触发 | `Latching Stop` 解锁 |
|---|---|---|---|---|---|---|---|
| `HUMAN`（桌面界面） | 允许 | 允许 | 允许 | —（使用人工通道） | 允许 | 允许 | 允许 |
| `EXTERNAL_AGENT`（MCP） | 允许 | **拒绝** | 允许（强制标记来源并校验 `snapshotId`） | 仅对 `mode=paper && agentAutonomyMode=PAPER_AUTONOMOUS` 子账户允许经七步风控执行及只减风险干预（`live` 与 `DRAFT_ONLY` **绝对拒绝**） | 允许（只读队列） | 预留允许（锁死） | **绝对拒绝** |

- **`NotificationHub`（三域通知路由与多接收端 Webhook）**：独立管理交易员的「盘面预警 (`trading_alerts`) / AI 协同动态 (`ai_updates`) / 系统健康 (`system_health`)」三域桌面通知偏好（`on / silent / off`、macOS 域提示音、`minHealthSeverity`）以及多个面向人的外部 Webhook 接收端（支持通用 JSON、飞书、钉钉、Telegram、Slack、Discord 格式预设、响应体业务码校验与可选异常恢复 `notifyOnResolved` 通知），与专门负责外部 AI 唤醒的 `WakeupHub` 严格解耦。
- **MCP 会话空闲回收与安全收敛**：StreamableHTTP `/mcp` 会话记录 `lastActiveTs`，定时回收超时未活动的僵尸会话并设并发上限；网关统一以 `0600` 凭据与本地回环 `Origin` 校验对外暴露。

- **提议草稿（`Proposal Draft`）门禁**：外部智能体通过 MCP 提交图表标记或解读简报草稿时，网关强制校验 ① 关联的 `snapshotId` 真实存在于 `Data Foundation`；② 引用证据非空且价格坐标落在合理范围内（含 `tickSize` 校验）；③ 未决草稿数量不超过每标的配额上限。草稿以 `PENDING_REVIEW` 状态存入 `gateway.sqlite`；唯有 `HUMAN` 身份在界面确认后，才转发 `Deterministic Core` 写入 `core_state.sqlite` 的正式 `Chart Overlay`。
- **不可变审计流与只追加结论归档**：每一次请求无论放行还是拒绝，均在返回前同步写入 `gateway.sqlite` 的 `audit_records` 表（只允许 `INSERT`，包含 `request_id`、`ts_utc`、`principal`、`action`、`resource`、`snapshot_id`、`decision: ALLOW | DENY`、`reason`）。同时 `gateway.sqlite` 独写不可变只追加的 `analysis_conclusions` 表（配备 SQLite `BEFORE UPDATE`/`BEFORE DELETE` 禁止触发器及 `(actor_id, idempotency_key)` 幂等键），与 `core_state.sqlite` 生效态 `market_briefings` 及一键清除 AI 图元彻底解耦——覆盖单标的、多标的、全市场、观望与无快照场景，并在简报发布、唤醒总结、交易计划/干预后自动同步镜像留痕（严禁采集模型内部思考链）；`update_wakeup_status(COMPLETED)` 强制校验非空 `resultSummary`、有效 `conclusionId` 或显式 `closeWithoutConclusion: true`，并支持完结后或并发补交摘要而不静默丢失。网关库 100% 仅存身份权限、待审 `Proposal Draft`、不可变 `Audit Record` 与不可变 `Analysis Conclusion`。

### 4.4 界面（`Workbench`）与研究工具（`Research Tool`）

- **`Workbench`**：Electron 主进程负责启动与健康监控后台 `daemon`（支持配置“关窗保留后台运行”以持续采集行情与触发预警）。渲染进程采用 `@talaria/vela/workspace`（`VelaWorkspace`）作为多图联动主工作台，并通过 `@talaria/vela/plugin` 与 React Portal（共享 `WorkbenchContext`）挂载业务面板（[ADR-0008](./adr/0008-vela-workspace-shell-and-layer-taxonomy.md)）：
  - **数据接入与统一同源边界（[ADR-0009](./adr/0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md)、[ADR-0011](./adr/0011-unified-classic-indicators-tiered-precision-and-alerts.md)）**：所有市场数据严格经 `Permission Gateway` 通过按场所隔离的 `TalariaGatewayProvider` 供给 `VelaWorkspace`（**严禁**引入外部 `@luxalgo/vela`、`providers/*` 与 `@luxalgo/vela-pinets`）；`@talaria/vela` 消费共享包 `@talaria/classic-indicators` 提供 60fps 经典指标画布渲染、~67 种画线工具与 `workspace.replay`，后端 `Deterministic Core` 与 `Research Tool` 运行完全同一份经典指标算子用于 7×24 `indicator_condition` 预警、多实例 `Evidence Snapshot` 与离线扫描（仅 `volume` 归入市场数据、视口工具 `vpvr` 与双标的 `correlation-*` 保留为物理例外）；精确特征指标/市场结构/策略信号由 `Deterministic Core` 使用 `decimal.js` 计算后向前端投影；人机批注统一走 `ChartOverlay` + `Output Source`（`HUMAN` / `SCRIPT` / `AI` 三类隔离）经 `Permission Gateway` 持久化并通过 `DrawingBridge` 同步至 Vela（人工编辑非本人来源标记时保留原来源链并生成 `HUMAN` 新版本）；
  - **统一 `/`「指标与插件」弹窗与停靠面板**：通过 `registerWidgetAction` + `registerWidgetAttachment` 覆盖 Vela 顶栏 `indicators` 槽位（继承 `/` 快捷键），取消「仅看盘 / 核心·可预警」双轨能力徽章与割裂提示，按正交交易功能分设「市场数据」（`oi` / `rates` / `ratio` 三类原生子图 + `volume`）「技术指标」「市场结构」「交易信号」四组 Tab 与 `Output Source`（`内置` / `人工` / `AI`）来源筛选；支持直接从图表指标图例动作或底部预警停靠条创建 `indicator_condition` 预警（预填实例 `pluginId`、`seriesKey` 与冻结 `params`，并支持双序列交叉）；右侧通过 `registerSidePanel` 挂载 3 个单开抽屉（`ProposalDraftInboxPanel`、`ResearchPanel`、以及展示永续衍生品实时明细的 `PerpMicrostructurePanel`，槽位 ID 保留 `talaria.microstructure`）；底部通过 `ctx.dockStrip` 挂载可折叠预警/审计横条（`AlertsAuditPanel`）；顶栏与画线菜单挂接 `DataDownloadsModal`、手动冻结 `Evidence Snapshot`、`Latching Stop` 开关及一键创建预警；
  - **可停靠研究面板（`ResearchPanel`）**：支持在工作台内选择标的、周期、时间范围与多组手动对比参数提交异步 `Research Scan Job`（`/api/research/jobs`），实时轮询进度与取消运行中任务，展示触及/反弹/跌破率、MFE/MAE 分布直方图、参数组对比表，并支持点击命中行定位聚焦图表至对应历史时间；
  - **双回放严格互斥与只读证据快照图上回放（`Snapshot Chart Replay`）**：`VelaWorkspace` 原生 `workspace.replay`（纯前端盘感推演，不写后端状态）与 Core `Snapshot Chart Replay` 在状态机上严格互斥。从预警触发记录或草稿审阅中点击 `snapshotId` 时，聚焦图表切入只读回放态（调用 `/api/snapshots/:id/replay`），展示回放横幅（快照 ID、截断时刻、触发原因及 `SNAPSHOT_CONTEXT` / `CURRENT_CONFIG_FALLBACK` 参数来源）、触发价格/K 线高亮标记，并隔离实时推送、禁用画线编辑与标的/周期切换；点击“退出回放”后恢复原标的、周期与可编辑态。
- **`Research Tool`**：提供离线 CLI、只读扫描库接口与 `ResearchJobManager` 后台任务管理器，直接挂载本地数据目录与 `plugins/` 目录执行过去历史区间的批量扫描（含额外周期 K 线 PIT 过滤与未来追加不变性审计）、多组参数并行对比、结构/信号触及与突破后 MFE/MAE 分布统计；绝不向核心或冷库回写状态。

### 4.5 全局系统健康监控支撑层（`@talaria/health`，[ADR-0010](./adr/0010-decoupled-health-monitor-and-data-anomaly-policy.md)）

- **工作定义**：`@talaria/health` 属于 L1 基础设施支撑层（非第七个业务模块），作为后台进程内唯一的「异常汇聚与健康状态判定中枢」运行，由 `apps/daemon` 启动时创建唯一实例并向各层单向注入；守护进程自身崩溃或僵死探活仍由 Electron 主进程 `DesktopRuntimeMonitor` 在进程外兜底。
- **职责范畴与禁止越界红线**：

| 维度 | 属于 `@talaria/health` 范畴（管） | 禁止越界红线（坚决不管） |
|---|---|---|
| 异常生命周期 | 接收各层上报的 `System Anomaly` 与组件检查结果；按指纹去重、10s 短抖迟滞过滤、场所级故障归并、30s 稳定窗自动 `resolved` | 不发网络请求、不连交易所、不直读业务库；异常发现始终归各自业务层 |
| 健康判定与查询 | 计算全局三态健康（`healthy / degraded / unhealthy`）、各子系统 `pass / warn / fail` 检查表、标的级预警暂停判定与外部智能体简短降级摘要 | 不执行任何业务修复或控制动作（不重连 WS、不发起下载、不直接操作预警规则或 `Execution Seam` / `Latching Stop`） |
| 持久化与事件 | 热路径纯内存 O(1) 不抛错；向订阅者广播节流后的异常与健康事件；状态变更低频异步写入独立 `health.sqlite`（7 天 / 5000 条滚动清理） | 不做通用 Debug 日志库；不替代 `gateway.sqlite` 的不可变 `Audit Record`；不判定正常市场波动或交易信号；不管理 UI 渲染或桌面弹窗 |

- **已敲定的边界划分**：
  1. 数据完整性校验（`decimal.js` OHLC 几何、负价、时钟偏移）留在 `Data Foundation`，`@talaria/health` 不碰行情解析与 `decimal.js`；
  2. 实时流的静默超时巡检（Watchdog）留在 `Data Foundation`（便于就地中断重连），`@talaria/health` 只管状态机自身计时（短抖迟滞与稳定恢复窗）；
  3. 首期采用真实恢复自动 `resolved` + 面板折叠，不提供手动强行覆盖为健康的开关。
- **对外契约（位于 `@talaria/types`）**：`HealthReporter`（`reportAnomaly` / `resolveAnomaly` / `recordComponentCheck`，未注入时回退 `NOOP_HEALTH_REPORTER`）与 `HealthReader`（`getSummary` / `listAnomalies` / `getInstrumentHealth` / `subscribe`）。

---

## 5. 运行拓扑与质量门禁

### 5.1 进程与存储布局

默认数据目录为 `~/.talaria/v2-data`（支持 `--data-dir` 或 `TALARIA_DATA_DIR` 覆盖）：

| 存储文件 | 唯一写者 | 用途 |
|---|---|---|
| `cold/<venue>/<symbol>/.../*.parquet` + `data_manifest.sqlite` | `Data Foundation` | 不可变十进制冷库分片（`DECIMAL(18, s)` 已收盘 K 线与衍生品）与清单索引 |
| `data_hot.sqlite` | `Data Foundation` | 已收盘 K 线与衍生品热缓冲（刷盘后清理；存量旧微结构热表启动时清理） |
| `downloads.sqlite` | `Data Foundation` | 后台 `Download Job` 队列状态（含 `"incremental"` 增量同步与缺口桥接任务）、覆盖区间与进度 |
| `snapshots.sqlite` + `snapshots/*.parquet` | `Data Foundation` | 固化后的 `Evidence Snapshot` 元数据（含向后兼容哈希）及数据体 |
| `core_state.sqlite` | `Deterministic Core` | 正式 `Chart Overlay`、插件启用/参数配置、`Alert` 规则与触发记录、`Pinned Collector` 常驻采集清单、以及当前/软归档 `MarketBriefing`（保留 `content_updated_ts` 与 `deactivated_ts` 供 `BACKTEST` 无前视读取，并禁止跨标的复用同一 `briefingId`） |
| `execution_ledger.sqlite` | `Deterministic Core` | 二期子账户配置、两阶段十进制复式账本、仓位回合、订单与成交、幂等发件箱（`execution_outbox`）、快速干预、`Trade Journal` 与外部对账报告 |
| `agent_replays.sqlite` | `Research Tool` | Agent 历史盯盘回测会话、蒙特卡洛统计与永久保留的决策轨迹（WAL 模式，内存热淘汰不再物理删库；含 `expectedWakeupIndex` 乐观锁与 `isFallback` 降级标记，入库前强制剥离 `llmEndpoint.apiKey`） |
| `gateway.sqlite` | `Permission Gateway` | 不可变 `Audit Record`、不可变只追加 `Analysis Conclusion`（`analysis_conclusions`）、身份权限策略与待审 `Proposal Draft` 队列 |
| `health.sqlite` | `@talaria/health` | 经过去重与状态防抖的 `System Anomaly` 生命周期记录（异步低频写入，按 7 天 / 5000 条滚动清理） |

### 5.2 首期核心验收与回归门禁

1. **依赖边界检查**：脚本静态校验六模块 DAG 方向，确认 `types` / `plugin-sdk` / `classic-indicators` / `plugins/` 零 I/O 引用，确认桌面端无直连冷库引用。
2. **数值精度检查**：静态规则校验分层精度边界——`data-foundation`、`core`、`plugin-sdk`、`types`、`health` 与 `plugins/` 严格强制 `noRawFloat: true`（零裸浮点），序列化跨界与冷库往返误差严格为 `0`；仅 L0 统计纯函数包 `@talaria/classic-indicators` 允许内部使用 `number` 并通过 9 位小数比较舍入消抖。
3. **防前视一致性检查**：在真实币安历史切片上随机抽取截止时刻 `cutoffTs`，断言 `queryPit(cutoffTs)` 与未来数据追加后重查同一 `cutoffTs` 的结果逐字节完全一致。
4. **权限与审计门禁测试**：以 `EXTERNAL_AGENT` 身份向 `Permission Gateway` 发起越权请求（写正式标注、确认草稿、解锁停止态、无证据快照提议、篡改冷库），100% 返回明确拒绝并产生对应 `DENY` 审计记录。
5. **Skills 防漂移与回放沙箱门禁（[ADR-0014](./adr/0014-skills-asset-governance-and-anti-drift.md)）**：A 档无构建静态脚本 `scripts/check-skills.mjs`（`pnpm check:skills`）无条件挂入 `.githooks/pre-push` 按推送提交 Git 对象校验自包含资产、插件/经典指标（剔除 `EXCLUDED_CLASSIC_SPEC_TYPES`）、MCP 工具与退场清单；主会话 MCP Server 注入精简 `instructions`，`AgentReplay` 沙箱构造器彻底隔离并在 HTTP 层绑定 `replaySandboxSessionId` 作用域。
