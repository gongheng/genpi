// LoopEngine——产品核心深模块：状态机驱动、GATE 死等、fail budget、单活跃锁、steering 队列
// 契约 3（GATE 无 decide 不转移）/ 6（budget 耗尽 STOP）/ 13（steering 回合内直注优先，边界队列兜底）/ 15（单活跃 run）
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { ResolvedConfig } from "../config";
import type { CommandEvidence, EngineEvent, GateDecision, PathId, RunId, RunRecord, StateId, StepEvent, StepResult, StepRunner, StepSpec, Tier } from "../types";
import type { Ledger } from "./ledger";
import { chainFor, gateAutoReason, isValidState, PATHS, roleFor, type PathDef } from "./paths";
import { isStackTrace } from "../router";
import { extractAcceptanceCommands, hasCheckboxTasks, parseUnchecked, TASKS_FORMAT_DEFECT, taskAcceptanceCommands, tick, traceDefect } from "./tasks";
import { ARTIFACT_FILE, artifactDefect, criticBlockedItems, readCriticVerdict } from "./artifacts";
import { ensureTempGitignored, prototypeLinkDefect, screenshotsDir } from "./prototype";
import { VERIFY_SECTION, emptyFactsTemplate, trimFactsForInjection } from "./facts";
import { masksExitCode } from "../agent/step-runner";
import { addRunToThread, formatThreadContext, promoteThreadMemory, readThread, readThreadMemory, threadDir } from "./threads";

export interface ResourceProvider {
  byState(state: StateId): string[];
  preamble(): string;
}

export interface GitOps {
  ensureWorktree(projectRoot: string, runId: string, branchPrefix: string, worktreeDir: string): Promise<{ path: string; baseSha?: string; created: boolean }>;
  /** T38/C4：worktree 新建后依赖引导（如 npm ci）；失败由引擎告警不阻塞；signal 支持中断（日常手感#2：引导期 escape/stop 可断） */
  setup(worktreeDir: string, command: string, signal?: AbortSignal): Promise<{ code: number; out: string }>;
  mrPreview(worktreeDir: string, baseSha?: string): Promise<string | null>;
  pushAndMr(worktreeDir: string, opts: { mrTarget: string; runId: string; summary: string; bodyFile?: string }): Promise<{ mode: "mr" | "manual"; url: string }>;
  /** 契约 31：GATE_MR 批准后批准即合并——gh pr merge --rebase → 确认 MERGED → 清 worktree/本地分支/远端分支 → 主仓 base ff 同步；合并失败零删除、不判 run 失败 */
  mergeAndClean(projectRoot: string, worktreeDir: string, o: { runId: string; prUrl: string }): Promise<{ ok: boolean; note: string; prUrl: string }>;
}

export class GenpiActiveRunError extends Error {
  constructor(id: string) {
    super(`已有活跃 run: ${id}（同项目同时仅一个，契约 15）`);
  }
}

export interface EngineDeps {
  runner: StepRunner;
  ledger: Ledger;
  resources: ResourceProvider;
  git: GitOps;
  config: ResolvedConfig;
  projectRoot: string;
  emit(e: EngineEvent): void;
  ask(prompt: string): Promise<string>;
  /** 契约 43/44：引擎侧命令执行（逐任务即时验收 / 仓库结构图）——缺省由 bootstrap 注入 shell exec */
  exec?(cwd: string, cmd: string, signal?: AbortSignal): Promise<{ code: number; out: string }>;
}

export const STATE_INSTRUCTIONS: Partial<Record<StateId, string>> = {
  CLARIFY: "拷问式澄清（契约 46）并产出 requirements.md（背景与目标/范围内/范围外/功能需求/验收标准/开放问题，节用 markdown 标题——缺节不放行）：先读仓库代码与事实卡，能自查的不问用户；一轮一问（紧密子问题可合并），每问以 ❓ 开头并附 2–4 个具体选项供快速确认（用户可自答）；收到答案先 1–2 句确认决策，再基于答案追问下一个分支；决策分支走完即产出 requirements.md 保存到运行目录（验收标准必须可测；决策记录写入对应条目）",
  DESIGN: "写 design.md（动机与范围/技术方案/行为契约，节用 markdown 标题——缺节不放行），保存到运行目录",
  CRITIC: "设计评审（只审不写）：读运行目录 requirements.md（无则以需求原话为基准）与 design.md 逐条核对（需求覆盖/技术可行），产出 critic.md（## 覆盖矩阵：需求要点 ↔ 设计对应；## 阻断项：不解决就不能进计划的问题，每项一行 `- [ ] 描述`，无则写「无」——节用 markdown 标题，缺节不放行；阻断项会被引擎解析并打回 DESIGN）",
  PLAN: "基于 design.md 与 requirements.md 写 tasks.md（原子任务清单，每个任务一行以 `- [ ] ` 开头、行内含文件/步骤/验收命令——引擎按 `- [ ]` 行逐任务驱动 IMPLEMENT，无此格式不被接受；验收命令须可失败——优先裸命令（npm test/grep -q/diff），管道末段须为可断言命令（grep/test/diff/jq 等），echo/true/$(…)/末段 head|tail 管道会被机器剔除）；契约 42 追溯：每个任务行末标注对应需求编号（如 (MUST-1)），requirements.md 的每条 MUST 都必须有任务覆盖——引擎做双向追溯校验，断链不放行",
  IMPLEMENT: "按 tasks.md 逐任务实现（TDD：先红后绿），完成后在 tasks.md 勾销",
  VERIFY: "运行项目验证命令（测试/构建/lint），逐条记录命令与 exit code。证据纪律：evidence 只能包含本步用 bash 工具真实逐条执行的命令——用 read 查看文件不算执行（要看内容就跑 cat）；探索性复合命令（含 ; 或 || 或 $(）不要写进 evidence，需要验证就单独重跑该命令",
  REPRODUCE: "复现 bug：给出最小复现步骤与证据",
  ROOT_CAUSE: "定位根因：数据流追踪，给出证据链",
  FIX: "按根因修复（最小 diff，不顺手重构）",
  REVIEW: "审查变更：spec 符合度 + 代码质量两轴",
  RESEARCH: "调研并产出 conclusion.md（结论/依据/引用清单，节用 markdown 标题——缺节不放行）",
  DEBUG: "诊断 VERIFY 失败：重跑失败命令，定位根因与最小修复方案，写入运行目录 diagnosis-latest.md（修复态会自动读取）。写完文件后必须按本步约定提交结果（submit_result 工具，无法调工具时用 yaml 结果块结尾 ok/summary/artifacts/evidence），没有结果即判失败",
  PRD: "写 prd.md（背景与目标/用户故事/验收标准/非目标/优先级与分期，节用 markdown 标题——缺节不放行），保存到运行目录",
  EXECUTE: "执行运维操作（ops，契约 30）：先只读核对事实（分支 / 工作树 / PR 状态）→ 列出将变更的引用与不可逆项 → 再执行；删分支 / worktree 类命令执行前 MUST 以单行 ❓ 向用户确认（需求原话或 CLARIFY 勾选已逐项指明对象的可跳过）；结果报告合并 / 删除 / 保留了什么",
  DESIGN_SYSTEM: "产出设计系统 design-system.md（风格与模式/配色/字体/页面结构/反模式，节用 markdown 标题——缺节不放行）：①优先使用 ui-ux-pro-max 技能——检测 ~/.agents/skills/ui-ux-pro-max/scripts/search.py 或 .agents/skills/ui-ux-pro-max/scripts/search.py 是否存在，存在则运行 python3 <路径> \"<需求关键词>\" --design-system -f markdown（需求关键词取自需求描述的产品类型），把输出整理成 design-system.md 各节；②技能不存在则自行按行业惯例产出（配色给出具体色值、字体给出具体组合、反模式至少 3 条）；③页面结构节列出原型将覆盖的页面清单（与需求核心流程对应）",
  PROTOTYPE: "按运行目录 design-system.md 写静态原型页集到运行目录 prototype/ 子目录：①入口必须为 prototype/index.html（单文件 HTML + Tailwind CDN，双击可开，无构建依赖、无业务逻辑）；②页面集合覆盖 design-system.md 页面结构节列出的全部页面，页面间相对链接互跳（导航可走通——引擎会做死链机器校验，死链不放行）；③严格遵循设计系统的配色/字体/反模式（不引入清单外颜色）；④可用 --persist 产出的 preview.html 仅作设计参考，不属交付物；⑤产出后按方法论「浏览器自检」节做渲染证据——优先 playwright-cli（file: 协议需 config allowUnrestrictedFileAccess 且 --config 仅 open 时生效，命令序列照方法论执行）；不可用则提示安装命令并跳过；⑥完成后在结果块 artifacts 里列出全部页面文件与截图（相对运行目录路径）",
};

const QA_MAX_ROUNDS = 5;
const now = () => new Date().toISOString();
/** 产出文档的状态：指令强制标题用简短动宾短语，不复述需求原话（T22） */
const ARTIFACT_STATES = new Set<StateId>(["CLARIFY", "DESIGN", "CRITIC", "PLAN", "PRD", "RESEARCH", "DESIGN_SYSTEM"]);
/** 产物落需求线共享工作区的状态；其余（PLAN 任务清单/IMPLEMENT/VERIFY/DEBUG 诊断等）是 run 专属执行文件，
 *  留在 runDir——避免下一 run/另一可续跑 run 复用旧的 tasks.md（IMPLEMENT 全勾选短路、VERIFY 误用旧验收命令）。 */
const THREAD_PRODUCT_STATES = new Set<StateId>(["CLARIFY", "DESIGN", "CRITIC", "RESEARCH", "PRD", "DESIGN_SYSTEM", "PROTOTYPE"]);

/** 回合内直注包装：标明用户中途指示 + 重申本步结果协议（插话调整方向，不得破坏 StepResult 协议——
 *  模型在插话后仍须提交结果（submit_result 工具，或 yaml 结果块回退），parseResult/工具捕获才能结算本步）。 */
function steerLive(text: string): string {
  return `# 用户新指示（steering，立即调整方向）\n${text}\n# 本步结束仍须按原约定提交结果（ok/summary/artifacts/evidence）`;
}

export class LoopEngine {
  private steering = new Map<RunId, string[]>();
  private qa = new Map<RunId, string>();
  private parentCtx = new Map<RunId, { request: string; runDir: string }>(); // 契约 24/A：承接轮的前轮需求与产物目录（start 时解析缓存，进程内有效）
  private lastSum = new Map<RunId, string>(); // 末步工作态摘要（T34）：实例级——GATE 批准后重新 drive 不清零（局部变量曾致 run_done/会话摘要丢要点）
  private pendingAbort = false; // 会话间隙（建会话/Q&A 等待）收到的中断，下一 step 前消费（契约 19）
  private driving: symbol | null = null; // 当前 drive 循环的代际令牌：中断仅对活跃循环生效；同 run 的 stop→resume 会产生新代际，旧 drive 据此识别自己已被取代（自审七遍）
  private drivingRunId: RunId | null = null; // 当前代际对应的 run（driving 令牌的附属）
  private setupAbort: AbortController | null = null; // 依赖引导（worktreeSetup）执行中的中断控制器（日常手感#2）
  private setupDone: Promise<boolean> | null = null; // 引导续体（含中断落账）——stop 委托给它并等待，保证单写者
  private runUsage = new Map<RunId, { input: number; output: number }>(); // 全程用量聚合（日常手感#4：run_done 携带总账）
  private machineFail = new Map<RunId, string>(); // 机器校验失败原因（当前唯一生产者：PLAN 产物校验）——注入重试指令，drive 的 ok 分支清除；与「模型自报失败」区分：这是引擎判的
  private gateNote = new Map<RunId, string>(); // 门禁打回意见（decide request_changes）：注入重做态指令——原只落史不注入，模型盲改（自审发现，全路径共性修复）
  private pendingSessionIds = new Map<RunId, string[]>(); // 待落账的本步会话 id（#runStep 收集，drive 层单写者落账——与 runUsage 同模式）
  /** 需求线（thread）运行态：该 run 的产物目录与需求线 id。旧 run 无 threadId → 产物仍落 runDir（兼容）。 */
  private artifactDirs = new Map<RunId, string>();
  private runThreads = new Map<RunId, string>();

  constructor(private deps: EngineDeps) {}

  /** 发射统一出口：run 离开 active/gate 的两个终态事件同步释放单活跃占位（契约 15，P1/TOCTOU）。
 *  fire-and-forget：释放与下一 start 的 acquire 竞态由接管逻辑兑底（占位指向终态即重写）。 */
  #emit(e: EngineEvent): void {
    if (e.type === "run_done" || e.type === "run_stopped") {
      void this.deps.ledger.releaseActive(this.deps.projectRoot, e.runId).catch(() => {});
      // 终态回收 per-run 内存（卫生项：长会话多 run 不泄漏；resume 需要的上下文均从台账重建——契约 7/E7）
      this.steering.delete(e.runId);
      this.qa.delete(e.runId);
      this.lastSum.delete(e.runId);
      this.parentCtx.delete(e.runId);
      this.runUsage.delete(e.runId);
      this.machineFail.delete(e.runId);
      this.gateNote.delete(e.runId);
      // 注意：pendingSessionIds 不在此回收——它是「待落账」而非「运行时上下文」：run_stopped 可能早于 drive 的
      // 最后一次写（Q&A 挂起期间 stop：事件已发、drive 仍挂在 ask 上），此处删会把本步会话 id 丢掉。由 #driveLoop finally 清理。
    }
    this.deps.emit(e);
  }

  /** 原子占位（契约 15）：竞态败者把本 run 置 stopped 留 resume 出路，不留 active 孤儿卡死后续 start。
   *  owner token 之后，另一个实例驱动「同一个 run」也会被拒——此时绝不能把该 run 置 stopped
   *  （那会改掉胜者正在推进的台账），只抛错让调用方提示已有活跃 run。 */
  async #acquireOrStop(runId: RunId, runDir: string): Promise<void> {
    const held = await this.deps.ledger.tryAcquireActive(this.deps.projectRoot, runId);
    if (held && held !== runId) {
      const rec = await this.deps.ledger.readRun(runDir);
      rec.status = "stopped";
      await this.deps.ledger.writeRun(runDir, rec);
      await this.deps.ledger.appendHistory(runDir, { ts: now(), from: rec.currentState, to: rec.currentState, event: "single_active_lost", note: `单活跃竞态：${held} 已占位，本 run 转 stopped 可 --resume` });
      throw new GenpiActiveRunError(held);
    }
    if (held) throw new GenpiActiveRunError(held); // 同一 run 已被另一持有者驱动：不写台账，直接拒绝
  }

  async start(
    path: PathId,
    request: string,
    onCreated?: (runId: RunId) => void,
    opts?: { tier?: Tier; waiveClarify?: boolean; waiveReason?: string; title?: string; parentRunId?: RunId; routeBy?: string; routeReason?: string; threadId?: string },
  ): Promise<RunId> {
    // 契约 15：单活跃原子占位（wx 锁）取代 listRuns 检查——两实例并发 start 不再双双通过（TOCTOU）
    const { runId, runDir } = await this.deps.ledger.initRun(this.deps.projectRoot, path, request, opts?.title);
    await this.#acquireOrStop(runId, runDir);
    const rec = await this.deps.ledger.readRun(runDir);
    if (opts?.threadId) {
      // 需求线：同一需求的持续工作区——产物落 threadDir（跨 run 累积），runDir 只存 run.json/phase-history。
      rec.threadId = opts.threadId;
      this.runThreads.set(runId, opts.threadId);
      this.artifactDirs.set(runId, threadDir(this.deps.projectRoot, opts.threadId));
      const prior = readThread(this.deps.projectRoot, opts.threadId);
      const prevRun = prior?.runIds.at(-1);
      if (!rec.parentRunId && prevRun) rec.parentRunId = prevRun; // 同线自动承接，不依赖路由 followUp
      addRunToThread(this.deps.projectRoot, opts.threadId, { id: runId, title: rec.title, request });
    }
    if (opts?.parentRunId) {
      rec.parentRunId = opts.parentRunId; // 契约 24/A：承接轮落账；前轮产物目录注入指令（先读再动手）
      await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "INIT", to: "INIT", event: "context_attached", note: opts.parentRunId });
      try {
        const pDir = await this.deps.ledger.runDir(this.deps.projectRoot, opts.parentRunId);
        const pRec = await this.deps.ledger.readRun(pDir);
        this.parentCtx.set(runId, { request: pRec.request, runDir: pDir });
      } catch {
        /* 前轮已删除：静默降级为无前轮上下文（契约 10 精神） */
      }
    }
    if (opts?.tier) {
      rec.tier = opts.tier; // 契约 20：tier 全路径落账（审计统一）；链变体仅 feature，T2 指令强化 bugfix REVIEW 同样消费
      // T30 观测性：路由决策全量入史（path/by/tier/waive/followUp/title/理由），/genpi log 与 T31 校准的数据源
      await this.deps.ledger.appendHistory(runDir, {
        ts: now(),
        from: "INIT",
        to: "INIT",
        event: "routed",
        note: `path=${path} by=${opts.routeBy ?? "?"} tier=${opts.tier}${opts.waiveClarify ? " waive=yes" : ""}${opts.parentRunId ? ` followUp=${opts.parentRunId}` : ""}${opts.title ? ` title=${opts.title}` : ""}${opts.routeReason ? ` · ${opts.routeReason}` : ""}`,
      });
    }
    const def = PATHS[path];
    const chain = chainFor(def, rec.tier);
    if (opts?.waiveClarify && chain.includes("CLARIFY")) {
      // 契约 21：需求证据完整豁免澄清——直入后续态，理由落史（T0 短链无 CLARIFY 自然不触发）
      // 契约 41：豁免 = 原话即规格（验收标准/复现命令已附），需求确认门一并跳过
      const afterClarify = chain[chain.indexOf("CLARIFY") + 1];
      rec.currentState = afterClarify === "GATE_REQ" ? chain[chain.indexOf("GATE_REQ") + 1] : afterClarify;
      await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "INIT", to: rec.currentState, event: "clarify_waived", note: opts.waiveReason ?? "路由判定需求证据完整" });
    }
    await this.deps.ledger.writeRun(runDir, rec);
    onCreated?.(runId); // runId 在 drive 前即回调：调用方（TUI）在初始 drive 期间即可响应 escape/steering
    if (path === "feature" && !existsSync(join(this.deps.projectRoot, ".genpi", "facts.md"))) {
      // 契约 45：项目宪法引导（一次性提示，不阻塞——facts 是增益）
      this.#emit({ type: "run_notice", runId, note: "💡 跑 `genpi init` 生成 .genpi/facts.md 项目事实卡草稿（扫描仓库自动识别技术栈与命令；约定/禁区人工补）——确认后每 step 自动注入；本轮先继续，VERIFY 通过的命令会自动补录" });
    }
    if (def.needsWorktree) {
      try {
        // 引导被用户中断：run 已置 stopped（setup_aborted 落史），不进 drive
        if (await this.#ensureRunWorktree(runId, runDir, rec, def)) return runId;
      } catch (e) {
        // 失败不留孤儿 active（会卡死后续 start），也不让 drive 回落主树实施（违反契约 5）——置 stopped 留 resume 出路
        await this.#stopForWorktreeFailure(runId, runDir, rec, e);
        throw e; // 调用方（TUI）自报 ⚠
      }
    }
    if (def.id === "prototype") {
      // 截图目录进 .temp/（幂等 gitignore）：截图是一次性渲染证据，不进台账永久区——用户可随时整体删除
      try { ensureTempGitignored(this.deps.projectRoot) } catch { /* gitignore 写失败非致命：截图未被忽略，用户可手动加（幂等：下次 run 重试） */ }
    }
    await this.drive(runDir, def);
    return runId;
  }

  async resume(runId: RunId): Promise<void> {
    const runDir = await this.deps.ledger.runDir(this.deps.projectRoot, runId);
    const rec = await this.deps.ledger.readRun(runDir);
    if (rec.threadId) {
      this.runThreads.set(runId, rec.threadId);
      this.artifactDirs.set(runId, threadDir(this.deps.projectRoot, rec.threadId));
    }
    // T38/E7：承接上下文从台账重建（不信内存——进程重启后 parentCtx 丢失，契约 24/A 不应降级）
    if (rec.parentRunId && !this.parentCtx.has(runId)) {
      try {
        const pDir = await this.deps.ledger.runDir(this.deps.projectRoot, rec.parentRunId);
        const pRec = await this.deps.ledger.readRun(pDir);
        this.parentCtx.set(runId, { request: pRec.request, runDir: pDir });
      } catch {
        /* 前轮已删除：静默降级（与 start 同策略） */
      }
    }
    const def = PATHS[rec.path];
    if (rec.status === "done" || rec.status === "rejected") throw new Error(`run ${runId} 状态 ${rec.status} 不可恢复`);
    // 契约 15：resume 同样占位——另一 run 活跃时拒绝；本实例自持幂等；另一实例驱动同一 run 也拒绝；
    // 崩溃残留（持有者 pid 不可达）由 ledger 的原子接管恢复
    await this.#acquireOrStop(runId, runDir);
    // 契约 5（P0 补全）：终态检查/占位之后才补 worktree——要驱动了才动 git，
    // 否则 resume 一个已终态且 worktree 已被 clean 的 run 会先白建 worktree+分支再抛「不可恢复」；
    // needsSetup（上次引导中断/失败）同样进入：重试引导而非带着缺失 deps 烧预算
    if (def.needsWorktree && (rec.needsSetup || !rec.worktree || !existsSync(rec.worktree))) {
      // 引导连续失败 ≥3：resume 上屏强提醒（配置问题重试无益）——软处理：仍按指示重试，成功即清零（2026-12-27 审查）
      if ((rec.setupFailures ?? 0) >= 3) {
        this.#emit({ type: "run_warning", runId, note: `依赖引导已连续失败 ${rec.setupFailures} 次——请检查 .genpi/config.json 的 worktreeSetup（本次仍按指示重试，成功即清零计数）` });
      }
      rec.worktree = undefined;
      try {
        if (await this.#ensureRunWorktree(runId, runDir, rec, def)) return; // 引导又被中断：已置 stopped
      } catch (e) {
        await this.#stopForWorktreeFailure(runId, runDir, rec, e);
        throw e;
      }
    }
    if (rec.status === "gate" || (rec.status === "stopped" && def.gates[rec.currentState])) {
      // 契约 32：策略自动批准的门禁不重开人工审批——置回 active 由 drive 落在门禁态走自动分支
      if (def.gates[rec.currentState] && gateAutoReason(rec.currentState, this.deps.config.gates, rec.tier)) {
        rec.status = "active";
        await this.deps.ledger.writeRun(runDir, rec);
        await this.drive(runDir, def);
        return;
      }
      // stopped 停在门禁态同样重开（契约 19：转 stopped 可续跑，v1.8 修正与提示语/README 的一致性）
      rec.status = "gate";
      rec.gateSinceTs = now();
      await this.deps.ledger.writeRun(runDir, rec);
      const gate = def.gates[rec.currentState];
      const preview =
        gate?.artifact === "mr" && rec.worktree ? await this.deps.git.mrPreview(rec.worktree, rec.baseSha) : undefined;
      const rounds = rec.gateRounds?.[rec.currentState] ?? 0; // 重开同样带轮次（与 drive 门禁分支一致，防 cap-stopped 后重开信息丢失）
      this.#emit({
        type: "gate_opened",
        runId,
        gate: rec.currentState,
        artifactPath: gate?.artifact === "mr" ? "MR 变更摘要" : this.#gateArtifactPath(runId, runDir, gate?.artifact ?? ""),
        ...(preview ? { preview } : {}),
        ...(gate?.artifact === "mr" ? { consequence: gateMrConsequence(rec.tier, preview) } : {}), // 交互 P1：同 drive 门禁分支
        ...(rounds > 0 ? { rounds, roundsCap: this.deps.config.gateChangeBudget } : {}),
      });
      return; // 重新摆上 GATE，继续死等 decide
    }
    rec.status = "active";
    await this.deps.ledger.writeRun(runDir, rec);
    if (def.id === "prototype") {
      try { ensureTempGitignored(this.deps.projectRoot) } catch { /* gitignore 写失败非致命：截图未被忽略，用户可手动加（幂等：下次 run 重试） */ }
    }
    await this.drive(runDir, def);
  }

  async decide(runId: RunId, d: GateDecision): Promise<void> {
    const runDir = await this.deps.ledger.runDir(this.deps.projectRoot, runId);
    const rec = await this.deps.ledger.readRun(runDir);
    if (rec.status !== "gate") throw new Error(`run ${runId} 不在 GATE 态（当前 ${rec.status}）`);
    const def = PATHS[rec.path];
    const gate = def.gates[rec.currentState];
    if (!gate) throw new Error(`${rec.currentState} 不是 GATE`);
    this.#emit({ type: "gate_resolved", runId, gate: rec.currentState, decision: d });
    await this.deps.ledger.appendHistory(runDir, { ts: now(), from: rec.currentState, to: rec.currentState, event: `gate_${d.kind}`, note: d.note });
    if (rec.currentState === "GATE_DESIGN") rec.criticVerdict = undefined; // 契约 35：裁决已消费，打回后由新一轮 CRITIC 重出
    if (d.kind === "reject") {
      rec.status = "rejected";
      rec.gateSinceTs = undefined;
      await this.deps.ledger.writeRun(runDir, rec);
      await this.#logConversation(runId, rec.path, rec.request, "rejected", "人工终止（产物保留）");
      this.#emit({ type: "run_done", runId, summary: "人工终止（产物保留）", ...(this.runUsage.get(runId) ? { usage: this.runUsage.get(runId) } : {}) });
      return;
    }
    if (d.kind === "request_changes") {
      // 打回软上限（2026-12-27 审查：打回不扣 budget 是全机唯一无界循环）：超限不再直接重跑，
      // 转 stopped 可续——人的控制权保留（每次再打回需显式 resume，摩擦即止损；approve/reject/s 不受限）
      const rounds = (rec.gateRounds?.[rec.currentState] ?? 0) + 1;
      rec.gateRounds = { ...(rec.gateRounds ?? {}), [rec.currentState]: rounds };
      rec.gateSinceTs = undefined;
      // 打回意见注入重做态（自审发现的原缺口：原只落史不注入，模型盲改）——approve/reject 分支清除
      if (d.note) this.gateNote.set(runId, d.note);
      if (rounds > this.deps.config.gateChangeBudget) {
        rec.status = "stopped";
        await this.deps.ledger.writeRun(runDir, rec);
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: rec.currentState, to: rec.currentState, event: "gate_change_cap", note: `${rec.currentState} 打回 ${rounds} 次超上限 ${this.deps.config.gateChangeBudget}——转 stopped（--resume 重开门禁，可继续打回或批准）` });
        this.#emit({ type: "run_stopped", runId, reason: `${rec.currentState} 打回已达上限（${rounds}/${this.deps.config.gateChangeBudget}）——run 转 stopped；--resume 可重开门禁` });
        return;
      }
      rec.currentState = gate.requestChangesTo; // 不扣 budget（人工反馈≠失败）
      rec.status = "active";
      await this.deps.ledger.writeRun(runDir, rec);
      await this.drive(runDir, def);
      return;
    }
    // approve
    this.gateNote.delete(runId); // 批准后不再注入旧打回意见
    if (rec.currentState === "GATE_MR") await this.#approveMr(runDir, rec); // 契约 31：推送/建 PR/批准即合并（人工与策略自动共用路径）
    rec.gateSinceTs = undefined;
    rec.currentState = gate.approveTo;
    rec.status = "active";
    await this.deps.ledger.writeRun(runDir, rec);
    await this.drive(runDir, def);
  }

  /** GATE_MR 批准动作（decide 人工批准与契约 32 策略自动批准共用）：MR 描述富化 → pushAndMr →
   *  建成 PR（mode=mr）则批准即合并（契约 31）。失败不判 run 失败（代码已交付到 PR）。 */
  async #approveMr(runDir: string, rec: RunRecord): Promise<void> {
    if (this.#inPlace(rec)) return; // 契约 38：in-place 无 MR——批准即归档，改动留在当前分支（实施步已按 git 纪律提交）
    const runId = rec.id;
    const adir = this.artifactDirs.get(runId) ?? runDir;
    // MR 描述富化（P3）：需求原话/路径/分级/产物指路写 mr-body.md（台账内可审计），--body-file 传入；写失败退回默认文案
    const bodyFile = join(runDir, "mr-body.md");
    try {
      writeFileSync(bodyFile, [
        `genpi run ${runId}`,
        rec.title ? `标题：${rec.title}` : "",
        `需求：${rec.request}`,
        `路径：${rec.path}${rec.tier ? `/${rec.tier}` : ""}`,
        `产物：${join(adir, "design.md")} · ${join(runDir, "tasks.md")}`,
      ].filter(Boolean).join("\n"));
    } catch {
      /* body 写失败：pushAndMr 退回 --body 默认文案 */
    }
    const r = await this.deps.git.pushAndMr(rec.worktree ?? this.deps.projectRoot, {
      mrTarget: this.deps.config.mrTarget,
      runId,
      summary: `genpi run ${runId}`,
      ...(existsSync(bodyFile) ? { bodyFile } : {}),
    });
    await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "GATE_MR", to: "ARCHIVE", event: `push_${r.mode}`, note: r.url });
    // 契约 31：仅当 genpi 自己在 GitHub 上真建成了 PR（mode=mr）才批准即合并；manual（无 gh/非 GitHub/仅推送）与现状一致
    if (r.mode === "mr") {
      const m = await this.deps.git.mergeAndClean(this.deps.projectRoot, rec.worktree ?? this.deps.projectRoot, { runId, prUrl: r.url });
      await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "GATE_MR", to: "ARCHIVE", event: m.ok ? "merged" : "merge_failed", note: m.note });
      // 合并失败不判 run 失败（契约 14 精神：代码已交付到 PR）——worktree/分支保留，合并后 genpi clean 可回收
      this.#emit(
        m.ok
          ? { type: "run_notice", runId, note: `${m.note} · ${m.prUrl}` }
          : { type: "run_warning", runId, note: `自动合并未完成（worktree 与分支保留，合并后可 genpi clean 回收）：${m.note} · PR：${m.prUrl}` },
      );
    }
  }

  /** 契约 13（交互升级）：活跃步流式期优先回合内直注（trySteer→SDK deliverAs:"steer"，当前工具批次结束后
   *  生效——插话即中途纠正，不再干等整个 step）；无活跃步/会话未支持/非流式时落队列，下一 step 边界前置注入
   *  （门禁前、Q&A 等待期的插话由此兜底）。不引发状态跳跃。返回 true=已直注当前回合；false=已入边界队列。 */
  steer(runId: RunId, text: string): boolean {
    if (this.drivingRunId === runId && this.deps.runner.trySteer?.(steerLive(text))) return true;
    const q = this.steering.get(runId) ?? [];
    q.push(text);
    this.steering.set(runId, q);
    return false;
  }

  /** 契约 19：中断当前在跑的 step（escape）：StepResult.aborted，不扣 budget，run 转 stopped 可续跑。会话间隙收到时置 pendingAbort，下一 step 前生效。
   * 返回是否有活跃循环受理（false=启动窗口如 worktree 依赖引导，无步骤可断——展示层可提示改走 /genpi-stop）。 */
  abort(): boolean {
    const accepted = this.driving !== null || this.setupAbort !== null;
    if (this.driving) this.pendingAbort = true; // 仅当有活跃 drive 循环：否则置位无人消费，会毒死下一个 run（1607 回归）
    this.setupAbort?.abort(); // 引导期中断：杀引导命令（#ensureRunWorktree 检测后置 stopped），不再干等几分钟
    this.deps.runner.abort?.();
    return accepted;
  }

  /** 契约 19：废弃 run（/genpi-stop）：台账保留，status=stopped；若在 step 中先 abort。 */
  async stop(runId: RunId, reason = "人工废弃"): Promise<void> {
    const runDir = await this.deps.ledger.runDir(this.deps.projectRoot, runId);
    const rec = await this.deps.ledger.readRun(runDir);
    if (rec.status !== "active" && rec.status !== "gate") return;
    // 引导期 stop（单写者原则，日常手感#2）：杀引导命令后委托给引导续体落账
    // （stopped/needsSetup/run_stopped 事件全由续体一次性完成），并等它完成——
    // 否则 stop 与续体并发写 run.json（tmp 相撞）+ 重复发事件
    if (this.setupAbort) {
      this.setupAbort.abort();
      await this.setupDone?.catch(() => {});
      return;
    }
    if (this.drivingRunId === runId) {
      // 仅当该 run 的 drive 循环仍在时置位/打断（无循环的 stop 不得留下毒标志）
      this.pendingAbort = true;
      this.deps.runner.abort?.();
    }
    rec.status = "stopped";
    rec.gateSinceTs = undefined; // 离开 gate 态即清：终态/搁置 run 不留死数据（防统计把 stop 后时间算进停车时长）
    await this.deps.ledger.writeRun(runDir, rec);
    await this.deps.ledger.appendHistory(runDir, { ts: now(), from: rec.currentState, to: rec.currentState, event: "stopped", note: reason });
    await this.#logConversation(runId, rec.path, rec.request, "stopped", reason);
    this.#emit({ type: "run_stopped", runId, reason }); // 「可 --resume 续跑」提示由展示层统一追加，防重复拼接
  }

  /** 丢弃出口（交互v2 后续）：搁置 run（stopped）终态化——写法对齐 GATE 期 r 终止（rejected + history + conversation 行），
   * 但不 emit run_done：不进 lastDone/followUp 承接链（被丢弃的 run 不是有效上下文）。运行中 run 仍走 stop（可恢复搁置），
   * gate 态终态出口仍是 r（契约 3 死等）——discard 只补「搁置后想彻底了结」的缺口（⏸ 提示链不再轮换）。 */
  async discard(runId: RunId, reason = "人工丢弃（终态，不可恢复）"): Promise<void> {
    const runDir = await this.deps.ledger.runDir(this.deps.projectRoot, runId);
    const rec = await this.deps.ledger.readRun(runDir);
    if (rec.status !== "stopped") throw new Error(`run ${runId} 状态 ${rec.status} 不可丢弃（仅搁置 run 可终态化）`);
    rec.status = "rejected";
    rec.gateSinceTs = undefined;
    await this.deps.ledger.writeRun(runDir, rec);
    await this.deps.ledger.appendHistory(runDir, { ts: now(), from: rec.currentState, to: rec.currentState, event: "discarded", note: reason });
    await this.#logConversation(runId, rec.path, rec.request, "rejected", reason);
  }

  /** 契约 5：代码路径必须有隔离 worktree（start/resume 共用）。缺失时补建；成功后落账。 */
  /** 返回 true=依赖引导被用户中断（run 已置 stopped，调用方不进 drive）。 */
  /** 契约 38：t0 in-place 判定——微改动在当前分支直接改（不建 worktree/分支，GATE_MR 只本地确认不推送） */
  #inPlace(rec: RunRecord): boolean {
    return this.deps.config.t0Mode === "in-place" && rec.path === "feature" && rec.tier === "t0";
  }

  async #ensureRunWorktree(runId: RunId, runDir: string, rec: RunRecord, def: PathDef): Promise<boolean> {
    if (!def.needsWorktree) return false;
    if (this.#inPlace(rec)) return false; // 契约 38：in-place 微改动不建 worktree（start/resume 共用此收口）
    if (rec.worktree && !rec.needsSetup) return false; // needsSetup：上次引导中断/失败，重试（deps 不完整不可直接用）
    const wt = await this.deps.git.ensureWorktree(this.deps.projectRoot, runId, this.deps.config.branchPrefix, this.deps.config.worktreeDir);
    rec.worktree = wt.path;
    rec.baseSha = wt.baseSha;
    await this.deps.ledger.writeRun(runDir, rec);
    // T38/C4：新 worktree 无 gitignored 依赖（node_modules 等）——首次创建后跑用户配置的引导命令，
    // 否则第一次 VERIFY 必白烧一轮 budget + DEBUG 循环才发现「依赖没装」；失败告警不阻塞（网络抖动不该拦死循环）。
    // 日常手感#2：引导可中断（AbortSignal——escape/stop 杀命令而非干等几分钟）；中断/失败记 needsSetup，resume 重试
    const setupCmd = this.deps.config.worktreeSetup; // 捕获窄化：IIFE 新作用域会丢外层 if 的收窄
    if ((wt.created || rec.needsSetup) && setupCmd) {
      // 单写者原则：中断落账（stopped/needsSetup/事件）全部由本续体完成；stop() 引导期委托并等待本续体，
      // 否则 stop 与续体并发写 run.json（固定 tmp 名相撞 rename ENOENT）+ 重复发 run_stopped
      const ac = new AbortController();
      this.setupAbort = ac;
      const done = (async () => {
        let s: { code: number; out: string };
        try {
          s = await this.deps.git.setup(wt.path, setupCmd, ac.signal);
        } finally {
          this.setupAbort = null;
        }
        if (ac.signal.aborted) {
          const nowRec = await this.deps.ledger.readRun(runDir);
          nowRec.needsSetup = true;
          if (nowRec.status === "active") {
            nowRec.status = "stopped"; // 纯 escape/stop 委托路径：由本续体单写者落账
            await this.deps.ledger.writeRun(runDir, nowRec);
            this.#emit({ type: "run_stopped", runId, reason: "依赖引导被中断（run 已转 stopped，可 --resume 续跑，续跑将重试引导）" });
          } else {
            await this.deps.ledger.writeRun(runDir, nowRec); // 其余终态（如已 rejected）：仅补 needsSetup
          }
          await this.deps.ledger.appendHistory(runDir, { ts: now(), from: rec.currentState, to: rec.currentState, event: "setup_aborted", note: "依赖引导被用户中断（resume 重试）" });
          await this.#logConversation(runId, rec.path, rec.request, "stopped", "依赖引导被中断");
          return true;
        }
        rec.needsSetup = s.code === 0 ? undefined : true; // 失败也记：resume 重试而非白烧 VERIFY 预算
        rec.setupFailures = s.code === 0 ? undefined : (rec.setupFailures ?? 0) + 1; // 连续失败计数（成功清零）：resume ≥3 强提醒
        await this.deps.ledger.writeRun(runDir, rec);
        await this.deps.ledger.appendHistory(runDir, {
          ts: now(),
          from: "INIT", to: "INIT", event: "worktree_setup",
          note: s.code === 0 ? setupCmd : `引导失败(exit ${s.code})，resume 将重试：${s.out.slice(-140)}`,
        });
          return false;
      })();
      this.setupDone = done;
      try {
        return await done;
      } finally {
        this.setupDone = null;
      }
    }
    return false;
  }

  /** worktree 补建失败：置 stopped（防孤儿 active 卡死后续 start）+ 落史 + run_stopped，留 --resume 出路。 */
  async #stopForWorktreeFailure(runId: RunId, runDir: string, rec: RunRecord, e: unknown): Promise<void> {
    rec.status = "stopped";
    rec.setupFailures = (rec.setupFailures ?? 0) + 1; // worktree 建失败同入连续失败计数（resume ≥3 强提醒）
    await this.deps.ledger.writeRun(runDir, rec);
    await this.deps.ledger.appendHistory(runDir, { ts: now(), from: rec.currentState, to: rec.currentState, event: "worktree_failed", note: String(e).slice(0, 160) });
    this.#emit({ type: "run_stopped", runId, reason: "worktree 创建失败（run 已转 stopped，修复后可 --resume 续跑）" });
  }

  /** 门禁展示用产物路径：需求线 run → 绝对共享工作区路径；旧 run → 保持 run 目录相对路径（兼容既有 UI/测试）。 */
  #gateArtifactPath(runId: RunId, runDir: string, artifact: string): string {
    const adir = this.artifactDirs.get(runId);
    return adir ? join(adir, artifact) : join(basename(runDir), artifact);
  }

  /** 本步模型读写用的“运行目录”：产品交付物状态 → 需求线共享工作区；执行类状态 → runDir（run 专属）。 */
  #modelDir(state: StateId, runId: RunId, runDir: string): string {
    const adir = this.artifactDirs.get(runId);
    return adir && THREAD_PRODUCT_STATES.has(state) ? adir : runDir;
  }

  /** 共享工作区的产物“本步新鲜度”指纹：文件/目录内容哈希（缺失计为 x）。
   *  需求线跨 run 共享目录后，旧的同名产物可能让本步校验/门禁蒙混过关（模型没写本次产物）——用前后指纹
   *  区分“本次新写/改写”与“沿用上一版”；旧 run（无 threadId）每步目录独立，不受影响。 */
  #artifactFingerprint(targets: string[]): string {
    const h = createHash("sha256");
    const walk = (p: string, rel: string): void => {
      try {
        const st = statSync(p, { bigint: true });
        h.update(`m:${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}\0`); // 重写相同内容也换 mtime → 视为本次已更新
        if (st.isDirectory()) {
          h.update(`d:${rel}\0`);
          for (const name of readdirSync(p).sort()) walk(join(p, name), rel ? `${rel}/${name}` : name);
        } else {
          h.update(`f:${rel}\0`);
          h.update(readFileSync(p));
          h.update("\0");
        }
      } catch {
        h.update(`x:${rel}\0`); // 缺失/不可读
      }
    };
    for (const t of targets) walk(t, basename(t));
    return h.digest("hex");
  }

  /** 本 run 首次进入某状态时的产物基线（落 runDir 的隐藏文件，resume 后仍有效——避免“上次已写好但进程中断，
   *  续跑不重写”被误判为陈旧；重试/门禁打回也不重置基线）。 */
  #artifactBaseline(runDir: string, key: string, targets: string[]): string {
    const file = join(runDir, ".artifact-baselines.json");
    let map: Record<string, string> = {};
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) map = raw as Record<string, string>;
    } catch {
      /* 首建/损坏：重建基线文件 */
    }
    if (!Object.prototype.hasOwnProperty.call(map, key)) {
      map[key] = this.#artifactFingerprint(targets);
      try {
        writeFileSync(file, JSON.stringify(map, null, 2));
      } catch {
        /* 基线落盘失败仍按当前内存值校验（不阻塞步骤） */
      }
    }
    return map[key]!;
  }

  private async drive(runDir: string, def: PathDef): Promise<void> {
    const runId = (await this.deps.ledger.readRun(runDir)).id;
    const token = Symbol(runId); // 本代际令牌：同 run 的旧 drive（挂在 ask 上）凭它识别自己已被 resume 取代
    this.pendingAbort = false; // 中断标志只属于发起它的循环：新循环启动即清，不跨 run/跨代（1607 回归）
    this.driving = token;
    this.drivingRunId = runId;
    try {
      await this.#driveLoop(runDir, def, runId, token);
    } finally {
      // 只有当前代际才清：被取代的旧 drive 退出时不得清掉新代际的 driving/pendingAbort（否则新 drive 的中断失效）
      if (this.driving === token) {
        this.driving = null;
        this.drivingRunId = null;
        this.pendingAbort = false;
      }
    }
  }

  /** 本 drive 代际是否仍为当前（false = 已被同 run 的新代际取代，调用方应立即退出，不得再推进状态机） */
  #isCurrentDrive(token: symbol): boolean {
    return this.driving === token;
  }

  async #driveLoop(runDir: string, def: PathDef, runId: RunId, token: symbol): Promise<void> {
    try {
      let rec = await this.deps.ledger.readRun(runDir);
    const chain = chainFor(def, rec.tier); // 契约 20：tier 决定链变体（缺省 t1 全链；旧 run 无 tier 同样回退）
    while (rec.status === "active" && this.#isCurrentDrive(token)) { // 代际检查：被 resume 取代的旧 drive 不再推进
      const state = rec.currentState;
      // 防链漂移（2026-12-27 审查）：状态不在当前 tier 链/门禁表/DEBUG 修复态 = 台账与链定义不一致
      // （tier 变化 / 版本升级改链 / 手工编辑）——旧实现 chain.indexOf=-1 静默回卷 chain[0] 整链重跑且预算被成功重置。
      // 快速失败：转 stopped 落史留 resume 出路，不带病推进
      if (!isValidState(def, rec.tier, state)) {
        rec.status = "stopped";
        await this.deps.ledger.writeRun(runDir, rec);
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: state, to: state, event: "chain_miss", note: `状态 ${state} 不在 ${rec.path}(${rec.tier ?? "t1"}) 链上——防回卷停 run，检查 tier/版本后可 --resume` });
        this.#emit({ type: "run_stopped", runId, reason: `状态 ${state} 与路径链不一致（防整链重跑），run 转 stopped——可 --resume；持续出现请检查 tier/版本` });
        return;
      }
      this.#emit({ type: "state_entered", runId, state });

      if (state === "INIT") {
        const next = chain[1];
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "INIT", to: next, event: "init" });
        rec.currentState = next;
        await this.deps.ledger.writeRun(runDir, rec);
        continue;
      }
      if (state === "ARCHIVE") {
        rec.status = "done";
        await this.deps.ledger.writeRun(runDir, rec);
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "ARCHIVE", to: "DONE", event: "run_done" });
        await this.#logConversation(runId, rec.path, rec.request, "done", this.lastSum.get(runId) ?? "");
        this.#emit({ type: "run_done", runId, summary: this.lastSum.get(runId) || "循环完成", ...(this.runUsage.get(runId) ? { usage: this.runUsage.get(runId) } : {}) }); // T34：带末步要点（结论即交付的路径尤其需要） // 日常手感#4：全程用量总账
        continue;
      }
      if (state === "DONE") {
        rec.status = "done";
        await this.deps.ledger.writeRun(runDir, rec);
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "DONE", to: "DONE", event: "run_done" });
        await this.#logConversation(runId, rec.path, rec.request, "done", this.lastSum.get(runId) ?? "");
        this.#emit({ type: "run_done", runId, summary: this.lastSum.get(runId) || "循环完成", ...(this.runUsage.get(runId) ? { usage: this.runUsage.get(runId) } : {}) }); // T34：同上 // 日常手感#4：全程用量总账
        continue;
      }
      const gate = def.gates[state];
      if (gate) {
        // 契约 32：门禁策略——自动批准由引擎代码按用户配置的机器策略执行（模型无权放行的不变量不破）：
        // GATE_MR 自动批准 = 完整批准路径（推送/建 PR/批准即合并，#approveMr）；其余直接进 approveTo。
        const auto = gateAutoReason(state, this.deps.config.gates, rec.tier, rec.criticVerdict);
        if (auto) {
          await this.deps.ledger.appendHistory(runDir, { ts: now(), from: state, to: state, event: "gate_auto", note: auto });
          this.#emit({ type: "run_notice", runId, note: `${state} 按门禁策略自动批准（${auto}）` }); // 符号由渲染面加（TUI/ACP 前缀 ℹ，避免 ℹ⚙ 双符号）
          if (state === "GATE_MR") await this.#approveMr(runDir, rec);
          rec.currentState = gate.approveTo;
          rec.status = "active";
          await this.deps.ledger.writeRun(runDir, rec);
          continue;
        }
        rec.status = "gate"; // 契约 3：死等 decide，模型不能自我放行
        rec.gateSinceTs = now(); // 停车可见性：decide 任一决议即清（统计/前端提示用）
        await this.deps.ledger.writeRun(runDir, rec);
        let artifactPath = gate.artifact === "mr" ? "MR 变更摘要" : this.#gateArtifactPath(runId, runDir, gate.artifact);
        if (state === "GATE_DESIGN" && rec.criticVerdict === "pass") artifactPath += "（critic 已通过）"; // 契约 35：人审时评审结论随门禁块可见
        const inPlace = this.#inPlace(rec);
        const preview = gate.artifact === "mr" ? await this.deps.git.mrPreview(inPlace ? this.deps.projectRoot : rec.worktree ?? "", inPlace ? "HEAD" : rec.baseSha) : undefined;
        // 交互 P1：批准后果默认随门禁块可见（契约 31 后 a=合并，此前后果只在 p 预览里）；T2/大变更追加风险标注
        const consequence = (() => {
          if (gate.artifact !== "mr") return undefined;
          return inPlace ? "本地模式（t0 in-place）：批准=本地归档——改动留在当前分支，不推送/不建 PR" : gateMrConsequence(rec.tier, preview);
        })();
        const rounds = rec.gateRounds?.[state] ?? 0; // 打回轮次随门禁块可见（防无限打回循环）
        const baseNote = rounds > 0 ? `${gate.artifact}（打回 ${rounds}/${this.deps.config.gateChangeBudget}）` : gate.artifact;
        const note = state === "GATE_DESIGN" && rec.criticVerdict === "pass" ? `${baseNote}（critic 已通过）` : baseNote; // 契约 35：人审时知道评审结论
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: state, to: state, event: "gate_opened", note });
        this.#emit({ type: "gate_opened", runId, gate: state, artifactPath, ...(preview ? { preview } : {}), ...(consequence ? { consequence } : {}), ...(rounds > 0 ? { rounds, roundsCap: this.deps.config.gateChangeBudget } : {}) });
        return;
      }
      // 工作态（IMPLEMENT 逐任务循环，其余单步）
      const result = await this.#runWorkState(runDir, runId, def, state, rec.request, rec.worktree, rec.tier);
      rec = await this.deps.ledger.readRun(runDir);
      // 审计索引落账（单写者）：#runStep 暂存的会话 id 合并进刚读出的 rec——成败/中断均落（转录已持久，审计价值不依赖结果）
      const pendingSid = this.pendingSessionIds.get(runId);
      if (pendingSid?.length) {
        this.pendingSessionIds.delete(runId);
        let changed = false;
        for (const sid of pendingSid) {
          if (!rec.sessionIds.includes(sid)) {
            rec.sessionIds.push(sid);
            changed = true;
          }
        }
        if (changed) await this.deps.ledger.writeRun(runDir, rec);
      }
      if (result.aborted) {
        if (rec.status === "stopped") return; // engine.stop 已发 run_stopped，不重复
        // 用户中断（escape//genpi-stop）：不扣 budget，转 stopped 可续跑（契约 19）
        rec.status = "stopped";
        await this.deps.ledger.writeRun(runDir, rec);
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: state, to: state, event: "aborted", note: result.summary });
        this.#emit({ type: "run_stopped", runId, reason: "用户中断" });
        return;
      }
      if (result.ok) {
        this.lastSum.set(runId, result.summary);
        this.machineFail.delete(runId); // 机器校验缺陷已被修正（或状态已推进），不再注入后续指令
        this.gateNote.delete(runId); // 打回意见已随重做态注入并消费，不再重复注入
        if (result.usage) {
          // 日常手感#4：全程用量聚合（IMPLEMENT 多任务已在 #runWorkState 合并；此处按状态累加）
          const u = this.runUsage.get(runId) ?? { input: 0, output: 0 };
          this.runUsage.set(runId, { input: u.input + result.usage.input, output: u.output + result.usage.output });
        }
        // 契约 37：VERIFY 通过的验收命令 = 已被项目验证过的事实，自动记入 facts「已验证命令」节（去重、封顶 20 行）
        if (state === "VERIFY" && result.evidence.length > 0) {
          try {
            this.#captureVerifiedCommands(result.evidence);
          } catch {
            /* 事实卡写失败不阻塞循环（facts 是增益不是纪律） */
          }
        }
        // T38/B3：契约 6 是「连续失败」语义——成功即重置该态 budget（VERIFY 例外见下）；
        // 旧实现 per-state 终身累计：IMPLEMENT 8 任务跨任务掽 3 次即 STOP，与契约 6 措辞不符。
        // VERIFY 不重置（其成功即离态，重置无意义——保留累计恰恰实现契约 23「fail budget 为诊断循环封顶」）
        if (state !== "VERIFY" && rec.budget[state] !== undefined) {
          delete rec.budget[state];
          await this.deps.ledger.writeRun(runDir, rec);
        }
        // P2 节点制衡（契约 35）：CRITIC 审 design——有未解决阻断项 = 引擎打回 DESIGN（有界，gateChangeBudget 同源），
        // 通过/无裁决才放行到 GATE_DESIGN（是否自动批准仍由 gateAutoReason 按策略判，模型无权自我放行不变）
        if (state === "CRITIC") {
          const verdict = readCriticVerdict(this.artifactDirs.get(runId) ?? runDir);
          rec.criticVerdict = verdict;
          // verdict → 人读裁决说明（无阻断项节=critic.md 残缺，同样不放行）
          const verdictNote = (() => {
            if (verdict === "blocked") return "存在未解决阻断项";
            if (verdict === "pass") return "无阻断项，通过";
            return "critic.md 缺失或无阻断项节——无裁决";
          })();
          await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "CRITIC", to: "CRITIC", event: "critic_done", note: verdictNote });
          if (verdict === "blocked") {
            const rounds = (rec.gateRounds?.["GATE_DESIGN"] ?? 0) + 1;
            rec.gateRounds = { ...(rec.gateRounds ?? {}), GATE_DESIGN: rounds };
            if (rounds > this.deps.config.gateChangeBudget) {
              rec.status = "stopped";
              await this.deps.ledger.writeRun(runDir, rec);
              await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "CRITIC", to: "CRITIC", event: "gate_change_cap", note: `CRITIC 打回 ${rounds} 次超上限 ${this.deps.config.gateChangeBudget}——转 stopped（--resume 可续，重开评审）` });
              this.#emit({ type: "run_stopped", runId, reason: `设计评审打回已达上限（${rounds}/${this.deps.config.gateChangeBudget}）——run 转 stopped；--resume 可续` });
              return;
            }
            const blocked = criticBlockedItems(this.artifactDirs.get(runId) ?? runDir);
            this.machineFail.set(runId, `设计评审阻断项（critic 第 ${rounds}/${this.deps.config.gateChangeBudget} 轮）：${blocked.join("；")}——逐项修正 design.md`);
            rec.currentState = "DESIGN";
            await this.deps.ledger.writeRun(runDir, rec);
            await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "CRITIC", to: "DESIGN", event: "critic_blocked", note: `打回 ${rounds}/${this.deps.config.gateChangeBudget}` });
            // 反沉默：告警即带阻断项内容（前两条，超长截断）——用户不必翻 critic.md 才知道设计哪里不行
            const preview = blocked.slice(0, 2).map((b) => (b.length > 60 ? `${b.slice(0, 60)}…` : b)).join("；");
            const more = blocked.length > 2 ? ` 等 ${blocked.length} 条` : "";
            this.#emit({ type: "run_warning", runId, note: `设计评审未通过（${rounds}/${this.deps.config.gateChangeBudget}）：${preview}${more}——已注入 DESIGN 重试指令` });
            continue;
          }
        }
        const next = state === "DEBUG" && def.debugTo ? def.debugTo : chain[chain.indexOf(state) + 1]; // DEBUG 不在链上：诊断完成回修复态（契约 23）
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: state, to: next, event: state === "DEBUG" ? "debug_to_fix" : "step_ok", evidence: result.evidence, note: result.summary, ...(result.usage ? { usage: fmtUsage(result.usage) } : {}), ...(result.protocol ? { protocol: result.protocol } : {}) });
        rec.currentState = next;
        await this.deps.ledger.writeRun(runDir, rec);
      } else {
        const left = (rec.budget[state] ?? this.deps.config.budget) - 1;
        rec.budget[state] = left;
        await this.deps.ledger.writeRun(runDir, rec);
        await this.deps.ledger.appendHistory(runDir, { ts: now(), from: state, to: state, event: "step_fail", budgetLeft: left, note: result.summary.slice(0, 200), ...(result.protocol ? { protocol: result.protocol } : {}) }); // E2E 暴露：失败原因必须落史（否则只能猜）
        this.#emit({ type: "budget_changed", runId, state, remaining: left });
        if (left <= 0) {
          rec.status = "stopped";
          await this.deps.ledger.writeRun(runDir, rec);
          this.#emit({ type: "run_stopped", runId, reason: `步骤 ${state} 连续失败 ${this.deps.config.budget} 次（fail budget 耗尽）` });
          return;
        }
        // 契约 23（T28b）：VERIFY 失败不盲重试——转 DEBUG 诊断（定位根因→回修复态→再验证）；VERIFY budget 仍为循环封顶
        if (state === "VERIFY" && def.debugTo) {
          rec.currentState = "DEBUG";
          await this.deps.ledger.writeRun(runDir, rec);
          await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "VERIFY", to: "DEBUG", event: "verify_fail_debug", budgetLeft: left });
          continue;
        }
      }
    }
    } finally {
      // pendingSessionIds 生命周期到「drive 退出」而非「终态事件」：run_stopped 可能早于 drive 最后一次写
      // （Q&A 挂起期间 stop：事件已发、drive 仍挂在 ask 上，落账在事件之后的 readRun 合并处完成）
      this.pendingSessionIds.delete(runId);
    }
  }

  /** 工作态分发：IMPLEMENT 解析 tasks.md 逐任务执行；其余状态单步。 */
  async #runWorkState(runDir: string, runId: RunId, def: PathDef, state: StateId, request: string, worktree?: string, tier?: Tier): Promise<StepResult> {
    const adir = this.artifactDirs.get(runId) ?? runDir; // 需求线 run 的产物在共享工作区；旧 run 仍在 runDir
    if (state === "VERIFY") {
      // T38/A1②：tasks.md 验收命令升格为 pinned——模型无权自选/省略/复合；含恒真式的验收命令在引擎侧剔除并落史（PLAN 产物缺陷可见）
      const tasksPath = join(runDir, "tasks.md");
      if (existsSync(tasksPath)) {
        const all = extractAcceptanceCommands(readFileSync(tasksPath, "utf8"));
        const pinned = all.filter((c) => !masksExitCode(c));
        const dropped = all.filter((c) => masksExitCode(c));
        if (dropped.length > 0) {
          // 证据强制 II：剔除不只落史——run_warning 上屏（用户需知道验收被削弱了，tasks.md 应修正）
          const note = `验收命令含恒真式/平凡命令被剔除（tasks.md 应修正）：${dropped.join("；")}`;
          await this.deps.ledger.appendHistory(runDir, { ts: now(), from: "VERIFY", to: "VERIFY", event: "verify_pin_dropped", note });
          this.#emit({ type: "run_warning", runId, note });
        }
        return this.#runStep(runDir, runId, def, state, request, worktree, undefined, tier, pinned);
      }
    }
    if (state === "PLAN") return this.#runPlan(runDir, runId, def, request, worktree, tier);
    if (state === "PROTOTYPE") {
      // 原型死链机器校验（v0.5）：页面互跳走不通 = 页面不存在——与 PLAN checkbox 同谱系的格式契约
      const protoDir = join(adir, "prototype");
      const before = this.#artifactBaseline(runDir, "PROTOTYPE:prototype", [protoDir]);
      const r = await this.#runStep(runDir, runId, def, state, request, worktree, undefined, tier);
      if (!r.ok) return r;
      const stale = existsSync(protoDir) && this.#artifactFingerprint([protoDir]) === before;
      const defect = prototypeLinkDefect(protoDir) ?? (stale ? "prototype/ 未在本次步骤更新（沿用共享工作区上一版）——必须重写原型页" : null);
      if (defect) {
        this.machineFail.set(runId, `原型死链/产物缺陷：${defect}`);
        this.#emit({ type: "run_warning", runId, note: `PROTOTYPE 产物校验失败：${defect}` });
        return { ok: false, summary: `原型产物校验失败：${defect}`, artifacts: [], evidence: r.evidence };
      }
      return r;
    }
    if (ARTIFACT_FILE[state]) return this.#runArtifactState(runDir, runId, def, state, request, worktree, tier); // 契约 27
    if (state !== "IMPLEMENT") return this.#runStep(runDir, runId, def, state, request, worktree, undefined, tier);
    const tasksPath = join(runDir, "tasks.md");
    if (!existsSync(tasksPath)) return this.#runStep(runDir, runId, def, state, request, worktree, undefined, tier); // 无任务清单则单步（鲁棒降级）
    let tasksMd = readFileSync(tasksPath, "utf8");
    let tasks = parseUnchecked(tasksMd);
    if (tasks.length === 0 && !hasCheckboxTasks(tasksMd)) {
      // IMPLEMENT 入口三态：有 `[ ]`→逐任务；仅 `[x]`→已完成；皆无→格式不契约（正常路径已被 PLAN 校验拦截，此处覆盖 resume/人工编辑/旧 run）
      const repaired = await this.#repairTasksFormat(runDir, runId, def, request, worktree, tier);
      if (repaired) return repaired; // 修复步失败，或重写后仍无 `- [ ]` 行（fail 扣 budget，有界不无限修）
      tasksMd = readFileSync(tasksPath, "utf8");
      tasks = parseUnchecked(tasksMd);
    }
    if (tasks.length === 0) {
      // 契约 23：全勾选后 VERIFY 失败→DEBUG→回修复态，有诊断就必须真跑一步（#instruction 的诊断注入只在 #runStep 内生效）；
      // 此前此处无条件短路：零 step 直通 REVIEW→VERIFY 原样重跑，诊断无人读，直至 budget 耗尽 STOP（engine ㊽）
      const diagnosis = join(runDir, "diagnosis-latest.md");
      if (!existsSync(diagnosis)) return { ok: true, summary: "任务清单已全部勾选", artifacts: ["tasks.md"], evidence: [] };
      const fix = await this.#runStep(runDir, runId, def, state, request, worktree, "# 修复步\n任务清单已全部勾选，但上次 VERIFY 失败——按下方诊断修复后重跑失败的验收命令确认红转绿；不勾动任务行、不做无关改动", tier);
      if (fix.ok) rmSync(diagnosis, { force: true }); // 修复成功即消费；失败/中断保留供重试
      return fix;
    }
    let last: StepResult = { ok: true, summary: "", artifacts: ["tasks.md"], evidence: [] };
    let usage: { input: number; output: number } | undefined; // T38/D6：逐任务用量聚合
    const taskCwd = def.needsWorktree && worktree ? worktree : this.deps.projectRoot;
    // 契约 47：taskSession=shared 时逐任务共享一个会话（不重新冷启动/重读代码）；缺省 per-task 每任务全新会话
    const sessionKey = this.deps.config.taskSession === "shared" ? `shared:${runId}` : undefined;
    for (const t of tasks) {
      last = await this.#runStep(runDir, runId, def, state, request, worktree, `# 本任务\n${t.text}\n完成后把 tasks.md 中该任务行勾选为 [x]`, tier, undefined, sessionKey);
      if (usage && last.usage) usage = { input: usage.input + last.usage.input, output: usage.output + last.usage.output };
      else if (last.usage) usage = { ...last.usage };
      if (!last.ok) return usage ? { ...last, usage } : last; // 失败即返回（budget 扣减/STOP 由 drive 处理）
      // 契约 43：任务级即时验收（aider 模式）——编辑完当场跑本任务自带验收命令，红即当场修
      // （错误暴露点从「VERIFY 阶段」提前到「当下」，返工半径最小化；命令与任务行/延续行的「验收：」解析同源）
      // 顺序纪律：验收通过才勾选——失败任务不得被标记完成（否则下轮「全勾选短路」会放行未完成的活）
      const acc = taskAcceptanceCommands(tasksMd, t.line);
      if (acc.length > 0 && this.deps.exec) {
        const failures: string[] = [];
        for (const cmd of acc) {
          // 2026-12-27 自审：验收命令必须有界——watch 型命令（npm test --watch）不设超时会永久卡死引擎
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 10 * 60_000);
          let r: { code: number; out: string };
          try {
            r = await this.deps.exec(taskCwd, cmd, ac.signal);
          } catch (e) {
            clearTimeout(timer);
            failures.push(`\`${cmd}\`（执行异常：${String(e).slice(0, 80)}）`);
            continue;
          }
          clearTimeout(timer);
          if (ac.signal.aborted) failures.push(`\`${cmd}\`（超时 10 分钟被中止）`);
          else if (r.code !== 0) failures.push(`\`${cmd}\`（exit ${r.code}）`);
        }
        if (failures.length > 0) {
          const summary = `任务「${t.text}」验收失败当场拦截：${failures.join("；")}——当场修复本任务（不要勾选、不要推进下一任务）`;
          this.#emit({ type: "run_warning", runId, note: summary }); // 反沉默：拦截即上屏（与产物校验失败同通道）
          return { ok: false, summary, artifacts: ["tasks.md"], evidence: [] };
        }
      }
      tasksMd = tick(tasksMd, t.line);
      writeFileSync(tasksPath, tasksMd);
      await this.deps.ledger.appendHistory(runDir, { ts: now(), from: state, to: state, event: "task_done", note: t.text });
      // T38/B3：任务推进即重置该态 budget——契约 6「连续失败」是同一任务连续失败；
      // 交错场景（T1 败后恢复、T2 又败）发生在单次 #runWorkState 内，drive 层的成功重置够不到这里
      const r2 = await this.deps.ledger.readRun(runDir);
      if (r2.budget[state] !== undefined) {
        delete r2.budget[state];
        await this.deps.ledger.writeRun(runDir, r2);
      }
    }
    return { ok: true, summary: `完成 ${tasks.length} 个任务`, artifacts: ["tasks.md"], evidence: last.evidence, ...(usage ? { usage } : {}), ...(last.protocol ? { protocol: last.protocol } : {}) };
  }

  /** 产物文档节校验（契约 27，#runPlan 同模式）：design.md/conclusion.md/prd.md 完成后查必需节——
   *  节骨架此前只是提示词约定，模型写成一坨长文也能放行；缺陷按普通 step_fail 扣 budget（有界），
   *  原因注入重试指令（machineFail）；文件不存在不在此判（产物非空校验归 step-runner）。 */
  async #runArtifactState(runDir: string, runId: RunId, def: PathDef, state: StateId, request: string, worktree: string | undefined, tier: Tier | undefined): Promise<StepResult> {
    const adir = this.artifactDirs.get(runId) ?? runDir;
    const file = ARTIFACT_FILE[state]!;
    const target = join(adir, file);
    const before = this.#artifactBaseline(runDir, `${state}:doc`, [target]);
    const r = await this.#runStep(runDir, runId, def, state, request, worktree, undefined, tier);
    if (!r.ok) return r;
    const stale = existsSync(target) && this.#artifactFingerprint([target]) === before;
    const defect = artifactDefect(state, adir, tier) ?? (stale ? `${file} 未在本次步骤更新（沿用共享工作区上一版）——必须重写该产物` : null);
    if (!defect) return r;
    this.machineFail.set(runId, defect);
    this.#emit({ type: "run_warning", runId, note: `${state} 产物校验失败：${defect}` });
    return { ok: false, summary: defect, artifacts: [], evidence: r.evidence };
  }

  /** PLAN 产物机器校验（台账 1107 复盘）：tasks.md 存在却无 `- [ ]` 行（模型写成「## 任务 N」标题式）= 格式不契约，
   *  不得放行到 IMPLEMENT——旧版 parseUnchecked=0 被当作「全部勾完」，IMPLEMENT 3ms 零工作 ok:true 自我放行。
   *  缺陷按普通 step_fail 扣 budget（有界），原因注入重试指令；文件不存在仍走 IMPLEMENT 的「无清单则单步」鲁棒降级（既有契约，测试①依赖）。 */
  async #runPlan(runDir: string, runId: RunId, def: PathDef, request: string, worktree: string | undefined, tier: Tier | undefined): Promise<StepResult> {
    const target = join(runDir, "tasks.md");
    const before = this.#artifactBaseline(runDir, "PLAN:tasks", [target]);
    const r = await this.#runStep(runDir, runId, def, "PLAN", request, worktree, undefined, tier);
    if (!r.ok) return r;
    const stale = existsSync(target) && this.#artifactFingerprint([target]) === before;
    const defect = planDefect(runDir) ?? planTraceDefect(runDir) ?? (stale ? "tasks.md 未在本次步骤更新（沿用上一版）——必须重写任务清单" : null);
    if (!defect) return r;
    this.machineFail.set(runId, defect);
    this.#emit({ type: "run_warning", runId, note: `PLAN 产物校验失败：${defect}` });
    return { ok: false, summary: defect, artifacts: [], evidence: r.evidence };
  }

  /** IMPLEMENT 入口格式修复：跑一步只重写 tasks.md（不改代码）。返回 null = 已修复可继续逐任务；返回 StepResult = 修复步失败或重写无效（fail）。 */
  repoMapCache = new Map<string, { ts: number; map: string }>();
  /** 契约 44：仓库结构图（git ls-files；≤60 文件全列，否则两级目录聚合；1200 字符封顶；5 分钟缓存）。
   *  无 exec/非 git 仓库 → 空串（不注入）。 */
  async #repoMap(cwd: string): Promise<string> {
    if (!this.deps.exec) return "";
    const hit = this.repoMapCache.get(cwd);
    if (hit && Date.now() - hit.ts < 300_000) return hit.map;
    let map = "";
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      let r: { code: number; out: string };
      try {
        r = await this.deps.exec(cwd, "git ls-files", ac.signal);
      } finally {
        clearTimeout(timer);
      }
      if (r.code === 0) {
        const files = r.out.split("\n").map((f) => f.trim()).filter(Boolean);
        if (files.length > 0) {
          let body: string;
          if (files.length <= 60) body = files.join("\n");
          else {
            const dirs = new Map<string, number>();
            for (const f of files) {
              const seg = f.split("/");
              const key = seg.length <= 2 ? f : `${seg.slice(0, 2).join("/")}/`;
              dirs.set(key, (dirs.get(key) ?? 0) + 1);
            }
            body = [...dirs.entries()].sort().map(([d, n]) => (n > 1 ? `${d} (${n})` : d)).join("\n");
          }
          map = body.slice(0, 1200);
        }
      }
    } catch {
      return "";
    }
    this.repoMapCache.set(cwd, { ts: Date.now(), map });
    return map;
  }

  /** 契约 37：VERIFY 通过的验收命令记入项目事实卡 .genpi/facts.md「已验证命令」节（去重、20 行封顶）。
   *  文件不存在则带模板创建；只动自动记录节，用户手写内容不碰。facts 是增益不是纪律——写失败由调用方吞。 */
  #captureVerifiedCommands(evidence: CommandEvidence[]): void {
    const factsPath = join(this.deps.projectRoot, ".genpi", "facts.md");
    const SECTION = VERIFY_SECTION; // 节头单源：./facts.ts（模板/合并/裁剪同源，消 dual-maintenance）
    const cap = "上限 20 行，超出按先进先出淘汰";
    let content = existsSync(factsPath) ? readFileSync(factsPath, "utf8") : emptyFactsTemplate();
    if (!content.includes(SECTION)) content += `\n${SECTION}\n\n<!-- ${cap} -->\n`;
    const lines = content.split("\n");
    const head = lines.findIndex((l) => l.trim() === SECTION);
    if (head === -1) return;
    const existing = new Set(lines.filter((l) => l.trim().startsWith("- `")).map((l) => l.trim()));
    const fresh: string[] = [];
    for (const ev of evidence) {
      const cmd = ev.command.trim();
      const line = `- \`${cmd}\``;
      if (cmd && !existing.has(line) && !fresh.includes(line)) fresh.push(line);
    }
    if (fresh.length === 0) return;
    // 插到节标题后（跳过 cap 注释与既有行），节内超 20 行先进先出淘汰
    let insertAt = head + 1;
    while (insertAt < lines.length && (lines[insertAt].trim().startsWith("<!--") || lines[insertAt].trim() === "" || lines[insertAt].trim().startsWith("- `"))) insertAt++;
    const sectionLines = lines.slice(head + 1, insertAt).filter((l) => l.trim().startsWith("- `"));
    const kept = [...sectionLines, ...fresh].slice(-20);
    lines.splice(head + 1, insertAt - head - 1, "", ...kept, "");
    writeFileSync(factsPath, lines.join("\n"));
  }

  async #repairTasksFormat(runDir: string, runId: RunId, def: PathDef, request: string, worktree: string | undefined, tier: Tier | undefined): Promise<StepResult | null> {
    this.#emit({ type: "run_warning", runId, note: `IMPLEMENT 入口校验：${TASKS_FORMAT_DEFECT}——先重写清单再实施` });
    const fix = await this.#runStep(runDir, runId, def, "IMPLEMENT", request, worktree, `# ${TASKS_FORMAT_DEFECT}。先把 tasks.md 重写为该格式（保留原有任务内容与验收命令，不改代码），不要做其他事`, tier);
    if (!fix.ok) return fix;
    if (parseUnchecked(readFileSync(join(runDir, "tasks.md"), "utf8")).length > 0) return null;
    return { ok: false, summary: `${TASKS_FORMAT_DEFECT}（重写后仍无 \`- [ ]\` 行）`, artifacts: [], evidence: fix.evidence };
  }

  /** 工作态执行：含内联问答（Q&A 重试不扣 budget）。sessionKey：契约 47 会话复用键（IMPLEMENT shared 模式逐任务传递）。 */
  async #runStep(runDir: string, runId: RunId, def: PathDef, state: StateId, request: string, worktree?: string, taskDirective?: string, tier?: Tier, verifyCommands?: string[], sessionKey?: string): Promise<StepResult> {
    let rounds = 0;
    const myToken = this.driving; // 入口捕获本代际：ask() 挂起期间若被同 run 的 resume 取代，返回后据此退出（自审七遍）
    const superseded = (): boolean => this.driving !== myToken; // 被新代际取代（含新 drive 已结束的情形）
    for (;;) {
      if (superseded()) return { ok: false, aborted: true, summary: "已被新代际取代", artifacts: [], evidence: [] };
      // 契约 19：会话间隙（建会话/Q&A 等待）收到的中断在此消费，不再发起下一 step
      if (this.pendingAbort) {
        this.pendingAbort = false;
        return { ok: false, aborted: true, summary: "用户中断", artifacts: [], evidence: [] };
      }
      const questions: string[] = [];
      const workingDir = def.needsWorktree && worktree ? worktree : this.deps.projectRoot;
      const spec: StepSpec = {
        state,
        instruction: [await this.#instruction(state, runId, request, runDir, tier, def, workingDir), taskDirective ?? ""].filter(Boolean).join("\n\n"),
        methodology: this.deps.resources.byState(state),
        preamble: this.deps.resources.preamble(),
        workingDir,
        role: roleFor(state),
        // T38/A2：自报产物解析根——产物目录（需求线共享工作区 / 旧 run 的 runDir）、工作目录（IMPLEMENT 代码文件）、
        // 项目根（E2E v4：模型常自报 .genpi/runs/... 项目根相对路径，缺此根会误判产物不存在）
        artifactRoots: [
          ...new Set([
            this.#modelDir(state, runId, runDir),
            this.artifactDirs.get(runId) ?? runDir,
            def.needsWorktree && worktree ? worktree : this.deps.projectRoot,
            this.deps.projectRoot,
          ]),
        ],
        ...(verifyCommands?.length ? { verifyCommands } : {}),
        ...(sessionKey ? { sessionKey } : {}),
      };
      const result = await this.deps.runner.run(spec, (e: StepEvent) => {
        if (e.type === "question") questions.push(e.text);
        else if (e.type === "text") this.#emit({ type: "step_stream", runId, delta: e.delta });
        else if (e.type === "thinking") this.#emit({ type: "step_thinking", runId, delta: e.delta });
        else if (e.type === "tool") this.#emit({ type: "step_tool", runId, name: e.name, detail: e.detail });
        else if (e.type === "tool_start") this.#emit({ type: "step_tool_start", runId, state, id: e.id, name: e.name, args: e.args, workingDir: spec.workingDir }); // 契约 29：加法事件（TUI 不消费）
        else if (e.type === "tool_end") this.#emit({ type: "step_tool_end", runId, state, id: e.id, name: e.name, isError: e.isError, result: e.result });
      });
      // 审计索引：每轮 pi 会话 id 暂存（去重，成败均收；Q&A 多轮=多会话）——不在此写台账（单写者原则：
      // drive 层是 run.json 唯一写者，否则与 stop()/budget 写入交错会把 stopped 覆盖回 active）
      if (result.sessionId) {
        const list = this.pendingSessionIds.get(runId) ?? [];
        if (!list.includes(result.sessionId)) list.push(result.sessionId);
        this.pendingSessionIds.set(runId, list);
      }
      this.#emit({ type: "step_finished", runId, state, ok: result.ok, ...(result.aborted ? { aborted: true } : { summary: result.summary, ...(result.artifacts.length > 0 ? { artifacts: result.artifacts } : {}), ...(result.usage ? { usage: result.usage } : {}) }) });
      if (!result.ok || questions.length === 0 || ++rounds >= QA_MAX_ROUNDS) return result;
      // 交互 P1：多问合并为一条编号 ❓ 一次作答——旧逐问逐答会把用户粘的多行答案全部喂给第一问；
      // 单问走原提示形态（无编号无附加语），批量则编号+作答方式提示。guard 语义等价：一次作答一次检查
      const batch = questions.length > 1;
      const qText = batch
        ? `${questions.map((q, i) => `❓${i + 1}. ${q}`).join("\n")}\n（多问可一次作答：逐行/分段按序对应各问）`
        : questions[0];
      this.#emit({ type: "agent_question", runId, text: qText });
      const a = await this.deps.ask(qText);
      // 自审七遍：ask 挂起期间被同 run 的 resume 取代——recNow.status 检查拦不住（resume 置回 active），
      // pendingAbort 也拦不住（新 drive 启动即清）。代际对比是唯一可靠的退出信号
      if (superseded()) return { ok: false, aborted: true, summary: "已被新代际取代", artifacts: [], evidence: [] };
      const parts = batch ? splitBatchAnswer(a, questions.length) : [a];
      const prev = this.qa.get(runId) ?? "";
      this.qa.set(runId, prev + questions.map((q, i) => `Q:${q}\nA:${parts[i]}\n`).join(""));
      // Q&A 等待期间被 stop/abort（含 Q&A 期 escape//genpi-stop，自洽修复）：批后立即终止——
      // 不再多问也不再多跑一步
      if (this.pendingAbort) {
        this.pendingAbort = false;
        return { ok: false, aborted: true, summary: "Q&A 期间停止", artifacts: [], evidence: [] };
      }
      const recNow = await this.deps.ledger.readRun(runDir);
      if (recNow.status !== "active") {
        this.pendingAbort = false;
        return { ok: false, aborted: true, summary: "Q&A 期间停止", artifacts: [], evidence: [] };
      }
    }
  }

  /** 契约 24/E：run 终态写会话滚动摘要（一行：runId [path/status] 需求前 40 字 → 摘要前 60 字）；失败不阻塞主流程 */
  async #logConversation(runId: RunId, path: PathId, request: string, status: string, summary: string): Promise<void> {
    try {
      const clean = (t: string) => t.replace(/\n/g, " ").trim();
      await this.deps.ledger.appendConversation(this.deps.projectRoot, `- ${runId} [${path}/${status}] ${clean(request).slice(0, 40)} → ${clean(summary).slice(0, 60)}`);
    } catch {
      /* 摘要落盘失败不影响 run 主流程 */
    }
  }

  async #instruction(state: StateId, runId: RunId, request: string, runDir: string, tier?: Tier, def?: PathDef, workingDir?: string): Promise<string> {
    const adir = this.artifactDirs.get(runId) ?? runDir;
    const threadId = this.runThreads.get(runId);
    const modelDir = this.#modelDir(state, runId, runDir);
    const runScopedNote =
      threadId && modelDir !== adir && ["PLAN", "IMPLEMENT", "VERIFY", "DEBUG", "FIX"].includes(state)
        ? `# 本 run 专属执行文件目录（tasks.md / diagnosis-latest.md 写这里，不要写共享工作区）: ${runDir}`
        : "";
    const steering = (this.steering.get(runId) ?? []).join("\n");
    const machineFail = this.machineFail.get(runId); // 引擎判的产物缺陷（当前仅 PLAN 校验）：重试指令必须说明，否则模型盲重跑
    this.steering.set(runId, []);
    const qa = this.qa.get(runId) ?? "";
    const parent = threadId ? undefined : this.parentCtx.get(runId); // 需求线 run 用累积上下文；旧 run 保留一跳承接
    const recent = await this.deps.ledger.recentConversation(this.deps.projectRoot, this.deps.config.memory?.recent ?? 5); // 契约 24/E + 40：滚动背景条数可配
    let followupHint = "";
    if (parent) {
      if (def?.id === "research") followupHint = "先读前轮 conclusion.md，在其基础上修订/追加（演进），不要从零重写";
      else if (def?.id === "feature" || def?.id === "prd") followupHint = "前轮结论/产物可直接作为本轮输入（如调研结论作为设计输入）";
      else if (def?.id === "ops") followupHint = "前轮 run.json 的 worktree 即操作对象（分支名 = 分支前缀 + runId，前缀默认 feature/），PR URL 见前轮 phase-history 的 push_mr 行";
    }
    // T38/A1②：VERIFY 固定验收命令（与 #runWorkState 同源解析）——指令面告知模型必须逐条执行
    let verifyPinned = "";
    if (state === "VERIFY") {
      const tasksPath = join(runDir, "tasks.md");
      if (existsSync(tasksPath)) {
        const pinned = extractAcceptanceCommands(readFileSync(tasksPath, "utf8")).filter((c) => !masksExitCode(c));
        if (pinned.length > 0) {
          verifyPinned = ["# 固定验收命令（机器强制：无权自选/省略/替换，逐条真实执行并记录）", ...pinned.map((c) => `- ${c}`), "命令要求：优先裸命令或末段可断言的管道（grep/test/diff/jq/awk 等）；机器拒绝 ||、;、$(…)、echo/true、末段为 head/tail/tee/wc 等恒 0 变换器的管道（如需截断输出：`set -o pipefail && … | tail`）；每条验收命令真实 exit code 必须为 0。"].join("\n");
        }
      }
    }
    // 契约 37：项目事实卡（.genpi/facts.md）注入——已验证的命令/项目约定随指令携带，模型不必每轮现场重新探索。
    // v0.5：按节预算裁剪（trimFactsForInjection）替代 2000 字硬截断——禁区/约定等尾部节不再被无声截掉；
    // 预算可配（memory.factsBudget，缺省 3000）。文件不存在 = 无注入（不创建，避免空模板噪音）。
    const factsPath = join(this.deps.projectRoot, ".genpi", "facts.md");
    const facts = existsSync(factsPath) ? trimFactsForInjection(readFileSync(factsPath, "utf8"), this.deps.config.memory?.factsBudget ?? 3000) : "";
    // 契约 44：仓库结构图（git ls-files 摘要，≤1200 字符，5 分钟缓存）——改文件前先定位，勿凭空猜路径
    const repoMap = await this.#repoMap(workingDir ?? this.deps.projectRoot);
    // 需求线：累积上下文（共享产物目录 + 已有产物 + 此前阶段）——取代旧的一跳前轮上下文。
    let threadContext = "";
    if (threadId) {
      const thread = readThread(this.deps.projectRoot, threadId);
      if (thread) {
        const priorRuns = [] as { id: string; path?: PathId; title?: string; status?: string; currentState?: string }[];
        for (const id of thread.runIds.filter((x) => x !== runId).slice(-8)) {
          try {
            const dir = await this.deps.ledger.runDir(this.deps.projectRoot, id);
            const r = await this.deps.ledger.readRun(dir);
            priorRuns.push({ id: r.id, path: r.path, title: r.title, status: r.status, currentState: r.currentState });
          } catch {
            /* 前序 run 已清理：跳过（产物目录仍在需求线中） */
          }
        }
        // v0.4 §2.8：pending 记忆晋升（旧版归档 history/）→ current.md 每轮重注（锚点外置，§2.5）
        try {
          promoteThreadMemory(this.deps.projectRoot, thread.id);
        } catch {
          /* 晋升失败不阻塞注入（旧记忆仍在） */
        }
        threadContext = formatThreadContext(thread, adir, priorRuns, readThreadMemory(this.deps.projectRoot, thread.id) ?? undefined);
      }
    }
    return [
      `# 状态任务：${STATE_INSTRUCTIONS[state] ?? state}`,
      `# 需求：${request}`,
      `# 运行目录: ${modelDir}`,
      runScopedNote,
      threadId && modelDir !== adir ? `# 需求线共享产物目录（design.md/requirements.md/prd.md 等在此，先读已有产物）: ${adir}` : "",
      threadContext,
      facts ? `# 项目事实（.genpi/facts.md——已验证过的命令与项目约定，直接用，勿重复探索）\n${facts}` : "",
      repoMap ? `# 仓库结构（git ls-files 摘要——改文件前先据此定位，勿凭空猜路径）\n${repoMap}` : "",
      qa ? `# 已有问答上下文\n${qa}` : "",
      verifyPinned,
      parent ? `# 前轮上下文（承接 run，契约 24）\n前轮需求：${parent.request}\n前轮产物目录：${parent.runDir}——先读再动手${followupHint ? `；${followupHint}` : ""}` : "",
      recent.length ? `# 近期会话背景（滚动摘要，参考）\n${recent.join("\n")}` : "",
      steering ? `# 用户新指示（steering）\n${steering}` : "",
      machineFail ? `# 上一步机器校验失败（必须修正）：${machineFail}` : "",
      this.gateNote.get(runId) ? `# 门禁打回意见（上一轮门禁打回，必须逐条落实）\n${this.gateNote.get(runId)}` : "",
      state === "REPRODUCE" && isStackTrace(request) ? "# 原始报错即复现目标（契约 39）：需求原话里的堆栈就是要复现的错——先原样跑出它（命令/步骤常在报错上文），再进入根因分析" : "",
      state === "CLARIFY" && (this.deps.config.clarifyMode ?? "grill") === "batch" ? "# 澄清模式：batch——一次性列齐全部澄清问题（每行 ❓ ≤5 个），不要逐轮追问" : "",
      state === "CRITIC" && existsSync(join(adir, "requirements.md")) ? "# 评审基准：运行目录 requirements.md（逐条对照其功能需求与验收标准；它已被用户确认，优先于需求原话）" : "",
      tier === "t2" && state === "DESIGN" ? "# T2 高风险（契约 20）：design.md 必须含「回滚预案」节——失败如何回退、影响面与止血步骤" : "",
      tier === "t2" && state === "REVIEW" ? "# T2 高风险（契约 20）：审查在 spec/quality 两轴外增加安全轴——认证/鉴权/加密/注入/越权/敏感信息泄露" : "",
      ARTIFACT_STATES.has(state) ? "# 产物文档标题用简短动宾短语概括目标（≤12字），禁止照抄需求原话" : "",
      state === "PROTOTYPE" ? `# 截图目录（playwright 截图输出到这里，已自动加入 .gitignore，可随时 rm -rf 整体删除）：${screenshotsDir(this.deps.projectRoot, runId)}` : "",
      (state === "IMPLEMENT" || state === "FIX") && existsSync(join(runDir, "diagnosis-latest.md"))
        ? "# 上次验证失败诊断（DEBUG 产出）：读运行目录 diagnosis-latest.md，按诊断修复，完成后删除该文件" 
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}

/** 大变更阈值（交互 P1）：GATE_MR 后果行标注变更规模的门槛（文件数 / ±行数）。 */
export const MR_BIG_FILES = 10;
export const MR_BIG_DELTA = 600;

/** GATE_MR 默认门禁块后果行（交互 P1，纯函数测试面）：契约 31 后批准=合并，后果必须在默认门禁块可见（此前只在 p 预览）。
 *  风险分级强化：T2 提示安全轴；diff --stat 汇总行超阈值时标注变更规模。preview 缺失（mrPreview 失败）只给基线文案。 */
export function gateMrConsequence(tier: Tier | undefined, preview: string | null | undefined): string {
  let note = "批准 = 推送分支 → 建 PR → 自动 rebase 合并进主分支 → 清理 worktree/分支";
  const m = preview ? /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(preview) : null;
  const files = m ? Number(m[1]) : 0;
  const delta = m ? Number(m[2] ?? 0) + Number(m[3] ?? 0) : 0;
  if (tier === "t2") note += "；T2 高风险：批准前重点审查安全轴（认证/加密/迁移/公共契约）";
  if (files >= MR_BIG_FILES || delta >= MR_BIG_DELTA) note += `；变更较大（${files} 文件 / ±${delta} 行）`;
  return note;
}

/** 批量问答的答案切分（交互 P1，纯函数测试面）：n 问对应 n 份答案——优先空行分段，段不足按非空行，
 *  都凑不齐则整段答案给每一问（宁重复不丢信息，模型读 Q/A 对时上下文完整）。 */
export function splitBatchAnswer(answer: string, n: number): string[] {
  const clean = answer.trim();
  if (n <= 1) return [clean];
  const paras = clean.split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean);
  if (paras.length >= n) {
    const parts = paras.slice(0, n - 1);
    parts.push(paras.slice(n - 1).join("\n\n"));
    return parts;
  }
  const lines = clean.split("\n").map((t) => t.trim()).filter(Boolean);
  if (lines.length >= n) {
    const parts = lines.slice(0, n - 1);
    parts.push(lines.slice(n - 1).join(" "));
    return parts;
  }
  return Array.from({ length: n }, () => clean);
}

/** T38/D6：用量人读格式（phase-history 与步末摘要共用）：in 12.3k/out 1.2k tok */
export function fmtUsage(u: { input: number; output: number }): string {
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return `in ${k(u.input)}/out ${k(u.output)} tok`;
}

/** PLAN 产物校验：tasks.md 存在但无 checkbox 任务行 → 缺陷描述；否则 null（不存在 = 单步降级，非缺陷） */
/** 契约 42：任务↔需求追溯（PLAN 后机器校验）——requirements.md 存在且含 MUST 基线时双向对齐；
 *  tasks.md 缺失不在此判（planDefect/IMPLEMENT 入口已管）。 */
function planTraceDefect(runDir: string): string | null {
  const reqPath = join(runDir, "requirements.md");
  const tasksPath = join(runDir, "tasks.md");
  if (!existsSync(reqPath) || !existsSync(tasksPath)) return null;
  return traceDefect(readFileSync(reqPath, "utf8"), readFileSync(tasksPath, "utf8"));
}

export function planDefect(runDir: string): string | null {
  const p = join(runDir, "tasks.md");
  if (!existsSync(p)) return null;
  return hasCheckboxTasks(readFileSync(p, "utf8")) ? null : TASKS_FORMAT_DEFECT;
}
