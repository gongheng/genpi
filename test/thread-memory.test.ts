// 需求线记忆（v0.4 §2.8 测试面）：current.md 覆盖式 + history/ 归档 + 晋升/迁移/预算钳制/每轮重注。
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clampMemoryLines,
  clampMemorySections,
  createThread,
  formatThreadContext,
  MEMORY_BUDGET_LINES,
  MEMORY_INJECT_BUDGET_CHARS,
  memoryFilePath,
  memoryPendingPath,
  migrateAllThreads,
  promoteThreadMemory,
  readThreadMemory,
  threadHistoryDir,
} from "../src/engine/threads";

const dirs: string[] = [];
function mkProject(): string {
  const d = mkdtempSync(join(tmpdir(), "genpi-mem-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("需求线记忆 current.md/history（v0.4 §2.8）", () => {
  it("晋升：pending → current；无 pending → null；二次晋升旧版归档 history/", () => {
    const root = mkProject();
    const th = createThread(root, "记忆晋升");
    expect(promoteThreadMemory(root, th.id)).toBeNull(); // 无 pending
    writeFileSync(memoryPendingPath(root, th.id), "# 需求线记忆\n\n## 当前状态\n- v1");
    const r1 = promoteThreadMemory(root, th.id);
    expect(r1).toEqual({ archived: false, lines: 4 });
    expect(readThreadMemory(root, th.id)).toContain("- v1");
    expect(existsSync(memoryPendingPath(root, th.id))).toBe(false);
    // 第二版晋升：旧版进 history
    writeFileSync(memoryPendingPath(root, th.id), "# 需求线记忆\n\n## 当前状态\n- v2");
    const r2 = promoteThreadMemory(root, th.id);
    expect(r2).toEqual({ archived: true, lines: 4 });
    expect(readThreadMemory(root, th.id)).toContain("- v2");
    const hist = readdirSync(threadHistoryDir(root, th.id));
    expect(hist).toHaveLength(1);
    expect(readFileSync(join(threadHistoryDir(root, th.id), hist[0]!), "utf8")).toContain("- v1");
  });

  it("预算钳制：超 500 行截断并留标记；未超原样返回", () => {
    const ok = Array.from({ length: MEMORY_BUDGET_LINES }, (_, i) => `l${i}`).join("\n");
    expect(clampMemoryLines(ok)).toBe(ok);
    const over = ok + "\nextra\nextra2";
    const clamped = clampMemoryLines(over);
    expect(clamped.split("\n").length).toBe(MEMORY_BUDGET_LINES + 2); // 500 行 + 空行 + 标记
    expect(clamped).toContain("超出 500 行预算被截断");
    expect(clamped).not.toContain("extra2");
  });

  it("迁移：conclusion.md → current.md（§1 提入结论）+ 原文归档 history/；幂等", () => {
    const root = mkProject();
    const th = createThread(root, "迁移测试");
    writeFileSync(
      join(root, ".genpi", "threads", th.id, "conclusion.md"),
      "# 整理实施计划\n\n## 1. 结论\n\n三份输入可直接开工；技术栈 Kotlin+Compose。\n\n## 2. 依据\n\n| 1 | 原型含 6 页 |\n",
    );
    const results = migrateAllThreads(root);
    const mine = results.find((r) => r.threadId === th.id)!;
    expect(mine.created).toBe(true);
    const mem = readFileSync(memoryFilePath(root, th.id), "utf8");
    expect(mem).toContain("技术栈 Kotlin+Compose"); // §1 提入
    expect(mem).not.toContain("原型含 6 页"); // §2 不进 current
    const hist = readdirSync(threadHistoryDir(root, th.id));
    expect(hist.some((f) => f.endsWith("-conclusion-original.md"))).toBe(true);
    expect(readFileSync(join(threadHistoryDir(root, th.id), hist.find((f) => f.endsWith("-conclusion-original.md"))!), "utf8")).toContain("## 2. 依据");
    // 幂等
    expect(migrateAllThreads(root).find((r) => r.threadId === th.id)!.created).toBe(false);
  });

  it("每轮重注：formatThreadContext 携带记忆；超 20KB 截断留标记；无记忆不出现该节", () => {
    const root = mkProject();
    const th = createThread(root, "重注测试");
    const base = formatThreadContext(th, "/tmp/adir", []);
    expect(base).not.toContain("需求线记忆");
    const withMem = formatThreadContext(th, "/tmp/adir", [], "# 需求线记忆\n\n## 当前状态\n- 进行到 M3");
    expect(withMem).toContain("需求线记忆");
    expect(withMem).toContain("进行到 M3");
    const big = "x".repeat(MEMORY_INJECT_BUDGET_CHARS + 100);
    const clipped = formatThreadContext(th, "/tmp/adir", [], big);
    expect(clipped).toContain("记忆注入超 20KB 被截断");
    expect(clipped.length).toBeLessThan(MEMORY_INJECT_BUDGET_CHARS + 400);
  });
});

// ---------- v0.5：节级预算钳制 + 晋升互斥锁 ----------

describe("记忆 v0.5（节级预算 / 并发锁）", () => {
  it("clampMemorySections：超预算时「当前状态」「未决」全保，「已确认结论」吃剩余预算", () => {
    const build = (conclusionLines: number) =>
      ["# 需求线记忆", "", "## 当前状态", "- 目标 X", "- 进行到 M3", "", "## 已确认结论", ...Array.from({ length: conclusionLines }, (_, i) => `- 结论 ${i}`), "", "## 未决与待确认", "- 待拍板 Y"].join("\n");
    const clamped = clampMemorySections(build(300), 50);
    expect(clamped).toContain("- 目标 X");
    expect(clamped).toContain("- 进行到 M3");
    expect(clamped).toContain("- 待拍板 Y"); // 关键两节全保
    expect(clamped).toContain("「已确认结论」超预算截断");
    expect(clamped.split("\n").length).toBeLessThan(80);
    // 未超预算原样
    const small = build(5);
    expect(clampMemorySections(small, 500)).toBe(small);
  });

  it("晋升锁：并发第二会话 skip（pending 保留），锁释放后可晋升", async () => {
    const { mkdirSync } = await import("node:fs");
    const root = mkProject();
    const th = createThread(root, "锁测试");
    mkdirSync(join(root, ".genpi", "threads", th.id), { recursive: true });
    // 人为持锁
    const lockPath = join(root, ".genpi", "threads", th.id, ".promote.lock");
    writeFileSync(lockPath, "999");
    writeFileSync(memoryPendingPath(root, th.id), "# 需求线记忆\n\n## 当前状态\n- 并发写入");
    expect(await promoteThreadMemory(root, th.id)).toBeNull(); // 锁在 → skip
    expect(existsSync(memoryPendingPath(root, th.id))).toBe(true); // pending 未丢
    rmSync(lockPath); // 释放
    const r = await promoteThreadMemory(root, th.id);
    expect(r).toEqual({ archived: false, lines: 4 });
    expect(existsSync(lockPath)).toBe(false);
  });
});

  it("修正②：晋升写盘失败也释放锁（不滞留 30s）", async () => {
    const { mkdirSync } = await import("node:fs");
    const root = mkProject();
    const th = createThread(root, "锁泄漏测试");
    const dir = join(root, ".genpi", "threads", th.id);
    mkdirSync(join(dir, "memory.pending.md"), { recursive: true }); // pending 是目录 → readFileSync 必抛（进入 try 后抛错）
    expect(() => promoteThreadMemory(root, th.id)).toThrow(); // 同步函数：失败同步抛
    expect(existsSync(join(dir, ".promote.lock"))).toBe(false); // finally 释放
    expect(existsSync(join(dir, "memory.pending.md"))).toBe(true); // pending 保留可重试
  });

  it("修正③：未知自定义节计入预算——总输出不超 totalBudget", async () => {
    const bigCustom = ["# 需求线记忆", "", "## 其他备注", ...Array.from({ length: 60 }, (_, i) => `- 备注 ${i}`), "", "## 已确认结论", ...Array.from({ length: 60 }, (_, i) => `- 结论 ${i}`), "", "## 未决与待确认", "- 待定"].join("\n");
    const clamped = clampMemorySections(bigCustom, 60);
    expect(clamped.split("\n").length).toBeLessThanOrEqual(62); // 兜底标记 +2 容差
    expect(clamped).toContain("- 待定");
  });
