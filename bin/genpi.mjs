#!/usr/bin/env node
// 过期守卫：genpi（npm link）运行的是 dist/ 构建产物——源码修复后未重建会静默运行旧代码
// （曾致 T21 欢迎重复修复 5 小时未达运行时）。src 比 dist 新即警告，不阻塞执行。
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// ---------- 进程安全层（自审 2026-12-02，契约 28） ----------
// 实现在 src/safety.ts（纯函数 + 可注入依赖，契约测试 test/bin-safety.test.ts），随构建进 dist：
// ① 崩溃可观测性：uncaught/unhandled 落盘 ~/.genpi/logs/crash-*.log（argv + stack）——
//    当晚两次 V8 OOM abort 只留下 .ips 无 JS 栈，此后再发即有证据。
// ② 终端模式恢复：鼠标追踪（?1003h 任意移动上报）/kitty 键盘/备用屏幕残留是
//    「崩溃后满屏乱码、终端不可用」的直接来源；序列幂等，仅 TTY 发送（管道不污染）。
// ③ 后代兜底清理：pi-lens 的 LSP 链（typescript-language-server + tsserver，~900MB）
//    非优雅退出时孤儿化（实测 SIGKILL 后 10 分钟仍存活，连续崩溃逐次堆积）；递归含孙辈。
// 退出统一兜底覆盖：正常退出 / process.exit / SIGTERM(pi 优雅处理后) / uncaughtException。
// 注：SIGTERM/SIGHUP 由 pi 自带优雅处理（含扩展 dispose），此处不抢占；V8 abort 无钩子可跑，
// 是唯一残留缺口（文档化于 README 故障排查）。
import { crashLog, killDescendants, restoreTerminal } from "../dist/safety.js";

process.on("exit", () => {
  restoreTerminal();
  killDescendants(process.pid);
});
process.on("uncaughtException", (err) => {
  crashLog("uncaught", err);
  process.exit(1); // 触发 exit 兜底（终端恢复 + 后代清理）
});
process.on("unhandledRejection", (err) => {
  crashLog("unhandled", err); // 只记录不退出：非致命，交由上层处理
});

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distEntry = join(root, "dist", "cli.js");
if (existsSync(distEntry)) {
  const built = statSync(distEntry).mtimeMs;
  const stale = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|md)$/.test(name) && statSync(p).mtimeMs > built) stale.push(p);
    }
  })(join(root, "src"));
  if (stale.length > 0) {
    console.warn(`⚠ 源码比构建新（${stale.length} 个文件）——genpi 正在运行旧代码，请先执行: npm run build`);
  }
}

const { main } = await import("../dist/cli.js");
main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
