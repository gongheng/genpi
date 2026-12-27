> genpi 内置方法论 · 状态:PROTOTYPE（源:html-tailwind 原型纪律）

# 原型：静态可看的页面集，不是产品代码

产出 `prototype/index.html` 入口 + 页面集——给人看的，双击就能开。

## 铁律

> 严格遵循 design-system.md：颜色只用配色节的色值，字体只用字体节的组合，反模式一条不犯。原型阶段引入清单外的颜色 = 设计系统失效。

## 交付形态

- 单文件 HTML + Tailwind CDN（`https://cdn.tailwindcss.com`），无构建依赖、无框架脚手架、无业务逻辑
- 入口 `prototype/index.html`，页面间**相对链接互跳**——导航必须能走通，死链接等于页面不存在
- 页面集合与 design-system.md「页面结构」节一一对应：清单里的页必须有，清单外的页不加
- 交互用最简形态表达意图（下拉展开/弹层显示/hover 状态），不写 JS 逻辑，静态形态即可

## 质量检查（对应设计系统反模式与交付清单）

- 图标用 SVG（Heroicons/Lucide），不用 emoji
- 可点击元素有 cursor:pointer；交互状态（hover/focus/disabled）有样式
- 文字与背景对比度 ≥ 4.5:1；文字、chip、badge 窄屏可换行不裁切
- 375px（手机）与 1440px（桌面）两档宽度布局不破
- 尊重 prefers-reduced-motion；动效克制（设计系统「风格与模式」节说了算）

## 纪律

- 不顺手做产品实现：不接真接口、不写状态管理、不做响应式框架选型——那是后续 feature 路径的事
- 每页顶部放极简导航（链接到其他页），让评审人能在页面间走完核心流程
- 产出后自报 artifacts：全部页面文件（相对运行目录路径），漏报 = 产物校验失败

## 浏览器自检（playwright-cli，渲染证据，优雅降级）

> 死链/入口页由引擎机器校验（不走浏览器）；下面是渲染层自检——写完不知道渲染出来什么样 = 盲交。

1. **检测**：`playwright-cli --version`。不可用则在结果块 summary 提示「跑 `npm i -g @playwright/cli@latest` 启用视觉自检」，跳过本节不阻塞（不代装软件）
2. **会话配置（file: 协议门槛，实测必踩）**：`file:` 协议默认被 playwright-cli 屏蔽——先在**截图目录**（引擎指令已给出绝对路径，形如 `<项目根>/.temp/genpi/<runId>/`——已自动加入 .gitignore，可随时 rm -rf 整体删除）写 `.pw-config.json`：`{"allowUnrestrictedFileAccess": true, "outputDir": "<截图目录>"}`；`open` 时带 `--config=<该文件>`。**注意：`--config` 只在 open（建会话）时生效——会话是 daemon，后续命令一律不带**
3. **每页两档截图**（命令序列实测可用）：
   ```bash
   playwright-cli --config=<运行目录>/.pw-config.json open "file://<页面绝对路径>"
   playwright-cli resize 375 812
   playwright-cli screenshot --filename=<截图目录>/<页名>-375.png
   playwright-cli resize 1440 900
   playwright-cli screenshot --filename=<截图目录>/<页名>-1440.png
   playwright-cli console error   # 期望 "Errors: 0"——Tailwind CDN 未达/JS 报错会在这里现形
   playwright-cli close           # 每页关闭会话，下页重新 open（页面切换 = 新 open）
   ```
4. **省回合（真机实测教训）**：把每页的自检命令（open→resize→screenshot×2→console→close）写成**一段 bash 脚本一次执行**、输出汇总——逐条交互每条命令都是一个模型回合，两个页面就能烧掉数分钟
5. **读图自查（多模态）**：read 截图文件——布局破版？Tailwind CDN 未加载（截图全是无样式裸 HTML → 改内联关键样式）？对比度目测达标？
6. **发现问题当场修 HTML 再截**，全部通过才进结果块；截图文件列入 artifacts（相对运行目录路径）
