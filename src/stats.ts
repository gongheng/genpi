// genpi stats（契约 34，只读聚合）：从台账 phase-history 聚合「纪律有值」的实测证据——
// 首验通过率 / DEBUG 诊断介入 / 门禁驳回率 / budget 烧毁 / 循环时长 / token 用量。
// 数据源是引擎既有落账（零新写入口）：run.json + phase-history.jsonl；本模块纯计算，IO 归 CLI。
import type { PhaseHistoryEntry, RoutingLogEntry } from "./engine/ledger";
import type { RunRecord } from "./types";

export interface GateStats {
  opened: number;
  approved: number;
  requestChanges: number;
  rejected: number;
  auto: number; // 契约 32：策略自动批准次数
}

export interface StatsReport {
  total: number;
  byStatus: Record<string, number>;
  byPath: Record<string, { total: number; done: number }>;
  /** 验证面：VERIFY 所在 run 数 / 首验通过数（零 verify 失败即通过）/ 通过率 / DEBUG 诊断介入次数 */
  verify: { runs: number; firstPass: number; firstPassRate: number | null; debugLoops: number };
  gates: Record<string, GateStats>;
  /** 预算面：step_fail 总次数 / budget 耗尽停 run 数（契约 6 封顶真实生效的证据） */
  budget: { failSteps: number; budgetStops: number };
  /** 评审面（契约 41/35）：CRITIC 评审过的 run 数 / 阻断打回次数——「评审拦截了什么」的量化 */
  critic: { runs: number; blocks: number };
  /** 时长面（仅 done run）：createdTs → 末条 history ts */
  durationMs: { doneRuns: number; avgMs: number | null };
  /** token 用量（step_ok 落账的 in/out 字串聚合） */
  tokens: { input: number; output: number };
}

/** 用量字串解析（引擎 fmtUsage 逆操作："in 12.3k/out 1.2k tok" / "in 842/out 130 tok"）；无法解析返回 null。 */
export function parseUsage(u: string | undefined): { input: number; output: number } | null {
  if (!u) return null;
  const m = /^in ([\d.]+)(k)?\/out ([\d.]+)(k)? tok$/.exec(u.trim());
  if (!m) return null;
  return {
    input: Number(m[1]) * (m[2] ? 1000 : 1),
    output: Number(m[3]) * (m[4] ? 1000 : 1),
  };
}

const GATE_ORDER = ["GATE_REQ", "GATE_DESIGN", "GATE_MR", "GATE_PRD", "GATE_PROTOTYPE"]; // 契约 41：需求确认门入列

/** 台账聚合（纯函数）：histories 按 runId 索引，缺失（历史被清/损坏）按空处理——统计永不因个别 run 损坏而失败。 */
export function computeStats(runs: RunRecord[], histories: Record<string, PhaseHistoryEntry[]>): StatsReport {
  const byStatus: Record<string, number> = {};
  const byPath: Record<string, { total: number; done: number }> = {};
  const gates: Record<string, GateStats> = {};
  const gate = (name: string): GateStats => (gates[name] ??= { opened: 0, approved: 0, requestChanges: 0, rejected: 0, auto: 0 });
  let verifyRuns = 0;
  let firstPass = 0;
  let debugLoops = 0;
  let criticRuns = 0;
  let criticBlocks = 0;
  let failSteps = 0;
  let budgetStops = 0;
  const doneDurations: number[] = [];
  let tokensIn = 0;
  let tokensOut = 0;

  for (const run of runs) {
    byStatus[run.status] = (byStatus[run.status] ?? 0) + 1;
    const bp = (byPath[run.path] ??= { total: 0, done: 0 });
    bp.total += 1;
    if (run.status === "done") bp.done += 1;
    const h = histories[run.id] ?? [];

    // 验证面：VERIFY 失败零次且成功≥1 = 首验通过（DEBUG 介入/重试都不算）
    const verifyFails = h.filter((e) => e.from === "VERIFY" && e.event === "step_fail").length;
    const verifyOk = h.some((e) => e.from === "VERIFY" && e.event === "step_ok");
    if (verifyOk || verifyFails > 0) {
      verifyRuns += 1;
      if (verifyOk && verifyFails === 0) firstPass += 1;
    }
    debugLoops += h.filter((e) => e.event === "verify_fail_debug").length;

    // 评审面（契约 41/35）：CRITIC 设计评审的覆盖与拦截量化
    if (h.some((e) => e.event === "critic_done")) criticRuns += 1;
    criticBlocks += h.filter((e) => e.event === "critic_blocked").length;

    // 门禁面（契约 3/31/32）
    for (const e of h) {
      if (e.event === "gate_opened") gate(e.from).opened += 1;
      else if (e.event === "gate_approve") gate(e.from).approved += 1;
      else if (e.event === "gate_request_changes") gate(e.from).requestChanges += 1;
      else if (e.event === "gate_reject") gate(e.from).rejected += 1;
      else if (e.event === "gate_auto") gate(e.from).auto += 1;
    }

    // 预算面（契约 6/23）
    failSteps += h.filter((e) => e.event === "step_fail").length;
    budgetStops += h.filter((e) => e.event === "stopped" && (e.note ?? "").includes("fail budget")).length;

    // 用量面（T38/D6 落账聚合；task_done 等行无 usage 自然跳过）
    for (const e of h) {
      const u = parseUsage(e.usage);
      if (u) {
        tokensIn += u.input;
        tokensOut += u.output;
      }
    }

    // 时长面（仅 done：末条历史 ts − 创建 ts；空历史退回创建时刻=0）
    if (run.status === "done") {
      const last = h.length > 0 ? Date.parse(h[h.length - 1].ts) : NaN;
      const start = Date.parse(run.createdTs);
      if (!Number.isNaN(last) && !Number.isNaN(start) && last >= start) doneDurations.push(last - start);
    }
  }

  const avgMs = doneDurations.length > 0 ? Math.round(doneDurations.reduce((a, b) => a + b, 0) / doneDurations.length) : null;
  const orderedGates: Record<string, GateStats> = {};
  for (const g of [...GATE_ORDER, ...Object.keys(gates).filter((k) => !GATE_ORDER.includes(k))]) {
    if (gates[g]) orderedGates[g] = gates[g];
  }
  return {
    total: runs.length,
    byStatus,
    byPath,
    verify: {
      runs: verifyRuns,
      firstPass,
      firstPassRate: verifyRuns > 0 ? firstPass / verifyRuns : null,
      debugLoops,
    },
    gates: orderedGates,
    budget: { failSteps, budgetStops },
    critic: { runs: criticRuns, blocks: criticBlocks },
    durationMs: { doneRuns: doneDurations.length, avgMs },
    tokens: { input: tokensIn, output: tokensOut },
  };
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m${String(sec).padStart(2, "0")}s` : `${m}m${String(sec).padStart(2, "0")}s`;
}

function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** 人读输出（与 --json 同一 report 单源）。 */
export function formatStats(r: StatsReport): string {
  if (r.total === 0) return "📊 台账为空（.genpi/runs/ 无 run）——跑完一个 run 再来看统计。";
  const status = Object.entries(r.byStatus).map(([k, v]) => `${k} ${v}`).join(" · ");
  const paths = Object.entries(r.byPath).map(([k, v]) => `${k} ${v.total}（done ${v.done}）`).join(" · ");
  const lines: string[] = [
    `📊 genpi 台账统计（${r.total} 个 run）`,
    `状态：${status}`,
    `路径：${paths}`,
    `验证：首验通过 ${r.verify.firstPass}/${r.verify.runs}${r.verify.firstPassRate !== null ? `（${Math.round(r.verify.firstPassRate * 100)}%）` : ""} · DEBUG 诊断介入 ${r.verify.debugLoops} 次`,
  ];
  const gateLines = Object.entries(r.gates).map(([name, g]) => {
    const parts = [`开 ${g.opened}`, `批 ${g.approved}`, `打回 ${g.requestChanges}`, `终止 ${g.rejected}`];
    if (g.auto > 0) parts.push(`自动 ${g.auto}`);
    return `${name}：${parts.join(" · ")}`;
  });
  if (gateLines.length > 0) lines.push(`门禁：\n  ${gateLines.join("\n  ")}`);
  lines.push(`预算：失败步 ${r.budget.failSteps} 次 · budget 耗尽停 run ${r.budget.budgetStops} 个`);
  if (r.critic.runs > 0) lines.push(`评审：CRITIC 评审 ${r.critic.runs} 个 run · 阻断打回 ${r.critic.blocks} 次`);
  if (r.durationMs.avgMs !== null) lines.push(`时长（done ${r.durationMs.doneRuns} 个，墙钟含跨会话空闲）：平均 ${fmtDuration(r.durationMs.avgMs)}`);
  if (r.tokens.input > 0 || r.tokens.output > 0) lines.push(`用量：in ${fmtTok(r.tokens.input)}/out ${fmtTok(r.tokens.output)} tok`);
  return lines.join("\n");
}

// ---------- 路由校准报表（校准闭环消费端）：routing.jsonl 只读聚合——分歧/判源分布是调规则的证据 ----------

export interface RoutingStats {
  /** 路由总次数（routing.jsonl 行数，含 chat/前缀） */
  total: number;
  byPath: Record<string, number>;
  bySource: Record<string, number>;
  /** soft 启发式与模型路径分歧次数（校准抽样入口；分歧本身不是错误，连续分歧的规则该被审视） */
  conflicts: number;
  /** 分歧明细：启发式判 X、模型判 Y，按出现次数降序（最多保留 10 组） */
  conflictDetail: Array<{ heuristic: string; model: string; count: number }>;
  /** 模型路由平均延迟 ms（by=model 且带 ms 的行） */
  avgModelMs: number | null;
}

/** 路由日志聚合（纯函数，IO 归 CLI）：行损坏按跳过——统计永不因个别行损坏而失败（与 computeStats 同纪律）。 */
export function computeRoutingStats(entries: RoutingLogEntry[]): RoutingStats {
  const byPath: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  let conflicts = 0;
  const detail = new Map<string, number>();
  let modelMs = 0;
  let modelCount = 0;
  for (const e of entries) {
    byPath[e.path] = (byPath[e.path] ?? 0) + 1;
    bySource[e.by] = (bySource[e.by] ?? 0) + 1;
    if (e.conflictWith) {
      conflicts += 1;
      const key = `${e.conflictWith}→${e.path}`;
      detail.set(key, (detail.get(key) ?? 0) + 1);
    }
    if (e.by === "model" && typeof e.ms === "number" && e.ms > 0) {
      modelMs += e.ms;
      modelCount += 1;
    }
  }
  const conflictDetail = [...detail.entries()]
    .map(([k, count]) => {
      const [heuristic, model] = k.split("→");
      return { heuristic: heuristic ?? "?", model: model ?? "?", count };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  return {
    total: entries.length,
    byPath,
    bySource,
    conflicts,
    conflictDetail,
    avgModelMs: modelCount > 0 ? Math.round(modelMs / modelCount) : null,
  };
}

export function formatRoutingStats(r: RoutingStats): string {
  if (r.total === 0) return "🧭 路由日志为空（.genpi/routing.jsonl 无记录）——在 TUI 里跑一次路由后再看。";
  const paths = Object.entries(r.byPath).map(([k, v]) => `${k} ${v}`).join(" · ");
  const srcs = Object.entries(r.bySource).map(([k, v]) => `${k} ${v}`).join(" · ");
  const lines = [`🧭 路由校准统计（${r.total} 次路由）`, `路径：${paths}`, `判源：${srcs}`];
  if (r.avgModelMs !== null) lines.push(`模型路由平均延迟：${r.avgModelMs}ms`);
  if (r.conflicts > 0) {
    const detail = r.conflictDetail.map((c) => `${c.heuristic}→${c.model} ×${c.count}`).join(" · ");
    lines.push(`分歧（soft启发式→模型，供校准抽样）：${r.conflicts} 次${detail ? `\n  ${detail}` : ""}`);
  } else {
    lines.push("分歧：无（soft 启发式与模型路径全程一致）");
  }
  return lines.join("\n");
}

// ---------- v0.4 guard 钩子统计（新口径：触发率/首过率/修复轮/硬停——替代 run 台账的门禁指标） ----------

export interface GuardStats {
  /** 触发评估的次数（命中风险面的轮次） */
  triggered: number;
  /** 一次通过（首过）次数 */
  pass: number;
  /** 未过（进入修复轮）次数 */
  failed: number;
  /** 硬停次数 */
  halted: number;
  /** 首过率：pass / triggered */
  firstPassRate: number | null;
}

export function computeGuardStats(lines: { hit?: unknown; results?: { exitCode: number }[] | undefined; halted?: boolean }[]): GuardStats {
  let triggered = 0;
  let pass = 0;
  let failed = 0;
  let halted = 0;
  for (const rec of lines) {
    if (rec.halted === true) {
      halted += 1;
      continue;
    }
    if (!Array.isArray(rec.results) || rec.results.length === 0 || rec.hit === undefined) continue;
    triggered += 1;
    const failedCount = rec.results.filter((r) => r.exitCode !== 0).length;
    if (failedCount === 0) pass += 1;
    else failed += 1;
  }
  return { triggered, pass, failed, halted, firstPassRate: triggered > 0 ? pass / triggered : null };
}

export function formatGuardStats(g: GuardStats): string {
  const rate = g.firstPassRate === null ? "—" : `${Math.round(g.firstPassRate * 100)}%`;
  return [
    "变更钩子（guard）统计：",
    `  触发 ${g.triggered} 次 · 首过率 ${rate} · 进入修复 ${g.failed} 次 · 硬停 ${g.halted} 次`,
  ].join("\n");
}

// ---------- v0.5 用量统计（§B4）：usage.jsonl（agent_end 聚合 assistant usage） ----------

export interface UsageStats {
  records: number;
  inputTokens: number;
  outputTokens: number;
}

export function computeUsageStats(lines: { input?: number; output?: number }[]): UsageStats {
  let input = 0;
  let output = 0;
  let records = 0;
  for (const l of lines) {
    if (typeof l.input === "number" && typeof l.output === "number") {
      input += l.input;
      output += l.output;
      records += 1;
    }
  }
  return { records, inputTokens: input, outputTokens: output };
}

export function formatUsageStats(u: UsageStats): string {
  if (u.records === 0) return "用量统计：尚无记录（usage.jsonl 为空——有对话回合后自动累计）";
  return `用量统计：${u.records} 回合 · 输入 ${u.inputTokens.toLocaleString()} tok · 输出 ${u.outputTokens.toLocaleString()} tok`;
}
