// 数据根独立与三级配置解析（契约 9：MUST NOT 读写 ~/.pi）
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

export interface ResolvedConfig {
  agentDir: string;
  mrTarget: "github" | "gitee" | "gitlab" | "none";
  branchPrefix: string;
  worktreeDir: string;
  budget: number;
  /** 模型角色（契约 16）：implementer/reviewer 按状态生效；router 供路由分类（T38/F8，小快模型降延迟与成本） */
  models: Partial<Record<"implementer" | "reviewer" | "router", string>>;
  /** T38/C4：worktree 新建后执行的依赖引导命令（如 "npm ci"）；缺省不执行 */
  worktreeSetup?: string;
  /** 步骤会话转录持久化（自审四遍）：缺省 true 沿用既有「供审计」承诺（每步一文件 ~/.genpi/sessions/，永不自动清理，需 genpi clean --sessions 回收）；
   *  false 则用内存会话——run.sessionIds 索引照常生成但无转录文件，审计靠台账（phase-history 已记证据/用量/问答），零磁盘增长 */
  persistStepSessions?: boolean;
  /** 配置来源问题（解析失败被忽略的文件）：TUI/CLI 必须显式告知——静默用默认值曾让用户的 budget/models 全部失效而不知情（2026-12-06 审查） */
  warnings: string[];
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
    models: {},
    warnings: [],
  };
  const user = readJson(join(agentDir, "settings.json"));
  const project = readJson(join(projectRoot, ".genpi", "config.json"));
  const warnings = [user.warning, project.warning].filter((w): w is string => w !== undefined);
  const merged = { ...defaults, ...user.value, ...project.value } as Partial<ResolvedConfig> & { models?: ResolvedConfig["models"] };
  return {
    agentDir,
    mrTarget: merged.mrTarget ?? defaults.mrTarget,
    branchPrefix: merged.branchPrefix ?? defaults.branchPrefix,
    worktreeDir: merged.worktreeDir ?? defaults.worktreeDir,
    budget: typeof merged.budget === "number" ? merged.budget : defaults.budget,
    models: { ...(user.value.models as object), ...(project.value.models as object) } as ResolvedConfig["models"],
    ...(typeof merged.worktreeSetup === "string" && merged.worktreeSetup.trim() ? { worktreeSetup: merged.worktreeSetup.trim() } : {}),
    ...(typeof merged.persistStepSessions === "boolean" ? { persistStepSessions: merged.persistStepSessions } : {}),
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
