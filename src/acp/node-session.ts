// P3 节点模式的 ACP 会话面（契约 36）：每个 prompt = 一次单节点直跑。无台账/门禁/路由——
// 协议层只做「prompt 文本 → runNode → 流式 updates」的翻译；错误以消息呈现（协议层不断言业务）。
import { existsSync } from "node:fs";
import { join } from "node:path";
import type * as AcpSdk from "@agentclientprotocol/sdk";
import { runNode, type NodeDeps, type StandaloneState } from "../engine/node";
import type { StepEvent } from "../types";
import { toolCallEnd, toolCallStart } from "./mapper";

export interface NodePromptCtx {
  state: StandaloneState;
  /** 工作目录 = 项目根：单节点无 worktree，输入（design.md）/输出/工具执行同目录 */
  cwd: string;
  send: (u: AcpSdk.SessionUpdate) => void;
  deps: NodeDeps;
  /** 会话取消：中止当前步骤（runner.abort） */
  abort?: () => void;
}

/** 节点模式欢迎：说明语义与前置条件（无台账摘要/斜杠命令——genpi-stop/genpi-log 不适用）。 */
export function buildNodeWelcome(state: StandaloneState, cwd: string): string {
  const needDesign = state === "PLAN" || state === "CRITIC";
  return [
    `genpi node · ${state}（单节点模式）`,
    `每个输入执行一次 ${state}：不建 run、无门禁、无台账；工作/输入/输出目录均为 ${cwd}。`,
    needDesign ? `前提：目录下须有 design.md（${state} 审/拆的是设计文档）。` : "",
    state === "REVIEW" ? "审查对象：目录内 git 未提交变更。" : "",
    "任意输入即执行一次，完成后可继续输入。",
  ]
    .filter(Boolean)
    .join("\n");
}

/** prompt → 单节点执行。PLAN/CRITIC 先验 design.md 存在（缺则提示，不起模型调用）；
 *  步骤事件流式映射（text → 消息块，tool_* → tool_call/update）；末尾一条摘要块。 */
export async function runNodePrompt(ctx: NodePromptCtx, text: string): Promise<{ stopReason: "end_turn" }> {
  if ((ctx.state === "PLAN" || ctx.state === "CRITIC") && !existsSync(join(ctx.cwd, "design.md"))) {
    ctx.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `✗ ${ctx.cwd} 下没有 design.md——${ctx.state} 需要（先 genpi node DESIGN 产出，或放入设计文档）` } });
    return { stopReason: "end_turn" };
  }
  const onEvent = (e: StepEvent) => {
    if (e.type === "text") ctx.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: e.delta } });
    else if (e.type === "tool_start") ctx.send(toolCallStart({ type: "step_tool_start", runId: "node", state: ctx.state, id: e.id, name: e.name, args: e.args, workingDir: ctx.cwd }));
    else if (e.type === "tool_end") ctx.send(toolCallEnd({ type: "step_tool_end", runId: "node", state: ctx.state, id: e.id, name: e.name, isError: e.isError, result: e.result }));
  };
  const r = await runNode(
    ctx.deps,
    {
      state: ctx.state,
      request: text.trim(),
      // PLAN/CRITIC 的输入即 cwd（design.md 就在这里）；REVIEW 不设 inDir（指令指向 git diff）
      ...(ctx.state === "PLAN" || ctx.state === "CRITIC" ? { inDir: ctx.cwd } : {}),
      outDir: ctx.cwd,
      cwd: ctx.cwd,
    },
    onEvent,
  );
  const lines = [r.ok ? `✓ ${ctx.state} 完成：${r.summary}` : `✗ ${ctx.state} 失败：${r.summary}`];
  if (r.artifacts.length > 0) lines.push(`产物：${r.artifacts.join("、")}`);
  if (r.usage) lines.push(`用量 in ${r.usage.input} / out ${r.usage.output} tok`);
  ctx.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: lines.join("\n") } });
  return { stopReason: "end_turn" };
}
