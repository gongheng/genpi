// SDK 金丝雀（制度化）：genpi 依赖的每个 pi SDK 行为，必须有真 SDK（无模型凭证）钉住它的测试——
// SDK 升级改行为在此红灯，而不是用户用出来（本会话三大 bug 全是 mock 想象 ≠ 真实 SDK：
// 证据事件形状 / resolve 式中止 / 旧版裸 ESC 判断）。
// 已有金丝雀（分居各文件，升级 SDK 时同受保护）：
//   - step-runner.test ⑮：tool_execution_* 事件形状（exitCode 在 structuredContent.exit_code，含 codemode 嵌套）
//   - step-runner.test ⑰/⑱：证据缺字段诊断 / resolve 式中止回归（fake 会话钉 genpi 侧行为）
//   - smoke-e2e.mjs：真模型全循环（含真实 abort 语义——需凭证，发布前必跑 npm run smoke:e2e）
// 本文件：无模型可钉的边界——默认工具集 / codemode 激活 / AgentSession 形状 / 模型解析回落 / 声明与安装锁步（⑧）。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
function mkd(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("SDK 金丝雀（真实 SDK、无模型——升级 pi 后此文件红灯即行为变更）", () => {
  it("① 默认工具集含 bash/read/edit/write：证据链（契约 4 采集 bash 事件）的前提", async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const home = mkd("genpi-canary-home-");
    mkdirSync(join(home, ".genpi"), { recursive: true });
    const cwd = mkd("genpi-canary-cwd-");
    const services = await pi.createAgentSessionServices({ cwd, agentDir: join(home, ".genpi") });
    const { session } = await pi.createAgentSessionFromServices({
      services,
      sessionManager: pi.SessionManager.create(cwd, join(home, ".genpi", "sessions")),
    });
    const tools = session.getActiveToolNames();
    for (const t of ["bash", "read", "edit", "write"]) expect(tools, `缺工具 ${t}`).toContain(t);
    await session.dispose();
  });

  it("② codemode 经 setActiveToolsByName 增量激活（T39：注册是 defaultActive:false，genpi 显式装载+激活）", async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const home = mkd("genpi-canary-home2-");
    mkdirSync(join(home, ".genpi"), { recursive: true });
    const cwd = mkd("genpi-canary-cwd2-");
    const services = await pi.createAgentSessionServices({
      cwd,
      agentDir: join(home, ".genpi"),
      resourceLoaderOptions: { extensionFactories: [pi.createCodemodeExtension()] },
    });
    const { session } = await pi.createAgentSessionFromServices({
      services,
      sessionManager: pi.SessionManager.create(cwd, join(home, ".genpi", "sessions")),
    });
    expect(session.getActiveToolNames()).not.toContain("codemode"); // 注册≠激活
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    expect(session.getActiveToolNames()).toContain("codemode");
    await session.dispose();
  });

  it("③ AgentSession 满足 SessionLike 形状：prompt/subscribe/getLastAssistantText/dispose/abort 全为函数（SDK 改名即红灯）", async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const home = mkd("genpi-canary-home3-");
    mkdirSync(join(home, ".genpi"), { recursive: true });
    const cwd = mkd("genpi-canary-cwd3-");
    const services = await pi.createAgentSessionServices({ cwd, agentDir: join(home, ".genpi") });
    const { session } = await pi.createAgentSessionFromServices({
      services,
      sessionManager: pi.SessionManager.create(cwd, join(home, ".genpi", "sessions")),
    });
    for (const m of ["prompt", "subscribe", "getLastAssistantText", "dispose", "abort"] as const) {
      expect(typeof (session as unknown as Record<string, unknown>)[m], `AgentSession.${m}`).toBe("function");
    }
    await session.dispose();
  });

  it("④ resolveCliModelSafe：假模型解析失败回落 undefined 不抛错（契约 16 回落全局默认的前提）", async () => {
    const { resolveCliModelSafe } = await import("../src/agent/step-runner");
    await expect(resolveCliModelSafe("nonexistent-provider/no-such-model")).resolves.toBeUndefined();
    await expect(resolveCliModelSafe(undefined)).resolves.toBeUndefined();
  });

  it("⑤ 只读工具白名单（交互v3 ⑥ 护栏前提）：setActiveToolsByName(只读集) 真的清掉 bash/edit/write；空数组=清空而非恢复默认（快照法依据）", async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const { chatToolPolicy, CHAT_READONLY_TOOLS } = await import("../src/router");
    const home = mkd("genpi-canary-home5-");
    mkdirSync(join(home, ".genpi"), { recursive: true });
    const cwd = mkd("genpi-canary-cwd5-");
    const services = await pi.createAgentSessionServices({ cwd, agentDir: join(home, ".genpi") });
    const { session } = await pi.createAgentSessionFromServices({
      services,
      sessionManager: pi.SessionManager.create(cwd, join(home, ".genpi", "sessions")),
    });
    const full = session.getActiveToolNames();
    for (const t of ["bash", "edit", "write"]) expect(full, `前提：全集应含 ${t}`).toContain(t);

    // 只读集（未注册的 start_run 被 SDK 忽略——Unknown tools are ignored，正是只读会话的护柱）
    session.setActiveToolsByName([...CHAT_READONLY_TOOLS]);
    const ro = session.getActiveToolNames();
    for (const t of ["read", "grep", "find", "ls"]) expect(ro, `只读集应含 ${t}`).toContain(t);
    for (const t of ["bash", "edit", "write"]) expect(ro, `只读集不得含 ${t}`).not.toContain(t); // 护栏成立

    // 快照回放恢复：与原全集一致
    session.setActiveToolsByName(full);
    expect(session.getActiveToolNames().sort()).toEqual([...full].sort());
    // 空数组 = 清空（genpi 因此不能用它恢复默认，必须快照）
    session.setActiveToolsByName([]);
    expect(session.getActiveToolNames()).toHaveLength(0);
    // 策略纯函数：只读集 + 升级工具
    expect(chatToolPolicy()).toEqual([...CHAT_READONLY_TOOLS, "start_run"]);
    await session.dispose();
  });

  it("⑥ 会话审计索引（clean --sessions 前提）：sessionManager.getSessionId() 与转录文件名 <ts>_<sessionId>.jsonl 对应；cwd 目录编码与 genpi encodeCwd 同规则", async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const { encodeCwd } = await import("../src/engine/sessions");
    const home = mkd("genpi-canary-home6-");
    const agentDir = join(home, ".genpi");
    mkdirSync(agentDir, { recursive: true });
    const cwd = mkd("genpi-canary-cwd6-");
    // 生产布局：genpi 经 PI_CODING_AGENT_DIR=~/.genpi 让 pi 默认 agentDir 指向数据根（config.ts applyDataRoot），
    // SessionManager.create(cwd) 省略 sessionDir → pi 自建 <agentDir>/sessions/<encodeCwd(cwd)>/。
    // （传显式 sessionDir 时 pi 直接用它、不建编码子目录——与生产不同，此处刻意不传）
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const services = await pi.createAgentSessionServices({ cwd, agentDir });
      const { session } = await pi.createAgentSessionFromServices({
        services,
        sessionManager: pi.SessionManager.create(cwd),
      });
      const sid = session.sessionManager.getSessionId();
      expect(sid).toMatch(/^[0-9a-f-]{36}$/i); // UUID 形状
      const sessionsRoot = join(agentDir, "sessions");
      // pi 1.8.0 起 create 不再预建会话目录——首个 entry 落盘（_persist）时才 mkdir（目录编码/文件命名不变，
      // 懒建目录不影响 clean --sessions：审计索引扫的是落盘文件）。显式 appendMessage 触发持久化，
      // 再验证真实文件名 = <ts>_<sessionId>.jsonl（审计索引锚点：planSessionCleanup 的正则 /_<36hex>.jsonl$/）
      session.sessionManager.appendMessage({ role: "user", content: "canary", timestamp: Date.now() } as never);
      const file = session.sessionManager.getSessionFile();
      expect(file).toBeDefined();
      expect(file!.split("/").pop()).toMatch(/^[0-9T:.-]+Z_[0-9a-f-]{36}\.jsonl$/i);
      expect(file!.endsWith(`_${sid}.jsonl`)).toBe(true);
      // 目录编码与 genpi 规则一致（否则 clean --sessions 找不到文件）——落盘后目录才存在
      const dirName = readdirSync(sessionsRoot).find((n) => /^--.*--$/.test(n));
      expect(dirName).toBe(encodeCwd(cwd));
      await session.dispose();
      expect(existsSync(file!)).toBe(true); // 真落盘
      expect(readdirSync(join(sessionsRoot, dirName!)).some((f) => f === file!.split("/").pop())).toBe(true);
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
    }
  });

  it("⑦ 内存会话（persistStepSessions=false 前提）：inMemory 下 sessionId 仍为 UUID（审计索引不丢）、isPersisted=false、sessions 目录根本不建（零落盘）", async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const home = mkd("genpi-canary-home7-");
    const agentDir = join(home, ".genpi");
    mkdirSync(agentDir, { recursive: true });
    const cwd = mkd("genpi-canary-cwd7-");
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const services = await pi.createAgentSessionServices({ cwd, agentDir });
      const { session } = await pi.createAgentSessionFromServices({
        services,
        sessionManager: pi.SessionManager.inMemory(),
      });
      const sid = session.sessionManager.getSessionId();
      expect(sid).toMatch(/^[0-9a-f-]{36}$/i); // 索引仍可生成——run.sessionIds 不受开关影响
      expect(session.sessionManager.isPersisted()).toBe(false);
      expect(session.sessionManager.getSessionFile()).toBeUndefined();
      session.sessionManager.appendMessage({ role: "user", content: "canary", timestamp: Date.now() } as never); // 有 entry 也不落盘
      expect(session.sessionManager.getSessionFile()).toBeUndefined();
      await session.dispose();
      expect(existsSync(join(agentDir, "sessions"))).toBe(false); // 目录根本不建——与 ⑥ 的真落盘形成对照
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
    }
  });

  it("⑧ 锁步（根除 ^ 漂移）：package.json 两处 pi 声明均为精确 X.Y.Z 且相等；已装 @earendil-works/pi-*（任意深度的 node_modules）全为声明版本且每包只一份——否则出现嵌套第二份 pi-tui（金丝雀测一份、TUI 跑另一份）", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const deps = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies;
    const sdk = deps["@earendil-works/pi-coding-agent"];
    const tui = deps["@earendil-works/pi-tui"];
    const exact = /^\d+\.\d+\.\d+$/;
    expect(sdk, "pi-coding-agent 声明须为精确 X.Y.Z（^/~/范围会漂移）").toMatch(exact);
    expect(tui, "pi-tui 声明须为精确 X.Y.Z（^/~/范围会漂移）").toMatch(exact);
    expect(tui, "pi-tui 须与 pi-coding-agent 同版本").toBe(sdk);
    // 遍历每个 node_modules（含任意深度的嵌套 node_modules）里的 @earendil-works/pi-*：包名 → 各处已装版本
    const installed = new Map<string, string[]>();
    (function walk(nm: string) {
      for (const name of readdirSync(nm)) {
        if (name.startsWith(".")) continue; // .bin / .package-lock.json
        const dirs = name.startsWith("@") ? readdirSync(join(nm, name)).map((s) => join(nm, name, s)) : [join(nm, name)];
        for (const dir of dirs) {
          if (!statSync(dir).isDirectory()) continue;
          if (dir.startsWith(join(nm, "@earendil-works", "pi-"))) {
            const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string };
            installed.set(pkg.name, [...(installed.get(pkg.name) ?? []), pkg.version]);
          }
          const nested = join(dir, "node_modules");
          if (existsSync(nested)) walk(nested);
        }
      }
    })(join(root, "node_modules"));
    expect(installed.size, "前提：应至少装有一个 @earendil-works/pi-*（先 npm ci）").toBeGreaterThan(0);
    for (const [name, versions] of installed) {
      expect(versions, `${name} 装了 ${versions.length} 份（嵌套副本）：${versions.join(", ")}`).toHaveLength(1);
      expect(versions[0], `${name} 已装版本须等于声明 ${sdk}`).toBe(sdk);
    }
  });
});
