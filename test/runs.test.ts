import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatRunList, parseRunsArgs } from "../src/cli";
import type { RunRecord } from "../src/types";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const distCli = join(repoRoot, "dist", "cli.js");

function run(partial: Partial<RunRecord> & Pick<RunRecord, "id" | "status">): RunRecord {
  return { path: "feature", request: "x", currentState: "DONE", budget: {}, createdTs: "2026-12-02T13:21:08.611Z", sessionIds: [], ...partial };
}

// 2026-12-06 审查 P3：--resume 的 runId 此前只能翻 .genpi/runs/ 目录名。
describe("genpi runs：台账只读列示", () => {
  it("① parseRunsArgs：无参 / --active 通过；其他参数报错并列出", () => {
    expect(parseRunsArgs([])).toEqual({ ok: true, activeOnly: false });
    expect(parseRunsArgs(["--active"])).toEqual({ ok: true, activeOnly: true });
    const r = parseRunsArgs(["--all"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("未知参数：--all");
  });

  it("② formatRunList：可续跑在前（新的在前）、终态在后；每行 id · [status · state] · 路径 · 时间", () => {
    const text = formatRunList([
      run({ id: "a-done", status: "done", createdTs: "2026-12-01T00:00:00Z" }),
      run({ id: "b-active", status: "active", currentState: "DESIGN", createdTs: "2026-12-02T00:00:00Z" }),
      run({ id: "c-stopped", status: "stopped", createdTs: "2026-12-03T00:00:00Z" }),
      run({ id: "d-gate", status: "gate", createdTs: "2026-12-02T12:00:00Z" }),
    ]);
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^可续跑 3 个/);
    expect(lines[1]).toContain("c-stopped"); // 最新在前
    expect(lines[2]).toContain("d-gate");
    expect(lines[3]).toContain("b-active");
    expect(lines[1]).toContain("[stopped · DONE]");
    expect(lines[1]).toContain("feature");
    expect(lines[4]).toBe(""); // 两组之间空一行
    expect(lines[5]).toMatch(/^终态 1 个/);
    expect(lines[6]).toContain("a-done");
    expect(lines[6]).toContain("[done · DONE]");
  });

  it("③ --active 只列可续跑；空集提示区分「台账为空」与「没有可续跑」", () => {
    const done = run({ id: "z", status: "rejected" });
    expect(formatRunList([done], { activeOnly: true })).toBe("没有可续跑的 run。");
    expect(formatRunList([])).toContain("台账为空");
    expect(formatRunList([], { activeOnly: true })).toBe("没有可续跑的 run。");
    const only = formatRunList([run({ id: "g", status: "gate" })]);
    expect(only.startsWith("可续跑 1 个")).toBe(true);
    expect(only).not.toContain("终态");
  });

  it("④ 时间列：ISO → 本地 MM-DD HH:mm；非法值原样透出", () => {
    const ok = formatRunList([run({ id: "t1", status: "active", createdTs: "2026-12-02T13:21:08.611Z" })]);
    expect(ok).toMatch(/\s\d{2}-\d{2} \d{2}:\d{2}$/m);
    expect(formatRunList([run({ id: "t2", status: "active", createdTs: "not-a-date" })])).toContain("not-a-date");
  });

  it.skipIf(!existsSync(distCli))("⑤ 真实入口：临时项目无 run → 台账为空 exit 0；伪造 run.json → 列出且零转义；未知参数 exit 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "genpi-runs-"));
    try {
      const env = { ...process.env, HOME: dir };
      const none = spawnSync(process.execPath, [join(repoRoot, "bin", "genpi.mjs"), "runs"], { cwd: dir, encoding: "utf8", env, timeout: 20_000 });
      expect(none.status).toBe(0);
      expect(none.stdout).toContain("台账为空");
      const id = "20261206-2100-feature-测试列示";
      mkdirSync(join(dir, ".genpi", "runs", id), { recursive: true });
      writeFileSync(
        join(dir, ".genpi", "runs", id, "run.json"),
        JSON.stringify({ id, path: "feature", request: "x", status: "stopped", currentState: "IMPLEMENT", budget: {}, createdTs: new Date().toISOString(), sessionIds: [] }),
      );
      const some = spawnSync(process.execPath, [join(repoRoot, "bin", "genpi.mjs"), "runs"], { cwd: dir, encoding: "utf8", env, timeout: 20_000 });
      expect(some.status).toBe(0);
      expect(some.stdout).toContain("可续跑 1 个");
      expect(some.stdout).toContain(id);
      expect(some.stdout).not.toContain("\x1b");
      const bad = spawnSync(process.execPath, [join(repoRoot, "bin", "genpi.mjs"), "runs", "--all"], { cwd: dir, encoding: "utf8", env, timeout: 20_000 });
      expect(bad.status).toBe(2);
      expect(bad.stderr).toContain("未知参数：--all");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
