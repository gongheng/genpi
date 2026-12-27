// 契约 27 产物节校验——纯函数测试面：围栏/标题级别/规范化/正向白名单匹配/tier 分级
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_FILE, criticBlockedItems, criticVerdictFrom, headingMatches, missingSections, normalizeHeading, readCriticVerdict, sectionHeadings, stripFences } from "../src/engine/artifacts";

describe("artifacts.missingSections", () => {
  it("① 正向白名单：短名严格相等——「方案对比」「背景调查」「引用格式说明」「不验收的内容」不得蒙混", () => {
    expect(missingSections("design.md", "# d\n## 方案对比\n## 契约\n## 动机\n")).toEqual(["技术方案"]);
    expect(missingSections("prd.md", "## 背景调查\n## 用户故事\n## 验收\n## 非目标\n## 优先级\n")).toEqual(["背景与目标"]);
    expect(missingSections("prd.md", "## 背景与目标\n## 用户故事\n## 不验收的内容\n## 非目标\n## 优先级\n")).toEqual(["验收标准"]);
    expect(missingSections("conclusion.md", "## 结论\n## 依据\n## 引用格式说明\n")).toEqual(["引用清单"]);
    // 短名后仅一个空格再接他词——仍是冒充
    expect(missingSections("design.md", "## 方案 对比\n## 契约\n## 动机\n")).toEqual(["技术方案"]);
  });

  it("② 全称允许尾注：「技术方案（含数据流）」「技术方案 v2」「动机与范围：」——尾注须以空白/标点起始", () => {
    expect(missingSections("design.md", "## 动机与范围：运营需要\n## 技术方案（含数据流）\n## 行为契约 — RFC 2119\n")).toEqual([]);
    expect(missingSections("design.md", "## 动机与范围\n## 技术方案 v2\n## 行为契约\n")).toEqual([]);
    expect(headingMatches("技术方案x", ["技术方案", "方案"])).toBe(false); // 紧贴字母 = 另一个词
    expect(headingMatches("方案", ["技术方案", "方案"])).toBe(true); // 短名严格相等
  });

  it("③ 合法变体全通过：粗体/反引号包裹、编号（半角/全角/顿号/括号）、围栏内 diff", () => {
    const md = [
      "# 文档标题",
      "## **1. 动机与范围：**",
      "## `2.` 技术方案（含数据流）",
      "## 3、行为契约 —",
      "## 回滚预案（T2）",
      "```diff",
      "- a",
      "+ b",
      "```",
    ].join("\n");
    expect(missingSections("design.md", md, "t2")).toEqual([]);
    expect(missingSections("conclusion.md", "## １. 结论\n## （2）依据\n## 3）引用清单\n")).toEqual([]);
  });

  it("④ H1 不算节（文档标题）；正文含关键词不算；粗体行不算", () => {
    expect(missingSections("conclusion.md", "# 结论：选 A\n\n## 依据\n## 引用清单\n")).toEqual(["结论"]);
    expect(missingSections("design.md", "# d\n结论：技术方案是 cron。\n")).toEqual(["动机与范围", "技术方案", "行为契约"]);
    expect(missingSections("conclusion.md", "# x\n**结论**：A\n")).toEqual(["结论", "依据", "引用清单"]);
  });

  it("⑤ 代码围栏内的 `# 注释` 不算节标题（design.md 常含 diff/ts 块）——``` 与 ~~~，缩进与语言标注；未闭合围栏其后全部不算", () => {
    const fenced = "## 动机与范围\n## 技术方案\n## 行为契约\n```ts\n# 回滚预案\n```\n";
    expect(missingSections("design.md", fenced, "t2")).toEqual(["回滚预案"]);
    expect(missingSections("conclusion.md", "~~~\n## 结论\n~~~\n## 依据\n## 引用清单\n")).toEqual(["结论"]);
    const indented = "## 动机与范围\n## 技术方案\n## 行为契约\n  ```ts\n  # x\n  ```\n## 回滚预案\n";
    expect(missingSections("design.md", indented, "t2")).toEqual([]);
    // 未闭合（模型截断）：宁可判缺不误放行
    expect(missingSections("design.md", "## 动机与范围\n## 技术方案\n```\n## 行为契约\n")).toEqual(["行为契约"]);
  });

  it("⑥ tier 分级：T1 design 三节即可；T2 另需回滚预案（契约 20 从指令面下沉）；非 design 文档不受 tier 影响", () => {
    const three = "## 动机与范围\n## 技术方案\n## 行为契约\n";
    expect(missingSections("design.md", three)).toEqual([]);
    expect(missingSections("design.md", three, "t1")).toEqual([]);
    expect(missingSections("design.md", three, "t2")).toEqual(["回滚预案"]);
    expect(missingSections("design.md", three + "## 回滚预案\n停用开关\n", "t2")).toEqual([]);
    expect(missingSections("conclusion.md", "## 结论\n## 依据\n## 引用清单\n", "t2")).toEqual([]);
  });

  it("⑦ 真实台账产物形态零误伤（编号全称 + 额外节共存 + 内嵌围栏）：形态取自 .genpi/runs 实物", () => {
    // 形态取自 20261129-1107 feature run 的 design.md：编号全称、子节、ts 围栏、表格、T2 回滚节
    const design = [
      "# 落地0前缀直答出口",
      "> 承接……",
      "## 1. 动机与范围",
      "**动机**：……",
      "## 2. 技术方案",
      "### 2.1 组件与 diff（可直接执行）",
      "```ts",
      "// before",
      "const re = /^([1-4])\\s+(.+)$/s;",
      "```",
      "### 2.4 测试与验收",
      "## 3. 行为契约（RFC 2119）",
      "| GIVEN | WHEN |",
      "| --- | --- |",
      "## 回滚预案（T2）",
      "停用开关",
    ].join("\n");
    expect(missingSections("design.md", design, "t2")).toEqual([]);
    // 形态取自 20261129-1013 research run 的 conclusion.md：表格内有 # 列、引用清单是列表、不确定项是额外节
    const conclusion = "# genpi 现状盘点\n## 1. 结论\nx\n## 2. 依据\n| # | 论断 | 来源 |\n| --- | --- | --- |\n## 3. 现状一览（维度 × 当前值）\n## 4. 引用清单\n- README\n## 5. 不确定项\n";
    expect(missingSections("conclusion.md", conclusion)).toEqual([]);
    // 引用块内的 ## 行不是标题（block quote）：只算真正的节标题
    expect(sectionHeadings("> ## 1. 结论\n## 2. 依据")).toEqual(["依据"]);
  });

  it("⑧ 状态映射：仅产物状态有文件；缺陷文案含文件名与缺失节（三处同措辞的源）", () => {
    expect(Object.keys(ARTIFACT_FILE).sort()).toEqual(["CLARIFY", "CRITIC", "DESIGN", "DESIGN_SYSTEM", "PRD", "RESEARCH"]); // 契约 35/41：CRITIC→critic.md · CLARIFY→requirements.md · 原型先行：DESIGN_SYSTEM→design-system.md
    expect(ARTIFACT_FILE.PLAN).toBeUndefined(); // tasks.md 归契约 25
  });
});

describe("artifacts 纯函数分解", () => {
  it("stripFences：围栏行置空、围栏外原样；normalizeHeading 去标记去编号；sectionHeadings 只取 H2~H6", () => {
    expect(stripFences("a\n```ts\n# x\n```\nb").split("\n")).toEqual(["a", "", "", "", "b"]);
    expect(normalizeHeading("**1. `动机与范围`：**")).toBe("动机与范围：");
    expect(normalizeHeading("１、技术方案")).toBe("技术方案");
    expect(sectionHeadings("# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6\n####### H7 不是标题\n**粗体**\n")).toEqual(["H2", "H3", "H4", "H5", "H6"]);
  });
});

describe("critic 裁决（契约 35）", () => {
  const pass = "# 评审\n## 覆盖矩阵\n| 要点 | 对应 |\n## 阻断项\n无\n";
  const resolved = "# 评审\n## 阻断项\n- [x] 时区问题已补\n";
  const blocked = "# 评审\n## 覆盖矩阵\n| x | y |\n## 阻断项\n- [ ] 补时区设计\n- [x] 已修的项\n";
  it("criticVerdictFrom：未勾选 `- [ ]` 行 = blocked；无/全勾 = pass；节缺失 = undefined", () => {
    expect(criticVerdictFrom(pass)).toBe("pass");
    expect(criticVerdictFrom(resolved)).toBe("pass");
    expect(criticVerdictFrom(blocked)).toBe("blocked");
    expect(criticVerdictFrom("# 评审\n只有覆盖矩阵\n")).toBeUndefined();
  });
  it("围栏内的 `- [ ]` 不算（代码块示例不误判）；阻断项在别的节不越权计数", () => {
    expect(criticVerdictFrom("# 评审\n## 覆盖矩阵\n```\n- [ ] 示例\n```\n## 阻断项\n无\n")).toBe("pass");
    expect(criticVerdictFrom("# 评审\n## 覆盖矩阵\n- [ ] 别节不算\n## 阻断项\n无\n")).toBe("pass");
  });
  it("criticBlockedItems / readCriticVerdict：运行目录文件 → 未勾选行描述（注入 DESIGN 重试指令）", () => {
    const d = join(tmpdir(), `genpi-critic-${Math.random().toString(36).slice(2)}`);
    mkdirSync(d, { recursive: true });
    try {
      writeFileSync(join(d, "critic.md"), blocked, "utf8");
      expect(criticBlockedItems(d)).toEqual(["补时区设计"]);
      expect(readCriticVerdict(d)).toBe("blocked");
      writeFileSync(join(d, "critic.md"), pass, "utf8");
      expect(readCriticVerdict(d)).toBe("pass");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
    expect(readCriticVerdict(join(tmpdir(), "genpi-critic-不存在目录"))).toBeUndefined(); // 文件缺失 = 无裁决
    expect(existsSync(join(tmpdir(), "genpi-critic-不存在目录"))).toBe(false);
  });
  it("missingSections：critic.md 缺节不放行（与 design.md 同机制）", () => {
    expect(missingSections("critic.md", "# 评审\n## 阻断项\n无\n")).toEqual(["覆盖矩阵"]);
    expect(missingSections("critic.md", pass)).toEqual([]);
  });
});

describe("requirements.md 节契约（契约 41）", () => {
  it("六必需节：背景与目标/范围内/范围外/功能需求/验收标准/开放问题", () => {
    const full = "# 需求\n## 背景与目标\n为什么\n## 范围内\n做 A\n## 范围外\n不做 B\n## 功能需求\nMUST-1\n## 验收标准\n可测\n## 开放问题\n无\n";
    expect(missingSections("requirements.md", full)).toEqual([]);
    expect(missingSections("requirements.md", "# 需求\n## 背景与目标\nx\n## 范围内\n")).toContain("范围外");
    expect(ARTIFACT_FILE.CLARIFY).toBe("requirements.md");
  });
});

describe("design-system.md 节契约（原型先行 v0.5）", () => {
  it("五必需节：风格与模式/配色/字体/页面结构/反模式；短名与编号变体通过，自拟节名不放行", () => {
    const full = "# 设计系统\n## 风格与模式\n极简\n## 配色\n#FF0000\n## 字体\nInter\n## 页面结构\n登录/列表\n## 反模式\n禁 emoji 图标\n";
    expect(missingSections("design-system.md", full)).toEqual([]);
    expect(missingSections("design-system.md", "# 设计系统\n## 风格\nx\n## 配色\ny\n## 字体配对\nz\n## 页面清单\na\n## 避免\nb\n")).toEqual([]);
    expect(missingSections("design-system.md", "# 设计系统\n## 风格与模式\nx\n## 配色\ny\n")).toContain("字体");
    expect(missingSections("design-system.md", "# 设计系统\n## 方案对比\nx\n")).toHaveLength(5); // 自拟节名全不计数
    expect(ARTIFACT_FILE.DESIGN_SYSTEM).toBe("design-system.md");
  });
});
