---
status: accepted
---

# ADR-0017：云端近源行情中枢（Market Data Hub）与低延迟复用馈送

## 背景与决策

本机桌面端在直连 Binance / OKX 等境外交易所时，容易受出口 IP 变化、HTTP `451` 地理封锁、合盖休眠断流以及 REST 缺口补拉限频的影响，同时也会因本地代理配置差异引入额外抖动与排障成本。若直接将整个交易守护进程迁上云端，则会破坏本机 DuckDB / SQLite 单机账本、外部智能体本地协同与交易密钥留本机的安全边界。

综合评估云端部署成本、延迟、运维复杂度与可逆性后，我们决定在仓库内新增轻量无状态采集端 **`apps/market-hub`（`Market Data Hub`）**，并在数据底座内新增 **`RemoteHubMarketFeed`** 客户端，形成“云端近源采集缓冲 + 本机可回退复用馈送”的架构：

1. **近源单进程 Node Hub（`apps/market-hub`）**：运行在紧邻 Binance / OKX 撮合机房的独享静态 IPv4 VPS（如东京/新加坡区域）上，单进程托管 7×24 多场所行情、衍生品与全市场 ticker 采集，支持按场所路由与后续扩展槽位（如 `bybit`），不承担策略求值、订单执行、账本或历史冷库归档职责。
2. **零 DuckDB 原生依赖的子路径导出**：`@talaria/data-foundation` 新增 `./feeds` 纯行情/协议子路径导出，并通过静态边界门禁（`scripts/check-boundaries.mjs`）禁止 `apps/market-hub` 导入 `@talaria/data-foundation` 根入口及 `@duckdb/node-api` / `@duckdb/node-bindings`；容器构建使用 `--ignore-scripts`，避免在轻量 VPS 上编译 DuckDB 原生模块。
3. **48 小时 SQLite + 内存双层 `(hubBootId, seq)` 顺序缓冲**：Hub 仅将可回放事件（已收盘 K 线与衍生品采样）持久化至 `node:sqlite` WAL（`hub_events` + 内存环形缓冲，默认保留 48 小时），单调递增分配 `seq`；进程保留同一数据目录重启时维持 `(hubBootId, seq)` 连续，数据目录重建或清空时轮换 `hubBootId`。盘中未收盘 K 线与全市场 ticker 快照均以 `replayable: false, seq: 0` 瞬态直通推送，不写入 `hub_events` 历史回放库；其中全市场 ticker 仅维护内存最新态并按节流间隔（及优雅停机时）刷入 `hub_latest_tickers`。
4. **Bearer 鉴权 WSS 复用与有序回放 / `resume_reset`**：HTTP 与 `/ws/stream` 全部强制校验 `Authorization: Bearer <token>`（查询参数不绕过鉴权）。本机通过单条 WSS 连接复用全部订阅，断线重连携带 `resume(hubBootId, lastSeq, channels)` 分块回放并缓冲回放期实时帧，实现零重复零漏帧且避免冗余 REST 补洞风暴；若遇 `boot_mismatch` 或 `seq_evicted`（含回放中途触发淘汰），服务端发送 `resume_reset`，客户端在补拉 HTTP 历史期间先暂存同频道实时帧、按最新水位线去重后顺序排空，并严守 `DecimalStr` 与追加写时间戳语义。
5. **本机 `RemoteHubMarketFeed` 自动回退**：守护进程在配置 `TALARIA_HUB_URL` + `TALARIA_HUB_TOKEN` 或本地 `market-data-hub.json` 时自动启用 `RemoteHubMarketFeed`（本机零直连交易所请求）；未配置时透明回退为直连 `MultiVenueMarketFeed`。Hub HTTP `502 UPSTREAM_ERROR` / `451` / `403` / `429` 按单场所健康状态隔离处理（同步 `/api/v1/health` 而不误报 `HUB_CONNECTION_LOST`），真正连接或 `5xx` 故障才上报链路异常并在恢复后解除；WSS 握手前断线会经 `/api/v1/health` 探针识别 `401` 并上报严重级 `HUB_AUTH_FAILED` 且停止重试循环。
6. **主动 RFC 6455 Ping/Pong 保活**：两端统一约定 `pongTimeoutMs` 为 **Ping 发出后的等待超时**（默认 `10s` 探测 / `8s` 等待切断，服务端合计 `18s < 20s`；客户端默认 `5s` 等待），及时切断静默半开连接并触发重连回放。
7. **非阻塞补缺与 REST `451` 保活实时流**：REST 历史补拉遭遇 HTTP `451`、限频或超时时，不阻断既有实时 WebSocket 流与盘中未收盘柱更新；上游场所故障按场所粒度上报，确保单一场所异常不影响其他场所采集。
8. **成交驱动的盘中合成柱与 `1m` 高周期聚合**：盘中未收盘预览由实时成交流与基础流驱动刷新，高周期（如 `5m / 15m / 1h / 4h`）继续由本机 `Deterministic Core` 基于 `1m` 收盘基础流以定点十进制确定性合成，并严守 `Point-in-Time Snapshot` 防前视口径（与 [ADR-0016](./0016-tiered-market-monitoring-and-watchlist-alerts.md) 保持一致）。

## Considered Options

- **将完整 `apps/daemon` 迁往云端 VPS**：需远程维护 DuckDB 冷库、SQLite 账本、本机桌面端与外部智能体 MCP 通道，扩大交易密钥与系统控制面的暴露面，且违背本机研究终端定位，故否决。
- **引入独立消息中间件（如 NATS JetStream）**：对于单用户/少数本机终端规模，会增加额外进程、监控、磁盘配置与升级运维负担；基于 Node 24 内置 `node:sqlite` WAL + 内存环形缓冲的单进程服务已能以 `<150 MB` 常驻内存满足 48 小时精确顺序回放。
- **采购商业行情聚合服务（CoinAPI / CoinDesk / CoinGlass / Tardis / Databento）**：持续订阅成本高昂，且字段、时间语义、衍生品颗粒度或加密永续覆盖与现有 `Data Foundation` 契约存在差异，亦无法消除自控近源节点所需的灵活性，故暂不采用。
- **部署开源 `tardis-machine`**：偏重历史回放与逐笔 L2 数据归档代理，并非为 Talaria `BarRecord` / `DerivativeRecord` / `MarketTickerSnapshot` 定点十进制契约、`resume_reset` 状态机及轻量化单进程 `48h` 实时缓冲设计，改造成本高于自建 `apps/market-hub`。

## Consequences

- **正面**：本机摆脱对不稳定出口代理的依赖，显著降低 HTTP `451` / `418` 风险；断网或合盖恢复后可在秒级内按 `(hubBootId, seq)` 追平漏掉的已收盘柱与衍生品记录，不产生冗余 REST 补洞风暴；`apps/market-hub` 与 `Data Foundation` 严格解耦、可单独容器化部署且不编译 DuckDB；`RemoteHubMarketFeed` 与直连 `MultiVenueMarketFeed` 可随时切换回退。
- **约束与成本**：需额外维护一台低配独享静态 IPv4 VPS（严禁 IPv6-only 套餐）并提前通过 Binance `fapi` HTTP `451` 预检；Token 必须经 HTTPS/Tailscale 加密通道与 `Authorization: Bearer` 传递并妥善轮换；超过 48 小时保留窗口或 Hub 清库重建后仍需依赖 HTTP 历史补拉收敛。

## 关联文档

- [GLOSSARY.md](../../GLOSSARY.md)：新增 `Market Data Hub（云端近源行情中枢）`
- [ADR-0003](./0003-duckdb-parquet-bitemporal-data-foundation.md)：双时间追加写与防前视数据底座契约
- [ADR-0006](./0006-venue-data-capability-and-tiered-viewing-storage.md)：平台数据能力与冷热分层存储
- [ADR-0010](./0010-decoupled-health-monitor-and-data-anomaly-policy.md)：解耦健康监控与分场所异常策略
- [ADR-0016](./0016-tiered-market-monitoring-and-watchlist-alerts.md)：多流复用、`1m` 本地合成高周期与三层市场监控漏斗
- [apps/market-hub/README.md](../../apps/market-hub/README.md)：VPS 选型、HTTP `451` 预检、部署与验收手册
