// ACP 真传输 E2E（契约 29 · T8）：createAcpApp(fake deps) 经 SDK ndJsonStream 接内存字节流（PassThrough 对），脚本化 ACP 客户端（acp.client）
// 跑通 T0 短链到 MR 与「中断→继续」——与 Zed 拉起 `genpi acp` 的 stdio 形态走同一条 NDJSON 编解码路径（acp-agent.test 的进程内直连不经传输层）。
// 钉住线上事实：stdout 每行皆 JSON-RPC、无 ANSI；每条 session/update 的 sessionId 一致且与客户端 SDK 投递的 update 逐条对应；prompt 响应帧携 stopReason。
// 零模型零凭证。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable, Transform, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { createAcpApp, type AcpAgent, type AcpDeps, type RouteRequestClassify } from "../src/acp/acp";
import { bootstrap } from "../src/engine/bootstrap";
import { createFsLedger } from "../src/engine/ledger";
import type { StepRunner } from "../src/types";
import { cleanupTestDirs, createScriptedRunner, makeToyRepo, mkd, shCapture, waitFor } from "./acp-harness";

/** 一条 JSON-RPC 线上帧（agent → client 原始字节逐行解析） */
interface WireFrame {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: { sessionId?: string; update?: acp.SessionUpdate };
  result?: { stopReason?: string };
}

/** fake-zed：经 ndJsonStream 字节流连接 agent（agent 写 a2c、读 c2a；客户端写 c2a、读 a2c）；a2c 原始字节留证 */
interface Zed {
  agent: AcpAgent;
  conn: acp.ClientConnection;
  /** 客户端 SDK 投递的 session/update（update 字段） */
  updates: acp.SessionUpdate[];
  /** 本连接期间客户端发出的 session/prompt 条数 */
  prompts: number;
  promptText(sessionId: string, text: string): Promise<acp.PromptResponse>;
  /** 拼接 agent_message_chunk 文本（缺省全部；`from` 起只取其后的） */
  text(from?: number): string;
  waitFor(fn: () => boolean, ms?: number): Promise<void>;
  /** a2c 线上原始字节（agent stdout 等价物） */
  raw(): string;
  /** 逐行解析的线上帧 */
  frames(): WireFrame[];
  /** 客户端关闭连接（c2a EOF = Zed 退出关 stdin）→ 等连接关闭与 agent 收尾落账（停活跃 run / dispose chat） */
  close(): Promise<void>;
}

let z: Zed | null = null;
afterEach(async () => {
  await z?.close(); // 先等收尾落账再清理目录——否则 engine.stop 读到已删的 run
  z = null;
  cleanupTestDirs();
});

const scripted = (runner: StepRunner) => (o: Parameters<typeof bootstrap>[0]) => bootstrap({ ...o, runner });
const t0 = (title: string): RouteRequestClassify => async () => ({ path: "feature", tier: "t0", waive: false, title, reason: "微改动", by: "model" });
/** .genpi/runs 下的 run 目录（active.lock 是文件不计） */
const runDirs = (project: string): string[] =>
  readdirSync(join(project, ".genpi", "runs"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const runStatus = (project: string, runId: string): string => JSON.parse(readFileSync(join(project, ".genpi", "runs", runId, "run.json"), "utf8")).status;

/** 建立真传输连接：首帧延迟取生产缺省（50ms——欢迎帧经传输层异步到达，用例以 waitFor 等待）；有凭证（无凭证指引由 acp-agent ⑤ 钉） */
async function connectZed(deps: Partial<AcpDeps>): Promise<Zed> {
  const a2c = new PassThrough();
  const c2a = new PassThrough();
  let raw = "";
  const decoder = new StringDecoder("utf8"); // 多字节 UTF-8 可能跨 chunk 边界
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      raw += decoder.write(chunk);
      cb(null, chunk);
    },
    flush(cb) {
      raw += decoder.end();
      cb();
    },
  });
  a2c.pipe(tap); // 原始字节留证，同时原样透传给客户端
  const agent = await createAcpApp({ hasCredentials: () => true, ...deps });
  let agentConn: acp.AgentConnection | undefined;
  agent.app.onConnect((conn) => {
    agentConn = conn;
  });
  agent.app.connect(acp.ndJsonStream(Writable.toWeb(a2c), Readable.toWeb(c2a) as ReadableStream<Uint8Array>));
  const clientApp = acp.client({ name: "fake-zed" });
  const updates: acp.SessionUpdate[] = [];
  clientApp.onNotification(acp.CLIENT_METHODS.session_update, (ctx) => {
    updates.push((ctx.params as acp.SessionNotification).update);
  });
  const conn = clientApp.connect(acp.ndJsonStream(Writable.toWeb(c2a), Readable.toWeb(tap) as ReadableStream<Uint8Array>));
  const zed: Zed = {
    agent,
    conn,
    updates,
    prompts: 0,
    promptText: (sessionId, text) => {
      zed.prompts++;
      return conn.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    },
    text: (from = 0) =>
      updates
        .slice(from)
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content.type === "text" ? u.content.text : ""))
        .join(""),
    waitFor: (fn, ms) => waitFor(fn, ms),
    raw: () => raw,
    frames: () =>
      raw
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as WireFrame),
    close: async () => {
      c2a.end(); // 客户端关 stdin → agent 读到 EOF → 连接关闭 → onConnect 钩子发起收尾
      await agentConn?.closed;
      await agent.closeAll("ACP 连接关闭"); // 幂等：与钩子共用同一次收尾
    },
  };
  return zed;
}

/** 线上事实：stdout 每行皆 JSON-RPC 2.0、无 ANSI；每条 session/update 的 sessionId 一致且与客户端 SDK 投递的 update 逐条对应；
 *  响应帧数 = initialize + session/new + 每个 prompt，prompt 响应帧携 stopReason */
function expectWireClean(zed: Zed, sessionId: string): void {
  expect(zed.raw()).not.toMatch(/\x1b/);
  const frames = zed.frames();
  expect(frames.length).toBeGreaterThan(10);
  for (const f of frames) expect(f.jsonrpc).toBe("2.0");
  const notes = frames.filter((f) => f.method === "session/update");
  expect(notes).toHaveLength(zed.updates.length);
  for (const n of notes) {
    expect(n.params?.sessionId).toBe(sessionId);
    expect(typeof n.params?.update?.sessionUpdate).toBe("string");
  }
  const responses = frames.filter((f) => f.id !== undefined && f.result !== undefined);
  expect(responses).toHaveLength(zed.prompts + 2);
  for (const r of responses.slice(2)) expect(["end_turn", "cancelled"]).toContain(r.result?.stopReason);
}

describe("ACP 真传输 E2E（T8 · ndJsonStream 内存字节流 + 脚本化客户端）", () => {
  it("① T0 短链到 MR：initialize → new → prompt「补一个测试」→ GATE_MR 门禁块 end_turn → prompt「a」→ ✔；bare 含 feature/<runId>；主树零污染；思考/工具卡/标题更新经传输层到达", async () => {
    const { project, bare } = makeToyRepo();
    z = await connectZed({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(createScriptedRunner()) });
    const init = await z.conn.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    expect(init).toMatchObject({ protocolVersion: 1, agentInfo: { name: "genpi" }, agentCapabilities: { loadSession: true } });
    const { sessionId } = await z.conn.agent.request("session/new", { cwd: project, mcpServers: [] });
    expect(sessionId).toMatch(/^genpi-[0-9a-f-]{36}$/);
    await z.waitFor(() => z!.updates.some((u) => u.sessionUpdate === "available_commands_update")); // 首帧（欢迎 + 斜杠命令）经传输层到达
    expect(z.text()).toContain("机器强制的开发循环");
    const r = await z.promptText(sessionId, "补一个测试");
    expect(r.stopReason).toBe("end_turn");
    expect(z.text()).toContain("GATE_MR");
    expect(z.updates.map((u) => u.sessionUpdate)).toEqual(expect.arrayContaining(["agent_thought_chunk", "tool_call", "tool_call_update", "session_info_update"]));
    const before = z.updates.length;
    const r2 = await z.promptText(sessionId, "a");
    expect(r2.stopReason).toBe("end_turn");
    expect(z.text(before)).toContain("✔");
    const [run] = await createFsLedger().listRuns(project);
    expect(run).toMatchObject({ status: "done", tier: "t0", title: "补一个测试" });
    expect(shCapture("git branch --list", bare).out).toContain(`feature/${run.id}`);
    expect(shCapture("git status --porcelain --untracked-files=no", project).out).toBe(""); // 契约 5
    expectWireClean(z, sessionId);
  });

  it("② 中断→继续：IMPLEMENT 挂起时 session/cancel 通知 → 回合 cancelled + ⏹；prompt「继续」→ GATE_MR → a → ✔；同一 run（.genpi/runs 仅 1 目录）、分支已推", async () => {
    const { project, bare } = makeToyRepo();
    const runner = createScriptedRunner({ hangAt: "IMPLEMENT" });
    z = await connectZed({ home: mkd("home"), classify: t0("补一个测试"), bootstrap: scripted(runner) });
    await z.conn.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId } = await z.conn.agent.request("session/new", { cwd: project, mcpServers: [] });
    const p = z.promptText(sessionId, "补一个测试");
    await waitFor(() => runner.calls.some((c) => c.state === "IMPLEMENT"));
    await z.conn.agent.notify(acp.AGENT_METHODS.session_cancel, { sessionId }); // Zed stop 按钮 = ESC
    const r = await p;
    expect(r.stopReason).toBe("cancelled");
    expect(z.text()).toContain("⏹ 用户中断（台账已存，可「继续」续跑）");
    const [run] = await createFsLedger().listRuns(project);
    expect(run).toMatchObject({ status: "stopped", currentState: "IMPLEMENT" });
    runner.release(); // 放行：续跑后的 IMPLEMENT 不再挂起
    const before = z.updates.length;
    expect((await z.promptText(sessionId, "继续")).stopReason).toBe("end_turn");
    expect(z.text(before)).toContain(`恢复运行 ${run.id}…`);
    expect(z.text(before)).toContain("GATE_MR");
    const before2 = z.updates.length;
    expect((await z.promptText(sessionId, "a")).stopReason).toBe("end_turn");
    expect(z.text(before2)).toContain("✔");
    expect(runStatus(project, run.id)).toBe("done");
    expect(runDirs(project)).toHaveLength(1); // 续跑不建新 run
    expect(shCapture("git branch --list", bare).out).toContain(`feature/${run.id}`);
    expectWireClean(z, sessionId);
  });
});
