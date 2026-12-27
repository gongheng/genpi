# genpi

机器强制的开发循环 TUI，基于 [pi](https://github.com/earendil-works/pi)。

> 业务项目目录敲 `genpi` → TUI → 跑通 `CLARIFY → DESIGN → CRITIC → GATE → PLAN → IMPLEMENT → VERIFY → GATE_MR` 的代码化状态机循环。
> 项目内**零引用、零拷贝**——工作流内化在 genpi 本体。

## 它解决什么

- **复用税**：工作流技能不再随项目拷贝，装一次 genpi 处处可用。
- **纪律可绕过**：门禁（GATE）、失败预算（fail budget）、两阶段 done、worktree 隔离由 **TypeScript 代码强制**，不靠提示词纪律——模型无法自我放行。

## 能力索引

| 能力 | 一句话 | 契约 | 详见 |
| --- | --- | --- | --- |
| 需求工程严格化 | requirements.md 六节机器校验 + GATE_REQ 需求确认门 | 41 | [docs/nodes.md](docs/nodes.md) |
| 拷问式澄清 | 一轮一问 + 选项化 + 决策树深挖直到共识（grill，可回退 batch） | 46 | 同上 |
| 精准实现四件套 | 任务↔需求追溯 / 逐任务即时验收 / 仓库结构图 / 项目宪法 | 42–45 | 同上 |
| 需求线（thread） | 同一需求跨 run 共享工作区与累积上下文：原型→PRD→计划不再各起孤立目录 | — | 下文 |
| 节点角色化 + CRITIC | 每节点专属模型与推理档位；设计评审 agent 替代人工门 | 16/35 | 同上 |
| 微改动轻路径 | t0Mode=in-place：当前分支直接改，GATE_MR 只本地确认 | 38 | 同上 |
| 贴报错直达修复 | 堆栈特征自动判 bugfix，报错即复现目标 | 39 | 同上 |
| 项目事实卡 | 已验证命令自动记录，每 step 注入项目记忆 | 37 | 同上 |
| 节点出口 | `genpi node` CLI 直跑 / `genpi acp --node` 单节点 agent | 36 | 同上 |
| 门禁策略化 | 每道门 always/t2only/critic/never 可配 | 32 | 下文折叠区 |

## 安装

```bash
npm i -g github:gongheng/genpi   # 直装（prepare 自动构建）
genpi                             # 任意项目目录直接用
```

或源码方式：

```bash
git clone https://github.com/gongheng/genpi.git && cd genpi
npm install && npm run build && npm link
```

npm 发包后（v0.2 计划）：`npm i -g genpi`。

要求 Node ≥ 22.19（`package.json` `engines`；`node -v` 确认）——低版本会在入口脚本语法层直接失败。

## 首次配置

genpi 的数据根独立于 pi：`~/.genpi/`（凭证 `auth.json`、模型设置 `settings.json`、会话转录）。

二选一：
1. 已用 pi：把 `~/.pi/agent/auth.json`（及 `settings.json`）复制到 `~/.genpi/`；
2. 全新使用：参照 [pi 的 provider 配置](https://pi.dev/docs/latest/providers) 写入 `~/.genpi/settings.json`。

验证：`genpi --selftest`（数据根/配置/方法论资源/SDK 四项检查）。

## 使用

```bash
cd ~/code/你的项目
genpi                    # 打开聊天式 TUI，直接描述需求即可

genpi --resume <runId>   # 从台账恢复中断的循环
genpi init [--yes]       # 事实卡初始化：扫描仓库生成 .genpi/facts.md 草稿（技术栈/命令/CI 自动识别，约定/禁区留人工），确认后每 step 注入
genpi runs                # 列出台账 run（可续跑在前；--active 只列可续跑）——runId 由此获取
genpi stats [--json]      # 台账聚合：首验通过率/DEBUG 介入/门禁驳回/budget 烧毁/时长/用量/路由校准（分歧·判源·延迟）
genpi --demo-run         # 无模型演示模式
```

- **直接复用 pi 的 TUI**：genpi 内嵌 pi 的 InteractiveMode——打开即 pi 本体界面（编辑器/footer/主题//model /theme 等命令/会话持久化），genpi 以编排扩展接入：接管输入分流、进度入聊天流、footer 常显状态机位置。路径由模型自动判断（启发式兑底，前缀 `0/1/2/3/4/5/6 ` 强制——`0` 直答不建 run、`5` 运维直通、`6` 原型先行），无任何选项屏。
- **闲聊直答（T27）**：问候/闲聊/与开发无关的对话直接由 pi 原生回答——不进循环、不建 run、不落产物、不搁置在跑循环；含工作意图不误伤（整句精确匹配才放行，语义判断交给路由模型——**v2.3 偏置反转：问答存疑选 chat**，解释/原因/概念/用法类只读直答，答不了自动提示升级；系统性调研/选型、答案在仓外需联网、明确交付动词 → 工作路径）；前缀 `0 ` 强制直答。
- **只读直答（v2.1 交互v3）**：直答会话（`0` 前缀 / 模型判 chat / 问句形粘性追问）工具集自动切为**只读**（read/grep/find/ls）——误入的工作意图做不了、不被无门禁做掉；模型判定需改代码时调用升级工具，聊天流提示以 `1/2/3/4` 前缀发起工作循环，对话背景自动带入 run。进入工作路径时工具集恢复全集。路由决策（含 chat）每条落 `.genpi/routing.jsonl`；问句形被误判 research 时路线行尾提示「可用 0 直答」。
- **搁置 run 丢弃（v2.1）**：欢迎期 `/genpi-stop` 对搁置 run 为**真丢弃**（终态 rejected，⏸ 提示不再轮换）；运行中仍是可恢复搁置。
- **风险分级与澄清豁免（v1.9）**：feature 路径随路由自动判 T0/T1/T2——微改动（T0）走短链，跳过澄清/设计/设计批准，仅 MR 一道门；高风险（T2：认证/加密/迁移/公共契约）设计强制含回滚预案节、审查加安全轴；需求已附验收标准/复现命令则豁免澄清直入设计，均落台账可查。
- **未完循环用户主导（v1.7）**：打开 genpi 始终新鲜开始（`/new` 同样干净）；检测到未完成循环仅一行提示——回「继续」续跑、`/genpi-stop` 放弃（搁置 run 真丢弃）、无活跃 run 时直接输入新需求照常开跑；`--resume <runId>` 可指定恢复。
- **run 历史选择器（/genpi-runs）**：列出当前项目 `.genpi/runs` 的 genpi run（可续跑在前、各自新→旧；显示标题/路径/当前节点/状态/时间），选中后可继续运行（仅可续跑 run）、查看详情、转移历史或产物位置；运行/门禁期不可用（先完成或搁置当前 run）。工作 run 历史在台账而不是 pi 对话会话里；pi 的 `/resume` 在编辑器提交层被内置处理（扩展无法拦截），仍只列 pi 对话会话，因此提供不冲突的 `/genpi-runs` 作为 genpi 历史入口（斜杠命令补全可见）。
- **需求线 / thread（2026-12-27 重构）**：TUI/ACP 同一会话里的同一需求自动挂到同一条需求线 `.genpi/threads/<threadId>/`。原型、PRD、设计等产品交付物直接写在这个**共享工作区**并跨 run 累积；每个 run 的 `.genpi/runs/<runId>/` 保留 run.json/phase-history 审计以及 `tasks.md`/`diagnosis-latest.md` 等 **run 专属执行文件**（不跨 run 复用——防旧任务清单导致 IMPLEMENT 短路或 VERIFY 误用旧验收命令；旧 run 无 threadId → 产物仍在其原 run 目录，完全兼容）。每步指令自动注入需求线上下文（已有产物清单、此前阶段、共享目录路径），新 run 自动承接线内上一 run，不再依赖路由 followUp 的单跳判断。重启后默认续最近需求线；`/genpi-new-thread` 开始新的需求线；`/genpi-runs` 选中 run 后可「切换到该需求线」继续累积；旧 run 也可「归入需求线」——迁移其交付物（跳过 run 审计/内部文件/tasks.md、不覆盖共享工作区已有同名产物）到当前线。原型/PRD 完成后会给出下一步自然输入提示（如「基于这个原型写 PRD」）。
- **路由降级不再静默（2026-12-27）**：模型路由失败（429/超时/解析失败）会向界面警告并落 `routing.jsonl` 的 `routerError`；关键词兜底新增问答/讨论守卫——纯问句、`先不落文档/交互沟通/讨论` 等输入默认走只读 chat，不建 run、不产文件（含「原型/PRD/调研」关键词也不会误做成工作 run）；无 git 目录的问句不再被降级成 research。带明确交付指令的问句（「能不能加个日志？」）仍走工作路径。
- **run 队列（v2.7 契约 33）**：run 进行中想再丢一个需求？运行/门禁期输入 `1-6 <需求>` 即**入队**（前缀=明确意志；无前缀文本仍是 steering）——当前 run 终态后自动串行接续，不自动搁置旧 run（成果与可续跑性不丢）。worktree 隔离互不干扰、单活跃锁不破（队列只把开始时刻推后）；路由结果随队快照，消费时零路由成本。`/genpi-queue` 查看、`/genpi-queue drop <序号>` 移除；持久化 `.genpi/queue.json`（进程重启不丢，重开仅提示不自动跑）。ACP 前端暂不消费队列（v2.7 仅 TUI）。
- **台账统计（v2.7 契约 34）**：`genpi stats [--json]` 从台账聚合「纪律有值」的实测数字——首验通过率（VERIFY 零失败即过）/ DEBUG 诊断介入次数 / 门禁开·批·打回·终止·自动 / 失败步与 budget 耗尽停 run / done 平均时长（墙钟含跨会话空闲）/ token 用量。纯读 run.json + phase-history，零新写入口；个别 run 历史损坏按空统计不致失败。
- **上下文初始化（v0.5）**：`genpi init` 把事实卡从一次性提示升格为一等节点——扫描仓库（package.json/lockfile/CI/结构/README）自动生成 `.genpi/facts.md` 草稿（技术栈/命令/框架/CI 自动识别；约定/禁区留人工——AI 强项补全结构、弱项业务判断），人审后 `--yes` 应用，每 step 注入（按节预算裁剪，`memory.factsBudget` 可配，缺省 3000——禁区/约定优先保完整）。四道防重闸：扫描指纹+facts 哈希双比对幂等跳过（输入未变连草稿都不重写）／节级合并只填空节（用户手写内容永远赢，宪法只能被人修改）／缺省只写 `facts.draft.md` 供人审（重扫永不覆盖人工编辑）／drive 循环内零触发点（run 期间不可能重扫）；「已验证命令」节引擎独占，init 连 --force 也不碰。
- **原型先行（v0.5 prototype 路径）**：全新项目先有可看的原型，人审确认后作为后续实施的视觉契约。链：DESIGN_SYSTEM（设计系统：风格/配色/字体/页面结构/反模式，优先调用 ui-ux-pro-max 技能的 search.py --design-system 生成，未装则按行业惯例自行产出）→ PROTOTYPE（静态原型页集：HTML+Tailwind CDN 单文件、双击可开、页面互跳，严格遵循设计系统）→ GATE_PROTOTYPE（人审：a 批准归档 / c 打回重做携意见注入重做指令 / 门禁块给出入口页 file:// 链接供浏览器视觉审阅，p 预览 HTML 源码）。无 CLARIFY（原型即澄清媒介）、无 worktree/MR、无 VERIFY；产物落需求线共享工作区 `.genpi/threads/<threadId>/`（旧 run 仍在原运行目录；台账/审计永久保留），后续同线 PRD/feature run 自动引用已有产物。路由：模型分支/关键词（原型|mockup|prototype|线框）/前缀 `6 ` 三通道；无 git 目录可用（不依赖隔离分支）。门禁打回意见现在注入重做态指令（自审发现的全路径共性缺陷修复：原只落史不注入，模型盲改）。
- **原型渲染自检与死链机器校验（v0.5.1）**：死链/入口页缺失由引擎**机器校验**（纯文本解析 href/src → 本地文件存在性，零浏览器依赖；单页不放行——页面结构节必须逐页兑现）；渲染层自检走 **Playwright CLI**（官方「coding agents」定位：token 高效于 MCP，无 a11y 树膨胀）——装 `npm i -g @playwright/cli@latest` 后 PROTOTYPE 态自动对每页截 375/1440 两档自查布局/对比度/console 零错误，截图随产物过 GATE；未装则优雅降级（提示安装命令，不阻塞）。死链校验对 `genpi node PROTOTYPE --strict` 同样生效。截图存放 `<项目根>/.temp/genpi/<runId>/`——一次性渲染证据不进台账永久区：单一根目录不散落、引擎幂等写入 .gitignore、可随时 `rm -rf .temp/genpi` 整体回收（`genpi clean` 不触碰）。
- **结构化输出 + 启发式分层（v0.4）**：路由分类经 **classify 工具调用**提交（TypeBox 枚举 schema，非法 path/tier 在参数校验层即被拒；模型不调工具回退文本解析）；步骤结果经 **submit_result 工具**提交（`.genpi/config.json` 设 `"resultProtocol": "yaml"` 可回退纯 yaml 解析，缺省 auto 双轨——实际形态落 phase-history 的 protocol 字段，`genpi stats` 可观测）；启发式分层定责——验收/复现/chore/T2 关键词是**确定性证据**（模型不得否决，OR/maxTier/强降 t0 语义不变），路径关键词降为**仅兑底**且带语言门（中文规则不再误伤英文请求，EN 词表补齐）；soft 层与模型路径分歧落 routing.jsonl `conflictWith` 字段，`genpi stats` 路由校准报表给出分歧明细（`heuristic→model ×N`）与模型延迟均值——校准闭环的数据源。
- **GATE 门禁（机器强制，聊天命令驱动）**：阶段完成时聊天流出现紧凑门禁块（审批对象 + 行数 + 批准后果 + 操作提示，不刷产物正文），回复 `a` 批准 / `c <修改意见>` 要求修改 / `r` 终止 / `s` 搁置稍后（run 转 stopped 可续）/ `p` 按需预览——必须打字+回车，不会误触；未决引擎不推进。每道门禁都显示操作提示（不再只首门禁教学）与批准后果（批准进入哪个状态/发生什么；GATE_MR 为推送 → 建 PR → 自动合并，T2/大变更追加风险标注）。GATE_PROTOTYPE 额外给出入口页 file:// 链接供浏览器视觉审阅（p 只预览源码）。Ctrl-C 按 pi 惯例双击退出，台账实时落盘。运行中插话有回显确认（↪ 已记录，下一步生效）；多问 ❓ 合并为编号清单可一次作答（逐行/分段按序对应）。
- **设计评审 agent（契约 35，节点制衡）**：feature 链 DESIGN 之后新增 CRITIC——`reviewer` 角色的独立会话对照需求逐条核对 design.md（覆盖矩阵：需求要点 ↔ 设计对应；阻断项：不解决就不能进计划的问题），产出 `critic.md`（节校验同 design.md 机制，缺节不放行）。**有未解决阻断项 = 引擎自动打回 DESIGN**（阻断清单注入重试指令，模型不再盲改；受 `gateChangeBudget` 上限防死循环，超限转 stopped 可续）；`gates.design:"critic"` 时通过即自动批准（T2 高风险仍人审，门禁块可见「critic 已通过」）。放行决定仍由引擎代码按策略执行——「模型无权自我放行」不变量不破，critic 只是又一个被机器校验产出的 agent。
- **节点出口（契约 36，P3）**：`genpi node <STATE> [需求] [--in <路径>] [--out <目录>] [--strict] [--cd <目录>]` 把单个流程节点当**独立 agent** 用——`CLARIFY/DESIGN/PLAN/REVIEW/RESEARCH/CRITIC` 文档进/文档出自包含；不建 run、无门禁、无台账、零打扰。`PLAN/CRITIC` 须 `--in` 指向 design.md（所在目录或文件）；`--strict` 开产物节校验（exit 3）。角色模型、方法论、证据校验与引擎同一条执行路径（各司其职不打折），丢的只是台账/门禁/预算——换来可被 ORCA/Zed 等外部管理器当普通 agent 调度的单点能力。IMPLEMENT/VERIFY/GATE_MR 不开放直跑（价值来自 worktree/验收命令/证据/门禁这套链条，拎出即退化）。ACP 同形态：`genpi acp --node <STATE>` 把节点注册成**单节点 ACP agent**（每个输入执行一次该节点，流式输出），Zed agent_servers 可按节点注册多个：`"genpi-review": { "command": "/绝对路径/genpi", "args": ["acp", "--node", "REVIEW"] }`。
- **门禁策略化（v2.7 契约 32）**：严格度本身可配置——`.genpi/config.json` `gates: {"design": "always|t2only|critic|never", "prd": "always|never", "mr": "always|never"}`（缺省全 always）。t2only=仅 T2 高风险人工审设计；critic=设计评审 agent 通过即自动批准（契约 35，T2 仍人审）；never=该门禁自动批准（落史 `gate_auto` + 上屏提示）。自动批准同样由**引擎代码**执行（GATE_MR 自动批准=完整批准路径：推送/建 PR/自动合并），「模型无权自我放行」不变量不破；`mr: "never"` 为高风险配置慎用。
- **运维直通 ops（契约 30，v2.7）**：合并 PR/分支、清理分支/worktree 这类请求（「这个分支已合并就清理」「合并 PR #2」）自动路由到 `ops`——不建 worktree、分支、PR，在主仓直接执行，**无门禁**（CLARIFY 可豁免，需求已逐项指明对象时直入执行）。EXECUTE 态先只读核对事实（分支 / 工作树 / PR 状态）、列出将变更的引用与不可逆项，删分支 / worktree 类命令前以 ❓ 向你确认；承接上一轮时前轮的 worktree 即操作对象。修复 / 调研类关键词优先（「修复合并分支后的报错」仍是 bugfix），问句形不进 ops；前缀 `5 ` 强制。
- **批准即合并（契约 31，v2.7）**：`GATE_MR` 批准后不再只到「推送 + 建 PR」——genpi 自己在 GitHub 上建成 PR（gh 可用且远端为 GitHub）即自动 `gh pr merge --rebase --match-head-commit <head>`，确认 state=MERGED 后清理 worktree、本地分支、远端分支，结果（含 PR URL）以 ℹ 上屏，不必再补一句「合并并清理」。合并失败（保护分支 / 冲突 / 鉴权）**零删除、不判 run 失败**——停在 PR 打开状态并给出 URL，worktree 与分支保留，合并后 `genpi clean` 可回收；门禁预览首行在批准前告知「批准 = 推送 → 建 PR → 自动合并 → 清理」。无 gh / 非 GitHub 远端 / `mrTarget: "none"` 仍止于推送 + compare URL。
- **运行中插话**：任何时刻输入文字 = 对当前步骤的 steering——活跃步回合内直注（当前工具轮结束后生效，秒级中途纠正）；间隙/门禁前落队（下一步边界注入）；路由中输入入队不丢字（路由完成后注入）；回答 agent 追问也直接输入。
- **过程可观测（/genpi log [n]）**：查看当前/最近 run 的转移史尾部——路由决策（路径/分级/豁免/承接）、状态推进、预算消耗、验证失败诊断全程留痕，一步一账。
- **中断与废弃**：run 期间任意时刻按 `escape` 中断当前步骤（不扣预算，run 保留可续跑——含等首 token/建会话/长工具调用/任务间隙等无流式窗口；Q&A 等待期同样生效）；依赖引导如 `npm ci` 执行中同样可杀命令并转 stopped，续跑自动重试引导）；`/genpi-stop` 废弃当前 run（台账保留，可 `--resume`）。
- **节点角色化（契约 16 扩展）**：`.genpi/config.json` 可按节点角色配模型——`models.clarifier` / `designer` / `planner` / `implementer` / `reviewer` / `verifier` / `router`（如 `"prov/model-id"`），对应状态自动切换（router 为路由分类小快模型，降延迟与成本；分类会话已精简装配——无工具、低推理，实测单次 6.2s→1.1s）；未配置的角色跟随 TUI 里 `/model` 当前选择，缺省用全局默认。各司其职：澄清/设计/计划跑轻模型、实现跑强编码模型、**审查与评审配异构模型**——实现与审查不同源，制衡才真有效。环境变量凭证（`ANTHROPIC_API_KEY` 等）无需 auth.json 也可直接使用。
- **混合路由判定（v2.2）**：模型判 path/title/followUp；`waive`（豁免澄清）与 `tier`（风险分级）与启发式关键词合并——验收标准/复现命令等确定性证据不被模型否决（OR），tier 只升不降（契约 20「存疑就高」）。
- **产物节校验（v2.4）**：design.md（动机与范围/技术方案/行为契约，T2 加「回滚预案」）、conclusion.md（结论/依据/引用清单）、prd.md（五节）的必需节为 **markdown `##` 标题**——缺任一不放行（fail 携精确原因，重试指令注入原因 + run_warning 上屏）。节名匹配是**正向白名单**：按方法论原名（容编号/括注/短名变体），自拟节名（「方案对比」「背景调查」）与粗体行、H1、代码围栏内的 `# 注释` 都不计数——子串匹配会让这些蒙混过关。节骨架此前只是提示词约定，与 PLAN 校验同机制下沉到引擎；按 tier 分级（T0 短链不经 DESIGN）。
- **PLAN 产物机器校验（v2.2）**：tasks.md 存在却无 `- [ ]` 任务行（如模型写成「## 任务 N」标题式）→ PLAN 不放行（fail 携精确原因，重试指令注入原因）；IMPLEMENT 入口三态——有 `[ ]` 逐任务 / 仅 `[x]` 已完成 / 皆无先跑一步只重写清单再实施（覆盖 resume/人工编辑路径，修复尝试有界），**零工作放行不再可能**；plan.md 与 PLAN 状态指令明确 checkbox 格式契约。
- **证据强制（v1.10+）**：VERIFY 自报命令与真实执行交叉校验之上，恒真式构造（`npm test || true` 等）、平凡命令（`echo ok`/`true` 等）、末段为恒 0 变换器（head/tail/tee/wc）的管道机器拒绝；末段可断言的管道（`cat f | grep -q x`）与 `test "$(cmd)" = "期望"` 内容断言放行；证据匹配为段落级（自报裸命令 ↔ 真实 `cd X && cmd` 链，伪造拦截不放松）；tasks.md 验收命令升格为固定验收命令（pinned），模型无权自选/省略/替换，含恒真式/平凡命令的验收被剔除时聊天流实时警告；自报产物存在且非空——未落盘/空文件进不了门禁。
- **成本与清理可见（v1.10+）**：每步 token 用量落台账（步末摘要与 `/genpi log` 可见），run 完成行带全程用量总账，footer 常显预算余量；`genpi clean [--force | -f]` 清理终态 run 的 worktree/分支（干跑列示，台账保留；未推送远端的分支自动保留防丢）；`worktreeSetup` 配置项解决新 worktree 依赖引导（如 `"npm ci"`）。
- **会话审计索引与回收（v2.1）**：每步 pi 会话 id 落 `run.sessionIds`（转录 `~/.genpi/sessions/<cwd>/<ts>_<sessionId>.jsonl` 可据此定位）；`genpi clean --sessions [--orphans] [--force]` 回收会话转录——终态 run 索引的文件 + 孤儿目录（原 cwd 已不存在，**正向白名单判定**，不解码）；活跃 run 的目录任何模式不动；`--orphans` 才列示白名单外的未知来源目录（测试残留等，逐条核对）。步骤会话转录默认落盘（「供审计」），但 genpi 自身从不读它（`/genpi log` 读 phase-history）——`.genpi/config.json` 设 `"persistStepSessions": false` 可改为内存会话：`run.sessionIds` 索引照常生成、零磁盘增长，审计靠台账。
- **codemode 沙箱脚本（v1.10）**：步骤会话已启用 pi 的 codemode 工具——批量机械操作（跨文件重命名、批量格式化、重复结构改写）由模型写脚本一次完成，嵌套工具调用不进上下文，长任务显著省 token；脚本内 bash 仍走工具管道，证据校验照常生效。
- **验证失败自动诊断（契约 23）**：VERIFY 失败不盲目重试——自动转 DEBUG 诊断（定位根因、产出修复方案），回修复态带着诊断修，修好再验；3 轮修不好如实停下转人工。
- **验证证据机器校验**：VERIFY 等状态的自报命令证据与会话内真实 bash 执行记录交叉校验，伪造 exitCode 或无法机器复核即判失败（两阶段 done 的第二阶段是真验证）。
- **防死循环加固（2026-12-27 审查）**：机器自驱循环全部有界之上，给四个残余无界点加保险——①门禁打回软上限：同一门禁 `request_changes` 超 `gateChangeBudget`（缺省 3，配置写错警告回默认）转 stopped 可续，轮次随门禁块与 footer 可见（「已打回 N/3」），approve/reject/搁置不受限；②链漂移防回卷：`currentState` 漂出当前 tier 链（tier 变化/版本升级/手工编辑）不再静默回卷 `chain[0]` 整链重跑，转 stopped 落史 `chain_miss`；③队列失败重投：队列项启动失败放回队首防饿死，连续 2 次失败即移除（防「取出→失败→放回」变新死循环）；④引导失败计数：`worktreeSetup` 连续失败 ≥3 次 resume 上屏强提醒（成功即清零，不夺走续跑出路）。
- **无 git 目录**：feature/bugfix/ops 自动降级为 research 并说明原因（代码路径需要隔离分支；ops 需要 git 仓库）。

<details>
<summary><b>精准实现</b>（点击展开）</summary>

## 精准实现（少返工）

PLAN 后任务↔需求双向追溯（漏需求不放行）；IMPLEMENT 每任务当场跑验收命令（红即当场修）；每步注入仓库结构图（改对文件）；facts.md 项目宪法（技术栈/约定/禁区一次定义）。详见 **[docs/nodes.md](docs/nodes.md)**「精准实现四件套」。

</details>
<details>
<summary><b>需求工程严格化</b>（点击展开）</summary>

## 需求工程严格化（契约 41）

需求环节最不能糊：CLARIFY 必须产出 `requirements.md`（六节机器校验），澄清结论经 **GATE_REQ 需求确认门**（你确认「这就是我要的」才进实施，`gates.req` 可关）；提问纪律强化（能自查不问、只问改变实现选择的问题）；**拷问式澄清**（契约 46，吸收 grill-me）：一轮一问 + 每问 2–4 个选项快速确认 + 决策树逐分支深挖直到共识（`clarifyMode: "batch"` 可回退批量）；CRITIC 评审基准升级为你确认过的需求规格——澄清好了，实施才不偏。详见 **[docs/nodes.md](docs/nodes.md)**「需求工程严格化」。

</details>
<details>
<summary><b>节点化能力</b>（点击展开）</summary>

## 节点化能力（角色化 / CRITIC / 单点直跑）

模型按节点角色配置（各司其职）、设计评审 agent 自动把关（`gates.design: "critic"`）、单节点独立直跑/注册调度（`genpi node` / `genpi acp --node`）——详见 **[docs/nodes.md](docs/nodes.md)**。

</details>
## 在 Zed 中使用（ACP）

`genpi acp` 是同一套引擎之上的 **ACP v1 agent（stdio NDJSON）**：Zed Agent Panel 的线程直接驱动 genpi 循环——路由、门禁、worktree、MR 与 TUI 完全同一套（台账同构，TUI 可接着「继续」）。

在 Zed `settings.json` 登记一次。**`command` 填绝对路径**（`which genpi` 的输出）——从 Dock/图标启动的 Zed 不继承 shell 的 PATH：

```json
{
  "agent_servers": {
    "genpi": { "type": "custom", "command": "/绝对路径/genpi", "args": ["acp"], "env": {} }
  }
}
```

Agent Panel 新建线程、agent 选 `genpi`，直接描述需求即可。交互与 TUI 同义：

| 在 Zed 线程里 | 等价的 TUI 操作 |
| --- | --- |
| 直接输入需求 | 自动路由；`0/1/2/3/4/5/6 ` 前缀同样可强制（`0` 只读直答，不建 run；`5` 运维直通；`6` 原型先行） |
| 门禁块出现后回 `a` / `c <意见>` / `r` / `s` / `p` | 批准 / 要求修改 / 终止 / 搁置稍后（可续跑）/ 预览 |
| Stop 按钮 | `escape`：中断当前步骤（不扣预算，run 转 stopped，回「继续」续跑） |
| `继续` | 续跑搁置/中断的 run |
| `/genpi-stop`、`/genpi-log`（斜杠菜单） | 与 TUI 同义 |
| 运行中输入文字 | steering（回合内直注，工具轮间生效；间隙落队下一步边界注入） |

改动落在 `.worktrees/<runId>/`，`GATE_MR` 批准后推送分支、建 MR 并自动合并清理（契约 31）——主工作树零污染；ops 请求在主仓直接执行。未配置凭证时线程里会收到「首次配置」指引（见上），进程不退出。

**排障**：Zed 命令面板 `dev: open acp logs` 看协议帧；处理器异常落 `~/.genpi/logs/crash-*-acp.log`；终端手跑 `genpi acp` 会提示「应由 ACP 客户端拉起」并在 stderr 打印诊断。首次接入请跑一条真需求后核对 ACP 日志无非 JSON 行（stdout 纯度的自动化只覆盖无凭证路径）。

**已知限制**：线程重开（Zed 重启后）只回放状态摘要（可续跑 run + 最近会话），不回放完整对话；Zed 自带 worktree 隔离的线程以 git 仓库根为项目根（嵌套 worktree 未验证）；不做工具权限卡与 diff 审查面板——门禁兜底，改动以 worktree + MR 呈现；run 队列暂不接入（运行/门禁期前缀输入维持 steering/hint 旧行为，队列由 TUI 消费，v2.7 契约 33）。

## 循环产物

```text
<项目根>/.genpi/
├── config.json              # 可选：mrTarget / branchPrefix / worktreeDir / worktreeSetup / budget / models（implementer/reviewer/router）/ gates（契约 32 门禁策略）/ resultProtocol（tool/yaml/auto，步骤结果协议）
├── threads/<threadId>/      # 需求线共享工作区：thread.json + prototype/ · prd.md · design.md · requirements.md 等（新 run 默认；跨 run 累积）
└── runs/<runId>/            # run.json · phase-history.jsonl · tasks.md · diagnosis-latest.md（run 专属执行/审计文件；旧 run 的产物仍在原 run 目录）
```

feature/bugfix 在 `.worktrees/<runId>/` 隔离分支上实施，主工作树零污染；`GATE_MR` 批准后推送分支并建 MR——描述由 `mr-body.md` 富化（需求原话/路径/分级/产物指路，无 gh 时降级为 push + compare URL）；PR 建成后自动合并（rebase）并清理 worktree 与本地/远端分支（契约 31）。

## 路径

| 路径 | 状态机 |
| --- | --- |
| feature | CLARIFY → DESIGN → **GATE_DESIGN** → PLAN → IMPLEMENT → REVIEW → VERIFY → **GATE_MR** → DONE（T0 微改动短链：跳过澄清/设计/计划/审查，仅 MR 门禁） |
| bugfix | REPRODUCE → ROOT_CAUSE → FIX → REVIEW → VERIFY → **GATE_MR** → DONE |
| research | RESEARCH → DONE（只读，无 git 也可跑；咨询/调研类问答结论即交付，**无门禁**） |
| prd | PRD → **GATE_PRD** → DONE（只读产出需求文档，一道人工批准；无 git 也可跑，v1.9） |
| ops | CLARIFY → EXECUTE → DONE（运维直通：合并 PR/分支、清理分支/worktree 在主仓直接执行，不建 worktree/分支/PR，**无门禁**；需 git 仓库，v2.7） |

## 故障排查

**崩溃后终端乱码/满屏输出一串**：进程异常退出可能残留鼠标任意移动上报（`?1003h`）等终端模式——此后一动鼠标就刷转义序列。自救：敲 `reset` 回车，或
`printf '\e[?1003l\e[?1002l\e[?1000l\e[?1049l\e[?25h\e[<u\e[?2026l\e[?2004l\e[0m'`。bin 已在可捕获的退出路径（exit/SIGTERM/uncaughtException）自动恢复。

**崩溃取证**：`~/.genpi/logs/crash-*.log`（uncaught/unhandled 落盘 argv + 调用栈）。V8 OOM abort（`FatalProcessOutOfMemory`）不可捕获——此时查 macOS 崩溃报告（`~/Library/Logs/DiagnosticReports/`）与终端里的 FATAL 文本。

**敲 genpi 后「清屏」就回提示符、看不到任何报错 / `genpi --help` 一闪即逝**：两个根因，均已修。① 12月2日的 exit 兜底曾无条件发 `?1049l`（离开备用屏幕）——未配对的 `?1049l` 在 Ghostty 会擦掉当前屏幕，连 `--help` 的帮助文本都会消失；现在只有 TUI 接管过终端（`runTui` 交给 pi 前 `markTuiStarted`）才发恢复序列。② TUI 内报错若在恢复前打印会随备用屏幕一起消失；现在所有退出路径先恢复终端再打印，uncaughtException 也会把调用栈打到终端。仍无报错时看 `~/.genpi/logs/crash-*.log` 与 `~/.genpi/crashes.json`（pi 内部致命错误），或 `PI_TUI_WRITE_LOG=~/genpi-tui-logs genpi` 抓 TUI 全部写出。

**启动后停在「Welcome back! Press any key to continue (30s)」框**：这是 pi 的启动横幅（30 秒倒计时），按任意键进入。注意 Ctrl+C ×2 / Ctrl+D 会直接退出——屏幕恢复后看起来就像「只清了屏」。

**✗ genpi 构建产物加载失败**：`dist/` 缺失或损坏（`tsup --clean` 构建中途、依赖损坏），到源码目录 `npm run build`。

**在子目录里启动**：项目根按 `git rev-parse --show-toplevel` 解析（此前按 cwd 找 `.git`，子目录会被误判「无 git」、feature/bugfix 降级为 research，产物落在子目录）；欢迎区会提示 📍 已解析到仓库根，台账/产物在仓库根 `.genpi/`。

**配置写错**：`.genpi/config.json` 或 `~/.genpi/settings.json` 解析失败不再静默（此前吞掉错误直接用默认值）——欢迎区 ⚠ 指明文件，其余配置与默认值照常生效；`genpi clean` 也会打印。

**用法错误直接报错（exit 2）**：未知参数、`--resume` 缺 id 不再静默进 TUI；用法错误先于凭证检查。

**信号**：`kill -INT` 与 Ctrl+C ×2 同路优雅退出（可 `--resume`）；`kill -QUIT` 恢复终端后以 131 退出；SIGTERM/SIGHUP 由 pi 优雅处理。Ctrl+Z 挂起期间收到的 SIGINT 会在 fg 时优雅退出。

**颜色**：`--demo-run` 遵循 `NO_COLOR` / `FORCE_COLOR`，非 TTY 不输出颜色。

**版本提示**：genpi 内嵌自己的 pi，pi 的「Run pi update」提示已关闭（对 genpi 无效）；genpi 更新走 `npm update -g genpi` 或源码 `git pull && npm run build`。

**启动变慢或崩溃于启动期**：每次启动会经 npm registry 检查扩展版本更新（`npm view` × 包数）。网络到 registry.npmjs.org 不稳时（国内常见）可 `PI_OFFLINE=1 genpi` 跳过（也会跳过缺装扩展的在线安装，离线会话照常）。

**LSP 进程残留**：pi-lens 的 LSP 链（~900MB）在极端崩溃（V8 abort）后可能孤儿化——`pkill -f typescript-language-server` 清理；正常退出与可捕获崩溃已由 bin 自动兜底。

## 开发

```bash
npm test            # 317 用例（引擎/路由（含 ops）/风险分级/门禁策略/证据强制+恒真式审计 v2/真实 SDK 事件形状与边界金丝雀/原子单活跃/台账原子写/清理防丢/上下文连续性/TUI 纯函数+队列分流/E2E/扩展透传/ACP 映射·协议面·真传输 E2E/run 队列/台账统计/交互 P0-P1）
npm run smoke:acp   # ACP 子进程冒烟（无凭证）：握手/new/load/无凭证指引/stdout 每行皆 JSON-RPC
npm run smoke:e2e   # 真模型 E2E 冒烟（发布前必跑）：T0 全循环+证据交叉校验+abort 语义，1-3 分钟
npm run test:router:live   # 真模型路由判定门（发布前必跑，prepublishOnly 自动跑）：21 条偏置/边界/延迟/解析失败，~25 秒
npm run build       # tsup → dist/（源码改动后必须重建——genpi 命令运行 dist，未重建会静默跑旧代码；bin 自带过期警告；--clean 自动清旧哈希 chunk，不残留孤儿文件）
npm run check:resources   # 方法论资源无项目耦合残留
```

## 扩展管理（初始零扩展，按需安装）

genpi **不继承 pi 的扩展**：首次启动会剥离复制 settings.json 带来的 `packages`/`extensions` 配置并把已装目录移入备份（`~/.genpi/.pi-inheritance-backup/`，可回滚）——genpi 从零扩展开始。

按需安装/卸载（命令与 pi 完全一致，仅对 genpi 生效，装于 `~/.genpi`）：

```bash
genpi install npm:pi-lens           # npm 包 / git URL / 本地路径
genpi uninstall pi-lens             # 按名或原始 source 卸载（别名 remove）
genpi list                          # 查看已安装
genpi update [名称]                 # 更新（缺省全部）
```

（`genpi ext …` 仍可用，为兼容别名。）

扩展写法与 pi 扩展完全一致，参见 [pi extensions 文档](https://pi.dev/docs/latest/extensions)。另：`bootstrap({ extensions })` 内联工厂是编程注入 seam（genpi 内部编排桥即基于此），不是用户扩展入口。

设计文档与任务清单已精简：学习指南见 [docs/onboarding.md](docs/onboarding.md)（架构/契约/演进导览）；行为契约以源码注释（契约 N）与 git 历史为准。

MIT License.
