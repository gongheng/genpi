// 进程安全层（契约 28，自审 2026-12-02）：bin/genpi.mjs 引用的可测试核心。
// 三件事：①崩溃可观测性 ②终端模式恢复 ③后代进程兜底清理。纯函数 + 可注入依赖
// （fs/spawn/kill/write），生产包装与测试注入共用同一实现（契约测试 test/bin-safety.test.ts）。
import { appendFileSync, mkdirSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

/** 生产依赖：pgrep -P 枚举直接子进程（stdout 为 pid 列表；失败返回空——pgrep 缺失不致命）。 */
export function pgrepChildren(pid: number): number[] {
  try {
    return (spawnSync("pgrep", ["-P", String(pid)], { timeout: 3000 }).stdout?.toString() ?? "")
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

/** crashLog 依赖注入面（测试用）。 */
export interface CrashLogDeps {
  home?: string;
  mkdir?: (dir: string, options?: { recursive?: boolean }) => void;
  append?: (path: string, content: string) => void;
}

/**
 * ① 崩溃日志：落盘 <home>/.genpi/logs/crash-<ts>-<kind>.log（argv + stack）。
 * 当晚两次 V8 OOM abort 只留下 .ips 无 JS 栈——uncaught/unhandled 能捕的必须先留证据。
 * 只追加不抛错（落盘失败不影响退出路径）。返回是否落盘成功。
 */
export function crashLog(kind: string, err: unknown, deps: CrashLogDeps = {}): boolean {
  const home = deps.home ?? process.env.HOME ?? ".";
  const mkdir = deps.mkdir ?? mkdirSync;
  const append = deps.append ?? appendFileSync;
  try {
    const dir = join(home, ".genpi", "logs");
    mkdir(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    append(
      join(dir, `crash-${ts}-${kind}.log`),
      `${new Date().toISOString()} [${kind}] argv=${JSON.stringify(process.argv.slice(2))}\n${err instanceof Error ? err.stack : String(err)}\n\n`,
    );
    return true;
  } catch {
    return false;
  }
}

/** ② 终端模式恢复序列：关任意移动鼠标上报(?1003l)/点击(?1000l)/kitty 弹栈(<u)/同步输出(?2026l)/括号粘贴(?2004l)/备用屏幕(1049l) + 复位。幂等。 */
export const TERMINAL_RESTORE_SEQUENCE =
  "\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[<u\x1b[?2026l\x1b[?2004l\x1b[?1049l\x1b[0m";

/** restoreTerminal 依赖注入面（测试用）。 */
export interface RestoreTerminalDeps {
  isTTY?: boolean;
  write?: (s: string) => void;
  /** 覆盖「TUI 已接管终端」判定（测试用）；缺省读进程级标记 isTuiStarted()。 */
  tuiStarted?: boolean;
}

/**
 * ② 终端模式恢复：TUI 异常退出后鼠标追踪/kitty 键盘/备用屏幕残留是「崩溃后满屏乱码、
 * 终端不可用」的直接来源（一动鼠标就刷 ESC[<…M）。序列幂等，重复发无害。
 * 仅 TTY 发送——非 TTY（管道/重定向，如 genpi --help | less）不得污染输出流。
 * write 抛错（stdout 已断）返回 false 不抛出。
 */
export function restoreTerminal(deps: RestoreTerminalDeps = {}): boolean {
  const isTTY = deps.isTTY ?? process.stdout.isTTY;
  const write = deps.write ?? ((s: string) => process.stdout.write(s));
  if (!isTTY) return false;
  try {
    write(TERMINAL_RESTORE_SEQUENCE);
    return true;
  } catch {
    return false;
  }
}

/** 「TUI 已接管终端」进程级标记。经 globalThis 共享：tsup 多入口下 cli.js 与 safety.js 可能各持一份模块实例，模块级变量不互通。 */
const TUI_STARTED = Symbol.for("genpi.tuiStarted");

/**
 * 由 runTui 在把终端交给 pi（InteractiveMode.run）之前标记——自此退出兜底才发恢复序列。
 * 必须尽量晚：此前任何失败（import/装配/凭证）都不得触发 ?1049l。
 */
export function markTuiStarted(): void {
  (globalThis as Record<symbol, unknown>)[TUI_STARTED] = true;
}

/** 测试隔离用：清除标记。生产代码不调用。 */
export function resetTuiStarted(): void {
  (globalThis as Record<symbol, unknown>)[TUI_STARTED] = false;
}

/** TUI 是否接管过终端（备用屏幕/鼠标/kitty 等模式已被改变）。 */
export function isTuiStarted(): boolean {
  return (globalThis as Record<symbol, unknown>)[TUI_STARTED] === true;
}

/**
 * ②' exit 兜底 / 错误报告专用：仅当 TUI 接管过终端才发恢复序列，否则 no-op。
 * 未配对的 ?1049l（从未 ?1049h）在 Ghostty 上会把当前屏幕擦掉——`genpi --help` 的帮助文本
 * 因此一闪即逝（2026-12-06 实测：帮助文本后跟 9 个转义序列，含 ?1049l）。
 * --version/--help/clean/list/install 与 TUI 启动前的任何报错都不得发恢复序列。
 */
export function restoreTerminalIfNeeded(deps: RestoreTerminalDeps = {}): boolean {
  return (deps.tuiStarted ?? isTuiStarted()) ? restoreTerminal(deps) : false;
}

/** restoreThenReport 依赖注入面（测试用）。 */
export interface RestoreThenReportDeps extends RestoreTerminalDeps {
  report?: (text: string) => void;
}

/**
 * ④ 致命错误可见性：先恢复终端，再打印报错——顺序不可反。
 * TUI 已进入备用屏幕（?1049h）时若先打印再恢复，报错画在备用屏幕里，随后 ?1049l 一发就随备用屏幕
 * 一起消失——用户只看到「清屏后回到提示符」，不知道 genpi 为何退出（2026-12-06 复盘）。
 * 恢复走 restoreTerminalIfNeeded：非 TTY 或 TUI 未接管时为 no-op，只剩打印（未配对的 ?1049l 会擦屏）。
 * 默认 reporter 直写 fd 2（同步，process.exit 不截断），fd 2 不可用时退回 console.error；
 * report 抛错不向上冒泡（退出路径不许再炸）。返回是否发送了恢复序列。
 */
export function restoreThenReport(text: string, deps: RestoreThenReportDeps = {}): boolean {
  const restored = restoreTerminalIfNeeded(deps);
  try {
    (deps.report ??
      ((t) => {
        try {
          writeSync(2, `${t}\n`);
        } catch {
          console.error(t);
        }
      }))(text);
  } catch {
    /* stderr 已断——证据已在 crash 日志，不再抛 */
  }
  return restored;
}

/**
 * ③ 递归枚举存活后代（纯遍历，不杀）：含孙辈（LSP 链 typescript-language-server → tsserver 形态）。
 * 只认「此刻仍挂在 rootPid 进程树下」的 pid——不会误伤复用 pid 的无关进程；环形数据不死循环。
 */
export function collectDescendants(rootPid: number, listChildren: (pid: number) => number[] = pgrepChildren): number[] {
  const seen = new Set<number>([rootPid]);
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    for (const child of listChildren(pid)) {
      if (!seen.has(child)) {
        seen.add(child);
        stack.push(child);
      }
    }
  }
  seen.delete(rootPid);
  return [...seen];
}

/** killDescendants 依赖注入面（测试用）。 */
export interface KillDescendantsDeps {
  listChildren?: (pid: number) => number[];
  kill?: (pid: number, signal: string) => void;
}

/**
 * ③ 后代兜底清理：SIGKILL 全部存活后代，返回杀掉的个数。pi-lens 的 LSP 链
 * （typescript-language-server + tsserver，~900MB）在非优雅退出时孤儿化（实测 SIGKILL 后
 * 10 分钟仍存活，连续崩溃逐次堆积）——正常退出时 pi 的 dispose 已清洁关闭 LSP，此处为
 * 无害 no-op 兜底。个别 kill 抛错（已退出/无权限）跳过不中断。
 */
export function killDescendants(rootPid: number, deps: KillDescendantsDeps = {}): number {
  const listChildren = deps.listChildren ?? pgrepChildren;
  const kill = deps.kill ?? ((pid: number, signal: string) => process.kill(pid, signal as NodeJS.Signals));
  let killed = 0;
  for (const pid of collectDescendants(rootPid, listChildren)) {
    try {
      kill(pid, "SIGKILL");
      killed += 1;
    } catch {
      /* 已退出或无权限——正常 */
    }
  }
  return killed;
}
