// P0 台账原子写：writeRun 走 tmp+rename，无 .tmp 残留、多次写以后写为准——契约 7「进程随便杀，重启即续」的落盘底座
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFsLedger } from "../src/engine/ledger";

const dirs: string[] = [];
function mkd(): string {
  const d = join(tmpdir(), `genpi-t-ledger-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("fs ledger", () => {
  it("P0 原子写：writeRun 不留 .tmp 残留，多次写以后写为准（rename 原子替换）", async () => {
    const root = mkd();
    const ledger = createFsLedger();
    const { runId, runDir } = await ledger.initRun(root, "feature", "加定时发布");
    expect(runId).toContain("feature");
    expect(existsSync(join(runDir, "run.json"))).toBe(true);

    const rec = await ledger.readRun(runDir);
    rec.status = "gate";
    await ledger.writeRun(runDir, rec);
    rec.status = "stopped";
    rec.worktree = join(root, ".worktrees", runId);
    await ledger.writeRun(runDir, rec);

    expect(existsSync(join(runDir, "run.json.tmp"))).toBe(false); // 无残留中间文件
    const onDisk = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as { status: string; worktree?: string };
    expect(onDisk.status).toBe("stopped"); // 以后写为准
    expect(onDisk.worktree).toBe(join(root, ".worktrees", runId));
    // listRuns 不被 tmp 干扰（tmp 在 run 目录内，不在 runs 根）
    const runs = await ledger.listRuns(root);
    expect(runs.map((r) => r.id)).toEqual([runId]);
  });

  it("P1 active.lock 原子单活跃：wx 独占；active 占用返回占位者；终态/崩溃残留接管；释放验主幂等；listRuns 不受占位干扰", async () => {
    const root = mkd();
    const ledger = createFsLedger();
    const a = await ledger.initRun(root, "feature", "需求A");
    const b = await ledger.initRun(root, "feature", "需求B");
    const lockPath = join(root, ".genpi", "runs", "active.lock");

    expect(await ledger.tryAcquireActive(root, a.runId)).toBeNull(); // A 占位（run 初始即 active）
    expect(await ledger.tryAcquireActive(root, b.runId)).toBe(a.runId); // 被占→返回占位者
    await ledger.releaseActive(root, b.runId); // 验主：B 释放不动 A 的占位
    expect(existsSync(lockPath)).toBe(true);
    expect(await ledger.tryAcquireActive(root, b.runId)).toBe(a.runId);

    const recA = await ledger.readRun(a.runDir);
    recA.status = "done";
    await ledger.writeRun(a.runDir, recA);
    expect(await ledger.tryAcquireActive(root, b.runId)).toBeNull(); // 占位指向终态→接管

    await ledger.releaseActive(root, a.runId); // 旧主释放：幂等无操作
    await ledger.releaseActive(root, b.runId); // 本人释放
    expect(await ledger.tryAcquireActive(root, b.runId)).toBeNull(); // 重新可占

    writeFileSync(lockPath, JSON.stringify({ runId: "不存在的run" })); // 崩溃残留
    expect(await ledger.tryAcquireActive(root, b.runId)).toBeNull(); // 指向缺失 run→接管
    expect(await ledger.tryAcquireActive(root, b.runId)).toBeNull(); // 自持幂等：本实例续跑返回 null

    await ledger.releaseActive(root, b.runId);
    expect(await ledger.listRuns(root)).toHaveLength(2); // 占位文件不入台账列表
  });

  it("P1 owner token：另一 ledger 实例驱动同一 run 被拒；本实例仍幂等；越权释放无效", async () => {
    const root = mkd();
    const a = createFsLedger();
    const b = createFsLedger();
    const run = await a.initRun(root, "feature", "同 run 双实例");
    const lockPath = join(root, ".genpi", "runs", "active.lock");
    expect(await a.tryAcquireActive(root, run.runId)).toBeNull();
    // 模拟另一进程（同 pid、不同 owner）resume 同一 run：返回占位者（runId 相同），调用方不得推进
    expect(await b.tryAcquireActive(root, run.runId)).toBe(run.runId);
    // 本实例自持幂等
    expect(await a.tryAcquireActive(root, run.runId)).toBeNull();
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ runId: run.runId, pid: process.pid });
    expect(JSON.parse(readFileSync(lockPath, "utf8")).owner).toBeTruthy(); // owner token 落盘
    // 另一实例释放不影响当前占位
    await b.releaseActive(root, run.runId);
    expect(await a.tryAcquireActive(root, run.runId)).toBeNull();
    await a.releaseActive(root, run.runId);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("P1 崩溃残留：持有者 pid 不可达——同一 run 可接管（恢复续跑），新 run 也可接管", async () => {
    const root = mkd();
    const ledger = createFsLedger();
    const run = await ledger.initRun(root, "feature", "崩溃残留");
    const rec = await ledger.readRun(run.runDir);
    rec.status = "gate";
    await ledger.writeRun(run.runDir, rec);
    const lockPath = join(root, ".genpi", "runs", "active.lock");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    writeFileSync(lockPath, JSON.stringify({ runId: run.runId, owner: "dead-owner", pid: dead, ts: new Date().toISOString() }));
    expect(await ledger.tryAcquireActive(root, run.runId)).toBeNull(); // 同 run 接管（崩溃恢复续跑）
    const adopted = JSON.parse(readFileSync(lockPath, "utf8"));
    expect(adopted).toMatchObject({ runId: run.runId, pid: process.pid });
    expect(adopted.owner).not.toBe("dead-owner");

    // 新 run：另一份已死持有者的锁（原 run 仍 active/gate）同样可被新实例接管
    const other = createFsLedger();
    const run2 = await other.initRun(root, "research", "新 run");
    writeFileSync(lockPath, JSON.stringify({ runId: run.runId, owner: "dead-owner", pid: dead, ts: new Date().toISOString() }));
    expect(await other.tryAcquireActive(root, run2.runId)).toBeNull();
    expect(JSON.parse(readFileSync(lockPath, "utf8")).runId).toBe(run2.runId);
  });

  it("P1 并发接管仲裁：过期锁的两名接管者只有一个赢家，主锁始终是完整 JSON", async () => {
    const root = mkd();
    const seed = createFsLedger();
    const done = await seed.initRun(root, "research", "已终态");
    const rec = await seed.readRun(done.runDir);
    rec.status = "done";
    await seed.writeRun(done.runDir, rec);
    const a = await seed.initRun(root, "research", "接管A");
    const b = await seed.initRun(root, "research", "接管B");
    const lockPath = join(root, ".genpi", "runs", "active.lock");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    for (let round = 0; round < 5; round++) {
      writeFileSync(lockPath, JSON.stringify({ runId: done.runId, owner: "dead-owner", pid: dead, ts: new Date().toISOString() }));
      const la = createFsLedger();
      const lb = createFsLedger();
      const [ra, rb] = await Promise.all([la.tryAcquireActive(root, a.runId), lb.tryAcquireActive(root, b.runId)]);
      expect([ra, rb].filter((r) => r === null)).toHaveLength(1); // 恰好一个赢家
      const aWon = ra === null;
      expect(aWon ? rb : ra).toBe(aWon ? a.runId : b.runId); // 输家拿到赢家 runId（拒绝推进）
      const onDisk = JSON.parse(readFileSync(lockPath, "utf8"));
      expect(onDisk.runId).toBe(aWon ? a.runId : b.runId);
      expect(typeof onDisk.owner).toBe("string");
      if (aWon) await la.releaseActive(root, a.runId);
      else await lb.releaseActive(root, b.runId);
      expect(existsSync(lockPath)).toBe(false);
    }
  });

  it("P3/#6 会话滚动摘要裁剪：跨过 200 行触发裁剪到最近 100（渐进式），bounded 且 recentConversation 取尾不变", async () => {
    const root = mkd();
    const ledger = createFsLedger();
    for (let i = 1; i <= 205; i++) await ledger.appendConversation(root, `line-${i}`);
    const lines = readFileSync(join(root, ".genpi", "conversation.md"), "utf8").split("\n").filter(Boolean);
    // 渐进语义：第 201 次 append 触发裁剪到最近 100（102..201），其后 4 次追加 → 104 行
    expect(lines).toHaveLength(104);
    expect(lines[0]).toBe("line-102"); // 裁剪保留最近 100
    expect(lines.at(-1)).toBe("line-205");
    expect(lines.length).toBeLessThanOrEqual(201); // bounded：永不超跟一个窗口
    expect(await ledger.recentConversation(root, 5)).toEqual(["line-201", "line-202", "line-203", "line-204", "line-205"]);
    // 未超限不裁
    const root2 = mkd();
    for (let i = 1; i <= 51; i++) await ledger.appendConversation(root2, `l-${i}`);
    expect(readFileSync(join(root2, ".genpi", "conversation.md"), "utf8").split("\n").filter(Boolean)).toHaveLength(51);
  });
  it("P4 路由日志（交互v2#1）：.genpi/routing.jsonl 逐路由 JSON 行追加（含 chat——不建 run 也有审计）；超 500 行裁到最近 250", async () => {
    const root = mkd();
    const ledger = createFsLedger();
    await ledger.appendRouting(root, { ts: "2026-11-29T12:00:00.000Z", path: "chat", by: "model", tier: "t1", ms: 7300, text: "这个函数干嘛的" });
    await ledger.appendRouting(root, { ts: "2026-11-29T12:00:01.000Z", path: "research", by: "prefix", text: "0 调研一下" });
    const lines = readFileSync(join(root, ".genpi", "routing.jsonl"), "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ path: "chat", by: "model", ms: 7300 });
    expect(JSON.parse(lines[1])).toMatchObject({ path: "research", by: "prefix" });
    // 裁剪（渐进式，对齐 P3 语义）：第 501 次 append 触发裁到最近 250（q-252..q-501）
    const root3 = mkd();
    for (let i = 1; i <= 501; i++) await ledger.appendRouting(root3, { ts: `t${i}`, path: "chat", by: "model", text: `q-${i}` });
    const l3 = readFileSync(join(root3, ".genpi", "routing.jsonl"), "utf8").split("\n").filter(Boolean);
    expect(l3).toHaveLength(250);
    expect(l3[0]).toContain("\"q-252\"");
    expect(l3.at(-1)).toContain("\"q-501\"");
  });
});
