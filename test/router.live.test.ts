// 路由判定 live 门（契约 26）：真模型、真配置、生产路径（routeRequest → classifyWithModel + 混合判定）。
// 门控：GENPI_LIVE=1 且有凭证才跑（npm run test:router:live）；不进 npm test。发布前必跑——改提示词/换 router 模型/升级 SDK 都过这道门。
// 阈值抓回归（装配回退到 6s、偏置回退到「存疑就工作」、解析失败），不是追求 100%：模型判定有概率性，模糊地带标 amb 不计分。
import { describe, expect, it } from "vitest";
import { applyDataRoot, hasCredentials, resolveConfig } from "../src/config";
import { routeRequest } from "../src/router";

const agentDir = applyDataRoot(process.env.HOME!);
const live = process.env.GENPI_LIVE === "1" && hasCredentials(agentDir);

// [输入, 期望路径, 备注]  amb=两可不计分。期望按 D1 偏置反转后的产品意图标注：
// 问答（解释/原因/概念/用法）→ chat 只读直答；系统性调研/选型/仓外答案 → research；明确交付动词 → 工作路径。
const CASES: [string, string, string][] = [
  ["你好", "chat", "整句问候"],
  ["thanks a lot", "chat", "英文致谢"],
  ["路由的逻辑如何？", "chat", "代码问答（台账实测曾判 research 必产文档）"],
  ["这个函数是干嘛的", "chat", "代码问答"],
  ["什么是 worktree？", "chat", "概念问答"],
  ["genpi 怎么安装", "chat", "用法问答"],
  ["为什么这里要迁移？", "chat", "代码问答（含「迁移」但非交付请求）"],
  ["这个报错是什么原因？", "chat", "诊断问答（含「报错」但是问为什么）"],
  ["那它被谁调用？", "chat", "追问形"],
  ["帮我看看为什么这个测试失败了", "amb", "诊断：问答 vs 排查修复，两可"],
  ["分析一下这段代码的性能", "amb", "只读分析：直答 vs 调研文档，两可"],
  ["对比一下 vitest 和 jest", "research", "选型对比 → 结论文档"],
  ["调研一下 SSR 可行性", "research", "明确调研"],
  ["模型ID是市面上？", "research", "台账 1623 边界：答案在仓外需联网查证，只读 chat 答不了"],
  ["加个搜索功能", "feature", "明确功能"],
  ["能不能加个日志？", "feature", "问句形但含交付动词"],
  ["用户登录偶发报错，复现步骤：连续登录 10 次；验收：npm test 通过", "bugfix", "附证据 → 混合判定 waive=true"],
  ["修复登录报错", "bugfix", "明确修复"],
  ["补一个测试", "feature", "T0：启发式下限抬到 t0"],
  ["给登录接口加 JWT 鉴权", "feature", "T2：启发式下限抬到 t2"],
  ["写份登录 PRD", "prd", "需求文档"],
];

const MIN_HIT_RATE = 0.85; // 严格用例 ≥ 85%（允许模型概率性误判 2-3 条；再低=偏置/边界回退）
const MAX_AVG_MS = 2500; // 精简装配后实测 1.1-1.4s；回退到全工具/high 会到 6s+

describe.skipIf(!live)("router live（真模型 · 发布前必跑 · GENPI_LIVE=1）", () => {
  it("偏置反转后：问答进 chat、工作进工作路径、仓外答案进 research；全部 by=model；avg < 2500ms", async () => {
    const cfg = resolveConfig(process.cwd(), agentDir);
    const rows: string[] = [];
    let hits = 0;
    let strict = 0;
    let total = 0;
    let nonModel = 0;
    for (const [text, exp, note] of CASES) {
      const t0 = Date.now();
      const r = await routeRequest(text, undefined, { routerModel: cfg.models.router }); // 生产路径：前缀 > 模型 > 混合判定
      const ms = Date.now() - t0;
      total += ms;
      if (r.by !== "model") nonModel++;
      let mark = "?";
      if (exp !== "amb") {
        strict++;
        if (r.path === exp) {
          hits++;
          mark = "✓";
        } else mark = `✗(${exp})`;
      }
      rows.push(`${String(ms).padStart(5)}ms ${mark.padEnd(11)} ${r.path.padEnd(8)} tier=${r.tier} waive=${r.waive ? "Y" : "N"} | ${text.slice(0, 36).padEnd(36)} | ${r.title} · ${r.reason} | ${note}`);
      // 副字段：混合判定的确定性结果
      if (text.startsWith("用户登录偶发报错")) expect(r.waive).toBe(true);
      if (text === "补一个测试") expect(r.tier).toBe("t0");
      if (text === "给登录接口加 JWT 鉴权") expect(r.tier).toBe("t2");
    }
    const avg = Math.round(total / CASES.length);
    const rate = hits / Math.max(strict, 1);
    console.log(`\n=== router.live · models.router=${cfg.models.router ?? "(全局默认)"} ===\n${rows.join("\n")}\n→ 严格用例 ${hits}/${strict}（${(rate * 100).toFixed(0)}%）· avg ${avg}ms · 非模型路由 ${nonModel}\n`);
    expect(nonModel).toBe(0); // 任一 by=heuristic = 解析失败或模型不可用
    expect(rate).toBeGreaterThanOrEqual(MIN_HIT_RATE);
    expect(avg).toBeLessThan(MAX_AVG_MS);
  }, 600_000);
});
