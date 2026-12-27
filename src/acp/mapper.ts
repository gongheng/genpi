// ACP 映射（契约 29 · 2.5）：引擎事件 / pi 事件 → SessionUpdate。纯函数、零 IO；文本全部经 tui/screens.ts 既有格式化函数
// （非 TTY 下 colorEnabled()=false，帧内无 ANSI）。回合是否结束（停点）由返回值 stop 指示，调用方据此结算 session/prompt。
import type { SessionUpdate, ToolCallLocation } from "@agentclientprotocol/sdk";
import { isAbsolute, join } from "node:path";
import type { EngineEvent, StateId } from "../types";
import { bashExecResult, toolDetail } from "../agent/step-runner";
import { fmtUsage } from "../engine/loop-engine";
import { UPGRADE_TOOL_NAME } from "../router";
import { gateMetaNote } from "../tui/app";
import { cutBoundary, fmtStepDigest, prototypeEntryUrl, renderGateBlock } from "../tui/screens";

// ---------- 工具卡（tool_call / tool_call_update） ----------

/** 客户端据此选图标/UI 处理：read→read；edit/write→edit；bash/codemode→execute；grep/find/ls→search；其余 other */
export function toolKind(name: string): "read" | "edit" | "execute" | "search" | "other" {
  if (name === "read") return "read";
  if (name === "edit" || name === "write") return "edit";
  if (name === "bash" || name === "codemode") return "execute";
  if (name === "grep" || name === "find" || name === "ls") return "search";
  return "other";
}

/** 人读标题：bash→`$ <命令>`；read→`read <路径>`；其余取 toolDetail（首个关键字符串字段 / JSON 截断） */
export function toolTitle(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  if (name === "bash") return `$ ${typeof a.command === "string" ? a.command : ""}`;
  if (name === "read") return `read ${typeof a.path === "string" ? a.path : ""}`;
  return toolDetail(args);
}

/** 文件型工具的绝对路径（follow-along）：args.path / args.file_path 相对路径按步骤工作目录（worktree）解析；无路径 → undefined。
 *  升级工具 start_run 例外：其 path 是路线 id（feature/bugfix/research/prd），不是文件。 */
export function toolLocations(name: string, args: unknown, workingDir: string): ToolCallLocation[] | undefined {
  if (name === UPGRADE_TOOL_NAME) return undefined;
  const a = (args ?? {}) as Record<string, unknown>;
  const p = typeof a.path === "string" ? a.path : typeof a.file_path === "string" ? a.file_path : undefined;
  if (!p) return undefined;
  return [{ path: isAbsolute(p) ? p : join(workingDir, p) }];
}

/** 工具输出尾部截断（bash 长输出）：保留尾部 ≤max 字符（验收结论在末尾） */
export function truncateContent(text: string, max = 4000): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

const firstText = (result: unknown): string | undefined => {
  const r = result as { content?: { type?: string; text?: string }[] } | undefined;
  return Array.isArray(r?.content) ? r.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text : undefined;
};

/** 工具结束内容：bash→真实输出尾部；edit/write→显示 diff（details.diff），缺失退回首 text；其余→首 text */
export function toolContent(name: string, result: unknown): string {
  if (name === "bash") return truncateContent(bashExecResult(result).output ?? "");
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

/** toolCallId = <state>:<id>：同一步内唯一，且从 id 即可读出来源状态 */
export function toolCallStart(e: Extract<EngineEvent, { type: "step_tool_start" }>): SessionUpdate {
  return buildToolCall(`${e.state}:${e.id}`, e.name, e.args, e.workingDir);
}

export function toolCallEnd(e: Extract<EngineEvent, { type: "step_tool_end" }>): SessionUpdate {
  return buildToolCallUpdate(`${e.state}:${e.id}`, e.name, e.isError, e.result);
}

// ---------- 流式 yaml 结果块抑制 ----------

/** 步骤叙事流的过滤器：自「```yaml」起不再输出（机器协议不入消息流，对齐 TUI stripResultBlock） */
export interface YamlFilter {
  push(delta: string): string;
}

const FENCE = "```yaml";

/**
 * 跨块边界安全：尾部若可能是围栏前缀（"```y" 等）暂存到下一块再判；封死后恒返回 ""。
 * 代价：叙事恰以反引号结尾且流就此结束时，该反引号留在缓冲（紧随其后的步摘要行足以分隔）。
 */
export function createYamlFilter(): YamlFilter {
  let blocked = false;
  let carry = "";
  return {
    push(delta: string): string {
      if (blocked) return "";
      const text = carry + delta;
      const idx = text.indexOf(FENCE);
      if (idx >= 0) {
        blocked = true;
        return text.slice(0, idx);
      }
      const len = text.length;
      for (let n = Math.min(len, FENCE.length); n > 0; n--) {
        if (FENCE.startsWith(text.slice(len - n))) {
          carry = text.slice(len - n);
          return text.slice(0, len - n);
        }
      }
      carry = "";
      return text;
    },
  };
}

// ---------- 引擎事件 → 消息 / 停点 ----------

export interface MapContext {
  /** 当前步骤叙事的过滤器；步结束即重置（Q&A 重跑同一步的叙事不得被上一次的结果块封死） */
  yaml: YamlFilter;
  projectRoot: string;
  /** 当前工作态（state_entered 更新）：流式 chunk 的 messageId 按步骤划分——Zed 以 messageId 变化分消息 */
  state?: StateId;
}

/** 停点：run 需要用户在场或已终止，回合在此结算 */
export type StopPoint = "gate" | "question" | "done" | "stopped";

const NONE = { updates: [] as SessionUpdate[] };
const msg = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const stepChunk = (sessionUpdate: "agent_message_chunk" | "agent_thought_chunk", runId: string, ctx: MapContext, text: string): SessionUpdate =>
  ctx.state ? { sessionUpdate, messageId: `${runId}:${ctx.state}`, content: { type: "text", text } } : { sessionUpdate, content: { type: "text", text } };

export function mapEngineEvent(e: EngineEvent, ctx: MapContext): { updates: SessionUpdate[]; stop?: StopPoint } {
  switch (e.type) {
    case "state_entered":
      ctx.state = e.state;
      return NONE;
    case "step_thinking":
      return { updates: [stepChunk("agent_thought_chunk", e.runId, ctx, e.delta)] };
    case "step_stream": {
      const text = ctx.yaml.push(e.delta);
      return text ? { updates: [stepChunk("agent_message_chunk", e.runId, ctx, text)] } : NONE;
    }
    case "step_tool_start":
      return { updates: [toolCallStart(e)] };
    case "step_tool_end":
      return { updates: [toolCallEnd(e)] };
    case "step_finished":
      ctx.yaml = createYamlFilter(); // 新一步（或 Q&A 重跑）的叙事重新开始
      return e.aborted ? NONE : { updates: [msg(fmtStepDigest(e.state, e.ok, e.summary, e.artifacts, e.usage))] }; // aborted 由 run_stopped 报
    case "agent_question":
      return { updates: [msg(`❓ ${e.text}\n（直接回复本消息即可；模板题可整段复制修改后发回）`)], stop: "question" };
    case "gate_opened": {
      // 每道门禁都带批准后果 + 操作提示；原型门禁另给入口页 file:// 链接（浏览器视觉审阅）
      const viewUrl = prototypeEntryUrl(e.gate, ctx.projectRoot, e.artifactPath);
      return {
        updates: [
          msg(renderGateBlock({ gate: e.gate, artifact: `${e.artifactPath}${gateMetaNote(ctx.projectRoot, e.artifactPath)}`, ...(e.consequence ? { consequence: e.consequence } : {}), ...(viewUrl ? { viewUrl } : {}) })),
          ...(e.rounds ? [msg(`⏱ 该门禁已打回 ${e.rounds}/${e.roundsCap ?? 3} 次——再次打回超限将转 stopped（可「继续」重开门禁）`)] : []), // 防无限打回：轮次随块可见（2026-12-27 审查）
        ],
        stop: "gate",
      };
    }
    case "run_done":
      return { updates: [msg(`✔ ${cutBoundary(e.summary, 80)}${e.usage ? `（全程 ${fmtUsage(e.usage)}）` : ""}`)], stop: "done" };
    case "run_stopped":
      return { updates: [msg(`⏹ ${e.reason}（台账已存，可「继续」续跑）`)], stop: "stopped" };
    case "run_warning":
      return { updates: [msg(`⚠ ${e.note}`)] }; // 非致命警告上屏不结束回合
    case "run_notice":
      return { updates: [msg(`ℹ ${e.note}`)] }; // 信息性上屏（契约 31 自动合并结果）不结束回合
    default:
      return NONE; // budget_changed / step_tool（工具卡另有事件）/ gate_resolved：footer 等价物是步摘要行，plan 更新为非目标
  }
}

// ---------- chat 只读会话：pi 原生事件 → SessionUpdate（T6 消费） ----------

/** 与引擎路径同一映射：text/thinking delta、工具开始/结束；无 messageId——整个 chat 回合合并为一条消息 */
export function mapPiEvent(ev: unknown, ctx: { yaml: YamlFilter; workingDir?: string }): SessionUpdate[] {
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
    if (ae.type === "text_delta" && ae.delta) {
      const text = ctx.yaml.push(ae.delta);
      return text ? [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }] : [];
    }
    if (ae.type === "thinking_delta" && ae.delta) return [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: ae.delta } }];
    return [];
  }
  if (e?.type === "tool_execution_start" && e.toolCallId) return [buildToolCall(e.toolCallId, e.toolName ?? "tool", e.args, ctx.workingDir)];
  if (e?.type === "tool_execution_end" && e.toolCallId) return [buildToolCallUpdate(e.toolCallId, e.toolName ?? "tool", Boolean(e.isError), e.result)];
  return [];
}
