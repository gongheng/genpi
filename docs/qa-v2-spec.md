> ⚠️ v0.3 遗留文档：描述的路由/状态机/门禁机制已在 v0.4 拆除（见 redesign-v0.4-plan.md）。仅作历史参考。

# 问答直答体验 v2 四件套规格

> 承接《0 前缀直答出口》（`feature/20261129-1107` 分支，3 提交已落）与两轮 research（`.genpi/runs/20261129-1040/…`、`-1052/…`）：方案 A 给了**确定性的直答出口**，但把判断负担全推给用户——`0` 前缀收益依赖 README 触达（前轮不确定项 ③），且 chat 直答后每条追问仍被**重新全量路由**。本文回答"A 落地之后还缺什么"：四个互补触点，修默认手感而非再加用户负担。**前置**：1107 分支先合入 main（本文行号与测试编号 ⑯ 均基于该分支）。

## 1. 结论

**四件套 = 4 组触点、净增约 45 行（含测试约 100 行）、一次 feature run 落地**：

| # | 名称 | 一句话 | 修什么 |
| --- | --- | --- | --- |
| ① | 路由决策日志 | 每次路由（**含 chat**）一行入 `.genpi/routing.jsonl` | chat 决策零留痕（B 方案被搁置的核心理由）；T31 校准从一次性实验变持续数据 |
| ② | JIT 触达提示 | 问句形输入被判 research/prd 时，路线行尾提示「可用 0 直答」 | A 的已知弱点③：`0` 前缀收益依赖用户读 README |
| ③ | chat 会话粘性 | 直答后的**问句形追问**直接续答，不重路由 | 每条追问再等 ~7.5s 模型 + 再赌一次「存疑就工作」（多轮问答被中途劫持的真实缺口） |
| ④ | chat 轮次入滚动背景 | 直答轮追加一行 `conversation.md` | 「先问清楚再动手」的背景丢失（recentConversation 注入机制现成，chat 轮缺席） |

明确不做的：⑤ 问句形确认门（对争议地带加一次往返，先实测 ② 的提示转化率再谈）；⑥ chat 工具只读化（结构性钥匙，但依赖 pi 会话工具白名单能力，需先查证 SDK，见 §6-②）。

## 2. 依据

| # | 论断 | 来源 | 关键原文/事实 |
| --- | --- | --- | --- |
| 1 | chat 直答后 `phase = "idle"`，下一条输入**重新全量路由**（再调模型、再受「存疑就工作」偏置） | `src/tui/app.ts:336`（1107 分支） | `if (route.path === "chat") { status(undefined); phase = "idle"; …`；路由后无任何粘性状态 |
| 2 | 路由模型调用实测 7.3–7.5s——多轮追问每条都付 | 提交 3b2fdfe8（T36 实测） | `路由（模型调用实测 7.3-7.5s）` |
| 3 | chat 决策零留痕：conversation.md 只在 run 终态追加；phase-history 只在 run 内落（T30） | `src/engine/loop-engine.ts:571`、`:125-131` | `appendConversation(…, \`- ${runId} [${path}/${status}] …\`)`——仅 run；chat 分支无任何落盘调用 |
| 4 | 滚动背景注入机制现成：每步指令自动携带最近 5 条 conversation.md | `src/engine/loop-engine.ts:588` | `const recent = await this.deps.ledger.recentConversation(this.deps.projectRoot, 5); // 契约 24/E` |
| 5 | conversation.md 有滚动裁剪（200→100 行），追加 chat 行不会无限增长 | `src/engine/ledger.ts:123-135` | `if (lines.length > 200) await writeFile(p, …slice(-100)…)` |
| 6 | Ledger 接口单实现（fs），测试用真实 `createFsLedger()` + tmp 目录——接口加方法零破坏 | `src/engine/ledger.ts:18,53`；`test/engine.test.ts:5,79` | `import { createFsLedger } from "../src/engine/ledger"`；无内存桩/无其它实现 |
| 7 | 路由生产调用点唯一（beginRun）——日志触点封闭 | 1107 分支 grep（承前轮依据 #13） | `routeRequest` 生产调用仅 `src/tui/app.ts:333` |
| 8 | 路线行渲染点唯一，追加提示行零新增 say 条目（同一条目换行） | `src/tui/app.ts:361` | `say(fmtRoute(route.path, route.reason, route.by, { … }))` |
| 9 | 0 前缀已落地：parsePrefix `[0-4]`、0→chat 独立分支；测试 ⑯ 已存在（新用例续 ⑰） | 1107 分支 `src/router.ts:54-60`、`test/router.test.ts` ⑯ | `if (m[1] === "0") return { path: "chat", text: m[2].trim() };` |
| 10 | routeUserInput 是**纯函数**且已有 ⑤⑤b⑥⑦ 编号测试——粘性分支可测、新用例续 ⑧ | `src/tui/app.ts:64-91`、`test/tui.test.ts:29-59` | cases 表格 + `routeUserInput(phase, runId, text)` 直调 |
| 11 | `sendUserMessage` streaming 期并发已有兜底（deliverAs:followUp 排队）——粘性续答复用同一通道 | `src/tui/app.ts:337-343` 注释 | `streaming 期提交第二条 prompt() 会 throw…传 deliverAs:followUp 改排队下一轮` |
| 12 | 「继续」续跑判定在前——粘性分支放其后不冲突（`继续` 非问句形） | `src/tui/app.ts:86-88` | `/^(继续\|continue\|resume\|续跑)$/i` |
| 13 | routing-queue 缓冲在 routing 相位——粘性（idle 相位）不与其交互 | `src/tui/app.ts:84`、`:82-83` 注释 | `if (phase === "routing") return { target: "routing-queue" };` |
| 14 | `.genpi/` 已 gitignore——routing.jsonl / chat 行不进版本库 | `.gitignore:4` | `.genpi/` |
| 15 | 既有基线健康（1107 分支）：27+1 例 router/tui 全绿（承前轮 #11 + ⑯） | 前轮实测 | `npx vitest run test/router.test.ts test/tui.test.ts` → 28+12 全绿 |

> 标注：#1-#15 均为仓库源码/测试/提交一手核实（本规格编写时逐条验证）。「四件套能修默认手感」为本文推断；isQuestionShaped 的词表是经验值，校准依赖 ① 的数据（§6-①）。

## 3. 落地规格（可直接执行的 diff）

### 触点 0：`src/router.ts` 新增 isQuestionShaped（②/③ 共用纯函数，~8 行）

判定契约（实现见 `src/router.ts`，测试 ⑰锁定）：？结尾 / 疑问词开头（什么|怎么|为什么|如何|哪个|谁|能不能…）/「是什么、是干嘛的、什么意思、有什么区别」类后缀三通道命中问句；交付动词表（改|加|删|修|实现|重构|迁移|部署|上线|创建|新建|搭|建|写份|生成）任一命中即整体排除。

设计：**宁可漏判不可误判**——误判（工作请求被提示/续答）代价高于漏判（问答照常路由）。交付动词表故意宽（「怎么写/怎么做」类纯问答会被排除——漏判方向，安全）。

### 触点 ①：路由决策日志（ledger.ts + app.ts，~19 行）

`src/engine/ledger.ts` 接口（`:25` appendHistory 后追加）：

```ts
appendRouting(projectRoot: string, entry: { ts: string; path: string; by: string; tier?: string; ms?: number; text: string }): Promise<void>;
```

fs 实现（`:123` appendConversation 前后，风格对齐）：

```ts
async appendRouting(projectRoot, entry) {
  const dir = join(projectRoot, ".genpi");
  await mkdir(dir, { recursive: true });
  const p = join(dir, "routing.jsonl");
  await writeFile(p, `${JSON.stringify(entry)}\n`, { flag: "a" });
  try { // 滚动防护（对齐 P3/#6）：超 500 行裁到最近 250
    const lines = (await readFile(p, "utf8")).split("\n").filter(Boolean);
    if (lines.length > 500) await writeFile(p, `${lines.slice(-250).join("\n")}\n`);
  } catch { /* 回读失败不影响 append 主流程 */ }
},
```

`src/tui/app.ts:333` 调用点（routeRequest 前后）：

```ts
const t0 = Date.now();
const route = await routeRequest(request, undefined, { /* 原参数不动 */ });
// 交互v2#1：路由决策全量入史（含 chat——不建 run 也有审计），B 方案校准的持续数据源（补 T30 只记 run 的盲区）
void ledger.appendRouting(opts.projectRoot, { ts: new Date().toISOString(), path: route.path, by: route.by, tier: route.tier, ms: Date.now() - t0, text: request.slice(0, 64) }).catch(() => {});
```

要点：fire-and-forget + catch（写日志失败绝不阻塞路由）；prefix 路由 ms≈0（不调模型），天然区分路由方式。

### 触点 ②：JIT 触达提示（app.ts:361，~5 行）

```ts
// before
say(fmtRoute(route.path, route.reason, route.by, { tier: route.tier, waive: route.waive, title: route.title, followUp: route.followUp }));

// after（同一条目追加换行——不新增 say 条目）
const jitHint =
  !parsePrefix(request).path && (route.path === "research" || route.path === "prd") && isQuestionShaped(request)
    ? "\n💡 这类问答可用前缀 0 直答（不建 run、不落文档）"
    : "";
say(fmtRoute(route.path, route.reason, route.by, { tier: route.tier, waive: route.waive, title: route.title, followUp: route.followUp }) + jitHint);
```

要点：`!parsePrefix(request).path`——用户显式 `4 xxx` 指定 research 时不提示（尊重明确意志）；提示是**事后一行**非选项屏，不违反 `screens.ts:2` 契约；app.ts 需 import isQuestionShaped。

### 触点 ③：chat 会话粘性（app.ts 三处，~18 行）

**状态**（`:115` phase/currentRunId 声明区）：

```ts
let chatSticky = false; // 交互v2#3：chat 直答后进入问答相位——问句形追问直接续答（不重路由）
```

**routeUserInput 纯函数**（`:88` 「继续」判定后、`:89` steer 前；返回类型 union 加 `"chat-continue"`）：

```ts
// 交互v2#3：直答会话中的问句形追问直接续答——省 ~7.5s 重路由、防「存疑就工作」中途劫持多轮问答；
// 非问句或带前缀输入照常路由退出（交付动词已被 isQuestionShaped 排除，工作意图不会被困）
if (phase === "idle" && !currentRunId && chatSticky && !parsePrefix(text).path && isQuestionShaped(text)) {
  return { target: "chat-continue" };
}
```

签名加第 5 参：`routeUserInput(phase, currentRunId, input, hasPendingResume = false, chatSticky = false)`——默认 false，既有 ⑤⑤b⑥⑦ 测试零改动。

**input handler**（`:527` start 分支旁）：

```ts
if (r.target === "chat-continue") {
  // 不回显（pi 原生渲染已含用户输入——同 T27）；不重路由
  void Promise.resolve(apiRef?.sendUserMessage(text, { deliverAs: "followUp" })).catch((e) => say(`⚠ ${String(e)}`));
  void ledger.appendConversation(opts.projectRoot, `- chat [chat/直答] ${text.slice(0, 40)} → pi 原生会话续答（无产物）`).catch(() => {});
  return { action: "handled" };
}
```

**状态迁移**：chat 分支（`:336` `phase = "idle"` 处）`chatSticky = true`；工作路径（`:365` `phase = "run"` 处）与 `resumeRun` 入口处置 `false`。退出即自愈：任何非问句形输入走正常路由。

### 触点 ④：chat 轮次入滚动背景（app.ts chat 分支，+2 行）

```ts
// :343 sendUserMessage 之后追加（格式对齐 loop-engine.ts:571 的 run 摘要行）
void ledger.appendConversation(opts.projectRoot, `- chat [chat/直答] ${route.text.slice(0, 40)} → pi 原生会话直答（无产物）`).catch(() => {});
```

**引擎零改动**：`#instruction`（loop-engine.ts:588）的 `recentConversation(5)` 自动把最近问答注入新 run 首步——「先问清楚、再动手」的背景不再丢（依据 #4）。粘性续答行已在触点 ③ handler 内同款落盘。

### 边界（明确不做什么）

- **不动模型路由 prompt / CHAT_KW / RESEARCH_KW**——那是 B 方案领地，本规格只加观测（①）与逃生口（②③）。
- **chat-continue 不落 routing.jsonl**——没有路由决策发生（粘性行的审计载体是 conversation.md）。
- **不改 renderWelcome/footer**——screens.ts:2 契约；② 的提示在路线行内，非启动选项。
- **0/1-4 前缀在粘性期照常生效**——前缀优先心智不变（parsePrefix 判定在粘性分支之前短路）。
- **`/new` 后粘性残留**——pi 新会话续答无害，列为已知项（§6-③），不加 /new 钩子。

### 验收（实施 run 的 pinned 命令清单）

1. `npx vitest run test/router.test.ts test/tui.test.ts test/ledger.test.ts` → 28+13+3 全绿（新增 ⑰/⑧/P4）
2. `npm test` → 全套绿
3. `npm run build` → dts 产出（类型门）
4. 手工 smoke（TTY，有凭证）：输「调研一下 0 前缀是什么意思？」→ research 路线行尾带 💡 提示；`0 这个函数干嘛的` → 单次渲染直答；追问「那它被谁调用？」→ **无「路由中…」直接续答**；`1 加个日志` → 正常 feature 路线行（粘性退出）；`cat .genpi/routing.jsonl` → 逐路由一行（含 chat 行）；`tail .genpi/conversation.md` → chat 轮次行存在
5. 回归：`1/2/3/4` 前缀行为零改动；无粘性时问句形输入照常路由

### 新增测试

- `test/router.test.ts` **⑰**：isQuestionShaped 正反例（「这个函数是干嘛的」/「为什么这里要迁移？」✅；「能不能改一下？」/「写份需求文档？」/「帮我修一下」❌ 交付动词排除）
- `test/tui.test.ts` **⑧**（输入分流 describe，cases 表格风格）：`routeUserInput("idle", null, "那它被谁调用？", false, true)` → `chat-continue`；同输入 `chatSticky=false` → `start`；`("idle", null, "加个日志", false, true)` → `start`（粘性被非问句退出）；`("idle", null, "1 加个日志", false, true)` → `start`（前缀优先）
- `test/ledger.test.ts` **P4**（P3 风格，tmp 目录）：appendRouting 逐行追加 JSON 可回读；超 500 行裁剪到 250；`.genpi/routing.jsonl` 路径正确

### 执行入口（genpi 内自举，dogfooding）

```text
1 落地问答体验v2四件套（规格全文见 docs/qa-v2-spec.md）。验收标准：四触点齐备——routing.jsonl 逐路由含 chat 落行；问句形 research 路线行尾带 0 直答提示；直答后问句形追问不重路由直接续答；chat 轮次入 conversation.md；isQuestionShaped 导出；npm test 全绿；npm run build 通过；1-4 前缀与既有用例零改动。
```

（请求含「验收标准」→ 命中 `WAIVE_KW` 豁免澄清直入设计，契约 21。）

> **落地记录**：本规格已于 2026-11-29 由 `feature/qa-v2` 分支实现并入 main——测试 139→142（⑰/⑧/P4 新增，既有用例零改动）、npm test 全绿、build dts 通过；手工 TTY smoke（验收第 4 条）未执行，交互行为以纯函数测试 + 代码走读为准，留待日常使用验证。

## 4. 对比表

**表 1 · 六个候选的处置（对上轮讨论的收口）**

| 候选 | 处置 | 理由 |
| --- | --- | --- |
| ① 路由日志 | **本轮落地** | ~19 行；拆掉 B 的「误放丢轨迹」反对理由 + 校准数据持续化 |
| ② JIT 提示 | **本轮落地** | ~5 行；修 A 已知弱点③（触达依赖 README）；不违反无选项契约 |
| ③ chat 粘性 | **本轮落地** | ~18 行；修「多轮追问逐条重路由」真缺口（依据 #1/#2）；退出条件确定性（非问句即走） |
| ④ chat 入滚动背景 | **本轮落地** | +2 行；注入机制现成（依据 #4），零引擎改动 |
| ⑤ 问句形确认门 | 延后 | 对争议地带加一次往返；先看 ② 的提示转化率（① 提供数据）再定 |
| ⑥ chat 工具只读化 | 延后（需查证） | 结构性钥匙——若可行则路由错误变单向廉价、B 才真正可谈；依赖 pi 会话工具白名单能力（§6-②） |

**表 2 · 本轮关键决策**

| 决策点 | 候选 | 选择 | 理由 |
| --- | --- | --- | --- |
| isQuestionShaped 误判方向 | ① 宽松 ② 保守 | ② | 误提示/误续答（工作意图进 chat）代价 > 漏判（问答照常路由）；词表可由 ① 数据校准 |
| 粘性退出条件 | ① 模型判工作意图 ② 非问句即退 ③ N 轮过期 | ② | 确定性、零成本、即输即退；① 概率性又回到 B 的泥潭；③ 魔法数 |
| ④ 落点 | ① 新 chat-context 文件 ② 并入 conversation.md | ② | 注入链路（recentConversation→#instruction）现成零改动；滚动裁剪复用；行格式带 `[chat/直答]` 标记可区分 |
| ① 日志位置 | ① run 内 phase-history ② 项目级 routing.jsonl | ② | chat 不建 run——必须项目级才能含 chat；与 T30（run 内）互补不重叠 |
| ② 提示渲染 | ① 独立 say 条目 ② 路线行内换行 | ② | 不多一条聊天消息；视觉跟随路线行，语义同源 |

## 5. 引用清单

仓库内一手来源（1107 分支，路径:行号）：

- `src/tui/app.ts:64-91,113-115,325-365,334-350,361,523-530` —— routeUserInput 纯函数与 idle 分支、状态声明区、beginRun 路由区、chat 分支、fmtRoute 渲染点、input handler start 分支
- `src/router.ts:5,19-26,54-60` —— RouteResult（path 含 chat）、CHAT_KW 整句匹配、parsePrefix 0 分支（⑯ 已测）
- `src/engine/ledger.ts:18-25,53,112-135` —— Ledger 接口、fs 单实现、appendHistory/appendConversation 与滚动裁剪
- `src/engine/loop-engine.ts:125-131,571,588` —— T30 run 内路由入史、run 摘要行格式、recentConversation(5) 注入
- `src/tui/screens.ts:2,33-43` —— 「不出现选项/编号语义」契约、fmtRoute
- `test/tui.test.ts:29-59`、`test/router.test.ts` ⑯、`test/ledger.test.ts:20-88`（P0/P1/P3）—— 用例编号与风格基准
- `.gitignore:4` —— `.genpi/` 不入库
- 提交 `3b2fdfe8`（T36 路由 7.3-7.5s 实测）、`8ccc0cc7`（likelyChat 前缀并入）、`94706e9c`（deliverAs:followUp 排队兜底）

外部 URL：无（全部论据为仓库一手核实）。

## 6. 不确定项

- **① isQuestionShaped 词表是经验值**——疑问词/交付动词/后缀三张表均未实测误判率；落地后用 ① 的 routing.jsonl 抽样校准（提示出现率 vs 用户随后改用 0 的转化）。
- **② ⑥ 的可行性未核**——pi 会话级工具白名单是否可配（本规格编写未查 SDK 源码）；若不可行，粘性期工作意图误续答会被 pi 全套工具「无门禁做掉」（与 B 同风险面，故 ③ 的保守词表是当前唯一护栏）。
- **③ /new 后粘性残留**——pi 会话已换新而 chatSticky 仍 true；续答无害（新会话照常回答）但语义略怪；若 pi 扩展面暴露 /new 事件可加重置（一行）。
- **④ chat 只记问题不记答案**——pi 原生回答文本对 genpi 不可读（扩展面无 transcript API，未核实）；问题行已满足背景注入需要，答案缺失标注留痕。
- **⑤ 粘性期 routing-queue 交互**——粘性分支在 idle 相位、队列入队在 routing 相位，理论上不相交；极端时序（粘性续答触发 streaming 期间用户再输非问句）由 deliverAs:followUp 排队兜底（依据 #11），未真机穷举。
