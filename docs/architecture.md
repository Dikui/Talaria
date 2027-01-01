# Talaria 系统架构与模块接口规范（v2）

Talaria 是面向日内与波段交易的本机研究与人机协同分析桌面平台，采用 **Electron + TypeScript 单语言六模块架构**（[ADR-0001](./adr/0001-electron-typescript-single-language-stack.md)）。全系统由单一进程内同源 TypeScript 代码驱动：看盘图表、确定性信号预警与离线历史扫描共用同一套 `Data Foundation` 与同构 `Plugin` 实现；`External Agent` 必须经由 `Permission Gateway` 受控接入。

领域术语以根目录 [GLOSSARY.md](../GLOSSARY.md) 为准。v1 历史三语言代码已完整封存于本地 `archive/v1` 分支，供查阅公式与测试样本。

---

## 1. 六模块拓扑与首期边界

### 1.1 系统依赖图（DAG）

全系统严格划分为六个模块，依赖关系必须为单向有向无环图（[ADR-0002](./adr/0002-six-module-dag-and-permission-gateway.md)）：

```mermaid
flowchart TB
  Agent["External Agent（外部智能体）<br/>只读 PIT/上下文 · 直写 AI 图元/简报/结论与预警<br/>提交交易计划草稿 · PAPER_AUTONOMOUS 模拟自治 · 单向停止（禁 live 执行）"]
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
| `Data Foundation` | 币安默认主市场与主力研究冷库、欧易等多场所独立接入（`BINANCE:...` / `OKX:...`）、零 DuckDB `./feeds` 子路径导出与 `RemoteHubMarketFeed`（对接 `apps/market-hub`）、按 `Venue Data Capability` 分级下载与增量续更、`Archived Dataset`（显式下载 / `Pinned Collector` / 活跃 `PositionRound` 自动升格 `"position_round"`）与 `Viewing Cache`（`viewing_cache.sqlite`，承接随手看盘、观察清单、`Dynamic Candidate Pool`、普通单币 `Alert` 与 `Watchlist Alert`，移除死枚举 `"alert_rule"`）物理隔离、原生周期订阅（严禁本地 K 线合成）、断线补取与 `maxGapBars` 零缺口追平、后台 `Download Job` 队列与进度追踪、统一 `Instrument` 目录、SQLite 热内联 + `DECIMAL(18, s)` Parquet 冷库（参见 [ADR-0013](./adr/0013-retire-internal-microstructure-recording.md)）、`(ts_event, ts_available)` 双时间（含 Hub 源端接收 `sourceTsAvailable` 与本机落库 `tsAvailable`）防前视查询与 `strictCutoff`、`queryHistoricalRange` 与唯一 `Evidence Snapshot` 固化 | 跨市场连接器插槽（美股、Bybit、Coinbase 等） | 不感知图表状态、不感知风控或智能体会话，严禁跨场所混用数据与本地 K 线合成 |
| `Deterministic Core` | 动态加载并执行同构 `Plugin`（15 项内置精确插件 + 经统一适配器按需包装的 104 项单标的 `@talaria/classic-indicators` 指标，合计 119 项，支持多实例独立参数与人工/`AI` 热加载含 `signal` 在内的自定义插件；后台剔除/钳制负偏移与 `centered` 经典序列以保障未来追加不变性）、多周期防前视输入（`extraTimeframes`）与 `signalsSchema` 信号求值；同源 `decimal.js` 计算跨周期气候 HUD、现货/永续主动流主导权、`cvd-usd` 与费率基差等派生特征并向工作台投影；承载 `Market Scanner` / `Dynamic Candidate Pool` / `Watchlist Alert`、7×24 `Alert`（含 `gte`/`lte`、`triggerOnce` 与盘中新建 `on_bar_close` 当根收盘触发）、只读 `Snapshot Chart Replay`、将活跃 `PositionRound` 标的纳入常驻采集与归档升格；`ExecutionEngine` 内实装同源定仓器（`<5ms` `previewSizing`）、七步风控、两阶段复式账本（`execution_ledger.sqlite`）、`PositionRound` 状态机、`PaperExecutionAdapter`、`execution_outbox`、适配器与 Fail-Closed 对账（现阶段聚焦研究与模拟盘，默认 `allowLiveTrading: false` 强制禁入 `live`） | 可选扩展更多实盘场所适配器（Bybit 等） | 不信任原生 JS `number`（除显式隔离于 `@talaria/classic-indicators` 的单标的连续 OHLCV 统计公式外），不承担离线大跨度历史回测统计 |
| `Permission Gateway` | 所有在线交互的唯一网关（固定本机回环端口 `47821` / `TALARIA_GATEWAY_PORT` + 官方 `@modelcontextprotocol/sdk` MCP Server）、四元组鉴权、`EXTERNAL_AGENT` 同源非交易内容（`AI` 图元/简报/预警/清单预警/下载/用户插件）直写、三来源隔离（唯一授权跨源例外：`HUMAN` 软停用 `AI` 图元/简报并返回受影响活跃 `overlay_touch` 预警提示；`upsertOverlay` 禁止伪造 `source: "AI"` 原地覆盖）、系统运行态控制、`Audit Record`（`DENY` 必记；`/health`、CORS `OPTIONS` 预检及标记 `skipAuditOnAllow` 的高频只读/健康路径免记 `ALLOW` 审计）与不可变只追加 `Analysis Conclusion` 库、统一唤醒表 `wakeup_events`（含非空完成门禁）、`Proposal Draft` 状态机（含 `trade_plan`、`DRAFT_STALE` 与乐观锁）、只减风险快速干预、限定 `PAPER_AUTONOMOUS` 模拟子账户的隔离自治通道、反向 `Wakeup Event` 与通知分发、62 项 MCP 工具、`/api/research/backtests`、`/api/research/agent-replays`（含匿名沙箱 `/mcp?replaySessionId=<id>`）及 `/api/research/jobs` 与 `/api/snapshots/:id/replay` | — | 外部智能体绝对无法直接修改冷库、确认 `trade_plan` 草稿、在 `live` 或 `DRAFT_ONLY` 账户下直接下单或放宽止损、跨源修改 `HUMAN`/`SCRIPT` 内容、切换模式或解锁 `Latching Stop`；沙箱连接绝对无法跨会话或读取脱敏前的真实标的与时间戳 |
| `Workbench` | Electron 桌面壳（管理后台 `daemon` 与本机 `safeStorage` 加密凭据隔离）、`@talaria/vela/workspace` 主工作台（`交易看盘` + 底部可折叠终端 `ExecutionTerminalDock` / `研究回测` / `账本与复盘`）与扩展槽 + React Portal、统一 `/` 指标与插件弹窗（含 4 项市场数据子图：`oi` / `rates` / `ratio` / 核心同源 `cvd-usd` + `volume`）、`PositionTool` 图表交易计划手势与 `<5ms` 定仓预演气泡、**只读** `PriceLine` 止损/止盈屏障渲染（当前无画布拖拽干预）、草稿审阅面板、全成本回测瀑布图与逐笔 `TradeExecution` 图表复盘，以及与 `workspace.replay` / 回测复盘严格互斥的只读 `Snapshot Chart Replay`（所有回放态均禁用下单、干预与持久画线落库并裁剪未来数据） | — | **不在前端自行实现特征/结构或策略信号**（均消费 Core 同源投影），严禁直接读取交易所 WS/REST 或冷库文件，严禁在渲染进程持有或访问实盘 API 密钥明文，严禁引入 AGPL-3.0 包（`@luxalgo/vela-pinets`） |
| `Research Tool` | 复用 `Data Foundation` 只读查询、`PluginRegistry` 与 `Deterministic Core` 同源定仓/七步风控/两阶段账本/仓位回合内核，承担过去历史区间的离线结构/信号扫描、防前视一致性审计、事件驱动全成本回测引擎（显式支持 `availabilityMode: "event_clock" | "strict_pit"`，`strict_pit` 缺实时覆盖时报 `STRICT_PIT_UNVERIFIABLE`；保留 `packages/research/src/synthetic-noise.ts` 的 `SYNTHETIC:*` 随机噪声防过拟合测试器并通过标的前缀与真实行情硬隔离；含 6 条诚实仿真法则、1m 悲观路径、资金费率与 `Mark Price` 强平、六维成本瀑布）、`AgentReplayManager` 历史盯盘回测（与确定性基线同源双模式、三驱动模式、`agent_replays.sqlite` 持久化与密钥零落盘）、OOS + embargo / Walk-Forward / 参数邻域平坦度检验及 `ResearchJobManager` 异步调度 | — | 不接实时行情流、不发实时预警通知，绝不回写实时核心或冷库状态 |
| `External Agent` | 外部独立运行（任意支持标准 MCP 的宿主），只读快照、核心与账户/持仓/日志/回测状态；在 `AI` 来源内直接维护图元/简报/预警/下载/用户插件；提交带证据引用的 `Proposal Draft`（含 `trade_plan` 草稿，需人工确认）或仅在 `PAPER_AUTONOMOUS` 隔离模拟子账户执行受限模拟自治动作；提交只读回测任务以及单向触发 `Latching Stop` | — | 不内置于 Talaria 进程内，无旁路文件或私有接口；严禁跨源写 `HUMAN`/`SCRIPT` 内容、在 `live`/`DRAFT_ONLY` 直接下单、确认草稿、调用人工快速干预或解锁停止态 |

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
│   ├── data-foundation/                # 数据底座：ccxt 多场所接入、零 DuckDB `./feeds` 子路径与 RemoteHubMarketFeed、SQLite 热缓冲/看盘缓存、Parquet 冷库、DuckDB ASOF 查询与证据快照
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
    ├── daemon/                         # 后台常驻服务进程（装配根：托管 DataFoundation + Core + Gateway，并实例化注入唯一 SystemHealthMonitor；默认 allowLiveTrading: false）
    ├── desktop/                        # Electron 桌面工作台（管理 daemon 启停 + VelaWorkspace 主壳 + TalariaGatewayProvider + React Portal 业务面板）
    └── market-hub/                     # 云端近源行情中枢（仅消费 @talaria/data-foundation/feeds，零 DuckDB；维护 hub-buffer.sqlite 与独立内存版 SystemHealthMonitor）
```

### 3.2 静态依赖门禁（由 CI 与本地检查强制）

1. **`types`、`plugin-sdk` 与 `classic-indicators` 绝对纯净**：严禁引入任何磁盘、网络、进程或墙钟副作用模块（`node:fs`、`node:net`、`node:http`、`node:sqlite`、`@duckdb/node-api`、`ccxt`）；`classic-indicators` 同时严禁引入 DOM/Canvas 与外部 `@luxalgo/*` 依赖。
2. **`plugins/` 只依赖 `types` 与 `plugin-sdk`**：插件不得引入内部核心、网关或数据库包，不得调用 `Date.now()` 或发起网络请求，确保相同输入快照下逐字符确定。
3. **严格单向层级**：`data-foundation` 不依赖 `core` / `gateway` / `desktop`；`research` 不依赖 `core` 的在线状态或 `gateway` 写入接口；`desktop` 渲染进程只通过 `gateway` 暴露的受控接口通信，绝不直连冷库或核心内部对象；`vela`、`core` 与 `research` 可单向引入 `@talaria/classic-indicators`。
4. **健康监控支撑层单向隔离**：`packages/health` 仅允许依赖 `@talaria/types`（零业务模块依赖、零网络 I/O）；六大业务包仅通过 `@talaria/types` 的无副作用门面接口（`HealthReporter` / `HealthReader`）交互，不直接引入 `@talaria/health`，由装配根 `apps/daemon`（持久化 `health.sqlite`）与 `apps/market-hub`（独立纯内存 `dbPath: ":memory:"` 实例）各自实例化注入。`apps/market-hub` 仅允许导入 `@talaria/data-foundation/feeds`，严禁导入根入口或 `@duckdb/*`。
5. **分层精度边界（Tiered Precision，[ADR-0011](./adr/0011-unified-classic-indicators-tiered-precision-and-alerts.md)）**：`packages/core`、`packages/data-foundation`、`packages/plugin-sdk`、`packages/types`、`packages/health` 与 `plugins/`（含全部精确特征/结构/信号插件及所有 `HUMAN`/`AI` 热加载插件）强制执行 `noRawFloat: true`，严禁使用原生 `number` 表达价格、数量、保证金或结构边界；唯独 L0 纯统计包 `@talaria/classic-indicators` 获显式统计 `number` 豁免以运行单标的连续 OHLCV 统计公式（在输入边界转换闭合 `BarRecord` 的 `DecimalStr`，并在所有比较与交叉判定中强制执行 9 位小数舍入消抖）。新增指标按两规则机械判定归属：纯单标的连续 OHLCV 统计公式进 `@talaria/classic-indicators`，其余一切（非 OHLCV 数据、精确价位/结构、资金账本、交易信号或人工/`AI` 热加载插件）进 `decimal.js` `Plugin`。

---

## 4. 模块接口契约

### 4.1 数据底座（`Data Foundation`）

作为全系统唯一数据入口，数据底座对所有下游暴露统一的只读与冻结接口（[ADR-0003](./adr/0003-duckdb-parquet-bitemporal-data-foundation.md)、[ADR-0013](./adr/0013-retire-internal-microstructure-recording.md)）：

- **双时间追加契约**：所有持久化行情与衍生品记录必须携带 `ts_event: number`（UTC 毫秒）与 `ts_available: number`（本机确认可读的 UTC 毫秒）；实时经 `Market Data Hub` 采集的记录同时保留 `sourceTsAvailable`（Hub 源端接收时刻）；事后下载的历史冷库如实记录下载墙钟时间。同一 `ts_event` 出现 `Revision` 时，直接追加带更大 `ts_available` 的新记录，严禁原地覆盖。
- **冷热两级与归档分层存储**：
  - 已收盘的 K 线（含 `quoteVolume` 与 `takerBuyVolume`）、资金费率、标记价格、指数价格、溢价指数、持仓量与多空比先行进入 `data_hot.sqlite`（WAL 同步事务，内联承接小批量写入；高频实时标价/指数按每分钟 1 条及费率结算点节流落库）；
  - 达到批阈值或跨周期切分点时，由单一写入循环导出为按 `(venue, symbol, timeframe/kind, partition)` 组织的不可变 `DECIMAL(18, s)` Parquet 文件，并在同一事务中更新 `data_manifest.sqlite` 清单与清理已落盘热行；
  - 未归档的随手看盘标的、观察清单、`Dynamic Candidate Pool`、普通单币 `Alert` 与 `Watchlist Alert` 统一驻留独立滚动磁盘缓存 `viewing_cache.sqlite`（不进入数据集清单）；仅显式下载、显式 `Pinned Collector` 与开启活跃 `PositionRound` 自动升格（`"position_round"`）的标的进入 L2 `Archived Dataset`（已移除死枚举 `"alert_rule"`）；
  - 后台 `Download Job` 队列状态持久化于 `downloads.sqlite`，实时汇报百分比进度、覆盖区间与磁盘占用，支持 `listLocalDatasets` 覆盖/缺口盘点与 `syncLocalDatasets` 批量去重 `"incremental"` 同步；
  - 未收盘的实时 K 线与秒级衍生品仅通过内存事件流向界面推送，不进入持久化冷库，且所有真实行情管线严禁任何本地 K 线合成。
- **防前视与证据快照接口**：

```ts
export interface PitQueryOptions {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTs: number;      // 强制截断条件：ts_available <= cutoffTs
  readonly limitBars: number;
  readonly includeDerivatives: boolean;
  readonly strictCutoff?: boolean;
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
   `plugins/` 目录承载 **15 项**内置精确 `decimal.js` 特征指标与市场结构插件（`6` 指标 + `9` 结构，默认不内置策略信号插件，支持人工/`AI` 热加载含 `signal` 在内的用户插件）；单标的经典 OHLCV 技术指标（`classicSpecs` 总计 **106 项**，剔除 2 项双标的 `correlation-*` 后共 **104 项**单标的 `ClassicIndicatorSpec`）统一收归 L0 共享包 `@talaria/classic-indicators`，并由单个统一适配器按 `TalariaPlugin` 契约按需注册进 `Deterministic Core` 与 `Research Tool`，内置合计 **119 项**（`volume` 与 `vpvr` 作为前端物理例外位于适配器之外；负偏移及 `centered` 经典序列仅保留画布绘制并在后台桥接剔除/钳制，见 [ADR-0018](./adr/0018-dual-availability-timestamps-replay-modes-and-phase2-sim-scope.md)；支持多实例独立参数执行，未挂载且无活跃预警时不耗后台 CPU）：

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
- **`Deterministic Core` 唯一后台求值与双轨同源**：特征指标、市场结构、自定义策略信号、以及跨周期气候 HUD、现货/永续主动流主导权、`cvd-usd` 与费率基差等派生特征均由 `Deterministic Core` 统一使用 `decimal.js` 计算并向界面投影（保证 `Snapshot Chart Replay` 等只读回放具备完整投影）；单标的经典 OHLCV 指标则由 `@talaria/vela` 与 `Deterministic Core` / `Research Tool` 共用同一份 `@talaria/classic-indicators` 纯函数执行（支持多实例独立参数及 `bands`/`levels`/`polylines` 完整投影；后台桥接剔除固定负偏移序列并钳制/禁用负 `offset` 与 `centered`；仅视口依赖的 `vpvr` 与双标的 `correlation-*` 按物理定义留在图表侧特例）；
- `DeterministicCore` 以单线程确定性循环直接订阅各交易所原生周期 K 线流（严禁本地 `1m` 合成高周期）与实时价格阈值事件，协同 `Market Scanner`（全市场永续粗筛）、`Dynamic Candidate Pool` 与 `Watchlist Alert`（随成员增删生效、支持单币冷却/跨币聚合/总限流且仅落 `Viewing Cache`），按需运行已启用/被预警引用的插件与经典指标适配器，评估 `price_cross_*`、`overlay_touch`、`plugin_signal` 与通用 **`indicator_condition`**（`LHS op RHS`，支持 `cross_above` / `cross_below` / `gt` / `gte` / `lt` / `lte` 与 `triggerOnce`，在 `on_bar_close` 收盘柱上先经 `roundIndicatorValue9` / `compareIndicatorValues` / `detectSeriesCrossing` 做 9 位小数消抖再判定；盘中新建的 `on_bar_close` 规则在当根 K 线收盘满足条件时即正常触发；每条规则独立持有 `params` 快照隔离图表临时调参）；触发时自动收集含多实例配置在内的 `Snapshot Plugin Context` 并调用 `DataFoundation.freezeEvidenceSnapshot`（透传 `strictCutoff`）绑定 `ALERT_TRIGGER` 证据；内部 `StreamCoordinator` 将活跃采集订阅集合维护为 `当前看盘焦点 ∪ 启用态 Alert / Watchlist Alert 规则 ∪ Pinned Collector ∪ 活跃 PositionRound 标的(1m)`（其中 `Pinned Collector` 仅限永续标的且受 `MAX_PINNED_COLLECTORS = 10` 上限约束；活跃 `PositionRound` 标的自动升格进 `Archived Dataset`，普通单币 `Alert` 与观察池保留 `Viewing Cache`）；过去历史区间的批量扫描与胜率统计则严格归属 `Research Tool`；
- `DeterministicCore.computeSnapshotReplay(snapshot)` 对由 `PermissionGateway.replaySnapshot(ctx, snapshotId)` 经 `DataFoundation.getEvidenceSnapshot` 完成 SHA-256 校验的 `Evidence Snapshot` 执行只读同源重算：若快照记录了 `pluginContext`，则严格按当时的插件版本、启停状态与参数重算（标记 `SNAPSHOT_CONTEXT`）；若为未记录插件上下文的历史旧快照，则退回当前插件配置并标记 `CURRENT_CONFIG_FALLBACK`，供工作台显式提示；
- 正式生效的 `Chart Overlay`、插件启用/参数配置、`Alert` 规则与触发历史以及 `Pinned Collector` 清单持久化于核心独享的 `core_state.sqlite`；
- 所有内部状态变化（最新指标/结构集合、预警触发事件、系统保护态）通过单向只读 **`CoreEventStream`** 向 `Permission Gateway` 与界面广播，绝不阻塞热路径；
- **`Execution Seam`（二期正式执行内核，[ADR-0005](./adr/0005-phase1-non-execution-scope-and-execution-seam.md)、[ADR-0012](./adr/0012-phase2-execution-risk-ledger-and-backtest.md)）**：
  - 核心执行引擎 `ExecutionEngine`（默认 `allowLiveTrading: false`，由 `apps/daemon` 启动强制禁入 `live` 以聚焦研究与模拟盘，见 [ADR-0018](./adr/0018-dual-availability-timestamps-replay-modes-and-phase2-sim-scope.md)；纯研究或显式关闭场景保留 `DisabledExecutionSeam` 占位）托管 `<5ms` 纯函数定仓器（`previewSizing`）、七步前置确定性风控流水线、两阶段十进制复式账本（`execution_ledger.sqlite`）、`PositionRound` 四重保护状态机（`PENDING_ENTRY -> PARTIALLY_FILLED_PROTECTED | PARTIALLY_FILLED_UNPROTECTED -> ACTIVE_PROTECTED | ACTIVE_UNPROTECTED -> EXITING -> CLOSED | CANCELLED | LIQUIDATED`；保护单确认失败时置 `*_UNPROTECTED` 并触发 `LATCHED_STOP`）、只减风险快速干预通道（`ExecutionIntervention`）、`Trade Journal` 合规拆账日志、实时模拟撮合器 `PaperExecutionAdapter`，以及 Binance USD-M（`/fapi/v1/algoOrder`、`ALGO_UPDATE`）与 OKX v5（`attachAlgoOrds`、`ctVal`、`mgnRatio`）受控实盘适配器实现和启动/周期 Fail-Closed 外部对账（`reconcileWithVenue`）。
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

`Permission Gateway` 是外部与界面访问系统状态的唯一在线入口（默认绑定固定本机回环端口 `127.0.0.1:47821`，可通过 `TALARIA_GATEWAY_PORT` 或显式配置覆盖；启动时以 `0600` 权限发布会话描述文件及可轮换 `EXTERNAL_AGENT` 凭据供桌面端与本地 MCP 客户端连接）。

- **身份与权限判定表**：

| 身份（Principal） | 只读快照 / 核心状态 | 同源非交易写入（图元/简报/预警/下载/用户插件） | 跨源修改 / 确认 `trade_plan` 草稿 | 模拟盘隔离自治（`paper_agent.*`） | 触发离线扫描 / 回测 | `Latching Stop` 触发 | `Latching Stop` 解锁 |
|---|---|---|---|---|---|---|---|
| `HUMAN`（桌面界面） | 允许 | 允许（`HUMAN` 来源） | 允许确认草稿；仅软停用 `AI` 图元/简报获唯一跨源治理例外（附受影响预警提示），`upsertOverlay` 禁伪造 `source: "AI"` | —（使用人工通道） | 允许 | 允许 | 允许 |
| `EXTERNAL_AGENT`（MCP） | 允许 | **允许直写 `AI` 来源**（强制校验 `snapshotId` 与隔离规则） | **绝对拒绝** | 仅对 `mode=paper && agentAutonomyMode=PAPER_AUTONOMOUS` 子账户允许经七步风控执行及单调不增风险干预（`live` 与 `DRAFT_ONLY` **绝对拒绝**） | 允许（只读队列） | 预留允许（锁死） | **绝对拒绝** |

- **`NotificationHub`（三域通知路由与多接收端 Webhook）**：独立管理交易员的「盘面预警 (`trading_alerts`) / AI 协同动态 (`ai_updates`) / 系统健康 (`system_health`)」三域桌面通知偏好（`on / silent / off`、macOS 域提示音、`minHealthSeverity`）以及多个面向人的外部 Webhook 接收端（支持通用 JSON、飞书、钉钉、Telegram、Slack、Discord 格式预设、响应体业务码校验与可选异常恢复 `notifyOnResolved` 通知），与专门负责外部 AI 唤醒的 `WakeupHub` 严格解耦。
- **MCP 会话空闲回收与安全收敛**：StreamableHTTP `/mcp` 会话记录 `lastActiveTs`，定时回收超时未活动的僵尸会话并设并发上限；网关统一以 `0600` 凭据与本地回环 `Origin` 校验对外暴露。

- **提议草稿（`Proposal Draft`）门禁**：外部智能体通过 MCP 提交图表标记或解读简报草稿时，网关强制校验 ① 关联的 `snapshotId` 真实存在于 `Data Foundation`；② 引用证据非空且价格坐标落在合理范围内（含 `tickSize` 校验）；③ 未决草稿数量不超过每标的配额上限。草稿以 `PENDING_REVIEW` 状态存入 `gateway.sqlite`；唯有 `HUMAN` 身份在界面确认后，才转发 `Deterministic Core` 写入 `core_state.sqlite` 的正式 `Chart Overlay`。
- **审计流、唤醒事件与只追加结论归档**：所有 `DENY` 判定及业务写/敏感读请求均在返回前同步写入 `gateway.sqlite` 的 `audit_records` 表（只允许 `INSERT`，包含 `request_id`、`ts_utc`、`principal`、`action`、`resource`、`snapshot_id`、`decision: ALLOW | DENY`、`reason`）；为避免健康探针与高频轮询刷爆审计表，`/health` 探针、CORS `OPTIONS` 预检以及内部显式标记 `skipAuditOnAllow` 的高频只读/轮询路径免记 `ALLOW` 审计行（拒绝仍 100% 记 `DENY`）。`gateway.sqlite` 同时承载统一协同唤醒事件表 `wakeup_events`（含非空完成门禁及批量聚合字段）与不可变只追加的 `analysis_conclusions` 表（配备 SQLite `BEFORE UPDATE`/`BEFORE DELETE` 禁止触发器及 `(actor_id, idempotency_key)` 幂等键），与 `core_state.sqlite` 生效态 `market_briefings` 及一键清除 AI 图元彻底解耦（严禁采集模型内部思考链）；`update_wakeup_status(COMPLETED)` 强制校验非空 `resultSummary`、有效 `conclusionId` 或显式 `closeWithoutConclusion: true`，并支持完结后或并发补交摘要而不静默丢失。

### 4.4 界面（`Workbench`）与研究工具（`Research Tool`）

- **`Workbench`**：Electron 主进程负责启动与健康监控后台 `daemon`（支持配置“关窗保留后台运行”以持续采集行情与触发预警）。渲染进程采用 `@talaria/vela/workspace`（`VelaWorkspace`）作为多图联动主工作台，并通过 `@talaria/vela/plugin` 与 React Portal（共享 `WorkbenchContext`）挂载业务面板（[ADR-0008](./adr/0008-vela-workspace-shell-and-layer-taxonomy.md)）：
  - **数据接入与统一同源边界（[ADR-0009](./adr/0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md)、[ADR-0011](./adr/0011-unified-classic-indicators-tiered-precision-and-alerts.md)）**：所有市场数据严格经 `Permission Gateway` 通过按场所隔离的 `TalariaGatewayProvider` 供给 `VelaWorkspace`（**严禁**引入外部 `@luxalgo/vela`、`providers/*` 与 `@luxalgo/vela-pinets`）；`@talaria/vela` 消费共享包 `@talaria/classic-indicators` 提供 60fps 经典指标画布渲染、~67 种画线工具与 `workspace.replay`，后端 `Deterministic Core` 与 `Research Tool` 运行完全同一份经典指标算子用于 7×24 `indicator_condition` 预警、多实例 `Evidence Snapshot` 与离线扫描（仅 `volume` 归入市场数据、视口工具 `vpvr` 与双标的 `correlation-*` 保留为物理例外）；精确特征指标/市场结构/策略信号由 `Deterministic Core` 使用 `decimal.js` 计算后向前端投影；人机批注统一走 `ChartOverlay` + `Output Source`（`HUMAN` / `SCRIPT` / `AI` 三类隔离）经 `Permission Gateway` 持久化并通过 `DrawingBridge` 同步至 Vela（人工编辑非本人来源标记时保留原来源链并生成 `HUMAN` 新版本）；
  - **统一 `/`「指标与插件」弹窗与停靠面板**：通过 `registerWidgetAction` + `registerWidgetAttachment` 覆盖 Vela 顶栏 `indicators` 槽位（继承 `/` 快捷键），取消「仅看盘 / 核心·可预警」双轨能力徽章与割裂提示，按正交交易功能分设「市场数据」（`oi` / `rates` / `ratio` 与 Core `decimal.js` 同源计算的第 4 子图 `cvd-usd` + `volume`）「技术指标」「市场结构」「交易信号」四组 Tab 与 `Output Source`（`内置` / `人工` / `AI`）来源筛选；活跃持仓回合的 `PriceLine` 止损/止盈屏障当前为**只读投影渲染**（暂不支持画布拖拽改单）；支持直接从图表指标图例动作或底部预警停靠条创建 `indicator_condition` 预警（支持 `cross_above` / `cross_below` / `gt` / `gte` / `lt` / `lte` 与 `triggerOnce`，预填实例 `pluginId`、`seriesKey` 与冻结 `params`）；右侧通过 `registerSidePanel` 挂载 3 个单开抽屉（`ProposalDraftInboxPanel`、`ResearchPanel`、以及展示永续衍生品实时明细的 `PerpMicrostructurePanel`，槽位 ID 保留 `talaria.microstructure`）；底部通过 `ctx.dockStrip` 挂载可折叠预警/审计横条（`AlertsAuditPanel`）；顶栏与画线菜单挂接 `DataDownloadsModal`、手动冻结 `Evidence Snapshot`、`Latching Stop` 开关及一键创建预警；
  - **可停靠研究面板（`ResearchPanel`）**：支持在工作台内选择标的、周期、时间范围与多组手动对比参数提交异步 `Research Scan Job`（`/api/research/jobs`），实时轮询进度与取消运行中任务，展示触及/反弹/跌破率、MFE/MAE 分布直方图、参数组对比表，并支持点击命中行定位聚焦图表至对应历史时间；
  - **多回放严格互斥、写锁与只读证据快照图上回放（`Snapshot Chart Replay`）**：`VelaWorkspace` 原生 `workspace.replay`（纯前端盘感推演）、回测复盘与 Core `Snapshot Chart Replay` 在状态机上严格互斥；**全部回放态一律禁用下单、干预与持久画线落库，并严格裁剪未来轨迹标记、图元与活跃实时屏障**。从预警触发记录或草稿审阅中点击 `snapshotId` 时，聚焦图表切入只读回放态（调用 `/api/snapshots/:id/replay`），展示回放横幅（快照 ID、截断时刻、触发原因及 `SNAPSHOT_CONTEXT` / `CURRENT_CONFIG_FALLBACK` 参数来源）、触发价格/K 线高亮标记，并隔离实时推送与标的/周期切换；点击“退出回放”后恢复原标的、周期与可编辑态。
- **`Research Tool`**：提供离线 CLI、只读扫描库接口与 `ResearchJobManager` 后台任务管理器，直接挂载本地数据目录与 `plugins/` 目录执行过去历史区间的批量扫描（含额外周期 K 线 PIT 过滤与未来追加不变性审计）、多组参数并行对比、结构/信号触及与突破后 MFE/MAE 分布统计；全成本回测与 `AgentReplay` 显式支持 `availabilityMode: "event_clock" | "strict_pit"`（默认 `event_clock`，`strict_pit` 缺实时覆盖时显式报错 `STRICT_PIT_UNVERIFIABLE`）；`packages/research/src/synthetic-noise.ts`（`SYNTHETIC:*` 随机游走防过拟合噪声测试器）作为正式软件组件保留入库并通过标的前缀与真实行情严格隔离；绝不向核心或冷库回写状态。

### 4.5 全局系统健康监控支撑层（`@talaria/health`，[ADR-0010](./adr/0010-decoupled-health-monitor-and-data-anomaly-policy.md)）

- **工作定义**：`@talaria/health` 属于 L1 基础设施支撑层（非第七个业务模块），由 `apps/daemon` 启动时创建唯一持久化实例（`health.sqlite`）并向各层单向注入；独立部署的 `apps/market-hub` 持有自身纯内存 `SystemHealthMonitor`（`dbPath: ":memory:"`）；守护进程自身崩溃或僵死探活仍由 Electron 主进程 `DesktopRuntimeMonitor` 在进程外兜底。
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
| `hub-buffer.sqlite` | `apps/market-hub` | 云端近源行情中枢 48 小时 `(hubBootId, seq)` 可回放缓冲（`hub_events`）与最新全市场 ticker 快照（`hub_latest_tickers`） |
| `cold/<venue>/<symbol>/.../*.parquet` + `data_manifest.sqlite` | `Data Foundation` | 不可变十进制冷库分片（`DECIMAL(18, s)` 已收盘 K 线与衍生品）与清单索引（`Archived Dataset`：显式下载、`Pinned Collector`、活跃 `PositionRound` 升格） |
| `data_hot.sqlite` | `Data Foundation` | 已收盘 K 线与衍生品热缓冲（刷盘后清理；存量旧微结构热表启动时清理） |
| `viewing_cache.sqlite` | `Data Foundation` | 未归档标的滚动临时看盘缓存（随手看盘、观察清单、`Dynamic Candidate Pool`、普通单币 `Alert` 与 `Watchlist Alert`） |
| `downloads.sqlite` | `Data Foundation` | 后台 `Download Job` 队列状态（含 `"incremental"` 增量同步与缺口桥接任务）、覆盖区间与进度 |
| `snapshots.sqlite` + `snapshots/*.parquet` | `Data Foundation` | 固化后的 `Evidence Snapshot` 元数据（含向后兼容哈希）及数据体 |
| `core_state.sqlite` | `Deterministic Core` | 正式 `Chart Overlay`、插件启用/参数配置、`Alert` / `Watchlist Alert` 规则与触发记录、`Pinned Collector` 常驻采集清单、以及当前/软归档 `MarketBriefing`（保留 `content_updated_ts` 与 `deactivated_ts` 供 `BACKTEST` 无前视读取，并禁止跨标的复用同一 `briefingId`） |
| `execution_ledger.sqlite` | `Deterministic Core` | 二期子账户配置、两阶段十进制复式账本、仓位回合、订单与成交、幂等发件箱（`execution_outbox`）、快速干预、`Trade Journal` 与外部对账报告 |
| `agent_replays.sqlite` | `Research Tool` | Agent 历史盯盘回测会话、蒙特卡洛统计与永久保留的决策轨迹（WAL 模式，内存热淘汰不再物理删库；含 `expectedWakeupIndex` 乐观锁与 `isFallback` 降级标记，入库前强制剥离 `llmEndpoint.apiKey`） |
| `gateway.sqlite` | `Permission Gateway` | `Audit Record`、不可变只追加 `Analysis Conclusion`（`analysis_conclusions`）、统一唤醒事件（`wakeup_events`）、身份权限策略与待审 `Proposal Draft` 队列 |
| `health.sqlite` | `@talaria/health` | 经过去重与状态防抖的 `System Anomaly` 生命周期记录（由 `apps/daemon` 异步低频写入，按 7 天 / 5000 条滚动清理；`apps/market-hub` 另用纯内存实例） |

### 5.2 首期核心验收与回归门禁

1. **依赖边界检查**：脚本静态校验六模块 DAG 方向，确认 `types` / `plugin-sdk` / `classic-indicators` / `plugins/` 零 I/O 引用，确认桌面端无直连冷库引用。
2. **数值精度检查**：静态规则校验分层精度边界——`data-foundation`、`core`、`plugin-sdk`、`types`、`health` 与 `plugins/` 严格强制 `noRawFloat: true`（零裸浮点），序列化跨界与冷库往返误差严格为 `0`；仅 L0 统计纯函数包 `@talaria/classic-indicators` 允许内部使用 `number` 并通过 9 位小数比较舍入消抖。
3. **防前视一致性检查**：在真实币安历史切片上随机抽取截止时刻 `cutoffTs`，断言 `queryPit(cutoffTs)` 与未来数据追加后重查同一 `cutoffTs` 的结果逐字节完全一致。
4. **四象限权限与审计门禁测试**：以 `EXTERNAL_AGENT` 与 `HUMAN` 身份覆盖四象限矩阵断言并核验对应 `ALLOW`/`DENY` 审计（`/health`、CORS `OPTIONS` 预检及 `skipAuditOnAllow` 豁免的只读/健康路径不刷 `ALLOW` 审计，但所有拒绝 100% 记 `DENY`）：① **同源非交易直写放行**（`EXTERNAL_AGENT` 写入 `AI` 来源图元/简报/预警/下载/用户插件）；② **跨源写删拒绝**（禁止 `EXTERNAL_AGENT` 改删 `HUMAN`/`SCRIPT` 内容；唯一授权例外为 `HUMAN` 软停用 `AI` 图元/简报并返回受影响 `overlay_touch` 预警，`upsertOverlay` 禁伪造 `source: "AI"`）；③ **`trade_plan` / `live` / 解锁人工门禁**（拒绝 `EXTERNAL_AGENT` 确认 `trade_plan` 草稿、在 `live`/`DRAFT_ONLY` 下单、调用人工干预或解锁 `Latching Stop`）；④ **`PAPER_AUTONOMOUS` 隔离**（仅 `mode=paper && agentAutonomyMode=PAPER_AUTONOMOUS` 放行经七步风控的模拟自治与单调不增风险干预，严禁 `WIDEN_STOP` 与跨子账户越权）。
5. **Skills 防漂移与回放沙箱门禁（[ADR-0014](./adr/0014-skills-asset-governance-and-anti-drift.md)）**：A 档无构建静态脚本 `scripts/check-skills.mjs`（`pnpm check:skills`）无条件挂入 `.githooks/pre-push` 按推送提交 Git 对象校验自包含资产、插件/经典指标（剔除 `EXCLUDED_CLASSIC_SPEC_TYPES`）、MCP 工具与退场清单；主会话 MCP Server 注入精简 `instructions`，`AgentReplay` 沙箱构造器彻底隔离并在 HTTP 层绑定 `replaySandboxSessionId` 作用域。
