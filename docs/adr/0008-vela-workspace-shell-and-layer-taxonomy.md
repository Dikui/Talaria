---
status: accepted
---

# ADR-0008：采用 VelaWorkspace 作为桌面工作台主壳与 5 类不重叠功能边界

## 背景与决定

在第一期与后续扩展演进中，`Workbench` 采用 `dockview-react` 搭配裸 `@luxalgo/vela` 画布（`ChartWorkspace`、`ChartSurfaceAdapter`、自建 `DrawingToolbar`、`ChartSyncHub`、`InstrumentPickerModal`）组织多图工作台；与此同时，`plugins/` 目录下保留了 8 个基于纯 OHLCV 计算的经典技术指标与简单交叉信号插件（`indicator.ema`、`indicator.rsi`、`indicator.macd`、`indicator.atr`、`indicator.vwap`、`signal.ema-cross`、`signal.macd-cross`、`signal.rsi-reversion`），与 `@luxalgo/vela` 原生内置的经典看盘指标、画线工具及盘感回放能力形成功能重叠与双份维护成本。

我们在保持 [ADR-0001](./0001-electron-typescript-single-language-stack.md) 单语言全栈与 [ADR-0002](./0002-six-module-dag-and-permission-gateway.md) 六模块严格单向依赖 DAG 的前提下，做出以下六项架构与边界决策：

### 1. 工作台主壳迁移至 `@luxalgo/vela/workspace` + `@luxalgo/vela/plugin` + React Portal

- **主工作台替代**：`Workbench` 从 `dockview-react` + 裸 Vela 画布升级为 **`@luxalgo/vela/workspace`（`VelaWorkspace`）+ `@luxalgo/vela/plugin` + React Portal（共享 `WorkbenchContext`）**，并目标彻底移除 `dockview-react` 依赖及重复的自建外壳组件（`ChartWorkspace`、`DrawingToolbar`、`ChartSyncHub`、`InstrumentPickerModal`、SVG 降级渲染器与冗余顶栏/图例外壳）。
- **扩展槽位与 UI 收口**：
  - **统一 `/`「指标与插件」弹窗**：通过 `registerWidgetAction` + `registerWidgetAttachment` 覆盖 Vela 顶栏 `indicators` 槽位（继承 `/` 快捷键），单一弹窗按 4 个 Tab 分类展示：
    1. 经典技术指标（第 2 类 · 徽章 `看盘`）
    2. 永续微结构（第 1/3 类 · 徽章 `Core`）
    3. 市场结构（第 3 类 · 徽章 `Core`）
    4. 交易信号（第 4 类 · 徽章 `Core`）
  - **右侧 3 个单开抽屉**（`registerSidePanel` + React Portal）：`ProposalDraftInboxPanel`（AI 提议草稿箱，含未读角标）、`ResearchPanel`（离线历史研究）、`PerpMicrostructurePanel`（永续微结构明细）。原 `PluginsOverlaysPanel` 职责并入统一 `/` 弹窗与 Vela 对象树 / `Output Source` 筛选。
  - **底部可折叠横条**（`ctx.dockStrip`）：挂载 `AlertsAuditPanel`，默认收起、有新预警时高亮提示。
  - **顶栏与画线交互动作**（`registerWidgetAction` / `registerDrawingAction`）：顶栏右侧挂接 `DataDownloadsModal`、手动冻结 `Evidence Snapshot`、系统运行态 / `Latching Stop` 开关；价格轴/图面右键菜单与画线选中浮窗支持一键基于价格或结构画线创建预警。

### 2. 许可证红线与严禁前端直连交易所

- **零 AGPL-3.0 协议引入**：仅引入 Apache-2.0 协议的 `@luxalgo/vela`（含 `@luxalgo/vela/workspace` 与 `@luxalgo/vela/plugin`）；**严禁引入** AGPL-3.0 协议的 `@luxalgo/vela-pinets`（不接入 Pine Script 运行引擎），由静态边界门禁强制校验。
- **可见署名要求（Apache-2.0 §4(d)）**：所有展示 Vela 图表的 `Workbench` 页面与弹窗均须保留符合 Apache-2.0 §4(d) 的可见 `"Vela"` 署名与主页链接（<https://velacharts.dev>），并完整维护 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。
- **严禁前端直连交易所**：**严禁引入或注册** `@luxalgo/vela/providers/*`（如 `providers/binance`、`providers/coinbase`、`providers/hyperliquid`）。`Workbench` 绝不直连交易所 WS/REST 或冷库文件；所有市场数据必须严格经 `Data Foundation` → `Permission Gateway` → 按场所隔离的 `TalariaGatewayProvider` 供给 `VelaWorkspace`。

### 3. 互不重叠的 5 大功能分类（MECE）与 3 题判定铁律

全系统功能与扩展严格收敛为以下 5 个互斥分类，每一类仅有一套唯一构建与接入规范：

| 类别 | 唯一职责（做什么 / 不做什么） | 具体内容 | 唯一构建与接入规范 |
|---|---|---|---|
| **1. 原始市场数据** | **只呈客观事实**；不做公式衍生，不发交易信号 | K 线（OHLCV+量）、持仓量 OI、资金费率/基差、多空比、强平流、盘口深度摘要 | `Data Foundation` 双时间归档 → `Permission Gateway` → `TalariaGatewayProvider` 与原始数据子图直接展示 |
| **2. 纯看盘辅助** | **只做肉眼视觉参考**；永不进预警、离线研究与证据快照 | Vela 内置 70+ 经典指标（EMA/RSI/MACD/布林/VRVP 等）、~67 种画线工具、多图 `workspace.replay` | **100% 复用 `@luxalgo/vela` 原生能力**，Talaria 后端永不重复实现 |
| **3. 特征与市场结构** | **提取确定性市场状态与区域**；不发买卖指令，不重造经典指标 | `bos-choch`、`fvg`、`swing-key-level`、`confluence-band`、`liquidation-clusters`、`orderflow-cvd`、`orderbook-liquidity`、`perp-derivatives`、`liquidation-flow` | 统一按 `@talaria/plugin-sdk`（`structure` / `indicator`）在 `Deterministic Core` 用 `decimal.js` 防前视计算 → 前端薄投影只画结果 |
| **4. 策略信号** | **唯一定义触发条件与交易信号**；驱动 7×24 预警、离线 MFE/MAE 扫描与证据快照 | 结构信号（`bos-pullback`、`structure-touch`）及未来自定义策略 | 统一按 `@talaria/plugin-sdk`（`signal` + `signalsSchema`）在 `Core` + `Research` 同源运行；若策略需参考线，由策略自身一并输出，严禁依赖第 2 类看盘线对照信号 |
| **5. 人机批注与草稿** | **记录主观与 AI 判断**；支持审阅确认与审计 | 人工手动画线、`External Agent`（MCP）提交的 `Proposal Draft` | 统一走 `ChartOverlay` + `Output Source`（`HUMAN` / `AGENT` / `CO_PILOT`）经 `Permission Gateway` 持久化 → `DrawingBridge` 同步至 Vela |

**第 2 类 vs 第 3 类的 3 题判定铁律**（任何新需求依次回答以下 3 个是非题；**任意 1 题为“是” → 第 3 类后端 `Core` 插件；全“否” → 第 2 类前端 Vela 原生**）：

1. **数据关**：是否用到 OHLCV 以外的数据（资金费率、OI、多空比、强平流、盘口摘要或多周期防前视）？
2. **系统关**：是否需要系统消费（7×24 预警、AI `Evidence Snapshot` 上下文或被第 4 类策略信号引用）？
3. **重算关**：是否要求实盘、历史扫描与快照回放逐位一致（`decimal.js` 零浮点漂移）？

### 4. 将“前端零计算”细化为双轨边界（补充修订 [ADR-0004](./0004-isomorphic-typescript-plugin-architecture.md)）

为避免“不在前端计算任何指标”与第 2 类复用 Vela 原生看盘指标冲突，将边界细化为清晰的**双轨分工**：
- **前端看盘辅助轨（第 2 类）**：纯视觉经典技术指标、画线工具与盘感推演回放由 `@luxalgo/vela` 原生在前端运行，仅服务于交易员主观视觉参考，**绝不跨越边界进入 `core_state.sqlite`、`Alert` 评估、`Evidence Snapshot` 或 `Research Tool`**。
- **核心确定性轨（第 3 / 4 类）**：凡纳入特征/微结构、市场结构或策略信号的插件，必须遵循 `@talaria/plugin-sdk`、`decimal.js` 零原生浮点与防前视（PIT）约束，**由 `Deterministic Core` 与 `Research Tool` 后端同源计算**，`Workbench` 绝对禁止在前端重算，仅负责接收只读结果并投影渲染。

### 5. 双回放严格互斥边界

- **Vela 盘感推演回放（`workspace.replay`）**：纯前端逐根同步播放已加载历史 K 线与第 2 类视觉指标，不写入任何后端状态或快照。
- **Core 证据快照回放（`Snapshot Chart Replay`）**：经 `Permission Gateway → Deterministic Core` 执行只读 `computeSnapshotReplay`，使当前聚焦视图进入只读审计态（锁定画线编辑及标的/周期切换、高亮触发 K 线、优先按 `Snapshot Plugin Context` 复现插件输出，退出后恢复原实盘上下文）。
- 两种回放模式在工作台状态机中**严格互斥**：进入其中一种回放前必须退出或禁止并发触发另一种回放，避免实时与历史审计坐标系混叠。

### 6. 删除 8 个重叠插件

彻底删除与 Vela 原生能力重叠的 5 个经典 OHLCV 指标插件与 3 个简单交叉信号插件：
- 删除：`indicator.ema`、`indicator.rsi`、`indicator.macd`、`indicator.atr`、`indicator.vwap`、`signal.ema-cross`、`signal.macd-cross`、`signal.rsi-reversion`。
- 保留 11 个无重叠核心插件：
  - 永续微结构与订单流（4 个）：`perp-derivatives`、`orderflow-cvd`、`liquidation-flow`、`orderbook-liquidity`；
  - 市场结构（5 个）：`bos-choch`、`fvg`、`swing-key-level`、`confluence-band`、`liquidation-clusters`；
  - 策略信号（2 个）：`bos-pullback`、`structure-touch`。

## 考虑过的备选方案

- **继续保留 `dockview-react` 与自建多图壳，仅局部升级 Vela 画布**：需长期重复维护多图网格、同步中心、画线工具栏、标的弹窗与对象树，与 `@luxalgo/vela/workspace` 的原生能力高度重叠，且界面难以统一交互快捷键与停靠体验。
- **引入 `@luxalgo/vela-pinets` 支持前端自定义指标脚本**：`@luxalgo/vela-pinets` 采用 AGPL-3.0 强传染协议，违反本项目的许可合规红线；同时其脚本运行结果无法纳入 `Deterministic Core` 的 `decimal.js` 防前视确定性校验。
- **保留 8 个经典指标/交叉信号插件与 Vela 内置指标并存**：会导致同一指标出现两套名称、两套参数面板与潜在的数值口径混淆，违背 5 类 MECE 不重叠原则；未来若某策略信号需要基于特定均线或波动率触发预警，应按 3 题法则在策略插件自身内确定性求值。

## 后果

- **正面**：桌面工作台交互收敛到单一原生壳与统一 `/` 弹窗；5 类 MECE 边界与 3 题判据消除了“前后端该放哪”的灰色地带；删除 8 个冗余插件减轻了 `Core` 与测试维护负担；许可边界（Apache-2.0 / 零 AGPL-3.0）与六模块 DAG 保持清晰可控。
- **约束与成本**：
  - 必须通过 `TalariaGatewayProvider` 完整适配 Vela 工作台数据源与双向周期映射，严禁回退至 `@luxalgo/vela/providers/*`；
  - 工作台需在状态机层严格执行 `workspace.replay` 与 `Snapshot Chart Replay` 互斥校验；
  - 所有渲染 Vela 图表的界面均需保持 Apache-2.0 §4(d) 可见署名且不可遮挡或移除。

## 后续修订：源码收编为内部工作区包（`@talaria/vela` + `@talaria/vela-ui`）

为避免预编译 `@luxalgo/vela` 包与外部壳补丁之间的接口漂移，并将左拖加载历史与按系列精准缓存失效能力下沉到图表内核，本仓库将上游 `LuxAlgo/Vela@v0.10.17`（commit `83953609573087c4b17a0223ea321d42b6271fec`）与 `vela-ui@0.4.4` 的 TypeScript 源码正式收编为 Monorepo 内部包 [`packages/vela`](../../packages/vela)（`@talaria/vela`）与 [`packages/vela-ui`](../../packages/vela-ui)（`@talaria/vela-ui`）：

1. **内部收编与裁剪边界**：
   - 保留完整 Apache-2.0 许可证与 `NOTICE` 可见署名要求，并在对应 `NOTICE` 文件中附注 Apache-2.0 §4(b) 修改声明；
   - 仅保留 `en` 与 `zh-Hans` 两套本地化语言包；
   - 移除直连交易所的 `src/data/providers/*` 与独立 CDN 入口 `src/browser.ts`，所有行情继续 100% 经 `Permission Gateway` + `TalariaGatewayProvider` 供给；仍严格封禁 AGPL-3.0 的 `@luxalgo/vela-pinets` 与外部预编译 `@luxalgo/vela`。
2. **内核原生左拖历史补齐与精准刷新**：
   - `IChartRenderer` / `NativeRenderer` 暴露 `getVisibleLogicalRange()`，`Vela` 暴露 `bars()` 与 `resetPanBackfillCooldown()`，`EngineOrchestrator` 原生支持 `panBackfill`（无 20,000 根硬上限，单飞锁 + 空结果/创世冷却防抖，回放与离线 `data` 模式下抑制）；
   - `BarStore` 新增 `invalidateSeries(symbol, timeframe, session?)`，下载任务完成（`download.updated` -> `COMPLETED`）或断层回补时按 `(instrumentId, timeframe)` 精准失效对应系列缓存并恢复历史视口。
