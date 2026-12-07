# Talaria

Talaria 是面向日内与波段交易的本机确定性研究与人机协同分析桌面平台，采用 **Electron + TypeScript 单语言六模块架构**（[系统架构规范](docs/architecture.md)）。

> **历史版本说明**：v1 跨 Python / Rust / TypeScript 三语言的旧版实现已完整封存于本地 `archive/v1` Git 分支，供查阅历史公式与测试向量。当前 `main` 分支为 v2 全新底层骨架与设计基线。

## 六模块架构

1. **`Data Foundation`（数据底座）**：全系统唯一数据入口。首发接入币安 USDT 永续合约，基于 SQLite 热内联 + `DECIMAL(18, s)` Parquet 冷库与双时间模型（`Event Time` + `Available Time`），以 DuckDB 提供防前视快照与不可变 `Evidence Snapshot`。
2. **`Deterministic Core`（确定性核心）**：单线程确定性求值内核，动态加载同构 TypeScript `Plugin`（指标、市场结构、信号）并驱动预警；内部预留风控、执行、两阶段账本与外部对账接口（`Execution Seam`）。
3. **`Permission Gateway`（权限与接口层）**：所有在线交互的唯一入口，基于官方 MCP SDK 与四元组权限判定管控 `External Agent`（只读、提交 `Proposal Draft`、预留 `Latching Stop`）并保留不可变审计流水。
4. **`Workbench`（界面）**：基于 Electron + `@luxalgo/vela/workspace` + `@luxalgo/vela/plugin`（Apache-2.0，移除原 `dockview-react`）的桌面工作台，经 `Permission Gateway`（`TalariaGatewayProvider`）统一呈现 5 类不重叠功能边界下的看盘辅助、确定性插件图层、审阅确认草稿、离线研究与预警通知。
5. **`Research Tool`（研究工具）**：与核心共用同一数据底座与同一套插件的离线历史扫描与统计评估工具。
6. **`External Agent`（外部智能体）**：独立于系统之外运行，只能通过 `Permission Gateway` 提供的标准接口受控交互。

## 核心设计文档

- [系统架构与模块接口规范](docs/architecture.md)
- [领域词汇表](GLOSSARY.md)
- [架构决策记录（ADR-0001：单语言全栈）](docs/adr/0001-electron-typescript-single-language-stack.md)
- [架构决策记录（ADR-0008：VelaWorkspace 主壳与 5 类边界）](docs/adr/0008-vela-workspace-shell-and-layer-taxonomy.md)
- [第三方开源许可与署名](THIRD_PARTY_NOTICES.md)（含 `@luxalgo/vela/workspace` 的 Apache-2.0 §4(d) 可见署名要求；全仓确认零 AGPL-3.0 包引入，禁用 `@luxalgo/vela-pinets`）
