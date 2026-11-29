# Third-Party Notices

本仓库在构建与分发 Talaria v2 桌面及后台产物时依赖或计划集成以下第三方开源组件。分发产物时必须保留本文件及对应许可证与署名要求。

## Vela (`@luxalgo/vela`)

- 版本：目标集成 `@luxalgo/vela@0.10.17`（仅引入无头核心与 `@luxalgo/vela/plugin`；**严禁**引入 AGPL-3.0 的 `@luxalgo/vela-pinets`）
- 用途：桌面工作台主力 K 线与原生 WebGL2/Canvas2D 图表渲染核
- 许可证：Apache License 2.0
- 项目主页：<https://velacharts.dev>
- 代码仓库：<https://github.com/LuxAlgo/Vela>
- 许可证全文：<https://github.com/LuxAlgo/Vela/blob/main/LICENSE>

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

## dockview-react

- 用途：桌面多图分屏、标签组与可停靠面板布局引擎
- 许可证：MIT
- 项目主页：<https://github.com/dockview/dockview>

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
