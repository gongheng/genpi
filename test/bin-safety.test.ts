import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectDescendants, crashLog, isTuiStarted, killDescendants, markTuiStarted, pgrepChildren, resetTuiStarted, restoreTerminal, restoreTerminalIfNeeded, restoreThenReport, TERMINAL_RESTORE_SEQUENCE } from "../src/safety";

describe("进程安全层（契约 28：崩溃可观测 / 终端恢复 / 后代兜底清理）", () => {
  // ---- e2e 公共夹具：临时目录复制真实入口 + 桩 dist/cli.js，不碰真实 dist / ~/.genpi ----
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const safetyBuilt = join(repoRoot, "dist", "safety.js"); // 入口 import 的是构建产物，未构建则跳过
  /** 布局：<tmp>/bin/genpi.mjs（真实入口）+ <tmp>/dist/*.js（真实产物全部——safety.js 可能依赖 tsup 共享 chunk）+ 可选桩 dist/cli.js（undefined = 删除，模拟构建中途）；HOME 指向 tmp，crash 日志不落真实 ~/.genpi */
  function layout(cliStub?: string, withSrc = false) {
    const dir = mkdtempSync(join(tmpdir(), "genpi-bin-"));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "dist"), { recursive: true });
    copyFileSync(join(repoRoot, "bin", "genpi.mjs"), join(dir, "bin", "genpi.mjs"));
    for (const f of readdirSync(join(repoRoot, "dist"))) if (f.endsWith(".js")) copyFileSync(join(repoRoot, "dist", f), join(dir, "dist", f));
    if (cliStub !== undefined) writeFileSync(join(dir, "dist", "cli.js"), cliStub);
    else rmSync(join(dir, "dist", "cli.js"), { force: true });
    if (withSrc) mkdirSync(join(dir, "src"));
    const run = () =>
      spawnSync(process.execPath, [join(dir, "bin", "genpi.mjs")], { encoding: "utf8", env: { ...process.env, HOME: dir }, timeout: 20_000 });
    return { dir, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  /**
   * 伪终端跑命令并返回终端字节流（stdout 是 TTY，exit 兑底会真的写序列——普通管道 e2e 观测不到）。
   * macOS `script -q <log> cmd…`；Linux `script -qec "<cmd>" <log>`。stdin 给 /dev/null。
   */
  function runInPty(cmd: string[], home: string): Buffer {
    const ptyDir = mkdtempSync(join(tmpdir(), "genpi-pty-"));
    const log = join(ptyDir, "tty.log");
    const env = { ...process.env, HOME: home };
    if (process.platform === "darwin") {
      spawnSync("script", ["-q", log, ...cmd], { stdio: ["ignore", "ignore", "ignore"], env, timeout: 20_000 });
    } else {
      const quoted = cmd.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
      spawnSync("script", ["-qec", quoted, log], { stdio: ["ignore", "ignore", "ignore"], env, timeout: 20_000 });
    }
    const out = existsSync(log) ? readFileSync(log) : Buffer.alloc(0);
    rmSync(ptyDir, { recursive: true, force: true });
    return out;
  }
  const canPty = ["darwin", "linux"].includes(process.platform) && spawnSync("sh", ["-c", "command -v script"], { encoding: "utf8" }).status === 0;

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
        tuiStarted: true,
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
        tuiStarted: true,
        write: () => { throw new Error("不该写"); },
        report: (t) => reported.push(t),
      });
      expect(restored).toBe(false);
      expect(reported).toEqual(["boom"]);
    });
    it("⑬ report 抛错（stderr 已断）→ 不向上抛，返回值仍如实反映是否已恢复", () => {
      expect(restoreThenReport("boom", { isTTY: true, tuiStarted: true, write: () => {}, report: () => { throw new Error("EPIPE"); } })).toBe(true);
    });
  });

  describe("⑤ bin/genpi.mjs 退出路径（e2e：临时目录复制真实入口 + 桩 dist/cli.js，不碰真实 dist）", () => {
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

  describe("⑥ exit 兜底门：仅 TUI 接管过终端才发恢复序列（genpi --help 一闪即逝根因，2026-12-06）", () => {
    it("⑲ restoreTerminalIfNeeded：未接管 → no-op 不写；已接管 → 写恢复序列（TTY）", () => {
      const writes: string[] = [];
      expect(restoreTerminalIfNeeded({ isTTY: true, tuiStarted: false, write: (s) => writes.push(s) })).toBe(false);
      expect(writes).toEqual([]);
      expect(restoreTerminalIfNeeded({ isTTY: true, tuiStarted: true, write: (s) => writes.push(s) })).toBe(true);
      expect(writes).toEqual([TERMINAL_RESTORE_SEQUENCE]);
    });
    it("⑳ markTuiStarted / isTuiStarted：进程级标记（globalThis 共享，跨模块副本可见）", () => {
      try {
        expect(isTuiStarted()).toBe(false);
        markTuiStarted();
        expect(isTuiStarted()).toBe(true);
        expect(restoreTerminalIfNeeded({ isTTY: true, write: () => {} })).toBe(true); // 缺省读标记
        expect(restoreTerminalIfNeeded({ isTTY: false, write: () => { throw new Error("不该写"); } })).toBe(false); // 标记了但非 TTY 仍不写
      } finally {
        resetTuiStarted();
      }
      expect(isTuiStarted()).toBe(false);
    });
    it("㉑ restoreThenReport：TUI 未接管（TTY）→ 不发恢复序列，只打印——--help/启动前报错不得被 ?1049l 擦掉", () => {
      const events: string[] = [];
      expect(restoreThenReport("pre-tui boom", { isTTY: true, tuiStarted: false, write: (s) => events.push(`stdout:${JSON.stringify(s)}`), report: (t) => events.push(`stderr:${t}`) })).toBe(false);
      expect(events).toEqual(["stderr:pre-tui boom"]);
    });
  });

  describe("⑦ 伪终端复核（stdout 真是 TTY，exit 兜底会真的写序列）", () => {
    it.skipIf(!existsSync(safetyBuilt) || !canPty)("㉒ 真实 genpi --help：帮助文本之后零转义序列（此前跟 9 个含 ?1049l → Ghostty 擦屏）", () => {
      const home = mkdtempSync(join(tmpdir(), "genpi-home-"));
      try {
        const out = runInPty([process.execPath, join(repoRoot, "bin", "genpi.mjs"), "--help"], home);
        expect(out.toString("utf8")).toContain("genpi "); // 帮助首行
        expect(out.includes(0x1b)).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
    it.skipIf(!existsSync(safetyBuilt) || !canPty)("㉓ 桩：markTuiStarted 后进备用屏幕再抛错 → ?1049l 先于报错写出（可见且终端已恢复）", () => {
      const l = layout(`import { markTuiStarted } from "./safety.js";\nexport async function main() { markTuiStarted(); process.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[H"); throw new Error("TUI-BOOM"); }\n`);
      try {
        const out = runInPty([process.execPath, join(l.dir, "bin", "genpi.mjs")], l.dir);
        const s = out.toString("latin1");
        const iLeave = s.indexOf("\x1b[?1049l");
        const iErr = s.indexOf("TUI-BOOM");
        expect(s).toContain("\x1b[?1049h");
        expect(iLeave).toBeGreaterThanOrEqual(0);
        expect(iErr).toBeGreaterThan(iLeave);
      } finally {
        l.cleanup();
      }
    });
    it.skipIf(!existsSync(safetyBuilt) || !canPty)("㉔ 桩：TUI 未接管即抛错 → 报错可见且零转义序列（未配对 ?1049l 不得出现）", () => {
      const l = layout(`export async function main() { throw new Error("PRE-TUI-BOOM"); }\n`);
      try {
        const out = runInPty([process.execPath, join(l.dir, "bin", "genpi.mjs")], l.dir);
        expect(out.toString("utf8")).toContain("PRE-TUI-BOOM");
        expect(out.includes(0x1b)).toBe(false);
      } finally {
        l.cleanup();
      }
    });
  });

  describe("⑧ 用法错误与 SIGQUIT（2026-12-06 审查）", () => {
    const quitStub = `import { markTuiStarted } from "./safety.js";\nexport async function main() { markTuiStarted(); process.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[H"); setInterval(() => {}, 1000); setTimeout(() => process.kill(process.pid, "SIGQUIT"), 100); return new Promise(() => {}); }\n`;
    it.skipIf(!existsSync(safetyBuilt))("㉕ 真实入口：未知参数 / --resume 缺 id → exit 2 + 提示（用法错误先于凭证检查：HOME 无凭证亦然）", () => {
      const home = mkdtempSync(join(tmpdir(), "genpi-home-"));
      try {
        const env = { ...process.env, HOME: home };
        const r = spawnSync(process.execPath, [join(repoRoot, "bin", "genpi.mjs"), "--instal", "x"], { encoding: "utf8", env, timeout: 20_000 });
        expect(r.status).toBe(2);
        expect(r.stderr).toContain("未知参数：--instal x");
        const r2 = spawnSync(process.execPath, [join(repoRoot, "bin", "genpi.mjs"), "--resume"], { encoding: "utf8", env, timeout: 20_000 });
        expect(r2.status).toBe(2);
        expect(r2.stderr).toContain("--resume 需要 <runId>");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
    it.skipIf(!existsSync(safetyBuilt))("㉖ SIGQUIT：TUI 接管后 kill -QUIT → 以 131 退出、无多余输出（此前默认核心转储，exit 钩子不跑）", () => {
      const l = layout(quitStub);
      try {
        const r = l.run(); // 非 TTY：恢复序列 no-op，退出码可观测
        expect(r.status).toBe(131);
        expect(r.stderr).toBe("");
      } finally {
        l.cleanup();
      }
    });
    it.skipIf(!existsSync(safetyBuilt) || !canPty)("㉗ SIGQUIT 伪终端：退出前写出 ?1049l（终端已恢复，不停留在备用屏幕）", () => {
      const l = layout(quitStub);
      try {
        const out = runInPty([process.execPath, join(l.dir, "bin", "genpi.mjs")], l.dir);
        expect(out.includes("\x1b[?1049h")).toBe(true);
        expect(out.includes("\x1b[?1049l")).toBe(true);
      } finally {
        l.cleanup();
      }
    });
  });
});
