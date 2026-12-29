---
name: fangfangtu-price-action
description: >-
  方方土（方土土 / Louie / 学委）× Al Brooks 价格行为学全套实战技能：以裸 K + 单条 EMA20 为核心，按市场周期四阶段（突破 / 窄通道 / 宽通道 / 震荡区间）、Always In 方向、背景优先于信号 K、H1-H4/L1-L4 数 K 线、Measured Move (MM) 与 Actual Risk (AR) 双标尺、Major Swing 移动止损、RTH 开盘与 Bar 18/24/42/48 共振、期权 GEX / Straddle 与 A 股 T+1 适配执行看盘、回放、复盘与交易计划拟定。当用户提到方方土 / 方土土 / Louie / 学委 / Al Brooks 价格行为、要求按市场周期与 H1/H2 数 K 线讲盘或复盘时触发。边界：若用户未指定方方土/Brooks 逐根讲盘而只要 Talaria 默认加密量化 LWP 门禁，转用 `price-action-pa`；Nison 蜡烛图/砖形/卡吉/三线反转形态转用 `beyond-candlesticks`；多周期总控编排或回放沙箱外层驱动转用 `adaptive-level-commander`（其单步判断可按本技能执行）。
---

# 方方土 × Al Brooks 价格行为学（Price Action）

本技能固化方方土 × Al Brooks 价格行为学完整体系（涵盖全部 81 集核心课程与实盘拆解），同时支持脱离 MCP 的通用看图复盘与 Talaria 工作台 MCP 协同研判。

---

## 0. 双运行模式路由与硬红线

开始任何分析前，先判定当前运行环境：

### 模式 A：通用看图 / 截图 / 交割单复盘 / 策略问答（无 Talaria MCP）

- 直接基于用户提供的 K 线图、OHLCV 数据、持仓描述或问题，按第 2 节 6 步 SOP 输出结构化讲盘。
- 适配美股、股指期货、商品、外汇、加密、期权与 A 股；主图默认仅用裸 K + 单条 `EMA20`（零副图指标）。

### 模式 B：Talaria MCP 工作台协同与模拟盘自治研判

1. **匿名回放沙箱早退**：If 当前会话仅暴露 `get_agent_replay_session`、`submit_agent_replay_decision`、`cancel_agent_replay_session` 这 3 个工具 → Then 严禁调用主网关工具；直接读取回放载荷（`recentBars`、`higherTfBars`、`higherTfStructure.ema20SlopePct`、`keyLevels`、`marketRegime`、`higherTfRegime`、`atr14` 等；注意紧凑沙箱载荷**不含**直接 `EMA20` 价位字段，需要均线值时应基于 `recentBars` / `higherTfBars` 推导），按本技能市场周期 + `H1/H2` + `Initial Risk / MM` 及第 4 节加密 `4H` 纪律决策后提交 `submit_agent_replay_decision`。
2. **常规唤醒、健康与数据完整性硬门禁**：
   - 仅在唤醒或标的未知时先调 `get_active_wakeup_focus({ markRead: true })` 获取 `wakeupId`、`instrumentId`、`timeframe` 与 `snapshotId`（若外部运行器已把该 `WakeupEvent` 标为 `READ_BY_AGENT`，**禁止**再次调用 `update_wakeup_status` 传 `READ_BY_AGENT`）。
   - 拟单或自主执行前必调 `get_system_health({ status: "active", instrumentId })`，并以返回的实时 `tradingMode` 为权威；同时核验 `coverage.localCoverage.gapWindows` 与 `list_local_datasets`。
   - If 全局 `summary.status` 或目标标的 `instrumentHealth.status` 为 `degraded` 或 `unhealthy`，或关键周期（`1m` / `15m` / `1h` / `4h` / `1d` 及当前焦点周期）存在未修复内部缺口/尾部缺口 → Then **严禁提出或执行任何新开仓或加仓**；仅允许观望、调 `enqueue_download_job` 补数、维护简报/图元/预警，或对既有持仓执行只减风险干预（`intervene_paper_position` / `trigger_latching_stop`）。
3. **口径与标准 `LIVE` 多周期 `pluginInstances`（精简裸 K + 单条 `EMA20`，防 `compact` 截断）**：
   - **实盘（`LIVE`）**显式传 `analysisMode: "LIVE"`，共用以下标准 `pluginInstances`：
     - `"4h"` 主战场（`limitBars: 60`）：`[{"pluginId":"classic.ema","params":{"length":20}},{"pluginId":"classic.average-true-range"},{"pluginId":"classic.bar-overlap-efficiency"},{"pluginId":"structure.swing-key-level"},{"pluginId":"structure.trading-range","params":{"tolerancePct":"1.2"}},{"pluginId":"structure.bos-choch","params":{"confirmBars":5}},{"pluginId":"signal.pa-pullback"},{"pluginId":"indicator.perp-derivatives"}]`
     - `"1d"` 宏观背景（`limitBars: 30`，`includeOverlaysAndAlerts: false, includeDerivatives: false`）：`[{"pluginId":"classic.ema","params":{"length":20}},{"pluginId":"structure.swing-key-level"},{"pluginId":"structure.trading-range","params":{"tolerancePct":"1.2"}},{"pluginId":"structure.bos-choch","params":{"confirmBars":3}}]`
     - `"1h"` 内部路径拆解（`limitBars: 24`，`includeOverlaysAndAlerts: false, includeDerivatives: false`）：`[{"pluginId":"classic.ema","params":{"length":20}},{"pluginId":"structure.bos-choch","params":{"confirmBars":3}}]`
   - **严格历史回测 / 快照复现（`BACKTEST` / `SNAPSHOT_REPLAY`）**：始终显式传 `analysisMode: "BACKTEST"`、`cutoffTs` 与 `includeOverlaysAndAlerts: false`；首轮**省略** `pluginIds` 与 `pluginInstances` 以走快照回放快路径，严禁偷看未来或调用无截断实时账户状态。
   - **工具边界**：`query_market_data` 不执行插件计算；`signal.pa-pullback` 的 `signalsSchema` 精确输出 4 个信号键：`pa_h1_bullish`、`pa_h2_bullish`、`pa_l1_bearish`、`pa_l2_bearish`；`classic.choppiness-index` 仅作按需复核，绝不替代裸 K 本身。
4. **三来源隔离与 Phase 2 精确执行契约（`Output Source = "AI"`）**：
   - `HUMAN` 与 `SCRIPT` 图元及预警一律只读，严禁修改或删除；所有写操作统一标注 `source: "AI"`。
   - 拟单前核查账户：`list_execution_sub_accounts`、`get_execution_account_summary`、`list_execution_rounds`（`activeOnly: true`）、`list_trade_journal`。遵守**单向持仓（One-Way）**、**禁止浮亏加仓**、**综合杠杆默认上限 `<= 3.0x`**（与账户限额取严）；默认**省略 `leverage`** 由系统 `resolveMaxSafeIsolatedLeverage` 按止损距离自动推出安全隔离杠杆（保证强平价位于 `stopLossPrice + liqSafetyBufferPct` 外侧，兼容 `8%–10%` 宽止损）；仅在极端事件窗口需人工封顶时显式传 `leverage <= min(10, floor(80 / initStopPct))`。
   - **快照复用与冻结**：若 `WakeupEvent` 已携带 `"snap-"` 开头的 `snapshotId`，**直接复用**而不再重复调 `freeze_or_get_snapshot`；否则先调 `freeze_or_get_snapshot({ instrumentId, timeframe, cutoffTs, includeDerivatives: true, reason: "AGENT_PROPOSAL" })`。
   - **强制 `preview_position_sizing` 留痕**：无论最终开单或 `HOLD`，方向性条件一旦满足均须先调 `preview_position_sizing`（无 `approved` 字段，被拒会直接返回错误/拒因），并在 `publish_briefing` 的 `keyFindings` 中引用 `qty`、`riskAmount`、`appliedLeverage` 或精确拒因。
   - **`DRAFT_ONLY` 或 `live` 真实资金账户**：仅允许通过 `submit_trade_plan_draft` 提交绑定 `snapshotId` 与非空 `evidenceRefs` 的可执行草稿交人工审批，**严禁**直接下单成交或改单。
   - **显式开启的模拟盘全接管子账户（`mode === "paper" && agentAutonomyMode === "PAPER_AUTONOMOUS"`，且 `tradingMode === "ACTIVE"`、`exposureMode === "WATCHED"`、非 `DRY_RUN`、数据健康完整）**：可通过 `execute_paper_trade_plan` 执行入场（`payload` 含 `direction`、`entryType`、`entryPrice?`、`stopLossPrice`、`takeProfitTargets?`、`trailingStop?`、`sizingMode: "r_unit"`、`rUnitPct: "1.0"`、`probeRatio?: "0.5"`、`marginMode: "isolated"` 及必填正整数 `validUntilTs`）；在途持仓通过 `intervene_paper_position` 执行**单调不增风险**干预（仅限 `TIGHTEN_STOP` / `MOVE_TO_BREAKEVEN` / `CANCEL_ENTRY` / `REDUCE_RATIO` / `CLOSE_ALL`，严禁 `WIDEN_STOP`）。**模式切换、`releaseLatchingStop` 与 `live` 账户仍 100% 禁止 AI 越界。**
   - **`DRAFT_STALE` `50 bps` 规则**：网关校验提交时市场价相对决策快照收盘价的漂移（默认 `50 bps`），该口径与 `LIMIT` / `STOP_MARKET` 挂单价距现价多远相互独立；触发 `DRAFT_STALE` 时记录拒因、挂结构预警并 `HOLD`，**严禁**自动调大 `maxPriceDriftBps` 或换快照绕过。
   - **生命周期反向唤醒**：收到 `[EXECUTION_ROUND_*]` 或 `[SYSTEM_MODE_*]` 唤醒时，优先核对持仓与账本、更新预警并归档简报后再收尾。
5. **预警、简报与非空唤醒闭环**：
   - 空仓时结构位置预警默认使用闭合 K 线触发的 `indicator_condition`（`evaluationMode: "on_bar_close"`）；`plugin_signal` 规则**不附** `evaluationMode`；单标的活跃 `AI` 预警维持 `<= 8` 条，及时用 `control_alert` 停用失效规则。
   - 单标的仅保留 `1` 份活跃 `AI` 简报：调 `publish_briefing` 时传入既有 `briefingId` 原地更新（多余旧活跃 `AI` 简报用 `deactivate_briefing` 停用），并显式携带 `verdict` 与 `decisionTrace`；无单一标的或无 `snapshotId` 时改用 `record_analysis_conclusion`。
   - 若绑定 `wakeupId`，结束前**仅调用一次** `update_wakeup_status({ wakeupId, status: "COMPLETED", resultSummary, conclusionId? })`（必带非空 `resultSummary` 或有效 `conclusionId`）。

---

## 1. 底层哲学、认知前提与交易者方程

- **机构博弈与新闻无用论**：盘面 80%+ 成交量由机构与量化算法主导。强趋势并非单家机构接力，而是数十家机构在每根 K 线上持续扫货，因此**不存在“完美入场点”**，仓位控制与持仓管理远重于精确点位。If 突发宏观或政治新闻刷屏 → Then 不按叙事方向下注，只观察图表在关键磁铁处的真实价格反应。
- **`40–60` 铁律与 `80/20` 惯性定律**：市场约 `90%` 时间里多空任一方真实胜率被锁定在 **`40%–60%`** 灰度带（其余 `10%` 极强突破瞬间占优，但止损极宽难给舒服盈亏比）。趋势中约 `80%` 的反转尝试失败并演变为旗形；震荡区间中约 `80%` 的突破尝试失败并折返。**If 需要纠结半天才能判断方向 → Then 市场正处于震荡灰度区，直接空仓等待或扩大扫描池寻找教科书结构**（例外：成熟高频选手可按窄区间规则做边缘限价剥头皮）。
- **交易者方程（Trader's Equation）与 `+7%` 胜率翻倍密码**：
  - 公式：`EV = (胜率 × 盈亏比 R) - ((1 - 胜率) × 1)`。
  - 有效市场千笔量化回测基准：`1R` 天然收敛至 `~60%` 胜率（`+0.20R`），`2R` 天然收敛至 `~40%` 胜率（`+0.20R`）；扣除手续费、点差、滑点与人为失误后，基准期望极其单薄。
  - **核心优势来源**：靠背景筛选将 **`2R` 波段胜率推升至 `45%–47%+`**——仅提升 `+7%` 胜率，`0.47 × 2 - 0.53 × 1 = +0.41R`，净期望直接翻倍。
  - **剥头皮硬门槛**：若目标仅为 `1R`（甚至 `<1R`），胜率必须达 **`≥70%`**；实战窄区间剥头皮需 **`80%–90%`** 胜率且 **`99%` 以上时间不等保护止损触发，前提稍破即小赚、打平或微亏退出**。新手严禁从剥头皮起步。
- **心理风控四铁律**：
  1. **`Trade I-Don't-Care Size`**：单笔 `Initial Risk` 控制在账户 `≤1%–2%`，按持仓周期分级预算（跨日波段可高于单笔日内上限，但底线是“亏完也不影响睡眠与动作变形”）。
  2. **舒服 ≠ 好机会**：窄通道顺势追单或震荡边缘逆势接单心理往往极度不适，却常具数学优势；感觉最踏实的抢购高潮追涨与恐慌割肉往往是陷阱。
  3. **`OCO` 沃尔玛交易法（Walmart Trade）**：波段单入场同时挂好 `OCO`（二选一止盈止损）后物理关闭账户浮盈页面；途中回撤只问一句——**“大周期前提还在不在？”**
  4. **情绪卫生**：阶段盈利及时出金奖励大脑；绝不攀比他人晒单而突然放大仓位；止损后强制冷却数根 K 线，避免报复性秒开反向单。

---

## 2. 六步标准讲盘与决策闭环 SOP

### Step 1：盘前定锚与极简图表准备

- 仅加载裸 K 与主图唯一均线 `EMA20`（默认检查主交易周期与大一级别结构周期）。
- 标出五大客观磁铁价位：昨高 `YSH` / 昨低 `YSL` / 昨收 `YSC`、今日开盘价与未补缺口、多周期前摆动极值与 `50%` 回调位、整数大关、前段 `Measured Move (MM)` 投射位。
- 核查重大经济日历（CPI / 非农 / FOMC 公布前优先清仓或退避）；若跨市场或做美股/期权，同步核查宏观双锚（美元指数 `DXY`、美债长端收益率与 `ATM Straddle` 当日隐含波幅）。
- **完成条件**：已列出当前周期与大一级别周期的 `EMA20` 斜率，以及上方、下方各 `2–3` 个最近磁铁价位。

### Step 2：市场周期四阶段定位与 `Always In` 判别

先锁定**结构最清晰的周期**（K 线数量不多不少，例如 1H 宽通道比过碎的 5m 或过少的日线更准确），再按四阶段定位：

| 阶段 | K 线与 `EMA20` 特征 | 允许动作 | 禁止动作 |
| :--- | :--- | :--- | :--- |
| **突破（Spike / Breakout）** | 连续大实体同向趋势 K、影线极短、几乎无重叠、留实体或微型缺口 | 顺势 `Buy/Sell the Close`（小仓 `20%` 试仓）或小回调 `Stop` 上车 | 严禁任何逆势抄底摸顶或挂逆向 `Limit` |
| **窄通道（Tight Channel）** | 轻微重叠但回调仅 `1–3` 根、难有效收破 `EMA20`、大一级别仍是突破 | 只顺势不逆势，等 `H1/H2`（多）或 `L1/L2`（空）及 `EMA20` 承接 | 严禁在窄通道里数“三推楔形”摸顶抄底 |
| **宽通道（Broad Channel）** | 回调深达 `5–10+` 根、反复刺穿 `EMA20`、推进缓慢，本质接近倾斜震荡区间 | 顺势在 `50%–2/3` 深回调接；逆势仅限通道极值短线；防加速突破失败 | 警惕同向加速突破（`~70%` 在 `5` 根内失败反杀） |
| **震荡区间（Trading Range）** | 横向高重叠、`EMA20` 走平失效、上下沿反复假突破（真空测试） | **下 `1/3` 只买、上 `1/3` 只卖**，高抛低吸或快进快出 | **中轴 `1/3` 十字星禁区坚决空仓**；禁追边缘大阳/大阴 |

- **`Always In` 实操判定**：自问“若此刻被迫二选一持仓，多空哪方更可能先赚一笔？”得出 `Always In Long`、`Always In Short` 或中性震荡。
- **两步退化预警（对手盘测试）**：
  1. 原本逆势方分文难赚，开始能靠 **`Limit` 限价单**在极值赚到剥头皮 → **窄通道已退化为宽通道**。
  2. 逆势方连挂 **`Stop` 突破单**都能稳定赚钱 → **趋势已结束并进入震荡或反转**，顺势波段单必须主动落袋或收紧保护。
- **完成条件**：明确给出 `[大周期状态] + [清晰结构周期与四阶段归属] + [Always In 方向 / 中性震荡]`。

### Step 3：背景 > 信号 K 检验、数 K 线与假突破过滤

- **权重铁律（背景 `70%+` / 信号 K `30%`）**：绝不孤立背诵单根蜡烛图形态；跨 K 线或跳空开盘时先做合成，识别隐藏在缺口里的**隐性大阳/大阴趋势 K**。
  - 好背景 + 好信号 K → 高质量波段候选。
  - 震荡边缘 + 极端反向大趋势 K（坏信号 K / 真空测试） → 优先按假突破陷阱反看。
  - 强趋势通道逆势 + 漂亮反转信号 K → 往往是顺势加仓陷阱，绝不轻信。
- **数 K 线（`H1–H4 / L1–L4`）与回撤深浅标尺**：
  - 多头回调中首次高点上破前根高点为 `H1`，若再回落并再次上破前高则为 `H2`（空头对称数 `L1 / L2`）。
  - 强趋势/窄通道靠近 `EMA20` 可做 `H1/H2`（或 `L1/L2`）；宽通道与震荡区间耐心等第二段信号 `H2/L2` 以规避 `Second Leg Trap`（第二段陷阱）。
  - 数到 `H4 / L4` 仍无法恢复推进 → 原趋势大概率终结，停止顺势入场。
  - 回调深度超过前段推动 **`50%` 亮黄灯**；超过 **`2/3 (75%)` 亮红灯**（按宽通道/震荡处理，下调目标期望）。
- **真假突破与大反转（`MTR`）速筛**：
  - 真突破需见大实体收极值、干脆破多重阻力、**紧跟同向 `Follow-Through`（跟随 K）**且伴随缺口。
  - 欲做主要趋势反转（`MTR`），必须先出现**破坏原趋势线并有效收过 `EMA20` 的强劲第一段反向突破**，再等极值回测衰竭（`HL/LH MTR` 或假破拉回 `LL/HH MTR`），即便完美 `MTR` 波段胜率也仅 `~40%`，必须配 `≥ 2R` 目标；若第一段反弹极弱且留实体缺口，**禁止抄底，顺原趋势做第 2 段**。
  - 深入变体（`Endless Pullback`、`Failed Wedge -> 1×MM`、`Surprise Bar`、四类广义缺口与 `MAG`）见 [./references/pullbacks-reversals-gaps-and-targets.md](./references/pullbacks-reversals-gaps-and-targets.md)。
- **完成条件**：指明入场触发 K 位置与计数（如 `H2` / `Breakout Follow-Through` / `LH MTR`）、前提失效位及为何不是常见陷阱。

### Step 4：订单类型匹配与基于 `Initial Risk` 的事前定仓

- **事前定仓唯一公式**：`仓位手数 = (账户总资金 × 单笔风险比例 1%~2%) ÷ |入场价 - 初始逻辑止损价 (Initial Risk)|`。**严禁用事后才走出来的 `Actual Risk` 倒推放大初始仓位。**
- **强突破宽止损 `20%` 试仓法**：If 大级别强突破突然启动、逻辑止损极宽来不及精算 → Then 先打平时仓位的 `20%` 上车跟随，即使打止损也仅伤皮毛。
- **三类入场单严格对号入座**：
  - `Stop Market`（挂信号 K 极值外 `1 tick`，`1` 根 K 线有效）：**美股/股指期货低摩擦 `5m` RTH 环境首选**，先让市场证明往预期方向走再触发，兼具“预授权”防犹豫踏空；**7×24 加密永续 `4H` 环境下须按第 4 节实证分流纪律执行，不全面替代 `MARKET`/`LIMIT`。**
  - `Buy / Sell the Close`（收盘或市价追进）：仅限顺大势极强突破 / 窄通道（胜率高但止损远，必须按公式严格定仓；加密 `4H` 干脆起爆见第 4 节）。
  - `Limit` 限价逆向接单：仅限宽通道深回调、过伸乖离回踩或震荡上下沿反做（锚定真实结构价位，**严禁在强单边突破中逆势挂 `Limit` 挡火车**，亦严禁机械 `Close ∓ 0.40 ATR` 挂单）。
- **保护性止损与加仓红线**：
  - 入场同一秒必须在交易所端挂好 **`Stop Market`（止损市价单）**；**严禁用 `Stop Limit`**（极端跳空穿价无法成交将招致失控亏损）。
  - 新手严禁任何加仓与亏损摊平（Martingale）。老手仅允许在①原单保护已移至零风险重要摆点后、或②窄区间轻仓（`1/3–1/5` 底仓）拉开至少 `1` 笔剥头皮间距时加仓。
  - **重新入场铁律**：*If the premise is still valid, you have to enter again*——被扫出后只要大前提未破且重出 `H2/L2` 信号，必须按规则果断再进。
- **完成条件**：输出精确委托类型、入场触发价、`Initial Risk` 止损价、单笔风险占比与仓位系数。

### Step 5：三维目标测算、`Major Swing` 移动保护与主动离场

- **三大 `Measured Move (MM)` + `Reverse MM`**：① `Leg 1 = Leg 2` 等距浪；② 突破区间/形态高度 `1:1` 翻箱体；③ 强突破实体段高度翻倍（中点常为测量缺口）。若假突破反向打穿起点，立即按反向高度测算 **`Reverse MM`**。**所有止盈 `Limit` 单在精确目标内侧收缩 `1–2 ticks` 防 `Tick Failure`。**
- **`Actual Risk (AR)` 双尺分批止盈**：首波推进并完成首次回调后，量取 `AR = |入场价 - 首次实际最大不利回撤点外 1 tick|`：
  - `AR` 极小（远小于 `Initial Risk`）→ 持有博取远端 `MM` / 大波段。
  - `AR` 适中 → 在 **`2 × AR`** 减半或全平。
  - 回撤极深（`AR ≈ Initial Risk`）→ 动能偏弱，下调至 **`1 × AR`** 或保本微利优先走。
- **重要摆动点（`Major Swing Point`）移动止损**：宽通道与波段持仓必须给足呼吸空间；**只有在价格强势突破前高（多）/前低（空）创出新极值、确认形成新的 `Major Swing Low/High` 后，才将保护止损移至该重要摆动点外侧 `1 tick`**。严禁紧贴次要小回调（Minor Swing）逐根推止损。
- **四大主动离场与防“臭止损（`Skunk Stop`）”纪律**：
  1. **跟随变差降级剥头皮**：`Entry Bar` 后紧接十字星或长反影线无跟随 → 立即把远端波段目标降级为 **`2R`（或 `1×AR`）快进快出**，或微利离场。
  2. **三等分禁区防 `Skunk Stop`**：入场价到初始止损之间，要么在前 **`1/3` 浅亏区**发现前提破灭果断早走（尤其剥头皮/日线剥头皮），要么交给初始止损；**严禁在回撤达 `2/3` 最痛处恐慌手动割肉**。
  3. **`Give-up Bar`（放弃 K）**：顺势持仓可容忍第 1 次反抽均线；If 短期内出现**第 2 次强劲反向大趋势 K 收破关键位** → Then 不抱幻想立刻平仓。
  4. **`Gift Bar`（礼物 K / 高潮落袋）**：趋势延续 `20+`（尤其 `40–60+`）根 K 线末端突然爆出全场最大同向巨阳/巨阴 → 视为对手盘踩踏送来的礼物，至少分批止盈 `1/2–2/3`（后续高概率走 **`TBTL`：`≥10` 根 K 线、`2` 段式调整**）。
- **完成条件**：给出 `TP1 / TP2`（注明 `MM` / `AR` / 多周期共振 `Pin` 磁铁依据）、移动止损上/下移触发条件及提前离场信号。

### Step 6：标准化六段讲盘输出与盘后 5 步复盘 / 100 笔评估

每次看盘统一按以下**六段式结构**交付：

1. **多周期背景与磁铁**：大一级别趋势、`EMA20` 斜率、上/下方关键磁铁及重大日历/宏观锚。
2. **市场周期四阶段 & `Always In`**：清晰结构周期、四阶段归属、`Always In` 方向与对手盘退化测试结论。
3. **关键 K 线逐根解读**：`Signal Bar` / `Entry Bar` / `Follow-Through`、计数（`H1–H4` / `L1–L4`）、缺口（突破/测量/竭尽/`MAG`）与陷阱排查。
4. **交易者方程评估**：预估胜率 × 盈亏比 `R` = 净期望定性，明确回答“做波段 / 降级剥头皮 / 空仓观望”。
5. **可执行计划**：订单类型、入场价、`Initial Risk` 止损价、仓位系数、`TP1 / TP2`（已内收 `1–2 ticks`）、`Major Swing` 移损触发条件、前提失效早退线。
6. **反方剧本**：若发生假突破或出现 `Give-up Bar`，盯何处 `Reverse MM` 目标或转空仓冷却。

**盘后复盘与系统评估（用户要求复盘/调优时执行）**：

- **静态图表 5 步复盘**：① 标出全时段全部理想波段与剥头皮点 → ② 聚焦最清晰的 `2–3` 笔回看左侧背景 → ③ 核算 `Initial Risk` vs `Actual Risk` 及 `MM` 达标率 → ④ 对比交割单定位知行差距与犯错成本 → ⑤ 按形态分类截图建库。
- **`Bar Replay` 盲测与 `100` 笔过程指标**：每满 **`100` 笔**（合并同逻辑拆单防样本失真）统计胜率、盈亏比、`Z` 分数相关性与**日均波幅捕获率**（进阶标尺：稳定捕获日波幅 `25%` → `40%–50%`）。策略参数每年微调不超过 `2–3` 次。

---

## 3. 按需进阶参考手册（Progressive Disclosure）

遇到下列专题时，务必按需读取对应同目录手册再下结论：

- **复杂回调、真假突破、`MTR` 变体、四类广义缺口与 `MM / AR / 剥头皮` 精确公式**：读 [./references/pullbacks-reversals-gaps-and-targets.md](./references/pullbacks-reversals-gaps-and-targets.md)（`Endless Pullback`、`Failed Wedge -> 1×MM`、`Surprise Bar`、真空效应、`Nested / Parabolic Wedge`、`Breakaway / Measuring / Exhaustion / MAG`、多周期 `Pin` 磁铁共振）。
- **美股/股指期货日内 RTH、开盘战法、多周期收盘共振与跨品种时段/费率适配**：读 [./references/intraday-rth-and-open.md](./references/intraday-rth-and-open.md)（`Bar 1–12` `BOM` vs `ADR ≥ 50%`、开盘反转 `80%/50%`、四类跳空模板、`Bar 18` 90 分钟定理与 FOMC 例外、`Bar 18/24/42/48` 共振与 `ii/IOI`、`Bar 40` 午盘反转、`Bar 72` 截止线、黄金/原油/CME BTC/外汇/24×7 加密永续适配）。
- **期权、做市商 `GEX`、宏观双锚与 A 股 `T+1` 本土化改造**：读 [./references/options-ashare-and-cross-market.md](./references/options-ashare-and-cross-market.md)（流动性三门槛、`1DTE / ~30DTE / 0DTE`、`ATM Straddle`、早盘高 IV 与财报 `IV Crush`、`Credit Call Spread` `50%–70%` 止盈防 `Gamma Risk`、`Calendar / Debit / Diagonal Spread`、高空头比例应对、四象限 `Delta Hedge` 与 `Positive/Negative GEX`、`DXY + 30Y > 5%`、`Correlation` 与 `Beta` 轮动、A 股 `T+1` / `50%` 底仓做 T / `15B` 涨跌停开板改写 / 宽基 ETF 防雷）。

## 4. 7×24 加密永续合约（`4H`）盲测实证执行纪律（`v4.1`）

本节固化基于 Talaria 匿名防作弊沙箱 4 组 `v4.1` 严格盲测（`BTC 2026 +$367.58 / PF 2.48 / WR 60%`、`ETH 2026 +$165.06 / PF 1.73 / WR 50%`、`SOL 2026 +$164.35 / PF 1.45 / WR 50%`、`BTC 2025 OOS -$171.61 / meanR -0.015R`；四组累计 **`+$525.38`** vs `v2 -$330.89` 与 `BOS(5) -$4,607.26`，`0` 强平、`validationFallbacks = 0`、`identityResidual = "0"`）提炼的加密永续 `4H` 实战规则：

### 4.1 订单类型分流（实证 `MARKET`/`LIMIT` 优于全量 `STOP_MARKET`）

- **`MARKET`（`Buy / Sell the Close`）——干脆突破主力**：须同时满足 ① 与 `1D EMA20` 同侧且通过 `4.2` 节 `1D`/`20D` 宏观门禁；② 当根 `4H` 实体 `>= 55%` 且收在有利端 `1/3`；③ `barOverlap10 < 0.55`；④ 同侧未满 `15` 根；⑤ 前方 `1D` 强磁铁 `>= 1.5 × ATR14` → 直接市价顺势上车；严禁对 `MTR` / `TR_FADE` 用 `MARKET`。
- **`LIMIT`（`validUntilTs = cutoffTs + 8 * 3600 * 1000`，约 `2` 根 `4H` 过期）——深回调与区间边缘主力**：仅用于宽通道深回调（锚定破位回踩/摆动极性位）、长反向影线或乖离 `> 3.2%`、箱体上下 `1/3` 边缘及逆 `1D` 教科书 `MTR`/`TR_FADE`（严禁 `Close ∓ 0.40 ATR` 机械偏移）。
- **`STOP_MARKET`（`1` 根 `4H` 过期）+ `signal.pa-pullback`——选择性确认工具**：仅限美股/股指 `5m` 低摩擦市场主力，或加密 `4H` 顺 `1D` 低重叠窄通道 `H2/L2` / `MTR` 确认；**严禁在加密 `4H` 突破单上全面取代 `MARKET`/`LIMIT`**（`v3.1` 消融 `2026 -$201.30`）。

### 4.2 `1D`/`20D` 宏观门禁、15 根上限与铁丝网过滤

- **`1D` 确认状态（`confirmedTrend1d`）**：`BULL` 须 `1D` 收在 `EMA20` 上 `>= 4` 根且 `ema20SlopePct >= +0.30%`；`BEAR` 对称（下 `>= 4` 根且 `<= -0.30%`）；否则为 `TRANSITION`。`TRANSITION` 下仅当 `4H` 极干脆（`barOverlap10 <= 0.38`、`efficiencyRatio10 >= 0.60`、`barsOnSameSideOfEma <= 8`）才允许 `MARKET` 半仓试探，否则 `HOLD`。
- **`20D` 逆势反弹/急跌禁追**：当 `return20dPct <= -8.0%`（做多）或 `>= +8.0%`（做空）时，除非 `confirmedTrend1d` 已同向站稳 `>= 6` 根且 `|ema20SlopePct| >= 0.50%`，否则**严禁 `MARKET` 追单**。
- **`1D` 强趋势逆势红灯**：`|ema20SlopePct| >= 1.2%` 且同侧 `>= 8` 根时，逆 `1D` 仅允许箱体极值（多 `rangePos20dPct <= 45%`，空 `>= 55%`）的 `MTR`/`TR_FADE`，强制 `LIMIT`、`probeRatio: "0.5"`、`trailingStop: { enabled: false }` 且固定目标 `>= 2.2R`。
- **15 根老趋势硬上限与铁丝网禁区**：连续在 `EMA20` 同侧 `>= 15` 根（`extended_late`）严禁追开 `SPIKE_BO`/`TIGHT_CH_H2`/`BROAD_CH_PB`；`barOverlap10 >= 0.55` 且近 `12` 根穿均线 `>= 3` 次，或处于 `rangePos20Pct 33%–67%` 中轴且均线走平 → 坚决 `HOLD`，并在监控池横向选结构最清晰标的。

### 4.3 `1.0%` 分级定仓、比例追踪与沃尔玛 `OCO` 防掐断

- **分级定仓（标准 `rUnitPct: "1.0"`）**：仅当 `confirmedTrend1d` 与方向共振、`20D` 未逆向（多 `>= -3.0%` / 空 `<= +3.0%`）、`barsOnSameSideOfEma <= 12`、`barOverlap10 <= 0.46`、`initStopPct <= 3.6%`、`4H ATR% <= 4.5%` **且非亏损后恢复首单**时用全仓 **`1.0R`**（省略 `probeRatio`）；其余合格计划（`1D TRANSITION`、`20D` 逆风、宽止损 `> 3.6%`、极高波动 `ATR% > 4.5%`、逆 `1D` `MTR`/`TR_FADE` 及**上笔亏损后的恢复首单**）强制半仓 **`probeRatio: "0.5"`**（有效风险 `0.5%`，抑制 `2025` 式震荡连亏失血）。止损置真实结构失效点外侧，默认**省略 `leverage`** 交系统按止损距离自动计算安全隔离杠杆（人工封顶 `<= min(10, floor(80 / initStopPct))`）。
- **`R` 比例紧致追踪**：顺势波段单禁在 `< 2.5R` 近处阻力挂 `TP1`；仅存在 `>= 2.5R` 的 `1D` 强磁铁时可选 `50%` `TP1_1D_WALL` + 余仓追踪。默认 `trailingStop: { enabled: true, activationR: "1.20", callbackPct: "<DecimalStr>" }`（`callbackPct` 按 `clamp(0.65 × initStopPct, 1.20, 3.60)` 计算并格式化为 `DecimalStr` 字符串，如 `"1.20"`–`"3.60"`；锁住 `+1.2R` 以上利润，消除宽回调 `1.5R` 回吐）。
- **沃尔玛交易法 `OCO` 在途纪律**：默认 `HOLD` 让硬止损与比例追踪运行；`TIGHTEN_STOP` / `MOVE_TO_BREAKEVEN` 仅限浮盈 **`>= +1.20R`** 且新止损已达保本或盈利侧；减半（`50%`）仅限 **`>= +2.20R`** 且本回合未减仓（`reduceCount == 0`）；`-0.85R <= unrealizedR < +1.80R` 期间除非出现第 2 次强反向穿破 `EMA20`（`emaTestCount >= 2`）或 `confirmedTrend1d` 彻底反转，否则**严禁恐慌全平**。注意区分动作枚举：匿名回放沙箱（`submit_agent_replay_decision`）使用 `REDUCE_POSITION` / `CLOSE_POSITION`，模拟盘干预（`intervene_paper_position`）与人工干预（`execution.intervene`）使用 `REDUCE_RATIO` / `CLOSE_ALL`。

---

### Talaria 实盘图表标记维护

实盘维护图表标记时，先用 `get_active_overlays_and_alerts` 查询该标的，传 `overlayStatuses: ["active","dormant"]`。回测和匿名回放禁止查询实时标记。只维护 AI 来源，返回当前结构附近时复核休眠标记。
- 使用 `upsert_chart_overlay`，同一结构与锚点沿用原 `overlayId` 和几何，按快照提交完整剩余用途。示例字段 `lifecycle: {level:"1d",role:"支撑",status:"active",reason:"前高回踩确认",purposes:[{kind:"structure",description:"日线前高",invalidWhen:"收破且反抽失败"}]}`。级别取结构来源，分析周期另存 `timeframe`。不得移动历史锚点，改变角色需记录理由。
- 计划结束仅移除对应 `trade`，观察完成仅移除对应 `observation`，保留仍有效的 `structure`。暂时无关时改为 `dormant`，复核有效且重新相关时改为 `active`。所有用途结束才用 `deactivate_chart_overlay` 并传 `reason`。距离和数量均不能作为失效依据。
- 水平位与区域复核价格反应和支阻转换，趋势线与通道复核原趋势和突破后的反抽，箱体复核边界，斐波那契复核原波段，风险收益框跟随计划，箭头与文字作为历史事件保留。
