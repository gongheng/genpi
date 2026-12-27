// P3 节点出口测试：解析/路径校验/指令组装/单步执行（与引擎同 StepSpec 面）/--strict/CLI 退出码
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandEvidence, StepEvent, StepResult, StepRunner, StepSpec } from "../src/types";
import { STANDALONE_STATES, formatToolLine, nodeInstruction, parseNodeArgs, runNode, runNodeCli, validateNodePaths } from "../src/engine/node";
import type { ResolvedConfig } from "../src/config";
import { resolveConfig } from "../src/config";

const dirs: string[] = [];
function mkd(prefix = "genpi-node-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

class FakeRunner implements StepRunner {
  calls: StepSpec[] = [];
  constructor(public result: StepResult) {}
  async run(spec: StepSpec, _onEvent: (e: StepEvent) => void): Promise<StepResult> {
    this.calls.push(spec);
    return this.result;
  }
}
const ok = (artifacts: string[] = [], evidence: CommandEvidence[] = []): StepResult => ({ ok: true, summary: "完成", artifacts, evidence });

describe("parseNodeArgs（纯语法面）", () => {
  it("① 状态合法域：六个可独立节点；未知/缺状态报错并列出合法值", () => {
    expect(STANDALONE_STATES).toEqual(["CLARIFY", "DESIGN", "PLAN", "REVIEW", "RESEARCH", "CRITIC", "DESIGN_SYSTEM", "PROTOTYPE"]); // v0.5：原型先行两态可独立直跑
    expect(parseNodeArgs(["review", "看看这个 diff"]).ok).toBe(true); // 大小写归一
    const bad = parseNodeArgs(["IMPLEMENT", "写代码"]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("CLARIFY/DESIGN/PLAN/REVIEW/RESEARCH/CRITIC");
    expect(parseNodeArgs([]).ok).toBe(false);
  });
  it("② 需求必备约束：CLARIFY/DESIGN/RESEARCH 须有需求；REVIEW 可无（审 diff）", () => {
    expect(parseNodeArgs(["DESIGN"]).ok).toBe(false);
    expect(parseNodeArgs(["CLARIFY", "  "]).ok).toBe(false);
    expect(parseNodeArgs(["RESEARCH", "调研", "缓存方案"]).ok).toBe(true); // 多词拼接
    expect(parseNodeArgs(["REVIEW"]).ok).toBe(true);
    expect(parseNodeArgs(["PLAN", "--in", "d/"]).ok).toBe(true);
  });
  it("③ PLAN/CRITIC 须 --in；标志形状：缺值/未知标志报错；多词需求拼接", () => {
    expect(parseNodeArgs(["PLAN"]).ok).toBe(false);
    expect(parseNodeArgs(["CRITIC", "审一下"]).ok).toBe(false);
    expect(parseNodeArgs(["DESIGN", "--in"]).ok).toBe(false); // 缺值
    expect(parseNodeArgs(["DESIGN", "--bogus", "x"]).ok).toBe(false); // 未知标志
    const r = parseNodeArgs(["DESIGN", "--strict", "--out", "/tmp/o", "--cd", "/tmp/w", "把导出", "改成 CSV"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.args.request).toBe("把导出 改成 CSV");
      expect(r.args.strict).toBe(true);
      expect(r.args.outDir).toBe("/tmp/o");
      expect(r.args.cwd).toBe("/tmp/w");
    }
  });
});

describe("validateNodePaths（fs 面）", () => {
  it("④ --in 不存在报错；PLAN/CRITIC 的 --in 须解析到 design.md（目录含之或本身是）；--out 自动创建", () => {
    const w = mkd();
    mkdirSync(join(w, "run"), { recursive: true });
    writeFileSync(join(w, "run", "design.md"), "# 设计\n## 动机与范围\nx\n## 技术方案\ny\n## 行为契约\nz\n");
    expect(validateNodePaths({ state: "PLAN", request: "", inPath: join(w, "不存在"), outDir: join(w, "out"), cwd: w }).ok).toBe(false);
    const okDir = validateNodePaths({ state: "PLAN", request: "", inPath: join(w, "run"), outDir: join(w, "out"), cwd: w });
    expect(okDir.ok).toBe(true);
    const okFile = validateNodePaths({ state: "CRITIC", request: "", inPath: join(w, "run", "design.md"), outDir: join(w, "out"), cwd: w });
    expect(okFile.ok).toBe(true);
    const badDoc = validateNodePaths({ state: "PLAN", request: "", inPath: join(w, "run"), outDir: join(w, "out2"), cwd: w }) && validateNodePaths({ state: "PLAN", request: "", inPath: w, outDir: join(w, "out3"), cwd: w });
    expect(badDoc.ok).toBe(false); // 目录无 design.md
    expect(validateNodePaths({ state: "REVIEW", request: "", outDir: join(w, "out4"), cwd: join(w, "无此目录") }).ok).toBe(false); // --cd 不存在
  });
});

describe("nodeInstruction（纯函数）", () => {
  it("⑤ PLAN/CRITIC 带输入提示；REVIEW 缺 --in 指向 git diff；统一含输出目录与状态任务", () => {
    const plan = nodeInstruction("PLAN", "", "/r", "/o");
    expect(plan).toContain("tasks.md"); // STATE_INSTRUCTIONS[PLAN] 任务文本
    expect(plan).toContain("/r/design.md");
    expect(plan).toContain("/o");
    const review = nodeInstruction("REVIEW", "", undefined, "/o");
    expect(review).toContain("git diff");
    expect(nodeInstruction("DESIGN", "做 X", undefined, "/o")).toContain("做 X");
  });
});

describe("runNode（StepSpec 装配 + strict）", () => {
  it("⑥ 角色与方法论接线：DESIGN→designer + 方法论注入 + artifactRoots 覆盖 out/cwd/in；strict 缺节判缺陷", async () => {
    const w = mkd();
    const runner = new FakeRunner(ok(["design.md"]));
    const resources = { byState: (s: string) => [`方法论:${s}`], preamble: () => "常驻约束" };
    const r = await runNode({ runner, resources }, { state: "DESIGN", request: "做 X", outDir: join(w, "out"), cwd: w, strict: true });
    expect(r.ok).toBe(true);
    const spec = runner.calls[0];
    expect(spec.role).toBe("designer"); // P1 角色化：单节点同样各司其职
    expect(spec.methodology).toEqual(["方法论:DESIGN"]);
    expect(spec.preamble).toBe("常驻约束");
    expect(spec.artifactRoots).toContain(join(w, "out"));
    expect(r.defect).toBeUndefined(); // 文件没落盘不算节缺陷（产物存在性归 step-runner 自报校验；此处 fake 不校验）
    // 落盘缺节 → strict 判缺陷
    writeFileSync(join(w, "out", "design.md"), "# 设计\n## 动机与范围\nx\n");
    const r2 = await runNode({ runner, resources }, { state: "DESIGN", request: "做 X", outDir: join(w, "out"), cwd: w, strict: true });
    expect(r2.defect).toContain("design.md 缺少必需节");
  });
  it("⑦ strict：critic.md 有未勾选阻断项不算缺陷（节齐全即过）；PLAN 无 tasks.md 行 = 缺陷", async () => {
    const w = mkd();
    const resources = { byState: () => [], preamble: () => "" };
    writeFileSync(join(w, "critic.md"), "# 评审\n## 覆盖矩阵\n全\n## 阻断项\n- [ ] 补时区\n");
    const r1 = await runNode({ runner: new FakeRunner(ok(["critic.md"])), resources }, { state: "CRITIC", request: "", inPath: w, inDir: w, outDir: w, cwd: w, strict: true });
    expect(r1.defect).toBeUndefined(); // 节齐全即放行（裁决是引擎打回逻辑，不属产物校验）
    writeFileSync(join(w, "tasks.md"), "# 任务\n## 任务 1 标题式\n");
    const r2 = await runNode({ runner: new FakeRunner(ok(["tasks.md"])), resources }, { state: "PLAN", request: "", outDir: w, cwd: w, strict: true });
    expect(r2.defect).toContain("tasks.md");
    expect(r2.ok).toBe(true); // 步骤本身 ok；缺陷由调用方决定退出码
  });
  it("⑧ 步骤失败透传：ok=false + 原摘要", async () => {
    const r = await runNode({ runner: new FakeRunner({ ok: false, summary: "模型拒绝", artifacts: [], evidence: [] }), resources: { byState: () => [], preamble: () => "" } }, { state: "REVIEW", request: "", outDir: mkd(), cwd: mkd() });
    expect(r.ok).toBe(false);
    expect(r.summary).toBe("模型拒绝");
  });
});

describe("runNodeCli（退出码契约）", () => {
  it("⑨ exit 2 用法错误 / exit 3 strict 缺陷 / exit 0 成功；配置缺省解析不炸", async () => {
    const w = mkd();
    const exitUsage = await runNodeCli(["BOGUS"]);
    expect(exitUsage).toBe(2);
    const exitPlanNoIn = await runNodeCli(["PLAN", "拆任务"]);
    expect(exitPlanNoIn).toBe(2);
    // 成功路径（注入 fake runner；真实 config 走 resolveConfig 默认目录）
    const project = mkd();
    const config: ResolvedConfig = resolveConfig(project, project);
    const resources = { byState: () => [], preamble: () => "" };
    const exitOk = await runNodeCli(["REVIEW", "审 diff"], { config, runner: new FakeRunner(ok()), resources });
    expect(exitOk).toBe(0);
    writeFileSync(join(project, "design.md"), "# 设计\n## 阻断项\n");
    const exitStrict = await runNodeCli(["DESIGN", "做 X", "--strict", "--out", project], { config, runner: new FakeRunner(ok(["design.md"])), resources });
    expect(exitStrict).toBe(3); // 缺 动机与范围/技术方案/行为契约
    expect(join(w, "x")).toBeTruthy(); // w 已用不报未用
  });
});

describe("formatToolLine（CLI 进度行，反沉默）", () => {
  it("bash→command · read/edit→path · 其余取首个字符串值 · 超长 72 截断 · 无值仅名称", () => {
    expect(formatToolLine("bash", { command: "git diff --stat" })).toBe("bash · git diff --stat");
    expect(formatToolLine("read", { path: "/a/b.ts" })).toBe("read · /a/b.ts");
    expect(formatToolLine("grep", { pattern: "TODO", path: "/a" })).toBe("grep · TODO"); // 优先级 command>path>pattern>query
    expect(formatToolLine("codemode", { script: "mv a b" })).toBe("codemode · mv a b"); // 兜底取首个字符串值
    expect(formatToolLine("edit", { path: "x".repeat(80) })).toBe(`edit · ${"x".repeat(72)}…`);
    expect(formatToolLine("ls", {})).toBe("ls");
    expect(formatToolLine("ls", undefined)).toBe("ls");
  });
});
