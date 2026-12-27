// /genpi-runs → genpi run 历史选择器：纯函数格式化 + 动作表（可测）——TUI 只调用 ui.select 与副作用。
// 背景（2026-12-27 实践反馈）：pi 的 /resume 在编辑器提交层被内置处理（早于扩展 pi.on("input")，无法用
// 扩展拦截），且只列 pi 对话会话；genpi 工作 run 走台账，无原生对话的项目 pi 选择器为空——用户以为没有历史。
// 因此提供不冲突的 /genpi-runs 命令列当前项目 genpi run。
import { join } from "node:path";
import { isResumable } from "../engine/ledger";
import type { RunRecord } from "../types";

export interface RunPickerItem {
  run: RunRecord;
  label: string;
}

export type RunPickerAction = "resume" | "thread" | "adopt" | "detail" | "log" | "artifacts" | "cancel";

export interface RunActionOption {
  id: RunPickerAction;
  label: string;
}

/** /genpi-runs 精确命令（大小写不敏感，忽略首尾空白）。 */
export function isRunPickerCommand(text: string): boolean {
  return /^\/genpi-runs$/i.test(text.trim());
}

/** 本地时间 MM-DD HH:mm（与 genpi runs 同形）。 */
export function fmtRunTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const RUN_STATUS_ZH: Record<RunRecord["status"], string> = {
  active: "运行中",
  gate: "等待审批",
  stopped: "已搁置",
  done: "已完成",
  rejected: "已终止",
};

export function runStatusLabel(status: RunRecord["status"]): string {
  return RUN_STATUS_ZH[status] ?? status;
}

function oneLine(text: string, max: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 台账 → 选择器项：可续跑在前、终态在后（与 genpi runs 同组序），各自新→旧；序号保证选项字符串唯一。
 *  每项显示：标题 · 路径/当前节点 · 状态 · 本地时间。 */
export function runPickerItems(runs: RunRecord[]): RunPickerItem[] {
  const sorted = [...runs].sort((a, b) => {
    const ra = isResumable(a.status) ? 0 : 1;
    const rb = isResumable(b.status) ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return b.createdTs.localeCompare(a.createdTs); // ISO-8601 字典序即时序
  });
  return sorted.map((run, i) => {
    const badge = isResumable(run.status) ? "可续跑" : "终态";
    const title = oneLine(run.title?.trim() || run.request, 24);
    const label = `${String(i + 1).padStart(2, "0")}. [${badge}] ${title} · ${run.path}/${run.currentState} · ${runStatusLabel(run.status)} · ${fmtRunTime(run.createdTs)}`;
    return { run, label };
  });
}

/** 选中 run 后的操作：只有可续跑的 run 才有「继续运行」；查看类操作全部 run 可用。 */
export function runActionOptions(run: RunRecord): RunActionOption[] {
  const out: RunActionOption[] = [];
  if (isResumable(run.status)) out.push({ id: "resume", label: `继续运行（从 ${run.currentState} 恢复）` });
  if (run.threadId) out.push({ id: "thread", label: "切换到该需求线（后续工作继续累积同一工作区）" });
  else out.push({ id: "adopt", label: "归入需求线（迁移该 run 的产物到共享工作区）" });
  out.push({ id: "detail", label: "查看详情" });
  out.push({ id: "log", label: "查看转移历史" });
  out.push({ id: "artifacts", label: "查看产物位置" });
  out.push({ id: "cancel", label: "取消" });
  return out;
}

/** run 详情块（TUI 上屏）：标题/ID/路径/状态/时间/需求/台账目录。 */
export function fmtRunDetail(projectRoot: string, run: RunRecord): string {
  return [
    "📋 genpi run 详情",
    `标题：${run.title ?? "（未命名）"}`,
    `runId：${run.id}`,
    `路径：${run.path}${run.tier ? `/${run.tier}` : ""} · 状态：${run.status}（${runStatusLabel(run.status)}）· 当前节点：${run.currentState}`,
    ...(run.threadId ? [`需求线：${run.threadId}`] : []),
    `创建：${fmtRunTime(run.createdTs)}${run.parentRunId ? ` · 承接：${run.parentRunId}` : ""}`,
    `需求：${oneLine(run.request, 200)}`,
    `台账：${join(projectRoot, ".genpi", "runs", run.id)}`,
  ].join("\n");
}
