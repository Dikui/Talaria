# Talaria

面向多资产日内与波段分析的确定性交易研究工作台上下文（v2：Electron + TypeScript 单语言六模块架构），默认主市场为币安（Binance）永续与现货并保留欧易（OKX）等多场所独立看盘接入及交易执行边界。

## 系统模块与边界

**Data Foundation（数据底座）**:
全系统行情、衍生品与快照的唯一数据入口，统一负责实时流接入、本地冷库追加存储、防前视快照查询与证据快照固化。
_Avoid_: Data cache, backend DB, multi-source reader

**Market Data Hub（云端近源行情中枢）**:
部署在紧邻交易所撮合机房的独享静态 IPv4 节点上的单进程、无 DuckDB 依赖采集与 48 小时顺序缓冲服务（`apps/market-hub`），通过 Bearer 鉴权 HTTP 与单条复用 WSS 向本机 `RemoteHubMarketFeed` 分发行情并支持基于 `(hubBootId, seq)` 的有序回放与单场所健康隔离。
_Avoid_: Cloud daemon, NATS broker, raw proxy relay

**Deterministic Core（确定性核心）**:
在相同输入快照与参数下产生唯一确定结果的业务内核，承载插件化的指标、市场结构与信号求值，并预留风控、执行与外部对账标准边界。
_Avoid_: Strategy bot, AI engine

**Permission Gateway（权限与接口层）**:
所有在线交互（界面、外部智能体与在线脚本）访问系统的唯一门禁层，统一负责身份识别、权限判定、系统状态管控与不可篡改的调用审计。
_Avoid_: Bridge script, raw RPC, unguarded endpoint

**Workbench（界面）**:
面向交易员的桌面交互终端，用于看盘、管理插件图层、审阅与确认提议草稿以及接收预警通知。
_Avoid_: Admin console, chatbot window

**Research Tool（研究工具）**:
复用数据底座与核心插件开展离线历史扫描、市场结构反应统计与信号评估的只读分析工具集。
_Avoid_: Separate backtest codebase, ad-hoc scraper

**External Agent（外部智能体）**:
运行在系统边界之外、仅经权限与接口层受控接入的智能体客户端；首期在非交易分析范围内按 `AI` 来源读取数据、调用下载器、绘制图表标记、管理盘面预警并校验热加载插件，未来交易执行与单向停止解锁保留人工门禁。
_Avoid_: Built-in trading bot, autonomous order sender

## 数据与时点语义

**Instrument（交易标的）**:
在特定交易场所挂牌、具有唯一标准身份及精确价格与数量步长规格的可交易合约或证券。
_Avoid_: Ticker, coin, symbol string

**Event Time（事件发生时间）**:
某笔市场成交、K 线闭合、衍生品采样或外部事件在客观市场实际发生或截止的时刻。
_Avoid_: Fetch time, local timestamp

**Available Time（本机可读时间）**:
某条记录或其后续信息更新首次被本系统合法接收并确认可供下游读取的时刻，是防前视截断的唯一时间依据；实时经 Hub 采集的记录同时保留源端接收时刻 `sourceTsAvailable` 与本机落库可读时刻 `tsAvailable`，事后下载的历史冷库如实记录下载墙钟时间（回测与 Agent 盯盘回放通过 `availabilityMode: "event_clock" | "strict_pit"` 显式区分假设）。
_Avoid_: Claimed publish time, five-timestamp tuple

**Revision（信息更新）**:
同一客观事件在后续时刻收到的补充或修正记录，以新的本机可读时间追加保留而不覆盖历史旧记录。
_Avoid_: In-place overwrite, silent mutation

**Point-in-Time Snapshot（防前视快照）**:
按指定截止时刻过滤“本机可读时间不晚于截止时刻”并取各事件最新可见记录所形成的逻辑只读数据视图，确保实时求值与历史回放绝不读取未来信息。
_Avoid_: Latest table dump, unclipped query

**Evidence Snapshot（证据快照）**:
在盘面预警触发、外部智能体分析或生成提议草稿时，将当时的防前视快照输入固化并附带内容摘要保存的不可变数据包，供事后审计与复盘核验。
_Avoid_: Mutable cache, screenshot only

**Snapshot Plugin Context（快照插件上下文）**:
固化 `Evidence Snapshot` 瞬间随同防前视行情视图一并持久化（并纳入新快照 SHA-256 完整性校验）的已加载插件配置列表（含 `pluginId`、`version`、`enabled` 与有效参数），用于保证事后回放与审计可精确复现当时的确定性计算条件。
_Avoid_: Global latest config assumption, unverified plugin metadata

**Download Job（数据下载任务）**:
由用户发起历史区间采集、触发本地数据集增量同步或系统检测到超限缺口时自动排队去重的后台异步任务，负责拉取历史 K 线与衍生品并实时汇报进度、已覆盖区间与本地占用体积。
_Avoid_: Hidden scraper, blocking fetch

**Pinned Collector（常驻采集标的）**:
被人工显式钉选在后台常驻采集清单中的核心永续交易标的（受数量上限约束，不与观察清单隐式绑定），即使未正在看盘或未设置盘面预警，守护进程运行与重启恢复期间仍持续录制其基础 K 线与衍生品数据。
_Avoid_: Watchlist only, unbounded background scraper, auto-pinned favorite

**Archived Dataset（归档数据集）**:
由用户主动发起历史下载、显式加入常驻采集或开启活跃 `PositionRound` 自动升格（`"position_round"`）而进入持久化历史库的交易标的冷库集合，参与断层检测与增量续更；普通单币 `Alert`、观察清单、动态候选热池与清单预警均保留在 `Viewing Cache` 而不自动升格进入归档数据集（已移除死枚举 `"alert_rule"`）。
_Avoid_: Viewed history, global cache, raw dump, auto-archived watchlist

**Viewing Cache（临时看盘缓存）**:
浏览未归档交易标的时使用的独立滚动磁盘缓存，按时间或条数上限自动淘汰，不进入本地数据集清单，也不触发多天长断层补缺。
_Avoid_: Cold store, permanent dataset, memory-only buffer

**Venue Data Capability（平台数据能力）**:
各交易场所对其可直接历史下载的数据项、颗粒度与可回溯边界的显式声明，用于约束后台下载范围、增量续更与覆盖度展示。
_Avoid_: Hardcoded venue flag, guessed retention

## 插件、看盘与人机协同

**Plugin（插件）**:
遵循统一无副作用纯计算契约与可选图表渲染描述的扩展单元（涵盖基于 `@talaria/classic-indicators` 统一接入的内置经典技术指标，以及由人工或外部智能体编写并经安全与防前视校验后可热加载的定点十进制自定义指标、市场结构与交易信号插件），在前台统一按交易功能归入技术指标、市场结构或交易信号，由确定性核心与研究工具同源计算并向界面投影（同时驱动 7×24 预警、证据快照与离线研究；仅受视口或跨标的物理条件限制的极少数图表工具除外）。
_Avoid_: Dual-language operator, hardcoded study

**Signal Schema（信号声明）**:
插件清单（`signalsSchema`）中对可发出确定性信号的名称、方向（`bullish` / `bearish` / `neutral`）与语义说明的显式结构化声明，供预警面板与研究面板动态枚举可选信号。
_Avoid_: Hardcoded signal string, untyped event name

**Research Scan Job（研究扫描任务）**:
由工作台或接口层发起、由研究工具后台异步调度并支持进度查询与取消的历史扫描任务，按统一防前视截断与多周期规则并行对比多组手动参数并汇总命中与收益偏移统计。
_Avoid_: Blocking scan request, auto grid optimizer

**Snapshot Chart Replay（证据快照图上回放）**:
点击预警触发记录或提议草稿中的 `snapshotId` 后，在当前聚焦图表面板进入的只读历史核验态；锁定画线编辑与标的/周期切换并高亮触发 K 线，优先使用 `Snapshot Plugin Context` 重算插件输出（缺失插件上下文的旧快照退回当前插件配置并显式标注），退出后恢复原实盘上下文（与前端纯看盘 `workspace.replay` 推演回放严格互斥）。
_Avoid_: Live feed mutation, mutable replay mode

**Output Source（产出来源）**:
标识任一图表标记、预警、简报、插件或草稿由谁直接产出的三类互斥标签：人工（`HUMAN`）、脚本（`SCRIPT`，指系统内置确定性插件与预警规则，不再单设外部脚本）、AI（`AI`，合并原自主智能体与人机协同）；三类彼此隔离、互相可读、非交易内容不跨来源互删，同一领域概念不按来源另起名称。
_Avoid_: AI level, AI trendline, author string, CO_PILOT source split

**Chart Overlay（图表标记）**:
附着在交易标的时间-价格坐标系上的结构化图元集合（含市场结构与注释），处于单一图层并按三类产出来源与几何类型筛选；三类互相可读、原则上不跨来源互删改（唯一授权治理例外：允许 `HUMAN` 软停用 `AI` 图表标记并返回受影响活跃 `overlay_touch` 预警提示；`upsertOverlay` 禁止 `HUMAN` 伪造 `source: "AI"` 原地覆盖），人工编辑非本人来源标记时生成来源为人的新版本并保留原来源链，停用操作均做软停用留痕。
标记的结构级别独立于分析周期。同一几何对象可同时承担市场结构、交易计划、临时观察等用途，逐项记录依据和失效条件。活跃标记默认显示，休眠标记仍有效并可复核激活，所有用途结束后标记失效。标记状态变化不自动修改预警或订单。
_Avoid_: Separate AI layer, raw canvas shape

**Market Structure（市场结构）**:
图表标记中具有明确市场几何语义的对象（水平关键位、水平区间、斜向趋势线、通道与共振带），任一产出来源均可产出并标明来源。
_Avoid_: Guessed pattern, static-only level

**Key Level（关键位）**:
图表上具有支撑、阻力或参考意义的水平价格或水平价格区间，按 `Output Source` 标明来源。
_Avoid_: AI support line

**Liquidation Cluster（预估爆仓清算区）**:
基于历史成交量、持仓量变化与常见杠杆倍数确定性推算出的多空强平密集价格区间，属于市场结构的一种并按 `Output Source` 标明来源，价格扫过即核销。
_Avoid_: Exchange real liquidation book

**Trendline（趋势线）**:
连接价格锚点形成的斜向支撑或阻力线段与射线（支持线性与对数坐标），按 `Output Source` 标明来源。
_Avoid_: AI trendline, repainted ray

**Alert（盘面预警）**:
绑定在交易标的、指标或市场结构上的确定性触发条件（支持按人工、脚本、AI 三类来源隔离管理新建、修改、暂停、恢复与软停用），触发时固化证据快照并向界面发送通知及唤醒事件。
_Avoid_: Cron poll

**Market Scanner（全市场粗筛）**:
持续监听已启用交易所永续全市场广播与批量行情、按可配置条件定时刷新活跃与异动候选集合的确定性组件。
_Avoid_: Blind scraper, cron coin picker

**Dynamic Candidate Pool（动态候选热池）**:
由 `Market Scanner` 定时产出的短期高活跃与异动永续标的集合，实时数据与按需预热仅落入 `Viewing Cache`，不升格进入 `Archived Dataset`。
_Avoid_: Auto archive, static top list

**Watchlist Alert（清单预警）**:
绑定在 `ObservationWatchlist` 或 `Dynamic Candidate Pool` 上的确定性盘面预警模板，随集合增删自动生效，并具备单币冷却、短窗口跨币聚合唤醒与总频次限流。
_Avoid_: Duplicate per-symbol rule, unthrottled broadcast alert

**Wakeup Event（唤醒事件）**:
由人工图表选区（单根/多根 K 线或画线）或系统内置脚本盘面预警触发、绑定证据快照与分析口径（实盘全量看或回测不看未来）的统一协同事件，经剪贴板、主动查询、实时事件流与 Webhook 回调分发给外部智能体。
_Avoid_: Ad-hoc prompt copy, alert-only log

**Proposal Draft（提议草稿）**:
经权限与接口层提交的待人工审阅产物（含图表标记、解读简报与二期强结构化 `trade_plan` 交易计划草稿），其中 `trade_plan` 经防漂移（`DRAFT_STALE`）校验与 `HUMAN` 确认后方可转发执行边界。
_Avoid_: Direct agent write, auto-executed order

**Audit Record（审计记录）**:
权限与接口层对每一次访问请求自动追加记录的不可变留痕，包含调用方身份、动作、目标资源、关联证据快照、判定结果与时间戳。
_Avoid_: Debug log

**Analysis Conclusion（分析结论）**:
持久化于 `gateway.sqlite`（`analysis_conclusions`）的不可变只追加结构化结论记录，同一领域概念跨人工（`HUMAN`）、脚本（`SCRIPT`）与 AI（`AI`）统一以 `Output Source` 区分归属；用于留存单标的、跨标的、全市场、账户复盘、观望停手、唤醒总结及执行/干预的最终研判结果与可空 `snapshotIds`、`cutoffTs`、`analysisMode`、会话身份和关联产物 ID（`briefingId` / `wakeupId` / `draftId` / `roundId` / `replaySessionId`），与主图 AI 图元清除解耦且绝不采集模型内部思考链。
_Avoid_: AI thought log, CoT dump, mutable briefing-only note

**Decision Trace（决策轨迹）**:
附着在 `Analysis Conclusion` 上的可选、厂商无关、零 CoT 结构化归因载荷，记录单轮研判的动作标签、六关门禁状态（`TRIGGER / SYSTEM_HEALTH / REGIME / STRUCTURE / SIZING / OUTPUT`）、评估后放弃的候选计划摘要与操作统计，用于驱动工作台轨迹呈现与规矩漏斗复盘。
_Avoid_: CoT dump, raw prompt trace, agent thought log

## 运行健康与异常监控

**System Health Monitor（系统健康监控）**:
独立于业务核心、负责汇聚全系统异常并维护三态健康视图的全局观测支撑能力，各业务模块仅通过无副作用上报接口单向接入，由后台服务统一装配。
_Avoid_: Core health mixin, external scraper, APM dashboard

**System Anomaly（系统异常）**:
系统运行期间在网络连通、限频、行情新鲜度、数据完整性、存储落盘、插件求值或外部回调环节产生的结构化故障或降级事件，按指纹去重并经历活跃与自动恢复生命周期。
_Avoid_: Raw error log, unhandled exception, silent drop

## 执行、风控与全成本回测

**Sub-Account（子账户）**:
在单一守护进程内按 `subAccountId` 逻辑隔离的交易执行与账本单元，独立持有交易模式（回测/模拟盘/实盘）、保证金模式（默认逐仓或全仓）、风控参数、两阶段账本余额与仓位回合状态。
_Avoid_: Separate daemon per strategy, shared untagged wallet

**Composite Leverage（综合杠杆）**:
子账户全部持仓名义价值 ÷ 账户权益，代表账户真实风险敞口，受子账户 `maxCompositeLeverage` 红线约束（默认 `3`，高波动时按降档系数收紧）。
_Avoid_: Order leverage, leverage multiplier shown by exchange

**Order Leverage（下单杠杆）**:
单笔逐仓仓位的保证金倍数，只决定锁定多少保证金与强平价位置，不改变 `1R` 定仓得出的仓位大小。交易计划省略时为“自动”：按止损距离取强平价仍在止损外并留足 `liqSafetyBufferPct` 的最高整数倍数，再受子账户、标的与交易所分档上限约束。
_Avoid_: Choosing leverage first and deriving the stop from it

**Trade Plan（交易计划 / `trade_plan`）**:
包含标的、方向、入场方式与价格带、必填硬止损价、可选分段止盈、可选移动止损与最大持仓时间以及风险定仓模式的强结构化新建/加仓意图；在人工或 AI 提出后作为 `Proposal Draft` 进入网关门禁，确认瞬间须经过期与防漂移（`DRAFT_STALE`）校验后方可进入风控流水线。
_Avoid_: Unbounded market buy, draft without stop loss

**Position Round（仓位回合）**:
同一 `(subAccountId, instrumentId)` 从开仓挂单到完全平仓或强平的完整生命周期状态机（`PENDING_ENTRY -> PARTIALLY_FILLED_PROTECTED | PARTIALLY_FILLED_UNPROTECTED -> ACTIVE_PROTECTED | ACTIVE_UNPROTECTED -> EXITING -> CLOSED | CANCELLED | LIQUIDATED`），首笔成交即按实际成交数量激活硬止损、分段止盈、移动止损与时间止损四重保护屏障；若场所保护单未能确认，必须如实标为 `*_UNPROTECTED` 降级紧急态并联动 `LATCHED_STOP` 阻止新增风险。
_Avoid_: Bare net position float, unprotected fill

**Two-Phase Double-Entry Ledger（两阶段十进制复式账本）**:
借鉴 TigerBeetle 两阶段转账模型的零浮点复式账本（`pending -> posted | void | expire`），在风控放行瞬间原子冻结预留资金，按实际成交结算并自动退还余量，每次写入强制校验全部分录借贷和严格等于 `Decimal("0")`。
_Avoid_: Float balance column, in-memory-only margin lock

**Execution Outbox（幂等执行发件箱）**:
实盘下单前先持久化确定性 `clientOrderId` 与请求意图的本地事务队列；若网络超时或 5xx 返回 `UNKNOWN`，严禁直接重试下单，必须先按 `clientOrderId` 查询交易所普通单与条件单状态机确认真相后再恢复。
_Avoid_: Blind retry on timeout, non-deterministic order ID

**Execution Intervention（只减风险快速干预）**:
在交易员对活跃回合执行收紧止损、推保本、撤除入场挂单、按比例减仓或一键全平时使用的直达减风险命令通道；跳过 `Proposal Draft` 队列但强制校验风险单调不增、`commandId` 幂等与 `basedOnLedgerSeq` 防过期（`COMMAND_STALE`），绝对禁止 `EXTERNAL_AGENT` 调用。
_Avoid_: Risk-increasing shortcut, unguarded cancel-replace

**Trade Journal（交易行为与合规日志）**:
随每个 `Position Round` 完结自动记录的行为复盘账目，关联原始 `Proposal Draft` 与执行期间的 `Execution Intervention`，拆分按计划守规执行收益与人工越规/提前干预造成的 `R` 净值漏损。
_Avoid_: Freeform note without R attribution

**Six-Dimension Cost Waterfall（六维全成本归因瀑布）**:
回测与完结回合在账本层面严格满足的数学恒等拆解：`Net PnL ≡ Gross Theoretical PnL - Latency Drift - Slippage - Trading Fees + Net Funding - Liquidation Penalty`。
_Avoid_: Gross-only backtest return, unattributed fee estimate

**Backtest Job（全成本回测任务）**:
由研究工具异步调度、复用核心同源定仓/风控/两阶段账本与六条诚实仿真法则的历史事件驱动回测任务，显式支持 `availabilityMode: "event_clock" | "strict_pit"`（默认 `event_clock` 按收盘时刻加固定延迟推进并披露假设，`strict_pit` 缺实时录制覆盖时显式报 `STRICT_PIT_UNVERIFIABLE`），支持进度汇报、取消、多组手动参数对比、防过拟合样本外/Walk-Forward/邻域平坦度评估与图表逐笔复盘。
_Avoid_: Overfitted grid optimizer, optimistic same-bar fill

**Agent Historical Replay（Agent 历史盯盘回测）**:
在双时间防前视与同源风控/两阶段账本内核上按历史唤醒点（`cutoffTs`）由智能体逐步决策的事件驱动回测模式，与确定性基线共享 `availabilityMode: "event_clock" | "strict_pit"` 口径（`strict_pit` 缺实时覆盖时拒绝静默完成并报错 `STRICT_PIT_UNVERIFIABLE`），支持 `built_in_stochastic`（多轮蒙特卡洛分布与确定性基线 A/B 对照）、`external_mcp` 与 `llm_endpoint` 三种驱动、决策轨迹持久化于 `agent_replays.sqlite`（零密钥落盘），以及匿名脱敏下仅开放目标会话 3 个步进工具的硬隔离沙箱 MCP 端点（`/mcp?replaySessionId=<id>`）。
_Avoid_: Look-ahead LLM prompt backtest, unisolated replay MCP

**Latching Stop（单向停止）**:
允许外部智能体、风控熔断器或对账引擎单向触发系统进入停止保护态并锁死、但仅允许人工身份核实后手动解锁恢复的单向安全开关。
_Avoid_: Auto-recovery toggle

**Execution Seam（执行边界）**:
确定性核心内部托管风控校验、两阶段账本、仓位回合状态机、模拟/实盘适配器与外部对账的标准隔离边界（[ADR-0012](./docs/adr/0012-phase2-execution-risk-ledger-and-backtest.md)），支持通过显式开关在纯研究占位与完整二期执行引擎间切换。
_Avoid_: Ad-hoc exchange order call
