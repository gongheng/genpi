// genpi stats（契约 34）：台账聚合纯函数测试——fixtures 对齐引擎真实落账事件名（loop-engine.ts 为准）
import { describe, expect, it } from "vitest";
import type { PhaseHistoryEntry } from "../src/engine/ledger";
import type { RunRecord } from "../src/types";
import { computeGuardStats, computeRoutingStats, computeStats, formatGuardStats, formatRoutingStats, formatStats, parseUsage } from "../src/stats";
import { parseStatsArgs } from "../src/cli";

const h = (ts: string, event: string, from = "INIT", extra: Partial<PhaseHistoryEntry> = {}): PhaseHistoryEntry => ({
  ts,
  from,
  to: from,
  event,
  ...extra,
});

const run = (id: string, path: RunRecord["path"], status: RunRecord["status"], createdTs: string): RunRecord => ({
  id,
  path,
  request: `需求 ${id}`,
  status,
  currentState: "DONE",
  budget: {},
  createdTs,
  sessionIds: [],
});

function fixtures() {
  // runA：feature done——VERIFY 失败一次→DEBUG→再验证通过（非首验）；GATE_DESIGN/GATE_MR 各一道
  const runA = run("20261213-1000-feature-a", "feature", "done", "2026-12-13T10:00:00.000Z");
  const histA = [
    h("2026-12-13T10:01:00.000Z", "routed", "INIT"),
    h("2026-12-13T10:02:00.000Z", "step_ok", "CLARIFY"),
    h("2026-12-13T10:03:00.000Z", "step_ok", "DESIGN", { usage: "in 500/out 100 tok" }),
    h("2026-12-13T10:04:00.000Z", "gate_opened", "GATE_DESIGN", { note: "design.md" }),
    h("2026-12-13T10:05:00.000Z", "gate_approve", "GATE_DESIGN"),
    h("2026-12-13T10:06:00.000Z", "step_ok", "PLAN"),
    h("2026-12-13T10:07:00.000Z", "task_done", "IMPLEMENT", { note: "T1" }),
    h("2026-12-13T10:08:00.000Z", "step_fail", "VERIFY", { budgetLeft: 2 }),
    h("2026-12-13T10:08:01.000Z", "verify_fail_debug", "VERIFY"),
    h("2026-12-13T10:09:00.000Z", "debug_to_fix", "DEBUG"),
    h("2026-12-13T10:10:00.000Z", "step_ok", "VERIFY", { usage: "in 12.3k/out 1.2k tok" }),
    h("2026-12-13T10:11:00.000Z", "gate_opened", "GATE_MR", { note: "mr" }),
    h("2026-12-13T10:12:00.000Z", "gate_approve", "GATE_MR"),
    h("2026-12-13T10:12:10.000Z", "run_done", "DONE"),
  ];
  // runB：bugfix done——VERIFY 首验即过；GATE_MR 批准；10 分钟全程
  const runB = run("20261213-1100-bugfix-b", "bugfix", "done", "2026-12-13T11:00:00.000Z");
  const histB = [
    h("2026-12-13T11:01:00.000Z", "step_ok", "REPRODUCE"),
    h("2026-12-13T11:05:00.000Z", "step_ok", "FIX"),
    h("2026-12-13T11:08:00.000Z", "step_ok", "VERIFY", { usage: "in 842/out 130 tok" }),
    h("2026-12-13T11:09:00.000Z", "gate_opened", "GATE_MR", { note: "mr" }),
    h("2026-12-13T11:09:30.000Z", "gate_approve", "GATE_MR"),
    h("2026-12-13T11:10:00.000Z", "run_done", "DONE"),
  ];
  // runC：feature stopped——VERIFY 三连败 budget 耗尽（契约 6 封顶真实生效）
  const runC = run("20261213-1200-feature-c", "feature", "stopped", "2026-12-13T12:00:00.000Z");
  const histC = [
    h("2026-12-13T12:05:00.000Z", "step_fail", "VERIFY", { budgetLeft: 2 }),
    h("2026-12-13T12:06:00.000Z", "step_fail", "VERIFY", { budgetLeft: 1 }),
    h("2026-12-13T12:07:00.000Z", "step_fail", "VERIFY", { budgetLeft: 0 }),
    h("2026-12-13T12:07:01.000Z", "stopped", "VERIFY", { note: "步骤 VERIFY 连续失败 3 次（fail budget 耗尽）" }),
  ];
  // runD：prd rejected——GATE_PRD 人工终止
  const runD = run("20261213-1300-prd-d", "prd", "rejected", "2026-12-13T13:00:00.000Z");
  const histD = [
    h("2026-12-13T13:02:00.000Z", "step_ok", "PRD"),
    h("2026-12-13T13:03:00.000Z", "gate_opened", "GATE_PRD", { note: "prd.md" }),
    h("2026-12-13T13:04:00.000Z", "gate_reject", "GATE_PRD"),
  ];
  // runE：feature done——gates.design=never 自动批准（契约 32）+ GATE_MR 打回一次再批
  const runE = run("20261213-1400-feature-e", "feature", "done", "2026-12-13T14:00:00.000Z");
  const histE = [
    h("2026-12-13T14:01:00.000Z", "step_ok", "DESIGN"),
    h("2026-12-13T14:02:00.000Z", "gate_auto", "GATE_DESIGN", { note: "gates.design=never" }),
    h("2026-12-13T14:05:00.000Z", "step_ok", "VERIFY"),
    h("2026-12-13T14:06:00.000Z", "gate_opened", "GATE_MR", { note: "mr" }),
    h("2026-12-13T14:07:00.000Z", "gate_request_changes", "GATE_MR", { note: "补测试" }),
    h("2026-12-13T14:09:00.000Z", "gate_opened", "GATE_MR", { note: "mr" }),
    h("2026-12-13T14:10:00.000Z", "gate_approve", "GATE_MR"),
    h("2026-12-13T14:10:30.000Z", "run_done", "DONE"),
  ];
  return {
    runs: [runA, runB, runC, runD, runE],
    histories: {
      [runA.id]: histA,
      [runB.id]: histB,
      [runC.id]: histC,
      [runD.id]: histD,
      [runE.id]: histE,
    },
  };
}

describe("computeStats（契约 34）", () => {
  const { runs, histories } = fixtures();
  const r = computeStats(runs, histories);

  it("① 总量/状态/路径计数", () => {
    expect(r.total).toBe(5);
    expect(r.byStatus).toEqual({ done: 3, stopped: 1, rejected: 1 });
    expect(r.byPath).toEqual({
      feature: { total: 3, done: 2 },
      bugfix: { total: 1, done: 1 },
      prd: { total: 1, done: 0 },
    });
  });

  it("② 验证面：首验通过率（失败→DEBUG→过 不算首验）与 DEBUG 介入次数", () => {
    // A（败→DEBUG→过，非首验）· B/E（零失败首验）· C（只败未过）计入 runs
    expect(r.verify).toEqual({ runs: 4, firstPass: 2, firstPassRate: 0.5, debugLoops: 1 });
  });

  it("③ 门禁面：开/批/打回/终止/自动 分类计数（gate_auto 归 GATE_DESIGN）", () => {
    expect(r.gates).toEqual({
      GATE_DESIGN: { opened: 1, approved: 1, requestChanges: 0, rejected: 0, auto: 1 },
      GATE_MR: { opened: 4, approved: 3, requestChanges: 1, rejected: 0, auto: 0 }, // E 打回后重开 +1
      GATE_PRD: { opened: 1, approved: 0, requestChanges: 0, rejected: 1, auto: 0 },
    });
  });

  it("④ 预算面：step_fail 计数与 budget 耗尽停 run 识别", () => {
    expect(r.budget).toEqual({ failSteps: 4, budgetStops: 1 });
  });

  it("⑤ 时长面（仅 done，末条历史 − 创建时刻）与用量聚合（k 后缀解析）", () => {
    expect(r.durationMs.doneRuns).toBe(3);
    // A 12m10s + B 10m + E 10m30s → 平均 ≈ 10m53s（秒级取整，允许 ±2s）
    const expected = (730_000 + 600_000 + 630_000) / 3;
    expect(Math.abs(r.durationMs.avgMs! - expected)).toBeLessThanOrEqual(2000);
    expect(r.tokens).toEqual({ input: 500 + 12300 + 842, output: 100 + 1200 + 130 }); // A 的 DESIGN+VERIFY 两步 + B 一步
  });

  it("⑥ 空/损坏历史不致失败；空台账", () => {
    const r2 = computeStats([run("x", "research", "done", "2026-12-13T10:00:00.000Z")], { x: undefined as never });
    expect(r2.verify.runs).toBe(0);
    expect(r2.durationMs.avgMs).toBeNull();
    const r3 = computeStats([], {});
    expect(r3.total).toBe(0);
    expect(formatStats(r3)).toContain("台账为空");
  });

  it("⑦ formatStats 人读输出包含关键行", () => {
    const text = formatStats(r);
    expect(text).toContain("📊 genpi 台账统计（5 个 run）");
    expect(text).toContain("首验通过 2/4（50%）");
    expect(text).toContain("DEBUG 诊断介入 1 次");
    expect(text).toContain("GATE_PRD：开 1 · 批 0 · 打回 0 · 终止 1");
    expect(text).toContain("自动 1");
    expect(text).toContain("budget 耗尽停 run 1 个");
    expect(text).toContain("墙钟含跨会话空闲"); // 诚实标注：非纯工作时长
    expect(text).toContain("用量：in 13.6k/out 1.4k tok");
  });
});

describe("parseUsage（fmtUsage 逆操作）", () => {
  it("⑧ k 后缀与裸数值；非法输入返回 null", () => {
    expect(parseUsage("in 12.3k/out 1.2k tok")).toEqual({ input: 12300, output: 1200 });
    expect(parseUsage("in 842/out 130 tok")).toEqual({ input: 842, output: 130 });
    expect(parseUsage("in 1.0M/out 2k tok")).toBeNull(); // 引擎不产 M 档：不猜
    expect(parseUsage(undefined)).toBeNull();
    expect(parseUsage("garbage")).toBeNull();
  });
});

describe("parseStatsArgs（CLI 参数）", () => {
  it("⑨ 只认 --json；未知参数报错", () => {
    expect(parseStatsArgs([])).toEqual({ ok: true, json: false });
    expect(parseStatsArgs(["--json"])).toEqual({ ok: true, json: true });
    expect(parseStatsArgs(["--json", "extra"]).ok).toBe(false);
    expect(parseStatsArgs(["--active"]).ok).toBe(false);
  });
});

describe("GATE_REQ 排序与 CRITIC 维度（契约 41/35）", () => {
  it("GATE_REQ 排在门禁统计首位；critic 维度聚合评审 run 数与阻断次数", () => {
    const r1 = run("r1", "feature", "done", "2026-12-13T10:00:00.000Z");
    const hist1 = [
      h("t1", "critic_done", "CRITIC"),
      h("t2", "critic_blocked", "CRITIC"),
      h("t3", "gate_opened", "GATE_REQ"),
      h("t4", "gate_approve", "GATE_REQ"),
      h("t5", "gate_opened", "GATE_DESIGN"),
      h("t6", "gate_approve", "GATE_DESIGN"),
    ];
    const report = computeStats([r1], { r1: hist1 });
    expect(report.critic).toEqual({ runs: 1, blocks: 1 });
    expect(Object.keys(report.gates)[0]).toBe("GATE_REQ"); // 契约 41：需求确认门排首位
    const text = formatStats(report);
    expect(text).toContain("CRITIC 评审 1 个 run · 阻断打回 1 次");
    expect(text.indexOf("GATE_REQ")).toBeLessThan(text.indexOf("GATE_DESIGN"));
  });
});

describe("路由校准统计（v0.4：routing.jsonl 只读聚合）", () => {
  const e = (o: { path: string; by: string; ms?: number; conflictWith?: string }) => ({ ts: "2026-12-27T10:00:00.000Z", text: "x", ...o });

  it("① 计数/判源/分歧明细/模型延迟均值；损坏行由 CLI 层跳过（此处纯函数只收合法行）", () => {
    const r = computeRoutingStats([
      e({ path: "chat", by: "model", ms: 1000 }),
      e({ path: "bugfix", by: "model", ms: 3000, conflictWith: "research" }),
      e({ path: "feature", by: "prefix" }),
      e({ path: "feature", by: "heuristic" }),
      e({ path: "bugfix", by: "model", ms: 2000, conflictWith: "chat" }),
    ]);
    expect(r.total).toBe(5);
    expect(r.byPath).toEqual({ chat: 1, bugfix: 2, feature: 2 });
    expect(r.bySource).toEqual({ model: 3, prefix: 1, heuristic: 1 });
    expect(r.conflicts).toBe(2);
    expect(r.conflictDetail[0]).toEqual({ heuristic: "research", model: "bugfix", count: 1 }); // 同计数保持插入序
    expect(r.conflictDetail[1]).toEqual({ heuristic: "chat", model: "bugfix", count: 1 });
    expect(r.avgModelMs).toBe(2000);
  });

  it("② 空态与格式：空日志提示；有分歧时明细附后", () => {
    expect(formatRoutingStats({ total: 0, byPath: {}, bySource: {}, conflicts: 0, conflictDetail: [], avgModelMs: null })).toContain("路由日志为空");
    const out = formatRoutingStats({
      total: 3,
      byPath: { chat: 2, bugfix: 1 },
      bySource: { model: 3 },
      conflicts: 1,
      conflictDetail: [{ heuristic: "bugfix", model: "chat", count: 1 }],
      avgModelMs: 1100,
    });
    expect(out).toContain("分歧");
    expect(out).toContain("bugfix→chat ×1");
    expect(out).toContain("1100ms");
  });
});

describe("guard 钩子统计（v0.4 新口径）", () => {
  it("触发/首过/修复/硬停计数与首过率", () => {
    const lines = [
      { hit: ["a.ts"], results: [{ exitCode: 0 }] },
      { hit: ["a.ts"], results: [{ exitCode: 1 }] },
      { hit: ["a.ts"], results: [{ exitCode: 1 }] },
      { halted: true },
      { results: [{ exitCode: 0 }] }, // 无 hit：未触发，忽略
    ];
    const g = computeGuardStats(lines as never);
    expect(g).toEqual({ triggered: 3, pass: 1, failed: 2, halted: 1, firstPassRate: 1 / 3 });
    expect(formatGuardStats(g)).toContain("首过率 33%");
  });
  it("空日志 → 空态", () => {
    expect(computeGuardStats([])).toEqual({ triggered: 0, pass: 0, failed: 0, halted: 0, firstPassRate: null });
  });
});
