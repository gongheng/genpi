// TUI 应用层：直接嵌入 pi 的 InteractiveMode（真 pi TUI：编辑器/footer/主题/模型切换/会话持久化），
// genpi 以编排扩展接入：input 事件接管用户输入（分流：答题 > 门禁 > 新循环 > steering），
// sendMessage 显示进度，ui.select 模态门禁（机器强制），setStatus footer 常显状态机位置。
// headless LoopEngine 与全部契约（worktree 隔离/预算/台账/门禁）原样保留。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { matchesKey } from "@earendil-works/pi-tui";
import pkg from "../../package.json" with { type: "json" };
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { EngineEvent, GateDecision, PathId, StepRunner } from "../types";
import { applyDataRoot } from "../config";
import { markTuiStarted } from "../safety";
import { bootstrap } from "../engine/bootstrap";
import { isResumable } from "../engine/ledger";
import { fmtUsage } from "../engine/loop-engine";
import { UPGRADE_TOOL_NAME, chatToolPolicy, heuristicRoute, isQuestionShaped, parsePrefix, routeRequest } from "../router";
import { applyDelta, createStepLiveState, cutBoundary, fmtRoute, fmtStepDigest, formatHistoryLines, gateHint, renderGateBlock, renderStepLiveView, renderWelcome } from "./screens";

export const VERSION = pkg.version; // 单源：package.json（消 dual-maintenance 漂移）

// ---------- 门禁命令解析（纯函数，测试面） ----------

export type GateCommand = { kind: "approve" } | { kind: "request_changes"; note: string } | { kind: "reject" } | null;

/** 聊天内门禁命令：a/批准/通过 → 批准；c <意见> → 要求修改；r/终止 → 终止。其余返回 null。 */
export function parseGateCommand(input: string): { command: GateCommand; hint?: string } {
  const text = input.trim();
  if (/^(a|批准|通过|approve|yes|ok)$/i.test(text)) return { command: { kind: "approve" } };
  if (/^(r|终止|停止|reject|stop)$/i.test(text)) return { command: { kind: "reject" } };
  const changes = /^(?:c|改|修改)[:：\s]*(.*)$/is.exec(text);
  if (changes) {
    const note = changes[1].trim();
    if (!note) return { command: null, hint: "要求修改请附意见：c <修改意见>" };
    return { command: { kind: "request_changes", note } };
  }
  return { command: null, hint: gateHint() };
}

// ---------- 输入分流（纯函数，测试面） ----------

export type InputPhase = "idle" | "routing" | "run" | "gate" | "awaiting-answer";

/**
 * ESC 输入判定（纯函数，测试面）：pi-tui matchesKey 同时覆盖 legacy（裸 \x1b）与 Kitty 键盘协议
 * （\x1b[27u 等）——旧版只比裸 \x1b，而 pi 会启用 Kitty 协议（flags=7），在 Kitty/WezTerm/Ghostty/
 * 新版 iTerm 等终端 ESC 完全死键（不中断也无提示的根因）；ctrl+ESC 等修饰组合不误判。
 */
/** input 事件拦截门（纯函数，测试面）：genpi 只接管用户手打（source: "interactive"）。
 * pi 的 prompt() 对所有来源派发 input 事件（1.7.0 首发实测，1.10.0 复核未变）——程序化 sendUserMessage（source: "extension"）若也被拦截，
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
): {
  target: "answer" | "gate" | "gate-hint" | "start" | "steer" | "resume" | "routing-queue" | "chat-continue" | "ignore";
  gateCommand?: GateCommand;
  hint?: string;
} {
  const text = input.trim();
  if (!text) return { target: "ignore" };
  if (phase === "awaiting-answer") return { target: "answer" };
  if (phase === "gate") {
    const { command, hint } = parseGateCommand(text);
    if (!command) return { target: "gate-hint", hint };
    return { target: "gate", gateCommand: command };
  }
  // routing 期输入入队（日常手感#1）：等路由那几秒打的字不丢——路由完成后注入
  // （工作路径→steering；chat→followUp 后续消息）
  if (phase === "routing") return { target: "routing-queue" };
  // v1.7：空闲且有未完循环时，「继续」优先于新需求（新需求走 start 自动搁置）
  if (phase === "idle" && !currentRunId && hasPendingResume && /^(继续|continue|resume|续跑)$/i.test(text)) {
    return { target: "resume" };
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
  /** 上次中断的活跃 run（打开时提示，不自动复活；continue 续跑 / 新需求自动搁置，v1.7） */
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
  function refreshFooter(): void {
    status(`${currentPath} · ${footerState}${footerBudget ? ` · ${footerBudget}` : ""}`);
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

  // 契约 24/A：最近完成轮（followUp 承接目标）；run_done 时从台账捕获（对 started/resumed 均可靠）
  let lastDone: { runId: string; request: string } | null = null;
  const captureLastDone = (runId: string) =>
    (async () => {
      try {
        const rec = await ledger.readRun(await ledger.runDir(opts.projectRoot, runId));
        lastDone = { runId, request: rec.request };
      } catch {
        /* 台账不可读则不承接 */
      }
    })();

  function onEvent(e: EngineEvent): void {
    switch (e.type) {
      case "state_entered":
        endStreamWidget();
        live = createStepLiveState(e.state);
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
        handleGate(e.gate, e.artifactPath, e.preview);
        break;
      case "run_done":
        endStreamWidget();
        say(`✔ ${cutBoundary(e.summary, 80)}${e.usage ? `（全程 ${fmtUsage(e.usage)}）` : ""}`); // T34 要点 + 日常手感#4：全程成本总账
        status(undefined);
        void captureLastDone(e.runId); // 契约 24：记最近完成轮，供下一轮 followUp 承接
        currentRunId = null;
        phase = "idle";
        break;
      case "run_stopped":
        endStreamWidget();
        say(`⏹ ${e.reason}（台账已存，可 --resume 续跑）`);
        status(undefined);
        currentRunId = null;
        phase = "idle";
        pendingResume = e.runId; // 中断/耗尽/搁置后回「继续」可续跑（引擎已支持 stopped 恢复，v1.8）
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
  let gateTaught = false; // 首门禁带 a/c/r/p 教学，此后 1 行化（T26）

  function handleGate(gate: string, artifactPath: string, preview?: string): void {
    phase = "gate";
    status(`${currentPath} · ${gate} · 等待审批`);
    gatePreviewText = () => preview ?? artifactPreview(opts.projectRoot, artifactPath);
    const meta = gateMetaNote(opts.projectRoot, artifactPath);
    // 不倒产物正文（防刷屏）；预览由 p 拉取；首门禁两行含教学，后续一行（T26）
    say(renderGateBlock({ gate, artifact: `${artifactPath}${meta}` }, !gateTaught));
    gateTaught = true;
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
        const dir = await ledger.runDir(opts.projectRoot, target);
        const raw = readFileSync(join(dir, "phase-history.jsonl"), "utf8").split("\n").filter(Boolean);
        say(`📋 ${target} 最近转移：\n${formatHistoryLines(raw, n)}`);
      } catch {
        say("（历史不可读：run 可能已清理）");
      }
    })();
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
        .appendRouting(opts.projectRoot, { ts: new Date().toISOString(), path: route.path, by: route.by, tier: route.tier, ms: Date.now() - t0, text: request.slice(0, 64) })
        .catch(() => {});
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
      // 交互v3 ⑥：工作路径确认后才恢复全集（自审六遍修正——原先在路由前恢复是错的）：
      //  · 工作 run 与模型路由都在各自自建会话里跑，不依赖 TUI 会话工具集；恢复全集唯一的真实需要是「工作路径判定后，
      //    用户下一次普通输入」
      //  · 路由前恢复会打开窗口：直答→追问排队(followUp)→非问句→恢复全集→追问被消费时已是全集，只读护栏被洗白
      if (toolPolicyAtRoute("post-route", route) === "restore") restoreFullTools();
      // v1.7：新需求优先——自动搁置旧活跃 run（台账保留，入口永不阻塞）；chat 不触发搁置
      const active = (await ledger.listRuns(opts.projectRoot)).find((r) => r.status === "active" || r.status === "gate");
      if (active) {
        await engine.stop(active.id, "新需求优先，自动搁置");
        pendingResume = null;
      }
      currentPath = route.path;
      // 交互v2#2：JIT 触达——问句形被判 research/prd 时事后提示 0 直答（路线行内换行，非选项屏，不违 screens 契约）；
      // 显式前缀指定（如 4 xxx）是明确意志，不提示
      const jitHint =
        !parsePrefix(request).path && (route.path === "research" || route.path === "prd") && isQuestionShaped(request)
          ? "\n💡 这类问答可用前缀 0 直答（不建 run、不落文档）"
          : "";
      say(fmtRoute(route.path, route.reason, route.by, { tier: route.tier, waive: route.waive, title: route.title, followUp: route.followUp }) + jitHint);
      // runId 创建即注入、提前进入 run 相位：初始 drive（CLARIFY/DESIGN…）期间 escape/steering 即可用；
      // v1.9：tier/CLARIFY 豁免随路由结果透传引擎（契约 20/21）
      // T37：绝不在 input handler 的 await 链上驱动引擎——engine.start 会一路 await 到 ask() 挂起（Q&A）
      // 或 gate/done，pi 主循环 `while: await getUserInput(); await session.prompt()` 被吊死在首条 prompt 上，
      // 期间 onInputCallback 未注册，后续所有提交落入 pi 的 pendingUserInputs 缓冲被静默吞掉
      // （实测：Q&A ❓ 后输入的答案无回显、无 hint、引擎收不到——「文字没了」根因）。
      // 后台驱动 + 异常自报；phase/currentRunId 仍以事件为准（run_done/run_stopped/gate_opened）。
      phase = "run";
      chatSticky = false; // 交互v2#3：工作路径退出问答粘性
      void engine
        .start(currentPath, route.text, (id) => {
          currentRunId = id;
          // routing 期缓冲的输入：工作路径→steering 注入（runId 已建，首步指令即携带）；带前缀者重新路由（自审五遍）
          drainRoutingBuffer({
            plain: (t) => engine.steer(id, t),
            prefixed: (t) => void beginRun(t),
          });
        }, { tier: route.tier, waiveClarify: route.waive, waiveReason: route.reason, title: route.title, parentRunId: route.followUp && lastDone ? lastDone.runId : undefined, routeBy: route.by, routeReason: route.reason })
        .catch((e) => {
          say(`⚠ ${String(e)}`);
          currentRunId = null;
          phase = "idle";
          status(undefined);
          routingBuffer = []; // 启动失败：缓冲随错丢弃（错误已上屏）
        });
    } catch (e) {
      say(`⚠ ${String(e)}`);
      currentRunId = null;
      phase = "idle";
      restoreFullTools(); // 自审八遍：idle 的含义是「pi 原生可用」——任何回 idle 的路径都不得把会话留在只读陷阱（路由/台账报错时工具集可能仍是上一轮直答的只读）
      status(undefined);
    }
  }

  async function resumeRun(runId: string): Promise<void> {
    pendingResume = null;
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
    // 用 CustomMessageComponent（与原 custom message 同组件，视觉一致），仅 entry_appended 单路径渲染
    const asText = (data: unknown): string => String((data as { text?: string } | undefined)?.text ?? "");
    pi.registerEntryRenderer("genpi/progress", (entry) =>
      new piSdk.CustomMessageComponent({ role: "custom", customType: "genpi/progress", content: asText(entry.data), display: true, timestamp: Date.parse(entry.timestamp) || Date.now() }),
    );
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
      // 刷新，但欢迎与续跑提示整个进程只发一次（/new /resume 切会话同理不重发，状态与 session 无关）
      if (booted) return;
      booted = true;
      void (async () => {
        try {
          const runs = await ledger.listRuns(opts.projectRoot);
          if (opts.resumeRunId) {
            await resumeRun(opts.resumeRunId); // 显式 --resume 才直接续跑
            return;
          }
          // v1.7：打开不再自动复活旧 run——只提示，用户主导（continue 续跑 / 新需求自动搁置旧的）；v1.8：stopped（中断/搁置/耗尽）同样可续跑
          const resumable = runs.filter((r) => isResumable(r.status)).at(-1);
          pendingResume = resumable?.id ?? null;
          // T32 根治：欢迎/续跑提示改走 widget——聊天容器的启动期消息会被 pi 双添加
          // （entry_appended 实时路径 + renderInitialMessages 追加式重画，不清空容器）；
          // widget 按键替换天然单份，且欢迎语仅空闲时相关，开跑/首输入即隐
          const welcomeLines = renderWelcome().split("\n");
          if (resumable) {
            welcomeLines.push("", `⏸ 有未完成循环「${resumable.title ?? resumable.id}」（${resumable.id}）`, "回「继续」续跑 · /genpi-stop 放弃 · 直接输入新需求将自动搁置它（台账保留）");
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
      // 乱码/满屏根因修复（契约 28）：pi 的 prompt() 对所有来源都派发 input 事件（1.10.0 复核未变；_preparePrompt →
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
      // T35：pi 原生命令透传——/resume /new /theme 等斜杠命令曾被 input 接管当需求路由
      // （实测 /resume 被吞成 [genpi/progress] 路由消息，会话选择器永不出现）；genpi 自有命令除外
      if ((phase === "idle" || phase === "run" || phase === "gate" || phase === "awaiting-answer") && text.startsWith("/") && !/^\/genpi\b/i.test(text)) {
        return { action: "continue" };
      }
      const echoUser = () => pi.appendEntry("genpi/user", { text: `› ${text}` });
      // /genpi log [n]：查看当前/最近 run 的转移史尾部（T30 观测性；目标=当前 run→最近完成轮→台账最新）
      const logm = /^\/genpi\s+log(\s+(\d+))?$/i.exec(text);
      if (logm) {
        echoUser();
        void showGenpiLog(Number(logm[2] ?? 15)); // fire-and-forget（T37：input handler 不得 await 异步链）
        return { action: "handled" };
      }
      // 门禁期预览命令：p 拉取审批对象内容（按需，不默认刷屏）
      if (phase === "gate" && /^(p|预览|preview)$/i.test(text)) {
        echoUser();
        say(gatePreviewText());
        return { action: "handled" };
      }
      // Q&A 期 /genpi-stop 不能被抢答吞掉（自洽修复）：显式走废弃流程；答案出口只留给真回答
      if (phase === "awaiting-answer" && /^\/genpi-stop$/i.test(text)) {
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
        case "resume":
          if (pendingResume) {
            const id = pendingResume;
            pendingResume = null;
            void resumeRun(id);
          } else {
            ctx.ui.notify("没有可恢复的循环", "info");
          }
          break;
        case "steer":
          if (currentRunId) engine.steer(currentRunId, text);
          break;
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
      resourceLoaderOptions: { extensionFactories: [genpiExtension] },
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
    `› 加定时发布\n\n${fmtRoute("feature", "模型判断", "model")}`,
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
