import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { collectDescendants, crashLog, killDescendants, pgrepChildren, restoreTerminal, TERMINAL_RESTORE_SEQUENCE } from "../src/safety";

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
});
