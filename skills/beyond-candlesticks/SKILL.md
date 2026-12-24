---
name: beyond-candlesticks
description: >-
  《日本蜡烛图技术新解（典藏版）》专属读盘与交易纪律技能（Steve Nison）。仅在显式使用 Steve Nison 日本蜡烛图形态（signal.candlestick-patterns）、合成非标准蜡烛线（Blended Candles）、横盘实体群组对比、长实体 50% 区间与窗口（structure.nison-zones）、差异指数（classic.disparity-index）或三线突破/Renko/Kagi 新价图做研判与止损审查时使用；若需要消费 indicator.market-regime 执行跨周期动态权重调度与自适应跟踪总控，请使用 adaptive-level-commander；通用裸 K、道氏结构、1-2-3/2B 扫损与波段价格行为（PA）请改用 price-action-pa。
---

# 日本蜡烛图技术新解 · Talaria 协同研判技能

本技能将《日本蜡烛图技术新解（典藏版）》的核心方法论沉淀为外部 Agent 通过 Talaria MCP 运作的标准流程：**先见林（宏观过滤）→ 再见树（微观破译）→ 严守第 4 章交易纪律门禁 → 输出“有图有解释”的简报与 AI 图表标绘**。（**可选协作**：若同时安装并需要按不同时段 K 线物理特征自动调权并在多策略间实时切换，可搭配 `adaptive-level-commander`；本技能单装可独立完整使用。）

---

## 0. 数据边界、来源隔离与 ADR-0012 Phase 2 协同边界

1. **按运行模式与唤醒状态分流读取上下文（严禁无条件必传 `pluginIds`）**：
   - **未知标的唤醒**：先调用 `get_active_wakeup_focus({ markRead: true })` 获取 `wakeupId`、`instrumentId`、`timeframe` 与 `snapshotId`，**再**调用 `get_system_health({ status: "active", instrumentId })` 核验全局与目标标的健康状态；已知标的则先调用 `get_system_health({ status: "active", instrumentId })`。
   - **普通分析 / 实盘（`LIVE`）**：未配置插件默认关闭。按默认参数补算传 `pluginIds`；需要指定非默认参数（如 `structure.bos-choch` 的 `confirmBars: 3`、`indicator.kagi-state` 的 `reversalMode: "percent", reversalPct: "3"`、`indicator.renko-state` 的 `brickMode: "atr", atrLength: 14, atrMult: "2.0"` 等）必须传完整 `pluginInstances`（`[{ pluginId, instanceId?, params }]`）；两者同传时 `pluginInstances` 优先。`query_market_data` 仅返回 K 线与衍生品，不算插件计算。返回后须核对 `plugins.instances` / `plugins.seriesByPlugin` / `plugins.seriesByInstance` / `plugins.signals` / `plugins.warnings`，缺失或报错须如实报告不可用。
   - **历史快照复现 / 严格回测（`BACKTEST`）**：复现已有冻结快照时**先不传 `pluginIds` / `pluginInstances`**，核对返回 `plugins.source === "SNAPSHOT_REPLAY"` 与 `plugins.parameterSource`（`SNAPSHOT_CONTEXT` vs `CURRENT_CONFIG_FALLBACK`）；若另行传参补算（触发 `CORE_COMPUTE`），必须单列说明，不可声称复现了原快照参数。
   - **覆盖度与周期参数口径**：所有工具调用中的 `timeframe` 参数必须使用**小写**（`"1d"` / `"4h"` / `"1h"` / `"15m"` / `"1m"`）；同步核验响应中的 `dataHealthNotice` 与 `coverage`（`coverage.localCoverage.gapWindows` 与 `coverage.missingRanges`，必要时核对 `list_local_datasets`）。普通 `get_aggregated_context` 不自动冻结快照，落图或发布 `publish_briefing` 前需先调用 `freeze_or_get_snapshot({ instrumentId, timeframe, cutoffTs })` 获取 `snapshotId`（无快照改用 `record_analysis_conclusion`）。
2. **严格遵守 `LIVE` vs `BACKTEST` 口径**：
   - 无 `wakeupId` 且省略 `analysisMode` 时网关会默认按 `LIVE` 执行（**即使传入了历史 `cutoffTs`**）。跨周期调用 `get_aggregated_context` 或 `query_market_data` 必须始终显式携带 `analysisMode: "BACKTEST"` 与原 `cutoffTs`（或沿用受限的 `BACKTEST` `wakeupId`）；
   - 在 `BACKTEST` 模式下，严格遵守 `tsAvailable <= cutoffTs`，传 `includeOverlaysAndAlerts: false`，严禁补调无时间截断参数的 `get_active_overlays_and_alerts` 或当前账户状态作为历史证据；只基于截断前已闭合数据与插件快照输出结论。
3. **严格遵守三来源隔离（`Output Source`）**：
   - 只读 `HUMAN` 与 `SCRIPT` 图层/预警；任何新建标绘、简报与跟踪预警统一走 `source: "AI"`（`upsert_chart_overlay`、`publish_briefing`、`upsert_alert`），绝不覆盖或删除 `HUMAN` / `SCRIPT` 内容。
   - **全场景结论留存与唤醒非空闭环**：每次分析结束均需持久化最终分析结论——单标的且具快照时调用 `publish_briefing`（自动镜像进入不可变结论库），跨标的、全市场、观望停手或无快照场景调用 `record_analysis_conclusion`；若基于 `WakeupEvent` 完成分析，结尾调用 `update_wakeup_status({ wakeupId, status: "COMPLETED", resultSummary, conclusionId? })` 并提供非空 `resultSummary` 或有效 `conclusionId`（空完成默认被拒绝，除非显式 `closeWithoutConclusion: true`）。
4. **ADR-0012 Phase 2 协同执行、健康降级门禁与风控红线**：
   - 如需对接模拟盘或实盘账户，可先通过 `get_execution_account_summary`、`list_execution_rounds`、`list_trade_journal` 核查账本与持仓，在系统与标的健康且无缺口时通过 `preview_position_sizing` 校验 `1R` 仓位，并通过 `submit_trade_plan_draft` 提交绑定 `snapshotId` 的 `trade_plan` 草稿等待 `HUMAN` 审阅批准；亦可调用 `submit_backtest_job` / `create_agent_replay_session` 执行全成本或沙箱回测。
   - **网络/健康降级与缺口期禁新开仓硬门禁**：拟单或自主开仓前必须核验 `get_system_health({ status: "active", instrumentId })` 及 `dataHealthNotice` / `coverage`。一旦处于 `degraded` 或 `unhealthy`（或 `pauseAlerts === true` / `degradedNotice` 非空），或关键周期存在未修复缺口/实盘未同步尾部缺口，**一律禁止新开仓/加仓**（`preview_position_sizing`、`submit_trade_plan_draft`、`execute_paper_trade_plan` 均被硬拦截并记入 `DENY` 审计），仅允许观望（发简报/标绘/预警）、触发 `enqueue_download_job` 增量补齐，或在受控 `PAPER_AUTONOMOUS` 模拟子账户执行只减风险干预（`intervene_paper_position`：`TIGHTEN_STOP` / `MOVE_TO_BREAKEVEN` / `CANCEL_ENTRY` / `REDUCE_RATIO` / `CLOSE_ALL`）及单向急停 `trigger_latching_stop`；待恢复 `healthy` 且缺口补齐后再恢复开仓。
   - **绝对禁止越界**：AI（`EXTERNAL_AGENT`）在 `live` 或 `DRAFT_ONLY` 模式下严禁直接下单、自批草稿或执行人工 `execution.intervene`、`WIDEN_STOP` 及解除 `Latching Stop`。（**可选协作**：跨周期动态气候权重切换与沙箱回放流程可参考 `adaptive-level-commander`。）

---

## 1. 第一步：宏观定局（见林）

先读取大周期与宏观滤噪工具，禁止脱离宏观背景单独看单根 K 线；在加密永续合约中，**统一以 `4H` 作为默认核心执行周期**，`1D` 主管大势锚定及 `Disparity` / `Renko(2×ATR)` 长波段趋势，`1H` 仅建议配合高滤噪的 `Renko(2.0×ATR)` 趋势翻转（其余 `1H` 形态及全部 `15m` 信号严禁独立裸跑开单）：

1. **大周期趋势与宏观定锚（工具传参小写 `"1d"` / `"4h"` / `"1h"`）**：
   - 参考短线 `5 / 9 / 25`、中长线 `75 / 200` 及周线 `13 / 26` 均线位置与黄金/死亡交叉方向；
   - **最佳蜡烛信号过滤器**：将 **`1D structure.bos-choch`（`confirmBars: 3`）** 或 **`1D indicator.kagi-state`（`reversalMode: "percent", reversalPct: "3"`，十进制字符串）的 `yang / yin` 状态** 作为日线级多空总开关——统计上单根蜡烛形态本身并无稳定正收益，必须处于 `1D` 顺势结构下才具备正期望。
2. **三大新价图状态（见林定趋势与移动止盈防线）**：
   - 读取 `indicator.three-line-break`（推荐重点消费 **`tlbReversalLevel` 作为动量/突破策略的移动止盈防线**，例如叠加 `3×ATR` 构成混合追踪停损；真实信号名为 `tlb_turn_bullish` / `tlb_turn_bearish` 与极值信号 **`tlb_extreme_overbought` / `tlb_extreme_oversold`**。**加密永续特殊纠偏**：连出 `8~10` 根同色线 `tlb_extreme_overbought` / `tlb_extreme_oversold` 代表强势动量加速而非机械抄顶/抄底依据，严禁见极限连柱直接逆势做空/反手，只用于停止追高并收紧移动止损）；
   - 读取 `indicator.renko-state`（**默认 `brickMode` 为 `"percent"`**；使用 ATR 模式必须显式传 **`brickMode: "atr", atrLength: 14, atrMult: "2.0"`**，且 `atrMult` 必须是十进制字符串 `"1.5"`–`"2.0"` 而非数值；`4H` 取 `"1.5"`–`"2.0"`、`1D` 与 `1H` 取 `"2.0"`，顺真实翻转信号 **`renko_white_brick_buy` / `renko_black_brick_sell`** 方向趋势跟随；横向盘整期降权避免反复磨损）；
   - 读取 `indicator.kagi-state`（粗阳 `yang` / 细阴 `yin` 状态、`4H` 推荐显式传 **`reversalMode: "percent", reversalPct: "2"`–`"3"`**（十进制字符串）趋势跟随，兼顾最新肩/腰水平线、**前长钥匙线 50% 中点**、双窗顶/底与 `9` 肩/`9` 腰警戒；`1D` `"3"` Kagi 为优质日线状态过滤器）；
   - **债市 / 收益率品种特殊规则**：若标的为债券收益率类，新价图信号反向解读（黑线=收益率跌=债价涨=看多）。
3. **差异指数 / 偏离指数（`classic.disparity-index`）**：
   - **加密永续顺势解读（关键纠偏）**：在比特币等高动量永续合约上，差异指数上穿 `95%` / 下穿 `5%` 滚动置信带**不是传统均值回归反向做空/抄底信号**（机械逆势反做呈显著负期望）；当与 **`1D structure.bos-choch(confirmBars: 3)` 同向顺风** 时，属于核心的**动量突破加速延续信号**（配合宽 ATR/吊灯移动止损持有主升浪）；
   - **背离用途**：价格新高但差异指数峰值走低构成顶背离（新低对称），仅作**收紧保护、减仓锁利或停止加仓**信号，不可直接当作逆势重仓开仓信号。
4. **市场结构与 Nison 区间交易方向（突破优于被动反手）**：
   - 检查 `structure.nison-zones`（尚未被收盘价完全穿透的**长白/长黑 50% 支撑阻力带**与可选**窗口**）：在加密永续中，收盘实体确认**有效突破 Nison Zone（配合 `4H` 非铁丝网天气 `overlap < 0.55`、`chop < 52–55`）**的顺势延续期望显著优于在区间边缘被动挂“触碰反手”（`touch_bounce` 长期偏负期望）；
   - 结合 `structure.swing-key-level` / `structure.fvg` 等结构执行**极性转换原则**：旧支撑被收盘跌破转为新阻力，旧阻力被收盘突破转为新支撑。

---

## 2. 第二步：微观动态破译（见树）

宏观格局清晰后，对焦点区间或选中 K 线执行机器插件无法替代的语境分析：

### 2.1 合成蜡烛线（Blended Candles）——破译非标准形态

针对关键结构位附近的 `2~5` 根非标准组合 K 线，手算合成单根等效蜡烛：
- `Open = 首根开盘价`
- `High = 全组合最高价`
- `Low = 全组合最低价`
- `Close = 末根收盘价`

将合成结果对照标准单根原型（锤子线、流星线、长白/长黑实体、十字星），判断多空真实战果是否等价于变体启明星/黄昏星/吞噬。

### 2.2 横盘区实体群组对比（Consolidation Body Group Comparison）

对当前横向盘整区间的连续 `N` 根闭合 K 线（例如最近 `6~15` 根）逐一统计：
- 阳线数量 vs 阴线数量；
- 阳实体总长度 `Σ|C - O| (white)` vs 阴实体总长度 `Σ|C - O| (black)` 及各自占比；
- **结论用途**：在突破发生前，提前透视盘整区间内部潜藏是多头蓄势（白实体多且长）还是空头派发（黑实体多且长）。

### 2.3 细微形态语境与中西工具共振

读取 `signal.candlestick-patterns` 与 `signal.record-sessions` 的信号及 `metadata`（`patternFamily`、`confirmationState`、`invalidationPrice`、`trendContext`、`extraNote`）；**核心前提**：裸版 `signal.candlestick-patterns` 信号在无宏观滤网时独立期望为负，**必须叠加大周期结构锚定（`1D indicator.kagi-state`，`reversalMode: "percent", reversalPct: "3"`；或 `1D structure.bos-choch`，`confirmBars: 3`）与关键结构位置**才允许进入候选项：
- **吞噬分化（`sideways_risk` / `after_doji`）**：长实体吞噬极小实体反转最强，十字星后空头吞噬尤为看空；若两根实体长度相近，提示行情往往转为**横盘**而非立即单边反转；
- **包孕分化（`harami_mid` / `harami_high` / `harami_low`）**：第二根位于母线中点易反转；位于母线上端（高价包孕）或下端（低价包孕）更易演变为横向盘整；突破母线高低点延续原趋势；
- **酒田骨架极值（`signal.record-sessions`）**：连创新高/新低达 `8~10` 根时提示**停止追涨杀跌、优先保护既有利润或减仓锁利，严禁机械当作逆势重仓反手开仓信号**；
- **中西共振**：识别锤子线是否同时构成**西方弹簧线**（跌破支撑后迅速弹回）、流星线是否刺穿阻力形成**上插线**，以及双顶（镊子顶）/ 三佛顶底（头肩）形态验证。

---

## 3. 第三步：第 4 章交易纪律与《三猿金钱录》门禁（输出前强制核对）

**任何研判结论输出前，必须逐条通过以下 5 项硬性门禁；任一项不满足时，必须显式降级或建议观望：**

1. **位置优先于形态**：形态出现在横盘中位或远离关键支撑阻力、或逆 `1D kagi-state` / `1D bos-choch` 裸发时，直接标为低价值噪音。
2. **顺大势开新仓，逆大势仅收紧跟踪或保护**：
   - 当大周期均线与新价图趋势向上时，顶部看跌蜡烛或 `8~10` 连柱极值信号**优先建议多单部分减仓、将移动止盈收紧至 `tlbReversalLevel` 或 `3×ATR` 吊灯止损**（避免因单根逆向 K 线惊慌全平而过早丢掉主趋势，也绝不顺口鼓动逆势重仓做空；下降趋势对称）。
3. **盈亏比与“8级地震”盘面体检**：
   - 借助前期关键位、趋势线、双顶量度幅估算第一目标空间，或对动量突破单明确配置 ATR / 新价图移动止盈追踪规则；若处于盘整撞墙区间且盈亏比不佳，**必须明确建议观望**；
   - 将“8级地震”剧烈双向洗盘量化为：`classic.bar-overlap-efficiency` **`overlap >= 0.55`** 或 `classic.choppiness-index` **`chop > 61.8`** 且无明确突破方向，**触发停手红灯，明确建议观望**。
4. **严格止损、移动追踪与市场变色龙证伪价**：
   - 每一份分析**必须给出一个明确的收盘证伪价格或移动止盈防线**（如乌云盖顶/吞噬高点之上、锤子低点之下、长白 50% 底端、`indicator.three-line-break` 的 `tlbReversalLevel` 或 `3×ATR` Chandelier 线），并说明“一旦以**收盘价**突破该临界位，原判断立即作废”；
   - 对锤子线、三线突破或 Nison Zone 突破入场场景，顺势突破按初始 ATR 保护 + 移动止盈控制回撤，反向形态则坚持轻仓试探、等结构确认再加码。
5. **《三猿金钱录》核查**：
   - **不见邪**：单边趋势极值中保持反向反转警惕；
   - **不听邪**：不直接按消息做多空，而是检查放量或催化下市场是否出现**“该涨不涨 / 该跌不跌”**的反应背离；
   - **不言邪**：保持客观独立依据数据研判，不迎合主观预设方向。

---

## 4. 第四步：标准输出与落图规范（“有图有解释”）

分析完成后，**文字简报与图上 `AI` 标绘必须成对出现**，做到“图上有标线、文字有图解”：

### 4.1 必须配套落图的 `AI` 图表标记（`upsert_chart_overlay`）

- 普通 `get_aggregated_context` 不会自动冻结快照；落地 `upsert_chart_overlay` 或 `publish_briefing` 前若无可用快照，须先调用 `freeze_or_get_snapshot({ instrumentId, timeframe, cutoffTs })` 获取 `snapshotId`（无快照场景改为调用 `record_analysis_conclusion`）；
- 至少落地 **1 条收盘证伪警戒线**（`kind: "key_level"`，标题简明标出证伪语义，如 `AI 证伪位：收盘破位作废`）；
- 若使用了合成蜡烛线或横盘多空区，可补充 1 个对应区间框（`kind: "zone"`）或在触发 K 线处加简短 `annotation`（如 `3根合成=流星线`）；
- 若结合 `1D` 结构确认并满足入场条件，先以 `preview_position_sizing` 校验 `1R` 风险后通过 `submit_trade_plan_draft` 提交带顶层 `instrumentId`、`snapshotId`、`title`、`rationale`、`evidenceRefs`、`payload` 的交易计划草稿供人工确认；
- 必要时通过 `upsert_alert` 挂出 1 条跟踪预警（若使用 `kind: "plugin_signal"`，每条规则只接受 `{ kind: "plugin_signal", pluginId, signalName }` 单一信号名，不附 `evaluationMode`——该字段仅属 `indicator_condition`）。

### 4.2 `publish_briefing` 简报标准模板

> 单标的具备 `snapshotId` 的分析优先使用 `publish_briefing`（网关会自动同步镜像一条只追加 `Analysis Conclusion` 到不可变历史归档，不受后续清除 AI 图元影响）；若为纯观望停手、多标的横向对比或无快照场景，改为调用 `record_analysis_conclusion`。历史研判可通过 `list_analysis_conclusions` 或 `list_briefings({ includeInactive: true })` 回看。

```markdown
### 1. 宏观格局（见林）
- **趋势与新价图**：[大周期均线 / TLB / Renko / Kagi 当前方向与反转防线价格]
- **差异指数与骨架**：[Disparity 读数、是否触及 95% 置信带/背离、迭创新高(低)计数]
- **关键防线**：[未失效长实体 50% 区 / 极性转换关键位]

### 2. 微观图解与破译（见树 · 有图有解释）
- **选区合成蜡烛线（如适用）**：
  ```text
  [源 K 线简图]  K1(阳) + K2(小阴) + K3(长上影)  ==合成==>  [等效单根：长上影流星线]
  Open=...  High=...  Low=...  Close=...  → 结论：高位抛压沉重
  ```
- **实体群组对比（横盘区如适用）**：近 N 根 阳 X 根 / 阴 Y 根，多空实体长度占比 AA% : BB%。
- **形态与语境辨析**：[确认状态 confirmed/candidate + 等长/位置分化 + 中西共振]

### 3. 第 4 章交易纪律门禁
- [ ] **顺势/逆势定性**：[顺势候选 / 仅限平仓或对冲]
- [ ] **盘面与盈亏比**：[是否 8 级地震震荡；目标空间 vs 止损距离]
- [ ] **《三猿》反应核查**：[放量滞涨 / 该跌不跌等异常检查]
- [ ] **市场变色龙收盘证伪位**：**`[精确价格]`**（已在主图以 AI 标记标出；**收盘价**穿透即作废）
```

### Talaria 实盘图表标记维护

实盘维护图表标记时，先用 `get_active_overlays_and_alerts` 查询该标的，传 `overlayStatuses: ["active","dormant"]`。回测和匿名回放禁止查询实时标记。只维护 AI 来源，返回当前结构附近时复核休眠标记。
- 使用 `upsert_chart_overlay`，同一结构与锚点沿用原 `overlayId` 和几何，按快照提交完整剩余用途。示例字段 `lifecycle: {level:"1d",role:"支撑",status:"active",reason:"前高回踩确认",purposes:[{kind:"structure",description:"日线前高",invalidWhen:"收破且反抽失败"}]}`。级别取结构来源，分析周期另存 `timeframe`。不得移动历史锚点，改变角色需记录理由。
- 计划结束仅移除对应 `trade`，观察完成仅移除对应 `observation`，保留仍有效的 `structure`。暂时无关时改为 `dormant`，复核有效且重新相关时改为 `active`。所有用途结束才用 `deactivate_chart_overlay` 并传 `reason`。距离和数量均不能作为失效依据。
- 水平位与区域复核价格反应和支阻转换，趋势线与通道复核原趋势和突破后的反抽，箱体复核边界，斐波那契复核原波段，风险收益框跟随计划，箭头与文字作为历史事件保留。
