// genpi 入口（v0.4）：数据根独立 → 配置 → TUI（pi 直连，无路由无门禁）；install/uninstall/list/update/migrate/init/facts/stats/runs/clean/acp/--selftest
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { applyDataRoot, hasCredentials, resolveConfig, resolveProjectRoot } from "../src/config";
import { VERSION, runTui } from "../src/tui/app";
import { createExtManager, describeMigration, migrateInheritedPiConfig, resolveUninstallSource, sourceName } from "../src/ext-manager";
import { createFsLedger, isResumable } from "../src/engine/ledger";
import type { RunRecord } from "../src/types";
import { createShellExec, executeCleanup, planCleanup } from "../src/engine/worktree";
import { encodeCwd, executeSessionCleanup, planSessionCleanup, pruneEmptySessionDirs } from "../src/engine/sessions";
import type { PhaseHistoryEntry } from "../src/engine/ledger";
import {computeGuardStats, computeRoutingStats, computeStats, computeUsageStats, formatGuardStats, formatRoutingStats, formatStats, formatUsageStats} from "../src/stats";
import { initFacts } from "../src/engine/facts";
import { initCards } from "../src/engine/cards";
import { createGenpiCoreExtension } from "./core/extension";
import { migrateAllThreads } from "../src/engine/threads";

/** CLI 帮助（用户第一触点）：与 README「使用」节保持同步——新能力必须进这里，否则用户只能靠读源码发现 */
const HELP_TEXT = `genpi ${VERSION} — 机器强制的开发循环 TUI（内嵌 pi）

用法：
  genpi                       在项目目录打开 TUI，直接描述需求
  genpi --resume <runId>      从台账恢复中断的循环
  genpi runs [--active]       列出台账 run（可续跑在前；--active 只列可续跑）——runId 由此获取
  genpi stats [--json]        台账聚合：首验通过率/DEBUG 介入/门禁驳回/budget 烧毁/时长/用量/路由校准（分歧·判源·延迟）——纪律价值的实测数字
  genpi facts                 项目事实卡查看（.genpi/facts.md——已验证命令自动记录 + 手工区；每 step 自动注入）
  genpi init [--yes] [--force]
  genpi migrate               → 存量 conclusion.md 迁移为需求线记忆（current.md + history/，幂等）
  genpi audit [--scope <glob>] [--prompt-only] [--apply]
                              业务闭环审计：只读走查核心业务找「不闭环」缺陷，结论落 .genpi/audits/（需模型凭证）；
                              --apply 把审计建议合并进 invariants.md（按 id 去重，离线）
  genpi tasks [--all]         轻台账列示：模型登记的交付任务（latest-status 视图；--all 展开全部记录）
                              事实卡初始化：扫描仓库生成草稿（包管理器/构建测试命令/CI 自动识别），约定/禁区留人工；
                              --yes 免审直写合并；--force 重建已填节（引擎独占节永不碰）；幂等：输入未变即跳过
  genpi --selftest            自检：数据根/配置/方法论资源/SDK/核心扩展装载
  genpi acp                    ACP v1 agent（stdio NDJSON）——供 Zed 等 ACP 客户端的 Agent Panel 接入（pi 直连透传）
  genpi --version | --help

清理（干跑列示，--force 执行；台账 .genpi/runs 永久保留）：
  genpi clean [--force | -f]            终态 run 的 worktree/分支（未推送分支自动保留防丢）
  genpi clean --sessions [--orphans] [--force]
                                        会话转录：仅 done/rejected run 索引的文件 + 孤儿目录；
                                        --orphans 才列示白名单外未知来源目录（逐条核对）

扩展（与 pi 一致，仅对 genpi 生效，装于 ~/.genpi）：
  genpi install <source> | uninstall <名称>（别名 remove）| list | update [名称]

TUI 内（pi 直连，无路由无门禁）：
  直接对话                    → 问句直答、交付意图直接执行（模型自行判断；歧义时它会问你）
  /genpi-guard [reset]        → 变更钩子状态/恢复（改风险面文件后自动跑不变量，连续 3 轮未过硬停）
  /genpi-thread [new|switch]  → 需求线管理（记忆跨回合注入 current.md）
  /model /theme /new /resume  → pi 原生命令透传
配置：<项目>/.genpi/config.json
  mrTarget · branchPrefix · worktreeDir · budget · worktreeSetup（如 "npm ci"）
  models.{clarifier,designer,planner,implementer,reviewer,verifier,router}（"prov/model-id"，按节点角色配模型）
  persistStepSessions: false  → 步骤会话不落盘（索引照常，审计靠台账，零磁盘增长）
  thinking.{<角色>}（off|minimal|low|medium|high|xhigh|max，按角色推理档位，缺省跟随全局）
  t0Mode（isolated|in-place）：微改动轻路径——in-place 当前分支直接改、GATE_MR 只本地确认不推送（opt-in）
  memory.recent（≥1 整数）：跨 run 滚动背景注入条数（缺省 5）；贴堆栈自动直达 bugfix 修复
  clarifyMode（grill|batch）：澄清模式——grill=一轮一问+选项+决策树深挖（缺省）；batch=一次性列齐 ≤5 问
  taskSession（per-task|shared）：IMPLEMENT 逐任务会话形态——shared 同 run 共享会话省冷启动（opt-in）
  stepTools（full|lean）：文档态只挂读写+检索工具集，砍工具文档大头（opt-in）
  gates（契约 32/41，门禁策略）：req: always|never（需求确认门，缺省 always）·
    design: always|t2only|critic|never · prd/mr: always|never
    例：{"gates":{"design":"critic"}} —— 设计评审 agent（CRITIC）通过即自动批准，阻断项自动打回，T2 仍人审；
    t2only=仅 T2 高风险人工审设计；mr=never=自动推送+合并（高风险，慎用）

产物：<项目>/.genpi/{config.json, runs/<runId>/, routing.jsonl, conversation.md}
文档：README.md · docs/onboarding.md`;

/** TUI 路径参数校验（纯函数，测试面 test/cli-args.test.ts）：v0.4 不接受任何 TUI 参数（--resume/--demo-run 已随 run 模型拆除；
 *  会话续跑用 pi 原生 /resume）。未知参数一律报错，不静默忽略。 */
export function parseTuiArgs(argv: string[]): { ok: true } | { ok: false; error: string } {
  const rest = [...argv];
  if (rest.length > 0) {
    return { ok: false, error: `未知参数：${rest.join(" ")}\n  用法：genpi（会话续跑用 pi 原生 /resume）；全部能力见 genpi --help` };
  }
  return { ok: true };
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--version")) {
    console.log("genpi " + VERSION);
    return 0;
  }
  // 自审九遍（用户视角）：此前无 --help——新用户第一次敲 genpi --help 得到的是「需要 TTY」错误。
  // 帮助是用户的第一触点，必须列出全部能力（含今日新增：clean --sessions / 0 直答 / 只读 chat / persistStepSessions）。
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    console.log(HELP_TEXT);
    return 0;
  }
  if (argv.includes("--selftest")) {
    return selftest();
  }
  // ACP 子命令（契约 29）：stdio NDJSON 承载 ACP v1，由 Zed agent_servers 等客户端拉起；SDK 仅在此分支动态加载
  if (argv[0] === "acp") {
    // ACP 子命令（v0.4 · D6 透传）：stdio NDJSON 承载 ACP v1，由 Zed agent_servers 等客户端拉起
    const rest = argv.slice(1);
    if (rest.length > 0) {
      console.error(`未知参数：${rest.join(" ")}\n  用法：genpi acp（由 ACP 客户端如 Zed 经 stdio 拉起）`);
      return 2;
    }
    const { runAcpMode } = await import("./acp/acp.js");
    return runAcpMode({ home: homedir() });
  }
  // 项目根按 git toplevel 解析：子目录启动不再误判「无 git」、产物不落子目录（2026-12-06 审查）
  const cwd = process.cwd();
  const { projectRoot, fromSubdir } = resolveProjectRoot(cwd);
  const agentDir = applyDataRoot(homedir());
  // 扩展管理子命令：不依赖模型凭证（安装只需 npm/git 网络）
  // 扩展管理顶层命令（对齐 pi 习惯：pi install …→ genpi install …）；genpi ext … 保留为兼容别名
  const EXT_COMMANDS = new Set(["install", "uninstall", "remove", "update", "list"]);
  const extArgs = argv[0] === "ext" ? argv.slice(1) : EXT_COMMANDS.has(argv[0] ?? "") ? argv : null;
  if (extArgs) {
    const migrated = migrateInheritedPiConfig(agentDir);
    if (migrated) console.log(describeMigration(migrated));
    return extCli(extArgs, { projectRoot, agentDir });
  }
  if (argv[0] === "runs") {
    // 台账只读列示：runId 由此获取（--resume / clean 的入口）；不依赖 git 与模型凭证
    const args = parseRunsArgs(argv.slice(1));
    if (!args.ok) {
      console.error(args.error);
      return 2;
    }
    return runsCli(args.activeOnly, projectRoot);
  }
  if (argv[0] === "audit") {
    const args = parseAuditArgs(argv.slice(1));
    if (!args.ok) {
      console.error(args.error);
      return 2;
    }
    if (args.apply) {
      // audit → invariants 闭环（§B1）：离线合并审计建议（幂等，按 id 去重）
      const { mergeAuditSuggestions } = await import("./commands/audit.js");
      const r = mergeAuditSuggestions(join(projectRoot, ".genpi"));
      if (r.added.length === 0 && r.skipped.length === 0) console.log("没有可应用的审计建议（.genpi/audits/latest-suggest.md 不存在或为空）。");
      else {
        if (r.added.length > 0) console.log(`✔ 已应用 ${r.added.length} 条：${r.added.join("、")}（guard 从此防回归）`);
        for (const s of r.skipped) console.log(`⊘ 跳过 ${s}（invariants.md 已有同 id）`);
      }
      return 0;
    }
    const { runAudit } = await import("./commands/audit.js");
    return runAudit({ projectRoot, scope: args.scope, promptOnly: args.promptOnly, home: homedir() });
  }
  if (argv[0] === "tasks") {
    // 轻台账只读列示（§A6）：latest-status 视图；--all 展开全部记录
    const { currentTasks, listTasks } = await import("./core/tasks.js");
    const all = argv.slice(1).some((a) => a === "--all");
    const rows = all ? listTasks(join(projectRoot, ".genpi")) : currentTasks(join(projectRoot, ".genpi"));
    if (rows.length === 0) {
      console.log("还没有登记任务（模型接到交付意图时会用 genpi_task 登记）。");
      return 0;
    }
    const icon = (s: string) => (s === "open" ? "○" : s === "done" ? "✓" : "✕");
    for (const r of rows) {
      console.log(`${icon(r.status)} ${r.title}（${r.status}${r.commits?.length ? ` · ${r.commits.join(" ")}` : ""}）`);
      if (r.note) console.log(`    ${r.note}`);
    }
    return 0;
  }
  if (argv[0] === "migrate") {
    // v0.4 §4：存量 conclusion.md → current.md/history 迁移（幂等；TUI 启动也会自动触发）
    const results = migrateAllThreads(projectRoot);
    const created = results.filter((r) => r.created);
    if (created.length === 0) {
      console.log("没有需要迁移的需求线（全部已是 current.md 结构）。");
    } else {
      for (const r of created) {
        console.log(`✔ ${r.threadId}：current.md 已生成${r.archivedTo ? `，原文归档 ${r.archivedTo}` : ""}`);
      }
    }
    return 0;
  }
  if (argv[0] === "init") {
    // 上下文初始化（契约 37 扩展）：扫描仓库生成事实卡草稿，人审后应用——约定/禁区是人的业务判断，引擎只填确定性的节
    const args = parseInitArgs(argv.slice(1));
    if (!args.ok) {
      console.error(args.error);
      return 2;
    }
    const r = initFacts(projectRoot, { yes: args.yes, force: args.force });
    console.log(r.report.join("\n"));
    // v0.4 §2.8：三卡之二——risk.md（风险面）+ invariants.md（不变量），与事实卡同一条 init 流程
    const cards = initCards(projectRoot, { yes: args.yes, force: args.force });
    console.log(cards.report.join("\n"));
    return r.exitCode;
  }
  if (argv[0] === "facts") {
    // 契约 37：项目事实卡查看（只读）——VERIFY 通过的验收命令自动记录，手工区随便写
    const draftPath = join(process.cwd(), ".genpi", "facts.draft.md");
    if (existsSync(draftPath)) console.log("（存在待确认草稿 .genpi/facts.draft.md——人工审查后跑 genpi init --yes 应用）\n");
    const factsPath = join(process.cwd(), ".genpi", "facts.md");
    if (!existsSync(factsPath)) {
      console.log("（还没有 .genpi/facts.md——跑 genpi init 生成草稿；首个 feature run 的 VERIFY 通过后也会自动记录验收命令，每个 step 会自动注入）");
      return 0;
    }
    console.log(readFileSync(factsPath, "utf8"));
    return 0;
  }
  if (argv[0] === "stats") {
    // 契约 34：台账只读聚合（首验通过率/门禁驳回/预算烧毁…）——不依赖 git 与模型凭证
    const args = parseStatsArgs(argv.slice(1));
    if (!args.ok) {
      console.error(args.error);
      return 2;
    }
    return statsCli(args.json, projectRoot);
  }
  if (argv[0] === "clean") {
    // T38/C5：worktree/分支清理（干跑列示，--force 执行）；台账 .genpi/runs 永久保留（审计）；不依赖模型凭证
    return cleanCli(argv.slice(1), projectRoot, agentDir);
  }
  // 用法错误优先于环境错误：未知参数 / --resume 缺 id 先报（exit 2），再谈凭证
  const tuiArgs = parseTuiArgs(argv);
  if (!tuiArgs.ok) {
    console.error(tuiArgs.error);
    return 2;
  }
  if (!hasCredentials(agentDir)) {
    console.log("genpi 首次使用：数据根在 " + agentDir);
    console.log("请先配置模型凭证（把 pi 的 auth.json/settings.json 放入上述目录，或运行 pi 并复制其 ~/.pi/agent 配置）。")
    console.log("详见 README「首次配置」。");
    return 1;
  }
  // 一次性清理：genpi 初始零扩展，不继承复制来的 pi packages/extensions（契约 17 v1.2）
  const migrated = migrateInheritedPiConfig(agentDir);
  if (migrated) console.log(describeMigration(migrated));
  const hasGit = existsSync(join(projectRoot, ".git"));
  void hasGit; // v0.4：无 git 也可全功能（guard 弱模式兜底）
  return runTui({ projectRoot, cwd: fromSubdir ? cwd : undefined, home: homedir() });
}

// ---------- genpi install/uninstall/list/update：安装/卸载/列表/更新（复用 pi PackageManager，装于 ~/.genpi） ----------

async function extCli(argv: string[], ctx: { projectRoot: string; agentDir: string }): Promise<number> {
  const [cmd, ...rest] = argv;
  const usage = [
    "用法（与 pi 一致）：",
    "  genpi install <source>       安装扩展（npm:包名 / git URL / 本地路径）",
    "  genpi uninstall <名称>       卸载扩展（别名 remove；可用名称或原始 source）",
    "  genpi list                   列出已安装扩展",
    "  genpi update [名称]          更新扩展（缺省全部）",
  ].join("\n");
  if (!cmd) {
    console.log(usage);
    return 0;
  }
  const pi = await import("@earendil-works/pi-coding-agent");
  const settingsManager = pi.SettingsManager.create(ctx.projectRoot, ctx.agentDir);
  const pm = new pi.DefaultPackageManager({ cwd: ctx.projectRoot, agentDir: ctx.agentDir, settingsManager });
  const mgr = createExtManager(pm);
  try {
    if (cmd === "install") {
      if (!rest[0]) {
        console.log("用法：genpi install <source>（npm:包名 / git URL / 本地路径）");
        return 1;
      }
      await mgr.install(rest[0]);
      console.log(`✔ 已安装 ${rest[0]}（仅对 genpi 生效，装于 ${ctx.agentDir}）`);
      return 0;
    }
    if (cmd === "uninstall" || cmd === "remove") {
      if (!rest[0]) {
        console.log("用法：genpi uninstall <名称>（可用名称或原始 source；别名 remove）");
        return 1;
      }
      const ok = await mgr.uninstall(rest[0]);
      if (!ok) {
        console.log(`未找到扩展「${rest[0]}」，用 genpi list 查看已安装。`);
        return 1;
      }
      console.log(`✔ 已卸载 ${rest[0]}`);
      return 0;
    }
    if (cmd === "list") {
      const list = mgr.list();
      if (list.length === 0) {
        console.log("尚未安装任何扩展（genpi 初始零扩展，不继承 pi 的）。用 genpi install <source> 安装。");
        return 0;
      }
      for (const e of list) console.log(`${""}- ${e.source}${e.installedPath ? `  →  ${e.installedPath}` : ""}`);
      return 0;
    }
    if (cmd === "update") {
      const source = rest[0] ? resolveUninstallSource(mgr.list(), rest[0]) ?? sourceName(rest[0]) : undefined;
      await pm.update(source);
      console.log(source ? `✔ 已更新 ${source}` : "✔ 已更新全部扩展");
      return 0;
    }
    console.log(`未知子命令：${cmd}\n\n${usage}`);
    return 1;
  } catch (e) {
    console.error(`✗ ${String(e)}`);
    return 1;
  }
}

// ---------- genpi runs：台账只读列示（runId 由此获取；2026-12-06 审查 P3） ----------

/** runs 参数校验（纯函数，测试面 test/runs.test.ts）：只认 --active。 */
export function parseRunsArgs(argv: string[]): { ok: true; activeOnly: boolean } | { ok: false; error: string } {
  const rest = argv.filter((a) => a !== "--active");
  if (rest.length > 0) return { ok: false, error: `未知参数：${rest.join(" ")}\n  用法：genpi runs [--active]` };
  return { ok: true, activeOnly: argv.includes("--active") };
}

function fmtLocalTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 台账列示（纯函数）：可续跑在前（--resume 入口），终态在后（clean 入口）；各组按创建时间新的在前（自行排序，不依赖调用方顺序）。 */
export function formatRunList(runs: RunRecord[], opts: { activeOnly?: boolean } = {}): string {
  const fmt = (r: RunRecord) => `  ${r.id}  [${r.status} · ${r.currentState}]  ${r.path}  ${fmtLocalTs(r.createdTs)}`;
  const newest = (a: RunRecord, b: RunRecord) => b.createdTs.localeCompare(a.createdTs); // ISO-8601 字典序即时序
  const resumable = runs.filter((r) => isResumable(r.status)).sort(newest);
  const terminal = runs.filter((r) => !isResumable(r.status)).sort(newest);
  const out: string[] = [];
  if (resumable.length > 0) out.push(`可续跑 ${resumable.length} 个（genpi --resume <runId>，或在 TUI 回「继续」）：`, ...resumable.map(fmt));
  if (!opts.activeOnly && terminal.length > 0) out.push(`${out.length ? "\n" : ""}终态 ${terminal.length} 个（worktree/分支可用 genpi clean 回收，台账永久保留）：`, ...terminal.map(fmt));
  if (out.length === 0) out.push(opts.activeOnly ? "没有可续跑的 run。" : "台账为空（.genpi/runs/ 不存在或没有 run）。");
  return out.join("\n");
}

async function runsCli(activeOnly: boolean, projectRoot: string): Promise<number> {
  const runs = await createFsLedger().listRuns(projectRoot);
  console.log(formatRunList(runs, { activeOnly }));
  return 0;
}

// ---------- genpi stats：台账只读聚合（契约 34；首验通过率/门禁驳回/预算烧毁——「纪律有值」的实测数字） ----------

/** stats 参数校验（纯函数，测试面）：只认 --json。 */
export function parseAuditArgs(argv: string[]): { ok: true; scope?: string; promptOnly: boolean; apply: boolean } | { ok: false; error: string } {
  let scope: string | undefined;
  let promptOnly = false;
  let apply = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--scope") {
      const v = argv[++i];
      if (!v) return { ok: false, error: "--scope 需要 <glob>\n  用法：genpi audit [--scope <glob>] [--prompt-only] [--apply]" };
      scope = v;
    } else if (a === "--prompt-only") {
      promptOnly = true;
    } else if (a === "--apply") {
      apply = true;
    } else {
      rest.push(a);
    }
  }
  if (rest.length > 0) {
    return { ok: false, error: `未知参数：${rest.join(" ")}\n  用法：genpi audit [--scope <glob>] [--prompt-only] [--apply]` };
  }
  return { ok: true, scope, promptOnly, apply };
}

export function parseStatsArgs(argv: string[]): { ok: true; json: boolean } | { ok: false; error: string } {
  const rest = argv.filter((a) => a !== "--json");
  if (rest.length > 0) return { ok: false, error: `未知参数：${rest.join(" ")}\n  用法：genpi stats [--json]` };
  return { ok: true, json: argv.includes("--json") };
}

/** init 参数校验（纯函数，测试面）：只认 --yes / --force。 */
export function parseInitArgs(argv: string[]): { ok: true; yes: boolean; force: boolean } | { ok: false; error: string } {
  const rest = argv.filter((a) => a !== "--yes" && a !== "--force");
  if (rest.length > 0) return { ok: false, error: `未知参数：${rest.join(" ")}\n  用法：genpi init [--yes] [--force]` };
  return { ok: true, yes: argv.includes("--yes"), force: argv.includes("--force") };
}

async function statsCli(json: boolean, projectRoot: string): Promise<number> {
  const ledger = createFsLedger();
  const runs = await ledger.listRuns(projectRoot);
  const histories: Record<string, PhaseHistoryEntry[]> = {};
  for (const r of runs) {
    try {
      const dir = await ledger.runDir(projectRoot, r.id);
      const raw = await readFile(join(dir, "phase-history.jsonl"), "utf8");
      histories[r.id] = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as PhaseHistoryEntry);
    } catch {
      histories[r.id] = []; // 历史缺失/损坏：该 run 按空统计，不影响整体
    }
  }
  const report = computeStats(runs, histories);
  // 路由校准报表（校准闭环消费端）：routing.jsonl 只读聚合——文件缺失/损坏按空统计，不影响 run 台账输出
  let routing = null as ReturnType<typeof computeRoutingStats> | null;
  try {
    const raw = await readFile(join(projectRoot, ".genpi", "routing.jsonl"), "utf8");
    const entries = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Parameters<typeof computeRoutingStats>[0][number]);
    routing = computeRoutingStats(entries);
  } catch {
    /* 无 routing.jsonl / 读盘失败：路由报表缺省输出空态 */
  }
  // v0.4 guard 钩子统计（新口径）：guard-log.jsonl 缺失/损坏按空态
  let guard = null as ReturnType<typeof computeGuardStats> | null;
  try {
    const raw = await readFile(join(projectRoot, ".genpi", "guard-log.jsonl"), "utf8");
    guard = computeGuardStats(raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Parameters<typeof computeGuardStats>[0][number]));
  } catch {
    guard = computeGuardStats([]);
  }
  const routingEmpty = routing ?? computeRoutingStats([]);
  // v0.5 用量统计（§B4）：usage.jsonl 缺失按空态
  let usage = null as ReturnType<typeof computeUsageStats> | null;
  try {
    const raw = await readFile(join(projectRoot, ".genpi", "usage.jsonl"), "utf8");
    usage = computeUsageStats(raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Parameters<typeof computeUsageStats>[0][number]));
  } catch {
    usage = computeUsageStats([]);
  }
  const routingLabel = routing && routing.total > 0 ? `【legacy·v0.3 路由已拆除】${formatRoutingStats(routing)}` : "";
  console.log(json ? JSON.stringify({ ...report, routing, guard, usage }, null, 2) : `${formatStats(report)}\n${formatUsageStats(usage)}${routingLabel ? `\n${routingLabel}` : ""}\n${formatGuardStats(guard)}`);
  return 0;
}

// ---------- genpi clean：worktree/分支清理（T38/C5；干跑列示，--force 执行；台账永久保留） ----------

async function cleanCli(argv: string[], projectRoot: string, agentDir: string): Promise<number> {
  const force = argv.includes("--force") || argv.includes("-f");
  // --sessions：会话转录回收（与 worktree 清理互斥：不要求 git，不依赖 worktree）
  if (argv.includes("--sessions")) return cleanSessionsCli(force, projectRoot, agentDir, argv.includes("--orphans"));
  if (!existsSync(join(projectRoot, ".git"))) {
    console.log("当前目录无 git：无 worktree 可清理。");
    return 0;
  }
  const config = resolveConfig(projectRoot, applyDataRoot(homedir()));
  for (const w of config.warnings) console.error(w);
  const ledger = createFsLedger();
  const runs = await ledger.listRuns(projectRoot);
  const branchExists = (branch: string): boolean =>
    spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: projectRoot, encoding: "utf8" }).status === 0;
  const plan = planCleanup(runs, {
    worktreeDir: config.worktreeDir,
    branchPrefix: config.branchPrefix,
    existsCheck: (p) => existsSync(p),
    branchExists, // 干跑与执行同口径：双不存在的 no-op 条目不再列出
  });
  if (plan.length === 0) {
    console.log("没有可清理的 worktree（终态 run 的隔离目录已清空或不存在）。");
    return 0;
  }
  if (!force) {
    console.log(`可清理 ${plan.length} 个终态 run 的 worktree/分支（台账 .genpi/runs 保留）：`);
    for (const e of plan) {
      const suffix = !e.dirExists && e.branchExists ? "（目录已不存在，仅删分支）" : e.dirExists && !e.branchExists ? "（分支已不存在，仅删 worktree 目录）" : "";
      console.log(`  - ${e.runId} [${e.status}] ${e.worktree}${suffix}`);
    }
    console.log("\n确认后执行：genpi clean --force（执行时未推送远端的分支会自动保留，防丢）");
    return 0;
  }
  const results = await executeCleanup(createShellExec(), projectRoot, plan);
  let failed = 0;
  for (const r of results) {
    console.log(`${r.ok ? "✔" : "✗"} ${r.runId}：${r.note}`);
    if (!r.ok) failed++;
  }
  console.log(`\n清理完成：${results.length - failed} 成功 / ${failed} 失败（台账 .genpi/runs 保留审计）`);
  return failed === 0 ? 0 : 1;
}

/** 会话转录回收：终态 run 索引的会话文件 + 孤儿 cwd 目录（原目录不存在：测试残留/已删 worktree）。干跑列示，--force 执行。 */
async function cleanSessionsCli(force: boolean, projectRoot: string, agentDir: string, orphans: boolean): Promise<number> {
  const sessionsRoot = join(agentDir, "sessions");
  if (!existsSync(sessionsRoot)) {
    console.log(`无会话目录（${sessionsRoot}）：无可清理。`);
    return 0;
  }
  const listDir = (dir: string): string[] => {
    try {
      return readdirSync(dir); // 不过滤：根下用 /^--.*--$/ 识别编码目录，子目录下用 .jsonl 识别转录（planSessionCleanup 负责）
    } catch {
      return [];
    }
  };
  const runs = await createFsLedger().listRuns(projectRoot);
  const plan = planSessionCleanup(runs, { sessionsRoot, projectRoot, cwdExists: (p) => existsSync(p), listDir, includeUnknown: orphans });
  if (plan.length === 0) {
    console.log(orphans ? "没有可清理的会话转录（无终态 run 索引、无孤儿/未知来源目录）。" : "没有可清理的会话转录（无终态 run 索引、无孤儿目录）。加 --orphans 可列示白名单外的未知来源目录（测试残留等，请人工核对）。");
    return 0;
  }
  if (!force) {
    const files = plan.filter((e) => e.kind === "file").length;
    const dirs = plan.filter((e) => e.kind === "dir").length;
    console.log(`可清理会话转录：${files} 个文件（终态 run 索引）+ ${dirs} 个目录（${orphans ? "孤儿 + 未知来源" : "孤儿"}）：`);
    for (const e of plan) console.log(`  ${e.kind === "dir" ? "[目录]" : "[文件]"} ${e.path}\n         ← ${e.reason}`);
    console.log(`\n确认后执行：genpi clean --sessions --force${orphans ? " --orphans" : ""}（仅真终态 done/rejected 的会话入列；active/gate/stopped run 的目录、活跃 cwd 目录一律不动${orphans ? "；未知来源目录请逐条核对" : ""}）`);
    return 0;
  }
  const results = executeSessionCleanup(plan);
  // 空目录回收只针对本项目相关目录（项目根 + 各 run worktree 的编码）——其他项目的空目录不归本项目管
  const ownedDirs = new Set([encodeCwd(projectRoot), ...runs.flatMap((r) => (r.worktree ? [encodeCwd(r.worktree)] : []))]);
  const pruned = pruneEmptySessionDirs(sessionsRoot, listDir, ownedDirs);
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? "✔" : "✗"} ${r.path}：${r.note}`);
  }
  console.log(`\n会话清理完成：${results.length - failed} 成功 / ${failed} 失败；空目录回收 ${pruned} 个`);
  return failed === 0 ? 0 : 1;
}

async function selftest(): Promise<number> {
  const checks: { name: string; ok: boolean }[] = [];
  const home = homedir();
  const agentDir = applyDataRoot(home);
  checks.push({ name: "数据根可写 (" + agentDir + ")", ok: (() => {
    try {
      mkdirSync(agentDir, { recursive: true });
      rmSync(join(agentDir, ".selftest-probe"), { force: true });
      return existsSync(agentDir);
    } catch {
      return false;
    }
  })() });
  checks.push({ name: "配置解析", ok: resolveConfig(process.cwd(), agentDir).budget > 0 });
  const { createResourceProvider } = await import("./resources");
  checks.push({ name: "方法论资源装载", ok: createResourceProvider().preamble().length > 0 });
  try {
    await import("@earendil-works/pi-coding-agent");
    checks.push({ name: "pi SDK 可 import", ok: true });
  } catch {
    checks.push({ name: "pi SDK 可 import", ok: false });
  }
  try {
    await import("@agentclientprotocol/sdk");
    checks.push({ name: "ACP SDK 可 import", ok: true });
  } catch {
    checks.push({ name: "ACP SDK 可 import", ok: false });
  }
  // 自审九遍（用户视角）：上面四项只验「装得上」，今日新增的 SDK 依赖面一项没盖——用户升级 pi 后 --selftest 全绿，
  // 却在 TUI 里才发现只读护栏失效。补两项真会话探测（零模型、零凭证，与金丝雀同思路）：
  try {
    const pi = await import("@earendil-works/pi-coding-agent");
    const { buildResourceLoader } = await import("./agent/step-runner");
    const probe = mkdtempSync(join(tmpdir(), "genpi-selftest-"));
    const loader = await buildResourceLoader({ cwd: probe, agentDir: join(probe, ".genpi"), extensionFactories: [createGenpiCoreExtension({ projectRoot: probe })] });
    await loader.reload();
    const ext = loader.getExtensions().extensions.find((e) => e.path.startsWith("<inline:"));
    const extOk = Boolean(ext && [...ext.commands.keys()].some((k) => k.includes("genpi-guard")));
    const sidServices = await pi.createAgentSessionServices({ cwd: probe, agentDir: join(probe, ".genpi") });
    const { session } = await pi.createAgentSessionFromServices({ services: sidServices, sessionManager: pi.SessionManager.inMemory() });
    const sidOk = /^[0-9a-f-]{36}$/i.test(session.sessionManager.getSessionId());
    await session.dispose();
    rmSync(probe, { recursive: true, force: true });
    checks.push({ name: "核心扩展装载（guard/记忆/命令）", ok: extOk });
    checks.push({ name: "内存会话 sessionId 可用（审计索引前提）", ok: sidOk });
  } catch (e) {
    checks.push({ name: "SDK 真会话探测", ok: false });
    console.log(`  ↳ ${String(e).slice(0, 120)}`);
  }
  let failed = 0;
  for (const c of checks) {
    console.log(`${c.ok ? "✓" : "✗"} ${c.name}`);
    if (!c.ok) failed++;
  }
  return failed === 0 ? 0 : 1;
}
