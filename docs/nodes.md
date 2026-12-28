> ⚠️ v0.3 遗留文档：描述的路由/状态机/门禁机制已在 v0.4 拆除（见 redesign-v0.4-plan.md）。仅作历史参考。

# 节点化能力使用指南（契约 16 扩展 / 35 / 36）

> 一句话：genpi 的每个流程节点（CLARIFY/DESIGN/PLAN/IMPLEMENT/REVIEW/VERIFY/CRITIC…）可以各配专属模型、
> 由 agent 互相制衡替代层层人工门禁，还能单独拎出来当一个独立 agent 用（CLI 或 ACP）。
> 完整纪律链（门禁/台账/预算/续跑）始终是默认形态，以下能力全部是**增量**，不配置即原行为。

## 三种形态总览

| 形态 | 怎么进入 | 人出现在哪 | 适用 |
| --- | --- | --- | --- |
| ① 完整循环（默认） | `genpi` 直接用 | DESIGN/PRD/MR 三道门（按策略） | 要完整纪律与可续跑 |
| ② 自治循环 | 配 `gates.design: "critic"` 等 | 仅 GATE_MR 一次（T2 设计仍人审） | 日常开发少打扰 |
| ③ 单点直跑 | `genpi node <STATE>` 或 `genpi acp --node <STATE>` | 永不 | 只要某项专职能力 / 外部管理器调度 |

---

## 形态②：自治循环（推荐日常）

目标项目 `.genpi/config.json`：

```json
{
  "models": {
    "clarifier":  "prov/轻模型",
    "designer":   "prov/中模型",
    "planner":    "prov/轻模型",
    "implementer": "prov/强编码模型",
    "reviewer":   "另一家/审查模型",
    "verifier":   "prov/轻模型"
  },
  "gates": { "design": "critic", "prd": "never" }
}
```

要点：

- **models 按节点角色**（契约 16 扩展）：状态 → 角色映射固定（见下表），未配置的角色跟随 TUI `/model` 当前选择。
  实现与审查建议配**不同源模型**——异构制衡才真有效。
- **gates.design 四档**（契约 32/35）：
  - `always`（缺省）：设计门人工审；
  - `t2only`：仅 T2 高风险（认证/加密/迁移/公共契约）人审设计；
  - `critic`：CRITIC 评审 agent 通过即自动批准（`gate_auto` 落史）；**T2 仍人审**；
  - `never`：直接自动批准（评审仍会跑，但不再拦）。
  - `gates.prd` / `gates.mr`：`always | never` 两档。`mr: never` = 自动推送+合并，高风险慎用。

### 状态 → 角色映射（paths.roleFor）

| 状态 | 角色 | 建议配型 |
| --- | --- | --- |
| CLARIFY | `clarifier` | 轻/快模型 |
| DESIGN | `designer` | 中档模型 |
| CRITIC | `reviewer` | **异构**审查模型 |
| PLAN | `planner` | 轻/快模型 |
| IMPLEMENT / FIX | `implementer` | 强编码模型 |
| REVIEW | `reviewer` | **异构**审查模型 |
| VERIFY | `verifier` | 轻/快模型 |
| 其余（RESEARCH/PRD/DEBUG/EXECUTE…） | 回落全局默认 | — |

### 推理档位（思考过程旋钮，契约 16 扩展）

```json
{ "thinking": { "clarifier": "low", "planner": "low", "verifier": "low", "designer": "medium", "implementer": "high", "reviewer": "high" } }
```

- 键 = 节点角色（同 models），值 = `off / minimal / low / medium / high / xhigh / max`；**缺省不配置 = 跟随 settings 全局档位（现状不变）**。SDK 按模型能力自动 clamp（不支持的档位/模型回落）。
- 依据：路由分类实测（thinking high→low：单次 6.2s→1.1s、$0.02→$0.0001，判定准确率不降）——机械性节点（澄清问法/拆任务/跑验收命令）不值得深推理，评审与实现保深档。
- 项目级覆盖用户级（`~/.genpi/settings.json` < `<项目>/.genpi/config.json`），非法值警告丢弃（同 gates 纪律）。

### CRITIC 评审的工作方式（契约 35）

feature 链在 DESIGN 之后固定经过 CRITIC（t0 短链/bugfix 除外）：

1. `reviewer` 角色的独立会话读 `design.md` + 需求原话，产出 `critic.md`：
   - `## 覆盖矩阵`：需求要点 ↔ 设计对应，逐条判定；
   - `## 阻断项`：「不解决就不能进计划」的问题，每项一行 `- [ ] 描述`（引擎机器解析该格式）。
2. **有未勾选阻断项 → 引擎自动打回 DESIGN**，阻断清单原文注入重试指令（模型不再盲改）；
   打回受 `gateChangeBudget`（缺省 3）上限，超限转 stopped 可 `--resume`。
3. 无阻断项 → 放行到 GATE_DESIGN；`gates.design: "critic"` 时引擎自动批准（T2 仍开门人审，门禁块含「critic 已通过」）。
4. 放行决定始终由**引擎代码按配置策略**执行——模型无权自我放行的不变量不破。

过程可查：`genpi log`（`critic_done` / `critic_blocked` / `gate_auto` 逐条落史）；台账里每步用量照常记录。

---

## 形态③：单点直跑

### CLI：`genpi node`

```bash
genpi node REVIEW                          # 审查当前目录 git 未提交变更（无需需求文本）
genpi node DESIGN "给导出加 CSV 格式"       # 需求 → design.md（当前目录）
genpi node DESIGN "..." --strict --out /tmp/稿  # --strict 开产物节校验（缺节 exit 3）
genpi node PLAN  --in ./design.md          # 设计 → tasks.md（--in 指向设计所在目录或文件）
genpi node CRITIC --in ./design.md         # 评审设计 → critic.md
genpi node RESEARCH "缓存方案选型"          # → conclusion.md
genpi node CLARIFY "需求原话"               # → 澄清问题清单
```

| 参数 | 说明 |
| --- | --- |
| `--in <路径>` | 输入：PLAN/CRITIC 必填（design.md 所在目录或文件）；REVIEW 可指待审路径 |
| `--out <目录>` | 产物目录，缺省当前目录；不存在自动创建 |
| `--cd <目录>` | 工具执行目录，缺省当前目录 |
| `--strict` | 产物契约校验（PLAN=tasks.md 格式；DESIGN/CRITIC/RESEARCH=必需节） |

- 可直跑节点仅六个：`CLARIFY / DESIGN / PLAN / REVIEW / RESEARCH / CRITIC`（文档进/文档出自包含）。
  **IMPLEMENT / VERIFY / GATE_MR 不开放**——它们的价值来自 worktree 隔离、pinned 验收命令、证据交叉、门禁这套链条，拎出来即退化成普通编码 agent。
- 退出码：`0` 成功 / `1` 步骤失败 / `2` 用法错误 / `3` 产物缺陷。
- 保留的校验：证据交叉、产物存在性（step-runner 层）照常生效；丢的是台账/门禁/预算/续跑——换来零打扰。
- 单节点与完整循环共用同一条执行面：角色模型选型、方法论提示词、工具集完全一致，各司其职不打折。

### ACP：`genpi acp --node <STATE>`

把节点注册成独立 ACP agent（Zed Agent Panel / ORCA 等外部管理器调度）。**每个输入执行一次该节点**，流式输出（文本增量 + 工具调用），结束带摘要与用量；会话取消即中止当前步骤。

Zed `settings.json`（command 用 `which genpi` 的绝对路径）：

```json
{
  "agent_servers": {
    "genpi-review": { "command": "/opt/homebrew/bin/genpi", "args": ["acp", "--node", "REVIEW"] },
    "genpi-design": { "command": "/opt/homebrew/bin/genpi", "args": ["acp", "--node", "DESIGN"] }
  }
}
```

- PLAN/CRITIC 模式下，线程工作目录须已有 `design.md`（缺则提示、不起模型调用）；
- `genpi acp` 不带 `--node` = 原有完整循环 agent（路由/门禁/台账，README「在 Zed 中使用」）；
- 不要在终端里直接跑 `genpi acp`——它经 stdio 说协议，终端里只会挂起等待。

---

## 需求工程严格化（契约 41）

需求澄清是最不能糊的一环——这里偏一点，实施偏一丈：

- **澄清产物化**：CLARIFY 必须产出 `requirements.md`（背景与目标/范围内/范围外/功能需求/验收标准/开放问题，六节机器校验，缺节不放行——与 design.md 同机制）；
- **提问纪律**（clarify.md）：先读代码与事实卡（能自查的不问用户）、只问会改变实现选择的问题（≤5 个、附带倾向答案）、验收标准必须可测；
- **GATE_REQ 需求确认门**：澄清结论由你确认「这就是我要的」才进 DESIGN（`gates.req: always` 缺省）；打回回 CLARIFY 补问；`req: "never"` 可关闭；
- **豁免收紧**：需求已附验收标准/复现命令才豁免（契约 21），豁免 = 原话即规格、连确认门一起跳过（理由落史）；
- **拷问式澄清（grill，契约 46，缺省）**：一轮一问（每问附 2–4 个具体选项，回个 "A" 即可）→ 1–2 句确认决策 → 基于答案追问下一分支（决策树逐支走到底）→ 分支走完产出 requirements.md。吸收自 grill-me（★2.7k）与 pi-grill-me（同底座 pi 扩展）；`clarifyMode: "batch"` 可回退一次性列齐的旧行为；
- **CRITIC 基准升级**：评审基准从需求原话升级为 requirements.md（存在时）——覆盖矩阵逐条对照你确认过的验收标准，实施不再跑偏。

## 精准实现四件套（契约 42/43/44/45）——少返工

- **任务↔需求追溯（42）**：PLAN 后双向对齐——requirements.md 的每条 MUST 都有任务覆盖、任务引用的编号必须真实存在，断链即打回 PLAN（任务行标注 (MUST-x)）；
- **任务级即时验收（43）**：IMPLEMENT 每任务编辑完当场跑该任务的验收命令，红即当场修（不勾选、不推进）——错误暴露点从 VERIFY 提前到当下，返工半径最小化；
- **仓库结构图（44）**：每步指令注入 `git ls-files` 摘要（≤60 文件全列，大仓两级目录聚合，1200 字符封顶、5 分钟缓存）——改文件前先定位，勿凭空猜路径；
- **项目宪法（45）**：facts.md 模板结构化（技术栈与命令/代码约定/禁区）——一次填好全项目生效；facts 缺失时首次 run 温和提示。

## 成本杠杆（契约 47/48，opt-in）

- **逐任务会话共享（47）**：`{ "taskSession": "shared" }`——IMPLEMENT 的多个任务共享一个模型会话（不重新冷启动、不重读代码）；代价是任务间上下文互染可能，缺省 per-task 隔离；
- **lean 文档态工具集（48）**：`{ "stepTools": "lean" }`——CLARIFY/DESIGN/CRITIC/RESEARCH/PRD/PLAN 只挂 read/grep/find/ls/write/edit，砍掉系统提示里 bash 等大块工具文档（router 同款裁剪实测 12.5k→447 input 的思路）；缺省 full 全集。

## 贴报错直达修复（契约 39）与记忆注入（契约 40）

- **贴报错**：直接把堆栈粘进 genpi——堆栈特征（JS `at …` 帧行 / Python `File "…"` + 错误词/位置标记）自动判为 bugfix 直达修复，REPRODUCE 步骤提示「原始报错即复现目标」，不再重新构造复现；
- **记忆注入量**：`{ "memory": { "recent": 10 } }` 配置跨 run 滚动背景的注入条数（缺省 5，≥1 整数）——配合事实卡（契约 37）让 genpi 越用越懂你的项目。

## t0 微改动轻路径（契约 38，opt-in）

最高频场景（改一行文案/小修）不该付 worktree+分支+PR 的全套成本：

```json
{ "t0Mode": "in-place" }
```

- **in-place**：T0 微改动在当前分支直接改（不建 worktree/分支）；GATE_MR 降级为「本地 diff 确认」——批准即本地归档，**不推送、不建 PR**，改动留在当前分支；
- **isolated**（缺省）：现状不变（worktree + 推送 + 自动合并）；
- 取舍：in-place 放弃隔离，换来零摩擦——适合个人仓库/无保护分支的日常；团队仓库/保护分支请保持 isolated；
- T1/T2 与 bugfix 不受影响（始终隔离）。

## 项目事实卡（契约 37）

`.genpi/facts.md`——genpi 的项目记忆，让每次 run 不必重新认识你的项目：

- **注入**：每个 step 的指令自动携带事实卡（2000 字截断），模型直接用已验证的命令与约定，不再现场探索；
- **自动记录**：feature run 的 VERIFY 通过后，验收命令（真实执行且 exit 0）自动记入「已验证命令」节（去重、20 行封顶）；手工区引擎永不触碰；
- **手工维护**：构建/测试/lint 命令、包管理器、代码约定、禁区文件——随便写；
- **查看**：`genpi facts`。

## 与外部管理器的分层（ORCA 类）

```
ORCA / 任意管理器：多票并行托管（每票一个 worktree + 一个完整 genpi run，或若干 genpi node agent）
  └─ genpi 引擎：单 run 状态机 + 门禁 + 证据校验（纪律层，代码强制）
       └─ 各节点：专属角色模型 + 方法论 + 工具集（可被形态③单独调度）
```

## FAQ

- **不配置任何新东西会变吗？** 不会。models/gates 全缺省 = 原行为逐字节一致。
- **评审太松/太紧？** 调整 `src/resources/critic.md`（审查标准即方法论措辞），或改 `gateChangeBudget` 上限。
- **想看评审挡下了什么？** `genpi log` 搜 `critic_blocked`；`critic.md` 在 run 目录里可全文读。
- ** Costs？** 每步用量照常落台账（`genpi stats` / phase-history）；CRITIC 多一次模型调用，换来少一道人工等待。
- **首次真跑建议**：拿一个不重要的小需求，用形态②配置完整跑一轮，重点看 CRITIC 阻断项是否在点上（`genpi log`），再决定是否长期开启。

## 契约与文件索引

| 能力 | 契约 | 核心文件 |
| --- | --- | --- |
| 节点角色化 | 16 扩展 | `src/engine/paths.ts`（roleFor）· `src/config.ts`（models）· `src/agent/step-runner.ts`（选型链） |
| CRITIC 设计评审 | 35 | `src/engine/paths.ts`（链/策略）· `src/engine/artifacts.ts`（裁决解析）· `src/resources/critic.md` |
| 节点出口 | 36 | `src/engine/node.ts`（CLI 核心）· `src/acp/node-session.ts`（ACP 会话面） |
