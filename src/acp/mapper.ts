// ACP 映射（v0.4 · D6 透传）：pi 原生会话事件 → SessionUpdate。纯函数、零 IO；无路由/门禁/run 概念（D1）。
import type { SessionUpdate, ToolCallLocation } from "@agentclientprotocol/sdk";
import { isAbsolute, join } from "node:path";

// ---------- 工具卡（tool_call / tool_call_update） ----------

/** 客户端据此选图标/UI：read→read；edit/write→edit；bash→execute；grep/find/ls→search；其余 other */
export function toolKind(name: string): "read" | "edit" | "execute" | "search" | "other" {
  if (name === "read") return "read";
  if (name === "edit" || name === "write") return "edit";
  if (name === "bash" || name === "codemode") return "execute";
  if (name === "grep" || name === "find" || name === "ls") return "search";
  return "other";
}

function toolDetail(args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  for (const v of Object.values(a)) {
    if (typeof v === "string" && v) return v.length > 40 ? `${v.slice(0, 40)}…` : v;
  }
  return JSON.stringify(a).slice(0, 60);
}

/** 人读标题：bash→`$ <命令>`；read→`read <路径>`；其余取首个关键字符串字段 */
export function toolTitle(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  if (name === "bash") return `$ ${typeof a.command === "string" ? a.command : ""}`;
  if (name === "read") return `read ${typeof a.path === "string" ? a.path : ""}`;
  return toolDetail(args);
}

/** 文件型工具的绝对路径（follow-along）：path / file_path 相对路径按工作目录解析；无路径 → undefined */
export function toolLocations(name: string, args: unknown, workingDir: string): ToolCallLocation[] | undefined {
  void name;
  const a = (args ?? {}) as Record<string, unknown>;
  const p = typeof a.path === "string" ? a.path : typeof a.file_path === "string" ? a.file_path : undefined;
  if (!p) return undefined;
  return [{ path: isAbsolute(p) ? p : join(workingDir, p) }];
}

/** 工具输出尾部截断（bash 长输出：验收结论在末尾） */
export function truncateContent(text: string, max = 4000): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

const firstText = (result: unknown): string | undefined => {
  const r = result as { content?: { type?: string; text?: string }[] } | undefined;
  return Array.isArray(r?.content) ? r.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text : undefined;
};

/** 工具结束内容：bash→真实输出尾部；edit/write→显示 diff（details.diff）；其余→首 text */
export function toolContent(name: string, result: unknown): string {
  if (name === "bash") {
    const out = (result as { details?: { output?: unknown } } | undefined)?.details?.output;
    return truncateContent(typeof out === "string" ? out : (firstText(result) ?? ""));
  }
  if (name === "edit" || name === "write") {
    const diff = (result as { details?: { diff?: unknown } } | undefined)?.details?.diff;
    if (typeof diff === "string") return diff;
  }
  return firstText(result) ?? "";
}

function buildToolCall(toolCallId: string, name: string, args: unknown, workingDir?: string): SessionUpdate {
  const locs = workingDir ? toolLocations(name, args, workingDir) : undefined;
  return {
    sessionUpdate: "tool_call",
    toolCallId,
    title: toolTitle(name, args),
    name,
    kind: toolKind(name),
    status: "in_progress",
    rawInput: args,
    ...(locs ? { locations: locs } : {}),
  };
}

function buildToolCallUpdate(toolCallId: string, name: string, isError: boolean, result: unknown): SessionUpdate {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: isError ? "failed" : "completed",
    content: [{ type: "content", content: { type: "text", text: toolContent(name, result) } }],
  };
}

/** pi 原生会话事件 → SessionUpdate[]（无结果块过滤——v0.4 无 yaml 协议，流式文本原样透传）。 */
export function mapPiEvent(ev: unknown, ctx?: { workingDir?: string }): SessionUpdate[] {
  const e = ev as {
    type?: string;
    toolCallId?: string;
    toolName?: string;
    args?: unknown;
    isError?: boolean;
    result?: unknown;
    assistantMessageEvent?: { type?: string; delta?: string };
  };
  if (e?.type === "message_update" && e.assistantMessageEvent) {
    const ae = e.assistantMessageEvent;
    if (ae.type === "text_delta" && ae.delta) return [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ae.delta } }];
    if (ae.type === "thinking_delta" && ae.delta) return [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: ae.delta } }];
    return [];
  }
  if (e?.type === "tool_execution_start" && e.toolCallId) return [buildToolCall(e.toolCallId, e.toolName ?? "tool", e.args, ctx?.workingDir)];
  if (e?.type === "tool_execution_end" && e.toolCallId) return [buildToolCallUpdate(e.toolCallId, e.toolName ?? "tool", Boolean(e.isError), e.result)];
  return [];
}
