// 需求线（thread）存储与上下文（test 面）：同一需求的产物共享工作区、跨 run 累积、当前线指针可持久化。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addRunToThread,
  adoptRunArtifacts,
  createThread,
  currentThread,
  formatThreadContext,
  latestThread,
  listThreadArtifacts,
  listThreads,
  readThread,
  setCurrentThread,
  threadDir,
  threadFile,
} from "../src/engine/threads";

const dirs: string[] = [];
function mkProject(): string {
  const d = mkdtempSync(join(tmpdir(), "genpi-thread-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("需求线 threads", () => {
  it("创建/读取/追加 run/列出：thread.json 落盘；run 幂等追加；按 updatedAt 新→旧", () => {
    const root = mkProject();
    const t1 = createThread(root, "钱包 App");
    expect(t1.id).toContain("钱包");
    expect(existsSync(threadFile(root, t1.id))).toBe(true);
    expect(readThread(root, t1.id)?.title).toBe("钱包 App");
    addRunToThread(root, t1.id, { id: "run-1", title: "原型", request: "做原型" });
    addRunToThread(root, t1.id, { id: "run-2", title: "PRD", request: "写PRD" });
    addRunToThread(root, t1.id, { id: "run-2", title: "PRD", request: "写PRD" });
    expect(readThread(root, t1.id)!.runIds).toEqual(["run-1", "run-2"]);
    const t2 = createThread(root, "另一个需求", () => new Date(2030, 0, 1));
    expect(listThreads(root).map((t) => t.id)).toEqual([t2.id, t1.id]);
    expect(latestThread(root)?.id).toBe(t2.id);
    // addRunToThread 对给定但未创建的 id 也能补建 thread（引擎/外部启动容错）
    const t3 = addRunToThread(root, "manual-thread", { id: "r3", title: "手工线" });
    expect(readThread(root, "manual-thread")?.title).toBe("手工线");
    expect(t3.runIds).toEqual(["r3"]);
  });

  it("当前需求线指针：显式设置/读取；null = 用户显式新需求线（不回落旧线）；缺失指针回落最近线", () => {
    const root = mkProject();
    const t1 = createThread(root, "需求一", () => new Date(2026, 11, 27, 10, 0));
    const t2 = createThread(root, "需求二", () => new Date(2026, 11, 27, 11, 0));
    setCurrentThread(root, t1.id);
    expect(currentThread(root)?.id).toBe(t1.id);
    setCurrentThread(root, null);
    expect(currentThread(root)).toBeNull(); // 显式新线：不能被 latest 回落覆盖
    rmSync(join(root, ".genpi", "threads", "current.json"), { force: true });
    expect(currentThread(root)?.id).toBe(t2.id); // 无指针 → 最近更新的线（重启续写不丢）
  });

  it("产物清单：递归、排除 thread.json、排序；上下文包含线标题/共享目录/已有产物/此前阶段", () => {
    const root = mkProject();
    const t = createThread(root, "钱包 App");
    const dir = threadDir(root, t.id);
    mkdirSync(join(dir, "prototype"), { recursive: true });
    writeFileSync(join(dir, "prd.md"), "# PRD");
    writeFileSync(join(dir, "prototype", "index.html"), "<html>");
    writeFileSync(join(dir, "prototype", "detail.html"), "<html>");
    const files = listThreadArtifacts(dir);
    expect(files).toEqual(["prd.md", "prototype/detail.html", "prototype/index.html"]);
    expect(files).not.toContain("thread.json");
    const ctx = formatThreadContext(t, dir, [
      { id: "r1", path: "prototype", title: "钱包原型", status: "done" },
      { id: "r2", path: "prd", title: "钱包 PRD", status: "done" },
    ]);
    expect(ctx).toContain("# 当前需求线");
    expect(ctx).toContain("钱包 App");
    expect(ctx).toContain(dir);
    expect(ctx).toContain("prototype/index.html");
    expect(ctx).toContain("prd.md");
    expect(ctx).toContain("此前阶段");
    expect(ctx).toContain("钱包原型");
    expect(ctx).toContain("钱包 PRD");
    expect(ctx).toContain("先读已有产物");
    // thread.json 是元数据、不是产物
    expect(readFileSync(threadFile(root, t.id), "utf8")).toContain('"runIds"');
  });

  it("存量迁移（adoptRunArtifacts）：复制交付物，跳过 run 审计/内部文件；目标已有同名项不覆盖", () => {
    const root = mkProject();
    const runDir = join(root, "old-run");
    const target = join(root, "thread");
    mkdirSync(join(runDir, "prototype"), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(runDir, "run.json"), "{}");
    writeFileSync(join(runDir, "phase-history.jsonl"), "{}\n");
    writeFileSync(join(runDir, "mr-body.md"), "body");
    writeFileSync(join(runDir, "diagnosis-latest.md"), "diag");
    writeFileSync(join(runDir, "design.md"), "# 设计");
    writeFileSync(join(runDir, "prd.md"), "旧 PRD");
    writeFileSync(join(runDir, "prototype", "index.html"), "<html>old</html>");
    writeFileSync(join(target, "prd.md"), "新 PRD"); // 目标已有：保留现有
    const copied = adoptRunArtifacts(runDir, target);
    expect(copied).toEqual(["design.md", "prototype"]);
    expect(readFileSync(join(target, "design.md"), "utf8")).toBe("# 设计");
    expect(readFileSync(join(target, "prototype", "index.html"), "utf8")).toContain("old");
    expect(readFileSync(join(target, "prd.md"), "utf8")).toBe("新 PRD"); // 不覆盖
    for (const skip of ["run.json", "phase-history.jsonl", "mr-body.md", "diagnosis-latest.md"]) {
      expect(existsSync(join(target, skip))).toBe(false);
    }
  });
});
