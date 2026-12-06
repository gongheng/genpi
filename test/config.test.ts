import { mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyDataRoot, hasCredentials, resolveConfig, resolveProjectRoot } from "../src/config";

const dirs: string[] = [];
function mkd(): string {
  const d = mkdtempSync("genpi-t2-");
  dirs.push(d);
  return d;
}
function mkdtempSync(prefix: string): string {
  const d = join(tmpdir(), `${prefix}${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("config", () => {
  it("① 仅默认值：github/feature//.worktrees/3", () => {
    const home = mkd();
    const project = mkd();
    const cfg = resolveConfig(project, join(home, ".genpi"));
    expect(cfg.mrTarget).toBe("github");
    expect(cfg.branchPrefix).toBe("feature/");
    expect(cfg.worktreeDir).toBe(".worktrees/");
    expect(cfg.budget).toBe(3);
  });

  it("② ~/.genpi/settings.json 覆盖 budget=5", () => {
    const home = mkd();
    const project = mkd();
    mkdirSync(join(home, ".genpi"), { recursive: true });
    writeFileSync(join(home, ".genpi", "settings.json"), JSON.stringify({ budget: 5, mrTarget: "gitee" }));
    const cfg = resolveConfig(project, join(home, ".genpi"));
    expect(cfg.budget).toBe(5);
    expect(cfg.mrTarget).toBe("gitee");
  });

  it("③ 项目 .genpi/config.json 最高优先：budget=2", () => {
    const home = mkd();
    const project = mkd();
    mkdirSync(join(home, ".genpi"), { recursive: true });
    writeFileSync(join(home, ".genpi", "settings.json"), JSON.stringify({ budget: 5 }));
    mkdirSync(join(project, ".genpi"), { recursive: true });
    writeFileSync(join(project, ".genpi", "config.json"), JSON.stringify({ budget: 2, models: { implementer: "anthropic/claude-sonnet-4-5" } }));
    const cfg = resolveConfig(project, join(home, ".genpi"));
    expect(cfg.budget).toBe(2);
    expect(cfg.models.implementer).toBe("anthropic/claude-sonnet-4-5");
  });

  it("③b T38 worktreeSetup 与 models.router：三级合并（项目覆盖用户；缺省 undefined）", () => {
    const home = mkd();
    const project = mkd();
    mkdirSync(join(home, ".genpi"), { recursive: true });
    writeFileSync(join(home, ".genpi", "settings.json"), JSON.stringify({ worktreeSetup: "npm ci", models: { router: "openai/gpt-5-mini" } }));
    mkdirSync(join(project, ".genpi"), { recursive: true });
    writeFileSync(join(project, ".genpi", "config.json"), JSON.stringify({ worktreeSetup: "pnpm install --frozen-lockfile" }));
    const cfg = resolveConfig(project, join(home, ".genpi"));
    expect(cfg.worktreeSetup).toBe("pnpm install --frozen-lockfile"); // 项目覆盖用户
    expect(cfg.models.router).toBe("openai/gpt-5-mini"); // 用户级模型角色未被项目 models 覆盖时保留
    const bare = resolveConfig(mkd(), join(mkd(), ".genpi"));
    expect(bare.worktreeSetup).toBeUndefined(); // 缺省不执行引导
    // 自审四遍：persistStepSessions 三级合并与类型守卫（非布尔忽略；缺省 undefined = 沿用落盘）
    writeFileSync(join(project, ".genpi", "config.json"), JSON.stringify({ persistStepSessions: false }));
    expect(resolveConfig(project, join(home, ".genpi")).persistStepSessions).toBe(false);
    writeFileSync(join(project, ".genpi", "config.json"), JSON.stringify({ persistStepSessions: "no" }));
    expect(resolveConfig(project, join(home, ".genpi")).persistStepSessions).toBeUndefined(); // 非布尔不生效
    expect(bare.persistStepSessions).toBeUndefined();
  });

  it("④ applyDataRoot 设 PI_CODING_AGENT_DIR 并返回路径", () => {
    const home = mkd();
    const agentDir = applyDataRoot(home);
    expect(agentDir).toBe(join(home, ".genpi"));
    expect(process.env.PI_CODING_AGENT_DIR).toBe(join(home, ".genpi"));
  });

  it("⑤ 空/缺失 auth.json → 无凭证；环境变量凭证同样可用（v1.6）", () => {
    const home = mkd();
    const agentDir = join(home, ".genpi");
    expect(hasCredentials(agentDir)).toBe(false);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "auth.json"), "");
    expect(hasCredentials(agentDir)).toBe(false);
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ providers: {} }));
    expect(hasCredentials(agentDir)).toBe(true);
    // 环境变量凭证（pi 原生支持）：无 auth.json 也可用，不被误拦
    const bare = mkd();
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-test";
    try {
      expect(hasCredentials(join(bare, ".genpi"))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
    }
  });

  it("⑤ 配置解析失败不再静默（2026-12-06 审查）：warnings 指明文件，其余配置与默认值照常生效", () => {
    const home = mkd();
    const project = mkd();
    mkdirSync(join(home, ".genpi"), { recursive: true });
    writeFileSync(join(home, ".genpi", "settings.json"), JSON.stringify({ budget: 5 }));
    mkdirSync(join(project, ".genpi"), { recursive: true });
    writeFileSync(join(project, ".genpi", "config.json"), "{invalid");
    const cfg = resolveConfig(project, join(home, ".genpi"));
    expect(cfg.budget).toBe(5); // settings.json 照常生效
    expect(cfg.warnings).toHaveLength(1);
    expect(cfg.warnings[0]).toContain(join(project, ".genpi", "config.json"));
    expect(cfg.warnings[0]).toContain("配置解析失败");
  });

  it("⑤b 非对象 JSON（数组）同样警告；正常/缺失配置 warnings 为空", () => {
    const home = mkd();
    const project = mkd();
    const clean = resolveConfig(project, join(home, ".genpi"));
    expect(clean.warnings).toEqual([]);
    mkdirSync(join(project, ".genpi"), { recursive: true });
    writeFileSync(join(project, ".genpi", "config.json"), "[1,2]");
    const cfg = resolveConfig(project, join(home, ".genpi"));
    expect(cfg.budget).toBe(3);
    expect(cfg.warnings[0]).toContain("不是 JSON 对象");
  });
});

describe("resolveProjectRoot（子目录启动不再误判「无 git」，2026-12-06 审查）", () => {
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });
  it("⑥ 注入：toplevel 为上级 → 解析到仓库根且 fromSubdir；等于 cwd → false；非仓库 → cwd", () => {
    expect(resolveProjectRoot("/repo/src", { gitTopLevel: () => "/repo" })).toEqual({ projectRoot: "/repo", fromSubdir: true });
    expect(resolveProjectRoot("/repo", { gitTopLevel: () => "/repo" })).toEqual({ projectRoot: "/repo", fromSubdir: false });
    expect(resolveProjectRoot("/repo/src", { gitTopLevel: () => undefined })).toEqual({ projectRoot: "/repo/src", fromSubdir: false });
  });
  it("⑦ 真实 git：子目录 → 仓库根（macOS /var→/private/var 符号链接按 realpath 比较）；仓库根本身与非仓库目录 → cwd", () => {
    const repo = mkd();
    const init = spawnSync("git", ["init", "-q", repo]);
    expect(init.status).toBe(0);
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    expect(resolveProjectRoot(join(repo, "src", "deep"))).toEqual({ projectRoot: realpathSync(repo), fromSubdir: true });
    expect(resolveProjectRoot(repo)).toEqual({ projectRoot: repo, fromSubdir: false });
    const plain = mkd();
    expect(resolveProjectRoot(plain)).toEqual({ projectRoot: plain, fromSubdir: false });
  });
});
