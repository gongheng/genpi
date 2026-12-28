// genpi v0.4 核心扩展（§2 架构）：变更钩子（guard）+ 长任务护栏 + 需求线命令。
// P2 与 v0.3 编排扩展并存（原生循环当前承载直答轮，run 走 loop-engine）；P3 拆除 loop-engine 后，
// 本扩展覆盖全部回合，context 事件的记忆注入随之启用（届时 current.md 注入从 loop-engine 迁来）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { GuardSession, appendGuardLog, gitChangedPaths, type Exec } from "./guard";
import { currentThread, promoteThreadMemory, readThreadMemory } from "../engine/threads";

export interface CoreExtensionOpts {
  projectRoot: string;
  exec?: Exec;
  /** 测试注入：跳过真实 exec */
  guard?: GuardSession;
}

/** 步数阈值（§2.5A 长任务护栏）：超过即提示「先落检查点」，只提示不阻断。 */
export const LONG_TASK_STEP_THRESHOLD = 20;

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
      const weakChanged = new Set<string>(); // 无 git 时的兜底数据源（edit/write 路径）

      pi.on("agent_start", () => {
        stepsThisRun = 0;
        weakChanged.clear();
      });
      pi.on("tool_execution_end", () => {
        stepsThisRun += 1;
      });
      // 弱钩子数据源（§2.8）：无 git 仓时以 edit/write 工具路径近似 diff；git 在则轮末 porcelain 为准
      pi.on("tool_call", (event) => {
        try {
          const input = (event as { input?: { path?: unknown; filePath?: unknown } }).input;
          const path = input?.path ?? input?.filePath;
          if (typeof path === "string" && path) weakChanged.add(path.startsWith("/") ? path : join(opts.projectRoot, path));
        } catch {
          /* 形状变化不阻塞 */
        }
      });
      pi.on("agent_end", async (_event, ctx) => {
        try {
          if (guard.halted) return;
          const gitPaths = await gitChangedPaths(opts.projectRoot, opts.exec);
          const changed = gitPaths ?? [...weakChanged];
          const outcome = await guard.evaluate(changed, {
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
          void outcome;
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
      // 记忆晋升：原生循环收尾时 pending → current（P3 前原生循环仅直答轮；loop-engine 轮由其自晋升）
      pi.on("agent_settled", () => {
        try {
          const th = currentThread(opts.projectRoot);
          if (th) promoteThreadMemory(opts.projectRoot, th.id);
        } catch {
          /* 晋升失败不阻塞 */
        }
      });
      void readThreadMemory; // P3 启用 context 注入时使用（现由 loop-engine 注入）
    },
  };
}
