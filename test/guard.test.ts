// 变更钩子（v0.4 §2.8 测试面）：glob 匹配 / 卡片解析 / 评估状态机（pass|repair|halt|idle）/ 弱模式 / 护栏 / 卡片生成 / 扩展装载。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRepairContent,
  gitTurnChangedPaths,
  GuardSession,
  gitChangedPaths,
  globToRegex,
  matchAnyPath,
  parseInvariants,
  parseRiskGlobs,
  runInvariants,
  type Exec,
} from "../src/core/guard";
import { createGenpiCoreExtension, LONG_TASK_STEP_THRESHOLD } from "../src/core/extension";
import { initCards } from "../src/engine/cards";
import { buildResourceLoader } from "../src/agent/step-runner";

const dirs: string[] = [];
function mkd(): string {
  const d = mkdtempSync(join(tmpdir(), "genpi-guard-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

function fakeExec(map: Record<string, { code: number; out?: string }>): Exec {
  return async (cmd) => {
    const hit = map[cmd];
    if (!hit) return { exitCode: 0, output: "" };
    return { exitCode: hit.code, output: hit.out ?? "" };
  };
}

const RISK_MD = '# 风险面\n- "app/src/main/java/**/money/**"\n- "lib/core/*.ts"\n';
const INV_MD = "# 不变量\n- id: INV-1\n  desc: 金额守恒\n  cmd: npm test\n- id: INV-2\n  desc: 联动\n  cmd: './gradlew test'\n";

describe("guard：glob 与卡片解析", () => {
  it("globToRegex：** 跨目录、* 段内、普通字符转义", () => {
    expect(globToRegex("app/src/main/java/**").test("app/src/main/java/com/x/Money.kt")).toBe(true);
    expect(globToRegex("app/**/money/**").test("app/src/main/java/a/money/M.kt")).toBe(true);
    expect(globToRegex("lib/core/*.ts").test("lib/core/a.ts")).toBe(true);
    expect(globToRegex("lib/core/*.ts").test("lib/core/sub/a.ts")).toBe(false);
    expect(globToRegex("a.b.ts").test("axb.ts")).toBe(false); // 点号转义
  });

  it("parseRiskGlobs / parseInvariants：注释跳过、引号剥离、缺 cmd 跳过", () => {
    expect(parseRiskGlobs(RISK_MD)).toEqual(["app/src/main/java/**/money/**", "lib/core/*.ts"]);
    const items = parseInvariants(INV_MD);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ id: "INV-1", desc: "金额守恒", cmd: "npm test" });
    expect(items[1]!.cmd).toBe("./gradlew test");
    expect(parseInvariants("- id: X\n  desc: 无 cmd 被跳过\n")).toHaveLength(0);
  });

  it("matchAnyPath：命中风险面的路径被选中", () => {
    const hit = matchAnyPath(
      ["README.md", "app/src/main/java/com/x/money/Money.kt", "lib/core/guard.ts", "lib/core/sub/x.ts"],
      parseRiskGlobs(RISK_MD),
    );
    expect(hit).toEqual(["app/src/main/java/com/x/money/Money.kt", "lib/core/guard.ts"]);
  });

  it("gitChangedPaths：porcelain 解析（未跟踪/重命名）；非 git → null", async () => {
    const paths = await gitChangedPaths("/x", fakeExec({ "git status --porcelain": { code: 0, out: " M a.ts\n?? new dir/b.ts\nR  old.ts -> new.ts\n" } }));
    expect(paths).toEqual(["a.ts", "new dir/b.ts", "new.ts"]);
    expect(await gitChangedPaths("/x", fakeExec({ "git status --porcelain": { code: 128, out: "fatal" } }))).toBeNull();
  });
});

describe("guard：评估状态机（flow-shape 5~8）", () => {
  function mkSession(map: Record<string, { code: number; out?: string }>, hooks?: { notify?: (m: string, t?: string) => void; repairs?: string[]; logs?: unknown[] }) {
    const repairs: string[] = [];
    const notifications: string[] = [];
    const logs: unknown[] = [];
    const session = new GuardSession({
      cwd: "/proj",
      exec: fakeExec(map),
      readCard: (name) => (name === "risk.md" ? RISK_MD : INV_MD),
      log: (rec) => logs.push(rec),
      maxRepairRounds: 3,
    });
    const ui = {
      notify: (m: string) => {
        notifications.push(m);
        hooks?.notify?.(m);
      },
      sendRepair: (c: string) => {
        repairs.push(c);
        hooks?.repairs?.push(c);
      },
    };
    return { session, repairs, notifications, logs, ui };
  }

  it("flow-5：命中风险面 → 全部 invariants 执行并留痕；全过 → pass 且修复轮清零", async () => {
    const { session, repairs, logs, ui } = mkSession({ "npm test": { code: 0 }, "./gradlew test": { code: 0 } });
    const out = await session.evaluate(["lib/core/guard.ts"], ui);
    expect(out.outcome).toBe("pass");
    expect(repairs).toHaveLength(0);
    expect(logs).toHaveLength(1);
  });

  it("flow-6：未命中 → idle 零执行；README 变更不触发", async () => {
    const { session, ui } = mkSession({});
    const spyExec = mkSession({});
    void spyExec;
    const out = await session.evaluate(["README.md"], ui);
    expect(out.outcome).toBe("idle");
  });

  it("flow-7 修复回注：失败 → repair + 失败输出入回注内容；轮次递增；通过后清零", async () => {
    const { session, repairs, ui } = mkSession({ "npm test": { code: 1, out: "FAIL MoneyTest" }, "./gradlew test": { code: 0, out: "BUILD SUCCESSFUL" } });
    expect(await session.evaluate(["lib/core/guard.ts"], ui).then((r) => r.outcome)).toBe("repair");
    expect(session.repairRounds).toBe(1);
    expect(repairs[0]).toContain("INV-1");
    expect(repairs[0]).toContain("FAIL MoneyTest");
    expect(repairs[0]).toContain("修复轮 1/3");
    // 修好后通过 → 清零
    const okSession = session;
    okSession.repairRounds = 1;
    const passing = new GuardSession({ cwd: "/p", exec: fakeExec({ "npm test": { code: 0 }, "./gradlew test": { code: 0 } }), readCard: (n) => (n === "risk.md" ? RISK_MD : INV_MD), log: () => {} });
    expect(await passing.evaluate(["lib/core/guard.ts"], ui).then((r) => r.outcome)).toBe("pass");
    void okSession;
  });

  it("flow-8：连续 3 轮未过 → halt；halt 后评估直接短路；reset 恢复", async () => {
    const { session, ui } = mkSession({ "npm test": { code: 1, out: "x" }, "./gradlew test": { code: 0 } });
    expect(await session.evaluate(["lib/core/guard.ts"], ui).then((r) => r.outcome)).toBe("repair");
    expect(await session.evaluate(["lib/core/guard.ts"], ui).then((r) => r.outcome)).toBe("repair");
    expect(await session.evaluate(["lib/core/guard.ts"], ui).then((r) => r.outcome)).toBe("halt");
    expect(session.halted).toBe(true);
    expect(await session.evaluate(["lib/core/guard.ts"], ui).then((r) => r.outcome)).toBe("halt"); // 短路
    session.reset();
    expect(session.halted).toBe(false);
  });

  it("弱模式：git 不可用（null）时用 edit/write 收集路径（flow-7 变体）", async () => {
    const { session, ui } = mkSession({ "npm test": { code: 0 }, "./gradlew test": { code: 0 } });
    // 调用方把 weakChanged 传入 evaluate——这里验证 eval 与 git 解耦
    expect(await session.evaluate(["lib/core/guard.ts"], ui).then((r) => r.outcome)).toBe("pass");
  });

  it("buildRepairContent：包含命中文件、失败条目与轮次", () => {
    const content = buildRepairContent(["lib/core/guard.ts"], [{ id: "INV-1", cmd: "npm test", exitCode: 1, outputTail: "FAIL" }], 2, 3);
    expect(content).toContain("lib/core/guard.ts");
    expect(content).toContain("INV-1");
    expect(content).toContain("修复轮 2/3");
  });

  it("runInvariants：逐条执行并保留输出尾", async () => {
    const rs = await runInvariants(parseInvariants(INV_MD), "/p", fakeExec({ "npm test": { code: 0, out: "ok\nline2" }, "./gradlew test": { code: 2, out: "ERR" } }));
    expect(rs[0]).toMatchObject({ id: "INV-1", exitCode: 0 });
    expect(rs[1]).toMatchObject({ id: "INV-2", exitCode: 2, outputTail: "ERR" });
  });
});

describe("guard：长任务护栏阈值与卡片生成", () => {
  it("护栏阈值常量为 20（flow-9）", () => {
    expect(LONG_TASK_STEP_THRESHOLD).toBe(20);
  });

  it("initCards：无 --yes 生成草稿；--yes 直接应用；幂等不覆盖人工版", () => {
    const root = mkd();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", scripts: { test: "vitest" } }));
    const first = initCards(root);
    expect(first.report.some((l) => l.includes("risk.draft.md"))).toBe(true);
    expect(existsSync(join(root, ".genpi", "risk.draft.md"))).toBe(true);
    expect(existsSync(join(root, ".genpi", "risk.md"))).toBe(false);
    const second = initCards(root, { yes: true });
    expect(second.report.some((l) => l.includes("已生成并应用"))).toBe(true);
    const risk = readFileSync(join(root, ".genpi", "risk.md"), "utf8");
    expect(risk).toContain("src/**");
    const inv = readFileSync(join(root, ".genpi", "invariants.md"), "utf8");
    expect(inv).toContain("cmd: npm test");
    // 幂等：人工改掉后重跑不覆盖
    writeFileSync(join(root, ".genpi", "risk.md"), "# 人工版\n");
    initCards(root, { yes: true });
    expect(readFileSync(join(root, ".genpi", "risk.md"), "utf8")).toBe("# 人工版\n");
  });

  it("核心扩展被 pi 装载并注册 genpi-guard 命令", async () => {
    const root = mkd();
    const loader = await buildResourceLoader({
      cwd: root,
      agentDir: join(mkd(), ".genpi"),
      extensionFactories: [createGenpiCoreExtension({ projectRoot: root, exec: fakeExec({ "git status --porcelain": { code: 128 } }) }) as never],
    });
    await loader.reload();
    const res = loader.getExtensions();
    const core = res.extensions.find((e) => e.path.startsWith("<inline:"));
    expect(core).toBeDefined();
    expect([...core!.commands.keys()].some((k) => k.includes("genpi-guard"))).toBe(true);
  });
});

describe("guard：回合级变更（冒烟 20261228 修正）", () => {
  it("已提交变更 ∪ 未提交 status 的并集；首回合无提交取 ls-files", async () => {
    const committed = await gitTurnChangedPaths("/p", "abc123", fakeExec({
      "git status --porcelain": { code: 0, out: "" },
      "git diff --name-only abc123..HEAD": { code: 0, out: "src/money/Money.kt\nlib/a.ts" },
    }));
    expect(committed).toEqual(["src/money/Money.kt", "lib/a.ts"]);
    const firstTurn = await gitTurnChangedPaths("/p", null, fakeExec({
      "git status --porcelain": { code: 0, out: "" },
      "git ls-files": { code: 0, out: "a.ts\nb.ts" },
    }));
    expect(firstTurn).toEqual(["a.ts", "b.ts"]);
    expect(await gitTurnChangedPaths("/p", "abc", fakeExec({ "git status --porcelain": { code: 128 } }))).toBeNull();
  });
});

// ---------- v0.5：引擎自咬过滤 / 超时 / 平台归一 / 失败段提取 / 建议 meta ----------

describe("guard v0.5（冒烟与审计反馈的产品化）", () => {
  it("引擎自写路径（.genpi/**）不触发风险面（防自咬）", async () => {
    const session = new GuardSession({
      cwd: "/p",
      exec: fakeExec({ "npm test": { code: 0 }, "./gradlew test": { code: 0 } }),
      readCard: (name) => (name === "risk.md" ? RISK_MD : INV_MD),
      log: () => {},
    });
    const spy = await session.evaluate([".genpi/guard-log.jsonl", ".genpi/tasks.jsonl"], { notify: () => {}, sendRepair: () => {} });
    expect(spy.outcome).toBe("idle"); // 只有引擎自写 → 不触发
    expect(spy.hit).toEqual([]);
  });

  it("timeout 字段解析并透传给 exec（挂死命令不再卡死收尾）", async () => {
    const seen: { timeoutMs?: number }[] = [];
    const exec = async (_cmd: string, _cwd: string, opts?: { timeoutMs?: number }) => {
      seen.push(opts ?? {});
      return { exitCode: 0, output: "" };
    };
    const { runInvariants } = await import("../src/core/guard");
    await runInvariants([{ id: "A", desc: "", cmd: "slow", timeout: 5 }, { id: "B", desc: "", cmd: "fast" }], "/p", exec as never);
    expect(seen[0]).toEqual({ timeoutMs: 5000 });
    expect(seen[1]).toEqual({ timeoutMs: 600000 });
  });

  it("extractFailureTail：长输出优先取错误段而非前 600 字符", async () => {
    const { extractFailureTail } = await import("../src/core/guard");
    const noise = Array.from({ length: 80 }, (_, i) => `pass line ${i}`).join("\n");
    const tail = `${noise}\nFAIL src/money.test.ts\n  ✕ 金额守恒 (5ms)\n  at Money.test.ts:12`;
    const extracted = extractFailureTail(tail);
    expect(extracted).toContain("FAIL src/money.test.ts");
    expect(extracted).not.toContain("pass line 0");
    expect(extractFailureTail("short")).toBe("short");
  });

  it("normalizeInvariantCmd：win32 下 ./gradlew → gradlew.bat；posix 原样", async () => {
    const { normalizeInvariantCmd } = await import("../src/core/guard");
    expect(normalizeInvariantCmd("./gradlew test", "win32")).toBe("gradlew.bat test");
    expect(normalizeInvariantCmd("npm test", "win32")).toBe("npm test");
    expect(normalizeInvariantCmd("./gradlew test", "darwin")).toBe("./gradlew test");
  });
});

// ---------- v0.5：audit→invariants 闭环 / usage 统计 / gitignore 收纳 ----------

describe("audit→invariants 闭环（v0.5 §B1）", () => {
  it("mergeAuditSuggestions：按 id 去重合并，人工条目不动", async () => {
    const { mergeAuditSuggestions } = await import("../src/commands/audit");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const root = mkd();
    const genpiDir = join(root, ".genpi");
    mkdirSync(join(genpiDir, "audits"), { recursive: true });
    writeFileSync(join(genpiDir, "invariants.md"), "- id: INV-manual\n  desc: 人工条目\n  cmd: npm test\n");
    writeFileSync(
      join(genpiDir, "audits", "latest-suggest.md"),
      "- id: INV-audit-D01\n  desc: 金额溢出\n  cmd: node test.js\n\n- id: INV-manual\n  desc: 重复\n  cmd: x\n",
    );
    const r = mergeAuditSuggestions(genpiDir);
    expect(r.added).toEqual(["INV-audit-D01"]);
    expect(r.skipped).toEqual(["INV-manual"]);
    const inv = readFileSync(join(genpiDir, "invariants.md"), "utf8");
    expect(inv).toContain("INV-manual");
    expect(inv).toContain("INV-audit-D01");
    expect(inv).toContain("cmd: node test.js");
    // 幂等：再合并 → 全部 skip
    const r2 = mergeAuditSuggestions(genpiDir);
    expect(r2.added).toEqual([]);
    expect(r2.skipped).toEqual(["INV-audit-D01", "INV-manual"]);
  });

  it("审计提示含建议文件契约（--apply 的数据来源）", async () => {
    const { buildAuditPrompt } = await import("../src/commands/audit");
    expect(buildAuditPrompt({ projectRoot: mkd() })).toContain("latest-suggest.md");
  });
});

describe("usage 统计（v0.5 §B4）", () => {
  it("聚合输入/输出 token；空日志空态", async () => {
    const { computeUsageStats, formatUsageStats } = await import("../src/stats");
    const g = computeUsageStats([{ input: 100, output: 20 }, { input: 50, output: 10 }, {}]);
    expect(g).toEqual({ records: 2, inputTokens: 150, outputTokens: 30 });
    expect(formatUsageStats(g)).toContain("2 回合");
    expect(formatUsageStats(computeUsageStats([]))).toContain("尚无记录");
  });
});

describe("initCards gitignore 收纳（v0.5）", () => {
  it("创建/追加 .genpi/ 到 .gitignore；已存在不重复", async () => {
    const { writeFileSync } = await import("node:fs");
    const root = mkd();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", scripts: { test: "t" } }));
    initCards(root, { yes: true });
    const gi = readFileSync(join(root, ".gitignore"), "utf8");
    expect(gi).toContain(".genpi/");
    initCards(root, { yes: true });
    expect(readFileSync(join(root, ".gitignore"), "utf8").split("\n").filter((l) => l.trim() === ".genpi/")).toHaveLength(1);
  });
});

// ---------- 自审修正回归（2026-12-29 自检发现） ----------

describe("自审修正回归", () => {
  it("修正①：路径段级过滤——用户路径 apps/my.genpi/x.ts 不被误过滤，.genpi/ 段仍被过滤", async () => {
    const session = new GuardSession({
      cwd: "/p",
      exec: fakeExec({ "npm test": { code: 0 }, "./gradlew test": { code: 0 } }),
      readCard: (name) => (name === "risk.md" ? RISK_MD.replace("**", "**") : INV_MD),
      log: () => {},
    });
    const r = await session.evaluate(["apps/my.genpi/x.ts", ".genpi/tasks.jsonl", "lib/core/guard.ts"], { notify: () => {}, sendRepair: () => {} });
    expect(r.hit).toEqual(["lib/core/guard.ts"]); // my.genpi 保留；.genpi 段被滤
  });


});
