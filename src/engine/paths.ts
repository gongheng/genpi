// 五路径状态转移表（纯数据）——契约 3/5/20/22/30/32 的数据基础
import type { GatesConfig } from "../config";
import type { CriticVerdict, PathId, StateId, StepRole, Tier } from "../types";

export interface GateDef {
  artifact: "requirements.md" | "design.md" | "conclusion.md" | "prd.md" | "prototype/index.html" | "mr";
  approveTo: StateId;
  requestChangesTo: StateId;
}

export interface PathDef {
  id: PathId;
  states: StateId[];
  gates: Partial<Record<StateId, GateDef>>;
  needsWorktree: boolean;
  /** 风险分级变体链（契约 20，仅 feature）：缺省回退 states（t1 全链） */
  tierChains?: Partial<Record<Tier, StateId[]>>;
  /** 契约 23：VERIFY 失败转入 DEBUG 诊断后回退的修复态（feature=IMPLEMENT，bugfix=FIX；无 VERIFY 的路径不设） */
  debugTo?: StateId;
}

export const PATHS: Record<PathId, PathDef> = {
  feature: {
    id: "feature",
    needsWorktree: true,
    // T28a：IMPLEMENT→REVIEW→VERIFY——代码不审不送 MR（对齐原工作流与 bugfix 链；T0 微改动不设分级审，风险与审查重量对等）
    // P2 节点制衡（契约 35）：DESIGN 后新增 CRITIC——设计评审 agent 对照需求核 design.md，阻断项引擎打回（有界）
    states: ["INIT", "CLARIFY", "GATE_REQ", "DESIGN", "CRITIC", "GATE_DESIGN", "PLAN", "IMPLEMENT", "REVIEW", "VERIFY", "GATE_MR", "ARCHIVE", "DONE"],
    // 契约 20：T0 微改动短链（无澄清/设计/评审/计划/设计批准/审查，仅 MR 门禁）；T2 链同 T1，指令强化由引擎注入
    tierChains: {
      t0: ["INIT", "IMPLEMENT", "VERIFY", "GATE_MR", "ARCHIVE", "DONE"],
    },
    gates: {
      GATE_REQ: { artifact: "requirements.md", approveTo: "DESIGN", requestChangesTo: "CLARIFY" },
      GATE_DESIGN: { artifact: "design.md", approveTo: "PLAN", requestChangesTo: "DESIGN" },
      GATE_MR: { artifact: "mr", approveTo: "ARCHIVE", requestChangesTo: "IMPLEMENT" },
    },
    debugTo: "IMPLEMENT",
  },
  bugfix: {
    id: "bugfix",
    needsWorktree: true,
    states: ["INIT", "REPRODUCE", "ROOT_CAUSE", "FIX", "REVIEW", "VERIFY", "GATE_MR", "ARCHIVE", "DONE"],
    gates: {
      GATE_MR: { artifact: "mr", approveTo: "ARCHIVE", requestChangesTo: "FIX" },
    },
    debugTo: "FIX",
  },
  research: {
    id: "research",
    needsWorktree: false,
    states: ["INIT", "RESEARCH", "DONE"],
    gates: {}, // 咨询/调研：结论即交付物，无后续机器动作，不设门禁（v1.5）
  },
  prd: {
    id: "prd",
    needsWorktree: false,
    states: ["INIT", "PRD", "GATE_PRD", "DONE"],
    gates: {
      // 契约 22：一道人工批准（approve→DONE / request_changes→PRD 携注）；只读无 worktree 无 MR
      GATE_PRD: { artifact: "prd.md", approveTo: "DONE", requestChangesTo: "PRD" },
    },
  },
  ops: {
    id: "ops",
    needsWorktree: false,
    // 契约 30：运维直通（合并 PR/分支、清理分支/worktree）——主仓直接执行，不建 worktree/分支/PR，无门禁；
    // 工作态命名 EXECUTE（footer「ops · EXECUTE」，避免「ops · OPS」同义反复）
    states: ["INIT", "CLARIFY", "EXECUTE", "DONE"],
    gates: {},
  },
  prototype: {
    id: "prototype",
    needsWorktree: false,
    // 原型先行（v0.5）：全新项目先有可看的原型，人审确认后作为后续 feature 实施的视觉契约。
    // 无 CLARIFY（原型即澄清媒介，想法直接进设计）、无 worktree/MR（静态页落运行目录，不入库）、
    // 无 VERIFY（不跑业务验证——交付前检查清单由 DESIGN_SYSTEM 反模式节与 REVIEW 侧消费）。
    // 产物落 .genpi/runs/<runId>/：design-system.md + prototype/index.html（台账永久保留，后续 run 承接引用）
    states: ["INIT", "DESIGN_SYSTEM", "PROTOTYPE", "GATE_PROTOTYPE", "ARCHIVE", "DONE"],
    gates: {
      // 人审原型：a 批准（归档，原型即交付）/ c 打回重做（携修改意见）/ p 预览入口页
      GATE_PROTOTYPE: { artifact: "prototype/index.html", approveTo: "ARCHIVE", requestChangesTo: "PROTOTYPE" },
    },
  },
};

/** 状态 → 模型角色（契约 16 扩展·节点角色化，纯函数测试面）：未列出的状态回落全局默认（会话当前模型）。
 *  各司其职的第一层：CLARIFY/DESIGN/PLAN 用轻模型、IMPLEMENT 用强编码模型、REVIEW/CRITIC 用异构审查模型——
 *  实现与审查不同源，制衡才真有效（config.models 按角色配置，见 step-runner 选型链）。 */
export function roleFor(state: StateId): StepRole | undefined {
  if (state === "IMPLEMENT" || state === "FIX" || state === "PROTOTYPE") return "implementer";
  if (state === "REVIEW" || state === "CRITIC") return "reviewer";
  if (state === "CLARIFY") return "clarifier";
  if (state === "DESIGN" || state === "DESIGN_SYSTEM") return "designer";
  if (state === "PLAN") return "planner";
  if (state === "VERIFY") return "verifier";
  return undefined;
}

/** 取路径在指定 tier 下的状态链（契约 20）：tierChains 优先，缺省 t1 全链（旧 run 无 tier 同样回退）。 */
export function chainFor(def: PathDef, tier?: Tier): StateId[] {
  return def.tierChains?.[tier ?? "t1"] ?? def.states;
}

/** run 状态合法性（防链漂移，纯函数测试面）：currentState 必须在当前 tier 链、门禁表或 DEBUG 修复态（def.debugTo）中。
 *  背景（2026-12-27 审查）：resume 时 tier 变化 / 版本升级改链 / 手工编辑台账会让 currentState 漂出链外，
 *  旧实现 chain.indexOf(state)=-1 静默回卷 chain[0] 整链重跑且预算被成功重置——校验不过由引擎转 stopped 落史。 */
export function isValidState(def: PathDef, tier: Tier | undefined, state: StateId): boolean {
  if (def.gates[state]) return true;
  if (state === "DEBUG" && def.debugTo) return true;
  return chainFor(def, tier).includes(state);
}

/** 门禁策略判定（契约 32，纯函数测试面）：返回非空串 = 按策略自动批准（值即落史理由）；null = 人工门禁（现状死等 decide）。
 *  「模型无权自我放行」的不变量不破：自动批准由引擎代码按用户配置的机器策略执行，与模型输出无关。
 *  GATE_DESIGN 三级（t2only=仅 T2 高风险人工审）；GATE_PRD/GATE_MR 两级。缺省 always（现状不变）。 */
export function gateAutoReason(state: StateId, gates: GatesConfig | undefined, tier?: Tier, criticVerdict?: CriticVerdict): string | null {
  const g = gates ?? {};
  if (state === "GATE_DESIGN") {
    const p = g.design ?? "always";
    if (p === "never") return "gates.design=never";
    if (p === "critic") {
      // critic 档（契约 35）：批准权由「设计评审通过」承接——但 T2 高风险仍人审（风险分级只升不降）；
      // 无裁决（旧 run 续跑 / critic.md 缺失）降级人工门禁，宁误人不误放
      if (tier === "t2") return null;
      if (criticVerdict !== "pass") return null;
      return "gates.design=critic 且 critic 通过";
    }
    if (p === "t2only" && tier !== "t2") return `gates.design=t2only 且 tier=${tier ?? "t1"}`;
    return null;
  }
  if (state === "GATE_REQ" && g.req === "never") return "gates.req=never"; // 契约 41：需求确认门默认人工（要严格的就是这里）
  if (state === "GATE_PRD" && g.prd === "never") return "gates.prd=never";
  if (state === "GATE_MR" && g.mr === "never") return "gates.mr=never";
  return null;
}
