// 轻台账（v0.4 §2.8）：模型经 genpi_task 工具登记交付任务；guard 留痕独立在 guard-log.jsonl。
// 纯 JSONL 追加（崩溃只丢最后一行）；genpi runs/stats 之外的 v0.4 观测面。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type TaskStatus = "open" | "done" | "aborted";

export interface TaskRecord {
  id: string;
  ts: string;
  title: string;
  status: TaskStatus;
  note?: string;
  commits?: string[];
}

export function tasksPath(genpiDir: string): string {
  return join(genpiDir, "tasks.jsonl");
}

export function appendTask(genpiDir: string, rec: TaskRecord): void {
  mkdirSync(genpiDir, { recursive: true });
  appendFileSync(tasksPath(genpiDir), JSON.stringify(rec) + "\n");
}

export function listTasks(genpiDir: string): TaskRecord[] {
  const p = tasksPath(genpiDir);
  if (!existsSync(p)) return [];
  const out: TaskRecord[] = [];
  try {
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as TaskRecord);
      } catch {
        /* 损坏行跳过 */
      }
    }
  } catch {
    /* 读失败按空 */
  }
  return out;
}

/** 最新状态视图：按 id 聚合取最后一次记录（open→done/aborted）。 */
export function currentTasks(genpiDir: string): TaskRecord[] {
  const latest = new Map<string, TaskRecord>();
  for (const r of listTasks(genpiDir)) latest.set(r.id, r);
  return [...latest.values()].sort((a, b) => b.ts.localeCompare(a.ts));
}
