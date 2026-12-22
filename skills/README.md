# Talaria Skills 开发与接入指南

本目录是 Talaria 外部 Agent 交易技能的**唯一事实源**（治理不变量见 [ADR-0014](../docs/adr/0014-skills-asset-governance-and-anti-drift.md)）。

## 1. 自包含资产规范

- 每项技能独立存放于 `skills/<slug>/SKILL.md`，兼容 `agentskills.io`：
  - `name` 必须与目录名 `<slug>` 一致（仅允许小写字母、数字与单个连字符，禁止首尾及连续连字符，≤ 64 字符，且不重名）；
  - `description` 非空且 ≤ 1024 字符，触发边界清晰互斥；
  - 可选参考文档置于同目录 `references/` 下，并确保相对链接可达；
  - **禁止创建 `skills/_shared/`，禁止任何 `../` 跨技能引用**；每份技能单装即可独立使用。

当前内置 4 份技能：

- `price-action-pa`：裸 K 与价格行为（PA）默认波段研判与 LWP 门禁
- `beyond-candlesticks`：Steve Nison《日本蜡烛图技术新解》蜡烛图形态与新价图研判
- `adaptive-level-commander`：多周期关键位、`indicator.market-regime` 自适应总控与 `AgentReplay` 回放沙箱协议
- `fangfangtu-price-action`：方方土 × Al Brooks 价格行为学全套体系（市场周期四阶段、`Always In`、`H1/H2` 数 K 线、`MM/AR` 目标与跨市场/期权/A 股适配）

## 2. 外部宿主接入方式

Talaria **不自造跨平台技能包管理器**，开发期推荐使用以下两种标准方式：

1. **本地源路径软链（推荐开发者使用）**：

   ```sh
   # 示例：将目标技能软链到你的宿主技能目录（替换为实际路径）
   ln -s /path/to/Talaria/skills/price-action-pa ~/.agents/skills/price-action-pa
   ln -s /path/to/Talaria/skills/beyond-candlesticks ~/.agents/skills/beyond-candlesticks
   ln -s /path/to/Talaria/skills/adaptive-level-commander ~/.agents/skills/adaptive-level-commander
   ln -s /path/to/Talaria/skills/fangfangtu-price-action ~/.agents/skills/fangfangtu-price-action
   ```

2. **标准社区 CLI**：

   ```sh
   npx skills add <owner>/Talaria --skill <slug>
   ```

## 3. 本地校验与 Git 钩子

确认仓库启用了 `.githooks`（`pre-push` 会无条件按实际推送提交 `local_sha` 的 Git 对象运行 A 档静态门禁）：

```sh
git config core.hooksPath .githooks
```

日常开发可随时运行：

```sh
# 校验当前工作树
pnpm check:skills

# 校验已提交的 Git 对象（与 pre-push 行为一致）
node scripts/check-skills.mjs --git-ref HEAD
```

如遇历史迁移文档确需提及已退场标识（`RETIRED_IDS`），仅允许在同行附带带非空原因的单行豁免注释：

```html
<!-- check-skills:allow-retired: 填写具体原因 -->
```
