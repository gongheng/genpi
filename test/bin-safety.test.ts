import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectDescendants, crashLog, killDescendants, pgrepChildren, restoreTerminal, restoreThenReport, TERMINAL_RESTORE_SEQUENCE } from "../src/safety";

describe("进程安全层（契约 28：崩溃可观测 / 终端恢复 / 后代兜底清理）", () => {
  describe("③ collectDescendants / killDescendants", () => {
    it("① 递归枚举子→孙两代（LSP 链 typescript-language-server → tsserver 形态）", () => {
      // 树形：root=100 → tls=200 → tsserver(300,301)；root → npm=400（无后代）
      const childrenOf = new Map<number, number[]>([
        [100, [200, 400]],
        [200, [300, 301]],
        [400, []],
      ]);
      const list = (pid: number) => childrenOf.get(pid) ?? [];
      expect(collectDescendants(100, list).sort((a: number, b: number) => a - b)).toEqual([200, 300, 301, 400]);
    });
    it("② 环形引用不死循环（防御：pgrep 输出异常时）", () => {
      const childrenOf = new Map<number, number[]>([
        [100, [200]],
        [200, [100]], // 异常数据：指回祖先
      ]);
      const list = (pid: number) => childrenOf.get(pid) ?? [];
      expect(collectDescendants(100, list)).toEqual([200]);
    });
    it("③ killDescendants 杀全部后代（含孙辈）、不杀自身；个别 kill 抛错不中断", () => {
      const childrenOf = new Map<number, number[]>([[100, [200]], [200, [300]]]);
      const killed: Array<[number, string]> = [];
      const n = killDescendants(100, {
        listChildren: (pid: number) => childrenOf.get(pid) ?? [],
        kill: (pid: number, signal: string) => {
          if (pid === 300) throw new Error("already gone");
          killed.push([pid, signal]);
        },
      });
      expect(killed).toEqual([[200, "SIGKILL"]]); // 300 抛错跳过，不中断
      expect(n).toBe(1);
      expect(killed.map((k) => k[0])).not.toContain(100); // 永不自杀
    });
    it("④ 无后代 → 0 杀（正常退出时 pi dispose 已清理，此处无害 no-op）", () => {
      expect(killDescendants(42, { listChildren: () => [], kill: () => { throw new Error("不该杀"); } })).toBe(0);
    });
    it("⑤ 生产枚举器 pgrepChildren：真实活子进程可枚举", () => {
      const sync = spawnSync("bash", ["-c", "true"], { stdio: "ignore" });
      expect(sync.status).toBe(0); // 控制组：bash 可用
      const live = spawn("bash", ["-c", "sleep 5"], { stdio: "ignore" });
      try {
        expect(live.pid).toBeTruthy();
        const kids = pgrepChildren(process.pid);
        expect(kids).toContain(live.pid);
      } finally {
        live.kill("SIGKILL");
      }
    });
  });

  describe("② restoreTerminal", () => {
    it("⑥ TTY → 发送恢复序列（关鼠标追踪/kitty/备用屏幕等）", () => {
      const writes: string[] = [];
      expect(restoreTerminal({ isTTY: true, write: (s: string) => writes.push(s) })).toBe(true);
      expect(writes).toEqual([TERMINAL_RESTORE_SEQUENCE]);
      // 序列必须覆盖已知的「残留即乱码」模式（崩溃后一动鼠标满屏 ESC[<…M 的根因）
      expect(TERMINAL_RESTORE_SEQUENCE).toContain("\x1b[?1003l"); // 任意移动鼠标上报
      expect(TERMINAL_RESTORE_SEQUENCE).toContain("\x1b[?1000l");
      expect(TERMINAL_RESTORE_SEQUENCE).toContain("\x1b[?1049l"); // 备用屏幕
      expect(TERMINAL_RESTORE_SEQUENCE).toContain("\x1b[?2004l"); // 括号粘贴
      expect(TERMINAL_RESTORE_SEQUENCE).toContain("\x1b[?25h"); // 光标
    });
    it("⑦ 非 TTY（管道/重定向）→ 不发送，不污染输出流（genpi --help | less 场景）", () => {
      expect(restoreTerminal({ isTTY: false, write: () => { throw new Error("不该写"); } })).toBe(false);
    });
    it("⑧ write 抛错（stdout 已断）→ 返回 false 不抛出", () => {
      expect(restoreTerminal({ isTTY: true, write: () => { throw new Error("EPIPE"); } })).toBe(false);
    });
  });

  describe("① crashLog", () => {
    it("⑨ 落盘 <home>/.genpi/logs/crash-*.log：argv + stack 完整", () => {
      const files: Record<string, string> = {};
      const dirs: string[] = [];
      const err = new Error("契约28验证错误");
      process.argv = ["node", "genpi", "fake-arg"];
      try {
        const ok = crashLog("uncaught", err, {
          home: "/virtual/home",
          mkdir: (d: string) => dirs.push(d),
          append: (p: string, content: string) => {
            files[p] = content;
          },
        });
        expect(ok).toBe(true);
        const path = Object.keys(files)[0];
        expect(path).toContain("/virtual/home/.genpi/logs/crash-");
        expect(path).toContain("-uncaught.log");
        expect(files[path]).toContain("fake-arg");
        expect(files[path]).toContain("契约28验证错误");
        expect(files[path]).toContain("at "); // stack
        expect(dirs).toEqual(["/virtual/home/.genpi/logs"]);
      } finally {
        process.argv = ["node", "genpi"];
      }
    });
    it("⑩ 落盘失败（fs 抛错）→ 返回 false，绝不向上抛（退出路径不许再炸）", () => {
      expect(
        crashLog("unhandled", new Error("x"), {
          home: "/virtual",
          mkdir: () => { throw new Error("EACCES"); },
          append: () => { throw new Error("unreachable"); },
        }),
      ).toBe(false);
    });
  });

  describe("④ 致命错误可见性：先恢复终端再打印，顺序不可反（2026-12-06 复盘）", () => {
    it("⑪ TTY：恢复序列先于报错写出——反序时报错画在备用屏幕里，随 ?1049l 一起被擦掉", () => {
      const events: string[] = [];
      const restored = restoreThenReport("boom", {
        isTTY: true,
        write: (s) => events.push(`stdout:${JSON.stringify(s)}`),
        report: (t) => events.push(`stderr:${t}`),
      });
      expect(restored).toBe(true);
      expect(events).toEqual([`stdout:${JSON.stringify(TERMINAL_RESTORE_SEQUENCE)}`, "stderr:boom"]);
    });
    it("⑫ 非 TTY（管道）：不发恢复序列，只打印（genpi … | less 不被污染）", () => {
      const reported: string[] = [];
      const restored = restoreThenReport("boom", {
        isTTY: false,
        write: () => { throw new Error("不该写"); },
        report: (t) => reported.push(t),
      });
      expect(restored).toBe(false);
      expect(reported).toEqual(["boom"]);
    });
    it("⑬ report 抛错（stderr 已断）→ 不向上抛，返回值仍如实反映是否已恢复", () => {
      expect(restoreThenReport("boom", { isTTY: true, write: () => {}, report: () => { throw new Error("EPIPE"); } })).toBe(true);
    });
  });

  describe("⑤ bin/genpi.mjs 退出路径（e2e：临时目录复制真实入口 + 桩 dist/cli.js，不碰真实 dist）", () => {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const safetyBuilt = join(repoRoot, "dist", "safety.js"); // 入口 import 的是构建产物，未构建则跳过
    /** 布局：<tmp>/bin/genpi.mjs（真实入口）+ <tmp>/dist/safety.js（真实产物）+ 可选桩 dist/cli.js；HOME 指向 tmp，crash 日志不落真实 ~/.genpi */
    function layout(cliStub?: string, withSrc = false) {
      const dir = mkdtempSync(join(tmpdir(), "genpi-bin-"));
      mkdirSync(join(dir, "bin"));
      mkdirSync(join(dir, "dist"), { recursive: true });
      copyFileSync(join(repoRoot, "bin", "genpi.mjs"), join(dir, "bin", "genpi.mjs"));
      copyFileSync(safetyBuilt, join(dir, "dist", "safety.js"));
      if (cliStub !== undefined) writeFileSync(join(dir, "dist", "cli.js"), cliStub);
      if (withSrc) mkdirSync(join(dir, "src"));
      const run = () =>
        spawnSync(process.execPath, [join(dir, "bin", "genpi.mjs")], { encoding: "utf8", env: { ...process.env, HOME: dir }, timeout: 20_000 });
      return { dir, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
    }
    it.skipIf(!existsSync(safetyBuilt))("⑮ main() 拒绝 → 退出码 1，stderr 可见报错原文（此前：备用屏幕内打印后即被擦掉）", () => {
      const l = layout(`export async function main() { throw new Error("reject boom"); }\n`);
      try {
        const r = l.run();
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("reject boom");
        expect(r.stderr).not.toContain("\x1b"); // 非 TTY 不发恢复序列
      } finally {
        l.cleanup();
      }
    });
    it.skipIf(!existsSync(safetyBuilt))("⑯ uncaughtException → 退出码 1，stderr 可见崩溃栈（此前只落盘、终端静默），crash 日志落 $HOME/.genpi/logs", () => {
      const l = layout(`export async function main() { setTimeout(() => { throw new Error("uncaught boom"); }, 50); return new Promise(() => {}); }\n`);
      try {
        const r = l.run();
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("uncaught boom");
        expect(r.stderr).toContain("at "); // 调用栈
        const logs = readdirSync(join(l.dir, ".genpi", "logs"));
        expect(logs.some((f) => /^crash-.*-uncaught\.log$/.test(f))).toBe(true);
      } finally {
        l.cleanup();
      }
    });
    it.skipIf(!existsSync(safetyBuilt))("⑰ dist/cli.js 缺失（tsup --clean 构建中途）→ 退出码 1，stderr 可见加载失败提示 + 修复指引", () => {
      const l = layout();
      try {
        const r = l.run();
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("构建产物加载失败");
        expect(r.stderr).toContain("npm run build");
      } finally {
        l.cleanup();
      }
    });
    it.skipIf(!existsSync(safetyBuilt))("⑱ 无 src/（npm 安装包 files 白名单不含 src）→ 过期守卫不得抛成静默退出；main 返回 0 即退出 0", () => {
      const l = layout(`export async function main() { return 0; }\n`);
      try {
        const r = l.run();
        expect(r.status).toBe(0);
        expect(r.stderr).toBe("");
        expect(existsSync(join(l.dir, ".genpi"))).toBe(false); // 未崩溃 → 未写 crash 日志
      } finally {
        l.cleanup();
      }
    });
  });
});
