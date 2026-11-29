// genpi 入口：数据根独立 → 配置 → pi 扩展继承清理 → 凭证检查 → TUI；install/uninstall/list/update 顶层命令（对齐 pi 习惯）/--resume/--demo-run/--selftest
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { applyDataRoot, hasCredentials, resolveConfig } from "../src/config";
import { VERSION, runDemoMode, runTui } from "../src/tui/app";
import { createExtManager, describeMigration, migrateInheritedPiConfig, resolveUninstallSource, sourceName } from "../src/ext-manager";
import { createFsLedger } from "../src/engine/ledger";
import { createShellExec, executeCleanup, planCleanup } from "../src/engine/worktree";
import { encodeCwd, executeSessionCleanup, planSessionCleanup, pruneEmptySessionDirs } from "../src/engine/sessions";

export async function main(argv: string[]): Promise<number> {
  if (argv.includes("--version")) {
    console.log("genpi " + VERSION);
    return 0;
  }
  if (argv.includes("--demo-run")) {
    return runDemoMode();
  }
  if (argv.includes("--selftest")) {
    return selftest();
  }
  const projectRoot = process.cwd();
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
  if (argv[0] === "clean") {
    // T38/C5：worktree/分支清理（干跑列示，--force 执行）；台账 .genpi/runs 永久保留（审计）；不依赖模型凭证
    return cleanCli(argv.slice(1), projectRoot, agentDir);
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

  const resumeIdx = argv.indexOf("--resume");
  const resumeRunId = resumeIdx >= 0 ? argv[resumeIdx + 1] : undefined;
  return runTui({ projectRoot, home: homedir(), hasGit, resumeRunId });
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
  const ledger = createFsLedger();
  const runs = await ledger.listRuns(projectRoot);
  const plan = planCleanup(runs, {
    worktreeDir: config.worktreeDir,
    branchPrefix: config.branchPrefix,
    existsCheck: (p) => existsSync(p),
  });
  if (plan.length === 0) {
    console.log("没有可清理的 worktree（终态 run 的隔离目录已清空或不存在）。");
    return 0;
  }
  if (!force) {
    console.log(`可清理 ${plan.length} 个终态 run 的 worktree/分支（台账 .genpi/runs 保留）：`);
    for (const e of plan) console.log(`  - ${e.runId} [${e.status}] ${e.worktree}${e.dirExists ? "" : "（目录已不存在，仅删分支）"}`);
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
  let failed = 0;
  for (const c of checks) {
    console.log(`${c.ok ? "✓" : "✗"} ${c.name}`);
    if (!c.ok) failed++;
  }
  return failed === 0 ? 0 : 1;
}
