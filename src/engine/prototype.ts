// 原型死链校验（纯函数 + 测试面）：prototype/ 页面集的 href/src 相对链接 → 本地文件存在性。
// "死链接等于页面不存在"从资源纪律升级为机器校验（与 PLAN checkbox / 节白名单同谱系）。
// 无浏览器依赖：纯文本解析 + fs 存在性——渲染层自检（截图/console）归 playwright-cli 路线（资源面）。
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";

/** 提取 HTML 里的 href/src 取值（正则，不做 DOM 解析——原型页是单文件静态页，足够且零依赖）。 */
export function extractHtmlRefs(html: string): string[] {
  const refs: string[] = [];
  for (const m of html.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) {
    const v = m[1]?.trim();
    if (v) refs.push(v);
  }
  return refs;
}

/** 引用是否需要本地存在性校验（跳过外链/锚点/协议）：http(s)、//、#、mailto:、data:、tel: 不校验。 */
export function refNeedsLocalCheck(ref: string): boolean {
  if (/^(https?:)?\/\//i.test(ref) || /^(#|mailto:|tel:|data:)/i.test(ref)) return false;
  return true;
}

/** 单页死链检测（纯函数核心，文件存在性由调用方注入）：返回该页的缺陷列表（空 = 通过）。
 *  以页面所在目录为解析根：`../a.html` 上溯；`/a.html` 绝对路径在 file:// 下必断——单列缺陷（要求相对路径）。 */
export function pageLinkDefects(
  pagePath: string,
  html: string,
  exists: (path: string) => boolean = (p) => existsSync(resolve(p)),
): string[] {
  const defects: string[] = [];
  const baseDir = dirname(pagePath);
  for (const ref of extractHtmlRefs(html)) {
    if (!refNeedsLocalCheck(ref)) continue;
    const [pathPart] = ref.split(/[?#]/);
    if (!pathPart) continue; // 纯锚点（#section 已被 refNeedsLocalCheck 过滤，此处防御）
    if (pathPart.startsWith("/")) {
      defects.push(`${pagePath}: 引用 "${ref}" 是绝对路径——file:// 打开必断，改用相对路径`);
      continue;
    }
    const target = normalize(join(baseDir, pathPart));
    if (!exists(target)) defects.push(`${pagePath}: 死链 "${ref}"（解析为 ${target} 不存在）`);
  }
  return defects;
}

/** 原型目录整体死链检测：入口页必须存在非空；目录内全部 .html 页逐页检测。 */
export function prototypeLinkDefect(protoDir: string): string | null {
  const entry = join(protoDir, "index.html");
  if (!existsSync(entry)) return "prototype/index.html 缺失（原型入口页必须存在）";
  if (readFileSync(entry, "utf8").trim().length === 0) return "prototype/index.html 为空（原型入口页必须非空）";
  const defects: string[] = [];
  let pages = 0;
  try {
    for (const f of readdirSync(protoDir)) {
      if (!f.endsWith(".html")) continue;
      pages += 1;
      defects.push(...pageLinkDefects(join(protoDir, f), readFileSync(join(protoDir, f), "utf8")));
    }
  } catch {
    return "prototype/ 目录读取失败（权限或路径异常）";
  }
  if (pages <= 1) return "原型只有入口页（design-system.md 页面结构节列出的页面须逐页产出，相对链接互跳）";
  return defects.length > 0 ? defects.slice(0, 6).join("；") : null;
}

// ---------- 截图存放：.temp/genpi/<runId>/（幂等 gitignore，可整体删除） ----------

/** 截图目录（runId 维度）：<项目根>/.temp/genpi/<runId>/——截图是一次性渲染证据（价值窗口只在 GATE 人审），
 *  不进台账永久区（.genpi/runs），不散落（单一根目录），可随时 rm -rf 整体删除。 */
export function screenshotsDir(projectRoot: string, runId: string): string {
  return join(projectRoot, ".temp", "genpi", runId);
}

/** 确保 <项目根>/.gitignore 含 .temp/（幂等追加；不存在则创建）——写入失败不阻塞（最坏情况：截图未被忽略，用户手动加）。 */
export function ensureTempGitignored(
  projectRoot: string,
  io: { read?: (path: string) => string; write?: (path: string, content: string) => void } = {},
): boolean {
  const gi = join(projectRoot, ".gitignore");
  const marker = ".temp/";
  const note = "# genpi 原型截图（临时渲染证据，可随时整体删除）";
  const rd = io.read ?? ((p: string) => readFileSync(p, "utf8"));
  const wr = io.write ?? ((p: string, c: string) => appendFileSync(p, c));
  try {
    // 存在性以 read 判定（可注入）：不存在/不可读 = 创建分支
    let content: string | null = null;
    try {
      content = rd(gi);
    } catch {
      content = null;
    }
    if (content !== null) {
      if (content.split("\n").some((l) => l.trim() === marker || l.trim() === ".temp")) return false; // 已忽略：幂等跳过
      const sep = content.endsWith("\n") || content === "" ? "" : "\n";
      wr(gi, `${content}${sep}\n${note}\n${marker}\n`);
      return true;
    }
    wr(gi, `${note}\n${marker}\n`);
    return true;
  } catch {
    return false;
  }
}
