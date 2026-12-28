import { describe, expect, it } from "vitest";
import { parseTuiArgs } from "../src/cli";

// 2026-12-06 审查：此前任何参数都被静默忽略直接进 TUI——`genpi --instal x`、`genpi --resume`（缺 id）、`genpi bogus` 都看似正常启动。
describe("TUI 路径参数校验（v0.4：无参数可用，未知参数报错）", () => {
  it("① 无参数 → 通过", () => {
    expect(parseTuiArgs([])).toEqual({ ok: true });
  });
  it("② --resume / --demo-run 等 v0.3 参数 → 一律报错（随 run 模型拆除）", () => {
    for (const a of [["--resume", "x"], ["--resume"], ["--demo-run"], ["--instal", "x"]]) {
      const r = parseTuiArgs(a);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(a.filter((x) => x.startsWith("--")).join(" ").trim() || a.join(" "));
    }
  });
  it("③ 报错文案含用法指引", () => {
    const r = parseTuiArgs(["bogus"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("genpi --help");
  });
});
