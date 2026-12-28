// 三卡（v0.4 §2.8）：facts.md（既有）+ risk.md + invariants.md——init 扫描生成草稿，人审后 --yes 应用。
// 风险面默认覆盖检出代码目录（宁宽勿漏：钩子对未命中零开销，宽一点的代价只是多跑一次 diff 匹配）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Dirent } from "node:fs";

export interface CardsResult {
  report: string[];
  exitCode: number;
}

const CODE_DIR_NAMES = new Set(["src", "app", "lib", "packages", "main", "core", "server", "client"]);

function detectCodeGlobs(root: string): string[] {
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const globs: string[] = [];
  for (const d of entries) {
    if (!d.isDirectory() || d.name.startsWith(".") || d.name === "node_modules") continue;
    if (CODE_DIR_NAMES.has(d.name)) globs.push(`${d.name}/**`);
  }
  if (globs.length === 0) globs.push("src/**");
  return globs;
}

function detectInvariantCmds(root: string): string[] {
  const cmds: string[] = [];
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSyncSafe(pkgPath)) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test) cmds.push("npm test");
    } catch {
      /* package.json 损坏则跳过该探测 */
    }
  }
  if (existsSync(join(root, "gradlew"))) cmds.push("./gradlew test");
  return cmds;
}

function readFileSyncSafe(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function applyCard(
  targetPath: string,
  draftPath: string,
  content: string,
  opts: { yes?: boolean; force?: boolean },
  report: string[],
  name: string,
): void {
  if (existsSync(targetPath) && !opts.force) {
    report.push(`✔ ${name} 已存在（保持人工版本；--force 重新生成）`);
    return;
  }
  if (opts.yes || opts.force) {
    writeFileSync(targetPath, content);
    report.push(`✔ ${name} 已生成并应用（${content.split("\n").length} 行；人工可随时编辑）`);
  } else {
    writeFileSync(draftPath, content);
    report.push(`📝 ${name} 草稿已生成（${draftPath}）——人工审查后跑 genpi init --yes 应用`);
  }
}

export function initCards(projectRoot: string, opts: { yes?: boolean; force?: boolean } = {}): CardsResult {
  const report: string[] = [];
  const dir = join(projectRoot, ".genpi");
  mkdirSync(dir, { recursive: true });
  // risk.md：风险面 glob
  const globs = detectCodeGlobs(projectRoot);
  const riskContent =
    [
      "# 风险面（genpi guard：触及以下文件的变更会强制跑 invariants.md，未过不能收尾）",
      "# glob 语法：** 跨目录、* 段内、? 单字符；每行一条；人工可自由增删（核心域收窄到钱/账单/schema 更省时）",
      "# 注：引擎自写路径（.genpi/**）恒不触发——宽风险面也不会自咬",
      ...globs.map((g) => `- "${g}"`),
      "",
    ].join("\n") + "\n";
  applyCard(join(dir, "risk.md"), join(dir, "risk.draft.md"), riskContent, opts, report, "risk.md");
  // invariants.md：不变量命令
  const cmds = detectInvariantCmds(projectRoot);
  const invContent =
    [
      "# 不变量（genpi guard 逐条执行；改风险面文件后必须全绿才能收尾；连续 3 轮未过硬停）",
      "# 格式：- id: … / desc: … / cmd: …（cmd 在项目根执行）；建议按核心不变量补充专项测试",
      ...(cmds.length === 0 ? ["# （未检测到测试命令——请人工补充至少一条，如：npm test）"] : []),
      ...cmds.map((c, i) => [`- id: INV-default-${i + 1}`, `  desc: 项目默认测试（init 自动检出）`, `  cmd: ${c}`, ""].join("\n")),
    ].join("\n") + "\n";
  applyCard(join(dir, "invariants.md"), join(dir, "invariants.draft.md"), invContent, opts, report, "invariants.md");
  // .gitignore 收纳 .genpi/（冒烟 20261228 教训：模型按指令 `git add -A` 会把工作目录提交进仓库）
  const gitignorePath = join(projectRoot, ".gitignore");
  const gitignoreLine = ".genpi/";
  let current = "";
  try {
    current = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  } catch {
    /* 读失败按空 */
  }
  if (!current.split("\n").some((l) => l.trim() === gitignoreLine)) {
    try {
      appendFileSync(gitignorePath, `${current && !current.endsWith("\n") ? "\n" : ""}${current ? "" : "# genpi 工作目录\n"}${gitignoreLine}\n`);
      report.push(`✔ 已把 ${gitignoreLine} 加入 .gitignore（genpi 工作目录不入库）`);
    } catch {
      report.push(`⚠ .gitignore 追加失败——建议手动加入 ${gitignoreLine}`);
    }
  }
  return { report, exitCode: 0 };
}
