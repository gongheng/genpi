> ⚠️ v0.3 遗留文档：描述的路由/状态机/门禁机制已在 v0.4 拆除（见 redesign-v0.4-plan.md）。仅作历史参考。

# genpi · 项目学习指南（onboarding）

> 目标读者：第一次接触本仓库、要读懂并改动的开发者。
> 配套文档：[README.md](../README.md)（用户视角）；行为契约以源码内「契约 N」注释为准，演进史见 git log。
> 本文回答「代码在哪、为什么这样设计、按什么顺序读」。

---

## 1. 一句话理解

**genpi = 把一套软件开发工作流（澄清→设计→批准→计划→实现→验证→MR）从"提示词纪律"内化为"TypeScript 代码强制"的 TUI 工具**，跑在任意业务项目目录里，基于 pi（`@earendil-works/pi-coding-agent`）作为模型执行层。

它解决两个结构性问题：

| 问题 | 旧形态 | genpi 形态 |
| --- | --- | --- |
| 复用税 | 工作流技能随项目拷贝，副本漂移 | `npm i -g genpi` 装一次处处用，项目内**零引用零拷贝** |
| 纪律可绕过 | GATE 门禁/fail budget/两阶段 done 靠提示词，模型可"合理化"绕过 | 状态机/门禁/预算是**机器代码**，模型无法自我放行 |

设计哲学一句话：**引擎是本体（纪律=代码），方法论是弹药（12 份 md 按状态注入）**。

---

## 2. 心智模型：五个关键词

读懂下面五个概念，就读懂了 genpi 的一半：

1. **需求线（thread）与 run**：`thread` 是同一需求的持续工作区（`<项目根>/.genpi/threads/<threadId>/`）——原型、PRD、设计、计划等产品交付物跨 run 累积，每步注入「已有产物 + 此前阶段」上下文；`run` 是该需求的一次阶段执行/审计记录（`.genpi/runs/<runId>/` 存 run.json/phase-history 以及 `tasks.md`/`diagnosis-latest.md` 等 run 专属执行文件——不跨 run 复用）。TUI/ACP 同一会话自动绑定同一条需求线，重启默认续最近线，`/genpi-new-thread` 开新线；旧 run 无 threadId → 产物仍在原 run 目录（兼容）。同一项目同时**最多一个活跃 run**（契约 15，`active.lock` wx 原子占位 + 实例 owner token：同一 run 被另一进程实例 resume 也被拒；崩溃残留按 pid 不可达判定，经 claim 仲裁原子接管）。
2. **路径（path）× 状态机**：需求路由到五条路径之一（另设 chat 闲聊放行出口），每条路径是一张**纯数据转移表**（`src/engine/paths.ts`）：

   ```text
   feature : INIT → CLARIFY → DESIGN → CRITIC → [GATE_DESIGN] → PLAN → IMPLEMENT → REVIEW → VERIFY → [GATE_MR] → ARCHIVE → DONE
                                                     └─ 设计评审（critic.md，阻断项引擎打回，契约 35）
            （VERIFY 失败 → DEBUG 诊断 → 回修复态 → 再验证，契约 23）
            （T0 短链：INIT → IMPLEMENT → VERIFY → [GATE_MR] → DONE；T2 链同 T1，指令强制回滚预案/安全轴）
   bugfix  : INIT → REPRODUCE → ROOT_CAUSE → FIX → REVIEW → VERIFY → [GATE_MR] → ARCHIVE → DONE
   research: INIT → RESEARCH → DONE          （只读、无门禁——结论即交付，v1.5）
   prd     : INIT → PRD → [GATE_PRD] → DONE   （只读产出 prd.md，一道人工批准，v1.9）
   ops     : INIT → CLARIFY → EXECUTE → DONE  （运维直通：合并/清理在主仓直接执行，不建 worktree/分支/PR，无门禁，v2.7）
   ```
3. **GATE（门禁）**：状态机在此**暂停死等**人工 `decide()`——approve 进下一态 / request_changes 回退携注（不扣预算）/ reject 终止。引擎代码强制，模型输出**永远**不能放行（契约 3）。
4. **fail budget**：每工作态默认 3 次**连续**失败额度（v1.10 语义澄清：任务推进或状态成功即重置；VERIFY 例外——为诊断循环 VERIFY→DEBUG→修复→再验证累计封顶），扣完 run 转 stopped 转人工，绝不无限重试（契约 6/23）。用户中断（escape）≠失败，不扣预算（契约 19）。
5. **台账（ledger）**：`run.json`（当前状态）+ `phase-history.jsonl`（每次转移 append 一行，含证据/预算余量/token 用量）。**恢复只信台账文件，不信对话记忆**（compaction-resistant，契约 7/12）——进程随便杀，重启即续（承接上下文也从 parentRunId 合账重建，v1.10）。

---

## 3. 全景地图

### 3.1 架构图（分层，箭头=依赖方向）

```text
                    ┌──────────────────────────────────────────┐
   用户 ──genpi──▶  │ cli.ts          入口：数据根→配置→凭证→TUI │
                    │ ext-manager.ts  扩展安装/卸载/剥离 pi 继承  │
                    └───────────┬──────────────────────────────┘
                                │
                    ┌───────────▼──────────────────────────────┐
   交互层            │ tui/app.ts      pi InteractiveMode 编排扩展│  ← 渲染全部委托 pi
                    │ tui/screens.ts  纯函数：消息/门禁块格式化    │
                    │ router.ts       需求→五路径+chat（模型/前缀  │
                    │                 /启发式，router 角色小模型）  │
                    └───────────┬──────────────────────────────┘
                                │ engine.start/resume/decide/steer/abort/stop
                    ┌───────────▼──────────────────────────────┐
   引擎层（核心）     │ engine/loop-engine.ts  ★状态机驱动/GATE/  │
                    │    budget/steering/pinned 验收/依赖引导    │
                    │ engine/paths.ts        五路径转移表（数据）  │
                    │ engine/ledger.ts       台账读写             │
                    │ engine/tasks.ts        tasks.md 勾选/验收解析│
                    │ engine/worktree.ts     worktree 隔离+MR+清理 │
                    │ engine/bootstrap.ts    装配工厂（组合根）     │
                    └──────┬──────────────────────┬──────────────┘
                           │ StepRunner(seam)     │ ResourceProvider
                    ┌──────▼──────────┐   ┌───────▼─────────────┐
   执行层            │ agent/          │   │ resources/          │
                    │ step-runner.ts  │   │ 12 份方法论 md+索引   │
                    │ pi SDK 唯一适配点│   │ （preamble 每步必带） │
                    │ 证据/产物校验    │   └─────────────────────┘
                    └──────┬──────────┘
                           │ AgentSession（SDK public API）
                    ┌──────▼──────────┐
                    │ pi-coding-agent │  模型会话/凭证/扩展/TUI 组件
                    └─────────────────┘
```

### 3.2 模块清单（全部源码 ~6100 行 + 12 份方法论）

| 文件 | 行数 | 一句话职责 | 关键契约 |
| --- | --- | --- | --- |
| `src/types.ts` | 97 | **单一类型源**：StateId/StepSpec（artifactRoots/verifyCommands）/StepResult（usage）/EngineEvent/RunRecord/Tier | — |
| `src/engine/paths.ts` | 91 | 五路径状态与门禁**纯数据表** + tier 链变体（chainFor）+ 门禁策略判定（gateAutoReason） | 3/5/20/22/30/32 |
| `src/engine/ledger.ts` | 208 | 台账：runId 生成（title slug）/run.json 读写/phase-history append（含 usage）/会话滚动摘要 | 2/12/24 |
| `src/engine/loop-engine.ts` | 840 | ★核心深模块：drive 循环/GATE 死等/budget（连续语义）/steering/中断/tier 链路由与豁免/pinned 验收注入/worktree 依赖引导/用量落账/PLAN 产物校验与 IMPLEMENT 入口三态/ops EXECUTE 指令/批准即合并编排/门禁策略自动批准（#approveMr 共用） | 3/6/13/15/19/20/21/23/24/25/30/31/32 |
| `src/engine/tasks.ts` | 45 | tasks.md 未勾选任务解析/回写勾选/验收命令提取（pinned 源） | — |
| `src/engine/node.ts` | 191 | P3 节点出口：`genpi node` 单节点直跑（解析/路径校验/指令组装/StepSpec 装配/strict） | 16/36 |
| `src/engine/worktree.ts` | 162 | ensureWorktree（created 标志+setup 引导）/mrPreview(提交完整性+批准后果告知)/pushAndMr(降级)/mergeAndClean(批准即合并：rebase 合并→确认 MERGED→本地/远端清理)/planCleanup+executeCleanup | 5/8/14/31 |
| `src/agent/step-runner.ts` | 373 | **pi SDK 唯一适配点**：StepSpec→AgentSession→事件流；证据交叉校验+恒真式审计+产物存在性+用量聚合 | 4/4a/16/17/24a |
| `src/resources/` | 12 md | 方法论按状态注入 + preamble 常驻；缺失降级不崩溃 | 10 |
| `src/router.ts` | 188 | 六出口路由（chat 放行、ops 运维直通：动词∧对象∧非问句形）+followUp 承接；附带 tier/豁免/标题生成；routerModel 小快模型穿插；分类会话精简装配（无工具/低推理）+ waive/tier 混合判定 + 问答优先偏置（buildRouterPrompt 导出供测试钉住） | 20/21/24/26 |
| `src/config.ts` | 178 | `PI_CODING_AGENT_DIR=~/.genpi` + 三级配置合并（含 worktreeSetup/models.router/gates 归一化）+ 凭证检测 | 9/32 |
| `src/engine/bootstrap.ts` | 69 | 组合根：把 runner/ledger/resources/git/config 装配成 engine | — |
| `src/engine/queue.ts` | 82 | run 队列（v2.7 契约 33）：FIFO 持久化 .genpi/queue.json（原子写/损坏容错）；引擎不感知队列——路由是展示层职责 | 33 |
| `src/stats.ts` | 161 | 台账统计（v2.7 契约 34）：纯读聚合（首验通过率/DEBUG 介入/门禁五类计数/budget 烧毁/墙钟时长/用量逆解析），人读 + --json 同一 report 单源 | 34 |
| `src/tui/app.ts` | 978 | pi InteractiveMode 编排扩展：input 接管分流（同步返回不吊主循环）/进度桥/footer/session_start 幂等/run 队列编排（入队·终态接续·/genpi-queue） | 15/18/33 |
| `src/tui/screens.ts` | 171 | 纯函数：欢迎语/路由说明/门禁块/步骤实时视图渲染/步末摘要（含用量） | 11 |
| `src/cli.ts` | 427 | `genpi` 命令面：--resume/--demo-run/--selftest/runs/stats/clean/install… | 34 |
| `src/ext-manager.ts` | 142 | 扩展独立管理：剥离 pi 继承(备份可回滚)+PackageManager | 17 |
| `src/acp/acp.ts` | 115 | `genpi acp` 入口（v2.6）：数据根 → ndJsonStream(stdout, stdin) → 连接生命周期；生产只读 chat 会话工厂（钉工具白名单） | 29 |
| `src/acp/agent.ts` | 193 | ACP 协议面：方法注册、sessionId→会话表、能力通告（仅 loadSession）、首帧延迟；只做协议↔编排翻译 | 29 |
| `src/acp/conversation.ts` | 552 | 无头编排：相位机 + 输入分流（复用 tui/app.ts、router 纯函数）驱动同一 LoopEngine / 只读 chat 会话；回合挂到停点 | 29 |
| `src/acp/mapper.ts` | 212 | 纯函数：引擎事件 / pi 事件 → SessionUpdate（yaml 结果块流式抑制、工具卡） | 29 |

> deletion test 结论：LoopEngine 是 deep module（删了纪律散落 N 处）；StepRunner 是 adapter seam（删了 pi API 渗入引擎与测试）；TUI 层是薄桥（删了仍可 headless 跑）——三个"保留"的理由都值得背下来。

---

## 4. 五分钟跑起来

```bash
# 源码开发
npm install && npm run build && npm link
npm test                     # 317 用例（引擎/路由（含 ops）/风险分级/门禁策略/证据强制/TUI 纯函数+队列分流/E2E/扩展/ACP/run 队列/台账统计/交互 P0-P1），全 mock 无需凭证（金丝雀为真实 SDK 事件形状钉子，无模型）
npm run check:resources      # 方法论无项目耦合残留

# 体验（无模型凭证也能看交互）
genpi --demo-run             # 无模型演示模式
genpi --selftest             # 数据根/配置/资源/SDK 四项自检
genpi clean                  # 列出可清理的终态 worktree（--force 执行；台账保留）

# 真实使用（需凭证：~/.genpi/auth.json 或 ANTHROPIC_API_KEY 等 15 个环境变量之一）
cd ~/code/任意项目 && genpi   # 打开即 pi 本体界面，直接输入需求
```

TUI 内交互速查：

| 输入 | 效果 |
| --- | --- |
| 直接描述需求 | 路由四选一自动开跑（`0/1/2/3/4 ` 前缀可强制指定路径，`0`=直答） |
| 闲聊（你好/谢谢/在吗…） | chat 出口放行：pi 原生直接回答，不进循环不建 run（T27） |
| `继续` / `continue` / `resume` | 续跑挂起的旧循环（stopped/gate 均可，v1.7/v1.8） |
| `a` / `c <意见>` / `r` / `p` | 门禁期：批准/要求修改/终止/预览审批对象（聊天命令，防误触） |
| 运行中输入任意文字 | steering：活跃步回合内直注（工具轮间生效），间隙落队下一步边界注入；不跳状态不扣预算 |
| 路由中输入 | 入队不丢字（日常手感#1）：路由完成后自动注入——工作路径→steering 携带，闲聊→补发后续消息 |
| `escape` | 中断当前步骤（不扣预算，run 转 stopped 可续跑）。**run 相位全程生效**——等首 token/建会话/长工具调用/任务间隙等无流式窗口也可中断；Q&A 等待期同样生效；**依赖引导（如 npm ci）执行中也能杀命令**（AbortSignal，置 stopped 且 resume 重试引导——日常手感#2）；**兼容 Kitty 键盘协议终端**（ESC 是 `\x1b[27u` 非裸 `\x1b`，经 pi-tui matchesKey 判定——旧裸字节比法在 Kitty/WezTerm/Ghostty/新版 iTerm 下完全死键） |
| `/genpi-stop` | 废弃当前 run（台账保留） |
| `/genpi log [n]` | 当前/最近 run 转移史尾部（路由/推进/预算/诊断留痕，T30） |
| `/genpi-runs`（空闲期） | genpi run 历史选择器：列当前项目台账（可续跑在前，标题/路径/节点/状态/时间）；选中后可继续运行（仅可续跑 run）/切换到所属需求线/归入当前需求线（迁移旧 run 交付物到共享工作区）/查看详情/转移历史/产物位置。pi 的 `/resume` 在编辑器提交层被内置处理（扩展拦截不到）且只列 pi 对话会话 |
| `/genpi-new-thread` | 开始新的需求线（旧需求线的共享工作区与产物保留；下一次工作创建新的 `.genpi/threads/<id>/`） |
| `/model` `/theme` `/resume` 等 | pi 原生命令照常可用（`/resume` 只列 pi 对话会话，不含 genpi run 台账） |

---

## 5. 核心机制精读

### 5.1 drive 循环（loop-engine.ts `#driveLoop`）——整个产品的心跳

```text
while (rec.status === "active") {
  emit(state_entered)
  ├─ INIT     → 直接跳 states[1]，continue
  ├─ ARCHIVE/DONE → status=done，run_done，退出
  ├─ 门禁态(查 PATHS[path].gates)
  │    → status="gate"，emit(gate_opened)，return   ← 死等 decide()，引擎不推进
  └─ 工作态   → #runWorkState() → StepResult
       ├─ aborted → status=stopped（不扣 budget），退出    ← 契约 19
       ├─ ok      → currentState=下一态，history(step_ok+evidence+usage)；
       │            budget[state] 重置（连续语义，v1.10；VERIFY 例外累计封顶）
       └─ fail    → budget[state]-1；≤0 → status=stopped  ← 契约 6
}
```

五个易错细节（都有回归测试）：

- **产物节校验**（契约 27，v2.4）：design.md / conclusion.md / prd.md 的节骨架此前只存在于方法论资源与指令面（提示词约定），模型写成一坨长文也能放行；现产物状态完成后机器校验必需节（`artifacts.missingSections`），缺节即 fail 携精确原因注入重试（`#runArtifactState`，与契约 25 同机制）。匹配是**正向白名单**而非子串（自审探针驱动）：只认 H2~H6、代码围栏外；标题规范化（去粗体/反引号标记、去含全角的编号）后，短名（方案/契约/范围…）须严格相等，全称允许后接分隔符尾注（「技术方案（含数据流）」）；子串匹配会让「方案对比」「背景调查」「引用格式说明」与围栏内 `# 回滚预案` 蒙混过关。T2 design 另需回滚预案节（契约 20 从指令面下沉为校验）；文件不存在不判（产物非空归 step-runner）。
- **零可解析任务 ≠ 全部勾完**（契约 25，台账 1107 复盘）：PLAN 产物无 `- [ ]` 行（模型写成「## 任务 N」标题式）曾被当作「全部勾完」，IMPLEMENT 3ms 零工作 ok:true 放行、靠 REVIEW 兜底；现 PLAN 完成即机器校验（fail 携原因注入重试指令），IMPLEMENT 入口三态判定，皆无 checkbox 行则先跑一步只重写清单再逐任务（engine.test ㊶㊷㊸）。
- **IMPLEMENT 是逐任务循环**：`#runWorkState` 用 `parseUnchecked()` 解析 tasks.md，**每个任务一次 StepRunner 调用**，完成一个 `tick()` 勾选一个并记 `task_done`（同时重置该态 budget——v1.10 连续失败语义；交错失败不误杀）；失败即返回由 drive 统一扣预算（engine.test ⑥⑦㉕）。
- **VERIFY 是 pinned 驱动**（v1.10）：tasks.md 验收行（extractAcceptanceCommands，含已勾选任务——验证是全量回归）升格为固定验收命令注入 spec.verifyCommands；含恒真式/平凡命令的验收命令在引擎侧剔除，落史（verify_pin_dropped）并以 run_warning 上屏（验收被削弱需用户可见）。
- **中断标志生命周期绑定 drive 循环**（v1.8，1607 回归）：`driving` 记录当前循环的 runId，`abort()` 仅在有活跃循环时置 `pendingAbort`；drive 启动清零、finally 复位——否则搁置旧 run 的残留标志会毒死下一个 run 的第一步（engine.test ⑮⑯）。
- **`start(onCreated?)` 回调在 drive 之前触发**：TUI 借此在初始 drive（CLARIFY/DESIGN…）期间就能响应 escape/steering，不会出现"第一步期间输入黑洞"。

### 5.2 GATE 决策（`decide()`）与门禁定义

门禁在 paths.ts 是数据：`{ artifact, approveTo, requestChangesTo }`。decide 三分支：

- **approve**：GATE_MR 特殊——先 `pushAndMr()`（成功建 MR 或降级 push+compare URL，**都不算 run 失败**，契约 14）；mode=mr（gh 真建成 PR）时接着 `mergeAndClean()`——`gh pr merge --rebase --match-head-commit <head>` → 确认 state=MERGED → 清 worktree/本地分支/远端分支，结果以 run_notice / run_warning 上屏（含 PR URL），失败零删除、不判 run 失败（契约 31）；再进 approveTo；
- **request_changes**：跳回 `requestChangesTo` 携人工 note 重跑，**不扣 budget**（人工反馈≠失败）；
- **reject**：status=rejected，产物保留，run_done("人工终止")。

### 5.3 StepRunner（step-runner.ts）——唯一的 SDK 边界

- **可测性**：`setSessionFactoryForTest()` 可注入 mock 会话，全部引擎测试无需真模型；
- **会话构造**：`createAgentSessionServices` + `ModelRuntime`（按 agentDir 缓存免冷启动）+ **services 按（cwd×扩展路径）Promise 级缓存（评审二轮 P2：三层扩展发现/设置读盘每 runner 只付首次，会话仍逐 step 新建隔离不变）** + `resolveCliModel` 解析角色模型；**codemode 工具显式装载+激活**（T39：SDK 会话默认连注册都没有——builtin 装载是 CLI 路径待遇；`createCodemodeExtension()` 入 extensionFactories + `setActiveToolsByName` 增量激活。沙箱脚本嵌套工具调用不进上下文，批量机械操作省 token；嵌套调用走同一工具管道，证据交叉校验照常生效）；
- **模型三级优先**（契约 16 扩展·节点角色化）：`config.models[role]`（clarifier/designer/planner/implementer/reviewer/verifier，状态→角色映射见 `paths.roleFor`；另有 `models.router` 供路由分类用小快模型，降延迟与成本）> 交互会话当前模型（跟随 `/model`）> 全局默认；
- **两阶段 done 的机器验证**（v1.6，契约 4）：收集会话内 `tool_execution_*` 真实 bash 执行记录，与模型自报 `evidence[].exitCode` **交叉校验**——VERIFY 态自报命令无真实执行对应、或 exitCode 不符 → 直接 fail（伪造证据）。这是"agent 宣称→机器验证"第二阶段的实现。v1.10 补强三件：①**恒真式/平凡命令审计** `masksExitCode`——VERIFY 自报命令含 `||`/`;`/无 pipefail 的 `|`/`$(`/反引号/行首 `!`/末尾单 `&`/平凡命令（`echo`/`true`/`:`/`pwd` 等恒 exit 0）即 fail（`npm test || true` 骗不过；`&&`/重定向不掩错、`set -o pipefail &&`（注意尾随空格）前缀管道放行）；②**pinned 固定验收**——每条必须真实执行且 exit 0，模型无权自选/省略/替换；③**产物存在且非空** `checkArtifacts`——自报 artifacts 逐个在 artifactRoots（运行目录/工作目录/绝对路径）下存在且非空，未落盘/空文件进不了门禁（契约 4a）。
- **采集形状钉子（评审二轮 P1，真 bug 修复）**：真实 SDK 事件中 bash 的 exitCode/output 在 `result.structuredContent`（snake_case：`exit_code`），不在顶层——旧采集读顶层恒 undefined，**真实证据从 T38 起从未被采集**（mock 同形未繁觉，非 VERIFY 态静默放行、VERIFY 态误报无法复核）；现 `bashExecResult` 按真实形状采集并兼容旧顶层字段，测试⑮用真实 SDK 会话（嵌套管道、无模型）钉住形状，SDK 升级改形状会红灯；VERIFY 自报缺 exitCode 字段报「结果块格式不完整」而非误导性「与真实执行不符」。**E2E 反馈校准（v2/v3）**：管道按末段断言分析（`cat f | grep -q x` 放行，末段 head/tail/tee/wc 等恒 0 变换器仍拒）；`test "$(cmd)" = "期望"` 内容断言放行（其余 $() 拒）；证据匹配升级段落级（模型自报裸命令、真实执行 `cd X && cmd` 链——链整体退出码比对，伪造拦截不放松）；artifactRoots 补项目根（模型自报 `.genpi/runs/…` 相对路径）。校准由 `npm run smoke:e2e` 真模型全循环回归把守。
- **token 用量聚合**（契约 24a，v1.10）：订阅 `message_end`（assistant.usage）聚合 in/out → StepResult.usage → 事件与台账；失败重跑也计量（成本诚实）。
- **pi SDK 锁步**：`@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-tui` 在 `package.json` 均为**精确**同版本（禁 `^`——范围漂移会把 SDK 推到新版而 pi-tui 留在旧版，产生嵌套第二份 pi-tui：金丝雀测一份、TUI 跑另一份）；`sdk-canary.test.ts` ⑧ 钉住「两处声明精确相等 + 已装 `@earendil-works/pi-*` 全为该版本且无嵌套副本」。升级只走 `npm run bump-pi [x.y.z]`（查上游→写两处→`npm install`→跑 SDK 金丝雀；不提交、不碰 src/docs），绿后按其打印的人工清单：复核契约 28 前提并更新「复核未变」版本号、扫读 CHANGELOG 对 genpi 直接触点（`createAgentSessionServices` / `setActiveToolsByName` / `SessionManager` / `matchesKey`）、全量 `npm test` + `genpi --selftest`、核对 `engines.node` 与 `typebox` 精确 pin 仍一致，再提交。

### 5.4 台账与产物（ledger.ts）

```text
<项目根>/.genpi/
├── config.json                # 可选项目级配置（mrTarget/branchPrefix/worktreeDir/worktreeSetup/budget/models+router）
├── conversation.md            # 会话滚动摘要（契约 24/E：每终态一行，新 run 注入最近 5 条背景）
└── runs/
    ├── active.lock            # 单活跃占位（{runId, owner, pid}：wx 原子创建；本实例自持幂等；终态释放；崩溃残留/终态经 claim 仲裁原子接管）
    └── <runId>/
        ├── run.json           # { id, path, title?, tier?, request, status, currentState, budget, sessionIds, worktree?, baseSha?, needsSetup?, parentRunId? }
        ├── design.md / tasks.md / conclusion.md / prd.md / mr-body.md   # 各状态产物（GATE 审批对象；mr-body 为 MR 描述）
        └── phase-history.jsonl # append-only：{ ts, from, to, event, evidence?, budgetLeft?, note?, usage? }
```

每次转移**先 append history 再 writeRun**，进程随时可杀。resume 从 run.json 重建：gate/stopped@门禁态 → 重开 GATE；其余 stopped → 转 active 续跑；done/rejected 拒绝（v1.8 语义）；有 parentRunId 则从台账重建承接上下文（v1.10，不信进程内存）。

### 5.5 worktree 隔离与生命周期（worktree.ts）

feature/bugfix 在 `.worktrees/<runId>/` 建独立分支（前缀 `feature/`），主工作树零污染；`baseSha` 记入 run.json 供 GATE_MR 预览 diff。`ensureWorktree` 返回 `created` 标志：新建后按需执行 `worktreeSetup` 配置命令（如 `npm ci`）——新 worktree 无 gitignored 依赖，不引导则首次 VERIFY 必白烧一轮 budget+DEBUG 才发现「依赖没装」（v1.10；失败告警不阻塞）。目录被清但分支保留时自动挂回既有分支（`created=false`，resume 补建用）。`mrPreview()` 机器检查**提交完整性**：零提交（MR 将为空）或 worktree 有未提交变更（push 不含）→ 预览顶部警告。`pushAndMr()`：**平台匹配才走 gh**（`remoteHost` 检测——gh 是 GitHub CLI，仅 mrTarget=github 且远端真是 github 时调用；gitee/gitlab 远端或平台不符直接降级 compare，不白调）；成功 → 建 MR（描述由 mr-body.md 富化）；无/失败 → push + compare URL 降级。终态 run 的 worktree/分支用 `genpi clean [--force]` 清理（干跑列示，台账永久保留）；**防丢检查**：分支 tip 未被任何远端引用包含（未推送/推送降级/中断的 run）时 worktree 与分支均自动保留并给出手动出路——本地未推送提交永不因 clean 丢失。genpi 永不改 `.gitignore`/git 配置（契约 8）。

### 5.6 TUI 编排（tui/app.ts）——薄桥的设计

复用 pi `InteractiveMode`（不自绘），genpi 以**内联扩展**接入，只做三件事：

1. **接管输入**：`pi.on("input")` 返回 `{action:"handled"}` → 纯函数 `routeUserInput()` 分流——**待答问题 > 门禁命令 > 挂起续跑 > 新循环(engine.start) > 运行中(steer)**；门禁命令解析 `parseGateCommand()`（a/c/r/p）。分流逻辑全部纯函数可测（tui.test）。`genpi/user` 回显用 pi 原生 `UserMessageComponent` 渲染——与真用户消息同款视觉（主题 userMessageBg 背景高亮，dark/light 内置主题均已设置），› 前缀区分回显与闲聊透传的原生渲染。**关键纪律（T37）**：input handler 必须同步返回——`engine.start` 后台驱动（`void + .catch`），绝不在 await 链上等引擎（否则 pi 主循环被首条 prompt 吊死，后续输入落入 pendingUserInputs 缓冲被静默吞掉——「问答答案被吞」的根因）；闲聊放行走 `sendUserMessage({deliverAs:"followUp"})` 程序化发送（streaming 期排队下一轮，Promise.resolve 桥接挂 catch 防 unhandled rejection）。
2. **进度桥**：引擎 emit 的 EngineEvent → `sendMessage`(入聊天流)/`setWidget`(步骤实时尾随)/`setStatus`(footer 常显 `path·STATE`)。
3. **会话启动钩子**：`session_start` 时 listRuns 找 active/gate/stopped → **仅提示不自动复活**（v1.7 用户主导：回「继续 <runId>」续跑；活跃 run 期间新需求入队（契约 33），无活跃 run 则照常开新循环）。

### 5.7 配置与数据根（config.ts，契约 9）

- `applyDataRoot()`：`PI_CODING_AGENT_DIR=~/.genpi`——凭证/模型设置/会话转录与 `~/.pi` **完全隔离**；
- 三级合并：内置默认 < `~/.genpi/settings.json` < `<项目根>/.genpi/config.json`；
- `hasCredentials()`：auth.json **或** 15 个常见 provider 环境变量（v1.6 放行）。

### 5.8 扩展独立管理（ext-manager.ts，契约 17）

初始**零扩展**：首次启动一次性剥离从 pi 复制 settings.json 带来的 packages/extensions 配置并把已装目录移入 `~/.genpi/.pi-inheritance-backup/`（可回滚）；此后仅 `genpi install/uninstall/list/update`（复用 pi PackageManager，装于 `~/.genpi`）。内联 `extensionFactories` 是编程 seam（genpi 编排桥自身基于它），不是用户入口。

---

## 6. 一次 feature 需求的生命周期（把模块串起来）

以"给我的网站加个登录页"为例：

1. **入口**：`cli.ts` → 数据根/配置/凭证检查 → `tui/app.ts runTui()` → 装配 pi InteractiveMode；
2. **路由**：用户输入 → `parsePrefix`（无前缀）→ `classifyWithModel`（一次性内存会话判断 feature，可用 `models.router` 小快模型）→ `heuristicRoute` 兜底；
3. **开 run**：`engine.start("feature", …)` → ledger.initRun 建 `runs/<id>/` → `ensureWorktree` 建隔离分支（记录 baseSha）→ `onCreated(runId)` 回调让 TUI 立即进入 run 相位；
4. **CLARIFY**：`#runStep` 构造 StepSpec（状态指令+需求+preamble+clarify.md 方法论）→ StepRunner 建 pi 会话跑 → agent 追问以 `question` 事件流出 → `deps.ask()` 经 TUI 收答案 → 问答上下文累积注入后续步骤（≤5 轮，不扣预算）；
5. **DESIGN**：产出 design.md 落 run 目录 → **CRITIC**（契约 35）：reviewer 角色独立会话评审设计，产出 critic.md（覆盖矩阵/阻断项节校验）——有未解决阻断项引擎打回 DESIGN（gateChangeBudget 有界）；`gates.design:"critic"` 通过即自动批准 → 进 GATE_DESIGN：status=gate，聊天流出紧凑门禁块（对象+行数+批准后果+每次都在的操作提示），引擎死等；
6. **用户回 `a`**：`decide(approve)` → currentState=PLAN → tasks.md 生成；
7. **IMPLEMENT**：逐任务循环——每任务一个 step（工作目录=worktree，角色=implementer，注入 implement.md+git-workflow.md），完成即勾选；用户中途输入 = steering 回合内直注（工具轮间生效；间隙排队下一任务边界注入）；
8. **VERIFY**：跑 pinned 固定验收命令与项目验证命令，`tool_execution_*` 真实记录与自报 exitCode 交叉校验（恒真式构造拒绝）；失败扣 budget 转 DEBUG 诊断→修复→再验证（3 次累计耗尽转 stopped）；
9. **GATE_MR**：mrPreview（diff 摘要+提交完整性警告）→ 用户 `a` → pushAndMr（gh 建 MR——描述由 mr-body.md 富化：需求原话/路径/分级/产物指路；或降级 push+compare URL）→ mergeAndClean 自动合并清理（契约 31，仅 PR 建成时）→ ARCHIVE → DONE，footer 归位，聊天流 run_done。

中断视角：任意时刻 `escape` → runner.abort → StepResult.aborted → 不扣预算转 stopped；重开 genpi 只提示一行，回"继续"→ resume 从台账续跑。

---

## 7. 测试地图（317 用例，全部无需真模型；另 smoke:e2e 真模型全循环冒烟、smoke:acp ACP 子进程冒烟（无凭证）——发布前必跑）

| 测试文件 | 覆盖 | 怎么 mock |
| --- | --- | --- |
| `engine.test.ts`（37） | ★drive 循环全语义：四路径转移/GATE 死等/budget 连续语义（交错重置）/request_changes 不扣/steering/resume（含承接重建与补建 worktree；终态不白建）/中断/Q&A 期间 stop/escape 逐问终止/**依赖引导可中断+needsSetup 重试（单写者防并发写台账）**/搁置不毒死新 run/T0 短链/T2 注入/prd 循环/CLARIFY 豁免/标题落账/pinned 接线/worktreeSetup/用量落账/**run_done 用量总账**/worktree 失败置 stopped/active.lock 原子单活跃/mr-body 富化/ops 路径（不建 worktree、零门禁、豁免落史、承接提示）/批准即合并编排（merged·merge_failed 落史、run_notice·run_warning） | StepRunner 全 mock（makeWorld） |
| `step-runner.test.ts`（20） | SDK seam：注入装载/证据交叉校验（伪造 exitCode→fail）/恒真式+平凡命令审计拒绝与放行清单（含 pipefail 管道）/pinned 三情形/产物非空/用量聚合/**真实 SDK 事件形状钉子⑮（嵌套 bash 照发 tool_execution_*，exitCode 在 structuredContent.exit_code）**/services 缓存⑯/缺字段诊断⑰ | `setSessionFactoryForTest` |
| `worktree.test.ts`（15） | 真实 git 仓：worktree 隔离/挂回既有分支/复用补 baseSha/mrPreview/提交完整性警告/planCleanup+executeCleanup（干跑与执行，未推送分支防丢保留；已删分支仅清 worktree）/pushAndMr body-file/平台匹配才走 gh/AbortSignal 杀长命令/mergeAndClean 命令序与零删除不变量（无 gh 真实仓） | 玩具 git 仓/fake exec |
| `ledger.test.ts`（3） | 台账原子写：tmp+rename 无残留、后写为准；active.lock 原子占位（独占/接管/验主幂等）；conversation 裁剪（bounded 增长） | 临时目录 |
| `e2e-headless.test.ts`（3） | 垂直切片：feature 全循环四件产物/push 降级/单活跃 | fake runner+玩具仓 |
| `tui.test.ts` + `screens.test.ts`（22） | 纯函数：routeUserInput 分流（含 routing-queue 入队）/parseGateCommand/isEscapeInput（legacy+Kitty 协议）/escapeAction（run 相位全程可中断）/渲染（含用量展示） | 无 mock（纯函数） |
| `sdk-canary.test.ts`（4） | **SDK 金丝雀（无模型）**：默认工具集含 bash（证据链前提）/codemode 增量激活/AgentSession 形状/模型解析回落——升级 pi 后红灯即行为变更 | 真实 SDK（无凭证） |
| `router.live.test.ts`（1，`GENPI_LIVE=1` 且有凭证才跑） | **真模型路由门**：21 条（含台账 1623 仓外边界、5 条反向用例）走 `routeRequest` 生产路径与真实配置的 `models.router`；阈值 严格用例 ≥85%、avg <2500ms、by=model 全数——改提示词/换 router 模型/升级 SDK 必跑（prepublishOnly 自动） | 真实模型 |
| `router/config/ext-manager/extensions/resources`（35） | 四分类路由/tier 启发式/豁免判定/标题生成/routerModel 穿插/三级配置（worktreeSetup、models.router）/扩展管理/装载/资源 | 各自 seam |
| `acp-mapper.test.ts`（8）+ `acp-agent.test.ts`（47）+ `acp-e2e.test.ts`（2） | **ACP 接入（契约 29）**：引擎/pi 事件→session/update 纯映射（yaml 结果块抑制、工具卡）；协议面全语义——握手/会话/欢迎/无凭证、工作路径到门禁、a/c/r/p、❓ 作答、cancel 四相位、steering/路由入队/跨进程自动搁置、chat 直答/升级/0 前缀/粘性、连接关闭停 run、crash 日志、并发回合结算归属（排队的续答不被在途回合连带结算、工作回合挂到停点、取消只属于流式中的回合、嵌套直答不改写门禁相位）；真传输 E2E（ndJsonStream 内存字节流 + 脚本化客户端）跑通 T0 到 MR 与中断→继续，钉 stdout 每行皆 JSON-RPC | fake runner/classifier/chat 会话 + 玩具 git 仓（`test/acp-harness.ts`）；零模型零凭证 |

测试哲学：**引擎 headless 可测是架构特性**——LoopEngine 不依赖 TUI，事件面（EngineEvent）即测试面；这也是"将来服务化的免费接缝"。

---

## 8. 行为契约速查（以源码「契约 N」注释为准，34 条）

| # | 一句话 | 实现锚点 |
| --- | --- | --- |
| 1 | 项目内零前置文件 | cli 启动即用 |
| 2 | 产物只写 `.genpi/runs/`（worktree 除外） | ledger/initRun |
| 3 | GATE 无 decide 不转移（模型不能自我放行） | driveLoop 门禁分支 return |
| 4 | VERIFY 证据 exit code + 与真实执行交叉校验；恒真式/平凡命令构造拒绝（管道需 pipefail 前缀）；pinned 固定验收命令无权自选/省略/替换（两阶段 done，v1.10 补强） | step-runner crossCheck+masksExitCode / engine pinned |
| 4a | 自报产物存在性校验：未落盘进不了门禁（v1.10） | step-runner checkArtifacts |
| 5 | feature/bugfix 必在 worktree，不碰主树 | GitOps.ensureWorktree |
| 6 | budget 默认 3 **连续**失败耗尽 STOP；任务推进/状态成功重置；VERIFY 累计封顶（v1.10 澄清） | driveLoop fail/ok 分支 + #runWorkState |
| 7 | 恢复只信台账，不信对话记忆 | resume 读 run.json |
| 8 | 不改 .gitignore/git 配置 | worktree.ts 无此操作 |
| 9 | 数据根 `~/.genpi` 独立（PI_CODING_AGENT_DIR） | config.applyDataRoot |
| 10 | 方法论缺失降级警告不崩溃 | resources/index load() |
| 11 | 界面/产物中文 | screens.ts |
| 12 | 决策与转移入 phase-history | appendHistory（每次转移） |
| 13 | steering 回合内直注优先（工具轮间生效），边界队列兜底；不跳状态不扣预算 | steer()/runner.trySteer/#instruction |
| 14 | MR 失败不判 run 失败，降级 push+URL | pushAndMr |
| 15 | 单项目单活跃 run（active.lock wx 原子占位 + owner token/pid：start/resume 获取、本实例自持幂等、同一 run 的另一持有者也被拒且不误置 stopped、终态释放、崩溃残留经 claim 仲裁原子接管、败者转 stopped）；打开仅提示不自动复活（v1.7） | ledger tryAcquireActive/#emit 释放/session_start |
| 16 | 角色模型 implementer/reviewer/**router**；worktreeSetup 依赖引导；`genpi clean` 清理（v1.10 扩展） | #roleFor+resolveCliModel / config / cli |
| 17 | 扩展初始零，显式安装 | ext-manager 剥离+install |
| 18 | TUI 复用 pi InteractiveMode，门禁聊天命令化非模态 | app.ts 编排扩展 |
| 19 | escape 不扣预算转 stopped 可续跑；间隙中断 pendingAbort 下一 step 前生效；中断≠失败 | abort/stop/#runStep（v1.8 补全 stopped 可续跑） |
| 20 | 风险分级：feature 判 T0/T1/T2 落台账，T0 短链仅 MR 门，T2 强制回滚预案/安全轴，存疑就高 | router ⑨ + engine ⑰⑱ + chainFor |
| 21 | CLARIFY 豁免：需求证据完整直入 DESIGN，理由落史；默认不豁免 | router ⑩ + engine ⑲ |
| 22 | prd 路径：只读产出 prd.md，GATE_PRD 人工批准，无 worktree/无 MR，无 git 可跑 | router ⑥⑦⑧ + engine ⑳ + resources ④ |
| 23 | VERIFY 失败转 DEBUG 诊断→回修复态携诊断→再验证；VERIFY budget 封顶循环 | engine ㉒㊽ + paths.debugTo |
| 24 | 上下文连续性：滚动摘要注入 + followUp 承接（前轮需求/产物注入，research 续写不重写）；resume 从台账重建承接（v1.10） | router ⑭ + engine ㉓㉔ |
| 24a | 用量记账：每步 token 用量入事件与台账，步末摘要与 /genpi log 可见（v1.10） | step-runner message_end 聚合 + fmtUsage |
| 25 | PLAN 产物机器校验：tasks.md 含 `- [ ]` 行才放行（缺则 fail 携原因注入重试）；IMPLEMENT 入口三态——零可解析 ≠ 全部勾完，皆无 checkbox 行先重写再逐任务（有界） | engine #runPlan/#repairTasksFormat + tasks.hasCheckboxTasks |
| 27 | 产物节校验（v2.4）：design.md（动机与范围/技术方案/行为契约，T2 加回滚预案）、conclusion.md（结论/依据/引用清单）、prd.md（五节）必需节为 `##`~`######` 标题，缺任一不放行——fail 携精确原因注入重试 + run_warning；节名**正向白名单**（短名严格相等、全称容尾注；子串/粗体行/H1/围栏内 `# 注释` 不算）；文件不存在不判（产物非空归 step-runner）；按 tier 分级（T0 短链不经 DESIGN） | engine #runArtifactState + artifacts.missingSections/sectionHeadings；artifacts.test ①-⑨ |
| 26 | 路由偏置（v2.3）：问答存疑选 chat（只读直答，答不了自动升级）；系统性调研/选型/仓外答案需联网/明确交付动词进工作路径；分类会话精简装配（无工具/低推理）；waive/tier 与启发式合并（OR / 只升不降） | router.ts buildRouterPrompt / routeRequest；router.test ㉓ + router.live 门 |
| 28 | 输入拦截门（v2.5）：genpi 只接管 `source:"interactive"` 的用户手打输入；程序化投递（`sendUserMessage`，source:"extension"/"rpc"）一律放行给 pi 原生 agent 轮。pi 对所有来源派发 input 事件（1.7.0 首发实测，1.12.0 复核未变）——若照拦，chat 直答自反馈死循环（路由模型每轮真调、消息永不被回答、回显堆叠满屏，实测 36 轮/分钟）。附带进程安全层：bin 兜底 uncaught/unhandled 落盘 `~/.genpi/logs/crash-*.log`、终端模式恢复（崩溃后满屏乱码根因）、后代进程递归清理（LSP 链 ~900MB 孤儿堆积） | app.ts shouldInterceptInput + bin/genpi.mjs + src/safety.ts；tui.test ⑰⑱ + bin-safety.test ①-⑩ |
| 29 | ACP 接入（v2.6）：stdio NDJSON 承载 ACP v1；只通告 loadSession；首帧延迟 ≥50ms；回合挂到停点；cancel=ESC；/genpi-stop、/genpi-log 同义；stdout 仅协议帧；连接关闭停 run（≤2s） | src/acp/* + cli acp 分支；acp-agent/acp-e2e/smoke:acp |
| 32 | 门禁策略（v2.7）：`gates.design: always\|t2only\|never`（t2only=仅 T2 高风险人工审）、`gates.prd/mr: always\|never`（缺省全 always）；自动批准由引擎代码执行（`gate_auto` 落史 + run_notice 上屏），GATE_MR 自动批准走完整批准路径（推送/建 PR/批准即合并，#approveMr 与人工共用）；resume 不重开已配置自动批准的门禁；非法值/未知键警告后忽略不阻塞 | config.ts normalizeGates + paths.ts gateAutoReason + loop-engine #driveLoop/#approveMr；engine.test ㊲-㊶ + config.test ⑧-⑪ |
| 33 | run 队列（v2.7）：运行/门禁期 `1-5 <需求>` 入队（前缀即意志——不再被当 steering 文本或 gate-hint 吞掉）；beginRun 路由完成遇活跃 run → 入队（路由快照随队，消费零路由成本），run 终态后 pumpQueue 串行接续（不自动搁置旧 run）；持久化 .genpi/queue.json（原子写/损坏容错），重开仅提示不自动跑；`/genpi-queue [drop <n>]`；单活跃锁不变（队列只推后开始时刻）；ACP 前端暂不消费（routeUserInput allowQueue=false 显式关闭，前缀输入维持 steering/gate-hint 旧行为） | engine/queue.ts RunQueue + tui/app.ts startWorkRun/pumpQueue/parseQueueCommand；queue.test ①-⑤ + tui.test ⑤⑥ |
| 34 | 台账统计（v2.7）：`genpi stats [--json]` 纯读聚合——首验通过率（VERIFY 零失败即过）/DEBUG 介入次数/门禁开·批·打回·终止·自动/step_fail 总数与 budget 耗尽停 run/done 墙钟平均时长（含跨会话空闲，输出明示）/用量（fmtUsage 逆解析）；个别 run 历史损坏按空统计不致失败 | src/stats.ts computeStats/formatStats + cli.ts parseStatsArgs/statsCli；stats.test ①-⑨ |
| 30 | ops 运维直通（v2.7）：合并 PR/分支、清理分支/worktree 类请求路由到 `ops`——不建 worktree/分支/PR、无门禁、工作目录=主仓；EXECUTE 态先只读核对再执行，删分支/worktree 前 ❓ 确认（需求已逐项指明对象可跳过）；修复/调研类关键词优先，问句形不进 ops；前缀 `5` 强制；无 git 降级 research | paths.ts ops + router OPS_* + loop-engine EXECUTE 指令 + resources/ops.md；router ㉔ + engine ㊻ + resources ⑤ |
| 31 | 批准即合并（v2.7）：GATE_MR 批准且 genpi 自建 PR（mode=mr）→ `gh pr merge --rebase --match-head-commit <head>` → 确认 state=MERGED → 清 worktree/本地分支/远端分支；任何删除 MUST 在 MERGED 确认之后，合并失败零删除、不判 run 失败（merge_failed 落史 + run_warning 给 PR URL）；结果上屏（run_notice/run_warning）；门禁预览批准前告知后果 | worktree.mergeAndClean + engine decide + mrPreview 首行；worktree ⑫⑬ + engine ㊼ + acp-mapper ⑨ |

---

## 9. 版本演进（为什么代码长这样）

| 版本 | 主题 | 关键变化 |
| --- | --- | --- |
| v1.0（T1-T9） | 垂直跑通 | 自绘四屏 TUI → 全部契约的 headless 引擎 + E2E |
| v1.1（T10） | TUI 换芯 | 自绘屏废除，嵌入 pi **InteractiveMode** + 编排扩展（契约 18） |
| v1.2（T11） | 扩展独立 | 初始零扩展、剥离 pi 继承（契约 17） |
| v1.3（T12） | 缺陷修复包 | 中断/废弃（契约 19）、GATE_MR 预览、模型角色、无 git 降级 |
| v1.4（T14） | 门禁去模态 | 聊天命令 a/c/r/p，产物正文不默认上屏 |
| v1.5（T15） | research 去门禁 | 咨询类结论即交付，GATE_CONCLUSION 删除 |
| v1.6（T16） | 机器校验 | 证据交叉校验（契约 4 强化）、提交完整性、env 凭证 |
| v1.7（T17/T18） | 用户主导 | 打开不自动复活旧 run；扩展命令顶层化 |
| v1.8（T19） | stopped 可续跑 | resume 支持stopped（门禁态重开 GATE）；中断标志绑定 drive 循环防跨 run 泄漏（1607 回归） |
| v1.9（T20） | 风险分级 + prd 路径 | feature 判 T0/T1/T2（短链/强化注入）；CLARIFY 豁免；新增 prd 只读路径（对照原 gen 工作流补齐三件套） |
| v1.9.x（T22-T36） | 打磨与观测 | 标题落账（T22/T23）；stopped 可续跑；/genpi log 观测性+路由决策全量落史（T30）；TUI 系列：欢迎块去重（T32）/黑屏闪优化（T33）/步末摘要带产物指路（T34）/pi 命令透传+回显先行（T35/T36）；chat 闲聊放行（T27） |
| v1.10（T37/T38） | 证据强制补全 + 工程化 | Q&A 答案被吞修复（T37：input handler 同步返回，不吊 pi 主循环）；八项：恒真式审计+pinned 验收（A1）/产物存在性（A2）/budget 连续语义（B3）/worktreeSetup 引导（C4）/genpi clean（C5）/用量记账（D6）/resume 重建承接（E7）/models.router（F8）；SDK 1.4→1.5.2；文档精简为单一 onboarding |

| v2.4（契约 27） | 产物节机器校验 | design/conclusion/prd 必需节缺任一不放行（正向白名单匹配，子串/围栏内不算） |
| v2.5（自审 2026-12） | 乱码根因修复 | chat 路由自反馈死循环（契约 28：input 拦截门只认手打——T37 的「程序化发送不触发 input 事件」假设在 pi SDK 不成立（1.7.0 首发实测，1.12.0 复核未变））；进程安全层：崩溃日志落盘 ~/.genpi/logs、终端模式恢复、后代进程递归清理（LSP 链孤儿堆积） |
| v2.6（契约 29） | ACP 接入 Zed | 同一引擎之上的 ACP v1 agent（`genpi acp`，stdio NDJSON）；引擎仅加事件变体（工具开始/结束），TUI 零改动 |
| v2.7（契约 32/33/34） | 门禁策略·run 队列·台账统计·交互打磨 | 严格度可配置（gates：design 三档 / prd·mr 两档，自动批准仍由引擎代码执行——策略是机器策略不是提示词）；活跃 run 期间新需求入队串行接续（不再自动搁置旧 run）；`genpi stats` 把「纪律有值」从主张变成台账实测数字；交互 P0/P1：steering 回显、门禁第五动词 s=搁置、0 前缀剥除、GATE_MR 批准后果默认门禁块可见（T2/大变更分级标注）、多问 ❓ 合并编号一次作答、footer 相位微文案 |
| v2.7（契约 30/31） | 运维直通 + 批准即合并 | ops 路径：合并/清理类请求主仓直接执行，不再白建 worktree/分支/PR（前缀 `5`）；GATE_MR 批准即 rebase 合并 → 确认 MERGED → 清 worktree/本地/远端分支，失败零删除不判 run 失败，「合并并清理」这句话消失 |

> 演进主线：**强制力不断从"提示词/界面"下沉到"引擎代码"**，同时交互不断向"pi 原生习惯"收敛。

---

## 10. 建议阅读路线（半天到一天）

```text
第 1 站（跑通直觉）   npm test → genpi --demo-run → 本文 §2 状态机
第 2 站（核心 500 行） types.ts → paths.ts → ledger.ts → loop-engine.ts
                     对照 test/engine.test.ts 逐用例读（⑩⑪⑮⑯ 是契约 19 的活文档）
第 3 站（两个边界）   agent/step-runner.ts（SDK seam+证据校验）
                     engine/worktree.ts（git 隔离+MR 降级）
第 4 站（周边一圈）   resources/index.ts（注入映射）→ router.ts → config.ts
                     → engine/bootstrap.ts（组合根）→ engine/tasks.ts
第 5 站（交互面）     tui/screens.ts（纯函数）→ tui/app.ts（runTui 主线+
                     genpiExtension 两个事件处理器）→ cli.ts → ext-manager.ts
第 6 站（回归源头）   git log --oneline 对照（各提交说明即演进史）
```

## 11. 常见改动指南

| 想做什么 | 改哪里 |
| --- | --- |
| 调 budget/分支前缀/MR 目标 | `<项目>/.genpi/config.json`（不用改代码） |
| 改某状态的方法论注入 | `src/resources/*.md` + `resources/index.ts` 映射表；跑 `npm run check:resources` |
| 加/改一个门禁 | `paths.ts` gates 表 + types StateId（+ 测试） |
| 加一条路径 | types PathId + `paths.ts` PATHS + router 分类提示词/关键词 + STATE_INSTRUCTIONS |
| 改状态指令文案 | loop-engine.ts `STATE_INSTRUCTIONS` |
| 改门禁命令键位 | tui/app.ts `parseGateCommand`（纯函数+测试同步） |
| 升级 pi SDK | package.json 版本号（纪律：升级独立成任务，不混功能分支；改完必 `npm run build`——dist 过期守卫会提醒） |
| 清理终态 worktree/分支 | `genpi clean`（干跑）→ `genpi clean --force`（执行；台账保留） |
| 合并 PR / 清理已合并分支 | 直接说「合并 PR #N」「清理已合并分支」（ops 路径，主仓直接执行，前缀 `5 ` 强制）；代码改动 run 的 PR 在 GATE_MR 批准时自动合并清理 |

## 12. 未读先知（backlog）

C 级 backlog：进程锁/routing 期间输入保留/footer 常显预算/Windows 支持。v2 候选：deploy 路径、run 入库归档、多 run 并行、headless 服务化（引擎已就绪的免费接缝）。（已清账：stopped run 的 worktree 清理→`genpi clean`；`/genpi log`→T30。）
