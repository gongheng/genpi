// 防链漂移（2026-12-27 审查）：isValidState 纯函数测试面——
// currentState 漂出链外的 run 由 drive 转 stopped 落 chain_miss，不再静默回卷 chain[0] 整链重跑
import { describe, expect, it } from "vitest";
import { chainFor, gateAutoReason, isValidState, PATHS, roleFor } from "../src/engine/paths";
import type { StateId } from "../src/types";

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

  it("⑤ CRITIC 上链（契约 35）：feature t1/t2 在 DESIGN 与 GATE_DESIGN 之间；t0/bugfix 无评审", () => {
    const chain = chainFor(PATHS.feature, "t1");
    expect(chain.indexOf("CRITIC")).toBe(chain.indexOf("DESIGN") + 1);
    expect(chain[chain.indexOf("CRITIC") + 1]).toBe("GATE_DESIGN");
    expect(isValidState(PATHS.feature, "t1", "CRITIC")).toBe(true);
    expect(isValidState(PATHS.feature, "t0", "CRITIC")).toBe(false); // t0 短链无评审
    expect(chainFor(PATHS.bugfix, undefined).includes("CRITIC")).toBe(false);
  });
});

describe("roleFor 节点角色（契约 16 扩展·节点角色化）", () => {
  it("状态 → 角色映射：实现/审查异构，澄清/设计/计划/验证各司其职；未列出回落 undefined", () => {
    expect(roleFor("IMPLEMENT")).toBe("implementer");
    expect(roleFor("FIX")).toBe("implementer");
    expect(roleFor("REVIEW")).toBe("reviewer");
    expect(roleFor("CRITIC")).toBe("reviewer"); // 评审同 reviewer 角色（可配异构模型制衡实现）
    expect(roleFor("CLARIFY")).toBe("clarifier");
    expect(roleFor("DESIGN")).toBe("designer");
    expect(roleFor("PLAN")).toBe("planner");
    expect(roleFor("VERIFY")).toBe("verifier");
    expect(roleFor("RESEARCH")).toBeUndefined();
    expect(roleFor("EXECUTE")).toBeUndefined();
    expect(roleFor("DEBUG")).toBeUndefined();
  });
});

describe("gateAutoReason critic 档（契约 35）", () => {
  const g = { design: "critic" as const };
  it("通过即自动批准；T2 高风险仍人审；无裁决降级人工；其余档位不受影响", () => {
    expect(gateAutoReason("GATE_DESIGN", g, "t1", "pass")).toBe("gates.design=critic 且 critic 通过");
    expect(gateAutoReason("GATE_DESIGN", g, undefined, "pass")).toBe("gates.design=critic 且 critic 通过");
    expect(gateAutoReason("GATE_DESIGN", g, "t2", "pass")).toBeNull(); // T2 批准权在人
    expect(gateAutoReason("GATE_DESIGN", g, "t1", "blocked")).toBeNull(); // blocked 不会到门禁，防御性兜底
    expect(gateAutoReason("GATE_DESIGN", g, "t1", undefined)).toBeNull(); // 旧 run 续跑 / critic.md 缺失
    expect(gateAutoReason("GATE_MR", g, "t1", "pass")).toBeNull(); // 只影响 GATE_DESIGN
    expect(gateAutoReason("GATE_DESIGN", { design: "t2only" }, "t1", "pass")).toContain("t2only"); // 原档位行为不变
    expect(gateAutoReason("GATE_DESIGN", { design: "never" }, "t2", undefined)).toBe("gates.design=never");
  });
});

describe("GATE_REQ 需求确认门（契约 41）", () => {
  it("链位置：CLARIFY 与 DESIGN 之间；t0/bugfix 无；gates.req=never 自动批准", () => {
    const chain = chainFor(PATHS.feature, "t1");
    expect(chain.indexOf("GATE_REQ")).toBe(chain.indexOf("CLARIFY") + 1);
    expect(chain[chain.indexOf("GATE_REQ") + 1]).toBe("DESIGN");
    expect(chainFor(PATHS.feature, "t0").includes("GATE_REQ")).toBe(false);
    expect(chainFor(PATHS.bugfix, undefined).includes("GATE_REQ")).toBe(false);
    expect(isValidState(PATHS.feature, "t1", "GATE_REQ")).toBe(true);
    expect(gateAutoReason("GATE_REQ", { req: "never" }, "t1")).toBe("gates.req=never");
    expect(gateAutoReason("GATE_REQ", {}, "t1")).toBeNull(); // 缺省人工（需求环节要严格）
  });
});

describe("prototype 原型先行路径（v0.5）", () => {
  it("链：DESIGN_SYSTEM→PROTOTYPE→GATE_PROTOTYPE→ARCHIVE；无 worktree、无 CLARIFY、无 tier 变体", () => {
    const chain = chainFor(PATHS.prototype, undefined);
    expect(chain).toEqual(["INIT", "DESIGN_SYSTEM", "PROTOTYPE", "GATE_PROTOTYPE", "ARCHIVE", "DONE"]);
    expect(PATHS.prototype.needsWorktree).toBe(false);
    expect(chain.includes("CLARIFY")).toBe(false); // 原型即澄清媒介
    expect(isValidState(PATHS.prototype, undefined, "GATE_PROTOTYPE")).toBe(true);
    expect(isValidState(PATHS.prototype, undefined, "EXECUTE" as StateId)).toBe(false); // 其它路径的状态不在本链（cast 表意：引擎侧非法态来自台账漂移）
  });

  it("门禁：人审原型（a→ARCHIVE / c→PROTOTYPE）；artifact 为入口页；无自动批准策略（缺省人工）", () => {
    const gate = PATHS.prototype.gates.GATE_PROTOTYPE;
    expect(gate?.artifact).toBe("prototype/index.html");
    expect(gate?.approveTo).toBe("ARCHIVE");
    expect(gate?.requestChangesTo).toBe("PROTOTYPE");
    expect(gateAutoReason("GATE_PROTOTYPE", {}, undefined)).toBeNull();
    expect(gateAutoReason("GATE_PROTOTYPE", { mr: "never", prd: "never", req: "never" }, undefined)).toBeNull(); // 现有策略键不影响原型门
  });

  it("角色：DESIGN_SYSTEM=designer · PROTOTYPE=implementer", () => {
    expect(roleFor("DESIGN_SYSTEM")).toBe("designer");
    expect(roleFor("PROTOTYPE")).toBe("implementer");
  });
});
