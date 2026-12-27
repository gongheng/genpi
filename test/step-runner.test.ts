import { describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashExecResult, cachedServices, checkArtifacts, composePrompt, createPiStepRunner, crossCheckEvidence, extractQuestions, masksExitCode, parseResult, setSessionFactoryForTest, submitResultToStepResult, toolDetail, type SessionLike } from "../src/agent/step-runner";
import type { CommandEvidence, StepSpec } from "../src/types";

function fakeSession(finalText: string, opts: { deltas?: string[]; id?: string; streamEvents?: { type: string; delta?: string; toolCall?: { name?: string; arguments?: unknown } }[]; toolEvents?: unknown[] } = {}): SessionLike {
  const subs: ((e: unknown) => void)[] = [];
  const prompts: string[] = [];
  let disposed = false;
  return {
    id: opts.id,
    async prompt(text: string) {
      prompts.push(text);
      for (const d of opts.deltas ?? []) for (const s of subs) s({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: d } });
      for (const ev of opts.streamEvents ?? []) for (const s of subs) s({ type: "message_update", assistantMessageEvent: ev });
      for (const ev of opts.toolEvents ?? []) for (const s of subs) s(ev);
    },
    subscribe(cb) {
      subs.push(cb);
      return () => void subs.splice(subs.indexOf(cb), 1);
    },
    getLastAssistantText: () => finalText,
    dispose: () => {
      disposed = true;
    },
    // 测试钩子
    ...({ prompts, get disposed() { return disposed; } } as object),
  } as SessionLike;
}

const spec: StepSpec = {
  state: "DESIGN",
  instruction: "# 状态任务：写 design.md\n# 需求：定时发布",
  methodology: ["方法论:DESIGN"],
  preamble: "常驻约束",
  workingDir: "/tmp/blog",
};

describe("step-runner", () => {
  it("① 事件转发（text_delta→step 流）与 ❓ 问题识别", async () => {
    const s = fakeSession("❓ 时区按什么算？\n已完成\n```yaml\nok: true\nsummary: 设计完成\nartifacts: []\nevidence: []\n```", { deltas: ["正在", "写设计"] });
    setSessionFactoryForTest(async () => s);
    try {
      const events: { type: string; delta?: string; text?: string }[] = [];
      const result = await createPiStepRunner().run(spec, (e) => events.push(e as { type: string; delta?: string }));
      expect(events).toContainEqual({ type: "text", delta: "正在" });
      expect(events).toContainEqual({ type: "text", delta: "写设计" });
      expect(events).toContainEqual({ type: "question", text: "时区按什么算？" });
      expect(result.ok).toBe(true);
      expect(extractQuestions("❓ A?\n❓B?")).toEqual(["A?", "B?"]);
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("①b T40 块提取：❓ 引导句吸收紧跟的模板/选项列表（多行问题体）", () => {
    // 用户实报场景：勾选模板写在引导句下方
    const tmpl = [
      "❓ 请按以下模板勾选回复（默认即推荐值，不同意处改掉即可）：",
      "- [ ] 技术栈：TypeScript + React",
      "- [x] 部署：Vercel",
      "2. 数据库：Postgres",
      "",
      "- [ ] 预算：500 元以内", // 松散列表：空行分隔的列表项继续吸收
      "",
      "以上齐备即进入下一阶段。", // 非列表行：吸收终止
    ].join("\n");
    expect(extractQuestions(tmpl)).toEqual([
      ["请按以下模板勾选回复（默认即推荐值，不同意处改掉即可）：", "- [ ] 技术栈：TypeScript + React", "- [x] 部署：Vercel", "2. 数据库：Postgres", "- [ ] 预算：500 元以内"].join("\n"),
    ]);
    // 引导句后直接普通段落：只取 ❓ 行
    expect(extractQuestions("❓ 时区按什么算？\n普通叙述段落")).toEqual(["时区按什么算？"]);
    // 非问题区的普通列表不被吸收（吸收仅从 ❓ 行开始）；多问题各自成块
    const multi = ["背景：", "- 普通列表", "", "❓ 选 A 还是 B？", "1. A", "2. B", "", "❓ 预算多少？"].join("\n");
    expect(extractQuestions(multi)).toEqual(["选 A 还是 B？\n1. A\n2. B", "预算多少？"]);
  });

  it("② yaml 块解析：evidence/artifacts 结构化", () => {
    const r = parseResult(
      "正文\n```yaml\nok: true\nsummary: 验证通过\nartifacts: [\"design.md\", \"tasks.md\"]\nevidence:\n  - command: npm test\n    exitCode: 0\n    outputTail: 3 passed\n  - command: npm run build\n    exitCode: 1\n    outputTail: error TS123\n```\n后记",
    );
    expect(r.ok).toBe(true);
    expect(r.summary).toBe("验证通过");
    expect(r.artifacts).toEqual(["design.md", "tasks.md"]);
    expect(r.evidence).toHaveLength(2);
    expect(r.evidence[0]).toEqual({ command: "npm test", exitCode: 0, outputTail: "3 passed" });
    expect(r.evidence[1].exitCode).toBe(1);
  });

  it("③ 解析失败降级：不抛异常，ok=false 带截断摘要", () => {
    const r = parseResult("模型没有输出结果块");
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("无法解析结果块");
    expect(r.evidence).toEqual([]);
  });

  it("④ prompt 组装含 preamble/方法论/任务/输出要求", () => {
    const p = composePrompt(spec);
    expect(p).toContain("常驻约束");
    expect(p).toContain("方法论:DESIGN");
    expect(p).toContain("# 状态任务：写 design.md");
    expect(p).toContain("ok: true");
  });

  it("⑤ thinking/toolcall 事件转发 + toolDetail 人读摘要", async () => {
    const s = fakeSession("完成\n```yaml\nok: true\nsummary: s\nartifacts: []\nevidence: []\n```", {
      streamEvents: [
        { type: "thinking_delta", delta: "先看现状" },
        { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "npm test" } } },
        { type: "toolcall_end", toolCall: { name: "write", arguments: { path: "src/a.ts" } } },
      ],
    });
    setSessionFactoryForTest(async () => s);
    try {
      const events: { type: string; delta?: string; name?: string; detail?: string }[] = [];
      await createPiStepRunner().run(spec, (e) => events.push(e as { type: string; delta?: string }));
      expect(events).toContainEqual({ type: "thinking", delta: "先看现状" });
      expect(events).toContainEqual({ type: "tool", name: "bash", detail: "npm test" });
      expect(events).toContainEqual({ type: "tool", name: "write", detail: "src/a.ts" });
      expect(toolDetail({ command: "a".repeat(100) })).toHaveLength(81);
      expect(toolDetail({ foo: "bar" })).toBe('{"foo":"bar"}');
      expect(toolDetail(null)).toBe("");
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("⑥ abort：session.abort 被调后 prompt 拒绝 → aborted 结果（不扣 budget 语义由引擎消费）", async () => {
    let rejectPrompt: ((e: Error) => void) | null = null;
    const s: SessionLike = {
      async prompt() {
        await new Promise<void>((_, rej) => {
          rejectPrompt = rej; // 挂起，abort 时拒绝（模拟真实 session.abort）
        });
        throw new Error("unreachable");
      },
      subscribe: () => () => {},
      getLastAssistantText: () => "",
      dispose: () => {},
      abort: () => {
        rejectPrompt?.(new Error("aborted"));
      },
    };
    setSessionFactoryForTest(async () => s);
    try {
      const runner = createPiStepRunner();
      const p = runner.run(spec, () => {});
      await new Promise((r) => setTimeout(r, 10)); // 等 session 就位
      runner.abort?.();
      const result = await p;
      expect(result.aborted).toBe(true);
      expect(result.ok).toBe(false);
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("⑦ 角色模型（契约 16）：implementer/reviewer 传入工厂，无角色跟随交互会话 /model", async () => {
    const seen: (string | undefined)[] = [];
    setSessionFactoryForTest(async (o) => {
      seen.push(o.model);
      return fakeSession("完成\n```yaml\nok: true\nsummary: s\nartifacts: []\nevidence: []\n```", { toolEvents: bashToolEvents("npm test", 0) });
    });
    try {
      const runner = createPiStepRunner({
        models: { implementer: "prov/impl-model", reviewer: "prov/review-model" },
        defaultModel: () => "prov/interactive-model",
      });
      await runner.run({ ...spec, state: "IMPLEMENT", role: "implementer" }, () => {});
      await runner.run({ ...spec, state: "REVIEW", role: "reviewer" }, () => {});
      await runner.run(spec, () => {}); // 无角色→跟随交互会话 /model
      expect(seen[0]).toBe("prov/impl-model");
      expect(seen[1]).toBe("prov/review-model");
      expect(seen[2]).toBe("prov/interactive-model"); // 跟随 /model（优先于 opts.model）
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("⑧ 证据机器交叉校验（契约 4）：伪造 exitCode / VERIFY 无真实执行 → fail", async () => {
    // 纯函数：自报与真实不符
    const claimed: CommandEvidence[] = [{ command: "npm test", exitCode: 0, outputTail: "" }];
    const real: CommandEvidence[] = [{ command: "npm test", exitCode: 1, outputTail: "1 failed" }];
    expect(crossCheckEvidence(claimed, real, "VERIFY").ok).toBe(false);
    expect(crossCheckEvidence(claimed, [{ command: "npm test", exitCode: 0, outputTail: "" }], "VERIFY").ok).toBe(true);
    // VERIFY 自报无真实对应 → fail；非验证态放行
    expect(crossCheckEvidence(claimed, [], "VERIFY").ok).toBe(false);
    expect(crossCheckEvidence(claimed, [], "DESIGN").ok).toBe(true);
    // 集成：真实 exit 1 但自报 0 → ok=false
    const s = fakeSession("完成\n```yaml\nok: true\nsummary: 验证通过\nartifacts: []\nevidence:\n  - command: npm test\n    exitCode: 0\n    outputTail: ok\n```", {
      toolEvents: bashToolEvents("npm test", 1, "1 failed"),
    });
    setSessionFactoryForTest(async () => s);
    try {
      const result = await createPiStepRunner().run({ ...spec, state: "VERIFY" }, () => {});
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("证据与真实执行不符");
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("⑧b v3 段落级匹配：自报裸命令与真实 `cd X && cmd` 链对应（链整体退出码比对）；pinned 同理", () => {
    const claimed: CommandEvidence[] = [{ command: "cat hello.txt", exitCode: 0, outputTail: "" }];
    const real: CommandEvidence[] = [{ command: "cd /tmp/repo && cat hello.txt", exitCode: 0, outputTail: "" }];
    expect(crossCheckEvidence(claimed, real, "VERIFY").ok).toBe(true); // 段相等→对应执行
    // 链整体失败但自报 0 → 仍 mismatch（伪造拦截不放松）
    const realFail: CommandEvidence[] = [{ command: "cd /nope && cat hello.txt", exitCode: 1, outputTail: "no such" }];
    expect(crossCheckEvidence(claimed, realFail, "VERIFY").ok).toBe(false);
    // 完全无关命令 → 无法复核
    expect(crossCheckEvidence(claimed, [{ command: "ls -la", exitCode: 0, outputTail: "" }], "VERIFY").ok).toBe(false);
    // pinned：模型加了 cd 前缀执行也算真实执行
    const realP: CommandEvidence[] = [{ command: "cd /repo && npm test", exitCode: 0, outputTail: "" }];
    expect(crossCheckEvidence([], realP, "VERIFY", ["npm test"]).ok).toBe(true);
  });

  it("⑧c 同命令多跑取最近一次（契约 4 注释既定）：先红后绿自报绿 → pass；先绿后红自报绿 → fail；pinned 同理", () => {
    const run = (exitCode: number): CommandEvidence => ({ command: "npm test", exitCode, outputTail: "" });
    // 合法：步内先红（1）、修好后再跑绿（0），自报最近一次 0
    expect(crossCheckEvidence([run(0)], [run(1), run(1), run(0)], "VERIFY").ok).toBe(true);
    // 伪造：先绿（0）后跑坏（1）却自报 0
    const forged = crossCheckEvidence([run(0)], [run(0), run(1)], "VERIFY");
    expect(forged.ok).toBe(false);
    expect(forged.note).toContain("证据与真实执行不符");
    // pinned：先红后绿 → 过；先绿后红 → 未通过
    expect(crossCheckEvidence([], [run(1), run(0)], "VERIFY", ["npm test"]).ok).toBe(true);
    expect(crossCheckEvidence([], [run(0), run(1)], "VERIFY", ["npm test"]).ok).toBe(false);
  });

  it("⑩ 恒真式/平凡命令识别（A1① + 证据强制 II：拒掩错复合与平凡命令，放行 pipefail 管道与不掩错构造）", () => {
    const deny = [
      "npm test || true",
      "npm test; echo ok",
      "npm test | tee log",
      "echo $(date)",
      "echo `date`",
      "! npm test",
      "npm test &",
      "npm test\nnpm test2",
      "set -o pipefail && npm test || echo fail", // pipefail 前缀不救 ||：仍拒
      "set -o pipefail; npm test | tail -5", // ; 分隔仍拒
      // 平凡命令：恒 exit 0，验收语义为空
      "true",
      ":",
      "pwd",
      "exit 0",
      "echo ok",
      "echo \"构建成功\"",
      // v2 管道末段恒 0 变换器：掩上游失败仍拒（E2E 反馈：断言式管道放行，变换器管道拒）
      "npm test | head -5",
      "cat f.txt | sort",
      "npm test 2>&1 | wc -l",
      // v3：非 test/[ 包裹的 $() 仍拒（结果被忽略/回显）
      'echo "$(cat f)"',
      'npm test && echo "$(date)"',
    ];
    for (const c of deny) expect(masksExitCode(c), c).toBe(true);
    const allow = [
      "npm test",
      "npm test && echo ok",
      "npm test 2>&1",
      "npm test > log.txt",
      "cd sub && npm test",
      "npm test -- --filter=a",
      // 管道 + pipefail 前缀：退出码取最右非零，长输出截断不再一刀切
      "set -o pipefail && npm test 2>&1 | tail -50",
      "set -o pipefail && cat a.txt | grep -c foo",
      // v2 末段断言管道：exit code 有意义——E2E 实测模型自然写法，v1 一刀切致 VERIFY 死亡螺旋
      "cat hello.txt | grep -q \"hello genpi e2e\"",
      "diff a.txt b.txt | jq -e .",
      "echo hi | grep -q hi", // 末段 grep 断言：放行（echo 在管道头部无妨）
      "cat log | awk '/ERROR/{found=1} END{exit !found}'",
      // v3：test/[ 包裹的 $() 是合法内容断言（替换失败传染为断言失败）
      'test "$(cat hello.txt)" = "hello genpi e2e"',
      '[ "$(cat f)" = "expected" ]',
    ];
    for (const c of allow) expect(masksExitCode(c), c).toBe(false);
  });

  it("⑪ T38/A1① VERIFY 自报复合命令拒绝：`npm test || true` 骗不过交叉校验；非验证态放行", () => {
    const claimed: CommandEvidence[] = [{ command: "npm test || true", exitCode: 0, outputTail: "" }];
    const real: CommandEvidence[] = [{ command: "npm test || true", exitCode: 0, outputTail: "" }];
    const v = crossCheckEvidence(claimed, real, "VERIFY");
    expect(v.ok).toBe(false);
    expect(v.note).toContain("恒真式");
    expect(crossCheckEvidence(claimed, real, "DESIGN").ok).toBe(true); // 非验证态证据仅参考
  });

  it("⑫ T38/A1② pinned 验收命令覆盖强制：未执行/未通过/齐全三种情形", () => {
    const pinned = ["node test.js"];
    // 未真实执行 → fail
    expect(crossCheckEvidence([], [], "VERIFY", pinned).ok).toBe(false);
    // 真实执行但 exit 1 → fail（未通过）
    const failed = crossCheckEvidence([{ command: "node test.js", exitCode: 1, outputTail: "" }], [{ command: "node test.js", exitCode: 1, outputTail: "" }], "VERIFY", pinned);
    expect(failed.ok).toBe(false);
    expect(failed.note).toContain("未通过");
    // 齐全且 exit 0 → pass
    const good = crossCheckEvidence([{ command: "node test.js", exitCode: 0, outputTail: "" }], [{ command: "node test.js", exitCode: 0, outputTail: "" }], "VERIFY", pinned);
    expect(good.ok).toBe(true);
  });

  it("⑬ checkArtifacts：自报产物在解析根下存在且非空才放行（绝对/相对路径；空文件多为写入失败残留）", () => {
    const root = join(tmpdir(), `genpi-t38-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(root, "run"), { recursive: true });
    writeFileSync(join(root, "run", "design.md"), "# 设计");
    writeFileSync(join(root, "run", "empty.md"), ""); // 空文件：存在但无内容
    try {
      expect(checkArtifacts(["design.md"], [join(root, "run")]).ok).toBe(true);
      expect(checkArtifacts(["missing.md"], [join(root, "run")]).ok).toBe(false);
      expect(checkArtifacts(["empty.md"], [join(root, "run")]).ok).toBe(false); // 非空补强
      expect(checkArtifacts([join(root, "run", "design.md")], []).ok).toBe(true); // 绝对路径直接查
      expect(checkArtifacts(["empty.md"], [join(root, "run")]).note).toContain("不存在或为空");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("⑭ T38 集成：自报产物不存在 → step fail；存在 → pass 且携带 usage（D6 聚合）", async () => {
    const root = join(tmpdir(), `genpi-t38b-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(root, "run"), { recursive: true });
    const yaml = "```yaml\nok: true\nsummary: 完成\nartifacts:\n  - design.md\nevidence: []\n```";
    const usageEvents = [
      { type: "message_end", message: { role: "assistant", usage: { input: 1000, output: 200 } } },
      { type: "message_end", message: { role: "assistant", usage: { input: 500, output: 100 } } },
    ];
    try {
      const missing = fakeSession(yaml, { toolEvents: usageEvents });
      setSessionFactoryForTest(async () => missing);
      let result = await createPiStepRunner().run({ ...spec, artifactRoots: [join(root, "run")] }, () => {});
      expect(result.ok).toBe(false);
      expect(result.summary).toContain("自报产物不存在");
      expect(result.usage).toEqual({ input: 1500, output: 300 }); // 校验失败也聚合用量（失败重跑也是成本）

      writeFileSync(join(root, "run", "design.md"), "# 设计");
      const present = fakeSession(yaml, { toolEvents: usageEvents });
      setSessionFactoryForTest(async () => present);
      result = await createPiStepRunner().run({ ...spec, artifactRoots: [join(root, "run")] }, () => {});
      expect(result.ok).toBe(true);
      expect(result.usage).toEqual({ input: 1500, output: 300 });
    } finally {
      setSessionFactoryForTest(null);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("⑮ P1/#1 真实 SDK 事件形状钉子（契约 4/codemode）：嵌套 bash 调用照发 tool_execution_*（带 parentToolCallId），exitCode 在 structuredContent.exit_code——采集按真实形状工作", async () => {
    const pi = await import("@earendil-works/pi-coding-agent");
    const root = join(tmpdir(), `genpi-t-nested-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(root, "home", ".genpi"), { recursive: true });
    mkdirSync(join(root, "cwd"), { recursive: true });
    try {
      const services = await pi.createAgentSessionServices({
        cwd: join(root, "cwd"),
        agentDir: join(root, "home", ".genpi"),
        resourceLoaderOptions: { extensionFactories: [pi.createCodemodeExtension()] },
      });
      const { session } = await pi.createAgentSessionFromServices({
        services,
        sessionManager: pi.SessionManager.create(join(root, "cwd"), join(root, "home", ".genpi", "sessions")),
      });
      const events: { type?: string; toolName?: string; toolCallId?: string; parentToolCallId?: string; args?: { command?: string }; result?: unknown }[] = [];
      const unsub = session.subscribe((e) => events.push(e as never));
      // 注入 assistant message：runToolCall 管道要求存在发起方消息（SDK 公开赋值面）
      session.agent.state.messages = [{ role: "assistant", content: [{ type: "text", text: "probe" }] }] as never;
      // 经真实嵌套管道执行 bash（codemode 脚本内 tools.bash 即走此路径；_executeNestedToolCall 为 SDK 内部入口，
      // 无公开 API 驱动——此测试钉住其对外可观测行为，SDK 升级改形状会在此红灯）
      const nested = session as unknown as { _executeNestedToolCall: (parentId: string, name: string, args: unknown) => Promise<unknown> };
      await nested._executeNestedToolCall("call_probe", "bash", { command: "echo nested-ok" });
      await nested._executeNestedToolCall("call_probe", "bash", { command: "exit 3" });
      unsub();

      const ends = events.filter((e) => e.type === "tool_execution_end" && e.toolName === "bash");
      expect(ends).toHaveLength(2);
      expect(ends.every((e) => e.parentToolCallId === "call_probe")).toBe(true); // 嵌套标记（codemode 场景）
      // 采集逻辑对真实形状生效：exit 0 与非零 exit 3 都可读
      expect(bashExecResult(ends[0]?.result)).toEqual({ exitCode: 0, output: "nested-ok\n" });
      expect(bashExecResult(ends[1]?.result).exitCode).toBe(3);
      // 旧顶层形状兼容（防 SDK 形状回退/演进时静默丢证据）
      expect(bashExecResult({ exitCode: 0, output: "x" })).toEqual({ exitCode: 0, output: "x" });
      expect(bashExecResult(undefined)).toEqual({});
      await session.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("⑯ P2/#3 services 缓存：同 key 只建一次（含并发 Promise 级去重），失败驱逐可重试", async () => {
    const cache = new Map<string, Promise<{ id: number }>>();
    let next = 0;
    let fail = false;
    const create = async (): Promise<{ id: number }> => {
      if (fail) throw new Error("boom");
      return { id: next++ };
    };
    const a = await cachedServices(cache, "k", create);
    const b = await cachedServices(cache, "k", create);
    expect(a).toBe(b); // 同 key 复用同一实例
    expect(next).toBe(1);
    const [c, d] = await Promise.all([cachedServices(cache, "k2", create), cachedServices(cache, "k2", create)]);
    expect(c).toBe(d); // 并发去重：同一 Promise
    expect(next).toBe(2);
    fail = true;
    await expect(cachedServices(cache, "k3", create)).rejects.toThrow("boom");
    expect(cache.has("k3")).toBe(false); // 失败驱逐
    fail = false;
    await expect(cachedServices(cache, "k3", create)).resolves.toEqual({ id: 2 }); // 可重试
  });

  it("⑰ P3/#5 证据缺 exitCode 字段：VERIFY 报「结果块格式不完整」而非误导性「与真实执行不符」", () => {
    const malformed = [{ command: "npm test" }] as unknown as CommandEvidence[]; // 缺 exitCode
    const r = crossCheckEvidence(malformed, [{ command: "npm test", exitCode: 0, outputTail: "" }], "VERIFY");
    expect(r.ok).toBe(false);
    expect(r.note).toContain("缺 exitCode 字段");
    expect(r.note).toContain("格式不完整");
    // 非 VERIFY 态不因格式拒（证据仅参考）：放行
    expect(crossCheckEvidence(malformed, [], "RESEARCH").ok).toBe(true);
  });

  it("⑱ ESC 中断回归：pi abort 让 prompt 正常 resolve（非抛错）且无 assistant 文本 → 返回 aborted 而非 TypeError", async () => {
    // 模拟 pi 真实行为：abort() 不抛 AbortError，回合优雅中止，prompt() 平静 resolve；
    // 等首 token 窗口中断时 getLastAssistantText()=undefined——旧代码 extractQuestions(undefined).split 抛
    const s: SessionLike = {
      async prompt() {
        await new Promise((r) => setTimeout(r, 40));
      },
      subscribe: () => () => {},
      getLastAssistantText: () => undefined as never,
      dispose: () => {},
      abort: () => {},
    };
    setSessionFactoryForTest(async () => s);
    try {
      const runner = createPiStepRunner();
      const p = runner.run(spec, () => {});
      await new Promise((r) => setTimeout(r, 5)); // 等 factory 完成、active 已设、prompt 进行中
      expect(runner.abort).toBeDefined();
      runner.abort!();
      const r = await p;
      expect(r.aborted).toBe(true); // resolve 式中断同样认账
      expect(r.ok).toBe(false);
      // 无中断但无 assistant 文本：优雅 fail（无法解析结果块）而非崩
      const runner2 = createPiStepRunner();
      const r2 = await runner2.run(spec, () => {});
      expect(r2.aborted).toBeUndefined();
      expect(r2.ok).toBe(false);
      expect(r2.summary).toContain("无法解析结果块");
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("⑲ DEBUG 回归：command 值为合法 YAML 引号标量 / 带行尾注释 → 解析后与真实执行串逐字相等（否则 'test 躲不过 masksExitCode 白名单被判恒真式、matchesClaim 对不上）", () => {
    const r = parseResult(
      "正文\n```yaml\nok: true\nsummary: s\nartifacts: []\nevidence:\n  - command: 'test \"$(git rev-parse main)\" = \"abc\"'\n    exitCode: 0\n    outputTail: (no output)\n  - command: git log --oneline -3   # 佐证\n    exitCode: 0\n    outputTail: x\n  - command: \"npm test\"   # 双引号+注释\n    exitCode: 0\n    outputTail: ok\n  - command: 'git branch -r --list ''origin/feature/*'''\n    exitCode: 0\n    outputTail: x\n  - command: \"test \\\"$(git rev-parse main)\\\" = \\\"abc\\\"\"\n    exitCode: 0\n    outputTail: x\n  - command: npm run build\n    exitCode: 0\n    outputTail: ok\n```\n后记",
    );
    expect(r.evidence.map((e) => e.command)).toEqual([
      'test "$(git rev-parse main)" = "abc"',
      "git log --oneline -3",
      "npm test",
      "git branch -r --list 'origin/feature/*'",
      'test "$(git rev-parse main)" = "abc"',
      "npm run build",
    ]);
    expect(masksExitCode(r.evidence[0]!.command)).toBe(false);
    expect(crossCheckEvidence(r.evidence, r.evidence, "VERIFY").ok).toBe(true);
  });

  it("⑳ DEBUG 回归：command/outputTail 为 YAML 块标量（|、|-、|-、>+）→ 解析为字面内容而非指示符（否则 '|-' 被 masksExitCode 误判恒真式→VERIFY 假失败，20261227-1414 升级 run 实测）", () => {
    const r = parseResult(
      "正文\n```yaml\nok: true\nsummary: s\nartifacts: []\nevidence:\n  - command: |-\n      npm test\n    exitCode: 0\n    outputTail: ok\n  - command: |\n      git log --oneline -3\n    exitCode: 0\n    outputTail: x\n  - command: >-\n      node scripts/check-resources.mjs\n    exitCode: 0\n    outputTail: |\n      line1\n      line2\n  - command: |-\n      test \"$(git rev-parse main)\" = \"abc\"\n    exitCode: 0\n    outputTail: (no output)\n```\n后记",
    );
    expect(r.evidence.map((e) => e.command)).toEqual(["npm test", "git log --oneline -3", "node scripts/check-resources.mjs", 'test "$(git rev-parse main)" = "abc"']);
    expect(r.evidence[2]!.outputTail).toBe("line1\nline2"); // 块标量同样适用于 outputTail
    expect(r.evidence[3]!.exitCode).toBe(0); // 块结束后 exitCode 正常落位（缩进回落终止收块）
    expect(masksExitCode(r.evidence[3]!.command)).toBe(false); // 修复前：command='|-' 被判恒真式拒
    expect(crossCheckEvidence(r.evidence, r.evidence, "VERIFY").ok).toBe(true);
  });
});

/** 构造 bash 真实执行事件对（start+end）。 */
function bashToolEvents(command: string, exitCode: number, output = "done"): unknown[] {
  // P1/#1：对齐真实 SDK 形状——exitCode/output 在 result.structuredContent（snake_case），不在顶层
  // （旧 mock 造的顶层形状与真实不符，掩盖了采集 bug）
  return [
    { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command } },
    { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { structuredContent: { exit_code: exitCode, output, truncated: false } } },
  ];
}

describe("按角色推理档位（契约 16 扩展·思考过程旋钮）", () => {
  it("factory 收到 spec.role 对应的 thinkingLevel；未配置角色 undefined（跟随 settings 全局）", async () => {
    const seen: (string | undefined)[] = [];
    const s = fakeSession("ok");
    setSessionFactoryForTest(async (o) => {
      seen.push(o.thinkingLevel);
      return s;
    });
    const runner = createPiStepRunner({ thinkingLevels: { implementer: "low", reviewer: "high" } });
    const mk = (role?: "implementer" | "reviewer"): StepSpec => ({ state: role === "reviewer" ? "REVIEW" : "IMPLEMENT", instruction: "t", methodology: [], preamble: "", workingDir: "/tmp", ...(role ? { role } : {}) });
    await runner.run(mk("implementer"), () => {});
    await runner.run(mk("reviewer"), () => {});
    await runner.run({ state: "VERIFY", instruction: "t", methodology: [], preamble: "", workingDir: "/tmp" }, () => {}); // 无角色
    setSessionFactoryForTest(null);
    expect(seen).toEqual(["low", "high", undefined]);
  });
});

describe("会话复用（契约 47）", () => {
  it("同 sessionKey 复用会话（工厂只调一次）；不同键/无键各建", async () => {
    let factoryCalls = 0;
    const s = fakeSession("ok");
    setSessionFactoryForTest(async () => {
      factoryCalls++;
      return s;
    });
    const runner = createPiStepRunner({});
    const spec = (key?: string): StepSpec => ({ state: "IMPLEMENT", instruction: "t", methodology: [], preamble: "", workingDir: "/tmp", ...(key ? { sessionKey: key } : {}) });
    await runner.run(spec("run-1"), () => {});
    await runner.run(spec("run-1"), () => {});
    await runner.run(spec("run-2"), () => {});
    await runner.run(spec(), () => {});
    setSessionFactoryForTest(null);
    expect(factoryCalls).toBe(3); // run-1 复用 + run-2 新建 + 无键新建
  });
});

describe("lean 文档态工具集（契约 48）", () => {
  it("stepTools=lean：文档态工厂收六件套；实现态/缺省不传（现状不变）", async () => {
    const seen: (string[] | undefined)[] = [];
    const s = fakeSession("ok");
    setSessionFactoryForTest(async (o) => {
      seen.push(o.tools);
      return s;
    });
    const runner = createPiStepRunner({ stepTools: "lean" });
    const mk = (state: string): StepSpec => ({ state: state as never, instruction: "t", methodology: [], preamble: "", workingDir: "/tmp" });
    await runner.run(mk("PLAN"), () => {});
    await runner.run(mk("IMPLEMENT"), () => {});
    await runner.run(mk("VERIFY"), () => {});
    setSessionFactoryForTest(null);
    expect(seen[0]).toEqual(["read", "grep", "find", "ls", "write", "edit"]); // lean 文档态
    expect(seen[1]).toBeUndefined(); // IMPLEMENT 全集
    expect(seen[2]).toBeUndefined(); // VERIFY 全集
  });
});

describe("回合内插话（交互升级：trySteer）", () => {
  const okResult = "```yaml\nok: true\nsummary: 完成\nartifacts: []\nevidence: []\n```";

  it("① 非流式/无活跃步/会话未支持 → false 且不发；流式期 → true 且 deliverAs:steer", async () => {
    let streaming = false;
    const sent: { text: string; deliverAs?: string }[] = [];
    const s = {
      async prompt() {
        streaming = true;
        await new Promise((r) => setTimeout(r, 30));
        streaming = false;
      },
      subscribe: () => () => {},
      getLastAssistantText: () => okResult,
      dispose: () => {},
      get isStreaming() {
        return streaming;
      },
      async sendUserMessage(text: string, o?: { deliverAs?: string }) {
        sent.push({ text, deliverAs: o?.deliverAs });
      },
    } as unknown as SessionLike;
    setSessionFactoryForTest(async () => s);
    try {
      const runner = createPiStepRunner();
      expect(runner.trySteer!("插话")).toBe(false); // 无活跃步：active 未建立
      expect(sent).toEqual([]);
      const running = runner.run(spec, () => {});
      for (let i = 0; i < 50 && !streaming; i++) await new Promise((r) => setTimeout(r, 10));
      expect(streaming).toBe(true);
      expect(runner.trySteer!("改用 sqlite")).toBe(true);
      expect(sent).toEqual([{ text: "改用 sqlite", deliverAs: "steer" }]);
      await running;
      expect(runner.trySteer!("又一句")).toBe(false); // 回合已结束：拒绝（引擎落边界队列）
      expect(sent).toHaveLength(1);
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("② run 入口自愈：残留流式（孤儿回合）先清队 abort 再起步", async () => {
    let streaming = true; // 模拟上一代际竞态残留
    let prompted = false;
    const cleared: number[] = [];
    const aborted: number[] = [];
    const s = {
      async prompt() {
        prompted = true;
      },
      subscribe: () => () => {},
      getLastAssistantText: () => okResult,
      dispose: () => {},
      get isStreaming() {
        return streaming;
      },
      clearQueue: () => {
        cleared.push(1);
        return { steering: [], followUp: [] };
      },
      abort: () => {
        aborted.push(1);
        streaming = false; // abort 即归零（与 SDK 一致的形状）
      },
    } as unknown as SessionLike;
    setSessionFactoryForTest(async () => s);
    try {
      await createPiStepRunner().run(spec, () => {});
      expect(cleared).toHaveLength(1);
      expect(aborted).toHaveLength(1);
      expect(prompted).toBe(true);
    } finally {
      setSessionFactoryForTest(null);
    }
  });
});

describe("submit_result 工具协议（v0.4 结构化输出，双轨灰度）", () => {
  const payload = {
    ok: true,
    summary: "验证通过",
    artifacts: [], // 产物校验是另一道机器校验：本组聚焦协议捕获，非空 artifacts 会先于证据校验拦截
    evidence: [{ command: "npm test", exitCode: 0, outputTail: "3 passed" }],
  };

  it("① submitResultToStepResult 映射与防御性收敛", () => {
    const r = submitResultToStepResult(payload);
    expect(r).toMatchObject({ ok: true, summary: "验证通过", protocol: "tool" });
    expect(r.evidence).toEqual([{ command: "npm test", exitCode: 0, outputTail: "3 passed" }]);
    const dirty = submitResultToStepResult({ ok: false, summary: "  ", artifacts: ["a", 42 as never], evidence: [{ command: "x", exitCode: 1, outputTail: "" }, null as never] });
    expect(dirty.ok).toBe(false);
    expect(dirty.summary).toBe("（无摘要）");
    expect(dirty.artifacts).toEqual(["a"]); // 非字符串项剔除
    expect(dirty.evidence).toHaveLength(1); // null 项剔除
    expect(submitResultToStepResult({ ...payload, artifacts: ["tasks.md"] }).artifacts).toEqual(["tasks.md"]);
  });

  it("② composePrompt：tool 协议首选 submit_result 且保留 yaml 回退承载；yaml 协议纯 yaml（缺省不变）", () => {
    const tool = composePrompt({ ...spec }, "tool");
    expect(tool).toContain("submit_result 工具");
    expect(tool).toContain("若无法调用工具");
    expect(tool).toContain("```yaml"); // 回退承载仍在
    expect(composePrompt({ ...spec })).toContain("完成后必须以如下 yaml 代码块结尾"); // 缺省=旧行为（测试④钉）
    expect(composePrompt({ ...spec }, "yaml")).not.toContain("submit_result");
  });

  it("③ 工具捕获优先：captured → StepResult 直接结算（protocol=tool），不再依赖 yaml 解析；prompt 前清场防共享会话串步", async () => {
    let cleared = 0;
    const s = Object.assign(fakeSession("模型忘了写 yaml 块", {}), {
      getCapturedSubmitResult: () => payload,
      clearCapturedSubmitResult: () => {
        cleared += 1;
      },
    }) as SessionLike;
    setSessionFactoryForTest(async () => s);
    try {
      const result = await createPiStepRunner().run(spec, () => {});
      expect(result).toMatchObject({ ok: true, summary: "验证通过", protocol: "tool" });
      expect(cleared).toBe(1); // prompt 前 clear：共享会话（sessionKey）上一步结果不串步
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("④ 未捕获回退 yaml（protocol=yaml）；resultProtocol=yaml 不请求 submitTool 且捕获被忽略", async () => {
    const seen: (undefined | boolean)[] = [];
    const yamlText = "```yaml\nok: true\nsummary: 完成\nartifacts: []\nevidence: []\n```";
    // ④a auto（缺省）：会话无捕获方法 → yaml 解析
    const s = fakeSession(yamlText, {});
    setSessionFactoryForTest(async (o) => {
      seen.push(o.submitTool);
      return s;
    });
    try {
      const r1 = await createPiStepRunner().run(spec, () => {});
      expect(r1.protocol).toBe("yaml");
      expect(seen[0]).toBe(true); // auto：submitTool 请求开启
      // ④b 显式 yaml：不请求工具；会话即便有捕获也忽略
      const s2 = Object.assign(fakeSession(yamlText, {}), { getCapturedSubmitResult: () => payload }) as SessionLike;
      setSessionFactoryForTest(async (o) => {
        seen.push(o.submitTool);
        return s2;
      });
      const r2 = await createPiStepRunner({ resultProtocol: "yaml" }).run(spec, () => {});
      expect(r2).toMatchObject({ ok: true, summary: "完成", protocol: "yaml" });
      expect(seen[1]).toBe(false); // yaml 协议：submitTool 关闭
    } finally {
      setSessionFactoryForTest(null);
    }
  });

  it("⑤ 证据纪律不随协议迁移：工具提交的 evidence 仍与真实 bash 执行交叉校验（伪造拦截）", async () => {
    const s = Object.assign(fakeSession("", {}), {
      getCapturedSubmitResult: () => ({ ...payload, evidence: [{ command: "npm test", exitCode: 0, outputTail: "3 passed" }] }),
      clearCapturedSubmitResult: () => {},
    }) as SessionLike;
    setSessionFactoryForTest(async () => s);
    try {
      const events: unknown[] = [];
      const r = await createPiStepRunner().run({ ...spec, state: "VERIFY" }, (e) => events.push(e));
      expect(r.ok).toBe(false); // 自报 npm test 无真实执行 → 证据无法机器复核
      expect(r.summary).toContain("无法机器复核");
    } finally {
      setSessionFactoryForTest(null);
    }
  });
});
