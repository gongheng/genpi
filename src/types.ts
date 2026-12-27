// genpi 跨模块类型（单一类型源）——T1 子集，后续任务只增不改
export type PathId = "feature" | "bugfix" | "research" | "prd" | "ops" | "prototype";

/** 风险分级（契约 20，仅 feature 生效）：t0 微改动短链 / t1 常规全链 / t2 高风险同 t1 链指令强化 */
export type Tier = "t0" | "t1" | "t2";

/** 步骤模型角色（契约 16 扩展·节点角色化）：按状态指定模型——各节点可配不同型号，未配置回落全局默认 */
export type StepRole = "implementer" | "reviewer" | "clarifier" | "designer" | "planner" | "verifier";

/** 配置层模型角色全集：StepRole + router（路由分类专用，非步骤角色） */
export type ModelRole = StepRole | "router";

/** 推理档位（SDK ThinkingLevel 透传，SDK 按模型能力 clamp——不支持的模型自动回落） */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** 设计评审裁决（CRITIC 产出，GATE_DESIGN 策略 critic 消费） */
export type CriticVerdict = "pass" | "blocked";

export interface GateScreenState {
  gate: string;
  /** 审批对象描述（路径 + 行数元信息） */
  artifact: string;
  /** 批准后果说明（交互 P1：GATE_MR 默认可见；T2/大变更追加风险标注） */
  consequence?: string;
  /** 视觉审阅入口（File URL）：GATE_PROTOTYPE 的入口页可直接在浏览器打开 */
  viewUrl?: string;
}

// ---- 引擎子集（T3）----
export type StateId =
  | "INIT" | "CLARIFY" | "GATE_REQ" | "DESIGN" | "CRITIC" | "GATE_DESIGN" | "PLAN" | "IMPLEMENT" | "VERIFY"
  | "GATE_MR" | "ARCHIVE" | "DONE" | "EXECUTE"
  | "REPRODUCE" | "ROOT_CAUSE" | "FIX" | "REVIEW"
  | "RESEARCH" | "PRD" | "GATE_PRD" | "DEBUG" | "STOP"
  | "DESIGN_SYSTEM" | "PROTOTYPE" | "GATE_PROTOTYPE";
export type RunId = string;

export interface CommandEvidence {
  command: string;
  exitCode: number;
  outputTail: string;
}

export interface StepSpec {
  state: StateId;
  instruction: string;
  methodology: string[];
  preamble: string;
  workingDir: string;
  /** 模型角色（契约 16 扩展）：状态→角色见 paths.roleFor；缺省全局默认 */
  role?: StepRole;
  /** 自报产物的合法解析根（T38/A2）：引擎给定（运行目录/工作目录），StepRunner 逐个 existsSync，缺失即 step fail */
  artifactRoots?: string[];
  /** 固定验收命令（T38/A1②，仅 VERIFY）：来自 tasks.md 验收行，模型无权自选/省略/复合；每条必须真实执行且 exit 0 */
  verifyCommands?: string[];
  /** 会话复用键（契约 47）：同键的步骤共享一个模型会话（IMPLEMENT 逐任务不重新冷启动/重读代码）；
   *  缺省每步全新会话（现状）。runner 侧 LRU 封顶淘汰（防长驻进程内存膨胀）。 */
  sessionKey?: string;
}

export interface StepResult {
  ok: boolean;
  /** 用户主动中断（escape//genpi-stop）：不扣 budget，run 转 stopped 可续跑 */
  aborted?: boolean;
  summary: string;
  artifacts: string[];
  evidence: CommandEvidence[];
  /** 本步 token 用量（T38/D6）：StepRunner 从 message_end 聚合，引擎落 phase-history */
  usage?: { input: number; output: number };
  /** 本步 pi 会话 id（会话转录持久于 ~/.genpi/sessions/<cwd>/<ts>_<sessionId>.jsonl）：引擎收入 run.sessionIds，供审计定位（设计已有字段，此前从未写入） */
  sessionId?: string;
  /** 结果协议（v0.4 结构化输出）：tool=submit_result 工具调用捕获；yaml=末尾 yaml 块解析（fallback 路径）。引擎落 phase-history 供 fallback 率观测 */
  protocol?: "tool" | "yaml";
}

/** 步骤事件（StepRunner → 引擎）。tool_start/tool_end（契约 29）：每次工具执行的开始/结束，供 ACP 映射 tool_call/tool_call_update；TUI 不消费。 */
export type StepEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool"; name: string; detail: string }
  | { type: "question"; text: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_end"; id: string; name: string; isError: boolean; result: unknown };

export interface StepRunner {
  run(spec: StepSpec, onEvent: (e: StepEvent) => void): Promise<StepResult>;
  /** 中断当前在跑的 step（若有）：底层调 AgentSession.abort，StepResult 置 aborted */
  abort?(): void;
  /** 回合内直注插话（交互升级）：活跃步流式期把用户插话经 SDK deliverAs:"steer" 送进当前回合，
   *  当前工具批次结束后即生效（秒级中途纠正，不再是下一步边界）。返回 false = 无活跃步/会话未支持/非流式——
   *  调用方（引擎 steer）落边界队列兜底（契约 13 语义保留）。 */
  trySteer?(text: string): boolean;
}

export type GateDecision = { kind: "approve" | "request_changes" | "reject"; note?: string };

export type EngineEvent =
  | { type: "state_entered"; runId: RunId; state: StateId }
  | { type: "step_stream"; runId: RunId; delta: string }
  | { type: "step_thinking"; runId: RunId; delta: string }
  | { type: "step_tool"; runId: RunId; name: string; detail: string }
  /** 工具执行开始/结束（契约 29 加法事件；既有 step_tool 摘要原样保留，TUI switch 走 default 忽略） */
  | { type: "step_tool_start"; runId: RunId; state: StateId; id: string; name: string; args: unknown; /** 步骤工作目录（worktree）：相对路径解析为绝对 locations 用 */ workingDir: string }
  | { type: "step_tool_end"; runId: RunId; state: StateId; id: string; name: string; isError: boolean; result: unknown }
  | { type: "agent_question"; runId: RunId; text: string }
  | { type: "step_finished"; runId: RunId; state: StateId; ok: boolean; /** 步末摘要（T26 聊天流一行化）；aborted 步无摘要由 run_stopped 报 */ summary?: string; aborted?: boolean; /** 本步落盘产物（T34：聊天摘要指路用） */ artifacts?: string[]; /** 本步 token 用量（T38/D6） */ usage?: { input: number; output: number } }
  | { type: "gate_opened"; runId: RunId; gate: StateId; artifactPath: string; /** 门禁审批对象预览（GATE_MR 为变更摘要；文件型门禁缺省由 TUI 读文件） */ preview?: string; /** 批准后果说明（交互 P1：GATE_MR 默认门禁块可见——批准=推送/建 PR/自动合并；T2/大变更追加风险标注） */ consequence?: string; /** 门禁已打回轮次（防无限打回循环）：>0 时门禁块/footer 显示 N/cap */ rounds?: number; /** 打回上限（config.gateChangeBudget，缺省 3） */ roundsCap?: number }
  | { type: "gate_resolved"; runId: RunId; gate: StateId; decision: GateDecision }
  | { type: "budget_changed"; runId: RunId; state: StateId; remaining: number }
  | { type: "run_stopped"; runId: RunId; reason: string }
  | { type: "run_warning"; runId: RunId; /** 非致命警告上屏（如 pinned 验收命令被剔除）：需用户可见但不阻断循环 */ note: string }
  | { type: "run_notice"; runId: RunId; /** 信息性上屏（契约 31：GATE_MR 批准后自动合并/清理结果，含 PR URL）：非警告、不阻断循环 */ note: string }
  | { type: "run_done"; runId: RunId; summary: string; /** 全程 token 用量（日常手感#4：run 级成本总账） */ usage?: { input: number; output: number } };

export interface RunRecord {
  id: RunId;
  path: PathId;
  /** 需求标题（≤12字动宾短语，路由生成）：runId 与展示用；原话保留于 request（审计保真） */
  title?: string;
  /** 风险分级（契约 20）：仅 feature 落账；旧 run 无此字段→按 t1 全链处理 */
  tier?: Tier;
  /** 依赖引导未完成（中断/失败）：resume 时重试 setup 而非带着缺失 deps 烧 VERIFY 预算（日常手感#2） */
  needsSetup?: boolean;
  /** 门禁打回轮次（防无限打回循环烧 token）：request_changes 递增，超 gateChangeBudget 转 stopped（软上限，可续） */
  gateRounds?: Record<string, number>;
  /** 门禁停车时刻（停车可见性/统计）：decide 任一决议即清 */
  gateSinceTs?: string;
  /** 依赖引导连续失败计数（≥3 resume 上屏强提醒；成功即清零） */
  setupFailures?: number;
  /** 设计评审裁决（CRITIC 落账，GATE_DESIGN 策略 critic 消费）：GATE_DESIGN 决议后清 */
  criticVerdict?: CriticVerdict;
  request: string;
  status: "active" | "gate" | "stopped" | "done" | "rejected";
  currentState: StateId;
  budget: Record<string, number>;
  createdTs: string;
  sessionIds: string[];
  worktree?: string;
  /** worktree 创建时的基线 commit（GATE_MR 变更预览用） */
  baseSha?: string;
  /** 承接的前一轮 run（契约 24/T24）：指令注入前轮需求与产物路径；前轮已删除则静默跳过 */
  parentRunId?: RunId;
  /** 需求线（thread）：同一需求的持续工作区。同线 run 共享产物目录与累积上下文（产物不再按 run 隔离）；
   *  旧 run 无此字段 → 继续按 run 目录为产物目录（兼容） */
  threadId?: string;
}
