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
