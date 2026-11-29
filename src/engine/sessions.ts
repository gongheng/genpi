// 会话转录回收（clean --sessions）：pi 每步会话持久于 <agentDir>/sessions/<cwd 编码>/<ts>_<sessionId>.jsonl，
// 此前只写不删、run.sessionIds 也从未写入——成本付了、审计索引没有、磁盘只增不减。本模块补齐回收面：
//   ① 终态 run 索引到的会话文件（sessionIds 落账后可精确定位）
//   ② 孤儿目录：cwd 编码对应的原目录已不存在（测试残留 / 已删 worktree）
// 终态 = done/rejected（与 engine.resume 「不可恢复」判定对齐）。⚠ stopped 不是终态：ESC 中断/自动捆置/预算耗尽都是它，
// 可 --resume 续跑，其会话转录是审计链的一部分——进保护集任何模式不动（genpi clean 对 stopped 有「未推送分支保留」防丢保护，会话清理没有同等保护，不得同等对待）。
// active/gate/stopped run 的 worktree 目录一律不动；活跃 cwd 目录、未被任何 run 索引的文件一律不动（干跑列示，--force 执行）。
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SessionCleanupEntry {
  kind: "file" | "dir";
  path: string;
  /** 归属说明：run id 或「孤儿目录」 */
  owner: string;
  reason: string;
}

/** pi 的 cwd→目录名编码（session-manager.js getDefaultSessionDirPath 同规则）：去首斜杠，/ \ : 换 -，两端 -- */
export function encodeCwd(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** 目录名 → 原始路径（尽力解码，仅用于展示）。
 *  ⚠ 不可用于存在性判定：编码把 / \ : 都换成 -，原路径中的 - 无法区分（/T/probe-x → 解码成 /T/probe/x）——
 *  用它判孤儿会把活项目误判成不存在而删掉其会话。孤儿判定改走 encodeCwd 正向白名单（见 planSessionCleanup）。 */
export function decodeCwd(dirName: string): string | null {
  const m = /^--(.*)--$/.exec(dirName);
  if (!m) return null;
  return `/${m[1]!.replace(/-/g, "/")}`;
}

/** 干跑计划（纯函数，fs 注入可测）：
 *  - 终态 run 的 sessionIds → 对应 cwd 目录下的 <ts>_<sessionId>.jsonl（只删精确匹配）
 *  - 孤儿目录：正向白名单（encodeCwd(已知 cwd)）且该 cwd 已不存在；--orphans 才按解码列示白名单外目录
 *  注意：run 的会话 cwd 可能是 worktree 路径（已删）——该目录按孤儿规则整体入列，sessionIds 文件无需单列。
 *  listDir 契约：返回目录下全部条目名（不过滤）——根下用 /^--.*--$/ 识别编码目录，子目录下用 .jsonl 识别转录文件 */
export function planSessionCleanup(
  runs: { id: string; status: string; sessionIds: string[]; worktree?: string }[],
  opts: {
    sessionsRoot: string;
    projectRoot: string;
    cwdExists: (p: string) => boolean;
    listDir: (dir: string) => string[];
    /** includeUnknown：白名单外的目录也按「解码后路径不存在」判孤儿（需用户显式 --orphans；解码不可逆故有误判风险，干跑可见） */
    includeUnknown?: boolean;
  },
): SessionCleanupEntry[] {
  const plan: SessionCleanupEntry[] = [];
  const finished = runs.filter((r) => r.status === "done" || r.status === "rejected"); // 真终态（stopped 可 resume，不算）
  // ① 真终态 run 索引的会话文件。注意 cwd 分布：worktree 建立前的步骤（CLARIFY/DESIGN…）cwd 是项目根，
  //    建立后（IMPLEMENT…）是 worktree——同一 run 的 sessionIds 可能跨两个目录，两个都查（?? 二选一会漏掉早期会话）
  const byDir = new Map<string, Set<string>>();
  for (const r of finished) {
    if (r.sessionIds.length === 0) continue;
    const dirs = r.worktree ? [join(opts.sessionsRoot, encodeCwd(r.worktree)), join(opts.sessionsRoot, encodeCwd(opts.projectRoot))] : [join(opts.sessionsRoot, encodeCwd(opts.projectRoot))];
    for (const dir of dirs) {
      const set = byDir.get(dir) ?? new Set<string>();
      for (const sid of r.sessionIds) set.add(sid);
      byDir.set(dir, set);
    }
  }
  for (const [dir, sids] of byDir) {
    for (const f of opts.listDir(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const sid = /_([0-9a-f-]{36})\.jsonl$/i.exec(f)?.[1];
      if (sid && sids.has(sid)) plan.push({ kind: "file", path: join(dir, f), owner: sid, reason: "终态 run 索引的会话转录" });
    }
  }
  // ② 孤儿目录：不解码（decodeCwd 不可逆，误判会删活项目会话）——用正向白名单：
  //    候选目录 ∈ { 项目根, 真终态 run 的 worktree } 的编码 且 该 cwd 已不存在 → 孤儿；
  //    非终态（active/gate/stopped）run 的 worktree 目录进「保护集」（--orphans 也不得触碰：run 可能 resume）；
  //    其余白名单外目录（pi /resume 的用户会话、其他项目）默认不动，--orphans 才按解码判存在性列示。
  const known = new Map<string, string>(); // encodeCwd(cwd) → cwd（可判孤儿的白名单：项目根 + 真终态 run 的 worktree）
  known.set(encodeCwd(opts.projectRoot), opts.projectRoot);
  for (const r of finished) if (r.worktree) known.set(encodeCwd(r.worktree), r.worktree);
  const protectedDirs = new Set<string>(); // 非终态 run 的 worktree：任何模式都不动（stopped 可 resume，其转录是审计链）
  for (const r of runs) if (r.status !== "done" && r.status !== "rejected" && r.worktree) protectedDirs.add(encodeCwd(r.worktree));
  for (const d of opts.listDir(opts.sessionsRoot)) {
    if (!/^--.*--$/.test(d)) continue; // 只看 cwd 编码目录（根下可能有其他文件）
    if (protectedDirs.has(d)) continue;
    const cwd = known.get(d);
    if (cwd && !opts.cwdExists(cwd)) {
      plan.push({ kind: "dir", path: join(opts.sessionsRoot, d), owner: d, reason: `孤儿目录（原 cwd 不存在：${cwd}）` });
    } else if (!cwd && opts.includeUnknown) {
      // 白名单外（测试残留/已删的其他项目）：尽力解码判存在性——仅展示用途的解码，干跑列示后由人确认
      const guess = decodeCwd(d);
      if (guess && !opts.cwdExists(guess)) {
        plan.push({ kind: "dir", path: join(opts.sessionsRoot, d), owner: d, reason: `未知来源目录（解码 ${guess} 不存在；--orphans 才入列，请核对）` });
      }
    }
  }
  return plan;
}

/** 执行：文件 rm、目录 rmSync recursive；单条失败不阻断。返回与 plan 等长的结果。 */
export function executeSessionCleanup(plan: SessionCleanupEntry[]): { path: string; ok: boolean; note: string }[] {
  const results: { path: string; ok: boolean; note: string }[] = [];
  for (const e of plan) {
    try {
      if (e.kind === "dir") {
        rmSync(e.path, { recursive: true, force: true });
        results.push({ path: e.path, ok: true, note: e.reason.startsWith("未知来源") ? "未知来源目录已删" : "孤儿目录已删" }); // 与干跑语义一致
      } else {
        if (!existsSync(e.path)) {
          results.push({ path: e.path, ok: true, note: "已不存在（可能随孤儿目录一并删除）" });
          continue;
        }
        rmSync(e.path, { force: true });
        results.push({ path: e.path, ok: true, note: "会话转录已删" });
      }
    } catch (err) {
      results.push({ path: e.path, ok: false, note: `删除失败：${String(err).slice(0, 80)}` });
    }
  }
  return results;
}

/** 清理 ① 后留下的空 cwd 目录（非孤儿但已无转录）：返回删除的目录数。
 *  只删「本项目相关的」空目录（项目根或任一 run 的 worktree 编码）——其他项目的空目录不归本项目管，不动。 */
export function pruneEmptySessionDirs(sessionsRoot: string, listDir: (dir: string) => string[], ownedDirs?: Set<string>): number {
  let n = 0;
  for (const d of listDir(sessionsRoot)) {
    if (!/^--.*--$/.test(d)) continue;
    if (ownedDirs && !ownedDirs.has(d)) continue; // 非本项目目录：不动
    const full = join(sessionsRoot, d);
    try {
      if (statSync(full).isDirectory() && listDir(full).length === 0) {
        rmSync(full, { recursive: true, force: true });
        n++;
      }
    } catch {
      /* 单目录失败不阻断 */
    }
  }
  return n;
}
