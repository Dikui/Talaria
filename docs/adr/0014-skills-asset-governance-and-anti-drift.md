---
status: accepted
---

# ADR-0014：Skills 资产治理、防漂移门禁与运行时契约对齐

## 背景与动机

Talaria 通过仓库 `skills/<slug>/SKILL.md` 向外部 Agent 宿主（支持标准 MCP 的客户端）沉淀交易研判、风险控制与系统协同流程。然而在 ADR-0009 / 0011 / 0012 / 0013 快速演进过程中，现有 3 份技能（`price-action-pa`、`beyond-candlesticks`、`adaptive-level-commander`）出现了多处系统性契约漂移：

1. **已退场能力残留**：仍提及 [ADR-0013](./0013-retire-internal-microstructure-recording.md) 已移除的单所盘口深度、挂单墙与实时强平流；
2. **插件参数与信号名失真**：如 `indicator.kagi-state`、`indicator.renko-state` 的十进制字符串参数写法缺失/错误，误用伪信号名 `tlb_extreme` / `brick_flip`，误将 `evaluationMode: "on_bar_close"` 与插件参数写入 `plugin_signal` 预警条件，以及 `signal.liquidity-sweep` 默认值描述失准；
3. **运行模式与快照复现口径混淆**：未区分普通分析（`LIVE`）与历史回测/冻结快照复现（`BACKTEST`），出现无条件必传 `pluginIds` 绕过 `SNAPSHOT_REPLAY`、漏传 `analysisMode: "BACKTEST"` 导致网关退回 `LIVE`、以及未先提示调用 `freeze_or_get_snapshot`；
4. **回放沙箱与交易拟单字段漂移**：`adaptive-level-commander` 未在流程最前方隔离匿名防作弊沙箱（`/mcp?replaySessionId=<id>`），将 `anonymize: { enabled: true }` 误写为 `anonymize: true`，将 `consecutiveLosses` 误写为 `lossStreak`，并遗漏 `submit_trade_plan_draft` 顶层必填字段；
5. **网关主会话与沙箱边界缺少结构化护栏**：主会话 MCP Server 缺少精简高密度的 `instructions`，且 HTTP `/mcp` 会话复用时缺少 `replaySandboxSessionId` 作用域绑定校验。

经 Opus 5.5 与 Codex (`gpt-6.3-astra`) 交叉双审，确立以下 5 条长期不变量及分阶段演进路线。

---

## 决策内容

### 不变量 1：自包含资产规范

1. 仓库根目录 `skills/<slug>/SKILL.md` 为 Skills 资产的**唯一事实源**，严格兼容 `agentskills.io` 规范：
   - `name` 必须与目录名 `<slug>` 完全一致，仅允许小写字母、数字与单个连字符，禁止首尾连字符与连续连字符（`--`），长度 ≤ 64，且跨技能全局唯一；
   - `description` 非空，长度 ≤ 1024，且兄弟技能的触发边界保持清晰互斥；
   - 任何 Talaria 自定义扩展字段统一置于 `metadata` 键下，不污染顶层标准字段。
2. 允许在技能目录内使用 `references/` 等同目录相对文件并校验不断链；
3. **永不建立平级 `skills/_shared/` 目录，禁止任何 `../_shared/` 或跨技能 `../` 相对引用**。每份技能必须单装即可独立使用，跨技能协作引导仅标为“可选协作”。

### 不变量 2：网关主会话短指令 + 技能场景化硬红线

1. 核心权限、三来源隔离、风控限额与沙箱边界一律由 `Permission Gateway` 与 `Deterministic Core` 实施确定性代码级硬拦截，不依赖提示词自觉。
2. 主会话 MCP Server（`createMcpServer` 在 `!replaySandboxSessionId` 分支）在构造器中写入精简高密度 `MCP_MAIN_SERVER_INSTRUCTIONS`（核心红线前置 512 字符内，涵盖健康门禁、`BACKTEST` 显式模式与 `SNAPSHOT_REPLAY`、插件默认关闭需显式传参、三来源隔离与 `live`/`DRAFT_ONLY` 禁直下、以及结束留存结论）。
3. **匿名回放沙箱构造器彻底排除 `instructions`、Resources 与 Prompts**，不向沙箱会话泄露主会话指令或工具提示。
4. 鉴于不同外部宿主对 MCP `instructions` 的截断策略、懒加载与动态发现能力不一致，每份技能内部保留精简但完整的场景化硬红线；**不把技能行数写死为架构不变量**。

### 不变量 3：开发期两档防漂移门禁

1. **A 档（Phase 0，无构建毫秒级静态门禁）**：
   - 零外部依赖 ESM 脚本 `scripts/check-skills.mjs`（附 `scripts/check-skills.d.mts`）通过 `pnpm check:skills` 暴露，并**无条件挂入 `.githooks/pre-push`**（位于 `DEFAULT_BRANCH` 与 `VERSION` 过滤之前）；
   - Pre-push 钩子按每个实际待推送且去重后的非删除 `local_sha` 调用 `node scripts/check-skills.mjs --git-ref "$local_sha"`，直接读取 Git 对象校验，彻底消除脏工作区或非 HEAD 推送误判；
   - 校验覆盖：① Frontmatter 合法性、目录自包含、`skills/_shared` / `../` 禁令与同目录相对链接可达性；② 反引号内带前缀 `pluginId`（`(indicator|structure|signal|classic)\.[a-z0-9-]+`），对照 `plugins/**/src` 的 `PLUGIN_*_ID` 与 `packages/classic-indicators/src` 的真实 spec type，并**剔除** `packages/core/src/classic-adapter.ts` 的 `EXCLUDED_CLASSIC_SPEC_TYPES`（`volume`、`vpvr`、`correlation-coefficient`、`correlation-log`）；③ 反引号内紧跟 `(` 的蛇形 MCP 工具调用名（对照 `packages/gateway/src/mcp-server.ts` 的 `MCP_TOOL_NAMES`）；④ `RETIRED_IDS` 退场清单（`indicator.orderbook-liquidity`、`indicator.liquidation-flow`、`get_microstructure_state` → ADR-0013），命中即报错，仅允许带非空原因的单行豁免 `<!-- check-skills:allow-retired: <reason> -->`；
   - 同时提供 `--remind-range` / `--remind-commit` 非阻断语义提醒（输出至 `stderr`，退出码恒为 `0`），当变更触及契约敏感路径（`plugins/`、`packages/types/`、`packages/core/src/classic-adapter.ts`、`packages/gateway/src/mcp-server.ts`、`packages/gateway/src/mcp-resources-prompts.ts`、`packages/gateway/src/agent-context-service.ts`、`packages/gateway/src/permission-gateway.ts`、`docs/adr/`）却未触及 `skills/` 时提醒核对技能。
2. **B 档（Phase 1，有限强校验）**：
   - 仅对显式标记的可执行契约块与 `packages/gateway/src/mcp-resources-prompts.ts` 中的 Prompt 模板做有限强校验；
   - **不做全量自然语言反引号闭合词表**，避免把自由文本说明变成脆弱正则负担。

### 不变量 4：运行期契约对齐与回放沙箱死锁

1. Phase 0 暂不新增 MCP 工具，先通过既有 `list_plugins` 与工具列表能力进行运行期判定。
2. Phase 2 按需至多暴露 **1 个只读工具** `get_trading_skill({ slug, clientDigest? })`，由服务端比对包含 `references/` 在内的完整目录内容摘要，并绑定真实构建期契约版本（届时修复 `mcp-server.ts` 当前默认 `version: "0.1.0"`）。
3. `AgentReplay` 匿名防作弊沙箱永远锁定 **3 个字面工具**（`get_agent_replay_session`、`submit_agent_replay_decision`、`cancel_agent_replay_session`），测试必须对照写死字面列表断言而非生产常量；HTTP `/mcp` 会话在初始化时绑定 `replaySandboxSessionId` 作用域，后续 `POST` / `GET` / `DELETE` 命中已有会话时严格核对作用域一致性（拒绝跨会话复用、省略或附加冲突 `replaySessionId`），不一致一律写入 `DENY` 审计并返回 HTTP `403`（`code: "SANDBOX_SCOPE_MISMATCH"`）。
4. 运行期如涉及读取技能目录，`skillsDir` 必须由装配根显式传参注入，**严禁 `process.cwd()/skills` 隐式回退**。

### 不变量 5：外部宿主分发与未来桌面写盘边界

1. **不自造跨平台技能包管理器**（不移植原型中的 403 行安装脚本）。
2. 开发期采用本地源路径直链（如 `ln -s`）或标准社区命令行 `npx skills add <owner>/Talaria --skill <slug>`（参见 `skills/README.md`）。
3. Phase 3 须另立独立的桌面打包 ADR 后，方可决定将 `skills/` 纳入 Electron asar 外的只读 `extraResources`；桌面端优先采用只读动态展示。若确需写盘同步到外部宿主目录，必须同时满足四道安全阀：
   - **目录外归属凭证**（标记由 Talaria 管理，不写入目标技能目录内部干扰摘要）；
   - **完整目录内容摘要校验**（覆盖 `SKILL.md` 及 `references/` 全量文件）；
   - **写前复核**（执行写入前再次确认目标状态未漂移）；
   - **可回滚原子替换**（失败可无损恢复）。
   对于无凭证、外部托管、软链或已被人工手改的目标目录，一律保持只读，绝不覆写。

---

## 明确的不做清单（Non-Goals）

- 永不创建 `skills/_shared/` 或引入跨技能 `../` 引用；
- 不把技能 Markdown 行数写死为门禁或架构不变量；
- 不建立全量自然语言反引号闭合词表；
- 不自造跨平台技能包管理器，不移植原型 403 行安装脚本；
- Phase 0 不新增 MCP 工具，不将 `skills/` 打包进 Electron 安装包；
- 禁止在运行期代码中写 `process.cwd()/skills` 回退路径；
- 严禁向 `AgentReplay` 匿名沙箱泄露主会话 `instructions`、Resources、Prompts 或第 4 个工具。

---

## 分阶段推进与解锁条件

| 阶段 | 范围与核心交付 | 解锁条件 |
| :--- | :--- | :--- |
| **Phase 0（当前）** | 定稿 ADR-0014；修复 3 份现有技能的全部 P0 契约漂移；上线 A 档无构建 `scripts/check-skills.mjs` 并无条件挂入 `.githooks/pre-push`；上线主会话精简 `instructions`、沙箱构造器隔离与 HTTP 会话作用域绑定；新增 `skills/README.md`。 | 立项即执行，全部门禁与 `@talaria/gateway` 单测通过后本地收口。 |
| **Phase 1** | B 档有限强校验：仅校验显式标记的可执行契约块与 `mcp-resources-prompts.ts` 模板参数/信号名。 | Phase 0 稳定运行，确认现有技能与契约块标注规范就绪。 |
| **Phase 2** | 按需新增最多 1 个只读工具 `get_trading_skill({ slug, clientDigest? })`；含 `references/` 完整目录摘要比对；绑定构建期契约版本（修复 `mcp-server.ts` 默认 `0.1.0`）；显式注入 `skillsDir`。 | 出现外部宿主频繁持有过期副本、且 `list_plugins` + A/B 档门禁不足以消除运行期版本错配时解锁。 |
| **Phase 3** | 另立桌面打包 ADR；决定是否纳入 Electron asar 外只读 `extraResources` 与桌面端只读展示；若确需同步写盘则完整落实四道安全阀。 | 完成独立桌面打包 ADR 评审并具备端到端回滚验证方案后解锁。 |

---

## 关联文档

- [ADR-0009](./0009-three-source-isolation-unified-wakeup-and-functional-taxonomy.md)：三来源隔离、统一唤醒与功能分类
- [ADR-0011](./0011-unified-classic-indicators-tiered-precision-and-alerts.md)：经典指标分层精度与 `EXCLUDED_CLASSIC_SPEC_TYPES` 物理例外
- [ADR-0012](./0012-phase2-execution-risk-ledger-and-backtest.md)：二期执行、风控账本、回测与 `AgentReplay`
- [ADR-0013](./0013-retire-internal-microstructure-recording.md)：退场内置单所盘口/强平实时录制与对应微结构插件
