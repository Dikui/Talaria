---
status: accepted
---

# ADR-0016：三层市场监控漏斗、单连接多周期合成与清单预警（修订 ADR-0006、扩展 ADR-0009）

## 背景与决策

此前 Talaria 仅针对看盘焦点、启用态单币 `Alert`、活跃持仓回合及上限 10 个的 `Pinned Collector` 建立单币单周期 WebSocket 连接，缺乏全市场主动发现机制与清单级预警；同时桌面端在用户将永续合约加入观察清单时，会在前 10 个名额内悄悄自动将其钉选进 `Pinned Collector` 并升格写入永久冷库 `Archived Dataset`，既易污染冷库，也让第 11 个起及现货的行为割裂难懂。

结合币安、欧易、Freqtrade、QuantConnect LEAN、NautilusTrader、TradingView 与 Sierra Chart 的成熟做法，我们决定升级为**三层市场监控漏斗**，并显式修订 [ADR-0006](./0006-venue-data-capability-and-tiered-viewing-storage.md) 第 4 条、扩展 [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md) 第 2 条：

1. **L0 全市场粗筛（`Market Scanner`）**：接入币安永续全市场广播流（`!ticker@arr` / `!markPrice@arr@1s`）与欧易永续批量公开接口（`tickers`、`open-interest`），纯内存维护全市场快照，默认每 5 分钟静默刷新「机会榜」与最多 50 币的 `Dynamic Candidate Pool`（24h 成交额前 30 + 异动前 20 去重）；粗筛刷新不弹通知、不唤醒外部智能体、不写入冷库。现货暂不进入全市场自动扫描。
2. **L1 多流复用、`1m` 本地合成高周期与按需轻量预热**：永续实时流升级为 Combined Stream 单连接多流复用（遵守单连接上限、上行控制 ≤5 条/秒与 24h 轮换），在 `Deterministic Core` 内通过 `1m` 基础流本地合成 `5m / 15m / 1h / 4h`（定点十进制计算，遇 `1m` 缺口时阻断高周期提前定稿直至补齐）。新币入池且挂有需要历史柱的高周期 `Watchlist Alert` 时，仅通过限频队列温和预热最近 200–300 根对应周期 K 线写入 `Viewing Cache`；未挂此类预警则零额外历史拉取。（注：2026-12-28 已废止本地 1m 合成高周期，改为直接订阅原生周期 K 线流，见文末演进修订）
3. **清单预警（`Watchlist Alert`）与批量聚合唤醒（扩展 ADR-0009 第 2 条）**：支持将同一条预警规则绑定到观察清单或 `Dynamic Candidate Pool`，随成员增删自动生效，继续严守 `HUMAN / SCRIPT / AI` 三类来源隔离与软停用留痕；每条规则配置单币冷却（默认 15 分钟）、10 秒短窗口跨币聚合（单币命中发单条，多币共振合并为 1 条汇总通知 + 1 个携带各命中标的独立 `snapshotId` 的批量 `Wakeup Event`）以及 3 分钟总限流（默认 30 次）。
4. **观察清单与永久冷库彻底解绑（修订 ADR-0006 第 4 条）**：移除桌面端“加入观察自动占 `Pinned Collector`”逻辑。观察清单、`Dynamic Candidate Pool` 与 `Watchlist Alert` 的实时流、按需预热与日常评估均严格停留在 `Viewing Cache`（滚动淘汰），不再自动升格为 `Archived Dataset`；仅显式下载历史、显式开启 `Pinned Collector` 与活跃持仓回合进入 L2 永久归档/强制保活路径。

## Considered Options

- **继续保持“加入观察自动进冷库”，仅放宽 10 个名额上限**：随手关注的大量山寨合约会持续膨胀冷库并触发多天断层补缺，违背 ADR-0006 的冷热隔离原则。
- **粗筛一发现异动立即弹窗并唤醒外部智能体**：剧烈行情下连续刷屏并引发 AI 唤醒风暴，故将“全市场发现”与“清单预警叫醒”彻底拆开。
- **新币入池即全量预热 `1m / 15m / 1h / 4h` 各 500 根**：每 5 分钟换仓时会持续消耗大量 REST 配额，改为按需仅在挂有对应高周期预警且缓存不足时预热 200–300 根。
- **多币同时触发时逐币单独通知与唤醒**：插针共振时一次触发十余次弹窗与唤醒，改为 10 秒短窗口跨币合并汇总并保留每币独立证据快照。
- **首期将现货一并纳入全市场自动扫描**：现货缺乏资金费率与持仓量维度且冷门小币噪音大，首期聚焦币安与欧易永续。

## Consequences

- **正面**：系统具备主动发现全市场永续机会与低成本多币多周期批量盯盘能力，观察与归档语义清晰透明，极端联动行情下通知与 AI 唤醒受控。
- **约束与成本**：用户若希望长期保存某标的完整历史，须显式发起 `Download Job` 或手动开启 `Pinned Collector`（既有冷库数据保留不变）；集中入池预热受限频队列节流影响，首批新币可能需要数十秒补齐历史；`Wakeup Event` 与网关需向后兼容新增批量字段（`watchlistAlertId`、`batchId`、`batchHits`、`suppressedCount`）。

## 关联文档

- [GLOSSARY.md](../../GLOSSARY.md)：新增 `Market Scanner`、`Dynamic Candidate Pool`、`Watchlist Alert`
- [ADR-0006](./0006-venue-data-capability-and-tiered-viewing-storage.md)：修订第 4 条（观察/热池/清单预警不自动升格冷库）
- [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md)：扩展第 2 条（多币批量聚合 `Wakeup Event`）
- [ADR-0011](./0011-unified-classic-indicators-tiered-precision-and-alerts.md)：定点十进制与经典指标分层精度边界
- [ADR-0013](./0013-retire-internal-microstructure-recording.md)：继续不录制强平流与盘口深度

## 演进修订（2026-12-28）

为彻底消除跨周期切换时的不完整桶跳变并恪守原生行情事实原则，退役 `Deterministic Core` 内的 `1m` 本地高周期合成器（`BarConsolidator`）。`Watchlist Alert`、单币 `Alert` 与看盘焦点统一经 `CombinedStreamMux` / `Market Data Hub` 直接订阅各交易所原生周期 K 线流；观察池与 `Viewing Cache` 物理隔离及按需轻量预热规则保持不变。
