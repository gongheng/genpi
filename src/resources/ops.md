> genpi 内置方法论 · 状态:EXECUTE（源:ops，契约 30）

# ops：运维直通——先核对，后动手

合并 PR / 分支、清理分支与 worktree 这类 git 运维动作，在主仓直接执行（本路径不建 worktree、分支、PR，无门禁）。不产出文档，结果以 yaml 结果块汇报。

## 铁律

> 先只读核对事实，再执行；每一条删除都能回答「它合并进哪了、凭什么能删」。

## 步骤

1. **核对**（只读）：`git fetch origin --prune` 后逐条查——`git branch -a` / `git worktree list` / `git log --oneline main..<分支>` / `git merge-base --is-ancestor <分支> main` / `gh pr view <N> --json state,mergeable`。前置断言任一失败 → 中止该项、零变更，❓ 报告失败命令与实际值。
2. **列出影响**：将变更的引用（本地分支 / 远端分支 / worktree / PR）与不可逆项（无远端备份的提交、rebase 合并改写的 SHA）。
3. **确认**：删分支 / worktree 类命令执行前 MUST 以单行 ❓ 向用户确认——需求原话或 CLARIFY 勾选已逐项指明对象的可跳过；执行中不再二次询问。
4. **执行**：合并 → 轮询 PR state=MERGED → 本地清理 → 远端分支删除，顺序不乱；每条独立，失败即停并报告，不跳过继续删。
5. **汇报**：合并 / 删除 / 保留了什么，逐项写进 summary。

## 纪律

- 删已合并分支用 `git branch -d`（自带已合并检查）；`-D` 仅在 PR MERGED 已确认、或用户明确放弃未合并提交时使用
- 本地清理（`git worktree remove` 不带 `--force`、`git branch -d`）先于远端分支删除——防丢检查在远端分支尚在时才有效
- 远端分支删除（`git push origin --delete`）仅在 PR state=MERGED（或分支已合入 main）确认后执行
- 不 `--force` / `--admin` / `reset` / force-push，不改 `.gitignore` / git 配置（契约 8）；合并固定 `--rebase` 并带 `--match-head-commit <head>` 钉住批准时的 head
- 命令一律 `git -C <主仓绝对路径> …`，不依赖当前目录；输出 / 日志不出现令牌、凭据
- 合并失败不换 `--merge` / `--squash` 兜底：停在 PR 打开状态，报告 PR URL 由人决定
