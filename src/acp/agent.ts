// ACP 协议面（契约 29）：方法注册、sessionId→会话表、能力通告；只做协议↔编排翻译，不含业务规则。
// 仅 import type SDK——运行时命名空间由 acp.ts 传入，避免 esbuild 把 SDK 静态提升进 cli 启动 chunk（TUI 启动路径不加载 ACP SDK）。
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type * as AcpSdk from "@agentclientprotocol/sdk";
import type { AcpDeps } from "./acp";
import { Conversation, type ConversationDeps } from "./conversation";
import { buildNodeWelcome, runNodePrompt, type NodePromptCtx } from "./node-session";
import { createResourceProvider } from "../resources";
import { resolveConfig } from "../config";
import { createPiStepRunner } from "../agent/step-runner";
import { isResumable } from "../engine/ledger";
import { crashLog } from "../safety";
import { VERSION } from "../tui/app";
import { renderWelcome } from "../tui/screens";
import type { RunRecord } from "../types";

export interface SessionEntry {
  id: string;
  projectRoot: string;
  /** 启动目录与项目根不同（子目录按 git toplevel 解析）时的提示用 */
  cwd?: string;
  /** 引擎循环会话（缺省）；P3 节点模式无引擎会话，用 nodeCtx */
  conversation?: Conversation;
  /** P3 节点模式（契约 36）：prompt 执行上下文（含 abort） */
  nodeCtx?: NodePromptCtx;
  send(u: AcpSdk.SessionUpdate): void;
}
export type ResolvedAcpDeps = Required<AcpDeps> & { agentDir: string };
/** node 模式注入面（仅 genpi acp --node 携带；与 Required<AcpDeps> 解耦——node/nodeRunner 不进必选域） */
export type NodeResolvedAcpDeps = ResolvedAcpDeps & { node?: import("../engine/node").StandaloneState; nodeRunner?: import("../types").StepRunner };

type Handler<P, R> = (ctx: { params: P }) => Promise<R> | R;

/** 欢迎消息：renderWelcome + git 状态 + 可续跑提示 + 配置告警 + 子目录提示（与 TUI 欢迎区同款文案；非 TTY 无 ANSI）。 */
export function buildWelcome(o: { configWarnings: string[]; cwd?: string; projectRoot: string; hasGit: boolean; resumable: RunRecord | undefined }): string {
  const lines = renderWelcome().split("\n");
  if (!o.hasGit) lines.push("git ✗（仅调研类可跑：feature/bugfix 需隔离分支）");
  if (o.resumable) {
    lines.push("", `⏸ 有未完成循环「${o.resumable.title ?? o.resumable.id}」（${o.resumable.id}）`, "回「继续」续跑 · /genpi-stop 放弃 · 直接输入新需求将自动搁置它（台账保留）");
  }
  for (const w of o.configWarnings) lines.push("", `⚠ ${w}`);
  if (o.cwd) lines.push("", `📍 当前目录 ${o.cwd} 不是项目根，已按 git 仓库根解析：${o.projectRoot}（台账/产物在仓库根 .genpi/）`);
  return lines.join("\n");
}

/** 斜杠命令（Zed 命令面板）：与 TUI 同义的两个出口。 */
export function slashCommandsUpdate(): AcpSdk.SessionUpdate {
  return {
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "genpi-stop", description: "运行中 run 搁置（台账保留，可「继续」续跑）；欢迎期对搁置 run 则终态丢弃" },
      { name: "genpi-log", description: "查看当前/最近 run 的转移史尾部（n = 行数）", input: { hint: "n" } },
    ],
  };
}

/** 线程重开的状态摘要：可续跑 run + 最近会话（不回放完整对话，非目标）。 */
export function buildSessionSummary(o: { runs: RunRecord[]; recent: string[] }): string {
  const resumable = o.runs.filter((r) => isResumable(r.status));
  const lines = ["📋 会话摘要（线程重开只回放状态，不回放完整对话）"];
  if (resumable.length > 0) {
    lines.push(`可续跑 run ${resumable.length} 个（回「继续」续跑最新一个；/genpi-stop 放弃）：`);
    for (const r of resumable) lines.push(`  - ${r.id}  [${r.status} · ${r.currentState}]  ${r.title ?? r.request}`);
  } else {
    lines.push("没有可续跑的 run。");
  }
  if (o.recent.length > 0) lines.push("最近会话：", ...o.recent.map((l) => `  ${l}`));
  return lines.join("\n");
}

export function registerAcpHandlers(acp: typeof AcpSdk, app: AcpSdk.AgentApp, deps: NodeResolvedAcpDeps): { sessions: Map<string, SessionEntry>; closeAll(reason: string): Promise<void> } {
  const sessions = new Map<string, SessionEntry>();
  let client: AcpSdk.AgentContext | null = null;
  let closing: Promise<void> | null = null;
  /** 关闭全部会话（连接关闭）：幂等——重复调用共用同一次收尾（onConnect 钩子发起，runAcpMode 等它落账后再返回 0） */
  const closeAll = (reason: string): Promise<void> =>
    (closing ??= (async () => {
      for (const s of sessions.values()) await s.conversation?.shutdown(reason); // node 模式无引擎会话
      sessions.clear();
    })());
  app.onConnect((conn) => {
    client = conn.client;
    void conn.closed.then(() => closeAll("ACP 连接关闭")); // stdin EOF / 对端关闭：停活跃 run（≤2s）、dispose chat
  });
  /** 处理器异常：先落 crash 日志（~/.genpi/logs/crash-*-acp.log）再交 SDK 转 JSON-RPC 错误 */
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

  async function createSession(sessionId: string, cwd: string): Promise<SessionEntry> {
    const { projectRoot, fromSubdir } = deps.resolveProjectRoot(cwd);
    const send = (u: AcpSdk.SessionUpdate) => {
      // 连接关闭瞬间仍在写队列的帧会以「ACP connection closed」拒绝：无人接的拒绝会落成 crash-*-unhandled.log 噪声，此处吞掉
      void client?.notify(acp.CLIENT_METHODS.session_update, { sessionId, update: u }).catch(() => {});
    };
    const convDeps: ConversationDeps = {
      projectRoot,
      ...(fromSubdir ? { cwd } : {}),
      hasGit: deps.hasGit(projectRoot),
      home: deps.home,
      agentDir: deps.agentDir,
      bootstrap: deps.bootstrap,
      classify: deps.classify,
      chatSession: deps.chatSession,
      hasCredentials: () => deps.hasCredentials(deps.agentDir),
    };
    const entry: SessionEntry = { id: sessionId, projectRoot, ...(fromSubdir ? { cwd } : {}), send };
    if (deps.node) {
      // P3 节点模式：不建引擎会话/台账——单节点直跑（角色模型按 config.models，方法论/证据校验同引擎路径）
      const config = resolveConfig(projectRoot, deps.agentDir);
      const runner = deps.nodeRunner ?? createPiStepRunner({ models: config.models, resultProtocol: config.resultProtocol, persistStepSessions: config.persistStepSessions });
      entry.nodeCtx = { state: deps.node, cwd: projectRoot, send, deps: { runner, resources: createResourceProvider() }, abort: () => runner.abort?.() };
    } else {
      entry.conversation = new Conversation(convDeps, send);
    }
    sessions.set(sessionId, entry);
    return entry;
  }
  const sendNodeWelcome = async (entry: SessionEntry): Promise<void> => {
    entry.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: buildNodeWelcome(deps.node!, entry.projectRoot) } });
  };
  const sendWelcome = async (entry: SessionEntry): Promise<void> => {
    let runs: RunRecord[] = [];
    try {
      runs = (await entry.conversation?.ledger.listRuns(entry.projectRoot)) ?? [];
    } catch (e) {
      crashLog("acp", e, { home: deps.home });
    }
    entry.send({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: buildWelcome({
          configWarnings: entry.conversation?.config.warnings ?? [],
          cwd: entry.cwd,
          projectRoot: entry.projectRoot,
          hasGit: deps.hasGit(entry.projectRoot),
          resumable: runs.filter((r) => isResumable(r.status)).at(-1),
        }),
      },
    });
  };
  const sendSummary = async (entry: SessionEntry): Promise<void> => {
    if (!entry.conversation) return sendNodeWelcome(entry); // node 模式无台账，摘要即欢迎
    const [runs, recent] = await Promise.all([entry.conversation.ledger.listRuns(entry.projectRoot), entry.conversation.ledger.recentConversation(entry.projectRoot, 5)]);
    entry.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: buildSessionSummary({ runs, recent }) } });
  };
  /** 响应之后延迟首发：Zed 对「未知 session 的通知」直接丢弃（oh-my-pi #1015 / zed#55965 同一竞态） */
  const afterResponse = (entry: SessionEntry, first: () => Promise<void>): void => {
    setTimeout(() => {
      void first()
        .then(() => entry.send(slashCommandsUpdate()))
        .catch((e) => crashLog("acp", e, { home: deps.home }));
    }, deps.firstFrameDelayMs);
  };

  app.onRequest(
    acp.AGENT_METHODS.initialize,
    guard(async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentInfo: { name: "genpi", version: VERSION }, agentCapabilities: { loadSession: true } })),
  );
  app.onRequest(
    acp.AGENT_METHODS.session_new,
    guard(async ({ params }: { params: AcpSdk.NewSessionRequest }) => {
      assertCwd(params.cwd); // mcpServers 忽略（未通告 mcpCapabilities，合规）
      const sessionId = "genpi-" + randomUUID();
      const entry = await createSession(sessionId, params.cwd);
      afterResponse(entry, () => (deps.node ? sendNodeWelcome(entry) : sendWelcome(entry))); // node 模式无台账摘要
      return { sessionId };
    }),
  );
  app.onRequest(
    acp.AGENT_METHODS.session_load,
    guard(async ({ params }: { params: AcpSdk.LoadSessionRequest }) => {
      let entry = sessions.get(params.sessionId); // 同进程已知会话：重发摘要
      if (!entry) {
        // 未知（Zed 重启后重开线程）：按 cwd 重新装配绑定，id 沿用请求的 sessionId
        assertCwd(params.cwd);
        entry = await createSession(params.sessionId, params.cwd);
      }
      afterResponse(entry, () => (deps.node ? sendNodeWelcome(entry) : sendSummary(entry)));
      return {};
    }),
  );
  app.onRequest(
    acp.AGENT_METHODS.session_prompt,
    guard(async ({ params }: { params: AcpSdk.PromptRequest }) => {
      const entry = sessions.get(params.sessionId);
      if (!entry) throw acp.RequestError.sessionNotFound(params.sessionId);
      // 基线能力：只接受 text 与 resource_link，拼成一个请求文本
      const text = params.prompt
        .filter((b) => b.type === "text" || b.type === "resource_link")
        .map((b) => (b.type === "text" ? b.text : `[${b.name}] ${b.uri}`))
        .join("\n");
      if (entry.nodeCtx) return runNodePrompt(entry.nodeCtx, text); // P3 节点模式：每个 prompt = 一次单节点直跑
      if (!entry.conversation) throw acp.RequestError.internalError({}); // 两种会话面都不在 = 装配 bug
      return entry.conversation.send(text);
    }),
  );
  // 取消通知：SDK 不会中止 prompt 处理器的 signal，须在此显式记账（T4 填充四相位语义）
  app.onNotification(
    acp.AGENT_METHODS.session_cancel,
    guard(async ({ params }: { params: AcpSdk.CancelNotification }) => {
      const entry = sessions.get(params.sessionId);
      entry?.nodeCtx?.abort?.(); // node 模式：中止当前步骤 runner
      entry?.conversation?.cancel();
    }),
  );
  return { sessions, closeAll };
}
