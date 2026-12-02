---
status: accepted
---

# ADR-0003：数据底座采用双时间追加存储、DuckDB 原生对齐与单一快照入口

## 背景与决定
v1 数据层为未来宏观修正预留了五重时间戳与行级修订覆盖逻辑，并每五分钟把尾文件重写进整月 Parquet；同时手动冻结、预警自动冻结与扫描分别实现了不同的数据拼接路径，引发了“衍生品重发覆盖首次可见时间”“整月频繁重写”“预警快照漏掉衍生品”“服务与 SDK 解析不同交易所”等一系列跨模块缺陷。

我们决定由 `Data Foundation` 作为全系统唯一数据入口并做出四项简化与收口：
1. **默认聚焦 OKX 永续并支持严格隔离的多市场接入**：默认主市场调整为 OKX USDT 永续与现货（`OKX:...`），同时保留币安 USDT 永续与现货（`BINANCE:...`）作为独立可选场所，严禁跨场所混用或互补数据；通过原生 TypeScript `ccxt` 及交易所 V5 REST/WS/官方归档接口接入，并在入口处按合约面值（`ctVal`）与 `Instrument` 精度规格统一换算为币数、USDT 金额与 `DecimalStr`，冷库按 `cold/<venue>/<symbol>/...` 分目录持久化，在线与离线只认同一份标的定义；（注：默认主市场条款已由 [ADR-0006](./0006-venue-data-capability-and-tiered-viewing-storage.md) 修订为币安，严禁跨场所混拼数据的原则保持不变。）
2. **双时间只追加模型 + 借鉴 DuckLake 的两级冷热结构（含微结构独立数据集）**：每条记录仅保留 `Event Time`（`ts_event`）与 `Available Time`（`ts_available`），同一事件收到更新时以新的 `ts_available` 追加保存 `Revision` 而不覆盖旧记录；新确认的 K 线（含成交额与主动买量）与 `#1 ~ #7` 衍生品先行内联写入 SQLite 热缓冲表（高频实时标价/指数/基差按每分钟 1 条及资金费率结算点节流落库），达阈值后再一次性刷出不可变 `DECIMAL(18, s)` Parquet 分片并清理热表，彻底消除五分钟整月重写。同时扩展两条专用微结构数据集：
   - **`liquidations`（原始强平事件流）**：按单笔事件粒度存储于热/冷专用表与 `cold/<venue>/<symbol>/liquidations/` Parquet（`DECIMAL(28, priceScale/qtyScale)` 与 `DECIMAL(38, s)`），防前视查询在 `ts_available <= cutoff_ts` 与事件去重后严格采用窗口过滤 `[min_bar_ts, cutoff_ts]`，**严禁使用 `ASOF JOIN` 沿用前值**（无强平的 K 线窗口显式保持为零）；
   - **`orderbook_summary`（轻量盘口深度摘要）**：每 UTC 分钟落库一行并按近端价格带归并计算 `Order Wall`（`bid_wall_price`/`bid_wall_notional`、`ask_wall_price`/`ask_wall_notional`），热/冷表与快照采用 `DECIMAL(28, priceScale)` 及 `DECIMAL(38, s)` 列精度存储；防前视查询在 `ts_available <= cutoff_ts` 过滤后通过 `ASOF JOIN` 对齐每根已收盘 K 线的回望起点并并集窗口内样本；
3. **韧性流督导、零缺口追平、`incremental` 桥接与本地增量同步**：内置断线重连、断流窗口补取、重启前向追平及可观测进度的后台 `Download Job` 队列（持久化于 `downloads.sqlite`）。实时流缺口恢复、`ensureRecentHistory` 与 `queryPit` 前向追平将单次前景补取严格限幅在 `maxGapBars` 内；当缺口大于 `maxGapBars`（`gapStart < maxWindowStart`）时，自动按精确缺失区间入队去重的 `"incremental"` `Download Job` 桥接历史空洞，实现零“三明治空洞”追平；并通过 `syncLocalDatasets` 扫描本地覆盖缺口与尾部滞后区间批量发起去重 `"incremental"` 同步；
4. **单一防前视查询与向后兼容的证据快照入口**：基于 `@duckdb/node-api` 与 `ts_available <= cutoff_ts` 提供唯一的 `queryPit` 防前视查询入口；手动分析、预警触发与外部智能体提议全部调用同一个 `freezeEvidenceSnapshot` 生成带 SHA-256 摘要的不可变 `Evidence Snapshot`，其中 `liquidations` 与 `orderBookSummaries` 仅在非空时参与规范化 JSON 摘要计算，确保不含微结构数据的历史快照哈希完全向后兼容。

## 考虑过的备选方案
- **保留五重时间戳与行级修订合并压缩**：对加密货币与常规行情属于过度设计，持续合并路径复杂度高且易出现边界回归。
- **在核心服务之外由研究工具各自拼接 Parquet 与实时缓存**：无法保证实时预警、图表看盘与离线扫描的数据口径逐字节一致。

## 后果
- **正面**：消除冷库高频整月重写与多路冻结分叉；双时间追加模型在数学上严密保证无前视且完整保留事件更新历史。
- **约束与成本**：未收盘的盘中 K 线仅在内存实时流中推送，不写入冷库持久化层；历史数据目录严格按不可变分片 + 清单事务切换管理。
