import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFsLedger } from "../src/engine/ledger";
import { GenpiActiveRunError, gateMrConsequence, LoopEngine, splitBatchAnswer, type EngineDeps, type GitOps, type ResourceProvider } from "../src/engine/loop-engine";
import { PATHS } from "../src/engine/paths";
import { missingSections } from "../src/engine/artifacts";
import { createThread, readThread, threadDir } from "../src/engine/threads";
import type { ResolvedConfig } from "../src/config";
import type { CommandEvidence, EngineEvent, StepEvent, StepResult, StepRunner, StepSpec } from "../src/types";

const dirs: string[] = [];
function mkProject(): string {
  const d = join(tmpdir(), `genpi-t3-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

const ok = (artifacts: string[] = [], evidence: CommandEvidence[] = []): StepResult => ({ ok: true, summary: "完成", artifacts, evidence });
const fail: StepResult = { ok: false, summary: "失败", artifacts: [], evidence: [] };

class FakeRunner implements StepRunner {
  calls: StepSpec[] = [];
  extra: StepEvent[] = []; // 测试注入：thinking/tool 等额外事件
  private idx = new Map<string, number>();
  constructor(public handler: (spec: StepSpec, n: number) => { questions?: string[]; result: StepResult }) {}
  async run(spec: StepSpec, onEvent: (e: StepEvent) => void): Promise<StepResult> {
    this.calls.push(spec);
    const n = (this.idx.get(spec.state) ?? 0) + 1;
    this.idx.set(spec.state, n);
    const { questions = [], result } = this.handler(spec, n);
    for (const q of questions) onEvent({ type: "question", text: q });
    onEvent({ type: "text", delta: `[${spec.state}] working` });
    for (const e of this.extra) onEvent(e);
    return result;
  }
}

function makeWorld(handler: FakeRunner["handler"], request = "加定时发布", opts: { config?: Partial<ResolvedConfig>; mrMode?: "mr" | "manual" } = {}) {
  const projectRoot = mkProject();
  const events: EngineEvent[] = [];
  const asked: string[] = [];
  const setupCalls: { worktreeDir: string; command: string }[] = []; // T38/C4：setup 调用记录
  const config: ResolvedConfig = {
    agentDir: "/tmp/genpi-home",
    mrTarget: "github",
    branchPrefix: "feature/",
    worktreeDir: ".worktrees/",
    budget: 3,
    gateChangeBudget: 3,
    models: {},
    warnings: [],
  };
  const resources: ResourceProvider = { byState: (s) => [`方法论:${s}`], preamble: () => "常驻约束" };
  const wtSeen = new Set<string>(); // P0 resume 补建：fake worktree 目录真建出来（existsSync 可判），复用/挂回 created=false
  const mergeCalls: { projectRoot: string; worktreeDir: string; prUrl: string }[] = []; // 契约 31：mergeAndClean 调用记录（manual 路径应恒为空）
  const pushCalls: { worktreeDir: string; runId: string }[] = []; // 契约 32：pushAndMr 调用记录（自动批准≠跳过交付）
  const execCalls: { cwd: string; cmd: string }[] = [];
  let execFailFor: string[] = [];
  const git: GitOps = {
    async mergeAndClean(projectRoot, worktreeDir, o) {
      mergeCalls.push({ projectRoot, worktreeDir, prUrl: o.prUrl });
      return { ok: true, note: "PR 已合并（rebase）；worktree 已删；分支已删", prUrl: o.prUrl };
    },
    async ensureWorktree(root, runId) {
      const path = join(root, ".worktrees", runId);
      const created = !wtSeen.has(runId);
      wtSeen.add(runId);
      mkdirSync(path, { recursive: true });
      return { path, baseSha: "f".repeat(40), created };
    },
    async setup(worktreeDir, command) {
      setupCalls.push({ worktreeDir, command });
      return { code: 0, out: "" };
    },
    async mrPreview() {
      return "提交：\n- fake: 改动\n\n变更统计：\n a.txt | 1 +";
    },
    async pushAndMr(worktreeDir, o) {
      pushCalls.push({ worktreeDir, runId: o.runId }); // 契约 32：自动批准路径真调校验用
      return { mode: opts.mrMode ?? "manual", url: "https://example.com/pr/1" };
    },
  };
  const deps: EngineDeps = {
    runner: new FakeRunner(handler),
    ledger: createFsLedger(),
    resources,
    git,
    config,
    projectRoot,
    emit: (e) => events.push(e),
    ask: async (q) => {
      asked.push(q);
      return "好的";
    },
    exec: async (cwd: string, cmd: string) => {
      execCalls.push({ cwd, cmd });
      return { code: execFailFor.includes(cmd) ? 1 : 0, out: "src/a.ts\nsrc/lib/b.ts\nREADME.md" };
    }, // 契约 43/44：repoMap 与逐任务即时验收的命令面（可注入失败）
  };
  Object.assign(config, opts.config); // 契约 32：门禁策略等配置补丁（deps.config 同一对象，resume 中途改策略亦可测）
  return { projectRoot, request, events, asked, deps, runner: deps.runner as FakeRunner, setupCalls, config, mergeCalls, pushCalls, execCalls, setExecFail: (cmds: string[]) => { execFailFor = cmds; } };
}

describe("LoopEngine", () => {
  it("① feature 全转移：问答→双 GATE 批准→DONE，转移序与路径表一致", async () => {
    const w = makeWorld((spec, n) => {
      if (spec.state === "CLARIFY" && n === 1) return { questions: ["发布时区按什么算？"], result: ok() };
      if (spec.state === "DESIGN") return { result: ok(["design.md"]) }; // T34：产物落盘
      if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "3 passed" }]) };
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);

    expect(w.events.at(-1)?.type).toBe("gate_opened");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认 → 停 GATE_DESIGN
    expect(w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_DESIGN"]);
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    expect(w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_DESIGN", "GATE_MR"]); // GATE_MR 开门
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });

    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    expect(entered).toEqual(PATHS.feature.states.filter((s) => s !== "DONE"));

    // 内联问答进入下一轮指令；VERIFY 证据落台账
    expect(w.asked).toEqual(["发布时区按什么算？"]);
    const clarify2 = w.runner.calls.filter((c) => c.state === "CLARIFY")[1];
    expect(clarify2.instruction).toContain("A:好的");
    const history = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(history).toContain('"command":"npm test"');
    const run = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(run.status).toBe("done");
    // T26：step_finished 携带摘要（聊天流一行化数据源）；全部非 aborted
    const fins = w.events.filter((e) => e.type === "step_finished") as { state: string; ok: boolean; summary?: string; aborted?: boolean; artifacts?: string[] }[];
    expect(fins.length).toBeGreaterThanOrEqual(5);
    expect(fins.every((f) => !f.aborted && f.summary === "完成")).toBe(true); // FakeRunner ok() 摘要全为「完成」
    expect(fins.find((f) => f.state === "DESIGN")?.artifacts).toEqual(["design.md"]); // T34：产物随事件透传
    const done = w.events.find((e) => e.type === "run_done") as { summary: string };
    expect(done.summary).toBe("完成"); // T34：完成行带末步要点（结论即交付的路径不再只说「循环完成」）
  });

  it("② GATE 死等：无 decide() 不得转移（契约 3）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    const len = w.events.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(w.events.length).toBe(len); // 无新事件
    const run = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(run.status).toBe("gate");
    expect(run.currentState).toBe("GATE_REQ"); // 契约 41：第一道人工门 = 需求确认
  });

  it("③ fail budget：FIX 连败 3 次 → STOP，不无限重试（契约 6）", async () => {
    const w = makeWorld((spec) => (spec.state === "FIX" ? { result: fail } : { result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("bugfix", "列表不刷新");
    const stopped = w.events.find((e) => e.type === "run_stopped");
    expect(stopped).toMatchObject({ reason: expect.stringContaining("FIX") });
    const budgets = w.events.filter((e) => e.type === "budget_changed").map((e) => (e as { remaining: number }).remaining);
    expect(budgets).toEqual([2, 1, 0]);
    expect(w.runner.calls.filter((c) => c.state === "FIX")).toHaveLength(3);
    const run = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(run.status).toBe("stopped");
  });

  it("④ request_changes 回退不扣 budget，携 note 落台账", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "request_changes", note: "补时区说明" });
    // 契约 41：request_changes 在 GATE_REQ → 回 CLARIFY 重新澄清 → 再次到 GATE_REQ
    expect(w.events.filter((e) => e.type === "gate_opened")).toHaveLength(2);
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    const run = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(run.status).toBe("done");
    expect(run.budget.DESIGN).toBeUndefined(); // 从未扣减
    const history = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(history).toContain("gate_request_changes");
    expect(history).toContain("补时区说明");
  });

  it("⑤ resume：新引擎实例从台账恢复 GATE 并可走完（契约 7）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const e1 = new LoopEngine(w.deps);
    const runId = await e1.start("feature", w.request);
    // 模拟进程重启：新实例、同一持久依赖
    const events2: EngineEvent[] = [];
    const deps2 = { ...w.deps, emit: (e: EngineEvent) => events2.push(e) };
    const e2 = new LoopEngine(deps2);
    await e2.resume(runId);
    expect(events2[0]).toMatchObject({ type: "gate_opened", gate: "GATE_REQ" }); // 契约 41：第一道门 = 需求确认
    await e2.decide(runId, { kind: "approve" });
    await e2.decide(runId, { kind: "approve" });
    await e2.decide(runId, { kind: "approve" });
    expect(events2.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("⑥ 单活跃 run：GATE 挂起时再 start 抛错（契约 15）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    await engine.start("feature", w.request);
    await expect(engine.start("bugfix", "另一个")).rejects.toBeInstanceOf(GenpiActiveRunError);
  });
});

describe("IMPLEMENT 逐任务循环", () => {
  it("⑦ 解析 tasks.md 逐任务执行并勾选（设计 §2.2）", async () => {
    const w = makeWorld((spec, _n) => {
      if (spec.state === "PLAN") {
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1 加字段\n- [ ] T2 定时任务\n");
        return { result: ok(["tasks.md"]) };
      }
      if (spec.state === "IMPLEMENT") {
        implementCalls.push(spec.instruction);
        return { result: ok([]) };
      }
      return { result: ok() };
    });
    const implementCalls: string[] = [];
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "定时发布");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    expect(implementCalls).toHaveLength(2);
    expect(implementCalls[0]).toContain("# 本任务");
    expect(implementCalls[0]).toContain("T1 加字段");
    expect(implementCalls[1]).toContain("T2 定时任务");
    expect(readFileSync(join(runDir, "tasks.md"), "utf8")).not.toContain("[ ]");
    const history = readFileSync(join(runDir, "phase-history.jsonl"), "utf8");
    expect(history.match(/task_done/g)?.length).toBe(2);
    expect(JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")).status).toBe("done");
  });

  it("⑧ 单任务失败即停，勾选不推进，budget 扣减", async () => {
    const w = makeWorld((spec, _n) => {
      if (spec.state === "PLAN") {
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1 必败\n- [ ] T2 不该跑\n");
        return { result: ok(["tasks.md"]) };
      }
      if (spec.state === "IMPLEMENT") return { result: fail };
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "x");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_DESIGN 才到 PLAN/IMPLEMENT
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    expect(w.events.find((e) => e.type === "run_stopped")).toBeTruthy();
    const md = readFileSync(join(runDir, "tasks.md"), "utf8");
    expect(md).toContain("- [ ] T2 不该跑"); // 未推进
    expect(JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")).status).toBe("stopped");
  });

  it("⑨ thinking/tool 事件透传（实时视图事件面）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    w.runner.extra = [
      { type: "thinking", delta: "先看仓库现状" },
      { type: "tool", name: "bash", detail: "npm test" },
    ];
    const engine = new LoopEngine(w.deps);
    await engine.start("research", "调研一下");
    expect(w.events).toContainEqual({ type: "step_thinking", runId: w.events.find((e) => e.type === "state_entered")?.runId, delta: "先看仓库现状" });
    expect(w.events.some((e) => e.type === "step_tool" && e.name === "bash" && e.detail === "npm test")).toBe(true);
  });

  it("⑩ 用户中断：aborted 不扣 budget，run 转 stopped 可恢复（契约 19）", async () => {
    const w = makeWorld((spec, n) =>
      spec.state === "RESEARCH" && n === 1 ? { result: { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] } } : { result: ok() },
    );
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("research", "调研");
    const stopped = w.events.find((e) => e.type === "run_stopped");
    expect(stopped).toBeTruthy();
    expect((stopped as { reason: string }).reason).toBe("用户中断"); // 引擎层裸 reason，「可 --resume 续跑」由展示层追加，防重复拼接
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.status).toBe("stopped");
    expect(rec.budget.RESEARCH).toBeUndefined(); // budget 仅在扣减时落账——键不存在即未扣（中断≠失败）
    await engine.resume(runId); // v1.8：stopped 可续跑——从 RESEARCH 继续跑完
    const rec2 = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec2.status).toBe("done");
  });

  it("⑪ GATE 期废弃：/genpi-stop 语义，status=stopped 且 run_stopped（契约 19）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "加功能");
    expect(w.events.at(-1)?.type).toBe("gate_opened"); // GATE_DESIGN
    await engine.stop(runId, "人工废弃");
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.status).toBe("stopped");
    expect(w.events.some((e) => e.type === "run_stopped")).toBe(true);
    // v1.8：stopped 可续跑——停在门禁态则重开 GATE 死等 decide（与「可 --resume 续跑」提示/契约 19 对齐）
    w.events.length = 0;
    await engine.resume(runId);
    const rec2 = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec2.status).toBe("gate");
    expect(w.events.at(-1)?.type).toBe("gate_opened");
  });

  it("⑪b research 无门禁：结论即交付，直接 run_done（v1.5，咨询类不设批准/拒绝）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("research", "要不要上 SSR");
    expect(w.events.some((e) => e.type === "gate_opened")).toBe(false);
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.status).toBe("done");
  });

  it("⑫ GATE_MR 开门携带变更预览；批准时写 mr-body.md 传 --body-file（MR 描述富化）", async () => {
    const w = makeWorld((spec) => (spec.state === "VERIFY" ? { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "ok" }]) } : { result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "加功能");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_DESIGN
    const mrGate = w.events.find((e) => e.type === "gate_opened" && (e as { gate: string }).gate === "GATE_MR") as { preview?: string };
    expect(mrGate?.preview).toContain("fake: 改动");
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_MR → 写 mr-body.md + pushAndMr(manual)
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    const body = readFileSync(join(runDir, "mr-body.md"), "utf8");
    expect(body).toContain("需求：加功能"); // 需求原话进 MR 描述
    expect(body).toContain("路径：feature");
    expect(body).toContain("design.md"); // 产物指路
  });

  it("⑬ Q&A 等待期 stop：不再多跑一步，run_stopped 只发一次（契约 19）", async () => {
    let engineRef: LoopEngine | null = null;
    const w = makeWorld((spec, n) => {
      if (spec.state === "CLARIFY" && n === 1) return { questions: ["发布时区？"], result: ok() };
      return { result: ok() };
    });
    w.deps.ask = async () => {
      await engineRef?.stop(w.events.find((e) => e.type === "state_entered")?.runId ?? "", "人工废弃");
      return "（用户已废弃）";
    };
    engineRef = new LoopEngine(w.deps);
    const runId = await engineRef.start("feature", "x");
    expect(w.runner.calls.filter((s) => s.state === "CLARIFY")).toHaveLength(1); // 没多跑一步
    expect(w.events.filter((e) => e.type === "run_stopped")).toHaveLength(1); // 不重复发
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.status).toBe("stopped");
  });

  it("⑭ 会话间隙 abort（Q&A 中按 escape）：pendingAbort 下一轮消费，不再发模型调用", async () => {
    let engineRef: LoopEngine | null = null;
    const w = makeWorld((spec, n) => {
      if (spec.state === "CLARIFY" && n === 1) return { questions: ["发布时区？"], result: ok() };
      return { result: ok() };
    });
    w.deps.ask = async () => {
      engineRef?.abort(); // 会话间隙：无 active session，靠 pendingAbort
      return "好";
    };
    engineRef = new LoopEngine(w.deps);
    await engineRef.start("feature", "x");
    expect(w.runner.calls.filter((s) => s.state === "CLARIFY")).toHaveLength(1);
    expect(w.events.some((e) => e.type === "run_stopped")).toBe(true);
  });

  it("⑮ 搁置残留不毒死新 run：对无循环 run 的 stop 不留中断标志（1607 回归）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const first = await engine.start("feature", "第一需求"); // 停在 GATE_DESIGN，drive 已退出
    await engine.stop(first, "新需求优先，自动搁置"); // 修复前：无条件置 pendingAbort→无人消费
    const second = await engine.start("research", "第二需求"); // 修复前：第一步吃下毒标志，2ms 内「用户中断」
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", second, "run.json"), "utf8"));
    expect(rec.status).toBe("done");
    const stops = w.events.filter((e) => e.type === "run_stopped");
    expect(stops).toHaveLength(1); // 仅搁置那一条，新 run 不再出现假「用户中断」
    expect((stops[0] as { reason: string }).reason).not.toContain("用户中断");
  });

  it("⑯ escape 中断旧 run 后，新 run 第一步不被残留标志误杀（1607 回归）", async () => {
    const aborted: StepResult = { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] };
    const w = makeWorld((spec, n) => (spec.state === "RESEARCH" && n === 1 ? { result: aborted } : { result: ok() }));
    const engine = new LoopEngine(w.deps);
    await engine.start("research", "旧需求"); // 中途 aborted→stopped（修复前 pendingAbort 残留）
    const second = await engine.start("research", "新需求");
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", second, "run.json"), "utf8"));
    expect(rec.status).toBe("done");
  });

  it("⑰ T0 短链（契约 20）：微改动跳过澄清/设计/计划，仅 MR 一道门禁，tier 落台账", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request, undefined, { tier: "t0" });
    expect(w.events.at(-1)?.type).toBe("gate_opened"); // 唯一门禁：GATE_MR
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    expect(entered).toEqual(["INIT", "IMPLEMENT", "VERIFY", "GATE_MR"]);
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.tier).toBe("t0");
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain('"event":"routed"'); // T30：路由决策全量入史
    expect(hist).toContain("path=feature");
    await engine.decide(runId, { kind: "approve" });
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("⑱ T2 高风险（契约 20）：链同 T1，DESIGN 强制回滚预案节；REVIEW 安全轴 feature/bugfix 均生效", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request, undefined, { tier: "t2" });
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.tier).toBe("t2");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认 → DESIGN
    expect(w.runner.calls.find((s) => s.state === "DESIGN")?.instruction).toContain("回滚预案");
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_DESIGN 才到 REVIEW
    expect(w.runner.calls.find((s) => s.state === "REVIEW")?.instruction).toContain("安全轴"); // T28a：feature 链亦有 REVIEW（T2 安全轴随链生效）
    expect(w.runner.calls.find((s) => s.state === "REVIEW")?.role).toBe("reviewer");
    expect(w.runner.calls.some((s) => s.state === "CLARIFY")).toBe(true); // 链同 T1，不短链
    const wb = makeWorld(() => ({ result: ok() }), "修登录认证");
    await new LoopEngine(wb.deps).start("bugfix", wb.request, undefined, { tier: "t2" });
    expect(wb.runner.calls.find((s) => s.state === "REVIEW")?.instruction).toContain("安全轴");
  });

  it("⑲ CLARIFY 豁免（契约 21）：证据完整直入 DESIGN 理由落史；不豁免默认 CLARIFY", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request, undefined, { tier: "t1", waiveClarify: true, waiveReason: "附验收标准" });
    expect(w.runner.calls[0]?.state).toBe("DESIGN");
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("clarify_waived");
    expect(hist).toContain("附验收标准");
    const w2 = makeWorld(() => ({ result: ok() }));
    await new LoopEngine(w2.deps).start("feature", "第二需求");
    expect(w2.runner.calls[0]?.state).toBe("CLARIFY"); // 默认不豁免，行为与 v1.8 一致
  });

  it("⑳ prd 路径（契约 22）：PRD→GATE_PRD 死等→approve→done；request_changes 回 PRD 不扣 budget", async () => {
    const w = makeWorld(() => ({ result: ok(["prd.md"]) }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("prd", "写登录功能 PRD");
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_PRD" });
    expect((w.events.at(-1) as { artifactPath: string }).artifactPath).toContain("prd.md");
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    expect(entered).toEqual(["INIT", "PRD", "GATE_PRD"]);
    w.events.length = 0;
    await engine.decide(runId, { kind: "request_changes", note: "补非目标节" }); // 回 PRD 携注重写
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_PRD" });
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.budget.PRD).toBeUndefined(); // 人工反馈不扣 budget（契约 12/20 精神）
    await engine.decide(runId, { kind: "approve" });
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
    const rec2 = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec2.status).toBe("done");
    expect(rec2.currentState).toBe("DONE");
  });

  it("㉑ 需求标题落账（T22）：runId 用 title，run.json 双落 title+原话；产物态指令含标题约束", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "基于本项目，我要抽取一个通用框架出来，我后续开发新项目", undefined, {
      tier: "t1",
      title: "抽取通用开发框架",
    });
    expect(runId).toContain("feature-抽取通用开发框架");
    expect(runId).not.toContain("基于本项目"); // 原话不再直接成目录名
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.title).toBe("抽取通用开发框架"); // 标题落账（人读）
    expect(rec.request).toContain("我后续开发新项目"); // 原话保留（审计保真，不修饰）
    const rid2 = await new LoopEngine(makeWorld(() => ({ result: ok() })).deps).start("research", "现在什么进度"); // 无 title：回退原话 slug（向后兼容）
    expect(rid2).toContain("现在什么进度");
    const w3 = makeWorld(() => ({ result: ok() }));
    const rid3 = await new LoopEngine(w3.deps).start("feature", "加导出", undefined, { tier: "t1" });
    await new LoopEngine(w3.deps).decide(rid3, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认 → DESIGN
    expect(w3.runner.calls.find((s) => s.state === "DESIGN")?.instruction).toContain("禁止照抄需求原话"); // 产物标题指令注入
    const ridEmpty = await new LoopEngine(makeWorld(() => ({ result: ok() })).deps).start("research", "空标题兜底原话", undefined, { tier: "t1", title: "" }); // 空串 title：兑底原话 slug（T23：?? 只挡 nullish）
    expect(ridEmpty).toContain("空标题兜底原话");
  });

  it("㉒ DEBUG 诊断循环（契约 23）：VERIFY 失败转诊断→回修复态携诊断→再验证；DEBUG 连败耗尽 STOP", async () => {
    const runDirOf = (spec: StepSpec) => /# 运行目录: (.+)/.exec(spec.instruction)?.[1] ?? "";
    // feature：VERIFY 首败→DEBUG 写诊断→IMPLEMENT 重入携诊断注入→删诊断→全链走完
    const w = makeWorld((spec, n) => {
      if (spec.state === "VERIFY" && n === 1) return { result: fail };
      if (spec.state === "DEBUG") {
        writeFileSync(join(runDirOf(spec), "diagnosis-latest.md"), "根因：时区计算用本地时区\n修复：改用 UTC");
        return { result: ok() };
      }
      if (spec.state === "IMPLEMENT" && n === 2) {
        expect(spec.instruction).toContain("diagnosis-latest.md"); // 修复态自动携带诊断注入（契约 23）
        rmSync(join(runDirOf(spec), "diagnosis-latest.md"), { force: true }); // 模拟「修复后删除」
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    const vIdx = entered.indexOf("VERIFY");
    expect(entered[vIdx + 1]).toBe("DEBUG"); // 失败即转诊断，不盲重试
    expect(entered.filter((x) => x === "IMPLEMENT")).toHaveLength(2); // 诊断后回修复态
    expect(entered).toContain("REVIEW"); // T28a：feature 链有审查
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("verify_fail_debug");
    expect(hist).toContain("debug_to_fix");
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.status).toBe("done");
    expect(rec.budget.VERIFY).toBe(2); // 失败扣一次，循环封顶仍在（契约 6 不变）

    // DEBUG 连败 3 次 → STOP
    const w2 = makeWorld((spec, n) => {
      if (spec.state === "VERIFY" && n === 1) return { result: fail };
      if (spec.state === "DEBUG") return { result: fail };
      return { result: ok() };
    });
    const engine2 = new LoopEngine(w2.deps);
    const rid2 = await engine2.start("feature", w2.request);
    await engine2.decide(rid2, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine2.decide(rid2, { kind: "approve" }); // GATE_DESIGN
    const stopped = w2.events.find((e) => e.type === "run_stopped");
    expect(stopped).toBeTruthy();
    expect((stopped as { reason: string }).reason).toContain("DEBUG");

    // bugfix：debugTo=FIX 同样注入诊断
    const wb = makeWorld((spec, n) => {
      if (spec.state === "VERIFY" && n === 1) return { result: fail };
      if (spec.state === "DEBUG") {
        writeFileSync(join(runDirOf(spec), "diagnosis-latest.md"), "根因：X");
        return { result: ok() };
      }
      if (spec.state === "FIX" && n === 2) {
        expect(spec.instruction).toContain("diagnosis-latest.md"); // bugfix 修复态同样携带
        rmSync(join(runDirOf(spec), "diagnosis-latest.md"), { force: true });
      }
      return { result: ok() };
    });
    await new LoopEngine(wb.deps).start("bugfix", wb.request); // 停在 GATE_MR 即验证完成（断言已在 handler 内）
  });

  it("㉓ 会话滚动摘要（契约 24/E）：run 完成落 conversation.md，新 run 注入最近背景", async () => {
    const w = makeWorld(() => ({ result: ok() })); // 同一项目：两轮共享 .genpi/conversation.md
    await new LoopEngine(w.deps).start("research", "第一轮调研登录方案");
    const conv = readFileSync(join(w.projectRoot, ".genpi", "conversation.md"), "utf8");
    expect(conv).toContain("research/done");
    expect(conv).toContain("第一轮调研登录方案");
    await new LoopEngine(w.deps).start("research", "第二轮独立需求");
    const secondInstr = w.runner.calls.filter((c) => c.instruction.includes("第二轮独立需求"))[0]?.instruction ?? "";
    expect(secondInstr).toContain("近期会话背景"); // E 底座：新 run 注入滚动摘要
    expect(secondInstr).toContain("第一轮调研登录方案");
  });

  it("㉔ 前轮承接（契约 24/A）：parentRunId 落账+指令注入前轮需求/产物目录+research 续写语义；前轮不存在静默降级", async () => {
    const w = makeWorld(() => ({ result: ok() })); // 同一项目：前轮产物在本项目台账内
    const first = await new LoopEngine(w.deps).start("research", "调研状态机方案");
    const second = await new LoopEngine(w.deps).start("research", "深入刚才那个方案", undefined, { parentRunId: first });
    const rec2 = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", second, "run.json"), "utf8"));
    expect(rec2.parentRunId).toBe(first); // 承接关系落账（审计）
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", second, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("context_attached");
    const instr = (w.runner.calls.filter((c) => c.instruction.includes("深入刚才那个方案"))[0]?.instruction ?? "");
    expect(instr).toContain("调研状态机方案"); // 前轮需求
    expect(instr).toContain(first); // 前轮产物目录（含 runId）
    expect(instr).toContain("修订/追加"); // research→research 续写语义：不重写
    await new LoopEngine(w.deps).start("research", "承接已删前轮", undefined, { parentRunId: "20990101-0000-research-none" });
    const instr3 = (w.runner.calls.filter((c) => c.instruction.includes("承接已删前轮"))[0]?.instruction ?? "");
    expect(instr3).not.toContain("前轮上下文"); // 前轮不存在：静默降级不崩（契约 10 精神）
  });

  it("㉔b 需求线：同一 thread 的原型→PRD→feature 共用产物目录与累积上下文（不再按 run 隔离产物）", async () => {
    const w = makeWorld((spec) => {
      const dir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "DESIGN_SYSTEM") {
        writeFileSync(join(dir, "design-system.md"), "# 设计系统\n## 风格与模式\n简洁\n## 配色\n主色 #111\n## 字体\n衬线\n## 页面结构\n- index\n- detail\n## 反模式\n- 花哨\n");
      }
      if (spec.state === "PROTOTYPE") {
        mkdirSync(join(dir, "prototype"), { recursive: true });
        writeFileSync(join(dir, "prototype", "index.html"), '<a href="detail.html">detail</a>');
        writeFileSync(join(dir, "prototype", "detail.html"), '<a href="index.html">back</a>');
      }
      if (spec.state === "PRD") {
        writeFileSync(join(dir, "prd.md"), "# PRD\n## 背景与目标\n钱包\n## 用户故事\n记账\n## 验收标准\n可运行\n## 非目标\n不做银行\n## 优先级与分期\nP0 记账\n");
      }
      if (spec.state === "CLARIFY") {
        writeFileSync(join(dir, "requirements.md"), "# 需求\n## 背景与目标\n钱包\n## 范围内\n记账\n## 范围外\n转账\n## 功能需求\n记账\n## 验收标准\n可运行\n## 开放问题\n无\n");
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const th = createThread(w.projectRoot, "钱包 App");
    const protoId = await engine.start("prototype", "做一个钱包原型", undefined, { threadId: th.id, title: "钱包原型" });
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_PROTOTYPE" });
    const protoRec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", protoId, "run.json"), "utf8"));
    expect(protoRec.threadId).toBe(th.id);
    const gate = w.events.at(-1) as { artifactPath: string };
    expect(gate.artifactPath).toBe(join(threadDir(w.projectRoot, th.id), "prototype", "index.html")); // 产物在需求线共享目录
    expect(existsSync(gate.artifactPath)).toBe(true);
    expect(existsSync(join(w.projectRoot, ".genpi", "runs", protoId, "prototype"))).toBe(false); // 不再按 run 隔离产物
    expect(existsSync(join(w.projectRoot, ".genpi", "runs", protoId, "design-system.md"))).toBe(false);
    await engine.decide(protoId, { kind: "approve" });
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });

    const before = w.runner.calls.length;
    const prdId = await engine.start("prd", "基于这个原型写 PRD", undefined, { threadId: th.id, title: "钱包 PRD" });
    const prdFirst = w.runner.calls.slice(before).find((c) => c.state === "PRD")!;
    expect(prdFirst.instruction).toContain("# 当前需求线"); // 累积上下文替代一跳前轮上下文
    expect(prdFirst.instruction).toContain(th.id);
    expect(prdFirst.instruction).toContain(threadDir(w.projectRoot, th.id)); // 共享产物目录
    expect(prdFirst.instruction).toContain("prototype/index.html"); // 原型产物自动可见
    expect(prdFirst.instruction).toContain("design-system.md");
    expect(prdFirst.instruction).toContain("此前阶段");
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_PRD" });
    const prdRec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", prdId, "run.json"), "utf8"));
    expect(prdRec.parentRunId).toBe(protoId); // 同线自动承接：不依赖路由 followUp
    await engine.decide(prdId, { kind: "approve" });
    expect(existsSync(join(threadDir(w.projectRoot, th.id), "prd.md"))).toBe(true); // PRD 与原型在同一工作区
    expect(existsSync(join(w.projectRoot, ".genpi", "runs", prdId, "prd.md"))).toBe(false);

    const before2 = w.runner.calls.length;
    const featId = await engine.start("feature", "基于原型和 PRD 制定实施计划", undefined, { threadId: th.id, title: "钱包实施" });
    const clarify = w.runner.calls.slice(before2).find((c) => c.state === "CLARIFY")!;
    expect(clarify.instruction).toContain("prototype/index.html"); // 下一阶段自动带上原型 + PRD
    expect(clarify.instruction).toContain("prd.md");
    expect(clarify.instruction).toContain("钱包原型");
    expect(clarify.instruction).toContain("钱包 PRD");
    expect(readThread(w.projectRoot, th.id)!.runIds).toEqual([protoId, prdId, featId]);
    await engine.decide(featId, { kind: "reject" });
  });

  it("㉔c 需求线共享工作区防陈旧：旧 prd.md 已在——本次 PRD 步骤未更新产物 → 机器校验拒绝，不放行门禁", async () => {
    const w = makeWorld(() => ({ result: ok() })); // 本步不写任何文件：只能沿用共享工作区上一版
    const th = createThread(w.projectRoot, "钱包 App");
    writeFileSync(
      join(threadDir(w.projectRoot, th.id), "prd.md"),
      "# PRD\n## 背景与目标\n钱包\n## 用户故事\n记账\n## 验收标准\n可运行\n## 非目标\n不做银行\n## 优先级与分期\nP0 记账\n",
    );
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("prd", "重新出一版 PRD", undefined, { threadId: th.id, title: "钱包 PRD" });
    expect(w.events.some((e) => e.type === "gate_opened")).toBe(false); // 陈旧的合法 prd.md 不能把本次步骤放行到门禁
    expect(w.events.some((e) => e.type === "run_warning" && e.note.includes("未在本次步骤更新"))).toBe(true);
    expect(JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")).status).toBe("stopped");
  });

  it("㉔d 需求线：run 专属 tasks.md 不跨 run 复用——旧全勾选清单不会让 T0 feature 的 IMPLEMENT 短路", async () => {
    const w = makeWorld((spec) => ({
      result: spec.state === "VERIFY" ? ok([], [{ command: "npm test", exitCode: 0, outputTail: "ok" }]) : ok(),
    }));
    const th = createThread(w.projectRoot, "钱包 App");
    writeFileSync(join(threadDir(w.projectRoot, th.id), "tasks.md"), "# 任务\n- [x] 旧任务\n"); // 上一 run 遗留（共享目录里）
    const engine = new LoopEngine(w.deps);
    await engine.start("feature", "改一个文案", undefined, { threadId: th.id, tier: "t0", title: "T0 调整" });
    expect(w.runner.calls.some((c) => c.state === "IMPLEMENT")).toBe(true); // 旧清单不短路：仍真实执行 IMPLEMENT 步
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_MR" });
  });

  it("㉕ T38/B3 budget 连续失败语义：成功即重置，跨任务累计不再误杀", async () => {
    // PLAN 写 2 任务；T1 首次失败后成功（重置），T2 连败 3 次才 STOP——旧实现会在 T2 第 2 败就累计到 0
    const w = makeWorld((spec, n) => {
      if (spec.state === "PLAN") {
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1\n- [ ] T2\n");
        return { result: ok(["tasks.md"]) };
      }
      if (spec.state === "IMPLEMENT") {
        const t = /# 本任务\n(.+)/.exec(spec.instruction)?.[1] ?? "";
        if (t.startsWith("T1") && n === 1) return { result: fail }; // T1 首试失败
        if (t.startsWith("T2")) return { result: fail }; // T2 恒败
        return { result: ok([]) };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "两任务");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_DESIGN 进 PLAN→IMPLEMENT（T2 连败在 GATE_MR 前即 STOP）
    const budgets = w.events.filter((e) => e.type === "budget_changed").map((e) => (e as { remaining: number }).remaining);
    expect(budgets).toEqual([2, 2, 1, 0]); // T1 败(2)→成功重置→T2 败(2,1,0)
    const stopped = w.events.find((e) => e.type === "run_stopped") as { reason: string } | undefined;
    expect(stopped?.reason).toContain("连续失败");
  });

  it("㉖ T38/C4 worktree.setup：新建后执行一次（失败告警不阻塞）；复用不执行", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    w.config.worktreeSetup = "npm ci";
    const runId = await new LoopEngine(w.deps).start("feature", "需要隔离分支");
    expect(w.setupCalls.length).toBe(1);
    expect(w.setupCalls[0]?.command).toBe("npm ci");
    expect(w.setupCalls[0]?.worktreeDir).toContain(runId);
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("worktree_setup");
    // 无配置不执行
    const w2 = makeWorld(() => ({ result: ok() }));
    await new LoopEngine(w2.deps).start("feature", "无引导配置");
    expect(w2.setupCalls.length).toBe(0);
  });

  it("㉗ T38/E7 resume 重建承接上下文：进程重启后 parentCtx 不丢（契约 24/A 不降级）", async () => {
    let phase1 = true; // 第一阶段：承接轮 RESEARCH 恒败耗尽 budget → stopped（可 resume）；重启后 ok
    const w = makeWorld((spec) => {
      if (phase1 && spec.state === "RESEARCH" && spec.instruction.includes("深入刚才")) return { result: fail };
      return { result: ok() };
    });
    const first = await new LoopEngine(w.deps).start("research", "调研登录方案");
    const second = await new LoopEngine(w.deps).start("research", "深入刚才的方案", undefined, { parentRunId: first });
    phase1 = false;
    // 新引擎实例（内存 Map 全新——等价进程重启）；同项目台账
    const w2 = makeWorld(() => ({ result: ok() }));
    w2.deps.projectRoot = w.projectRoot;
    await new LoopEngine(w2.deps).resume(second);
    const instr = w2.runner.calls[w2.runner.calls.length - 1]?.instruction ?? "";
    expect(instr).toContain("前轮上下文");
    expect(instr).toContain("调研登录方案");
  });

  it("㉘ T38/A1② VERIFY pinned 接线：tasks.md 验收行升格为 spec.verifyCommands + 指令声明；恒真式剔除落史", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "PLAN") {
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1 修复\n  验收：\`node test.js\`\n  验收：\`npm test || true\`\n");
        return { result: ok(["tasks.md"]) };
      }
      return { result: ok() };
    });
    const eng = new LoopEngine(w.deps);
    const rid = await eng.start("feature", "带验收的任务");
    await eng.decide(rid, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await eng.decide(rid, { kind: "approve" }); // 过 GATE_DESIGN 进 PLAN→…→VERIFY
    const verifyCall = w.runner.calls.find((c) => c.state === "VERIFY");
    expect(verifyCall?.verifyCommands).toEqual(["node test.js"]); // 恒真式被剔除
    expect(verifyCall?.instruction).toContain("固定验收命令");
    expect(verifyCall?.instruction).toContain("node test.js");
    const histAll = readFileSync(join(w.projectRoot, ".genpi", "runs", (w.events[0] as { runId: string }).runId, "phase-history.jsonl"), "utf8");
    expect(histAll).toContain("verify_pin_dropped");
    expect(histAll).toContain("npm test || true");
    // 证据强制 II：剔除不仅落史，run_warning 事件上屏（用户需知道验收被削弱）
    expect(w.events).toContainEqual({ type: "run_warning", runId: rid, note: expect.stringContaining("npm test || true") });
  });

  it("㉙ T38/D6 用量记账：step_finished 携带 usage，step_ok 落 phase-history", async () => {
    const w = makeWorld(() => ({ result: { ...ok(), usage: { input: 12000, output: 3400 } } }));
    await new LoopEngine(w.deps).start("research", "用量记账");
    const fin = w.events.find((e) => e.type === "step_finished") as { usage?: { input: number; output: number } };
    expect(fin?.usage).toEqual({ input: 12000, output: 3400 });
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", (w.events.find((e) => e.type === "state_entered") as { runId: string }).runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("in 12.0k/out 3.4k tok");
  });

  it("㉚ P0 start 时 worktree 创建失败：run 置 stopped 落史留 resume 出路，不留孤儿 active 卡死后续 start", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const realGit = w.deps.git;
    w.deps.git = {
      ...realGit,
      ensureWorktree: async () => {
        throw new Error("boom: worktree 创建失败");
      },
    };
    const engine = new LoopEngine(w.deps);
    await expect(engine.start("feature", w.request)).rejects.toThrow("boom");
    const runs = await w.deps.ledger.listRuns(w.projectRoot);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("stopped"); // 不留孤儿 active
    const runDir = join(w.projectRoot, ".genpi", "runs", runs[0]!.id);
    const hist = readFileSync(join(runDir, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("worktree_failed");
    expect(w.events.some((e) => e.type === "run_stopped")).toBe(true);
    // 修复后新 run 可正常 start（不再抛 GenpiActiveRunError）
    w.deps.git = realGit;
    const runId2 = await new LoopEngine(w.deps).start("feature", "修复后的新需求");
    expect(w.events.some((e) => e.type === "state_entered" && (e as { runId: string }).runId === runId2)).toBe(true);
  });

  it("㉛ P0 resume 补 worktree（契约 5）：目录被清后重新 ensure 挂回落账；挂回不重复跑 setup；research 不 ensure", async () => {
    const w = makeWorld((spec) => (spec.state === "DESIGN" ? { result: ok(["design.md"]) } : { result: ok() }));
    w.config.worktreeSetup = "npm ci";
    const ensureCalls: string[] = [];
    const realEnsure = w.deps.git.ensureWorktree.bind(w.deps.git);
    w.deps.git = {
      ...w.deps.git,
      ensureWorktree: async (root, runId, prefix, dir) => {
        ensureCalls.push(runId);
        return realEnsure(root, runId, prefix, dir);
      },
    };
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request); // 到 GATE_DESIGN，ensure 一次 + setup 一次
    expect(ensureCalls).toHaveLength(1);
    expect(w.setupCalls.length).toBe(1);
    await engine.stop(runId, "测试搁置");
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    const rec = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    rmSync(rec.worktree, { recursive: true, force: true }); // 模拟 genpi clean 保留分支、目录被清
    w.events.length = 0;
    await new LoopEngine(w.deps).resume(runId); // stopped 停在 GATE_DESIGN → 重开门禁前先补建挂回
    expect(ensureCalls).toHaveLength(2); // 重新 ensure（挂回既有分支，created=false）
    expect(w.setupCalls.length).toBe(1); // 挂回不算新建，不重复依赖引导
    const rec2 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(rec2.worktree).toBe(join(w.projectRoot, ".worktrees", runId)); // 补建落账
    expect(existsSync(rec2.worktree)).toBe(true);
    expect(w.events.at(-1)?.type).toBe("gate_opened"); // 补建后照常重开门禁
    // research 无 worktree：resume 不 ensure
    const w3 = makeWorld(() => ({ result: ok() }));
    let ensureCount = 0;
    const re3 = w3.deps.git.ensureWorktree.bind(w3.deps.git);
    w3.deps.git = { ...w3.deps.git, ensureWorktree: async (root, id, p, d) => (ensureCount++, re3(root, id, p, d)) };
    const rid3 = await new LoopEngine(w3.deps).start("research", "纯调研");
    await new LoopEngine(w3.deps).resume(rid3).catch(() => undefined); // 已 done 会抛（不可恢复）
    expect(ensureCount).toBe(0);
  });

  it("㉜ P1 active.lock 原子单活跃（契约 15）：终态释放占位；崩溃残留接管；gate 占用拒绝且败者转 stopped；自持幂等；并发 resume 拒绝", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const lockPath = join(w.projectRoot, ".genpi", "runs", "active.lock");
    const runId = await new LoopEngine(w.deps).start("research", "先跑完");
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.status).toBe("done");
    await vi.waitFor(() => expect(existsSync(lockPath)).toBe(false)); // 终态释放（fire-and-forget，接管兑底竞态）

    // 崩溃残留：占位指向终态 run → 接管，新 run 正常 start
    writeFileSync(lockPath, JSON.stringify({ runId, ts: new Date().toISOString() }));
    const rid2 = await new LoopEngine(w.deps).start("research", "接管后的新 run");
    expect(rid2).not.toBe(runId);

    // gate 占用：第二个 start 拒绝，败者转 stopped（无 active 孤儿，可 --resume）
    const w2 = makeWorld(() => ({ result: ok() }));
    const gateRun = await new LoopEngine(w2.deps).start("feature", "门禁中的 run");
    await expect(new LoopEngine(w2.deps).start("feature", "第二个")).rejects.toBeInstanceOf(GenpiActiveRunError);
    const loser = (await w2.deps.ledger.listRuns(w2.projectRoot)).find((r) => r.id !== gateRun);
    expect(loser?.status).toBe("stopped");

    // 自持占位幂等：resume 同一 gate run 照常重开门禁
    w2.events.length = 0;
    await new LoopEngine(w2.deps).resume(gateRun);
    expect(w2.events.at(-1)?.type).toBe("gate_opened");

    // 并发 resume 拒绝：A 在 gate 占位，resume 败者 B → GenpiActiveRunError
    await expect(new LoopEngine(w2.deps).resume(loser!.id)).rejects.toBeInstanceOf(GenpiActiveRunError);
  });

  it("㉜b owner token：同一 run 被另一进程实例 resume → 拒绝且不改写 run 状态（不误置 stopped）；原持有者仍可续跑", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const runId = await new LoopEngine(w.deps).start("feature", "门禁中的同一个 run");
    const runFile = join(w.projectRoot, ".genpi", "runs", runId, "run.json");
    expect(JSON.parse(readFileSync(runFile, "utf8")).status).toBe("gate");

    // 另一实例（模拟另一个进程，独立 owner token）驱动同一个 run：必须被拒
    const otherInstance = new LoopEngine({ ...w.deps, ledger: createFsLedger() });
    await expect(otherInstance.resume(runId)).rejects.toBeInstanceOf(GenpiActiveRunError);
    // 关键：败者不得把胜者的 run 置 stopped（旧实现 held===runId 会被当成自持幂等放行）
    expect(JSON.parse(readFileSync(runFile, "utf8")).status).toBe("gate");

    // 原持有者（同一 ledger 实例）仍可正常续跑
    w.events.length = 0;
    await new LoopEngine(w.deps).resume(runId);
    expect(w.events.at(-1)?.type).toBe("gate_opened");
  });

  it("㉝ 自审二轮：resume 终态 run 不再白建 worktree——终态检查前置（done 且 worktree 已清 → 直接抛不可恢复，ensure 零调用）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    let ensureCount = 0;
    const re = w.deps.git.ensureWorktree.bind(w.deps.git);
    w.deps.git = { ...w.deps.git, ensureWorktree: async (root, id, p, d) => (ensureCount++, re(root, id, p, d)) };
    const runId = await new LoopEngine(w.deps).start("feature", "跑完的 run");
    await new LoopEngine(w.deps).decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await new LoopEngine(w.deps).decide(runId, { kind: "approve" }); // 过 GATE_DESIGN
    await new LoopEngine(w.deps).decide(runId, { kind: "approve" }); // 过 GATE_MR → DONE
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    const rec = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(rec.status).toBe("done");
    rmSync(rec.worktree, { recursive: true, force: true }); // 模拟 clean 后目录没了
    const before = ensureCount;
    await expect(new LoopEngine(w.deps).resume(runId)).rejects.toThrow("不可恢复");
    expect(ensureCount).toBe(before); // 关键：不为终态 run 创建 worktree/分支
  });

  it("㉞ 自洽修复：批量问答挂起期 stop/escape——一次作答一次检查，run 转 stopped（交互 P1 后多问合并为一次 ask）", async () => {
    const mkQAWorld = () => {
      const w = makeWorld((spec, n) => {
        if (spec.state === "CLARIFY" && n === 1) return { questions: ["Q1?", "Q2?"], result: ok() };
        return { result: ok() };
      });
      let release!: (v: string) => void;
      const gate = new Promise<string>((r) => (release = r));
      w.deps.ask = async (q) => {
        w.asked.push(q);
        return w.asked.length === 1 ? await gate : "好的"; // 批量 ❓ 挂起等测试放行（确定性）
      };
      return { w, release: () => release("用户操作") };
    };
    // 场景一：批量 ❓ 挂起时 /genpi-stop（stop 置 stopped + pendingAbort）
    {
      const { w, release } = mkQAWorld();
      const engine = new LoopEngine(w.deps);
      expect(engine.abort()).toBe(false); // 无活跃循环：不受理（启动窗口，展示层提示改走 /genpi-stop）
      let runId = "";
      const startP = engine.start("feature", w.request, (id) => (runId = id)).then(() => "resolved");
      await vi.waitFor(() => expect(w.asked).toHaveLength(1));
      expect(w.asked[0]).toContain("Q1?");
      expect(w.asked[0]).toContain("Q2?"); // 批量：两问一次抛出（编号 ❓），不再逐问
      await engine.stop(runId); // 用户 /genpi-stop：run 置 stopped，drive 仍挂在 ask 上
      release();
      await startP;
      expect(w.asked).toHaveLength(1); // 一次作答一次检查：无第二次 ask
      const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
      expect(rec.status).toBe("stopped");
    }
    // 场景二：批量 ❓ 挂起时 escape（abort 置 pendingAbort，不 stop）——drive 收 aborted 后置 stopped
    {
      const { w, release } = mkQAWorld();
      const engine = new LoopEngine(w.deps);
      let runId = "";
      const startP = engine.start("feature", w.request, (id) => (runId = id)).then(() => "resolved");
      await vi.waitFor(() => expect(w.asked).toHaveLength(1));
      expect(engine.abort()).toBe(true); // Q&A 期 escape：有活跃循环，受理
      release();
      await startP;
      expect(w.asked).toHaveLength(1);
      const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
      expect(rec.status).toBe("stopped");
      expect(w.events.some((e) => e.type === "run_stopped")).toBe(true);
    }
  });

  it("㉟ 日常手感#2 依赖引导可中断：escape 杀引导置 stopped（needsSetup 落账），resume 重试引导；stop 期不重复发事件", async () => {
    // 场景一：引导挂起时 ESC（纯 abort）——杀命令、置 stopped、needsSetup=true；resume 重试引导成功进 GATE
    {
      const w = makeWorld((spec) => (spec.state === "DESIGN" ? { result: ok(["design.md"]) } : { result: ok() }));
      w.config.worktreeSetup = "npm ci";
      const setupCalls: number[] = [];
      let mode: "hang" | "ok" = "hang";
      w.deps.git = {
        ...w.deps.git,
        async setup(_dir, _cmd, signal) {
          setupCalls.push(setupCalls.length);
          if (mode === "ok") return { code: 0, out: "" };
          return await new Promise((resolve) => {
            if (signal?.aborted) return resolve({ code: 1, out: "aborted" });
            signal?.addEventListener("abort", () => resolve({ code: 1, out: "aborted" }));
          });
        },
      };
      const engine = new LoopEngine(w.deps);
      let runId = "";
      const p = engine.start("feature", w.request, (id) => (runId = id));
      await vi.waitFor(() => expect(setupCalls).toHaveLength(1)); // 引导挂起中
      expect(engine.abort()).toBe(true); // 引导期 ESC：受理（不再是「干等几分钟」）
      const rid = await p; // start 正常返回（不进 drive）
      expect(rid).toBe(runId);
      const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
      expect(rec.status).toBe("stopped");
      expect(rec.needsSetup).toBe(true); // resume 将重试引导
      const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
      expect(hist).toContain("setup_aborted");
      expect(w.events.some((e) => e.type === "run_stopped" && String((e as { reason?: string }).reason).includes("依赖引导被中断"))).toBe(true);
      // resume：引导重试成功 → needsSetup 消费 → 一路走到 GATE_DESIGN
      mode = "ok";
      await new LoopEngine(w.deps).resume(runId);
      expect(setupCalls).toHaveLength(2); // 引导重试过
      const rec2 = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
      expect(rec2.needsSetup).toBeUndefined();
      expect(rec2.status).toBe("gate");
    }
    // 场景二：引导挂起时 /genpi-stop——stop 发过 run_stopped，setup 分支不重复发
    {
      const w2 = makeWorld(() => ({ result: ok() }));
      w2.config.worktreeSetup = "npm ci";
      const calls: number[] = [];
      w2.deps.git = {
        ...w2.deps.git,
        async setup(_dir, _cmd, signal) {
          calls.push(calls.length);
          return await new Promise((resolve) => {
            if (signal?.aborted) return resolve({ code: 1, out: "aborted" });
            signal?.addEventListener("abort", () => resolve({ code: 1, out: "aborted" }));
          });
        },
      };
      const engine = new LoopEngine(w2.deps);
      let rid2 = "";
      const p2 = engine.start("feature", "stop 场景", (id) => (rid2 = id));
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await engine.stop(rid2);
      await p2;
      const rec = JSON.parse(readFileSync(join(w2.projectRoot, ".genpi", "runs", rid2, "run.json"), "utf8"));
      expect(rec.status).toBe("stopped");
      expect(rec.needsSetup).toBe(true);
      expect(w2.events.filter((e) => e.type === "run_stopped")).toHaveLength(1); // stop 的那条，无重复
    }
  });

  it("㊱ 日常手感#4 run_done 携带全程用量总账（跨状态聚合）", async () => {
    // research 单步：run_done.usage = 该步用量
    const w = makeWorld((spec) => ({ result: { ...ok(), usage: { input: spec.state === "RESEARCH" ? 1500 : 100, output: 200 } } }));
    await new LoopEngine(w.deps).start("research", "调研用量");
    const done = w.events.find((e) => e.type === "run_done") as { usage?: { input: number; output: number } };
    expect(done?.usage).toEqual({ input: 1500, output: 200 });
    // T0 短链跨状态：IMPLEMENT(300/40) + VERIFY(700/90) 累加 → GATE_MR 批准后 done
    const w2 = makeWorld((spec) => ({
      result: { ...ok(), usage: { input: spec.state === "IMPLEMENT" ? 300 : 700, output: spec.state === "IMPLEMENT" ? 40 : 90 } },
    }));
    const eng = new LoopEngine(w2.deps);
    const rid = await eng.start("feature", "微改动", undefined, { tier: "t0" });
    await eng.decide(rid, { kind: "approve" }); // 过 GATE_MR → ARCHIVE → DONE
    const done2 = w2.events.find((e) => e.type === "run_done") as { usage?: { input: number; output: number } };
    expect(done2?.usage).toEqual({ input: 1000, output: 130 });
  });
  it("㊳ 丢弃出口（交互v2 后续）：搁置 run 终态化——rejected+history+conversation 三件套；非 stopped 拒收；不 emit run_done（followUp 链不污染）", async () => {
    const w = makeWorld((spec, n) => {
      if (spec.state === "CLARIFY" && n === 1) return { questions: ["发布时区按什么算？"], result: ok() };
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request); // start 后停左 gate（契约 3 死等）
    w.events.length = 0; // 只观测 discard 相关事件

    await expect(engine.discard(runId, "gate 态不可丢")).rejects.toThrow("不可丢弃"); // gate：终态出口仍是 r，不走 discard

    await engine.stop(runId, "人工搁置");
    await engine.discard(runId, "人工丢弃（测试）");
    expect(JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")).status).toBe("rejected"); // 终态：resumable 提示链根除
    expect(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8")).toContain('"event":"discarded"');
    expect(readFileSync(join(w.projectRoot, ".genpi", "conversation.md"), "utf8")).toContain("[feature/rejected]"); // 滚动摘要行
    expect(w.events.filter((e) => e.type === "run_done")).toHaveLength(0); // 不 emit：不进 lastDone/followUp 承接链

    await expect(engine.discard(runId, "终态幂等守卫")).rejects.toThrow("不可丢弃"); // rejected：不可再丢
  });
  it("㊴ sessionIds 落账（审计索引）：StepResult.sessionId → run.sessionIds 去重追加，成败均收", async () => {
    const w = makeWorld((spec, n) => {
      if (spec.state === "CLARIFY" && n === 1) return { questions: ["发布时区按什么算？"], result: { ...ok(), sessionId: "sid-clarify-1" } };
      if (spec.state === "CLARIFY") return { result: { ...ok(), sessionId: "sid-clarify-2" } };
      if (spec.state === "DESIGN") return { result: { ...ok(["design.md"]), sessionId: "sid-design" } };
      return { result: { ...ok(), sessionId: "sid-shared" } }; // 多步同一 id → 去重
    });
    const runId = await new LoopEngine(w.deps).start("feature", w.request);
    await new LoopEngine(w.deps).decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认 → CRITIC 亦执行
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")) as { sessionIds: string[] };
    expect(rec.sessionIds).toEqual(["sid-clarify-1", "sid-clarify-2", "sid-design", "sid-shared"]); // 发生序，无重复（CRITIC 与后续态共用 sid-shared）
    const w2 = makeWorld(() => ({ result: { ...fail, sessionId: "sid-fail" } })); // 失败步也收：审计不依赖成败
    const rid2 = await new LoopEngine(w2.deps).start("research", "失败也索引"); // 单步失败→budget 耗尽 stopped
    const rec2 = JSON.parse(readFileSync(join(w2.projectRoot, ".genpi", "runs", rid2, "run.json"), "utf8")) as { sessionIds: string[]; status: string };
    expect(rec2.status).toBe("stopped");
    expect(rec2.sessionIds).toContain("sid-fail");
    // 单写者原则回归保护：Q&A 挂起期间 stop（run 转 stopped）后，本步 sessionId 仍落账且不把 stopped 覆盖回 active
    // （旧实现 #runStep 自行 read-modify-write，与 stop() 交错会把 stopped 写回 active）
    const w3 = makeWorld(() => ({ questions: ["问一句"], result: { ...ok(), sessionId: "sid-stopped-qa" } }));
    let release3!: (a: string) => void;
    const gate3 = new Promise<string>((r) => (release3 = r));
    w3.deps.ask = async (q) => {
      w3.asked.push(q); // 保留 makeWorld 的 asked 记录（vi.waitFor 等待点）
      return gate3;
    };
    const eng3 = new LoopEngine(w3.deps);
    let rid3 = "";
    const startP = eng3.start("research", "Q&A 中断索引", (id) => (rid3 = id)).then(() => "resolved");
    await vi.waitFor(() => expect(w3.asked).toEqual(["问一句"])); // 等 ask 挂起（写法对齐 ㉞ mkQAWorld，确定性）
    await eng3.stop(rid3); // 用户 /genpi-stop：run 置 stopped，drive 仍挂在 ask 上
    release3("（用户已废弃 run，请停止当前步骤）");
    await startP;
    const rec3 = JSON.parse(readFileSync(join(w3.projectRoot, ".genpi", "runs", rid3, "run.json"), "utf8")) as { sessionIds: string[]; status: string };
    expect(rec3.sessionIds).toContain("sid-stopped-qa"); // 中断步也落账
    expect(rec3.status).toBe("stopped"); // 且 stopped 未被 sessionIds 写入覆盖回 active
  });
  it("㊵ 同进程 stop→resume 后旧 drive 不复活（不变量钉子，自审七遍）：Q&A 挂起→stop→resume→旧 ask 返回——旧 drive 必须退出，不多跑一步。原设计靠 pendingAbort+recNow.status 双检查守住（依赖 resume 启动→旧 drive 退出的隐式顺序），代际令牌让退出不再依赖该时序；本测试钉住不变量本身", async () => {
    // 用 research 单步链：RESEARCH 第 1 轮问问题后挂起；若旧 drive 复活会跑第 2 轮 runner.run
    const calls: string[] = [];
    const w = makeWorld((spec) => {
      calls.push(`${spec.state}#${calls.length}`);
      return { questions: calls.length === 1 ? ["问一句"] : [], result: ok() }; // 只有第 1 轮问，后续轮直接 ok → 单步链正常完成
    });
    let release!: (a: string) => void;
    const gate = new Promise<string>((r) => (release = r));
    w.deps.ask = async (q) => {
      w.asked.push(q);
      return gate;
    };
    const engine = new LoopEngine(w.deps);
    let runId = "";
    const startP = engine.start("research", "旧 drive 复活", (id) => (runId = id)).then(() => "start-resolved");
    await vi.waitFor(() => expect(w.asked).toEqual(["问一句"])); // 旧 drive 挂在 ask
    await engine.stop(runId); // 用户 /genpi-stop：status=stopped，pendingAbort=true
    // 用户不答面是直接「继续」：resume 启动新 drive（resume 会把 status 置回 active）
    const resumeP = engine.resume(runId).then(() => "resume-resolved");
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2)); // 新 drive 已跑它的步骤
    const callsAfterResume = calls.length;
    release("答旧问题"); // 旧 drive 的 ask 返回——旧 drive 必须退出，不得再跑 runner
    await Promise.all([startP, resumeP]);
    expect(calls.length).toBe(callsAfterResume); // 旧 drive 复活会多一次 runner.run → 这里红
  });

  it("㊶ PLAN 产物机器校验（台账 1107 复盘）：tasks.md 存在却无 `- [ ]` 行（「## 任务 N」标题式）→ PLAN fail 携精确原因 + run_warning，重试指令注入原因；重试成功后不泄漏到后续状态", async () => {
    const w = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "PLAN") {
        // 第一次：真实台账形态（标题 + bullet 步骤 + 验收段，零 checkbox）；第二次：契约格式
        writeFileSync(
          join(runDir, "tasks.md"),
          n === 1 ? "# 落地·任务清单\n## 任务 1 · 核心\n- 修改 src/a.ts\n**验收**：`npm test`\n## 任务 2 · 守卫\n- 修改 src/b.ts\n" : "# 任务\n- [ ] T1 核心\n- [ ] T2 守卫\n",
        );
        return { result: ok(["tasks.md"]) };
      }
      if (spec.state === "IMPLEMENT") return { result: ok([]) };
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "x");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_DESIGN：PLAN fail→重试 ok→IMPLEMENT 逐任务→停 GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_MR" });
    const plans = w.runner.calls.filter((c) => c.state === "PLAN");
    expect(plans).toHaveLength(2);
    expect(plans[1].instruction).toContain("机器校验失败");
    expect(plans[1].instruction).toContain("`- [ ]`");
    expect(plans[1].instruction).toContain("每个任务一行");
    const warns = w.events.filter((e) => e.type === "run_warning").map((e) => (e as { note: string }).note);
    expect(warns.some((n) => n.startsWith("PLAN 产物校验失败"))).toBe(true);
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    const history = readFileSync(join(runDir, "phase-history.jsonl"), "utf8");
    expect(history).toContain('"event":"step_fail"');
    expect(history).toContain("`- [ ]`");
    const impl = w.runner.calls.filter((c) => c.state === "IMPLEMENT");
    expect(impl).toHaveLength(2);
    expect(impl[0].instruction).toContain("# 本任务\nT1 核心");
    expect(impl.every((c) => !c.instruction.includes("机器校验失败"))).toBe(true); // 缺陷修正后不泄漏
    expect(JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")).budget.PLAN).toBeUndefined(); // 成功即重置（契约 6）
  });

  it("㊷ IMPLEMENT 入口三态：resume/人工编辑路径下 tasks.md 无 checkbox 行→先跑一步只重写清单（不改代码）再逐任务——零工作 ok:true 放行不再可能", async () => {
    let phase: "valid" | "repair" = "valid";
    const w = makeWorld((spec) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "PLAN") {
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1\n- [ ] T2\n");
        return { result: ok(["tasks.md"]) };
      }
      if (spec.state === "IMPLEMENT") {
        if (phase === "valid") return { result: { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] } }; // 首任务即中断→stopped
        if (spec.instruction.includes("重写")) {
          writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1\n- [ ] T2\n");
          return { result: ok(["tasks.md"]) };
        }
        return { result: ok([]) };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "x");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_DESIGN
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    const rec0 = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(rec0.status).toBe("stopped");
    expect(rec0.currentState).toBe("IMPLEMENT");
    writeFileSync(join(runDir, "tasks.md"), "# 任务\n## 任务 1 · 核心\n- 修改 a.ts\n**验收**：`npm test`\n"); // 人工改成标题式
    phase = "repair";
    await engine.resume(runId);
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_MR" });
    const afterResume = w.runner.calls.filter((c) => c.state === "IMPLEMENT").slice(1);
    expect(afterResume).toHaveLength(3); // 1 重写 + 2 任务
    expect(afterResume[0].instruction).toContain("重写");
    expect(afterResume[0].instruction).not.toContain("# 本任务");
    expect(afterResume[1].instruction).toContain("# 本任务\nT1");
    expect(afterResume[2].instruction).toContain("# 本任务\nT2");
    expect(w.events.some((e) => e.type === "run_warning" && (e as { note: string }).note.startsWith("IMPLEMENT 入口校验"))).toBe(true);
  });

  it("㊸ IMPLEMENT 入口重写无效→fail 扣 budget，修复尝试有界（= budget），不无限修", async () => {
    const w = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "PLAN") {
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1\n");
        return { result: ok(["tasks.md"]) };
      }
      if (spec.state === "IMPLEMENT") {
        if (n === 1) return { result: { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] } };
        writeFileSync(join(runDir, "tasks.md"), "## 任务 1\n- 还是标题式\n"); // 重写步跑了但没按格式
        return { result: ok(["tasks.md"]) };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "x");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // 过 GATE_DESIGN
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    writeFileSync(join(runDir, "tasks.md"), "## 任务 1\n- 标题式\n");
    await engine.resume(runId);
    const rec = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(rec.status).toBe("stopped");
    expect(rec.currentState).toBe("IMPLEMENT"); // 从未推进
    expect(w.runner.calls.filter((c) => c.state === "IMPLEMENT")).toHaveLength(4); // 1 中断 + 3 次修复尝试（= budget）
    const history = readFileSync(join(runDir, "phase-history.jsonl"), "utf8");
    expect(history.match(/重写后仍无/g)?.length).toBe(3);
    const stopped = w.events.find((e) => e.type === "run_stopped" && (e as { reason: string }).reason.includes("fail budget"));
    expect(stopped).toBeTruthy();
  });

  it("㊹ 产物节校验（契约 27）：design.md 写成一坨长文（无节标题）→ DESIGN fail 携精确原因 + run_warning，重试指令注入；补齐节后放行且不泄漏到后续状态", async () => {
    const w = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "DESIGN") {
        writeFileSync(
          join(runDir, "design.md"),
          n === 1 ? "# 加定时发布\n本次要把定时发布做出来，动机是运营需要，技术上是 cron 加队列，行为上要可靠。\n" : "# 加定时发布\n## 动机与范围\n运营需要\n## 技术方案\ncron + 队列\n## 行为契约\nMUST 幂等\n",
        );
        return { result: ok(["design.md"]) };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "x");
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN 后继续到 GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_MR" });
    const designs = w.runner.calls.filter((c) => c.state === "DESIGN");
    expect(designs).toHaveLength(2);
    const warns = w.events.filter((e) => e.type === "run_warning").map((e) => (e as { note: string }).note);
    expect(warns.some((n) => n.startsWith("DESIGN 产物校验失败") && n.includes("动机与范围") && n.includes("行为契约"))).toBe(true);
    expect(designs[1].instruction).toContain("机器校验失败");
    expect(designs[1].instruction).toContain("design.md 缺少必需节");
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    expect(readFileSync(join(runDir, "phase-history.jsonl"), "utf8")).toContain("design.md 缺少必需节"); // 失败原因落史
    expect(w.runner.calls.filter((c) => c.state === "PLAN").every((c) => !c.instruction.includes("机器校验失败"))).toBe(true); // 修正后不泄漏
    expect(JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")).budget.DESIGN).toBeUndefined(); // 成功即重置（契约 6）
  });

  it("㊺ 产物节校验（契约 27）：conclusion.md / prd.md 同机制；T2 design.md 附加「回滚」节；粗体行不冒充节标题；文件不存在不判", async () => {
    // research：首轮缺「依据/引用」→ fail；次轮补齐 → done
    const wr = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "RESEARCH") {
        writeFileSync(join(runDir, "conclusion.md"), n === 1 ? "# 调研\n## 结论\n是 A\n" : "# 调研\n## 结论\n是 A\n## 依据\n源码\n## 引用清单\n- url\n");
        return { result: ok(["conclusion.md"]) };
      }
      return { result: ok() };
    });
    await new LoopEngine(wr.deps).start("research", "调研");
    expect(wr.events.at(-1)).toMatchObject({ type: "run_done" });
    expect(wr.runner.calls.filter((c) => c.state === "RESEARCH")).toHaveLength(2);
    expect(wr.runner.calls.filter((c) => c.state === "RESEARCH")[1].instruction).toContain("conclusion.md 缺少必需节：依据、引用");
    // prd：五节缺二 → GATE_PRD 永不打开，直到补齐
    const wp = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "PRD") {
        writeFileSync(join(runDir, "prd.md"), n === 1 ? "# PRD\n## 背景与目标\n\n## 用户故事\n\n**验收标准**：做得好点\n" : "# PRD\n## 背景与目标\n\n## 用户故事\n\n## 验收标准\nGIVEN\n## 非目标\n\n## 优先级与分期\n");
        return { result: ok(["prd.md"]) };
      }
      return { result: ok() };
    });
    const engp = new LoopEngine(wp.deps);
    await engp.start("prd", "写 PRD");
    expect(wp.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_PRD" });
    expect(wp.runner.calls.filter((c) => c.state === "PRD")[1].instruction).toContain("prd.md 缺少必需节：验收标准、非目标、优先级与分期");
    // T2 design：三节齐但无回滚 → fail；粗体「**回滚预案**」不算节
    const wt = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "DESIGN") {
        writeFileSync(join(runDir, "design.md"), n === 1 ? "# 设计\n## 动机与范围\n\n## 技术方案\n\n## 行为契约\n\n**回滚预案**：出事再说\n" : "# 设计\n## 动机与范围\n\n## 技术方案\n\n## 行为契约\n\n## 回滚预案\n停用开关\n");
        return { result: ok(["design.md"]) };
      }
      return { result: ok() };
    });
    const engt = new LoopEngine(wt.deps);
    const runT = await engt.start("feature", "改认证", undefined, { tier: "t2" });
    await engt.decide(runT, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engt.decide(runT, { kind: "approve" }); // 过 GATE_DESIGN
    expect(wt.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_MR" });
    expect(wt.runner.calls.filter((c) => c.state === "DESIGN")).toHaveLength(2);
    expect(wt.runner.calls.filter((c) => c.state === "DESIGN")[1].instruction).toContain("回滚预案");
    // 文件不存在：不判（产物非空校验归 step-runner）——纯函数直证
    expect(missingSections("conclusion.md", "# x\n**结论**：A")).toEqual(["结论", "依据", "引用清单"]);
  });

  it("㊻ ops 路径（契约 30）：不建 worktree/分支/PR、零门禁；INIT→CLARIFY→EXECUTE→DONE；工作目录=主仓；指令含「核对」与 ❓ 确认；豁免直入 EXECUTE 落史；承接轮注入前轮操作对象提示", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    let ensureCount = 0;
    const re = w.deps.git.ensureWorktree.bind(w.deps.git);
    w.deps.git = { ...w.deps.git, ensureWorktree: async (root, id, p, d) => (ensureCount++, re(root, id, p, d)) };
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("ops", "清理已合并分支", undefined, { tier: "t1" });
    expect(ensureCount).toBe(0);
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    expect(entered).toEqual(["INIT", "CLARIFY", "EXECUTE", "DONE"]);
    expect(w.events.some((e) => e.type === "gate_opened")).toBe(false);
    const exec = w.runner.calls.find((c) => c.state === "EXECUTE");
    expect(exec?.workingDir).toBe(w.projectRoot); // 主仓直接执行
    expect(exec?.instruction).toContain("核对");
    expect(exec?.instruction).toContain("❓");
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8"));
    expect(rec.status).toBe("done");
    expect(rec.worktree).toBeUndefined();
    expect(w.runner.calls.map((c) => c.state)).toEqual(["CLARIFY", "EXECUTE"]);
    expect(w.runner.calls.every((c) => c.workingDir === w.projectRoot)).toBe(true); // 全程主仓（CLARIFY 亦不建 worktree）
    // 豁免（契约 21 同一套判定）直入 EXECUTE、理由落史；承接轮（契约 24）注入前轮操作对象提示
    const second = await new LoopEngine(w.deps).start("ops", "合并这个 PR", undefined, { tier: "t1", waiveClarify: true, waiveReason: "对象已逐项指明", parentRunId: runId });
    const calls2 = w.runner.calls.filter((c) => c.instruction.includes("# 需求：合并这个 PR"));
    expect(calls2.map((c) => c.state)).toEqual(["EXECUTE"]); // 豁免：首步即 EXECUTE
    expect(calls2[0]?.instruction).toContain("# 状态任务：执行运维操作");
    expect(calls2[0]?.instruction).toContain("前轮 run.json 的 worktree 即操作对象"); // 承接轮：前轮 worktree 即操作对象
    const hist2 = readFileSync(join(w.projectRoot, ".genpi", "runs", second, "phase-history.jsonl"), "utf8");
    expect(hist2).toContain("clarify_waived");
    expect(hist2).toContain("对象已逐项指明");
    expect(JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", second, "run.json"), "utf8")).status).toBe("done");
  });

  it("㊼ 批准即合并（契约 31）：GATE_MR 批准 → pushAndMr 返 mr → mergeAndClean 恰调一次（worktree / prUrl）+ 落史 merged + run_notice 含 PR URL；返 manual → 不调；合并失败 → merge_failed + run_warning 给 PR URL，run 仍 done", async () => {
    const mk = (mode: "mr" | "manual", mergeOk: boolean) => {
      const w = makeWorld(() => ({ result: ok() }));
      w.deps.git = {
        ...w.deps.git,
        pushAndMr: async () => ({ mode, url: mode === "mr" ? "https://github.com/a/b/pull/7" : "https://github.com/a/b/compare/x" }),
        mergeAndClean: async (projectRoot, worktreeDir, o) => {
          w.mergeCalls.push({ projectRoot, worktreeDir, prUrl: o.prUrl });
          return mergeOk ? { ok: true, note: "PR 已合并（rebase）；worktree 已删", prUrl: o.prUrl } : { ok: false, note: "合并失败(exit 1)：protected branch", prUrl: o.prUrl };
        },
      };
      return w;
    };
    const runDirOf = (w: ReturnType<typeof makeWorld>, id: string) => join(w.projectRoot, ".genpi", "runs", id);
    // 成功：恰调一次（参数 = run 落账的 worktree / PR URL）→ merged 落史 → run_notice 含 PR URL → done
    const a = mk("mr", true);
    const e1 = new LoopEngine(a.deps);
    const r1 = await e1.start("feature", "加功能");
    await e1.decide(r1, { kind: "approve" }); // 契约 41：GATE_REQ
    await e1.decide(r1, { kind: "approve" }); // GATE_DESIGN
    await e1.decide(r1, { kind: "approve" }); // GATE_MR
    const rec1 = JSON.parse(readFileSync(join(runDirOf(a, r1), "run.json"), "utf8"));
    expect(rec1.status).toBe("done");
    expect(a.mergeCalls).toEqual([{ projectRoot: a.projectRoot, worktreeDir: rec1.worktree, prUrl: "https://github.com/a/b/pull/7" }]);
    const hist1 = readFileSync(join(runDirOf(a, r1), "phase-history.jsonl"), "utf8");
    expect(hist1).toContain('"event":"push_mr"');
    expect(hist1).toContain('"event":"merged"');
    expect(a.events.find((e) => e.type === "run_notice" && (e as { note: string }).note.includes("pull/7"))).toMatchObject({ note: expect.stringContaining("https://github.com/a/b/pull/7") }); // facts 引导提示是另一条 run_notice
    expect(a.events.some((e) => e.type === "run_warning")).toBe(false);
    expect(a.events.at(-1)).toMatchObject({ type: "run_done" });
    // manual（无 gh / 非 GitHub 远端 / mrTarget=none）：不调 mergeAndClean，无 notice——现状不变
    const b = mk("manual", true);
    const e2 = new LoopEngine(b.deps);
    const r2 = await e2.start("feature", "加功能");
    await e2.decide(r2, { kind: "approve" }); // 契约 41：GATE_REQ
    await e2.decide(r2, { kind: "approve" }); // GATE_DESIGN
    await e2.decide(r2, { kind: "approve" }); // GATE_MR
    expect(b.mergeCalls).toHaveLength(0);
    expect(b.events.some((e) => (e.type === "run_notice" || e.type === "run_warning") && !(e as { note: string }).note.includes("facts.md"))).toBe(false); // facts 宪法引导（契约 45）不算契约 31 通知
    expect(readFileSync(join(runDirOf(b, r2), "phase-history.jsonl"), "utf8")).toContain('"event":"push_manual"');
    // 合并失败：不判 run 失败——merge_failed 落史 + run_warning 给 PR URL；run 仍 done
    const c = mk("mr", false);
    const e3 = new LoopEngine(c.deps);
    const r3 = await e3.start("feature", "加功能");
    await e3.decide(r3, { kind: "approve" }); // 契约 41：GATE_REQ
    await e3.decide(r3, { kind: "approve" }); // GATE_DESIGN
    await e3.decide(r3, { kind: "approve" }); // GATE_MR
    expect(JSON.parse(readFileSync(join(runDirOf(c, r3), "run.json"), "utf8")).status).toBe("done");
    expect(readFileSync(join(runDirOf(c, r3), "phase-history.jsonl"), "utf8")).toContain('"event":"merge_failed"');
    expect(c.events.find((e) => e.type === "run_warning")).toMatchObject({ note: expect.stringContaining("https://github.com/a/b/pull/7") });
    expect(c.events.some((e) => e.type === "run_notice" && !(e as { note: string }).note.includes("facts.md"))).toBe(false);
    expect(c.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("㊽ 契约 23 补强：tasks.md 全勾选后 VERIFY 失败→DEBUG→IMPLEMENT 真跑修复步携诊断并消费诊断文件（此前入口短路零 step→REVIEW/VERIFY 指令逐字重跑直至 budget 耗尽）；修复步失败则保留诊断供重试", async () => {
    const runDirOf = (spec: StepSpec) => /# 运行目录: (.+)/.exec(spec.instruction)?.[1] ?? "";
    const tasks = (spec: StepSpec) => writeFileSync(join(runDirOf(spec), "tasks.md"), "# 任务\n\n- [ ] T1 唯一任务——文件：a.ts；验收命令：`npm test`\n"); // 真实 PLAN 产物（㉒ 的假世界不写 tasks.md，走「无清单则单步」分支，全勾选场景未覆盖）
    // 修复步成功：任务步 + 修复步两步；修复步指令携诊断；引擎消费诊断（不依赖模型删文件）；再审再验后 done
    const w = makeWorld((spec, n) => {
      if (spec.state === "PLAN") return tasks(spec), { result: ok() };
      if (spec.state === "VERIFY") return { result: n === 1 ? fail : ok() };
      if (spec.state === "DEBUG") {
        writeFileSync(join(runDirOf(spec), "diagnosis-latest.md"), "根因：验收命令编码提交数预测");
        return { result: ok() };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    const impl = w.runner.calls.filter((s) => s.state === "IMPLEMENT");
    expect(impl).toHaveLength(2); // 此前：全勾选短路，第二步不存在
    expect(impl[1].instruction).toContain("diagnosis-latest.md"); // 修复步携带诊断注入
    expect(existsSync(join(w.projectRoot, ".genpi", "runs", runId, "diagnosis-latest.md"))).toBe(false); // 修复成功即消费
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    const vIdx = entered.indexOf("VERIFY");
    expect(entered.slice(vIdx, vIdx + 4)).toEqual(["VERIFY", "DEBUG", "IMPLEMENT", "REVIEW"]);
    expect(JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")).status).toBe("done");
    // 修复步失败：诊断保留供重试（IMPLEMENT budget 扣减后重入，再携诊断）
    const w2 = makeWorld((spec, n) => {
      if (spec.state === "PLAN") return tasks(spec), { result: ok() };
      if (spec.state === "VERIFY") return { result: n === 1 ? fail : ok() };
      if (spec.state === "DEBUG") {
        writeFileSync(join(runDirOf(spec), "diagnosis-latest.md"), "根因：X");
        return { result: ok() };
      }
      if (spec.state === "IMPLEMENT" && n === 2) return { result: fail };
      return { result: ok() };
    });
    const e2 = new LoopEngine(w2.deps);
    const r2 = await e2.start("feature", w2.request);
    await e2.decide(r2, { kind: "approve" });
    await e2.decide(r2, { kind: "approve" });
    expect(w2.runner.calls.filter((s) => s.state === "IMPLEMENT").map((s) => s.instruction.includes("diagnosis-latest.md"))).toEqual([false, true, true]); // 败后重入仍携诊断
    expect(existsSync(join(w2.projectRoot, ".genpi", "runs", r2, "diagnosis-latest.md"))).toBe(false); // 重试成功后消费
  });
});

describe("门禁策略（契约 32）", () => {
  const designHandler = (spec: StepSpec) => {
    if (spec.state === "DESIGN") return { result: ok(["design.md"]) };
    if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "ok" }]) };
    return { result: ok() };
  };

  it("㊲ gates.design=never：DESIGN 后不摆人工门禁直接 PLAN（gate_auto 落史），GATE_MR 仍人工", async () => {
    const w = makeWorld(designHandler, "加定时发布", { config: { gates: { design: "never" } } });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    expect(w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_MR"]); // 设计门自动，仅剩 MR 一道人工门
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    expect(entered.indexOf("PLAN")).toBeGreaterThan(entered.indexOf("DESIGN")); // DESIGN → PLAN 直通
    const history = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(history).toContain('"event":"gate_auto"');
    expect(history).toContain("gates.design=never"); // 理由落史（审计可查）
    await engine.decide(runId, { kind: "approve" });
    expect(JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")).status).toBe("done");
  });

  it("㊳ gates.design=t2only：t1 跳过设计门，t2 仍人工审（高风险不降档）", async () => {
    const w1 = makeWorld(designHandler, "加密存储", { config: { gates: { design: "t2only" } } });
    const e1 = new LoopEngine(w1.deps);
    const r1 = await e1.start("feature", w1.request, undefined, { tier: "t1" });
    await e1.decide(r1, { kind: "approve" }); // GATE_REQ（契约 41：需求确认）
    await e1.decide(r1, { kind: "approve" }); // GATE_MR
    expect(w1.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_MR"]); // 契约 41：需求确认门照常
    const w2 = makeWorld(designHandler, "加密存储", { config: { gates: { design: "t2only" } } });
    const e2 = new LoopEngine(w2.deps);
    const r2 = await e2.start("feature", w2.request, undefined, { tier: "t2" });
    await e2.decide(r2, { kind: "approve" }); // GATE_REQ（契约 41：需求确认）
    expect(w2.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_DESIGN"]); // T2：设计门人工审
    await e2.decide(r2, { kind: "approve" });
    expect(w2.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_DESIGN", "GATE_MR"]);
    await e2.decide(r2, { kind: "approve" }); // GATE_MR
    expect(JSON.parse(readFileSync(join(w2.projectRoot, ".genpi", "runs", r2, "run.json"), "utf8")).status).toBe("done");
  });

  it("㊴ gates.mr=never：GATE_MR 自动批准=完整批准路径（推送+建 PR+批准即合并），零人工门", async () => {
    const w = makeWorld(designHandler, "修空指针", { config: { gates: { mr: "never" } }, mrMode: "mr" });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("bugfix", w.request);
    expect(w.events.filter((e) => e.type === "gate_opened")).toHaveLength(0); // 全程零人工门禁
    expect(JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")).status).toBe("done");
    expect(w.pushCalls).toHaveLength(1); // 自动批准≠跳过交付：推送/建 PR 真被调
    expect(w.mergeCalls).toHaveLength(1); // 契约 31 批准即合并照常
    const history = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(history).toContain('"event":"gate_auto"');
    expect(history).toContain('"event":"merged"');
    expect(history).toContain("gates.mr=never");
  });

  it("㊵ gates.prd=never：prd 产物完成后自动批准到 DONE", async () => {
    const w = makeWorld(() => ({ result: ok(["prd.md"]) }), "写登录需求文档", { config: { gates: { prd: "never" } } });
    const engine = new LoopEngine(w.deps);
    await engine.start("prd", w.request);
    expect(w.events.filter((e) => e.type === "gate_opened")).toHaveLength(0);
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("㊶ 搁置在人工门禁的 run，策略改为 never 后 resume 不重开门禁（自动批准接续）", async () => {
    const w = makeWorld(designHandler);
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    expect(w.events.at(-1)?.type).toBe("gate_opened"); // 停在 GATE_REQ 死等（契约 41：第一道门 = 需求确认）
    w.config.gates = { design: "never" }; // 用户中途改策略（deps.config 同一对象）
    await engine.resume(runId);
    let opened = w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate);
    expect(opened).toEqual(["GATE_REQ", "GATE_REQ"]); // 需求门重开（设计门已改 never 不重开）
    await engine.decide(runId, { kind: "approve" }); // 确认需求 → 设计门自动 → GATE_MR 人工收尾
    opened = w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate);
    expect(opened).toEqual(["GATE_REQ", "GATE_REQ", "GATE_MR"]);
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    expect(entered).toContain("PLAN"); // 自动批准接续推进
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    expect(JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")).status).toBe("done");
  });
});

describe("交互 P1（GATE_MR 后果分级 + 批量问答）", () => {
  const designHandler = (spec: StepSpec) => {
    if (spec.state === "DESIGN") return { result: ok(["design.md"]) };
    if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "ok" }]) };
    return { result: ok() };
  };

  it("㊾ GATE_MR 门禁后果默认可见：gate_opened 携 consequence（批准=合并链）", async () => {
    const w = makeWorld(designHandler);
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    await engine.decide(runId, { kind: "approve" }); // 过设计门
    const mr = w.events.find((e) => e.type === "gate_opened" && (e as { gate: string }).gate === "GATE_MR") as { consequence?: string };
    expect(mr.consequence).toContain("自动 rebase 合并");
    expect(mr.consequence).toContain("清理 worktree/分支");
    await engine.decide(runId, { kind: "approve" });
  });

  it("㋠ 后果分级（gateMrConsequence 纯函数）：T2 加安全轴；diff 汇总超阈值加规模标注；小变更只给基线", () => {
    const big = " a.ts | 2 +\n b.ts | 3 +\n 12 files changed, 800 insertions(+), 50 deletions(-)";
    expect(gateMrConsequence(undefined, big)).toContain("变更较大（12 文件 / ±850 行）");
    expect(gateMrConsequence("t2", undefined)).toContain("安全轴");
    const small = gateMrConsequence(undefined, " a.ts | 2 +\n 1 file changed, 2 insertions(+)");
    expect(small).not.toContain("变更较大");
    expect(small).toContain("批准 = 推送分支");
    expect(gateMrConsequence(undefined, null)).not.toContain("变更较大"); // mrPreview 失败：只给基线
  });

  it("㋡ 批量问答：多问合并为编号 ❓ 一次作答，答案按序分发进 qa 上下文", async () => {
    const w = makeWorld((spec, n) => {
      if (spec.state === "CLARIFY" && n === 1) return { questions: ["Q1?", "Q2?"], result: ok() };
      return { result: ok() };
    });
    w.deps.ask = async (q: string) => {
      w.asked.push(q); // 沿用 makeWorld 的 asked 记录（替换闭包须自行记录）
      return "答一\n\n答二"; // 空行分段：两问各得一份
    };
    const engine = new LoopEngine(w.deps);
    await engine.start("feature", w.request);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]).toContain("❓1. Q1?");
    expect(w.asked[0]).toContain("❓2. Q2?");
    expect(w.asked[0]).toContain("多问可一次作答");
    const clarify2 = w.runner.calls.filter((c) => c.state === "CLARIFY")[1];
    expect(clarify2.instruction).toContain("Q:Q1?\nA:答一");
    expect(clarify2.instruction).toContain("Q:Q2?\nA:答二"); // 不再把「答一\n答二」整段喂给第一问
  });

  it("㋢ splitBatchAnswer 切分规则（纯函数）：段→行→整段兜底", () => {
    expect(splitBatchAnswer("甲\n\n乙\n\n丙", 2)).toEqual(["甲", "乙\n\n丙"]); // 段超额并入末份
    expect(splitBatchAnswer("甲\n乙", 2)).toEqual(["甲", "乙"]); // 行切分
    expect(splitBatchAnswer("就一段", 3)).toEqual(["就一段", "就一段", "就一段"]); // 凑不齐：整段给每问（宁重复不丢信息）
    expect(splitBatchAnswer("单问", 1)).toEqual(["单问"]);
  });
});

describe("防死循环加固（2026-12-27 审查）", () => {
  it("⑪ 门禁打回软上限：同一门禁 request_changes 超 gateChangeBudget 转 stopped（防无限打回循环烧 token）", async () => {
    const w = makeWorld(() => ({ result: ok() }), "加定时发布", { config: { gateChangeBudget: 1 } });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    // 第 1 次打回（≤上限 1）：正常重跑回 DESIGN，轮次落账
    await engine.decide(runId, { kind: "request_changes", note: "r1" });
    expect(w.events.filter((e) => e.type === "gate_opened")).toHaveLength(2);
    const opened = w.events.filter((e) => e.type === "gate_opened")[1] as { rounds?: number; roundsCap?: number };
    expect(opened.rounds).toBe(1); // 轮次随门禁块事件可见
    expect(opened.roundsCap).toBe(1);
    // 第 2 次打回（>上限）：不再重跑，转 stopped（软上限：--resume 可重开门禁）
    await engine.decide(runId, { kind: "request_changes", note: "r2" });
    expect(w.events.at(-1)).toMatchObject({ type: "run_stopped" });
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(run.status).toBe("stopped");
    expect(run.gateRounds.GATE_REQ).toBe(2); // 契约 41：第一道门 = 需求确认，打回轮次记在它上面
    const history = readFileSync(join(runDir, "phase-history.jsonl"), "utf8");
    expect(history).toContain("gate_change_cap");
    // resume 重开门禁：approve/reject/s 不受限——人的控制权保留，可走完
    await engine.resume(runId);
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_REQ" });
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("⑫b gate 态 stop：gateSinceTs 一并清零（终态 run 不留死数据）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request); // 停在 GATE_DESIGN
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    let run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(typeof run.gateSinceTs).toBe("string"); // 停车时刻已记
    await engine.stop(runId, "自审用例");
    run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(run.status).toBe("stopped");
    expect(run.gateSinceTs).toBeUndefined();
  });

  it("⑫ 状态漂出链：拒绝回卷整链重跑，转 stopped 落 chain_miss（防 indexOf=-1 静默重跑）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request); // 停在 GATE_DESIGN
    // 模拟台账与链不一致（tier 改动 / 版本升级改链 / 手工编辑）：DESIGN 不在 t0 短链上
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    const rec = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    rec.tier = "t0";
    rec.currentState = "DESIGN";
    rec.status = "active";
    writeFileSync(join(runDir, "run.json"), JSON.stringify(rec, null, 2));
    await engine.resume(runId);
    expect(w.events.at(-1)).toMatchObject({ type: "run_stopped" });
    const history = readFileSync(join(runDir, "phase-history.jsonl"), "utf8");
    expect(history).toContain("chain_miss");
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(run.status).toBe("stopped");
    // 已完成的推进不被伪造：IMPLEMENT 从未被驱动（无链外重跑）
    expect(w.runner.calls.some((c) => c.state === "IMPLEMENT")).toBe(false);
  });

  it("⑬ 依赖引导失败计入 setupFailures，成功即清零（resume ≥3 强提醒的计数基础）", async () => {
    const w = makeWorld((spec) => (spec.state === "VERIFY" ? { result: fail } : { result: ok() }), "加定时发布", { config: { budget: 1, worktreeSetup: "npm ci" } });
    const engine = new LoopEngine(w.deps);
    // 引导恒失败：start 记 1 次（告警不阻塞），走到 GATE_DESIGN
    w.deps.git.setup = async () => ({ code: 1, out: "E404" });
    const runId = await engine.start("feature", w.request);
    const runDir = join(w.projectRoot, ".genpi", "runs", runId);
    let run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(run.setupFailures).toBe(1);
    expect(run.needsSetup).toBe(true);
    // 需求确认（契约 41）→ 过设计门 → VERIFY 失败 budget(1) 耗尽 → 停在非门禁态（resume 才会重试引导）
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    expect(w.events.some((e) => e.type === "run_stopped")).toBe(true);
    // 连续 resume：每次重试引导失败计数 +1（VERIFY 仍败，budget 0 停 run）
    await engine.resume(runId);
    await engine.resume(runId);
    run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(run.setupFailures).toBe(3);
    // ≥3 后 resume 上屏强提醒
    w.events.length = 0;
    await engine.resume(runId);
    expect(w.events.some((e) => e.type === "run_warning" && (e as { note: string }).note.includes("连续失败"))).toBe(true);
    // 引导成功：计数清零（软处理——仍按指示重试，不夺走续跑出路）
    w.deps.git.setup = async () => ({ code: 0, out: "" });
    w.events.length = 0;
    await engine.resume(runId);
    run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    expect(run.setupFailures).toBeUndefined();
  });
});

describe("CRITIC 设计评审（契约 35，节点制衡）", () => {
  const CRITIC_PASS = "# 评审\n## 覆盖矩阵\n| 要点 | 对应 |\n## 阻断项\n无\n";
  const CRITIC_BLOCKED = "# 评审\n## 覆盖矩阵\n| 要点 | 对应 |\n## 阻断项\n- [ ] 补时区设计\n- [x] 已修的项\n";
  const writeCritic = (spec: StepSpec, md: string) => writeFileSync(join(spec.artifactRoots?.[0] ?? "", "critic.md"), md);

  it("㊻ CRITIC 上链（t1）：reviewer 角色 + 评审指令；节点角色化 P1 各态各角色；无 critic.md 时降级人工门禁", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "3 passed" }]) };
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认 → DESIGN→CRITIC→停 GATE_DESIGN
    const roles = Object.fromEntries(w.runner.calls.map((c) => [c.state, c.role]));
    expect(roles).toMatchObject({ CLARIFY: "clarifier", DESIGN: "designer", CRITIC: "reviewer" }); // P1 节点角色化
    const critic = w.runner.calls.find((c) => c.state === "CRITIC")!;
    expect(critic.instruction).toContain("覆盖矩阵");
    expect(w.deps.resources.byState("CRITIC")).toEqual(["方法论:CRITIC"]); // 资源已接线
    // 缺省策略（design=always）下评审不自动放行：GATE_DESIGN 仍人审
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_DESIGN" });
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain('"event":"critic_done"'); // 无裁决也落史（critic.md 缺失）
    expect(hist).toContain("critic.md 缺失或无阻断项节");
    await engine.decide(runId, { kind: "approve" });
    const roles2 = Object.fromEntries(w.runner.calls.map((c) => [c.state, c.role]));
    expect(roles2).toMatchObject({ PLAN: "planner", IMPLEMENT: "implementer", REVIEW: "reviewer", VERIFY: "verifier" });
    await engine.decide(runId, { kind: "approve" });
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("㊼ design=critic：通过即自动批准——唯一人工门是 GATE_MR；gate_auto 落史", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "CRITIC") {
        writeCritic(spec, CRITIC_PASS);
        return { result: ok(["critic.md"]) };
      }
      if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "3 passed" }]) };
      return { result: ok() };
    }, "加定时发布", { config: { gates: { design: "critic" } } });
    const runId = await new LoopEngine(w.deps).start("feature", w.request);
    await new LoopEngine(w.deps).decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_MR" }); // 直达 MR 门
    expect(w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_MR"]); // GATE_DESIGN 未开门（评审代审）
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain('"event":"gate_auto"');
    expect(hist).toContain("gates.design=critic 且 critic 通过");
    await engineDecide(w, runId);
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("㊽ critic 阻断：引擎打回 DESIGN 携阻断清单（有界），第二轮通过后放行；超上限转 stopped", async () => {
    // a) 打回一轮后通过
    const w = makeWorld((spec, n) => {
      if (spec.state === "CRITIC") {
        writeCritic(spec, n === 1 ? CRITIC_BLOCKED : CRITIC_PASS);
        return { result: ok(["critic.md"]) };
      }
      if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "3 passed" }]) };
      return { result: ok() };
    }, "加定时发布", { config: { gates: { design: "critic" } } });
    const runId = await new LoopEngine(w.deps).start("feature", w.request);
    await new LoopEngine(w.deps).decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    const designCalls = w.runner.calls.filter((c) => c.state === "DESIGN");
    expect(designCalls).toHaveLength(2); // 打回真重跑
    expect(designCalls[1].instruction).toContain("设计评审阻断项");
    expect(designCalls[1].instruction).toContain("补时区设计"); // 阻断项原文注入（已勾选 [x] 项不回注）
    expect(designCalls[1].instruction).not.toContain("已修的项");
    const warn = w.events.find((e) => e.type === "run_warning" && (e as { note: string }).note.includes("设计评审未通过")) as { note: string } | undefined;
    expect(warn?.note).toContain("补时区设计"); // 反沉默：告警即带阻断项内容，不必翻 critic.md
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain('"event":"critic_blocked"');
    expect(hist).toContain('"event":"gate_auto"'); // 第二轮通过后自动放行
    expect(w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_MR"]); // GATE_DESIGN 未开门

    // b) 每轮都阻断 + gateChangeBudget=1：第二次阻断超上限 → stopped 可续
    const w2 = makeWorld((spec) => {
      if (spec.state === "CRITIC") {
        writeCritic(spec, CRITIC_BLOCKED);
        return { result: ok(["critic.md"]) };
      }
      return { result: ok() };
    }, "加定时发布", { config: { gates: { design: "critic" }, gateChangeBudget: 1 } });
    const rid2 = await new LoopEngine(w2.deps).start("feature", w2.request);
    await new LoopEngine(w2.deps).decide(rid2, { kind: "approve" }); // GATE_REQ（契约 41：需求确认）
    const rec2 = JSON.parse(readFileSync(join(w2.projectRoot, ".genpi", "runs", rid2, "run.json"), "utf8")) as { status: string };
    expect(rec2.status).toBe("stopped");
    expect(w2.events.some((e) => e.type === "run_stopped" && (e as { reason: string }).reason.includes("设计评审打回已达上限"))).toBe(true);
    const hist2 = readFileSync(join(w2.projectRoot, ".genpi", "runs", rid2, "phase-history.jsonl"), "utf8");
    expect(hist2).toContain('"event":"gate_change_cap"');
  });

  it("㊾ design=critic + T2：评审通过仍人审（风险分级只升不降）；人审时知道 critic 结论", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "CRITIC") {
        writeCritic(spec, CRITIC_PASS);
        return { result: ok(["critic.md"]) };
      }
      return { result: ok() };
    }, "加定时发布", { config: { gates: { design: "critic" } } });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request, undefined, { tier: "t2" });
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_DESIGN" }); // 人审
    expect((w.events.at(-1) as { artifactPath: string }).artifactPath).toContain("critic 已通过"); // 契约 35：门禁块（TUI/ACP）可见评审结论
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")) as { criticVerdict?: string };
    expect(rec.criticVerdict).toBe("pass"); // 裁决落账（resume 恢复后策略判定仍可得）
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("critic 已通过"); // 门禁块上下文含评审结论
    await engine.decide(runId, { kind: "approve" }); // 人批准 → 后续无 GATE_DESIGN 二次门
    expect(w.events.filter((e) => e.type === "gate_opened").map((e) => (e as { gate: string }).gate)).toEqual(["GATE_REQ", "GATE_DESIGN", "GATE_MR"]);
    // 决议后裁决清账：打回场景由新一轮 CRITIC 重出
    const rec2 = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")) as { criticVerdict?: string };
    expect(rec2.criticVerdict).toBeUndefined();
  });
});

/** ㊼ 等场景的收尾：批准 GATE_MR 走完 run（engine 已停_drive，decide 内部重新 drive）。 */
function engineDecide(w: ReturnType<typeof makeWorld>, runId: string) {
  return new LoopEngine(w.deps).decide(runId, { kind: "approve" });
}

describe("项目事实卡（契约 37）", () => {
  it("㊿ facts 注入：.genpi/facts.md 内容随每步指令携带（v0.5 按节预算裁剪，替代 2000 字硬截断）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    mkdirSync(join(w.projectRoot, ".genpi"), { recursive: true });
    writeFileSync(join(w.projectRoot, ".genpi", "facts.md"), "# 项目事实卡\n- 测试命令：pnpm test\n");
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    expect(w.runner.calls.every((c) => c.instruction.includes("项目事实"))).toBe(true);
    expect(w.runner.calls[0].instruction).toContain("pnpm test");
    await engine.decide(runId, { kind: "approve" });
  });

  it("㊿b VERIFY 通过 → 验收命令自动记入 facts「已验证命令」节（去重/用户区不碰）", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "3 passed" }, { command: "node lint.js", exitCode: 0, outputTail: "clean" }]) };
      return { result: ok() };
    });
    mkdirSync(join(w.projectRoot, ".genpi"), { recursive: true });
    writeFileSync(join(w.projectRoot, ".genpi", "facts.md"), "# 项目事实卡\n\n手写：目录约定 README 优先\n");
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" });
    await engine.decide(runId, { kind: "approve" });
    const facts = readFileSync(join(w.projectRoot, ".genpi", "facts.md"), "utf8");
    expect(facts).toContain("手写：目录约定 README 优先"); // 用户区不碰
    expect(facts).toContain("## 已验证命令（引擎自动记录）");
    expect(facts).toContain("- `npm test`");
    expect(facts).toContain("- `node lint.js`");
    void runId;
    expect(facts.split("- `npm test`").length - 1).toBe(1); // 去重：同命令只记一次
  });
});

describe("t0 in-place 轻路径（契约 38）", () => {
  it("㊿c in-place：不建 worktree/分支、GATE_MR 本地确认（不推送不建 PR）、批准即归档", async () => {
    const w = makeWorld(() => ({ result: ok() }), "加定时发布", { config: { t0Mode: "in-place" } });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request, undefined, { tier: "t0" });
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_MR" });
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")) as { worktree?: string };
    expect(rec.worktree).toBeUndefined(); // 不建 worktree
    const gate = w.events.find((e) => e.type === "gate_opened") as { consequence?: string };
    expect(gate.consequence).toContain("本地模式");
    expect(gate.consequence).toContain("不推送");
    await engine.decide(runId, { kind: "approve" });
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
    expect(w.pushCalls).toHaveLength(0); // 不推送
    expect(w.mergeCalls).toHaveLength(0); // 不建 PR
  });

  it("㊿d isolated（缺省）行为不变：t0 仍建 worktree、批准走推送+PR", async () => {
    const w = makeWorld(() => ({ result: ok() }), "加定时发布", { mrMode: "mr" });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request, undefined, { tier: "t0" });
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")) as { worktree?: string };
    expect(rec.worktree).toBeTruthy();
    await engine.decide(runId, { kind: "approve" });
    expect(w.pushCalls).toHaveLength(1); // 契约 31：批准即推送+建 PR+合并
    expect(w.mergeCalls).toHaveLength(1);
  });
});

describe("贴报错直达与记忆注入（契约 39/40）", () => {
  it("㊿e 贴堆栈 → REPRODUCE 指令带「原始报错即复现目标」提示", async () => {
    const w = makeWorld(() => ({ result: ok() }), "TypeError: boom\n    at render (/a.js:1:2)");
    await new LoopEngine(w.deps).start("bugfix", w.request);
    const repro = w.runner.calls.find((c) => c.state === "REPRODUCE");
    expect(repro?.instruction).toContain("原始报错即复现目标");
    expect(repro?.instruction).toContain("TypeError: boom"); // 需求原话（堆栈全文）随指令
  });

  it("㊿f memory.recent：滚动背景注入条数可配（缺省 5）", async () => {
    const w = makeWorld(() => ({ result: ok() }), "加定时发布", { config: { memory: { recent: 1 } } });
    const ledger = w.deps.ledger;
    await ledger.appendConversation(w.projectRoot, "- feature [feature/加定时发布A] 最早的背景行");
    await ledger.appendConversation(w.projectRoot, "- feature [feature/加定时发布B] 最新的背景行");
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    const first = w.runner.calls[0];
    expect(first.instruction).toContain("最新的背景行");
    expect(first.instruction).not.toContain("最早的背景行"); // recent=1：只注入 1 条
    void runId;
  });
});

describe("需求确认门 GATE_REQ（契约 41）", () => {
  it("㊿g CLARIFY 产物校验：requirements.md 缺节不放行，补齐后进 GATE_REQ 人审；req=never 自动批准", async () => {
    const w = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "CLARIFY") {
        writeFileSync(join(runDir, "requirements.md"), n === 1 ? "# 需求\n只有一句话，没有节结构。\n" : "# 需求\n## 背景与目标\n时区错误\n## 范围内\n修复导出\n## 范围外\n不重构\n## 功能需求\nMUST 用 UTC\n## 验收标准\n`npm test` 过\n## 开放问题\n无\n");
        return { result: ok(["requirements.md"]) };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    // 第一轮缺节 → CLARIFY fail（budget 内重试，原因注入）
    const clarifies = w.runner.calls.filter((c) => c.state === "CLARIFY");
    expect(clarifies).toHaveLength(2);
    expect(clarifies[1].instruction).toContain("requirements.md 缺少必需节");
    // 第二轮补齐 → GATE_REQ 人审（缺省 always）
    expect(w.events.at(-1)).toMatchObject({ type: "gate_opened", gate: "GATE_REQ" });
    await engine.decide(runId, { kind: "approve" }); // 用户确认需求
    // CRITIC 基准升级：requirements.md 存在时指令带评审基准提示
    expect(w.runner.calls.find((c) => c.state === "CRITIC")?.instruction).toContain("评审基准");
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("㊿h gates.req=never：需求门自动批准不摆人工门（gate_auto 落史）；澄清只跑一轮", async () => {
    const w = makeWorld((spec) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "CLARIFY") writeFileSync(join(runDir, "requirements.md"), "# 需求\n## 背景与目标\n时区\n## 范围内\n修复\n## 范围外\n无\n## 功能需求\nMUST UTC\n## 验收标准\ntest 过\n## 开放问题\n无\n");
      return { result: ok() };
    }, "加定时发布", { config: { gates: { req: "never" } } });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    expect(w.events.some((e) => e.type === "run_notice" && (e as { note: string }).note.includes("GATE_REQ"))).toBe(true);
    expect(w.events.some((e) => e.type === "gate_opened" && (e as { gate: string }).gate === "GATE_REQ")).toBe(false); // 不摆人工门
    expect(w.runner.calls.filter((c) => c.state === "CLARIFY")).toHaveLength(1); // 澄清一轮即过（自动批准语义）
    // 流程停在 GATE_DESIGN（design 缺省人工）——request_changes 回 DESIGN（gate 表语义不变）
    await engine.decide(runId, { kind: "request_changes", note: "验收标准要可执行" });
    expect(w.runner.calls.filter((c) => c.state === "DESIGN").length).toBe(2); // 真重跑设计
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain('"event":"gate_request_changes"');
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("㊿i 豁免 = 原话即规格：waive 时连 GATE_REQ 一起跳过直入 DESIGN", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request, undefined, { tier: "t1", waiveClarify: true, waiveReason: "附验收标准" });
    expect(w.runner.calls[0]?.state).toBe("DESIGN");
    const hist = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    expect(hist).toContain("clarify_waived");
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN（首个人工门）
    expect(w.events.some((e) => e.type === "gate_opened" && (e as { gate: string }).gate === "GATE_REQ")).toBe(false); // 豁免不摆需求门
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });
});

describe("精准实现四件套（契约 42/43/44/45）", () => {
  it("㊿j 任务↔需求追溯：MUST 断链 → PLAN fail 携断链清单注入重试；补齐后放行", async () => {
    const w = makeWorld((spec, n) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "CLARIFY") writeFileSync(join(runDir, "requirements.md"), "# 需求\n## 背景与目标\n导出时区错\n## 范围内\nUTC 与 CSV\n## 范围外\n不重构\n## 功能需求\n- MUST-1 用 UTC 计算\n- MUST-2 导出 CSV\n- SHOULD-3 支持批量\n## 验收标准\n`npm test` 通过\n## 开放问题\n无\n");
      if (spec.state === "PLAN") {
        writeFileSync(join(runDir, "tasks.md"), n === 1 ? "# 任务\n- [ ] T1 用 UTC 计算 (MUST-1)\n" : "# 任务\n- [ ] T1 用 UTC 计算 (MUST-1)\n- [ ] T2 导出 CSV (MUST-2)\n");
        return { result: ok(["tasks.md"]) };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    writeFileSync("/tmp/genpi-probe41.json", JSON.stringify({ events: w.events.map((e) => ({ t: (e as { type: string }).type, s: (e as { summary?: string; note?: string; reason?: string; state?: string }).summary ?? (e as { note?: string }).note ?? (e as { reason?: string }).reason ?? (e as { state?: string }).state ?? "" })), req: existsSync(join(w.projectRoot, ".genpi", "runs", runId, "requirements.md")) ? readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "requirements.md"), "utf8") : "(缺)" }));
    await engine.decide(runId, { kind: "approve" }); // 契约 41：GATE_REQ 需求确认 → DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN → PLAN
    const plans = w.runner.calls.filter((c) => c.state === "PLAN");
    expect(plans).toHaveLength(2); // 第一版断链被打回
    expect(plans[1].instruction).toContain("任务与需求断链");
    expect(plans[1].instruction).toContain("MUST-2");
    expect(w.events.some((e) => e.type === "run_warning" && (e as { note: string }).note.includes("断链"))).toBe(true);
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
  });

  it("㊿k 逐任务即时验收：任务自带验收命令当场执行，红即拦截（不推进下一任务）", async () => {
    const w = makeWorld((spec) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "PLAN") {
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1 加字段\n  验收：`npm test`\n- [ ] T2 导出\n  验收：`npm run lint`\n");
        return { result: ok(["tasks.md"]) };
      }
      return { result: ok() };
    });
    w.setExecFail(["npm run lint"]); // T2 的验收命令红
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    writeFileSync("/tmp/genpi-probe42.json", JSON.stringify({ exec: w.execCalls, events: w.events.map((e) => ({ t: (e as { type: string }).type, s: (e as { summary?: string }).summary ?? (e as { state?: string }).state ?? (e as { note?: string }).note ?? "" })).slice(-16), run: JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")) }));
    const stopped = w.events.find((e) => e.type === "run_stopped");
    expect(stopped).toBeTruthy();
    expect(w.events.some((e) => e.type === "run_warning" && (e as { note: string }).note.includes("验收失败当场拦截") && (e as { note: string }).note.includes("npm run lint"))).toBe(true); // 拦截即上屏（run_warning 通道）
    expect(w.execCalls.some((c) => c.cmd === "npm test")).toBe(true); // T1 验收照跑
    expect(w.execCalls.some((c) => c.cmd === "npm run lint")).toBe(true);
    const rec = JSON.parse(readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "run.json"), "utf8")) as { status: string };
    expect(rec.status).toBe("stopped");
  });

  it("㊿l 仓库结构图：指令注入 git ls-files 摘要（勿凭空猜路径）", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    expect(w.runner.calls.some((c) => c.instruction.includes("仓库结构") && c.instruction.includes("src/a.ts"))).toBe(true);
    await engine.decide(runId, { kind: "approve" });
  });

  it("㊿m 项目宪法：facts 缺失时 INIT 提示 + VERIFY 记录自动建卡（含宪法节）", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "VERIFY") return { result: ok([], [{ command: "npm test", exitCode: 0, outputTail: "ok" }]) };
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    expect(w.events.some((e) => e.type === "run_notice" && (e as { note: string }).note.includes("facts.md"))).toBe(true); // 宪法引导
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    const facts = readFileSync(join(w.projectRoot, ".genpi", "facts.md"), "utf8");
    expect(facts).toContain("技术栈与命令");
    expect(facts).toContain("- `npm test`"); // 验收命令自动补录
  });
});

describe("拷问式澄清（契约 46）", () => {
  it("㊿n batch 模式注入澄清模式指令；grill 缺省不注入（方法论承载）", async () => {
    const wb = makeWorld(() => ({ result: ok() }), "加定时发布", { config: { clarifyMode: "batch" } });
    await new LoopEngine(wb.deps).start("feature", wb.request);
    const clarifyB = wb.runner.calls.find((c) => c.state === "CLARIFY")!;
    expect(clarifyB.instruction).toContain("澄清模式：batch");
    expect(clarifyB.instruction).toContain("一次性列齐");
    const wg = makeWorld(() => ({ result: ok() }), "加定时发布");
    await new LoopEngine(wg.deps).start("feature", wg.request);
    const clarifyG = wg.runner.calls.find((c) => c.state === "CLARIFY")!;
    expect(clarifyG.instruction).not.toContain("澄清模式：batch");
    expect(clarifyG.instruction).toContain("❓"); // grill 语义仍在状态任务里
  });
});

describe("逐任务会话共享（契约 47）", () => {
  it("㊿o taskSession=shared：任务步携 sessionKey=shared:<runId>；per-task 缺省无", async () => {
    const w = makeWorld((spec) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "PLAN") {
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1\n- [ ] T2\n");
        return { result: ok(["tasks.md"]) };
      }
      return { result: ok() };
    }, "加定时发布", { config: { taskSession: "shared" } });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", w.request);
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    const impl = w.runner.calls.filter((c) => c.state === "IMPLEMENT");
    expect(impl.length).toBeGreaterThanOrEqual(2);
    expect(impl[0].sessionKey).toBe(`shared:${runId}`);
    expect(impl[1].sessionKey).toBe(`shared:${runId}`);
    expect(w.runner.calls.find((c) => c.state === "DESIGN")?.sessionKey).toBeUndefined(); // 其他态不共享
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    // 缺省 per-task：无 sessionKey
    const w2 = makeWorld((spec) => {
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      if (spec.state === "PLAN") {
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1\n");
        return { result: ok(["tasks.md"]) };
      }
      return { result: ok() };
    }, "加定时发布");
    const rid2 = await new LoopEngine(w2.deps).start("feature", w2.request);
    await new LoopEngine(w2.deps).decide(rid2, { kind: "approve" });
    await new LoopEngine(w2.deps).decide(rid2, { kind: "approve" });
    expect(w2.runner.calls.filter((c) => c.state === "IMPLEMENT").every((c) => c.sessionKey === undefined)).toBe(true);
  });
});

describe("回合内插话（交互升级：steer 直注优先，边界队列兜底）", () => {
  it("① 活跃步在途：直注当前回合（runner.trySteer），不落队不进指令", async () => {
    const w = makeWorld(() => ({ result: ok() }));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const steerCalls: string[] = [];
    const inner = w.runner;
    w.deps.runner = {
      async run(spec, onEvent) {
        const r = inner.run(spec, onEvent); // FakeRunner 照常记录 spec（校验指令未被污染）
        await gate; // 首步在途：drive 挂起，drivingRunId 有效
        return await r;
      },
      abort: () => {},
      trySteer: (text) => {
        steerCalls.push(text);
        return true;
      },
    };
    const engine = new LoopEngine(w.deps);
    const p = engine.start("feature", "定时发布");
    for (let i = 0; i < 100 && !(w.events.some((e) => e.type === "state_entered") && inner.calls.length > 0); i++)
      await new Promise((r) => setTimeout(r, 10));
    const runId = (w.events.find((e) => e.type === "state_entered") as { runId: string }).runId;
    expect(engine.steer(runId, "中途改方向")).toBe(true);
    expect(steerCalls).toHaveLength(1);
    expect(steerCalls[0]).toContain("中途改方向");
    expect(steerCalls[0]).toContain("按原约定提交结果"); // StepResult 协议保护：重申 ok/summary/artifacts/evidence（v0.4 协议中性：工具/yaml 双承载）
    release();
    await p;
    expect(inner.calls[0].instruction).not.toContain("用户新指示"); // 直注不经指令面
  });

  it("② 间隙/无 trySteer 支持：落队，下一 step 边界注入（契约 13 兜底）", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "PLAN") {
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1 加字段\n");
        return { result: ok(["tasks.md"]) };
      }
      if (spec.state === "IMPLEMENT") return { result: ok([]) };
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "定时发布"); // drive 停在 GATE_REQ（间隙，drivingRunId 已清）
    expect(engine.steer(runId, "补充一点：注意时区")).toBe(false); // 落队
    await engine.decide(runId, { kind: "approve" }); // 过门禁 → 下一 step 指令携带
    const withSteer = w.runner.calls.find((c) => c.instruction.includes("# 用户新指示（steering）"));
    expect(withSteer).toBeTruthy();
    expect(withSteer!.instruction).toContain("补充一点：注意时区");
  });
});

describe("结果协议落史（v0.4 结构化输出）", () => {
  it("① StepResult.protocol 落 phase-history（step_ok/step_fail），fallback 率可观测", async () => {
    const w = makeWorld((spec) => {
      if (spec.state === "PLAN") {
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1 加字段\n");
        return { result: { ...ok(["tasks.md"]), protocol: "tool" as const } };
      }
      if (spec.state === "IMPLEMENT") return { result: { ...ok([]), protocol: "yaml" as const } };
      return { result: { ...ok(), protocol: "tool" as const } };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("feature", "定时发布");
    await engine.decide(runId, { kind: "approve" }); // GATE_REQ
    await engine.decide(runId, { kind: "approve" }); // GATE_DESIGN
    await engine.decide(runId, { kind: "approve" }); // GATE_MR
    const history = readFileSync(join(w.projectRoot, ".genpi", "runs", runId, "phase-history.jsonl"), "utf8");
    const events = history.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event: string; protocol?: string });
    const protocols = events.filter((e) => e.protocol).map((e) => `${e.event}:${e.protocol}`);
    expect(protocols).toContain("step_ok:tool"); // PLAN
    expect(protocols).toContain("step_ok:yaml"); // IMPLEMENT
  });
});

describe("prototype 原型先行路径（v0.5）", () => {
  it("⑬ 全流转：DESIGN_SYSTEM 节校验→PROTOTYPE 写页→GATE_PROTOTYPE 批准归档；产物落运行目录", async () => {
    const w = makeWorld((spec, n) => {
      if (spec.state === "DESIGN_SYSTEM") {
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        writeFileSync(join(runDir, "design-system.md"), "# 设计系统\n## 风格与模式\n极简\n## 配色\n#FF0000\n## 字体\nInter\n## 页面结构\n登录/列表\n## 反模式\n禁 emoji 图标\n");
        return { result: ok(["design-system.md"]) };
      }
      if (spec.state === "PROTOTYPE") {
        if (n === 1) {
          // 第一次漏写入口页（模型忘报）→ step ok 但 artifacts 校验放行（PROTOTYPE 无节校验）；
          // 真正的产物存在性校验在 step-runner（fake 绕过）——此处验证打回后重做
          return { result: { ...fail, summary: "首页缺导航" } };
        }
        const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
        mkdirSync(join(runDir, "prototype"), { recursive: true });
        writeFileSync(join(runDir, "prototype", "index.html"), "<html><body>首页</body></html>");
        writeFileSync(join(runDir, "prototype", "login.html"), "<html><body>登录</body></html>");
        return { result: ok(["prototype/index.html", "prototype/login.html"]) };
      }
      return { result: ok() };
    });
    const engine = new LoopEngine(w.deps);
    const runId = await engine.start("prototype", "给定时发布 SaaS 做个原型");
    expect(w.events.at(-1)?.type).toBe("gate_opened");
    expect((w.events.at(-1) as { gate: string }).gate).toBe("GATE_PROTOTYPE");
    // 打回 → 意见注入重做指令（gateNote 全路径修复）
    const callsBefore = w.runner.calls.length;
    await new LoopEngine(w.deps).decide(runId, { kind: "request_changes", note: "首页改成深色主题，登录页加 OAuth 按钮" });
    const redo = w.runner.calls[callsBefore];
    expect(redo.instruction).toContain("门禁打回意见");
    expect(redo.instruction).toContain("首页改成深色主题");
    // 批准 → 归档 done（无 MR/推送/清理——原型不走 #approveMr）
    expect(w.pushCalls).toHaveLength(0);
    expect(w.mergeCalls).toHaveLength(0);
    await new LoopEngine(w.deps).decide(runId, { kind: "approve" });
    expect(w.events.at(-1)).toMatchObject({ type: "run_done" });
    const entered = w.events.filter((e) => e.type === "state_entered").map((e) => (e as { state: string }).state);
    expect(entered).toEqual(["INIT", "DESIGN_SYSTEM", "PROTOTYPE", "PROTOTYPE", "GATE_PROTOTYPE", "PROTOTYPE", "GATE_PROTOTYPE", "ARCHIVE"]); // DONE 不 emit state_entered；首次 PROTOTYPE 失败 → budget 重试同态
  });
});
