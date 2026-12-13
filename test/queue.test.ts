// run 队列（契约 33）：持久化/原子写/FIFO/移除/损坏容错
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { RunQueue } from "../src/engine/queue";

const dirs: string[] = [];
const mkfile = (): string => {
  const d = mkdtempSync(join(tmpdir(), "genpi-queue-"));
  dirs.push(d);
  return join(d, "queue.json");
};
afterEach(() => {
  import("node:fs").then((fs) => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });
});

describe("RunQueue（契约 33）", () => {
  it("① push/list FIFO takeNext：先进先出，取出即移除", async () => {
    const f = mkfile();
    const q = new RunQueue(f);
    await q.push("任务甲", { path: "feature", reason: "r1", by: "model" });
    await q.push("任务乙", { path: "bugfix", reason: "r2", by: "prefix" });
    expect((await q.list()).map((i) => i.text)).toEqual(["任务甲", "任务乙"]);
    const next = await q.takeNext();
    expect(next?.text).toBe("任务甲");
    expect(next?.route.path).toBe("feature");
    expect((await q.list()).map((i) => i.text)).toEqual(["任务乙"]);
    expect(await q.takeNext()).toMatchObject({ text: "任务乙" });
    expect(await q.takeNext()).toBeNull();
  });

  it("② 持久化：跨实例可读（进程重启不丢）", async () => {
    const f = mkfile();
    await new RunQueue(f).push("跨会话任务", { path: "prd", reason: "r", by: "model", title: "写文档" });
    const q2 = new RunQueue(f);
    expect((await q2.list())).toHaveLength(1);
    expect((await q2.list())[0]).toMatchObject({ text: "跨会话任务", route: { path: "prd", title: "写文档" } });
  });

  it("③ remove 按 id 移除；不存在返回 false", async () => {
    const f = mkfile();
    const q = new RunQueue(f);
    const a = await q.push("甲", { path: "feature", reason: "r", by: "model" });
    const b = await q.push("乙", { path: "research", reason: "r", by: "prefix" });
    expect(await q.remove(a.id)).toBe(true);
    expect((await q.list()).map((i) => i.id)).toEqual([b.id]);
    expect(await q.remove("不存在")).toBe(false);
  });

  it("④ 文件不存在/损坏 → 空队列不抛错", async () => {
    const f = mkfile();
    const q = new RunQueue(f);
    expect(await q.list()).toEqual([]);
    writeFileSync(f, "{ 损坏的 JSON");
    expect(await q.list()).toEqual([]);
    expect(await q.takeNext()).toBeNull();
  });

  it("⑤ push 后文件为合法 JSON（原子写不留半截）", async () => {
    const f = mkfile();
    const q = new RunQueue(f);
    await q.push("甲", { path: "feature", reason: "r", by: "model" });
    const { readFileSync } = await import("node:fs");
    const parsed = JSON.parse(readFileSync(f, "utf8")) as { items: unknown[] };
    expect(parsed.items).toHaveLength(1);
  });
});
