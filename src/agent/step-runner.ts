// v0.4（§3 PR-c）：StepRunner 的 yaml 结果块协议随路由/状态机一并拆除——整步判死的失败模式不复存在。
// 本文件仅保留资源装载 seam（buildResourceLoader：扩展三层发现 + 内联/额外路径），供测试与 audit 使用。
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export type { InlineExtension };

let piModule: typeof import("@earendil-works/pi-coding-agent") | null = null;
async function loadPi(): Promise<typeof import("@earendil-works/pi-coding-agent")> {
  piModule ??= await import("@earendil-works/pi-coding-agent");
  return piModule;
}

/** 构建 pi 资源装载器：扩展三层发现 + 内联/额外路径（测试 seam；生产 TUI/ACP 走 createAgentSessionServices）。 */
export async function buildResourceLoader(opts: {
  cwd: string;
  agentDir: string;
  extensionFactories?: InlineExtension[];
  additionalExtensionPaths?: string[];
}) {
  const pi = await loadPi();
  return new pi.DefaultResourceLoader({
    cwd: opts.cwd,
    agentDir: opts.agentDir,
    ...(opts.extensionFactories?.length ? { extensionFactories: opts.extensionFactories } : {}),
    ...(opts.additionalExtensionPaths?.length ? { additionalExtensionPaths: opts.additionalExtensionPaths } : {}),
  });
}
