// flow-shape 行为规格（v0.4 §2.6/§P0）：用例 1/2/4/10 是「无路由直连」的结构性回归——
// 路由/状态机/队列/yaml 协议一旦回流，本文件红灯。用例 5~8 的运行时行为在 test/guard.test.ts，3 在 test/thread-memory.test.ts。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { parseTuiArgs } from "../../src/cli";

const SRC = join(import.meta.dirname, "../../src");

describe("flow-shape 结构回归（v0.4 §2.6）", () => {
  it("① 路由器/状态机/队列模块已拆除（question 不再被做成工作 run 的结构前提）", () => {
    const engineDir = join(SRC, "engine");
    const files = readdirSync(engineDir);
    for (const gone of ["loop-engine.ts", "paths.ts", "queue.ts"]) {
      expect(files.some((f) => f === gone), `${gone} 不应存在`).toBe(false);
    }
    expect(existsSync(join(SRC, "router.ts"))).toBe(false);
  });

  it("② TUI 不再拦截用户输入（对话层自由：pi 原生循环直答/执行）", () => {
    const app = statSync(join(SRC, "tui", "app.ts")).size;
    // v0.3 的 app.ts ≈ 60KB（路由/门禁/队列编排）；v0.4 装配层应 < 8KB——路由回潮即体积反弹，红灯提示
    expect(app, `app.ts 体积 ${app}B 超过装配层预算（路由/编排可能回流）`).toBeLessThan(8 * 1024);
    const src = readdirSync(join(SRC, "tui")).join(",");
    expect(src).not.toContain("run-picker");
  });

  it("④ 全仓无 yaml 结果块协议（无法解析结果块→整步判死 已随协议拆除）", () => {
    const stepRunner = existsSync(join(SRC, "agent", "step-runner.ts")) ? readdirSync(join(SRC, "agent")) : [];
    void stepRunner;
    let hit = 0;
    const walk = (dir: string): void => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) {
          if (!f.startsWith(".") && f !== "node_modules") walk(p);
          continue;
        }
        if (!f.endsWith(".ts")) continue;
        const text = statSync(p).size < 200_000 ? readSafe(p) : "";
        if (text.includes("无法解析结果块")) hit += 1;
      }
    };
    walk(SRC);
    expect(hit, "yaml 结果块协议回流").toBe(0);
  });

  it("⑩ 前缀语法已废（0/1-6 路由前缀不再存在于 TUI 入口）", () => {
    expect(parseTuiArgs(["1", "需求"]).ok).toBe(false); // 任何 TUI 参数都报错，前缀无从进入
    expect(parseTuiArgs(["0", "问题"]).ok).toBe(false);
  });
});

function readSafe(p: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}
