// genpi acp 入口（契约 29）：数据根 → ACP v1 agent（stdio NDJSON）→ 连接生命周期。
// TUI 零改动：cli.ts 仅在 `acp` 子命令分支动态 import 本模块，TUI 启动路径不加载 ACP SDK。
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { AgentApp } from "@agentclientprotocol/sdk";
import { applyDataRoot, hasCredentials, resolveProjectRoot } from "../config";
import { bootstrap } from "../engine/bootstrap";
import type { Bootstrapped, BootstrapOptions } from "../engine/bootstrap";
import { classifyWithModel, routeRequest } from "../router";
import { applyTuiEnvDefaults } from "../tui/app";
import type { PathId } from "../types";
import { registerAcpHandlers, type SessionEntry } from "./agent";
import type { ChatSession } from "./conversation";

export type { ChatSessionFactory } from "./conversation";
export type RouteRequestClassify = Parameters<typeof routeRequest>[1];

export interface AcpDeps {
  home?: string;
  /** session/new 响应后到首帧（欢迎 + 斜杠命令）的延迟：Zed 对「未知 session 的通知」直接丢弃，缺省 50ms */
  firstFrameDelayMs?: number;
  resolveProjectRoot?: typeof resolveProjectRoot;
  bootstrap?: (o: BootstrapOptions) => Bootstrapped;
  classify?: RouteRequestClassify;
  chatSession?: (o: { cwd: string; agentDir: string; onUpgrade: (p: { path: PathId; title: string; reason: string }) => void }) => Promise<ChatSession>;
  hasCredentials?: (agentDir: string) => boolean;
  hasGit?: (projectRoot: string) => boolean;
}

export interface AcpAgent {
  app: AgentApp;
  sessions: ReadonlyMap<string, SessionEntry>;
  agentDir: string;
}

/** 构建 agent app（deps 可注入 runner/classifier/chat 会话工厂，供测试进程内连接）。 */
export async function createAcpApp(deps: AcpDeps = {}): Promise<AcpAgent> {
  const acp = await import("@agentclientprotocol/sdk");
  const home = deps.home ?? homedir();
  const agentDir = applyDataRoot(home);
  const resolved = {
    home,
    firstFrameDelayMs: deps.firstFrameDelayMs ?? 50,
    resolveProjectRoot: deps.resolveProjectRoot ?? resolveProjectRoot,
    bootstrap: deps.bootstrap ?? bootstrap,
    classify: deps.classify ?? classifyWithModel,
    chatSession: deps.chatSession ?? (async () => { throw new Error("chat 未接线"); }), // T6 替换为 createPiChatSession
    hasCredentials: deps.hasCredentials ?? hasCredentials,
    hasGit: deps.hasGit ?? ((projectRoot: string) => existsSync(join(projectRoot, ".git"))),
    agentDir,
  };
  const app = acp.agent({ name: "genpi" });
  const { sessions } = registerAcpHandlers(acp, app, resolved);
  return { app, sessions, agentDir };
}

/** `genpi acp`：stdout 仅协议帧，诊断只走 stderr；stdin EOF（客户端退出）→ 连接关闭 → 返回 0。不调 markTuiStarted（不发终端恢复序列）。 */
export async function runAcpMode(deps: AcpDeps = {}): Promise<number> {
  applyTuiEnvDefaults();
  const acp = await import("@agentclientprotocol/sdk");
  const { app } = await createAcpApp(deps);
  if (process.stdin.isTTY) {
    process.stderr.write("genpi acp 应由 ACP 客户端（如 Zed agent_servers）经 stdio 拉起；当前 stdin 为终端，继续等待协议帧\n");
  }
  // 先写后读；@types/node 的 Readable.toWeb 返回 ReadableStream<any>，此处按 UTF-8 字节流断言
  const conn = app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await conn.closed;
  return 0;
}
