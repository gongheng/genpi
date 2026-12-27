// 原型死链校验（v0.5）：PROTOTYPE 产物机器校验的纯函数面——死链/绝对路径/入口缺失
import { describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractHtmlRefs, pageLinkDefects, prototypeLinkDefect, refNeedsLocalCheck } from "../src/engine/prototype";

function mkProto(pages: Record<string, string>): string {
  const dir = join(tmpdir(), `genpi-proto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  for (const [name, html] of Object.entries(pages)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), html);
  }
  return dir;
}

describe("原型死链校验（PROTOTYPE 产物机器校验）", () => {
  it("① extractHtmlRefs/refNeedsLocalCheck：href+src 全取；外链/锚点/协议跳过", () => {
    expect(extractHtmlRefs('<a href="login.html">x</a><img src="img/logo.svg"><link href="https://cdn.tailwindcss.com">'))
      .toEqual(["login.html", "img/logo.svg", "https://cdn.tailwindcss.com"]);
    expect(refNeedsLocalCheck("login.html")).toBe(true);
    expect(refNeedsLocalCheck("#top")).toBe(false);
    expect(refNeedsLocalCheck("https://fonts.googleapis.com/x.css")).toBe(false);
    expect(refNeedsLocalCheck("//cdn.example.com/x.js")).toBe(false);
    expect(refNeedsLocalCheck("mailto:a@b.c")).toBe(false);
    expect(refNeedsLocalCheck("data:image/png;base64,xx")).toBe(false);
  });

  it("② 死链/绝对路径/查询串剥离；子目录相对解析", () => {
    const dir = mkProto({
      "index.html": '<a href="login.html">登录</a><a href="missing.html">断</a><a href="/absolute.html">绝</a><a href="sub/detail.html?from=idx">详</a>',
      "login.html": '<img src="./img/logo.svg">',
      "img/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
      "sub/detail.html": '<a href="../index.html">回</a>',
    });
    const d1 = pageLinkDefects(join(dir, "index.html"), '<a href="login.html">登录</a><a href="missing.html">断</a><a href="/absolute.html">绝</a><a href="sub/detail.html?from=idx">详</a>');
    expect(d1).toHaveLength(2);
    expect(d1[0]).toContain("missing.html");
    expect(d1[1]).toContain("绝对路径");
    expect(pageLinkDefects(join(dir, "login.html"), '<img src="./img/logo.svg">')).toHaveLength(0); // 本地相对引用文件存在 → 通过
    expect(pageLinkDefects(join(dir, "sub/detail.html"), '<a href="../index.html">回</a>')).toHaveLength(0); // ../ 上溯解析（仍在原型目录内）
    void dir;
  });

  it("③ prototypeLinkDefect：入口缺失/空入口/单页/多页通过/死链汇总", () => {
    const dir = mkProto({ "index.html": "<html>只此一页</html>" });
    expect(prototypeLinkDefect(dir)).toContain("只有入口页"); // 单页 = 页面结构节没兑现
    rmSync(dir, { recursive: true, force: true });

    const empty = mkProto({ "index.html": "  \n" });
    expect(prototypeLinkDefect(empty)).toContain("为空");
    rmSync(empty, { recursive: true, force: true });

    const missing = join(tmpdir(), `genpi-proto-none-${Date.now()}`);
    expect(prototypeLinkDefect(missing)).toContain("缺失");

    const good = mkProto({
      "index.html": '<a href="login.html">登录</a><a href="detail.html">详情</a>',
      "login.html": '<a href="index.html">回</a>',
      "detail.html": '<a href="index.html">回</a><img src="https://picsum.photos/200">',
    });
    expect(prototypeLinkDefect(good)).toBeNull(); // 多页 + 链接全通 + 外链跳过
    rmSync(good, { recursive: true, force: true });

    const broken = mkProto({
      "index.html": '<a href="login.html">登录</a>',
      "login.html": '<a href="nope.html">断</a>',
    });
    expect(prototypeLinkDefect(broken)).toContain('死链 "nope.html"');
    rmSync(broken, { recursive: true, force: true });
  });
});
