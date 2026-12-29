---
status: accepted
---

# ADR-0012：二期交易执行、七步风控、两阶段复式账本与全成本回测体系（演进 ADR-0005）

## 背景与决定

在完成首期（Phase 1）六模块单向依赖 DAG（[ADR-0002](./0002-six-module-dag-and-permission-gateway.md)）、双时间防前视数据底座（[ADR-0003](./0003-duckdb-parquet-bitemporal-data-foundation.md)）、分层精度边界与经典指标共享引擎（[ADR-0011](./0011-unified-classic-indicators-tiered-precision-and-alerts.md)）及解耦系统健康监控（[ADR-0010](./0010-decoupled-health-monitor-and-data-anomaly-policy.md)）后，系统现正式激活 [ADR-0005](./0005-phase1-non-execution-scope-and-execution-seam.md) 预留的 `Execution Seam`，落地二期（Phase 2）交易执行、风控、复式账本、全成本回测与受控实盘对账闭环。

二期严格遵循一条核心架构铁律：**同源执行内核复用**——定仓器（Sizer）、七步前置风控（Risk Guard）、仓位回合保护状态机（`Position Round`）与两阶段十进制复式账本（Two-Phase Double-Entry Ledger）统一收敛在 `@talaria/core` 中，同时服务实时模拟盘（`PaperExecutionAdapter`）、受控实盘（`BinanceFuturesExecutionAdapter` / `OkxV5ExecutionAdapter`）以及 `@talaria/research` 离线全成本回测引擎（仅替换数据入口与撮合端口），彻底消除回测与实盘口径漂移。

### 1. 六个关键架构决策定型

1. **分阶段推进与验收顺序：`2A → 2B → 2C`**
   - **2A**：补齐 `@talaria/types` 契约与 `@talaria/data-foundation` 交易/保证金/费率规格及区间只读接口，在 `@talaria/core` 落地确定性定仓、七步风控、两阶段账本与 `PositionRound` 状态机，在 `@talaria/research` 落地事件驱动全成本回测引擎、六条诚实仿真法则、六维成本归因瀑布与防过拟合验证套件；
   - **2B**：激活 `PaperExecutionAdapter` 实时模拟撮合、健康与回撤熔断联动、网关 `Proposal Draft (trade_plan)` 人工审阅确认与防漂移（`DRAFT_STALE`）校验、只减风险快速干预通道、以及工作台 `PositionTool` 图表交易、活跃屏障拖拽干预与回测图上复盘；
   - **2C**：落地本机加密凭据保管、持久化幂等 `execution_outbox`、Binance USD-M 与 OKX v5 受控实盘适配器，以及启动全量 + 周期/重连增量 `reconcileWithVenue()`（严格 Fail-Closed）。

2. **持仓与保证金模式：单向持仓（One-Way：`BOTH` / `net`）+ 可配置逐仓/全仓（默认逐仓）**
   - 首期实盘与模拟盘统一采用 **单向持仓模式（One-Way：`BOTH` / `net`）**，保证金模式支持每子账户/交易计划配置 `isolated`（默认）或 `cross`；
   - 与核心硬不变量 **“同一 `(subAccountId, instrumentId)` 同一时刻至多保持一个方向活跃 `PositionRound`”** 天然对齐，从契约层杜绝双向对冲单引起的净敞口误判与反向开仓冲突。

3. **`SCRIPT`（内置确定性插件/策略）与隔离 `paper` 子账户下 `EXTERNAL_AGENT`（`AI`）的执行权限边界**
   - **实盘（`live`）与未开启自治的模拟盘（`agentAutonomyMode = "DRAFT_ONLY"`，默认）**：`SCRIPT` 在实盘下默认必须生成待人工审阅的 `Proposal Draft (kind: "trade_plan")`，经 `HUMAN` 确认后方可执行；仅当人工针对特定 **`(subAccountId, strategyId, strategyVersionHash)`** 显式配置预授权（且受单笔/日内/总敞口硬上限约束）时，方可在策略版本哈希未变更前自动提交至七步风控门禁；策略逻辑变更导致哈希变化时预授权立即失效；`EXTERNAL_AGENT`（`AI`）在 `live` 及 `DRAFT_ONLY` 账户下绝对禁止直接下单、确认草稿、调用快速干预、修改系统交易模式或解锁 `Latching Stop`；
   - **回测（`backtest`）与模拟盘（`paper`）下的 `SCRIPT`**：经七步风控门禁后可直接驱动执行；
   - **显式启用的模拟盘实验室子账户（`mode === "paper" && agentAutonomyMode === "PAPER_AUTONOMOUS"`，2026-12-15 修订）**：
     - 仅当人工显式在独立 `paper` 子账户开启 `agentAutonomyMode = "PAPER_AUTONOMOUS"`（`SubAccountConfigSchema` 强校验 `mode !== "paper"` 时禁止开启）时，才允许 `EXTERNAL_AGENT` 通过专属隔离通道 `execute_paper_trade_plan`（复用同源 `DRAFT_STALE` 检查、审计留痕草稿、七步风控、每小时/每日自主开仓上限及可选白名单）自动提交模拟盘开仓，并通过 `intervene_paper_position` 执行**严格单调不增风险**的在途保护调整（仅限 `TIGHTEN_STOP` / `MOVE_TO_BREAKEVEN` / `CANCEL_ENTRY` / `REDUCE_RATIO` / `CLOSE_ALL`，硬禁止 `WIDEN_STOP` 与 `humanConfirmedRiskIncrease`）；
     - 模拟自治同样不绕过任何风控红线、连亏/回撤熔断与 `Latching Stop` 单向锁死；`live` 实盘红线、禁用 `trade_plan.approve` / `execution.intervene`、`set_trading_mode` 与 `releaseLatchingStop` 仍 100% 保持人工独占；
   - **7×24 无人值守长跑保流与反向生命周期唤醒**：`DeterministicCore` 将存在活跃 `PositionRound` 的标的（`1m` 柱、衍生品与盘口摘要）自动并入常驻流协调器，避免切换视图或未手动钉选时漏触发模拟盘保护单；网关在真实持仓状态跃迁（开仓成交、减仓/部分止盈、平仓/强平/撤单）及系统切入 `REDUCING` / `LATCHED_STOP` 时自动向 `WakeupHub` 与 `NotificationHub` 发布反向唤醒与告警事件。

   人工审批与模拟盘自治共用交易计划防漂移校验。`LIMIT` 和 `POST_ONLY` 用证据快照最后一根 K 线收盘价作为决策参考价，挂单价 `entryPrice` 用于定仓和撮合。缺少有效快照收盘价或独立行情时拒绝执行限价计划。`MARKET` 仍优先用显式 `entryPrice`，省略时用快照收盘价。当前市场价相对参考价的绝对偏离超过 `maxPriceDriftBps`（默认 50 个基点）时触发 `DRAFT_STALE`，仅人工审批可显式确认该偏离。

4. **实盘止损托管位置：交易所条件单 + 本地核心监控双保险**
   - 入场成交（含首笔部分成交）后，硬止损保护立即按已成交实际数量**同步挂出交易所条件市价单**——Binance USD-M 严格使用 `POST /fapi/v1/algoOrder`（`algoType=CONDITIONAL`、`STOP_MARKET`、`workingType=MARK_PRICE`，规避 `/fapi/v1/order` 的 `-4120` 报错；改价走撤旧建新），OKX v5 使用主单 `attachAlgoOrds`（`slOrdPx: "-1"`、`slTriggerPxType: "mark"`）或独立条件单——同时由本地核心持续监控兜底，防止断网或本机宕机造成裸奔；
   - 移动止损（Trailing Stop）与最大持仓时间止损（`maxHoldingMs`）由本地确定性核心状态机维护并按需通过只减风险通道收紧或触发平仓。

5. **回测历史滑点与盘口增强策略**
   - 回测默认采用 **“固定点差 bps + K 线振幅/成交额占比冲击模型”** 作为统一可比基准（不因近期是否有实时盘口录制而改变历史长周期回测基线）；
   - 当测试区间存在已落盘的 `orderbook_summary` 覆盖时，支持通过显式配置开关（`slippageModel.mode = "orderbook_enhanced"` 或 `useOrderBookSummaryWhenAvailable: true`）按需启用真实盘口价差与近端深度增强估算，并在报告中标注覆盖比例。

6. **多账户运行形态：单进程内逻辑隔离的多子账户（Sub-Account）**
   - 在单一 `apps/daemon` 进程内托管**逻辑隔离的多子账户**（`subAccountId`），每个子账户独立持有执行模式（`paper` / `live`）、保证金模式、风控预算、账本科目余额与活跃 `PositionRound`；
   - 所有两阶段转账、仓位回合、订单、成交、幂等发件箱（`execution_outbox`）、干预记录、`Trade Journal` 与外部对账报告统一持久化在核心独享的 `execution_ledger.sqlite`（WAL 模式，单一串行临界区写入）。

### 2. 五条补充风控与行为复盘硬规则

1. **真实综合杠杆红线 + 高波动动态降档**：
   - 账户级控制总名义价值与权益之比（`effectiveLeverage <= maxCompositeLeverage`）；当输入标的波动率分位超过高波动阈值（如 `volatilityPercentile >= highVolPercentileThreshold`）时，定仓器与风控自动乘以动态降档系数收紧可用杠杆与单笔风险占比 `rUnit`。
2. **禁浮亏加仓硬拦截 + 正金字塔递减加仓 + Livermore 试盘分批**：
   - 同一活跃回合的同向加仓，仅允许在当前回合**已处于浮盈状态或保护止损已推过入场均价（锁定零亏损）**时放行，任何浮亏摊平请求一律硬拒绝（`NO_ADD_TO_LOSING_POSITION`）；
   - 每次加仓名义数量必须严格小于前一次入场/加仓数量（正金字塔递减，`PYRAMID_NOT_DECREASING`）；
   - 支持配置试盘比例参数（`probeRatio`，例如首发 `0.3` / `0.5` 仓位试盘，突破确认后正金字塔补仓）。
3. **硬止损默认市价触发**：
   - 所有开仓与加仓计划必须附带几何合法的硬止损价，且默认采用**市价止损单**（`STOP_MARKET` / `slOrdPx: "-1"`），不默认使用极端插针可能漏成交的限价止损。
4. **连亏概率边界自动降档 + 防过早推保本 + 三维时间止损**：
   - 当子账户连续亏损次数达到阈值（`maxConsecutiveLosses`）时，核心自动将系统或子账户风控状态切换为 `REDUCING` 并触发告警；
   - `MOVE_TO_BREAKEVEN` 快速干预内置防过早推保本守卫（需满足最小浮盈 R 倍数 `minProfitRForBreakeven` 或结构确认，防止噪声扫损）；
   - 支持交易计划指定 `maxHoldingMs`，到时仍未达成目标则触发时间止损自动平仓退出。
5. **`Trade Journal` 守规 vs 违规拆账归因**：
   - 每笔完结的 `PositionRound` 自动生成结构化 `Trade Journal` 记录，显式关联来源 `ProposalDraft` 与过程中的全部 `ExecutionIntervention`；
   - 区分“严格按初始计划执行”的合规盈亏（`COMPLIANT`）与“人工临时放宽止损/越规加减仓/提前主观平仓”造成的 `R` 净值漏损（`complianceLeakageR = actualR - plannedCounterfactualR`），用于行为复盘与规则纪律审计。

### 3. 全模块契约与边界增量约束

- **零浮点红线持续生效**：`@talaria/types`、`@talaria/data-foundation`、`@talaria/core`（含所有定仓、风控、两阶段账本、实盘适配器与对账代码）继续受 `scripts/check-boundaries.mjs` 的 `noRawFloat: true` 静态硬门禁约束，全部资金、价格、数量、手续费、资金费率、保证金率与 R 倍数统一使用 `DecimalStr` 与 `decimal.js`（精度 34，`ROUND_HALF_UP`）；`@talaria/research` 回测内核复用同款 `decimal.js` 数学与两阶段账本，保证恒等六维成本瀑布残差严格为 `"0"`。
- **凭据安全红线**：实盘交易所 API 密钥仅存本机系统钥匙串/加密凭据库（Electron `safeStorage` 适配或 `0o600` 本地加密存储），仅在桌面主进程与本机实盘适配器签名边界内解密使用；`Permission Gateway`、HTTP/WS 响应、MCP 工具与渲染进程严禁读取或回传任何密钥明文。
- **Fail-Closed 对账红线**：启动进入 `ACTIVE` 或周期/重连增量对账时，以交易所显式返回为准；任何超时、缺失字段或网络异常绝不推断为空仓或已平仓，立即降级或触发 `LATCHED_STOP`。

### 4. Agent 历史盯盘回测（Agent Historical Replay）与防作弊沙箱

- **同源执行与复式结算复用**：历史事件驱动的 Agent 盯盘回测（`AgentReplayManager` / `AgentReplayRunStepper`）同样严格复用 `@talaria/core` 定仓器、七步风控、两阶段复式账本、`PositionRound` 保护状态机，以及 `@talaria/research` 诚实撮合与六维全成本归因瀑布，禁止另起简化口径。
- **三种可对比驱动模式**：
  1. `built_in_stochastic`：基于确定性随机种子产生可控扰动决策与多轮蒙特卡洛分布（中位数、`P10/P90`、最差回撤与一致率），支持与确定性静态基线同区间 A/B 对比；
  2. `external_mcp`：外部智能体按历史 `cutoffTs` 逐个唤醒步进，思考与决策到达耗时计入 $\Delta t_{\text{order}}$ 延迟墙；
  3. `llm_endpoint`：由用户配置兼容 OpenAI Chat Completions 的外部模型端点实时步进，强制结构化输出并在格式异常或超时时安全回退 `HOLD`。
- **匿名脱敏与硬隔离沙箱 MCP**：当 `anonymize.enabled = true` 时，唤醒快照与图表序列替换真实标的别名（默认 `ASSET-A`）、平移时间戳并归一化基准价；若通过隔离沙箱端点 `/mcp?replaySessionId=<id>`（或请求头 `x-talaria-replay-session`）连接 MCP，服务器仅暴露 `get_agent_replay_session`、`submit_agent_replay_decision`、`cancel_agent_replay_session` 3 个工具，跨会话请求强制返回 `403`（`SANDBOX_SCOPE_MISMATCH`）并写入 `DENY` 审计，同时由 `redactAnonymizedReplayRecord` 剥离真实标的、真实时间戳与基线对照数据，防止历史记忆作弊。
- **会话持久化与密钥零落盘**：回测会话、蒙特卡洛结果与决策轨迹持久化于 `agent_replays.sqlite`（WAL 模式）；存储与对外返回前强制经 `sanitizeAgentReplayRequest` 剥离 `llmEndpoint.apiKey`（严禁密钥明文落盘），守护进程重启后恢复已完成轨迹并将中断中的 `queued`/`running`（`failed`）与 `awaiting_decision`（`cancelled`）收敛为安全终态。

## 考虑过的备选方案

- **独立于 `@talaria/core` 另写一套回测撮合与简化版风控公式**：极易产生手续费、滑点、保证金分层与 R 单位定仓的口径漂移，导致回测盈利但模拟/实盘风控拒单或盈亏不符。
- **用单表余额字段加内存挂单冻结替代两阶段复式账本**：在部分成交、撤单并发或进程异常重启时容易发生保证金双花或漏释放，难以实现借贷严格守恒与每笔残差可审计。
- **允许 `EXTERNAL_AGENT` 在模拟盘直接触发下单或 `ExecutionIntervention`**：会模糊“提议 vs 授权执行”的责任边界，不利于平滑升级到受控实盘与统一审计习惯。

## 后果

- **正面**：回测、模拟盘与受控实盘共享唯一确定性执行内核；资金状态具备原子两阶段借贷守恒保证；人机协作兼顾了新风险计划防漂移审阅与紧急减风险零延迟保护；全成本归因与 `Trade Journal` 打通了数学正确性与交易行为纪律闭环。
- **约束与成本**：核心包代码量与 SQLite 事务表结构增加（新增 `execution_ledger.sqlite` 与 `agent_replays.sqlite`），需要在 `Permission Gateway`、`apps/daemon`、`apps/desktop` 中严格维护双通道权限校验、`DRAFT_STALE` / `COMMAND_STALE` 状态机及匿名沙箱 MCP 隔离边界。

## 演进修订（2026-12-28）

- **退场 `orderbook_enhanced` 滑点模式**：依 [ADR-0013](./0013-retire-internal-microstructure-recording.md)，回测与 `AgentReplay` 仅保留 `"fixed_bps"` 与 `"impact"` 两种滑点模式；不再录制或消费单所 `orderbook_summary`。
- **默认锁死 `live` 实盘入口（见 [ADR-0018](./0018-dual-availability-timestamps-replay-modes-and-phase2-sim-scope.md)）**：现阶段聚焦研究与模拟盘（`paper`），`ExecutionEngine` 与 `apps/daemon` 默认 `allowLiveTrading: false` 并在启动阶段强制禁入 `live`；同时仍保持底层核心、两阶段账本、幂等发件箱与 OKX 适配器的安全缺陷修复。
- **双模式回测时间语义（见 [ADR-0018](./0018-dual-availability-timestamps-replay-modes-and-phase2-sim-scope.md)）**：全成本回测与 `AgentReplay` 显式支持 `availabilityMode: "event_clock" | "strict_pit"`，在缺乏实时录制覆盖且选定 `strict_pit` 时报错 `STRICT_PIT_UNVERIFIABLE`。
