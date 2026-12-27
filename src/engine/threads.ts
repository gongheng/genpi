// 需求线（thread）：同一需求的持续工作区。run 是阶段/执行记录；产物落在需求线目录并跨 run 累积。
// 背景（2026-12-27 实践反馈）：一个需求被拆成多个孤立 run——原型一个目录、PRD 一个目录、计划再一个目录，
// 上下文只承接上一轮、PRD 批完也没有下一步；简单问句还因路由降级被做成 run/文件。
// 引入 thread 后：同一会话/同一需求共享 threadId + 产物目录，每个 run 仍保留 run.json/phase-history 供审计。
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PathId, RunId } from "../types";

export interface ThreadRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** 需求线内 run 按开始顺序（新 run 只追加，不改写历史记录） */
  runIds: RunId[];
}

export interface ThreadRunRef {
  id: RunId;
  path?: PathId;
  title?: string;
  status?: string;
  currentState?: string;
}

export function threadsRoot(projectRoot: string): string {
  return join(projectRoot, ".genpi", "threads");
}

export function threadDir(projectRoot: string, threadId: string): string {
  return join(threadsRoot(projectRoot), threadId);
}

export function threadFile(projectRoot: string, threadId: string): string {
  return join(threadDir(projectRoot, threadId), "thread.json");
}

function threadIdBase(title: string, now: () => Date): string {
  const d = now();
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  const slug =
    title
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .slice(0, 3)
      .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
      .filter(Boolean)
      .join("-") || "thread";
  return `${stamp}-${slug}`;
}

export function threadIdFor(title: string, now: () => Date = () => new Date(), seq = 0): string {
  const base = threadIdBase(title, now);
  return seq > 0 ? `${base}-${seq}` : base;
}

/** 写 thread.json（目录由调用方保证；独立函数便于测试注入） */
function saveThread(projectRoot: string, record: ThreadRecord): void {
  mkdirSync(threadDir(projectRoot, record.id), { recursive: true });
  const target = threadFile(projectRoot, record.id);
  const tmp = join(threadDir(projectRoot, record.id), `.thread.json.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, target); // 原子替换：崩溃不留半截 thread.json
}

export function readThread(projectRoot: string, threadId: string): ThreadRecord | null {
  try {
    const raw = JSON.parse(readFileSync(threadFile(projectRoot, threadId), "utf8")) as Partial<ThreadRecord>;
    if (!raw || typeof raw.id !== "string" || typeof raw.title !== "string" || !Array.isArray(raw.runIds)) return null;
    return {
      id: raw.id,
      title: raw.title,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      runIds: raw.runIds.filter((x): x is string => typeof x === "string"),
    };
  } catch {
    return null;
  }
}

export function createThread(
  projectRoot: string,
  title: string,
  now: () => Date = () => new Date(),
): ThreadRecord {
  const cleanTitle = title.replace(/\s+/g, " ").trim().slice(0, 40) || "未命名需求";
  let seq = 0;
  let id = threadIdFor(cleanTitle, now);
  while (existsSync(threadDir(projectRoot, id))) {
    seq += 1;
    id = threadIdFor(cleanTitle, now, seq);
  }
  const ts = now().toISOString();
  const rec: ThreadRecord = { id, title: cleanTitle, createdAt: ts, updatedAt: ts, runIds: [] };
  saveThread(projectRoot, rec);
  return rec;
}

function ensureThread(projectRoot: string, threadId: string, title: string): ThreadRecord {
  const existing = readThread(projectRoot, threadId);
  if (existing) return existing;
  const cleanTitle = title.replace(/\s+/g, " ").trim().slice(0, 40) || "未命名需求";
  const ts = new Date().toISOString();
  const rec: ThreadRecord = { id: threadId, title: cleanTitle, createdAt: ts, updatedAt: ts, runIds: [] };
  saveThread(projectRoot, rec);
  return rec;
}

/** 把 run 追加进需求线（幂等）；thread 记录不存在时按给定 id 补建（兼容测试/外部启动）。 */
export function addRunToThread(
  projectRoot: string,
  threadId: string,
  run: { id: RunId; title?: string; request?: string },
): ThreadRecord {
  const th = ensureThread(projectRoot, threadId, run.title?.trim() || run.request?.trim() || threadId);
  if (!th.runIds.includes(run.id)) th.runIds.push(run.id);
  th.updatedAt = new Date().toISOString();
  saveThread(projectRoot, th);
  return th;
}

export function listThreads(projectRoot: string): ThreadRecord[] {
  const root = threadsRoot(projectRoot);
  if (!existsSync(root)) return [];
  const out: ThreadRecord[] = [];
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const t = readThread(projectRoot, ent.name);
      if (t) out.push(t);
    }
  } catch {
    /* 读取失败按无需求线处理（不阻塞启动） */
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function latestThread(projectRoot: string): ThreadRecord | null {
  return listThreads(projectRoot)[0] ?? null;
}

const CURRENT_FILE = "current.json";

export function setCurrentThread(projectRoot: string, threadId: string | null): void {
  try {
    const root = threadsRoot(projectRoot);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, CURRENT_FILE), JSON.stringify({ threadId: threadId ?? null }));
  } catch {
    /* 指针写失败不影响运行（仅影响下次启动的记忆） */
  }
}

/** 当前需求线：显式指针优先；指针缺失/损坏时回落最近更新的需求线（保证重启后续写不丢）。 */
export function currentThread(projectRoot: string): ThreadRecord | null {
  try {
    const raw = JSON.parse(readFileSync(join(threadsRoot(projectRoot), CURRENT_FILE), "utf8")) as { threadId?: string | null };
    if (raw.threadId === null) return null; // 用户显式开了新需求线
    if (typeof raw.threadId === "string") {
      const t = readThread(projectRoot, raw.threadId);
      if (t) return t;
    }
  } catch {
    /* 无指针 → 回落最近需求线 */
  }
  return latestThread(projectRoot);
}

/** 需求线工作区里的产物清单（相对路径；排除 thread.json）。限制数量避免上下文膨胀。 */
export function listThreadArtifacts(artifactDir: string, limit = 40): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    if (out.length >= limit) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= limit) return;
      if (ent.name.startsWith(".")) continue;
      if (!rel && (ent.name === "thread.json" || ent.name === "diagnosis-latest.md" || ent.name === "tasks.md")) continue;
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(join(dir, ent.name), r);
      else out.push(r);
    }
  };
  walk(artifactDir, "");
  return out.sort();
}

/** 需求线上下文块（注入每步指令）：任务线、共享产物目录、已有产物、此前阶段。纯函数便于测试。 */
export function formatThreadContext(
  thread: ThreadRecord,
  artifactDir: string,
  priorRuns: ThreadRunRef[],
): string {
  const artifacts = listThreadArtifacts(artifactDir);
  const lines = [
    "# 当前需求线（同一需求的累积工作区——产物在此目录跨 run 累积）",
    `需求线：${thread.title}（${thread.id}）`,
    `共享产物目录（沿用已有文件；直接在此目录读写，不要另起炉灶）：${artifactDir}`,
    artifacts.length > 0 ? `已有产物：\n${artifacts.map((f) => `- ${f}`).join("\n")}` : "已有产物：（暂无）",
  ];
  if (priorRuns.length > 0) {
    lines.push(
      "此前阶段（按时间顺序；其产物已在上面的共享目录中）：",
      ...priorRuns.slice(-8).map((r) => `- ${r.path ?? "?"} · ${r.status ?? "?"} · ${r.title ?? r.id}（run ${r.id}）`),
    );
  }
  lines.push("要求：先读已有产物，在已确认内容上增量推进；不要丢弃或重写无关内容。");
  return lines.join("\n");
}

/** run 专属执行/审计文件：不属于要迁移到需求线共享工作区的“产品交付物”。 */
const RUN_INTERNAL_FILES = new Set(["run.json", "phase-history.jsonl", "mr-body.md", "diagnosis-latest.md", "tasks.md"]);

/** 迁移旧 run 的产物到需求线共享工作区（存量兼容）：只复制交付物，跳过 run 审计/内部文件；
 *  目标已有同名项时保留现有（新工作区优先，不覆盖已确认内容）。返回迁移的顶层条目名。 */
export function adoptRunArtifacts(runDir: string, targetDir: string): string[] {
  const copied: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(runDir, { withFileTypes: true });
  } catch {
    return copied;
  }
  mkdirSync(targetDir, { recursive: true });
  for (const ent of entries) {
    if (RUN_INTERNAL_FILES.has(ent.name) || ent.name.startsWith(".")) continue;
    const dest = join(targetDir, ent.name);
    if (existsSync(dest)) continue;
    try {
      cpSync(join(runDir, ent.name), dest, { recursive: true });
      copied.push(ent.name);
    } catch {
      /* 单个条目复制失败不阻塞其余产物迁移 */
    }
  }
  return copied.sort();
}
