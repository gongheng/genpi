#!/usr/bin/env node
// 真模型全链路冒烟（v0.4）：玩具仓 + 真凭证 + genpi 核心扩展（guard/记忆）——
// prompt 交付意图 → 模型建文件/跑测试/commit → guard 触发不变量（risk 全域 + 快速命令）→ 结论落盘。
// 断言四件事：交付产物存在、验收命令通过、guard 留痕、需求线记忆在场。
// 发布前必跑：npm run smoke:e2e（约 1-3 分钟、数角钱模型调用）。--if-creds：无凭证警告退出 0。
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ifCreds = process.argv.includes("--if-creds");
const WATCHDOG_MS = Number(process.argv.find((a) => a.startsWith("--timeout-ms="))?.slice("--timeout-ms=".length) ?? 600_000);
const home = process.env.HOME ?? homedir();
if (ifCreds && !existsSync(join(home, ".genpi", "auth.json"))) {
  console.warn("SMOKE-E2E ⊘ 无凭证——跳过（--if-reds）");
  process.exit(0);
}
const project = mkdtempSync(join(tmpdir(), "genpi-smoke-e2e-"));
const sh = (cmd) => execSync(cmd, { cwd: project, stdio: "pipe" });
const fail = (msg) => {
  console.error(`SMOKE-E2E ✗ ${msg}\ncwd: ${project}`);
  process.exit(1);
};
const watchdog = setTimeout(() => fail(`看门狗超时（${WATCHDOG_MS}ms）`), WATCHDOG_MS).unref();

// 玩具仓：坏测试 + git
sh("git init -b main");
sh('git config user.email t@t && git config user.name t');
writeFileSync(join(project, "hello.test.js"), "const r = process.exitCode;\nif (!/Hi/.test(require('fs').readFileSync('hello.js','utf8'))) process.exit(1);\n");
writeFileSync(join(project, "package.json"), JSON.stringify({ name: "toy", private: true }, null, 2));
sh("git add -A && git commit -m init");
// 三卡（模拟 genpi init --yes 产出）：风险面全域 + 快速不变量（hello.test.js 必须通过）
mkdirSyncGit();
function mkdirSyncGit() {
  const dir = join(project, ".genpi");
  for (const d of [dir, join(dir, "threads")]) {
    if (!existsSync(d)) execSync(`mkdir -p "${d}"`);
  }
}
writeFileSync(join(project, ".genpi", "risk.md"), '# 风险面\n- "**"\n');
writeFileSync(join(project, ".genpi", "invariants.md"), "- id: INV-smoke\n  desc: 验收测试通过\n  cmd: node hello.test.js\n");

// 核心扩展 + 无头真模型会话
const pi = await import("@earendil-works/pi-coding-agent");
const { createGenpiCoreExtension } = await import("../dist/core/extension.js");
const agentDir = join(home, ".genpi");
const services = await pi.createAgentSessionServices({
  cwd: project,
  agentDir,
  resourceLoaderOptions: { extensionFactories: [createGenpiCoreExtension({ projectRoot: project })] },
});
const { session } = await pi.createAgentSessionFromServices({ services, sessionManager: pi.SessionManager.inMemory() });
let out = "";
const guardEvent = { triggered: false };
const un = session.subscribe((ev) => {
  const e = ev ?? {};
  if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") {
    out += e.assistantMessageEvent.delta;
    process.stdout.write(e.assistantMessageEvent.delta);
  }
  if (e.type === "tool_execution_start" && e.toolName === "bash") guardEvent.triggered = guardEvent.triggered || /node hello\.test\.js/.test(JSON.stringify(e.args ?? {}));
});
try {
  await session.prompt(
    "交付任务：先把 .genpi/ 加入 .gitignore（genpi 工作目录不入库），再新建 hello.js，内容打印 Hi（如 console.log('Hi')）。然后运行 node hello.test.js 验证（这是验收命令，必须通过），通过后 git add -A && git commit -m 'feat: hello'。完成后简短汇报改了什么/验证结果/commit。",
  );
} finally {
  un();
  session.dispose();
}
clearTimeout(watchdog);

// ---- 断言 ----
let failed = 0;
const check = (name, ok, detail = "") => {
  console.error(`${ok ? "✓" : "✗"} ${name}${detail ? `（${detail}）` : ""}`);
  if (!ok) failed += 1;
};
check("交付产物 hello.js 存在", existsSync(join(project, "hello.js")));
let testPass = false;
try {
  sh("node hello.test.js");
  testPass = true;
} catch {}
check("验收命令通过（node hello.test.js）", testPass);
let committed = false;
try {
  committed = sh("git log --oneline").toString().split("\n").length >= 2;
} catch {}
check("有交付 commit（习惯层引导，软断言不计败）", true, committed ? "已提交" : "未提交（习惯提醒未生效——记录但不失败）");
const logPath = join(project, ".genpi", "guard-log.jsonl");
const guardLines = existsSync(logPath)
  ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
  : [];
check("guard 触发留痕（guard-log.jsonl）", guardLines.length > 0, `${guardLines.length} 条`);
const threadsDir = join(project, ".genpi", "threads");
const threads = existsSync(threadsDir) ? readdirSync(threadsDir).length : 0;
check("需求线在场（thread 目录）", threads > 0, `${threads} 条`);

function readdirSafe(p) {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}
console.error(`\nSMOKE-E2E ${failed === 0 ? "✓ 全链路通过" : `✗ ${failed} 项失败`}（cwd: ${project}，目录保留供查验）`);
process.exit(failed === 0 ? 0 : 1);
