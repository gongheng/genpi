// ACP 映射纯函数（契约 29 · T2）：引擎事件 / pi 事件 → SessionUpdate；工具 kind/title/locations；流式 yaml 结果块抑制；内容尾部截断。零 IO。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { EngineEvent } from "../src/types";
import { toolDetail } from "../src/agent/step-runner";
import { createYamlFilter, mapEngineEvent, mapPiEvent, toolCallEnd, toolCallStart, toolContent, toolKind, toolLocations, toolTitle, truncateContent, type MapContext } from "../src/acp/mapper";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

const ctx = (projectRoot = "/p"): MapContext => ({ yaml: createYamlFilter(), projectRoot });
const text = (u: SessionUpdate): string => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? u.content.text : "");

describe("ACP mapper（纯映射）", () => {
  it("① toolKind：read→read；edit/write→edit；bash/codemode→execute；grep/find/ls→search；其余 other", () => {
    expect(toolKind("read")).toBe("read");
    for (const n of ["edit", "write"]) expect(toolKind(n)).toBe("edit");
    for (const n of ["bash", "codemode"]) expect(toolKind(n)).toBe("execute");
    for (const n of ["grep", "find", "ls"]) expect(toolKind(n)).toBe("search");
    expect(toolKind("web_fetch")).toBe("other");
  });

  it("② toolTitle：bash→$ <命令>；read→read <路径>；其余 toolDetail(args)", () => {
    expect(toolTitle("bash", { command: "node test.js" })).toBe("$ node test.js");
    expect(toolTitle("read", { path: "src/a.ts" })).toBe("read src/a.ts");
    expect(toolTitle("grep", { pattern: "foo" })).toBe(toolDetail({ pattern: "foo" }));
  });

  it("③ toolLocations：path/file_path 相对路径按 workingDir 解析为绝对路径；绝对路径原样；bash → undefined", () => {
    expect(toolLocations("edit", { path: "src/a.ts" }, "/w")).toEqual([{ path: "/w/src/a.ts" }]);
    expect(toolLocations("write", { file_path: "/abs/a.ts" }, "/w")).toEqual([{ path: "/abs/a.ts" }]);
    expect(toolLocations("bash", { command: "ls" }, "/w")).toBeUndefined();
  });

  it("④ toolCallStart/toolCallEnd 形状：toolCallId=<state>:<id>、kind、status in_progress/completed、isError→failed", () => {
    const start = toolCallStart({ type: "step_tool_start", runId: "r", state: "IMPLEMENT", id: "c1", name: "bash", args: { command: "node test.js" }, workingDir: "/w" });
    expect(start).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "IMPLEMENT:c1",
      title: "$ node test.js",
      name: "bash",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "node test.js" },
    });
    const editStart = toolCallStart({ type: "step_tool_start", runId: "r", state: "IMPLEMENT", id: "c0", name: "edit", args: { path: "test.js" }, workingDir: "/w" });
    expect(editStart).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "IMPLEMENT:c0", kind: "edit", locations: [{ path: "/w/test.js" }] });
    const end = toolCallEnd({ type: "step_tool_end", runId: "r", state: "IMPLEMENT", id: "c1", name: "bash", isError: false, result: { structuredContent: { exit_code: 0, output: "pass" } } });
    expect(end).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "IMPLEMENT:c1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "pass" } }],
    });
    expect(toolCallEnd({ type: "step_tool_end", runId: "r", state: "IMPLEMENT", id: "c1", name: "bash", isError: true, result: undefined })).toMatchObject({ status: "failed", content: [{ type: "content", content: { type: "text", text: "" } }] });
  });

  it("⑤ toolContent：bash 取 structuredContent.output（尾部 ≤4000）；edit 取 details.diff，缺失退回首 text；read 取首 text；truncateContent 保留尾部", () => {
    expect(toolContent("bash", { content: [{ type: "text", text: "x" }], structuredContent: { exit_code: 0, output: "pass" } })).toBe("pass");
    expect(toolContent("edit", { details: { diff: "+console.log('pass')" } })).toBe("+console.log('pass')");
    expect(toolContent("edit", { content: [{ type: "text", text: "ok" }] })).toBe("ok");
    expect(toolContent("read", { content: [{ type: "text", text: "file body" }] })).toBe("file body");
    expect(toolContent("read", {})).toBe("");
    const long = truncateContent("x".repeat(5000));
    expect(long).toHaveLength(4000);
    expect("x".repeat(5000).endsWith(long)).toBe(true);
    expect(truncateContent("short")).toBe("short");
    expect(toolContent("bash", { structuredContent: { exit_code: 0, output: "y".repeat(5000) } })).toHaveLength(4000);
  });

  it("⑥ yaml 过滤：结果块起始即封死（含跨块边界），围栏前缀暂存，无围栏文本原样透传", () => {
    const f = createYamlFilter();
    expect(f.push("```yaml")).toBe("");
    expect(f.push("\nok: true\n```")).toBe("");
    const g = createYamlFilter();
    expect(g.push("答案\n```y")).toBe("答案\n");
    expect(g.push("aml\nok: true")).toBe("");
    expect(g.push("此后任意")).toBe("");
    const h = createYamlFilter();
    expect(h.push("无围栏文本")).toBe("无围栏文本");
    expect(h.push("，原样透传")).toBe("，原样透传");
    expect(h.push("结果\n```yaml\nok: true\n```")).toBe("结果\n");
  });

  it("⑦ mapEngineEvent：思考/文本（messageId 按步骤）/工具/步摘要/❓/门禁（每次带批准后果与操作提示）/✔/⏹/⚠ 与停点；不发的事件 → []", () => {
    const root = mkdtempSync(join(tmpdir(), "genpi-acp-mapper-"));
    dirs.push(root);
    mkdirSync(join(root, ".genpi", "runs", "20260101-feature-x"), { recursive: true });
    writeFileSync(join(root, ".genpi", "runs", "20260101-feature-x", "design.md"), "# 设计\n行2\n行3\n");
    const c = ctx(root);
    expect(mapEngineEvent({ type: "state_entered", runId: "r", state: "DESIGN" }, c)).toEqual({ updates: [] });
    expect(mapEngineEvent({ type: "step_thinking", runId: "r", delta: "思考中" }, c)).toEqual({
      updates: [{ sessionUpdate: "agent_thought_chunk", messageId: "r:DESIGN", content: { type: "text", text: "思考中" } }],
    });
    expect(mapEngineEvent({ type: "step_stream", runId: "r", delta: "正文" }, c)).toEqual({
      updates: [{ sessionUpdate: "agent_message_chunk", messageId: "r:DESIGN", content: { type: "text", text: "正文" } }],
    });
    expect(mapEngineEvent({ type: "step_stream", runId: "r", delta: "```yaml\nok: true" }, c)).toEqual({ updates: [] }); // 结果块不入消息流
    expect(mapEngineEvent({ type: "step_tool_start", runId: "r", state: "DESIGN", id: "c1", name: "read", args: { path: "a.ts" }, workingDir: "/w" }, c).updates[0]).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "DESIGN:c1" });
    expect(mapEngineEvent({ type: "step_tool_end", runId: "r", state: "DESIGN", id: "c1", name: "read", isError: false, result: { content: [{ type: "text", text: "body" }] } }, c).updates[0]).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "DESIGN:c1", status: "completed" });
    const fin = mapEngineEvent({ type: "step_finished", runId: "r", state: "DESIGN", ok: true, summary: "设计完成", artifacts: ["design.md"], usage: { input: 1200, output: 300 } }, c);
    expect(fin).toEqual({ updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "✓ DESIGN · 设计完成（→ design.md） · in 1.2k/out 0.3k tok" } }] });
    expect(mapEngineEvent({ type: "step_finished", runId: "r", state: "DESIGN", ok: false, aborted: true }, c)).toEqual({ updates: [] }); // aborted 由 run_stopped 报
    // 步结束即重置 yaml 过滤器：Q&A 重跑同一步的叙事不得被上一次的结果块封死
    expect(mapEngineEvent({ type: "step_stream", runId: "r", delta: "重跑叙事" }, c).updates[0]).toMatchObject({ content: { text: "重跑叙事" } });
    const q = mapEngineEvent({ type: "agent_question", runId: "r", text: "要手机号登录吗？" }, c);
    expect(q).toEqual({
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "❓ 要手机号登录吗？\n（直接回复本消息即可；模板题可整段复制修改后发回）" } }],
      stop: "question",
    });
    // 门禁：审批对象行数 + 默认批准后果 + 每次都有 a/c/r/s/p 操作提示（不再只首门禁教学）
    const g1 = mapEngineEvent({ type: "gate_opened", runId: "r", gate: "GATE_DESIGN", artifactPath: "20260101-feature-x/design.md" }, c);
    expect(g1.stop).toBe("gate");
    expect(text(g1.updates[0])).toBe("⏸ GATE GATE_DESIGN · 审批对象: 20260101-feature-x/design.md（4 行）\n批准 = 设计定稿，进入计划与实施（PLAN）\n回复 a 批准 · c <修改意见> 要求修改 · r 终止 · s 搁置稍后 · p 预览内容");
    const g2 = mapEngineEvent({ type: "gate_opened", runId: "r", gate: "GATE_MR", artifactPath: "MR 变更摘要", preview: "提交：\n- feat: x" }, c);
    expect(g2).toEqual({ updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⏸ GATE GATE_MR · 审批对象: MR 变更摘要\n回复 a 批准 · c <修改意见> 要求修改 · r 终止 · s 搁置稍后 · p 预览内容" } }], stop: "gate" });
    // GATE_PROTOTYPE：批准后果 + 入口页 file:// 链接 + p 只预览源码（ACP 与 TUI 共享同一门禁块）
    const gp = mapEngineEvent({ type: "gate_opened", runId: "r", gate: "GATE_PROTOTYPE", artifactPath: "20260101-feature-x/prototype/index.html" }, c);
    const gpText = text(gp.updates[0]);
    expect(gpText).toContain("批准 = 原型定稿归档");
    expect(gpText).toContain(`视觉审阅（浏览器打开）：file://${root}/.genpi/runs/20260101-feature-x/prototype/index.html`);
    expect(gpText).toContain("p 预览源码");
    expect(mapEngineEvent({ type: "run_done", runId: "r", summary: "完成", usage: { input: 1200, output: 300 } }, c)).toEqual({
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "✔ 完成（全程 in 1.2k/out 300 tok）" } }],
      stop: "done",
    });
    expect(mapEngineEvent({ type: "run_stopped", runId: "r", reason: "用户中断" }, c)).toEqual({
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⏹ 用户中断（台账已存，可「继续」续跑）" } }],
      stop: "stopped",
    });
    expect(mapEngineEvent({ type: "run_warning", runId: "r", note: "验收被剔除" }, c)).toEqual({ updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ 验收被剔除" } }] });
    for (const e of [
      { type: "state_entered", runId: "r", state: "PLAN" },
      { type: "budget_changed", runId: "r", state: "PLAN", remaining: 2 },
      { type: "step_tool", runId: "r", name: "bash", detail: "npm test" },
      { type: "gate_resolved", runId: "r", gate: "GATE_DESIGN", decision: { kind: "approve" } },
    ] as EngineEvent[]) {
      expect(mapEngineEvent(e, c)).toEqual({ updates: [] });
    }
    // 换步 → 新 messageId（Zed 据此分消息）
    mapEngineEvent({ type: "state_entered", runId: "r", state: "PLAN" }, c);
    expect(mapEngineEvent({ type: "step_stream", runId: "r", delta: "下一步" }, c).updates[0]).toMatchObject({ messageId: "r:PLAN" });
  });

  it("⑧ mapPiEvent（chat 只读会话）：text_delta 经 yaml 过滤→agent_message_chunk；thinking_delta→agent_thought_chunk；tool_execution_start/end→tool_call/tool_call_update；其余 → []", () => {
    const c = { yaml: createYamlFilter(), workingDir: "/w" };
    expect(mapPiEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "你好" } }, c)).toEqual([{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好" } }]);
    expect(mapPiEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "```yaml\nok: true" } }, c)).toEqual([]);
    expect(mapPiEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "想想" } }, c)).toEqual([{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想想" } }]);
    expect(mapPiEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "grep", args: { pattern: "x" } }, c)).toEqual([
      { sessionUpdate: "tool_call", toolCallId: "t1", title: toolDetail({ pattern: "x" }), name: "grep", kind: "search", status: "in_progress", rawInput: { pattern: "x" } },
    ]);
    expect(mapPiEvent({ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: { path: "src/a.ts" } }, c)[0]).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "t2", locations: [{ path: "/w/src/a.ts" }] });
    expect(mapPiEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "grep", isError: false, result: { content: [{ type: "text", text: "a.ts:1" }] } }, c)).toEqual([
      { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a.ts:1" } }] },
    ]);
    expect(mapPiEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "grep", isError: true, result: { content: [{ type: "text", text: "boom" }] } }, c)[0]).toMatchObject({ status: "failed" });
    expect(mapPiEvent({ type: "message_end", message: { role: "assistant" } }, c)).toEqual([]);
    expect(mapPiEvent({ type: "tool_execution_end", isError: true }, c)).toEqual([]); // 无 toolCallId 无法配对
    expect(mapPiEvent("not-an-event", c)).toEqual([]);
  });

  it("⑨ run_notice（契约 31）：自动合并/清理结果信息性上屏（ℹ 前缀 agent_message_chunk，含 PR URL），不下停点", () => {
    const r = mapEngineEvent({ type: "run_notice", runId: "r", note: "PR 已合并（rebase）；worktree 已删 · https://github.com/a/b/pull/7" }, ctx());
    expect(r).toEqual({ updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ℹ PR 已合并（rebase）；worktree 已删 · https://github.com/a/b/pull/7" } }] });
  });
});
