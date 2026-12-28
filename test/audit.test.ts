// audit（v0.4 §2.8 测试面）：提示组装 / prompt-only 离线路径 / 会话执行与结论落盘。
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAuditPrompt, runAudit } from "../src/commands/audit";
import { initCards } from "../src/engine/cards";

const dirs: string[] = [];
function mkd(): string {
  const d = mkdtempSync(join(tmpdir(), "genpi-audit-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("genpi audit（业务闭环审计）", () => {
  it("提示组装：含角色/范围/风险面/不变量/输出契约；scope 生效", () => {
    const root = mkd();
    initCards(root, { yes: true });
    const base = buildAuditPrompt({ projectRoot: root });
    expect(base).toContain("业务闭环审计");
    expect(base).toContain("风险面");
    expect(base).toContain("不修改任何文件");
    expect(buildAuditPrompt({ projectRoot: root, scope: "src/money/**" })).toContain("src/money/**");
  });

  it("prompt-only：离线输出提示、零会话调用、exit 0", async () => {
    const root = mkd();
    let out = "";
    let called = 0;
    const code = await runAudit({
      projectRoot: root,
      promptOnly: true,
      out: (s) => (out += s),
      createSession: async () => {
        called += 1;
        return { prompt: async () => {}, subscribe: () => () => {}, dispose: () => {} };
      },
    });
    expect(code).toBe(0);
    expect(called).toBe(0);
    expect(out).toContain("业务闭环审计");
  });

  it("会话执行：流式文本汇聚落盘 .genpi/audits/<ts>-audit.md", async () => {
    const root = mkd();
    let out = "";
    const code = await runAudit({
      projectRoot: root,
      out: (s) => (out += s),
      createSession: async () => ({
        prompt: async () => {},
        subscribe: (cb) => {
          cb({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "D01 红级：金额溢出未拦截" } });
          return () => {};
        },
        dispose: () => {},
      }),
    });
    expect(code).toBe(0);
    expect(out).toContain("D01 红级");
    const dir = join(root, ".genpi", "audits");
    const files = readdirSync(dir);
    expect(files.some((f) => f.endsWith("-audit.md"))).toBe(true);
    const saved = files.find((f) => f.endsWith("-audit.md"))!;
    expect(readFileSync(join(dir, saved), "utf8")).toContain("金额溢出未拦截");
  });
});
