# Changelog

## 0.4.0（2026-12-29）— 重构：从工作流引擎到「pi + 薄纪律层」

依据 account 项目真实使用数据（43 路由/29 run）完成的方案重造，全文：docs/redesign-v0.4-plan.md。

### 新增
- **变更钩子（guard）**：触及 `.genpi/risk.md` 风险面的变更自动执行 `.genpi/invariants.md` 不变量；
  失败回注修复（连续 3 轮硬停，`/genpi-guard reset` 恢复）；留痕 `.genpi/guard-log.jsonl`。
- **需求线记忆**：`current.md`（覆盖式）+ `history/`（归档）；每回合重注系统提示（before_agent_start sections）；
  模型写 `memory.pending.md` 由引擎晋升；存量 conclusion.md 一键迁移（`genpi migrate` / 启动自动）。
- **`genpi audit [--scope] [--prompt-only]`**：业务闭环审计（只读走查，结论落 `.genpi/audits/`）；TUI `/genpi-audit`。
- **`genpi stats` 新增 guard 段**：触发/首过率/修复/硬停（旧 run 台账指标标 legacy）。
- **core 扩展**：长任务护栏（步数>20 提示先落检查点，只提示不阻断）；`genpi_task` 轻台账工具；
  `/genpi-thread` 需求线管理。

### 删除（Breaking）
- 路由器与 0-6 前缀强制（输入直连 pi）；七路径状态机与全部 GATE 门禁；CLARIFY 节点与 yaml 结果块协议
  （「无法解析结果块」整步判死不复存在）；run 队列；worktree 强制隔离（改为可选）；
  `genpi node`、`genpi acp --node`、`--resume`、`--demo-run`。
- ACP 缩减为 pi 直连透传（guard/记忆随行）。

### 实测基线
- 重构前 446 测试 → v0.4 216 测试全绿（删除项为已拆机制的测试；flow-shape 结构回归防回潮）；
  净删除 ~10,400 行（router/loop-engine/paths/queue/step-runner 协议/ACP 引擎编排）。
