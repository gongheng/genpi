// 原型死链校验（纯函数 + 测试面）：prototype/ 页面集的 href/src 相对链接 → 本地文件存在性。
// "死链接等于页面不存在"从资源纪律升级为机器校验（与 PLAN checkbox / 节白名单同谱系）。
// 无浏览器依赖：纯文本解析 + fs 存在性——渲染层自检（截图/console）归 playwright-cli 路线（资源面）。
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
