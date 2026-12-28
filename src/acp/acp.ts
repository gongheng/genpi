// genpi acp 入口（v0.4 · D6 透传）：数据根 → ACP v1 agent（stdio NDJSON）→ 连接生命周期。
// cli.ts 仅在 `acp` 子命令分支动态 import 本模块，TUI 启动路径不加载 ACP SDK。
import { homedir } from "node:os";
import { Readable, Writable } from "node:stream";
import type { AgentApp } from "@agentclientprotocol/sdk";
import { applyDataRoot, hasCredentials, resolveProjectRoot } from "../config";
import { createGenpiCoreExtension } from "../core/extension";
import { applyTuiEnvDefaults } from "../tui/app";
import { registerAcpHandlers, type ResolvedAcpDeps, type SessionEntry } from "./agent";
import type { ChatSession, ChatSessionFactory } from "./conversation";

export type { ChatSessionFactory } from "./conversation";

export interface AcpDeps {
  home?: string;
  /** session/new 响应后到首帧（欢迎 + 斜杠命令）的延迟：Zed 对「未知 session 的通知」直接丢弃，缺省 50ms */
  firstFrameDelayMs?: number;
  resolveProjectRoot?: typeof resolveProjectRoot;
  chatSession?: ChatSessionFactory;
  hasCredentials?: (agentDir: string) => boolean;
}

/**
 * 生产 chat 会话工厂（v0.4 · D6）：无头 **全工具** pi 会话 + genpi 核心扩展（guard/记忆/命令）。
 * 内存会话（ACP 线程由客户端持有历史）；pi SDK 动态 import：不进 cli 启动 chunk。
 */
export async function createPiChatSession(o: { cwd: string; agentDir: string }): Promise<ChatSession> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const services = await pi.createAgentSessionServices({
    cwd: o.cwd,
    agentDir: o.agentDir,
    resourceLoaderOptions: { extensionFactories: [createGenpiCoreExtension({ projectRoot: o.cwd })] },
  });
  const { session } = await pi.createAgentSessionFromServices({ services, sessionManager: pi.SessionManager.inMemory() });
  return {
    prompt: (t) => session.prompt(t),
    subscribe: (cb) => session.subscribe(cb as never),
    abort: () => void session.abort(),
    dispose: () => session.dispose(),
    activeToolNames: () => session.getActiveToolNames(),
  };
}

export interface AcpAgent {
  app: AgentApp;
  sessions: ReadonlyMap<string, SessionEntry>;
  agentDir: string;
  /** 关闭全部会话（dispose）；幂等——连接关闭钩子与 runAcpMode 共用同一次收尾 */
  closeAll(reason: string): Promise<void>;
}

/** 构建 agent app（deps 可注入会话工厂，供测试进程内连接）。 */
export async function createAcpApp(deps: AcpDeps = {}): Promise<AcpAgent> {
  const acp = await import("@agentclientprotocol/sdk");
  const home = deps.home ?? homedir();
  const agentDir = applyDataRoot(home);
  const resolved: ResolvedAcpDeps = {
    home,
    firstFrameDelayMs: deps.firstFrameDelayMs ?? 50,
    resolveProjectRoot: deps.resolveProjectRoot ?? resolveProjectRoot,
    chatSession: deps.chatSession ?? createPiChatSession,
    hasCredentials: deps.hasCredentials ?? hasCredentials,
    agentDir,
  };
  void resolved.hasCredentials; // v0.4 无凭证也能跑（直答/本地命令）；字段保留给宿主环境探测
  const app = acp.agent({ name: "genpi" });
  const { sessions, closeAll } = registerAcpHandlers(acp, app, resolved);
  return { app, sessions, agentDir, closeAll };
}

/** `genpi acp`：stdout 仅协议帧，诊断只走 stderr；stdin EOF（客户端退出）→ 连接关闭 → 收尾 → 返回 0。 */
export async function runAcpMode(deps: AcpDeps = {}): Promise<number> {
  applyTuiEnvDefaults();
  const acp = await import("@agentclientprotocol/sdk");
  const { app, closeAll } = await createAcpApp(deps);
  if (process.stdin.isTTY) {
    process.stderr.write("genpi acp 应由 ACP 客户端（如 Zed agent_servers）经 stdio 拉起；当前 stdin 为终端，继续等待协议帧\n");
  }
  const conn = app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await conn.closed;
  await closeAll("ACP 连接关闭");
  return 0;
}
