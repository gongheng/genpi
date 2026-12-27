import { describe, expect, it } from "vitest";
import { buildRouterPrompt, chatToolPolicy, deterministicSignals, heuristicRoute, isQaLikeForRouting, isQuestionShaped, maxTier, parsePrefix, polishTitle, routeRequest, isStackTrace } from "../src/router";

describe("router", () => {
  it("① 启发式：research 优先于 bugfix（'调研修复方案'→research）", () => {
    expect(heuristicRoute("调研一下修复方案的取舍").path).toBe("research");
    expect(heuristicRoute("评论提交后列表不刷新").path).toBe("bugfix");
    expect(heuristicRoute("服务启动报错 crash").path).toBe("bugfix");
    expect(heuristicRoute("加一个定时发布功能").path).toBe("feature");
    expect(heuristicRoute("随便一句话").path).toBe("feature");
  });

  it("② 前缀强制：'2 修个bug' → bugfix 且剥离前缀", () => {
    expect(parsePrefix("2 修个 bug")).toEqual({ path: "bugfix", text: "修个 bug" });
    expect(parsePrefix("1 加功能")).toEqual({ path: "feature", text: "加功能" });
    expect(parsePrefix("没有前缀")).toEqual({ text: "没有前缀" });
  });

  it("③ 模型分类成功 → 用模型结果", async () => {
    const r = await routeRequest("帮我修登录报错", async () => ({ path: "bugfix", tier: "t1" as const, waive: false, title: "修复登录报错", reason: "修复类", by: "model" as const }));
    expect(r).toMatchObject({ path: "bugfix", by: "model", text: "帮我修登录报错" });
    expect(r.tier).toBe("t1");
    expect(r.waive).toBe(false);
    expect(r.title).toBe("修复登录报错");
  });

  it("④ 模型失败 → 启发式兜底不阻塞", async () => {
    const r = await routeRequest("调研 SSR 可行性", async () => {
      throw new Error("no creds");
    });
    expect(r).toMatchObject({ path: "research", by: "heuristic" });
  });

  it("⑤ 前缀优先于模型", async () => {
    const r = await routeRequest("3 就要调研", async () => ({ path: "feature", tier: "t1" as const, waive: false, title: "加功能", reason: "模型说", by: "model" as const }));
    expect(r).toMatchObject({ path: "research", by: "prefix" });
  });

  it("⑥ 无 git 目录：feature/bugfix 强制降级 research 并说明原因；prd 只读不降级（契约 22）", async () => {
    const r = await routeRequest("加个搜索功能", async () => ({ path: "feature", tier: "t1" as const, waive: false, title: "加搜索功能", reason: "新功能", by: "model" as const }), {
      allowCodePaths: false,
    });
    expect(r.path).toBe("research");
    expect(r.reason).toContain("无 git");
    expect(r.by).toBe("heuristic");
    const prd = await routeRequest("写份登录 PRD", async () => ({ path: "prd", tier: "t1" as const, waive: false, title: "登录需求文档", reason: "需求文档", by: "model" as const }), {
      allowCodePaths: false,
    });
    expect(prd.path).toBe("prd"); // prd 只读无 worktree，无 git 同样可跑
    // 前缀强制同样受限（无 git 建不了 worktree）
    const p = await routeRequest("1 加功能", undefined, { allowCodePaths: false });
    expect(p.path).toBe("feature"); // 前缀是用户明确意志，不覆盖——但引擎侧 worktree 会失败并给出 git 错误
  });

  it("⑦ prd 关键词路由（契约 22）：写 PRD/需求文档→prd，不影响 research 优先", () => {
    expect(heuristicRoute("写份登录功能的 PRD").path).toBe("prd");
    expect(heuristicRoute("出一份移动端需求文档").path).toBe("prd");
    expect(heuristicRoute("调研一下登录方案").path).toBe("research"); // research 优先级仍最高
  });

  it("⑧ 前缀 4 强制 prd 且剥离前缀", () => {
    expect(parsePrefix("4 写登录 PRD")).toEqual({ path: "prd", text: "写登录 PRD" });
  });

  it("⑨ tier 启发式（契约 20）：默认 t1；微改动 t0；高风险 t2；存疑就高", () => {
    expect(heuristicRoute("加一个定时发布功能").tier).toBe("t1");
    expect(heuristicRoute("补个测试盖住登录分支").tier).toBe("t0");
    expect(heuristicRoute("改下首页文案错别字").tier).toBe("t0");
    expect(heuristicRoute("给登录接入 OAuth 认证").tier).toBe("t2");
    expect(heuristicRoute("用户表数据迁移到新库").tier).toBe("t2");
    expect(heuristicRoute("给认证模块补个测试").tier).toBe("t2"); // t2 判定优先于 t0（存疑就高）
  });

  it("⑩ CLARIFY 豁免启发式（契约 21）：附验收/复现证据→waive", () => {
    expect(heuristicRoute("加导出功能，验收标准：导出 csv 打开正常").waive).toBe(true);
    expect(heuristicRoute("修复崩溃，复现步骤：点提交两次").waive).toBe(true);
    expect(heuristicRoute("随便一句话").waive).toBe(false); // 默认不豁免，行为与 v1.8 一致
  });

  it("⑪ 需求标题（T22）：本地修饰兑底；模型/前缀分支均出 title；原话不再直接成 runId", async () => {
    expect(polishTitle("我要抽取一个通用框架出来，我后续开发新项目")).toBe("抽取一个通用框架出来");
    expect(polishTitle("帮我修登录报错")).toBe("修登录报错");
    expect(polishTitle("现在什么进度")).toBe("什么进度");
    expect(polishTitle("add login page with oauth now")).toBe("add login page"); // 首语义段截 16
    expect(polishTitle("")).toBe(""); // 空输入兑底不炸
    // 模型分支：mock 返回 title 透传；title 行缺失→本地修饰兑底
    const m = await routeRequest("调研登录方案", async () => ({ path: "research", tier: "t1" as const, waive: false, title: "登录方案调研", reason: "调研", by: "model" as const }));
    expect(m.title).toBe("登录方案调研");
    const lost = await routeRequest("调研登录方案", async () => ({ path: "research", tier: "t1" as const, waive: false, title: "", reason: "调研", by: "model" as const }));
    expect(lost.title).toBe(polishTitle("调研登录方案"));
    // 前缀分支：剥离前缀后本地修饰
    const p = await routeRequest("1 帮我加个登录页");
    expect(p.title).toBe("加个登录页");
  });

  it("⑫ chat 第五出口（T27）：问候/闲聊放行原生会话，不建 run；工作意图不受误伤", () => {
    expect(heuristicRoute("你好").path).toBe("chat");
    expect(heuristicRoute("谢谢！").path).toBe("chat");
    expect(heuristicRoute("ok").path).toBe("chat");
    expect(heuristicRoute("辛苦了~").path).toBe("chat");
    expect(heuristicRoute("好的，帮我修一下登录").path).toBe("bugfix"); // 含工作意图不误伤（非整句匹配）
    expect(heuristicRoute("你好，我要加个登录页").path).toBe("feature");
    expect(heuristicRoute("帮我看看这个函数什么意思").path).not.toBe("chat"); // 启发式保守：语义判断交给模型
  });

  it("⑬ chat 模型分支与边界：无 git 不降级、前缀强制优先", async () => {
    const m = await routeRequest("在吗", async () => ({ path: "chat", tier: "t1" as const, waive: false, title: "闲聊", reason: "闲聊", by: "model" as const }));
    expect(m.path).toBe("chat");
    const nogit = await routeRequest("你好", async () => ({ path: "chat", tier: "t1" as const, waive: false, title: "闲聊", reason: "闲聊", by: "model" as const }), { allowCodePaths: false });
    expect(nogit.path).toBe("chat"); // chat 与路径无关，无 git 同样放行
    expect((await routeRequest("3 你好")).path).toBe("research"); // 前缀是明确意志，优先于 chat 判定
  });

  it("⑭ followUp 承接判定（契约 24/A）：指代词+存在上轮才承接；无上轮永不承接；模型分支透传", async () => {
    const lastRun = { runId: "20261031-0900-research-x", request: "调研登录方案" };
    const h = await routeRequest("深入这个方案的并发部分", async () => { throw new Error("no"); }, { lastRun });
    expect(h.followUp).toBe(true); // 兜底：指代词命中 + 有上轮
    const h2 = await routeRequest("全新需求加个搜索", async () => { throw new Error("no"); }, { lastRun });
    expect(h2.followUp).toBeUndefined(); // 无指代不承接
    const n = await routeRequest("深入这个方案", async () => { throw new Error("no"); });
    expect(n.followUp).toBeUndefined(); // 无上轮：永不承接
    const m = await routeRequest("接着上面做", async () => ({ path: "feature", tier: "t1" as const, waive: false, title: "承接", followUp: true, reason: "承接", by: "model" as const }), { lastRun });
    expect(m.followUp).toBe(true); // 模型分支透传
  });

  it("⑮ T38/F8 routerModel 穿插：routeRequest 把 models.router 传给 classify；前缀强制不经模型", async () => {
    let seen: { model?: string } | undefined;
    const classify = async (_req: string, _ctx?: { lastRun?: { runId: string; request: string } }, opts?: { model?: string }) => {
      seen = opts;
      return { path: "research" as const, tier: "t1" as const, waive: false, title: "小模型路由", reason: "测试", by: "model" as const };
    };
    await routeRequest("调研点东西", classify, { routerModel: "openai/gpt-5-mini" });
    expect(seen?.model).toBe("openai/gpt-5-mini");
    seen = undefined;
    await routeRequest("1 前缀强制需求", classify, { routerModel: "openai/gpt-5-mini" });
    expect(seen).toBeUndefined(); // 前缀强制不调模型
  });
  it("⑯ 前缀 0 强制 chat（确定性直答出口）：剥离前缀、优先于模型、无 git 不降级", async () => {
    expect(parsePrefix("0 这个函数干嘛的")).toEqual({ path: "chat", text: "这个函数干嘛的" });
    const m = await routeRequest("0 这个函数干嘛的", async () => ({ path: "research", tier: "t1" as const, waive: false, title: "调研", reason: "模型说", by: "model" as const }));
    expect(m).toMatchObject({ path: "chat", by: "prefix", text: "这个函数干嘛的" }); // 前缀优先于模型判定
    const nogit = await routeRequest("0 看看啥情况", undefined, { allowCodePaths: false });
    expect(nogit.path).toBe("chat"); // chat 与 worktree 无关，无 git 同样直答（前缀分支先于降级检查返回）
  });
  it("⑰ 问句形判定（交互v2 ②JIT提示/③chat粘性 共用）：问句形命中；交付动词/非问句排除——宁漏判不误判", () => {
    for (const t of ["这个函数是干嘛的", "为什么这里要用锁？", "怎么理解这个状态机", "router 是干嘛的？", "这两个方案有什么区别？"]) {
      expect(isQuestionShaped(t)).toBe(true);
    }
    for (const t of ["能不能把这个函数改一下？", "写份需求文档？", "帮我修一下登录", "加个日志", "实现一个搜索", "你好", ""]) {
      expect(isQuestionShaped(t)).toBe(false); // 交付动词/非问句：提示与粘性双排除
    }
  });
  it("⑱ 只读 chat 工具策略（交互v3 ⑥）：只读集 = pi 内置只读工具全集，不含任何写/执行工具；升级工具随行；每次调用返回新数组（防外部 mutate 常量）", () => {
    const policy = chatToolPolicy();
    expect(policy).toEqual(["read", "grep", "find", "ls", "start_run"]);
    for (const t of ["bash", "edit", "write"]) expect(policy).not.toContain(t); // 护柱：无任何写/执行能力
    policy.push("injected");
    expect(chatToolPolicy()).not.toContain("injected"); // 新数组：外部修改不污染后续调用
  });

  it("⑲ 混合判定 waive（实测模型对「复现步骤/验收」不稳定）：模型 no + 启发式 yes → yes（确定性证据不被模型否决）；模型 yes 照旧；兜底分支不变", async () => {
    const no = async () => ({ path: "bugfix" as const, tier: "t1" as const, waive: false, title: "t", reason: "r", by: "model" as const });
    const yes = async () => ({ path: "bugfix" as const, tier: "t1" as const, waive: true, title: "t", reason: "r", by: "model" as const });
    expect((await routeRequest("用户登录偶发报错，复现步骤：连登 10 次；验收：npm test 通过", no)).waive).toBe(true);
    expect((await routeRequest("修一下登录", yes)).waive).toBe(true);
    expect((await routeRequest("修一下登录", no)).waive).toBe(false); // 双方都无证据：默认不豁免（契约 21）
  });

  it("⑳ 混合判定 tier 只升不降（契约 20 存疑就高）：模型 t1 + 启发式 t2 → t2；模型 t0 + 启发式 t1 → t1；模型 t2 不被降；前缀分支不猜 tier 的行为不变", async () => {
    expect(maxTier("t1", "t2")).toBe("t2");
    expect(maxTier("t0", "t1")).toBe("t1");
    expect(maxTier("t2", "t0")).toBe("t2");
    const as = (tier: "t0" | "t1" | "t2") => async () => ({ path: "feature" as const, tier, waive: false, title: "t", reason: "r", by: "model" as const });
    expect((await routeRequest("给登录接口加 JWT 鉴权", as("t1"))).tier).toBe("t2"); // 启发式 T2_KW 命中 鉴权
    expect((await routeRequest("加个搜索功能", as("t0"))).tier).toBe("t1"); // 模型低估→抬到 t1 全链（T0 短链不被单方低估放宽）
    expect((await routeRequest("加个搜索功能", as("t2"))).tier).toBe("t2"); // 模型高估不被降
    expect((await routeRequest("1 给登录接口加 JWT 鉴权")).tier).toBe("t1"); // 前缀是明确意志：tier 不猜（既有行为）
  });

  it("㉑ T0_KW 补测：『补一个/两份 测试|用例』命中 t0（旧正则漏判「补一个测试」→ t1）；「补个」回归", () => {
    expect(heuristicRoute("补一个测试").tier).toBe("t0");
    expect(heuristicRoute("补两个用例").tier).toBe("t0");
    expect(heuristicRoute("补测试").tier).toBe("t0");
    expect(heuristicRoute("补个测试盖住登录分支").tier).toBe("t0");
    expect(heuristicRoute("加一个搜索功能").tier).toBe("t1"); // 无关键词仍 t1
  });

  it("㉒ CHAT_KW 英文致谢（实测「thanks a lot」被判 feature）：整句匹配放行；含工作意图不误伤", () => {
    expect(heuristicRoute("thanks a lot").path).toBe("chat");
    expect(heuristicRoute("Thank you!").path).toBe("chat");
    expect(heuristicRoute("Thanks").path).toBe("chat");
    expect(heuristicRoute("thanks, 帮我加个日志").path).toBe("feature"); // 非整句：不误伤
  });

  it("㉓ 提示词契约（契约 26，D1 偏置反转）：问答存疑选 chat；旧偏置句必须消失；仓外答案边界→research；交付动词保底；lastRun 决定六行/五行", () => {
    const p = buildRouterPrompt("路由的逻辑如何？");
    expect(p).toContain("选 chat"); // 偏置已反转：问答拿不准选 chat
    expect(p).not.toContain("存疑就工作不闲聊"); // 旧偏置句不得残留（反向守卫）
    expect(p).toContain("联网"); // 台账 1623 边界：答案在仓外（价格/市售/最新版本）→ research
    expect(p).toContain("必须进 feature/bugfix"); // 明确交付动词且无调研词：不得被反转洗进 chat
    expect(p).toContain("tier 照填 t1"); // 实测模型会照「t1/no」真写 no——歧义已修
    expect(p).toContain("五行");
    expect(p).not.toContain("followup");
    expect(p).toContain("请求：路由的逻辑如何？");
    const q = buildRouterPrompt("接着上面做", "调研登录方案");
    expect(q).toContain("六行");
    expect(q).toContain("followup: yes");
    expect(q).toContain("上一轮已完成的需求（可能被承接）：调研登录方案");
  });
  it("㉔ ops 路由（契约 30）：启发式 动词∧对象∧非问句形 → ops，修复/调研类优先；问句形不进 ops；前缀 5 强制并剥离（不经模型）；无 git 降级 research 且理由含 ops；模型返回 ops 透传；提示词含 ops 定义与边界、path 行含 ops、五行/六行不变", async () => {
    for (const t of ["这个多余分支若是已经 Merge 过来，就清理", "合并 PR #2", "清理已合并冗余分支", "删掉那个不用的 worktree", "clean up merged branch"]) {
      expect(heuristicRoute(t).path, t).toBe("ops");
    }
    expect(heuristicRoute("修复合并分支后的报错").path).toBe("bugfix"); // 修复类优先于 ops
    expect(heuristicRoute("调研分支清理策略").path).toBe("research"); // 调研类优先于 ops
    expect(heuristicRoute("把这两个函数合并").path).toBe("feature"); // 无 ops 对象：改代码不是 ops
    expect(heuristicRoute("删掉 main 里的调试代码").path).toBe("feature");
    expect(heuristicRoute("为什么合并动作都要创建一个分支？").path).not.toBe("ops"); // 问句形不进 ops（宁漏判不误判）
    expect(heuristicRoute("合并一下分支好不好？").path).not.toBe("ops");
    expect(heuristicRoute("清理已合并分支").reason).toContain("运维");
    // 前缀 5：强制 ops、剥离前缀、优先于模型
    expect(parsePrefix("5 清理已合并分支")).toEqual({ path: "ops", text: "清理已合并分支" });
    const p = await routeRequest("5 清理已合并分支", async () => ({ path: "feature", tier: "t1" as const, waive: false, title: "x", reason: "模型说", by: "model" as const }));
    expect(p).toMatchObject({ path: "ops", by: "prefix", text: "清理已合并分支" });
    expect(p.title).toBe("清理已合并分支");
    // 无 git：ops 不在豁免名单，降级 research 且理由含 ops
    const nogit = await routeRequest("清理已合并分支", async () => ({ path: "ops", tier: "t1" as const, waive: false, title: "t", reason: "r", by: "model" as const }), { allowCodePaths: false });
    expect(nogit.path).toBe("research");
    expect(nogit.by).toBe("heuristic");
    expect(nogit.reason).toContain("无 git");
    expect(nogit.reason).toContain("ops 需 git 仓库");
    // 模型分支：ops 透传（title/waive/tier 照旧）
    const m = await routeRequest("把 PR #3 合进去", async () => ({ path: "ops", tier: "t1" as const, waive: true, title: "合并 PR #3", reason: "运维动作", by: "model" as const }));
    expect(m).toMatchObject({ path: "ops", by: "model", title: "合并 PR #3", waive: true });
    // 提示词契约：七选一（含 prototype）+ ops 定义与边界；输出行含 ops；五行/六行不受影响
    const pr = buildRouterPrompt("合并 PR #2");
    expect(pr).toContain("七选一");
    expect(pr).toContain("prototype=原型先行");
    expect(pr).toContain("ops=运维直通");
    expect(pr).toContain("把两个函数合并");
    expect(pr).toContain("path: feature|bugfix|research|prd|ops|prototype|chat");
    expect(pr).toContain("五行");
    expect(pr).not.toContain("followup");
    expect(buildRouterPrompt("接着上面做", "调研登录方案")).toContain("六行");
  });

  it("㉕ chore 降级路由（20261227-1414 实测：前缀 feature「升级 pi 依赖至」走 t1 全链 2h）：关键词命中→t0；t2 风险词拦住；前缀路径同样降级；模型 t1 不抬回", async () => {
    expect(heuristicRoute("升级依赖到最新版").tier).toBe("t0");
    expect(heuristicRoute("bump-pi 到 1.12.0").tier).toBe("t0");
    expect(heuristicRoute("升级 SDK 并锁步").tier).toBe("t0");
    expect(heuristicRoute("升级认证模块的依赖").tier).toBe("t2"); // T2 优先：风险词拦住 chore 降级
    expect(heuristicRoute("升级用户体系").tier).toBe("t1"); // 升级≠chore：无依赖/SDK 词不误伤
    const as = (tier: "t0" | "t1" | "t2") => async () => ({ path: "feature" as const, tier, waive: false, title: "t", reason: "r", by: "model" as const });
    expect((await routeRequest("升级 pi 依赖至 1.12.0", as("t1"))).tier).toBe("t0"); // chore 确定性证据：模型 t1 不抬回
    expect((await routeRequest("升级依赖（含数据迁移脚本）", as("t1"))).tier).toBe("t2"); // t2 风险词仍就高
    expect((await routeRequest("1 升级 pi 依赖至")).tier).toBe("t0"); // 前缀路径同样降级（本次实测痛点）
    expect((await routeRequest("1 给登录接口加 JWT 鉴权")).tier).toBe("t1"); // 非 chore 前缀行为不变（⑳ 既有钉不变）
  });
});

describe("贴报错直达修复（契约 39）", () => {
  it("堆栈特征（帧行+错误词）→ bugfix 直达；普通文本/纯问句不误判", () => {
    const stack = "TypeError: Cannot read properties of undefined\n    at exports.render (/app/src/ui.js:42:13)\n    at Module._compile (node:internal,1:1)";
    const r = heuristicRoute(stack);
    expect(r.path).toBe("bugfix");
    expect(r.reason).toContain("堆栈特征");
    expect(heuristicRoute("随便聊聊，at 十点开会讨论处理流程").path).not.toBe("bugfix"); // 无堆栈特征不误判（BUGFIX_KW 亦不命中）
    expect(heuristicRoute("这个 bug 是怎么产生的？想了解原理").path).toBe("chat"); // 诊断问句 → 只读直答（v2.3 偏置：问答不产文件；live 测试「这个报错是什么原因？」同口径）
  });
  it("isStackTrace 纯函数：Python traceback / :d+:d 位置标记也认；无帧行不认", () => {
    expect(isStackTrace("Traceback (most recent call last):\n  File \"a.py\", line 3, in <module>\n    boom")).toBe(true);
    expect(isStackTrace("warning: config at line 10:20 loaded")).toBe(false); // 无 at 帧行
    expect(isStackTrace("at 十点开会")).toBe(false);
  });
});

describe("问答兜底守卫（2026-12-27 account 实测）", () => {
  it("模型路由失败时：原型/PRD/调研问句与讨论类输入 → chat，不建 run 不落文件；含明确交付指令的问句仍工作", () => {
    expect(isQaLikeForRouting("这个原型适合android端吗？ 我看需要上下滚动")).toBe(true);
    expect(heuristicRoute("这个原型适合android端吗？ 我看需要上下滚动").path).toBe("chat");
    expect(heuristicRoute("基于本PRD，讨论实现这个需要什么技术架构？ 先不落文档，我们交互沟通").path).toBe("chat");
    expect(heuristicRoute("什么情况？ 并没有架构讨论").path).toBe("chat");
    expect(heuristicRoute("那接下来需要我做什么？").path).toBe("chat");
    expect(heuristicRoute("你说的讨论 ‘会话转录 ~/.genpi/sessions/x.jsonl’ 我并没有看到").path).toBe("chat");
    expect(heuristicRoute("为什么这里要迁移？").path).toBe("chat");
    expect(isQaLikeForRouting("能不能加个日志？")).toBe(false);
    expect(heuristicRoute("能不能加个日志？").path).toBe("feature");
    expect(heuristicRoute("对比一下 vitest 和 jest").path).toBe("research"); // 系统性对比仍 research（要选型结论）
    expect(heuristicRoute("调研一下 SSR 可行性").path).toBe("research");
    expect(heuristicRoute("我需要做一个原型需求：android app").path).toBe("prototype");
    expect(heuristicRoute("基于本原型，出一份需求PRD文档").path).toBe("prd");
    expect(heuristicRoute("基于原型和 PRD 制定实施计划并实现").path).toBe("feature"); // 下一步计划不被 PRD 关键词截回 prd
    expect(heuristicRoute("what is worktree?").path).toBe("chat");
    expect(heuristicRoute("why does the router fall back").path).toBe("chat");
    expect(isQaLikeForRouting("can you add a login page?")).toBe(false); // 英文礼貌工作请求仍工作
  });

  it("模型路由失败显式记录 routerError（不静默）；无 git 项目问句仍 chat，明确 PRD 请求仍 prd", async () => {
    const fail = async () => {
      throw new Error("429 已达到 5 小时的使用上限");
    };
    const r = await routeRequest("这个原型适合android端吗？ 我看需要上下滚动", fail);
    expect(r.by).toBe("heuristic");
    expect(r.path).toBe("chat");
    expect(r.routerError).toContain("429");
    const r2 = await routeRequest("什么情况？ 并没有架构讨论", fail, { allowCodePaths: false });
    expect(r2.path).toBe("chat"); // 不再被无 git 降级成 research
    expect(r2.routerError).toContain("429");
    const r3 = await routeRequest("基于本PRD，出一份需求PRD文档", fail, { allowCodePaths: false });
    expect(r3.path).toBe("prd");
  });
});

describe("启发式分层 + 语言门（v0.4 校准闭环前置）", () => {
  it("㉖ 语言门：英文请求命中 EN 词表不再漏判落默认 feature；中文规则对纯英文零误伤", () => {
    expect(heuristicRoute("please fix the login crash").path).toBe("bugfix");
    expect(heuristicRoute("investigate caching options and compare trade-offs").path).toBe("research");
    expect(heuristicRoute("clean up merged branch").path).toBe("ops");
    expect(heuristicRoute("hello!").path).toBe("chat");
    expect(heuristicRoute("write a PRD for the search feature").path).toBe("prd");
    expect(heuristicRoute("add a login page").path).toBe("feature"); // 无关键词：默认 feature 不变
    expect(heuristicRoute("this is a security related upgrade of dependencies").tier).toBe("t2"); // EN 风险词入 tier 下限
  });

  it("㉙ 确定性证据层（deterministicSignals）：waive/tier/chore 与 heuristicRoute 语义一致，可独立被 routeRequest 消费", () => {
    expect(deterministicSignals("加导出功能，验收标准：导出 csv 打开正常")).toMatchObject({ waive: true, tier: "t1", chore: false });
    expect(deterministicSignals("升级依赖到最新版")).toMatchObject({ tier: "t0", chore: true });
    expect(deterministicSignals("升级认证模块的依赖")).toMatchObject({ tier: "t2", chore: false }); // T2 拦住 chore
    expect(heuristicRoute("升级依赖到最新版").tier).toBe("t0"); // 组合输出与信号层一致
  });

  it("㉚ 路由分歧回流（校准闭环）：soft 层与模型分歧落 conflictWith（不改判），一致不带字段；兜底分支无分歧概念", async () => {
    const m = await routeRequest("帮我修登录报错", async () => ({ path: "chat", tier: "t1" as const, waive: false, title: "t", reason: "模型判 chat", by: "model" as const }));
    expect(m.conflictWith).toBe("bugfix"); // soft 层判 bugfix：分歧留痕，不覆盖模型
    expect(m.path).toBe("chat");
    const agree = await routeRequest("帮我修登录报错", async () => ({ path: "bugfix", tier: "t1" as const, waive: false, title: "t", reason: "r", by: "model" as const }));
    expect(agree.conflictWith).toBeUndefined();
    const h = await routeRequest("随便一句话", async () => { throw new Error("模型不可用"); });
    expect(h.by).toBe("heuristic"); // 兜底分支本身就是 soft 层产物，无分歧
    expect(h.conflictWith).toBeUndefined();
  });
});

describe("prototype 原型先行路由（v0.5）", () => {
  it("㉛ 软关键词：中文/英文命中 prototype；不误伤真正实现与修复请求", () => {
    expect(heuristicRoute("给这个 SaaS 做个登录页原型").path).toBe("prototype");
    expect(heuristicRoute("先出个原型看看交互").path).toBe("prototype");
    expect(heuristicRoute("build a quick prototype for the checkout flow").path).toBe("prototype");
    expect(heuristicRoute("为落地页画个 wireframe").path).toBe("prototype");
    expect(heuristicRoute("实现这个原型对应的真实功能").path).toBe("feature"); // 实现意图不误入原型
    expect(heuristicRoute("修一下原型页的报错").path).toBe("bugfix"); // 修复类优先
    expect(heuristicRoute("调研一下原型工具选型").path).toBe("research"); // 调研类优先
  });

  it("㉜ 前缀 6 强制 prototype 并剥离；无 git 目录不降级（原型不依赖隔离分支）", async () => {
    expect(parsePrefix("6 给跨境商城做个原型")).toEqual({ path: "prototype", text: "给跨境商城做个原型" });
    const p = await routeRequest("6 给跨境商城做个原型", async () => ({ path: "feature", tier: "t1" as const, waive: false, title: "x", reason: "模型说", by: "model" as const }));
    expect(p).toMatchObject({ path: "prototype", by: "prefix" });
    const nogit = await routeRequest("给跨境商城做个原型", async () => ({ path: "prototype", tier: "t1" as const, waive: false, title: "x", reason: "模型说", by: "model" as const }), { allowCodePaths: false });
    expect(nogit.path).toBe("prototype"); // 无 git 可用：原型产物落运行目录，不建分支
  });
});
