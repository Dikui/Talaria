---
name: adaptive-level-commander
description: >-
  加密永续合约「多周期关键位 + 状态自适应总控（AI Commander）」核心技能。当用户希望根据不同时期的 K 线物理特征（单边顺风、宽幅箱体、压缩蓄力、铁丝网锯齿与突破延续率 BFTR），在 1D / 4H / 1H 多周期之间动态切换适用策略、控制仓位、结合“关键位反应入场 → 固定止损 → 下一级关键位反馈与分步出场”完成 AI 实时跟盘与闭环预警时使用；若仅做单一静态 PA 读盘或纯 Nison 蜡烛图细节拆解，也可（可选协作）配合 price-action-pa 或 beyond-candlesticks 联合调用。
---

# 多周期状态自适应总控 · Talaria AI 实时指挥体系

本技能把 **“不预判未来方向，聚焦各周期关键位与结构 → 观察 K 线到达位置后的真实反应决定入场 → 挂稳初始止损 → 依下一关键位反馈分步出场”** 的交易核心，升级为能够**实时感知行情气候变化（`indicator.market-regime`）并自主切换工具权重**的 AI 协同作业流程。

---

## 0. 回放沙箱早退分支、数据边界、Phase 2 权限红线与防过拟合铁律

> **匿名回放沙箱优先退出（必看）**：若当前 MCP 会话连接在匿名防作弊沙箱（`/mcp?replaySessionId=<id>` 或请求头 `x-talaria-replay-session`，工具列表**仅暴露 `get_agent_replay_session`、`submit_agent_replay_decision`、`cancel_agent_replay_session` 3 个工具**），请**立即跳至第 6 节并彻底退出下列通用主会话流程**。沙箱内严禁尝试调用 `get_system_health`、`get_aggregated_context`、`record_analysis_conclusion`、`publish_briefing`、`submit_backtest_job` 或任何账户/行情工具。

1. **按运行模式与唤醒状态分流读取上下文（禁止无条件必传 `pluginIds`）**：
   - **未知标的唤醒**：先调用 `get_active_wakeup_focus({ markRead: true })` 获取 `wakeupId`、`instrumentId`、`timeframe` 与 `snapshotId`，**再**调用 `get_system_health({ status: "active", instrumentId })` 核验全局 `summary.status` 与目标标的 `instrumentHealth`；已知标的则先调用 `get_system_health({ status: "active", instrumentId })`。
   - **普通分析 / 实盘（`LIVE`）**：未配置插件默认关闭。按默认参数补算 `indicator.market-regime` 时传 `pluginIds: ["indicator.market-regime"]`；若需指定非默认参数（如 `structure.bos-choch` 的 `confirmBars: 5`、`structure.trading-range` 的 `tolerancePct: "1.2"`、`indicator.kagi-state` 的 `reversalMode: "percent", reversalPct: "3"`、`indicator.renko-state` 的 `brickMode: "atr", atrLength: 14, atrMult: "2.0"` 等），必须传完整 `pluginInstances`（`[{ pluginId, instanceId?, params }]`）；两者同传时 `pluginInstances` 优先。`query_market_data` 仅返回 K 线与衍生品，不算插件计算。返回后须核对 `plugins.instances` / `plugins.seriesByPlugin` / `plugins.seriesByInstance` / `plugins.signals` / `plugins.warnings`，缺失或异常须如实报告不可用。
   - **历史快照复现 / 严格回测（`BACKTEST`）**：复现已有冻结快照（如唤醒携带 `snapshotId`）时**先不传 `pluginIds` / `pluginInstances`**，核对返回 `plugins.source === "SNAPSHOT_REPLAY"` 与 `plugins.parameterSource`（`SNAPSHOT_CONTEXT` vs `CURRENT_CONFIG_FALLBACK`）；若后续另行传参补算（触发 `CORE_COMPUTE`），必须单列说明为二次补算，不可声称复现了原快照参数。
   - **覆盖度与周期参数口径**：所有工具调用中的 `timeframe` 参数必须使用**小写**（`"1d"` / `"4h"` / `"1h"` / `"15m"` / `"1m"`）；同步核验响应中的 `dataHealthNotice` 与 `coverage`（`coverage.localCoverage.gapWindows` 与 `coverage.missingRanges`，必要时结合 `list_local_datasets`）。普通 `get_aggregated_context` 不自动冻结快照，落图或发简报前需先调 `freeze_or_get_snapshot({ instrumentId, timeframe, cutoffTs })` 获取 `snapshotId`（无快照改用 `record_analysis_conclusion`）。
   - **仅在 `LIVE` 拟单前核查账户**：调用 `list_execution_sub_accounts`、`get_execution_account_summary({ subAccountId })`、`list_execution_rounds({ subAccountId, activeOnly: true })` 与 `list_trade_journal({ subAccountId, limit: 20 })`，核查子账户 `mode` 与 `agentAutonomyMode`（`DRAFT_ONLY` vs `PAPER_AUTONOMOUS`）、余额、活跃 `PositionRound` 方向、综合杠杆及 `consecutiveLosses` / 近期合规漏损。
2. **严格遵守 `LIVE` vs `BACKTEST` 无未来数据约束**：
   - 无 `wakeupId` 且省略 `analysisMode` 时网关默认按 `LIVE` 执行（**即使传入了历史 `cutoffTs`**）。跨周期对齐（`get_aggregated_context` / `query_market_data`）必须始终显式携带 `analysisMode: "BACKTEST"` 与原 `cutoffTs`（或沿用受限 `BACKTEST` `wakeupId`）；
   - 在 `BACKTEST` 模式下，严格遵守 `tsAvailable <= cutoffTs`，传 `includeOverlaysAndAlerts: false`，严禁补调无时间截断参数的 `get_active_overlays_and_alerts` 或当前账户状态（`get_execution_account_summary`、`list_execution_rounds`）作为历史证据；只认已闭合 K 线（`isClosed: true`），严禁偷看未来走势或快照。
3. **三来源隔离与 ADR-0012 Phase 2 权限红线（`Output Source = "AI"`）**：
   - `HUMAN`（人工手绘）与 `SCRIPT`（脚本预警）严格只读，绝不删改；
   - **默认 `DRAFT_ONLY` 与全部 `live` 实盘账户**：AI（`EXTERNAL_AGENT`）允许读取账户与交易日志、调用 `preview_position_sizing` 校验风控仓位、并通过 `submit_trade_plan_draft` 提交绑定 `snapshotId` 与 `evidenceRefs` 的可执行 `trade_plan` 草稿（或写入 `source: "AI"` 图元/预警/简报）；**严禁**直接下单成交、自批草稿、直接平仓/改止损、修改交易模式或解除 `Latching Stop`；
   - **显式开启的模拟盘全接管子账户（`mode === "paper" && agentAutonomyMode === "PAPER_AUTONOMOUS"`）**：仅在该隔离模拟子账户上，AI 可在 `preview_position_sizing` 后通过 `execute_paper_trade_plan` 经同源 `DRAFT_STALE` 校验与七步风控（含每小时/每日开仓上限与可选标的允许列表）自动执行模拟开平/加仓，并通过 `intervene_paper_position` 执行**单调不增风险**的在途保护调整（仅限 `TIGHTEN_STOP` / `MOVE_TO_BREAKEVEN` / `CANCEL_ENTRY` / `REDUCE_RATIO` / `CLOSE_ALL`，严禁 `WIDEN_STOP`）；**系统模式切换、`releaseLatchingStop` 与 `live` 账户仍然 100% 禁止 AI 越界**；
   - **响应执行生命周期反向唤醒**：当收到 `[EXECUTION_ROUND_FILLED]`、`[EXECUTION_ROUND_REDUCED]`、`[EXECUTION_ROUND_CLOSED]`、`[EXECUTION_ROUND_LIQUIDATED]`、`[EXECUTION_ROUND_CANCELLED]` 或 `[SYSTEM_MODE_REDUCING]` / `[SYSTEM_MODE_LATCHED_STOP]` 唤醒时，优先读取持仓与账本状态、更新下一组位置/气候预警、总结复盘简报后再结束唤醒；
   - **全场景结论强制留存与非空唤醒闭环**：每次分析调用结束后（包括单标的、跨标的对比、全市场扫描、账户/风控复盘、观望停手或无 `snapshotId` 场景），**必须**通过 `publish_briefing`（单标的且具备快照时）或通用追加归档工具 `record_analysis_conclusion`（支持多标的/全市场/观望/无快照场景）持久化最终分析结论（严禁尝试记录内部思考过程）；若本次由 `WakeupEvent` 唤醒，完成时必须调用 `update_wakeup_status({ wakeupId, status: "COMPLETED", resultSummary, conclusionId? })` 并提供非空 `resultSummary` 或有效 `conclusionId`（空完成会被网关 `400` 拦截，除非显式传 `closeWithoutConclusion: true`；事后或并发补交 `resultSummary`/`conclusionId` 仍会追加更新而不被吞掉）。
4. **反过拟合两大铁律（实证得出）**：
   - **铁律 A · 严禁“近期赚钱策略轮动”（滚动 PnL 追涨）**：市场状态切换速度快于近 90 天收益统计；盲测显示“哪套最近赚就重仓哪套”会在震荡转折期反复挨打（2025 年单年回撤超 14%、收益被大幅打穿）。**AI 切换依据永远只认当期盘面物理特征与突破延续率，绝不看最近哪套赚钱去追仓。**
   - **铁律 B · 严禁离散状态阈值滞后一刀切拒单**：大行情往往从低效率的宽幅箱体（`0`）或波动率压缩（`-1`）边界突破起步；若等到趋势信号确认满 3 根才允许突破单入场，反而会踏空最优起点。**气候状态用于调整武器权重与减仓阈值，不粗暴封杀边界刚突破的起爆点。**

### 入场前账本与七步风控卫生检查（Phase 2 必查）

在构思或提交 `submit_trade_plan_draft` / `execute_paper_trade_plan` 前，先核对账户与系统健康是否满足核心风控红线：
1. **单向持仓（One-Way）与禁浮亏加仓**：同一 `(subAccountId, instrumentId)` 至多持有一个方向活跃 `PositionRound`；仅当活跃回合处于浮盈或止损已移过入场均价锁零亏损时允许正金字塔递减加仓（`isAddOn: true`，名义数量严格小于前次），**严禁浮亏摊平**。
2. **综合杠杆默认上限 `≤ 3.0x`（须与账户限额取严）与连亏降档核验**：检查 `get_execution_account_summary` 返回的 `compositeLeverage`、可用保证金、子账户配置 `config.maxCompositeLeverage`（默认 `"3"`，属可配置默认上限，须与账户实际限额取严）及 `consecutiveLosses`；若高波动或已触发 `REDUCING`，主动收缩 `rUnitPct`（例如降至 `0.25%–0.5%`）或退回观望。
   - **区分两种杠杆**：`≤ 3.0x` 约束的是**综合杠杆**（全部持仓名义价值 ÷ 账户权益），决定账户真实风险；**下单杠杆**只决定逐仓锁定多少保证金。允许高下单杠杆以提高资金利用率，前提是综合杠杆与单笔 `1R` 不变。
   - **下单杠杆默认不填（自动）**：`preview_position_sizing` / 交易计划省略 `leverage` 时，系统按止损距离推出“强平价仍在止损外并留足 `liqSafetyBufferPct` 缓冲”的最高整数杠杆（返回 `appliedLeverage` 与 `leverageMode: "auto"`），并受子账户、标的与交易所分档上限约束。例如止损 1% 约 34x、2% 约 25x。逐仓下保证金即该笔最大亏损上限（自动杠杆下约 `1.5–2.5R`），可兜住跳空穿止损。
   - **何时手动压低下单杠杆**：计划持有超过约 1 天（资金费会持续侵蚀逐仓保证金、强平价逐步靠近）、或事件窗口（CPI / FOMC / 美股开盘）跳空风险高时，显式传入更低的 `leverage`。**严禁先定杠杆再倒推止损**：止损只由结构位置决定。
3. **系统与标的健康/数据完整性硬门禁（`degraded` / 缺口期严禁新开仓）**：拟单或自主开仓前必须核验 `get_system_health({ status: "active", instrumentId })` 以及 `get_aggregated_context` / `query_market_data` 返回的 `dataHealthNotice` 与 `coverage`（含 `list_local_datasets`）。**一旦全局或目标标的健康处于 `degraded` 或 `unhealthy`（含 `pauseAlerts === true` 或 `degradedNotice` / `dataHealthNotice` 非空），或目标标的当前关键周期（`1m` / `15m` / `1h` / `4h` / `1d` 及当前焦点周期）存在未修复内部缺口/实盘未同步尾部缺口时，一律禁止新开仓或加仓**（网关对 `preview_position_sizing`、`submit_trade_plan_draft` 与 `execute_paper_trade_plan` 均实施硬拦截并写入 `DENY` 审计）。降级/缺口期间**仅允许**：
   - 保持观望并输出分析简报（`publish_briefing`）、图元标绘（`upsert_chart_overlay`）与预警（`upsert_alert`）；
   - 调用 `enqueue_download_job` 触发增量数据补齐；
   - 对既有持仓执行只减风险干预（`PAPER_AUTONOMOUS` 下 `intervene_paper_position`：`TIGHTEN_STOP` / `MOVE_TO_BREAKEVEN` / `CANCEL_ENTRY` / `REDUCE_RATIO` / `CLOSE_ALL`，或极端情况下调用 `trigger_latching_stop`）。
   - **必须等待系统与标的健康恢复为 `healthy` 且所有关键周期缺口补齐后，方可重新拟单或恢复开仓。**

---

## 1. 第一步：多周期市场气候与突破延续率体检（`indicator.market-regime`）

先读取 `1D`、`4H`、`1H` 三个周期已闭合 `indicator.market-regime` 的最新输出，建立当期盘面“天气坐标系”：

| 输出字段 | 物理含义 | 实战读法与门槛 |
| :--- | :--- | :--- |
| **`regimeCode`** | 经 3 根迟滞确认的**无方向**盘面状态编码（`+2` 到 `-2`，多空涨跌趋势均取正值） | **`+2` 强趋势扩张** / **`+1` 温和趋势** / **`0` 宽幅箱体** / **`-1` 波动压缩** / **`-2` 铁丝网无序拉锯**；**交易方向由结构突破与已闭合 `4H` K 线收于有利端三分之一决定** |
| **`bftr`** | 近期已确认摆动突破在 8 根内是否真延续（`0..1`） | **`bftr < 0.38`**：突破普遍是假突破，追突破胜率骤降；**`bftr >= 0.45`**：突破大概率能走出延续波。**周期层级红线：`bftr >= 0.45` 延续门槛仅适用于 `4H` 与 `1D`，严禁用 `1H bftr`（如 `0.10–0.20`）否决 `1D + 4H` 已共振的趋势机会** |
| **`cleanScore`** | 盘面流畅度综合分（`0..1`） | 结合重叠度、`CHOP`、效率比与 `BFTR`，用于平滑缩放攻击仓位，避免在临界线上下跳变 |
| **`volRatio`** | 短/长波动率比（`ATR14 / ATR60`） | **`< 0.72`** 代表波幅压缩至极窄水平，提示大行情正在蓄力但尚未选出方向 |

### 气候诊断快速对照表

1. **`4H` 为 `+2 / +1` 且 `1D` 非 `-2`（顺风趋势气候）**：说明推进流畅、回踩重叠少、前期突破多数延续；适于顺势加权与移动止盈放跑利润。
2. **`4H` 为 `0` 或 `-1` 且未进入 `-2`（箱体 / 蓄力临界气候）**：说明大趋势休整或收敛；放弃中轴无意义来回刷单，集中盯死 **`1D / 4H` 关键位边沿反应（Break-Retest、Nison 实体突破、BOS(5) 初破）**。
3. **`4H` 为 `-2`（`overlap >= 0.55` 或 `chop >= 61.8` 或无效率且 `bftr < 0.38`）**：进入**铁丝网绞肉气候**，强制大幅下调原始追突破与 `2B CHoCH` 扫损信号权重（甚至停手观望），只保留高滤噪结构破位回踩与极端 `1H Renko(2×ATR)`。

---

## 2. 第二步：自上而下锚定“关键位置 + 结构”地图

在确认气候后，按大带小原则标出各周期核心位置，绝不小周期倒推大周期：

1. **`1D`（工具传参 `"1d"`）定方向与强墙壁（宏观天花板 / 地板）**：
   - 消费 `1D` `structure.swing-key-level`、`structure.trading-range`（永续建议 `tolerancePct: "1.0"`–`"1.5"`，十进制字符串）、`structure.bos-choch`（`confirmBars: 3`）与 `indicator.kagi-state`（`reversalMode: "percent", reversalPct: "3"`，十进制字符串）。
   - 明确标出上方第一道 `1D` 强压墙、下方第一道 `1D` 强支撑墙与多空基准状态。
2. **`4H`（工具传参 `"4h"`）主战场核心位与结构变化**：
   - 消费 `4H` `structure.bos-choch`（`confirmBars: 5`）、`structure.nison-zones`（尚未穿破的长白/长黑 50% 关键区）、`structure.trading-range` 与关键前高前低回踩带。
3. **`1H`（工具传参 `"1h"`）仅做两件事（拆路径验真 + 高滤噪趋势跟随）**：
   - 用来拆解 `4H / 1D` 焦点 K 线内部先涨还是先跌（`1D→6×4H` / `4H→4×1H`）；
   - 若要直接在 `1H` 级别执行趋势跟随，**仅允许使用高滤噪新价图 `indicator.renko-state`（默认 `brickMode` 为 `"percent"`，ATR 模式必须显式传 `brickMode: "atr", atrLength: 14, atrMult: "2.0"`，且 `atrMult` 为十进制字符串 `"2.0"` 而非数值 `2.0`）**（盲测证明裸 `1H` 回踩期望为负，而高门槛 `1H Renko 2×ATR` 稳健盈利）。
4. **`15m`（工具传参 `"15m"`）严格禁止独立开单**：
   - 仅用于短周期路径验真、对比 `Last`/`Mark`/`Index` 与 `indicator.perp-derivatives` 的插针偏离及进场精细化核验（按 ADR-0013 已退场单所盘口深度/实时强平流，禁止要求查看盘口深度或从 OHLCV 归因真实爆仓/盘口薄厚），绝不拿 `15m` 信号逆势对抗 `4H / 1D` 位置。
   - **首次回踩提前唤醒**：当 `4H` 已确认突破并确立回踩观察计划后，用 **`15m` 收盘预警（`evaluationMode: "on_bar_close"`）**提前唤醒检查承接与入场条件（`1H` 负责确认企稳或失守，`4H` 负责结构失效）。

### `LIVE` 标准多周期插件配置（`pluginInstances`）

仅在 **`LIVE` 普通分析与自治运行**中（含 `get_aggregated_context` 与新冻结 `freeze_or_get_snapshot`），共用以下标准 `pluginInstances` 预设（**严格 `BACKTEST` / `SNAPSHOT_REPLAY` 首次复现必须按第 0.1 节省略 `pluginIds` 与 `pluginInstances`**）：
- **`"4h"` 主战场（`limitBars: 60`）**：`[{"pluginId":"indicator.market-regime"},{"pluginId":"structure.swing-key-level"},{"pluginId":"structure.trading-range","params":{"tolerancePct":"1.2"}},{"pluginId":"structure.bos-choch","params":{"confirmBars":5}},{"pluginId":"structure.nison-zones"},{"pluginId":"signal.liquidity-sweep","params":{"requireChochOnly":true}},{"pluginId":"indicator.three-line-break"},{"pluginId":"indicator.perp-derivatives"},{"pluginId":"classic.disparity-index"}]`
- **`"1d"` 宏观背景（`limitBars: 5`，`includeOverlaysAndAlerts: false, includeDerivatives: false`）**：`[{"pluginId":"indicator.market-regime"},{"pluginId":"structure.swing-key-level"},{"pluginId":"structure.trading-range","params":{"tolerancePct":"1.2"}},{"pluginId":"structure.bos-choch","params":{"confirmBars":3}},{"pluginId":"indicator.kagi-state","params":{"reversalMode":"percent","reversalPct":"3"}}]`
- **`"1h"` 执行滤噪（`limitBars: 10`，`includeOverlaysAndAlerts: false, includeDerivatives: false`）**：`[{"pluginId":"indicator.market-regime"},{"pluginId":"indicator.renko-state","params":{"brickMode":"atr","atrLength":14,"atrMult":"2.0"}}]`

---

## 3. 第三步：按气候与关键位反应动态配权（核心自适应引擎）

到达预设的关键位置后，观察**已闭合 K 线**是否给出有效反应，并依据当前盘面状态分配战术权限：

| 盘面气候特征 | 首选激活策略（高权 / 默认 `1.0x–1.35x`） | 降权 / 屏蔽策略（`0x–0.3x` 或停手） | 关键位反应入场门槛 |
| :--- | :--- | :--- | :--- |
| **`+2 / +1` 顺风单边**（`bftr >= 0.45`） | `4H` `classic.disparity-index` 顺 `1D` 突破、`4H bos-choch(5)`、`1H Renko(2×ATR)`、`1D Renko/Disparity` | 逆大趋势抄顶摸底、高频低滤噪 `1H` 普通回踩 | 实体收盘站稳边界 + 不顶着距离 `< 1.5×ATR` 的 `1D` 强墙追单 |
| **`0 / -1` 宽箱体 / 蓄力临界** | **`4H` Key-Level 破位回踩确认（Break-Retest）**、`4H` `structure.nison-zones` 实体突破、`4H bos-choch(5)`、`4H Kagi(2%)` | 箱体 `50% Mid` 中轴区内一切开单、钝化期盲目加杠杆 | 等“实体打破前边界 → 回踩不破原位 → 顺势再起动”或明确大实体突破 |
| **`-2` 铁丝网锯齿** 或 **`bftr < 0.38`** | 仅观望或极轻仓关注 **`4H` 严谨破位回踩 / `1H Renko(2×ATR)` 极强过滤信号** | **屏蔽或强降权 `4H 2B CHoCH` 追单与无过滤 `BOS` 追突破**（实证 `-2` 环境下追突破期望显著转负） | 宁可错过边缘毛刺，等 `indicator.market-regime` 摆脱 `-2` 再恢复正常仓位 |

### 位置到达后的“反应三件套”硬核检查

无论处于哪一种气候，入场前必须同时确认：
1. **收盘实体跨越而非影线毛刺**：拒绝仅凭单根针刺直接开仓，先由 `signal.liquidity-sweep` 唤醒后检查是否真完成下级结构反转或有效破位回踩；
2. **四步量化 K 线结构达标**：收盘落在有利端三分之一，且下级周期（`4×1H` / `6×4H`）内部轨迹非“反弹钝化横磨”；
3. **盈亏比底线**：到下一级强阻挡位置的净空间足够容纳初始止损并具备正期待空间（反转型至少留足 `>= 2R` 预期空间）。

### 双分支入场决策表与仓位定档（Branch A / B1 / B2）

> **作用域红线**：下列自动执行与 `LIMIT` 挂单动作**仅适用于 `LIVE` 且 `mode === "paper" && agentAutonomyMode === "PAPER_AUTONOMOUS"`** 的隔离模拟子账户；新开仓须同时满足 `SystemTradingMode === "ACTIVE"`、`exposureMode === "WATCHED"`、非 `DRY_RUN`、系统/标的健康且数据完整。`DRAFT_ONLY` 或 `live` 仅输出计划草稿与建议；`BACKTEST` 与匿名 `AgentReplay` 沙箱严禁套用实时执行分支。

1. **Branch A — 区间 / 扫流动性反转（`2B` / 反向边界）**：
   - 要求到对侧箱体边界或 `1D` 宏观强结构墙的净盈亏比 **`LWP / Net R:R >= 2.0`**；
   - 初始硬止损设在扫流动性极值外侧再加结构缓冲。
2. **Branch B — 趋势动量突破与破位回踩（拆两档定仓，避免 3 日 `1D` 迟滞误杀箱体/压缩起爆点）**：
   - 记住 `indicator.market-regime` 的 `regimeCode` **无方向语义**（多空趋势均取 `+2 / +1`），方向只认结构破位与已闭合 `4H` K 线收于有利端三分之一；
   - **Branch B1 — 全额趋势延续（`rUnitPct: "0.5"`）**：`1D regimeCode >= +1`、`4H regimeCode >= 0`、`4H bftr >= 0.45`（多空趋势适用同一门槛），**且必须与 `1D` 方向结构同向**（实盘核对 `1D` `structure.bos-choch` / `indicator.kagi-state`，回放核对 `higherTfStructure.trendBias`：`long` 禁止 `bearish`，`short` 禁止 `bullish`）；逆 `1D` 方向一律禁止开全仓顺势单，仅允许走严格 `Branch A` 反转（关键位 `2B` / `1-2-3` CHoCH + `Net R:R >= 2.0`）。同时已闭合 `4H` K 线须强势收于有利端三分之一；
   - **Branch B2 — 铁律 B 箱体/压缩起爆半仓试探（`rUnitPct: "0.5"` + `probeRatio: "0.5"` → 有效风险 `0.25%`）**：`1D regimeCode` 为 `0`（`WIDE_RANGE`）或 `-1`（`COMPRESSION`）（**绝不可为 `-2` `WHIPSAW_CHOP`**）且 `4H` 确认干净的结构边界突破（`4H regimeCode >= +1` 且 `4H bftr >= 0.50`，或 `structure.trading-range` / `structure.nison-zones` 实体突破并强势收于有利端三分之一）。按 Branch B 规则出场（可选 `50%` `TP1_1D_WALL` + 动态 `3×ATR` `trailingStop`），**不要**退回 Branch A 的 `>= 2.0R` 反转门槛；
   - **严禁算术公式代替价格行为（PA 硬红线）**：
     - **禁止 `Close ∓ 0.40 ATR` 机械限价挂单**：`LIMIT` 挂单必须锚定真实破位回踩位、摆动极性转换位、`structure.nison-zones` 50% 区或箱体边沿（最多允许 `0.05–0.15 ATR` 轻度提前接单缓冲）；
     - **禁止 `Entry ∓ 1.50 ATR` 悬空止损**：初始止损必须置于真实结构失效极值（最近有效摆动高/低点或起爆/扫损针尖）外侧再加 `0.3–0.6 ATR` 流动性缓冲，严禁贴在摆动极值内侧或边缘流动性池中；若距真实结构止损 `> 2.5 ATR`，必须等待结构回踩或放弃（`HOLD`），不得把止损硬缩到半空；
     - **禁止裸 `indicator.three-line-break`（TLB）独立触发开仓**：`TLB` 翻色存在多根滞后，仅作持仓跟踪与出场保护参考；
     - **禁止区间极端追单**：多单入场位若已位于近 20 根 `4H` 振幅上沿 `>= 80%`（空单 `<= 20%`）且未完成破位回踩、或正顶着 `1D` / 强 `4H` 未测试关键墙，一律禁止市价追单；
   - **参数对齐（`preview_position_sizing` vs 执行/草稿）**：`Branch B2` 必须两侧同步传 `"0.5"` —— `preview_position_sizing` 传**顶层** `probeRatio: "0.5"`（及可选单价 `takeProfitPrice`）；`submit_trade_plan_draft` / `execute_paper_trade_plan` 传 **`payload.probeRatio: "0.5"`**（及可选 `payload.takeProfitTargets` 数组）。`preview_position_sizing` 返回 `qty`、`riskAmount`、`estimatedLeverage`、`appliedLeverage` 等定仓字段，**没有 `approved` 字段**；若被风控拦截会直接返回拒因/错误。
3. **防瘫痪与 `TP1_1D_WALL` + `3×ATR` 移动止盈**：
   - **严禁**因为距离 `< 1.5 × 4H ATR` 的近处小周期 `4H` 摆动高低点拉低静态 R:R 就否决已确认的 `4H` 突破或破位回踩；改核到下一个**未测试 `1D` 宏观强结构墙**的空间是否 `>= 1.5 × 4H ATR`（或处于价格发现真空区）；
   - `trailingStop.callbackPct` 按 `round((3 * ATR14 / entryPrice) * 100, 2)` 折算并钳制在 **`"2.5"`..`"5.5"`**（十进制字符串，避免顶死 `8%` 导致 `+5%` 浮盈零保护），`activationR` 取 **`"1.0"`–`"1.5"`**（十进制字符串）；引擎已强制保证 `TRAILING_STOP` 绝不在亏损侧触发，且固定目标 `Branch A` 必须显式传 `trailingStop: { enabled: false }`；
   - 如挂部分止盈，可传 `{ price, ratioPct: "50", label: "TP1_1D_WALL" }` 锚定未测试 `1D` 宏观强墙（`TP1_1D_WALL` 仅作语义标签，各目标 `ratioPct` 总和须严格落在 `0`–`100` 之间，且启用 `trailingStop.enabled: true` 时每个部分止盈目标的全成本净 R:R 必须为正），其余 `50%` 交由 `trailingStop` 与 `indicator.three-line-break` 的 `tlbReversalLevel` 指标输出参考跟随。
4. **破位回踩限价单（`LIMIT`）与防漂移红线**：
   - 仅在 `LIVE` + `ACTIVE` + `WATCHED` + 健康完整 + 非 `DRY_RUN` + 无冲突活跃回合/挂单时，当已闭合 `4H` K 线确认结构突破且现价偏离突破回踩位 **`> 0.5 × 4H ATR`**（不适于市价追高/追空）时，可先按回踩价调用 `preview_position_sizing`；
   - 若拟挂回踩单，使用 `payload.entryType: "LIMIT"`、`payload.entryPrice: "<retestPrice>"`，并传正整数 `payload.validUntilTs: <cutoffTs + 8 * 3600 * 1000>`（所有交易计划均必填正整数 `validUntilTs`；`LIMIT` 模式下约 2 根 `4H` K 线过期）；
   - **限价与防漂移分别判断**。`LIMIT` / `POST_ONLY` 按结构挂单价 `entryPrice` 定仓和撮合。网关用提交时的市场价与决策快照最后一根 K 线的收盘价计算漂移，默认上限为 `50 bps`。即使挂单价距现价超过 0.5%，也不能仅凭这段距离放弃符合条件的挂单或把挂单价移向现价。
   - 例如快照收盘价为 `100`，现价为 `100.2`，计划在 `98` 回踩做多，漂移仅为 `20 bps`。若现价已跌至 `98.1`，即使接近挂单价，漂移也达到 `190 bps`。遇到 `DRAFT_STALE` 时须记录拒因、挂设结构回踩预警并观望（`HOLD`）。**严禁自动调大 `maxPriceDriftBps` 或更换快照绕过校验**。
5. **强制 `preview_position_sizing` 审计留痕**：
   - 凡 `LIVE` + `SystemTradingMode === "ACTIVE"` + `exposureMode === "WATCHED"` + 核心 K 线健康完整，且方向性论点或前次声明的确认条件已在闭合 `4H` K 线满足时，决定 `ENTER_LONG` / `ENTER_SHORT` 或 `HOLD` 前**必须**先调用 `preview_position_sizing`，并在 `publish_briefing` 的 `keyFindings` 中引用返回的定仓/风险数值或精确拒因；严禁不调用 `preview_position_sizing` 就自行抬高入场门槛拒单。

---

## 4. 第四步：初始硬止损（`1R`）+ Phase 2 参数映射与分步出场

1. **先定死 `1R` 市价硬止损（进场同时即刻明确）**：
   - 止损摆在关键结构外缘再加适当 `ATR` 缓冲（约 `1.2×–1.8×ATR`，加密永续高波动环境严禁设置极窄 `0.3%` 止损，避免被插针洗出后错失整段主升/主跌）；提交 `trade_plan` 草稿时硬止损统一作为市价条件保护底线。
2. **趋势突破单的 `minNetRR` 与 `trailingStop` 校准规则**：
   - **防 `minNetRR` 误杀突破单**：对顺势动量突破（如 `4H bos-choch(5)` / `Disparity` 突破 / `Nison Zone` 实体破位），**严禁把近处小周期摆动高/低点当成 `takeProfitTargets`**，否则易被七步风控的静态净盈亏比门槛误拦；若需配置部分止盈 `T1`（`ratioPct: "50"`），应锚定在 **`1D` 宏观强结构墙**，其余交由移动保护线跑完趋势。
   - **将 `3×ATR` 移动防线映射为 `trailingStop.callbackPct`**：当使用核心内置移动跟踪兜底时，按 `callbackPct = round((3 * ATR14 / entryPrice) * 100, 2)` 折算并钳制在 **`"2.5"`..`"5.5"`**（十进制字符串，避免 `8%` 过宽导致浮盈大幅回吐零保护），`activationR` 取 `"1.0"`–`"1.5"`（十进制字符串），并在草稿备注说明对应 `3×ATR` 与 `tlbReversalLevel` 参考价；引擎已保证追踪止损不会在入场价亏损侧激活替代硬止损；固定目标 `Branch A` 必须显式传 `trailingStop: { enabled: false }`。每根 `4H` 收盘后结合结构变化再向 `HUMAN` 建议是否手动收紧。
3. **结合下一关键位反馈与 `BFTR` 的分步出场、主动 PA 保护与人工干预指引**：
   - 样本内与全盲样本外实证均证实：**“物理气候动态加权 + 经典宽移动跟踪防线（`3×ATR` / `tlbReversalLevel`）”长期复合表现与回撤比最稳健**；
   - **主动 PA 持仓保护纪律（废除僵化 `>= 0.85R / +0.9R` 瘫痪门槛）**：持仓期间只要曾到达 `MFE >= +1.0R` 或触及对侧 `1D` / 强 `4H` 关键位，一旦已闭合 `4H` K 线出现大实体反向吞没 / 拒绝 K（实体 `>= 60%` 且收于不利端三分之一）、跌破/涨破最近 `4H` 阶梯高低点或失守 `tlbReversalLevel`，**即使当前收盘浮盈已回撤至 `+0.3R ~ +0.8R`（低于 `0.85R`）**，也必须立即主动保护避免盈利单完整回吐成止损：`PAPER_AUTONOMOUS` 模拟子账户调用 `intervene_paper_position`（`REDUCE_RATIO` `"50"`、`TIGHTEN_STOP`，或在**满足子账户 `minProfitRForBreakeven` 门槛**时执行 `MOVE_TO_BREAKEVEN`）；`DRAFT_ONLY` / `live` 则在简报中向 `HUMAN` 明确建议对应保护操作；绝不死扛等待滞后反向 `BOS` 地板割肉；
   - 当持仓推进抵达**下一级 `1D` 强结构墙**、**未破坏的活跃箱体边界**，或同步监测到 **`bftr < 0.38`** 或 **`4H regimeCode` 跌回 `-2`** 时：
     - 若 K 线在该阻挡位置出现**放量滞涨、长影拒绝 K（上影 ≥2 倍实体且收于下三分之一）或 `disparity` 顶/底背离**：
       - 若目标子账户处于 `DRAFT_ONLY` 或 `live` 模式：在简报中明确建议 `HUMAN` 于工作台「持仓与风控干预」面板点击 **减仓 `40%–50%`（`REDUCE_RATIO`）**，并建议余下半仓执行 **推至保本（`MOVE_TO_BREAKEVEN`）+ 收紧止损（`TIGHTEN_STOP`）至 `2×ATR` 或最新 `tlbReversalLevel` / `4H` 结构拐点**；
       - 若目标子账户处于 `mode === "paper" && agentAutonomyMode === "PAPER_AUTONOMOUS"`：直接调用 `intervene_paper_position` 执行 `REDUCE_RATIO`（`reduceRatioPct: "50"`），并在**满足子账户 `minProfitRForBreakeven` 门槛**时调用 `MOVE_TO_BREAKEVEN`，或在结构确认后按需调用 `TIGHTEN_STOP`（**绝不放宽止损**），同步通过 `publish_briefing` 留痕；若后续强势放量实体突破该 `1D` 墙且 `bftr` 回升至 `>= 0.45`，则留余仓顺势扩大战果并在回踩站稳时评估 `isAddOn: true` 金字塔补仓。

---

## 5. 第五步：AI 实时闭环产出规范（落图 + 计划草稿 + 简报 + 双重预警）

每次分析结束后，AI 必须向主图、草稿收件箱与告警系统交付完整闭环（统一 `source: "AI"`）：

1. **图上关键位置与气候标绘（`upsert_chart_overlay`）**：
   - **快照复用与新冻结规则**：若 `WakeupEvent` 已携带以 `"snap-"` 开头的 `snapshotId`，**直接复用该 `snapshotId`**，不要重复调用 `freeze_or_get_snapshot`；仅当无 `"snap-"` 快照时，落图、发简报或执行前先调用 `freeze_or_get_snapshot({ instrumentId, timeframe, cutoffTs, includeDerivatives: true, reason: "AGENT_PROPOSAL" })`（严禁传 `{}`，也严禁仅为读插件而冻结快照；无快照场景改用 `record_analysis_conclusion`）；
   - **图表标记保留规则**。实盘维护图表标记时，先用 `get_active_overlays_and_alerts` 查询该标的，传 `overlayStatuses: ["active","dormant"]`。回测和匿名回放禁止查询实时标记。只维护 AI 来源，返回当前结构附近时复核休眠标记。
     - 使用 `upsert_chart_overlay`，同一结构与锚点沿用原 `overlayId` 和几何，按快照提交完整剩余用途。示例字段 `lifecycle: {level:"1d",role:"支撑",status:"active",reason:"前高回踩确认",purposes:[{kind:"structure",description:"日线前高",invalidWhen:"收破且反抽失败"}]}`。级别取结构来源，分析周期另存 `timeframe`。不得移动历史锚点，改变角色需记录理由。
     - 计划结束仅移除对应 `trade`，观察完成仅移除对应 `observation`，保留仍有效的 `structure`。暂时无关时改为 `dormant`，复核有效且重新相关时改为 `active`。所有用途结束才用 `deactivate_chart_overlay` 并传 `reason`。距离和数量均不能作为失效依据。
     - 水平位与区域复核价格反应和支阻转换，趋势线与通道复核原趋势和突破后的反抽，箱体复核边界，斐波那契复核原波段，风险收益框跟随计划，箭头与文字作为历史事件保留。
   - 关键进场/防守观察区（`kind: "zone"`）与结构破位证伪红线（`kind: "key_level"`，`SL` 收盘作废价）；
   - 下一级关键位反馈目标线 `T1` / `T2`（`kind: "key_level"`，标注到达后分步减仓规则）。
2. **健康门禁预检 → 风控预演与交易计划提交（`get_system_health` → `preview_position_sizing` → `submit_trade_plan_draft` 或 `execute_paper_trade_plan`）**：
   - 提交前先确认 `get_system_health({ status: "active", instrumentId })` 返回全局与目标标的均处于 `healthy`、无 `dataHealthNotice` 且关键周期无未补齐缺口；若处于 `degraded` / `unhealthy` 或存在未补齐缺口，立即中止拟单并改为观望、`enqueue_download_job` 补数或只减风险干预；
   - 若健康与覆盖度均合格且未触及杠杆/连亏/小时与日内开仓次数红线，若已有 `"snap-"` 唤醒快照则直接复用，否则先调用 `freeze_or_get_snapshot` 锁定当前 `snapshotId`，再调用 `preview_position_sizing` 验证 `1R` 数量、综合杠杆贡献（`estimatedLeverage`）、自动推出的下单杠杆（`appliedLeverage`）与强平安全距离；
   - 当目标子账户为 `DRAFT_ONLY` 或 `live` 时，调用 `submit_trade_plan_draft` 提交 `trade_plan` 草稿至桌面端人工收件箱；当目标子账户显式启用 `mode === "paper" && agentAutonomyMode === "PAPER_AUTONOMOUS"` 时，直接调用 `execute_paper_trade_plan` 经七步风控自动执行模拟入场。两者共用以下**顶层必填参数**与 `payload`：
     - 顶层必填：`{ instrumentId, snapshotId, title, rationale, evidenceRefs（非空数组，至少包含焦点闭合 K 线与 indicator.market-regime / 关键位证据索引）, payload }`（可选 `actorId`）
     - `payload`: `{ subAccountId?, instrumentId, snapshotId?, direction, entryType ("MARKET" | "LIMIT" | "POST_ONLY" | "STOP_MARKET"), entryPrice?, stopLossPrice, takeProfitTargets?（50% 锚定 1D 墙或留空走移动追踪）, trailingStop?: { enabled: true, callbackPct }, sizingMode: "r_unit", rUnitPct? ("0.4"~"0.5"), leverage?（默认省略走自动下单杠杆；仅长持或事件窗口时显式压低）, marginMode?: "isolated", validUntilTs, maxPriceDriftBps?, source?: "AI" }`
3. **“位置 + 状态”双重预警闭环（`upsert_alert`）**：
   - **多周期预警分工**：
     - **`1D`**：宏观方向、结构强墙及 `1D` `indicator.market-regime` 的 `plugin_signal` 预警；
     - **`4H`**：突破确认 / 交易计划确立，以及结构失效红线（`price.close`）；
     - **`15m`（首次回踩唤醒）**：`4H` 突破计划确立后，首次回踩预警默认设在 **`timeframe: "15m"`** 已闭合 K 线（`indicator_condition`，`evaluationMode: "on_bar_close"`），提前唤醒检查承接与入场条件；
     - **`1H`（回踩确认 / 失守）**：用 `timeframe: "1h"` 已闭合 K 线 `price.close` 判断企稳收复或跌破失效。
   - **防漏报规则（首次回踩禁用穿越算子）**：首次回踩预警**禁止**使用 `price.low cross_below` 或 `price.high cross_above`（突破 K 线自身影线常已跨过阈值导致 `prevBar.low < level` / `prevBar.high > level`，静默漏掉第一次回踩）。改用计划建立后的首次触达判定：
     - 多单首次回踩支撑区：`lhs: { kind: "price", field: "low" }, op: "lte", rhs: { kind: "constant", value: "<upperBound>" }`；
     - 空单首次反抽阻力区：`lhs: { kind: "price", field: "high" }, op: "gte", rhs: { kind: "constant", value: "<lowerBound>" }`。
   - **防重复唤醒规则**：所有 `15m` 首次回踩预警（及一次性触区预警）**必须**传 **`triggerOnce: true`**；核心在首次触发后自动将其软停用（`deactivated`），同一区域只唤醒 AI 一次。触发后切勿复用已停用 `alertId`，也不要在价格仍停留在该区域时重挂同区 `15m` 回踩预警，按需新建下一阶段规则（如 `1H` 确认/失效）。
   - **空仓与持仓预警分化**：空仓（无活跃回合与挂单）时，结构位置预警默认使用闭合 K 线触发的 `indicator_condition`（`evaluationMode: "on_bar_close"`）；盘中触价预警（`price_cross_above` / `price_cross_below`）原则上仅留给活跃持仓或挂单保护；单标的活跃 `AI` 预警保持 `<= 8` 条，及时停用失效、已突破或冗余规则，且**绝不**修改/停用 `HUMAN` 或 `SCRIPT` 预警；
   - **位置触达预警**（`overlay_touch` 或 `price_cross_above` / `price_cross_below`）：价格抵达 `1D/4H` 关键位立即唤醒 AI 检查下级周期 K 线反应；
   - **气候变化唤醒预警**（`kind: "plugin_signal"`）：每条规则只接受 `{ kind: "plugin_signal", pluginId: "indicator.market-regime", signalName }` 单一信号名（按需为 `regime_trend_expansion`、`regime_trend_moderate`、`regime_wide_range`、`regime_whipsaw_chop`、`regime_compression`、`regime_bftr_low`、`regime_bftr_healthy` 分别建立规则），**不附 `evaluationMode`**（`evaluationMode: "on_bar_close"` 仅属于 `kind: "indicator_condition"`）；当外部定时调度器已按每根 `4H` 收盘（`BAR_4H_CLOSE`）评估时，**不要**新增 `4H` `indicator.market-regime` 的 `plugin_signal` 规则，并可调用 `control_alert` 停用既有 **`4H`** `market-regime` `plugin_signal` 规则以释放单标的 `<= 8` 条 `AI` 预警配额（**勿误删 `1D` 宏观气候预警**）。未配置定时调度时，即使尚未到达边界价位，一旦盘面从铁丝网转晴或突破延续率跌破 `0.38`，仍立即唤醒 AI 调整全盘权重与止盈松紧。
4. **`publish_briefing` 五段式实时决策简报模板与卫生规范**：
   - 单标的最多保留 `1` 份活跃 `AI` 简报：若宿主提供了既有 `briefingId`，原地传入更新（网关仍会追加不可变 `analysis_conclusions` 留痕）；如发现多余旧活跃 `AI` 简报，调用 `deactivate_briefing` 停用；显式传入 `verdict`（有方向等待取 `"bullish"` / `"bearish"`，已执行取 `"action_executed"`，中性观望取 `"stand_aside"`，健康/门禁阻断取 `"risk_alert"`，其余按需取 `"neutral"` / `"review"`）；若 `coverage` 或 `list_local_datasets` 存在阻塞入场的未修复缺口，调用 `enqueue_download_job`（默认 `rangePreset: "7d"`）补数。
   - **① 三周期气候雷达（`indicator.market-regime`）**：`1D / 4H / 1H` 的 `regimeCode`、`bftr`、`cleanScore`、`volRatio` 及当前主战气候定性；
   - **② 关键位置图谱（`1D` 墙壁 + `4H` 战场 + `1H` 拆路径）**：各关键价位坐标与所处箱体位置；
   - **③ 动态激活策略、账本核查与 K 线反应结论**：当前启用/降权战术、账户杠杆/持仓现状、已闭合焦点 K 线量化表现；
   - **④ `1R` 预演定仓、下一关键位反馈 `T1/T2`、移动追踪与分步/干预建议**；
   - **⑤ 已落地 `AI` 标绘、`trade_plan` 草稿编号、预警编号与无条件收盘证伪红线**。
5. **通用不可变结论归档与历史回看（`record_analysis_conclusion` / `list_analysis_conclusions` / `list_briefings`）**：
   - 当无单一标的/无 `snapshotId`（如跨标的筛选对比、全市场扫描、纯观望停手、账户或风控复盘）时，直接调用 `record_analysis_conclusion` 写入只追加的不可变结论归档（单标的 `publish_briefing`、唤醒总结与执行干预也会自动镜像入库，与前端清除 AI 图层解耦）；需要追溯历史判断时，可调用 `list_analysis_conclusions`（支持按标的和时间截止点过滤）或 `list_briefings({ includeInactive: true })` 查询。

---

## 6. 第六步：Agent 历史盯盘回放（`AgentReplay`）与匿名防作弊沙箱协议

当使用 Talaria Phase 2 的历史盯盘回放评估本方法论时：**创建会话（`create_agent_replay_session`）、跑确定性基线（`submit_backtest_job`）与最终归档（`record_analysis_conclusion`）全部留在主会话执行**；匿名隔离防作弊沙箱（`/mcp?replaySessionId=<id>` 或 `x-talaria-replay-session`）**仅暴露 `get_agent_replay_session`、`submit_agent_replay_decision`、`cancel_agent_replay_session` 3 个工具**（且无主会话 `instructions`、Resources 或 Prompts）：

1. **严格只消费 `pendingWakeup` 点时信息（推荐使用 `triggerMode: "key_level_and_signal"`）**：
   - 启用脱敏须传 **`anonymize: { enabled: true }`**（可选 `aliasSymbol`、`timeOffsetMs`、`normalizePriceBase`；非布尔 `anonymize: true`）。启用后 `displaySymbol`（如 `ASSET-A`）、`displayCutoffTs`、`recentBars`（最多 **48** 根）、`higherTfBars`（最多 **20** 根）、`higherTfStructure` 各价格字段、`currentPrice`、`atr14` 与 `keyLevels[i].price` 均已同步做时间平移与价格归一化，严禁尝试猜真实年份或真实标的。
   - 创建 PA 回放会话优先使用 **`triggerMode: "key_level_and_signal"`**：除策略信号与持仓检查点外，会在关键位触达反应（`KEY_LEVEL_TOUCH`）、`signal.liquidity-sweep` / `structure.nison-zones` 辅助信号（不含滞后 `TLB`）及持仓撞墙/强反向拒绝 K（`POSITION_REJECTION`）时即时唤醒。
   - 唤醒包包含以下**可选**无未来泄漏结构与气候上下文（可能因预热不足或配置而缺省，缺省时平滑退回 `recentBars`、`atr14` 与 `pluginSignals`）：
     - **`marketRegime`**（可选，当前周期无方向 `regimeCode`、`regimeLabel`、`bftr`、`cleanScore`、`volRatio`）；
     - **`higherTfRegime`**（可选，已严格闭合上位大周期无方向天气，如 `1h` 对应 `4h`、`4h` 对应 `1d`）；
     - **`higherTfBars`**（可选，最多 20 根严格闭合上位大周期 K 线，供核对大周期波段位置与拒绝形态）；
     - **`higherTfStructure`**（可选，严格因果上位大周期方向结构：`trendBias` 取 `"bullish"` / `"bearish"` / `"range"`、最近 `lastBreakKind` / `lastBreakDirection` / `lastBreakLevel`、`recentSwingHigh` / `recentSwingLow` 与 `ema20SlopePct`）；
     - **`keyLevels`**（可选，因果确认的上下方支撑/阻力/枢轴 `price`、相对 `distancePct`、因果触碰次数 `touchCount` 与形成距今 K 线数 `barsAgo`）；
     - **`tlbReversalPrice`**（可选，`DecimalStr`，三线突破反转参考价）；
     - **`auxiliarySignals`**（可选，数组 `{ pluginId, signalName, direction }`，辅助信号列表）。
2. **六个回放决策动作的价格行为映射准则（每次 `submit_agent_replay_decision` 必须携带非空 `rationale`；沙箱已支持 `takeProfitTargets`、`trailingStop` 含 `{ enabled: false }` 与 `probeRatio`）**：
   - **`OPEN_PLAN`**：
     - 仅在空仓（`activePosition === null`）、`marketRegime` 非 `-2` 铁丝网（或极端收敛边界突破）时评估；
     - **方向门禁**：`marketRegime.regimeCode` 与 `higherTfRegime.regimeCode` 均**无方向**，**必须**消费 `higherTfStructure.trendBias`——禁止在 `trendBias === "bearish"` 时仅因 `+2` 开 `Branch B1` 全仓顺势多单（`short` 同理）；逆大周期方向只允许走严格 `Branch A` 反转（关键位 `2B` / `1-2-3` CHoCH + `Net R:R >= 2.0`，且显式传 `trailingStop: { enabled: false }`）；
     - **位置与挂单纪律**：严禁用 `Close ∓ 0.40 ATR` 机械公式挂单，严禁用 `Entry ∓ 1.50 ATR` 悬空止损，严禁仅凭滞后 `TLB` 翻色独立入场；`LIMIT` `entryPrice` 必须锚定真实破位回踩位/关键位（至多留 `0.05–0.15 ATR` 缓冲），`stopLossPrice` 必须放在最近有效摆动极值外侧 + `0.3–0.6 ATR` 缓冲（若距离 `> 2.5 ATR` 则 `HOLD` 等待回踩）；多单位于近 20 根 `recentBars` 振幅顶部 `>= 80%`（空单 `<= 20%`）未回踩时禁止市价追单；
     - **仓位与追踪**：`rUnitPct` 随 `cleanScore` 与 `bftr` 平滑缩放（`0.35`–`0.75`）；`Branch B2` 传 `probeRatio: "0.5"`；趋势追踪 `trailingStop.callbackPct` 控制在 `"2.5"`–`"5.5"`。
   - **`REDUCE_POSITION` (`reduceRatioPct: "50"`)**：已有持仓且**曾到达 `MFE >= +1.0R`** 或触达上位 `keyLevels` 强阻挡（`|distancePct| <= 0.35%` 或 `KEY_LEVEL_TOUCH`），一旦出现大实体反向吞没/拒绝 K（`POSITION_REJECTION`）或 `bftr < 0.38` / `regimeCode === -2`，**即使当前收盘浮盈 `< 0.85R`** 也须立即减半锁利。
   - **`MOVE_TO_BREAKEVEN` / `TIGHTEN_STOP`**：完成减半、浮盈稳固突破 `keyLevels` 或出现反向吞没威胁（失守最近结构拐点 / `tlbReversalPrice`）时，将止损推进至保本价或新确认结构支撑/阻力外缘（遵守单调收紧，不放大风险，不因 `< 0.85R` 死扛）。
   - **`CLOSE_POSITION`**：上位 `higherTfStructure.trendBias` 与本地结构同时破坏反转，或贴强墙彻底放量拒绝时全平。
   - **`HOLD`**：铁丝网绞肉（`regimeCode === -2`）、无结构位置依据、或趋势顺畅持仓中未触及阻挡且无反向拒绝 K 时保持不动。
3. **离线全成本批量回测对比与归档（主会话执行）**：若需先跑确定性对照基线再在同区间对比 Agent 分布，在主会话调用 `submit_backtest_job`（含六维成本瀑布与防前视预检），并在回放结束后于主会话调用 `record_analysis_conclusion` 留存复盘结论。
