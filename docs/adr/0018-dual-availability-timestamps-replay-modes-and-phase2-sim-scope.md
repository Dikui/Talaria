---
status: accepted
---

# ADR-0018：双接收时间、双模式回测、研究/模拟盘聚焦与主干一致性收敛裁决

## 背景与决定

针对 `main`（`0.1.128`）双模型独立盲审确认的设计与实现偏离，基于 2026-12-28 拍板的 7 项产品/架构裁决，统一收口以下 8 项长期架构不变量，消除跨文档冲突与静默假设：

1. **Hub 双接收时间语义（`sourceTsAvailable` + `tsAvailable`）**：实时经 `Market Data Hub` 采集的记录同时保留 `sourceTsAvailable`（Hub 源端接收时刻）与 `tsAvailable`（本机首次落库可读时刻）；事后下载的历史冷库如实记录下载墙钟时间，不伪造收盘即达的历史可读时刻。
2. **双模式回测与盯盘回放（`availabilityMode: "event_clock" | "strict_pit"`）**：全成本回测与 `Agent Historical Replay` 显式声明 `availabilityMode`：
   - `"event_clock"`（默认）：按 K 线收盘时刻加可配置固定延迟 `eventClockDelayMs`（默认 `0` ms，非负整数，上限 `3_600_000`）推进，报告显式披露假设，且 Agent 与确定性基线严格同源；
   - `"strict_pit"`：严格校验双时间可见性（可配置首版到达宽限 `strictPitMaxFirstArrivalDelayMs`，默认 `60000` ms，正整数，上限 `3_600_000`），缺乏实时录制覆盖时直接报错 `STRICT_PIT_UNVERIFIABLE`，严禁静默输出“0 交易、已完成”。
3. **现阶段聚焦研究与模拟盘（`daemon` 默认锁死 `live`）**：`ExecutionEngine` 与 `apps/daemon` 默认 `allowLiveTrading: false`，启动强制禁入 `live` 模式（实盘全链路对账接入前不开放真实资金闭环）；底层核心、两阶段账本、幂等发件箱与 OKX 适配器中已识别的安全性缺陷仍须一并修复以备后续演进。
4. **活跃 `PositionRound` 标的自动升格归档（修订 ADR-0006 §4）**：开启活跃持仓回合的标的自动升格进 L2 `Archived Dataset`（升格原因 `"position_round"`）；普通单币 `Alert`、观察清单、`Dynamic Candidate Pool` 与 `Watchlist Alert` 保持停留在 `Viewing Cache`，并移除死枚举 `"alert_rule"`。
5. **前端派生特征与信号统一归属 `Deterministic Core`**：跨周期气候 HUD、现货/永续主动流主导权、`★A+` 共振聚合信号、`cvd-usd` 与费率基差等特征/信号一律在 `Deterministic Core` 使用 `decimal.js` 同源计算，桌面工作台仅负责投影渲染，确保 `Snapshot Chart Replay` 等只读回放同样具备完整投影。
6. **负偏移经典指标后台隔离（修订 ADR-0011）**：一目均衡表迟行线（`-25`）、居中 DPO 等带负偏移或居中的经典指标在看盘画布保留完整绘制；在后台桥接（预警、快照与回测）剔除固定负偏移输出序列，并钳制/禁用负 `offset` 与 `centered` 参数，确保后台未来追加不变性。
7. **零真实行情本地合成 + 保留 `SYNTHETIC:*` 噪声测试器**：彻底删除真实行情链路的本地 K 线合成（含 OKX `4h→8h`、币安 Vision `1d→3d/1w/1M` 与 Vela `lowerTimeframeTicks`）；`packages/research/src/synthetic-noise.ts`（`SYNTHETIC:*` 随机游走防过拟合测试器）作为正式软件组件保留入库，通过标的前缀硬校验与真实行情严格隔离。
8. **授权 `HUMAN` 跨源软停用 `AI` 图元/简报例外（修订 ADR-0009 §1）**：保留 `HUMAN` 软停用 `AI` 图表标记与市场简报的最高清理权，作为三来源隔离下唯一授权的跨源治理例外（若目标图元绑定活跃 `overlay_touch` 预警，须返回受影响预警提示）；同时封堵 `upsertOverlay` 中 `HUMAN` 伪造 `source: "AI"` 原地覆盖的漏洞。

## 考虑过的备选方案

- **在 `strict_pit` 缺覆盖时静默回退到收盘时刻推进**：掩盖历史冷库缺乏真实接收时间戳的事实，导致研究结论误导为严格无前视实测。
- **保留部分离线合成回退以填补周期空洞**：与“零本地 K 线合成”原生行情铁律冲突，且在切换周期时制造不可复核的跳变 K 线。
- **将 `SYNTHETIC:*` 噪声测试器一并删除**：削弱策略防过拟合验证能力，改为通过 `SYNTHETIC:` 前缀硬隔离保留正式组件更稳妥。
- **直接放开 `live` 交易开关**：在真实交易所实盘密钥保管与全链路对账闭环上线前风险过大，默认锁死更安全。

## 后果

- **正面**：彻底消除文档、门禁与实现之间的 7 组核心语义冲突；研究回测明确披露时间假设且不再静默假完成；前端零越界浮点计算；实盘入口默认闭锁且底层账本与执行引擎保持稳健。
- **约束与成本**：历史回测与 `AgentReplay` 需显式透传并记录 `availabilityMode`；经典指标前后端桥接需维护负偏移与 `centered` 过滤清单；`upsertOverlay` 与跨源软停用需在权限网关维持精确判别逻辑与回归测试。

## 关联文档

- [AGENTS.md](../../AGENTS.md)：偏好与设计取向约束
- [GLOSSARY.md](../../GLOSSARY.md)：`Available Time`、`Archived Dataset`、`Chart Overlay`、`Backtest Job`、`Agent Historical Replay`
- [ADR-0006](./0006-venue-data-capability-and-tiered-viewing-storage.md)：修订 §4 归档升格边界
- [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md)：补充 `HUMAN` 跨源软停用 `AI` 例外
- [ADR-0011](./0011-unified-classic-indicators-tiered-precision-and-alerts.md)：补充负偏移经典指标后台隔离与规格数量口径
- [ADR-0012](./0012-phase2-execution-risk-ledger-and-backtest.md)：补充 `allowLiveTrading: false` 实盘锁死与双模式回测
- [ADR-0013](./0013-retire-internal-microstructure-recording.md)：退场 `orderbook_enhanced` 与插件数量演进
