# genpi v0.4 重构实施方案：从工作流引擎到「pi + 薄纪律层」

> 依据：account 项目 2026-12-27~28 真实使用数据（43 次路由 / 29 个 run / 9.2MB 产物 / `genpi stats` 聚合）。
> **范围说明：account 数据仅作设计依据（历史证据）。方案的实施、基线与验收全部落在 genpi 本体，不依赖外部项目重放。**
> 核心结论：VERIFY 触发 0 次、feature done 0/3、门禁 0 驳回、路由失败 13 连败 + 冲突率 21%——
> 纪律内核全天零产出，用户全程为路由/格式/仪式付成本。
> 方向：**不与 pi 抢入口**。pi 负责对话与执行，genpi 只保留 pi 没有的两样东西：
> **变更落地后的机器强制风险验证** + **跨会话记忆**。

---

## 0. 产品定义

**一句话**：genpi 是项目目录里的开发守护层——内嵌 pi 引擎负责对话与执行，自己只做 pi 没有的两件事：
**变更落地后的机器强制风险验证** 与 **跨会话的需求线记忆**。

- **目标用户**：在真实项目目录里以对话驱动开发的个人开发者。`genpi` 是唯一入口；pi 是内嵌引擎
  （npm 依赖 `@earendil-works/pi-coding-agent`），不是需要另行安装或打开的应用。
- **核心场景**：① 需求多轮落地（讨论→实现→自测→续做）；② 修 bug（先复现再修）；
  ③ 调研与业务闭环体检（audit）；④ 跨天/跨会话续做同一件事（需求线）。
- **价值主张**：对话体验与原生 pi 无差（零路由零门禁）；纪律集中在「改核心代码必验证」（代码强制）；
  记忆换会话不丢（current.md 每轮重注）。
- **产品边界**：不重写 pi 的工具循环/TUI/会话/多 provider；不劫持入口；不做多 agent 编排。

---

## 1. 目标与非目标

### 目标
1. 输入层零路由、零状态机：任何输入直通 pi 主循环，模型自己决定问还是做。
2. 纪律锚定在「变更 + 风险」而非「输入分类」：触及核心域文件的变更，自动跑不变量验证，代码强制、模型绕不开。
3. 跨会话记忆轻量可用：`current.md`（覆盖式）+ `history/`（追加式），注入体积 ≤ 20KB。
4. 闭环审计成为一等命令 `genpi audit`。
5. 把 v0.4 目标行为固化为 genpi 自身的规格测试（flow-shape），所有指标可度量。

### 非目标（明确不做）
- 不重做 7 路径状态机的任何替代物（没有"新流程"）。
- 不做多 agent / 编排扩展。
- 不追求存量 run.json 语义延续（历史只读归档即可）。
- v0.4 不动 pi 本体（所有改造在 genpi 扩展层完成）。

### 成功判据（v0.4 行为测试验收；「现状」列为历史实测参考）
| 指标 | 现状（实测） | v0.4 目标 |
| --- | --- | --- |
| 同一意图用户重复输入次数（历史实测：前缀误路由案例） | 3 次 | ≤ 1 次 |
| 「无法解析结果块」类硬失败 | 13 次（路由）+ 7 次（CLARIFY） | 0 |
| 变更后自动验证触发次数 | 0 | 触及风险文件的变更 100% 触发 |
| init invariants 模板覆盖典型缺陷类（数值溢出/快照联动/双向一致性/非法空值） | 无此机制 | ≥ 4 类 |
| 每轮注入记忆体积 | conclusion.md 250KB | current.md ≤ 20KB |
| 琐事仪式时长（装包截图类任务的前置流程） | ~7 分钟 3 道门 | 0 |
| genpi 本体测试基线 | 446 passed / 33 files / 11.9s（2026-12-28 实测） | 全程保持全绿 |

---

## 2. 目标架构

```
用户输入 ──► pi InteractiveMode（直答/执行一体，无路由）
                │
                ├─ 记忆注入：.genpi/threads/<id>/current.md（每轮注入，≤20KB）
                │            + facts.md（项目事实卡，保留现状）
                │
                ├─ [变更钩子] 轮末：git diff --name-only → 匹配 .genpi/risk.md glob
                │       命中 → 强制执行 .genpi/invariants.md 验证命令
                │       通过 → 放行；失败 → 失败输出回注模型原地修复；
                │       连续 3 次失败 → 硬停（fail budget，TS 强制）
                │
                ├─ [轻台账] ledger：任务标题/状态/commit 范围/钩子执行记录
                │
                └─ [方法注入] grill 提问/先复现再修 等行为模板（提示词，非节点）

genpi audit     独立命令：业务闭环走查 + 临时用例复现 → 结论入 current.md
genpi init      facts.md + risk.md + invariants.md 三卡生成（人审后生效）
genpi migrate   存量 .genpi 迁移（conclusion.md 拆两层、run.json 归档）
```

组件与现有代码的对应：

| v0.4 组件 | 来源/改造 | 主要涉及文件 |
| --- | --- | --- |
| 记忆层 | threads.ts 改造 | `src/engine/threads.ts`（245 行）、`artifacts.ts` |
| 变更钩子 + 风险引擎 | 新建 + init 升级 | 新 `src/engine/guard.ts`；`src/engine/facts.ts`（455 行）扩展 |
| 方法注入（grill/复现先行） | resources 现有注入机制 | `src/resources/index.ts` |
| 轻台账 | ledger 改造 | `src/engine/ledger.ts`（367 行） |
| audit | 现有 research 审查 prompt 固化 | 新 `src/commands/audit.ts` |
| 删除 | router/paths/gates/CLARIFY/yaml 协议/queue | `src/router.ts`(372)、`src/engine/paths.ts`(136)、`src/engine/loop-engine.ts`(1235 主体)、`src/agent/step-runner.ts` 协议部分、`src/engine/queue.ts` |

---

### 2.5 防漂移机制（回应「删掉状态机后，流程能否把控、上下文多了会不会漂」）

漂移分两类，v0.4 分别对待：

**A. 流程漂移（不按步骤走）**——明确放弃机器强制顺序。理由是实测从未生效：VERIFY 触发 0 次、
门禁 0 驳回、feature run 被用户中断 4 次。没人遵守的强制等于没有强制。补偿手段：
- 行为注入（resources 方法模板）：先落 tasks 清单再动手、每个可验证单元一 commit、bugfix 先复现再修、澄清时一轮一问；
- 长任务护栏（P2 新增）：单会话步数 > 20 或累计 diff > 300 行时，注入一条系统提示
  「建议先落检查点：commit + 更新 tasks 状态」（只提示不阻断，避免重蹈路由覆辙）。

**B. 内容/目标漂移（忘了目标、决策走样、改坏别处）**——v0.4 比状态机更强。
原理：**上下文越长注意力越稀释，所以锚点必须放在循环外部（文件/命令/git），且每轮重注，不依赖模型记性**。

| 锚点 | 生效时机 | 对抗什么 | 上下文越长越弱？ |
| --- | --- | --- | --- |
| facts.md 项目事实卡 | 每 step 重注 | 技术约定漂移 | 否（重注机制） |
| current.md 需求线结论 | 每轮重注（≤20KB） | 目标/已拍板决策漂移 | 否（重注 + 覆盖式保鲜） |
| tasks 清单文件 | 每轮重注（模型维护、盘上文件） | 步骤遗漏/半途而废 | 否（文件不进注意力衰减） |
| 不变量钩子 | 每次触及风险文件的变更后 | 改坏核心域（**代码强制，模型绕不开**） | 否（是执行，不是注意力） |
| git commit 检查点 | 每个已验证单元 | 一切漂移的可回滚硬锚点 | 否 |
| genpi audit | 手动/定期 | 未知业务缺陷（钩子管已知不变量，audit 管未知） | 否 |

关键实测论据：状态机的防漂移装置（VERIFY）全天触发 0 次；account 真实发生的漂移是
「65 个单测全绿但 14 个业务缺陷」的内容漂移——恰好只有钩子 + audit 能抓，流程拓扑抓不住。

### 2.6 流程形态：对话层自由，研发层有形（习惯层 + 底线层）

三层分工，回答「流程还会不会走」：

- **对话层（入口与节奏）**：输入直达 pi，无路由无门禁，steering 随时生效——对话是什么就是什么；
- **习惯层（行为注入，提示词而非节点）**：歧义先问（一轮一问 + 选项化）→ tasks 清单落盘 →
  每个可验证单元一 commit → bugfix 先复现再修 → 完成汇报固定含「改了什么 / 验证结果 / commit 列表」；
- **底线层（代码强制，全方案唯一强制点）**：触及 risk.md 文件的变更，invariants 未通过不得收尾。

任务规模自适应（v0.3「装包也走三道门」痛点的直接解法）：

| 任务规模 | 走法 |
| --- | --- |
| 小事（样式/文案/装包截图） | 直接做，钩子静默通过，零前置流程 |
| 中事（新功能模块/新依赖） | 自然澄清 1~2 问 → 清单 → 分步实现 + 钩子 + commit |
| 大事（M0~M8 级） | 用户分多轮推进；current.md 承接 + tasks 锚定 + audit 体检；原型/PRD 等交付物**按需产出**（用户要才产，不再状态机强制排队） |

典型 trace（对照实测案例「真机安装最新包验证」）：v0.3 走 GATE_REQ/GATE_DESIGN 等 3 道门约 7 分钟后被用户中断；
v0.4 预期 = adb install + 截图 + 汇报，源码 diff 为空钩子不触发，约 2 分钟收工。

### 2.7 用户面规格（命令清单与删除映射）

**保留**：

| 入口 | v0.4 变化 |
| --- | --- |
| `genpi`（TUI） | 主入口不变；输入不再被路由拦截，进度/摘要照旧入聊天流 |
| `genpi init` | 升级为三卡：facts.md（现状保留）+ risk.md + invariants.md（人审后生效） |
| `genpi stats [--json]` | 聚合源改为 ledger + 钩子执行记录；输出 key 尽量兼容 |
| `genpi runs` | 改列 ledger 任务历史（只读） |
| `genpi ext …` | 扩展管理不变 |
| `genpi --selftest / --demo-run` | 不变 |
| pi 原生 slash（/new /model /theme /resume 等） | 不变，且不再被拦截 |

**新增**：

| 入口 | 说明 |
| --- | --- |
| `genpi migrate` | 存量 `.genpi` 迁移（§4 映射表），检测到旧结构时首跑自动触发 |
| `genpi audit [--scope]` | 业务闭环体检：逐文件走查 + 临时用例复现，结论入 current.md（正式节） |
| `/genpi-audit`（TUI） | 会话内触发 audit |
| `/genpi-thread`（TUI） | 需求线列表 / 新建 / 切换（记忆层唯一入口） |
| `/genpi-guard reset`（TUI） | halted 后经确认恢复 |

**删除（v0.3 → v0.4 映射）**：

| v0.3 | v0.4 替代 |
| --- | --- |
| `genpi node`、`genpi acp --node` | 删除；ACP 缩减为「pi 直连 + 记忆注入」透传 |
| 路由前缀 `0/1/2/3/4/5/6` 与「`1 需求`」入队 | 直接说话：问句自然直答，交付意图自然执行 |
| `/genpi-stop` | 不再需要（无 run 可停；中断走 pi 原生） |
| `/genpi-runs` | `genpi runs`（只读历史）+ `/genpi-thread`（切换需求线） |
| `/genpi-new-thread` | `/genpi-thread new` |
| `/genpi-queue` | 删除（pi steering 覆盖「插入新需求」场景） |
| `--resume <runId>` | pi 原生 `/resume`（会话续跑）；`genpi runs` 仅只读历史 |

### 2.8 组件规格（实现契约）

**current.md（需求线记忆，覆盖式）**

```
# 需求线：<title>
## 当前状态      ≤30 行：目标 / 已拍板决策 / 进行到哪 / 下一步
## 已确认结论    ≤200 行：当前有效的架构/方案/契约（被推翻直接改写，不追加）
## 未决与待确认  ≤20 行：unconfirmed 摘要、开放问题
```

- 预算：全文 ≤500 行；注入前按节裁剪 ≤20KB（超限优先保「当前状态」「未决」两节）；
- 写入者：**引擎**在每轮收尾时重写（模型可建议修改，引擎合并——模型不自由追加）；
- 重写前旧文自动归档 `history/<ts>-<title>.md`。

**risk.md（风险面，引擎只读）**

- YAML：glob 数组（`**` 跨目录）；init 从领域代码生成草稿（资金/账单/schema/公共契约类目录与命名），
  人工编辑永远赢；
- 语义：轮末 `git diff --name-only` 任一路径命中任一 glob → 本轮为「风险变更」。

**invariants.md（不变量集，guard 执行）**

- 条目：`{ id, desc, cmd }`；init 模板验收 = 4 类缺陷各 ≥1 条
  （数值溢出拦截 / 快照联动 / 双向一致性 / 非法空值拒绝）；
- 触发：风险变更轮末依序执行；任一失败 → 失败输出回注模型原地修复；连续 3 轮未过 → halted。

**guard.ts（变更钩子，全方案唯一机器强制点）**

```
idle →(diff 命中)→ running(逐条 cmd, 留痕 ledger) → 全过 → idle
                                              → 有败 → repair(注入失败输出) → rounds ≥ 3 → halted
```

- halted：向用户输出报告，`/genpi-guard reset` 确认后恢复；
- 弱模式（无 git 仓）：以本轮写工具文件集 + mtime 变化近似 diff；
- 非风险轮零开销（一次 `git diff --name-only`）；只读操作永不触发；
- 已核实能力：genpi 扩展可挂 `pi.on("input")` 等事件（src/tui/app.ts 现状），step 结束点在 genpi 自有代码内。

**ledger（轻台账）**

- `task: { id, ts, title(用户原话截断), status: open|done|aborted, commits[], hookRuns[], usage }`；
- stats 新口径：钩子触发率 / 钩子首过率 / 平均修复轮 / halted 次数 / 用量；旧 run.json 双读为 legacy。

**flow-shape 规格用例清单（P0 落地，10 条）**

1. 纯问句 → 不建任务、不落文件、仅作答；2. 交付意图 → 建 task 直达执行、无强制澄清；
3. 「先不落文档」→ 仅 ≤10 行 unconfirmed 摘要入 current.md；4. 模型输出无 yaml 块 → 正常执行不判死；
5. diff 命中 glob → invariants 全跑并留痕；6. 未命中 → 零执行；7. 无 git 仓 → 弱钩子可用；
8. 连败 3 → halted + 报告；9. 步数 >20 或 diff >300 行 → 检查点提示（仅提示不阻断）；
10. 输入 `1 xxx` → 剥前缀执行 xxx + 一次性迁移提示。

## 3. 实施步骤（先立后破：新纪律上线之前，不拆旧纪律）

### P0 回归基线（0.5 天，genpi 本体）
- 基线锚定（已实测）：`npx vitest run` → **446 passed / 1 skipped / 33 files / 11.9s**；
  加 `smoke:e2e` 与 `genpi --selftest` 通过，作为重构护栏。
- 行为规格化：按 §2.6 流程形态把 v0.4 目标行为写成 genpi 自身的规格测试
  `test/regression/flow-shape.test.ts`（用例来自设计原则，不来自外部项目数据；10 条用例清单见 §2.8）：
  问句不落产物、交付意图直达执行、模型输出无 yaml 块不判死、
  触及 risk glob 的变更必触发钩子、无 git 时钩子降级可用、长任务护栏只提示不阻断。
- SDK 探针 `test/sdk-canary-guard.test.ts`：验证 pi SDK 1.12.0 工具拦截/轮末钩子能力。
- **验收**：以上全绿入主干。**在此之前不动任何源码。**

### P1 记忆层改造（1 天，独立可发布）
- `threads.ts`：线程产物拆两层——`current.md`（覆盖式，≤500 行预算，run 结束时重写）+ `history/<runTs>.md`（追加归档）。
- 迁移器 `genpi migrate`：存量 conclusion.md 按 `## N.` 节拆分，最新结论节进 current.md，其余进 history；迁移前 tar 备份整个 `.genpi`，失败可整体回滚。
- 注入切换：每轮注入 current.md + facts.md（替换 conclusion.md 直灌）。
- 新规则（吸取「widget 即焚」教训）：用户明示「先不落文档」的讨论，结束时仍以 ≤10 行摘要写入 current.md（标 `unconfirmed`）。
- **验收**：以 genpi 自仓 `.genpi`（自带 conclusion.md 历史堆积）为迁移样本，迁移后 current.md ≤ 20KB；threads.test.ts 全绿 + 新增迁移测试。

### P2 变更钩子 + 风险引擎（2~3 天，独立可发布——新核心先落地）
- 挂点选型（自审一修正）：**主方案 = 轮末 diff 扫描**——在 step 结束点（genpi 自有代码，不依赖 pi SDK 未验证能力）执行 `git diff --name-only`，匹配 `risk.md` glob。备选 = pi SDK 工具拦截（若 P0 探针证实可用则升级，拦截更及时）。
- 无 git 兜底：init 引导 `git init`（account 案例已证模型可代办）；仍无 git → 弱钩子（写工具调用计数 + mtime 扫描）。
- `genpi init` 升级为三卡：facts.md（现状保留）+ risk.md（核心域 glob：money/bill/repayment/schema/公共契约，自动识别 + 人工编辑）+ invariants.md（不变量命令清单 + 测试模板；模板验收 = 可覆盖 4 个红级缺陷）。
- fail budget 落地于此：不变量连续 3 次失败 → 硬停并向用户报告（替代原 step 级预算）。
- 证据链：钩子每次执行的 command/exitCode/outputTail 落 ledger（后续 VERIFY 证据来源）。
- 长任务护栏：步数 > 20 或累计 diff > 300 行 → 注入「先落检查点」系统提示（只提示不阻断）。
- **验收**：flow-shape 测试中触及 risk glob 的变更 100% 触发；不改源码的任务 0 误触发。

### P3 拆除路由与状态机（2 天，拆 4 个独立 PR）
- PR-a：删 `router.ts`，5 个 import 点（tui/app、loop-engine、acp×3）改直通；TUI 输入不再分流，进度/摘要照旧入聊天流。
- PR-b：删 `paths.ts` + loop-engine 状态机主体（INIT/CLARIFY/GATE_*…），保留 ledger 写入；worktree 隔离改可选（config `isolation: on|off|auto`，默认 off，auto=大 diff 或触风险文件时建议）。
- PR-c：step-runner 去 yaml 协议（`无法解析结果块` 判死路径删除；保留可选「结构化尾巴」，有则记、无则不罚）；evidence 改由钩子记录生成。
- PR-d：删 queue（run 没了，排队场景消失，pi 原生 steering 覆盖）；ACP 缩减为「pi 直连 + 记忆注入」透传；CI 同步：`prepublishOnly` 链、`router.live.test.ts`、`paths.test.ts`、`queue.test.ts` 等随删。
- 前缀迁移润滑：`1 xxx`/`2 xxx` 等历史前缀输入 → 剥前缀直执行 + 一次性提示「前缀已不需要」。
- bugfix 的「先复现再修」：转为方法注入模板（提示词），非节点。
- **验收**：34 - 删除项 + 回归基线全绿；`genpi runs`/`stats` 对旧数据只读兼容。

### P4 audit + 收尾发布（1 天）
- `genpi audit [--scope]`：业务闭环走查（逐文件 + 临时用例复现 + 断言翻转清单），结论入 current.md（正式节）+ history。
- README 重写（特性清单砍 2/3，只讲「pi + 变更后强制验证 + 跨会话记忆 + audit」）；新指标（钩子触发率/钩子首过率/audit 缺陷密度/重复输入率）入「可观测性」节，旧指标标 legacy。
- 发版顺序：dogfood 到 genpi 自身仓库（存量 .genpi 即迁移样本）→ 行为测试与 §1 指标达标 → `v0.4.0`。

**工期合计：6~7 天（单人），P2/P3 各含 0.5 天缓冲。**

---

## 4. 数据兼容
- 存量 `.genpi`（runs/threads/routing.jsonl/queue.json）：`genpi migrate` 自动迁移；routing.jsonl 与 run.json 保留为只读历史，stats 双读（新旧格式）。
- `genpi runs`/`/genpi-runs`：改为列出 ledger 任务 + 历史 thread；不可续跑语义删除（pi 原生会话 /resume 管会话续跑）。
- 破坏性变更集中记 CHANGELOG（路由/门禁/queue/节点出口 `genpi node`、`genpi acp --node` 移除）。

**迁移映射表（`genpi migrate`）**：

| 存量 | v0.4 处置 |
| --- | --- |
| `threads/<id>/conclusion.md` | 拆 `current.md`（最新结论重写）+ `history/<ts>.md`（全文归档） |
| `runs/<id>/run.json`、`phase-history.jsonl` | 只读归档；stats 双读（输出标 legacy 口径） |
| `routing.jsonl` | 只读保留（历史证据） |
| `queue.json` | 转 ledger open 任务或提示后清除 |
| `.worktrees/` | 原样保留；新会话默认主树（isolation=auto 可选） |

## 5. 风险与预案
| 风险 | 等级 | 预案 |
| --- | --- | --- |
| pi SDK 钩子能力不足 | 中 | P0 探针先行；主方案不依赖 SDK（轮末 diff 在 genpi 自有代码内） |
| 删状态机后长任务失控漂移 | 中 | 五层锚点（§2.5）：重注 + 钩子 + commit 检查点 + 长任务护栏提示 + audit 兜底；接受残余流程漂移并记录 |
| bash/sed 绕过写工具使钩子漏报 | 低 | 轮末 diff 扫描不依赖工具类型，天然覆盖 |
| 大迁移炸存量用户 | 低 | migrate 先 tar 备份，失败整体回滚；旧数据全程只读 |
| 用户前缀肌肉记忆 | 低 | 过渡期剥前缀执行 + 一次性提示 |
| 单人工期延期 | 中 | P1/P2 独立可发布，任意阶段可停在不坏状态；P3 四 PR 可分周 |

---

## 6. 三轮自审记录（每轮发现的问题已修正回方案）

### 自审一：技术可行性（对着代码问）
1. **registerTool 可能拦不住 pi 内置 edit/write**（app.ts:946 只注册新工具）→ ✅ 已修正：主挂点改轮末 diff 扫描（step 结束点在 genpi 自有代码，确定可行），SDK 拦截降为 P0 探针后的机会优化。
2. **无 git 仓库时 diff 失效**（account 初期恰无 git）→ ✅ init 引导 git init；弱钩子兜底（§P2）。
3. **bash/sed 改文件绕过工具拦截** → ✅ 已被轮末 diff 方案天然覆盖（选 B 的决定性理由）。
4. **yaml 协议同时服务 ledger 证据链，不能一刀切** → ✅ PR-c 保留可选结构化尾巴；证据改由钩子执行记录生成（更真实）。
5. **ACP 5 文件 import router，直接删必炸** → ✅ P3 明确 ACP 缩减任务；顺序 PR-a 先 TUI 后 ACP。
6. **stats 消费 run.json** → ✅ stats 双读改造列入 P3，输出 key 向后兼容。
7. 结论：**无不可行阻塞**；不确定性集中收敛到 P0 一个探针测试。

### 自审二：产品行为可行性（43 条输入逐条重演）
1. 问句/「先不落文档」误做工 → ✅ 无路由即根治。
2. **讨论内容即焚问题** → ✅ 新规则：明示不落文档的讨论仍写 ≤10 行 unconfirmed 摘要进 current.md（§P1）。
3. `1/方向A` 三连 → ✅ 无前缀，一次直达；过渡期润滑（§P3）。
4. CLARIFY「一轮一问+选项化」是**好行为**，删节点会连行为删掉 → ✅ 转为 resources 方法注入（成本零，§P3）。
5. 装包类任务被钩子误伤 → ✅ glob 只列源码/契约，diff 为空不触发（P2 验收项）。
6. 审查场景（只读）钩子不触发，14 缺陷怎么抓 → ✅ audit 命令补位；init 模板验收 = 覆盖 4 红级缺陷。
7. **queue 删除的自洽性**：queue 本是为「run 不可打断」补的洞，run 没了洞也没了，pi steering 覆盖 → ✅ 删除成立。
8. 结论：**全部 43 条行为有着落，无行为盲区**。

### 自审三：工程/迁移/成本可行性
1. **9k 行删 3k+ 不可一个 PR 干** → ✅ P3 拆 4 个独立可合并 PR，各由测试守门。
2. **CI 链引用被删模块**（prepublishOnly/router.live/paths.test/queue.test）→ ✅ 列入 PR-d 清单，否则发版即挂。
3. 迁移失败风险 → ✅ migrate 前置 tar 备份 + 整体回滚；旧数据只读。
4. **stats 指标语义变化** → ✅ 新指标定义入 README，旧指标标 legacy，不静默换义。
5. **最大残余风险：删状态机后长任务漂移**（pi 裸奔确实存在）→ ✅ facts 注入习惯保持 + audit 兜底 + 明确接受并记录残余风险（不做过度设计）。
6. dogfood 验证顺序（genpi 自身仓库为第二迁移样本）→ ✅ 已入 P4。
7. 结论：**工期 6~7 天成立；每阶段停在可发布状态，中途放弃不劣于现状**。

**三审总判定：方案可行。前提条件两条：P0 基线先建；P2 先于 P3 上线（先立后破）。**

---

## 7. 验收与回滚
- 每阶段末跑：`npm test`（446 基线全绿）+ `smoke:e2e` + flow-shape 行为测试 + `genpi --selftest`。
- 任一阶段不达标：该阶段产物单独 revert（PR 粒度），不影响已发布阶段。
- 发布后观察期 1 周：钩子误触发率 > 5% 或漂移事故 → 灰度开关 `genpi --legacy-flow`（保留 P3 前最后一个 tag 可回装）。

---

## 8. 补充评审（2026-12-28，用户质询「流程把控/漂移」后）

- 质询结论：**流程漂移是 v0.4 明确放弃的（有代价、有补偿），内容漂移是 v0.4 反而加强的**（锚点外置 + 每轮重注 + 机器强制钩子，见 §2.5）。
- 方案修订两处：① P2 新增长任务护栏提示；② 新增 §2.5 防漂移机制与锚点表。
- 二次质询「流程还会走吗」→ 修订：新增 §2.6 流程形态（对话层/习惯层/底线层三层分工 + 任务规模自适应表）。
- 三次质询「先完善文档」→ 修订：扩充 §0 产品定义、§2.7 用户面规格、§2.8 组件规格、§4 迁移映射表、§9 决策记录与开放问题。
- 判定维持：可行。防漂移的关键论证——锚点必须在循环外且每轮重注，任何指望「模型记性好」的机制都会随上下文增长失效，状态机也不例外（它的指令也是每步注入的提示词，删除它不损失这层防护）。

---

## 9. 关键决策记录（ADR 摘要）与开放问题

| # | 决策 | 关键理由 | 放弃 / 代价 |
| --- | --- | --- | --- |
| D1 | 删路由与状态机 | 实测零收益全成本：VERIFY 0 次、门禁 0 驳回、路由失败+格式判死 20 次 | 顺序性不再机器强制（§2.5A 行为注入补偿） |
| D2 | 纪律唯一强制点 = 变更钩子 | 钩子是「执行」不是「注意力」，不随上下文衰减；实测 VERIFY 从未运转 | 无事前门的形式感；拦截晚于事前 |
| D3 | worktree 默认 off（on/auto 可选） | 强制隔离是「无 git → research 旁路」的成因 | 主树直改风险由 commit + 钩子兜底 |
| D4 | current.md 覆盖式 + history 归档 | 追加式补丁文档不可读（250KB / 25 节实测） | 失去单一长文档的演化叙事 |
| D5 | queue 删除 | 其存在前提（run 不可打断）已消失，pi steering 覆盖 | 暂无任务预约能力（需要时按需回加） |
| D6 | ACP 缩减为透传 | 多路径 ACP 适配维护成本高 | `genpi acp --node` 能力移除 |

**开放问题（实现期拍板，不阻塞 P0）**：
1. pi SDK 探针若证实可拦截内置写工具，钩子挂点是否升级（更及时 vs 轮末 diff 简单可靠）；
2. `audit --scope` 语法与默认范围（全部源码 vs risk glob 交集）；
3. worktree `auto` 模式阈值（diff 行数 / 文件数）；
4. halted 恢复的交互形态（/genpi-guard reset vs 对话内确认）；
5. 同仓多 genpi 会话并发写 current.md 的冲突策略（是否沿用单活跃锁）。

---

## 10. 实施记录（2026-12-28，redesign-v0.4 分支）

| 阶段 | 状态 | 提交 | 要点 |
| --- | --- | --- | --- |
| P0 回归基线 | ✅ | （并入各阶段） | 基线实测 446 tests/33 files/11.9s；`test/sdk-canary-guard.test.ts` 探针（context/agent_before_settle/turn_end/registerCommand 六挂点钉进 d.ts 契约） |
| P1 记忆层 | ✅ | 75d1c30f | threads.ts 记忆层（pending 晋升+归档+预算钳制+conclusion.md 迁移+`genpi migrate`/启动自动）；loop-engine 注入切换 current.md |
| P2 变更钩子 | ✅ | 68a6793d | `src/core/guard.ts`（glob/卡片解析/pass-repair-halt 状态机/弱模式/guard-log）；`src/engine/cards.ts` 三卡 init；core 扩展接线（agent_end 评估+sendMessage 回注+长任务护栏+/genpi-guard）；flow-shape 5~9 单测 |
| P3 拆除 | ✅ | e2b1107c + bdc67873 | 删 router/loop-engine/paths/queue/bootstrap/node/run-picker（净 -1.1 万行）；step-runner 协议拆除；TUI 装配层重写（输入零拦截）；ACP 缩为 pi 直连透传（mapper 复用）；flow-shape 结构回归 4 例 |
| P4 audit+发布 | ✅ | 本次 | `src/commands/audit.ts`（buildAuditPrompt+runAudit 可注入）；`genpi audit`/`/genpi-audit`；stats guard 段；README/CHANGELOG 重写；version 0.4.0 |

**与方案的两处偏差（记录在案）**：
1. flow-shape 用例 1/2/4/10 采用「结构回归」形态（模块不存在/app.ts 体积预算/无 yaml 协议字面量/前缀参数报错），而非运行时模拟——运行时行为已由 pi 原生循环承载，模拟它等于重建路由。
2. guard 修复回注用 `agent_end` + `sendMessage{triggerTurn}`（方案主写 `agent_before_settle` 边界条目）——SDK 两处皆可，agent_end 实现更直白且测试可注入。

**最终实测**：201 tests / 25 files 全绿；`genpi --selftest` 7/7；`migrate`/`audit --prompt-only`/`stats` 真实入口冒烟通过。
发布前置（人工）：`npm run smoke:e2e --if-creds`（真模型全循环）+ dogfood 一周（方案 §3 P4）。


---

## 11. v0.5 优化记录（2026-12-29，v0.4 上线后三层清单全量实施）

A 缺陷修补：guard 防自咬（.genpi/** 过滤）、记忆节级预算、晋升互斥锁、invariants 超时+错误段提取、Windows 命令归一、init 收纳 .gitignore。
B 杠杆：audit→invariants 闭环（--apply）、风险面即时预警、隔离建议（顾问形态）、usage 统计进 stats、genpi tasks 命令。
C 健康：stats 路由段标 legacy、无模型 CI 面维持结构回归+单元（虚拟模型集成测试列入后续——SDK streamSimple 自定义 provider 可行，未入本期）。

验证：189 tests 全绿；真模型 smoke-e2e 复跑（含 guard 回合级变更修正后的触发验证）5/5；selftest 7/7。
遗留（下版候选）：guard 完全实时化（工具拦截强制）、虚拟模型无模型集成测试、多需求线会话级绑定。
