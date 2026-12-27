import { describe, expect, it } from "vitest";
import { applyTuiEnvDefaults, escapeAction, isEscapeInput, parseGateCommand, parseQueueCommand, routeUserInput, shouldInterceptInput, splitRoutingBuffer, toolPolicyAtRoute, type InputPhase } from "../src/tui/app";
import { colorEnabled, renderGateBlock, renderWelcome } from "../src/tui/screens";

describe("门禁命令解析（聊天内 a/c/r）", () => {
  it("① a/批准/通过/approve → 批准", () => {
    for (const t of ["a", "A", "批准", "通过", "approve", "ok"]) {
      expect(parseGateCommand(t).command).toEqual({ kind: "approve" });
    }
  });
  it("② r/终止/reject → 终止", () => {
    for (const t of ["r", "终止", "停止", "reject"]) {
      expect(parseGateCommand(t).command).toEqual({ kind: "reject" });
    }
  });
  it("③b s/搁置/稍后/暂停 → shelve（门禁第五动词，交互 P0）", () => {
    for (const t of ["s", "S", "shelve", "搁置", "稍后", "暂停"]) {
      expect(parseGateCommand(t).command).toEqual({ kind: "shelve" });
    }
  });
  it("③ c <意见> → request_changes 携 note；裸 c 给出补意见提示", () => {
    expect(parseGateCommand("c 补时区").command).toEqual({ kind: "request_changes", note: "补时区" });
    expect(parseGateCommand("改：加索引").command).toEqual({ kind: "request_changes", note: "加索引" });
    const bare = parseGateCommand("c");
    expect(bare.command).toBeNull();
    expect(bare.hint).toContain("修改意见");
  });
  it("④ 非门禁命令 → null + 用法提示", () => {
    const r = parseGateCommand("再想想");
    expect(r.command).toBeNull();
    expect(r.hint).toContain("a 批准");
  });
});

describe("input 事件拦截门（契约 28：只接管用户手打）", () => {
  it("⑰ 手打（interactive）→ 拦截；程序化（extension/prompt/skill/sdk…）→ 放行", () => {
    expect(shouldInterceptInput("interactive")).toBe(true); // 用户手打：genpi 分流（路由/门禁/steering）
    for (const source of ["extension", "prompt", "skill", "sdk", "compaction", "", undefined]) {
      expect(shouldInterceptInput(source as string | undefined)).toBe(false); // 程序化投递：交还 pi 原生 agent 轮
    }
  });
  it("⑱ 回归钉：程序化发送若被拦截，chat 直答会自反馈死循环（路由模型每轮真调、消息永不被回答）", () => {
    // beginRun 的 chat 分支用 sendUserMessage(route.text, {deliverAs:"followUp"}) 投递；
    // pi 1.7.0 会把这条程序化消息重新抛回 input 事件（source:"extension"）。此处钉住：该来源必须放行，
    // 否则 36 轮/分钟的路由死循环（满屏重复回显 + 路由 token 烧穿）复现。
    expect(shouldInterceptInput("extension")).toBe(false);
  });
});

describe("输入分流（聊天单输入框的调度核心）", () => {
  const cases: [InputPhase, string | null, string, string][] = [
    ["idle", null, "加定时发布", "start"],
    ["routing", null, "等等", "routing-queue"], // 日常手感#1：入队不丢字，路由完成后注入
    ["run", "r1", "把超时调大", "steer"],
    ["awaiting-answer", "r1", "是", "answer"],
    ["gate", "r1", "a", "gate"],
  ];
  it("⑤ 各 phase 输入落到正确目标", () => {
    for (const [phase, runId, text, target] of cases) {
      expect(routeUserInput(phase, runId, text).target).toBe(target);
    }
  });
  it("⑤b 未完循环：继续→resume，无挂起/非精确关键词/运行中不误触（v1.7）", () => {
    expect(routeUserInput("idle", null, "继续", true).target).toBe("resume");
    expect(routeUserInput("idle", null, "continue", true).target).toBe("resume");
    expect(routeUserInput("idle", null, "继续", false).target).toBe("start"); // 无挂起：当新需求
    expect(routeUserInput("idle", null, "继续于上次", true).target).toBe("start"); // 非精确关键词不当恢复
    expect(routeUserInput("run", "r1", "继续", true).target).toBe("steer"); // 运行中仍是插话
  });
  it("⑥ 门禁期非命令输入 → gate-hint；空输入忽略", () => {
    const r = routeUserInput("gate", "r1", "看看再说");
    expect(r.target).toBe("gate-hint");
    expect(r.hint).toContain("a 批准");
    expect(routeUserInput("idle", null, "   ").target).toBe("ignore");
  });
  it("⑦ routing 期输入 → routing-queue（入队不丢字，路由完成后注入）", () => {
    expect(routeUserInput("routing", null, "补充：要支持手机端").target).toBe("routing-queue");
    expect(routeUserInput("routing", null, "").target).toBe("ignore"); // 空输入仍忽略
  });
  it("⑧ chat 粘性（交互v2#3）：直答后问句形追问→chat-continue；无粘性/非问句/前缀照常 start；续跑判定在前", () => {
    expect(routeUserInput("idle", null, "那它被谁调用？", false, true).target).toBe("chat-continue");
    expect(routeUserInput("idle", null, "那它被谁调用？", false, false).target).toBe("start"); // 无粘性：照常路由
    expect(routeUserInput("idle", null, "加个日志", false, true).target).toBe("start"); // 非问句（含交付动词）：粘性退出
    expect(routeUserInput("idle", null, "1 加个日志", false, true).target).toBe("start"); // 前缀优先（明确意志不受粘性影响）
    expect(routeUserInput("idle", null, "继续", true, true).target).toBe("resume"); // 续跑判定先于粘性
    // 交互 P2：「继续 <runId>」指定续跑目标（多搁置 run 不再只见最新）
    const rResume = routeUserInput("idle", null, "继续 20261213-1000-feature-a", true);
    expect(rResume.target).toBe("resume");
    expect((rResume as { resumeId?: string }).resumeId).toBe("20261213-1000-feature-a");
    expect(routeUserInput("idle", null, "继续于上次", true).target).toBe("start"); // 非精确关键词不当恢复（既有回归）
    expect(routeUserInput("idle", null, "1 继续", true).target).toBe("start"); // 前缀指令优先，不被续跑正则吃掉
    // 显式带 id：无挂起循环也走 resume（新会话从 genpi runs 抄 runId 场景）
    const rExplicit = routeUserInput("idle", null, "继续 20261213-1000-feature-a", false);
    expect(rExplicit.target).toBe("resume");
    expect((rExplicit as { resumeId?: string }).resumeId).toBe("20261213-1000-feature-a");
    expect(routeUserInput("idle", null, "继续", false).target).toBe("start"); // 裸继续无挂起：仍按新需求
    // 契约 33：运行/门禁期带路径前缀（1-5）= 明确新需求 → 入队；0 前缀与非前缀维持原语义
    expect(routeUserInput("run", "r1", "1 加个日志").target).toBe("queue");
    expect(routeUserInput("gate", "r1", "2 修登录超时").target).toBe("queue"); // 门禁期前缀不再吞成 gate-hint
    expect(routeUserInput("run", "r1", "0 顺便问下这个函数干嘛的").target).toBe("steer"); // 0 直答运行期维持 steering
    expect(routeUserInput("gate", "r1", "c 补测试").target).toBe("gate"); // 门禁命令优先级不受影响
    // allowQueue=false（ACP 前端）：队列目标关闭，前缀输入维持旧行为
    expect(routeUserInput("run", "r1", "1 加个日志", false, false, false).target).toBe("steer");
    expect(routeUserInput("gate", "r1", "2 修登录超时", false, false, false).target).toBe("gate-hint");
  });
  it("⑨ routing 期缓冲分流（自审五遍）：带前缀项不随当前路由走——首条前缀重新路由，之后项入队，之前项按原语义；无前缀全原语义", () => {
    // 无前缀：全部按当前路径原语义（T36 既有行为不变）
    expect(splitRoutingBuffer(["等等", "补充：要支持手机端"])).toEqual({ plain: ["等等", "补充：要支持手机端"], reroute: undefined, requeue: [] });
    // 首条前缀在中间：之前项 plain，它 reroute，之后项（含另一前缀）requeue
    expect(splitRoutingBuffer(["等等", "1 加个日志", "再想想", "2 修个 bug"])).toEqual({
      plain: ["等等"],
      reroute: "1 加个日志",
      requeue: ["再想想", "2 修个 bug"], // 不让第二条前缀并发 beginRun（「新需求优先」会互相捆置只留最后一条）
    });
    // 首条就是前缀：全部入队跟随它（不吞字）
    expect(splitRoutingBuffer(["0 看看这是啥", "那它被谁调用"])).toEqual({ plain: [], reroute: "0 看看这是啥", requeue: ["那它被谁调用"] });
    // 空缓冲
    expect(splitRoutingBuffer([])).toEqual({ plain: [], reroute: undefined, requeue: [] });
  });
  it("⑩ TUI 会话工具策略决策（自审六遍）：chat→只读，四条工作路径→恢复；决策只能在路由结果后做（预先恢复会洗白排队 followUp 的只读护栏）", () => {
    expect(toolPolicyAtRoute("post-route", { path: "chat" })).toBe("readonly");
    for (const p of ["feature", "bugfix", "research", "prd"]) expect(toolPolicyAtRoute("post-route", { path: p })).toBe("restore");
    // 自审八遍反向验证：原 ⑩ 只钉决策表，调用位置回退（restore 挪回路由前）抓不到——现把位置编码进签名：
    // pre-route 阶段即使误传 route 也必须 no-op（这是六遍修复的真正不变量）
    expect(toolPolicyAtRoute("pre-route", { path: "feature" })).toBe("noop");
    expect(toolPolicyAtRoute("pre-route", { path: "chat" })).toBe("noop");
    expect(toolPolicyAtRoute("post-route")).toBe("noop"); // 无路由结果（不该发生）也不切
  });
});

describe("ESC 输入判定（legacy + Kitty 键盘协议——Kitty 终端下 ESC 不是裸 \\x1b，旧比法死键）", () => {
  it("① legacy 裸 ESC 与 Kitty 形式都识别；修饰 ESC/方向键/字符不误判", () => {
    expect(isEscapeInput("\x1b")).toBe(true); // legacy 终端
    expect(isEscapeInput("\x1b[27u")).toBe(true); // Kitty 基本形式（pi 默认启用协议，flags=7）
    expect(isEscapeInput("\x1b[27;1u")).toBe(true); // Kitty 带修饰位（无实际修饰）
    expect(isEscapeInput("\x1b[27;5u")).toBe(false); // ctrl+ESC：非裸 ESC
    expect(isEscapeInput("a")).toBe(false);
    expect(isEscapeInput("\x1b[A")).toBe(false); // 上方向键
    expect(isEscapeInput("")).toBe(false);
  });
});

describe("escape 归属判定（无流式窗口也可中断——修复「按 ESC 没反应」）", () => {
  it("① run 相位全程 abort-step：不依赖 streaming（等首 token/建会话/长工具调用/任务间隙都在内）", () => {
    for (const phase of ["run"] as InputPhase[]) {
      expect(escapeAction(phase, false)).toBe("abort-step");
      expect(escapeAction(phase, true)).toBe("abort-step"); // run 优先于挂起问题（不可能同时出现，防御）
    }
  });
  it("② awaiting-answer：有挂起问题 → abort-qa；无（已答完）→ pass", () => {
    expect(escapeAction("awaiting-answer", true)).toBe("abort-qa");
    expect(escapeAction("awaiting-answer", false)).toBe("pass");
  });
  it("③ 其余相位透传给 pi（保留编辑器 Esc 语义）", () => {
    for (const phase of ["idle", "routing", "gate"] as InputPhase[]) {
      expect(escapeAction(phase, true)).toBe("pass");
      expect(escapeAction(phase, false)).toBe("pass");
    }
  });
});

describe("TUI 运行环境缺省 / SIGINT 接管（2026-12-06 审查）", () => {
  it("applyTuiEnvDefaults：关闭 pi 版本检查（「Run pi update」对 genpi 无效）；用户显式设置优先", () => {
    const env: NodeJS.ProcessEnv = {};
    applyTuiEnvDefaults(env);
    expect(env.PI_SKIP_VERSION_CHECK).toBe("1");
    const explicit: NodeJS.ProcessEnv = { PI_SKIP_VERSION_CHECK: "" }; // 显式空串也算显式
    applyTuiEnvDefaults(explicit);
    expect(explicit.PI_SKIP_VERSION_CHECK).toBe("");
  });
});

describe("screens 颜色开关：NO_COLOR / FORCE_COLOR / 非 TTY（--demo-run | less 不污染）", () => {
  it("colorEnabled：NO_COLOR 优先关；FORCE_COLOR（≠0）强制开；缺省仅 TTY 且 TERM≠dumb", () => {
    expect(colorEnabled({ NO_COLOR: "1", FORCE_COLOR: "1" }, true)).toBe(false);
    expect(colorEnabled({ FORCE_COLOR: "1" }, false)).toBe(true);
    expect(colorEnabled({ FORCE_COLOR: "0" }, false)).toBe(false);
    expect(colorEnabled({}, true)).toBe(true);
    expect(colorEnabled({}, false)).toBe(false);
    expect(colorEnabled({ TERM: "dumb" }, true)).toBe(false);
  });
  it("renderWelcome：按开关输出/省略 ANSI", () => {
    process.env.FORCE_COLOR = "1";
    try {
      expect(renderWelcome()).toContain("\x1b[");
      process.env.NO_COLOR = "1";
      expect(renderWelcome()).not.toContain("\x1b[");
    } finally {
      delete process.env.FORCE_COLOR;
      delete process.env.NO_COLOR;
    }
  });
});

describe("队列命令解析（契约 33）", () => {
  it("⑥ /genpi-queue 查看 / drop <序号> / 非法输入", () => {
    expect(parseQueueCommand("/genpi-queue")).toEqual({ op: "list" });
    expect(parseQueueCommand("/genpi-queue drop 2")).toEqual({ op: "drop", index: 2 });
    expect(parseQueueCommand("/GENPI-QUEUE")).toEqual({ op: "list" }); // 大小写不敏感
    expect(parseQueueCommand("/genpi-queue drop")).toBeNull(); // 缺序号不半解析
    expect(parseQueueCommand("/genpi-queue drop 0")).toEqual({ op: "drop", index: 0 }); // 越界由执行层提示
    expect(parseQueueCommand("/genpi-logs")).toBeNull();
    expect(parseQueueCommand("/model")).toBeNull(); // pi 原生命令透传不受影响
  });
});

describe("门禁块后果行（交互 P1）", () => {
  it("⑦ GATE_MR 携 consequence 时以引擎文案为准；其余门禁渲染默认批准后果", () => {
    const withC = renderGateBlock({ gate: "GATE_MR", artifact: "MR 变更摘要", consequence: "批准 = 推送分支 → 建 PR → 自动 rebase 合并" });
    expect(withC).toContain("批准 = 推送分支");
    expect(withC).toContain("a 批准");
    const without = renderGateBlock({ gate: "GATE_DESIGN", artifact: "design.md（4 行）" });
    expect(without).toContain("批准 = 设计定稿，进入计划与实施（PLAN）");
    expect(without.split("\n")).toHaveLength(3); // 头 + 默认批准后果 + 操作提示
  });
});
