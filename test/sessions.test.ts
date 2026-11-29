// 会话转录回收（clean --sessions）：规划纯函数 + 执行；编码规则与 pi session-manager 同源（金丝雀钉住）
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeCwd, encodeCwd, executeSessionCleanup, planSessionCleanup, pruneEmptySessionDirs } from "../src/engine/sessions";

const dirs: string[] = [];
function mkd(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir); // 契约：不过滤（plan/prune 自行按 /^--.*--$/ 与 .jsonl 识别）
  } catch {
    return [];
  }
};
/** 在 sessionsRoot 下伪造 pi 布局：<encodeCwd(cwd)>/<ts>_<sessionId>.jsonl */
function seed(sessionsRoot: string, cwd: string, sessionId: string): string {
  const dir = join(sessionsRoot, encodeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `2026-11-29T12-00-00-000Z_${sessionId}.jsonl`);
  writeFileSync(f, "{}");
  return f;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("clean --sessions：会话转录回收", () => {
  it("① cwd 编解码与 pi 同规则：去首斜杠、分隔符换 -、两端 --；decode 仅展示用（不可逆）", () => {
    expect(encodeCwd("/Users/gh/code/x")).toBe("--Users-gh-code-x--");
    expect(encodeCwd("/Users/gh/Documents/workspace/genpi")).toBe("--Users-gh-Documents-workspace-genpi--");
    expect(decodeCwd("--Users-gh-code-x--")).toBe("/Users/gh/code/x");
    expect(decodeCwd("not-encoded")).toBeNull();
    // 实测目录名（真实 ~/.genpi/sessions 布局）往返一致
    const real = "--Users-gh-Documents-workspace-genpi--";
    expect(encodeCwd(decodeCwd(real)!)).toBe(real);
    // ⚠ 不可逆实证：原路径中的 - 解码后变 /（tmpdir 名常含 -）——孤儿判定因此不能依赖 decode
    expect(decodeCwd(encodeCwd("/T/probe-x/proj"))).toBe("/T/probe/x/proj");
  });

  it("② 规划：真终态（done/rejected）的 sessionIds 精确命中；stopped/active/未索引不动；孤儿目录走正向白名单；--orphans 才列示未知来源", () => {
    const root = mkd("genpi-sess-plan-");
    const sessionsRoot = join(root, "sessions");
    const projectRoot = join(root, "proj"); // 存在
    mkdirSync(projectRoot, { recursive: true });
    const liveWt = join(root, "wt-done"); // done run 的 worktree（已删 → 白名单命中且不存在 → 孤儿）
    const stoppedWt = join(root, "wt-stopped"); // stopped run 的 worktree（已删）——保护集：可 resume，转录是审计链
    const activeWt = join(root, "wt-active"); // active run 的 worktree（已删）——保护集
    const SID_DONE = "aaaaaaaa-1111-2222-3333-444444444444";
    const SID_STOPPED = "bbbbbbbb-1111-2222-3333-444444444444";
    const SID_ACTIVE = "cccccccc-1111-2222-3333-444444444444";
    const SID_UNINDEXED = "dddddddd-1111-2222-3333-444444444444";
    seed(sessionsRoot, projectRoot, SID_DONE);
    seed(sessionsRoot, projectRoot, SID_ACTIVE); // 活跃 run 的会话：不动
    seed(sessionsRoot, projectRoot, SID_UNINDEXED); // 未被任何 run 索引：不动（可能是 pi /resume 的用户会话）
    seed(sessionsRoot, liveWt, SID_DONE);
    seed(sessionsRoot, stoppedWt, SID_STOPPED);
    seed(sessionsRoot, activeWt, SID_ACTIVE);
    seed(sessionsRoot, join(root, "test-leftover"), "ffffffff-1111-2222-3333-444444444444"); // 白名单外残留

    const runs = [
      { id: "r-done", status: "done", sessionIds: [SID_DONE], worktree: liveWt },
      { id: "r-stopped", status: "stopped", sessionIds: [SID_STOPPED], worktree: stoppedWt },
      { id: "r-active", status: "active", sessionIds: [SID_ACTIVE], worktree: activeWt },
    ];
    const base = { sessionsRoot, projectRoot, cwdExists: (p: string) => existsSync(p), listDir };
    const plan = planSessionCleanup(runs, base);
    const files = plan.filter((e) => e.kind === "file").map((e) => e.path);
    const dirPaths = plan.filter((e) => e.kind === "dir").map((e) => e.path);

    expect(files.filter((f) => f.includes(SID_DONE)).length).toBe(2); // done 索引的两份转录（项目根 + worktree）→ 均入列
    expect(files.some((f) => f.includes(SID_STOPPED))).toBe(false); // stopped（可 resume）→ 不动，即使 worktree 已删
    expect(files.some((f) => f.includes(SID_ACTIVE))).toBe(false); // active → 不动
    expect(files.some((f) => f.includes(SID_UNINDEXED))).toBe(false); // 未索引 → 不动
    expect(dirPaths).toEqual([join(sessionsRoot, encodeCwd(liveWt))]); // 只有 done run 的已删 worktree → 孤儿
    expect(dirPaths.some((d) => d.includes(encodeCwd(projectRoot)))).toBe(false); // 项目根存在 → 不是孤儿
    expect(dirPaths.some((d) => d.includes(encodeCwd(stoppedWt)))).toBe(false); // stopped 的 worktree 目录 → 保护集不动
    expect(dirPaths.some((d) => d.includes(encodeCwd(activeWt)))).toBe(false); // active 的 worktree 目录 → 保护集不动
    expect(dirPaths.some((d) => d.includes("test-leftover"))).toBe(false); // 白名单外 → 默认不动

    // --orphans：保护集仍优先（stopped/active 目录不得因「白名单外」被绕过），只多列真正的未知来源
    const plan2 = planSessionCleanup(runs, { ...base, includeUnknown: true });
    const unknown = plan2.filter((e) => e.kind === "dir" && e.reason.startsWith("未知来源"));
    expect(unknown.map((e) => e.path)).toEqual([join(sessionsRoot, encodeCwd(join(root, "test-leftover")))]);
    expect(plan2.filter((e) => e.kind === "dir").some((e) => e.path.includes(encodeCwd(stoppedWt)))).toBe(false); // --orphans 也不绕过 stopped 保护
  });

  it("③ 执行：文件/目录删除、已不存在幂等；空目录回收只清空目录", () => {
    const root = mkd("genpi-sess-exec-");
    const sessionsRoot = join(root, "sessions");
    const projA = join(root, "a");
    const projB = join(root, "b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    const fA = seed(sessionsRoot, projA, "aaaaaaaa-1111-2222-3333-444444444444");
    seed(sessionsRoot, projB, "bbbbbbbb-1111-2222-3333-444444444444"); // B 保留一个文件 → 目录不空
    const results = executeSessionCleanup([
      { kind: "file", path: fA, owner: "x", reason: "t" },
      { kind: "file", path: fA, owner: "x", reason: "重复入列 → 幂等" },
      { kind: "file", path: join(sessionsRoot, "nope.jsonl"), owner: "y", reason: "不存在" },
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(existsSync(fA)).toBe(false);
    expect(results[1]!.note).toContain("已不存在");
    // 空目录回收：A 目录（文件已删）被清；B 目录（仍有文件）保留
    const pruned = pruneEmptySessionDirs(sessionsRoot, listDir);
    expect(pruned).toBe(1);
    expect(existsSync(join(sessionsRoot, encodeCwd(projA)))).toBe(false);
    expect(existsSync(join(sessionsRoot, encodeCwd(projB)))).toBe(true);
    // ownedDirs 白名单：非本项目的空目录不动（活跃项目恰无会话时，共目录不得被本项目 clean 顺手删掉）
    const projC = join(root, "c"); // 其他项目：空目录
    mkdirSync(join(sessionsRoot, encodeCwd(projC)), { recursive: true });
    mkdirSync(join(sessionsRoot, encodeCwd(projA)), { recursive: true }); // 本项目：空目录
    const pruned2 = pruneEmptySessionDirs(sessionsRoot, listDir, new Set([encodeCwd(projA)]));
    expect(pruned2).toBe(1);
    expect(existsSync(join(sessionsRoot, encodeCwd(projA)))).toBe(false);
    expect(existsSync(join(sessionsRoot, encodeCwd(projC)))).toBe(true); // 他项目空目录保留
  });
});
