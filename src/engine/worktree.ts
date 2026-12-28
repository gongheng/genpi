// worktree 隔离与 MR 动作（契约 5/8/14）：git 隔离强制；MR 失败降级不失败 run
import { exec as nodeExec } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
// v0.4：GitOps 接口本地化（原引用 loop-engine，已拆除；签名与 v0.3 兼容——worktree/清理/预览/MR 仍被 clean 命令使用）
export interface GitOps {
  ensureWorktree(projectRoot: string, runId: string, branchPrefix: string, worktreeDir: string): Promise<{ path: string; baseSha?: string; created: boolean }>;
  setup(worktreeDir: string, command: string, signal?: AbortSignal): Promise<{ code: number; out: string }>;
  mrPreview(worktreeDir: string, baseSha?: string): Promise<string | null>;
  pushAndMr(worktreeDir: string, opts: { mrTarget: string; runId: string; summary: string; bodyFile?: string }): Promise<{ mode: "mr" | "manual"; url: string }>;
  mergeAndClean(projectRoot: string, worktreeDir: string, o: { runId: string; prUrl: string }): Promise<{ ok: boolean; note: string; prUrl: string }>;
}

const pexec = promisify(nodeExec);

export interface ExecResult {
  code: number;
  out: string;
}
export type ExecFn = (cwd: string, cmd: string, signal?: AbortSignal) => Promise<ExecResult>;

export function createShellExec(): ExecFn {
  return async (cwd, cmd, signal) => {
    try {
      const { stdout, stderr } = await pexec(cmd, { cwd, encoding: "utf8", ...(signal ? { signal } : {}) });
      return { code: 0, out: stdout + stderr };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string };
      return { code: err.code ?? 1, out: (err.stdout ?? "") + (err.stderr ?? "") };
    }
  };
}

export interface GitOpsOptions {
  ghPath?: string; // 测试可指向不存在路径以强制降级
}

export function createGitOps(exec: ExecFn, opts: GitOpsOptions = {}): GitOps {
  const gh = opts.ghPath ?? "gh";
  return {
    async ensureWorktree(projectRoot, runId, branchPrefix, worktreeDir) {
      const dir = join(projectRoot, worktreeDir, runId);
      const branch = `${branchPrefix}${runId}`;
      const r = await exec(projectRoot, `git worktree add "${dir}" -b "${branch}"`);
      if (r.code === 0) {
        const shaR = await exec(dir, "git rev-parse HEAD");
        return { path: dir, baseSha: shaR.code === 0 ? shaR.out.trim() : undefined, created: true };
      }
      // 目录已注册但分支已存在（中断恢复/目录被清但分支保留）：prune 掉失效注册后挂回既有分支
      await exec(projectRoot, "git worktree prune");
      const reattach = await exec(projectRoot, `git worktree add "${dir}" "${branch}"`);
      if (reattach.code === 0) {
        const shaR = await exec(dir, "git rev-parse HEAD");
        return { path: dir, baseSha: shaR.code === 0 ? shaR.out.trim() : undefined, created: false };
      }
      // 已存在（中断恢复）：复用（补 rev-parse 当前 HEAD 作 baseSha——GATE_MR 预览不再退回 HEAD~1 猜基线）；created=false——不重复依赖引导（T38/C4）
      const reuse = await exec(projectRoot, `git worktree list --porcelain`);
      if (reuse.out.includes(dir)) {
        const shaR = await exec(dir, "git rev-parse HEAD");
        return { path: dir, baseSha: shaR.code === 0 ? shaR.out.trim() : undefined, created: false };
      }
      throw new Error(`worktree 创建失败: ${r.out}`);
    },

    async setup(worktreeDir, command, signal) {
      const r = await exec(worktreeDir, command, signal);
      return { code: r.code, out: r.out };
    },

    async mrPreview(worktreeDir, baseSha) {
      if (baseSha === "HEAD") {
        // 契约 38：in-place 本地预览——未提交改动（含暂存）即审批对象
        const st = await exec(worktreeDir, "git status --porcelain");
        const diff = await exec(worktreeDir, "git diff --stat HEAD");
        const parts = ["本地模式：批准=归档（改动留在当前分支，不推送/不建 PR）"];
        const dirty = st.code === 0 ? st.out.trim().split("\n").filter(Boolean) : [];
        if (dirty.length === 0) parts.push("⚠ 无未提交改动：实施内容未提交？批准将只归档台账");
        else {
          parts.push(`未提交改动 ${dirty.length} 个文件`);
          if (diff.code === 0 && diff.out.trim()) parts.push("", diff.out.trim());
        }
        return parts.join("\n");
      }
      const base = baseSha ?? "HEAD~1";
      const log = await exec(worktreeDir, `git log --oneline "${base}..HEAD"`);
      const diff = await exec(worktreeDir, `git diff --stat "${base}..HEAD"`);
      if (log.code !== 0 && diff.code !== 0) return null; // 预览失败不阻塞门禁（契约 14 精神）
      const commits = log.code === 0 ? log.out.trim().split("\n").filter(Boolean) : [];
      // 契约 31：批准的含义变了（推送 → 建 PR → 自动合并 → 清理），必须在批之前可见
      const parts: string[] = ["批准后：推送 → 建 PR → 自动合并（rebase）→ 清理 worktree 与本地/远端分支"];
      // 提交完整性机器检查：push 只推 commit，未提交/零提交会让 MR 缺内容甚至为空
      if (commits.length === 0) parts.push("⚠ 基线后零提交：MR 将为空（实施内容未提交？）");
      const st = await exec(worktreeDir, "git status --porcelain");
      if (st.code === 0 && st.out.trim()) {
        const dirty = st.out.trim().split("\n").filter(Boolean);
        parts.push(`⚠ 有 ${dirty.length} 处未提交变更（push 不包含，需先提交）：`, ...dirty.slice(0, 5), ...(dirty.length > 5 ? [`… 共 ${dirty.length} 处`] : []));
      }
      if (commits.length) parts.push("提交：", ...commits);
      if (diff.code === 0 && diff.out.trim()) parts.push("", "变更统计：", diff.out.trim());
      return parts.length ? parts.join("\n") : null;
    },

    async pushAndMr(worktreeDir, o) {
      const branchR = await exec(worktreeDir, "git rev-parse --abbrev-ref HEAD");
      const branch = branchR.out.trim() || o.runId;
      const push = await exec(worktreeDir, `git push -u origin "${branch}"`);
      const remoteR = await exec(worktreeDir, "git remote get-url origin");
      const remote = remoteR.out.trim();
      if (push.code !== 0 || !remote) {
        // 契约 14：绝不因 MR/push 失败判 run 失败
        return { mode: "manual", url: `本地分支 ${branch}（无 origin 远端或推送失败），请手动处理` };
      }
      const compare = normalizeCompareUrl(remote, branch);
      if (o.mrTarget === "none") return { mode: "manual", url: compare };
      // 平台自洽（自审三轮）：gh 是 GitHub CLI——仅当 mrTarget=github 且远端真是 github 时才调用；
      // 配了 gitee/gitlab 或远端平台不符时直接降级 compare，不再白调 GitHub CLI 失败一次
      if (o.mrTarget !== "github" || remoteHost(remote) !== "github.com") return { mode: "manual", url: compare };
      const ghOk = await exec(worktreeDir, `"${gh}" --version`);
      if (ghOk.code !== 0) return { mode: "manual", url: compare };
      const mr = await exec(
        worktreeDir,
        o.bodyFile
          ? `"${gh}" pr create --title "${o.summary.replace(/"/g, "'")}" --body-file "${o.bodyFile}"`
          : `"${gh}" pr create --title "${o.summary.replace(/"/g, "'")}" --body "由 genpi 生成"`,
      );
      if (mr.code !== 0) return { mode: "manual", url: compare };
      const url = mr.out.trim().split("\n").filter((l) => l.startsWith("http")).at(-1);
      return { mode: "mr", url: url ?? compare };
    },

    async mergeAndClean(projectRoot, worktreeDir, o) {
      // 分支名与 head 自读（pushAndMr 内部算过但不返回），不依赖 branchPrefix 拼接
      const br = await exec(worktreeDir, "git rev-parse --abbrev-ref HEAD");
      const sha = await exec(worktreeDir, "git rev-parse HEAD");
      const branch = br.out.trim();
      const headSha = sha.out.trim();
      if (br.code !== 0 || sha.code !== 0 || !branch || !headSha) {
        return { ok: false, note: `读取分支/head 失败：${(br.out || sha.out).trim().slice(-80)}`, prUrl: o.prUrl };
      }
      // 破坏性动作只认 PR 状态，不认上一步退出码：合并非 0 / state≠MERGED 均零删除
      const merge = await exec(worktreeDir, `"${gh}" pr merge "${o.prUrl}" --rebase --match-head-commit "${headSha}"`);
      if (merge.code !== 0) return { ok: false, note: `合并失败(exit ${merge.code})：${merge.out.trim().slice(-160)}`, prUrl: o.prUrl };
      const view = await exec(worktreeDir, `"${gh}" pr view "${o.prUrl}" --json state --jq .state`);
      if (view.code !== 0 || view.out.trim() !== "MERGED") {
        return { ok: false, note: `合并命令已返回但 PR 状态为 ${view.out.trim() || "未知"}，未执行任何删除`, prUrl: o.prUrl };
      }
      // 本地清理复用 executeCleanup：已推送检查（branch -r --contains）在远端分支尚在时通过 → worktree remove（无 force，脏则既有策略兜底）→ branch -D → prune
      const [local] = await executeCleanup(exec, projectRoot, [{ runId: o.runId, status: "done", worktree: worktreeDir, branch, dirExists: true, branchExists: true }]); // 分支刚被合并确认存在
      // 远端分支：失败 / 不存在只记 note 不判失败（仓库若开了 deleteBranchOnMerge 则已被平台删）
      const del = await exec(projectRoot, `git push origin --delete "${branch}"`);
      const remoteNote = del.code === 0 ? "远端分支已删" : `远端分支未删（可能已被平台删除）：${del.out.trim().slice(-80)}`;
      // REVIEW 返修 R1：合并发生在远端，本地 base 不会自己快进，而下一个 run 的 worktree 建在主仓 HEAD 上——置于远端删除之后：
      // fetch --prune 若先于本地清理会删掉 origin/<branch> 跟踪引用，使 executeCleanup 的防丢检查误判「未推送」
      const syncNote = await syncLocalBase(exec, gh, projectRoot, o.prUrl);
      // REVIEW 返修 R2：MERGED 已确认、代码已在 base——此后本地/远端清理失败只是待回收项（genpi clean 可补），不记 merge_failed
      return { ok: true, note: `PR 已合并（rebase）；${local?.note ?? "本地清理无结果"}；${remoteNote}；${syncNote}`, prUrl: o.prUrl };
    },
  };
}

/** REVIEW 返修 R1：远端合并后把主仓 base 同步到 origin（fetch --prune + ff-only）。
 * 仅当主仓恰在 base 分支时才动工作树（不在用户没预期的分支上 merge）；读 base 失败 / 不在 base / ff 失败只记 note 并给手动出路，不判失败。 */
async function syncLocalBase(exec: ExecFn, gh: string, projectRoot: string, prUrl: string): Promise<string> {
  const baseR = await exec(projectRoot, `"${gh}" pr view "${prUrl}" --json baseRefName --jq .baseRefName`);
  const base = baseR.out.trim();
  if (baseR.code !== 0 || !base) return `本地基线未同步（读取 PR base 失败）：${baseR.out.trim().slice(-80)}`;
  const manual = `手动 git fetch --prune && git merge --ff-only origin/${base}`;
  const cur = await exec(projectRoot, "git branch --show-current");
  if (cur.code !== 0 || cur.out.trim() !== base) return `本地基线未同步（主仓当前在 ${cur.out.trim() || "detached HEAD"}，非 ${base}）：${manual}`;
  const fetch = await exec(projectRoot, "git fetch origin --prune");
  const ff = fetch.code === 0 ? await exec(projectRoot, `git merge --ff-only "origin/${base}"`) : fetch;
  return ff.code === 0 ? `本地 ${base} 已快进至 origin/${base}` : `本地基线未同步（${ff.out.trim().slice(-80)}）：${manual}`;
}

/** origin URL → 平台 host（github/gitee/gitlab 之一；其余 null）——MR CLI 选择与 compare URL 共用。 */
export function remoteHost(remote: string): "github.com" | "gitee.com" | "gitlab.com" | null {
  if (remote.includes("github.com")) return "github.com";
  if (remote.includes("gitee.com")) return "gitee.com";
  if (remote.includes("gitlab.com")) return "gitlab.com";
  return null;
}

/** origin URL → compare URL（github/gitlab 形态；其余原样退回）。 */
export function normalizeCompareUrl(remote: string, branch: string): string {
  const m = remote.match(/(?:github\.com|gitlab\.com)[:/]([^/]+)\/([^/.]+)/) ?? remote.match(/gitee\.com[:/]([^/]+)\/([^/.]+)/);
  if (!m) return `${remote} （compare/${branch}）`;
  let host = "github.com";
  if (remote.includes("gitee.com")) host = "gitee.com";
  else if (remote.includes("gitlab.com")) host = "gitlab.com";
  return `https://${host}/${m[1]}/${m[2]}/compare/${branch}?expand=1`;
}

// ---------- worktree 清理（T38/C5）：genpi clean 干跑列示 / --force 执行；台账（.genpi/runs）永久保留 ----------

export interface CleanupEntry {
  runId: string;
  status: string;
  worktree: string;
  branch: string;
  /** worktree 目录现存（不存在则只剩分支可删） */
  dirExists: boolean;
  /** 分支现存（不存在则只剩 worktree 目录可删；双不存在 = 无残留，干跑不列） */
  branchExists: boolean;
}

/** 干跑计划：终态（done/rejected/stopped）且带 worktree 的 run 才入列。纯函数（existsCheck 注入可测）。 */
export function planCleanup(
  runs: { id: string; status: string; worktree?: string }[],
  opts: { worktreeDir: string; branchPrefix: string; existsCheck: (p: string) => boolean; branchExists?: (branch: string) => boolean },
): CleanupEntry[] {
  return runs.flatMap((r) => {
    const finished = r.status === "done" || r.status === "rejected" || r.status === "stopped";
    if (!finished || !r.worktree) return [];
    // 交互修正：目录与分支都已不存在 = 无残留——干跑不再列 no-op 条目误导使用者（曾把「仅删分支」列给一批分支早没了的 run）
    const dirExists = opts.existsCheck(r.worktree);
    const branchExists = opts.branchExists ? opts.branchExists(`${opts.branchPrefix}${r.id}`) : true;
    if (!dirExists && !branchExists) return [];
    return [{
      runId: r.id,
      status: r.status,
      worktree: r.worktree,
      branch: `${opts.branchPrefix}${r.id}`,
      dirExists,
      branchExists,
    }];
  });
}

/** 执行清理：防丢检查→worktree remove→branch -D；单条失败不阻断其余。
 * 防丢（P0）：分支 tip 未被任何远端引用包含（未推送/推送失败）时，commits 只存在于本地——
 * 删除即永久丢失（push 降级 manual 的 done run、中断的 stopped run 都会命中），整条保留并报出路。 */
export async function executeCleanup(
  exec: ExecFn,
  projectRoot: string,
  entries: CleanupEntry[],
): Promise<{ runId: string; ok: boolean; note: string }[]> {
  const results: { runId: string; ok: boolean; note: string }[] = [];
  for (const e of entries) {
    const notes: string[] = [];
    // 自审二轮：分支已不存在（merged 后手删/已清过一轮）→ -r --contains 会 129 误判「未推送」。
    // 预检存在性：分支没了只剩 worktree 可清，不走防丢保留的误导提示
    const existsR = await exec(projectRoot, `git rev-parse --verify --quiet "${e.branch}"`);
    if (existsR.code !== 0) {
      if (e.dirExists) {
        const rm = await exec(projectRoot, `git worktree remove "${e.worktree}"`);
        if (rm.code === 0) notes.push("分支已不存在，worktree 已删");
        else {
          const rmf = await exec(projectRoot, `git worktree remove --force "${e.worktree}"`);
          notes.push(rmf.code === 0 ? "分支已不存在，worktree 已删（含未提交变更）" : `worktree 删除失败：${(rmf.out || rm.out).slice(-80)}`);
        }
      } else notes.push("分支与 worktree 均已不存在，无需清理");
      const ok = notes.every((n) => !n.includes("失败"));
      results.push({ runId: e.runId, ok, note: notes.join("；") });
      continue;
    }
    // 防丢检查：branch -r --contains 为空 = tip 不在任何远端分支上（命令失败同样按未推送保守处理）
    const rc = await exec(projectRoot, `git branch -r --contains "${e.branch}"`);
    const pushed = rc.code === 0 && rc.out.trim().length > 0;
    if (!pushed) {
      results.push({
        runId: e.runId,
        ok: false,
        note: e.dirExists
          ? `⚠ 分支未推送远端（含未交付工作，防丢保留）：worktree 与分支均保留；确认放弃请手动 git worktree remove --force "${e.worktree}" && git branch -D "${e.branch}"，或先 push 保留交付`
          : `⚠ 分支未推送远端（防丢保留）：分支保留；确认放弃请手动 git branch -D "${e.branch}"，或先 push 保留交付`,
      });
      continue;
    }
    if (e.dirExists) {
      const rm = await exec(projectRoot, `git worktree remove "${e.worktree}"`);
      if (rm.code === 0) {
        notes.push("worktree 已删");
      } else {
        // 脏 worktree：--force 丢弃的只有未提交变更（提交已在远端，GATE_MR 门禁期已警告过）
        const rmf = await exec(projectRoot, `git worktree remove --force "${e.worktree}"`);
        notes.push(rmf.code === 0 ? "worktree 已删（含未提交变更；提交已在远端）" : `worktree 删除失败：${(rmf.out || rm.out).slice(-80)}`);
      }
    } else notes.push("worktree 已不存在");
    const br = await exec(projectRoot, `git branch -D "${e.branch}"`);
    if (br.code === 0) notes.push(`分支已删：${e.branch}`);
    else notes.push(`分支删除失败（可能已合入/不存在）：${e.branch}`);
    const ok = notes.every((n) => !n.includes("失败"));
    results.push({ runId: e.runId, ok, note: notes.join("；") });
  }
  await exec(projectRoot, "git worktree prune");
  return results;
}
