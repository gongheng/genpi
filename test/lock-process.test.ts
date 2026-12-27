// 真实双进程锁测试：owner token 与原子接管必须在两个 OS 进程间成立，而不只是同进程内的两个实例。
// 子进程直接加载 src/engine/ledger.ts（Node ≥22.19 的 --experimental-strip-types 可擦除类型后运行）。
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFsLedger } from "../src/engine/ledger";

const LEDGER_URL = new URL("../src/engine/ledger.ts", import.meta.url).href;

// 子进程：取得/被拒后打印一行 JSON；保持存活直到父进程发 "release"（或 8s 兜底），赢家退出前释放占位。
const CHILD_CODE = `
const { createInterface } = await import("node:readline");
const { createFsLedger } = await import(${JSON.stringify(LEDGER_URL)});
const ledger = createFsLedger();
const root = process.env.GENPI_LOCK_ROOT;
const runId = process.env.GENPI_LOCK_RUN;
const held = await ledger.tryAcquireActive(root, runId);
process.stdout.write(JSON.stringify({ runId, held }) + "\\n");
if (process.env.GENPI_LOCK_HOLD === "1") {
  const rl = createInterface({ input: process.stdin });
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 8000);
    rl.once("line", () => { clearTimeout(timer); resolve(undefined); });
  });
  rl.close();
  if (held === null) await ledger.releaseActive(root, runId);
}
`;

interface Holder {
  child: ChildProcessWithoutNullStreams;
  result: Promise<{ runId: string; held: string | null }>;
  release: () => void;
  exited: Promise<void>;
}

const dirs: string[] = [];
const holders: Holder[] = [];

function mkd(): string {
  const d = join(tmpdir(), `genpi-t-lockproc-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}

function startHolder(root: string, runId: string): Holder {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", CHILD_CODE], {
    env: { ...process.env, GENPI_LOCK_ROOT: root, GENPI_LOCK_RUN: runId, GENPI_LOCK_HOLD: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const result = new Promise<{ runId: string; held: string | null }>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`child result timeout: ${stderr}`)), 10_000);
    timer.unref?.();
    const done = (v: { runId: string; held: string | null }) => {
      clearTimeout(timer);
      resolve(v);
    };
    child.stdout.on("data", (d) => {
      buf += String(d);
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        done(JSON.parse(buf.slice(0, nl)));
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("exit", (code) => {
      if (!buf.includes("\n")) {
        clearTimeout(timer);
        reject(new Error(`child exited ${code} before result: ${stderr}`));
      }
    });
  });
  return {
    child,
    result,
    release: () => {
      if (!child.stdin.destroyed) child.stdin.write("release\n");
    },
    exited,
  };
}

afterEach(async () => {
  for (const h of holders) if (h.child.exitCode === null) h.child.kill();
  await Promise.all(holders.map((h) => h.exited));
  holders.length = 0;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("active.lock 真实双进程", () => {
  it("同一 run 被两个 OS 进程恢复：仅持有者可推进，另一进程被拒且释放不误删", async () => {
    const root = mkd();
    const seed = createFsLedger();
    const run = await seed.initRun(root, "feature", "跨进程同 run");
    const rec = await seed.readRun(run.runDir);
    rec.status = "gate";
    await seed.writeRun(run.runDir, rec);

    const first = startHolder(root, run.runId);
    holders.push(first);
    expect((await first.result).held).toBeNull(); // 第一个进程取得占位
    const second = startHolder(root, run.runId);
    holders.push(second);
    expect((await second.result).held).toBe(run.runId); // 第二个进程被拒（不因 runId 相同而放行）

    const lockPath = join(root, ".genpi", "runs", "active.lock");
    expect(existsSync(lockPath)).toBe(true);
    second.release();
    await second.exited; // 未取得占位的进程退出时不删别人的锁
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).runId).toBe(run.runId);

    first.release();
    await first.exited;
    expect(existsSync(lockPath)).toBe(false); // 持有者释放后占位消失
  });

  it("两名 OS 进程并发争抢过期锁：恰好一个赢家，输家拿到赢家 runId", async () => {
    const root = mkd();
    const seed = createFsLedger();
    const done = await seed.initRun(root, "research", "已终态");
    const doneRec = await seed.readRun(done.runDir);
    doneRec.status = "done";
    await seed.writeRun(done.runDir, doneRec);
    const a = await seed.initRun(root, "research", "接管A");
    const b = await seed.initRun(root, "research", "接管B");
    const lockPath = join(root, ".genpi", "runs", "active.lock");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    writeFileSync(lockPath, JSON.stringify({ runId: done.runId, owner: "dead-owner", pid: dead, ts: new Date().toISOString() }));

    const ca = startHolder(root, a.runId);
    const cb = startHolder(root, b.runId);
    holders.push(ca, cb);
    const [ra, rb] = await Promise.all([ca.result, cb.result]);
    expect([ra.held, rb.held].filter((h) => h === null)).toHaveLength(1); // 恰好一个赢家
    const aWon = ra.held === null;
    expect(aWon ? rb.held : ra.held).toBe(aWon ? a.runId : b.runId); // 输家被指向赢家的 run
    const onDisk = JSON.parse(readFileSync(lockPath, "utf8"));
    expect(onDisk.runId).toBe(aWon ? a.runId : b.runId);
    expect(onDisk.pid).not.toBe(dead);

    ca.release();
    cb.release();
    await Promise.all([ca.exited, cb.exited]);
    expect(existsSync(lockPath)).toBe(false);
  });
});
