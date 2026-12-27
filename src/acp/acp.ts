// genpi acp 入口（契约 29）：数据根 → ACP v1 agent（stdio NDJSON）→ 连接生命周期。
// TUI 零改动：cli.ts 仅在 `acp` 子命令分支动态 import 本模块，TUI 启动路径不加载 ACP SDK。
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { AgentApp } from "@agentclientprotocol/sdk";
import { Type } from "typebox";
import { applyDataRoot, hasCredentials, resolveProjectRoot } from "../config";
import { bootstrap } from "../engine/bootstrap";
import type { Bootstrapped, BootstrapOptions } from "../engine/bootstrap";
import { UPGRADE_TOOL_NAME, chatToolPolicy, classifyWithModel, routeRequest } from "../router";
import { applyTuiEnvDefaults } from "../tui/app";
import type { PathId } from "../types";
import { registerAcpHandlers, type ResolvedAcpDeps, type SessionEntry } from "./agent";
import type { ChatSession, ChatSessionFactory } from "./conversation";
import type { StandaloneState } from "../engine/node";
import type { StepRunner } from "../types";

export type { ChatSessionFactory } from "./conversation";
export type RouteRequestClassify = Parameters<typeof routeRequest>[1];

export interface AcpDeps {
  home?: string;
  /** session/new 响应后到首帧（欢迎 + 斜杠命令）的延迟：Zed 对「未知 session 的通知」直接丢弃，缺省 50ms */
  firstFrameDelayMs?: number;
  resolveProjectRoot?: typeof resolveProjectRoot;
  bootstrap?: (o: BootstrapOptions) => Bootstrapped;
  classify?: RouteRequestClassify;
  chatSession?: ChatSessionFactory;
  hasCredentials?: (agentDir: string) => boolean;
  hasGit?: (projectRoot: string) => boolean;
  /** P3 节点模式（契约 36）：genpi acp --node <STATE>——每个 prompt 跑一次单节点（不建 run/无门禁/无台账） */
  node?: StandaloneState;
  /** 节点 runner 注入（测试）；缺省每会话按 config.models 惰性创建 */
  nodeRunner?: StepRunner;
}

/**
 * 生产 chat 会话工厂（契约 29）：无头只读 pi 会话——激活工具 = chatToolPolicy()（read/grep/find/ls + 升级工具 start_run，
 * 与 TUI enterChatTools/registerTool 同一策略与同文描述）；内存会话，不落转录。pi SDK 动态 import：不进 cli 启动 chunk。
 */
export async function createPiChatSession(o: { cwd: string; agentDir: string; onUpgrade: (p: { path: PathId; title: string; reason: string }) => void }): Promise<ChatSession> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const { session } = await pi.createAgentSession({
    cwd: o.cwd,
    agentDir: o.agentDir,
    sessionManager: pi.SessionManager.inMemory(),
    tools: chatToolPolicy(),
    customTools: [
      {
        name: UPGRADE_TOOL_NAME,
        label: "升级为工作循环",
        description:
          "当前是只读问答会话，无法修改文件或执行命令。当回答需要修改代码、写文档或跑命令时调用本工具：它会提示用户以 1/2/3/4 前缀（feature/bugfix/research/prd）发起工作循环，并把本会话已即清的上下文带入。不要用它回答纯解释性问题。",
        parameters: Type.Object({
          path: Type.Union([Type.Literal("feature"), Type.Literal("bugfix"), Type.Literal("research"), Type.Literal("prd")]),
          title: Type.String({ description: "≤12 字动宾短语，概括要做的工作" }),
          reason: Type.String({ description: "为什么只读回答不够——一句话（将展示给用户）" }),
        }) as never,
        execute: async (_id, params) => {
          const p = params as { path: PathId; title: string; reason: string };
          o.onUpgrade(p);
          return { content: [{ type: "text", text: "已向用户发出升级提示。请简短告知用户：此请求需要工作循环，已提示其用前缀发起。" }], details: undefined };
        },
      },
    ],
  });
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
  /** 关闭全部会话（停活跃 run ≤2s、dispose chat）；幂等——连接关闭钩子与 runAcpMode 共用同一次收尾 */
  closeAll(reason: string): Promise<void>;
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
    chatSession: deps.chatSession ?? createPiChatSession,
    hasCredentials: deps.hasCredentials ?? hasCredentials,
    hasGit: deps.hasGit ?? ((projectRoot: string) => existsSync(join(projectRoot, ".git"))),
    agentDir,
  };
  const app = acp.agent({ name: "genpi" });
  const withNode = resolved as ResolvedAcpDeps & { node?: StandaloneState; nodeRunner?: StepRunner };
  if (deps.node) withNode.node = deps.node;
  if (deps.nodeRunner) withNode.nodeRunner = deps.nodeRunner;
  const { sessions, closeAll } = registerAcpHandlers(acp, app, withNode);
  return { app, sessions, agentDir, closeAll };
}

/** `genpi acp`：stdout 仅协议帧，诊断只走 stderr；stdin EOF（客户端退出）→ 连接关闭 → 收尾落账（活跃 run 置 stopped、chat dispose）→ 返回 0。
 *  不调 markTuiStarted（不发终端恢复序列）；后代清理由 bin 的 exit 钩子负责。 */
export async function runAcpMode(deps: AcpDeps = {}): Promise<number> {
  applyTuiEnvDefaults();
  const acp = await import("@agentclientprotocol/sdk");
  const { app, closeAll } = await createAcpApp(deps);
  if (process.stdin.isTTY) {
    process.stderr.write("genpi acp 应由 ACP 客户端（如 Zed agent_servers）经 stdio 拉起；当前 stdin 为终端，继续等待协议帧\n");
  }
  // 先写后读；@types/node 的 Readable.toWeb 返回 ReadableStream<any>，此处按 UTF-8 字节流断言
  const conn = app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
  await conn.closed;
  await closeAll("ACP 连接关闭"); // 等 onConnect 钩子发起的收尾落账：bin 在本函数返回后即 process.exit(0)，不等则 run 停在 active
  return 0;
}
