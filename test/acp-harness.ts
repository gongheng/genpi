// ACP 共享测试基建（契约 29；T1 建，后续任务只追加导出——文件名不匹配 *.test.ts，不被当作用例）：
// 玩具 git 仓 / 脚本化 runner / 假 chat 会话 / SDK 进程内直连的 fake-zed 客户端。零模型零凭证。
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { createAcpApp, type AcpAgent, type AcpDeps } from "../src/acp/acp";
import type { ChatSession, ChatSessionFactory } from "../src/acp/conversation";
import { UPGRADE_TOOL_NAME } from "../src/router";
import type { PathId, StepResult, StepRunner, StepSpec, StateId } from "../src/types";

// ---- 临时目录（测试结束统一回收；git worktree 需先 prune） ----
const dirs: string[] = [];
export function mkd(prefix: string): string {
  const d = join(tmpdir(), `genpi-acp-${prefix}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}
/** afterEach 调用：回收全部临时目录（失败忽略——残留只是磁盘，不影响判定）。 */
export function cleanupTestDirs(): void {
  for (const d of dirs) {
    try {
      execSync(`git -C ${JSON.stringify(d)} worktree prune || true`, { stdio: "pipe" });
    } catch {
      /* ignore */
    }
    rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
}

export function sh(cmd: string, cwd?: string): void {
  execSync(cmd, { cwd, stdio: "pipe" });
}
export function shCapture(cmd: string, cwd: string): { code: number; out: string } {
  try {
    return { code: 0, out: execSync(cmd, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }) };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? 1, out: (err.stdout ?? "") + (err.stderr ?? "") };
  }
}

/** 与 test/e2e-headless.test.ts 同款：project（main 已推送）+ bare 远端。 */
export function makeToyRepo(): { project: string; bare: string } {
  const project = mkd("proj");
  const bare = mkd("bare");
  sh(`git init --bare "${bare}"`);
  sh("git init -b main", project);
  sh("git config user.email t@t && git config user.name t", project);
  writeFileSync(join(project, "test.js"), "process.exit(1); // broken\n");
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "toy", scripts: { test: "node test.js" } }, null, 2));
  sh("git add -A && git commit -m init", project);
  sh(`git remote add origin "${bare}" && git push -u origin main`, project);
  return { project, bare };
}

const ok = (artifacts: string[] = []): StepResult => ({ ok: true, summary: "完成", artifacts, evidence: [] });

/**
 * 脚本化 runner（守纪 agent）：真写文件/真跑命令/真提交。每步 thinking「思考中」+ text「[STATE] 完成」；
 * IMPLEMENT 额外两对 tool_start/tool_end（edit / bash；契约 29 工具卡事件）；`hangAt` 命中的状态发「处理中」后挂起直到 abort()
 * （返回 aborted）或 release()（闸门式放行：此后含「继续」续跑的同类步骤都不再挂起）；
 * `question:true` 时 CLARIFY 发 question「要手机号登录吗？」——仅首次：instruction 已带该问（已有问答上下文）即不重复问。
 */
export function createScriptedRunner(opts: { hangAt?: StateId; question?: boolean } = {}): StepRunner & { calls: StepSpec[]; release(): void } {
  const calls: StepSpec[] = [];
  let settle: ((how: "abort" | "release") => void) | null = null;
  let released = false;
  const runner: StepRunner & { calls: StepSpec[]; release(): void } = {
    calls,
    release() {
      released = true;
      settle?.("release");
    },
    abort() {
      settle?.("abort");
    },
    async run(spec, onEvent) {
      calls.push(spec);
      onEvent({ type: "thinking", delta: "思考中" });
      if (opts.question && spec.state === "CLARIFY" && !spec.instruction.includes("要手机号登录吗？")) onEvent({ type: "question", text: "要手机号登录吗？" });
      if (opts.hangAt === spec.state && !released) {
        onEvent({ type: "text", delta: `${spec.state} 处理中` });
        const how = await new Promise<"abort" | "release">((resolve) => {
          settle = resolve;
        });
        settle = null;
        if (how === "abort") return { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] };
      }
      onEvent({ type: "text", delta: `[${spec.state}] 完成` });
      const runDir = /# 运行目录: (\S+)/.exec(spec.instruction)?.[1] ?? "";
      switch (spec.state) {
        case "DESIGN":
          writeFileSync(join(runDir, "design.md"), "# 设计\n## 动机与范围\n定时发布\n## 技术方案\nscheduled_at timestamptz，到点自动 visible\n## 行为契约\nMUST 幂等\n");
          return { ok: true, summary: "设计完成", artifacts: ["design.md"], evidence: [] };
        case "PLAN":
          writeFileSync(join(runDir, "tasks.md"), "# 任务\n- [ ] T1 修好测试（test.js；验收：node test.js）\n");
          return ok(["tasks.md"]);
        case "IMPLEMENT": {
          onEvent({ type: "tool_start", id: "c1", name: "edit", args: { path: "test.js" } });
          onEvent({ type: "tool_end", id: "c1", name: "edit", isError: false, result: { details: { diff: "+console.log('pass')" } } });
          writeFileSync(join(spec.workingDir, "test.js"), "console.log('pass');\n");
          onEvent({ type: "tool_start", id: "c2", name: "bash", args: { command: "node test.js" } });
          const r = shCapture("node test.js", spec.workingDir);
          onEvent({
            type: "tool_end",
            id: "c2",
            name: "bash",
            isError: r.code !== 0,
            result: { content: [{ type: "text", text: r.out.trim() || "pass" }], structuredContent: { exit_code: r.code, output: r.out.trim() || "pass" } },
          });
          sh(`git add -A && git commit -m "feat(test): 修复断言"`, spec.workingDir);
          return ok([]);
        }
        case "VERIFY": {
          const r = shCapture("node test.js", spec.workingDir);
          return {
            ok: r.code === 0,
            summary: r.code === 0 ? "验证通过" : "验证失败",
            artifacts: [],
            evidence: [{ command: "node test.js", exitCode: r.code, outputTail: r.out.slice(-80) }],
          };
        }
        case "RESEARCH":
          writeFileSync(join(runDir, "conclusion.md"), "# 调研\n## 结论\n不需要 SSR。\n## 依据\n源码实测\n## 引用清单\n- README\n");
          return ok(["conclusion.md"]);
        default:
          return ok();
      }
    },
  };
  return runner;
}

/** 假 chat 会话：`prompt()` 发 pi 形状 `message_update.text_delta` 后 resolve；`hang` 挂到 abort()；记录 prompts/aborted/disposed。
 *  `gated`：每次 prompt 先发首帧再各自挂起，`release()` 按序放行最早一条（多条并发回合的归属断言用）——abort() 放行全部并记 aborted。
 *  `upgrade`：模拟模型在只读会话内调升级工具 start_run——发 pi 形状 tool_execution_start/end，中间的「执行」即工厂收到的 onUpgrade（生产为 customTools.execute）。 */
export interface FakeChat extends ChatSession {
  prompts: string[];
  aborted: boolean;
  disposed: boolean;
  onUpgrade: (p: { path: PathId; title: string; reason: string }) => void;
  /** gated 模式：放行最早一条挂起的 prompt */
  release(): void;
}
export function createFakeChat(reply: string, opts: { hang?: boolean; gated?: boolean; upgrade?: { path: PathId; title: string; reason: string } } = {}): { factory: ChatSessionFactory; fake: FakeChat } {
  const subs = new Set<(ev: unknown) => void>();
  let unhang: (() => void) | null = null;
  const gates: (() => void)[] = [];
  const fake: FakeChat = {
    prompts: [],
    aborted: false,
    disposed: false,
    onUpgrade: () => {},
    release() {
      gates.shift()?.();
    },
    subscribe(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    async prompt(text) {
      fake.prompts.push(text);
      if (opts.upgrade) {
        for (const cb of subs) cb({ type: "tool_execution_start", toolCallId: "u1", toolName: UPGRADE_TOOL_NAME, args: opts.upgrade });
        fake.onUpgrade(opts.upgrade);
        for (const cb of subs)
          cb({ type: "tool_execution_end", toolCallId: "u1", toolName: UPGRADE_TOOL_NAME, isError: false, result: { content: [{ type: "text", text: "已向用户发出升级提示" }] } });
      }
      for (const cb of subs) cb({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
      if (opts.hang) await new Promise<void>((resolve) => (unhang = resolve));
      if (opts.gated) await new Promise<void>((resolve) => gates.push(resolve));
    },
    abort() {
      fake.aborted = true;
      unhang?.();
      for (const g of gates.splice(0)) g();
    },
    dispose() {
      fake.disposed = true;
    },
  };
  return { fake, factory: async (o) => {
    fake.onUpgrade = o.onUpgrade;
    return fake;
  } };
}

// ---- SDK 进程内直连：createAcpApp + acp.client({ name: "fake-zed" }) ----
export interface AcpHarness {
  agent: AcpAgent;
  clientConn: acp.ClientConnection;
  /** agent 侧连接句柄（经 onConnect 捕获）——T7 连接关闭用例用 */
  agentConn: acp.AgentConnection;
  /** 收到的全部 session/update（`update` 字段） */
  updates: acp.SessionUpdate[];
  initialize(): Promise<acp.InitializeResponse>;
  newSession(cwd: string): Promise<acp.NewSessionResponse>;
  /** 发一条纯文本 prompt，返回 session/prompt 响应 */
  promptText(sessionId: string, text: string): Promise<acp.PromptResponse>;
  /** 轮询等待（缺省 5s 超时抛错） */
  waitFor(fn: () => boolean | Promise<boolean>, ms?: number): Promise<void>;
  /** 拼接 agent_message_chunk 文本 */
  textChunks(): string;
  /** 关闭 agent 侧连接（内存流对：对端随之关闭）并等收尾落账（停活跃 run / dispose chat）——afterEach 须 await 后再清理目录 */
  close(): Promise<void>;
}

/** 连接缺省：首帧零延迟、有凭证（无凭证用例显式覆盖）；其余 deps 由用例注入。 */
export async function connectAcp(deps: Partial<AcpDeps> = {}): Promise<AcpHarness> {
  const agent = await createAcpApp({ firstFrameDelayMs: 0, hasCredentials: () => true, ...deps });
  const clientApp = acp.client({ name: "fake-zed" });
  const updates: acp.SessionUpdate[] = [];
  clientApp.onNotification(acp.CLIENT_METHODS.session_update, (ctx) => {
    updates.push((ctx.params as acp.SessionNotification).update);
  });
  let agentConn: acp.AgentConnection | undefined;
  agent.app.onConnect((conn) => {
    agentConn = conn;
  });
  const clientConn = clientApp.connect(agent.app); // 内存流对直连（无传输）；closeFromPeer 双向传播
  return {
    agent,
    clientConn,
    get agentConn() {
      if (!agentConn) throw new Error("agent 连接未建立");
      return agentConn;
    },
    updates,
    initialize: () => clientConn.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} }),
    newSession: (cwd) => clientConn.agent.request("session/new", { cwd, mcpServers: [] }),
    promptText: (sessionId, text) => clientConn.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    waitFor: (fn, ms = 5000) => waitFor(fn, ms),
    textChunks: () => textChunks(updates),
    close: async () => {
      agentConn?.close();
      await agent.closeAll("ACP 连接关闭"); // 幂等：与 onConnect 钩子共用同一次收尾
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
