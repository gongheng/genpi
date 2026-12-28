// 无头会话（v0.4 · D6 透传）：一次 session/prompt = 一个 pi 原生回合；事件经 mapPiEvent 直通客户端。
// 相位机/路由/门禁/run 已随 D1 拆除——对话是什么就是什么；纪律由核心扩展（guard/记忆）在回合内强制。
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { mapPiEvent } from "./mapper";

/** pi 原生会话抽象（生产工厂与测试假会话同形状） */
export interface ChatSession {
  prompt(text: string): Promise<void>;
  subscribe(cb: (ev: unknown) => void): () => void;
  abort(): void;
  dispose(): void;
  activeToolNames?(): string[];
}
export type ChatSessionFactory = (o: { cwd: string; agentDir: string }) => Promise<ChatSession>;
export type StopReason = "end_turn" | "cancelled";
export type TurnResult = { stopReason: StopReason };

export interface ConversationDeps {
  projectRoot: string;
  agentDir: string;
  /** 启动目录；与 projectRoot 不同（子目录）时 pi 会话以启动目录为 cwd */
  cwd?: string;
  chatSession: ChatSessionFactory;
}

export class Conversation {
  #session: ChatSession | null = null;
  #current: { cancelled: boolean } | null = null;

  constructor(
    private readonly deps: ConversationDeps,
    private readonly out: (u: SessionUpdate) => void,
  ) {}

  async #ensure(): Promise<ChatSession> {
    this.#session ??= await this.deps.chatSession({ cwd: this.deps.cwd ?? this.deps.projectRoot, agentDir: this.deps.agentDir });
    return this.#session;
  }

  /** 一个回合：订阅 → prompt → 事件直通 → 回合结束结算（正常 end_turn / 取消 cancelled）。 */
  async send(text: string): Promise<TurnResult> {
    const s = await this.#ensure();
    const turn = { cancelled: false };
    this.#current = turn;
    const un = s.subscribe((ev: unknown) => {
      if (turn.cancelled) return;
      for (const u of mapPiEvent(ev, { workingDir: this.deps.cwd ?? this.deps.projectRoot })) this.out(u);
    });
    try {
      await s.prompt(text);
      return { stopReason: turn.cancelled ? "cancelled" : "end_turn" };
    } catch {
      return { stopReason: "cancelled" };
    } finally {
      un();
      if (this.#current === turn) this.#current = null;
    }
  }

  /** session/cancel：置取消标志 + abort 会话（在途 prompt 以 cancelled 结算）。 */
  cancel(): void {
    if (this.#current) this.#current.cancelled = true;
    this.#session?.abort();
  }

  /** 连接关闭：abort + dispose（幂等）。 */
  shutdown(_reason: string): void {
    if (this.#current) this.#current.cancelled = true;
    this.#session?.abort?.();
    this.#session?.dispose();
    this.#session = null;
  }
}
