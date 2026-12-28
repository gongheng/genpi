// ACP 共享测试基建（v0.4 透传）：临时目录 / 假 chat 会话 / SDK 进程内直连的 fake-zed 客户端。零模型零凭证。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { createAcpApp, type AcpAgent, type AcpDeps } from "../src/acp/acp";
import type { ChatSession, ChatSessionFactory } from "../src/acp/conversation";

const dirs: string[] = [];
export function mkd(prefix: string): string {
  const d = join(tmpdir(), `genpi-acp-${prefix}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}
export function cleanupTestDirs(): void {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  dirs.length = 0;
}

/** 假 chat 会话：prompt → 流式回 `echo:<text>`（text_delta）；abort 可中断挂起的 prompt（可控工厂）。 */
export function fakeChatSessionFactory(opts: { hang?: boolean } = {}): ChatSessionFactory & { sessions: ChatSession[] } {
  const sessions: ChatSession[] = [];
  const factory = (async () => {
    const cbs = new Set<(ev: unknown) => void>();
    let aborted = false;
    const session: ChatSession = {
      prompt: (text) =>
        new Promise<void>((resolve) => {
          const emit = () => {
            for (const cb of cbs) cb({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `echo:${text}` } });
            resolve();
          };
          if (opts.hang && !aborted) {
            const timer = setInterval(() => {
              if (aborted) {
                clearInterval(timer);
                resolve();
              }
            }, 5);
            return;
          }
          emit();
        }),
      subscribe: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      abort: () => {
        aborted = true;
      },
      dispose: () => {},
    };
    sessions.push(session);
    return session;
  }) as ChatSessionFactory & { sessions: ChatSession[] };
  factory.sessions = sessions;
  return factory;
}

export interface AcpHarness {
  agent: AcpAgent;
  clientConn: acp.ClientConnection;
  updates: acp.SessionUpdate[];
  initialize(): Promise<acp.InitializeResponse>;
  newSession(cwd: string): Promise<acp.NewSessionResponse>;
  promptText(sessionId: string, text: string): Promise<acp.PromptResponse>;
  cancel(sessionId: string): Promise<void>;
  waitFor(fn: () => boolean | Promise<boolean>, ms?: number): Promise<void>;
  textChunks(): string;
  close(): Promise<void>;
}

/** 连接缺省：首帧零延迟；其余 deps 由用例注入。 */
export async function connectAcp(deps: Partial<AcpDeps> = {}): Promise<AcpHarness> {
  const agent = await createAcpApp({ firstFrameDelayMs: 0, ...deps });
  const clientApp = acp.client({ name: "fake-zed" });
  const updates: acp.SessionUpdate[] = [];
  clientApp.onNotification(acp.CLIENT_METHODS.session_update, (ctx) => {
    updates.push((ctx.params as acp.SessionNotification).update);
  });
  const clientConn = clientApp.connect(agent.app); // 内存流对直连（无传输）
  return {
    agent,
    clientConn,
    updates,
    initialize: () => clientConn.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} }),
    newSession: (cwd) => clientConn.agent.request("session/new", { cwd, mcpServers: [] }),
    promptText: (sessionId, text) => clientConn.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    cancel: async (sessionId) => {
      await clientConn.agent.notify("session/cancel", { sessionId, stopReason: "cancelled" });
    },
    waitFor: (fn, ms = 5000) => waitFor(fn, ms),
    textChunks: () => textChunks(updates),
    close: async () => {
      await agent.closeAll("测试收尾");
    },
  };
}

export async function waitFor(fn: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error(`waitFor 超时（${ms}ms）`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function textChunks(updates: acp.SessionUpdate[]): string {
  return updates
    .filter((u): u is acp.SessionUpdate & { sessionUpdate: "agent_message_chunk" } => u.sessionUpdate === "agent_message_chunk")
    .map((u) => (u.content.type === "text" ? u.content.text : ""))
    .join("");
}
