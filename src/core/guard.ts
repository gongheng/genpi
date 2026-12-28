// 变更钩子引擎（v0.4 §2.8）：全方案唯一机器强制点——触及 risk.md 风险面的变更，invariants.md 必须全绿才能收尾。
// 挂点：pi 原生 agent_end（扩展层）；修复回注走 sendMessage{triggerTurn}；连续 3 轮未过硬停（fail budget，§1）。
// 锚点外置（§2.5）：验证是「执行」不是「注意力」——不随上下文增长衰减，模型绕不开。
import { exec as cpExec } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execAsync = promisify(cpExec);

export interface ExecResult {
  exitCode: number;
  output: string;
}
export interface ExecOpts {
  timeoutMs?: number;
}
export type Exec = (cmd: string, cwd: string, opts?: ExecOpts) => Promise<ExecResult>;

export const defaultExec: Exec = async (cmd, cwd, opts) => {
  const win = process.platform === "win32";
  const finalCmd = win ? normalizeInvariantCmd(cmd, "win32") : cmd;
  try {
    const r = await execAsync(finalCmd, { cwd, maxBuffer: 4 * 1024 * 1024, timeout: opts?.timeoutMs });
    return { exitCode: 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; killed?: boolean };
    return {
      exitCode: typeof err.code === "number" ? err.code : err.killed ? 124 : 1,
      output: `${err.stdout ?? ""}${err.stderr ?? ""}`.trim() || (err.killed ? "(超时被终止)" : ""),
    };
  }
};

/** Windows 命令归一（纯函数）：POSIX 风格 `./gradlew` → `gradlew.bat`；其余原样——cmd 卡死/平台挂掉不再无声。 */
export function normalizeInvariantCmd(cmd: string, platform: string = process.platform): string {
  if (platform !== "win32") return cmd;
  return cmd
    .replace(/^\.\/gradlew(?=\s|$)/, "gradlew.bat")
    .replace(/^\.\/mvnw(?=\s|$)/, "mvnw.cmd")
    .replace(/^\.\//, "");
}

// ---------- glob（零依赖：** 跨目录、* 段内、? 单字符） ----------

function globSegment(seg: string): string {
  let out = "";
  for (const ch of seg) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

export function globToRegex(glob: string): RegExp {
  const parts = glob.split("/");
  let pattern = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "**") {
      pattern += i === parts.length - 1 ? ".*" : "(?:[^/]+/)*";
    } else {
      pattern += globSegment(part);
      if (i < parts.length - 1) pattern += "/";
    }
  }
  return new RegExp(`^${pattern}$`);
}

export function matchAnyPath(paths: string[], globs: string[]): string[] {
  const regs = globs.map(globToRegex);
  return paths.filter((p) => regs.some((re) => re.test(p)));
}

// ---------- 卡片解析 ----------

/** risk.md：非注释行 `- "glob"` 逐条提取（人工可自由增删，格式宽容）。 */
export function parseRiskGlobs(md: string): string[] {
  const out: string[] = [];
  for (const line of md.split("\n")) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const m = /^-\s+(.+)$/.exec(s);
    if (!m) continue;
    const g = m[1]!.trim().replace(/^["']|["']$/g, "");
    if (g) out.push(g);
  }
  return out;
}

export interface InvariantItem {
  id: string;
  desc: string;
  cmd: string;
  /** 超时秒数（缺省 600；挂死命令不再卡死收尾） */
  timeout?: number;
}

/** invariants.md：`- id:` 开条目，`desc:`/`cmd:` 续行；缺 cmd 的条目跳过。 */
export function parseInvariants(md: string): InvariantItem[] {
  const out: InvariantItem[] = [];
  let cur: { id: string; desc: string; timeout?: number } | null = null;
  for (const line of md.split("\n")) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const start = /^-\s+id:\s*(.+)$/.exec(s);
    if (start) {
      cur = { id: start[1]!.trim().replace(/^["']|["']$/g, ""), desc: "", timeout: undefined as number | undefined };
      continue;
    }
    if (!cur) continue;
    const d = /^desc:\s*(.+)$/.exec(s);
    if (d) {
      cur.desc = d[1]!.trim().replace(/^["']|["']$/g, "");
      continue;
    }
    const to = /^timeout:\s*(.+)$/.exec(s);
    if (to && cur) {
      cur.timeout = Number(to[1]!.trim());
      continue;
    }
    const c = /^cmd:\s*(.+)$/.exec(s);
    if (c) {
      const cmd = c[1]!.trim().replace(/^["']|["']$/g, "");
      if (cmd) out.push({ id: cur.id || `INV-${out.length + 1}`, desc: cur.desc, cmd, timeout: cur.timeout });
      cur = null;
    }
  }
  return out;
}

// ---------- 变更路径 ----------

/** git status --porcelain：含未跟踪（新文件）与重命名；非 git 仓 exit≠0 → null（弱模式兜底）。 */
export async function gitChangedPaths(cwd: string, exec: Exec = defaultExec): Promise<string[] | null> {
  const r = await exec("git status --porcelain", cwd);
  if (r.exitCode !== 0) return null;
  const out: string[] = [];
  for (const line of r.output.split("\n")) {
    if (!line.trim()) continue;
    let path = line.slice(3);
    if (path.includes(" -> ")) path = path.split(" -> ").pop()!;
    path = path.replace(/^"/, "").replace(/"$/, "").trim();
    if (path) out.push(path);
  }
  return out;
}

/** 回合级变更（真模型冒烟修正）：agent_start 记 HEAD 基线，agent_end 取
 * 「已提交 diff(baseSha..HEAD) ∪ 未提交 status」的并集——模型收尾 commit 后 status 干净，
 * 仅看 status 会使 guard 对已提交的变更失明（冒烟 20261228 实测）。非 git 仓返回 null（弱模式兜底）。 */
export async function gitTurnChangedPaths(cwd: string, baseSha: string | null, exec: Exec = defaultExec): Promise<string[] | null> {
  const status = await gitChangedPaths(cwd, exec);
  if (status === null) return null;
  const out = new Set(status);
  if (baseSha) {
    const d = await exec(`git diff --name-only ${baseSha}..HEAD`, cwd);
    if (d.exitCode === 0) {
      for (const line of d.output.split("\n")) {
        const p = line.trim();
        if (p) out.add(p);
      }
    }
  } else {
    // 回合开始时仓库无提交：本轮所有被跟踪文件都是新建的
    const l = await exec("git ls-files", cwd);
    if (l.exitCode === 0) {
      for (const line of l.output.split("\n")) {
        const p = line.trim();
        if (p) out.add(p);
      }
    }
  }
  return [...out];
}

export interface InvariantRun {
  id: string;
  cmd: string;
  exitCode: number;
  outputTail: string;
}

export const INVARIANT_DEFAULT_TIMEOUT_S = 600;

export async function runInvariants(items: InvariantItem[], cwd: string, exec: Exec = defaultExec): Promise<InvariantRun[]> {
  const results: InvariantRun[] = [];
  for (const it of items) {
    const timeoutMs = (it.timeout ?? INVARIANT_DEFAULT_TIMEOUT_S) * 1000;
    const r = await exec(it.cmd, cwd, { timeoutMs });
    results.push({
      id: it.id,
      cmd: it.cmd,
      exitCode: r.exitCode,
      outputTail: extractFailureTail(r.output),
    });
  }
  return results;
}

/** 失败输出智能提取（纯函数）：短输出原样；长输出优先取首个失败标记（FAIL/Error/✗/AssertionError/error TS）到末尾
 *  ——大测试失败时模型拿到的是错误段而不是被截掉错误的前 600 字符。 */
export function extractFailureTail(output: string, max = 600): string {
  const text = output.trim();
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const mark = lines.findIndex((l) => /(FAIL|AssertionError|✗|✕|Error:|error TS|Error TS)/.test(l));
  const from = mark >= 0 ? mark : Math.max(0, lines.length - 12);
  return lines
    .slice(from)
    .join("\n")
    .slice(-max)
    .trim();
}

export function buildRepairContent(hit: string[], results: InvariantRun[], rounds: number, maxRounds: number): string {
  const failed = results.filter((r) => r.exitCode !== 0);
  return [
    `[genpi guard] 风险面变更（${hit.slice(0, 5).join("、")}${hit.length > 5 ? ` 等 ${hit.length} 个文件` : ""}）触发不变量验证：${failed.length}/${results.length} 未通过。请修复后才能收尾（修复轮 ${rounds}/${maxRounds}）。`,
    "",
    ...failed.flatMap((f) => [`### ${f.id}（exit ${f.exitCode}）`, "```", f.outputTail || "(无输出)", "```", ""]),
  ].join("\n");
}

// ---------- 会话态 ----------

export interface GuardStaticDeps {
  cwd: string;
  exec?: Exec;
  readCard: (name: "risk.md" | "invariants.md") => string | null;
  log: (record: Record<string, unknown>) => void;
  maxRepairRounds?: number;
}

export interface GuardUiHooks {
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  sendRepair: (content: string) => void;
}

export type GuardOutcome = "pass" | "repair" | "halt" | "idle";

/** 每次 agent 回合结束评估一次；修复轮计数在「通过」或「未触发」时清零。 */
export class GuardSession {
  repairRounds = 0;
  halted = false;
  private readonly deps: GuardStaticDeps;
  private readonly maxRounds: number;

  constructor(deps: GuardStaticDeps) {
    this.deps = deps;
    this.maxRounds = deps.maxRepairRounds ?? 3;
  }

  reset(): void {
    this.halted = false;
    this.repairRounds = 0;
  }

  statusText(): string {
    return this.halted
      ? `⛔ guard：硬停（连续 ${this.repairRounds} 轮未过；/genpi-guard reset 恢复）`
      : `guard：监听中（修复轮 ${this.repairRounds}/${this.maxRounds}）`;
  }

  async evaluate(changedPaths: string[], ui: GuardUiHooks): Promise<{ outcome: GuardOutcome; hit: string[] }> {
    if (this.halted) return { outcome: "halt", hit: [] };
    const riskMd = this.deps.readCard("risk.md");
    const invMd = this.deps.readCard("invariants.md");
    const globs = riskMd ? parseRiskGlobs(riskMd) : [];
    const items = invMd ? parseInvariants(invMd) : [];
    if (globs.length === 0 || items.length === 0) return { outcome: "idle", hit: [] }; // 未配置卡 → 钩子不设防（init 生成）
    // 引擎自写路径不触发（防自咬：guard-log/tasks/记忆晋升命中 "**" 类宽风险面——冒烟 20261228 实测）
    // 路径段级匹配：只过滤真正的引擎目录段（.includes 子串会误伤 apps/my.genpi/x.ts 这类用户路径）
    const ownFree = changedPaths.filter((p) => !p.split(/[\\/]/).includes(".genpi"));
    const hit = matchAnyPath(ownFree, globs);
    if (hit.length === 0) {
      this.repairRounds = 0;
      return { outcome: "idle", hit: [] };
    }
    const results = await runInvariants(items, this.deps.cwd, this.deps.exec);
    this.deps.log({ ts: new Date().toISOString(), hit, results });
    const failed = results.filter((r) => r.exitCode !== 0);
    if (failed.length === 0) {
      ui.notify(`✅ 不变量 ${results.length} 条全部通过（风险面 ${hit.length} 个文件）`, "info");
      this.repairRounds = 0;
      return { outcome: "pass", hit };
    }
    this.repairRounds += 1;
    if (this.repairRounds >= this.maxRounds) {
      this.halted = true;
      this.deps.log({ ts: new Date().toISOString(), halted: true, rounds: this.repairRounds });
      ui.notify(`⛔ 不变量连续 ${this.repairRounds} 轮未过，已硬停收尾——/genpi-guard reset 恢复`, "error");
      return { outcome: "halt", hit };
    }
    ui.notify(`⚠ 不变量 ${failed.length}/${results.length} 未过，修复轮 ${this.repairRounds}/${this.maxRounds}`, "warning");
    ui.sendRepair(buildRepairContent(hit, results, this.repairRounds, this.maxRounds));
    return { outcome: "repair", hit };
  }
}

/** 钩子留痕（§2.8 证据链）：.genpi/guard-log.jsonl——stats 新口径（触发率/首过率/修复轮）数据源。 */
export function appendJsonl(genpiDir: string, file: string, record: Record<string, unknown>): void {
  try {
    mkdirSync(genpiDir, { recursive: true });
    appendFileSync(join(genpiDir, file), JSON.stringify(record) + "\n");
  } catch {
    /* 日志失败不阻塞主流程 */
  }
}

export function appendGuardLog(genpiDir: string, record: Record<string, unknown>): void {
  appendJsonl(genpiDir, "guard-log.jsonl", record);
}

export function guardLogPath(genpiDir: string): string {
  return join(genpiDir, "guard-log.jsonl");
}
