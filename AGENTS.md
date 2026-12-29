## Agent skills

### Issue tracker

任务单与需求文档以本地 Markdown 保存在 `.scratch/<feature-slug>/`。See `docs/agents/issue-tracker.md`.

### Triage labels

使用标准分流标签：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。See `docs/agents/triage-labels.md`.

### Domain docs

单上下文布局（根目录 `GLOSSARY.md` + `docs/adr/` + `docs/architecture.md`）。涉及业务或架构设计时，参阅 `docs/agents/domain.md` 中的资料入口与按需读取规则。

### Document layout

文档放置约定见 `docs/agents/layout.md`。

### Testing

开发中只运行受影响的测试，按 `/local-test` 做：`pnpm --filter <pkg> test`（或 `pnpm vitest run <path>`）。全量测试 `pnpm test` 由 pre-push 钩子在版本号（`VERSION`）前两位变化时运行。

### Commit rules

禁止 `--no-verify`、`git add -A` / `git add .` 和强推。

## 偏好

### 设计取向

- 同一概念不因来源（人、静态策略、智能体）另起名词，用“标明来源”区分（2026-11-29，来源：链路 4 协同方式讨论）
- 历史数据仅按各交易所可直接下载的历史颗粒度归档，不通过常驻实时录制去补齐交易所缺失的远期细粒度历史；强平与盘口深度仅作实时看盘与证据快照切片，不纳入历史下载管理（2026-12-03，来源：多交易所数据层分层设计讨论）
- 交互与产出来源统一收敛为「人工、脚本、AI」三类，三类各自隔离且互相可读，非交易分析内容原则上不跨来源互删（唯一授权治理例外：允许 `HUMAN` 软停用 `AI` 图表标记与简报，绑定活跃 `overlay_touch` 预警时返回受影响预警提示；同时封堵 `upsertOverlay` 伪造 `source: "AI"` 原地覆盖）（2026-12-09，来源：第 4 部分人机协同与桌面交付讨论；2026-12-28 修订，见 ADR-0018）
- 所有脚本统一收敛在交易系统内部（确定性插件与盘面预警），不再单独区分或开放外部脚本通道（2026-12-09，来源：第 4 部分人机协同与桌面交付讨论）
- 人机协同以时间锚点与任务意图为主，允许外部智能体按实盘全量或回测不看未来的口径自由获取所需数据（2026-12-09，来源：第 4 部分人机协同与桌面交付讨论）
- 工作台指标与插件按交易功能与产出形态分为「市场数据 / 技术指标 / 市场结构 / 交易信号」四类，不以底层图表库来源单独拆类（已依 ADR-0011 §4 取消「仅看盘 / 核心·可预警」能力徽章，仅保留 `volume` / `vpvr` / `correlation-*` 自然物理例外）（2026-12-09，来源：第 4 部分人机协同与桌面交付讨论；2026-12-28 同步 ADR-0011 §4）
- 真实行情链路全面禁止任何本地 K 线合成（包括由 1m 跨周期聚合合成高周期 K 线，以及用逐笔成交或盘口头档改写未收盘 K 线预览）；实时看盘、单币预警与清单预警一律直接订阅并使用各交易所原生周期 K 线流。仅 `packages/research/src/synthetic-noise.ts`（`SYNTHETIC:*` 随机游走防过拟合噪声测试器）作为正式软件组件保留入库，通过标的前缀硬校验与真实行情严格隔离（2026-12-28，来源：K 线跳变排查与原生行情原则确认；同日 ADR-0018 补充噪声测试器边界）
