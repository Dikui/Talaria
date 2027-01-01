# Talaria Cloud Market Data Hub 部署与验收手册

单进程、无 DuckDB 原生依赖的近源行情采集与 48 小时顺序缓冲服务（`apps/market-hub`），用于运行在紧邻 Binance / OKX 撮合机房的独享静态 IPv4 VPS 上，通过单条认证 WSS 连接（`/ws/stream`）向本机 Mac Talaria 分发行情。

## 1. VPS 选型（东京 / 新加坡独享 IPv4）

- 推荐区域为 AWS Lightsail 东京（`ap-northeast-1`）或新加坡（`ap-southeast-1`）。使用下方 systemd 配置时建议至少 1 GiB 内存，给操作系统和监控服务留出余量。
- **严禁选择 IPv6-only 套餐**：`fapi.binance.com` 无 AAAA 记录，纯 IPv6 出口无法连接 Binance 合约 API。
- 先按小时开机完成下面的 HTTP `451` 预检，**确认通过后再绑定静态 IPv4**。

## 2. 强制预检：排除 HTTP 451 地理封锁

在 VPS 上执行：

```bash
curl -4 -i https://fapi.binance.com/fapi/v1/ping
```

必须同时满足：
- 状态行返回 `HTTP/2 200`（或 `HTTP/1.1 200 OK`）
- 响应体为 `{}`

若返回 `451 Unavailable For Legal Reasons` 或 `403`，立即销毁该实例并换用其他可用区/节点重新测试，切勿在该出口上启动 Hub。

## 3. 生成鉴权 Token 与配置

```bash
sudo mkdir -p /etc/talaria-hub /var/lib/talaria-hub
sudo cp apps/market-hub/deploy/config.example.json /etc/talaria-hub/config.json
TOKEN=$(openssl rand -hex 32)
printf 'TALARIA_HUB_TOKEN=%s\n' "$TOKEN" | sudo tee /etc/talaria-hub/hub.env >/dev/null
sudo chmod 600 /etc/talaria-hub/hub.env
```

`config.example.json` 默认监听 `127.0.0.1:8787`（推荐仅经由 Tailscale 或 Caddy 反代暴露），保留窗口 `48` 小时，主动 Ping/Pong 为 `10s` 探测 / Ping 发出后 `8s` 等待超时切断（合计 `18s < 20s`），已配置 `BINANCE:BTC-USDT-PERP`、`OKX:BTC-USDT-PERP`（预留 `bybit` 扩展槽位）。

## 4. 部署方式

### 方式 A：systemd（推荐裸机 VPS）

前提：Node.js `>=24`（内置 `node:sqlite` WAL）。

```bash
# 在构建机或 VPS 安装依赖并构建（包含根级 typescript/@types/node，并跳过 @duckdb/node-bindings 原生编译）
pnpm install --frozen-lockfile --ignore-scripts --filter . --filter @talaria/market-hub...
pnpm --filter @talaria/market-hub... build

sudo useradd --system --no-create-home --shell /usr/sbin/nologin talaria || true
sudo chown -R talaria:talaria /var/lib/talaria-hub /etc/talaria-hub
sudo cp apps/market-hub/deploy/talaria-market-hub.service /etc/systemd/system/
sudo cp apps/market-hub/deploy/talaria-market-hub-memory.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now talaria-market-hub
sudo systemctl enable --now talaria-market-hub-memory
sudo systemctl status talaria-market-hub
```

#### 内存上限与告警

Hub 的内存上限为 448 MiB。已有实例可能通过 systemd 覆盖模板。用以下命令在线调整并持久化上限，无需重启 Hub。

```bash
sudo systemctl set-property talaria-market-hub.service MemoryMax=448M
systemctl show talaria-market-hub.service -p MemoryMax -p EffectiveMemoryMax -p MemoryCurrent
```

独立监控服务每 15 秒读取一次 Linux cgroup v2 和 `/proc`，适用于默认的 `system.slice/talaria-market-hub.service` 单进程部署。采样需要内核提供 `memory.peak` 和 PSI 压力指标。Hub 主线程阻塞时，监控服务仍可采样。

每条记录包含 Hub 进程 RSS、服务占用及峰值、匿名内存、文件缓存、内核和套接字内存、主机可用内存、内存与 I/O 等待比例及 OOM 计数。`nonCacheMiB` 从服务总占用中扣除文件缓存，保留共享内存。该估算值用于告警，内核仍按服务总占用执行上限。

| 日志级别 | 条件 |
|---|---|
| `warning` | `nonCacheMiB` 达到上限的 80%，或过去 10 秒的内存等待比例达到 10% |
| `critical` | `nonCacheMiB` 达到上限的 90%，或检测到新增 OOM 杀进程事件 |
| `unavailable` | 无法采样，按 warning 优先级记录，下次自动重试 |

告警写入 VPS 的 systemd 日志。若 Hub 在两次采样之间被杀并重建 cgroup，计数可能已重置。排查时同时查看 Hub 服务日志。

```bash
sudo journalctl -u talaria-market-hub-memory -n 10 -o cat
sudo journalctl -u talaria-market-hub-memory -p warning --since '24 hours ago'
sudo journalctl -u talaria-market-hub --since '24 hours ago' -g 'oom|OOM|kill'
```

### 方式 B：Docker

使用 `apps/market-hub/deploy/Dockerfile`（构建阶段带 `--ignore-scripts`，完全不编译 DuckDB；运行时以非 root `node` 用户运行，并配置带 Bearer Token 的 `HEALTHCHECK`）：

```bash
docker build -f apps/market-hub/deploy/Dockerfile -t talaria-market-hub .
docker run -d --name talaria-market-hub \
  --restart unless-stopped \
  --env-file /etc/talaria-hub/hub.env \
  -v /etc/talaria-hub/config.json:/etc/talaria-hub/config.json:ro \
  -v /var/lib/talaria-hub:/var/lib/talaria-hub \
  -p 127.0.0.1:8787:8787 \
  talaria-market-hub
```

> 说明：请在目标 Linux 宿主机（沙箱外）实际执行一次 `docker build`，核验 filtered `--frozen-lockfile` 安装与容器内 `HEALTHCHECK` 通过。

## 5. 加密传输

### 选项 A：Tailscale 私网（推荐，免证书）

1. 在 VPS 与本机 Mac 安装并登录同一 Tailnet，保持 Hub 仅监听 `127.0.0.1:8787` 或 VPS Tailscale IP。
2. 通过 `tailscale serve --bg 8787`（或直接绑定 Tailscale IP + ACL 放行 `8787/tcp`）提供仅 Tailnet 可达的加密通道。
3. 所有请求仍必须携带 `Authorization: Bearer <token>`（缺失或错误均返回 `401`，查询参数 `?token=` 不会绕过鉴权）。

### 选项 B：Caddy 自动 HTTPS（`wss://` 反代）

```caddyfile
hub.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Caddy 自动签发 TLS 证书并原生透传 HTTP/1.1 WebSocket `Upgrade` 与 `Authorization` 请求头；保持公网防火墙仅放行 `80/443`。

### 选项 C：Mac 经日本 IEPL 的单路 SSH 转发

本机由 launchd 直接管理一条 OpenSSH 连接。SSH 通过 Clash 的专用 HTTP CONNECT 入口 `127.0.0.1:17987` 访问日本 VPS。日本 IEPL 节点的选择和切换由 Clash 的 `Talaria-Market-Fallback` 组负责。该入口不可用时 SSH 会重试同一入口，无通用代理或裸直连回退。

1. 确认专用入口指向日本 IEPL 组，核验并保存 VPS 主机密钥，确认身份文件可免交互登录。模板忽略个人 SSH 配置，请使用实际主机名或 IP。
2. 将 [LaunchAgent 模板](deploy/com.talaria.market-hub-tunnel.plist) 复制到本机私有目录。在副本中将 `-i` 后的 `/absolute/path/to/identity` 替换为密钥绝对路径，将 `-l` 后的 `user` 替换为 SSH 用户名，将 `hub.example.com` 替换为 VPS 主机名或 IP。保留 `StrictHostKeyChecking=yes`。Hub Token 只放在下节的本机配置中。
3. 首次验证可将副本的本地端口改成空闲端口，例如 `127.0.0.1:18787:127.0.0.1:8787`，同时给副本使用独立的 Label。验证后卸载临时任务。更新正式任务时，先在 LaunchAgents 目录外备份原配置，用 `launchctl bootout` 卸载原任务，再安装使用正式端口和原 Label 的配置。
4. 正式配置放在 `~/Library/LaunchAgents/com.talaria.market-hub-tunnel.plist`，限制为用户读写后加载。

```bash
agent="$HOME/Library/LaunchAgents/com.talaria.market-hub-tunnel.plist"
chmod 600 "$agent"
plutil -lint "$agent" && launchctl bootstrap "gui/$(id -u)" "$agent"
```

将下节的 `url` 设为 `http://127.0.0.1:8787`。确认本机仅监听回环地址，带凭证访问 `/api/v1/health` 返回 200、`headSeq` 递增且能收到实时行情。SSH 通过 ServerAlive 检测断连，退出后由 launchd 重启。重连期间本地端口可能暂时不可用，行情客户端会重试并通过 `resume` 追平可回放事件。回滚时卸载新任务，恢复备份再加载。

## 6. 本机 Mac 接入与交易所代理退场

在 `~/.talaria/v2-data/market-data-hub.json`（仅本地）写入：

```json
{
  "url": "https://hub.example.com",
  "token": "<与 /etc/talaria-hub/hub.env 一致的 TALARIA_HUB_TOKEN>"
}
```

或使用环境变量（优先级高于配置文件，必须成对设置）：

```bash
export TALARIA_HUB_URL="https://hub.example.com"
export TALARIA_HUB_TOKEN="<token>"
```

- 启用 Hub 后，`apps/daemon` 在 live 模式下自动使用 `RemoteHubMarketFeed`（不再读取 `market-data-proxy.json`，本机零直连交易所请求）。
- 若需清理旧代理配置，移除 `~/.talaria/v2-data/market-data-proxy.json`（仅本地）中的 Binance 分流规则或整个文件。
- 未配置 Hub 时，daemon 自动回退为直连 `MultiVenueMarketFeed`。

### 断线恢复和采集范围

- 最后一个客户端意外断线后，Hub 继续采集该客户端订阅的动态 K 线和衍生品频道 15 分钟。重新订阅会取消释放计时。主动退订或以状态码 `1000` 正常关闭时立即释放。常驻配置的频道持续采集，ticker 无需回放。
- 48 小时是已采集事件的默认保留期。频道停采过或 Hub 重启后，即使全局序号仍可回放，`replay_start.backfillChannels` 也会列出可能缺数据的频道。新客户端可兼容未携带该字段的旧 Hub，按频道识别缺口需要两端都升级。
- K 线补拉复用本机数据层已有的补洞队列，包含最后一根收盘线以接收修订。实时帧在首次补拉时暂存，失败后的新帧不能提前触发下一次请求。独立使用 `RemoteHubMarketFeed` 时，未完成的补拉会按标的上报 `HUB_BACKFILL_FAILED`，保留缺口起点，在下次恢复连接时重试。
- 同一标的、同一上游来源的衍生品字段共用采集任务，只转发订阅或常驻配置中的字段。`activeStreams` 统计上游采集任务数。OKX 的指数价独立采集。

### 行情与健康状态

`tickers:<venue>` 以标的为单位推送完整快照。每次新订阅或恢复后，首批按上游原批次发送。后续省略与上一批逐字段相同的行，时间戳变化和同时间戳的修正均会发送。客户端按 `instrumentId` 合并，缺席的标的继续保留原值，整场所快照由 `GET /api/v1/tickers?venue=...` 提供。支持 `permessage-deflate` 的连接会压缩较大的 ticker 帧，K 线、衍生品和控制帧直接发送。

Hub 自身返回 `429 HUB_RATE_LIMITED` 时，同一客户端的 HTTP 接口统一按 `Retry-After` 退避，期间跳过额外的健康查询，WSS 继续收行情。交易所返回的限流或访问异常按场所隔离，并发请求共用一次进行中的健康查询。

健康帧跟随异常的开启、升级和恢复推送。防抖窗口或恢复窗口到期后，即使没有新行情，已连接的客户端也能收到状态变化。仅行情时间或同一错误的发生时间变化时，不重复广播。可通过 `GET /api/v1/health` 查询最新时间。

OKX 指数价使用公共 `index-tickers` 频道，按指数标识订阅，多个标的共享连接。交易所明确拒绝的指数列入该场所的 `unsupportedChannels`，不计入活跃流或网络异常。取消全部订阅后重新订阅可再次检查支持情况。由于指数不变时可能每分钟才推送一次，单标的静默阈值为 75 秒，连接存活由独立心跳检查。

## 7. 本机冷库 Parquet 碎片压缩检查

历史实测（仅本地）曾发现本机 `cold_partitions` 堆积约 `14,928` 个小文件分片，会拖慢冷周期切换与 DuckDB 元数据扫描。升级后建议定期核查：

```bash
sqlite3 ~/.talaria/v2-data/data_manifest.sqlite \
  "SELECT COUNT(*) AS active_cold_partitions FROM cold_partitions;"
```

守护进程启动 3 秒后会自动执行分批压缩（`compactColdPartitions({ minPartitions: 8, maxBuckets: 25 })`）。若分片数持续偏高，确认 daemon 在 live 模式下保持运行直至日志中压缩收敛，或手动调用 `dataFoundation.compactColdPartitions(...)` 检查。

## 8. 沙箱外实网冒烟与 24h 浸泡验收清单

### 量化达标线

- [ ] **盘中未收盘跳动延迟 `<200ms`**：对比交易所原生 K 线推送时间与本机 `market.tick` 刷新时刻。
- [ ] **合盖 10 分钟唤醒追平 `<2s`**：本机断网/合盖 10 分钟后恢复网络，观测 `resume(hubBootId, lastSeq)` 回放追平耗时 `<2s`，且无冗余 `/api/v1/bars` REST 补洞风暴。
- [ ] **24 小时浸泡 `0` 次本机 HTTP `451` / `418`**：核查本机 `~/.talaria/v2-data/health.sqlite`（仅本地）无本机 `EXCHANGE_GEO_BLOCKED` / `RATE_LIMIT_IP_BANNED`。
- [ ] **Hub 常驻内存 `<150 MB`**：`ps -o rss= -p <hub_pid>`（或 `docker stats`）稳定低于 `150 MB`。

### 鉴权、心跳与边界核验

- [ ] `GET /api/v1/health` 不带 Token 或错 Token（含 `?token=...`）返回 `401`；携带 `Authorization: Bearer <token>` 返回 `200` 且含 `hubBootId`、`minSeq`、`headSeq` 与分场所状态。
- [ ] Binance 共享复用连接（`kline_*` + `markPrice@1s`）保持单连接每 `10s` 发送 RFC 6455 Ping，静默丢包时 `<20s` 触发重连。
- [ ] OKX `ccxt.pro.okx` `keepAlive: 5000, maxPingPongMisses: 2` 持续收发文本 `ping`/`pong`，静默丢包时 `15–20s` 重连且无限频告警。
- [ ] 模拟单场所异常（如仅阻断 OKX）：本机 `System Health Monitor` 仅上报 `HUB_VENUE_DEGRADED`（`venue: "okx"`），不误报 `HUB_CONNECTION_LOST`，Binance 正常更新。
- [ ] 模拟实网 `451` / REST 超时期间，实时流盘中未收盘柱更新不被阻塞。
- [ ] 已知非阻塞运维备注：`runChunkedReplay` 已内置回放中途淘汰保护（若 `evictedThroughSeq >= cursor` 则中止回放并下发 `resume_reset` `seq_evicted`）；因 `prune()` 假定 `ts_available` 与 `seq` 整体单调，如启用 `24h+` 超大回放或异常回拨时钟，应关注 `resume_reset` 统计。
- [ ] 验证 Linux 容器内 `apps/market-hub/deploy/Dockerfile` 构建与 `HEALTHCHECK` 通过。
