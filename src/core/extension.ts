// genpi v0.4 核心扩展（§2 架构）：变更钩子（guard）+ 长任务护栏 + 需求线命令。
// P2 与 v0.3 编排扩展并存（原生循环当前承载直答轮，run 走 loop-engine）；P3 拆除 loop-engine 后，
// 本扩展覆盖全部回合，context 事件的记忆注入随之启用（届时 current.md 注入从 loop-engine 迁来）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { GuardSession, appendGuardLog, appendJsonl, defaultExec, gitTurnChangedPaths, matchAnyPath, parseRiskGlobs, type Exec } from "./guard";
import { appendTask, currentTasks, type TaskStatus } from "./tasks";
import { createThread, currentThread, listThreads, promoteThreadMemory, readThreadMemory, readThread, setCurrentThread } from "../engine/threads";

export interface CoreExtensionOpts {
  projectRoot: string;
  exec?: Exec;
  /** 测试注入：跳过真实 exec */
  guard?: GuardSession;
}

/** 步数阈值（§2.5A 长任务护栏）：超过即提示「先落检查点」，只提示不阻断。 */
export const LONG_TASK_STEP_THRESHOLD = 20;
/** 隔离建议阈值（§A4 顾问形态）：变更文件数超过即建议开隔离分支 */
export const ISOLATION_FILE_THRESHOLD = 50;

export function createGenpiCoreExtension(opts: CoreExtensionOpts): InlineExtension {
  return {
    name: "genpi-core",
    hidden: true,
    factory: (pi) => {
      const genpiDir = join(opts.projectRoot, ".genpi");
      const readCard = (name: "risk.md" | "invariants.md") => {
        const p = join(genpiDir, name);
        try {
          return existsSync(p) ? readFileSync(p, "utf8") : null;
        } catch {
          return null;
        }
      };
      const guard =
        opts.guard ??
        new GuardSession({
          cwd: opts.projectRoot,
          exec: opts.exec,
          readCard,
          log: (rec) => appendGuardLog(genpiDir, rec),
        });
      let stepsThisRun = 0;
      let nudgeShown = false;
      let riskWarned = false; // 预警每回合一次（§B2 轻量形态：纠偏提前感知，收尾强制不变）
      let isolationAdvised = false;
      let riskGlobsCache: string[] | null = null; // agent_start 刷新
      const weakChanged = new Set<string>(); // 无 git 时的兜底数据源（edit/write 路径）

      let shutdownFn: (() => void) | null = null;
      pi.on("session_start", (_event, ctx) => {
        shutdownFn = () => ctx.shutdown();
        shutdownFnRef = shutdownFn;
        if (ctx.mode !== "tui") return;
        try {
          const th = currentThread(opts.projectRoot);
          ctx.ui.setWidget("genpi-welcome", [
            `genpi ${"v0.4"} · pi 直连（无路由 · 无门禁）· 需求线：${th ? `${th.title}（${th.id}）` : "对话即建"}`,
            "纪律：改风险面文件后自动跑不变量（/genpi-guard 看状态 · reset 恢复）· /genpi-thread 管需求线 · /genpi-audit 体检业务闭环 · 其余与 pi 完全一致",
          ]);
        } catch {
          /* 欢迎区失败不阻塞 */
        }
      });
      let turnBaseSha: string | null = null;
      pi.on("agent_start", () => {
        stepsThisRun = 0;
        weakChanged.clear();
        nudgeShown = false;
        // 回合基线（冒烟 20261228 修正）：本回合变更 = baseSha..HEAD 已提交 ∪ status 未提交——
        // 模型收尾 commit 后 status 为空，仅看 status 会使 guard 对已提交变更失明
        riskWarned = false;
        isolationAdvised = false;
        riskGlobsCache = parseRiskGlobs(readCard("risk.md") ?? "");
        void (opts.exec ?? defaultExec)("git rev-parse HEAD", opts.projectRoot)
          .then((r) => {
            turnBaseSha = r.exitCode === 0 ? r.output.trim() || null : null;
          })
          .catch(() => {
            turnBaseSha = null;
          });
      });
      pi.on("tool_execution_end", () => {
        stepsThisRun += 1;
      });
      // 弱钩子数据源（§2.8）：无 git 仓时以 edit/write 工具路径近似 diff；git 在则轮末 porcelain 为准
      pi.on("tool_call", (event, ctx) => {
        try {
          const ev = event as { input?: { path?: unknown; filePath?: unknown }; toolName?: string };
          const path = ev.input?.path ?? ev.input?.filePath;
          if (typeof path === "string" && path) weakChanged.add(path.startsWith("/") ? path : join(opts.projectRoot, path));
          // 预警（§B2 轻量形态）：写工具触及风险面 → 立即提示（收尾强制不变）；每回合至多一次
          if (!riskWarned && riskGlobsCache && riskGlobsCache.length > 0 && (ev.toolName === "edit" || ev.toolName === "write") && typeof path === "string" && path) {
            const rel = path.startsWith("/") ? path.slice(opts.projectRoot.length + 1) : path;
            if (matchAnyPath([rel], riskGlobsCache).length > 0) {
              riskWarned = true;
              ctx?.ui?.notify?.(`⚠ 触及风险面：${rel}——收尾将跑 invariants.md 不变量`, "warning");
            }
          }
        } catch {
          /* 形状变化不阻塞 */
        }
      });
      pi.on("agent_end", async (event, ctx) => {
        try {
          if (guard.halted) return;
          const gitPaths = await gitTurnChangedPaths(opts.projectRoot, turnBaseSha, opts.exec);
          const changed = gitPaths ?? [...weakChanged];
          const { outcome, hit } = await guard.evaluate(changed, {
            notify: (message, type) => ctx.ui.notify(message, type),
            sendRepair: (content) =>
              pi.sendMessage(
                {
                  customType: "genpi/guard-repair",
                  content: [{ type: "text", text: content }],
                  display: true,
                },
                { triggerTurn: true },
              ),
          });
          // 长任务护栏（只提示不阻断；每回合至多一次）
          if (!nudgeShown && stepsThisRun > LONG_TASK_STEP_THRESHOLD) {
            nudgeShown = true;
            ctx.ui.notify(`🧭 长任务提示：本回合已 ${stepsThisRun} 步——建议先落检查点（commit + 更新任务清单）再继续`, "info");
          }
          // 隔离建议（§A4 顾问形态）：变更文件过多 → 建议开隔离分支（每回合至多一次）
          if (!isolationAdvised && changed.length > ISOLATION_FILE_THRESHOLD) {
            isolationAdvised = true;
            ctx.ui.notify(`🧭 大改动提示：本回合变更 ${changed.length} 个文件——建议开隔离分支（git switch -c genpi/<主题>）后再继续`, "warning");
          }
          // 记忆提醒（§C）：风险变更通过但模型没写记忆 → 提醒一次（防 current.md 老化）
          if (outcome === "pass" && hit.length > 0 && !existsSync(join(genpiDir, "threads", currentThread(opts.projectRoot)?.id ?? "_", "memory.pending.md"))) {
            ctx.ui.notify("📌 本次风险变更已通过不变量——结论可存需求线（写 memory.pending.md，引擎自动晋升 current.md）", "info");
          }
          // 用量留痕（§B4）：agent_end 消息聚合 assistant usage → usage.jsonl（stats 数据源）
          try {
            const msgs = (event as { messages?: unknown[] }).messages ?? [];
            let input = 0;
            let output = 0;
            let any = false;
            for (const m of msgs) {
              const u = (m as { role?: string; usage?: { input?: number; output?: number } } | null)?.usage;
              if ((m as { role?: string }).role === "assistant" && u && typeof u.input === "number" && typeof u.output === "number") {
                input += u.input;
                output += u.output;
                any = true;
              }
            }
            if (any) appendJsonl(genpiDir, "usage.jsonl", { ts: new Date().toISOString(), input, output });
          } catch {
            /* 用量失败不阻塞 */
          }
        } catch {
          /* guard 失败不阻塞回合收尾 */
        }
      });
      pi.registerCommand("genpi-guard", {
        description: "变更钩子状态：/genpi-guard reset 恢复硬停；无参查看状态",
        handler: async (args, ctx) => {
          if (args.trim() === "reset") {
            guard.reset();
            ctx.ui.notify("guard 已重置（修复轮清零）", "info");
            return;
          }
          ctx.ui.notify(guard.statusText(), "info");
        },
      });
      // 记忆晋升：回合结算时 pending → current（旧版归档 history/）
      pi.on("agent_settled", () => {
        try {
          const th = currentThread(opts.projectRoot);
          if (th) promoteThreadMemory(opts.projectRoot, th.id);
        } catch {
          /* 晋升失败不阻塞 */
        }
      });

      // ---- 每轮重注（§2.5 核心）：before_agent_start 把记忆/事实卡/工作习惯写入系统提示节。
      // 粒度 = 每个 agent 回合（一次用户输入的整个循环）——上下文再长，锚点每回合重新在场。
      pi.on("before_agent_start", (event) => {
        try {
          let th = currentThread(opts.projectRoot);
          if (!th) {
            th = createThread(opts.projectRoot, `需求线 ${new Date().toISOString().slice(0, 10)}`);
          }
          try {
            promoteThreadMemory(opts.projectRoot, th.id);
          } catch {
            /* 晋升失败用旧记忆 */
          }
          const memory = readThreadMemory(opts.projectRoot, th.id);
          const factsPath = join(genpiDir, "facts.md");
          const facts = existsSync(factsPath) ? readFileSync(factsPath, "utf8") : "";
          event.systemPromptOptions.sections["genpi"] = [
            "# genpi 工作习惯（遵循）",
            `- 当前需求线：${th.title}（${th.id}）——同一需求的结论与产物跨回合累积，目录 ${join(genpiDir, "threads", th.id)}`,
            "- 接到开发/修复/文档交付意图：先调 genpi_task(action=start) 登记；有歧义先问（一轮一问，给选项）",
            "- 动手前给一份简短清单；每个可独立验证的单元完成后 commit 一次",
            "- 修 bug 先复现（复现命令/最小用例）再修",
            "- 完成时汇报：改了什么 / 验证结果（命令与结果）/ commit 列表；并调 genpi_task(action=finish, commits=[…])",
            "- 改动触及风险面后 genpi 会自动跑不变量验证——未过请按提示修复，不要绕过",
            "- 需要更新需求线结论时：写完整新内容到该线目录 memory.pending.md（引擎自动归档晋升 current.md）",
            "- 用户说「先不落文档/交互沟通」时：只讨论；结束时把 ≤10 行摘要（标 unconfirmed）写入 memory.pending.md 的「未决与待确认」节",
            memory ? `# 需求线记忆（当前有效结论——与旧产物冲突时以此为准）\n${memory}` : "",
            facts ? `# 项目事实卡（.genpi/facts.md）\n${facts}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
        } catch {
          /* 注入失败不阻塞回合 */
        }
      });

      // ---- 轻台账工具（§2.8）：任务登记（习惯由系统提示节引导） ----
      pi.registerTool({
        name: "genpi_task",
        label: "任务登记",
        description:
          "登记/更新交付任务。接到明确的开发/修复/文档交付意图时先 start；完成并验证后 finish（附 commits）；用户放弃时 abort。纯问答不要调用。",
        parameters: Type.Object({
          action: Type.Union([Type.Literal("start"), Type.Literal("finish"), Type.Literal("abort")]),
          title: Type.String({ description: "≤20 字任务名" }),
          note: Type.Optional(Type.String({ description: "一句话补充（做了什么/为何放弃）" })),
          commits: Type.Optional(Type.Array(Type.String(), { description: "finish 时的 commit 短哈希列表" })),
        }) as never,
        execute: async (_id, params) => {
          const p = params as { action: "start" | "finish" | "abort"; title: string; note?: string; commits?: string[] };
          const status: TaskStatus = p.action === "start" ? "open" : p.action === "abort" ? "aborted" : "done";
          appendTask(genpiDir, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, ts: new Date().toISOString(), title: p.title, status, note: p.note, commits: p.commits });
          return { content: [{ type: "text", text: `已登记：${p.action} 「${p.title}」` }], details: undefined };
        },
      });

      // ---- 业务闭环审计（§2.7）：/genpi-audit 注入审计提示，走原生循环执行（只读走查 + 结论落盘由提示契约约束） ----
      pi.registerCommand("genpi-audit", {
        description: "业务闭环审计：注入审计提示并立即执行（只读走查，结论落 .genpi/audits/）",
        handler: async (_args, ctx) => {
          const { buildAuditPrompt } = await import("../commands/audit");
          pi.sendUserMessage(buildAuditPrompt({ projectRoot: opts.projectRoot }));
          ctx.ui.notify("已发起业务闭环审计（只读走查）", "info");
        },
      });

      // ---- 需求线管理（§2.7）：/genpi-thread 列表 · new 新建 · switch <id> ----
      pi.registerCommand("genpi-thread", {
        description: "需求线：无参列表 · new 新建 · switch <id> 切换",
        handler: async (args, ctx) => {
          const a = args.trim();
          if (!a || a === "list") {
            const all = listThreads(opts.projectRoot);
            const cur = currentThread(opts.projectRoot);
            const lines = all.slice(0, 10).map((x) => `${x.id === cur?.id ? "▶" : " "} ${x.title}（${x.id}）`);
            ctx.ui.notify(lines.length ? ["需求线：", ...lines].join("\n") : "还没有需求线（对话即建）", "info");
            return;
          }
          if (a === "new") {
            setCurrentThread(opts.projectRoot, null);
            ctx.ui.notify("已开新需求线（下一轮对话自动创建）", "info");
            return;
          }
          if (a.startsWith("switch")) {
            const id = a.slice(6).trim();
            const th = id ? readThread(opts.projectRoot, id) : null;
            if (!th) {
              ctx.ui.notify(`未找到需求线：${id}`, "warning");
              return;
            }
            setCurrentThread(opts.projectRoot, th.id);
            ctx.ui.notify(`已切换：${th.title}（${th.id}）`, "info");
            return;
          }
          ctx.ui.notify("用法：/genpi-thread [list | new | switch <id>]", "info");
        },
      });
      void currentTasks;
    },
  };
}

/** SIGINT 优雅退出（app.ts 调用）：扩展已绑定（session_start 触发过）→ ctx.shutdown；未绑定 → false（调用方 exit 130）。 */
export function requestShutdown(): boolean {
  if (shutdownFnRef) {
    shutdownFnRef();
    return true;
  }
  return false;
}
let shutdownFnRef: (() => void) | null = null;
