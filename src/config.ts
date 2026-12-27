// 数据根独立与三级配置解析（契约 9：MUST NOT 读写 ~/.pi）
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { ModelRole, ThinkingLevel } from "./types";

export interface ResolvedConfig {
  agentDir: string;
  mrTarget: "github" | "gitee" | "gitlab" | "none";
  branchPrefix: string;
  worktreeDir: string;
  budget: number;
  /** 模型角色（契约 16 扩展·节点角色化）：clarifier/designer/planner/implementer/reviewer/verifier 按状态生效；
   *  router 供路由分类（T38/F8，小快模型降延迟与成本）。未配置的角色回落会话当前模型/全局默认。 */
  models: Partial<Record<ModelRole, string>>;
  /** T38/C4：worktree 新建后执行的依赖引导命令（如 "npm ci"）；缺省不执行 */
  worktreeSetup?: string;
  /** 步骤会话转录持久化（自审四遍）：缺省 true 沿用既有「供审计」承诺（每步一文件 ~/.genpi/sessions/，永不自动清理，需 genpi clean --sessions 回收）；
   *  false 则用内存会话——run.sessionIds 索引照常生成但无转录文件，审计靠台账（phase-history 已记证据/用量/问答），零磁盘增长 */
  persistStepSessions?: boolean;
  /** t0 微改动路径形态（契约 38）：isolated=隔离 worktree+分支+PR（缺省，现状不变）；in-place=当前分支直接改，
   *  不建 worktree/分支、GATE_MR 只做本地 diff 确认不推送——小改动零摩擦，代价是放弃隔离（opt-in） */
  t0Mode?: "isolated" | "in-place";
  /** 门禁策略（契约 32）：按门禁调严松——严格度本身是代码可配置策略，「机器强制」不变（自动批准同样由引擎代码执行，模型无权放行）。
   *  缺省全部 always（现状不变）。mr=never 为高风险配置：GATE_MR 自动批准=推送+建 PR+自动合并，零人工门。 */
  gates?: GatesConfig;
  /** 步骤会话工具集（契约 48）：full=全集（缺省，现状不变）；lean=文档态（CLARIFY/DESIGN/CRITIC/RESEARCH/PRD/PLAN）
   *  只挂 read/grep/find/ls/write/edit——砍掉系统提示里 bash 等大块工具文档（router 实测同款裁剪 12.5k→447 input 的思路） */
  stepTools?: "full" | "lean";
  /** IMPLEMENT 逐任务会话形态（契约 47）：per-task=每任务全新会话（缺省，上下文隔离）；shared=同 run 任务共享
   *  一个会话（不重新冷启动/重读代码——token 大杠杆；代价：任务间上下文互染可能）。T1/T2 与其他态不受影响 */
  taskSession?: "per-task" | "shared";
  /** 澄清模式（契约 46）：grill=拷问式（一轮一问+选项+决策树深挖，缺省）；batch=一次性列齐 ≤5 问（旧行为） */
  clarifyMode?: "grill" | "batch";
  /** 步骤结果协议（v0.4 结构化输出）：tool=submit_result 工具调用（schema 校验，yaml 解析器退役路径）；
   *  yaml=末尾 yaml 块文本解析（旧行为）；auto=提示工具+工具未捕荘6时回退 yaml 解析（缺省，可观测的灰度双轨）。
   *  无论何种协议，evidence 与真实 bash 执行的交叉校验不变（契约 4 是另一个不变量，不随协议迁移）。 */
  resultProtocol?: "tool" | "yaml" | "auto";
  /** 跨 run 记忆注入量（契约 40）：滚动背景注入条数（conversation.md 尾部），缺省 5；
   *  factsBudget：事实卡注入预算字符数（facts 按节裁剪——禁区/约定优先保完整，缺省 3000） */
  memory?: { recent?: number; factsBudget?: number };
  /** 推理档位（按角色）：思考过程的成本/质量旋钮——澄清/计划/验证类轻思考，评审/实现类深思考。
   *  缺省不配置 = 跟随 settings 全局档位（现状不变）。SDK 按模型能力 clamp。 */
  thinking?: Partial<Record<ModelRole, ThinkingLevel>>;
  /** 门禁打回上限（防无限打回循环烧 token）：同一门禁 request_changes 超限转 stopped（软上限，--resume 可重开）。
   *  缺省 3；写错（非 ≥1 整数）警告后用默认值（对齐「配置写错不再静默」）。 */
  gateChangeBudget: number;
  /** 配置来源问题（解析失败被忽略的文件）：TUI/CLI 必须显式告知——静默用默认值曾让用户的 budget/models 全部失效而不知情（2026-12-06 审查） */
  warnings: string[];
}

export type GatePolicy = "always" | "t2only" | "never";

/** 门禁策略配置（契约 32）：design 支持四档（t2only=仅 T2 高风险人工审；critic=引擎先跑设计评审 CRITIC，
 *  通过才自动批准、T2 仍人审）；prd/mr 只有人工/自动两档。
 *  未知键与非法值警告后忽略（对齐既有「配置写错不再静默」精神），不阻塞其余配置。 */
export interface GatesConfig {
  req?: "always" | "never";
  design?: "always" | "t2only" | "critic" | "never";
  prd?: "always" | "never";
  mr?: "always" | "never";
}

/** gates 归一化：非法/未知值警告并忽略，合法值收窄返回；空对象返回 undefined（不写入配置）。 */
function normalizeGates(raw: unknown, source: string, warnings: string[]): GatesConfig {
  const out: GatesConfig = {};
  if (raw === undefined) return out;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    warnings.push(`gates 配置应为对象，已忽略：${source}`);
    return out;
  }
  const o = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : undefined);
  const d = str(o.design);
  if (d !== undefined) {
    if (d === "always" || d === "t2only" || d === "critic" || d === "never") out.design = d;
    else warnings.push(`gates.design 值无效（${String(o.design)}）：可用 always / t2only / critic / never，已忽略`);
  }
  for (const k of ["req", "prd", "mr"] as const) {
    const v = str(o[k]);
    if (v === undefined) continue;
    if (v === "always" || v === "never") out[k] = v;
    else if (v === "t2only") warnings.push(`gates.${k} 不支持 t2only（风险分级仅 feature 路径生效）：可用 always / never，已忽略`);
    else warnings.push(`gates.${k} 值无效（${String(o[k])}）：可用 always / never，已忽略`);
  }
  for (const k of Object.keys(o)) {
    if (k !== "design" && k !== "req" && k !== "prd" && k !== "mr") warnings.push(`gates.${k} 不是可配置门禁（req/design/prd/mr），已忽略`);
  }
  return out;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** thinking 归一化（用户级 < 项目级，非法值警告丢弃——「配置写错不再静默」同款纪律）：返回展开对象或空。 */
function normalizeThinking(
  user: unknown, userSrc: string, warnings: string[], project: unknown, projectSrc: string,
): Partial<ResolvedConfig> {
  const pick = (raw: unknown, src: string): Partial<Record<ModelRole, ThinkingLevel>> | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      warnings.push(`thinking 配置应为对象（键=角色名），已忽略：${src}`);
      return undefined;
    }
    const out: Partial<Record<ModelRole, ThinkingLevel>> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const lv = typeof v === "string" ? v.trim().toLowerCase() : "";
      if (!(THINKING_LEVELS as string[]).includes(lv)) {
        warnings.push(`thinking.${k} 值无效（${String(v)}）：可用 ${THINKING_LEVELS.join("/")}，已忽略`);
        continue;
      }
      out[k as ModelRole] = lv as ThinkingLevel;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const u = pick(user, userSrc);
  const pj = pick(project, projectSrc);
  const merged = { ...u, ...pj };
  return Object.keys(merged).length > 0 ? { thinking: merged } : {};
}

/** 设定 pi 数据根为 <home>/.genpi（经官方 PI_CODING_AGENT_DIR），返回 agentDir。 */
export function applyDataRoot(home: string): string {
  const agentDir = join(home, ".genpi");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return agentDir;
}

/** 读 JSON 配置：不存在 → 空；解析失败/非对象 → 空 + 警告（不再静默吞掉）。 */
function readJson(path: string): { value: Record<string, unknown>; warning?: string } {
  if (!existsSync(path)) return { value: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { value: {}, warning: `配置文件不是 JSON 对象，已忽略：${path}` };
    }
    return { value: parsed as Record<string, unknown> };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return { value: {}, warning: `配置解析失败，已忽略该文件（其余配置与默认值照常生效）：${path} — ${reason}` };
  }
}

/** 默认 git 探测：`git rev-parse --show-toplevel`；非仓库/无 git/超时 → undefined。 */
function gitTopLevel(cwd: string): string | undefined {
  try {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
    const out = (r.stdout ?? "").trim();
    return r.status === 0 && !r.error && out ? out : undefined;
  } catch {
    return undefined;
  }
}

/** 同一目录判断：macOS /var → /private/var 之类符号链接会让 realpath 与 cwd 字串不等 */
function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** resolveProjectRoot 依赖注入面（测试用）。 */
export interface ResolveProjectRootDeps {
  gitTopLevel?: (cwd: string) => string | undefined;
}

/**
 * 项目根解析：在 git 工作树内取 `git rev-parse --show-toplevel`（worktree 内即 worktree 根），否则 cwd。
 * 根因（2026-12-06 审查）：此前 projectRoot=cwd，子目录启动时 .git 不在 cwd → hasGit=false，
 * feature/bugfix 被降级 research 且提示「当前目录无 git」，产物还落到子目录 .genpi/。
 * fromSubdir=true 时 TUI 应提示已解析到仓库根（pi 工具 cwd 随之为仓库根）。
 */
export function resolveProjectRoot(cwd: string, deps: ResolveProjectRootDeps = {}): { projectRoot: string; fromSubdir: boolean } {
  const top = (deps.gitTopLevel ?? gitTopLevel)(cwd);
  if (top && !sameDir(top, cwd)) return { projectRoot: top, fromSubdir: true };
  return { projectRoot: cwd, fromSubdir: false };
}

/** 优先级：内置默认 < ~/.genpi/settings.json < <项目根>/.genpi/config.json */
export function resolveConfig(projectRoot: string, agentDir: string): ResolvedConfig {
  const defaults: ResolvedConfig = {
    agentDir,
    mrTarget: "github",
    branchPrefix: "feature/",
    worktreeDir: ".worktrees/",
    budget: 3,
    gateChangeBudget: 3,
    models: {},
    warnings: [],
  };
  const user = readJson(join(agentDir, "settings.json"));
  const project = readJson(join(projectRoot, ".genpi", "config.json"));
  const warnings = [user.warning, project.warning].filter((w): w is string => w !== undefined);
  const merged = { ...defaults, ...user.value, ...project.value } as Partial<ResolvedConfig> & { models?: ResolvedConfig["models"] };
  let gateChangeBudget = defaults.gateChangeBudget;
  if (merged.gateChangeBudget !== undefined) {
    const v = merged.gateChangeBudget;
    if (typeof v === "number" && Number.isInteger(v) && v >= 1) gateChangeBudget = v;
    else warnings.push(`gateChangeBudget 应为 ≥1 的整数，已用默认值 ${defaults.gateChangeBudget}：${String(v)}`);
  }
  return {
    agentDir,
    mrTarget: merged.mrTarget ?? defaults.mrTarget,
    branchPrefix: merged.branchPrefix ?? defaults.branchPrefix,
    worktreeDir: merged.worktreeDir ?? defaults.worktreeDir,
    budget: typeof merged.budget === "number" ? merged.budget : defaults.budget,
    ...(() => {
      if (merged.stepTools === undefined) return {};
      if (merged.stepTools === "full" || merged.stepTools === "lean") return { stepTools: merged.stepTools };
      warnings.push(`stepTools 值无效（${String(merged.stepTools)}）：可用 full / lean，已用默认 full`);
      return { stepTools: "full" };
    })(),
    ...(() => {
      if (merged.taskSession === undefined) return {};
      if (merged.taskSession === "per-task" || merged.taskSession === "shared") return { taskSession: merged.taskSession };
      warnings.push(`taskSession 值无效（${String(merged.taskSession)}）：可用 per-task / shared，已用默认 per-task`);
      return { taskSession: "per-task" };
    })(),
    ...(() => {
      if (merged.clarifyMode === undefined) return {};
      if (merged.clarifyMode === "grill" || merged.clarifyMode === "batch") return { clarifyMode: merged.clarifyMode };
      warnings.push(`clarifyMode 值无效（${String(merged.clarifyMode)}）：可用 grill / batch，已用默认 grill`);
      return { clarifyMode: "grill" };
    })(),
    ...(() => {
      if (merged.resultProtocol === undefined) return {};
      if (merged.resultProtocol === "tool" || merged.resultProtocol === "yaml" || merged.resultProtocol === "auto") return { resultProtocol: merged.resultProtocol };
      warnings.push(`resultProtocol 值无效（${String(merged.resultProtocol)}）：可用 tool / yaml / auto，已用默认 auto`);
      return { resultProtocol: "auto" };
    })(),
    ...(merged.t0Mode !== undefined ? (() => {
      if (merged.t0Mode === "in-place" || merged.t0Mode === "isolated") return { t0Mode: merged.t0Mode };
      warnings.push(`t0Mode 值无效（${String(merged.t0Mode)}）：可用 isolated / in-place，已用默认 isolated`);
      return { t0Mode: "isolated" }; // 显式落默认值（统计/调试可见）
    })() : {}),
    gateChangeBudget,
    models: { ...(user.value.models as object), ...(project.value.models as object) } as ResolvedConfig["models"],
    ...normalizeThinking(user.value.thinking, join(agentDir, "settings.json"), warnings, project.value.thinking, join(projectRoot, ".genpi", "config.json")),
    ...(() => {
      const m = merged.memory;
      if (m === undefined) return {};
      if (typeof m !== "object" || m === null || Array.isArray(m)) {
        warnings.push("memory 配置应为对象（{ recent: n, factsBudget: n }），已忽略");
        return {};
      }
      const recent = typeof m.recent === "number" && Number.isInteger(m.recent) && m.recent >= 1 ? m.recent : undefined;
      if (m.recent !== undefined && recent === undefined) warnings.push(`memory.recent 应为 ≥1 的整数，已用默认 5：${String(m.recent)}`);
      // factsBudget：事实卡注入预算（字符）；非法值警告回默认 3000（对齐「配置写错不再静默」）
      const factsBudget = typeof m.factsBudget === "number" && Number.isInteger(m.factsBudget) && m.factsBudget >= 500 ? m.factsBudget : undefined;
      if (m.factsBudget !== undefined && factsBudget === undefined) warnings.push(`memory.factsBudget 应为 ≥500 的整数，已用默认 3000：${String(m.factsBudget)}`);
      const memory: { recent?: number; factsBudget?: number } = {};
      if (recent !== undefined) memory.recent = recent;
      if (factsBudget !== undefined) memory.factsBudget = factsBudget;
      return Object.keys(memory).length > 0 ? { memory } : {};
    })(),
    ...(typeof merged.worktreeSetup === "string" && merged.worktreeSetup.trim() ? { worktreeSetup: merged.worktreeSetup.trim() } : {}),
    ...(typeof merged.persistStepSessions === "boolean" ? { persistStepSessions: merged.persistStepSessions } : {}),
    ...(() => {
      // 契约 32：逐门禁键合并（用户级 settings.json < 项目级 config.json），同一文件内非法值已警告忽略
      const g = { ...normalizeGates(user.value.gates, join(agentDir, "settings.json"), warnings), ...normalizeGates(project.value.gates, join(projectRoot, ".genpi", "config.json"), warnings) };
      return Object.keys(g).length > 0 ? { gates: g } : {};
    })(),
    warnings,
  };
}

/** 凭证检测：agentDir/auth.json 存在且为非空 JSON 对象。 */
/** 常见 provider 环境变量凭证（pi 原生支持；无 auth.json 时同样可用）。 */
const ENV_CREDENTIAL_KEYS = [
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
  "XAI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY",
  "QWEN_API_KEY", "DASHSCOPE_API_KEY", "GLM_API_KEY", "ZHIPU_API_KEY", "CODEX_API_KEY",
];

export function hasCredentials(agentDir: string): boolean {
  const p = join(agentDir, "auth.json");
  if (existsSync(p)) {
    try {
      const raw = readFileSync(p, "utf8").trim();
      if (raw.length > 0) {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === "object" && parsed !== null) return true;
      }
    } catch {
      /* auth.json 损坏时继续检查环境变量 */
    }
  }
  return ENV_CREDENTIAL_KEYS.some((k) => (process.env[k] ?? "").trim().length > 0);
}
