// 无头会话编排（契约 29）：相位机 + 输入分流——复用 tui/app.ts、router 的纯函数，驱动同一 LoopEngine / 只读 chat 会话；
// 输出「消息 / 工具事件」（SessionUpdate），不碰协议帧。T1 范围：握手后的欢迎/无凭证指引/仅路由（不启动引擎）；
// 其余输入语义与引擎事件映射由 T2-T6 逐个接线。
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { Bootstrapped, BootstrapOptions } from "../engine/bootstrap";
import { isQuestionShaped, parsePrefix, routeRequest } from "../router";
import { routeUserInput, type InputPhase } from "../tui/app";
import { fmtRoute } from "../tui/screens";
import type { EngineEvent, PathId } from "../types";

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
  private currentRunId: string | null = null;
  private pendingResume: string | null = null;
  private chatSticky = false;
  /** 回合挂起等待者：停点到达时以停止原因统一结算（T2 起由引擎事件触发） */
  private waiters = new Set<(r: { stopReason: StopReason }) => void>();

  constructor(
    private deps: ConversationDeps,
    private emit: (u: SessionUpdate) => void,
  ) {
    this.#booted = deps.bootstrap({
      projectRoot: deps.projectRoot,
      home: deps.home,
      emit: (e) => this.onEvent(e),
      ask: () => {
        throw new Error("❓ 作答尚未接线（T2）");
      },
      defaultModel: () => undefined,
    });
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

  /** 一条 session/prompt = 一个回合：到达停点时以 stopReason 结算（T1：路由即停点） */
  send(text: string): Promise<{ stopReason: StopReason }> {
    if (!text.trim()) return Promise.resolve({ stopReason: "end_turn" });
    if (!this.deps.hasCredentials()) {
      this.say(`genpi 首次使用：数据根在 ${this.deps.agentDir}\n请先配置模型凭证（把 pi 的 auth.json/settings.json 放入上述目录，或运行 pi 并复制其 ~/.pi/agent 配置）。\n详见 README「首次配置」。`);
      return Promise.resolve({ stopReason: "end_turn" });
    }
    const r = routeUserInput(this.#phase, this.currentRunId, text, this.pendingResume !== null, this.chatSticky);
    if (r.target === "start") return this.beginRun(text);
    this.say("⚠ 该输入语义尚未接线"); // answer/gate/gate-hint/resume/steer/routing-queue/chat-continue：T2-T6 逐个替换
    return Promise.resolve({ stopReason: "end_turn" });
  }

  /** 新需求：路由（与 TUI 同一 routeRequest）→ 路由决策入史 → 路线消息 + 线程标题。T2 接 engine.start。 */
  private beginRun(text: string): Promise<{ stopReason: StopReason }> {
    this.#phase = "routing";
    const turn = this.waitTurn();
    void (async () => {
      const t0 = Date.now();
      const route = await routeRequest(text, this.deps.classify, { allowCodePaths: this.deps.hasGit });
      void this.ledger // 写失败绝不阻塞路由
        .appendRouting(this.deps.projectRoot, { ts: new Date().toISOString(), path: route.path, by: route.by, tier: route.tier, ms: Date.now() - t0, text: text.slice(0, 64) })
        .catch(() => {});
      if (route.path === "chat") {
        this.say("⚠ 只读直答尚未接线"); // T6 替换
        this.#phase = "idle";
        this.endTurn("end_turn");
        return;
      }
      const jitHint =
        !parsePrefix(text).path && (route.path === "research" || route.path === "prd") && isQuestionShaped(text) ? "\n💡 这类问答可用前缀 0 直答（不建 run、不落文档）" : "";
      this.say(fmtRoute(route.path, route.reason, route.by, { tier: route.tier, waive: route.waive, title: route.title, followUp: route.followUp }) + jitHint);
      this.emit({ sessionUpdate: "session_info_update", title: route.title }); // 线程标题 = run 标题（SHOULD）
      this.#phase = "idle";
      this.endTurn("end_turn"); // T2：engine.start 后台驱动，回合挂到停点
    })().catch((e) => {
      this.say(`⚠ ${String(e)}`);
      this.#phase = "idle";
      this.endTurn("end_turn");
    });
    return turn;
  }

  /** session/cancel = TUI 的 ESC（T4 填充四相位语义） */
  cancel(): void {}
  /** 连接关闭收尾：停活跃 run、dispose chat（T7 填充） */
  async shutdown(_reason: string): Promise<void> {}
  /** 引擎事件 → 消息 / 停点（T2 填充） */
  onEvent(_e: EngineEvent): void {}

  private say(text: string): void {
    this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  }
  private waitTurn(): Promise<{ stopReason: StopReason }> {
    return new Promise((resolve) => this.waiters.add(resolve));
  }
  private endTurn(reason: StopReason): void {
    const w = [...this.waiters];
    this.waiters.clear();
    for (const resolve of w) resolve({ stopReason: reason });
  }
}
