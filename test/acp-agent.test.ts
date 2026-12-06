// ACP agent 协议面（契约 29 · T1）：握手/会话/欢迎/无凭证指引/仅路由不启动引擎/stdout 零写入——SDK 进程内直连，零模型零凭证。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { bootstrap } from "../src/engine/bootstrap";
import { createFsLedger } from "../src/engine/ledger";
import { isTuiStarted } from "../src/safety";
import type { RouteRequestClassify } from "../src/acp/acp";
import { cleanupTestDirs, connectAcp, createScriptedRunner, makeToyRepo, mkd, waitFor, type AcpHarness } from "./acp-harness";

let h: AcpHarness | null = null;
let stdoutSpy: MockInstance<typeof process.stdout.write>;
beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, "write"); // ⑨：acp 路径禁 console.log——stdout 只许协议帧（进程内直连应为零写入）
});
afterEach(() => {
  h?.close();
  h = null;
  expect(stdoutSpy, "acp 路径不得写 process.stdout（stdout 仅协议帧）").not.toHaveBeenCalled(); // ⑨ 覆盖全部用例
  stdoutSpy.mockRestore();
  cleanupTestDirs();
});

describe("ACP agent（T1 握手建会话）", () => {
  it("① initialize：protocolVersion 1 / agentInfo=genpi / 仅通告 loadSession；session/list 未实现 → -32601", async () => {
    h = await connectAcp({ home: mkd("home") });
    const init = await h.initialize();
    expect(init.protocolVersion).toBe(1);
    expect(init.agentInfo?.name).toBe("genpi");
    expect(init.agentCapabilities).toEqual({ loadSession: true });
    await expect(h.clientConn.agent.request("session/list", {})).rejects.toMatchObject({ code: -32601 });
  });

  it("② session/new：cwd 不存在 / 相对路径 → -32602", async () => {
    h = await connectAcp({ home: mkd("home") });
    await h.initialize();
    const project = mkd("proj");
    await expect(h.newSession(join(project, "nope"))).rejects.toMatchObject({ code: -32602 });
    await expect(h.newSession("relative/dir")).rejects.toMatchObject({ code: -32602 });
  });

  it("③ session/new：sessionId 形如 genpi-<uuid>；欢迎 + 斜杠命令 genpi-stop/genpi-log；帧内无 ANSI", async () => {
    h = await connectAcp({ home: mkd("home") });
    await h.initialize();
    const { sessionId } = await h.newSession(mkd("proj"));
    expect(sessionId).toMatch(/^genpi-[0-9a-f-]{36}$/);
    await h.waitFor(() => h!.updates.some((u) => u.sessionUpdate === "available_commands_update") && h!.textChunks().includes("机器强制的开发循环"));
    expect(h.textChunks()).toContain("genpi — 机器强制的开发循环");
    const cmds = h.updates.find((u) => u.sessionUpdate === "available_commands_update");
    expect(cmds && cmds.sessionUpdate === "available_commands_update" ? new Set(cmds.availableCommands.map((c) => c.name)) : null).toEqual(new Set(["genpi-stop", "genpi-log"]));
    for (const u of h.updates) expect(JSON.stringify(u)).not.toMatch(/\x1b/);
  });

  it("④ 项目有搁置 run：欢迎含「⏸ 有未完成循环」", async () => {
    const { project } = makeToyRepo();
    const home = mkd("home");
    // 预置：另一引擎实例在同一项目起 research 并在步骤中搁置（hangAt → stop → stopped 可续跑）
    const { engine } = bootstrap({ projectRoot: project, home, runner: createScriptedRunner({ hangAt: "RESEARCH" }), ask: async () => "好" });
    const started = engine.start("research", "要不要上 SSR");
    const runsRoot = join(project, ".genpi", "runs");
    await waitFor(() => existsSync(runsRoot) && readdirSync(runsRoot).length > 0);
    const runId = readdirSync(runsRoot)[0];
    await engine.stop(runId);
    await started;
    h = await connectAcp({ home });
    await h.initialize();
    await h.newSession(project);
    await h.waitFor(() => h!.textChunks().includes("⏸ 有未完成循环"));
    expect(h.textChunks()).toContain(`（${runId}）`);
  });

  it("⑤ 无凭证：prompt「你好」→ end_turn + 「首次配置」指引；不建 run", async () => {
    h = await connectAcp({ home: mkd("home"), hasCredentials: () => false });
    await h.initialize();
    const project = mkd("proj");
    const { sessionId } = await h.newSession(project);
    const r = await h.promptText(sessionId, "你好");
    expect(r.stopReason).toBe("end_turn");
    expect(h.textChunks()).toContain("首次配置");
    expect(await createFsLedger().listRuns(project)).toHaveLength(0);
  });

  it("⑥ 工作路径：仅路由不启动引擎——路线消息 + session_info_update + routing.jsonl 1 行；不建 run", async () => {
    const { project } = makeToyRepo();
    const classify: RouteRequestClassify = async () => ({ path: "feature", tier: "t1", waive: false, title: "加登录页", reason: "新功能", by: "model" });
    h = await connectAcp({ home: mkd("home"), classify });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const r = await h.promptText(sessionId, "加登录页");
    expect(r.stopReason).toBe("end_turn");
    const text = h.textChunks();
    expect(text).toContain("路线 feature");
    expect(text).toContain("模型判断");
    const info = h.updates.find((u) => u.sessionUpdate === "session_info_update");
    expect(info && info.sessionUpdate === "session_info_update" ? info.title : undefined).toBe("加登录页");
    // 路由决策入史是 fire-and-forget（写失败不阻塞路由，与 TUI 同式）：等它落盘
    const routingPath = join(project, ".genpi", "routing.jsonl");
    await waitFor(() => existsSync(routingPath));
    const lines = readFileSync(routingPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"path":"feature"');
    expect(existsSync(join(project, ".genpi", "runs"))).toBe(false);
  });

  it("⑦ session/load：已知 id → {} + 摘要；未知 id（线程重开）→ {} + 摘要，随后 prompt 正常", async () => {
    const classify: RouteRequestClassify = async () => ({ path: "feature", tier: "t1", waive: false, title: "加登录页", reason: "新功能", by: "model" });
    h = await connectAcp({ home: mkd("home"), classify });
    await h.initialize();
    const project = mkd("proj");
    const { sessionId } = await h.newSession(project);
    expect(await h.clientConn.agent.request("session/load", { sessionId, cwd: project, mcpServers: [] })).toEqual({});
    await h.waitFor(() => h!.textChunks().includes("可续跑"));
    const before = h.updates.length;
    expect(await h.clientConn.agent.request("session/load", { sessionId: "genpi-restart-1", cwd: project, mcpServers: [] })).toEqual({});
    await h.waitFor(() => h!.updates.slice(before).some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("会话摘要")));
    expect(h.updates.slice(before).some((u) => u.sessionUpdate === "available_commands_update")).toBe(true);
    const r = await h.promptText("genpi-restart-1", "加登录页");
    expect(r.stopReason).toBe("end_turn");
  });

  it("⑧ idle 时 session/cancel 不抛且无 update；prompt 未知 sessionId → -32002", async () => {
    h = await connectAcp({ home: mkd("home") });
    await h.initialize();
    const n = h.updates.length;
    await h.clientConn.agent.notify("session/cancel", { sessionId: "genpi-nobody" });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.updates).toHaveLength(n);
    await expect(h.promptText("genpi-unknown", "x")).rejects.toMatchObject({ code: -32002 });
  });

  it("⑨ 全程 process.stdout.write 零调用（stdout 仅协议帧；进程内直连亦不得污染）", async () => {
    h = await connectAcp({ home: mkd("home"), hasCredentials: () => false });
    await h.initialize();
    const { sessionId } = await h.newSession(mkd("proj"));
    await h.waitFor(() => h!.updates.length > 0);
    await h.promptText(sessionId, "你好");
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it("⑩ 关闭连接：未接管过终端（isTuiStarted false——不发恢复序列）", async () => {
    h = await connectAcp({ home: mkd("home") });
    await h.initialize();
    h.agentConn.close();
    await h.clientConn.closed;
    expect(isTuiStarted()).toBe(false);
    h = null; // 已关
  });
});
