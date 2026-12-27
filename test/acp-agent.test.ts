// ACP agent 协议面（契约 29 · T1/T2/T3/T4）：握手/会话/欢迎/无凭证指引/stdout 零写入（T1）；engine.start 接线 + 引擎事件→session/update（T2）；
// 门禁 a/c/r/p 作答、回合挂到下一停点、GATE_MR 批准到 ✔ / reject 终止（T3）；❓ 作答、cancel 四相位、「继续」续跑、/genpi-stop、/genpi log（T4）；
// 回合打开期输入护栏：run 期 prompt=steering 立即 end_turn、routing 期入队、新需求优先跨进程自动搁置、GenpiActiveRunError 提示（T5）；
// chat 只读直答：流式回答 / 升级工具提示 / 0 前缀 / 粘性续答 / 流式期 cancel 与入队补发 / 生产会话工厂钉工具白名单（T6）；
// 连接关闭：活跃 run ≤2s 置 stopped / chat 会话 abort+dispose / 不发恢复序列、处理器抛错落 crash 日志（T7）
// ——SDK 进程内直连，零模型零凭证。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { bootstrap } from "../src/engine/bootstrap";
import { createFsLedger } from "../src/engine/ledger";
import { threadDir } from "../src/engine/threads";
import { isTuiStarted } from "../src/safety";
import { artifactPreview } from "../src/tui/app";
import { createPiChatSession, type RouteRequestClassify } from "../src/acp/acp";
import type { ChatSessionFactory } from "../src/acp/conversation";
import { chatToolPolicy } from "../src/router";
import type { StepEvent, StepRunner } from "../src/types";
import { cleanupTestDirs, connectAcp, createFakeChat, createScriptedRunner, makeToyRepo, mkd, shCapture, textChunks, waitFor, type AcpHarness } from "./acp-harness";

const isToolCall = (u: SessionUpdate): u is SessionUpdate & { sessionUpdate: "tool_call" } => u.sessionUpdate === "tool_call";
const isToolUpdate = (u: SessionUpdate): u is SessionUpdate & { sessionUpdate: "tool_call_update" } => u.sessionUpdate === "tool_call_update";
/** 注入脚本化 runner 的 bootstrap：工作路径用例零模型零凭证（真写文件/真跑命令/真提交） */
const scripted = (runner: StepRunner) => (o: Parameters<typeof bootstrap>[0]) => bootstrap({ ...o, runner });

let h: AcpHarness | null = null;
let stdoutSpy: MockInstance<typeof process.stdout.write>;
beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, "write"); // ⑨：acp 路径禁 console.log——stdout 只许协议帧（进程内直连应为零写入）
});
afterEach(async () => {
  await h?.close(); // 等收尾落账（停活跃 run）后再清理目录——否则 engine.stop 读到已删的 run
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
    const runner = createScriptedRunner({ hangAt: "RESEARCH" });
    const { engine } = bootstrap({ projectRoot: project, home, runner, ask: async () => "好" });
    const started = engine.start("research", "要不要上 SSR");
    const runsRoot = join(project, ".genpi", "runs");
    await waitFor(() => runner.calls.some((c) => c.state === "RESEARCH")); // 步骤已在跑（drive 已登记）：stop 才中断它，而非被 start 随后的写入覆盖回 active
    const runId = readdirSync(runsRoot, { withFileTypes: true }).find((d) => d.isDirectory())!.name; // active.lock 是文件不计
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
    expect(h.textChunks()).toContain("GATE_REQ"); // 契约 41：第一道门 = 需求确认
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
    expect(text).toContain("⏸ GATE GATE_REQ"); // 契约 41：需求确认门先于设计
    expect(text).not.toMatch(/\x1b/);
    expect(h.agent.sessions.get(sessionId)?.conversation?.phase).toBe("gate");
    const runs = await createFsLedger().listRuns(project);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "gate", currentState: "GATE_REQ", tier: "t1", title: "加登录页" }); // 契约 41：需求确认门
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

describe("ACP agent（T3 门禁作答到 MR）", () => {
  const t1 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t1", waive: false, title, reason: "新功能", by: "model" });
  const t0 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t0", waive: false, title, reason: "微改动", by: "model" });
  /** 步骤自报用量：run_done 才会带「全程」总账（引擎仅在 result.usage 存在时聚合） */
  const withUsage = (base: StepRunner): StepRunner => ({
    ...base,
    async run(spec, onEvent) {
      const r = await base.run(spec, onEvent);
      return r.ok ? { ...r, usage: { input: 1200, output: 300 } } : r;
    },
  });
  /** prompt 一条需求到首个门禁（回合 end_turn + 相位 gate），返回 runId */
  async function toFirstGate(sessionId: string, text: string): Promise<string> {
    expect((await h!.promptText(sessionId, text)).stopReason).toBe("end_turn");
    expect(h!.agent.sessions.get(sessionId)?.conversation?.phase).toBe("gate");
    const project = h!.agent.sessions.get(sessionId)!.projectRoot;
    const [run] = await createFsLedger().listRuns(project);
    return run.id;
  }
  const historyOf = (project: string, runId: string): string => readFileSync(join(project, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
  const runJson = (project: string, runId: string): { status: string; currentState: string; budget: Record<string, number>; threadId?: string } =>
    JSON.parse(readFileSync(join(project, ".genpi", "runs", runId, "run.json"), "utf8"));
  /** 本次回合期间新增的消息 chunk（prompt 应答返回时停点消息必已在 updates 中：先发消息再 end_turn） */
  const turnText = (before: number): string => textChunks(h!.updates.slice(before));

  it("⑮ GATE_DESIGN prompt「a」：台账 gate_approve；回合保持打开至 GATE_MR 门禁块才 end_turn", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const runId = await toFirstGate(sessionId, "加登录页");
    await h.promptText(sessionId, "a"); // 契约 41：GATE_REQ 需求确认 → 停 GATE_DESIGN
    const before = h.updates.length;
    const r = await h.promptText(sessionId, "a");
    expect(r.stopReason).toBe("end_turn");
    const text = turnText(before);
    expect(text).toContain("✓ PLAN");
    expect(text).toContain("✓ IMPLEMENT");
    expect(text).toContain("✓ VERIFY");
    expect(text).toContain("⏸ GATE GATE_MR"); // 批准后一路跑到 MR 门禁才结算回合
    expect(historyOf(project, runId)).toContain('"event":"gate_approve"');
    expect(runJson(project, runId)).toMatchObject({ status: "gate", currentState: "GATE_MR" });
    expect(h.agent.sessions.get(sessionId)?.conversation?.phase).toBe("gate");
  });

  it("⑮b 门禁 prompt「s」：搁置（run → stopped 可续）——不入 decide（无 gate_approve；未知 kind 曾会落 approve 分支，交互 P0）", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const runId = await toFirstGate(sessionId, "加登录页");
    const r = await h.promptText(sessionId, "s");
    expect(r.stopReason).toBe("end_turn");
    expect(runJson(project, runId)).toMatchObject({ status: "stopped", currentState: "GATE_REQ" }); // 契约 41：第一道门 = 需求确认
    const hist = historyOf(project, runId);
    expect(hist).toContain('"event":"stopped"');
    expect(hist).not.toContain('"event":"gate_approve"'); // 决不落 decide：漏过去就是误合并
    expect(h.agent.sessions.get(sessionId)?.conversation?.phase).toBe("idle");
  });

  it("⑯ prompt「c 补时区」：回 DESIGN 重跑再到 GATE_DESIGN；history 含 gate_request_changes + 意见；budget 不扣", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const runId = await toFirstGate(sessionId, "加登录页");
    await h.promptText(sessionId, "a"); // 契约 41：GATE_REQ 需求确认 → 停 GATE_DESIGN
    const before = h.updates.length;
    const r = await h.promptText(sessionId, "c 补时区");
    expect(r.stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("⏸ GATE GATE_DESIGN"); // 再次停在设计门禁
    const history = historyOf(project, runId);
    expect(history).toContain('"event":"gate_request_changes"');
    expect(history).toContain('"note":"补时区"');
    expect(history).not.toContain("step_fail"); // 人工反馈≠失败
    expect(history.match(/"from":"DESIGN","to":"CRITIC","event":"step_ok"/g)).toHaveLength(2); // DESIGN 真重跑了一次（契约 35：DESIGN 后经 CRITIC 评审）
    expect(history.match(/"from":"CRITIC","to":"GATE_DESIGN","event":"step_ok"/g)).toHaveLength(2);
    const run = runJson(project, runId);
    expect(run).toMatchObject({ status: "gate", currentState: "GATE_DESIGN" });
    for (const v of Object.values(run.budget)) expect(v).toBe(3);
  });

  it("⑰ prompt「p」：预览消息 = artifactPreview 输出（design.md 头部）；仍处 gate；end_turn", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const runId = await toFirstGate(sessionId, "加登录页");
    await h.promptText(sessionId, "a"); // 契约 41：GATE_REQ 需求确认 → 停 GATE_DESIGN（预览 design.md）
    const before = h.updates.length;
    const r = await h.promptText(sessionId, "p");
    expect(r.stopReason).toBe("end_turn");
    const text = turnText(before);
    const run = runJson(project, runId);
    expect(run.threadId).toBeTruthy(); // ACP 与 TUI 同一需求线模型：产物落 .genpi/threads/<id>/
    expect(text).toBe(artifactPreview(project, join(threadDir(project, run.threadId as string), "design.md")));
    expect(text).toContain("# 设计");
    expect(h.agent.sessions.get(sessionId)?.conversation?.phase).toBe("gate");
    expect(runJson(project, runId).status).toBe("gate");
  });

  it("⑱ prompt「再想想」（非法输入）：a/c/r/p 用法提示；门禁状态不变", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const runId = await toFirstGate(sessionId, "加登录页");
    const before = h.updates.length;
    const r = await h.promptText(sessionId, "再想想");
    expect(r.stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("a 批准");
    expect(runJson(project, runId)).toMatchObject({ status: "gate", currentState: "GATE_REQ" }); // 契约 41：第一道门 = 需求确认
    expect(h.agent.sessions.get(sessionId)?.conversation?.phase).toBe("gate");
  });

  it("⑲ GATE_MR prompt「a」：push 分支 + ✔ 消息含全程用量；run done；主树零污染", async () => {
    const { project, bare } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(withUsage(createScriptedRunner())) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const runId = await toFirstGate(sessionId, "补一个测试");
    const before = h.updates.length;
    const r = await h.promptText(sessionId, "a");
    expect(r.stopReason).toBe("end_turn");
    const text = turnText(before);
    expect(text).toContain("✔");
    expect(text).toContain("全程");
    expect(runJson(project, runId).status).toBe("done");
    expect(historyOf(project, runId)).toContain("push_");
    expect(shCapture("git status --porcelain --untracked-files=no", project).out).toBe(""); // 契约 5
    expect(shCapture("git branch --list", bare).out).toContain(`feature/${runId}`);
    expect(h.agent.sessions.get(sessionId)?.conversation?.phase).toBe("idle");
  });

  it("⑳ GATE_MR prompt「r」：人工终止；run rejected；end_turn", async () => {
    const { project, bare } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const runId = await toFirstGate(sessionId, "补一个测试");
    const before = h.updates.length;
    const r = await h.promptText(sessionId, "r");
    expect(r.stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("人工终止");
    expect(runJson(project, runId).status).toBe("rejected");
    expect(historyOf(project, runId)).toContain('"event":"gate_reject"');
    expect(shCapture("git branch --list", bare).out).not.toContain(`feature/${runId}`); // 终止不 push
    expect(h.agent.sessions.get(sessionId)?.conversation?.phase).toBe("idle");
  });
});

describe("ACP agent（T4 提问/中断/续跑/废弃/日志）", () => {
  const t1 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t1", waive: false, title, reason: "新功能", by: "model" });
  const t0 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t0", waive: false, title, reason: "微改动", by: "model" });
  const turnText = (before: number): string => textChunks(h!.updates.slice(before));
  const phaseOf = (sessionId: string): string | undefined => h!.agent.sessions.get(sessionId)?.conversation?.phase;
  const notifyCancel = (sessionId: string): Promise<void> => h!.clientConn.agent.notify("session/cancel", { sessionId });
  const runJson = (project: string, runId: string): { status: string; currentState: string; budget: Record<string, number> } =>
    JSON.parse(readFileSync(join(project, ".genpi", "runs", runId, "run.json"), "utf8"));
  /** t0 跑到 IMPLEMENT 挂起后以 /genpi-stop 搁置：两条回合均 end_turn、⏹ 人工废弃、run stopped（㉕）；㉖ 接着查日志 */
  async function stopDuringImplement(): Promise<{ project: string; runId: string; sessionId: string }> {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner({ hangAt: "IMPLEMENT" });
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const a = h.promptText(sessionId, "补一个测试");
    await waitFor(() => runner.calls.some((c) => c.state === "IMPLEMENT"));
    const before = h.updates.length;
    const b = await h.promptText(sessionId, "/genpi-stop");
    expect(b.stopReason).toBe("end_turn"); // /genpi-stop 自己的回合：stop 完即结束
    expect((await a).stopReason).toBe("end_turn"); // 被搁置的回合由 run_stopped 结算（非 cancel：用户语义是「废弃」不是「中断」）
    expect(turnText(before)).toContain("⏹ 人工废弃（台账已存，可「继续」续跑）");
    const [run] = await createFsLedger().listRuns(project);
    expect(run.status).toBe("stopped");
    expect(phaseOf(sessionId)).toBe("idle");
    return { project, runId: run.id, sessionId };
  }

  it("㉑ ❓ 作答：CLARIFY 提问 → ❓ 消息 + 回合 end_turn（相位 awaiting-answer）；回复「只要邮箱」→ 携答案续跑到 GATE_DESIGN，不再问；budget 不扣", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner({ question: true });
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const r = await h.promptText(sessionId, "加登录页");
    expect(r.stopReason).toBe("end_turn");
    const text = h.textChunks();
    expect(text).toContain("❓ 要手机号登录吗？");
    expect(text).toContain("直接回复本消息即可");
    expect(phaseOf(sessionId)).toBe("awaiting-answer");
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "只要邮箱")).stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("⏸ GATE GATE_REQ"); // 契约 41：需求确认门
    expect(turnText(before)).not.toContain("❓"); // 已答的问题不再问
    const [run] = await createFsLedger().listRuns(project);
    expect(runJson(project, run.id).currentState).toBe("GATE_REQ");
    for (const v of Object.values(runJson(project, run.id).budget)) expect(v).toBe(3);
    const clarify = runner.calls.filter((c) => c.state === "CLARIFY");
    expect(clarify).toHaveLength(2); // 问→答→重跑 CLARIFY（Q&A 重试）
    expect(clarify[1].instruction).toContain("A:只要邮箱");
  });

  it("㉒ IMPLEMENT 进行中 session/cancel：步骤中断、run stopped、回合 cancelled + ⏹ 用户中断；随后「继续」从台账续跑到 GATE_MR（同一 run）", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner({ hangAt: "IMPLEMENT" });
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const p = h.promptText(sessionId, "补一个测试");
    await waitFor(() => runner.calls.some((c) => c.state === "IMPLEMENT"));
    await notifyCancel(sessionId);
    const r = await p;
    expect(r.stopReason).toBe("cancelled");
    expect(h.textChunks()).toContain("⏹ 用户中断（台账已存，可「继续」续跑）");
    const [run] = await createFsLedger().listRuns(project);
    expect(run).toMatchObject({ status: "stopped", currentState: "IMPLEMENT" });
    expect(phaseOf(sessionId)).toBe("idle");
    runner.release(); // 放行：续跑后的 IMPLEMENT 不再挂起
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "继续")).stopReason).toBe("end_turn");
    const text = turnText(before);
    expect(text).toContain(`恢复运行 ${run.id}…`);
    expect(text).toContain("⏸ GATE GATE_MR");
    expect(readdirSync(join(project, ".genpi", "runs"), { withFileTypes: true }).filter((d) => d.isDirectory())).toHaveLength(1); // 续跑不建新 run（active.lock 是文件不计）
    expect(phaseOf(sessionId)).toBe("gate");
  });

  it("㉓ 待答期 session/cancel（无打开回合）：以中断文本作答并中断步骤 → ⏹ 提示、run stopped；「继续」后再次提问", async () => {
    const { project } = makeToyRepo();
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner({ question: true })) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    expect((await h.promptText(sessionId, "加登录页")).stopReason).toBe("end_turn"); // 停在 ❓
    const [run] = await createFsLedger().listRuns(project);
    expect(run.status).toBe("active");
    const before = h.updates.length;
    await notifyCancel(sessionId); // 回合已结束：无 stopReason 可结算，但 run 必须转 stopped
    await h.waitFor(() => phaseOf(sessionId) === "idle");
    expect(turnText(before)).toContain("⏹ 中断当前步骤…（run 保留，可继续或 /genpi-stop 废弃）");
    expect(turnText(before)).toContain("⏹ 用户中断（台账已存，可「继续」续跑）");
    expect(runJson(project, run.id).status).toBe("stopped");
    const before2 = h.updates.length;
    expect((await h.promptText(sessionId, "继续")).stopReason).toBe("end_turn");
    expect(turnText(before2)).toContain("❓ 要手机号登录吗？"); // 中断的提问在续跑时重新提出
    expect(phaseOf(sessionId)).toBe("awaiting-answer");
  });

  it("㉔ 路由期 session/cancel：路由完成后不建 run/chat；回合 cancelled", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner();
    let release!: () => void;
    let classifyCalls = 0;
    const classify: RouteRequestClassify = async () => {
      classifyCalls++;
      await new Promise<void>((r) => (release = r));
      return { path: "feature", tier: "t1", waive: false, title: "加登录页", reason: "新功能", by: "model" };
    };
    h = await connectAcp({ home: mkd("home"), classify, bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const p = h.promptText(sessionId, "加登录页");
    await waitFor(() => classifyCalls === 1);
    expect(phaseOf(sessionId)).toBe("routing");
    const before = h.updates.length;
    await notifyCancel(sessionId);
    release();
    expect((await p).stopReason).toBe("cancelled");
    expect(turnText(before)).not.toContain("路线"); // 取消的路由不进工作路径
    expect(existsSync(join(project, ".genpi", "runs"))).toBe(false);
    expect(runner.calls).toHaveLength(0);
    expect(phaseOf(sessionId)).toBe("idle");
  });

  it("㉕ 运行中 prompt「/genpi-stop」：run 搁置（人工废弃，可「继续」）；两条回合均 end_turn", async () => {
    const { project, runId } = await stopDuringImplement();
    expect(readFileSync(join(project, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8")).toContain('"event":"stopped"');
  });

  it("㉖ /genpi log：📋 <runId> 最近转移（默认 15 行、含 →）；/genpi-log 3 恰 3 行；无 run 的会话提示「还没有任何 run」", async () => {
    const { project, runId, sessionId } = await stopDuringImplement();
    const history = readFileSync(join(project, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8").trim().split("\n");
    expect(history.length).toBeGreaterThan(3);
    const before = h!.updates.length;
    expect((await h!.promptText(sessionId, "/genpi log")).stopReason).toBe("end_turn");
    const lines = turnText(before).split("\n");
    expect(lines[0]).toBe(`📋 ${runId} 最近转移：`);
    expect(lines).toHaveLength(1 + Math.min(15, history.length));
    expect(lines[1]).toMatch(/^\d{2}:\d{2}:\d{2} \S+→\S+ /);
    const before2 = h!.updates.length;
    expect((await h!.promptText(sessionId, "/genpi-log 3")).stopReason).toBe("end_turn");
    const three = turnText(before2).split("\n");
    expect(three[0]).toBe(`📋 ${runId} 最近转移：`);
    expect(three.slice(1)).toHaveLength(3);
    for (const l of three.slice(1)) expect(l).toContain("→");
    // 全新会话（同连接、无 run 的项目）
    const fresh = await h!.newSession(mkd("proj"));
    const before3 = h!.updates.length;
    expect((await h!.promptText(fresh.sessionId, "/genpi log")).stopReason).toBe("end_turn");
    expect(turnText(before3)).toContain("（还没有任何 run）");
  });

  it("㉗ 欢迎期 /genpi-stop：搁置 run 终态丢弃（rejected，不可恢复），「继续」不再指向它", async () => {
    const { project } = makeToyRepo();
    const home = mkd("home");
    // 预置：另一引擎实例在同一项目起 research 并在步骤中搁置（同 ④）
    const runner = createScriptedRunner({ hangAt: "RESEARCH" });
    const { engine } = bootstrap({ projectRoot: project, home, runner, ask: async () => "好" });
    const started = engine.start("research", "要不要上 SSR");
    const runsRoot = join(project, ".genpi", "runs");
    await waitFor(() => runner.calls.some((c) => c.state === "RESEARCH")); // 步骤已在跑（drive 已登记）：stop 才中断它，而非被 start 随后的写入覆盖回 active
    const runId = readdirSync(runsRoot, { withFileTypes: true }).find((d) => d.isDirectory())!.name; // active.lock 是文件不计
    await engine.stop(runId);
    await started;
    let classifyCalls = 0;
    const classify: RouteRequestClassify = async () => {
      classifyCalls++;
      return { path: "research", tier: "t1", waive: false, title: "看看现状", reason: "调研", by: "model" };
    };
    h = await connectAcp({ home, classify, bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    await h!.waitFor(() => h!.textChunks().includes("⏸ 有未完成循环"));
    const before = h!.updates.length;
    expect((await h!.promptText(sessionId, "/genpi-stop")).stopReason).toBe("end_turn");
    expect(turnText(before)).toContain(`🗑 已丢弃搁置 run ${runId}（终态，台账保留不可恢复）`);
    expect(runJson(project, runId).status).toBe("rejected");
    expect(readFileSync(join(project, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8")).toContain('"event":"discarded"');
    // 丢弃后「继续」不再命中 resume：作为普通需求重新路由（不再指向已丢弃 run）
    const before2 = h.updates.length;
    expect((await h.promptText(sessionId, "继续")).stopReason).toBe("end_turn");
    expect(classifyCalls).toBe(1);
    expect(turnText(before2)).not.toContain(`恢复运行 ${runId}`);
    expect((await createFsLedger().listRuns(project)).length).toBeGreaterThan(1);
  });
});

describe("ACP agent（T5 回合打开期间的输入与并发护栏）", () => {
  const t1 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t1", waive: false, title, reason: "新功能", by: "model" });
  const t0 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t0", waive: false, title, reason: "微改动", by: "model" });
  const turnText = (before: number): string => textChunks(h!.updates.slice(before));
  const phaseOf = (sessionId: string): string | undefined => h!.agent.sessions.get(sessionId)?.conversation?.phase;
  /** .genpi/runs 下的 run 目录（active.lock 是文件不计） */
  const runDirs = (project: string): string[] =>
    readdirSync(join(project, ".genpi", "runs"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  /** 回合打开期的输入必须立即结算（Zed「Send Now」不得挂到停点）：100ms 内未返回即判失败 */
  const within100ms = <T,>(p: Promise<T>, what: string): Promise<T> =>
    Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${what}：未立即 end_turn`)), 100))]);

  it("㉘ run 回合打开期收到新 prompt：作为 steering 注入并立即 end_turn（不并发第二 run）；下一 step 边界（VERIFY）指令携带；仅 1 个 run", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner({ hangAt: "IMPLEMENT" });
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const a = h.promptText(sessionId, "补一个测试");
    await waitFor(() => runner.calls.some((c) => c.state === "IMPLEMENT"));
    expect(phaseOf(sessionId)).toBe("run");
    const before = h.updates.length;
    const b = await within100ms(h.promptText(sessionId, "顺便加注释"), "steering");
    expect(b.stopReason).toBe("end_turn");
    expect(turnText(before)).not.toContain("路线"); // 不是第二条需求：无路线消息、不建第二个 run
    runner.release();
    expect((await a).stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("⏸ GATE GATE_MR");
    const verify = runner.calls.find((c) => c.state === "VERIFY");
    expect(verify?.instruction).toContain("顺便加注释"); // 契约 13：steering 在下一 step 边界前置注入
    expect(runDirs(project)).toHaveLength(1);
    expect(phaseOf(sessionId)).toBe("gate");
  });

  it("㉙ routing 期收到新 prompt：入路由缓冲并立即 end_turn（「已记录」提示）；路由完成后首步指令携带；不丢字、不建第二个 run", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner();
    let release!: () => void;
    let classifyCalls = 0;
    const classify: RouteRequestClassify = async () => {
      classifyCalls++;
      await new Promise<void>((r) => (release = r));
      return { path: "feature", tier: "t1", waive: false, title: "加登录页", reason: "新功能", by: "model" };
    };
    h = await connectAcp({ home: mkd("home"), classify, bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const a = h.promptText(sessionId, "加登录页");
    await waitFor(() => classifyCalls === 1);
    expect(phaseOf(sessionId)).toBe("routing");
    const before = h.updates.length;
    const b = await within100ms(h.promptText(sessionId, "加注释"), "routing 期输入");
    expect(b.stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("已记录");
    release();
    expect((await a).stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("⏸ GATE GATE_REQ"); // 契约 41：第一道门 = 需求确认
    expect(runner.calls[0].instruction).toContain("加注释"); // 首步（CLARIFY）指令即携带路由期输入
    expect(classifyCalls).toBe(1); // 入队项随当前路由结果走，不重新路由
    expect(runDirs(project)).toHaveLength(1);
  });

  it("㉚ 新需求优先跨进程：另一引擎实例在同项目的活跃 run 被自动搁置（stopped，台账保留）；新 run 到 GATE_DESIGN；共 2 个 run", async () => {
    const { project } = makeToyRepo();
    const home = mkd("home");
    // 预置：另一引擎实例（模拟 TUI 进程）在同一项目起 feature——feature 链先过 GATE_DESIGN，start 在门禁处返回（status gate，死等 decide）
    const { engine: engine2 } = bootstrap({ projectRoot: project, home, runner: createScriptedRunner(), ask: async () => "好" });
    const oldRunId = await engine2.start("feature", "旧需求"); // 已占位且停在设计门禁
    h = await connectAcp({ home, classify: t1("加登录页"), bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    await h.waitFor(() => h!.textChunks().includes("⏸ 有未完成循环")); // 欢迎期：另一实例的活跃 run 被识别为可续跑
    expect((await h.promptText(sessionId, "加登录页")).stopReason).toBe("end_turn");
    const text = h.textChunks();
    expect(text).toContain("⏹ 新需求优先，自动搁置（台账已存，可「继续」续跑）");
    expect(text).toContain("⏸ GATE GATE_REQ"); // 契约 41：第一道门 = 需求确认
    const runs = await createFsLedger().listRuns(project);
    expect(runs).toHaveLength(2);
    expect(runs.find((r) => r.id === oldRunId)).toMatchObject({ status: "stopped", currentState: "GATE_REQ" });
    expect(readFileSync(join(project, ".genpi", "runs", oldRunId, "phase-history.jsonl"), "utf8")).toContain('"event":"stopped","note":"新需求优先，自动搁置"');
    expect(phaseOf(sessionId)).toBe("gate");
  });

  it("㉛ 单活跃占位被他进程持有（不可接管）：GenpiActiveRunError → 「已有活跃 run」+ 出路提示 + end_turn，请求不 reject、不驱动步骤", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner();
    const held = (o: Parameters<typeof bootstrap>[0]) => {
      const b = bootstrap({ ...o, runner });
      b.ledger.tryAcquireActive = async () => "20260101-feature-other"; // 占位指向他人且仍 active：引擎把本 run 置 stopped 后抛 GenpiActiveRunError
      return b;
    };
    h = await connectAcp({ home: mkd("home"), classify: t1("加登录页"), bootstrap: held });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const r = await h.promptText(sessionId, "加登录页");
    expect(r.stopReason).toBe("end_turn");
    const text = h.textChunks();
    expect(text).toContain("⚠ 已有活跃 run: 20260101-feature-other");
    expect(text).toContain("在它完成后另起需求");
    expect(runner.calls).toHaveLength(0);
    expect(phaseOf(sessionId)).toBe("idle");
    const runs = await createFsLedger().listRuns(project);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("stopped"); // 竞态败者留 resume 出路，不留 active 孤儿
  });
});

describe("ACP agent（T6 chat 只读直答）", () => {
  const chat: RouteRequestClassify = async () => ({ path: "chat", tier: "t1", waive: false, title: "解释代码", reason: "只读问答", by: "model" });
  const phaseOf = (sessionId: string): string | undefined => h!.agent.sessions.get(sessionId)?.conversation?.phase;
  const turnText = (before: number): string => textChunks(h!.updates.slice(before));
  const conversationMd = (project: string): string => join(project, ".genpi", "conversation.md");

  it("㉜ chat 路由：只读会话流式回答 → end_turn；无路线消息、不建 run；conversation.md 落一行直答；工厂收到 cwd=项目根 / agentDir=<home>/.genpi；相位回 idle", async () => {
    const { project } = makeToyRepo();
    const home = mkd("home");
    const { factory, fake } = createFakeChat("你好！");
    let received: { cwd: string; agentDir: string } | undefined;
    const chatSession: ChatSessionFactory = async (o) => {
      received = { cwd: o.cwd, agentDir: o.agentDir };
      return factory(o);
    };
    h = await connectAcp({ home, classify: chat, chatSession });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const before = h.updates.length;
    const r = await h.promptText(sessionId, "这个函数是干嘛的？");
    expect(r.stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("你好！");
    expect(turnText(before)).not.toContain("路线"); // 不是工作路径：无路线消息
    expect(fake.prompts).toEqual(["这个函数是干嘛的？"]);
    expect(await createFsLedger().listRuns(project)).toHaveLength(0);
    expect(existsSync(join(project, ".genpi", "runs"))).toBe(false);
    await waitFor(() => existsSync(conversationMd(project))); // 入史 fire-and-forget（与 TUI 同式）
    expect(readFileSync(conversationMd(project), "utf8")).toContain("- chat [chat/直答] 这个函数是干嘛的");
    expect(received).toEqual({ cwd: project, agentDir: join(home, ".genpi") });
    expect(phaseOf(sessionId)).toBe("idle");
  });

  it("㉝ 升级工具：模型在只读会话内调 start_run → 工具卡上线程（无文件 locations）+「回复「1 加登录页」」提示；end_turn；升级只是提示，不建 run", async () => {
    const { project } = makeToyRepo();
    const { factory } = createFakeChat("这需要改代码才能实现。", { upgrade: { path: "feature", title: "加登录页", reason: "需要改代码" } });
    h = await connectAcp({ home: mkd("home"), classify: chat, chatSession: factory });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "帮我加个登录页")).stopReason).toBe("end_turn");
    const text = turnText(before);
    expect(text).toContain("回复「1 加登录页」");
    expect(text).toContain("需要改代码");
    expect(text).toContain("这需要改代码才能实现"); // 升级提示后模型的收尾说明照常上屏
    const call = h.updates.slice(before).find(isToolCall);
    expect(call).toMatchObject({ name: "start_run", status: "in_progress" });
    expect(call?.locations).toBeUndefined(); // 升级工具的 path 是路线 id，不是文件
    expect(h.updates.slice(before).some(isToolUpdate)).toBe(true);
    expect(await createFsLedger().listRuns(project)).toHaveLength(0); // 开跑与否由用户下一条前缀指令决定
  });

  it("㉞ 「0」前缀：不路由直接只读直答（classify 零调用）；routing.jsonl 记 path=chat；不建 run", async () => {
    const { project } = makeToyRepo();
    const classify = vi.fn(chat);
    const { factory, fake } = createFakeChat("这是工具函数");
    h = await connectAcp({ home: mkd("home"), classify, chatSession: factory });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "0 看看这是啥")).stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("这是工具函数");
    expect(fake.prompts[0]).toBe("看看这是啥");
    expect(classify).not.toHaveBeenCalled();
    const routingPath = join(project, ".genpi", "routing.jsonl");
    await waitFor(() => existsSync(routingPath));
    expect(readFileSync(routingPath, "utf8")).toContain('"path":"chat"');
    expect(await createFsLedger().listRuns(project)).toHaveLength(0);
  });

  it("㊟ 粘性续答：直答后的问句形追问不重路由（classify 仍 1 次）、同一只读会话续答（工厂仅建 1 次、prompts 2 条）、conversation.md 记「续答」", async () => {
    const { project } = makeToyRepo();
    const classify = vi.fn(chat);
    const { factory, fake } = createFakeChat("答");
    let sessions = 0;
    const chatSession: ChatSessionFactory = async (o) => {
      sessions++;
      return factory(o);
    };
    h = await connectAcp({ home: mkd("home"), classify, chatSession });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    expect((await h.promptText(sessionId, "这个函数是干嘛的？")).stopReason).toBe("end_turn");
    // 追问避开交付动词：isQuestionShaped 把「写/改/加…」视为交付意图而退出粘性（与 TUI 同）
    expect((await h.promptText(sessionId, "那它为什么要用可选链？")).stopReason).toBe("end_turn");
    expect(classify).toHaveBeenCalledTimes(1);
    expect(sessions).toBe(1); // 续答复用同一会话：携带上文（ACP 线程无客户端侧历史，上下文须由 agent 自持）
    expect(fake.prompts).toEqual(["这个函数是干嘛的？", "那它为什么要用可选链？"]);
    expect(fake.disposed).toBe(false); // 问答粘性未退出，会话保留
    await waitFor(() => existsSync(conversationMd(project)) && readFileSync(conversationMd(project), "utf8").includes("续答"));
    const conv = readFileSync(conversationMd(project), "utf8");
    expect(conv).toContain("- chat [chat/直答] 这个函数是干嘛的？ → pi 原生会话直答（无产物）");
    expect(conv).toContain("- chat [chat/直答] 那它为什么要用可选链？ → pi 原生会话续答（无产物）");
  });

  it("㊱ chat 流式期：session/cancel 中止会话 → 回合 cancelled；流式期输入入缓冲、回答结束后作为续答补发（同一会话）；会话留到退出问答粘性（前缀工作路径）才 dispose", async () => {
    const { project } = makeToyRepo();
    const { factory, fake } = createFakeChat("", { hang: true });
    h = await connectAcp({ home: mkd("home"), classify: chat, chatSession: factory, bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const a = h.promptText(sessionId, "这个函数是干嘛的？");
    await waitFor(() => fake.prompts.length === 1);
    expect(phaseOf(sessionId)).toBe("routing"); // 路由段未结束（流式期）：输入入缓冲，cancel 目标为 chat 会话
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "还有什么要注意的？")).stopReason).toBe("end_turn"); // 流式期输入立即结算（T5 routing 期入队语义）
    expect(turnText(before)).toContain("已记录");
    await h.clientConn.agent.notify("session/cancel", { sessionId });
    expect((await a).stopReason).toBe("cancelled");
    expect(fake.aborted).toBe(true);
    expect(fake.disposed).toBe(false); // 中断 ≠ 退出粘性：会话保留（TUI 的 ESC 同款——中止流，不销毁 pi 会话）
    expect(phaseOf(sessionId)).toBe("idle");
    await waitFor(() => fake.prompts.length === 2); // 缓冲的追问作为续答补发（同一会话，串行）
    fake.abort(); // 该续答同样挂着：放行（其 prompt 早已 end_turn，无回合待结算）
    const before2 = h.updates.length;
    expect((await h.promptText(sessionId, "1 加登录页")).stopReason).toBe("end_turn");
    expect(turnText(before2)).toContain("⏸ GATE GATE_REQ"); // 契约 41：第一道门 = 需求确认
    expect(fake.disposed).toBe(true); // 退出问答粘性（工作路径）：会话 dispose
    expect(await createFsLedger().listRuns(project)).toHaveLength(1);
  });

  it("㊲ 生产会话工厂 createPiChatSession（真实 pi SDK，无凭证）：激活工具 = chatToolPolicy()（read/grep/find/ls + start_run），不含 bash/edit/write", async () => {
    const { project } = makeToyRepo();
    const s = await createPiChatSession({ cwd: project, agentDir: join(mkd("home"), ".genpi"), onUpgrade: () => {} });
    try {
      const names = [...(s.activeToolNames?.() ?? [])].sort();
      expect(names).toEqual([...chatToolPolicy()].sort());
      for (const t of ["bash", "edit", "write"]) expect(names).not.toContain(t);
    } finally {
      s.dispose();
    }
  });

  // spec 清单外补充（自审）：只读会话建不起来（SDK 故障 / 模型不可用）时回合必须以 ⚠ + end_turn 结算，且不得建立问答粘性
  // （否则后续追问全被导向续答、反复失败）——结算责任收敛在 chatTurn 自身，不依赖调用方
  it("chat 会话工厂抛错：⚠ 自报 + end_turn（请求不 reject、不悬挂）；不建立问答粘性——下一问句重新路由而非续答", async () => {
    const { project } = makeToyRepo();
    const classify = vi.fn(chat);
    const chatSession: ChatSessionFactory = async () => {
      throw new Error("boom");
    };
    h = await connectAcp({ home: mkd("home"), classify, chatSession });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "这个函数是干嘛的？")).stopReason).toBe("end_turn");
    expect(turnText(before)).toContain("⚠ Error: boom"); // 与 TUI 同式 ⚠ ${String(e)}
    expect(phaseOf(sessionId)).toBe("idle");
    const before2 = h.updates.length;
    expect((await h.promptText(sessionId, "那它为什么要用可选链？")).stopReason).toBe("end_turn");
    expect(turnText(before2)).toContain("⚠ Error: boom");
    expect(classify).toHaveBeenCalledTimes(2); // 粘性未建立：追问走正常路由（再试建会话）
  });
});

describe("ACP agent（T7 连接关闭与崩溃可观测）", () => {
  const t0 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t0", waive: false, title, reason: "微改动", by: "model" });
  const chat: RouteRequestClassify = async () => ({ path: "chat", tier: "t1", waive: false, title: "解释代码", reason: "只读问答", by: "model" });
  const historyOf = (project: string, runId: string): string => readFileSync(join(project, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
  /** 连接关闭后客户端侧即拒绝挂起的 session/prompt（SDK pendingResponses 以关闭原因 reject）：先挂 catch 防未处理拒绝，再断言 */
  const settle = async (p: Promise<{ stopReason: string }>): Promise<void> => {
    p.catch(() => {});
    await expect(p).rejects.toThrow(/closed/);
  };

  it("㊳ IMPLEMENT 进行中连接关闭（stdin EOF 等价）：活跃 run ≤2s 置 stopped（原因「ACP 连接关闭」）、会话表清空、回合不悬挂；isTuiStarted false（不发恢复序列）", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner({ hangAt: "IMPLEMENT" });
    h = await connectAcp({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const p = h.promptText(sessionId, "补一个测试");
    await waitFor(() => runner.calls.some((c) => c.state === "IMPLEMENT"));
    const [run] = await createFsLedger().listRuns(project);
    const status = (): string => JSON.parse(readFileSync(join(project, ".genpi", "runs", run.id, "run.json"), "utf8")).status;
    expect(status()).toBe("active");
    const t = Date.now();
    h.agentConn.close();
    await h.clientConn.closed;
    await settle(p);
    await waitFor(() => status() === "stopped", 2000); // ≤2s：超时即失败
    expect(Date.now() - t).toBeLessThanOrEqual(2000);
    expect(historyOf(project, run.id)).toContain('"event":"stopped","note":"ACP 连接关闭"');
    // runAcpMode 的退出保证：conn.closed 之后等 closeAll 完成即见 run 已 stopped（exit 0 之前收尾已落账，无需轮询）
    await h.agent.closeAll("ACP 连接关闭");
    expect(status()).toBe("stopped");
    expect(h.agent.sessions.size).toBe(0);
    expect(isTuiStarted()).toBe(false);
    h = null; // 已关
  });

  it("㊴ chat 流式期连接关闭：只读会话 abort + dispose（回合不悬挂）；会话表清空", async () => {
    const { project } = makeToyRepo();
    const { factory, fake } = createFakeChat("", { hang: true });
    h = await connectAcp({ home: mkd("home"), classify: chat, chatSession: factory });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const p = h.promptText(sessionId, "这个函数是干嘛的？");
    await waitFor(() => fake.prompts.length === 1);
    expect(fake.disposed).toBe(false);
    h.agentConn.close();
    await h.clientConn.closed;
    await settle(p);
    expect(fake.aborted).toBe(true);
    expect(fake.disposed).toBe(true);
    expect(h.agent.sessions.size).toBe(0);
    await h.agent.closeAll("ACP 连接关闭"); // 幂等：再次调用立即返回（不重复 dispose、不抛）
    h = null; // 已关
  });

  it("㊵ 处理器抛错：请求 reject（JSON-RPC 内部错误，不悬挂）+ crash 日志 <home>/.genpi/logs/crash-*-acp.log 含 boom", async () => {
    const home = mkd("home");
    h = await connectAcp({ home, bootstrap: () => { throw new Error("boom"); } });
    await h.initialize();
    await expect(h.newSession(mkd("proj"))).rejects.toMatchObject({ code: -32603 });
    const logs = join(home, ".genpi", "logs");
    expect(existsSync(logs)).toBe(true);
    const file = readdirSync(logs).find((f) => /^crash-.*-acp\.log$/.test(f));
    expect(file).toBeDefined();
    expect(readFileSync(join(logs, file!), "utf8")).toContain("boom");
  });
});

describe("ACP agent（回合结算归属：并发的 chat 回合 / 缓冲补发与工作回合互不误结算）", () => {
  const chat: RouteRequestClassify = async () => ({ path: "chat", tier: "t1", waive: false, title: "解释代码", reason: "只读问答", by: "model" });
  const phaseOf = (sessionId: string): string | undefined => h!.agent.sessions.get(sessionId)?.conversation?.phase;
  const turnText = (before: number): string => textChunks(h!.updates.slice(before));
  /** 回合结算探针：done 在响应到达后（微任务冲刷后）为真 */
  const track = (p: Promise<{ stopReason: string }>): { p: Promise<{ stopReason: string }>; done: boolean } => {
    const t = { p, done: false };
    p.then(() => (t.done = true), () => (t.done = true));
    return t;
  };
  /** 负向断言前的静置：SDK 的响应投递按消息逐任务推进，提前结算的响应要过几个任务才到客户端 */
  const settleSoon = (): Promise<void> => new Promise((r) => setTimeout(r, 60));

  it("㊻ 粘性续答流式期 Send Now 追问：排队的续答回合由自己的回答结算——Q2 结算不连带 Q3；Q3 的响应不早于其首帧", async () => {
    const { project } = makeToyRepo();
    const { factory, fake } = createFakeChat("答", { gated: true });
    h = await connectAcp({ home: mkd("home"), classify: chat, chatSession: factory });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const q1 = h.promptText(sessionId, "这个函数是干嘛的？");
    await waitFor(() => fake.prompts.length === 1);
    fake.release(); // Q1 回答完毕 → 进入问答粘性
    expect((await q1).stopReason).toBe("end_turn");
    const q2 = track(h.promptText(sessionId, "那它为什么要用可选链？"));
    await waitFor(() => fake.prompts.length === 2); // Q2 流式中（首帧已发）
    const q3 = track(h.promptText(sessionId, "它和可选链是什么关系？"));
    await settleSoon();
    expect(q3.done).toBe(false); // 排队中：尚未开始回答
    fake.release(); // Q2 回答完毕
    expect((await q2.p).stopReason).toBe("end_turn");
    await waitFor(() => fake.prompts.length === 3); // Q3 开始回答（首帧已发）
    await settleSoon();
    expect(q3.done).toBe(false); // Q3 的回合由 Q3 自己的回答结算——不随 Q2 结算
    fake.release();
    expect((await q3.p).stopReason).toBe("end_turn");
    expect(phaseOf(sessionId)).toBe("idle");
  });

  it("㊼ 粘性续答流式期 Send Now「1 加登录页」：在途 chat 回合以 cancelled 结算并 dispose 会话；工作回合保持打开到停点（不被 chat 收尾提前结算）", async () => {
    const { project } = makeToyRepo();
    const { factory, fake } = createFakeChat("答", { gated: true });
    const runner = createScriptedRunner({ hangAt: "DESIGN" });
    h = await connectAcp({ home: mkd("home"), classify: chat, chatSession: factory, bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const q1 = h.promptText(sessionId, "这个函数是干嘛的？");
    await waitFor(() => fake.prompts.length === 1);
    fake.release(); // Q1 回答完毕 → 进入问答粘性
    expect((await q1).stopReason).toBe("end_turn");
    const q2 = h.promptText(sessionId, "那它为什么要用可选链？");
    await waitFor(() => fake.prompts.length === 2);
    const work = track(h.promptText(sessionId, "1 加登录页"));
    expect((await q2).stopReason).toBe("cancelled"); // 工作路径退出问答粘性：在途续答作废
    expect(fake.disposed).toBe(true);
    // 契约 41：CLARIFY 后停在 GATE_REQ（需求确认）——不再到达 DESIGN 挂点
    await waitFor(() => phaseOf(sessionId) === "gate");
    expect((await work.p).stopReason).toBe("end_turn"); // 停点即结算
    expect(runner.calls.some((c) => c.state === "CLARIFY")).toBe(true);
    expect(turnText(0)).toContain("⏸ GATE GATE_REQ");
    expect(phaseOf(sessionId)).toBe("gate");
  });

  it("㊽ 粘性续答流式期（有排队追问）session/cancel：只结算流式中的回合（cancelled）；排队的追问照常作答并以 end_turn 结算", async () => {
    const { project } = makeToyRepo();
    const { factory, fake } = createFakeChat("答", { gated: true });
    h = await connectAcp({ home: mkd("home"), classify: chat, chatSession: factory });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const q1 = h.promptText(sessionId, "这个函数是干嘛的？");
    await waitFor(() => fake.prompts.length === 1);
    fake.release(); // Q1 回答完毕 → 进入问答粘性
    expect((await q1).stopReason).toBe("end_turn");
    const q2 = h.promptText(sessionId, "那它为什么要用可选链？");
    await waitFor(() => fake.prompts.length === 2);
    const q3 = track(h.promptText(sessionId, "它和可选链是什么关系？"));
    await settleSoon();
    expect(q3.done).toBe(false);
    await h.clientConn.agent.notify("session/cancel", { sessionId });
    expect((await q2).stopReason).toBe("cancelled");
    expect(fake.aborted).toBe(true);
    await waitFor(() => fake.prompts.length === 3); // 排队的追问照常开始（首帧已发）
    await settleSoon();
    expect(q3.done).toBe(false); // 取消只属于流式中的那一回合
    fake.release();
    expect((await q3.p).stopReason).toBe("end_turn");
  });

  it("㊾ 工作路径路由期 Send Now「0 看看这是啥」：嵌套于在途 run 的只读直答结束后相位仍为 gate（事件为准），「a」可批准到 ✔", async () => {
    const { project } = makeToyRepo();
    const runner = createScriptedRunner({ hangAt: "VERIFY" });
    let releaseClassify!: () => void;
    let classifyCalls = 0;
    const classify: RouteRequestClassify = async () => {
      classifyCalls++;
      if (classifyCalls === 1) await new Promise<void>((r) => (releaseClassify = r));
      return { path: "feature", tier: "t0", waive: false, title: "补一个测试", reason: "微改动", by: "model" };
    };
    const { factory, fake } = createFakeChat("这是工具函数", { gated: true });
    h = await connectAcp({ home: mkd("home"), classify, chatSession: factory, bootstrap: scripted(runner) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const work = track(h.promptText(sessionId, "补一个测试"));
    await waitFor(() => classifyCalls === 1);
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "0 看看这是啥")).stopReason).toBe("end_turn"); // routing 期入队
    expect(turnText(before)).toContain("已记录");
    releaseClassify();
    await waitFor(() => fake.prompts.length === 1); // 带前缀的入队项重新路由 → 嵌套于在途 run 的只读直答开始
    expect(phaseOf(sessionId)).toBe("run");
    expect(work.done).toBe(false);
    await waitFor(() => runner.calls.some((c) => c.state === "VERIFY"));
    runner.release();
    expect((await work.p).stopReason).toBe("end_turn");
    expect(h.textChunks()).toContain("⏸ GATE GATE_MR");
    expect(phaseOf(sessionId)).toBe("gate");
    expect(fake.disposed).toBe(false); // 嵌套直答仍在流式
    fake.release();
    const convMd = join(project, ".genpi", "conversation.md");
    await waitFor(() => existsSync(convMd) && readFileSync(convMd, "utf8").includes("看看这是啥")); // 嵌套直答收尾
    expect(phaseOf(sessionId)).toBe("gate"); // 不被 chat 收尾改写
    const before2 = h.updates.length;
    expect((await h.promptText(sessionId, "a")).stopReason).toBe("end_turn");
    expect(turnText(before2)).toContain("✔");
    const [run] = await createFsLedger().listRuns(project);
    expect(run.status).toBe("done");
  });

  it("㊿ 路由透传 models.router（与 TUI 同式）：<home>/.genpi/settings.json 配 models.router 后 classify 收到 opts.model", async () => {
    const { project } = makeToyRepo();
    const home = mkd("home");
    mkdirSync(join(home, ".genpi"), { recursive: true });
    writeFileSync(join(home, ".genpi", "settings.json"), JSON.stringify({ models: { router: "openai/gpt-4o-mini" } }));
    const seen: ({ model?: string } | undefined)[] = [];
    const classify: RouteRequestClassify = async (_text, _ctx, opts) => {
      seen.push(opts);
      return { path: "research", tier: "t1", waive: false, title: "看看现状", reason: "调研", by: "model" };
    };
    h = await connectAcp({ home, classify, bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    expect((await h.promptText(sessionId, "看看现状")).stopReason).toBe("end_turn");
    expect(seen[0]?.model).toBe("openai/gpt-4o-mini");
  });

  // spec 清单外补充（自审）：直答流式期入队的带前缀项在连接关闭后的 chat 收尾里补发——不得在已关闭的连接上另起 run（孤儿 active 占位）
  it("直答流式期入队「1 加登录页」后连接关闭：会话 dispose、不建 run（缓冲补发不越过关闭）", async () => {
    const { project } = makeToyRepo();
    const { factory, fake } = createFakeChat("答", { gated: true });
    h = await connectAcp({ home: mkd("home"), classify: chat, chatSession: factory, bootstrap: scripted(createScriptedRunner()) });
    await h.initialize();
    const { sessionId } = await h.newSession(project);
    const q1 = h.promptText(sessionId, "这个函数是干嘛的？");
    q1.catch(() => {}); // 连接关闭后客户端侧拒绝挂起的 prompt（SDK pendingResponses 以关闭原因 reject）
    await waitFor(() => fake.prompts.length === 1);
    const before = h.updates.length;
    expect((await h.promptText(sessionId, "1 加登录页")).stopReason).toBe("end_turn"); // 直答流式期（相位 routing）入队
    expect(turnText(before)).toContain("已记录");
    h.agentConn.close();
    await h.clientConn.closed;
    await settleSoon();
    expect(fake.disposed).toBe(true);
    expect(existsSync(join(project, ".genpi", "runs"))).toBe(false);
    h = null; // 已关
  });
});
