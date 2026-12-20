---
status: accepted
---

# ADR-0015：外部智能体行动轨迹可视化、零 CoT Decision Trace 协议与 Vela 原生投影

## 背景与决策

为让交易员在 Talaria 现有工作台内直观理解 `External Agent` 的行动规矩（规则契约、门禁阈值、风控红线）与行动轨迹（为何唤醒、卡在哪一关、评估放弃的候选计划以及关联的画线与预警操作），确定以下 5 项长期架构决策：

1. **零新增一级页面与零聊天窗口**（延续 [ADR-0002](./0002-six-module-dag-and-permission-gateway.md)、[ADR-0008](./0008-vela-workspace-shell-and-layer-taxonomy.md)）：将轨迹与规矩可视化原地融入 `Trade`（交易看盘）与 `Audit → 分析结论档案` 两处现有界面，不新增第 4 个顶层标签页，也不在工作台内置聊天窗口或托管外部智能体进程。
2. **可选、厂商无关、严格零 CoT 的 `Decision Trace` 协议**：在只追加不可变的 `analysis_conclusions` 表上增量扩展可空 `decision_trace_json` 列（保留禁止 `UPDATE / DELETE` 的触发器），支持 `record_analysis_conclusion` 与 `publish_briefing` 镜像透传；严禁采集、持久化或渲染模型原始内部思考链（CoT）；无此字段的旧记录在界面上优雅降级。
3. **只追加 `SystemTradingMode` 切换历史与区间底纹**：持久化系统交易模式切换历史（`fromMode`、`toMode`、`reason`、`actorId`、`changedTs`）并经 `Permission Gateway` 暴露只读区间查询接口，在主图以 `@talaria/vela` 原生 `Background` 竖向底纹展示非 `ACTIVE` 区间（`LATCHED_STOP` / `ANALYSIS_ONLY`）。
4. **复用 `@talaria/vela` 原生投影与纯净看盘解耦**：底部事件轨直接复用 `chart.marks`（`MarkGroup.parent` + 缩放自动聚簇 `foldOverlappingClusters`，默认隐藏低优 `noise` 组）；评估放弃的候选计划仅在选中时临时投影为只读不可拖拽的虚线 `PositionTool` 幽灵框（不落 SQLite，硬门禁拦截且无候选计划时改绘盾牌徽标）；主图工具条仅设单个持久化 `AI 轨迹` 分割按钮 + `◀ / ▶` 关键点步进，总开关关闭时隐藏全部轨迹覆盖且**不改动**持久化 `Chart Overlay` 的 `HUMAN / SCRIPT / AI` 来源筛选（遵循 [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md)）。
5. **零前视反事实标尺与全双语收口**：`Audit` 详情卡的 `+4h / +24h` 涨跌、最大浮盈与最大回撤标尺严格从 `Math.ceil(anchorTs / barMs) * barMs` 之后的下一根完整 K 线开盘起算，禁止前视且数据不足时显式标注样本不足；工作台表头、枚举、门禁状态与轨迹文案统一经 `i18n` 字典渲染。

## Considered Options

- **独立 Agent 看板 / 第 4 个顶层标签页**：割裂看盘上下文，重复实现时间轴与图表联动，违背 ADR-0008。
- **持久化并展示原始 CoT**：噪声大、耦合特定模型厂商，且违背 `GLOSSARY.md` 中 `Analysis Conclusion` 绝不采集内部思考链的约束。
- **顶部快捷书签排与自研 Canvas 聚簇**：运行数十至数千轮必然溢出遮挡图表，且重复造 `@talaria/vela` `chart.marks` 已有能力。
- **独立底部模式甘特条**：额外挤占纵向看盘空间，不如直接复用 `Background` 竖向底纹直观。
- **将评估放弃的候选计划落盘为持久化 `Chart Overlay`**：污染 SQLite 图层历史与持久化来源筛选状态。

## Consequences

- 任意遵守可选 `decisionTrace` 协议的 `External Agent`（如 `talaria-trader`）即可直接点亮主图轨迹与复盘页六关漏斗；老版本网关与旧历史记录保持向后兼容。
- 后续扩展 `Decision Trace` 字段必须保持只追加、可空与向后兼容，且仍须严守零 CoT 红线；主图 `AI 轨迹` 显隐开关与 `Chart Overlay` 来源筛选保持永久解耦。

## 关联文档

- [GLOSSARY.md](../../GLOSSARY.md)：领域术语（含 `Analysis Conclusion` 与 `Decision Trace`）
- [ADR-0002](./0002-six-module-dag-and-permission-gateway.md)：六模块依赖 DAG 与统一权限网关
- [ADR-0008](./0008-vela-workspace-shell-and-layer-taxonomy.md)：Vela 工作台壳层与图层分类
- [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md)：三来源隔离、统一唤醒与功能分类
- [ADR-0012](./0012-phase2-execution-risk-ledger-and-backtest.md)：二期执行、风控账本、回测与 `AgentReplay`
