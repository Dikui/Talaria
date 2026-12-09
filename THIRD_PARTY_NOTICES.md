# Third-Party Notices

本仓库在构建与分发 Talaria v2 桌面及后台产物时依赖或计划集成以下第三方开源组件。分发产物时必须保留本文件及对应许可证与署名要求。

## Vela（`@talaria/vela` & `@talaria/vela-ui`，衍生自 `@luxalgo/vela`）

- 内部包名：`@talaria/vela`（`packages/vela`）与 `@talaria/vela-ui`（`packages/vela-ui`）
- 上游来源与基准版本：`LuxAlgo/Vela` `v0.10.17`（commit `83953609573087c4b17a0223ea321d42b6271fec`）与 `@luxalgo/vela-ui@0.4.4`（已移除直连交易所 `src/data/providers/*`、`src/browser.ts` 与非 `en`/`zh-Hans` 语言包；**严禁引入** AGPL-3.0 的 `@luxalgo/vela-pinets`）
- 用途：桌面工作台主力多图交互工作台主壳（`@talaria/vela/workspace` `VelaWorkspace`）、扩展槽（`@talaria/vela/plugin`）与原生 WebGL2/Canvas2D 图表渲染核（含内置第 2 类看盘辅助指标、画线工具与 `workspace.replay`）
- 许可证：Apache License 2.0（已在 `packages/vela/NOTICE` 与 `packages/vela-ui/NOTICE` 按 Apache-2.0 §4(b) 附加显著修改说明）
- 项目主页：<https://velacharts.dev>
- 代码仓库：<https://github.com/LuxAlgo/Vela>
- 许可证全文：<https://github.com/LuxAlgo/Vela/blob/main/LICENSE>
- 许可合规声明：全仓依赖与静态边界门禁确认 **零 AGPL-3.0 包引入**（显式封禁 `@luxalgo/vela-pinets`）。所有展示 Vela 图表或工作台的界面必须遵守下方 Apache-2.0 §4(d) 可见署名要求。

NOTICE 原文（Apache-2.0 §4(d)，须在所有展示 Vela 图表的页面保持可见署名 `"Vela"` 与主页链接 `https://velacharts.dev`）：

```text
Vela
Copyright (c) 2026 LuxAlgo
https://velacharts.dev

This product includes the Vela charting library, developed by LuxAlgo.

ATTRIBUTION REQUIREMENT

Any product, website, or application that displays charts rendered by this
software must show a visible attribution to the Vela project on every page or
screen where such a chart is displayed.

The library satisfies this requirement automatically: it renders an attribution
mark (the project logomark linking to the Vela project page) on the chart
itself, enabled by default. You may restyle or reposition this mark to fit your
design.

You may disable the built-in mark (renderer feature `attribution`) ONLY if you
display an equivalent visible attribution — the name "Vela" together with a
link to the project page above — elsewhere on the same page or screen, in a
place available to your users.

Removing, hiding, or obscuring the attribution without providing the
equivalent notice described above is not permitted.

This file constitutes the NOTICE file described in Section 4(d) of the Apache
License, Version 2.0: redistributions of this software, in source or binary
form, must include a readable copy of these attribution notices.
```

## Electron

- 用途：跨平台桌面应用外壳与后台守护进程生命周期管理
- 许可证：MIT
- 项目主页：<https://www.electronjs.org/>

## DuckDB (`@duckdb/node-api`)

- 用途：进程内 Parquet 列存读取、`DECIMAL` 与时间对齐（`ASOF JOIN`）防前视查询引擎
- 许可证：MIT
- 项目主页：<https://duckdb.org/>

## Node.js 内置 `node:sqlite` & CCXT & `@modelcontextprotocol/sdk` & `decimal.js`

- `node:sqlite`（`DatabaseSync`）：MIT（随 Node.js 24+ 内置，负责本地同步 ACID 热缓冲、核心状态与网关审计/草稿存储）
- `ccxt`：MIT（标准加密货币行情与场所规格接入）
- `@modelcontextprotocol/sdk`：MIT（标准 MCP 协议服务接口）
- `decimal.js`：MIT（精确十进制金融运算）
