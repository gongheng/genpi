# Changelog

## 0.5.0（2026-12-29）— v0.4 能力硬化与产品飞轮

按 v0.4 上线后梳理的三层优化清单（A 缺陷修补 / B 杠杆 / C 健康）全量实施：

### 修正（缺陷级）
- **guard 防自咬**：引擎自写路径（`.genpi/**`）不再触发风险面（真模型冒烟实测：宽风险面下 guard 会被自己写盘触发）。
- **记忆节级预算**：硬截前 500 行 → 按节裁剪（「当前状态」「未决与待确认」永远全保，「已确认结论」吃剩余预算）——中段结论不再无声丢失。
- **晋升互斥锁**：同仓多会话并发晋升 current.md 互不覆盖（第二会话本轮 skip，pending 保留下轮晋升；崩溃残留锁 30s 可抢占）。
- **invariants 超时**：缺省 600s，条目可写 `timeout:`；挂死命令不再卡死收尾（exit 124）。
- **失败输出智能提取**：长输出优先取错误段（FAIL/Error/✗/AssertionError/error TS）而非被截掉错误的前 600 字符。
- **Windows 命令归一**：`./gradlew` → `gradlew.bat` 等；不再无声挂在 POSIX 假设上。
- **init 自动收纳 `.genpi/` 进 .gitignore**（真模型冒烟实测：模型按 `git add -A` 指令会把工作目录提交进仓库）。

### 新增（产品飞轮）
- **audit → invariants 闭环**：审计要求把红级缺陷写成 invariants 条目建议（latest-suggest.md）；
  `genpi audit --apply` 离线合并（按 id 去重，人工条目永远优先）——每个被审计抓到的缺陷从此变成 guard 的永久防线。
- **风险面预警**：写工具触及风险面 → 立即提示（收尾强制不变）；每回合一次。
- **隔离建议**：变更文件数超阈值 → 建议开隔离分支（顾问形态）。
- **记忆提醒**：风险变更通过但模型未写记忆 → 提醒存需求线（防 current.md 老化）。
- **用量统计**：agent_end 聚合 assistant usage → `usage.jsonl`；`genpi stats` 新增用量段。
- **`genpi tasks [--all]`**：轻台账只读列示。

### 其他
- stats 路由段标 **legacy**（v0.3 路由已拆除，仅历史可读；无记录时不再输出空态）。
- 测试 189 个全绿（新增：防自咬/超时/归一/错误段提取/节级钳制/晋升锁/audit 闭环/usage/gitignore）。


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
