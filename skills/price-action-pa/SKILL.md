---
name: price-action-pa
description: >-
  加密永续合约「裸 K 与价格行为（PA）」默认波段研判技能（整合道氏收盘定锚、1-2-3 / 2B 反转、二次测试箱体、LWP 最后批发价与永续插针核验）。当使用 Talaria MCP 进行通用裸 K 量化读盘、1D→4H→1H 三周期分层分析、下级周期拆路径验真、铁丝网震荡天气停手判定、流动性扫损回收（signal.liquidity-sweep）或交易计划门禁审查时使用；若需要消费 indicator.market-regime 按不同行情周期自适应切换战术与分步出场总控，请使用 adaptive-level-commander；若显式要求 Steve Nison 日本蜡烛图形态、合成蜡烛、差异指数或三线突破/Renko/Kagi 新价图，则改用 beyond-candlesticks。
---

# 裸 K 与价格行为（PA）· Talaria 波段研判技能

本技能沉淀 **Method 1：裸 K 与价格行为（PA）** 通过 Talaria MCP 协作的完整波段研判标准：**三周期分层（不投票）→ 盘面“天气”停手门禁 → 四步量化读 K 与拆小周期验路径 → 道氏 1-2-3 / 2B 扫损与永续插针核验 → LWP ≥2R 拍板门禁 → “有图有解释”成对落图**。（**可选协作**：若同时安装并需要按实时市场状态与 `BFTR` 在多周期与 PA/Nison 策略间自适应调度权重与分步出场，可协同参考 `adaptive-level-commander` 技能；本技能单装可独立完整使用。）

---

## 0. 数据边界、三来源隔离与 ADR-0012 Phase 2 协同边界

1. **按运行模式与唤醒状态分流读取上下文（严禁无条件必传 `pluginIds`）**：
   - **未知标的唤醒**：先调用 `get_active_wakeup_focus({ markRead: true })` 获取当前聚焦 `wakeupId`、`instrumentId`、`timeframe` 与 `snapshotId`，**再**调用 `get_system_health({ status: "active", instrumentId })` 核验全局与目标标的健康状态；已知标的则先调用 `get_system_health({ status: "active", instrumentId })`。
   - **普通分析 / 实盘（`LIVE`）**：未配置插件默认关闭。按默认参数补算时传入 `pluginIds`；需要指定非默认参数（如 `structure.bos-choch` 的 `confirmBars: 5`、`signal.liquidity-sweep` 的 `requireChochOnly: true`、`structure.trading-range` 的 `tolerancePct: "1.2"`、`indicator.kagi-state` 的 `reversalMode: "percent", reversalPct: "3"`、`indicator.renko-state` 的 `brickMode: "atr", atrLength: 14, atrMult: "2.0"` 等）必须传入完整 `pluginInstances`（`[{ pluginId, instanceId?, params }]`）；两者同传时 `pluginInstances` 优先。`query_market_data` 仅返回 K 线与衍生品，不算插件计算。返回后须核对 `plugins.instances` / `plugins.seriesByPlugin` / `plugins.seriesByInstance` / `plugins.signals` / `plugins.warnings`，缺失或异常须如实报告不可用。
   - **历史快照复现 / 严格回测（`BACKTEST`）**：复现已有冻结快照（如唤醒携带 `snapshotId`）时**先不传 `pluginIds` / `pluginInstances`**，核对返回 `plugins.source === "SNAPSHOT_REPLAY"` 与 `plugins.parameterSource`（`SNAPSHOT_CONTEXT` vs `CURRENT_CONFIG_FALLBACK`）；若后续另行传参补算（触发 `CORE_COMPUTE`），必须单列说明为二次补算，不可声称复现了原快照参数。
   - **覆盖度与周期参数口径**：所有工具调用中的 `timeframe` 参数必须使用**小写**（`"1d"` / `"4h"` / `"1h"` / `"15m"` / `"1m"`）；同步核验响应中的 `dataHealthNotice` 与 `coverage`（`coverage.localCoverage.gapWindows` 与 `coverage.missingRanges`，必要时核对 `list_local_datasets`）。普通 `get_aggregated_context`（无唤醒冻结快照时）不会自动冻结快照，画图/发简报前需先调用 `freeze_or_get_snapshot({ instrumentId, timeframe, cutoffTs })` 获取 `snapshotId`（无快照场景改用 `record_analysis_conclusion`）。
2. **严格区分 `LIVE` vs `BACKTEST` 口径**：
   - 无 `wakeupId` 且省略 `analysisMode` 时网关会默认按 `LIVE` 执行（**即使传入了历史 `cutoffTs`**）。跨周期调用 `get_aggregated_context` 或 `query_market_data` 时，必须始终显式携带 `analysisMode: "BACKTEST"` 与原 `cutoffTs`（或沿用受限的 `BACKTEST` `wakeupId`）；
   - 在 `BACKTEST` 模式下，所有读取必须遵守 `tsAvailable <= cutoffTs`，严格传 `includeOverlaysAndAlerts: false`，严禁补调无时间截断参数的 `get_active_overlays_and_alerts` 或当前账户状态作为历史证据；只依据已闭合 K 线（`isClosed: true`）与当期插件快照输出结论。
3. **严格遵守三来源隔离（`Output Source = "AI"`）**：
   - 对 `HUMAN` 与 `SCRIPT` 图层/预警严格只读；任何 AI 新建标绘、市场简报与条件预警统一走 AI 写入接口（`upsert_chart_overlay`、`publish_briefing`、`upsert_alert`），绝不覆写、删除或干扰 `HUMAN` / `SCRIPT` 内容。
   - **全场景结论留存与唤醒非空闭环**：每次分析调用结束后（含单标的、多标的、全市场、观望停手或无 `snapshotId` 场景），必须通过 `publish_briefing`（单标的+快照）或 `record_analysis_conclusion`（通用只追加结论归档）留存最终结论；若由 `WakeupEvent` 唤醒，结束前调用 `update_wakeup_status({ wakeupId, status: "COMPLETED", resultSummary, conclusionId? })` 并传入非空 `resultSummary` 或有效 `conclusionId`（空完成将被网关拒绝，除非显式 `closeWithoutConclusion: true`）。
4. **ADR-0012 Phase 2 协同执行、健康降级门禁与风控红线**：
   - AI 可通过 `get_execution_account_summary`、`list_execution_rounds`、`list_trade_journal` 读取模拟盘（`paper`）或实盘账户/持仓/合规日志，在系统与标的健康且无缺口时通过 `preview_position_sizing` 做确定性 `1R` 定仓预演，并通过 `submit_trade_plan_draft` 提交带 `snapshotId` 与 `evidenceRefs` 的 `trade_plan` 草稿供人工一键审阅批准（离线评估可调用 `submit_backtest_job` / `create_agent_replay_session`）；
   - **网络/健康降级与缺口期禁新开仓硬门禁**：拟单或自主开仓前必须核验 `get_system_health({ status: "active", instrumentId })` 及 `dataHealthNotice` / `coverage`。一旦处于 `degraded` 或 `unhealthy`（或 `pauseAlerts === true` / `degradedNotice` 非空），或关键周期存在未修复缺口/实盘未同步尾部缺口，**一律禁止新开仓/加仓**（`preview_position_sizing`、`submit_trade_plan_draft`、`execute_paper_trade_plan` 均被硬拦截并记入 `DENY` 审计），仅允许观望（发简报/标绘/预警）、触发 `enqueue_download_job` 增量补齐，或在受控 `PAPER_AUTONOMOUS` 模拟子账户执行只减风险干预（`intervene_paper_position`：`TIGHTEN_STOP` / `MOVE_TO_BREAKEVEN` / `CANCEL_ENTRY` / `REDUCE_RATIO` / `CLOSE_ALL`）及单向急停 `trigger_latching_stop`；待恢复 `healthy` 且缺口补齐后再恢复开仓；
   - **绝对红线不变**：无论模拟盘还是实盘，AI（`EXTERNAL_AGENT`）**严禁在 `live` 或 `DRAFT_ONLY` 账户直接下单、自批草稿、调用人工 `execution.intervene`、`WIDEN_STOP` 或解除 `Latching Stop`**。（**可选协作**：如需按盘面气候在多策略间动态调度或走沙箱盯盘回放协议，可协同参考 `adaptive-level-commander`。）

---

## 1. 第一步：三周期分层与盘面“天气”门禁

**一切只算收线**：未闭合的跳动 K 线不作为结构依据；4H 线需等整 4 小时收线，日线（1D）需过 UTC 00:00 收线。

### 1.1 三周期分层分工（杜绝多周期投票）

按“自上而下分工、各司其职”执行，禁止把大/中/小周期指标当同权投票计数器：

1. **`1D`（工具传参 `"1d"`，定外部结构、方向与墙）**：
   - 用 `structure.swing-key-level`、`structure.trading-range`（永续推荐 `tolerancePct: "1.0"`–`"1.5"`，十进制字符串）、`structure.bos-choch`（推荐 `confirmBars: 3`）及 `indicator.kagi-state`（`reversalMode: "percent", reversalPct: "3"`，十进制字符串，看 `yang`/`yin` 状态）标出宏观波段高低点、大周期箱体边界与顺逆大势方向。
   - 画大周期斜向趋势线（`upsert_chart_overlay` 的 `trendline`）时，长跨度大级别波段优先使用对数坐标（`priceScaleMode: "log"`）。
2. **`4H`（工具传参 `"4h"`，主执行与核心 PA 评估周期）**：
   - 作为通用裸 K 与 PA 策略的**主执行周期**：结合 K 线重叠度、推进效率与 `chop` 评估盘面“天气”；识别核心突破、`structure.bos-choch`（结构跟随推荐 `confirmBars: 5`）、箱体边界测试与严格 CHoCH 扫损反转（`1H/1D` 独立跑通用扫损/破位稳健性显著低于 `4H`）。
3. **`1H / 15m`（工具传参 `"1h"` / `"15m"`，以拆路径验真为主，慎做独立开单周期）**：
   - **`1H`**：优先用于拆分 `4H` 关键 K 线内部路径；受手续费与噪音拖累，**`1H` 禁止直接跑通用裸 K/扫损突破开单**（仅高滤噪新价图如 `indicator.renko-state` 显式传 `brickMode: "atr", atrLength: 14, atrMult: "2.0"`——注意默认 `brickMode` 为 `"percent"` 且 `atrMult` 为十进制字符串 `"2.0"` 而非数值 `2.0`——具备独立稳健性）。
   - **`15m`**：**严格仅作路径验真与短周期插针/衍生品偏离观察，禁止作为独立裸 K 或趋势策略信号周期开单**；且所有操作禁止小周期倒推或推翻日线结构，也不在顶着 `1D` 强阻力处追高。

### 1.2 盘面“天气”与停手红线（输出前先过天气门禁）

优先读取经典指标 `@talaria/classic-indicators`（若图表未开启可结合原生 K 线序列按同等口径核算）与箱体插件：

| 盘面天气 | 核心观测指标口径 | 交易与仓位定性 |
| :--- | :--- | :--- |
| **晴朗强单边** | `classic.bar-overlap-efficiency`：`overlap < 0.40`、推进效率 `efficiency` 高；`classic.choppiness-index`（`chop`）< `38.2` | 顺势跟随为主，收盘确认有效突破或轻回踩后顺势介入（见 4.2 分流规则） |
| **进二退一 / 趋势延续区** | `0.40 <= overlap < 0.55` 且 `chop < 52–55`（健康结构突破与推进仍可顺势跟随）；若接近日线强阻或来回深撤 | 突破顺风且天气未破 `0.55` 可跟进并配 ATR 移动止损；顶着 `1D` 强墙处禁止追突破 |
| **宽幅箱体震荡** | `structure.trading-range`（永续建议 `tolerancePct: "1.0"`–`"1.5"`，默认 `"0.4"` 在 `1D/4H` 易偏严漏检）锁定活跃箱体 | **箱体中轴带（50% `Mid` 附近）硬性禁手**；仅在上下边界观察真破或严格 `2B` 扫损 CHoCH 确认 |
| **铁丝网无序拉锯** | `classic.bar-overlap-efficiency`：`overlap >= 0.55`（经 7 年全周期校准的高重叠阈值，覆盖最拥挤锯齿区间）或 `chop > 61.8` 且无明确边界 | **强制亮红灯观望（Stand Aside）**，不给任何开仓入场价，只保留边界预警 |

---

## 2. 第二步：裸 K 四步量化读法与下级周期拆路径

### 2.1 单根 K 线四步量化尺（颜色放最后）

对最近已闭合的 1–3 根核心 `4H`/`1D` K 线，严格按以下顺序读盘（**禁止仅靠形态背诵下结论**）：

1. **收盘三分位**：将整根 K 线 `[Low, High]` 三等分，判定 `Close` 落在**上三分之一 / 中三分之一 / 下三分之一**。
2. **实体占比**：计算 `|Close - Open| / (High - Low)`：
   - 占比 `>= 60%`：记为**进攻 K（Trend/Push Bar）**；
   - 占比 `<= 30%`：记为**犹豫 K / 十字拉锯**。
3. **影线量尺与大 K 线基准**：
   - 上影或下影满足 **≥ `2 ×` 实体长度且占整根全长 ≥ `50%`**，同时**收盘落在另一端三分之一内**，才标为**有效拒绝 K（Rejection Bar）**；
   - 对比前 `20` 根闭合 K 线的平均实体：当期实体 ≥ 前 20 均值的 `1.5` 倍时，标为**大 K 线（突击或高潮放量警戒）**。
4. **颜色放最后**：最后再看阴/阳与上下文位置（单根形态在 Talaria 统计中独立胜率接近抛硬币，**单根 K 线本身绝不是直接买卖指令**）。

### 2.2 下级周期拆路径验真（必查盲区）

单根大周期 K 线会隐藏内部先后走法。凡遇到关键位上的长影拒绝 K、大实体进攻 K 或疑似扫损柱，**必须**调用 `query_market_data` 获取下一级已闭合数据校验内部路径：
- **`1D` 关键柱 → 拆成 6 根 `4H`**（或 **`4H` 关键柱 → 拆成 4 根 `1H`**）；
- **甄别“真承接” vs “真出货/滞涨”**：
  - 同为“1D 长下影锤子线”，若内部 `6×4H` 是「先急跌扫低 → 低位放量拒绝 → 连续阳线抬高重心稳步收回」，属于**真实多头承接**；
  - 若内部是「微幅反弹后在低位横磨钝化、末根勉强收小阳贴近低点」，则空头压制未消，严禁当作强底信号直接重仓做多。

---

## 3. 第三步：道氏结构、1-2-3 / 2B 扫损与永续插针核验

### 3.1 道氏收盘定锚与 `1-2-3` 反转

- **收盘定锚**：任何摆动高低点被突破，**必须以实体收盘价跨越为准**；影线刺穿收在位内不构成真突破。
- **`1-2-3` 法则结构化识别**：
  1. 原趋势加速斜率放缓 / 跌破或突破趋势线；
  2. 回测反抽未再越过前极端（形成次低高点 / 次高低点）；
  3. **硬确认第 3 步**：收盘破坏最近已确认的反向摆动高低点（直接对应 `structure.bos-choch` 输出的 `choch_bullish` / `choch_bearish`）。**第 3 步未收盘走完前，一律按震荡或待确认处理**。

### 3.2 `2B` 假突破与流动性扫损（消费 `signal.liquidity-sweep`）

严格区分 `signal.liquidity-sweep` 的两档输出语义，忠实遵循“扫损只是动作痕迹，不是无条件开单信号”：

1. **前置唤醒观察（`sweep_reclaim`，`direction: "neutral"`）**：
   - 表示影线（或 ≤`0.5 ATR` 的微幅越线）刺穿已确认摆动高/低点后，在 `maxReclaimBars`（默认 `3` 根，可配 `1–10` 根）内收盘缩回关键位内；
   - **用途与硬性禁令**：检查 `metadata.sweptSide`、`sweepExtremePrice`、`reclaimBars`，作为进入重点观察区、检查下级周期走法与可观察衍生品状态（`Last`/`Mark`/`Index` 与 `indicator.perp-derivatives`）的**唤醒信号**。**严禁仅凭 `sweep_reclaim` 直接开仓**（即使叠加 `1D` 趋势过滤，样本外实证仍呈持续负期望），必须等待后续结构破位确认。
2. **结构反转确认（`sweep_choch_bullish` / `sweep_choch_bearish`）**：
   - 表示在扫损收回后的 `chochWindowBars`（默认 `6` 根）内，进一步收出反方向结构破位；推荐开启 `requireChochOnly: true`（仅放行严格逆势 CHoCH 反转），并搭配 **`4H` 推进效率确认（`efficiency >= 0.14`）** 与较低重叠度约束；
   - **用途**：限定在 **`4H` 主执行周期** 内构成正式交易评估与 7×24 `Alert` 的方向性确认条件（`1H/1D` 单独采用扫损策略稳健性不足）。
3. **三推楔形 / 衰竭语境参考（严格禁绝极窄止损）**：
   - 长期单边急跌后在整数关口/关键位频出长上影（或久涨后频出长下影）可作为**原趋势动能衰竭的辅助语境**；
   - **明确排除极窄止损做法**：绝不采用“针尖外 `0.3%` 机械超紧止损 + 见针盲目抄底”，**所有止损必须置于结构极值外并叠加 `0.5–1 ATR`（读取 `classic.average-true-range` `atr`）缓冲**，单笔最大计划亏损锁定在逐仓 `1R` 以内。

### 3.3 加密永续合约专属插针核验与衍生品排雷（遵循 ADR-0013 可观察边界）

在做合约波段研判时，严格区分**可观察事实**与**主观推断**：
- **可观察数据范围**：已闭合 OHLCV、`Last`/`Mark`/`Index` 三价与价差、`indicator.perp-derivatives`（OI 持仓量、资金费率、溢价与多空比），以及基于 OI 与 OHLCV 确定性推算的 `structure.liquidation-clusters`（**估算**清算密集区，非真实强平流水）。
- **ADR-0013 禁止项**：系统已退场单所盘口深度、挂单墙与实时强平流。**禁止要求查看盘口深度/挂单墙/实时强平流水，严禁仅凭 OHLCV 长影线直接归因“真实爆仓扫损”或“盘口薄厚”**。
- **三价区分与衍生品排雷**：若某根极限影线的 `Last` 显著偏离 `Mark`/`Index` 且现货指数并未有效打穿结构，不将该孤立尖刺视为有效趋势破坏，但须提示高波动合约的滑点与标记价保护边界；结合 `indicator.perp-derivatives` 与 `structure.liquidation-clusters` 估算带，若 `1H/4H` OI 极度拥挤且价格滞涨，标注高波动双向洗盘风险。

---

## 4. 第四步：交易拍板门禁（输出计划前逐项强制核对）

**下列四项门禁中只要有任何一项不通过，必须明确输出“观望 / 放弃当前价位 / 等待回调”，绝不硬凑入场计划：**

### 4.1 场景分流与 LWP（最后批发价）门禁

**先区分策略类型，再套用对应的风控与盈亏比口径：**

1. **区间震荡 / 逆势反转（如箱体边沿、严格 `2B` CHoCH）——严守 `LWP ≥ 2R` 限价纪律**：
   - **止损位（`SL`）**：放在明确结构边界（如 `2B` 扫损针尖、次高低点或箱体边界）之外 **`0.5–1 ATR`**（或完整 `1.5 ATR` 结构保护），严禁主观“漂浮止损”。
   - **第一目标位（`T1`）**：找出前方最近的强阻力/强支撑或 `structure.trading-range` 对侧边界/中轴。
   - **计算 LWP（满足盈亏比 ≥ `2 : 1` 的极限成本线）**：`LWP = (T1 + 2 × SL) / 3`（做多为上限、做空为下限）。当现价越过 `LWP` 进入“零售追单区”时，**硬性禁止追单**，改为在 `LWP` 内挂回踩条件或重算新结构位。
2. **已确认的结构动量突破（如 `4H` `bos-choch(5)` 或 `Nison Zone` 实体收破）——切勿用近端静态摆动墙机械否决**：
   - 实证表明，对高动量趋势突破强行要求“最近局部摆动 `T1 >= 2R`”或死等深回踩限价单，会跳过 `90%+` 真实主升浪并使期望收益转负。
   - 当 `4H` 天气满足 `overlap < 0.55`、`chop < 55` 且前方未紧贴 **`1D` 宏观大级别阻力/支撑墙** 时，允许在**收盘确认突破后按市价/轻回踩节奏顺势接入**，通过初始 ATR 结构止损（如 `1.75–2.0 ATR`）+ **移动止盈机制（`3.0 ATR` Chandelier 吊灯追踪或 `TLB(3)` 反转防线）** 让趋势自然奔跑实现 `> 2R` 长尾盈亏比。

### 4.2 追突破 vs 等回踩拍板标准（及 PA 入场/止损/保护硬红线）

- **逐根核对 BOS 跟随（可选）**。在 `structure.bos-choch` 实例设置 `{ "confirmBars": 5, "showFollowThrough": true }`，观察突破后连续 3 根已收盘 K 线。用原突破位判断收盘在外侧、触线或收回区间。仍在外侧时，较前收沿突破方向走远记为推进，否则记为守位。收回后再次站到外侧记为重返。下破按相反方向计算。极值距突破位为负表示盘中刺穿，不能单凭影线或回踩提醒判断收盘失守。缺 K 时停止计数。只用截止当时已出现的标记复盘，不用首根推进作为强制入场条件，保护止损继续按原计划执行。
- **仅在以下情形执行突破动量跟随**：`4H` 收盘强实体确认有效破位 + `4H` 天气非铁丝网（`overlap < 0.55` 且 `chop < 55`）+ 未正面撞上 **`1D` 宏观重结构墙** + 使用 ATR/移动止盈跟踪而非死扛静态目标。
- **以下情形一律等回踩或观望，禁止现价追突破**：逆 `1D` 大势的初次反弹破位、`4H overlap >= 0.55` 或 `chop > 61.8` 的铁丝网绞肉机期、紧贴 `1D` 重支撑阻力边界、收盘仅为微幅刺穿或长影线滞涨，优先等结构回踩或放弃本次入场。
- **禁止算术模板代替价格行为**：
  - **禁止 `Close ∓ 0.40 ATR` 算术限价挂单**：`LIMIT` 挂单必须锚定真实破位回踩位、摆动极性转换位或箱体边沿，而非固定 ATR 偏移；
  - **禁止 `Entry ∓ 1.50 ATR` 悬空止损**：初始止损必须落在有效摆动极值外侧再加缓冲，绝不可卡在摆动极值内侧的流动性池中；若真实结构止损过远，应等待回踩或放弃；
  - **禁止裸 `indicator.three-line-break`（TLB）翻色独立触发入场**：`TLB` 滞后显著，仅作持仓保护参考；
  - **主动出场保护不卡僵化 R 阈值**：持仓触及对侧 `1D` / 强 `4H` 关键位并收出大实体反向吞没或拒绝 K 时，即使当前浮盈已回落至 `< 0.85R`，也须立即减仓或收紧保护至结构位，绝不拖延到滞后反向破位才割肉。

#### 已持有 BOS 仓位时，分开记录预期和实际保护

- 先核对原突破位、入场时间、方向及剩余仓位。只跟踪本回合的突破，后续同向 BOS 不重置观察窗口。缺 K、未收盘或无法确认成交时标明未知。
- 前三根分别记录守位、推进、触线、收回或重返。未推进可降低对突破速度的预期。收回原区间时重评原理由，核对是否满足计划中的退出条件。两者都不能单独触发固定比例减仓或自动反手。
- 减仓后按实际成交量核对余仓和保护单。重新推进只触发复查。仍有仓位时，任何恢复数量都按加仓重新核验当前有效止损、浮盈与风险预算，数量须小于上次入场量。单列恢复后按当前止损退出时的整笔预计损益，计入已实现损益、已付费用、资金费以及新增交易与余仓退出成本。恢复原数量可能超出初始风险预算。已经平仓时另立计划。待确认或被拒的请求不计为成交。

### 4.3 反手做空（或逆当前主导波段反手）五问门禁

在考虑从偏多转空、或建议主动做空前，必须逐问自查并写入简报：
1. **结构反转问**：`1D/4H` 是否真的完成了 `1-2-3` 第 3 步收盘破坏（`structure.bos-choch` 确认 `choch_bearish`），还是只是上升过程中的正常回踩？
2. **动因辨别问**：当前出现的是真“多头力竭/假突破 `2B` 收回”，还是单纯缩量整理？
3. **空间赔率问**：在针尖/结构高点上方留足 **`0.5–1 ATR`** 止损后，距离下方最近有效支撑（`T1`）是否依然满足 **≥ `2R`** 且现价未跌破 `LWP`？
4. **顺逆定性问**：若大周期依然明确多头，顶部做空迹象是该只做**多单减仓/收紧保护**，还是已经具备独立右肩确认开空条件？
5. **收盘认错问**：明确的**上方收盘证伪价格**在哪里？一旦收破该位，反手空头逻辑是否无条件作废？

---

## 5. 第五步：标准输出与“有图有解释”成对落图

文字分析、主图 AI 标绘（`upsert_chart_overlay`）与条件预警（`upsert_alert`）**必须成对出现**，且所有写入绑定当前 `instrumentId`、`snapshotId` 与小写 `timeframe`（`"1d"` / `"4h"` / `"1h"` / `"15m"`）。注意：普通 `get_aggregated_context` 不会自动冻结快照，落图或发布 `publish_briefing` 前若无可用快照，须先调用 `freeze_or_get_snapshot({ instrumentId, timeframe, cutoffTs })` 获取 `snapshotId`（无快照场景改为调用 `record_analysis_conclusion`）：

### 5.1 必须配套落图的 `AI` 标绘（`upsert_chart_overlay`）

当给出有效结构或交易观察计划时，按需落地以下 `AI` 图元（不删除或修改 `HUMAN` / `SCRIPT` 图元）：
1. **收盘证伪位**（必画，`kind: "key_level"`）标清判断周期、价格和作废方向。**硬止损**单列触发价与保护数量。有持仓时核对实际委托状态，已有保护线可直接引用。价格相同也要说明两种触发时点。触发硬止损时不能等待收盘。图上标线不代表保护单已生效。
2. **LWP 最后批发价红线**（有待定入场评估时必画，`kind: "key_level"`）：例如 `AI LWP 成本上限：68350（越线不追）`。
3. **第一目标位 `T1`**（有待定入场评估时必画，`kind: "key_level"`）：例如 `AI T1 目标：70210（≥2R）`。
4. **扫损/回踩观察带（可选，`kind: "zone"`）**：框出长影线接受带或箱体边沿观察区，方便人机同看同一块价格带；若画大周期趋势线（`kind: "trendline"`），大跨度波段设置 `priceScaleMode: "log"`。
5. **关键 K 线拆路径标注（可选，`kind: "annotation"`）**：在焦点 K 线锚点标注下级周期核心事实（如 `1D下影拆6×4H=急跌后稳步收回`）。

### 5.2 收盘跟踪预警（推荐，`upsert_alert`）

对尚未走完确认的候选机会，挂出 1 条 AI 跟踪预警避免盯盘拍脑袋：
- **扫损确认**：`kind: "plugin_signal"` 每条规则只接受 `{ kind: "plugin_signal", pluginId: "signal.liquidity-sweep", signalName: "sweep_choch_bullish" }`（或 `"sweep_choch_bearish"`，单一 `signalName`），**不附 `evaluationMode`**（仅属 `indicator_condition`），**不把插件参数 `requireChochOnly` 写进预警条件**；避免直接用 `sweep_reclaim` 自动触发开仓；
- **天气转晴解锁**：`kind: "indicator_condition"`（严格 `evaluationMode: "on_bar_close"`）监听 `classic.bar-overlap-efficiency` 的 `overlap` 下穿 `0.55`；
- **LWP / 证伪触达**：`kind: "overlay_touch"` 关联上述 AI 证伪位或 LWP 线，或 `price_cross_above` / `price_cross_below`。

### 5.3 `publish_briefing` 五段式标准简报模板

> 单标的具备 `snapshotId` 时用 `publish_briefing` 发布解读简报（网关自动同步写入只追加不可变 `Analysis Conclusion` 归档）；若为跨标的对比、全市场扫描、观望停手或无快照场景，改为调用 `record_analysis_conclusion` 落库。即使后续清空或停用图上 AI 标记与简报，历史结论仍可通过 `list_analysis_conclusions` 与 `list_briefings({ includeInactive: true })` 完整查询。

```markdown
### 1. 三周期宏观与结构定锚（1D → 4H → 1H）
- **1D 外部结构墙壁**：[主导方向 / 最近 `swing-key-level` / 活跃 `trading-range` 上下沿与 50% 中轴]
- **4H 核心战场与结构变化**：[`bos-choch` 最新有效破位 / 极性转换关键位]

### 2. 盘面“天气”门禁与裸 K / 拆路径读盘
- **天气体检**：[`bar-overlap-efficiency` (`overlap` / `efficiency`) + `chop` + 是否位于箱体 50% 中轴；判定：晴朗单边 / 弱通道 / 箱体边界 / 铁丝网停手]
- **焦点 K 线四步尺**：[收盘三分位 → 实体占比(%) → 影线/拒绝K/大K判定 → 颜色与位置]
- **下级周期拆路径验真（1D→6×4H / 4H→4×1H）**：[内部先涨后跌或先扫后收走法 + 永续 Last/Index/Mark 偏离与 `indicator.perp-derivatives` / `structure.liquidation-clusters` 估算密集区核查，不归因真实爆仓或盘口薄厚]

### 3. 交易拍板、LWP 测算与门禁校验
- **结论定性**：[观望停手 / 等回踩至 LWP 内 / 轻仓顺破观察 / 2B 扫损待 CHoCH 确认]
- **LWP / 动量突破风控核算**：`SL = [价格]`（结构边界 + ATR 缓冲） | `[反转单填写 T1 与 LWP 线（≥2R）；结构突破单改填 ATR/TLB 移动止盈规则并确认未顶 1D 强墙]`
- **追突破 vs 等回踩定性**：[依据当前天气与距阻力空间说明为什么追或为什么等]
- **反手做空五问（若涉及偏空或反手时必填）**：
  1) 1-2-3 第 3 步收盘确认？ 2) 衰竭/2B vs 缩量回调？ 3) 留足 ATR 缓冲仍 ≥2R？ 4) 仅减仓保护还是独立开空？ 5) 上方收盘证伪价？

### 4. 已落地图表标绘与跟踪预警
- **AI 标绘（`upsert_chart_overlay`）**：[列出证伪线、LWP 线、T1 线及观察区 `zone`]
- **AI 交易计划草稿（`preview_position_sizing` → `submit_trade_plan_draft`，如满足门禁）**：[附上 `snapshotId`、逐仓 `1R` 数量、`SL` 与移动追踪/分批目标供人工审阅]
- **AI 预警（`upsert_alert`）**：[条件类型与关闭/触发语义，标注 `on_bar_close` 或确认信号]

### 5. 交易纪律自检与收盘证伪清单
- [ ] 已核验 `get_system_health({ status: "active" })` 为 `healthy`、无 `dataHealthNotice` 且关键周期无未补齐缺口（否则仅观望、补数或只减风险干预）
- [ ] 已仅基于已闭合 K 线与 `LIVE/BACKTEST` 允许范围内的真实数据进行研判
- [ ] 严格区分 `sweep_reclaim`（`neutral` 唤醒）与 `sweep_choch_*`（方向确认），未使用 0.3% 极窄止损
- [ ] **持仓保护**（有仓时填写） 当前回合、剩余数量、有效硬止损、保护数量与状态、最近一次成交、下次收盘复查条件。
- [ ] **收盘证伪红线**：**`[精确价格]`**（已在主图用 AI 线标出；**收盘价**穿透该位即无条件作废原计划）
```

### Talaria 实盘图表标记维护

实盘维护图表标记时，先用 `get_active_overlays_and_alerts` 查询该标的，传 `overlayStatuses: ["active","dormant"]`。回测和匿名回放禁止查询实时标记。只维护 AI 来源，返回当前结构附近时复核休眠标记。
- 使用 `upsert_chart_overlay`，同一结构与锚点沿用原 `overlayId` 和几何，按快照提交完整剩余用途。示例字段 `lifecycle: {level:"1d",role:"支撑",status:"active",reason:"前高回踩确认",purposes:[{kind:"structure",description:"日线前高",invalidWhen:"收破且反抽失败"}]}`。级别取结构来源，分析周期另存 `timeframe`。不得移动历史锚点，改变角色需记录理由。
- 计划结束仅移除对应 `trade`，观察完成仅移除对应 `observation`，保留仍有效的 `structure`。暂时无关时改为 `dormant`，复核有效且重新相关时改为 `active`。所有用途结束才用 `deactivate_chart_overlay` 并传 `reason`。距离和数量均不能作为失效依据。
- 水平位与区域复核价格反应和支阻转换，趋势线与通道复核原趋势和突破后的反抽，箱体复核边界，斐波那契复核原波段，风险收益框跟随计划，箭头与文字作为历史事件保留。
