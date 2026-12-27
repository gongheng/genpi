// 请求路由：模型判断为主，启发式兜底（无凭证/失败不阻塞启动）——v1.9 起附带 tier/CLARIFY 豁免判定（契约 20/21）
// v0.4：结构化输出（classify 工具调用替代五行文本解析，正则解析退化为 fallback）；
//       启发式分层定责（deterministic 约束模型 / soft 仅兜底）+ 语言门（中文规则不误伤英文请求）
import type { PathId, Tier } from "./types";
import { Type } from "typebox";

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
  /** 路由分歧回流（校准闭环）：模型分支时启发式 soft 路径与模型的分歧值（heuristic 路径）；一致则无此字段。
   *  落 routing.jsonl 供校准抽样——分歧不是错误（偏置反转后边际案例归 chat），但连续分歧的规则该被审视。 */
  conflictWith?: PathId | "chat";
  /** 模型路由失败原因（429/超时/解析失败等）：非空 = 本次退回关键词规则兜底——必须落史/上屏，不能静默。 */
  routerError?: string;
}

const RESEARCH_ZH = /调研|调查|研究|对比|选型|可行性|分析一下|方案比较/i;
const RESEARCH_EN = /\bresearch\b|\bcompar\w*|\bevaluat\w*|\bsurvey\w*|\bfeasibility\b|\btrade-?offs?\b|\bpros\s+(and|&)\s+cons\b/i;
const BUGFIX_ZH = /修复|修一下|改好|报错|错误|崩溃|异常|不工作|不刷新|失败|挂了/i;
const BUGFIX_EN = /\bfix(ed|es)?\b|\bbroken\b|\bcrash(ed|es|ing)?\b|\berror\b|\bexception\b|\bfails?\b|\bbug\b|\bnot\s+working\b/i;
const PRD_ZH = /prd|需求文档|产品需求文档|写份?需求/i;
const PRD_EN = /\bprd\b|requirements\s+doc(ument)?|product\s+requirements/i;
/** 契约 30：运维直通——动词 ∧ 对象 ∧ 非问句形 */
const OPS_VERB_ZH = /合并|合入|清理|清掉|清除|删除|删掉/i;
const OPS_VERB_EN = /\bmerge\b|\bclean(\s?up)?\b|\bremove\b|\bdelete\b/i;
const OPS_OBJ_ZH = /分支|工作树/i;
const OPS_OBJ_EN = /\bbranch\b|\bworktree\b|\bPR\b|\bpull\s+request\b|#\d+/i;
const OPS_QUESTION = /[?？]$|^(什么|怎么|为什么|为何|如何|哪个|哪些|谁|啥|几|多少|是不是|有没有|能不能|可不可以|请问)/;
const T0_ZH = /补(一|两)?个?(测试|用例)|改.{0,4}(文案|错别字|注释)|(文案|错别字)有?(错|要改)|typo|小改一?点?/i;
const T0_EN = /\btypo\b/i;
const T2_ZH = /认证|鉴权|加密|数据迁移|公共契约|安全审查|影响\s*(3|三)\s*个?(以上)?模块/i;
const T2_EN = /\bauth(entication|orization|n)?\b|\bencrypt(ion)?\b|\bmigrat(e|ion)\b|\bpublic\s+(api|contract)\b|\bsecurity\b/i;
/** chore 类请求（20261227-1414 实测痛点：前缀 feature「升级 pi 依赖至」走 t1 全链 2h）：依赖升级/bump/锁步等纯机械改动。
 *  关键词是确定性证据（同 WAIVE 的 OR 语义，模型不得否决）；命中且无 T2 风险词 → tier 降 t0 短链。
 *  含业务逻辑的升级（认证/迁移/公共契约）由 T2 优先拦住——存疑就高不被 chore 放宽。 */
const CHORE_ZH = /升级.{0,8}(依赖|SDK|包|npm|pi\b)|(依赖|SDK|npm|包).{0,6}(升级|更新)|锁步|回滚/i;
const CHORE_EN = /\bbump[-_ ]?\w*|\bdependency\s*(bump|upgrade)\b|\bupgrade\s+(the\s+)?dep(s|endencies|endency|s|endenc|endenc\w*)\b|\bupgrade\s+(the\s+)?(npm\s+)?packages?\b|\brevert\b/i;
const PROTOTYPE_ZH = /原型|mockup|线框|wireframe/i;
const PROTOTYPE_EN = /\bprototype\b|\bmockup\b|\bwireframe\b/i;
/** 实施计划/落地意图（模型失败兜底）：即便句子里带 PRD/原型关键词，也不是“再写一份 PRD”，而是进入 feature 计划/实施。 */
const PLAN_IMPL_ZH = /实施计划|实现计划|下一步.{0,6}计划|制定.{0,10}(实施|实现|计划)|计划并实现|落地实施|开始实现|进入实现/i;
const WAIVE_ZH = /验收标准|验收命令|复现步骤|复现命令|无需澄清|不用问/i;
const WAIVE_EN = /acceptance\s+(criteria|command|commands)|repro(duction)?\s+(steps?|command|commands)|no\s+clarification/i;
const CHAT_ZH = /^(你好|您好|在吗|谢谢|多谢|感谢|好的|嗯+|再见|拜拜|辛苦了)[!！。.~～\s]*$/i;
const CHAT_EN = /^(hi|hello|hey|ok|okay|yo|thanks?(\s+a\s*lot|\s+so\s+much)?|thank\s*you)[!！。.~～\s]*$/i;
const FOLLOWUP_ZH = /这个|上述|上面|刚才|上一?轮|据此|接着|深入|在其?基础上|按这个/;
const FOLLOWUP_EN = /\bprevious\b|\babove\b|\bfollow[- ]?up\b|\bcontinue\b/i;

/** 语言门（校准闭环前置）：文本含 CJK 才应用中文规则——中文形态学正则对纯英文请求永不命中是旧版
 *  「英文请求基本落默认 feature」的根因；en 规则恒可应用（中文字符不出现在英文文本，反向无碰撞风险）。 */
export function hasCJK(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}
/** 语言门控测试：zh 命中需文本含 CJK；en 恒测。混合文本（「修复 login crash」）两表都测。 */
function gated(zh: RegExp, en: RegExp, text: string): boolean {
  return (hasCJK(text) ? zh.test(text) : false) || en.test(text);
}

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

/** chore 判定（纯函数测试面）：CHORE 命中且无 T2 风险词——确定性证据，优先于模型 tier 判断。 */
export function isChoreRequest(text: string): boolean {
  return gated(CHORE_ZH, CHORE_EN, text) && !gated(T2_ZH, T2_EN, text);
}

/** 确定性证据层（分层定责）：验收/复现（waive）、风险词（tier 下限）、chore（降级）——
 *  这些是确定性信号，模型不得否决（routeRequest 合并分支的 OR/maxTier/强降语义）；
 *  与 soft 路径关键词分离：soft 层仅在模型失败/离线时兑底，中文形态学漏判不再拖累模型正确判定。 */
export interface DeterministicSignals {
  /** tier 下限（风险词就高；T0/chore 同入） */
  tier: Tier;
  waive: boolean;
  chore: boolean;
}
export function deterministicSignals(request: string): DeterministicSignals {
  const t2 = gated(T2_ZH, T2_EN, request);
  const chore = !t2 && gated(CHORE_ZH, CHORE_EN, request);
  const tier: Tier = t2 ? "t2" : gated(T0_ZH, T0_EN, request) || chore ? "t0" : "t1";
  return { tier, waive: gated(WAIVE_ZH, WAIVE_EN, request), chore };
}

/** soft 路径层（分层定责）：仅兑底用的路径关键词判定——模型失败/离线时才被消费。
 *  保持既有级联优先级（research > prd > bugfix > ops > feature；chat 整句、堆栈特征最高）。
 *  权重化打分留给 routing.jsonl 校准报表指出真实误火规则后再动（不盲目重构）。 */
export function softPath(request: string): { path: Exclude<RouteResult["path"], "chat"> | "chat"; reason: string } {
  if (gated(CHAT_ZH, CHAT_EN, request.trim())) return { path: "chat", reason: "问候/闲聊，直接对话" };
  if (isStackTrace(request)) return { path: "bugfix", reason: "命中堆栈特征（贴报错直达修复，契约 39）" };
  // 问答/讨论守卫（模型失败兜底）：没有明确交付指令的问题不再按关键词落成 prototype/prd/research 文件
  if (isQaLikeForRouting(request)) return { path: "chat", reason: "问答/讨论，无明确交付指令——只读直答（不建 run 不落文件）" };
  if (gated(RESEARCH_ZH, RESEARCH_EN, request)) return { path: "research", reason: "命中调研类关键词" };
  if (PLAN_IMPL_ZH.test(request) && !/(写|出|生成|撰写).{0,8}(PRD|需求文档)/i.test(request)) {
    return { path: "feature", reason: "实施计划/落地意图（基于已有产物继续，不是再产 PRD）" };
  }
  if (gated(PRD_ZH, PRD_EN, request)) return { path: "prd", reason: "命中 PRD 类关键词" };
  if (gated(BUGFIX_ZH, BUGFIX_EN, request)) return { path: "bugfix", reason: "命中修复类关键词" };
  // 契约 30：修复/调研类优先于 ops（「修复合并分支后的报错」仍 bugfix）；问句形不进 ops
  if (gated(OPS_VERB_ZH, OPS_VERB_EN, request) && gated(OPS_OBJ_ZH, OPS_OBJ_EN, request) && !OPS_QUESTION.test(request.trim())) {
    return { path: "ops", reason: "命中运维类关键词（合并/清理分支·worktree·PR）" };
  }
  // 强实现动词负向守卫：「实现这个原型」是 feature 不是 prototype——soft 层的关键词劣于交付动词证据
  if (gated(PROTOTYPE_ZH, PROTOTYPE_EN, request) && !/(实现|开发|编码|写代码|做成真实|真正实现)/.test(request)) {
    return { path: "prototype", reason: "命中原型类关键词（原型先行，v0.5）" };
  }
  return { path: "feature", reason: "默认：新功能/改动" };
}

export function heuristicRoute(request: string): RouteResult {
  const { tier, waive } = deterministicSignals(request);
  const title = polishTitle(request);
  const { path, reason } = softPath(request);
  return { path, tier, waive, title, reason, by: "heuristic" };
}

/** 前缀强制：'0 xxx'→chat（确定性直答出口，T27）'1 xxx'→feature '2 xxx'→bugfix '3 xxx'→research '4 xxx'→prd '5 xxx'→ops（契约 30）'6 xxx'→prototype（原型先行，v0.5）。 */
export function parsePrefix(request: string): { path?: PathId | "chat"; text: string } {
  const m = /^([0-6])\s+(.+)$/s.exec(request.trim());
  if (!m) return { text: request };
  if (m[1] === "0") return { path: "chat", text: m[2].trim() }; // 0=直答：前缀优先于一切判定（与 1-6 同心智）
  const path = (["feature", "bugfix", "research", "prd", "ops", "prototype"] as const)[Number(m[1]) - 1];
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

/** 关键词兜底时的问答/讨论守卫（模型路由失败时生效；bias：无明确交付指令的问答/讨论 → chat，不建 run 不产文件）。
 *  与 isQuestionShaped 的区别：显式“先不落文档/交互沟通”直接判讨论；以工作指令开头的问句仍按工作
 *  （“能不能加个日志？”→工作）；“为什么这里要迁移？”这类原因问句即使含工作动词也按问答。 */
export function isQaLikeForRouting(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  // 以明确工作/交付指令开头 → 不是问答（“能不能加个日志？”“帮我修一下”）
  const startsWork =
    /^(?:请|麻烦|帮我|给我|能不能|可不可以|能否|可以)?\s*(?:帮我|给我)?\s*(?:改|加上?|删|去掉|修复|修一下|修|实现|重构|迁移|部署|上线|创建|新建|搭|建|写|生成|输出|做一?个|开发|优化|补一?个|处理一?下|看看|看一下|检查一?下)/.test(t);
  if (startsWork) return false;
  // English polite work requests（can you add… / please fix…）仍按工作；否则英文问句全部按问答
  const startsWorkEn =
    /^(?:please\s+)?(?:can you|could you|would you|will you)?\s*(?:add|fix|implement|create|build|write|generate|refactor|migrate|deploy|update|remove|delete|make|change|optimize|review)\b/i.test(t);
  if (startsWorkEn) return false;
  // 明确的“只讨论/先不落文档/交互沟通/你在说什么”类意图
  const discussIntent = /先不落文档|不落文档|先别写|不要写(文档|文件|代码)|只讨论|只聊|交互沟通|沟通一下|你说的|你刚才|我并没有看到|没看到/.test(t);
  if (discussIntent) return true;
  // 问句形态：含问号、疑问词开头、或“是什么/是干嘛的/怎么安装”类问法
  if (/[?？]/.test(t)) return true;
  if (/^(什么|怎么|为什么|为何|如何|哪个|哪些|谁|啥|几|多少|是不是|有没有|请问)/.test(t)) return true;
  if (/^(what|how|why|when|where|which|who|is|are|does|do|should)\b/i.test(t)) return true;
  if (/\b(explain|what is|how to|how do|why does|why is|tell me)\b/i.test(t)) return true;
  if (/(是什么|是啥|是干嘛的|是干什么的|干嘛的|什么作用|什么意思|有什么用|有什么区别|有啥区别)[?？!！。.~～\s]*$/i.test(t)) return true;
  if (/(怎么|如何)(安装|使用|配置|升级|卸载)/.test(t)) return true;
  return false;
}

/** 契约 24/A 兜底（语言门控）：指代词命中且存在上轮才承接——soft 层，仅 routeRequest 兑底分支消费。 */
function isFollowUpShaped(text: string): boolean {
  return gated(FOLLOWUP_ZH, FOLLOWUP_EN, text);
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
    "把下面的用户请求分类为七选一，只依据请求文本判断：",
    "chat=问候/致谢/闲聊；或只读问答——解释代码、说明原因、概念/用法/安装等，只需直接回答，不改代码、不产出文档（回答前需要读几个文件也算 chat）。",
    "feature=做新功能或改动代码；bugfix=要你修复问题/报错/异常（是要你修，不是问为什么）。",
    "ops=运维直通：合并 PR/分支、清理或删除分支/worktree 这类 git 运维动作（不改代码、不产出文档，在主仓直接执行）；边界：「把两个函数合并」「删掉一个字段」是改代码（feature），「为什么合并要建分支」是问答（chat）。",
    "prototype=原型先行：产出静态原型页与设计系统（HTML 预览，人审后再实施）——只委原型/预览/设计系统是 prototype；真实现功能/改生产代码是 feature。",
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
    // 结构化输出（v0.4）：结果经 classify 工具提交（schema 枚举约束 path/tier，非法值在参数校验层即被拒）；
    // 字段定义保留五行/六行文本形态——它同时是工具 schema 的语义说明与提示词契约的测试面（router.test ㉓/㉔）。
    hasLastRun
      ? "判定完成后调用 classify 工具提交结果，字段与以下六行定义一致，不要输出其他内容：\npath: feature|bugfix|research|prd|ops|prototype|chat\ntier: t0|t1|t2\nwaive: yes|no\ntitle: 短语\nfollowup: yes|no\nreason: 不超过15字的理由"
      : "判定完成后调用 classify 工具提交结果，字段与以下五行定义一致，不要输出其他内容：\npath: feature|bugfix|research|prd|ops|prototype|chat\ntier: t0|t1|t2\nwaive: yes|no\ntitle: 短语\nreason: 不超过15字的理由",
  ].join("\n");
}

/** classify 工具提交的结果形状（schema 约束后的运行时再校验仍保留——防御不信任输入的同款纪律）。 */
interface ClassifyPayload {
  path: string;
  tier: string;
  waive: boolean;
  title?: string;
  followUp?: string;
  reason?: string;
}

const PATHS_LITERAL = ["feature", "bugfix", "research", "prd", "ops", "prototype", "chat"] as const;

/** 路由文本兑底解析（classify 工具未被捕荘6时消费）：模型输出五行/六行文本 → 正则逐行抽。不可解析抛错由上层兜底启发式。 */
function parseRouteText(text: string, request: string, hasLastRun: boolean): RouteResult {
  const path = /path:\s*(feature|bugfix|research|prd|ops|chat)/i.exec(text)?.[1]?.toLowerCase() as RouteResult["path"] | undefined;
  const tierRaw = /tier:\s*(t[012])/i.exec(text)?.[1]?.toLowerCase();
  const tier: Tier = tierRaw === "t0" || tierRaw === "t2" ? tierRaw : "t1"; // 不可解析→保守 t1
  const waive = /waive:\s*yes/i.test(text);
  const title = /title:\s*(.+)/i.exec(text)?.[1]?.trim().slice(0, 24) || polishTitle(request); // 模型丢行→本地修饰兑底
  const followUp = hasLastRun ? /followup:\s*yes/i.test(text) : undefined; // 无上轮上下文则不判承接；有上轮时恒带 true/false（旧语义：透传不丢）
  const reason = /reason:\s*(.+)/i.exec(text)?.[1]?.trim().slice(0, 30) ?? "";
  if (!path) throw new Error("路由输出不可解析");
  return { path, tier, waive, title, ...(followUp !== undefined ? { followUp } : {}), reason: reason || "模型判断", by: "model" };
}

export async function classifyWithModel(
  request: string,
  ctx?: { lastRun?: { runId: string; request: string } },
  opts?: { model?: string },
): Promise<RouteResult> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { resolveCliModelSafe } = await import("./agent/step-runner");
  const model = await resolveCliModelSafe(opts?.model);
  // 结构化输出（v0.4）：分类结果经 classify 工具提交——TypeBox schema 枚举约束 path/tier，
  // 非法值在参数校验层即被拒（此前靠正则白名单兑）；模型不调工具时仍回退文本解析（不新增故障面）。
  let captured: ClassifyPayload | undefined;
  const classifyTool = pi.defineTool({
    name: "classify",
    label: "路由分类",
    description: "提交用户请求的路由分类结果。判定完成后调用本工具一次（唯一结果出口）。",
    parameters: Type.Object({
      path: Type.Union(PATHS_LITERAL.map((p) => Type.Literal(p)), { description: "路由路径" }),
      tier: Type.Union([Type.Literal("t0"), Type.Literal("t1"), Type.Literal("t2")], { description: "风险分级（仅 feature 消费，其余照填 t1）" }),
      waive: Type.Boolean({ description: "需求已含验收标准/复现命令等完整证据无需澄清" }),
      title: Type.String({ description: "不超过12字的动宾短语标题，禁止照抄原话" }),
      followUp: Type.Optional(Type.Union([Type.Literal("yes"), Type.Literal("no")], { description: "仅当提供了上一轮需求时填写：yes=承接上一轮" })),
      reason: Type.String({ description: "不超过15字的理由" }),
    }),
    execute: async (_id, params) => {
      captured = params as ClassifyPayload;
      return { content: [{ type: "text", text: "已记录" }], details: undefined };
    },
  });
  const { session } = await pi.createAgentSession({
    sessionManager: pi.SessionManager.inMemory(),
    ...(model ? { model: model as never } : {}),
    tools: ["classify"], // 只启用分类工具：分类不查代码（工具文档会诱发「先 read 再判」的离群延迟，同旧 noTools:"all" 意图）
    customTools: [classifyTool],
    thinkingLevel: ROUTER_THINKING_LEVEL,
  });
  try {
    const hasLastRun = ctx?.lastRun !== undefined;
    await session.prompt(buildRouterPrompt(request, ctx?.lastRun?.request));
    const text = session.getLastAssistantText() ?? "";
    // 首选工具提交；模型未调工具（不支持工具调用/忘了）回退文本解析——同一份语义定义，两种承载
    if (captured && PATHS_LITERAL.includes(captured.path as never)) {
      const title = captured.title?.trim().slice(0, 24) || polishTitle(request);
      // followUp 旧语义保真：有上轮时恒带 true/false（falsy 等价但透传不丢，与 parseRouteText 同构）
      const followUp = hasLastRun ? captured.followUp === "yes" : undefined;
      return {
        path: captured.path as RouteResult["path"],
        tier: captured.tier === "t0" || captured.tier === "t2" ? captured.tier : "t1",
        waive: captured.waive === true,
        title,
        ...(followUp !== undefined ? { followUp } : {}),
        reason: captured.reason?.trim().slice(0, 30) || "模型判断",
        by: "model",
      };
    }
    return parseRouteText(text, request, hasLastRun);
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
  let routerError: string | undefined;
  try {
    const m = await classify(text, { lastRun: opts.lastRun }, { model: opts.routerModel }); // T38/F8：models.router 小快模型降路由延迟与成本
    // 混合判定（实测模型对 waive 不稳定：同一「复现步骤/验收」请求 5 种配置 2 否 3 是；启发式关键词稳定）：
    //  · waive：验收标准/复现命令等关键词是确定性证据，模型不得否决（OR）——deterministic 层
    //  · chore：依赖升级/bump 等机械改动同理降 t0——仅模型 t2（风险词就高）可拦——deterministic 层
    //  · tier：只升不降（maxTier）——启发式的 认证/加密/迁移 关键词做下限——deterministic 层
    //  · path：模型为主，soft 层不覆盖；分歧仅落 conflictWith 供 routing.jsonl 校准（不盲目改判）
    const d = deterministicSignals(text);
    const chore = d.chore;
    r = { ...m, waive: m.waive || d.waive, tier: chore && m.tier !== "t2" ? "t0" : maxTier(m.tier, d.tier) };
    const soft = softPath(text); // 分歧回流（校准闭环）：soft 层与模型分歧不改判，只留痕供 routing.jsonl 校准
    if (soft.path !== m.path) r.conflictWith = soft.path;
  } catch (e) {
    routerError = e instanceof Error ? e.message : String(e);
    r = heuristicRoute(text);
    if (opts.lastRun && isFollowUpShaped(text)) r = { ...r, followUp: true }; // 兜底：有上轮 + 指代词命中才承接
  }
  if (opts.allowCodePaths === false && r.path !== "research" && r.path !== "prd" && r.path !== "chat" && r.path !== "prototype") {
    return { path: "research", tier: "t1", waive: false, title: r.title, reason: "当前目录无 git，仅调研/PRD/原型路径可用（feature/bugfix 需隔离分支，ops 需 git 仓库）", by: "heuristic", text, ...(routerError ? { routerError } : {}) };
  }
  return { ...r, title: r.title || polishTitle(text), text, ...(routerError ? { routerError } : {}) }; // 分类器丢 title→本地修饰兑底（不信任空标题）
}
