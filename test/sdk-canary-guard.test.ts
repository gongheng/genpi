// P0 探针（方案 §3 P0 / §9 开放问题 1）：genpi v0.4 依赖的 pi SDK 能力清单。
// 任一能力缺失即失败——阻止在未知地基上动工；scripts/bump-pi 升级后须重跑复核。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as pi from "@earendil-works/pi-coding-agent";

const EXT_TYPES_DTS = new URL(
  "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts",
  import.meta.url,
);

describe("P0 SDK 探针：v0.4 依赖的 pi 能力", () => {
  it("导出会话/扩展核心 API", () => {
    for (const name of [
      "AgentSession",
      "createAgentSession",
      "defineTool",
      "ExtensionRunner",
      "SettingsManager",
      "DefaultPackageManager",
      "createReadOnlyTools",
    ]) {
      expect(pi, `缺导出：${name}`).toHaveProperty(name);
    }
  });

  it("扩展事件含 v0.4 依赖的挂点（d.ts 契约）", () => {
    const dts = readFileSync(EXT_TYPES_DTS, "utf8");
    // context：每次 LLM 调用前可改写消息——记忆每轮重注锚点（§2.5）
    expect(dts).toContain('type: "context"');
    // agent_before_settle：可追加条目并确保下一次 provider 请求——guard 修复回注挂点（§2.8）
    expect(dts).toContain('type: "agent_before_settle"');
    expect(dts).toContain("interface BoundaryResult");
    // turn_end：轮末——长任务护栏挂点
    expect(dts).toContain('type: "turn_end"');
    // 工具结果事件（弱钩子数据源 + 写操作感知）
    expect(dts).toContain("ToolResultEvent");
    // registerCommand：/genpi-thread 等命令注册
    expect(dts).toContain("registerCommand(");
    // 输入事件（source 区分用户/程序化——沿用 v0.3 实测结论）
    expect(dts).toContain('type: "input"');
  });
});
