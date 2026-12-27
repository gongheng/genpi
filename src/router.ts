// 请求路由：模型判断为主，启发式兜底（无凭证/失败不阻塞启动）——v1.9 起附带 tier/CLARIFY 豁免判定（契约 20/21）
import type { PathId, Tier } from "./types";

export interface RouteResult {
  /** 工作路径或 "chat"（闲聊放行：pi 原生会话直接回答，不建 run 不落产物，T27） */
  path: PathId | "chat";
  /** 风险分级（契约 20，仅 feature 消费）：缺省 t1 常规全链 */
  tier: Tier;
  /** CLARIFY 豁免（契约 21）：需求证据完整（附验收/复现/明确规格）则 true，缺省 false */
  waive: boolean;
  /** 需求标题（≤12字动宾短语，模型归纳；失败时本地修饰兑底）——runId 与台账展示用，原话保留于 request */
  title: string;
  /** 承接上一轮（契约 24/A）：仅当调用方提供 lastRun 上下文时才可能为 true——追问/深化/据其行动 */
  followUp?: boolean;
  reason: string;
  by: "model" | "heuristic" | "prefix";
}

const RESEARCH_KW = /调研|调查|研究|对比|选型|可行性|分析一下|方案比较|research|compare|evaluate|survey/i;
const BUGFIX_KW = /修复|修一下|改好|bug|报错|错误|崩溃|异常|不工作|不刷新|失败|挂了|fix|broken|crash|error/i;
const PRD_KW = /prd|需求文档|产品需求文档|写份?需求/i;
const OPS_VERB = /合并|合入|merge|清理|清掉|清除|删除|删掉|clean|remove|delete/i; // 契约 30：运维直通——动词 ∧ 对象 ∧ 非问句形
const OPS_OBJ = /分支|branch|worktree|工作树|\bPR\b|#\d+/i;
/** ops 专用问句形（比 isQuestionShaped 更严：不带交付动词豁免——ops 动作是破坏性 git 操作，问句宁漏判不误判） */
const OPS_QUESTION = /[?？]$|^(什么|怎么|为什么|为何|如何|哪个|哪些|谁|啥|几|多少|是不是|有没有|能不能|可不可以|请问)/;
const T0_KW = /补(一|两)?个?(测试|用例)|改.{0,4}(文案|错别字|注释)|(文案|错别字)有?(错|要改)|typo|小改一?点?/i;
const T2_KW = /认证|鉴权|加密|数据迁移|公共契约|安全审查|影响\s*(3|三)\s*个?(以上)?模块/i;
/** chore 类请求（20261227-1414 实测痛点：前缀 feature「升级 pi 依赖至」走 t1 全链 2h）：依赖升级/bump/锁步等纯机械改动。
 *  关键词是确定性证据（同 WAIVE_KW 的 OR 语义，模型不得否决）；命中且无 T2 风险词 → tier 降 t0 短链。
 *  含业务逻辑的升级（认证/迁移/公共契约）由 T2_KW 优先拦住——存疑就高不被 chore 放宽。 */
const CHORE_KW = /升级.{0,8}(依赖|SDK|包|npm|pi\b)|(依赖|SDK|npm|包).{0,6}(升级|更新)|bump[-_ ]?\w*|锁步|dependency\s*(bump|upgrade)|revert|回滚/i;
const WAIVE_KW = /验收标准|验收命令|复现步骤|复现命令|acceptance\s*criteria|无需澄清|不用问/i;
const CHAT_KW = /^(你好|您好|hi|hello|hey|在吗|谢谢|多谢|感谢|好的|嗯+|ok|okay|收到|再见|拜拜|辛苦了|thanks?(\s+a\s*lot|\s+so\s+much)?|thank\s*you)[!！。.~～\s]*$/i; // 整句精确匹配才放行——含工作意图不误伤
const FOLLOWUP_KW = /这个|上述|上面|刚才|上一?轮|据此|接着|深入|在其?基础上|按这个/; // 契约 24/A 兜底：指代词命中且存在上轮才承接

/** 本地标题修饰兑底（无模型/失败时）：剥前缀语气词 → 取首语义段 → 截 16 字（英文按词边界，避免半截词）；空则退回原文前 16 字。 */
export function polishTitle(request: string): string {
  let t = request
    .trim()
    .replace(/^(我想|我要|帮我|麻烦|请|给我|能不能|可以|是不是|顺便|现在)+/, "");
  t = (t.split(/[。！？!?，,;；\n··]/)[0] ?? "").replace(/\s+/g, " ").trim();
  if (!t) t = request.trim();
  if (t.length <= 16) return t;
  t = t.slice(0, 16);
  const sp = t.lastIndexOf(" ");
  return sp > 6 ? t.slice(0, sp) : t;
}

/** 启发式路由：chat（整句问候/闲聊）→ research 优先 → prd → bugfix → ops → 默认 feature；tier 存疑就高；标题本地修饰兑底。 */
/** 堆栈特征判定（契约 39，纯函数测试面）：帧行（at …）+ 错误词/位置标记 同时命中才判堆栈——
 *  避免普通文本里一句「at 十点开会」误判。贴报错 = 修复意图的最强信号，直达 bugfix。 */
export function isStackTrace(text: string): boolean {
  const frames = /(^|\n)\s*(at\s+\S|File\s+")/.test(text); // JS「at …」/ Python「File "…"」两种帧行
  const marker = /\b\w*(Error|Exception|Panic)\b|Traceback \(most recent call last\)|\w+\.\w+:\d+:\d+/.test(text);
  return frames && marker;
}

/** chore 判定（纯函数测试面）：CHORE_KW 命中且无 T2 风险词——确定性证据，优先于模型 tier 判断。 */
export function isChoreRequest(text: string): boolean {
  return CHORE_KW.test(text) && !T2_KW.test(text);
}

export function heuristicRoute(request: string): RouteResult {
  const tier: Tier = T2_KW.test(request) ? "t2" : T0_KW.test(request) || isChoreRequest(request) ? "t0" : "t1";
  const waive = WAIVE_KW.test(request);
  const title = polishTitle(request);
  if (CHAT_KW.test(request.trim())) return { path: "chat", tier, waive, title, reason: "问候/闲聊，直接对话", by: "heuristic" };
  if (isStackTrace(request)) return { path: "bugfix", tier, waive, title, reason: "命中堆栈特征（贴报错直达修复，契约 39）", by: "heuristic" };
  if (RESEARCH_KW.test(request)) return { path: "research", tier, waive, title, reason: "命中调研类关键词", by: "heuristic" };
  if (PRD_KW.test(request)) return { path: "prd", tier, waive, title, reason: "命中 PRD 类关键词", by: "heuristic" };
  if (BUGFIX_KW.test(request)) return { path: "bugfix", tier, waive, title, reason: "命中修复类关键词", by: "heuristic" };
  // 契约 30：修复/调研类优先于 ops（「修复合并分支后的报错」仍 bugfix）；问句形不进 ops
  if (OPS_VERB.test(request) && OPS_OBJ.test(request) && !OPS_QUESTION.test(request.trim())) {
    return { path: "ops", tier, waive, title, reason: "命中运维类关键词（合并/清理分支·worktree·PR）", by: "heuristic" };
  }
  return { path: "feature", tier, waive, title, reason: "默认：新功能/改动", by: "heuristic" };
}

/** 前缀强制：'0 xxx'→chat（确定性直答出口，T27）'1 xxx'→feature '2 xxx'→bugfix '3 xxx'→research '4 xxx'→prd '5 xxx'→ops（契约 30）。 */
export function parsePrefix(request: string): { path?: PathId | "chat"; text: string } {
  const m = /^([0-5])\s+(.+)$/s.exec(request.trim());
  if (!m) return { text: request };
  if (m[1] === "0") return { path: "chat", text: m[2].trim() }; // 0=直答：前缀优先于一切判定（与 1-5 同心智）
  const path = (["feature", "bugfix", "research", "prd", "ops"] as const)[Number(m[1]) - 1];
  return { path, text: m[2].trim() };
}

/** 问句形判定（交互v2 ②JIT提示/③chat粘性 共用）：？结尾、疑问词开头或「是什么/干嘛的」类后缀，且不含交付动词（防「能不能改一下？」误入直答）。经验词表，可由 routing.jsonl 校准。 */
export function isQuestionShaped(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  const question =
    /[?？]$/.test(t) ||
    /^(什么|怎么|为什么|为何|如何|哪个|哪些|谁|啥|几|多少|是不是|有没有|能不能|可不可以|请问)/.test(t) ||
    /(是什么|是啥|是干嘛的|是干什么的|什么意思|什么作用|干嘛用|有什么区别|有啥区别)[?？!！。.~～\s]*$/i.test(t);
  const deliverable = /(改|加|删|修|实现|重构|迁移|部署|上线|创建|新建|搭|建|写份?|生成)/.test(t);
  return question && !deliverable;
}

/** 直答会话的工具策略（交互v3 ⑥：只读 chat——消灭「工作误进 chat 不可逆」的不对称，默认路由从此可安全偏向问答）。
 * 只读集 = pi 内置只读工具全集；升级工具 start_run 由策略随行激活（模型在只读会话中判定需改代码时自觉升级）。
 * 注意：pi 语义 setActiveTools([]) = 清空而非恢复默认，因此全集恢复必须回放快照（调用方负责）。 */
export const CHAT_READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
export const UPGRADE_TOOL_NAME = "start_run";
export function chatToolPolicy(): string[] {
  return [...CHAT_READONLY_TOOLS, UPGRADE_TOOL_NAME];
}

/** 模型路由：一次性小会话，失败抛错由上层兜底。 */
/** 路由会话装配（实测 2026-11-29）：默认装配带 22 个工具 / 17.7k 字符系统提示 / settings 的 thinking=high，
 *  单次 6.2s·12.5k input token·$0.02；分类是 5 选 1 文本任务，不需要工具也不需要深推理——精简为 noTools + low 后
 *  ~1.1s·447 token·$0.0001，且判定准确率不降（high 的「过度思考」反把代码问答判成 research）。SDK 按模型能力 clamp thinking，不支持的模型自动回落。 */
const ROUTER_THINKING_LEVEL = "low" as const;

/** tier 取高（契约 20「存疑就高」）：模型与启发式各有漏判，只升不降——T0 短链（跳过澄清/设计/审查）不会被任一方的低估放宽 */
export function maxTier(a: Tier, b: Tier): Tier {
  const rank: Record<Tier, number> = { t0: 0, t1: 1, t2: 2 };
  return rank[a] >= rank[b] ? a : b;
}

/** 模型路由：一次性小会话，失败抛错由上层兜底。opts.model（T38/F8）：models.router 指定的小快模型，缺省全局默认。 */
/** 路由分类提示词（契约 26：偏置与边界是行为契约的一部分，导出供单测钉住——提示词改动必须过 router.test ㉓ + router.live）。
 *  偏置反转（v2.3，D1）：v3⑥ 只读 chat 后误判代价已不对称——误进 chat ≈ 一次升级往返（只读会话答不了会提示 start_run），误进 research ≈ 一个 run + 一份文档 + 用户手动丢弃；
 *  旧偏置「存疑就工作不闲聊」是只读化之前写的，不反转则「简单问答必产文档」（台账 -1040）永续。边界：答案在仓外需联网查证的（价格/市售/最新版本）只读会话答不了 → research（台账 1623）。 */
export function buildRouterPrompt(request: string, lastRunRequest?: string): string {
  const hasLastRun = lastRunRequest !== undefined;
  return [
    "把下面的用户请求分类为六选一，只依据请求文本判断：",
    "chat=问候/致谢/闲聊；或只读问答——解释代码、说明原因、概念/用法/安装等，只需直接回答，不改代码、不产出文档（回答前需要读几个文件也算 chat）。",
    "feature=做新功能或改动代码；bugfix=要你修复问题/报错/异常（是要你修，不是问为什么）。",
    "ops=运维直通：合并 PR/分支、清理或删除分支/worktree 这类 git 运维动作（不改代码、不产出文档，在主仓直接执行）；边界：「把两个函数合并」「删掉一个字段」是改代码（feature），「为什么合并要建分支」是问答（chat）。",
    "research=需要系统性调研并产出结论文档（方案建议/选型/可行性），或答案在仓库之外需联网查证（价格/市售/最新版本/他人项目）；prd=只产出需求文档。",
    "判定原则：问答拿不准 chat 还是 research 时选 chat——只读会话答不了会自动提示升级为工作循环，代价很低；但带明确交付动词（加/改/修/实现/重构/写份）且无调研词（调研/对比/选型/方案）的请求必须进 feature/bugfix。",
    "同时判断（仅 feature 需要，其余路径 tier 照填 t1）：",
    "tier: t0=单文件微改动/补测试/改文案/依赖升级与 bump 等 chore（无业务逻辑变更）；t2=触达认证/加密/数据迁移/公共契约；t1=其余常规；存疑就高不就低",
    "waive: yes=需求已含验收标准/复现命令等完整证据无需澄清；no=仍需澄清",
    "title: 不超过12字的动宾短语标题（如「抽取通用开发框架」），概括需求目标，禁止照抄原话",
    ...(hasLastRun
      ? [
          `上一轮已完成的需求（可能被承接）：${lastRunRequest.slice(0, 80)}`,
          "followup: yes=本请求承接上一轮（追问/深化/据其行动/在其产物上继续）；no=独立新任务；默认 no",
        ]
      : []),
    `请求：${request}`,
    hasLastRun
      ? "只输出如下六行，不要其他内容：\npath: feature|bugfix|research|prd|ops|chat\ntier: t0|t1|t2\nwaive: yes|no\ntitle: 短语\nfollowup: yes|no\nreason: 不超过15字的理由"
      : "只输出如下五行，不要其他内容：\npath: feature|bugfix|research|prd|ops|chat\ntier: t0|t1|t2\nwaive: yes|no\ntitle: 短语\nreason: 不超过15字的理由",
  ].join("\n");
}

export async function classifyWithModel(
  request: string,
  ctx?: { lastRun?: { runId: string; request: string } },
  opts?: { model?: string },
): Promise<RouteResult> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { resolveCliModelSafe } = await import("./agent/step-runner");
  const model = await resolveCliModelSafe(opts?.model);
  const { session } = await pi.createAgentSession({
    sessionManager: pi.SessionManager.inMemory(),
    ...(model ? { model: model as never } : {}),
    noTools: "all", // 分类不查代码：工具文档占了系统提示 16k 字符，且会诱发「先 read 再判」的离群延迟
    thinkingLevel: ROUTER_THINKING_LEVEL,
  });
  try {
    await session.prompt(buildRouterPrompt(request, ctx?.lastRun?.request));
    const text = session.getLastAssistantText() ?? "";
    const path = /path:\s*(feature|bugfix|research|prd|ops|chat)/i.exec(text)?.[1]?.toLowerCase() as RouteResult["path"] | undefined;
    const tierRaw = /tier:\s*(t[012])/i.exec(text)?.[1]?.toLowerCase();
    const tier: Tier = tierRaw === "t0" || tierRaw === "t2" ? tierRaw : "t1"; // 不可解析→保守 t1
    const waive = /waive:\s*yes/i.test(text);
    const title = /title:\s*(.+)/i.exec(text)?.[1]?.trim().slice(0, 24) || polishTitle(request); // 模型丢行→本地修饰兑底
    const followUp = ctx?.lastRun ? /followup:\s*yes/i.test(text) : undefined; // 无上轮上下文则不判承接
    const reason = /reason:\s*(.+)/i.exec(text)?.[1]?.trim().slice(0, 30) ?? "";
    if (!path) throw new Error("路由输出不可解析");
    return { path, tier, waive, title, ...(followUp === undefined ? {} : { followUp }), reason: reason || "模型判断", by: "model" };
  } finally {
    session.dispose();
  }
}

/** 路由入口：前缀强制 > 模型判断 > 启发式兜底；无 git 目录强制降级 research（代码路径需 worktree，ops 需 git 仓库）。 */
export async function routeRequest(
  request: string,
  classify: (req: string, ctx?: { lastRun?: { runId: string; request: string } }, opts?: { model?: string }) => Promise<RouteResult> = classifyWithModel,
  opts: { allowCodePaths?: boolean; lastRun?: { runId: string; request: string }; routerModel?: string } = {},
): Promise<RouteResult & { text: string }> {
  const { path, text } = parsePrefix(request);
  // 前缀是明确意志：path 不猜，tier 也不猜——唯 chore 例外：依赖升级/bump 关键词即确定性机械改动证据
  // （20261227-1414 实测：前缀 feature 升级依赖走了 t1 全链 2h），与模型无关地降 t0；T2 风险词仍拦住。
  if (path) {
    const chore = (path === "feature" || path === "bugfix") && isChoreRequest(text);
    return { path, reason: "前缀指定", by: "prefix", tier: chore ? "t0" : "t1", waive: false, title: polishTitle(text), text };
  }
  let r: RouteResult;
  try {
    const m = await classify(text, { lastRun: opts.lastRun }, { model: opts.routerModel }); // T38/F8：models.router 小快模型降路由延迟与成本
    // 混合判定（实测模型对 waive 不稳定：同一「复现步骤/验收」请求 5 种配置 2 否 3 是；启发式关键词稳定）：
    //  · waive：验收标准/复现命令等关键词是确定性证据，模型不得否决（OR）
    //  · chore：依赖升级/bump 等机械改动同理降 t0——仅模型 t2（风险词就高）可拦
    //  · tier：只升不降（maxTier）——启发式的 认证/加密/迁移 关键词做下限
    const h = heuristicRoute(text);
    const chore = isChoreRequest(text);
    r = { ...m, waive: m.waive || h.waive, tier: chore && m.tier !== "t2" ? "t0" : maxTier(m.tier, h.tier) };
  } catch {
    r = heuristicRoute(text);
    if (opts.lastRun && FOLLOWUP_KW.test(text)) r = { ...r, followUp: true }; // 兜底：有上轮 + 指代词命中才承接
  }
  if (opts.allowCodePaths === false && r.path !== "research" && r.path !== "prd" && r.path !== "chat") {
    return { path: "research", tier: "t1", waive: false, title: r.title, reason: "当前目录无 git，仅调研/PRD 路径可用（feature/bugfix 需隔离分支，ops 需 git 仓库）", by: "heuristic", text };
  }
  return { ...r, title: r.title || polishTitle(text), text }; // 分类器丢 title→本地修饰兑底（不信任空标题）
}
