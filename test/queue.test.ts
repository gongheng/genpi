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

describe("RunQueue 失败重投（2026-12-27 审查：防饿死 + 防重投回环）", () => {
  it("⑥ requeueFront 放回队首：id/ts 不变，插队不淘汰后续项", async () => {
    const f = mkfile();
    const q = new RunQueue(f);
    const a = await q.push("甲", { path: "feature", reason: "r", by: "model" });
    const b = await q.push("乙", { path: "bugfix", reason: "r", by: "prefix" });
    const taken = await q.takeNext(); // 甲被取出
    expect(taken?.id).toBe(a.id);
    await q.requeueFront({ ...taken!, failCount: 1 }); // 启动失败 → 放回队首
    expect((await q.list()).map((i) => i.id)).toEqual([a.id, b.id]);
    const again = await q.takeNext();
    expect(again?.failCount).toBe(1); // 计数随项持久化
    expect(again?.ts).toBe(a.ts); // 原时间戳保留
  });

  it("⑦ requeueFront 空队列亦可放回；对已存在同 id 项去重（last-writer-wins 容错）", async () => {
    const f = mkfile();
    const q = new RunQueue(f);
    const a = await q.push("甲", { path: "feature", reason: "r", by: "model" });
    await q.requeueFront({ ...a, failCount: 2 }); // 队列空（项未被取出）→ 去重后仍单份
    const items = await q.list();
    expect(items).toHaveLength(1);
    expect(items[0]?.failCount).toBe(2);
  });
});
