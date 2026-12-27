// /genpi-runs run 历史选择器纯函数（test 面）：排序/标签/动作表/详情/命令识别——
// 背景：pi 内置 /resume 只列 pi 对话会话且扩展拦不到；genpi 用不冲突的 /genpi-runs 列台账 run。
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunRecord } from "../src/types";
import { fmtRunDetail, fmtRunTime, isRunPickerCommand, runActionOptions, runPickerItems, runStatusLabel } from "../src/tui/run-picker";

const local = (m: number, d: number, h: number, min: number) => new Date(2026, m - 1, d, h, min).toISOString();

function makeRun(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    path: "feature",
    request: "需求",
    status: "done",
    currentState: "DONE",
    budget: {},
    createdTs: local(12, 27, 12, 0),
    sessionIds: [],
    ...overrides,
  };
}

describe("/genpi-runs genpi run 选择器", () => {
  it("命令识别：仅精确 /genpi-runs（忽略大小写与首尾空白）；/resume 归 pi 原生，不在此拦截", () => {
    expect(isRunPickerCommand("/genpi-runs")).toBe(true);
    expect(isRunPickerCommand("  /GENPI-RUNS  ")).toBe(true);
    expect(isRunPickerCommand("/genpi-runs now")).toBe(false);
    expect(isRunPickerCommand("/genpi-runsx")).toBe(false);
    expect(isRunPickerCommand("/resume")).toBe(false);
  });

  it("时间格式与状态中文标签", () => {
    expect(fmtRunTime(local(12, 27, 20, 29))).toBe("12-27 20:29");
    expect(runStatusLabel("gate")).toBe("等待审批");
    expect(runStatusLabel("stopped")).toBe("已搁置");
    expect(runStatusLabel("done")).toBe("已完成");
  });

  it("排序：可续跑在前、终态在后，各自新→旧；标签含序号/徽标/标题/路径/节点/状态/时间", () => {
    const runs = [
      makeRun("done-old", { status: "done", request: "旧需求", createdTs: local(12, 26, 10, 0) }),
      makeRun("gate-mid", { status: "gate", currentState: "GATE_DESIGN", title: "设计确认", createdTs: local(12, 27, 11, 0) }),
      makeRun("stopped-new", { status: "stopped", currentState: "PLAN", path: "bugfix", title: "修复\n登录", createdTs: local(12, 27, 12, 0) }),
      makeRun("done-new", { request: "昨天需求", createdTs: local(12, 27, 13, 0) }),
    ];
    const items = runPickerItems(runs);
    expect(items.map((it) => it.run.id)).toEqual(["stopped-new", "gate-mid", "done-new", "done-old"]); // 可续跑在前，各自新→旧
    expect(items[0]!.label).toBe("01. [可续跑] 修复 登录 · bugfix/PLAN · 已搁置 · 12-27 12:00");
    expect(items[1]!.label).toContain("[可续跑] 设计确认 · feature/GATE_DESIGN · 等待审批 · 12-27 11:00");
    expect(items[2]!.label).toContain("[终态] 昨天需求 · feature/DONE · 已完成 · 12-27 13:00");
    // 原数组不被排序修改
    expect(runs[0]!.id).toBe("done-old");
  });

  it("动作表：仅可续跑 run 有「继续运行」；所有 run 都能查看详情/转移史/产物位置", () => {
    for (const status of ["active", "gate", "stopped"] as const) {
      const ids = runActionOptions(makeRun("r", { status })).map((a) => a.id);
      expect(ids).toEqual(["resume", "adopt", "detail", "log", "artifacts", "cancel"]);
    }
    for (const status of ["done", "rejected"] as const) {
      const ids = runActionOptions(makeRun("r", { status })).map((a) => a.id);
      expect(ids).toEqual(["adopt", "detail", "log", "artifacts", "cancel"]);
    }
    // 属于需求线的 run 多一个「切换到该需求线」：终态 run 也能回到那条线继续累积工作区
    expect(runActionOptions(makeRun("r", { threadId: "thread-1" })).map((a) => a.id)).toEqual(["thread", "detail", "log", "artifacts", "cancel"]);
    expect(runActionOptions(makeRun("r", { status: "gate", threadId: "thread-1" })).map((a) => a.id)).toEqual(["resume", "thread", "detail", "log", "artifacts", "cancel"]);
  });

  it("详情块：标题/ID/路径分级/状态/当前节点/时间/需求/台账目录齐全", () => {
    const run = makeRun("20261227-1200-feature-demo", {
      title: "加登录",
      tier: "t2",
      status: "gate",
      currentState: "GATE_DESIGN",
      request: "需求原话：加登录页",
      createdTs: local(12, 27, 12, 0),
      parentRunId: "20261226-1000-research-x",
    });
    const out = fmtRunDetail("/repo", run);
    expect(out).toContain("加登录");
    expect(out).toContain(run.id);
    expect(out).toContain("feature/t2 · 状态：gate（等待审批）· 当前节点：GATE_DESIGN");
    expect(out).toContain("12-27 12:00");
    expect(out).toContain("需求原话：加登录页");
    expect(out).toContain(`承接：${run.parentRunId}`);
    expect(out).toContain(join("/repo", ".genpi", "runs", run.id));
  });
});
