// tasks.md 勾选解析（IMPLEMENT 逐任务循环用，设计 §2.2）
export interface ParsedTask {
  /** 原始行（用于回写定位） */
  line: string;
  /** 任务描述（去掉列表标记与勾选框） */
  text: string;
}

const UNCHECKED = /^(\s*[-*]\s+)\[ \]\s*(.+)$/;
const CHECKBOX_ANY = /^\s*[-*]\s+\[[ xX]\]/;
/** tasks.md 格式契约（PLAN 状态指令 / plan.md / 引擎校验三处共用同一措辞，避免契约漂移） */
export const TASKS_FORMAT_DEFECT = "tasks.md 无 `- [ ]` 任务行（每个任务一行「- [ ] 描述（含验收命令）」）";

/** 是否存在 checkbox 任务行（已勾或未勾）——区分「全部勾完」与「零可解析任务（格式不契约，如「## 任务 N」标题式）」。 */
export function hasCheckboxTasks(tasksMd: string): boolean {
  return tasksMd.split("\n").some((line) => CHECKBOX_ANY.test(line));
}

/** 提取未勾选任务（保持文件顺序）。 */
export function parseUnchecked(tasksMd: string): ParsedTask[] {
  return tasksMd
    .split("\n")
    .flatMap((line) => {
      const m = UNCHECKED.exec(line);
      return m ? [{ line, text: m[2].trim() }] : [];
    });
}

/** 把首个匹配的未勾选行勾上（按原始行精确定位）。 */
export function tick(tasksMd: string, taskLine: string): string {
  const idx = tasksMd.split("\n").indexOf(taskLine);
  if (idx < 0) return tasksMd;
  const lines = tasksMd.split("\n");
  lines[idx] = lines[idx].replace(/\[ \]/, "[x]");
  return lines.join("\n");
}

/**
 * 提取固定验收命令（T38/A1②）：扫全（含已勾选任务——验证是全量回归）「验收/验收命令」行的命令。
 * 优先反引号包裹段（可多段）；无反引号则取冒号后到（/。/，/期望前的整段。去重保序。
 */
export function extractAcceptanceCommands(tasksMd: string): string[] {
  const out: string[] = [];
  for (const raw of tasksMd.split("\n")) {
    if (!/验收(?:命令)?[:：]/.test(raw)) continue;
    const ticks = [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    const cmds = ticks.length
      ? ticks
      : [raw.replace(/^[^:：]*[:：]/, "").replace(/（[^）]*）/g, "").replace(/[,，。;；].*$/, "").replace(/\s*[）)】\]"]+\s*$/, "").trim()].filter(Boolean);
    for (const c of cmds) if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

// ---------- 契约 42/43：任务↔需求追溯 + 逐任务即时验收 ----------

/** 需求编号提取（契约 42）：requirements.md 中的 MUST-x / SHOULD-x 编号（大小写归一，去重保序）。 */
export function extractRequirementIds(reqMd: string): string[] {
  const ids = [...reqMd.matchAll(/\b(MUST|SHOULD)-(\d+)\b/gi)].map((m) => `${m[1].toUpperCase()}-${m[2]}`);
  return [...new Set(ids)];
}

/** 任务↔需求追溯（契约 42，纯函数测试面）：双向对齐。
 *  ① requirements 的每条 MUST 都被 ≥1 个任务引用（SHOULD 缺覆盖不阻断——可延后项）；
 *  ② 任务引用的需求编号必须真实存在（防任务自编编号脱轨）。
 *  无 MUST 基线（豁免路径/纯 SHOULD）→ null 不判。 */
export function traceDefect(reqMd: string, tasksMd: string): string | null {
  const ids = extractRequirementIds(reqMd);
  const musts = ids.filter((i) => i.startsWith("MUST-"));
  if (musts.length === 0) return null;
  const taskRefs = [...new Set([...tasksMd.matchAll(/\b(MUST|SHOULD)-\d+\b/gi)].map((m) => m[0].toUpperCase()))];
  const uncovered = musts.filter((m) => !taskRefs.includes(m));
  const unknown = taskRefs.filter((t) => !ids.includes(t));
  const parts: string[] = [];
  if (uncovered.length > 0) parts.push(`需求未被任何任务覆盖：${uncovered.join("、")}`);
  if (unknown.length > 0) parts.push(`任务引用了不存在的需求编号：${unknown.join("、")}`);
  if (parts.length === 0) return null;
  return `任务与需求断链（双向对齐：任务行末标注 (MUST-x)）：${parts.join("；")}`;
}

/** 逐任务验收命令（契约 43）：某任务块（任务行 + 其后延续行直到下一任务/标题）的「验收：`cmd`」命令。
 *  任务行内联的验收命令同样计入。保序去重。 */
export function taskAcceptanceCommands(tasksMd: string, taskLine: string): string[] {
  const lines = tasksMd.split("\n");
  const norm = (l: string): string => l.replace(/\[[ xX]\]/, "[·]"); // 勾选态无关定位（引擎在 tick 后调用，行已是 [x]）
  const idx = lines.findIndex((l) => norm(l) === norm(taskLine));
  if (idx < 0) return [];
  const out: string[] = [];
  const pull = (raw: string): void => {
    if (!/验收(?:命令)?[:：]/.test(raw)) return;
    const ticks = [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    const cmds = ticks.length
      ? ticks
      : [raw.replace(/^[^:：]*[:：]/, "").replace(/（[^）]*）/g, "").replace(/[,，。;；].*$/, "").replace(/\s*[）)】\]"]+\s*$/, "").trim()].filter(Boolean);
    for (const c of cmds) if (c && !out.includes(c)) out.push(c);
  };
  pull(lines[idx]); // 任务行内联验收
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (CHECKBOX_ANY.test(l)) break; // 下一任务块
    if (/^#{1,6}\s/.test(l)) break; // 标题 = 离开任务区
    pull(l);
  }
  return out;
}
