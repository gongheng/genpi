// P3 ACP 节点模式（契约 36）：--node <STATE>——每个 prompt 跑一次单节点；欢迎/前置校验/流式/取消
import { describe, expect, it } from "vitest";
import { connectAcp, mkd, type AcpHarness } from "./acp-harness";
import type { StepEvent, StepRunner, StepSpec, StepResult } from "../src/types";

class EventRunner implements StepRunner {
  calls: StepSpec[] = [];
  constructor(private result: StepResult, private events: (spec: StepSpec, emit: (e: StepEvent) => void) => void = () => {}) {}
  async run(spec: StepSpec, onEvent: (e: StepEvent) => void): Promise<StepResult> {
    this.calls.push(spec);
    this.events(spec, onEvent);
    return this.result;
  }
}

describe("ACP 节点模式（--node，契约 36）", () => {
  it("① 欢迎声明单节点语义；prompt 即执行：state/需求进 StepSpec，摘要回流", async () => {
    let h: AcpHarness | undefined;
    const runner = new EventRunner({ ok: true, summary: "审查完毕：两处建议", artifacts: [], evidence: [] });
    h = await connectAcp({ node: "REVIEW", nodeRunner: runner });
    await h.initialize();
    const { sessionId } = await h.newSession(mkd("proj-"));
    await h.waitFor(() => h!.textChunks().includes("单节点模式"));
    expect(h.textChunks()).toContain("REVIEW");
    const r = await h.promptText(sessionId, "审一下这个改动");
    expect(r.stopReason).toBe("end_turn");
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].state).toBe("REVIEW");
    expect(runner.calls[0].instruction).toContain("审一下这个改动");
    expect(h.textChunks()).toContain("✓ REVIEW 完成：审查完毕：两处建议");
    await h.close();
  });

  it("② PLAN 前置校验：cwd 无 design.md 直接提示，不起模型调用", async () => {
    const h = await connectAcp({ node: "PLAN", nodeRunner: new EventRunner({ ok: true, summary: "x", artifacts: [], evidence: [] }) });
    await h.initialize();
    const { sessionId } = await h.newSession(mkd("empty-"));
    await h.waitFor(() => h.textChunks().includes("单节点模式"));
    const r = await h.promptText(sessionId, "拆任务");
    expect(r.stopReason).toBe("end_turn");
    await h.waitFor(() => h.textChunks().includes("没有 design.md"));
    await h.close();
  });

  it("③ 工具事件流式映射：tool_start/tool_end → tool_call/tool_call_update", async () => {
    const runner = new EventRunner({ ok: true, summary: "完成", artifacts: [], evidence: [] }, (_spec, emit) => {
      emit({ type: "tool_start", id: "t1", name: "bash", args: { command: "git diff --stat" } });
      emit({ type: "tool_end", id: "t1", name: "bash", isError: false, result: { content: [{ type: "text", text: "1 file" }] } });
    });
    const h = await connectAcp({ node: "REVIEW", nodeRunner: runner });
    await h.initialize();
    const { sessionId } = await h.newSession(mkd("proj-"));
    await h.waitFor(() => h.textChunks().length > 0);
    await h.promptText(sessionId, "审");
    await h.waitFor(() => h.updates.some((u) => u.sessionUpdate === "tool_call"));
    expect(h.updates.some((u) => u.sessionUpdate === "tool_call_update")).toBe(true);
    await h.close();
  });

  it("④ 会话取消：nodeCtx.abort 接线（中止当前步骤）", async () => {
    const h = await connectAcp({ node: "REVIEW", nodeRunner: new EventRunner({ ok: true, summary: "x", artifacts: [], evidence: [] }) });
    await h.initialize();
    const { sessionId } = await h.newSession(mkd("proj-"));
    const entry = h.agent.sessions.get(sessionId);
    expect(entry?.nodeCtx).toBeDefined();
    expect(entry?.nodeCtx?.abort).toBeTypeOf("function");
    await h.close();
  });
});
