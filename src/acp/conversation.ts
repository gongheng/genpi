// 无头会话编排（契约 29）：相位机 + 输入分流——复用 tui/app.ts、router 的纯函数，驱动同一 LoopEngine / 只读 chat 会话；
// 输出「消息 / 工具事件」（SessionUpdate），不碰协议帧。
// 回合模型：一条 session/prompt = 一个回合，挂到停点（gate_opened / agent_question / run_done / run_stopped）才以 stopReason 结算；
// 引擎在后台驱动，期间事件持续以 session/update 流出。
// 接线进度：T1 握手/欢迎/无凭证 → T2 工作路径 engine.start + 引擎事件映射 → T3 门禁 a/c/r/p 作答 → T4 ❓/中断/续跑/废弃/日志 → T5 并发护栏 → T6 chat 只读直答 → T7 关闭。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { Bootstrapped, BootstrapOptions } from "../engine/bootstrap";
import { isResumable } from "../engine/ledger";
import { GenpiActiveRunError } from "../engine/loop-engine";
import { createThread, currentThread, setCurrentThread } from "../engine/threads";
import { isQuestionShaped, parsePrefix, routeRequest } from "../router";
import { artifactPreview, escapeAction, routeUserInput, splitRoutingBuffer, type InputPhase } from "../tui/app";
import { fmtRoute, formatHistoryLines, gateHint, GATE_PREVIEW_RE, GENPI_STOP_RE } from "../tui/screens";
import type { EngineEvent, PathId } from "../types";
import { createYamlFilter, mapEngineEvent, mapPiEvent, type MapContext } from "./mapper";

/** 只读 chat 会话（pi 原生会话的抽象；T6 的生产工厂与测试假会话同此形状） */
export interface ChatSession {
  prompt(text: string): Promise<void>;
  subscribe(cb: (ev: unknown) => void): () => void;
  abort(): void;
  dispose(): void;
  activeToolNames?(): string[];
}
export type ChatSessionFactory = (o: { cwd: string; agentDir: string; onUpgrade: (p: { path: PathId; title: string; reason: string }) => void }) => Promise<ChatSession>;
export type StopReason = "end_turn" | "cancelled";
export type TurnResult = { stopReason: StopReason };

/** 一个回合（一次 session/prompt 的响应）：只结算一次；cancelled 是本回合自己的取消标志（不与其它回合共享） */
export interface Turn {
  readonly promise: Promise<TurnResult>;
  cancelled: boolean;
  settle(reason: StopReason): void;
}
function newTurn(): Turn {
  let resolve!: (r: TurnResult) => void;
  const promise = new Promise<TurnResult>((r) => (resolve = r));
  let settled = false;
  return { promise, cancelled: false, settle: (reason) => {
    if (settled) return;
    settled = true;
    resolve({ stopReason: reason });
  } };
}

export interface ConversationDeps {
  projectRoot: string;
  /** 启动目录；与 projectRoot 不同（子目录按 git toplevel 解析）时在欢迎区提示 */
  cwd?: string;
  hasGit: boolean;
  home?: string;
  agentDir: string;
  bootstrap: (o: BootstrapOptions) => Bootstrapped;
  classify: Parameters<typeof routeRequest>[1];
  chatSession: ChatSessionFactory;
  hasCredentials: () => boolean;
}

export class Conversation {
  #booted: Bootstrapped;
  #phase: InputPhase = "idle";
  private ctx: MapContext;
  private currentRunId: string | null = null;
  private currentPath: PathId = "feature";
  private pendingResume: string | null = null;
  /** 欢迎期可续跑目标就位（最新 active/gate/stopped run，与 TUI 启动期同式）：send 前等待——「继续」与 /genpi-stop 丢弃都依赖它 */
  private ready: Promise<void>;
  private chatSticky = false;
  /** 问答粘性期的只读会话（TUI 的 pi 原生会话等价物）：续答复用——ACP 线程无客户端侧历史，上下文须由 agent 自持；退出粘性（工作路径/恢复 run）或连接关闭时 dispose */
  private chatSession: ChatSession | null = null;
  /** chat 回合进行中（chatTurnNow 执行中）：session/cancel 的目标回合 */
  private streamingTurn: Turn | null = null;
  /** chat 会话代际：exitChat 递增——在途/排队的 chat 回合据此作废（收尾以 cancelled 结算） */
  private chatGen = 0;
  /** 续答串行队列（pi followUp 语义：同一会话同时只跑一个 prompt——并发 prompt 会 throw「already processing」；缓冲补发的多条依次作答） */
  private chatQueue: Promise<void> = Promise.resolve();
  /** 工作回合的 session/cancel 记账（run / 待答相位）：属于下一次工作回合结算（run_stopped 据此以 cancelled 结算；消费即清）。
   *  chat 回合与路由中回合的取消标志在各自的 Turn 上，不在此 */
  private cancelRequested = false;
  /** 路由中的回合（beginRun 入口置位）：routing 相位 session/cancel 的记账目标——路由完成后不建 run/chat */
  private routingTurn: Turn | null = null;
  private answerResolver: ((a: string) => void) | null = null;
  /** routing 期输入缓冲：路由完成后按 splitRoutingBuffer 分发（带前缀者重新路由） */
  private routingBuffer: string[] = [];
  /** 最近完成轮（契约 24/A：followUp 承接目标） */
  private lastDone: { runId: string; request: string } | null = null;
  /** 当前需求线（与 TUI 同一份 .genpi/threads 数据）：同一需求跨 run 共享产物与累积上下文 */
  private currentThreadId: string | null = null;
  private gatePreview: () => string = () => "（无预览）";
  /** 打开的工作回合（至多一个：单活跃 run）：停点到达时以停止原因结算。chat 回合各自持有 Turn，不入此槽——
   *  并发的续答/缓冲补发与工作回合互不误结算 */
  private openWork: Turn | null = null;
  /** 连接已关闭：此后 emit 直接 return（帧无处可去——写已关连接只会得到被拒的 Promise） */
  private closed = false;

  constructor(
    private deps: ConversationDeps,
    private sendUpdate: (u: SessionUpdate) => void,
  ) {
    this.ctx = { yaml: createYamlFilter(), projectRoot: deps.projectRoot };
    this.currentThreadId = currentThread(deps.projectRoot)?.id ?? null;
    this.#booted = deps.bootstrap({
      projectRoot: deps.projectRoot,
      home: deps.home,
      emit: (e) => this.onEvent(e),
      ask: (q) => this.ask(q),
      defaultModel: () => undefined,
    });
    this.ready = this.#booted.ledger
      .listRuns(deps.projectRoot)
      .then((runs) => {
        this.pendingResume = runs.filter((r) => isResumable(r.status)).at(-1)?.id ?? null;
      })
      .catch(() => {});
  }
  get phase(): InputPhase {
    return this.#phase;
  }
  get config() {
    return this.#booted.config;
  }
  get ledger() {
    return this.#booted.ledger;
  }

  /** 一条 session/prompt = 一个回合：到达停点时以 stopReason 结算 */
  async send(text: string): Promise<{ stopReason: StopReason }> {
    await this.ready;
    const trimmed = text.trim();
    if (!trimmed) return { stopReason: "end_turn" };
    if (!this.deps.hasCredentials()) {
      this.say(`genpi 首次使用：数据根在 ${this.deps.agentDir}\n请先配置模型凭证（把 pi 的 auth.json/settings.json 放入上述目录，或运行 pi 并复制其 ~/.pi/agent 配置）。\n详见 README「首次配置」。`);
      return { stopReason: "end_turn" };
    }
    // 与 TUI 同序：/genpi log [n]（含斜杠命令形式 /genpi-log）→ /genpi-stop → 门禁期预览 → routeUserInput
    const log = /^\/genpi(?:\s+log|-log)(\s+(\d+))?$/i.exec(trimmed);
    if (log) {
      await this.showGenpiLog(Number(log[1] ?? 15));
      return { stopReason: "end_turn" };
    }
    if (GENPI_STOP_RE.test(trimmed)) {
      await this.stopActiveRun(); // 运行中搁置的 run_stopped 负责结束那条打开的回合；本条直接结束
      return { stopReason: "end_turn" };
    }
    // 门禁期预览命令（与 TUI 同序，先于 routeUserInput：gate 相位的 p 不被当门禁命令）：按需拉取审批对象，不默认刷屏
    if (this.#phase === "gate" && GATE_PREVIEW_RE.test(trimmed)) {
      this.say(this.gatePreview());
      return { stopReason: "end_turn" };
    }
    // allowQueue=false（契约 33 v1 仅 TUI）：ACP 回合结算模型精细（挂停点/工作回合槽），队列自动接续暂不接入——
    // 前缀输入维持旧行为（run 相位=steering / gate 相位=gate-hint），无静默吞字回归
    const r = routeUserInput(this.#phase, this.currentRunId, trimmed, this.pendingResume !== null, this.chatSticky, false);
    switch (r.target) {
      case "start":
        return this.beginRun(trimmed);
      case "answer": {
        // 先注册等待者再放行引擎：答案注入后引擎同步续跑，下一停点到达时回合已在等待
        const turn = this.waitTurn();
        this.#phase = this.currentRunId ? "run" : "idle";
        this.answerResolver?.(trimmed);
        this.answerResolver = null;
        return turn;
      }
      case "resume":
        if (this.pendingResume) return this.resumeRun(this.pendingResume);
        this.say("没有可恢复的循环");
        return { stopReason: "end_turn" };
      case "gate": {
        // 门禁第五动词 s=搁置（与 TUI 同义，交互 P0）：run → stopped 可续；必须在 decide 之前拦截——
        // decide 对未知 kind 会落 approve 分支，shelve 一旦漏过去就是误合并
        if (r.gateCommand?.kind === "shelve") {
          await this.stopActiveRun();
          return { stopReason: "end_turn" };
        }
        // 回合同样挂到下一停点：approve/request_changes → 引擎续跑到下一门禁或 done；reject → run_done。先注册等待者再放行引擎
        const turn = this.waitTurn();
        this.#phase = "run";
        const runId = this.currentRunId; // gate 相位必随 gate_opened 设置
        if (runId && r.gateCommand) {
          void this.#booted.engine.decide(runId, r.gateCommand).catch((e) => {
            this.say(`⚠ ${String(e)}`);
            this.#phase = "gate"; // 决策未生效（如 run 已被他处终止）：门禁命令仍可用
            this.endTurn("end_turn");
          });
        } else this.endTurn("end_turn");
        return turn;
      }
      case "gate-hint":
        this.say(r.hint ?? gateHint()); // 非法输入：用法提示，门禁状态不变
        return { stopReason: "end_turn" };
      case "routing-queue":
        this.routingBuffer.push(trimmed); // 路由完成后注入（不丢字）；TUI 的 notify 提示在此为消息
        this.say("已记录，路由完成后注入");
        return { stopReason: "end_turn" };
      case "steer": {
        if (this.currentRunId) {
          // 交互 P0：直答前缀 0 运行期维持 steering，但裸前缀不得泄漏进 steering 文本——剥除后注入；回显补零反馈缺口
          const p = parsePrefix(trimmed);
          // 交互升级：活跃步流式期回合内直注（当前工具批次后生效）；间隙/门禁前落队下一步边界（契约 13 兜底）。本条立即结束
          const live = this.#booted.engine.steer(this.currentRunId, p.path === "chat" ? p.text : trimmed);
          this.say(live ? "↪ 插话已送达当前步（当前工具轮结束后生效）" : "↪ 插话已记录，将在下一步边界注入");
        }
        return { stopReason: "end_turn" };
      }
      case "chat-continue": {
        // 粘性续答（与 TUI 同式）：不重路由、不建 run；回合挂到回答完毕（chat 回合自带结算，不入工作回合槽）
        return this.chatTurn(trimmed, true);
      }
      default:
        return { stopReason: "end_turn" }; // ignore（空文本已在入口返回）
    }
  }

  /** 新需求：路由（与 TUI 同一 routeRequest）→ 决策入史 → chat 只读直答 / 工作路径自动搁置旧 run → engine.start 后台驱动（回合挂到停点）。
   *  本请求的回合自持：chat 路径由自己的回答结算；工作路径停点结算。嵌套于在途 run（缓冲的带前缀项重新路由）时不改相位——run 在途，相位以事件为准 */
  private beginRun(text: string): Promise<TurnResult> {
    const turn = newTurn();
    if (this.closed) {
      // 连接已关闭（缓冲补发在 chat 收尾之后到达）：不再路由、不建 run
      turn.settle("cancelled");
      return turn.promise;
    }
    if (!this.currentRunId) {
      this.#phase = "routing";
      this.routingTurn = turn;
    }
    this.routingBuffer = []; // 新一轮路由：缓冲清零（旧残留不跨轮）
    const { engine, ledger } = this.#booted;
    void (async () => {
      const t0 = Date.now();
      const route = await routeRequest(text, this.deps.classify, { allowCodePaths: this.deps.hasGit, lastRun: this.lastDone ?? undefined, routerModel: this.#booted.config.models.router });
      if (turn.cancelled) {
        // 路由期被 session/cancel：路由完成也不建 run/chat，回合以 cancelled 结算
        this.leaveRouting();
        turn.settle("cancelled");
        return;
      }
      void ledger // 写失败绝不阻塞路由
        .appendRouting(this.deps.projectRoot, { ts: new Date().toISOString(), path: route.path, by: route.by, tier: route.tier, ms: Date.now() - t0, text: text.slice(0, 64), ...(route.conflictWith ? { conflictWith: route.conflictWith } : {}), ...(route.routerError ? { routerError: route.routerError.slice(0, 160) } : {}) })
        .catch(() => {});
      if (route.routerError) {
        const err = route.routerError.replace(/\s+/g, " ").slice(0, 120);
        this.say(`⚠ 路由模型不可用：${err}——已用关键词规则兜底（问句默认直答；可用 0-6 前缀强制指定路线）`);
      }
      if (route.path === "chat") {
        // 只读直答（T27）：回合由自己的回答结算；流式期相位仍为 routing——此时的输入入缓冲（T5 同款），cancel 目标为 chat 会话
        const r = await this.chatTurn(route.text, false, true);
        turn.settle(r.stopReason);
        // routing 期缓冲的输入：普通项作为续答补发（串行，同一会话）；带前缀项是明确意志，重新路由（自审五遍）
        this.drainRoutingBuffer({
          plain: (t) => void this.chatTurn(t, true),
          prefixed: (t) => void this.beginRun(t).catch((e) => this.say(`⚠ ${String(e)}`)),
        });
        return;
      }
      // 新需求优先（契约 15）：自动搁置同项目活跃 run（含 TUI 进程留下的），台账保留；其 run_stopped 非当前 run，不结束本回合
      const active = (await ledger.listRuns(this.deps.projectRoot)).find((r) => r.status === "active" || r.status === "gate");
      if (active) {
        await engine.stop(active.id, "新需求优先，自动搁置");
        this.pendingResume = null;
      }
      this.currentPath = route.path;
      // JIT 触达：问句形被判 research/prd 时提示 0 直答；显式前缀指定是明确意志，不提示
      const jitHint =
        !parsePrefix(text).path && (route.path === "research" || route.path === "prd") && isQuestionShaped(text) ? "\n💡 这类问答可用前缀 0 直答（不建 run、不落文档）" : "";
      this.say(fmtRoute(route.path, route.reason, route.by, { tier: route.tier, waive: route.waive, title: route.title, followUp: route.followUp }) + jitHint);
      if (!this.currentThreadId) {
        const th = createThread(this.deps.projectRoot, route.title?.trim() || route.text);
        this.currentThreadId = th.id;
        setCurrentThread(this.deps.projectRoot, th.id);
        this.say(`🧵 需求线「${th.title}」——产物与上下文跨阶段累积`);
      }
      this.emit({ sessionUpdate: "session_info_update", title: route.title }); // 线程标题 = run 标题（SHOULD）
      this.#phase = "run";
      this.exitChat(); // 工作路径退出问答粘性（在途/排队的续答作废，只读会话随之 dispose）
      this.claimWork(turn); // 搁置旧 run 的 run_stopped 结算的是旧回合——此后本回合才成为工作回合
      // runId 创建即回调：初始 drive 期间 steering / 路由期缓冲即可注入
      await engine.start(
        this.currentPath,
        route.text,
        (id) => {
          this.currentRunId = id;
          this.drainRoutingBuffer({
            plain: (t) => engine.steer(id, t),
            prefixed: (t) => void this.beginRun(t).catch((e) => this.say(`⚠ ${String(e)}`)),
          });
        },
        {
          tier: route.tier,
          waiveClarify: route.waive,
          waiveReason: route.reason,
          title: route.title,
          parentRunId: route.followUp && this.lastDone ? this.lastDone.runId : undefined,
          routeBy: route.by,
          routeReason: route.reason,
          threadId: this.currentThreadId ?? undefined,
        },
      );
    })().catch((e) => {
      // 与 TUI 同款自报：单活跃占位被他进程持有（且仍 active、不可接管）→ 提示出路；其余异常原样上屏。相位回 idle，回合结束
      this.say(`⚠ ${e instanceof GenpiActiveRunError ? `${e.message}——可回「继续」续跑它，或在它完成后另起需求` : String(e)}`);
      if (this.openWork === turn) this.openWork = null;
      if (!this.currentRunId) {
        this.#phase = "idle"; // 嵌套失败时在途 run 的相位不受影响
      }
      turn.settle("end_turn");
    });
    return turn.promise;
  }

  /** session/cancel = TUI 的 ESC：动作由 escapeAction 纯函数定（run 中断步骤 / 待答期以中断文本作答），ACP 多一相位——
   * routing 期记在路由中的回合上，路由完成后不建 run/chat；gate/idle 忽略（无回合可结束；门禁用 a/c/r 作答）。 */
  cancel(): void {
    const streaming = this.streamingTurn;
    if (streaming) {
      // chat 流式期：中止只读会话（pi 可能正常 resolve 而非抛错——按该回合自己的取消标志结算 cancelled）；
      // 会话保留，问答粘性不退出；排队的续答不受影响（取消只属于流式中的这一回合）
      streaming.cancelled = true;
      this.chatSession?.abort();
      return;
    }
    const act = escapeAction(this.#phase, this.answerResolver !== null);
    if (act === "abort-step") {
      this.cancelRequested = true;
      // abort 返回 false = 无活跃步骤可断（建会话/worktree 建立窗口）：与 TUI 同款提示，回合保持打开到下一停点
      if (!this.#booted.engine.abort()) this.say("⏹ 当前无活跃步骤（run 启动中，如需放弃用 /genpi-stop）");
      return;
    }
    if (act === "abort-qa") {
      this.answerResolver?.("（用户中断，请停止当前步骤）");
      this.answerResolver = null;
      this.#booted.engine.abort(); // 同步置 abort 标志：引擎 ask 返回后在问/步边界消费，run 转 stopped（无打开回合，由 run_stopped 报）
      this.cancelRequested = true;
      this.say("⏹ 中断当前步骤…（run 保留，可继续或 /genpi-stop 废弃）");
      return;
    }
    const routing = this.routingTurn;
    if (this.#phase === "routing" && routing) routing.cancelled = true;
  }
  /** 连接关闭收尾（契约 29，stdin EOF / Zed 退出）：停活跃 run（尽力，≤2s——释放单活跃占位、置 stopped 可续跑）、
   *  abort+dispose 只读会话（在途/排队的 chat 回合随之以 cancelled 结算）、挂起的 session/prompt 以 cancelled 结算（帧由协议层丢弃）。 */
  async shutdown(reason: string): Promise<void> {
    this.closed = true;
    if (this.currentRunId) {
      await Promise.race([this.#booted.engine.stop(this.currentRunId, reason), new Promise<void>((r) => setTimeout(r, 2000).unref())]);
    }
    this.exitChat();
    this.endTurn("cancelled");
  }

  /** 「继续」：从台账续跑搁置/中断的 run（与 TUI resumeRun 同式）；回合挂到续跑后的首个停点 */
  private resumeRun(runId: string): Promise<TurnResult> {
    this.pendingResume = null;
    this.exitChat(); // 恢复工作相位，退出问答粘性
    this.say(`恢复运行 ${runId}…`);
    this.currentRunId = runId;
    this.#phase = "run";
    const turn = this.waitTurn();
    void (async () => {
      try {
        const rec = await this.ledger.readRun(await this.ledger.runDir(this.deps.projectRoot, runId));
        this.currentThreadId = rec.threadId ?? null;
        setCurrentThread(this.deps.projectRoot, this.currentThreadId);
      } catch {
        /* 台账不可读：engine.resume 会报错 */
      }
      try {
        await this.#booted.engine.resume(runId);
      } catch (e) {
        this.say(`⚠ ${String(e)}`);
        this.currentRunId = null;
        this.#phase = "idle";
        this.endTurn("end_turn");
      }
    })();
    return turn;
  }

  /** chat 直答一轮（回合自带结算，不入工作回合槽）：串行排队后执行；任何失败（会话建不起来 / SDK 异常）都以 ⚠ 自报并结算本回合——回合绝不悬挂，粘性不建立。
   *  primary=由 beginRun 路由进入：回答完毕才结束路由段（相位 routing→idle，TUI 同式）并进入问答粘性；
   *  续答（chat-continue / 路由期缓冲补发）不碰相位。缓冲补发的续答无请求，其结算落入空处。 */
  private chatTurn(text: string, sticky: boolean, primary = false): Promise<TurnResult> {
    const turn = newTurn();
    const gen = this.chatGen; // exitChat 递增代际：此前排队的回合作废
    const run = this.chatQueue.then(() => this.chatTurnNow(text, sticky, primary, turn, gen)).catch((e) => {
      this.say(`⚠ ${String(e)}`);
      if (primary) this.leaveRouting();
      turn.settle("end_turn");
    });
    this.chatQueue = run; // 永不 reject：队列不因一次失败卡死
    return turn.promise;
  }

  private async chatTurnNow(text: string, sticky: boolean, primary: boolean, turn: Turn, gen: number): Promise<void> {
    if (gen !== this.chatGen) {
      // 排队期间问答粘性已退出（工作路径/恢复 run/连接关闭）：不再建会话作答
      turn.settle("cancelled");
      return;
    }
    this.chatSession ??= await this.deps.chatSession({
      cwd: this.deps.projectRoot,
      agentDir: this.deps.agentDir,
      // 升级工具被执行（交互v3 α）：只读会话答不了 → 提示用户以前缀发起工作循环；不直接开跑（与 TUI 同文）
      onUpgrade: (p) =>
        this.say(`⚙ 只读会话无法完成「${p.title}」（${p.reason}）——需要升级为工作循环。\n   回复「1 ${p.title}」等前缀指令即开跑（1 feature / 2 bugfix / 3 research / 4 prd / 5 ops / 6 prototype），本对话背景自动带入。`),
    });
    if (primary && turn.cancelled) {
      // 建会话窗口内被 session/cancel（路由期记账）：不开始回答，不建立粘性
      this.exitChat();
      this.leaveRouting();
      turn.settle("cancelled");
      return;
    }
    this.streamingTurn = turn;
    const yaml = createYamlFilter();
    let unsub = (): void => {};
    try {
      unsub = this.chatSession.subscribe((ev) => {
        for (const u of mapPiEvent(ev, { yaml, workingDir: this.deps.projectRoot })) this.emit(u);
      });
      await this.chatSession.prompt(text);
    } catch (e) {
      if (!turn.cancelled && gen === this.chatGen) this.say(`⚠ ${String(e)}`); // abort 后 pi 可能 reject：作废的回合静默
    } finally {
      unsub();
      this.streamingTurn = null;
    }
    // chat 轮次入滚动背景（交互v2#4：后续 run 首步自动携带——「先问清楚再动手」不丢背景）；写失败不阻塞
    void this.ledger.appendConversation(this.deps.projectRoot, `- chat [chat/直答] ${text.slice(0, 40)} → pi 原生会话${sticky ? "续答" : "直答"}（无产物）`).catch(() => {});
    if (primary) {
      // 路由段终点（相位仍为 routing——嵌套于在途 run 时相位已是 run/gate/awaiting-answer，事件为准，不触碰）：直答期相位 idle（TUI 同式）+ 问答粘性
      this.leaveRouting();
      this.chatSticky = this.#phase === "idle";
    }
    turn.settle(turn.cancelled || gen !== this.chatGen ? "cancelled" : "end_turn"); // 流式期被 cancel / 收尾前粘性已退出
  }

  /** 退出问答粘性：在途与排队的 chat 回合作废（代际递增，收尾以 cancelled 结算）、只读会话 abort+dispose。
   *  调用点：工作路径 / 恢复 run / 连接关闭 / 建会话窗口内被 cancel */
  private exitChat(): void {
    this.chatSticky = false;
    this.chatGen++;
    const s = this.chatSession;
    this.chatSession = null;
    s?.abort();
    s?.dispose();
  }

  /** 路由段终点：相位仍为 routing（嵌套于在途 run 时相位已是 run/gate/awaiting-answer——事件为准）才转 idle */
  private leaveRouting(): void {
    if (this.#phase === "routing") this.#phase = "idle";
  }

  /** /genpi-stop（与 TUI stopActiveRun 同式）：运行中/gate 期 = 搁置可续（先答挂起问题再 stop）；
   * 欢迎期对搁置 run = 终态丢弃（⏸ 提示链不再轮换，「继续」不再指向它）；台账兜底找活跃 run。 */
  private async stopActiveRun(): Promise<void> {
    let runId: string | null = this.currentRunId;
    if (!runId) runId = (await this.ledger.listRuns(this.deps.projectRoot)).find((r) => r.status === "active" || r.status === "gate")?.id ?? null;
    if (!runId && this.pendingResume) {
      const id = this.pendingResume;
      this.pendingResume = null; // 「继续」不再指向已丢弃 run
      try {
        await this.#booted.engine.discard(id, "人工丢弃（欢迎期 /genpi-stop 放弃）");
        this.say(`🗑 已丢弃搁置 run ${id}（终态，台账保留不可恢复）`);
      } catch (e) {
        this.say(`⚠ ${String(e)}`);
      }
      return;
    }
    if (!runId) {
      this.say("当前没有活跃 run");
      return;
    }
    if (this.answerResolver) {
      this.answerResolver("（用户已废弃 run，请停止当前步骤）");
      this.answerResolver = null;
    }
    await this.#booted.engine.stop(runId); // 默认原因「人工废弃」；run_stopped 负责结束打开的回合与 ⏹ 提示
  }

  /** /genpi log [n]（与 TUI 同式）：目标 = 当前 run → 最近完成轮 → 台账最新 */
  private async showGenpiLog(n: number): Promise<void> {
    try {
      const target = this.currentRunId ?? this.lastDone?.runId ?? (await this.ledger.listRuns(this.deps.projectRoot)).at(-1)?.id;
      if (!target) {
        this.say("（还没有任何 run）");
        return;
      }
      const dir = await this.ledger.runDir(this.deps.projectRoot, target);
      const raw = readFileSync(join(dir, "phase-history.jsonl"), "utf8").split("\n").filter(Boolean);
      this.say(`📋 ${target} 最近转移：\n${formatHistoryLines(raw, n)}`);
    } catch {
      this.say("（历史不可读：run 可能已清理）");
    }
  }

  /** 引擎事件 → 消息（经 mapper）+ 停点结算。相位/currentRunId 以事件为准（与 TUI 同）。 */
  onEvent(e: EngineEvent): void {
    const r = mapEngineEvent(e, this.ctx);
    for (const u of r.updates) this.emit(u);
    switch (e.type) {
      case "gate_opened":
        this.#phase = "gate";
        this.currentRunId = e.runId;
        this.gatePreview = () => e.preview ?? artifactPreview(this.deps.projectRoot, e.artifactPath); // p 命令按需拉取（MR 用引擎 diff 统计，文件型取头部）
        this.endTurn("end_turn");
        break;
      case "agent_question":
        this.endTurn("end_turn"); // 引擎紧随本事件同步调 ask()：相位转 awaiting-answer，下一条 prompt 即答案
        break;
      case "run_done":
        this.captureLastDone(e.runId);
        this.currentRunId = null;
        this.#phase = "idle";
        this.endTurn("end_turn");
        break;
      case "run_stopped":
        if (e.runId !== this.currentRunId) return; // 他者 run 被搁置（新需求优先）：⏹ 消息已发，本回合不受影响
        this.currentRunId = null;
        this.#phase = "idle";
        this.pendingResume = e.runId; // 中断/耗尽/搁置后回「继续」可续跑
        this.endTurn(this.cancelRequested ? "cancelled" : "end_turn"); // ESC 中断结算为 cancelled（规范要求），/genpi-stop 等人工搁置为 end_turn
        break;
    }
  }

  private ask(q: string): Promise<string> {
    return new Promise((resolve) => {
      this.#phase = "awaiting-answer";
      this.answerResolver = resolve;
    });
  }

  /** routing 期缓冲消费（分流决策在纯函数 splitRoutingBuffer）：先整体取出再分发——beginRun 会重置缓冲 */
  private drainRoutingBuffer(handlers: { plain: (t: string) => void; prefixed: (t: string) => void }): void {
    const split = splitRoutingBuffer(this.routingBuffer);
    this.routingBuffer = split.requeue;
    for (const t of split.plain) handlers.plain(t);
    if (split.reroute) handlers.prefixed(split.reroute);
  }

  private captureLastDone(runId: string): void {
    void (async () => {
      try {
        const rec = await this.ledger.readRun(await this.ledger.runDir(this.deps.projectRoot, runId));
        this.lastDone = { runId, request: rec.request };
      } catch {
        /* 台账不可读则不承接 */
      }
    })();
  }

  private emit(u: SessionUpdate): void {
    if (!this.closed) this.sendUpdate(u);
  }
  private say(text: string): void {
    this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  }
  /** 登记一个工作回合（至多一个：单活跃 run）：停点到达时由 endTurn 结算 */
  private waitTurn(): Promise<TurnResult> {
    const turn = newTurn();
    this.claimWork(turn);
    return turn.promise;
  }
  private claimWork(turn: Turn): void {
    this.openWork?.settle("end_turn"); // 不变量防御：前任未被停点结算即被取代时先行结算，请求绝不悬挂（正常路径不可达）
    this.openWork = turn;
  }
  /** 停点结算工作回合（gate_opened / agent_question / run_done / run_stopped）；chat 回合各自结算，不经此处 */
  private endTurn(reason: StopReason): void {
    this.cancelRequested = false; // 取消标志属于本次回合：结算即消费，不毒害下一回合的 stopped 结算
    const turn = this.openWork;
    this.openWork = null;
    turn?.settle(reason);
  }
}
