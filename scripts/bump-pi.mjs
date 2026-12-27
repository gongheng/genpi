#!/usr/bin/env node
// 升级 pi SDK 并锁步：查上游 → 写两处精确版本（pi-coding-agent 与 pi-tui 同版）→ npm install（重算 lock，prepare 顺带构建）
// → 跑 SDK 金丝雀 test/sdk-canary.test.ts（⑧ 锁步 + ①–⑦ 行为）。用法：npm run bump-pi [x.y.z]（缺省取 dist-tags.latest）。
// 不提交、不碰 src/ docs/（「复核未变」是人工判断）；不做 semver 比较 / engines 校验——绿时清单提醒由人工把关。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SDK = "@earendil-works/pi-coding-agent";
const TUI = "@earendil-works/pi-tui";
const ROLLBACK = "git checkout -- package.json package-lock.json && npm ci";

function fail(msg) {
  console.error(`bump-pi ✗ ${msg}`);
  process.exit(1);
}

/** 跑 npm 子进程：capture=true 取 stdout（失败时打印 stderr）；否则 stdio 直通（install / test 的输出与进度原样呈现） */
function npm(args, capture = false) {
  const r = spawnSync("npm", args, { cwd: root, encoding: "utf8", shell: process.platform === "win32", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" });
  if (r.error) fail(`无法启动 npm：${r.error.message}`);
  if (capture && r.status !== 0) process.stderr.write(r.stderr ?? "");
  return r;
}

// 1. 查上游（失败即止：此时尚未改动任何文件）
const spec = process.argv[2] ?? "latest";
const view = npm(["view", `${SDK}@${spec}`, "version", "--json"], true);
if (view.status !== 0) fail(`查询上游 ${SDK}@${spec} 失败（exit ${view.status}）——未改动任何文件`);
let target;
try {
  target = JSON.parse(view.stdout);
} catch {
  fail(`上游版本输出不可解析：${view.stdout.trim().slice(0, 200)}`);
}
if (typeof target !== "string" || !/^\d+\.\d+\.\d+$/.test(target)) fail(`目标版本不唯一或非精确 x.y.z：${JSON.stringify(target)}——请传精确版本号`);

// 2. 写两处精确版本（文本替换，保留 package.json 其余格式；写后解析复核）
const pkgPath = join(root, "package.json");
const text = readFileSync(pkgPath, "utf8");
const decl = (name) => new RegExp(`("${name}"\\s*:\\s*)"([^"]*)"`);
for (const name of [SDK, TUI]) if (!decl(name).test(text)) fail(`${name} 不在 package.json dependencies 中`);
const prev = text.match(decl(SDK))?.[2];
writeFileSync(pkgPath, text.replace(decl(SDK), `$1"${target}"`).replace(decl(TUI), `$1"${target}"`));
const deps = JSON.parse(readFileSync(pkgPath, "utf8")).dependencies;
if (deps[SDK] !== target || deps[TUI] !== target) fail(`写入后校验失败：${deps[SDK]} / ${deps[TUI]}（回退：${ROLLBACK}）`);
console.log(`bump-pi: ${SDK} 与 ${TUI}：${prev} → ${target}`);

// 3. install（重算 lock；prepare 会顺带 npm run build）
const install = npm(["install"]);
if (install.status !== 0) fail(`npm install 失败（含 prepare 触发的 npm run build 构建失败；exit ${install.status}）——package.json 已改为 ${target}，回退：${ROLLBACK}`);

// 4. SDK 金丝雀：default 报告器直通给人看；json 报告器落临时文件供脚本列出失败用例名
const reportDir = mkdtempSync(join(tmpdir(), "genpi-bump-pi-"));
const report = join(reportDir, "vitest.json");
const test = npm(["test", "--", "test/sdk-canary.test.ts", "--reporter=default", "--reporter=json", `--outputFile=${report}`]);
if (test.status !== 0) {
  let failed = [];
  try {
    failed = JSON.parse(readFileSync(report, "utf8")).testResults.flatMap((f) => f.assertionResults.filter((a) => a.status === "failed").map((a) => a.fullName));
  } catch {
    /* 报告缺失/损坏：vitest 直通输出里仍有 Failed Tests 段 */
  }
  rmSync(reportDir, { recursive: true, force: true });
  console.error(`bump-pi ✗ SDK 金丝雀红灯——pi ${target} 改变了 genpi 依赖的 SDK 行为；改动已保留供排查，回退：${ROLLBACK}`);
  for (const name of failed) console.error(`  ✗ ${name}`);
  process.exit(1);
}
rmSync(reportDir, { recursive: true, force: true });

// 5. 全绿：不提交、不改注释/文档——以下人工清单由实施者逐项执行并写入提交说明
console.log(
  `bump-pi ✓ pi ${target}（金丝雀 ⑧ 锁步 + ①–⑦ 全绿）。改动未提交，人工清单：\n` +
    `  1. 复核契约 28 前提（pi prompt() 是否仍对所有来源派发 input 事件），更新 src/tui/app.ts 与 docs/onboarding.md 的「复核未变」版本号\n` +
    `  2. 扫读 node_modules/${SDK}/CHANGELOG.md 目标版本 New Features/Changed 对 genpi 直接触点（createAgentSessionServices / setActiveToolsByName / SessionManager / matchesKey）\n` +
    `  3. npm test 全量 + npm run build && node bin/genpi.mjs --selftest\n` +
    `  4. 核对目标版本 engines.node 仍被 genpi engines.node 覆盖；核对 pi 对 typebox 的精确 pin 仍与 genpi 一致（否则会产生嵌套副本，⑧ 不覆盖 typebox）`,
);
