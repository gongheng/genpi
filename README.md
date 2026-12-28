# genpi

**项目目录里的开发守护层**——内嵌 [pi](https://github.com/earendil-works/pi) 引擎负责对话与执行，genpi 只做 pi 没有的两件事：

1. **变更落地后的机器强制风险验证**（guard）：改到 `.genpi/risk.md` 风险面文件，自动跑 `.genpi/invariants.md` 不变量——未过不能收尾，连续 3 轮未过硬停。这是 TS 代码强制，模型绕不开。
2. **跨会话的需求线记忆**（thread）：`current.md`（覆盖式当前有效结论）每回合重注进系统提示——上下文再长，锚点不衰减。

> v0.4 理念：**对话是什么就是什么，纪律只在风险上**。无路由、无门禁、无状态机（v0.3 实测：这些机制全天 VERIFY 0 次、feature 0/3 完成、路由失败 13 连败——纪律加错了地方等于没有纪律）。方案全文见 [docs/redesign-v0.4-plan.md](docs/redesign-v0.4-plan.md)。

## 安装

```bash
npm i -g github:gongheng/genpi
genpi          # 任意项目目录直接用（需 Node ≥ 22.19）
```

首次配置：把 pi 的 `~/.pi/agent/auth.json`（及 `settings.json`）复制到 `~/.genpi/`；验证 `genpi --selftest`。

## 使用

```bash
cd ~/code/你的项目
genpi                      # TUI：与 pi 完全一致的对话体验——问句直答、交付意图直接执行
genpi init [--yes]         # 三卡初始化：facts.md（项目事实）+ risk.md（风险面 glob）+ invariants.md（不变量命令）
genpi audit [--scope <glob>] [--prompt-only] [--apply]
                           # 业务闭环审计：只读走查核心业务找「不闭环」缺陷，结论落 .genpi/audits/
                           # --apply 把审计建议的红级缺陷合并进 invariants.md——audit 找到的每个缺陷从此被 guard 永久防回归
genpi tasks [--all]        # 轻台账：模型登记的交付任务（状态/commit）
genpi migrate              # 存量 v0.3 conclusion.md → current.md + history/（幂等；启动也自动触发）
genpi stats [--json]       # 观测：任务台账 + 路由历史（legacy）+ guard 钩子统计（触发率/首过率/修复轮/硬停）
genpi runs / clean         # v0.3 台账只读历史 / worktree 清理
genpi acp                  # ACP v1 agent（stdio）——Zed 等 Agent Panel 接入（pi 直连透传）
```

## 工作方式（v0.4）

| 层 | 谁负责 | 内容 |
| --- | --- | --- |
| 对话层 | pi（原样） | 输入直达：问句直答、交付意图直接执行；歧义模型自己会问；随时插话改向 |
| 习惯层 | 提示注入 | 歧义一轮一问（给选项）→ 先落清单 → 每验证单元一 commit → 修 bug 先复现 → 完成汇报「改了什么/验证结果/commit」 |
| 底线层 | 代码强制 | 触风险面变更 → invariants 全绿才能收尾；3 轮未过硬停（`/genpi-guard reset` 恢复） |

- **任务规模自适应**：装个 APK 零流程直接做；新功能模块自然澄清+清单+分步；大项目多轮推进由需求线记忆承接。
- **audit→guard 飞轮**：audit 找到的每个红级缺陷（可命令复现）→ `--apply` 合并进 invariants.md → guard 从此永久防回归。
- **防漂移**（上下文越长越要靠循环外锚点）：current.md / facts.md / tasks 清单每回合重注；git commit 检查点；audit 兜底未知缺陷。
- **TUI 命令**：`/genpi-guard [reset]`、`/genpi-thread [new|switch <id>]`、`/genpi-audit`；其余（/model /theme /new /resume）与 pi 完全一致。

## 数据（项目内 `.genpi/`）

```
facts.md / risk.md / invariants.md   三卡（init 生成草稿，人工永远赢）
threads/<id>/current.md              需求线当前有效结论（引擎重写，旧版归档 history/）
threads/<id>/memory.pending.md       模型写的记忆更新（引擎晋升为 current.md）
tasks.jsonl / guard-log.jsonl        任务台账 / 钩子留痕（stats 数据源）
audits/                              业务闭环审计结论
```

## v0.3 → v0.4 破坏性变更

删除：路由与 0-6 前缀、路径状态机（feature/bugfix/research/prd/prototype 的 CLARIFY/GATE/VERIFY 仪式）、
门禁审批、run 队列、`genpi node`、`genpi acp --node`、`--resume`、`--demo-run`、yaml 结果块协议。
替代：pi 原生对话（会话续跑 /resume）；需求线 `/genpi-thread`；纪律迁移至 guard 钩子（§2.8）。
设计依据与三轮自审记录：[docs/redesign-v0.4-plan.md](docs/redesign-v0.4-plan.md)。

## 开发

```bash
npm test          # vitest：单元 + 结构回归（flow-shape）+ ACP 透传 + SDK 金丝雀
npm run build     # tsup → dist/（bin/genpi.mjs 入口）
genpi --selftest  # 数据根/配置/资源/SDK/核心扩展装载
```

License MIT。
