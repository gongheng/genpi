// 产物文档节结构校验（契约 27）：design.md / conclusion.md / prd.md 的节骨架此前只存在于方法论资源与
// STATE_INSTRUCTIONS（提示词约定，模型自觉）；契约 25 已证明「格式事故烧到哪份文档哪份才补机器校验」，
// 这里把同一机制推广到三份文档——节缺失不得放行，缺陷携精确原因注入重试指令（machineFail）。
// 与 tasks.ts 同模式：纯函数 + 薄 IO 壳。
//
// 匹配纪律（自审探针驱动，见 artifacts.test.ts）：
// - 只认 H2~H6 节标题（H1 是文档标题）；代码围栏内的 `# 注释` 不算（design.md 常含 diff/ts 块）
// - 标题规范化：去粗体/反引号/删除线标记、去编号前缀（含全角数字）、trim
// - 节名匹配是「正向白名单」而非子串：短名（方案/契约/范围…）须**严格相等**；全称允许后接分隔符尾注
//   （「技术方案（含数据流）」「技术方案 v2」）。子串匹配会让「方案对比」「背景调查」「引用格式说明」蒙混过关。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CriticVerdict, StateId, Tier } from "../types";

/** 必需节：可接受的节名（首个为 label）+ 缺陷说明用标签（与方法论措辞一致，避免契约漂移） */
interface RequiredSection {
  /** 可接受的节名：首项为全称（允许尾注），其余为短名（须严格相等） */
  names: string[];
  /** 标签 = names[0] */
  readonly label: string;
}

export type ArtifactFile = "requirements.md" | "design.md" | "conclusion.md" | "prd.md" | "critic.md" | "design-system.md";

/** 状态 → 产物文档 */
export const ARTIFACT_FILE: Partial<Record<StateId, ArtifactFile>> = {
  CLARIFY: "requirements.md",
  DESIGN: "design.md",
  CRITIC: "critic.md",
  RESEARCH: "conclusion.md",
  PRD: "prd.md",
  DESIGN_SYSTEM: "design-system.md",
};

/** 各文档必需节（design.md 的 T2 附加节见 T2_DESIGN_SECTION；按复杂度伸缩：T0 短链不经 DESIGN，T1 三节即可） */
const SECTIONS: Record<ArtifactFile, RequiredSection[]> = {
  "design.md": [
    { names: ["动机与范围", "动机", "范围"], label: "动机与范围" },
    { names: ["技术方案", "方案"], label: "技术方案" },
    { names: ["行为契约", "契约"], label: "行为契约" },
  ],
  "conclusion.md": [
    { names: ["结论"], label: "结论" },
    { names: ["依据"], label: "依据" },
    { names: ["引用清单", "引用"], label: "引用清单" },
  ],
  "requirements.md": [
    { names: ["背景与目标", "背景"], label: "背景与目标" },
    { names: ["范围内", "范围"], label: "范围内" },
    { names: ["范围外"], label: "范围外" },
    { names: ["功能需求", "功能"], label: "功能需求" },
    { names: ["验收标准", "验收"], label: "验收标准" },
    { names: ["开放问题", "问题"], label: "开放问题" },
  ],
  "critic.md": [
    { names: ["覆盖矩阵", "矩阵"], label: "覆盖矩阵" },
    { names: ["阻断项"], label: "阻断项" },
  ],
  "prd.md": [
    { names: ["背景与目标", "背景"], label: "背景与目标" },
    { names: ["用户故事"], label: "用户故事" },
    { names: ["验收标准", "验收"], label: "验收标准" },
    { names: ["非目标"], label: "非目标" },
    { names: ["优先级与分期", "优先级", "分期"], label: "优先级与分期" },
  ],
  "design-system.md": [
    { names: ["风格与模式", "风格", "模式"], label: "风格与模式" },
    { names: ["配色"], label: "配色" },
    { names: ["字体", "字体配对"], label: "字体" },
    { names: ["页面结构", "页面清单"], label: "页面结构" },
    { names: ["反模式", "避免"], label: "反模式" },
  ],
};

/** T2 高风险（契约 20）附加节：设计强制含回滚预案——此前仅为指令面提示，现下沉为机器校验 */
const T2_DESIGN_SECTION: RequiredSection = { names: ["回滚预案", "回滚"], label: "回滚预案" };

/** 节标题行判定：H2~H6（H1 是文档标题，不计入节）；与 HEADING_PREFIX 配对使用——判定用带 \S 的全正则，剥前缀不能带 */
const HEADING = /^#{2,6}\s+\S/;
const HEADING_PREFIX = /^#{2,6}\s+/;
/** 全称后允许的尾注起始：空白或标点（「技术方案（含数据流）」「技术方案 v2」「技术方案：…」） */
const TAIL = /[\s：:—–\-·（(【\[《<｜|]/;
/** 编号前缀：`1.`/`1、`/`1)`/`(1)`/`（1）`，含全角数字与全角标点 */
const NUMBERING = /^\s*(?:[0-9０-９]+[.．、)）]|[（(][0-9０-９]+[)）])\s*/;
/** 行内强调/代码标记（节名可能被 `**`/`` ` ``/`~~` 包裹） */
const MARKS = /[`*_~]/g;
/** 围栏起始（允许 ≤3 空格缩进，``` 或 ~~~，可带语言标注） */
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** 剔除代码围栏内容（围栏行置空；未闭合围栏——模型截断——其后全部视为围栏内，宁可判缺不误放行） */
export function stripFences(md: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const l of md.split("\n")) {
    const m = FENCE.exec(l);
    if (m) {
      const c = m[1][0];
      if (!fence) fence = c;
      else if (fence === c) fence = null;
      out.push("");
      continue;
    }
    out.push(fence ? "" : l);
  }
  return out.join("\n");
}

/** 标题规范化：去强调/代码标记 → 去编号 → trim */
export function normalizeHeading(h: string): string {
  return h.replace(MARKS, "").replace(NUMBERING, "").trim();
}

/** 节标题提取：H2~H6，围栏外，规范化后 */
export function sectionHeadings(md: string): string[] {
  return stripFences(md)
    .split("\n")
    .filter((l) => HEADING.test(l))
    .map((l) => normalizeHeading(l.replace(HEADING_PREFIX, "")));
}

/** 节名命中：短名严格相等；全称（names[0]）允许后接分隔符尾注 */
export function headingMatches(h: string, names: readonly string[]): boolean {
  if (names.includes(h)) return true;
  const full = names[0];
  return h.startsWith(full) && h.length > full.length && TAIL.test(h[full.length]);
}

/** 单文档节校验（纯函数）：返回缺失节标签（空数组 = 合格） */
export function missingSections(file: ArtifactFile, md: string, tier?: Tier): string[] {
  const required = [...SECTIONS[file], ...(file === "design.md" && tier === "t2" ? [T2_DESIGN_SECTION] : [])];
  const headings = sectionHeadings(md);
  return required.filter((s) => !headings.some((h) => headingMatches(h, s.names))).map((s) => s.label);
}

/** 缺陷文案（注入重试指令 + run_warning + phase-history 三处同措辞） */
export function defectText(file: ArtifactFile, missing: string[]): string {
  return `${file} 缺少必需节：${missing.join("、")}（按方法论节结构补齐，节用 markdown 标题书写）`;
}

/** 节正文提取（阻断项裁决用）：命中 names 的节标题（H2~H6）到下一个不深于它的标题之间；围栏内容已剔除 */
function sectionBody(md: string, names: readonly string[]): string | null {
  const lines = stripFences(md).split("\n");
  let capturing = false;
  let level = 0;
  const out: string[] = [];
  for (const l of lines) {
    if (HEADING.test(l)) {
      const cur = (l.match(/^#{2,6}/)?.[0] ?? "#").length;
      const h = normalizeHeading(l.replace(HEADING_PREFIX, ""));
      if (capturing && cur <= level) break;
      if (!capturing && headingMatches(h, names)) {
        capturing = true;
        level = cur;
        continue;
      }
    }
    if (capturing) out.push(l);
  }
  return capturing ? out.join("\n") : null;
}

/** critic 裁决解析（契约 35，纯函数）：「阻断项」节含未勾选 `- [ ]` 行 = blocked；否则 pass；节缺失 = undefined */
export function criticVerdictFrom(md: string): CriticVerdict | undefined {
  const body = sectionBody(md, ["阻断项"]);
  if (body === null) return undefined;
  return body.split("\n").some((l) => /^\s*[-*]\s+\[ \]\s+\S/.test(l)) ? "blocked" : "pass";
}

/** 读运行目录 critic.md 的裁决；文件缺失 → undefined（策略 critic 时降级人工门禁，宁误人不误放） */
export function readCriticVerdict(runDir: string): CriticVerdict | undefined {
  const p = join(runDir, "critic.md");
  if (!existsSync(p)) return undefined;
  return criticVerdictFrom(readFileSync(p, "utf8"));
}

/** 阻断项清单（注入 DESIGN 重试指令，模型不再盲改）：未勾选行的描述文本 */
export function criticBlockedItems(runDir: string): string[] {
  const p = join(runDir, "critic.md");
  if (!existsSync(p)) return [];
  const body = sectionBody(readFileSync(p, "utf8"), ["阻断项"]);
  if (body === null) return [];
  return body
    .split("\n")
    .filter((l) => /^\s*[-*]\s+\[ \]\s+\S/.test(l)) // 只取未勾选项；已解决的 [x] 不再回注 DESIGN
    .map((l) => l.replace(/^\s*[-*]\s+\[ \]\s*/, "").trim())
    .filter((l) => l.length > 0);
}

/** 产物文档节校验（契约 27）：产物状态完成后调用。
 *  文件不存在 → null（自报产物非空校验已由 step-runner 兜底；此处不重复判）；节齐全 → null；否则缺陷文案。 */
export function artifactDefect(state: StateId, runDir: string, tier?: Tier): string | null {
  const file = ARTIFACT_FILE[state];
  if (!file) return null;
  const p = join(runDir, file);
  if (!existsSync(p)) return null;
  const missing = missingSections(file, readFileSync(p, "utf8"), tier);
  return missing.length ? defectText(file, missing) : null;
}
