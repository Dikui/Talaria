---
status: accepted
---

# ADR-0007：插件信号声明、多周期防前视数据契约与证据快照插件上下文

## 背景与决定

随着第 3 部分对通用技术指标、高周期共振结构（如多周期共振带）与组合信号插件的扩展，以及将历史研究扫描与证据快照只读图上回放搬入工作台，[ADR-0004](./0004-isomorphic-typescript-plugin-architecture.md) 与 [ADR-0003](./0003-duckdb-parquet-bitemporal-data-foundation.md) 原有的单周期插件输入和纯行情快照契约存在三处缺口：
- 预警规则与研究扫描面板无法在不硬编码插件内部实现的情况下枚举某个插件可发出的信号及其方向；
- 插件仅能读取当前看盘或扫描主周期（`ctx.bars`），无法声明并消费额外周期（尤其是更高周期）的已收盘 K 线；
- `Evidence Snapshot` 仅固化行情视图（K 线、衍生品、强平与盘口摘要），未记录冻结瞬间系统已加载插件的标识、版本、启停状态与参数，导致事后图上回放无法精确复现冻结当时的确定性插件上下文。

我们决定在保持 6 模块 DAG 与定点十进制铁律的前提下，扩展以下三项核心契约：

1. **可选信号清单声明（`signalsSchema`）**：
   - 在 `@talaria/plugin-sdk` 的 `PluginManifest` 与 `@talaria/types` 的 `PluginManifestSchema` / `PluginDescriptorSchema` 中新增可选字段 `signalsSchema?: Readonly<Record<string, PluginSignalSpec>>`，每个信号声明 `label`、`direction`（`"bullish" | "bearish" | "neutral"`）与可选 `description`；
   - `PluginRegistry` 在注册与热重载发现阶段校验 `signalsSchema` 结构合法性；`GET /api/plugins` 原样透出该声明，供预警规则创建面板与研究面板筛选信号。

2. **多周期数据需求（`extraTimeframes`）与严格防前视（PIT）语义**：
   - 在 `PluginDataRequirements` 新增可选 `extraTimeframes?: readonly Timeframe[]`，并在 `TalariaPlugin` 新增可选方法 `resolveDataRequirements?(params, primaryTimeframe)`（未实现时退回 `manifest.dataRequirements`），以支持按参数动态决定所需额外周期；
   - `PointInTimeView` 新增可选 `extraTimeframeBars?: Readonly<Partial<Record<Timeframe, readonly BarRecord[]>>>`；`PluginReadonlyContext` 新增 `getTimeframeBars(timeframe)` 方法：当 `timeframe === ctx.timeframe` 时直接返回 `ctx.bars`，当请求额外周期时返回经 PIT 过滤并冻结的已收盘 K 线数组（无数据时返回冻结空数组）；
   - `createPluginReadonlyContext(view)`、`DeterministicCore`（`computeChartStateInternal`、`processMarketTick`）与 `ResearchScanner`（`scan`、`runLookAheadAudit`、`auditFutureAppendInvariance`）统一按同一 `cutoffTs` 与 `instrumentId` 查询额外周期并强制执行三重防前视约束：`bar.isClosed && bar.tsAvailable <= cutoffTs && computeBarCloseTs(bar.tsEvent, tf) <= cutoffTs`（历史扫描时同时受主周期当前已收盘柱的 `maxEventTs + 1` 因果边界约束），确保尚未收盘或尚不可读的高周期盘中 K 线对插件绝对不可见，且向未来追加高周期 K 线不改变历史截断点的插件计算结果。

3. **证据快照插件上下文（`EvidenceSnapshot.pluginContext`）与向后兼容校验**：
   - 在 `@talaria/types` 定义 `SnapshotPluginContextEntrySchema`（`{ pluginId, version, enabled, params }`）与 `EvidenceSnapshot.pluginContext`，并在 `DataFoundationPort.freezeEvidenceSnapshot(options, reason, freezeOptions?)` 支持可选传入 `{ pluginContext }`（保留原有 2 参签名向后兼容）；
   - `DeterministicCore` 在 `ALERT_TRIGGER` 自动冻结以及 `PermissionGateway` 在 `freezeSnapshot` 时，自动收集当前已加载插件的 `pluginId`、`version`、`enabled` 与有效参数写入 `pluginContext`；
   - `SnapshotStore` 通过 `ensureColumn("evidence_snapshots", "plugin_context_json", "TEXT")` 无损迁移旧库，写入时按 `pluginId` 字典序与参数键字典序规范化保存至 `plugin_context_json` 与 `.manifest.json`；
   - **SHA-256 校验兼容性**：对于未记录 `pluginContext` 的旧快照（`pluginContext === undefined`，包括在 `readOnly` 模式下读取尚未迁移 `plugin_context_json` 列的旧 `snapshots.sqlite`），`canonicalPayloadHash` 保持原有纯行情规范化载荷计算，确保历史快照哈希 100% 向后兼容；对于携带 `pluginContext` 的新快照，将规范化后的 `pluginContext` 纳入 `canonicalPayloadHash` 计算与 `getVerified` 复核，任何对 `plugin_context_json` 的篡改都会触发 SHA-256 校验失败。

## 考虑过的备选方案

- **在插件内部自行缓存或通过 `DataFoundation` 回调按需拉取高周期 K 线**：会破坏 `Plugin` 零 I/O 纯函数边界与同源确定性，也无法在 `ResearchScanner` 的防前视与未来追加不变性审计中被统一拦截核验。
- **将盘中未收盘的高周期 K 线按截断时刻构造“部分高周期柱”暴露给插件**：会在高周期当前柱尚未定型时引入隐式重绘（repainting），造成看盘、预警与历史扫描口径不一致。
- **将 `plugin_context_json` 排除在 `sha256` 校验之外，仅作附属元数据存储**：虽然实现简单，但无法在事后审计与快照回放时发现参数记录被篡改的风险；通过按 `pluginContext !== undefined` 分支纳入哈希，既覆盖新快照完整性又零破坏旧快照。

## 后果

- **正面**：看盘、实时预警与离线研究扫描对多周期插件使用完全一致的 PIT 过滤与因果边界；证据快照同时固化行情与插件配置并受 SHA-256 保护，为工作台只读图上回放奠定可信基础。
- **约束与成本**：
  - 高周期数据仅在对应高周期 K 线实际收盘且 `tsAvailable <= cutoffTs` 后对低周期插件可见；
  - 图上回放遇到 `pluginContext === undefined` 的旧快照时，上层需按产品决策退回当前插件配置并显式标注提示；
  - 每个插件仍维持全局单份参数配置（多实例参数绑定留作后续独立演进）。
