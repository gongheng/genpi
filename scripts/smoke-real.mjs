#!/usr/bin/env node
// 真模型冒烟（v0.4）：无头 pi 会话 + genpi 核心扩展真链路——prompt → 流式回显 → 记忆晋升。
// 用法：node scripts/smoke-real.mjs（需要 ~/.genpi/auth.json 凭证）
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDataRoot } from "../dist/config.js";
import { createGenpiCoreExtension } from "../dist/core/extension.js";

const home = process.env.HOME ?? ".";
const agentDir = applyDataRoot(home);
if (!existsSync(join(agentDir, "auth.json"))) {
  console.error("SMOKE-REAL ⊘ 无凭证（~/.genpi/auth.json）——跳过（--if-reds 场景自行判断）");
  process.exit(0);
}
const cwd = mkdtempSync(join(tmpdir(), "genpi-smoke-"));
const pi = await import("@earendil-works/pi-coding-agent");
const services = await pi.createAgentSessionServices({
  cwd,
  agentDir,
  resourceLoaderOptions: { extensionFactories: [createGenpiCoreExtension({ projectRoot: cwd })] },
});
const { session } = await pi.createAgentSessionFromServices({ services, sessionManager: pi.SessionManager.inMemory() });
let out = "";
const un = session.subscribe((ev) => {
  const e = ev ?? {};
  if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") {
    out += e.assistantMessageEvent.delta;
    process.stdout.write(e.assistantMessageEvent.delta);
  }
});
console.log(`cwd: ${cwd}\n─`.repeat(1));
await session.prompt("用一句话回答：1+1 等于几？不要调用任何工具。");
un();
session.dispose();
const ok = /2/.test(out);
console.log(`\nSMOKE-REAL ${ok ? "✓ 模型直连与会话事件正常" : "✗ 未收到有效回显"}`);
const th = join(cwd, ".genpi", "threads");
const created = existsSync(th) ? readdirSync(th).length : 0;
console.log(`  需求线惰性创建：${created > 0 ? `✓（${created} 条）` : "—（纯问答可不建线）"}`);
rmSync(cwd, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
