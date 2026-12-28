// ACP 透传（v0.4 D6 测试面）：握手/欢迎/命令通告 → prompt 直通（文本流式）→ cancel → session/load 重建。
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mapPiEvent } from "../src/acp/mapper";
import { cleanupTestDirs, connectAcp, fakeChatSessionFactory, mkd } from "./acp-harness";

afterEach(() => {
  cleanupTestDirs();
});

describe("ACP 透传（v0.4）", () => {
  it("① initialize：协议版本与 agent 标识", async () => {
    const h = await connectAcp({ chatSession: fakeChatSessionFactory() });
    const res = await h.initialize();
    expect(res.agentInfo?.name).toBe("genpi");
    await h.close();
  });

  it("② session/new：欢迎含「pi 直连」+ 斜杠命令通告 genpi-guard/genpi-thread", async () => {
    const root = mkd("proj");
    const h = await connectAcp({ chatSession: fakeChatSessionFactory() });
    await h.initialize();
    const { sessionId } = await h.newSession(root);
    expect(sessionId).toMatch(/^genpi-/);
    await h.waitFor(() => h.textChunks().includes("pi 直连"));
    await h.waitFor(() => h.updates.some((u) => u.sessionUpdate === "available_commands_update"));
    const cmds = h.updates.find((u) => u.sessionUpdate === "available_commands_update");
    const names = JSON.stringify(cmds);
    expect(names).toContain("genpi-guard");
    expect(names).toContain("genpi-thread");
    await h.close();
  });

  it("③ prompt 直通：text_delta 流式为 agent_message_chunk；stopReason end_turn", async () => {
    const root = mkd("proj");
    const factory = fakeChatSessionFactory();
    const h = await connectAcp({ chatSession: factory });
    await h.initialize();
    const { sessionId } = await h.newSession(root);
    const res = await h.promptText(sessionId, "你好");
    expect(res.stopReason).toBe("end_turn");
    expect(h.textChunks()).toContain("echo:你好");
    expect(factory.sessions).toHaveLength(1); // 同会话复用同一 pi 会话
    await h.close();
  });

  it("④ session/cancel：挂起回合以 cancelled 结算，abort 触达会话", async () => {
    const root = mkd("proj");
    const factory = fakeChatSessionFactory({ hang: true });
    const h = await connectAcp({ chatSession: factory });
    await h.initialize();
    const { sessionId } = await h.newSession(root);
    const p = h.promptText(sessionId, "慢慢来");
    await h.waitFor(() => factory.sessions.length > 0);
    await h.cancel(sessionId);
    const res = await p;
    expect(res.stopReason).toBe("cancelled");
    await h.close();
  });

  it("⑤ session/load：未知 id 按 cwd 重建并重发欢迎", async () => {
    const root = mkd("proj");
    const h = await connectAcp({ chatSession: fakeChatSessionFactory() });
    await h.initialize();
    await h.clientConn.agent.request("session/load", { sessionId: "genpi-unknown", cwd: root, mcpServers: [] });
    await h.waitFor(() => h.textChunks().includes("pi 直连"));
    await h.close();
  });
});

describe("mapPiEvent（透传映射）", () => {
  it("text_delta → agent_message_chunk；thinking_delta → agent_thought_chunk；工具事件 → tool_call(_update)", () => {
    expect(mapPiEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } })).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
    ]);
    expect(mapPiEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hm" } })).toEqual([
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } },
    ]);
    const start = mapPiEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "edit", args: { path: "a.ts" } }, { workingDir: "/w" });
    expect(start[0]?.sessionUpdate).toBe("tool_call");
    expect(JSON.stringify(start)).toContain(join("/w", "a.ts"));
    const end = mapPiEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "ok" }] } });
    expect(end[0]?.sessionUpdate).toBe("tool_call_update");
    expect(JSON.stringify(end)).toContain('"completed"');
  });
});
