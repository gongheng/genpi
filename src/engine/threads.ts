// 需求线（thread）：同一需求的持续工作区。run 是阶段/执行记录；产物落在需求线目录并跨 run 累积。
// 背景（2026-12-27 实践反馈）：一个需求被拆成多个孤立 run——原型一个目录、PRD 一个目录、计划再一个目录，
// 上下文只承接上一轮、PRD 批完也没有下一步；简单问句还因路由降级被做成 run/文件。
// 引入 thread 后：同一会话/同一需求共享 threadId + 产物目录，每个 run 仍保留 run.json/phase-history 供审计。
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
  memory?: string,
): string {
  const artifacts = listThreadArtifacts(artifactDir);
  const lines = [
    "# 当前需求线（同一需求的累积工作区——产物在此目录跨 run 累积）",
    `需求线：${thread.title}（${thread.id}）`,
    `共享产物目录（沿用已有文件；直接在此目录读写，不要另起炉灶）：${artifactDir}`,
    artifacts.length > 0 ? `已有产物：\n${artifacts.map((f) => `- ${f}`).join("\n")}` : "已有产物：（暂无）",
  ];
  // v0.4 §2.5/§2.8：current.md 每轮重注——锚点外置，不随上下文增长衰减
  if (memory && memory.trim().length > 0) {
    const clipped =
      memory.length > MEMORY_INJECT_BUDGET_CHARS
        ? `${memory.slice(0, MEMORY_INJECT_BUDGET_CHARS)}\n<!-- 记忆注入超 20KB 被截断；全文在 current.md -->`
        : memory;
    lines.push("# 需求线记忆（每轮重注的当前有效结论——与旧产物冲突时以此为准）", clipped);
  }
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

// ---------- 需求线记忆（v0.4 §2.8）：current.md 覆盖式 + history/ 追加归档 ----------
// 模型写 memory.pending.md（完整新内容）；引擎是唯一写 current.md 的路径（晋升 = 归档旧版 + 预算钳制）。
// 锚点必须在循环外且每轮重注（§2.5）：上下文再长，current.md 注入不衰减。

export const MEMORY_FILE = "current.md";
export const MEMORY_PENDING_FILE = "memory.pending.md";
export const MEMORY_BUDGET_LINES = 500;
export const MEMORY_INJECT_BUDGET_CHARS = 20_000;

export function memoryFilePath(projectRoot: string, threadId: string): string {
  return join(threadDir(projectRoot, threadId), MEMORY_FILE);
}

export function memoryPendingPath(projectRoot: string, threadId: string): string {
  return join(threadDir(projectRoot, threadId), MEMORY_PENDING_FILE);
}

export function threadHistoryDir(projectRoot: string, threadId: string): string {
  return join(threadDir(projectRoot, threadId), "history");
}

function historyStamp(now: () => Date): string {
  const d = now();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 超预算截断（纯函数）：保留前 maxLines 行 + 尾注截断标记——记忆永远可注入，不被增长拖垮。 */
export function clampMemoryLines(md: string, maxLines = MEMORY_BUDGET_LINES): string {
  const lines = md.split("\n");
  if (lines.length <= maxLines) return md;
  return `${lines.slice(0, maxLines).join("\n")}\n\n<!-- 超出 ${maxLines} 行预算被截断；更早内容见 history/ -->`;
}

/** 节级预算（§2.8）：「当前状态」「未决与待确认」全保（各自节内截断），「已确认结论」用剩余预算——
 *  硬截前 500 行会让中段结论无声丢失，节级裁剪保证最关键的两节永远在场。纯函数可测。 */
export const MEMORY_SECTION_BUDGETS: Record<string, number> = {
  "当前状态": 30,
  "已确认结论": 200,
  "未决与待确认": 20,
};

export function clampMemorySections(md: string, totalBudget = MEMORY_BUDGET_LINES): string {
  const lines = md.split("\n");
  if (lines.length <= totalBudget) return md;
  const header: string[] = [];
  const sections: { name: string; lines: string[] }[] = [];
  for (const line of lines) {
    const m = /^## (.+)$/.exec(line.trim());
    if (m) {
      // 任何「## 节」都成节（自审修正：未知节混进 header 会让兜底截断吞掉后续全部节）
      sections.push({ name: m[1]!.trim(), lines: [line] });
      continue;
    }
    if (sections.length > 0) sections[sections.length - 1]!.lines.push(line);
    else header.push(line);
  }
  // 自审修正：非核心节按「预算上限与实际行数取小」计入固定预算——否则总输出可超 totalBudget
  const fixedBudget = sections.reduce(
    (acc, s) => acc + (s.name === "已确认结论" ? 0 : Math.min(s.lines.length, MEMORY_SECTION_BUDGETS[s.name] ?? 30)),
    0,
  );
  const coreBudget = Math.max(20, totalBudget - header.length - fixedBudget);
  const out: string[] = [...header];
  for (const s of sections) {
    const budget = s.name === "已确认结论" ? coreBudget : MEMORY_SECTION_BUDGETS[s.name] ?? Math.min(s.lines.length, 30);
    out.push(...s.lines.slice(0, budget));
    if (s.lines.length > budget) out.push(`<!-- 「${s.name}」超预算截断（${s.lines.length}→${budget} 行）；更早内容见 history/ -->`);
  }
  // 总预算兜底（自审修正③）：未知自定义节全行保留后，总长仍可能超限——末尾硬截并标注
  if (out.length > totalBudget) {
    out.push(...["", "<!-- 超出总预算被截断；全文见 history/ -->"].slice(0, 2));
    return out.slice(0, totalBudget + 2).join("\n");
  }
  return out.join("\n");
}

/** 晋升互斥锁：同仓多 genpi 会话并发晋升互不覆盖（第二个会话 skip，pending 保留下轮晋升）；崩溃残留锁 30s 后可抢占。 */
function acquirePromoteLock(dir: string): boolean {
  const lock = join(dir, ".promote.lock");
  try {
    const fd = openSync(lock, "wx");
    writeSyncStr(fd, `${process.pid}`);
    closeSync(fd);
    return true;
  } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs > 30_000) {
        unlinkSync(lock);
        return acquirePromoteLock(dir);
      }
    } catch {
      /* 抢占失败按锁在处理 */
    }
    return false;
  }
}
function writeSyncStr(fd: number, s: string): void {
  // node:fs 无 writeSync text 便捷形式（保留 buffer 语义）
  writeFileSync(fd, s);
}
function releasePromoteLock(dir: string): void {
  try {
    unlinkSync(join(dir, ".promote.lock"));
  } catch {
    /* 幂等 */
  }
}

export function readThreadMemory(projectRoot: string, threadId: string): string | null {
  try {
    const raw = readFileSync(memoryFilePath(projectRoot, threadId), "utf8");
    return raw.trim().length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 晋升记忆：memory.pending.md 存在 → 旧 current.md 归档 history/<stamp>.md → pending 钳预算后成为 current.md。
 * 原子性：历史先落盘、pending 改名生效；任一步失败 pending 仍在（下轮重试）。无 pending 返回 null。
 */
export function promoteThreadMemory(
  projectRoot: string,
  threadId: string,
  now: () => Date = () => new Date(),
): { archived: boolean; lines: number } | null {
  const pending = memoryPendingPath(projectRoot, threadId);
  if (!existsSync(pending)) return null;
  mkdirSync(threadDir(projectRoot, threadId), { recursive: true });
  if (!acquirePromoteLock(threadDir(projectRoot, threadId))) return null; // 并发会话：本轮跳过（pending 保留）
  const current = memoryFilePath(projectRoot, threadId);
  let archived = false;
  if (existsSync(current)) {
    mkdirSync(threadHistoryDir(projectRoot, threadId), { recursive: true });
    renameSync(current, join(threadHistoryDir(projectRoot, threadId), `${historyStamp(now)}.md`));
    archived = true;
  }
  let content = "";
  try {
    content = clampMemorySections(readFileSync(pending, "utf8"));
    writeFileSync(current, content);
    rmSync(pending, { force: true });
  } finally {
    releasePromoteLock(threadDir(projectRoot, threadId)); // 自审修正：写盘失败也不泄漏锁（原实现 rmSync 抛错锁滞留 30s）
  }
  return { archived, lines: content.split("\n").length };
}

/**
 * 存量迁移（§4）：conclusion.md 存在且 current.md 缺失 →
 * 原文全文归档 history/<stamp>-conclusion-original.md；§1（结论）提入 current「已确认结论」（钳 200 行）。
 * 幂等：已迁移（current.md 在）直接跳过。
 */
export function migrateConclusionToMemory(
  projectRoot: string,
  threadId: string,
  now: () => Date = () => new Date(),
): { created: boolean; archivedTo?: string } {
  const dir = threadDir(projectRoot, threadId);
  const conclusionPath = join(dir, "conclusion.md");
  const current = memoryFilePath(projectRoot, threadId);
  if (!existsSync(conclusionPath) || existsSync(current)) return { created: false };
  mkdirSync(threadHistoryDir(projectRoot, threadId), { recursive: true });
  const raw = readFileSync(conclusionPath, "utf8");
  const archivedTo = join(threadHistoryDir(projectRoot, threadId), `${historyStamp(now)}-conclusion-original.md`);
  writeFileSync(archivedTo, raw);
  const sections = raw.split(/^## /m);
  const conclusionBody = (sections.find((s) => /^1[.\s]/.test(s)) ?? "")
    .replace(/^1[.\s][^\n]*\n/, "")
    .trim();
  const memory = clampMemoryLines(
    [
      "# 需求线记忆",
      "",
      "## 当前状态",
      "- （由存量 conclusion.md 迁移；重写本节以当前实际进度为准）",
      "",
      "## 已确认结论",
      conclusionBody.split("\n").slice(0, 200).join("\n"),
      "",
      "## 未决与待确认",
      "- 见 history/ 原文的「不确定项/待拍板」节",
      "",
      "<!-- 迁移自 conclusion.md：全文见 history/*-conclusion-original.md -->",
    ].join("\n"),
  );
  writeFileSync(current, memory);
  return { created: true, archivedTo };
}

/** 全项目迁移（genpi migrate / TUI 启动自动触发）：逐需求线幂等迁移。 */
export function migrateAllThreads(
  projectRoot: string,
  now: () => Date = () => new Date(),
): { threadId: string; created: boolean; archivedTo?: string }[] {
  const out: { threadId: string; created: boolean; archivedTo?: string }[] = [];
  const root = threadsRoot(projectRoot);
  if (!existsSync(root)) return out;
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const r = migrateConclusionToMemory(projectRoot, ent.name, now);
      out.push({ threadId: ent.name, ...r });
    }
  } catch {
    /* 目录读取失败按无可迁移处理 */
  }
  return out;
}
