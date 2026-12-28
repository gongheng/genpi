// TUI 应用层：直接嵌入 pi 的 InteractiveMode（真 pi TUI：编辑器/footer/主题/模型切换/会话持久化），
// genpi 以编排扩展接入：input 事件接管用户输入（分流：答题 > 门禁 > 新循环 > steering），
// sendMessage 显示进度，ui.select 模态门禁（机器强制），setStatus footer 常显状态机位置。
// headless LoopEngine 与全部契约（worktree 隔离/预算/台账/门禁）原样保留。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Box, Markdown, matchesKey } from "@earendil-works/pi-tui";
import pkg from "../../package.json" with { type: "json" };
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { EngineEvent, GateDecision, PathId, StepRunner } from "../types";
import { applyDataRoot } from "../config";
import { createGenpiCoreExtension } from "../core/extension";
import { markTuiStarted } from "../safety";
import { bootstrap } from "../engine/bootstrap";
import { isResumable } from "../engine/ledger";
import { addRunToThread, adoptRunArtifacts, createThread, currentThread, migrateAllThreads, readThread, setCurrentThread, threadDir } from "../engine/threads";
import { fmtUsage } from "../engine/loop-engine";
import { RunQueue, type QueuedRequest, type QueuedRoute } from "../engine/queue";
import { UPGRADE_TOOL_NAME, chatToolPolicy, heuristicRoute, isQuestionShaped, parsePrefix, routeRequest } from "../router";
import {
  GATE_PREVIEW_RE,
  GENPI_STOP_RE,
  criticHint, applyDelta, createStepLiveState, cutBoundary, fmtRoute, fmtStepDigest, formatHistoryLines, gateHint, prototypeEntryUrl, renderGateBlock, renderStepLiveView, renderWelcome 
} from "./screens";;
import { fmtRunDetail, isRunPickerCommand, runActionOptions, runPickerItems } from "./run-picker";

export const VERSION = pkg.version; // 单源：package.json（消 dual-maintenance 漂移）

// ---------- 门禁命令解析（纯函数，测试面） ----------

export type GateCommand = { kind: "approve" } | { kind: "request_changes"; note: string } | { kind: "reject" } | { kind: "shelve" } | null;

/** 聊天内门禁命令：a/批准/通过 → 批准；c <意见> → 要求修改；r/终止 → 终止；s/搁置/稍后/暂停 → 搁置（run 转 stopped 可续，交互 P0 第五动词）。其余返回 null。 */
export function parseGateCommand(input: string): { command: GateCommand; hint?: string } {
  const text = input.trim();
  if (/^(a|批准|通过|approve|yes|ok)$/i.test(text)) return { command: { kind: "approve" } };
  if (/^(r|终止|停止|reject|stop)$/i.test(text)) return { command: { kind: "reject" } };
  if (/^(s|shelve|搁置|稍后|暂停)$/i.test(text)) return { command: { kind: "shelve" } };
  const changes = /^(?:c|改|修改)[:：\s]*(.*)$/is.exec(text);
  if (changes) {
    const note = changes[1].trim();
    if (!note) return { command: null, hint: "要求修改请附意见：c <修改意见>" };
    return { command: { kind: "request_changes", note } };
  }
  return { command: null, hint: gateHint() };
}

/** 队列命令解析（契约 33，纯函数，测试面）：/genpi-queue 查看；/genpi-queue drop <序号> 移除。其余 null。 */
export function parseQueueCommand(text: string): { op: "list" } | { op: "drop"; index: number } | null {
  const m = /^\/genpi-queue(?:\s+(drop)\s+(\d+))?$/i.exec(text.trim());
  if (!m) return null;
  return m[1] ? { op: "drop", index: Number(m[2]) } : { op: "list" };
}

// ---------- 输入分流（纯函数，测试面） ----------

export type InputPhase = "idle" | "routing" | "run" | "gate" | "awaiting-answer";

/**
 * ESC 输入判定（纯函数，测试面）：pi-tui matchesKey 同时覆盖 legacy（裸 \x1b）与 Kitty 键盘协议
 * （\x1b[27u 等）——旧版只比裸 \x1b，而 pi 会启用 Kitty 协议（flags=7），在 Kitty/WezTerm/Ghostty/
 * 新版 iTerm 等终端 ESC 完全死键（不中断也无提示的根因）；ctrl+ESC 等修饰组合不误判。
 */
/** input 事件拦截门（纯函数，测试面）：genpi 只接管用户手打（source: "interactive"）。
 * pi 的 prompt() 对所有来源派发 input 事件（1.7.0 首发实测，1.12.0 复核未变）——程序化 sendUserMessage（source: "extension"）若也被拦截，
 * chat 直答会自反馈死循环（beginRun→路由 chat→sendUserMessage→pi 抛回 input→再路由→…路由模型每轮真调，
 * 消息永不被回答，回显堆叠满屏。契约 28）。其余 source（prompt/skill/sdk 等）同为程序化，一律放行。 */
export function shouldInterceptInput(source: string | undefined): boolean {
  return source === "interactive";
}

/**
 * TUI 运行环境缺省（纯函数，env 可注入）：genpi 内嵌自己的 pi，pi 启动期的
 * 「New version … is available. Run pi update」对 genpi 无效（pi update 更新的是独立 pi），
 * 关闭其版本检查；用户显式设置优先（2026-12-06 审查）。
 */
export function applyTuiEnvDefaults(env: NodeJS.ProcessEnv = process.env): void {
  env.PI_SKIP_VERSION_CHECK ??= "1";
}

export function isEscapeInput(data: string): boolean {
  return matchesKey(data, "escape");
}

/**
 * escape 归属判定（纯函数，测试面）：run 相位全程中断——含等首 token/建会话/首个动作是长工具
 * 调用/任务间隙等**无流式窗口**（这些窗口工作真实在进行，旧版仅在 delta 到达后接管，是「按
 * ESC 没反应、一直在工作」的根因）；Q&A 等待期中断挂起问题；其余透传给 pi（保留编辑器 Esc 语义）。
 * 代价：run 相位里编辑器补全菜单的 Esc 关闭会被抢为中断（罕见且可恢复——菜单仍在，重按即可）。
 */
export function escapeAction(phase: InputPhase, hasPendingAnswer: boolean): "abort-step" | "abort-qa" | "pass" {
  if (phase === "run") return "abort-step";
  if (phase === "awaiting-answer" && hasPendingAnswer) return "abort-qa";
  return "pass";
}

/** 决定一段用户输入落到哪里：待答问题 > 门禁命令 > 新循环 > 运行中插话。 */
export function routeUserInput(
  phase: InputPhase,
  currentRunId: string | null,
  input: string,
  hasPendingResume = false,
  chatSticky = false,
  allowQueue = true, // 契约 33：队列目标开关——ACP 前端暂不消费队列（回合结算模型复杂），显式传 false 保持 steering/gate-hint 旧行为
): {
  target: "answer" | "gate" | "gate-hint" | "start" | "steer" | "resume" | "routing-queue" | "chat-continue" | "queue" | "ignore";
  gateCommand?: GateCommand;
  hint?: string;
  /** resume 附属：「继续 <runId>」指定续跑目标（缺省续最新可续 run）——多搁置 run 的 TUI 可见性（交互 P2） */
  resumeId?: string;
} {
  const text = input.trim();
  if (!text) return { target: "ignore" };
  if (phase === "awaiting-answer") return { target: "answer" };
  // 契约 33：运行/门禁期带路径前缀（1-6）的输入 = 明确的新工作需求 → 入队（run 结束后自动接续）——
  // 前缀语义优先（同 splitRoutingBuffer「前缀是用户明确意志」原则），不再被当 steering 文本或门禁提示吞掉；
  // 0 前缀（直答）不在此列：运行期并发投递 pi 会话不安全，维持 steering 现状
  const prefixPath = parsePrefix(text).path;
  if (allowQueue && (phase === "run" || phase === "gate") && prefixPath && prefixPath !== "chat") {
    return { target: "queue" };
  }
  if (phase === "gate") {
    const { command, hint } = parseGateCommand(text);
    if (!command) return { target: "gate-hint", hint };
    return { target: "gate", gateCommand: command };
  }
  // routing 期输入入队（日常手感#1）：等路由那几秒打的字不丢——路由完成后注入
  // （工作路径→steering；chat→followUp 后续消息）
  if (phase === "routing") return { target: "routing-queue" };
  // v1.7：空闲且有未完循环时，「继续」优先于新需求（交互 P2：「继续 <runId>」可指定目标——多搁置 run 不再只见最新）
  const resumeM = /^(继续|continue|resume|续跑)(?:\s+([\w\u4e00-\u9fa5-]+))?$/i.exec(text);
  // 显式带 id 的「继续」不要求 hasPendingResume（新会话从 genpi runs 抄 runId 续跑是合法路径；
  // id 不存在/不可续由 engine.resume 报错上屏）；裸「继续」仍需有挂起循环（否则按新需求路由）
  if (phase === "idle" && !currentRunId && resumeM && (resumeM[2] || hasPendingResume) && !parsePrefix(text).path) {
    return { target: "resume", ...(resumeM[2] ? { resumeId: resumeM[2] } : {}) };
  }
  // 交互v2#3：直答会话中的问句形追问直接续答——省重路由延迟、防「存疑就工作」中途劫持多轮问答
  // （v2.3 偏置已反转为「问答存疑选 chat」，但模型判定仍有概率性，粘性仍是零成本的兜底）；
  // 非问句或带前缀输入照常路由退出（交付动词已被 isQuestionShaped 排除，工作意图不会被困）
  if (phase === "idle" && !currentRunId && chatSticky && !parsePrefix(text).path && isQuestionShaped(text)) {
    return { target: "chat-continue" };
  }
  if (currentRunId) return { target: "steer" };
  return { target: "start" };
}

/** TUI 会话工具策略决策（交互v3 ⑥，纯函数可测）：把「何时切」编码进签名——stage 决定能否切，route 决定切什么。
 *  pre-route 阶段恒 no-op：工作 run/模型路由都在自建会话里跑，不依赖 TUI 会话工具集；路由前「预先恢复」会打开窗口——
 *  直答→追问排队(followUp)→非问句→恢复全集→追问被消费时已是全集，只读护栏被洗白（自审六遍修，八遍补反向验证：
 *  原 ⑩ 只钉决策表，调用位置回退抓不到——现把位置变成契约，pre-route 传 route 也必须 no-op）。 */
export function toolPolicyAtRoute(stage: "pre-route" | "post-route", route?: { path: string }): "readonly" | "restore" | "noop" {
  if (stage === "pre-route" || !route) return "noop"; // 路由结果出来前不切（即使误传 route）
  return route.path === "chat" ? "readonly" : "restore";
}

/** routing 期缓冲分流（自审五遍，纯函数可测）：带前缀的输入（0/1-4）是用户明确意志，不得随当前路由结果走——
 *  否则等待期输的「1 加个日志」会被当成聊天内容送进只读 pi 会话（v3⑥ 后更加做不了）。T36 加 routing-queue 时
 *  只有工作路径，「一律 steering」是对的；T27 chat 分支与 v3⑥ 只读后缓冲消费没跟着路径分化。
 *  规则：首条带前缀项 → reroute（交 beginRun 重新路由）；它之前的普通项 → plain（按当前路径原语义 steer/followUp）；
 *  它之后的所有项（含其他前缀）→ requeue（作为该 beginRun 的 routing 期入队——并发多条 beginRun 会按「新需求优先」
 *  互相捆置只留最后一条，不如让它们跟随首条）。无前缀项则全部 plain。 */
export function splitRoutingBuffer(buffered: string[]): { plain: string[]; reroute: string | undefined; requeue: string[] } {
  const firstPrefix = buffered.findIndex((t) => parsePrefix(t).path);
  if (firstPrefix === -1) return { plain: [...buffered], reroute: undefined, requeue: [] };
  return {
    plain: buffered.slice(0, firstPrefix),
    reroute: buffered[firstPrefix],
    requeue: buffered.slice(firstPrefix + 1),
  };
}

/** 审批对象元信息：文件行数（不存在 / MR 返回空）。模块级（TUI 与 ACP mapper 的门禁块共用，行为不变）。 */
export function gateMetaNote(projectRoot: string, path: string): string {
  if (path.startsWith("MR")) return "";
  try {
    const abs = path.startsWith("/") ? path : join(projectRoot, ".genpi", "runs", path);
    if (existsSync(abs)) return `（${readFileSync(abs, "utf8").split("\n").length} 行）`;
  } catch {
    /* 元信息失败不影响门禁 */
  }
  return "";
}

/** 门禁预览文本（p 命令按需拉取；文件型门禁读头部 12 行）。模块级（TUI 与 ACP 共用，行为不变）。 */
export function artifactPreview(projectRoot: string, path: string): string {
  try {
    const abs = path.startsWith("/") ? path : join(projectRoot, ".genpi", "runs", path);
    if (existsSync(abs)) {
      const lines = readFileSync(abs, "utf8").split("\n");
      const head = lines.slice(0, 12).join("\n");
      return lines.length > 12 ? `${head}\n…（全文 ${lines.length} 行：${abs}）` : head;
    }
  } catch {
    /* 预览失败不阻塞审批 */
  }
  return `（产物预览不可用，路径：${path}）`;
}

// ---------- 运行时桥（genpi 引擎 ↔ pi TUI） ----------

export interface RunTuiOptions {
  projectRoot: string;
  /** 启动目录；与 projectRoot 不同（子目录启动按 git toplevel 解析）时在欢迎区提示 */
  cwd?: string;
  home?: string;
  hasGit?: boolean;
  runner?: StepRunner;
  resumeRunId?: string;
}

export async function runTui(opts: RunTuiOptions): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("genpi 需要交互式终端（TTY）。在管道/CI 环境请用：--demo-run（演示）或 headless 引擎（见 docs/onboarding.md）。");
    return 1;
  }
  applyTuiEnvDefaults();
  const pi = await import("@earendil-works/pi-coding-agent");
  const piSdk = pi; // 别名：genpiExtension 参数 pi(ExtensionAPI) 遮蔽模块导入，渲染器需引模块命名空间（T32）
  const agentDir = applyDataRoot(opts.home ?? homedir());

  // ---- genpi 侧状态（闭包，扩展与引擎共享） ----
  let phase: InputPhase = opts.resumeRunId ? "run" : "idle";
  let currentRunId: string | null = opts.resumeRunId ?? null;
  let currentPath: PathId = "feature";
  let answerResolver: ((a: string) => void) | null = null;
  let chatSticky = false; // 交互v2#3：chat 直答后进入问答相位——问句形追问直接续答（不重路由）
  let fullToolSnapshot: string[] | null = null; // 交互v3 ⑥：切只读前的全集快照（pi 语义 setActiveTools([])=清空，恢复必须回放）

  /** ⑥ 只读 chat：直答会话工具集 = 只读集 + 升级工具（setActiveTools 下一 agent turn 生效，需在 sendUserMessage 前调）。
   * 快照仅首次拍（全集中本就不含 start_run——它是只读会话专属升级口，工作路径恢复后自然失活）。 */
  function enterChatTools(): void {
    if (!apiRef) return;
    try {
      if (!fullToolSnapshot) fullToolSnapshot = apiRef.getActiveTools().filter((n) => n !== UPGRADE_TOOL_NAME);
      apiRef.setActiveTools(chatToolPolicy());
    } catch (e) {
      say(`⚠ 只读工具集切换失败，直答将以全集工具运行：${String(e)}`); // 不静默：用户需知道护栏未生效
    }
  }
  /** 工作路径/新路由前恢复全集（快照回放）；无快照说明从未切过，no-op */
  function restoreFullTools(): void {
    if (!apiRef || !fullToolSnapshot) return;
    try {
      apiRef.setActiveTools([...fullToolSnapshot]);
    } catch (e) {
      say(`⚠ 工具集恢复失败，下轮路由可能缺工具：${String(e)}`);
    }
  }
  /** 上次中断的活跃 run（打开时提示，不自动复活；「继续 <runId>」续跑 · 新需求照常开新循环，v1.7+队列 契约 33） */
  let pendingResume: string | null = null;
  /** routing 期输入缓冲（日常手感#1）：等路由那几秒打的字不丢——路由完成后注入 */
  let routingBuffer: string[] = [];
  /** routing 期缓冲消费（自审五遍）：分流决策在纯函数 splitRoutingBuffer（可测），此处只做 IO 分发。
   *  先整体取出再分发：beginRun 会重置 phase 与 routingBuffer，否则后续 beginRun 吞掉剩余项。 */
  function drainRoutingBuffer(handlers: { plain: (t: string) => void; prefixed: (t: string) => void }): void {
    const split = splitRoutingBuffer(routingBuffer);
    routingBuffer = split.requeue; // 首条前缀项之后的所有项 → 该 beginRun 的 routing 期入队
    for (const t of split.plain) handlers.plain(t);
    if (split.reroute) handlers.prefixed(split.reroute);
  }
  let uiRef: ExtensionUIContext | null = null;
  let shutdownRef: (() => void) | null = null; // ctx.shutdown（ExtensionContext 公开）：SIGINT 优雅退出用
  let apiRef: ExtensionAPI | null = null;
  let live = createStepLiveState();
  let widgetTimer: ReturnType<typeof setTimeout> | null = null;
  let booted = false; // session_start 幂等守卫：pi 启动期可能多次触发（init/信任重绑），欢迎只发一次

  function say(text: string): void {
    // T32：sendMessage 空闲路径双渲染（message_start + entry_appended 都 addMessageToChat，pi 怪癖，
    // 曾致欢迎块成对出现）；改走 appendEntry + 自注册渲染器——单路径渲染，且 custom entry 不入 LLM 上下文
    apiRef?.appendEntry("genpi/progress", { text });
  }
  function status(text: string | undefined): void {
    uiRef?.setStatus("genpi", text);
  }
  // 日常手感#3：footer 常显状态+预算余量（进入新状态重置，budget_changed 刷新——VERIFY 循环不再盲猜还剩几次）
  let footerState = "";
  let footerBudget = "";
  let queueCount = 0; // 队列深度常显（反沉默：入队瞬间两行提示会滚走，run 中看不到「还有几个待办」）
  async function refreshQueueCount(): Promise<void> {
    try {
      queueCount = (await runQueue.list()).length;
    } catch {
      /* 读失败保持现值（footer 是辅助面，不为它报错） */
    }
    refreshFooter();
  }
  function refreshFooter(): void {
    // 交互 P2 微文案：相位决定打字语义——footer 常驻提示「此刻打字会发生什么」（run=插话/1-5 入队）
    const hint = phase === "run" ? " · 打字=插话（1-6 入队）" : "";
    const queue = queueCount > 0 ? ` · 队列 ${queueCount}` : "";
    status(`${currentPath} · ${footerState}${footerBudget ? ` · ${footerBudget}` : ""}${queue}${hint}`);
  }
  function scheduleWidget(): void {
    if (widgetTimer) return; // 合帧：高频 delta 合并为每 80ms 一次重绘
    widgetTimer = setTimeout(() => {
      widgetTimer = null;
      // T33：欢迎浮层与步骤浮层同帧替换——两次结构变化并为一次重排（黑屏闪感源头）
      uiRef?.setWidget("genpi-welcome", undefined);
      uiRef?.setWidget("genpi-stream", renderStepLiveView(live, process.stdout.columns ?? 80));
    }, 80);
  }
  function pushLive(kind: "text" | "thinking", delta: string): void {
    applyDelta(live, kind, delta);
    scheduleWidget();
  }
  function pushTool(name: string, detail: string): void {
    live.tools.push({ name, detail });
    if (live.tools.length > 12) live.tools.shift();
    scheduleWidget();
  }
  function endStreamWidget(): void {
    if (widgetTimer) {
      clearTimeout(widgetTimer);
      widgetTimer = null;
    }
    // T26：叙事不归档入聊天流（widget 看完即走）；步末只落一行摘要（step_finished 事件携带 summary）
    live = createStepLiveState(live.state);
    uiRef?.setWidget("genpi-stream", undefined);
  }

  /** 启动期提示（随欢迎 widget 展示）：配置解析失败不得静默；子目录启动已解析到仓库根（2026-12-06 审查） */
  function pushStartupNotices(lines: string[]): void {
    for (const w of config.warnings) lines.push("", `⚠ ${w}`);
    if (opts.cwd) {
      lines.push("", `📍 当前目录 ${opts.cwd} 不是项目根，已按 git 仓库根解析：${opts.projectRoot}（台账/产物在仓库根 .genpi/）`);
    }
  }
  // ---- headless 引擎（契约不变：worktree/预算/台账/门禁） ----
  /** 交互会话当前模型（/model 切换后更新；步骤会话跟随，见 bootstrap defaultModel） */
  let lastModel: string | undefined;
  const { engine, ledger, config } = bootstrap({
    projectRoot: opts.projectRoot,
    home: opts.home,
    runner: opts.runner,
    defaultModel: () => lastModel,
    emit: (e: EngineEvent) => void onEvent(e),
    ask: (q) =>
      new Promise<string>((resolve) => {
        endStreamWidget();
        say(`❓ ${q}`);
        say("（直接输入回复后回车；模板题可整段复制修改后发回）"); // T40：无弹窗是设计（契约 18 去模态化），但必须给出作答方式
        phase = "awaiting-answer";
        answerResolver = resolve;
      }),
  });

  // 契约 33：run 队列——活跃 run 期间的新工作需求入队串行接续（持久化，进程重启不丢）
  const runQueue = new RunQueue(join(opts.projectRoot, ".genpi", "queue.json"));

  // 契约 24/A：最近完成轮（followUp 承接目标）；run_done 时从台账捕获（对 started/resumed 均可靠）
  let lastDone: { runId: string; request: string } | null = null;
  /** 当前需求线：同一需求的持续工作区（产物在 .genpi/threads/<id>/ 跨 run 累积；run 仅作阶段/审计记录） */
  let currentThreadId: string | null = null;
  let threadAnnounced = false;
  const captureLastDone = (runId: string) =>
    (async () => {
      try {
        const rec = await ledger.readRun(await ledger.runDir(opts.projectRoot, runId));
        lastDone = { runId, request: rec.request };
      } catch {
        /* 台账不可读则不承接 */
      }
    })();

  /** 切换/归入需求线后同步路由承接上下文：该线最近完成 run（重启/切换后 followUp 判断不丢）。 */
  async function syncLastDoneFromThread(threadId: string | null): Promise<void> {
    if (!threadId) {
      lastDone = null;
      return;
    }
    try {
      const runs = await ledger.listRuns(opts.projectRoot);
      const last = runs
        .filter((r) => r.threadId === threadId && r.status === "done")
        .sort((a, b) => b.createdTs.localeCompare(a.createdTs))[0];
      lastDone = last ? { runId: last.id, request: last.request } : null;
    } catch {
      lastDone = null;
    }
  }

  function onEvent(e: EngineEvent): void {
    switch (e.type) {
      case "state_entered":
        endStreamWidget();
        live = createStepLiveState(e.state);
        if (e.state === "CRITIC" && !criticTaught) { // 契约 35：首见教学一行（防「这个状态在干嘛」的沉默困惑）
          criticTaught = true;
          say(criticHint());
        }
        // T26：状态行不进聊天流——footer(setStatus) 与 widget 标题已实时显示，聊天流只留需要用户在场的节点；
        // 日常手感#3：footer 常显预算余量（进入新状态重置，扣减时刷新——VERIFY 循环时不再盲猜还剩几次）
        footerState = e.state;
        footerBudget = "";
        refreshFooter();
        break;
      case "budget_changed":
        // 日常手感#3：预算扣减实时上 footer（config.budget - remaining 即已耗次数）
        footerBudget = `预算余 ${e.remaining}`;
        refreshFooter();
        break;
      case "step_stream":
        pushLive("text", e.delta);
        break;
      case "step_thinking":
        pushLive("thinking", e.delta);
        break;
      case "step_tool":
        pushTool(e.name, e.detail);
        break;
      case "step_finished":
        if (!e.aborted) say(fmtStepDigest(e.state, e.ok, e.summary, e.artifacts, e.usage)); // T26 一行摘要 + T34 产物指路 + T38/D6 用量；aborted 由 run_stopped 报
        break;
      case "gate_opened":
        endStreamWidget();
        handleGate(e.gate, e.artifactPath, e.preview, e.consequence, e.rounds, e.roundsCap); // 交互 P1：后果随门禁块默认可见；打回轮次随块可见（防无限打回）
        break;
      case "run_done":
        endStreamWidget();
        say(`✔ ${cutBoundary(e.summary, 80)}${e.usage ? `（全程 ${fmtUsage(e.usage)}）` : ""}`); // T34 要点 + 日常手感#4：全程成本总账
        status(undefined);
        currentRunId = null;
        phase = "idle";
        // 契约 24/33：先落最近完成轮再接续队列——队列自动接续在毫秒级窗口内开始，若不等 captureLastDone，
        // startWorkRun 的 followUp 承接（parentRunId）会指到上上轮（原「用户手打新需求」路径有秒级天然间隔，无此竞态）
        void captureLastDone(e.runId).then(() => void pumpQueue()); // 空队列 no-op；capture 内部自捕获不 reject
        void maybeNextStepHint(e.runId);
        break;
      case "run_stopped":
        endStreamWidget();
        say(`⏹ ${e.reason}（台账已存，可 --resume 续跑）`);
        status(undefined);
        currentRunId = null;
        phase = "idle";
        pendingResume = e.runId; // 中断/耗尽/搁置后回「继续」可续跑（引擎已支持 stopped 恢复，v1.8）
        void pumpQueue(); // 契约 33：同上（搁置不挡队列接续）
        break;
      case "run_warning":
        say(`⚠ ${e.note}`); // 非致命警告（如 pinned 验收被剔除）：上屏不阻断
        break;
      case "run_notice":
        say(`ℹ ${e.note}`); // 信息性上屏（契约 31：自动合并/清理结果，含 PR URL）
        break;
      default:
        break;
    }
  }

  /** 门禁预览文本（p 命令按需拉取；GATE_MR 用引擎 diff 统计，文件型门禁读头部）。 */
  let gatePreviewText: () => string = () => "（无预览）";
  let criticTaught = false; // 契约 35：首见 CRITIC 一行教学

  function handleGate(gate: string, artifactPath: string, preview?: string, consequence?: string, rounds?: number, roundsCap?: number): void {
    phase = "gate";
    status(`${currentPath} · ${gate} · 等待审批${rounds ? ` · 已打回 ${rounds}/${roundsCap ?? 3}` : ""}`);
    gatePreviewText = () => preview ?? artifactPreview(opts.projectRoot, artifactPath);
    const meta = gateMetaNote(opts.projectRoot, artifactPath);
    // 不倒产物正文（防刷屏）；预览由 p 拉取；每次门禁都带批准后果与 a/c/r/s/p 操作提示；
    // GATE_PROTOTYPE 额外给出入口页 file:// 链接（浏览器视觉审阅——p 只打印 HTML 源码）
    const viewUrl = prototypeEntryUrl(gate, opts.projectRoot, artifactPath);
    say(renderGateBlock({ gate, artifact: `${artifactPath}${meta}`, ...(consequence ? { consequence } : {}), ...(viewUrl ? { viewUrl } : {}) }));
    if (rounds) say(`⏱ 该门禁已打回 ${rounds}/${roundsCap ?? 3} 次——再次打回超限将转 stopped（--resume 可重开门禁）`);
  }

  function decide(d: GateDecision): void {
    if (!currentRunId) return;
    phase = "run";
    status(`${currentPath} · 继续…`);
    void engine.decide(currentRunId, d).catch((e) => say(`⚠ ${String(e)}`));
  }

  /** 废弃当前 run（/genpi-stop 命令与 Q&A 期输入分支共用）：台账兑底找活跃 run，先答挂起问题再 stop（自洽修复）。 */
  async function stopActiveRun(): Promise<void> {
    // 台账兑底：resume 失败等场景 currentRunId 可能为空但台账仍有活跃 run（修复死锁）
    let runId: string | null | undefined = currentRunId;
    if (!runId) {
      const active = (await ledger.listRuns(opts.projectRoot)).find((r) => r.status === "active" || r.status === "gate");
      runId = active?.id;
    }
    if (!runId && pendingResume) {
      // 丢弃出口（交互v2 后续）：欢迎语「/genpi-stop 放弃」对搁置（stopped）run 名副其实——终态化（rejected），
      // ⏸ 提示链不再轮换；不进 lastDone/followUp 承接（被丢弃 run 非有效上下文）
      const id = pendingResume;
      pendingResume = null; // 「继续」不再指向已丢弃 run
      try {
        await engine.discard(id, "人工丢弃（欢迎期 /genpi-stop 放弃）");
        say(`🗑 已丢弃搁置 run ${id}（终态，台账保留不可恢复）`);
      } catch (e) {
        say(`⚠ ${String(e)}`);
      }
      return;
    }
    if (!runId) {
      uiRef?.notify("当前没有活跃 run", "info");
      return;
    }
    if (answerResolver) {
      answerResolver("（用户已废弃 run，请停止当前步骤）");
      answerResolver = null;
    }
    await engine.stop(runId);
  }

  /** 指定 run 的转移史（/genpi log 与 /resume 选择器共用）。 */
  async function showRunLog(runId: string, n: number): Promise<void> {
    try {
      const dir = await ledger.runDir(opts.projectRoot, runId);
      const raw = readFileSync(join(dir, "phase-history.jsonl"), "utf8").split("\n").filter(Boolean);
      say(`📋 ${runId} 最近转移：\n${formatHistoryLines(raw, n)}`);
    } catch {
      say("（历史不可读：run 可能已清理）");
    }
  }

  /** /genpi log [n]：查看当前/最近 run 的转移史尾部（T30 观测性；目标=当前 run→最近完成轮→台账最新）。
   *  自审九遍（可发现性）：此前只在 input handler 正则分支——pi 命令面板列不出来，用户只能靠读 README。
   *  抽成共用函数，registerCommand("genpi-log") 与原正则分支都调它（行为不变，只加可发现性）。 */
  function showGenpiLog(n: number): Promise<void> {
    return (async () => {
      try {
        const target = currentRunId ?? lastDone?.runId ?? (await ledger.listRuns(opts.projectRoot)).at(-1)?.id;
        if (!target) {
          say("（还没有任何 run）");
          return;
        }
        await showRunLog(target, n);
      } catch {
        say("（历史不可读：run 可能已清理）");
      }
    })();
  }

  /** 查看 run 的产物位置：绝对台账目录 + 顶层条目清单（产物全文不刷屏）。 */
  async function showRunArtifacts(runId: string): Promise<void> {
    try {
      const runDir = await ledger.runDir(opts.projectRoot, runId);
      const rec = await ledger.readRun(runDir);
      const dir = rec.threadId ? threadDir(opts.projectRoot, rec.threadId) : runDir;
      let entries: string[] = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
      } catch {
        /* 目录读取失败仍给出位置（契约 10 精神：辅助信息失败不阻塞） */
      }
      const runScoped = rec.threadId ? `\n   本 run 执行文件：${runDir}` : "";
      say(`📁 ${rec.threadId ? "需求线共享产物" : "产物位置"}：${dir}${entries.length > 0 ? `\n   条目：${entries.join(" · ")}` : ""}${runScoped}`);
    } catch (e) {
      say(`⚠ 读取产物位置失败：${String(e)}`);
    }
  }

  /** 需求线阶段衔接提示：原型/PRD 完成后给出下一步的自然输入（同一需求线自动累积产物/上下文）。 */
  async function maybeNextStepHint(runId: string): Promise<void> {
    try {
      const rec = await ledger.readRun(await ledger.runDir(opts.projectRoot, runId));
      if (rec.status !== "done") return;
      if (rec.path === "prototype") {
        say("💡 下一步：直接说「基于这个原型写 PRD」——同一需求线会自动带上原型产物与上下文，不再另起孤立目录。");
      } else if (rec.path === "prd") {
        const git = opts.hasGit !== false;
        say(`💡 下一步：直接说「基于原型和 PRD 制定实施计划并实现」——需求线会自动带上全部已产出产物。${git ? "实施走 feature 门禁。" : "当前目录无 git：实施需先 git init，或先用 0 前缀继续讨论。"}`);
      }
    } catch {
      /* 提示失败不影响主流程 */
    }
  }

  /** /genpi-runs：genpi run 历史选择器（pi 的 /resume 由内置编辑器层处理、扩展拦截不到，故用不冲突的 genpi 命令）。
   *  input handler 必须同步返回：本函数 fire-and-forget；modal ui.select 由用户操作驱动。 */
  let runPickerOpen = false;
  async function openRunResumePicker(): Promise<void> {
    const ui = uiRef;
    if (!ui || runPickerOpen) return;
    if (phase !== "idle" || currentRunId) {
      ui.notify("当前任务尚未结束（运行/路由/门禁/问答中）：先完成或搁置当前 run，再用 /genpi-runs 查看 genpi run 历史。", "warning");
      return;
    }
    runPickerOpen = true;
    try {
      const runs = await ledger.listRuns(opts.projectRoot);
      if (runs.length === 0) {
        ui.notify("当前项目还没有 genpi run（.genpi/runs 为空）。直接描述需求即可开始。", "info");
        return;
      }
      const items = runPickerItems(runs);
      const pickedLabel = await ui.select("genpi run 历史（当前项目台账；可续跑在前）", items.map((it) => it.label));
      if (!pickedLabel) return;
      const picked = items.find((it) => it.label === pickedLabel);
      if (!picked) return;
      const actions = runActionOptions(picked.run);
      const actionLabel = await ui.select(`${picked.run.title ?? "genpi run"} · ${picked.run.id}`, actions.map((a) => a.label));
      if (!actionLabel) return;
      const action = actions.find((a) => a.label === actionLabel)?.id;
      if (!action || action === "cancel") return;
      if (action === "resume") {
        if (phase !== "idle" || currentRunId) {
          ui.notify("已有 run 正在进行，已取消续跑。", "warning");
          return;
        }
        pendingResume = null; // 显式选择目标，不再指向旧的挂起提示
        void resumeRun(picked.run.id);
        return;
      }
      if (action === "detail") say(fmtRunDetail(opts.projectRoot, picked.run));
      else if (action === "thread" && picked.run.threadId) {
        currentThreadId = picked.run.threadId;
        setCurrentThread(opts.projectRoot, currentThreadId);
        threadAnnounced = false;
        await syncLastDoneFromThread(currentThreadId);
        const th = readThread(opts.projectRoot, currentThreadId);
        say(`🧵 已切换到需求线「${th?.title ?? currentThreadId}」——后续工作将累积到同一共享工作区`);
      }
      else if (action === "adopt") {
        let tid = currentThreadId;
        if (!tid) {
          const th = createThread(opts.projectRoot, picked.run.title?.trim() || picked.run.request);
          tid = th.id;
          currentThreadId = tid;
          setCurrentThread(opts.projectRoot, tid);
          threadAnnounced = false;
        }
        const runDir = await ledger.runDir(opts.projectRoot, picked.run.id);
        const copied = adoptRunArtifacts(runDir, threadDir(opts.projectRoot, tid));
        const rec = await ledger.readRun(runDir);
        rec.threadId = tid;
        await ledger.writeRun(runDir, rec);
        addRunToThread(opts.projectRoot, tid, { id: rec.id, title: rec.title, request: rec.request });
        await syncLastDoneFromThread(tid);
        const th = readThread(opts.projectRoot, tid);
        say(`🧵 已将 run ${rec.id} 归入需求线「${th?.title ?? tid}」${copied.length ? `，迁移产物：${copied.join("、")}` : "（共享工作区已有同名产物，未覆盖）"}`);
      }
      else if (action === "log") await showRunLog(picked.run.id, 20);
      else if (action === "artifacts") await showRunArtifacts(picked.run.id);
    } catch (e) {
      say(`⚠ run 选择器失败：${String(e)}`);
    } finally {
      runPickerOpen = false;
    }
  }

  /** 路由结果 → 工作 run（beginRun 与队列消费共用，契约 33）：路线行上屏 + 后台启动引擎。
   *  justRouted 仅即时路由为真（JIT 直答提示只该在判定当下给，队列消费时不重复提示）。 */
  function startWorkRun(request: string, route: QueuedRoute, justRouted: boolean, onStartFail?: (e: unknown) => void): void {
    currentPath = route.path;
    const jitHint =
      justRouted && (route.path === "research" || route.path === "prd") && isQuestionShaped(request)
        ? "\n💡 这类问答可用前缀 0 直答（不建 run、不落文档）"
        : "";
    say(fmtRoute(route.path, route.reason, route.by, { tier: route.tier, waive: route.waive, title: route.title, followUp: route.followUp }) + jitHint);
    phase = "run";
    chatSticky = false; // 交互v2#3：工作路径退出问答粘性
    // 需求线：同一会话/同一需求累积到共享工作区（.genpi/threads/<id>/）——不再每个请求一个孤立目录
    if (!currentThreadId) {
      const th = createThread(opts.projectRoot, route.title?.trim() || request);
      currentThreadId = th.id;
      setCurrentThread(opts.projectRoot, th.id);
      threadAnnounced = false;
      lastDone = null; // 新需求线不继承旧线承接；线内 parentRunId 由引擎按 thread.runIds 自动链接
    }
    const activeThread = readThread(opts.projectRoot, currentThreadId);
    if (!threadAnnounced && activeThread) {
      threadAnnounced = true;
      say(`🧵 需求线「${activeThread.title}」——产物与上下文跨阶段累积：.genpi/threads/${activeThread.id}/`);
    }
    // T37：绝不在 input handler 的 await 链上驱动引擎——engine.start 会一路 await 到 ask() 挂起（Q&A）
    // 或 gate/done，pi 主循环被吊死（后续输入静默落入 pendingUserInputs 被吞——「文字没了」根因）。
    // 后台驱动 + 异常自报；phase/currentRunId 仍以事件为准（run_done/run_stopped/gate_opened）。
    void engine
      .start(route.path, request, (id) => {
        currentRunId = id;
        // routing 期缓冲的输入：工作路径→steering 注入（runId 已建，首步指令即携带）；带前缀者重新路由（自审五遍）
        drainRoutingBuffer({
          plain: (t) => engine.steer(id, t),
          prefixed: (t) => void beginRun(t),
        });
      }, { tier: route.tier, waiveClarify: route.waive, waiveReason: route.reason, title: route.title, parentRunId: route.followUp && lastDone ? lastDone.runId : undefined, routeBy: route.by, routeReason: route.reason, threadId: currentThreadId ?? undefined })
      .catch((e) => {
        say(`⚠ ${String(e)}`);
        currentRunId = null;
        phase = "idle";
        status(undefined);
        routingBuffer = []; // 启动失败：缓冲随错丢弃（错误已上屏）
        onStartFail?.(e); // 队列消费路径：失败重投 + 封顶（pumpQueue 注入）
      });
  }

  let pumping = false; // 队列消费重入护栏（run_done/run_stopped 事件风暴下不双开）
  /** 契约 33：run 终态后消费队列——串行接续下一个待办（单活跃锁不变：上一 run 已离开 active/gate 才会到这）。 */
  async function pumpQueue(): Promise<void> {
    if (pumping || currentRunId || phase !== "idle") return;
    let next: Awaited<ReturnType<typeof runQueue.takeNext>>;
    try {
      next = await runQueue.takeNext(); // 写盘失败（磁盘满/目录被删）：捕获自报，不留 unhandled rejection（bin 兜底会 crash 退出）
    } catch (e) {
      say(`⚠ 队列消费失败（队列文件保留，可重试或 /genpi-queue 查看）：${String(e)}`);
      return;
    }
    if (!next) return;
    pumping = true;
    try {
      void refreshQueueCount(); // 取出即刷新（footer 队列深度-1）
      say(`▶ 队列接续：「${next.route.title ?? cutBoundary(next.text, 24)}」`);
      startWorkRun(next.text, next.route, false, () => handleQueueStartFail(next));
    } finally {
      pumping = false;
    }
  }
  // 队列失败重投（2026-12-27 审查：engine.start 失败后队列饿死）+ 封顶（防「取出→失败→放回」新死循环）：
  // 连续 QUEUE_START_FAIL_CAP 次启动失败即移除弃投；项已被 takeNext 取出，超限路径天然「不再重投」
  const QUEUE_START_FAIL_CAP = 2;
  function handleQueueStartFail(item: QueuedRequest): void {
    void (async () => {
      const fc = (item.failCount ?? 0) + 1;
      if (fc >= QUEUE_START_FAIL_CAP) {
        say(`✖ 队列项「${cutBoundary(item.text, 24)}」连续 ${fc} 次启动失败，已移出队列不再重投（需求原文见聊天流回显）`);
        return;
      }
      try {
        await runQueue.requeueFront({ ...item, failCount: fc });
        void refreshQueueCount();
      } catch (e) {
        say(`⚠ 队列重投失败（该项已丢弃）：${String(e)}`);
        return;
      }
      say(`⚠ 队列项启动失败（第 ${fc}/${QUEUE_START_FAIL_CAP} 次），已放回队首稍后重试`);
      setTimeout(() => { if (phase === "idle" && !currentRunId) void pumpQueue(); }, 1500);
    })();
  }

  /** 契约 33：运行/门禁期前缀输入（1-6）入队——不再路由（前缀即路径），run 结束后自动接续。 */
  async function enqueueQueuedRequest(text: string): Promise<void> {
    try {
      const p = parsePrefix(text);
      const path = p.path && p.path !== "chat" ? p.path : "feature";
      // 交互 P2：入队项补启发式 tier/title/waive（T2/T0 关键词，存疑就高）——前缀直指路径是用户意志，
      // 路径不再猜；tier 若留空会按 t1 全链跑（T0 微改动被冤枉全流程）
      const h = heuristicRoute(p.text);
      await runQueue.push(p.text, {
        path,
        tier: h.tier,
        waive: h.waive,
        waiveReason: h.waive ? h.reason : undefined,
        title: h.title,
        reason: `运行期入队（前缀直指路径；启发式 tier=${h.tier}）`,
        by: "prefix",
      });
      const n = (await runQueue.list()).length;
      queueCount = n;
      refreshFooter();
      say(`📥 已入队（第 ${n} 位）：[${path}] 「${cutBoundary(p.text, 24)}」——当前 run 结束后自动开始`);
      say("   /genpi-queue 查看 · /genpi-queue drop <序号> 移除");
    } catch (e) {
      say(`⚠ 入队失败，本次输入已丢失，请稍后重发：${String(e)}`);
    }
  }

  /** /genpi-queue [drop <n>]：队列查看/移除（可发现性同 /genpi log——经 input handler 分支）。 */
  async function handleQueueCommand(cmd: { op: "list" } | { op: "drop"; index: number }): Promise<void> {
    try {
      await handleQueueCommandInner(cmd);
    } catch (e) {
      say(`⚠ 队列操作失败：${String(e)}`); // 写盘失败等：自报不留 unhandled rejection
    }
  }

  async function handleQueueCommandInner(cmd: { op: "list" } | { op: "drop"; index: number }): Promise<void> {
    if (cmd.op === "list") {
      const items = await runQueue.list();
      if (items.length === 0) {
        say("📥 队列为空（run 进行中的新工作需求会入队：运行/门禁期输入 `1-6 <需求>`）");
        return;
      }
      say(`📥 队列 ${items.length} 个待办（run 结束后按序自动开始）：\n` + items.map((it, i) => `  ${i + 1}. [${it.route.path}] ${it.route.title ?? cutBoundary(it.text, 30)}`).join("\n") + "\n移除：/genpi-queue drop <序号>");
      return;
    }
    const items = await runQueue.list();
    const it = items[cmd.index - 1];
    if (!it) {
      say(`⚠ 序号越界：队列共 ${items.length} 项（/genpi-queue 查看）`);
      return;
    }
    await runQueue.remove(it.id);
    void refreshQueueCount();
    say(`🗑 已移除「${it.route.title ?? cutBoundary(it.text, 30)}」`);
  }

  // T37：beginRun 只被后台调用（handler 同步返回 handled）——闲聊放行改走 pi.sendUserMessage
  // （程序化发送，不触发 input 事件），路由全程不再吊住 pi 主循环。
  async function beginRun(request: string): Promise<void> {
    phase = "routing";
    routingBuffer = []; // 新一轮路由：缓冲清零（旧残留不跨轮）
    status("路由中…");
    try {
      // T36：回显先行——路由要等模型（数秒），先让用户看到自己的输入，不再「被吞一会儿才出现」；
      // 整句闲聊（启发式即时命中）暂缓回显，防止与 pi 原生渲染重复
      const likelyChat = parsePrefix(request).path === "chat" || heuristicRoute(request).path === "chat"; // 0 前缀直答同样不预回显（防 T32 双渲染）
      if (!likelyChat) apiRef?.appendEntry("genpi/user", { text: `› ${request}` });
      const t0 = Date.now();
      const route = await routeRequest(request, undefined, { allowCodePaths: opts.hasGit !== false, lastRun: lastDone ?? undefined, routerModel: config.models.router }); // T38/F8：models.router 小快模型降路由延迟与成本
      // 交互v2#1：路由决策全量入史（含 chat——不建 run 也有审计；B 方案校准数据源）。写失败绝不阻塞路由
      void ledger
        .appendRouting(opts.projectRoot, { ts: new Date().toISOString(), path: route.path, by: route.by, tier: route.tier, ms: Date.now() - t0, text: request.slice(0, 64), ...(route.conflictWith ? { conflictWith: route.conflictWith } : {}), ...(route.routerError ? { routerError: route.routerError.slice(0, 160) } : {}) })
        .catch(() => {});
      if (route.routerError) {
        const err = route.routerError.replace(/\s+/g, " ").slice(0, 120);
        say(`⚠ 路由模型不可用：${err}——已用关键词规则兜底（问句默认直答；可用 0-6 前缀强制指定路线）`);
      }
      if (route.path === "chat") {
        status(undefined);
        phase = "idle";
        if (toolPolicyAtRoute("post-route", route) === "readonly") enterChatTools(); // 交互v3 ⑥：只读 chat——防工作意图误入直答被无门禁做掉（升级口 start_run 随行激活）
        // T27：闲聊放行——pi 原生会话直接回答，不建 run 不落产物；原生渲染已含用户输入。
        // T37：原路径靠 handler 返回 continue 交给 pi，现在 handler 已同步返回，改程序化发送
        // 升级自检补丁：①streaming 期提交（连续闲聊第二条）prompt() 会 throw "Agent is already
        // processing"，传 deliverAs:followUp 改排队下一轮；②ExtensionAPI 类型面声明 void 但运行时裸透传
        // AgentSession 的 Promise 且无内部兜底——裸调用 reject 即 unhandled rejection 崩 TUI，
        // Promise.resolve 桥接挂 catch 自报。
        void Promise.resolve(apiRef?.sendUserMessage(route.text, { deliverAs: "followUp" })).catch((e) => {
          say(`⚠ ${String(e)}`);
        });
        chatSticky = true; // 交互v2#3：进入问答粘性相位——后续问句形追问直接续答
        // 交互v2#4：chat 轮次入滚动背景（recentConversation 注入现成，后续 run 首步自动携带——「先问清楚再动手」不丢背景）
        void ledger.appendConversation(opts.projectRoot, `- chat [chat/直答] ${route.text.slice(0, 40)} → pi 原生会话直答（无产物）`).catch(() => {});
        // routing 期缓冲的输入：作为后续消息排队补发（不丢字）
        // 自审五遍（跨批次交互）：带前缀的输入是用户明确意志（如等待期输的「1 加个日志」/「0 看看这是啥」），
        // 不得随当前路由结果走——否则前缀指令被当成聊天内容送进只读会话（v3⑥ 后更加做不了）。重新路由。
        drainRoutingBuffer({
          plain: (t) => void Promise.resolve(apiRef?.sendUserMessage(t, { deliverAs: "followUp" })).catch((e) => say(`⚠ ${String(e)}`)),
          prefixed: (t) => void beginRun(t),
        });
        return;
      }
      if (likelyChat) apiRef?.appendEntry("genpi/user", { text: `› ${request}` }); // 模型判为工作但启发式判闲聊：补回显
      const workPath: PathId = route.path; // 此处窄化仍生效（chat 已提前 return）；await/函数调用会丢属性窄化，故先行捕获
      // 交互v3 ⑥：工作路径确认后才恢复全集（自审六遍修正——原先在路由前恢复是错的）：
      //  · 工作 run 与模型路由都在各自自建会话里跑，不依赖 TUI 会话工具集；恢复全集唯一的真实需要是「工作路径判定后，
      //    用户下一次普通输入」
      //  · 路由前恢复会打开窗口：直答→追问排队(followUp)→非问句→恢复全集→追问被消费时已是全集，只读护栏被洗白
      if (toolPolicyAtRoute("post-route", route) === "restore") restoreFullTools();
      // 契约 33：run 队列——活跃 run 期间的新工作需求不再自动搁置旧 run（其成果与可续跑性不丢），
      // 入队串行接续；路由已完成的判定的快照随队保存（消费时零路由成本）
      const active = (await ledger.listRuns(opts.projectRoot)).find((r) => r.status === "active" || r.status === "gate");
      if (active) {
        await runQueue.push(route.text, { path: workPath, tier: route.tier, waive: route.waive, waiveReason: route.reason, title: route.title, reason: route.reason, by: route.by, followUp: route.followUp });
        const n = (await runQueue.list()).length;
        queueCount = n;
        refreshFooter();
        say(`📥 已入队（第 ${n} 位）：「${route.title ?? cutBoundary(route.text, 24)}」——run ${active.id} 结束后自动开始`);
        say("   /genpi-queue 查看 · /genpi-queue drop <序号> 移除");
        status(undefined);
        phase = "idle";
        // routing 期缓冲：plain → chat 后续消息（followUp 补发）；带前缀 → 重新路由（同样入队，不丢字）
        drainRoutingBuffer({
          plain: (t) => void Promise.resolve(apiRef?.sendUserMessage(t, { deliverAs: "followUp" })).catch((e) => say(`⚠ ${String(e)}`)),
          prefixed: (t) => void beginRun(t),
        });
        return;
      }
      // 交互v2#2：JIT 触达提示仅在即时路由时给（显式前缀指定是明确意志，不提示）
      startWorkRun(route.text, { ...route, path: workPath }, !parsePrefix(request).path);
    } catch (e) {
      say(`⚠ ${String(e)}`);
      currentRunId = null;
      phase = "idle";
      restoreFullTools(); // 自审八遍：idle 的含义是「pi 原生可用」——任何回 idle 的路径都不得把会话留在只读陷阱（路由/台账报错时工具集可能仍是上一轮直答的只读）
      status(undefined);
    }
  }

  async function resumeRun(runId: string): Promise<void> {
    // 交互 P2：只在续的就是挂起目标时清 pendingResume——「继续 <其他runId>」失败（typo/已终态）不得丢搁置提示
    if (pendingResume === runId) pendingResume = null;
    // 恢复的 run 属于哪条需求线 → 切回该线（后续新 run 才能继续累积同一工作区）；旧 run 无线则清空当前线
    try {
      const rec = await ledger.readRun(await ledger.runDir(opts.projectRoot, runId));
      const nextThread = rec.threadId ?? null;
      if (nextThread !== currentThreadId) threadAnnounced = false;
      currentThreadId = nextThread;
      setCurrentThread(opts.projectRoot, nextThread);
    } catch {
      /* 台账不可读：保持当前线，engine.resume 会报错 */
    }
    chatSticky = false; // 交互v2#3：恢复工作相位，退出问答粘性
    say(`恢复运行 ${runId}…`);
    currentRunId = runId;
    phase = "run";
    try {
      await engine.resume(runId);
    } catch (e) {
      say(`⚠ ${String(e)}`);
      currentRunId = null;
      phase = "idle";
    }
  }

  // ---- genpi 编排扩展（inline factory，随 pi 会话装载） ----
  const genpiExtension = (pi: ExtensionAPI): void => {
    apiRef = pi;
    // T32 渲染通道：custom entry 无 renderer 不显示（addCustomEntryToChat 直接 return）——注册渲染器
    // 仅 entry_appended 单路径渲染。进度消息直接渲染 Box+Markdown（沿用 custom message 背景/主题），
    // 不再套 CustomMessageComponent 的默认标签——界面不再出现 "[genpi/progress]" 这种内部类型名（实践反馈）
    const asText = (data: unknown): string => String((data as { text?: string } | undefined)?.text ?? "");
    pi.registerEntryRenderer("genpi/progress", (entry, _options, theme) => {
      const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
      box.addChild(new Markdown(asText(entry.data), 0, 0, piSdk.getMarkdownTheme(), { color: (t) => theme.fg("customMessageText", t) }));
      return box;
    });
    // genpi/user 回显：用 pi 原生 UserMessageComponent——与真用户消息同款视觉（userMessageBg 主题高亮），
    // › 前缀保留以区分「genpi 回显」与「闲聊透传的原生渲染」（防 T32 式双重渲染混淆）
    pi.registerEntryRenderer("genpi/user", (entry) =>
      new piSdk.UserMessageComponent(asText(entry.data), undefined, 1, [], undefined, entry.timestamp),
    );
    // /genpi-stop：废弃当前 run（台账保留，可 --resume）——卡死时的 TUI 内出口（契约 19）
    pi.registerCommand("genpi-stop", {
      description: "运行中 run 搁置（台账保留，可 --resume 续跑）；欢迎期对搁置 run 则终态丢弃（⏸ 提示不再出现）",
      handler: () => stopActiveRun(), // 实现共享 stopActiveRun（Q&A 期输入分支同用，自洽修复）
    });
    // /genpi-runs：genpi run 历史选择器（注册为扩展命令 → 出现在 pi 的斜杠命令补全；input 分支仍保留兜底）
    pi.registerCommand("genpi-runs", {
      description: "查看 genpi run 历史（可续跑在前）：继续运行 / 查看详情 / 转移历史 / 产物位置",
      handler: () => openRunResumePicker(),
    });
    pi.registerCommand("genpi-new-thread", {
      description: "开始新的需求线：当前需求线的产物与上下文保留，下一次工作创建独立工作区",
      handler: async () => {
        if (phase !== "idle" || currentRunId) {
          uiRef?.notify("当前任务尚未结束：先完成或搁置当前 run，再开始新的需求线。", "warning");
          return;
        }
        currentThreadId = null;
        threadAnnounced = false;
        lastDone = null;
        setCurrentThread(opts.projectRoot, null);
        say("🆕 已开始新需求线：下一次工作会创建独立工作区；此前需求线与产物保留在 .genpi/threads/。");
      },
    });
    // 注：/genpi log 不走 registerCommand（自审十遍撤回九遍的尝试）——pi 的 prompt() 先执行扩展命令再触发 input 事件，
    // 注册后命令会绕过 input handler 的相位守卫与回显（GATE 期也能直接输出日志，与「门禁期所有输入经 routeUserInput
    // 分流」不变量冲突）；且命令名只能是 genpi-log（连字符），与原 /genpi log（空格）是两个名字，达不到「让原命令可发现」。
    // 可发现性改走 --help 与欢迎语。
    // 交互v3 α：升级工具——只读直答会话中，模型判定「需要改代码/产出文档」时自觉调用，从问答升级为工作 run
    // （意图升级取代意图预判：只读会话先试答，试不出来再升级；对话上下文经 conversation.md 自动带入 run 首步）。
    // 仅在只读会话激活（chatToolPolicy）；工作路径恢复全集后自然失活。不直接启动 run：用户 1-4 前缀或下一句输入走正常路由。
    pi.registerTool({
      name: UPGRADE_TOOL_NAME,
      label: "升级为工作循环",
      description: "当前是只读问答会话，无法修改文件或执行命令。当回答需要修改代码、写文档或跑命令时调用本工具：它会提示用户以 1/2/3/4 前缀（feature/bugfix/research/prd）发起工作循环，并把本会话已即清的上下文带入。不要用它回答纯解释性问题。",
      parameters: Type.Object({
        path: Type.Union([Type.Literal("feature"), Type.Literal("bugfix"), Type.Literal("research"), Type.Literal("prd")]),
        title: Type.String({ description: "≤12 字动宾短语，概括要做的工作" }),
        reason: Type.String({ description: "为什么只读回答不够——一句话（将展示给用户）" }),
      }) as never,
      execute: async (_id, params) => {
        const p = params as { path: PathId; title: string; reason: string };
        say(`⚙ 只读会话无法完成「${p.title}」（${p.reason}）——需要升级为工作循环。\n   回复「1 ${p.title}」等前缀指令即开跑（1 feature / 2 bugfix / 3 research / 4 prd），本对话背景自动带入。`);
        return { content: [{ type: "text", text: `已向用户发出升级提示（建议路径 ${p.path}）。请简短告知用户：此请求需要工作循环，已提示其用前缀发起。` }], details: undefined };
      },
    });
    pi.on("session_start", (_event, ctx) => {
      uiRef = ctx.ui;
      shutdownRef = () => ctx.shutdown();
      if (ctx.model) lastModel = `${ctx.model.provider}/${ctx.model.id}`; // 步骤会话跟随 /model 切换
      // escape 中断（契约 19）：run 相位全程接管（escapeAction 纯函数——无流式窗口也能中断，
      // 修复「按 ESC 没反应」）；其余相位透传，保留编辑器的 Esc 语义（补全菜单等）
      ctx.ui.onTerminalInput((data) => {
        if (!isEscapeInput(data)) return undefined;
        const act = escapeAction(phase, answerResolver !== null);
        if (act === "abort-step") {
          const accepted = engine.abort(); // 安全：无活跃循环内部 no-op；间隙中断置 pendingAbort 下一 step 边界生效
          say(accepted ? "⏹ 中断当前步骤…（run 保留，可继续或 /genpi-stop 废弃）" : "⏹ 当前无活跃步骤（run 启动中，如需放弃用 /genpi-stop）");
          return { consume: true };
        }
        if (act === "abort-qa") {
          // Q&A 期 escape：挂起问题按「用户中断」作答 + abort 置标志——下一问/步边界消费，run 转 stopped
          const r = answerResolver;
          if (r) {
            r("（用户中断，请停止当前步骤）");
            answerResolver = null;
          }
          engine.abort();
          say("⏹ 中断当前步骤…（run 保留，可继续或 /genpi-stop 废弃）");
          return { consume: true };
        }
        return undefined;
      });
      // 幂等守卫：pi 启动期 bindExtensions 可能多次触发 session_start（init 直发 + 信任授予/重载
      // 经 setRebindSession 再发），曾致欢迎块逐次叠加重复——uiRef/onTerminalInput/模型跟随每次都要
      // 刷新，但欢迎与续跑提示整个进程只发一次（/new 切 pi 会话同理不重发，genpi 状态与 pi session 无关）
      if (booted) return;
      booted = true;
      const existingThread = currentThread(opts.projectRoot);
      currentThreadId = existingThread?.id ?? null;
      void refreshQueueCount(); // 启动即校准队列深度（上次进程遗留的待办也可见）
      void (async () => {
        try {
          const runs = await ledger.listRuns(opts.projectRoot);
          if (existingThread) {
            // 重启后同一需求线的最近完成轮作为路由承接上下文（跨进程续写不丢 followUp 判断）
            const last = runs
              .filter((r) => r.threadId === existingThread.id && r.status === "done")
              .sort((a, b) => b.createdTs.localeCompare(a.createdTs))[0];
            if (last) lastDone = { runId: last.id, request: last.request };
          }
          if (opts.resumeRunId) {
            await resumeRun(opts.resumeRunId); // 显式 --resume 才直接续跑
            return;
          }
          // v1.7：打开不再自动复活旧 run——只提示，用户主导（「继续 <runId>」续跑 / 新需求照常开新循环）；v1.8：stopped（中断/搁置/耗尽）同样可续跑
          const resumable = runs
            .filter((r) => isResumable(r.status))
            .sort((a, b) => b.createdTs.localeCompare(a.createdTs)); // 新的在前（ISO-8601 字典序即时序）
          pendingResume = resumable[0]?.id ?? null;
          // T32 根治：欢迎/续跑提示改走 widget——聊天容器的启动期消息会被 pi 双添加
          // （entry_appended 实时路径 + renderInitialMessages 追加式重画，不清空容器）；
          // widget 按键替换天然单份，且欢迎语仅空闲时相关，开跑/首输入即隐
          const welcomeLines = renderWelcome().split("\n");
          if (existingThread) {
            welcomeLines.push("", `🧵 当前需求线：「${existingThread.title}」——后续工作将累积到同一工作区（/genpi-new-thread 开始新需求线）`);
          }
          const legacyRuns = runs.filter((r) => !r.threadId);
          if (legacyRuns.length > 0) {
            welcomeLines.push("", `🧵 有 ${legacyRuns.length} 个旧 run 未归入需求线：/genpi-runs 选中后可「归入需求线」迁移其产物到共享工作区。`);
          }
          if (resumable.length > 0) {
            // 交互 P2：多搁置 run 不再只见最新——列表可见 + 「继续 <runId>」指定续跑
            const lines = resumable.slice(0, 5).map((r) => `  ${r.id}  ${r.title ?? r.request.slice(0, 24)}（${r.status}）`);
            welcomeLines.push(
              "",
              `⏸ ${resumable.length} 个未完成循环（回「继续」续最新 · 「继续 <runId>」续指定）：`,
              ...lines,
              ...(resumable.length > 5 ? [`  … 共 ${resumable.length} 个（genpi runs 查全部）`] : []),
              "/genpi-stop 放弃最新 · 直接输入新需求照常开新循环（本循环保留，回「继续」仍可续跑）",
            );
          }
          // 契约 33：跨会话队列不自动跑（用户主导），一行提示可发现
          const queued = await runQueue.list();
          if (queued.length > 0) {
            welcomeLines.push("", `📥 队列有 ${queued.length} 个待办（任一 run 结束后自动接续 · /genpi-queue 查看）`);
          }
          try {
            const migrated = migrateAllThreads(opts.projectRoot);
            if (migrated.some((m) => m.created)) {
              welcomeLines.push("📦 存量 conclusion.md 已迁移为需求线记忆（current.md；原文归档 history/）");
            }
          } catch {
            /* 迁移失败不阻塞启动 */
          }
          pushStartupNotices(welcomeLines);
          uiRef?.setWidget("genpi-welcome", welcomeLines);
        } catch {
          const lines = renderWelcome().split("\n");
          pushStartupNotices(lines);
          uiRef?.setWidget("genpi-welcome", lines);
        }
      })();
    });
    pi.on("input", (event, ctx) => {
      // 乱码/满屏根因修复（契约 28）：pi 的 prompt() 对所有来源都派发 input 事件（1.12.0 复核未变；_preparePrompt →
      // _runInputHandlers → emitInput，程序化 sendUserMessage 的 source 为 "extension"）。T37 的
      // 「程序化发送不触发 input 事件」假设不成立——本 handler 若照拦，chat 直答会自反馈死循环：
      // beginRun → 路由 chat → sendUserMessage(route.text) → pi 把消息抛回这里 → 再路由 → 再发送…
      // 路由模型每轮真调（烧 token），消息永不被 agent 回答，回显逐条堆叠满屏滚动（实测 36 轮/分钟）。
      // 只接管用户手打；程序化投递一律放行给 pi 原生 agent 轮直接作答。
      if (!shouldInterceptInput(event.source)) return { action: "continue" };
      uiRef = ctx.ui;
      if (ctx.model) lastModel = `${ctx.model.provider}/${ctx.model.id}`;
      const text = event.text.trim();
      if (!text) return { action: "continue" };
      const echoUser = () => pi.appendEntry("genpi/user", { text: `› ${text}` });
      // /genpi-runs（2026-12-27 实践反馈）：genpi run 历史选择器。pi 的 /resume 在编辑器提交层先被内置处理
      // （早于扩展 pi.on("input") → 扩展拦不到，实测退出重开仍只进 pi 会话选择器），故用不冲突的 genpi 命令。
      if (isRunPickerCommand(text)) {
        echoUser();
        void openRunResumePicker();
        return { action: "handled" };
      }
      // T35：pi 原生命令透传——/new /theme 等斜杠命令曾被 input 接管当需求路由；genpi 自有命令除外
      if ((phase === "idle" || phase === "run" || phase === "gate" || phase === "awaiting-answer") && text.startsWith("/") && !/^\/genpi\b/i.test(text)) {
        return { action: "continue" };
      }
      // /genpi log [n]：查看当前/最近 run 的转移史尾部（T30 观测性；目标=当前 run→最近完成轮→台账最新）
      const logm = /^\/genpi\s+log(\s+(\d+))?$/i.exec(text);
      if (logm) {
        echoUser();
        void showGenpiLog(Number(logm[2] ?? 15)); // fire-and-forget（T37：input handler 不得 await 异步链）
        return { action: "handled" };
      }
      // 契约 33：队列查看/移除（运行/门禁/空闲期均可用）
      const qcmd = parseQueueCommand(text);
      if (qcmd) {
        echoUser();
        void handleQueueCommand(qcmd);
        return { action: "handled" };
      }
      // 门禁期预览命令：p 拉取审批对象内容（按需，不默认刷屏）
      if (phase === "gate" && GATE_PREVIEW_RE.test(text)) {
        echoUser();
        say(gatePreviewText());
        return { action: "handled" };
      }
      // Q&A 期 /genpi-stop 不能被抢答吞掉（自洽修复）：显式走废弃流程；答案出口只留给真回答
      if (phase === "awaiting-answer" && GENPI_STOP_RE.test(text)) {
        echoUser();
        void stopActiveRun();
        return { action: "handled" };
      }
      const r = routeUserInput(phase, currentRunId, text, pendingResume !== null, chatSticky);
      // T27：start 路由先行——chat 放行时不回显（pi 原生已记录用户消息），工作路径由 beginRun 内回显；
      // T37：start 只后台启动，handler 同步返回——input handler 的 await 链一旦吊住（路由/引擎驱动），
      // pi 主循环破在首条 prompt 上，后续输入全部静默落入 pendingUserInputs 缓冲（问答答案被吞根因）
      if (r.target === "start") {
        void beginRun(text);
        return { action: "handled" };
      }
      if (r.target === "chat-continue") {
        // 交互v2#3：粘性续答——不回显（pi 原生渲染已含用户输入，同 T27）、不重路由、不建 run；
        // 同一通道复用 deliverAs:followUp 排队兑底（streaming 期连发不 throw）
        enterChatTools(); // 交互v3 ⑥：粘性续答同样只读（与首条直答同一工具策略）
        void Promise.resolve(apiRef?.sendUserMessage(text, { deliverAs: "followUp" })).catch((e) => say(`⚠ ${String(e)}`));
        void ledger.appendConversation(opts.projectRoot, `- chat [chat/直答] ${text.slice(0, 40)} → pi 原生会话续答（无产物）`).catch(() => {});
        return { action: "handled" };
      }
      echoUser();
      switch (r.target) {
        case "answer":
          phase = currentRunId ? "run" : "idle";
          answerResolver?.(text);
          answerResolver = null;
          break;
        case "gate": {
          const cmd = r.gateCommand;
          if (!cmd) break;
          if (cmd.kind === "shelve") {
            // 门禁第五动词（交互 P0）：s=搁置——run 转 stopped 可续（既有 stopActiveRun 能力入口化）；不入 decide
            void stopActiveRun();
            break;
          }
          let d: GateDecision;
          if (cmd.kind === "approve") d = { kind: "approve" };
          else if (cmd.kind === "reject") d = { kind: "reject" };
          else d = { kind: "request_changes", note: cmd.note };
          decide(d);
          break;
        }
        case "gate-hint":
          ctx.ui.notify(r.hint ?? gateHint(), "info");
          break;
        case "resume": {
          // 交互 P2：「继续」续最新 ·「继续 <runId>」续指定（不存在/不可续由 engine.resume 报错上屏）
          const id = r.resumeId ?? pendingResume;
          if (id) {
            pendingResume = null;
            void resumeRun(id);
          } else {
            ctx.ui.notify("没有可恢复的循环", "info");
          }
          break;
        }
        case "queue":
          void enqueueQueuedRequest(text);
          break;
        case "steer": {
          if (currentRunId) {
            // 交互 P0：直答前缀 0 在运行期不被 honored 为 chat（并发投递 pi 会话不安全），但裸前缀不得泄漏进 steering 文本——剥除后注入
            const p = parsePrefix(text);
            // 交互升级：活跃步流式期回合内直注（当前工具批次后生效）；间隙/门禁前落队下一步边界（契约 13 兜底）。回显去向（P0：零回显曾不可确认）
            const live = engine.steer(currentRunId, p.path === "chat" ? p.text : text);
            say(live ? "↪ 插话已送达当前步（当前工具轮结束后生效）" : "↪ 插话已记录，将在下一步边界生效");
          }
          break;
        }
        case "routing-queue":
          // 路由中：入队不丢字（回显+瞬时提示），路由完成后统一注入
          routingBuffer.push(text);
          ctx.ui.notify("已记录，路由完成后注入", "info");
          break;
        case "ignore":
          if (r.hint) ctx.ui.notify(r.hint, "info");
          break;
      }
      return { action: "handled" }; // genpi 接管输入：pi 会话不自行启动 agent 轮
    });
  };

  // ---- 装配 pi 会话与 InteractiveMode ----
  const createRuntime: import("@earendil-works/pi-coding-agent").CreateAgentSessionRuntimeFactory = async ({
    cwd,
    sessionManager,
    sessionStartEvent,
  }) => {
    const services = await pi.createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [genpiExtension, createGenpiCoreExtension({ projectRoot: opts.projectRoot })] },
    });
    return {
      ...(await pi.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
      services,
      diagnostics: services.diagnostics,
    };
  };
  const runtime = await pi.createAgentSessionRuntime(createRuntime, {
    cwd: opts.projectRoot,
    agentDir,
    sessionManager: pi.SessionManager.create(opts.projectRoot, join(agentDir, "sessions")),
  });
  const mode = new pi.InteractiveMode(runtime, {});
  // kill -INT → 与 Ctrl+C ×2 同路的优雅 shutdown。此前 pi 依赖的 signal-exit 在「只剩自己监听」时重发信号，
 // 进程被默认动作打死（exit −2），终端停在备用屏幕；本监听器存在即阻止重发。
 // 走 ExtensionContext.shutdown()（公开，任意上下文可用）；扩展尚未绑定时退回 exit(130)，由 bin exit 钩子恢复终端。
 // 注：Ctrl+Z 挂起期间 pi 会临时忽略 SIGINT（shell 里的 Ctrl+C 不得杀死后台进程）——那是对 signal-exit 重发而言；
 // 本监听器在挂起期间收到 SIGINT（仅 kill -INT 可致，Ctrl+C 走不到后台进程）将于 fg 时优雅退出，可 --resume 续跑。
  process.on("SIGINT", () => {
    if (shutdownRef) shutdownRef();
    else process.exit(130);
  });
  // 进程安全层 ②：自此 pi 接管终端（备用屏幕/鼠标/kitty），退出兜底才发恢复序列。
  // 必须紧贴 mode.run()：此前任何失败都不得触发 ?1049l（未配对时 Ghostty 会擦掉当前屏幕）
  markTuiStarted();
  await mode.run();
  await runtime.dispose();
  return 0;
}

// ---------- 演示模式（非 TTY 安全，CI 可验收） ----------

export async function runDemoMode(): Promise<number> {
  const frames = [
    renderWelcome(),
    `› 加定时发布\n\n${fmtRoute("feature", "新功能/改动", "model")}`,
    "❓ 定时到点自动上线？\n\n› 是，到点自动 visible",
    "▸ IMPLEMENT\n[IMPLEMENT] T1 schema 迁移 ✓\n[IMPLEMENT] T2 定时任务 ✓",
    renderGateBlock({ gate: "GATE_DESIGN", artifact: "design.md（23 行）" }),
    "› p\n\n# 设计\nscheduled_at timestamptz，到点自动 visible\n…（全文 23 行）",
    renderGateBlock({ gate: "GATE_MR", artifact: "MR 变更摘要" }),
    "› p\n\n提交：\n- feat: 定时发布\n\n变更统计：\n src/schema.sql | 2 +\n api/publish.ts | 42 ++++++++--",
    "✔ 定时发布已交付（MR #12）",
  ];
  for (const f of frames) {
    console.log(`${f}\n`);
    await new Promise((r) => setTimeout(r, 60));
  }
  console.log("✔ demo 完成");
  return 0;
}
