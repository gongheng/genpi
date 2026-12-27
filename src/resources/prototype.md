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

## 浏览器自检（渲染证据，优雅降级）

> 死链/入口页由引擎机器校验（不走浏览器）；下面是渲染层自检——写完不知道渲染出来什么样 = 盲交。

1. 检测工具：`playwright-cli --version` 或 `npx -y playwright --version`；任一可用且浏览器已装即可自检；两者都不可用则在结果块 summary 里提示「跑 `npm i -g @playwright/cli@latest && playwright-cli install chromium` 启用视觉自检」，跳过本节不阻塞
2. 截图：每个页面 × 两档视口（375/1440），存 `prototype/screenshots/<页名>-<宽度>.png`——用 `playwright-cli screenshot` 或 `npx -y playwright screenshot --viewport-size=375,812 --wait-for-timeout=1500 "file://<绝对路径>" <输出>`
3. 读图自查（多模态）：布局是否破版、Tailwind CDN 是否加载成功（截图全是无样式裸 HTML = CDN 未达，改用本地内联关键样式）、对比度目测是否达标
4. console 错误：用 playwright 库写个十行脚本收集每页 console error，零错误才算过（模板：`import { chromium } from 'playwright'` + `page.on('console')` + `page.goto('file://…')`）
5. 发现问题当场修 HTML 再截，全部通过才进结果块（截图文件列入 artifacts）
