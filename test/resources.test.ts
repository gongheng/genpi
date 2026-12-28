import { describe, expect, it } from "vitest";
import { createResourceProvider } from "../src/resources";
import type { StateId } from "../src/types";

describe("resources", () => {
  it("② preamble 非空且含三约束层", () => {
    const p = createResourceProvider().preamble();
    expect(p).toContain("安全操作");
    expect(p).toContain("简单优先");
    expect(p).toContain("外科手术式");
  });

  it("③ IMPLEMENT/FIX 含 git 纪律，RESEARCH 不含", () => {
    const rp = createResourceProvider();
    expect(rp.byState("IMPLEMENT").join("")).toContain("git 工作流纪律");
    expect(rp.byState("FIX").join("")).toContain("git 工作流纪律");
    expect(rp.byState("RESEARCH").join("")).not.toContain("git 工作流纪律");
  });

  it("④ PRD 方法论装载（契约 22）：用户故事/验收标准/非目标齐备", () => {
    const rp = createResourceProvider();
    const text = rp.byState("PRD").join("");
    expect(text).toContain("用户故事");
    expect(text).toContain("验收标准");
    expect(text).toContain("非目标");
  });

  it("⑤ ops 方法论（契约 30）：EXECUTE 注入 ops.md——先核对后动手、-d 纪律、本地先于远端删除", () => {
    const rp = createResourceProvider();
    const text = rp.byState("EXECUTE").join("");
    expect(text).toContain("核对");
    expect(text).toContain("-d");
    expect(text).toContain("先于远端分支删除");
  });
});
