// 业务闭环审计（v0.4 §2.8）：一等命令 genpi audit——只读走查核心业务代码，找「逻辑不闭环」缺陷。
// 与 guard 互补：guard 管已知不变量（变更后强制），audit 管未知缺陷（人工发起的系统性体检）。
// v0.4 实现：组装审计提示 → 无头只读 pi 会话执行 → 流式输出 → 结论落 .genpi/audits/<ts>-audit.md。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { applyDataRoot } from "../config";
import { createGenpiCoreExtension } from "../core/extension";
import { parseInvariants } from "../core/guard";

export interface AuditSession {
  prompt(text: string): Promise<void>;
  subscribe(cb: (ev: unknown) => void): () => void;
  dispose(): void;
}
export type AuditSessionFactory = (o: { cwd: string; agentDir: string }) => Promise<AuditSession>;

/** 审计提示组装：事实卡 + 风险面 + 已有不变量（勿重复报告）+ 输出契约。纯函数可测。 */
export function buildAuditPrompt(o: { projectRoot: string; scope?: string }): string {
  const genpiDir = join(o.projectRoot, ".genpi");
  const read = (f: string, max = 6000): string => {
    const p = join(genpiDir, f);
    try {
      return existsSync(p) ? readFileSync(p, "utf8").slice(0, max) : "";
    } catch {
      return "";
    }
  };
  const facts = read("facts.md");
  const risk = read("risk.md");
  const inv = read("invariants.md");
  const memoryDir = join(genpiDir, "threads");
  return [
    "# 业务闭环审计（genpi audit 发起）",
    "角色：资深业务闭环审计员。逐文件走查项目核心业务代码，找出「逻辑不闭环」缺陷——状态不一致、快照失真、双向联动缺失、数值溢出、非法输入可穿透、测试把错误行为断言成预期。",
    o.scope ? `范围：${o.scope}（glob）——只审计命中文件及其直接协作者。` : "范围：全部业务源码（风险面文件优先）。",
    facts ? `# 项目事实卡\n${facts}` : "",
    risk ? `# 风险面（优先审计）\n${risk}` : "",
    inv ? `# 已有不变量（已覆盖的行为勿重复报告）\n${inv}` : "",
    "# 输出要求",
    "- 每个缺陷：编号（D01…）｜严重度（红/黄/蓝）｜可复现路径（命令或最小用例）｜精确 文件:行号｜修复建议",
    "- 红级缺陷须用临时用例复现（写到 .genpi/audits/ 下；不改业务代码）",
    "- 结尾：修复清单（按风险排序）+ 待拍板项",
    "- **红级缺陷的回归防线**：把每条可命令复现的红级缺陷，以 invariants.md 条目格式（- id: INV-audit-<编号> / desc: / cmd: <复现即失败的命令>）写入 .genpi/audits/latest-suggest.md——用户 genpi audit --apply 后由 guard 永久防回归",
    "- 全文写入 .genpi/audits/latest-audit.md；除 .genpi/audits/ 外不修改任何文件",
    memoryDir ? `# 需求线（结论上下文）\n${memoryDir}（读 current.md 了解已拍板决策）` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export interface AuditOptions {
  projectRoot: string;
  scope?: string;
  /** 只打印审计提示（离线/测试；不调模型） */
  promptOnly?: boolean;
  home?: string;
  /** 会话工厂注入（测试）；缺省无头 pi 会话（核心扩展在场：guard/记忆随行） */
  createSession?: AuditSessionFactory;
  /** 输出注入（测试）；缺省 stdout */
  out?: (s: string) => void;
}

export async function runAudit(o: AuditOptions): Promise<number> {
  const prompt = buildAuditPrompt({ projectRoot: o.projectRoot, scope: o.scope });
  const genpiDir = join(o.projectRoot, ".genpi");
  const write = o.out ?? ((s: string) => process.stdout.write(s));
  if (o.promptOnly) {
    write(prompt + "\n");
    return 0;
  }
  mkdirSync(join(genpiDir, "audits"), { recursive: true });
  const agentDir = applyDataRoot(o.home ?? homedir());
  const factory: AuditSessionFactory =
    o.createSession ??
    (async ({ cwd, agentDir: ad }) => {
      const pi = await import("@earendil-works/pi-coding-agent");
      const services = await pi.createAgentSessionServices({
        cwd,
        agentDir: ad,
        resourceLoaderOptions: { extensionFactories: [createGenpiCoreExtension({ projectRoot: o.projectRoot })] },
      });
      const { session } = await pi.createAgentSessionFromServices({ services, sessionManager: pi.SessionManager.inMemory() });
      return {
        prompt: (t: string) => session.prompt(t),
        subscribe: (cb: (ev: unknown) => void) => session.subscribe(cb as never),
        dispose: () => session.dispose(),
      };
    });
  write("🔎 业务闭环审计启动（只读会话；结论将落 .genpi/audits/）…\n");
  const session = await factory({ cwd: o.projectRoot, agentDir });
  let buf = "";
  const un = session.subscribe((ev: unknown) => {
    const e = ev as { type?: string; assistantMessageEvent?: { type?: string; delta?: string } };
    if (e?.type === "message_update" && e.assistantMessageEvent?.type === "text_delta" && e.assistantMessageEvent.delta) {
      buf += e.assistantMessageEvent.delta;
      write(e.assistantMessageEvent.delta);
    }
  });
  try {
    await session.prompt(prompt);
  } finally {
    un();
    session.dispose();
  }
  const saved = join(genpiDir, "audits", `${new Date().toISOString().slice(0, 19).replace(/[:T-]/g, "")}-audit.md`);
  writeFileSync(saved, buf || "(无输出)");
  write(`\n📝 审计结论已存：${saved}\n`);
  const suggest = join(genpiDir, "audits", "latest-suggest.md");
  if (existsSync(suggest)) {
    const n = parseInvariants(readFileSync(suggest, "utf8")).length;
    if (n > 0) write(`🧩 检出 ${n} 条不变量建议——跑 genpi audit --apply 应用（应用后 guard 永久防回归）\n`);
  }
  return 0;
}

// ---------- audit → invariants 闭环（§B1）：审计建议合并进正式不变量卡（按 id 去重，人工条目永远优先） ----------

export interface MergeResult {
  added: string[];
  skipped: string[];
}

export function mergeAuditSuggestions(genpiDir: string): MergeResult {
  const suggestPath = join(genpiDir, "audits", "latest-suggest.md");
  const invPath = join(genpiDir, "invariants.md");
  if (!existsSync(suggestPath)) return { added: [], skipped: [] };
  const suggestions = parseInvariants(readFileSync(suggestPath, "utf8"));
  if (suggestions.length === 0) return { added: [], skipped: [] };
  const existingText = existsSync(invPath) ? readFileSync(invPath, "utf8") : "";
  const existing = parseInvariants(existingText).map((i) => i.id);
  const added: string[] = [];
  const skipped: string[] = [];
  const blocks: string[] = [];
  for (const s of suggestions) {
    if (existing.includes(s.id)) {
      skipped.push(s.id);
      continue;
    }
    blocks.push([`- id: ${s.id}`, `  desc: ${s.desc || "（audit 建议）"}`, `  cmd: ${s.cmd}`, ""].join("\n"));
    added.push(s.id);
  }
  if (blocks.length > 0) {
    const base = existingText.endsWith("\n") || existingText === "" ? existingText : `${existingText}\n`;
    writeFileSync(invPath, `${base}# ---- audit 建议合并（${new Date().toISOString().slice(0, 10)}）----\n${blocks.join("\n")}`);
  }
  return { added, skipped };
}
