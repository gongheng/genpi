// genpi init（上下文初始化一等化）：扫描/草稿/合并/裁剪纯函数 + initFacts 编排（四道防重闸）
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FACTS_HEADER, VERIFY_SECTION, initFacts, mergeDraft, parseFacts, renderDraft, scanFingerprint, scanProject, sectionIsPlaceholder, trimFactsForInjection } from "../src/engine/facts";
import { parseInitArgs } from "../src/cli";

function mkProject(): string {
  const root = join(tmpdir(), `genpi-facts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(join(root, "src", "components"), { recursive: true });
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "demo",
    packageManager: "pnpm@9.1.0",
    scripts: { build: "vite build", test: "vitest run", lint: "eslint ." },
    dependencies: { react: "^18", "react-dom": "^18" },
    devDependencies: { vite: "^5" },
  }));
  writeFileSync(join(root, "pnpm-lock.yaml"), "");
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
  writeFileSync(join(root, ".eslintrc.json"), "{}");
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), "jobs:\n  ci:\n    steps:\n      - run: pnpm install --frozen-lockfile\n      - run: pnpm lint && pnpm test\n");
  writeFileSync(join(root, "README.md"), "# Demo 项目\n\n一个演示用的前端项目。\n");
  return root;
}

describe("scanProject（确定性仓库扫描）", () => {
  it("① packageManager/scripts/框架/strict/lint/CI/结构/README 全识别；读取降级不抛错", () => {
    const root = mkProject();
    try {
      const s = scanProject(root);
      expect(s.packageManager).toBe("pnpm");
      expect(s.frameworks).toContain("React");
      expect(s.scripts.map((x) => x.name)).toEqual(expect.arrayContaining(["build", "test", "lint"]));
      expect(s.strict).toBe(true);
      expect(s.linters).toContain("eslint");
      expect(s.ciCommands).toContain("pnpm install --frozen-lockfile");
      expect(s.structure.some((x) => x.startsWith("src/"))).toBe(true);
      expect(s.readme).toContain("Demo 项目");
      // 空目录：全缺省，不抛错
      const empty = scanProject(join(tmpdir()));
      expect(empty.scripts).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("② scanFingerprint：同扫描同指纹，异扫描异指纹", () => {
    const s = scanProject(mkProject());
    expect(scanFingerprint(s)).toBe(scanFingerprint({ ...s }));
    expect(scanFingerprint(s)).not.toBe(scanFingerprint({ ...s, packageManager: "npm" }));
  });
});

describe("renderDraft + parseFacts（草稿渲染）", () => {
  it("③ 引擎可填节按扫描填充；禁区留占位（业务判断归人）；渲染幂等", () => {
    const draft = renderDraft(scanProject(mkProject()));
    expect(draft).toContain("包管理器 pnpm");
    expect(draft).toContain("- 测试 `vitest run`");
    expect(draft).toContain("CI `pnpm install --frozen-lockfile`");
    expect(draft).toContain("TypeScript strict 模式");
    expect(draft).toContain("禁区");
    expect(draft).toContain("不许"); // 禁令表格式引导
    expect(draft).toBe(renderDraft(scanProject(mkProject()))); // 幂等
  });

  it("④ parseFacts/sectionIsPlaceholder：H1 归 header、## 切节、占位节判定", () => {
    const p = parseFacts(`${FACTS_HEADER}\n\n## 禁区\n<!-- 注释 -->\n\n## 代码约定\n- 命名 camelCase\n`);
    expect(p.header).toContain(FACTS_HEADER);
    expect(p.sections.map((s) => s.heading)).toEqual(["## 禁区", "## 代码约定"]);
    expect(sectionIsPlaceholder(p.sections[0]?.body ?? "")).toBe(true);
    expect(sectionIsPlaceholder(p.sections[1]?.body ?? "")).toBe(false);
    expect(parseFacts("# 项目事实卡\n\n手写：无节老文件\n").sections).toEqual([]); // capture 老文件兼容
  });
});

describe("mergeDraft（合并闸：用户内容永远赢）", () => {
  const scan = scanProject(mkProject());
  const draft = renderDraft(scan);

  it("⑤ 空文件 → 全模板落位（appended）", () => {
    const r = mergeDraft("", draft);
    expect(r.changed).toBe(true);
    expect(r.content).toContain(FACTS_HEADER);
    expect(r.content).toContain("包管理器 pnpm");
    expect(r.actions.every((a) => a.action === "appended")).toBe(true);
  });

  it("⑥ 占位节填充、已填节保留、自定义节原位保留、引擎节永不被 force 触碰", () => {
    const existing = [
      FACTS_HEADER,
      "",
      "## 项目背景",
      "<!-- 占位 -->",
      "",
      "## 禁区",
      "- 不许改 src/legacy/**，因为无回归覆盖",
      "",
      "## 已验证命令（引擎自动记录）",
      "",
      "- `npm test`",
      "",
      "<!-- 上限 20 行，超出按先进先出淘汰 -->",
      "",
      "## 自定义：发布流程",
      "- tag 后走 CI 发布",
      "",
    ].join("\n");
    const r = mergeDraft(existing, draft);
    expect(r.content).toContain("不许改 src/legacy/**"); // 用户手写赢
    expect(r.content).toContain("包管理器 pnpm"); // 占位背景节被填充
    expect(r.content).toContain("## 自定义：发布流程"); // 自定义节保留
    expect(r.content).toContain("- `npm test`"); // 引擎节保留
    const act = (h: string) => r.actions.find((a) => a.heading === h)?.action;
    expect(act("## 项目背景")).toBe("filled");
    expect(act("## 禁区")).toBe("kept");
    expect(act(VERIFY_SECTION)).toBe("engine-kept");
    expect(act("## 自定义：发布流程")).toBe("preserved-custom");
    // force：已填节可重建，但引擎节照旧不碰
    const rf = mergeDraft(existing, draft, { force: true });
    expect(rf.actions.find((a) => a.heading === VERIFY_SECTION)?.action).toBe("engine-kept");
    expect(rf.actions.find((a) => a.heading === "## 禁区")?.action).toBe("kept"); // 草稿禁区是占位：无实际内容不可重建
  });

  it("⑦ capture 老文件（无节）兼容：header 保留、模板节追加尾部", () => {
    const r = mergeDraft("# 项目事实卡\n\n手写：目录约定 README 优先\n", draft);
    expect(r.content).toContain("手写：目录约定 README 优先");
    expect(r.content).toContain("## 技术栈与命令");
    expect(r.content).toContain(VERIFY_SECTION);
  });
});

describe("trimFactsForInjection（按节预算，修 2000 字硬截断）", () => {
  const mk = (背景: string, 命令: string, 禁区: string) =>
    [FACTS_HEADER, "", `## 项目背景\n${背景}`, "", `## 技术栈与命令\n${命令}`, "", `## 禁区\n${禁区}`].join("\n");
  const long = (s: string, n: number) => Array.from({ length: n }, (_, i) => `${s}${i}`).join("\n");

  it("⑧ 预算内原样；超预算先丢 rank 最大节（背景）再丢技术栈；只剩禁区仍超限时硬截断", () => {
    const c = mk(long("背", 400), long("令", 400), long("禁", 50));
    expect(trimFactsForInjection(c, 100_000)).toBe(c); // 大预算原样
    const t2 = trimFactsForInjection(c, 2500);
    expect(t2).not.toContain("## 项目背景"); // rank 4 先丢
    expect(t2).toContain("## 技术栈与命令");
    expect(t2).toContain("## 禁区");
    const t3 = trimFactsForInjection(c, 100);
    expect(t3).toContain("## 禁区");
    expect(t3).toContain("…（已按注入预算截断）");
    expect(t3.length).toBeLessThanOrEqual(130); // 硬截断 + 标记余量
  });
});

describe("initFacts（编排：幂等闸/草稿闸/触发闸落盘行为）", () => {
  it("⑨ 首跑出草稿→重跑不覆盖→--yes 应用（草稿消费/scan.json 落盘）→再跑幂等跳过", () => {
    const root = mkProject();
    try {
      const r1 = initFacts(root);
      expect(r1.status).toBe("drafted");
      expect(r1.exitCode).toBe(1);
      expect(existsSync(join(root, ".genpi", "facts.draft.md"))).toBe(true);
      expect(existsSync(join(root, ".genpi", "facts.md"))).toBe(false); // 未确认前正式文件不落
      const draftV1 = readFileSync(join(root, ".genpi", "facts.draft.md"), "utf8");
      initFacts(root); // 重跑不覆盖（断言在下方文件内容不变）
      expect(readFileSync(join(root, ".genpi", "facts.draft.md"), "utf8")).toBe(draftV1); // 重跑不覆盖
      // 人审：手工补禁区（模拟编辑草稿）
      writeFileSync(join(root, ".genpi", "facts.draft.md"), draftV1.replace("## 禁区\n", "## 禁区\n- 不许动 .genpi/，因为运行时状态\n"));
      const r3 = initFacts(root, { yes: true });
      expect(r3.status).toBe("applied");
      expect(r3.exitCode).toBe(0);
      const facts = readFileSync(join(root, ".genpi", "facts.md"), "utf8");
      expect(facts).toContain("不许动 .genpi/"); // 人审草稿的编辑被应用
      expect(facts).toContain("包管理器 pnpm");
      expect(existsSync(join(root, ".genpi", "facts.draft.md"))).toBe(false); // 草稿消费掉
      expect(existsSync(join(root, ".genpi", "facts.scan.json"))).toBe(true);
      const r4 = initFacts(root, { yes: true });
      expect(r4.status).toBe("up-to-date"); // 幂等闸：输入未变即跳过
      expect(r4.exitCode).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("⑩ 应用后手写禁区：重跑 --yes 不改写手写内容（宪法只能被人修改）", () => {
    const root = mkProject();
    try {
      initFacts(root, { yes: true });
      const factsPath = join(root, ".genpi", "facts.md");
      writeFileSync(factsPath, readFileSync(factsPath, "utf8").replace("## 禁区\n", "## 禁区\n- 不许删 legacy/，因为线上还在用\n"));
      const before = readFileSync(factsPath, "utf8");
      const r = initFacts(root, { yes: true });
      const after = readFileSync(factsPath, "utf8");
      expect(after).toContain("不许删 legacy/");
      expect(after).toBe(before); // 手写内容零改动
      expect(r.report.join("\n")).toContain("保留");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("⑫ --force 重建已填节（引擎节仍不碰）；过期草稿告警（扫描指纹变化时）", () => {
    const root = mkProject();
    try {
      // 过期告警：draft 创建时记录指纹 → 篡改指纹 → 重跑告警且草稿不被覆盖
      initFacts(root); // draft + scan.json（基准指纹）
      const draftPath = join(root, ".genpi", "facts.draft.md");
      const draftV1 = readFileSync(draftPath, "utf8");
      const scanPath = join(root, ".genpi", "facts.scan.json");
      const rec = JSON.parse(readFileSync(scanPath, "utf8")) as { scan: string; facts: string };
      writeFileSync(scanPath, JSON.stringify({ ...rec, scan: "stale0000" }));
      const r1 = initFacts(root);
      expect(r1.report.join("\n")).toContain("草稿照旧沿用");
      expect(readFileSync(draftPath, "utf8")).toBe(draftV1); // 不覆盖
      // force 重建：应用 → 手工改旧技术栈 → 删草稿 → --yes --force 按最新扫描重建（引擎节不碰）
      initFacts(root, { yes: true });
      const factsPath = join(root, ".genpi", "facts.md");
      writeFileSync(factsPath, readFileSync(factsPath, "utf8").replace("- 包管理器 pnpm", "- 包管理器 yarn（已淘汰）"));
      rmSync(draftPath, { force: true });
      const r2 = initFacts(root, { yes: true, force: true });
      expect(readFileSync(factsPath, "utf8")).toContain("- 包管理器 pnpm");
      expect(readFileSync(factsPath, "utf8")).toContain(VERIFY_SECTION);
      expect(r2.actions.find((a) => a.heading === "## 技术栈与命令")?.action).toBe("replaced");
      expect(r2.actions.find((a) => a.heading === VERIFY_SECTION)?.action).toBe("engine-kept");
      expect(r2.report.join("\n")).toContain("重建");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("parseInitArgs（CLI 参数校验）", () => {
  it("⑪ 只认 --yes/--force；未知参数 exit 2 语义", () => {
    expect(parseInitArgs([])).toEqual({ ok: true, yes: false, force: false });
    expect(parseInitArgs(["--yes"])).toEqual({ ok: true, yes: true, force: false });
    expect(parseInitArgs(["--force", "--yes"])).toEqual({ ok: true, yes: true, force: true });
    expect(parseInitArgs(["--bad"]).ok).toBe(false);
  });
});
