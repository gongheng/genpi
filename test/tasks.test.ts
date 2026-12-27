// 契约 42/43 纯函数：需求编号提取 / 双向追溯 / 逐任务验收命令
import { describe, expect, it } from "vitest";
import { extractRequirementIds, taskAcceptanceCommands, traceDefect } from "../src/engine/tasks";

const req = "# 需求\n## 功能需求\n- MUST-1 用 UTC\n- MUST-2 导出 CSV\n- SHOULD-3 批量\n";

describe("任务↔需求追溯（契约 42）", () => {
  it("extractRequirementIds：MUST/SHOULD 编号大小写归一去重", () => {
    expect(extractRequirementIds(req)).toEqual(["MUST-1", "MUST-2", "SHOULD-3"]);
    expect(extractRequirementIds("# 无编号需求")).toEqual([]);
  });
  it("traceDefect：MUST 未覆盖阻断；SHOULD 缺失不阻断；任务引用未知编号阻断；无 MUST 基线不判", () => {
    expect(traceDefect(req, "- [ ] T1 (MUST-1)\n- [ ] T2 (MUST-2)\n")).toBeNull();
    const d = traceDefect(req, "- [ ] T1 (MUST-1)\n");
    expect(d).toContain("MUST-2");
    expect(d).not.toContain("SHOULD-3");
    expect(traceDefect(req, "- [ ] T1 (MUST-9)\n")).toContain("不存在的需求编号");
    expect(traceDefect("# 需求\n只有文字", "- [ ] T1 随便做")).toBeNull(); // 无 MUST 基线
  });
});

describe("逐任务验收命令（契约 43）", () => {
  it("任务行内联 + 延续行都识别；下一任务/标题截断；去重保序", () => {
    const md = "# 任务\n- [ ] T1 修复\n  验收：`node test.js`\n  验收命令：`npm test`\n- [ ] T2 其他\n## 附注\n  验收：`不该算`\n";
    expect(taskAcceptanceCommands(md, "- [ ] T1 修复")).toEqual(["node test.js", "npm test"]);
    expect(taskAcceptanceCommands(md, "- [ ] T2 其他")).toEqual([]);
  });
});
