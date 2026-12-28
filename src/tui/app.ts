// TUI 应用层（v0.4 §2.6 对话层）：直接嵌入 pi 的 InteractiveMode；输入不拦截——对话是什么就是什么。
// genpi 的纪律与记忆全部由核心扩展承载（src/core/extension.ts：变更钩子/每轮重注/长任务护栏/需求线与钩子命令）。
// 本文件只做装配：环境缺省、runtime 构造（核心扩展注入）、SIGINT 优雅退出。
import { homedir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import type { CreateAgentSessionRuntimeFactory } from "@earendil-works/pi-coding-agent";
import { applyDataRoot } from "../config";
import { markTuiStarted } from "../safety";
import { createGenpiCoreExtension, requestShutdown } from "../core/extension";

export const VERSION = pkg.version; // 单源：package.json

/** TUI 运行环境缺省：关闭 pi 的自更新检查（genpi 内嵌自己的 pi，「pi update」更新的是独立应用，提示无效且误导）。 */
export function applyTuiEnvDefaults(env: NodeJS.ProcessEnv = process.env): void {
  env.PI_SKIP_VERSION_CHECK ??= "1";
}

export interface RunTuiOptions {
  projectRoot: string;
  /** 兼容保留（v0.3 支持子目录启动解析）；v0.4 直接以 projectRoot 打开 */
  cwd?: string;
  home?: string;
}

export async function runTui(opts: RunTuiOptions): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("genpi 需要交互式终端（TTY）。管道/CI 场景请用：genpi acp（ACP 协议）或命令行工具（init/migrate/stats/audit）。");
    return 1;
  }
  applyTuiEnvDefaults();
  const pi = await import("@earendil-works/pi-coding-agent");
  const agentDir = applyDataRoot(opts.home ?? homedir());

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await pi.createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [createGenpiCoreExtension({ projectRoot: opts.projectRoot })] },
    });
    return {
      ...(await pi.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
      services,
      diagnostics: services.diagnostics,
    };
  };
  const runtime = await pi.createAgentSessionRuntime(createRuntime, {
    cwd: opts.projectRoot,
    agentDir,
    sessionManager: pi.SessionManager.create(opts.projectRoot, join(agentDir, "sessions")),
  });
  const mode = new pi.InteractiveMode(runtime, {});
  // SIGINT：核心扩展绑定后走 ctx.shutdown（优雅）；未绑定（启动早期）退回 exit(130)，由 bin exit 钩子恢复终端
  process.on("SIGINT", () => {
    if (!requestShutdown()) process.exit(130);
  });
  // 进程安全层：自此 pi 接管终端（备用屏幕/鼠标/kitty），退出兜底才发恢复序列
  markTuiStarted();
  try {
    await mode.run();
  } finally {
    await runtime.dispose();
  }
  return 0;
}
