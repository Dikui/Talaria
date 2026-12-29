---
status: accepted
---

# ADR-0013：退场内置单所盘口/强平实时录制与对应微结构插件（修订 ADR-0003 / 0006 / 0008 / 0010 / 0011 / 0012）

## 背景与动机

在此前设计中，系统在 `Data Foundation` 内置了单一交易所 WebSocket / REST 的实时微结构采集（`orderbook_summary` 1m 盘口深度摘要与 `Order Wall`，以及 `liquidations` 强制平仓流水），配套 SQLite 热表、Parquet `DECIMAL(28/38, s)` 冷库、证据快照微结构载荷、`indicator.orderbook-liquidity` / `indicator.liquidation-flow` 插件及工作台子图与滑点增强模式（`orderbook_enhanced`）。

经实际验证存在三类根本性局限：
1. **单所实时录制缺乏研究可用性**：各场所不提供足够深度的历史强平流与历史盘口摘要下载（如 Binance `forceOrder` 存在场所限流），仅靠本地实时录制既无法服务跨月度历史回测，又在离线时段留下永久断层；
2. **单所视角失真**：跨市场大额挂单与全网清算分布必须依托多场所全网聚合数据口径，本地单所薄盘口摘要无法真实反映全网流动性重心；
3. **架构与维护耦合**：两套额外实时数据流贯穿热/冷双库、DuckDB `ASOF JOIN` / 窗口查询、插件运行时、Gateway HTTP/MCP、回测撮合双口径与前端 5 项微结构状态，带来不必要的存储与维护负担。

因此决定彻底退场内置单所盘口/强平实时录制及其直接衍生插件与前端模块，使系统专注于行情 K 线、衍生品与核心确定性结构/信号主干，为后续对接专业第三方全网聚合数据供应商预留干净边界。

---

## 决策内容

### 1. 退场范围

- **数据采集与存储层（`packages/types` / `packages/health` / `packages/plugin-sdk` / `packages/data-foundation`）**：
  - 移除 `OrderBookSummaryRecord`、`LiquidationRecord`、`MicrostructureCoverageNotice`、`VenueMicrostructureCapability`、`AggregatedOrderWall`、`orderbook_summary` 聚合器及实时 `subscribeLiquidations` / `subscribeOrderBookSummaries` 采集；
  - 从 `HotStore`、`ColdStore`、`ViewingCacheStore`、`SnapshotStore` 及 `PitQueryOptions` 中移除 `liquidations` 与 `orderbook_summary` 相关写入、查询（`includeLiquidations` / `includeOrderBookSummaries`）与计数器字段（`liquidationCount` / `orderBookSummaryCount`）；
  - 从 `packages/health` 与数据完整性探针中移除 `DATA_BOOK_CROSSED_OR_EMPTY` 异常码。
- **插件、核心、研究、网关与守护进程（`plugins/` / `packages/core` / `packages/research` / `packages/gateway` / `apps/daemon`）**：
  - 删除内置插件 `plugins/indicators/orderbook-liquidity/`（`indicator.orderbook-liquidity`）与 `plugins/indicators/liquidation-flow/`（`indicator.liquidation-flow`），内置确定性核心插件由 20 项收敛为 **18 项**（连同 `@talaria/classic-indicators` 104 项经典指标合计 **122 项**）；
  - 移除回测与 Agent 盯盘回测中的 `"orderbook_enhanced"` 滑点模式、`orderBookCoveragePct` 及对应 PIT 校验测试；
  - 移除 Permission Gateway HTTP `GET /api/microstructure/latest` 端点与 MCP `get_microstructure_state` 工具，`MCP_TOOL_NAMES` 收敛为 53 项；
  - 移除 `apps/daemon` 中的微结构常驻采集调度与演示夹具数据。
- **桌面工作台（`apps/desktop`）**：
  - 市场数据原生子图由 5 项收敛为 **3 项**（`"oi"` / `"rates"` / `"ratio"`），移除 `"liquidations"` 与 `"orderbook"`；
  - 从 `PerpMicrostructurePanel` 中移除盘口深度、挂单墙与强平流水展示区，移除 `DataDownloadsModal` 中的实时微结构覆盖卡片，并从 `ResearchPanel` / `StrategyLabWorkspace` 中移除 `orderbook_enhanced` 滑点模式选项；
  - 更新领域词汇表 `GLOSSARY.md`（移除 `Order Wall`、修订 `Pinned Collector` 描述）、架构文档 `docs/architecture.md` 与 `skills/price-action-pa/SKILL.md`。

### 2. 明确保留边界

- **基于持仓量与 K 线的清算密集区估计**：保留 `plugins/structures/liquidation-clusters/`（`structure.liquidation-clusters`），其仅依赖 `open_interest` 与 OHLCV 柱做确定性推算，不依赖单所实时强平流；
- **永续衍生品面板与侧栏布局兼容**：保留 `PerpMicrostructurePanel` 顶部 6 项永续衍生品指标（`mark_price`、`index_price`、`premium_index`、`funding_rate`、`open_interest`、`top_long_short_position_ratio`），并保留 Vela 侧栏面板 ID `TALARIA_SIDE_PANEL_IDS.microstructure`（`"talaria.microstructure"`）以兼容已保存工作区布局，界面展示名称与标题更新为「永续衍生品明细 / Perp Derivatives」；
- **交易执行、风控与复式账本的强平语义**：保留二期执行与账本体系内所有仓位爆仓/强平机制与字段（`estimatedLiquidationPrice`、`liquidationFeeRate`、`liquidationSafetyDistancePct`、`liquidationPenalty`、`LIQUIDATED` 状态、`calculateIsolatedLiquidationPrice`、`shouldTriggerIsolatedLiquidation`）及回测 `"fixed_bps"` / `"impact"` 滑点模式与 `probFillOnLimit`；
- **常驻采集与持仓保流**：保留 `Pinned Collector`（`MAX_PINNED_COLLECTORS = 10`）与活跃 `PositionRound` 自动并入常驻 `1m` K 线与衍生品采集队列。

### 3. 存量磁盘与配置向后兼容规则

为保证已有本地数据目录（`~/.talaria/v2-data`）与持久化前端配置平滑升级而不报错：
1. `HotStore.initSchema()` 与 `ViewingCacheStore.initSchema()` 启动时执行 `DROP TABLE IF EXISTS hot_liquidations` / `hot_orderbook_summaries` 及 `viewing_liquidations` / `viewing_orderbook_summaries`；
2. `ManifestStore` 读取冷库索引时过滤 `WHERE active = 1 AND data_kind IN ('bars', 'derivatives')`，安全忽略存量旧微结构冷分片；
3. `SnapshotStore` 反序列化存量证据快照 Parquet 文件时跳过非 `bar` / `derivative` 行，同时保持旧版快照 SHA-256 校验向后兼容；
4. `AgentReplayStore.loadRecent()` 在 Zod `safeParse` 前将存量数据库中的 `slippageModel.mode === "orderbook_enhanced"` 归一化为 `"fixed_bps"`；
5. `sanitizeMarketDataSubpanes()` 静默丢弃旧本地存储中的 `"liquidations"` 与 `"orderbook"` 键。

---

## 修订关系

- 修订 [ADR-0003](./0003-duckdb-parquet-bitemporal-data-foundation.md)：数据底座冷热双库与 `PitQueryOptions` 不再包含 `liquidations` 与 `orderbook_summary`；
- 修订 [ADR-0006](./0006-venue-data-capability-and-tiered-viewing-storage.md)：`VenueDataCapability` 与 `Pinned Collector` 不再维护实时微结构能力声明与存储表；
- 修订 [ADR-0008](./0008-vela-workspace-shell-and-layer-taxonomy.md)：市场数据子图收敛为 `oi` / `rates` / `ratio`，右侧 `talaria.microstructure` 面板聚焦永续衍生品实时明细；
- 修订 [ADR-0010](./0010-decoupled-health-monitor-and-data-anomaly-policy.md)：退场 `DATA_BOOK_CROSSED_OR_EMPTY` 探针与错误码；
- 修订 [ADR-0011](./0011-unified-classic-indicators-tiered-precision-and-alerts.md)：内置精确核心插件调整为 18 项（总内置指标/结构/信号插件 122 项）；
- 修订 [ADR-0012](./0012-phase2-execution-risk-ledger-and-backtest.md)：常驻流保流与全成本回测不再录制或消费单所 `orderbook_summary`（回测滑点保留 `fixed_bps` 与 `impact`）。

---

## 后续修订

- **市场数据子图扩充为 4 项（新增 `cvd-usd`，红线不变）**：在保持退场单所实时盘口摘要与强平流水录制、零前端直连交易所的前提下，桌面工作台市场数据子图由 `oi` / `rates` / `ratio` 3 项扩至 **4 项**（新增 **`cvd-usd`**）。该子图基于标准历史 K 线的 `takerBuyVolume` / `volume` 与 `close` 计算等口径 USD 累计主动买卖差（依 [ADR-0018](./0018-dual-availability-timestamps-replay-modes-and-phase2-sim-scope.md)，计算下沉至 `Deterministic Core` 同源投影）：永续合约自动对比同场所同 `baseAsset` 的现货 K 线并绘制双曲线及背离填充带，缺少配对现货数据时静默降级为单标的 `CVD (USD)` 曲线；现货与永续合约均可启用。
- **内置插件与 MCP 工具数量演进（2026-12-28 校准）**：随后续迭代新增结构/指标/信号插件，当前 `plugins/` 内置精确核心插件共 **21 项**（`6` 指标 + `6` 信号 + `9` 结构），连同 `@talaria/classic-indicators` 适配的 **104 项**单标的经典指标（`classicSpecs` 总计 106 项，剔除 2 项双标的 `correlation-*`）合计 **125 项**；`MCP_TOOL_NAMES` 已由本 ADR 落地时的 53 项演进至 **62 项**。
