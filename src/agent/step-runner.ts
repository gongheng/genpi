// StepRunner——pi SDK 唯一适配点（public-API-only）：StepSpec → AgentSession → 事件流/StepResult
// 扩展透传（契约 17）：内联 extensionFactories + additionalExtensionPaths + pi 三层自动发现
// 契约 4（v1.6）：bash 真实执行记录（tool_execution_* 事件）与模型自报 evidence 交叉校验，伪造即 fail
// T38：A1 验收命令强制（复合运算符审计 + pinned 覆盖）/ A2 产物存在性校验 / D6 token 用量聚合
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Type } from "typebox";
import type { CommandEvidence, StepEvent, StepResult, StepRunner, StepSpec, StateId, StepRole, ThinkingLevel } from "../types";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface SessionLike {
  prompt(text: string): Promise<void>;
  subscribe(cb: (event: unknown) => void): () => void;
  getLastAssistantText(): string;
  dispose(): void;
  abort?(): void;
  /** 是否正在流式（SDK AgentSession 公开 getter 的形状；fake 会话可省略 = 不支持回合内插话，trySteer 恒 false） */
  readonly isStreaming?: boolean;
  /** 回合内插话（SDK deliverAs:"steer"：当前工具批次结束后、下次 LLM 调用前投递，同一回合内生效）。
   *  仅流式期调用安全——非流式会开新回合，调用方必须先读 isStreaming。 */
  sendUserMessage?(text: string, options?: { deliverAs?: "steer" | "followUp" }): Promise<void>;
  /** 清空排队中的 steering/followUp（孤儿回合清场用；fake 可省略） */
  clearQueue?(): { steering: string[]; followUp: string[] };
  readonly id?: string;
  /** pi 会话 id（审计索引：转录文件 <ts>_<sessionId>.jsonl）——SDK AgentSession 经 sessionManager.getSessionId() 暴露；fake 会话可省略 */
  getSessionId?(): string;
  /** submit_result 捕获（v0.4 结构化输出）：工具协议下模型提交的结构化结果；会话不支持（fake）时省略 */
  getCapturedSubmitResult?(): SubmitResultPayload | undefined;
  /** 同上清场：共享会话（sessionKey）跨步复用前必须清——否则上一步结果会被下一步误消费 */
  clearCapturedSubmitResult?(): void;
}

export type SessionFactory = (
  opts: { cwd: string; model?: string; extensions?: InlineExtension[]; additionalExtensionPaths?: string[]; thinkingLevel?: ThinkingLevel; tools?: string[]; submitTool?: boolean },
) => Promise<SessionLike>;

/** pi 扩展（内联工厂形态，签名与 pi ExtensionAPI 一致）。 */
export type InlineExtension = (pi: ExtensionAPI) => void;

/** 契约 48：lean 文档态工具集（只产出 markdown + 读仓库；无需 bash）——CLARIFY/DESIGN/CRITIC/RESEARCH/PRD/PLAN */
const LEAN_TOOLS = ["read", "grep", "find", "ls", "write", "edit"];
const LEAN_STATES = new Set<string>(["CLARIFY", "DESIGN", "CRITIC", "RESEARCH", "PRD", "PLAN"]);

let testFactory: SessionFactory | null = null;

// ---------- v0.4 结构化输出：submit_result 工具协议（yaml 文本解析的退役路径；双轨灰度缺省 auto） ----------

/** submit_result 工具提交的结果形状（schema 校验后仍防御性收敛——不信任输入的同款纪律）。 */
export interface SubmitResultPayload {
  ok: boolean;
  summary: string;
  artifacts: string[];
  evidence: { command: string; exitCode: number; outputTail: string }[];
}

export const SUBMIT_RESULT_TOOL_NAME = "submit_result";

/** 结果 schema（与 pi-schema 同一 typebox 实例 1.3.27）：字段类型/形状在参数校验层即被拒——
 *  此前 yaml 手写解析器的引号去壳/块标量类回归（⑲⑳）从协议层消失；evidence 纪律随 description 进系统提示。
 *  协议迁移不改变不变量：evidence 与真实 bash 执行的交叉校验（契约 4）照常生效。 */
export const SUBMIT_RESULT_SCHEMA = Type.Object(
  {
    ok: Type.Boolean({ description: "本步状态任务是否成功完成" }),
    summary: Type.String({ description: "一句话结论" }),
    artifacts: Type.Array(Type.String(), { description: "本步产物相对路径数组，无则空数组" }),
    evidence: Type.Array(
      Type.Object({
        command: Type.String({ description: "本步用 bash 真实逐条执行的命令（用 read 查看文件不算执行；探索性复合命令不要写进 evidence）" }),
        exitCode: Type.Integer({ description: "该命令的真实 exit code" }),
        outputTail: Type.String({ description: "末尾输出摘录" }),
      }),
      { description: "evidence 只能包含本步真实逐条执行的命令" },
    ),
  },
  { additionalProperties: false },
);

type PiModule = typeof import("@earendil-works/pi-coding-agent");

/** submit_result 工具定义（经 pi.defineTool 保证 TSchema 类型同一性；每会话实例闭包捕获）。 */
export function createSubmitResultTool(pi: PiModule, onSubmit: (payload: SubmitResultPayload) => void) {
  return pi.defineTool({
    name: SUBMIT_RESULT_TOOL_NAME,
    label: "步骤结果",
    description:
      "提交本步骤的结果（唯一结果出口，完成后调用一次）：ok=本步状态任务是否成功；summary=一句话结论；artifacts=本步产物相对路径数组；evidence=本步用 bash 真实逐条执行的命令证据（read 查看文件不算执行）",
    parameters: SUBMIT_RESULT_SCHEMA,
    execute: async (_toolCallId, params) => {
      onSubmit(params as SubmitResultPayload);
      return { content: [{ type: "text", text: "已记录，本步结束" }], details: undefined };
    },
  });
}

/** 工具载荷 → StepResult（纯函数测试面）。 */
export function submitResultToStepResult(p: SubmitResultPayload): StepResult {
  return {
    ok: p.ok === true,
    summary: typeof p.summary === "string" && p.summary.trim() ? p.summary.trim() : "（无摘要）",
    artifacts: Array.isArray(p.artifacts) ? p.artifacts.filter((a): a is string => typeof a === "string") : [],
    evidence: Array.isArray(p.evidence)
      ? p.evidence.filter((e) => e && typeof e.command === "string").map((e) => ({ command: e.command, exitCode: e.exitCode, outputTail: typeof e.outputTail === "string" ? e.outputTail : "" }))
      : [],
    protocol: "tool",
  };
}

/** 测试注入：替换会话工厂；传 null 还原真实工厂。 */
export function setSessionFactoryForTest(f: SessionFactory | null): void {
  testFactory = f;
}

/** 构建 pi 资源装载器：扩展三层发现 + 内联/额外路径（导出供测试与定制）。 */
export async function buildResourceLoader(opts: {
  cwd: string;
  agentDir: string;
  extensionFactories?: InlineExtension[];
  additionalExtensionPaths?: string[];
}) {
  const pi = await loadPi();
  return new pi.DefaultResourceLoader({
    cwd: opts.cwd,
    agentDir: opts.agentDir,
    ...(opts.extensionFactories?.length ? { extensionFactories: opts.extensionFactories } : {}),
    ...(opts.additionalExtensionPaths?.length ? { additionalExtensionPaths: opts.additionalExtensionPaths } : {}),
  });
}

let piModule: typeof import("@earendil-works/pi-coding-agent") | null = null;
async function loadPi(): Promise<typeof import("@earendil-works/pi-coding-agent")> {
  piModule ??= await import("@earendil-works/pi-coding-agent");
  return piModule;
}

/** T38/F8：把 "prov/model-id" 解析为 Model 对象（失败/缺省返回 undefined，回落全局默认）——路由小模型复用 StepRunner 的 ModelRuntime 缓存 */
export async function resolveCliModelSafe(model?: string): Promise<unknown | undefined> {
  if (!model) return undefined;
  try {
    const pi = await loadPi();
    const rt = await getModelRuntime(pi, pi.getAgentDir());
    const resolved = pi.resolveCliModel({ cliModel: model, modelRuntime: rt as never });
    return resolved.model ?? undefined;
  } catch {
    return undefined; // 解析失败回落全局默认（与真实工厂同策略）
  }
}

// ModelRuntime 按 agentDir 缓存（读盘/auth 冷启动只做一次；进程内模型目录变更罕见，重启生效）
const modelRuntimeCache = new Map<string, unknown>();
async function getModelRuntime(pi: typeof import("@earendil-works/pi-coding-agent"), agentDir: string): Promise<unknown> {
  const hit = modelRuntimeCache.get(agentDir);
  if (hit) return hit;
  const rt = await pi.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
  modelRuntimeCache.set(agentDir, rt);
  return rt;
}

/**
 * P2/#3：services（含资源装载三层扩展发现/设置读盘）按 key 缓存——Promise 级去重（同 key 并发只建一次，
 * 长 run 的多 step 冷启动只付首次）；失败驱逐不缓存，下次重试。会话仍每 step 新建（上下文隔离不变）。
 */
export function cachedServices<T>(cache: Map<string, Promise<T>>, key: string, create: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  const p = create().catch((e: unknown) => {
    cache.delete(key);
    throw e;
  });
  cache.set(key, p);
  return p;
}

function buildSessionFactory(runnerOpts: { persistStepSessions?: boolean } = {}): SessionFactory {
  // 每 factory 实例独立缓存（createPiStepRunner 每 runner 建一个）：不同 bootstrap 的内联扩展集不共享 services（防扩展污染）
  const servicesCache = new Map<string, Promise<unknown>>();
  return async (opts) => {
  // services 化：modelRuntime 可按角色解析 Model 对象（契约 16）；会话仍持久（genpi 数据根）供审计
  // T39：codemode 工具（沙箱脚本，嵌套工具调用不进上下文）——SDK 会话默认连注册都没有（builtin 装载是
  // CLI 路径待遇，defaultActive:false）；genpi 显式装载+激活：IMPLEMENT/DEBUG 批量机械操作省 token 降 compaction。
  // 零新依赖：createCodemodeExtension 从已依赖的包根导出；嵌套调用走同一工具管道，tool_execution_* 事件
  // 照发（实测形状见 step-runner 测试⑮）——契约 4 证据交叉校验与恒真式审计对脚本内命令同样生效。
  const pi = await loadPi();
  const cacheKey = `${opts.cwd}::${(opts.additionalExtensionPaths ?? []).join(",")}::${opts.extensions?.length ?? 0}`;
  const services = (await cachedServices(servicesCache, cacheKey, async () =>
    pi.createAgentSessionServices({
      cwd: opts.cwd,
      agentDir: pi.getAgentDir(),
      modelRuntime: (await getModelRuntime(pi, pi.getAgentDir())) as never, // 缓存：每 step 不再冷启动读盘
      resourceLoaderOptions: {
        extensionFactories: [pi.createCodemodeExtension(), ...(opts.extensions ?? [])],
        ...(opts.additionalExtensionPaths?.length ? { additionalExtensionPaths: opts.additionalExtensionPaths } : {}),
      },
    }),
  )) as Awaited<ReturnType<typeof pi.createAgentSessionServices>>;
  let model: unknown;
  if (opts.model) {
    const resolved = pi.resolveCliModel({ cliModel: opts.model, modelRuntime: services.modelRuntime });
    model = resolved.model; // 解析失败/无凭证回落全局默认
  }
  // v0.4 结构化输出：submit_result 每会话实例闭包捕获（customTools 是会话级选项，不进 services 缓存——
  // 同 cwd 共享 services 时各会话各持一份工具实例，捕获互不串扰；共享会话 sessionKey 的跨步清场由 run() 在 prompt 前调 clear）
  let captured: SubmitResultPayload | undefined;
  const customTools = opts.submitTool ? [createSubmitResultTool(pi, (p) => { captured = p; })] : undefined;
  const { session } = await pi.createAgentSessionFromServices({
    services,
    // 持久化可关（自审四遍）：缺省沿用「供审计」落盘；persistStepSessions=false 用内存会话——genpi 自身从不读转录
    // （/genpi log 读 phase-history），无消费方的持久化是纯磁盘成本；审计靠台账，sessionId 索引不受影响
    sessionManager: runnerOpts.persistStepSessions === false ? pi.SessionManager.inMemory() : pi.SessionManager.create(opts.cwd),
    ...(model ? { model: model as never } : {}),
    ...(customTools ? { customTools } : {}),
  });
  // T39：注册是 defaultActive:false——显式激活（增量，不动其余工具集）
  session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
  // SAFETY: SDK AgentSession 结构满足 SessionLike（prompt/subscribe/getLastAssistantText/dispose/abort），
  // 历史验证于 step-runner 测试——双 cast 仅抹平 SDK 类型参数差异，运行时形状一致。
  // sessionId 经 sessionManager 暴露（AgentSession 无 id 属性）——收进 StepResult 供引擎落 run.sessionIds（审计索引）
  return Object.assign(session as unknown as SessionLike, {
    getSessionId: () => session.sessionManager.getSessionId(),
    ...(opts.submitTool
      ? {
          getCapturedSubmitResult: () => captured,
          clearCapturedSubmitResult: () => {
            captured = undefined;
          },
        }
      : {}),
  });
  };
}

// 真实工厂由 createPiStepRunner 每 runner 实例化（services 缓存随 runner 生命周期，不跨 runner 共享）

export interface PiStepRunnerOptions {
  model?: string;
  /** 契约 16（扩展·节点角色化）：按角色指定模型，缺省回落 defaultModel/model/全局默认 */
  models?: Partial<Record<StepRole, string>>;
  /** 按角色推理档位（契约 16 扩展·思考过程旋钮）：缺省跟随 settings 全局档位（现状不变）；SDK 按模型能力 clamp */
  thinkingLevels?: Partial<Record<StepRole, ThinkingLevel>>;
  /** 步骤会话工具集（契约 48）：lean=文档态只挂 read/grep/find/ls/write/edit（砍工具文档大头）；缺省 full 全集 */
  stepTools?: "full" | "lean";
  /** 会话当前模型解析器（如跟随交互会话 /model 切换）；优先于 model，低于角色配置 */
  defaultModel?: () => string | undefined;
  onSessionId?: (id: string) => void;
  /** 步骤会话转录持久化（自审四遍）：缺省 true（既有「供审计」承诺，每步一文件）；false 用内存会话——索引照常、零磁盘增长 */
  persistStepSessions?: boolean;
  /** 内联 pi 扩展（每 step 会话生效）。 */
  extensions?: InlineExtension[];
  /** 额外扩展文件路径（此外仍有三层自动发现）。 */
  additionalExtensionPaths?: string[];
  /** 步骤结果协议（v0.4 结构化输出）：yaml=旧行为（末尾 yaml 块文本解析）；tool/auto=注册 submit_result 工具，
   *  提示工具提交，模型未调工具时回退 yaml 解析（同一语义两种承载，不新增故障面）。缺省 auto。 */
  resultProtocol?: "tool" | "yaml" | "auto";
}

export function createPiStepRunner(opts: PiStepRunnerOptions = {}): StepRunner {
  const ownFactory = buildSessionFactory({ persistStepSessions: opts.persistStepSessions }); // 每 runner 独立：services 缓存随 runner 生命周期，不跨 runner 共享（自审修正）
  // v0.4 结果协议：yaml=纯文本解析（工具不注册）；tool/auto=注册 submit_result（提示工具提交，未捕获时回退 yaml 解析）
  const toolProtocol = opts.resultProtocol !== "yaml";
  let active: SessionLike | null = null;
  let aborting = false;
  // 契约 47：sessionKey → 共享会话缓存（LRU 封顶 4，防长驻进程内存膨胀；淘汰即 dispose）
  const sessionCache = new Map<string, SessionLike>();
  return {
    abort() {
      if (!active) return;
      aborting = true;
      active.abort?.();
    },
    /** 回合内直注（交互升级）：仅活跃步流式期注入；其余情形 false 交引擎落边界队列（契约 13 兜底）。
     *  非流式期调 sendUserMessage 会误开新回合——isStreaming 是唯一的闸门，必须先查后发。 */
    trySteer(text: string): boolean {
      const session = active;
      if (!session?.isStreaming || !session.sendUserMessage) return false;
      void session.sendUserMessage(text, { deliverAs: "steer" }).catch(() => {}); // 投递失败不致命：边界队列仍有兜底
      return true;
    },
    async run(spec: StepSpec, onEvent: (e: StepEvent) => void): Promise<StepResult> {
      aborting = false;
      const factory = testFactory ?? ownFactory;
      let session: SessionLike | undefined = spec.sessionKey ? sessionCache.get(spec.sessionKey) : undefined;
      if (!session) {
        session = await factory({
          cwd: spec.workingDir,
          model: (spec.role && opts.models?.[spec.role]) || opts.defaultModel?.() || opts.model,
          extensions: opts.extensions,
          additionalExtensionPaths: opts.additionalExtensionPaths,
          thinkingLevel: (spec.role && opts.thinkingLevels?.[spec.role]) || undefined,
          tools: opts.stepTools === "lean" && LEAN_STATES.has(spec.state) ? LEAN_TOOLS : undefined,
          submitTool: toolProtocol,
        });
        if (spec.sessionKey) {
          sessionCache.set(spec.sessionKey, session);
          if (sessionCache.size > 4) {
            const oldest = sessionCache.keys().next().value as string;
            sessionCache.get(oldest)?.dispose?.();
            sessionCache.delete(oldest);
          }
        }
      }
      active = session;
      // 竞态自愈：trySteer 的 isStreaming 检查与 prompt 收尾之间的微秒窗口若误触发孤儿回合
      //（sendUserMessage 非流式路径会开新回合），共享会话（sessionKey）的下一步 prompt() 将撞
      // "Agent is already processing"。入口检测到残留流式即清场：清队 + abort + 有界等待归零。
      if (session.isStreaming) {
        session.clearQueue?.();
        session.abort?.();
        for (let i = 0; session.isStreaming && i < 20; i++) await new Promise((r) => setTimeout(r, 100));
      }
      // 真实 bash 执行记录（机器证据源，契约 4）+ token 用量聚合（T38/D6：message_end.assistant.usage）
      const toolCalls = new Map<string, { command?: string; exitCode?: number; outputTail?: string }>();
      let usageIn = 0;
      let usageOut = 0;
      try {
        if (session.id) opts.onSessionId?.(session.id);
        const unsub = session.subscribe((ev) => {
          const e = ev as {
            type?: string;
            toolCallId?: string;
            toolName?: string;
            isError?: boolean;
            args?: { command?: string };
            result?: { exitCode?: number; output?: string; outputTail?: string; structuredContent?: { exit_code?: number; output?: string } };
            assistantMessageEvent?: {
              type?: string;
              delta?: string;
              toolCall?: { name?: string; arguments?: unknown };
            };
          };
          // 机器证据源（契约 4）：bash 真实执行记录（含 codemode 嵌套调用——同管道同事件形状，带 parentToolCallId）
          // 契约 29：每个工具执行的开始/结束另发 tool_start/tool_end（pi 事件形状不外泄；TUI 不消费，ACP 映射 tool_call）
          if (e.type === "tool_execution_start" && e.toolCallId) {
            onEvent({ type: "tool_start", id: e.toolCallId, name: e.toolName ?? "tool", args: e.args });
            if (e.toolName === "bash" && e.args?.command) toolCalls.set(e.toolCallId, { command: e.args.command });
          } else if (e.type === "tool_execution_end" && e.toolCallId) {
            onEvent({ type: "tool_end", id: e.toolCallId, name: e.toolName ?? "tool", isError: Boolean(e.isError), result: e.result });
            const prev = toolCalls.get(e.toolCallId);
            if (prev) {
              const { exitCode, output } = bashExecResult(e.result); // P1/#1：真实形状在 structuredContent.exit_code
              if (typeof exitCode === "number") {
                prev.exitCode = exitCode;
                prev.outputTail = (output ?? "").split("\n").slice(-3).join("\n").slice(0, 200);
              }
            }
          } else if (e.type === "message_update" && e.assistantMessageEvent) {
            const ae = e.assistantMessageEvent;
            if (ae.type === "text_delta" && ae.delta) onEvent({ type: "text", delta: ae.delta });
            else if (ae.type === "thinking_delta" && ae.delta) onEvent({ type: "thinking", delta: ae.delta });
            else if (ae.type === "toolcall_end" && ae.toolCall) {
              onEvent({ type: "tool", name: ae.toolCall.name ?? "tool", detail: toolDetail(ae.toolCall.arguments) });
            }
          } else if (e.type === "message_end") {
            const msg = (e as { message?: { role?: string; usage?: { input?: number; output?: number } } }).message;
            if (msg?.role === "assistant" && msg.usage) {
              usageIn += msg.usage.input ?? 0;
              usageOut += msg.usage.output ?? 0;
            }
          }
        });
        let text = "";
        try {
          // 共享会话（sessionKey）跨步清场：上一步的 submit_result 捕获必须丢弃——否则下一步模型未调工具时会误消费旧结果
          if (toolProtocol) session.clearCapturedSubmitResult?.();
          await session.prompt(composePrompt(spec, toolProtocol ? "tool" : "yaml"));
        } catch (e) {
          if (aborting) {
            // 契约 19：用户中断不扣 budget，run 转 stopped 可续跑
            return { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] };
          }
          throw e;
        } finally {
          unsub();
        }
        // pi 的 abort 不一定抛 AbortError——也可能让 prompt() 正常 resolve（优雅中止回合）。
        // resolve 后同样要认中断标志：等首 token 窗口中断时还没有 assistant 消息，
        // getLastAssistantText()=undefined，旧代码直接进 extractQuestions(undefined).split 抛
        // TypeError（被上层 catch 显示成 ⚠，ESC 中断回归的根因）
        if (aborting) {
          return { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] };
        }
        text = session.getLastAssistantText() ?? ""; // 无 assistant 文本（极早期中断等）按空处理：优雅 fail 而非崩
        for (const q of extractQuestions(text)) onEvent({ type: "question", text: q });
        // v0.4 结果协议：首选 submit_result 工具捕获；未捕获（模型不支持工具/忘了调）回退 yaml 文本解析——
        // 同一语义两种承载，协议实际形态落 StepResult.protocol（引擎入 phase-history，fallback 率可观测）
        const captured = toolProtocol ? session.getCapturedSubmitResult?.() : undefined;
        const parsed = { ...(captured ? submitResultToStepResult(captured) : parseResult(text)), protocol: (captured ? "tool" : "yaml") as "tool" | "yaml" };
        const usage = usageIn + usageOut > 0 ? { input: usageIn, output: usageOut } : undefined;
        // T38/A2：自报产物存在性机器校验（两阶段 done 产物侧）——缺失即 fail，不进门禁
        const artCheck = checkArtifacts(parsed.artifacts, spec.artifactRoots ?? [spec.workingDir]);
        // 契约 4（v1.6）+ T38/A1：自报证据与真实执行交叉校验（含复合运算符审计与 pinned 验收覆盖）
        const real: CommandEvidence[] = [...toolCalls.values()]
          .filter((t): t is { command: string; exitCode: number; outputTail?: string } => typeof t.command === "string" && typeof t.exitCode === "number")
          .map((t) => ({ command: t.command, exitCode: t.exitCode, outputTail: t.outputTail ?? "" }));
        const check = crossCheckEvidence(parsed.evidence, real, spec.state, spec.verifyCommands);
        const usageFields = usage ? { usage } : {};
        // sessionId：每步 pi 会话的审计索引（转录持久于 ~/.genpi/sessions）——正常完成路径均携带；中断路径无转录价值不携带
        const sid = session.getSessionId?.() ?? session.id;
        const sidFields = sid ? { sessionId: sid } : {};
        if (!artCheck.ok) return { ...parsed, ok: false, summary: `${parsed.summary}｜⚠ ${artCheck.note}`, ...usageFields, ...sidFields };
        if (!check.ok) return { ...parsed, ok: false, summary: `${parsed.summary}｜⚠ ${check.note}`, ...usageFields, ...sidFields };
        return { ...parsed, ...usageFields, ...sidFields };
      } finally {
        active = null;
        aborting = false;
        session.dispose();
      }
    },
  };
}

const normCmd = (c: string): string => c.trim().replace(/\s+/g, " ");

/**
 * 从 tool_execution_end.result 提取 bash 的 exitCode/output（真实 SDK 形状钉子，P1/#1）：
 * 实测（含 codemode 嵌套调用，同经 runToolCall 管道）exitCode 在 result.structuredContent.exit_code
 * （snake_case），不在顶层——旧代码读 e.result.exitCode 恒 undefined，真实证据从未被采集（mock 同形未繁觉）。
 * 兼容旧顶层字段（exitCode/output/outputTail）以防 SDK 形状演进。
 */
export function bashExecResult(result: unknown): { exitCode?: number; output?: string } {
  const r = result as
    | { exitCode?: number; output?: string; outputTail?: string; structuredContent?: { exit_code?: number; output?: string } }
    | undefined;
  if (!r) return {};
  const sc = r.structuredContent;
  let exitCode: number | undefined;
  if (typeof r.exitCode === "number") exitCode = r.exitCode;
  else if (typeof sc?.exit_code === "number") exitCode = sc.exit_code;
  let output: string | undefined;
  if (typeof sc?.output === "string") output = sc.output;
  else if (typeof r.output === "string") output = r.output;
  else if (typeof r.outputTail === "string") output = r.outputTail;
  const out: { exitCode?: number; output?: string } = {};
  if (exitCode !== undefined) out.exitCode = exitCode;
  if (output !== undefined) out.output = output;
  return out;
}

/** 管道末段可断言命令（exit code 有意义）：放行——如 `cat f | grep -q x` 是合法验收；
 * 其余末段（head/tail/tee/wc/sort 等恒 0 变换器）取变换器退出码，掩掉上游失败——仍拒。 */
const PIPE_ASSERTIVE_TAIL = /^(grep|egrep|fgrep|rg|test|\[|\[\[|diff|cmp|jq|awk|python3?|node|ruby|perl|sh|bash|zsh|deno|bun)\b/;

/**
 * 恒真式/平凡命令审计（T38/A1① + 证据强制 II + E2E 反馈 v2，纯函数）：能抹掉真实退出码的命令一律拒绝。
 * 拒绝：`||`、`;`、换行、`$(...)`、反引号、行首 `!` 取反、末尾单 `&` 后台、平凡命令（`true`/`:`/`pwd`/`exit 0`/`echo …`）、
 * 管道末段是恒 0 变换器（head/tail/tee/wc/sort 等——掩上游失败）。
 * 放行：`&&`、重定向、`2>&1`、**末段可断言的管道**（grep/test/diff/jq/awk…——`cat f | grep -q x` 是合法验收，
 * E2E 实测模型自然写法，v1 一刀切拒管道致 VERIFY 无法通过烧尽预算）、`set -o pipefail && ` 前缀任意管道。
 */
export function masksExitCode(cmd: string): boolean {
  const c = cmd.trim();
  if (c.startsWith("!")) return true;
  if (/[\n;]/.test(c)) return true;
  if (c.includes("$(") || c.includes("`")) {
    // E2E 反馈 v3：`test "$(cmd)" = "expected"` 是合法内容断言——test 退出码即断言结果，
    // 替换目标失败会传染（空串≠期望）；仅放行 test/[ 包裹形态，其余 $()（结果被忽略/回显）仍拒
    return !/^(test|\[\[?\s)/.test(c);
  }
  if (/(^|[^&])&(?=\s|$)/.test(c)) return true;
  if (c.includes("|")) {
    if (c.includes("||")) return true;
    if (/^set -o pipefail && /.test(c)) return false; // 显式 pipefail 前缀：任意管道放行
    const segments = c.split("|").map((s) => s.trim()).filter(Boolean);
    const tail = segments.at(-1) ?? "";
    return !PIPE_ASSERTIVE_TAIL.test(tail); // 末段断言→放行；末段变换器（恒 0）→拒
  }
  if (/^(true|:|pwd|exit( 0)?)$/i.test(c)) return true; // 平凡命令：恒 exit 0，验收语义为空
  if (/^echo(\s|$)/i.test(c)) return true;
  return false;
}

/**
 * 产物存在性校验（T38/A2 + 非空补强，纯函数）：自报 artifacts 逐个在解析根（绝对路径直接查）下
 * 存在且非空，缺失/空文件即 fail——空 design.md 多为写入失败残留，不该进门禁。
 */
export function checkArtifacts(artifacts: string[], roots: string[]): { ok: boolean; note?: string } {
  const missing: string[] = [];
  const present = (p: string): boolean => {
    try {
      return existsSync(p) && statSync(p).size > 0;
    } catch {
      return false;
    }
  };
  for (const a of artifacts) {
    const hit = isAbsolute(a) ? present(a) : roots.some((r) => present(join(r, a)));
    if (!hit) missing.push(a);
  }
  if (missing.length === 0) return { ok: true };
  const shown = missing.slice(0, 3).join("、");
  return { ok: false, note: `自报产物不存在或为空（两阶段 done 产物侧校验）：${shown}${missing.length > 3 ? ` 等 ${missing.length} 项` : ""}` };
}

/**
 * 证据交叉校验（契约 4，纯函数）：
 * - 自报命令与真实执行（同命令取最近一次）exitCode 不符 → fail（伪造证据）
 * - VERIFY 态自报命令含恒真式构造 → fail（T38/A1①：`npm test || true` 骗过交叉校验的洞）
 * - VERIFY 态固定验收命令（pinned，来自 tasks.md）必须被自报且真实执行 exit 0 → 否则 fail（T38/A1②）
 * - VERIFY 态自报命令无真实执行对应 → fail（无法机器复核）
 * - 非验证态（调研/设计等）无对应则放行（可能引用早前会话或只读操作）
 */
export function crossCheckEvidence(
  claimed: CommandEvidence[],
  real: CommandEvidence[],
  state: StateId,
  pinned?: string[],
): { ok: boolean; note?: string } {
  if (claimed.length === 0 && !(state === "VERIFY" && pinned?.length)) return { ok: true };
  // E2E 反馈 v3：模型常以 `cd 路径 && 命令` 链式执行、自报裸命令——claimed 与真实命令相等，
  // 或与真实命令任一 && 段精确相等，即视为对应执行（退出码比对链整体：链断则整体非 0，伪造仍 mismatch）
  const matchesClaim = (claimed: string, realCmd: string): boolean => {
    const cc = normCmd(claimed);
    const rc = normCmd(realCmd);
    if (rc === cc) return true;
    return rc.split(" && ").some((seg) => seg === cc);
  };
  if (state === "VERIFY") {
    for (const c of claimed) {
      if (masksExitCode(c.command)) return { ok: false, note: `验证命令含恒真式构造（拒绝）：${c.command}` };
    }
    // P3/#5：格式完整性先行——缺 exitCode 直接报格式问题（模型结果块残缺），
    // 而非误导性的「证据与真实执行不符」（NaN/undefined 比较永不相等的下游症状）
    for (const c of claimed) {
      if (typeof (c as { exitCode?: number }).exitCode !== "number") {
        return { ok: false, note: `自报证据缺 exitCode 字段（结果块格式不完整）：${c.command}` };
      }
    }
    for (const p of pinned ?? []) {
      const r = real.findLast((x) => matchesClaim(p, x.command));
      if (!r) return { ok: false, note: `固定验收命令未真实执行：${p}` };
      if (r.exitCode !== 0) return { ok: false, note: `固定验收命令未通过（exit ${r.exitCode}）：${p}` };
    }
  }
  for (const c of claimed) {
    const r = real.findLast((x) => matchesClaim(c.command, x.command));
    if (!r) {
      if (state === "VERIFY") return { ok: false, note: `证据无法机器复核（未见真实执行）：${c.command}` };
      continue;
    }
    if (r.exitCode !== c.exitCode) {
      return { ok: false, note: `证据与真实执行不符：${c.command} 自报 exit ${c.exitCode}，实际 ${r.exitCode}` };
    }
  }
  return { ok: true };
}

/** 工具调用人读摘要：bash→命令；read/write/edit→路径；其余取首个字符串字段或 JSON 截断。 */
export function toolDetail(args: unknown): string {
  if (args == null || typeof args !== "object") return String(args ?? "").slice(0, 80);
  const a = args as Record<string, unknown>;
  for (const key of ["command", "path", "file_path", "url", "pattern", "query"]) {
    const v = a[key];
    if (typeof v === "string" && v) return v.length > 80 ? `${v.slice(0, 80)}…` : v;
  }
  const s = JSON.stringify(a);
  return s.length > 80 ? `${s.slice(0, 80)}…` : (s ?? "");
}

/** prompt 组装：常驻约束 + 方法论 + 状态任务 + 结构化输出要求。 */
export function composePrompt(spec: StepSpec, protocol: "tool" | "yaml" = "yaml"): string {
  const yamlExample = [
    "```yaml",
    "ok: true   # 或 false",
    "summary: 一句话结论",
    'artifacts: ["design.md"]   # 本步产物相对路径，无则 []',
    "evidence:",
    "  - command: npm test",
    "    exitCode: 0",
    "    outputTail: 末尾输出摘录",
    "```",
  ];
  // v0.4 结构化输出：tool 协议首选 submit_result 工具（schema 校验）；yaml 块保留为不可调工具时的回退承载（双轨灰度）
  const resultReq = protocol === "yaml"
    ? ["完成后必须以如下 yaml 代码块结尾（最后一块、三个反引号包裹）：", ...yamlExample]
    : [
        "完成后必须调用 submit_result 工具提交结果：ok（本步状态任务是否成功）/ summary（一句话结论）/ artifacts（本步产物相对路径数组，无则 []）/ evidence（本步用 bash 真实逐条执行的命令证据——read 查看文件不算执行；每条含 command/exitCode/outputTail）。",
        "若无法调用工具，则以如下 yaml 代码块结尾（最后一块、三个反引号包裹）：",
        ...yamlExample,
      ];
  return [
    spec.preamble,
    ...spec.methodology.map((m) => `---\n${m}`),
    `# 当前任务\n${spec.instruction}`,
    [...resultReq, "需要向用户提问时，用单独一行并以 ❓ 开头。"].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** 列表行（T40）：❓ 引导句后的模板/选项体——checkbox/无序/有序列表项。 */
const LIST_LINE = /^\s*(?:[-*+]\s|\d+[.)]\s|\[[ xX]\])/;

/**
 * 提取问题块（T40 块修复）：❓ 行 + 紧随的列表行为同一问题（多行体）。
 * 背景：模型常把「勾选模板」写在 ❓ 引导句下方（多行 checkbox 列表）；旧版只取 ❓ 行，
 * 模板本体丢失——加上 T26 叙事不归档与 ask() 的 endStreamWidget，用户只看到孤零引导句，
 * 无从作答。规则：吸收紧跟 ❓ 的列表行；允许空行分隔的松散列表（空行后仍是列表项则继续）；
 * 非问题区的普通列表不受影响（吸收仅从 ❓ 行开始）。
 */
export function extractQuestions(text: string): string[] {
  const lines = text.split("\n");
  const qs: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim().startsWith("❓")) {
      i++;
      continue;
    }
    const block = [line.trim().replace(/^❓\s*/, "")];
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j]!;
      if (LIST_LINE.test(l)) {
        block.push(l.trim());
        j++;
        continue;
      }
      if (l.trim() === "" && LIST_LINE.test(lines[j + 1] ?? "")) {
        j++; // 松散列表：空行分隔的列表项继续吸收
        continue;
      }
      break;
    }
    qs.push(block.join("\n"));
    i = j;
  }
  return qs;
}

/** 结果块标量去壳（受限 YAML 子集）：成对 '…' / "…" → 取内文（'' 与 \" 为转义引号）；裸标量 → 去行尾 ` #…` 注释
 *  （YAML 语义：裸标量中空白后的 # 即注释起点）。缺此步则合法引号形态的 command 与真实执行串对不上，且
 *  `'test "$(…)"` 进不了 masksExitCode 的 test 白名单——被误判恒真式（DEBUG 回归 ⑲）。 */
function yamlScalar(v: string): string {
  const s = v.trim();
  const single = s.match(/^'((?:[^']|'')*)'/);
  if (single) return single[1].replace(/''/g, "'");
  const dbl = s.match(/^"((?:[^"\\]|\\.)*)"/);
  if (dbl) return dbl[1].replace(/\\(["\\])/g, "$1");
  return s.replace(/\s+#.*$/, "").trim();
}

/** 解析末尾 yaml 结果块（受限子集手写解析，避免引入 yaml 依赖）。
 *  块标量（DEBUG 回归 ⑳）：`command:` / `outputTail:` 值为 `|`/`|-`/`|+`/`>`/`>-`/`>+` 时，收集缩进深于 key 的
 *  后续行——按最小公共缩进去壳，literal 按行连接、folded 段内换行折叠为空格；否则指示符本身会被当成命令字面量，
 *  被 masksExitCode 的 `|` 分支误判恒真式（20261227-1414 升级 run VERIFY 假失败→14min debug 实测）。 */
export function parseResult(text: string): StepResult {
  const blocks = [...text.matchAll(/```yaml\r?\n([\s\S]*?)```/g)];
  if (blocks.length === 0) {
    return { ok: false, summary: `无法解析结果块：${text.slice(0, 200)}`, artifacts: [], evidence: [] };
  }
  const body = blocks.at(-1)![1];
  const lines = body.split("\n");
  const result: StepResult = { ok: false, summary: "", artifacts: [], evidence: [] };
  let inEvidence = false;
  let cur: { command?: string; exitCode?: number; outputTail?: string } | null = null;
  let block: { field: "command" | "outputTail"; folded: boolean; keyIndent: number; lines: string[] } | null = null;
  const finishBlock = () => {
    if (!block || !cur) {
      block = null;
      return;
    }
    const { field, folded, lines: collected } = block;
    block = null;
    const nonEmpty = collected.filter((l) => l.trim() !== "");
    if (nonEmpty.length === 0) {
      cur[field] = "";
      return;
    }
    const minIndent = Math.min(...nonEmpty.map((l) => l.length - l.trimStart().length));
    const stripped = collected.map((l) => (l.trim() === "" ? "" : l.slice(minIndent)));
    while (stripped.length > 0 && stripped[0] === "") stripped.shift(); // clip：块内容前的空行丢弃
    while (stripped.length > 0 && stripped.at(-1) === "") stripped.pop(); // clip：块尾空行丢弃
    cur[field] = folded
      ? stripped
          .join("\n")
          .split(/\n{2,}/)
          .map((p) => p.replace(/\n/g, " "))
          .join("\n") // folded：段内换行→空格，空行保留为段界
      : stripped.join("\n");
  };
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const m = (re: RegExp) => line.match(re);
    if (block) {
      if (line.trim() === "") {
        block.lines.push("");
        continue;
      }
      if (line.length - line.trimStart().length > block.keyIndent) {
        block.lines.push(line);
        continue;
      }
      finishBlock(); // 缩进回落 = 块结束，本行（exitCode/下一项）落回常规解析
    }
    if (m(/^ok:\s*(\S+)/)) {
      result.ok = m(/^ok:\s*(\S+)/)![1].startsWith("true");
      inEvidence = false;
    } else if (m(/^summary:\s*(.*)$/)) {
      result.summary = m(/^summary:\s*(.*)$/)![1].trim();
      inEvidence = false;
    } else if (m(/^artifacts:\s*\[(.*)\]$/)) {
      result.artifacts = (m(/^artifacts:\s*\[(.*)\]$/)![1].match(/"([^"]*)"/g) ?? []).map((s) => s.slice(1, -1));
      inEvidence = false;
    } else if (m(/^artifacts:\s*$/)) {
      inEvidence = false;
    } else if (m(/^\s*-\s+"?([^"#]*)"?\s*$/) && !inEvidence) {
      result.artifacts.push(m(/^\s*-\s+"?([^"#]*)"?\s*$/)![1].trim());
    } else if (m(/^evidence:\s*$/)) {
      inEvidence = true;
    } else if (inEvidence && m(/^\s*-\s+command:\s*(.*)$/)) {
      const v = m(/^\s*-\s+command:\s*(.*)$/)![1];
      const indicator = v.match(/^([|>][+-]?)\s*$/);
      if (cur) result.evidence.push(cur as { command: string; exitCode: number; outputTail: string });
      if (indicator) {
        cur = { command: "" };
        block = { field: "command", folded: indicator[1]![0] === ">", keyIndent: line.indexOf("command"), lines: [] };
      } else {
        cur = { command: yamlScalar(v) };
      }
    } else if (cur && m(/^\s+exitCode:\s*(-?\d+)/)) {
      cur.exitCode = Number(m(/^\s+exitCode:\s*(-?\d+)/)![1]);
    } else if (cur && m(/^\s+outputTail:\s*(.*)$/)) {
      const v = m(/^\s+outputTail:\s*(.*)$/)![1];
      const indicator = v.match(/^([|>][+-]?)\s*$/);
      if (indicator) {
        block = { field: "outputTail", folded: indicator[1]![0] === ">", keyIndent: line.indexOf("outputTail"), lines: [] };
      } else {
        cur.outputTail = v.trim();
      }
    }
  }
  finishBlock();
  if (cur && cur.command) result.evidence.push(cur as { command: string; exitCode: number; outputTail: string });
  if (result.summary === "") result.summary = text.slice(0, 200);
  return result;
}
