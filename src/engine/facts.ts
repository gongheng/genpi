// 项目事实卡（.genpi/facts.md）的扫描/草稿/合并/裁剪纯函数层（契约 37/45 扩展：上下文初始化一等化）。
// 设计来源（2026-12-27 会话）：SDD「上下文初始化」思路吸收——初始化从一次性提示升格为可执行节点（genpi init），
// 人的职责是审查文件而非回忆对话；约束主力是禁令与骨架示例，不是教程。
//
// 四道防重闸（与 captureVerifiedCommands 同一纪律谱系）：
//   ① 幂等闸：扫描指纹 + facts 哈希双比对，输入未变即跳过（连草稿都不重写）
//   ② 合并闸：节级合并——只填空/占位节，用户手写内容永远赢；「已验证命令」节引擎独占，init 永不触碰
//   ③ 草稿闸：缺省只写 facts.draft.md 供人审，确认后才合并进正式文件
//   ④ 触发闸：init 只有两个入口（显式 CLI / welcome 提示），drive 循环内零调用点——run 期间不可能触发重扫
// 不变量：facts.md 是项目宪法，只能被人修改——引擎永不静默改写已填节（--force 是唯一重建路径，仍不碰引擎节）。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// ---------- 节定义（模板单源：capture 兜底模板与 init 草稿共用，消 dual-maintenance） ----------

export interface FactSectionDef {
  heading: string;
  /** 占位注释（草稿/模板中该节的引导文字） */
  placeholder: string;
  /** 注入优先级（数字越小越优先保留；裁剪从最大 rank 开始丢） */
  rank: number;
  /** 引擎独占节（captureVerifiedCommands 产权）：merge 永不改写其 body，--force 也不碰 */
  engineOwned?: boolean;
}

/** 节顺序 = 文件书写顺序；rank 只用于注入裁剪的丢弃次序 */
export const FACTS_SECTIONS: FactSectionDef[] = [
  { heading: "## 项目背景", placeholder: "<!-- 项目是做什么的、业务域、给谁用——一句话加要点 -->", rank: 4 },
  { heading: "## 技术栈与命令", placeholder: "<!-- 构建/测试/lint 命令、包管理器，如：包管理器 pnpm；测试 pnpm test -->", rank: 3 },
  { heading: "## 代码约定", placeholder: "<!-- 命名/目录/风格约定 -->", rank: 1 },
  { heading: "## 分层与目录约定", placeholder: "<!-- 这类页面/模块怎么分层、新代码放哪——骨架示例，一行一约定 -->", rank: 2 },
  { heading: "## 禁区", placeholder: "<!-- 不要动的文件/模块。建议禁令表格式：- 不许 X，因为 Y -->", rank: 0 },
  { heading: "## 已验证命令（引擎自动记录）", placeholder: "<!-- 上限 20 行，超出按先进先出淘汰 -->", rank: 5, engineOwned: true },
];

export const FACTS_HEADER = "# 项目事实卡（每 step 自动注入；本节为项目宪法——一次填好，全项目生效）";
export const VERIFY_SECTION = "## 已验证命令（引擎自动记录）";
const VERIFY_CAP_NOTE = "<!-- 上限 20 行，超出按先进先出淘汰 -->";

/** 空白模板（capture 兜底创建用；与 init 草稿同源） */
export function emptyFactsTemplate(): string {
  const body = FACTS_SECTIONS.map((s) => `${s.heading}\n${s.placeholder}`).join("\n\n");
  return `${FACTS_HEADER}\n\n${body}\n`;
}

// ---------- facts.md 解析（纯函数） ----------

export interface ParsedFacts {
  /** 第一个 `## ` 之前的全部内容（H1 标题与引言） */
  header: string;
  /** `## ` 节（body 含占位注释与空行，不含标题行） */
  sections: Array<{ heading: string; body: string }>;
}

/** 解析 facts 内容：H1 归 header，`## ` 开行切节。无任何 `## ` 时整篇归 header（sections=[]，capture 老文件兼容）。 */
export function parseFacts(content: string): ParsedFacts {
  const lines = content.split("\n");
  const sections: ParsedFacts["sections"] = [];
  const header: string[] = [];
  let cur: { heading: string; body: string[] } | null = null;
  for (const line of lines) {
    if (/^## /.test(line)) {
      if (cur) sections.push({ heading: cur.heading, body: cur.body.join("\n") });
      cur = { heading: line, body: [] };
    } else if (cur) {
      cur.body.push(line);
    } else {
      header.push(line);
    }
  }
  if (cur) sections.push({ heading: cur.heading, body: cur.body.join("\n") });
  return { header: header.join("\n"), sections };
}

/** 节 body 是否「空/仅占位」：去掉注释行与空白行后无实际内容——这类节允许引擎填充（合并闸的判定核心）。 */
export function sectionIsPlaceholder(body: string): boolean {
  return (
    body
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("<!--")).length === 0
  );
}

// ---------- 草稿渲染（纯函数） ----------

export interface FactsScan {
  packageManager?: string;
  /** build/test/lint 类 script（name: command） */
  scripts: Array<{ name: string; cmd: string }>;
  frameworks: string[];
  /** tsconfig strict */
  strict?: boolean;
  linters: string[];
  /** CI workflow 的 run: 命令（去重，≤8） */
  ciCommands: string[];
  /** 顶层结构（过滤噪音）+ src 一级子目录 */
  structure: string[];
  /** README 首个标题与首段摘要（≤240 字） */
  readme?: string;
}

const NOISE_DIRS = new Set(["node_modules", "dist", ".git", ".genpi", ".worktrees", ".idea", ".vscode", "coverage", "build", "out"]);
const FRAMEWORK_MAP: Array<[RegExp, string]> = [
  [/^react$|^react-dom$/, "React"],
  [/^vue$|^nuxt$|^@nuxt/, "Vue"],
  [/^next$/, "Next.js"],
  [/^svelte$|^@sveltejs/, "Svelte"],
  [/^@angular\/core$/, "Angular"],
  [/^express$/, "Express"],
  [/^@nestjs\/core$/, "NestJS"],
  [/^fastify$/, "Fastify"],
  [/^vite$/, "Vite"],
  [/^electron$/, "Electron"],
];
const SCRIPT_KINDS: Array<{ re: RegExp; label: string }> = [
  { re: /^(build|compile)$/, label: "构建" },
  { re: /^test$|^(test|spec):[\w-]+$/, label: "测试" },
  { re: /^(lint|stylelint)$/, label: "lint" },
  { re: /^(typecheck|type-check|tsc)$/, label: "类型检查" },
];

function readJsonSafe(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 确定性仓库扫描：全部来自仓库内文件（不调模型、不联网）；任何读取失败按缺省降级，扫描永不抛错。 */
export function scanProject(root: string): FactsScan {
  const pkg = readJsonSafe(join(root, "package.json"));
  const deps: Record<string, string> = {
    ...((pkg?.dependencies as Record<string, string>) ?? {}),
    ...((pkg?.devDependencies as Record<string, string>) ?? {}),
  };
  const frameworks = [...new Set(Object.keys(deps).flatMap((k) => FRAMEWORK_MAP.filter(([re]) => re.test(k)).map(([, name]) => name)))];

  let packageManager: string | undefined = typeof pkg?.packageManager === "string" ? (pkg.packageManager.split("@")[0] ?? undefined) : undefined;
  if (!packageManager) {
    if (existsSync(join(root, "pnpm-lock.yaml"))) packageManager = "pnpm";
    else if (existsSync(join(root, "bun.lockb")) || existsSync(join(root, "bun.lock"))) packageManager = "bun";
    else if (existsSync(join(root, "yarn.lock"))) packageManager = "yarn";
    else if (existsSync(join(root, "package-lock.json"))) packageManager = "npm";
  }

  const scripts: Array<{ name: string; cmd: string }> = [];
  const pkgScripts = (pkg?.scripts as Record<string, string>) ?? {};
  for (const [name, cmd] of Object.entries(pkgScripts)) {
    if (SCRIPT_KINDS.some(({ re }) => re.test(name))) scripts.push({ name, cmd });
  }

  let strict: boolean | undefined;
  const tsconfig = readJsonSafe(join(root, "tsconfig.json"));
  if (tsconfig) strict = (tsconfig.compilerOptions as Record<string, unknown> | undefined)?.strict === true;

  const linters: string[] = [];
  for (const [file, name] of [
    [".eslintrc.json", "eslint"], [".eslintrc.js", "eslint"], [".eslintrc", "eslint"], ["eslint.config.js", "eslint"], ["eslint.config.mjs", "eslint"],
    ["biome.json", "biome"], [".prettierrc", "prettier"], [".stylelintrc", "stylelint"],
  ] as const) {
    if (existsSync(join(root, file)) && !linters.includes(name)) linters.push(name);
  }

  const ciCommands: string[] = [];
  const wfDir = join(root, ".github", "workflows");
  try {
    if (existsSync(wfDir)) {
      for (const f of readdirSync(wfDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
        const text = readFileSync(join(wfDir, f), "utf8");
        for (const m of text.matchAll(/^\s*-?\s*run:\s*(.+)$/gm)) { // GitHub workflow 两种形态："run: x" 与 "- run: x"
          const cmd = m[1]?.trim();
          if (cmd && !ciCommands.includes(cmd) && ciCommands.length < 8) ciCommands.push(cmd);
        }
      }
    }
  } catch {
    /* CI 目录读失败按无 CI 处理 */
  }

  const structure: string[] = [];
  try {
    const top = readdirSync(root).filter((f) => !NOISE_DIRS.has(f) && !f.startsWith("."));
    for (const f of top.slice(0, 20)) {
      let isDir = false;
      try {
        isDir = readdirSync(join(root, f)).length >= 0;
      } catch {
        isDir = false;
      }
      structure.push(isDir ? `${f}/` : f);
    }
    if (structure.includes("src/")) {
      try {
        const srcChildren = readdirSync(join(root, "src")).filter((f) => !f.endsWith(".ts") && !f.endsWith(".tsx") && !f.endsWith(".js"));
        if (srcChildren.length > 0 && srcChildren.length <= 12) structure.push(`src/{${srcChildren.join(", ")}}`);
      } catch {
        /* src 读失败忽略 */
      }
    }
  } catch {
    /* 顶层读失败忽略 */
  }

  let readme: string | undefined;
  for (const name of ["README.md", "readme.md", "README.zh-CN.md"]) {
    const p = join(root, name);
    if (existsSync(p)) {
      try {
        const lines = readFileSync(p, "utf8").split("\n").filter((l) => l.trim() !== "");
        const head = lines.filter((l) => !l.startsWith("![")).slice(0, 3).join(" ").replace(/[#>`]/g, "").trim();
        if (head) readme = head.slice(0, 240);
      } catch {
        /* README 读失败忽略 */
      }
      break;
    }
  }

  return { packageManager, scripts, frameworks, strict, linters, ciCommands, structure, readme };
}

/** 扫描指纹（幂等闸第一半）：规范化 JSON（键排序）→ sha1 前 12 位。 */
export function scanFingerprint(scan: FactsScan): string {
  const stable = JSON.stringify(scan, Object.keys(scan).sort());
  return createHash("sha1").update(stable).digest("hex").slice(0, 12);
}

function sha12(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

/** 草稿渲染：引擎可填节（背景/技术栈/约定线索/结构）按扫描结果填充；禁区留占位（业务判断归人，文章发现 2）。 */
export function renderDraft(scan: FactsScan): string {
  const bodies = new Map<string, string>();
  // 项目背景
  bodies.set(
    "## 项目背景",
    scan.readme ? `${scan.readme}\n` : `${FACTS_SECTIONS[0]?.placeholder ?? ""}\n`,
  );
  // 技术栈与命令
  const stack: string[] = [];
  if (scan.packageManager) stack.push(`- 包管理器 ${scan.packageManager}`);
  if (scan.frameworks.length > 0) stack.push(`- 框架 ${scan.frameworks.join(" / ")}`);
  for (const { name, cmd } of scan.scripts.slice(0, 8)) {
    const kind = SCRIPT_KINDS.find(({ re }) => re.test(name))?.label ?? name;
    stack.push(`- ${kind} \`${cmd}\``);
  }
  for (const cmd of scan.ciCommands.slice(0, 4)) stack.push(`- CI \`${cmd}\``);
  bodies.set("## 技术栈与命令", stack.length > 0 ? `${stack.join("\n")}\n` : `${FACTS_SECTIONS[1]?.placeholder ?? ""}\n`);
  // 代码约定
  const conv: string[] = [];
  if (scan.strict) conv.push("- TypeScript strict 模式");
  if (scan.linters.length > 0) conv.push(`- lint：${scan.linters.join(" + ")}`);
  bodies.set("## 代码约定", conv.length > 0 ? `${conv.join("\n")}\n` : `${FACTS_SECTIONS[2]?.placeholder ?? ""}\n`);
  // 分层与目录约定
  const srcHint = scan.structure.find((s) => s.startsWith("src/{"));
  const layered = scan.structure.length > 0 ? [`${scan.structure.slice(0, 14).join(" · ")}`, ...(srcHint ? [`- 新模块放 src/{...} 对应子目录（当前：${srcHint}）`] : []), "- （骨架约定待填：这类页面/模块怎么分层，一行一约定）"].join("\n") : FACTS_SECTIONS[3]?.placeholder ?? "";
  bodies.set("## 分层与目录约定", `${layered}\n`);
  // 禁区（业务判断归人——AI 只能猜，猜错就是事故）
  bodies.set("## 禁区", `${FACTS_SECTIONS[4]?.placeholder ?? ""}\n`);
  // 已验证命令（引擎独占，草稿置空——由 capture 补录填充）
  bodies.set(VERIFY_SECTION, `\n${VERIFY_CAP_NOTE}\n`);

  const body = FACTS_SECTIONS.map((s) => `${s.heading}\n${bodies.get(s.heading) ?? s.placeholder}`).join("\n");
  return `${FACTS_HEADER}\n\n${body}`;
}

// ---------- 合并（纯函数；四道闸之②） ----------

export type MergeAction = "filled" | "kept" | "replaced" | "appended" | "engine-kept" | "preserved-custom";

export interface MergeResult {
  content: string;
  changed: boolean;
  actions: Array<{ heading: string; action: MergeAction }>;
}

/**
 * 节级合并：用户手写内容永远赢。
 * - 空/占位节 ← 草稿填充（draft 节有实际内容才写）
 * - 已填节保留（--force 才用草稿重建；引擎独占节连 --force 也不碰）
 * - 用户自定义节（模板之外）原位保留
 * - 模板缺失节按模板顺序追加在尾部（capture 老文件兼容）
 */
export function mergeDraft(existing: string, draft: string, opts: { force?: boolean } = {}): MergeResult {
  const actions: MergeResult["actions"] = [];
  const cur = parseFacts(existing);
  const dft = parseFacts(draft);
  const draftBody = new Map(dft.sections.map((s) => [s.heading, s.body]));
  const defByHeading = new Map(FACTS_SECTIONS.map((s) => [s.heading, s]));
  const outSections: Array<{ heading: string; body: string; action?: MergeAction }> = [];
  const seen = new Set<string>();

  for (const sec of cur.sections) {
    seen.add(sec.heading);
    const def = defByHeading.get(sec.heading);
    if (!def) {
      outSections.push({ ...sec, action: "preserved-custom" }); // 用户自定义节：原位保留
      continue;
    }
    if (def.engineOwned) {
      outSections.push({ ...sec, action: "engine-kept" }); // 引擎独占：任何情况不碰 body
      continue;
    }
    const draftHas = draftBody.get(sec.heading) ?? "";
    const draftReal = !sectionIsPlaceholder(draftHas);
    if (sectionIsPlaceholder(sec.body)) {
      if (draftReal) {
        outSections.push({ heading: sec.heading, body: draftHas, action: "filled" });
        continue;
      }
      outSections.push({ ...sec, action: "kept" });
      continue;
    }
    // 已填节：force 才重建（draft 有实际内容时）
    if (opts.force && draftReal) {
      outSections.push({ heading: sec.heading, body: draftHas, action: "replaced" });
      continue;
    }
    outSections.push({ ...sec, action: "kept" });
  }
  // 模板缺失节追加尾部（保持模板顺序）
  for (const def of FACTS_SECTIONS) {
    if (seen.has(def.heading)) continue;
    const body = draftBody.get(def.heading) ?? def.placeholder;
    outSections.push({ heading: def.heading, body: def.engineOwned ? `\n${VERIFY_CAP_NOTE}` : body, action: "appended" });
  }

  const content = `${[cur.header.trimEnd() || FACTS_HEADER, ...outSections.map((s) => `${s.heading}\n${s.body.trimEnd()}`)].join("\n\n")}\n`;
  const changed = content !== existing;
  for (const s of outSections) if (s.action) actions.push({ heading: s.heading, action: s.action });
  return { content, changed, actions };
}

// ---------- 注入裁剪（纯函数；修 2000 字硬截断的尾部节丢失） ----------

/**
 * 按节预算裁剪：超预算时从 rank 最大的节开始整节丢弃（已验证命令 → 背景 → 技术栈 → 分层 → 约定），
 * 只剩 rank 0（禁区）仍超限时对其实施硬截断（禁区是禁令表，截断丢尾部可接受，丢整节不可接受）。
 * header 恒保留（注入行的「项目事实」标签依赖它，且只有一行）。
 */
export function trimFactsForInjection(content: string, budget: number): string {
  const parsed = parseFacts(content);
  const sections = parsed.sections.map((s) => {
    const def = FACTS_SECTIONS.find((d) => d.heading === s.heading);
    // 模板外节 = 用户手写自定义节：保护级别对齐分层约定（rank 2，高于自动识别的技术栈/背景）——
    // 自审修正：原先给 rank 4 会先于技术栈被整节丢弃，与「用户手写内容优先」的合并闸语义不一致
    return { ...s, rank: def?.rank ?? 2, engineOwned: def?.engineOwned ?? false };
  });
  const render = (secs: typeof sections) => [parsed.header.trimEnd(), ...secs.map((s) => `${s.heading}\n${s.body.trimEnd()}`)].filter((s) => s !== "").join("\n\n");
  let kept = [...sections];
  let out = render(kept);
  if (out.length <= budget) return out;
  // 从最大 rank 开始整节丢弃（rank 0 的禁区受保护——禁令表截断丢尾部可接受，丢整节不可接受；
  // 同 rank 引擎节优先于普通节丢——审计靠台账，注入预算让给人写的内容）
  const droppable = kept.filter((s) => s.rank > 0).sort((a, b) => b.rank - a.rank || (a.engineOwned ? -1 : 1));
  for (const victim of droppable) {
    if (out.length <= budget) break;
    kept = kept.filter((s) => s !== victim);
    out = render(kept);
  }
  if (out.length <= budget) return out;
  // 只剩受保护节（rank 0）仍超限：对其实施硬截断
  const last = kept.find((s) => s.rank === 0) ?? kept.sort((a, b) => b.rank - a.rank)[0];
  if (!last) return out;
  const room = Math.max(0, budget - (out.length - last.body.length) - last.heading.length - 2);
  kept = kept.map((s) => (s === last ? { ...s, body: `${s.body.slice(0, Math.max(0, room))}…（已按注入预算截断）` } : s));
  return render(kept);
}

// ---------- init 编排（IO 壳；幂等闸③草稿闸在此落盘） ----------

export type InitStatus = "up-to-date" | "drafted" | "applied";

export interface InitResult {
  status: InitStatus;
  /** 人读报告（逐节动作 + 下一步提示） */
  report: string[];
  /** 逐节动作明细（供测试与调用方消费） */
  actions: Array<{ heading: string; action: MergeAction }>;
  exitCode: 0 | 1;
}

const ACTION_LABEL: Record<MergeAction, string> = {
  filled: "填充（原为空/占位）",
  kept: "保留（已有内容，用户手写优先）",
  replaced: "重建（--force）",
  appended: "新增节",
  "engine-kept": "保留（引擎独占节）",
  "preserved-custom": "保留（自定义节）",
};

/** 扫描 → 合并 → 落盘。缺省只写草稿供人审；--yes 应用合并；--force 重建已填节（引擎节永不碰）。 */
export function initFacts(root: string, opts: { yes?: boolean; force?: boolean } = {}): InitResult {
  const genpiDir = join(root, ".genpi");
  const factsPath = join(genpiDir, "facts.md");
  const draftPath = join(genpiDir, "facts.draft.md");
  const scanPath = join(genpiDir, "facts.scan.json");

  const scan = scanProject(root);
  const fp = scanFingerprint(scan);
  const existing = existsSync(factsPath) ? readFileSync(factsPath, "utf8") : "";
  // 草稿优先级：磁盘上已有人审/手编的 draft 文件则用它（应用与合并都以它为准）——重扫渲染结果永不覆盖人工编辑
  const draftFromFile = existsSync(draftPath) ? readFileSync(draftPath, "utf8") : undefined;
  const scannedDraft = renderDraft(scan);

  // 幂等闸：扫描指纹与 facts 哈希都未变 → 跳过（连草稿都不重写）
  let prev: { scan?: string; facts?: string } = {};
  try {
    if (existsSync(scanPath)) prev = JSON.parse(readFileSync(scanPath, "utf8")) as { scan?: string; facts?: string };
  } catch {
    /* scan.json 损坏按无记录处理 */
  }
  const report: string[] = [];
  if (!opts.force && prev.scan === fp && prev.facts === sha12(existing) && existsSync(factsPath)) {
    return { status: "up-to-date", report: ["✅ 项目事实卡已是最新（扫描输入与上次一致，无待填充节）"], actions: [], exitCode: 0 };
  }
  // 过期草稿提醒（自审补充）：草稿生成时的扫描指纹已记录在 scan.json（草稿创建时写入），
  // 若当前扫描指纹已变，草稿内容可能过期——仍沿用人工编辑版（草稿闸语义不变），但必须让用户知道有更新可用
  if (draftFromFile !== undefined && prev.scan !== undefined && prev.scan !== fp) {
    report.push("⚠ 仓库扫描与草稿生成时不一致（依赖/命令可能已变）——草稿照旧沿用，如需按最新扫描重新生成：删除 facts.draft.md 后重跑");
  }

  const draft = draftFromFile ?? scannedDraft;
  const merged = mergeDraft(existing, draft, { force: opts.force });

  if (opts.yes) {
    mkdirSync(genpiDir, { recursive: true });
    if (merged.changed) writeFileSync(factsPath, merged.content);
    writeFileSync(scanPath, `${JSON.stringify({ scan: fp, facts: sha12(merged.content), ts: new Date().toISOString() }, null, 2)}\n`);
    if (existsSync(draftPath)) rmSync(draftPath); // 已应用：草稿消费掉（防残留 draft 误导下次人审）
    report.push(merged.changed ? "✅ 已应用合并到 .genpi/facts.md" : "✅ 无变更（所有节已是最新，无待填充节）");
    report.push(...merged.actions.map((a) => `  ${a.heading.replace("## ", "")}：${ACTION_LABEL[a.action]}`));
    return { status: "applied", report, actions: merged.actions, exitCode: 0 };
  }

  // 草稿闸：写 facts.draft.md 供人审。已存在的 draft（人工编辑版）永不覆盖——重扫结果只在无草稿时落盘。
  // 创建草稿时同时记录扫描指纹（scan.json）——过期检测的基准（自审修正：原先只在 apply 时写，draft-only 态无基准可比）
  if (draftFromFile === undefined) {
    mkdirSync(genpiDir, { recursive: true });
    writeFileSync(draftPath, scannedDraft);
    writeFileSync(scanPath, `${JSON.stringify({ scan: fp, facts: sha12(existing), ts: new Date().toISOString() }, null, 2)}\n`);
    report.push("📝 草稿已写入 .genpi/facts.draft.md（引擎可填节已按仓库扫描填充）");
  } else {
    report.push("📝 草稿已存在（.genpi/facts.draft.md）——沿用人工编辑版本，不覆盖（重新生成请删除该文件后重跑）");
  }
  report.push(...merged.actions.map((a) => `  ${a.heading.replace("## ", "")}：${ACTION_LABEL[a.action]}`));
  report.push("下一步：人工审查 .genpi/facts.draft.md（补约定/禁区）→ `genpi init --yes` 应用；或 --force 重建已填节");
  return { status: "drafted", report, actions: merged.actions, exitCode: 1 };
}
