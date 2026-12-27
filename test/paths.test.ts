// 防链漂移（2026-12-27 审查）：isValidState 纯函数测试面——
// currentState 漂出链外的 run 由 drive 转 stopped 落 chain_miss，不再静默回卷 chain[0] 整链重跑
import { describe, expect, it } from "vitest";
import { chainFor, isValidState, PATHS } from "../src/engine/paths";

describe("isValidState（防链漂移）", () => {
  it("① t1 全链成员 / 门禁态 / DEBUG 修复态均合法", () => {
    expect(isValidState(PATHS.feature, undefined, "DESIGN")).toBe(true);
    expect(isValidState(PATHS.feature, undefined, "GATE_MR")).toBe(true); // 门禁表命中（也在链上）
    expect(isValidState(PATHS.feature, undefined, "DEBUG")).toBe(true); // debugTo=IMPLEMENT
    expect(isValidState(PATHS.bugfix, undefined, "DEBUG")).toBe(true); // debugTo=FIX
    expect(isValidState(PATHS.bugfix, undefined, "REPRODUCE")).toBe(true);
    expect(isValidState(PATHS.prd, undefined, "GATE_PRD")).toBe(true);
  });

  it("② t0 短链外的状态非法（tier 变化后的漂移形态）", () => {
    expect(isValidState(PATHS.feature, "t0", "DESIGN")).toBe(false);
    expect(isValidState(PATHS.feature, "t0", "CLARIFY")).toBe(false);
    // 门禁表命中恒合法（门禁分支可处理；其 approveTo 若漂出链由 drive 的 chain_miss 拦截）
    expect(isValidState(PATHS.feature, "t0", "GATE_DESIGN")).toBe(true);
    expect(isValidState(PATHS.feature, "t0", "IMPLEMENT")).toBe(true);
    expect(isValidState(PATHS.feature, "t0", "GATE_MR")).toBe(true);
    expect(isValidState(PATHS.feature, "t0", "REVIEW")).toBe(false); // t0 无分级审
    expect(isValidState(PATHS.feature, "t0", "PLAN")).toBe(false); // approveTo(GATE_DESIGN)=PLAN 在 t0 链外
  });

  it("③ 路径差异：research 无 ARCHIVE；无 VERIFY 的路径 DEBUG 非法（无 debugTo）", () => {
    expect(isValidState(PATHS.research, undefined, "ARCHIVE")).toBe(false);
    expect(isValidState(PATHS.research, undefined, "RESEARCH")).toBe(true);
    expect(isValidState(PATHS.research, undefined, "DEBUG")).toBe(false);
    expect(isValidState(PATHS.ops, undefined, "EXECUTE")).toBe(true);
    expect(isValidState(PATHS.ops, undefined, "VERIFY")).toBe(false);
  });

  it("④ chainFor：tierChains 优先，缺省回退全链（旧 run 无 tier 同样 t1）", () => {
    expect(chainFor(PATHS.feature, "t0")).toEqual(["INIT", "IMPLEMENT", "VERIFY", "GATE_MR", "ARCHIVE", "DONE"]);
    expect(chainFor(PATHS.feature, "t1")).toBe(PATHS.feature.states);
    expect(chainFor(PATHS.feature, undefined)).toBe(PATHS.feature.states);
    expect(chainFor(PATHS.bugfix, "t0")).toBe(PATHS.bugfix.states); // tierChains 仅 feature
  });
});
