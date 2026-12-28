// ACP 协议面（v0.4 · D6 透传）：方法注册、sessionId→会话表、能力通告；只做协议↔编排翻译，不含业务规则。
// 仅 import type SDK——运行时命名空间由 acp.ts 传入，避免把 ACP SDK 静态提升进 cli 启动 chunk。
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type * as AcpSdk from "@agentclientprotocol/sdk";
import type { AcpDeps } from "./acp";
import { Conversation, type ConversationDeps } from "./conversation";
import { crashLog } from "../safety";
import { VERSION } from "../tui/app";

export interface SessionEntry {
  id: string;
  projectRoot: string;
  /** 启动目录与项目根不同（子目录按 git toplevel 解析）时的提示用 */
  cwd?: string;
  conversation?: Conversation;
  send(u: AcpSdk.SessionUpdate): void;
}
export type ResolvedAcpDeps = Required<AcpDeps> & { agentDir: string };

type Handler<P, R> = (ctx: { params: P }) => Promise<R> | R;

/** 欢迎消息（v0.4）：一句定位 + 与 pi 的一致性说明。 */
export function buildWelcome(o: { cwd?: string; projectRoot: string }): string {
  const lines = [
    `genpi ${VERSION} · pi 直连（无路由 · 无门禁）——对话是什么就是什么`,
    "纪律：改风险面文件后自动跑不变量（未过不收尾）；需求线记忆跨回合注入",
    `项目根：${o.projectRoot}`,
  ];
  if (o.cwd) lines.push(`📍 当前目录 ${o.cwd} 不是项目根，已按 git 仓库根解析（记忆/台账在仓库根 .genpi/）`);
  return lines.join("\n");
}

/** 斜杠命令（Zed 命令面板）：与 TUI 核心扩展同义的两个出口。 */
export function slashCommandsUpdate(): AcpSdk.SessionUpdate {
  return {
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "genpi-guard", description: "变更钩子状态：reset 恢复硬停；无参查看", input: { hint: "[reset]" } },
      { name: "genpi-thread", description: "需求线：列表 · new 新建 · switch <id>", input: { hint: "[list | new | switch <id>]" } },
    ],
  };
}

export function registerAcpHandlers(acp: typeof AcpSdk, app: AcpSdk.AgentApp, deps: ResolvedAcpDeps): { sessions: Map<string, SessionEntry>; closeAll(reason: string): Promise<void> } {
  const sessions = new Map<string, SessionEntry>();
  let client: AcpSdk.AgentContext | null = null;
  let closing: Promise<void> | null = null;
  /** 关闭全部会话（连接关闭）：幂等 */
  const closeAll = (reason: string): Promise<void> =>
    (closing ??= (async () => {
      for (const s of sessions.values()) s.conversation?.shutdown(reason);
      sessions.clear();
    })());
  app.onConnect((conn) => {
    client = conn.client;
    void conn.closed.then(() => closeAll("ACP 连接关闭"));
  });
  /** 处理器异常：先落 crash 日志再交 SDK 转 JSON-RPC 错误 */
  const guard = <P, R>(fn: Handler<P, R>): ((ctx: { params: P }) => Promise<R>) => async (ctx) => {
    try {
      return await fn(ctx);
    } catch (e) {
      crashLog("acp", e, { home: deps.home });
      throw e;
    }
  };
  const assertCwd = (cwd: string): void => {
    if (!isAbsolute(cwd) || !existsSync(cwd)) throw acp.RequestError.invalidParams({ cwd }, "cwd 须为存在的绝对路径");
  };

  function createSession(sessionId: string, cwd: string): SessionEntry {
    const { projectRoot, fromSubdir } = deps.resolveProjectRoot(cwd);
    const send = (u: AcpSdk.SessionUpdate) => {
      // 连接关闭瞬间仍在写队列的帧会被拒：吞掉避免 crash 噪声
      void client?.notify(acp.CLIENT_METHODS.session_update, { sessionId, update: u }).catch(() => {});
    };
    const convDeps: ConversationDeps = {
      projectRoot,
      agentDir: deps.agentDir,
      ...(fromSubdir ? { cwd } : {}),
      chatSession: deps.chatSession,
    };
    const entry: SessionEntry = { id: sessionId, projectRoot, ...(fromSubdir ? { cwd } : {}), send, conversation: new Conversation(convDeps, send) };
    sessions.set(sessionId, entry);
    return entry;
  }
  const sendWelcome = (entry: SessionEntry): void => {
    entry.send({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: buildWelcome({ cwd: entry.cwd, projectRoot: entry.projectRoot }) },
    });
  };
  /** 响应之后延迟首发：Zed 对「未知 session 的通知」直接丢弃（zed#55965 同一竞态） */
  const afterResponse = (entry: SessionEntry, first: () => void): void => {
    setTimeout(() => {
      try {
        first();
        entry.send(slashCommandsUpdate());
      } catch (e) {
        crashLog("acp", e, { home: deps.home });
      }
    }, deps.firstFrameDelayMs);
  };

  app.onRequest(
    acp.AGENT_METHODS.initialize,
    guard(async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentInfo: { name: "genpi", version: VERSION }, agentCapabilities: { loadSession: true } })),
  );
  app.onRequest(
    acp.AGENT_METHODS.session_new,
    guard(async ({ params }: { params: AcpSdk.NewSessionRequest }) => {
      assertCwd(params.cwd);
      const sessionId = "genpi-" + randomUUID();
      const entry = createSession(sessionId, params.cwd);
      afterResponse(entry, () => sendWelcome(entry));
      return { sessionId };
    }),
  );
  app.onRequest(
    acp.AGENT_METHODS.session_load,
    guard(async ({ params }: { params: AcpSdk.LoadSessionRequest }) => {
      let entry = sessions.get(params.sessionId);
      if (!entry) {
        assertCwd(params.cwd);
        entry = createSession(params.sessionId, params.cwd);
      }
      afterResponse(entry, () => sendWelcome(entry));
      return {};
    }),
  );
  app.onRequest(
    acp.AGENT_METHODS.session_prompt,
    guard(async ({ params }: { params: AcpSdk.PromptRequest }) => {
      const entry = sessions.get(params.sessionId);
      if (!entry) throw acp.RequestError.sessionNotFound(params.sessionId);
      const text = params.prompt
        .filter((b) => b.type === "text" || b.type === "resource_link")
        .map((b) => (b.type === "text" ? b.text : `[${b.name}] ${b.uri}`))
        .join("\n");
      if (!entry.conversation) throw acp.RequestError.internalError({});
      return entry.conversation.send(text);
    }),
  );
  app.onNotification(
    acp.AGENT_METHODS.session_cancel,
    guard(async ({ params }: { params: AcpSdk.CancelNotification }) => {
      sessions.get(params.sessionId)?.conversation?.cancel();
    }),
  );
  return { sessions, closeAll };
}
