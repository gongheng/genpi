import { describe, expect, it } from "vitest";
import { parseTuiArgs } from "../src/cli";

// 2026-12-06 审查：此前任何参数都被静默忽略直接进 TUI——`genpi --instal x`、`genpi --resume`（缺 id）、`genpi bogus` 都看似正常启动。
describe("TUI 路径参数校验（用法错误 exit 2，不再静默进 TUI）", () => {
  it("① 无参数 / 仅 --resume <id> → 通过", () => {
    expect(parseTuiArgs([])).toEqual({ ok: true, resumeRunId: undefined });
    expect(parseTuiArgs(["--resume", "20261202-2057-feature-x"])).toEqual({ ok: true, resumeRunId: "20261202-2057-feature-x" });
  });
  it("② --resume 缺 id / 后面跟的是 flag → 报错并指引 runId 来源", () => {
    const a = parseTuiArgs(["--resume"]);
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.error).toContain(".genpi/runs/");
    expect(parseTuiArgs(["--resume", "--force"]).ok).toBe(false);
  });
  it("③ 未知 flag / 位置参数 / 多余参数 → 报错并原样列出", () => {
    const r = parseTuiArgs(["--instal", "x"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("--instal x");
      expect(r.error).toContain("genpi --help");
    }
    expect(parseTuiArgs(["bogus"]).ok).toBe(false);
    expect(parseTuiArgs(["--resume", "id", "extra"]).ok).toBe(false);
  });
  it("④ 报错文案单行可读（首行问题 + 次行指引）", () => {
    const r = parseTuiArgs(["--nope"]);
    if (r.ok) throw new Error("应报错");
    const lines = r.error.split("\n");
    expect(lines[0].startsWith("未知参数：")).toBe(true);
    expect(lines[1]).toContain("用法：genpi [--resume <runId>]");
  });
});
