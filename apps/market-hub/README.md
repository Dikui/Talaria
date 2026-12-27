# Talaria Cloud Market Data Hub 部署与验收手册

单进程、无 DuckDB 原生依赖的近源行情采集与 48 小时顺序缓冲服务（`apps/market-hub`），用于运行在紧邻 Binance / OKX 撮合机房的独享静态 IPv4 VPS 上，通过单条认证 WSS 连接（`/ws/stream`）向本机 Mac Talaria 分发行情。

## 1. VPS 选型（东京 / 新加坡独享 IPv4）

- 推荐区域：AWS Lightsail 东京（`ap-northeast-1`）或新加坡（`ap-southeast-1`），`$5–$12/月` 基础实例（1 vCPU / 512 MB–1 GB RAM 足以维持 `<150 MB` 常驻内存）。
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
sudo systemctl daemon-reload
sudo systemctl enable --now talaria-market-hub
sudo systemctl status talaria-market-hub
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

### 选项 C：Mac 本机双路 SSH 转发

适用于已有两个本机 HTTP CONNECT 入口，且已确认它们经不同出口到达同一台 VPS 的场景。先核对并保存 VPS 的 SSH 主机密钥，确认指定身份文件可免交互登录。脚本用系统 `ssh` 和 `nc`，跳过个人 SSH 配置并强制校验主机密钥。需要可直接运行 TypeScript 且支持 `import.meta.main` 的 Node（本机验证使用 26.10）。

```bash
node apps/market-hub/deploy/ssh-tunnel.ts 8787 "$PRIMARY_PROXY_PORT" "$BACKUP_PROXY_PORT" \
  -i "$SSH_IDENTITY_FILE" "$SSH_USER@$SSH_HOST"
```

- 将下节的 `url` 设为 `http://127.0.0.1:8787`，保留原有 Token。转发器仅监听回环地址，经私有 Unix 套接字连接两条 SSH 隧道，远端目标固定为 `127.0.0.1:8787`。
- 两路并行建立。冷启动时优先等待首选出口的首次连接，最多 5 秒。空闲时用不携带凭证的健康请求检查转发，预期收到 Hub 的 `401` 鉴权挑战。该探测仅验证可达性，验收仍需携带凭证检查 `200` 和递增的 `headSeq`。
- SSH 退出或连续两次探测失败时，关闭受影响的连接。下一次连接可用另一条已就绪的隧道，行情客户端通过 `resume` 补回可回放的事件。恢复首选线路时保留现有连接。两路都不可用时，新连接最多等待 6 秒。两个出口仍可能共用本机网络和代理进程。
- 由 launchd 管理时，将该单文件复制为用户私有的 `.mts` 文件，备份原任务后用绝对路径更新同一任务的 `ProgramArguments`。先用空闲端口验证，再切换正式端口。回滚时还原原任务配置并重新加载该任务。

## 6. 本机 Mac 接入与代理退场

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

`tickers:<venue>` 以标的为单位推送完整快照。每次新订阅或恢复后，首批按上游原批次发送。后续省略与上一批逐字段相同的行，时间戳变化和同时间戳的修正均会发送。客户端按 `instrumentId` 合并，缺席的标的继续保留原值，整场所快照由 `GET /api/v1/tickers?venue=...` 提供。支持 `permessage-deflate` 的连接会压缩较大的 ticker 帧，K 线、衍生品和控制帧直接发送。

健康帧跟随异常的开启、升级和恢复推送。防抖窗口或恢复窗口到期后，即使没有新行情，已连接的客户端也能收到状态变化。仅行情时间或同一错误的发生时间变化时，不重复广播。可通过 `GET /api/v1/health` 查询最新时间。

OKX 指数价使用公共 `index-tickers` 频道，按指数标识订阅，多个标的共享连接。最后一个使用者离开且没有常驻采集配置时，Hub 退订对应标的。交易所明确拒绝的指数列入该场所的 `unsupportedChannels`，不计入活跃流或网络异常。取消全部订阅后重新订阅可再次检查支持情况。由于指数不变时可能每分钟才推送一次，单标的静默阈值为 75 秒，连接存活由独立心跳检查。

## 7. 本机冷库 Parquet 碎片压缩检查

历史实测（仅本地）曾发现本机 `cold_partitions` 堆积约 `14,928` 个小文件分片，会拖慢冷周期切换与 DuckDB 元数据扫描。升级后建议定期核查：

```bash
sqlite3 ~/.talaria/v2-data/data_manifest.sqlite \
  "SELECT COUNT(*) AS active_cold_partitions FROM cold_partitions;"
```

守护进程启动 3 秒后会自动执行分批压缩（`compactColdPartitions({ minPartitions: 8, maxBuckets: 25 })`）。若分片数持续偏高，确认 daemon 在 live 模式下保持运行直至日志中压缩收敛，或手动调用 `dataFoundation.compactColdPartitions(...)` 检查。

## 8. 沙箱外实网冒烟与 24h 浸泡验收清单

### 量化达标线

- [ ] **盘中未收盘跳动延迟 `<200ms`**：对比交易所成交/盘口头档时间与本机 `market.tick` 刷新时刻。
- [ ] **合盖 10 分钟唤醒追平 `<2s`**：本机断网/合盖 10 分钟后恢复网络，观测 `resume(hubBootId, lastSeq)` 回放追平耗时 `<2s`，且无冗余 `/api/v1/bars` REST 补洞风暴。
- [ ] **24 小时浸泡 `0` 次本机 HTTP `451` / `418`**：核查本机 `~/.talaria/v2-data/health.sqlite`（仅本地）无本机 `EXCHANGE_GEO_BLOCKED` / `RATE_LIMIT_IP_BANNED`。
- [ ] **Hub 常驻内存 `<150 MB`**：`ps -o rss= -p <hub_pid>`（或 `docker stats`）稳定低于 `150 MB`。

### 鉴权、心跳与边界核验

- [ ] `GET /api/v1/health` 不带 Token 或错 Token（含 `?token=...`）返回 `401`；携带 `Authorization: Bearer <token>` 返回 `200` 且含 `hubBootId`、`minSeq`、`headSeq` 与分场所状态。
- [ ] Binance 共享复用连接（`kline_*` + `markPrice@1s` + `@aggTrade`）保持单连接每 `10s` 发送 RFC 6455 Ping，静默丢包时 `<20s` 触发重连。
- [ ] OKX `ccxt.pro.okx` `keepAlive: 5000, maxPingPongMisses: 2` 持续收发文本 `ping`/`pong`，静默丢包时 `15–20s` 重连且无限频告警。
- [ ] 模拟单场所异常（如仅阻断 OKX）：本机 `System Health Monitor` 仅上报 `HUB_VENUE_DEGRADED`（`venue: "okx"`），不误报 `HUB_CONNECTION_LOST`，Binance 正常更新。
- [ ] 模拟实网 `451` / REST 超时期间，实时流盘中未收盘柱更新不被阻塞。
- [ ] 已知非阻塞运维备注：`runChunkedReplay` 已内置回放中途淘汰保护（若 `evictedThroughSeq >= cursor` 则中止回放并下发 `resume_reset` `seq_evicted`）；因 `prune()` 假定 `ts_available` 与 `seq` 整体单调，如启用 `24h+` 超大回放或异常回拨时钟，应关注 `resume_reset` 统计。
- [ ] 验证 Linux 容器内 `apps/market-hub/deploy/Dockerfile` 构建与 `HEALTHCHECK` 通过。
