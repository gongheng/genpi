// P3 节点出口——单节点直跑：把一个流程节点当独立 agent 用（不建 run、无门禁、无台账）。
// 各司其职的对外形态：ORCA/Zed 等外部管理器可把 genpi 的单个专职能力（REVIEW/DESIGN/…）当普通 agent 调度。
// 复用面：StepSpec（角色模型+方法论+工具集）与 StepRunner 与引擎同一条执行路径；证据校验/产物存在性
// 校验在 step-runner 层照样生效；节校验器（--strict）是纯函数按需携带。引擎层的台账/门禁/预算/续跑不在。
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { artifactDefect } from "./artifacts";
import { STATE_INSTRUCTIONS, planDefect, type ResourceProvider } from "./loop-engine";
import { roleFor } from "./paths";
import type { ResolvedConfig } from "../config";
import type { StepEvent, StepRunner, StepSpec, StepResult } from "../types";

/** 可独立直跑的节点（文档进/文档出，自包含）：IMPLEMENT/VERIFY/GATE_MR 不在——它们的价值来自
 *  worktree 隔离/pinned 验收命令/证据交叉/门禁这套链条，拎出来即退化成普通编码 agent。 */
export const STANDALONE_STATES = ["CLARIFY", "DESIGN", "PLAN", "REVIEW", "RESEARCH", "CRITIC", "DESIGN_SYSTEM", "PROTOTYPE"] as const;
export type StandaloneState = (typeof STANDALONE_STATES)[number];

export interface NodeArgs {
  state: StandaloneState;
  request: string;
  /** 输入：PLAN/CRITIC 须指向 design.md、PROTOTYPE 须指向 design-system.md（所在目录或文件）；REVIEW 可指向待审路径 */
  inPath?: string;
  /** 输出目录（产物落这里）：缺省当前目录；不存在则创建 */
  outDir: string;
  /** 工具执行目录：缺省当前目录 */
  cwd: string;
  /** 开产物节校验（DESIGN/PLAN/CRITIC/RESEARCH 有契约；CLARIFY/REVIEW 无） */
  strict?: boolean;
}

export type NodeArgsResult = { ok: true; args: NodeArgs } | { ok: false; error: string };

/** 参数语法解析（纯函数，测试面）：状态合法性 / 标志形状 / 需求与 --in 的必备约束。路径存在性归 validateNodePaths。 */
export function parseNodeArgs(argv: string[]): NodeArgsResult {
  const state = argv[0]?.toUpperCase() as StandaloneState | undefined;
  if (!state || !(STANDALONE_STATES as readonly string[]).includes(state)) {
    return { ok: false, error: `节点须为 ${STANDALONE_STATES.join("/")} 之一${argv[0] ? `（得到「${argv[0]}」）` : "（缺状态）"}` };
  }
  const flags = { strict: false, in: undefined as string | undefined, out: undefined as string | undefined, cd: undefined as string | undefined };
  const rest: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--strict") flags.strict = true;
    else if (a === "--in" || a === "--out" || a === "--cd") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) return { ok: false, error: `${a} 需要一个值` };
      if (a === "--in") flags.in = v;
      else if (a === "--out") flags.out = v;
      else flags.cd = v;
    } else if (a.startsWith("--")) return { ok: false, error: `未知标志：${a}` };
    else rest.push(a);
  }
  const request = rest.join(" ").trim();
  if ((state === "CLARIFY" || state === "DESIGN" || state === "RESEARCH" || state === "DESIGN_SYSTEM") && !request) {
    return { ok: false, error: `${state} 需要需求文本（如：genpi node ${state} "把导出改成 CSV"）` };
  }
  if ((state === "PLAN" || state === "CRITIC") && !flags.in) {
    return { ok: false, error: `${state} 需要 --in 指向 design.md（所在目录或文件）——它审/拆的是设计文档` };
  }
  if (state === "PROTOTYPE" && !flags.in) {
    return { ok: false, error: "PROTOTYPE 需要 --in 指向 design-system.md（所在目录或文件）——它按设计系统产出原型页" };
  }
  return {
    ok: true,
    args: {
      state,
      request,
      ...(flags.in ? { inPath: flags.in } : {}),
      outDir: flags.out ?? ".",
      cwd: flags.cd ?? ".",
      ...(flags.strict ? { strict: true } : {}),
    },
  };
}

/** 路径校验 + 就绪（fs 面）：--in 存在；PLAN/CRITIC 的 --in 能解析到 design.md；--out 不存在则创建；--cd 存在。 */
export function validateNodePaths(args: NodeArgs): { ok: true; inDir?: string } | { ok: false; error: string } {
  let inDir: string | undefined;
  if (args.inPath) {
    const p = resolve(args.inPath);
    if (!existsSync(p)) return { ok: false, error: `--in 不存在：${args.inPath}` };
    if (args.state === "PLAN" || args.state === "CRITIC") {
      // 须能解析到 design.md：目录含之，或本身就是该文件
      if (existsSync(join(p, "design.md"))) inDir = p;
      else if (p.endsWith("design.md")) inDir = p.slice(0, -"design.md".length).replace(/[\\/]+$/, "") || "/";
      else return { ok: false, error: `--in 须指向 design.md（所在目录或文件），当前：${args.inPath}` };
    } else if (args.state === "PROTOTYPE") {
      // 须能解析到 design-system.md：目录含之，或本身就是该文件
      if (existsSync(join(p, "design-system.md"))) inDir = p;
      else if (p.endsWith("design-system.md")) inDir = p.slice(0, -"design-system.md".length).replace(/[\\/]+$/, "") || "/";
      else return { ok: false, error: `--in 须指向 design-system.md（所在目录或文件），当前：${args.inPath}` };
    } else {
      inDir = p;
    }
  }
  const outDir = resolve(args.outDir);
  mkdirSync(outDir, { recursive: true }); // 不存在即创建（独立使用场景常是空目录）
  const cwd = resolve(args.cwd);
  if (!existsSync(cwd)) return { ok: false, error: `--cd 不存在：${args.cwd}` };
  return { ok: true, ...(inDir ? { inDir } : {}) };
}

/** 单节点指令（纯函数）：与引擎 #instruction 同骨架的最小版——无台账/steering/问答/前轮上下文。 */
export function nodeInstruction(state: StandaloneState, request: string, inDir: string | undefined, outDir: string): string {
  const input = (() => {
    if (state === "PLAN" || state === "CRITIC") return `# 输入：${inDir}/design.md——先读再动手`;
    if (state === "PROTOTYPE") return `# 输入：${inDir}/design-system.md——先读再动手`;
    if (state !== "REVIEW") return "";
    return inDir ? `# 审查对象：${inDir}` : "# 审查对象：当前工作目录的 git 未提交变更（git diff / git status 自行核实）";
  })();
  return [
    `# 节点任务（独立运行）：${STATE_INSTRUCTIONS[state] ?? state}`,
    request ? `# 需求：${request}` : "",
    input,
    `# 输出目录：${outDir}——产物保存到这里（用绝对或相对该目录的路径落盘）`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** 工具进度行（CLI stderr 用，纯函数测试面）：bash→command、read/edit→path、其余取首个字符串值；长则 72 字截断 */
export function formatToolLine(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const first = ["command", "pattern", "path", "query"].map((k) => a[k]).find((v) => typeof v === "string" && v.length > 0) as string | undefined; // pattern 先于 path：grep 类显示模式比路径更有信息量
  let detail = first ?? "";
  if (!detail) {
    const anyStr = Object.values(a).find((v) => typeof v === "string" && v.length > 0) as string | undefined;
    detail = anyStr ?? "";
  }
  if (detail.length > 72) detail = `${detail.slice(0, 72)}…`;
  return detail ? `${name} · ${detail}` : name;
}

export interface NodeDeps {
  runner: StepRunner;
  resources: ResourceProvider;
  /** 缺省回落全局默认模型（独立模式无交互会话 /model 可跟随） */
  config?: Partial<ResolvedConfig>;
}

export interface NodeRunResult {
  ok: boolean;
  summary: string;
  artifacts: string[];
  /** --strict 的节校验缺陷（有即 exit 3） */
  defect?: string;
  usage?: { input: number; output: number };
}

/** 产物契约校验（--strict）：PLAN 查 tasks.md checkbox 格式；文档态查必需节；CLARIFY/REVIEW 无产物契约返回 undefined。 */
export function strictDefect(state: StandaloneState, outDir: string): string | undefined {
  if (state === "PLAN") return planDefect(outDir) ?? undefined;
  if (state === "PROTOTYPE") {
    // 原型产物契约：入口页必须存在且非空（页面集是否存在归 --in 设计系统与结果自报）
    const entry = join(outDir, "prototype", "index.html");
    if (!existsSync(entry)) return "prototype/index.html 缺失（原型入口页必须存在）";
    if (readFileSync(entry, "utf8").trim().length === 0) return "prototype/index.html 为空（原型入口页必须非空）";
    return undefined;
  }
  return artifactDefect(state, outDir) ?? undefined;
}

/** 单节点执行：组装 StepSpec 跑一步。事件静默（无聊天流）；成功与否 + 严格校验缺陷由调用方上报。 */
export async function runNode(deps: NodeDeps, args: NodeArgs & { inDir?: string }, onEvent?: (e: StepEvent) => void): Promise<NodeRunResult> {
  const outDir = resolve(args.outDir);
  mkdirSync(outDir, { recursive: true }); // 直调（不经 CLI 校验面）同样就绪：模型落盘不该因目录缺失而失败
  const spec: StepSpec = {
    state: args.state,
    instruction: nodeInstruction(args.state, args.request, args.inDir, outDir),
    methodology: deps.resources.byState(args.state),
    preamble: deps.resources.preamble(),
    workingDir: resolve(args.cwd),
    role: roleFor(args.state),
    // 产物解析根：输出目录（文档落这里）+ 工作目录（REVIEW 读代码）+ 输入目录
    artifactRoots: [outDir, resolve(args.cwd), ...(args.inDir ? [resolve(args.inDir)] : [])],
  };
  const result: StepResult = await deps.runner.run(spec, onEvent ?? (() => {})); // onEvent：ACP 节点模式流式（CLI 静默）
  const defect = args.strict ? strictDefect(args.state, outDir) : undefined;
  return {
    ok: result.ok,
    summary: result.summary,
    artifacts: result.artifacts,
    ...(defect ? { defect } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
  };
}

/** CLI 壳：解析 → 校验 → 执行 → 上报。exit：0 成功 / 1 步骤失败 / 2 用法错误 / 3 --strict 产物缺陷。 */
export async function runNodeCli(argv: string[], deps?: { config: ResolvedConfig; runner: StepRunner; resources: ResourceProvider }): Promise<number> {
  const parsed = parseNodeArgs(argv);
  if (!parsed.ok) {
    console.error(`✗ ${parsed.error}`);
    return 2;
  }
  const paths = validateNodePaths(parsed.args);
  if (!paths.ok) {
    console.error(`✗ ${paths.error}`);
    return 2;
  }
  const { applyDataRoot, resolveConfig } = await import("../config");
  const { createPiStepRunner } = await import("../agent/step-runner");
  const config = deps?.config ?? resolveConfig(process.cwd(), applyDataRoot(process.env.HOME ?? process.env.USERPROFILE ?? "."));
  const runner = deps?.runner ?? createPiStepRunner({ models: config.models, thinkingLevels: config.thinking, stepTools: config.stepTools, resultProtocol: config.resultProtocol, persistStepSessions: config.persistStepSessions });
  const resources = deps?.resources ?? (await import("../resources")).createResourceProvider();
  console.error(`▸ ${parsed.args.state} 运行中（${resolve(parsed.args.cwd)}）…`); // 反沉默：起跑即有反馈（stderr，不污染 stdout 管道）
  const r = await runNode({ runner, resources }, { ...parsed.args, ...(paths.inDir ? { inDir: paths.inDir } : {}) }, (e) => {
    if (e.type === "tool_start") console.error(`  ▸ ${formatToolLine(e.name, e.args)}`); // 工具逐行进度；文本增量不上屏（防刷屏，末尾有摘要）
  });
  if (!r.ok) {
    console.error(`✗ ${parsed.args.state} 失败：${r.summary}`);
    return 1;
  }
  if (r.defect) {
    console.error(`✗ 产物校验失败（--strict）：${r.defect}`);
    return 3;
  }
  const usage = r.usage ? ` · 用量 in ${r.usage.input} / out ${r.usage.output} tok` : "";
  console.log(`✓ ${parsed.args.state} 完成：${r.summary}${r.artifacts.length ? ` · 产物 ${r.artifacts.join("、")}` : ""}${usage}`);
  return 0;
}
