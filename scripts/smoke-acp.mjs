#!/usr/bin/env node
// ACP 子进程冒烟（无凭证，CI 可跑）：HOME=<空目录> 拉起 `node bin/genpi.mjs acp`，脚本化 ACP 客户端（SDK）经 stdio 走
//   initialize → session/new → session/load（未知 id）→ session/prompt 得「首次配置」指引 → 关 stdin → exit 0。
// 钉住契约 29：stdout 每行皆 JSON-RPC（含 "jsonrpc"）、无 ANSI 转义（stdout 被污染即协议损坏）；stdin EOF 即退出 0。
// 发布前必跑：npm run smoke:acp（已并入 prepublishOnly）。
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const acp = await import("@agentclientprotocol/sdk");
const root = join(fileURLToPath(import.meta.url), "..", "..");
const home = mkdtempSync(join(tmpdir(), "genpi-smoke-acp-home-"));
const project = mkdtempSync(join(tmpdir(), "genpi-smoke-acp-proj-")); // 非 git 目录：仅调研类可跑，握手/无凭证指引不受影响
let raw = ""; // stdout 原始字节（每行皆须 JSON-RPC）
let stderr = "";
let failed = false;
const cleanup = () => {
  for (const d of [home, project]) rmSync(d, { recursive: true, force: true });
};
const fail = (msg) => {
  failed = true;
  console.error(`SMOKE-ACP ✗ ${msg}`);
  child?.kill();
  cleanup();
  process.exit(1);
};
setTimeout(() => fail(`看门狗超时。stderr：\n${stderr}`), 60_000).unref();

// 剔除凭证环境变量：HOME 为空目录 → 无 auth.json，必然走「首次配置」指引
const child = spawn(process.execPath, [join(root, "bin", "genpi.mjs"), "acp"], {
  env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home },
  stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", (d) => (stderr += d));
const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
const tap = new PassThrough();
tap.on("data", (d) => (raw += d));
const sdkIn = new PassThrough();
child.stdout.pipe(tap); // 原始字节留证
child.stdout.pipe(sdkIn); // 同时喂 SDK 客户端

const clientApp = acp.client({ name: "genpi-smoke" });
const updates = [];
clientApp.onNotification(acp.CLIENT_METHODS.session_update, (ctx) => updates.push(ctx.params.update));
const conn = clientApp.connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(sdkIn)));

const init = await conn.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
if (init.protocolVersion !== 1 || init.agentInfo?.name !== "genpi" || JSON.stringify(init.agentCapabilities) !== '{"loadSession":true}') {
  fail(`initialize 不符：${JSON.stringify(init)}`);
}
console.log("✓ initialize：v1 / genpi / 仅 loadSession");

const { sessionId } = await conn.agent.request("session/new", { cwd: project, mcpServers: [] });
if (!/^genpi-[0-9a-f-]{36}$/.test(sessionId)) fail(`sessionId 形状不符：${sessionId}`);
await new Promise((r) => setTimeout(r, 400)); // 首帧延迟 ≥50ms + 欢迎落盘
const chunks = () =>
  updates
    .filter((u) => u.sessionUpdate === "agent_message_chunk")
    .map((u) => u.content.text)
    .join("");
if (!chunks().includes("pi 直连（无路由 · 无门禁）")) fail(`未收到欢迎：${JSON.stringify(updates)}`);
if (!updates.some((u) => u.sessionUpdate === "available_commands_update")) fail("未收到 available_commands_update");
console.log(`✓ session/new：${sessionId}（欢迎 + 斜杠命令已到）`);

// 线程重开：未知 id → 按 cwd 重新绑定，返回 {} + 摘要
const before = updates.length;
const loaded = await conn.agent.request("session/load", { sessionId: "genpi-unknown", cwd: project, mcpServers: [] });
if (JSON.stringify(loaded) !== "{}") fail(`session/load 应返回 {}：${JSON.stringify(loaded)}`);
await new Promise((r) => setTimeout(r, 200));
if (!updates.slice(before).some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text.includes("项目根"))) fail(`session/load 未发欢迎：${JSON.stringify(updates.slice(before))}`);
console.log("✓ session/load（未知 id 重绑定）：{} + 摘要");

const res = await conn.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "你好" }] });
// v0.4：无凭证 → pi 会话报错被会话层吞掉，以 cancelled 结算（进程不退出；有凭证环境为 end_turn）
if (!["end_turn", "cancelled"].includes(res.stopReason)) fail(`prompt stopReason 异常：${JSON.stringify(res)}`);
console.log(`✓ session/prompt：无凭证以 ${res.stopReason} 结算（进程不退出）`);

child.stdin.end(); // 客户端关闭连接 → stdin EOF → 退出 0
const { code, signal } = await exited;
if (code !== 0) fail(`exit code 应为 0（got ${code}${signal ? ` signal ${signal}` : ""}）；stderr：\n${stderr}`);
console.log("✓ stdin EOF → exit 0");

if (raw.includes("\x1b")) fail("stdout 含 ANSI 转义序列");
const lines = raw.split("\n").filter(Boolean);
for (const l of lines) {
  let m;
  try {
    m = JSON.parse(l);
  } catch {
    fail(`stdout 存在非 JSON 行：${l.slice(0, 120)}`);
  }
  if (m.jsonrpc !== "2.0") fail(`stdout 存在非 JSON-RPC 帧：${l.slice(0, 120)}`);
}
console.log(`✓ stdout ${lines.length} 帧皆 JSON-RPC，无 ANSI`);

cleanup();
if (failed) process.exit(1);
console.log("\nSMOKE-ACP ✓ 握手/会话/欢迎/无凭证指引/退出码/纯协议 stdout 全部通过");
process.exit(0);
