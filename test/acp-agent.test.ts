// ACP agent 协议面（契约 29 · T1/T2）：握手/会话/欢迎/无凭证指引/stdout 零写入（T1）；engine.start 接线 + 引擎事件→session/update（T2）——SDK 进程内直连，零模型零凭证。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { bootstrap } from "../src/engine/bootstrap";
import { createFsLedger } from "../src/engine/ledger";
import { isTuiStarted } from "../src/safety";
import type { RouteRequestClassify } from "../src/acp/acp";
import type { StepEvent, StepRunner } from "../src/types";
import { cleanupTestDirs, connectAcp, createScriptedRunner, makeToyRepo, mkd, waitFor, type AcpHarness } from "./acp-harness";

const isToolCall = (u: SessionUpdate): u is SessionUpdate & { sessionUpdate: "tool_call" } => u.sessionUpdate === "tool_call";
const isToolUpdate = (u: SessionUpdate): u is SessionUpdate & { sessionUpdate: "tool_call_update" } => u.sessionUpdate === "tool_call_update";
/** 注入脚本化 runner 的 bootstrap：工作路径用例零模型零凭证（真写文件/真跑命令/真提交） */
const scripted = (runner: StepRunner) => (o: Parameters<typeof bootstrap>[0]) => bootstrap({ ...o, runner });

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

  it("⑥ 工作路径：路线消息 + session_info_update + routing.jsonl 恰 1 行（路由决策入史；引擎接线见 T2 ⑪）", async () => {
    const { project } = makeToyRepo();
    const classify: RouteRequestClassify = async () => ({ path: "feature", tier: "t1", waive: false, title: "加登录页", reason: "新功能", by: "model" });
    h = await connectAcp({ home: mkd("home"), classify, bootstrap: (o) => bootstrap({ ...o, runner: createScriptedRunner() }) });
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
  });

  it("⑦ session/load：已知 id → {} + 摘要；未知 id（线程重开）→ {} + 摘要，随后 prompt 正常跑到门禁", async () => {
    const { project } = makeToyRepo();
    const classify: RouteRequestClassify = async () => ({ path: "feature", tier: "t1", waive: false, title: "加登录页", reason: "新功能", by: "model" });
    h = await connectAcp({ home: mkd("home"), classify, bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    expect(await h.clientConn.agent.request("session/load", { sessionId, cwd: project, mcpServers: [] })).toEqual({});
    await h.waitFor(() => h!.textChunks().includes("可续跑"));
    const before = h.updates.length;
    expect(await h.clientConn.agent.request("session/load", { sessionId: "genpi-restart-1", cwd: project, mcpServers: [] })).toEqual({});
    await h.waitFor(() => h!.updates.slice(before).some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("会话摘要")));
    expect(h.updates.slice(before).some((u) => u.sessionUpdate === "available_commands_update")).toBe(true);
    const r = await h.promptText("genpi-restart-1", "加登录页");
    expect(r.stopReason).toBe("end_turn");
    expect(h.textChunks()).toContain("GATE_DESIGN");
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

describe("ACP agent（T2 引擎事件上线程）", () => {
  const t1 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t1", waive: false, title, reason: "新功能", by: "model" });
  const t0 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t0", waive: false, title, reason: "微改动", by: "model" });

  it("⑪ 工作路径 t1「加登录页」：engine.start 接线——思考流出、步摘要 ✓ CLARIFY/✓ DESIGN，到 GATE_DESIGN 门禁块才 end_turn", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const r = await h.promptText(sessionId, "加登录页");
    expect(r.stopReason).toBe("end_turn");
    expect(h.updates.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true);
    const text = h.textChunks();
    expect(text).toContain("路线 feature");
    expect(text).toContain("✓ CLARIFY");
    expect(text).toContain("✓ DESIGN");
    expect(text).toContain("⏸ GATE GATE_DESIGN");
    expect(text).toContain("design.md");
    expect(text).not.toMatch(/\x1b/);
    expect(h.agent.sessions.get(sessionId)?.conversation.phase).toBe("gate");
    const runs = await createFsLedger().listRuns(project);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "gate", currentState: "GATE_DESIGN", tier: "t1", title: "加登录页" });
  });

  it("⑫ t0「补一个测试」：短链 IMPLEMENT→VERIFY 到 GATE_MR 门禁块 end_turn；run.json tier=t0", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const r = await h.promptText(sessionId, "补一个测试");
    expect(r.stopReason).toBe("end_turn");
    const text = h.textChunks();
    expect(text).toContain("GATE_MR");
    expect(text).not.toContain("GATE_DESIGN"); // 短链无设计门禁
    expect(text).toContain("✓ VERIFY");
    const runs = await createFsLedger().listRuns(project);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ tier: "t0", status: "gate", currentState: "GATE_MR" });
  });

  it("⑬ 流式叙事的结尾 yaml 结果块不入消息流：「结果」可见、「```yaml」不可见", async () => {
    const { project } = makeToyRepo();
    const base = createScriptedRunner();
    const runner: StepRunner = {
      ...base,
      async run(spec, onEvent) {
        return base.run(spec, (e: StepEvent) => onEvent(e.type === "text" ? { type: "text", delta: "结果\n```yaml\nok: true\n```" } : e));
      },
    };
    const classify: RouteRequestClassify = async () => ({ path: "research", tier: "t1", waive: false, title: "看看现状", reason: "调研", by: "model" });
    h = await connectAcp({ home: mkd("home"), classify, bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const r = await h.promptText(sessionId, "看看现状");
    expect(r.stopReason).toBe("end_turn");
    const text = h.textChunks();
    expect(text).toContain("结果");
    expect(text).not.toContain("```yaml");
    expect(text).not.toContain("ok: true");
    expect(text).toContain("✔ 完成");
  });

  it("⑭ IMPLEMENT 工具事件→tool_call/tool_call_update：edit 的 locations 为 worktree 绝对路径与显示 diff；bash 内容含真实输出", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    expect((await h.promptText(sessionId, "补一个测试")).stopReason).toBe("end_turn");
    const [run] = await createFsLedger().listRuns(project);
    const calls = h.updates.filter(isToolCall);
    const edit = calls.find((u) => u.name === "edit");
    expect(edit).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "IMPLEMENT:c1", kind: "edit", status: "in_progress", title: "test.js" });
    expect(edit?.locations).toEqual([{ path: join(project, ".worktrees", run.id, "test.js") }]);
    const bash = calls.find((u) => u.name === "bash");
    expect(bash).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "IMPLEMENT:c2", kind: "execute", title: "$ node test.js" });
    const updates = h.updates.filter(isToolUpdate);
    const editEnd = updates.find((u) => u.toolCallId === "IMPLEMENT:c1");
    expect(editEnd).toMatchObject({ status: "completed", content: [{ type: "content", content: { type: "text", text: "+console.log('pass')" } }] });
    const bashEnd = updates.find((u) => u.toolCallId === "IMPLEMENT:c2");
    expect(bashEnd?.status).toBe("completed");
    expect(bashEnd?.content?.[0]).toMatchObject({ type: "content", content: { type: "text", text: "pass" } });
    // 工具开始先于结束、且都在门禁块之前（事件序即帧序）
    const idx = (u: SessionUpdate) => h!.updates.indexOf(u);
    expect(idx(edit!)).toBeLessThan(idx(editEnd!));
    expect(idx(bashEnd!)).toBeLessThan(h.updates.findIndex((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("GATE_MR")));
  });
});
