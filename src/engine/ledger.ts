// 台账：<项目根>/.genpi/runs/<runId>/（run.json + phase-history.jsonl）——契约 2/12
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CommandEvidence, PathId, RunId, RunRecord } from "../types";

export interface PhaseHistoryEntry {
  ts: string;
  from: string;
  to: string;
  event: string;
  evidence?: CommandEvidence[];
  budgetLeft?: number;
  note?: string;
  /** T38/D6：本步 token 用量（人读格式，如 "in 12.3k/out 1.2k tok"） */
  usage?: string;
  /** 结果协议（v0.4 结构化输出）：tool/yaml——fallback 率观测的数据源 */
  protocol?: string;
}

export interface RoutingLogEntry {
  ts: string;
  path: string;
  by: string;
  tier?: string;
  ms?: number;
  /** 请求原文预览（64 字）——校准抽样用 */
  text: string;
  /** 路由分歧回流（校准闭环）：by=model 且 soft 启发式路径与模型不一致时的启发式路径值（router.routeRequest 落定） */
  conflictWith?: string;
  /** 模型路由失败原因（429/超时/解析失败等）：by=heuristic 时记录，避免静默降级无法排查 */
  routerError?: string;
}

/** 单活跃锁内容。owner/pid 为 2026-12-27 审查新增：旧版锁没有这两个字段。 */
interface ActiveLockRecord {
  runId: RunId;
  owner?: string;
  pid?: number;
  ts?: string;
}

/** 过期锁接管的仲裁 claim（每次 tryAcquireActive 的接管尝试写一个自己的文件，按名字选唯一赢家）。 */
interface TakeoverClaim {
  runId: RunId;
  owner: string;
  pid: number;
  ts: number;
}

type LockVerdict = { kind: "mine" } | { kind: "held"; runId: RunId } | { kind: "stale" };

/** 接管 claim 文件前缀（点开头：listRuns 不把它当 run 目录；文件也不是目录，不干扰 runs 枚举）。 */
const TAKEOVER_PREFIX = ".active-takeover-";
/** 等同一批接管者都把 claim 写下来再选赢家，避免后写者看不到先写者。 */
const TAKEOVER_GRACE_MS = 40;
/** 输家等待赢家把主锁落盘的窗口（超过仍未见主锁时按赢家 claim 的结果处理）。 */
const TAKEOVER_WAIT_MS = 1500;
/** claim 超过此时长视为崩溃/悬挂残留，不再参与仲裁（正常接管是毫秒级）。 */
const TAKEOVER_CLAIM_STALE_MS = 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** pid 存活探测：ESRCH = 已退出；EPERM = 存在但无权发信号（视为活着）。 */
function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface Ledger {
  initRun(projectRoot: string, path: PathId, request: string, title?: string): Promise<{ runId: RunId; runDir: string }>;
  runDir(projectRoot: string, runId: RunId): Promise<string>;
  listRuns(projectRoot: string): Promise<RunRecord[]>;
  readRun(runDir: string): Promise<RunRecord>;
  writeRun(runDir: string, rec: RunRecord): Promise<void>;
  appendHistory(runDir: string, entry: PhaseHistoryEntry): Promise<void>;
  /** 交互v2#1：路由决策全量入史（含 chat——不建 run 也有审计；B 方案校准的持续数据源，补 T30 只记 run 的盲区） */
  appendRouting(projectRoot: string, entry: RoutingLogEntry): Promise<void>;
  /** 会话滚动摘要（契约 24/E 底座）：run 终态追加一行；新 run 注入最近 n 条作背景 */
  appendConversation(projectRoot: string, line: string): Promise<void>;
  recentConversation(projectRoot: string, n?: number): Promise<string[]>;
  /** 契约 15（P1/TOCTOU 原子化）：wx 独占创建单活跃占位（owner=本 ledger 实例）。
   *  - 本实例已持有同一 run → null（自持幂等，续跑不误伤）；
   *  - 他人持有（即使 runId 相同：同一 run 正被另一进程/实例驱动）→ 返回占位者 runId；
   *  - 占位指向终态/崩溃残留（持有者 pid 不可达）→ 经 claim 仲裁原子接管后返回 null。
   *  旧版无 owner/pid 的锁无法证明持有者存活，按过期锁走同一仲裁接管路径。 */
  tryAcquireActive(projectRoot: string, runId: RunId): Promise<RunId | null>;
  /** 释放占位（仅当占位属于该 run 且由本实例持有；旧版无 owner 按 runId 兼容；幂等，防误删他人占位） */
  releaseActive(projectRoot: string, runId: RunId): Promise<void>;
}

/** 可续跑的 run 状态——TUI 打开期「继续」提示、`genpi runs --active`、`--resume` 同一口径（终态 done/rejected 只能 clean）。 */
export function isResumable(status: RunRecord["status"]): boolean {
  return status === "active" || status === "gate" || status === "stopped";
}

export function runIdFor(path: PathId, titleOrRequest: string, now: () => Date, seq = 0): string {
  const d = now();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const slug =
    titleOrRequest
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .slice(0, 3)
      .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
      .filter(Boolean)
      .join("-") || "run";
  return seq > 0 ? `${stamp}-${path}-${slug}-${seq}` : `${stamp}-${path}-${slug}`;
}

export function createFsLedger(now: () => Date = () => new Date()): Ledger {
  const runsRoot = (projectRoot: string) => join(projectRoot, ".genpi", "runs");
  // 每个 ledger 实例一个 owner：区分“同进程内的另一个实例 / 另一个进程”，同时保持本实例续跑幂等
  const owner = `${process.pid}-${randomUUID()}`;
  const lockPathOf = (projectRoot: string) => join(runsRoot(projectRoot), "active.lock");
  const lockContent = (runId: RunId) =>
    `${JSON.stringify({ runId, owner, pid: process.pid, ts: now().toISOString() })}\n`;

  const readLock = async (lockPath: string): Promise<ActiveLockRecord | null> => {
    try {
      const raw = JSON.parse(await readFile(lockPath, "utf8")) as Partial<ActiveLockRecord>;
      if (!raw || typeof raw.runId !== "string" || raw.runId.length === 0) return null;
      return raw as ActiveLockRecord;
    } catch {
      return null; // 缺失/损坏锁 = 过期，可接管
    }
  };

  const readRunStatus = async (projectRoot: string, runId: RunId): Promise<RunRecord["status"] | null> => {
    try {
      const rec = JSON.parse(await readFile(join(runsRoot(projectRoot), runId, "run.json"), "utf8")) as Partial<RunRecord>;
      return typeof rec.status === "string" ? rec.status : null;
    } catch {
      return null; // run 缺失/不可读 = 崩溃残留，可接管
    }
  };

  const evaluateLock = async (projectRoot: string, requestedRunId: RunId, lock: ActiveLockRecord | null): Promise<LockVerdict> => {
    if (!lock) return { kind: "stale" };
    const status = await readRunStatus(projectRoot, lock.runId);
    const liveRun = status === "active" || status === "gate";
    if (typeof lock.owner === "string") {
      if (lock.owner === owner) {
        if (lock.runId === requestedRunId) return { kind: "mine" };
        return liveRun ? { kind: "held", runId: lock.runId } : { kind: "stale" };
      }
      // 其他实例：目标 run 仍活跃且持有者进程活着才是真占用；进程已死（崩溃残留）→ 可接管
      return liveRun && pidAlive(lock.pid) ? { kind: "held", runId: lock.runId } : { kind: "stale" };
    }
    // 旧版锁（无 owner/pid）：无法证明持有者存活——运行态也走原子接管仲裁（升级后崩溃残留同样可恢复）
    return { kind: "stale" };
  };

  /** 列出仍有效的接管 claim（pid 活着且未超时）；顺带清理死/过期 claim。按文件名时间序排序。 */
  const liveTakeoverClaims = async (runsDir: string): Promise<{ name: string; runId: RunId }[]> => {
    let names: string[];
    try {
      names = await readdir(runsDir);
    } catch {
      return [];
    }
    const out: { name: string; runId: RunId }[] = [];
    for (const name of names) {
      if (!name.startsWith(TAKEOVER_PREFIX)) continue;
      try {
        const raw = JSON.parse(await readFile(join(runsDir, name), "utf8")) as Partial<TakeoverClaim>;
        const stale =
          typeof raw.ts !== "number" || Date.now() - raw.ts > TAKEOVER_CLAIM_STALE_MS || !pidAlive(raw.pid);
        if (stale) {
          await rm(join(runsDir, name), { force: true }).catch(() => {});
          continue;
        }
        if (typeof raw.runId !== "string" || typeof raw.owner !== "string" || typeof raw.pid !== "number") continue;
        out.push({ name, runId: raw.runId });
      } catch {
        /* 正在写/已被清理的 claim：忽略，下一轮再看 */
      }
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };

  /** 过期锁的原子接管：每个参与者先写一个唯一 claim 文件（永不删别人的有效 claim），等待宽限期后
   *  按文件名（时间序）选出唯一赢家；只有赢家 tmp+rename 替换主锁，输家只重读结果。
   *  这样规避旧实现「读→rm→wx」里两个接管者互相删掉对方刚写入锁的双赢窗口。 */
  const arbitrateTakeover = async (
    projectRoot: string,
    runId: RunId,
  ): Promise<"acquired" | "retry" | { held: RunId }> => {
    const runsDir = runsRoot(projectRoot);
    const lockPath = join(runsDir, "active.lock");
    const claimName = `${TAKEOVER_PREFIX}${String(Date.now()).padStart(16, "0")}-${process.pid}-${randomUUID()}`;
    const claimPath = join(runsDir, claimName);
    await writeFile(claimPath, JSON.stringify({ runId, owner, pid: process.pid, ts: Date.now() }), { flag: "wx" });
    try {
      await sleep(TAKEOVER_GRACE_MS);
      const claims = await liveTakeoverClaims(runsDir);
      const winner = claims[0];
      if (!winner || winner.name !== claimName) {
        // 输家：有界等待赢家落主锁；期间若主锁变为他人持有 → 直接返回占位者
        const deadline = Date.now() + TAKEOVER_WAIT_MS;
        for (;;) {
          const verdict = await evaluateLock(projectRoot, runId, await readLock(lockPath));
          if (verdict.kind === "mine") return "acquired";
          if (verdict.kind === "held") return { held: verdict.runId };
          if (Date.now() >= deadline) {
            const still = (await liveTakeoverClaims(runsDir)).find((c) => c.name === winner?.name);
            if (still) return { held: still.runId }; // 赢家 claim 仍有效：它即将落锁，按它占位处理
            return "retry";
          }
          await sleep(15);
        }
      }
      // 赢家：写锁前再判一次（防止评估后、写锁前已有别的路径把主锁变成有效占位）
      const verdict = await evaluateLock(projectRoot, runId, await readLock(lockPath));
      if (verdict.kind === "mine") return "acquired";
      if (verdict.kind === "held") return { held: verdict.runId };
      const tmp = join(runsDir, `${TAKEOVER_PREFIX}${process.pid}-${randomUUID()}.tmp`);
      try {
        await writeFile(tmp, lockContent(runId));
        await rename(tmp, lockPath); // 原子替换：读方永远看不到半截 JSON
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
      return "acquired";
    } finally {
      await rm(claimPath, { force: true }).catch(() => {});
    }
  };

  return {
    async initRun(projectRoot, path, request, title) {
      let seq = 0;
      let runId = runIdFor(path, title || request, now); // 空串 title 兑底原话（T23：?? 只挡 nullish，不挡 ""）
      let dir = join(runsRoot(projectRoot), runId);
      const { existsSync } = await import("node:fs");
      while (existsSync(dir)) {
        seq += 1;
        runId = runIdFor(path, title || request, now, seq); // 冲突重试同源（T23：曾误用 request 致 seq 变体 slug 基底不一致）
        dir = join(runsRoot(projectRoot), runId);
      }
      await mkdir(dir, { recursive: true });
      const rec: RunRecord = {
        id: runId,
        path,
        ...(title ? { title } : {}), // 标题落账（人读）；request 原文不修饰（审计）
        request,
        status: "active",
        currentState: "INIT",
        budget: {},
        createdTs: now().toISOString(),
        sessionIds: [],
      };
      await writeFile(join(dir, "run.json"), JSON.stringify(rec, null, 2)); // 首建无旧文件可损坏；后续一律走 writeRun 原子替换
      return { runId, runDir: dir };
    },
    async runDir(projectRoot, runId) {
      const dir = join(runsRoot(projectRoot), runId);
      const { existsSync } = await import("node:fs");
      if (!existsSync(join(dir, "run.json"))) throw new Error(`run 不存在: ${runId}`);
      return dir;
    },
    async listRuns(projectRoot) {
      const root = runsRoot(projectRoot);
      const { existsSync } = await import("node:fs");
      if (!existsSync(root)) return [];
      const names = (await readdir(root)).filter((n) => !n.startsWith(".") && n !== "active.lock");
      const runs: RunRecord[] = [];
      for (const n of names) {
        try {
          runs.push(JSON.parse(await readFile(join(root, n, "run.json"), "utf8")) as RunRecord);
        } catch {
          // 跳过损坏目录
        }
      }
      return runs.sort((a, b) => a.createdTs.localeCompare(b.createdTs));
    },
    async readRun(runDir) {
      return JSON.parse(await readFile(join(runDir, "run.json"), "utf8")) as RunRecord;
    },
    async writeRun(runDir, rec) {
      // 原子写（P0）：先写 tmp 再 rename——writeFile 直接覆盖在写入中途被杀会留半截 JSON，
      // 台账损坏则契约 7「进程随便杀重启即续」失效；rename 在 POSIX/Windows 上均原子替换。
      // tmp 带随机后缀：防并发写者同名相撞（一个 rename 掉另一个的 tmp → ENOENT，自审发现）
      const tmp = join(runDir, `run.json.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`);
      await writeFile(tmp, JSON.stringify(rec, null, 2));
      await rename(tmp, join(runDir, "run.json"));
    },
    async appendHistory(runDir, entry) {
      await writeFile(join(runDir, "phase-history.jsonl"), `${JSON.stringify(entry)}\n`, { flag: "a" });
    },
    async appendRouting(projectRoot, entry) {
      const dir = join(projectRoot, ".genpi");
      await mkdir(dir, { recursive: true }); // 父目录自洽（对齐 appendConversation：生产中被 try/catch 吞过）
      const p = join(dir, "routing.jsonl");
      await writeFile(p, `${JSON.stringify(entry)}\n`, { flag: "a" });
      // 滚动防护（对齐 P3/#6 会话摘要裁剪）：超 500 行裁到最近 250
      try {
        const lines = (await readFile(p, "utf8")).split("\n").filter(Boolean);
        if (lines.length > 500) await writeFile(p, `${lines.slice(-250).join("\n")}\n`);
      } catch {
        /* 回读失败不影响 append 主流程 */
      }
    },
    async appendConversation(projectRoot, line) {
      const dir = join(projectRoot, ".genpi");
      const p = join(dir, "conversation.md");
      await mkdir(dir, { recursive: true }); // 父目录自洽：无 runs 先行时也能落盘（生产中被 try/catch 吞过）
      await writeFile(p, `${line}\n`, { flag: "a" });
      // P3/#6：滚动摘要无限增长防护——超 200 行裁到最近 100 行（背景注入只用最近 5 条，裁剪不损语义）
      try {
        const text = await readFile(p, "utf8");
        const lines = text.split("\n").filter(Boolean);
        if (lines.length > 200) await writeFile(p, `${lines.slice(-100).join("\n")}\n`);
      } catch {
        /* 回读失败不影响 append 主流程 */
      }
    },
    async recentConversation(projectRoot, n = 5) {
      try {
        const text = await readFile(join(projectRoot, ".genpi", "conversation.md"), "utf8");
        return text.split("\n").filter(Boolean).slice(-n);
      } catch {
        return []; // 无摘要文件 = 无背景，不崩（契约 10 精神）
      }
    },
    async tryAcquireActive(projectRoot, runId) {
      const lockPath = lockPathOf(projectRoot);
      for (let attempt = 0; attempt < 4; attempt++) {
        // 快路径：wx 独占创建（原子）
        try {
          await writeFile(lockPath, lockContent(runId), { flag: "wx" });
          return null;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
        const verdict = await evaluateLock(projectRoot, runId, await readLock(lockPath));
        if (verdict.kind === "mine") return null;
        if (verdict.kind === "held") return verdict.runId;
        // 过期/旧版锁：原子仲裁接管（同批接管者只有一个赢家）
        const outcome = await arbitrateTakeover(projectRoot, runId);
        if (outcome === "acquired") return null;
        if (outcome === "retry") continue;
        return outcome.held;
      }
      // 多次重试仍无法裁定：按仍被占用处理（调用方会拒绝推进），绝不谎报成功
      const verdict = await evaluateLock(projectRoot, runId, await readLock(lockPath));
      if (verdict.kind === "mine") return null;
      if (verdict.kind === "held") return verdict.runId;
      return (await readLock(lockPath))?.runId ?? runId;
    },
    async releaseActive(projectRoot, runId) {
      const lockPath = lockPathOf(projectRoot);
      const lock = await readLock(lockPath);
      if (!lock || lock.runId !== runId) return; // 无占位/已被他人接管：幂等无操作
      if (typeof lock.owner === "string" && lock.owner !== owner) return; // 只释放本实例持有的占位
      await rm(lockPath, { force: true }); // 旧版无 owner 的锁按 runId 兼容释放
    },
  };
}
