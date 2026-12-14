# 书蛊 · 前端设计系统 v2（DS v2）说明书

> 面向对象：接手前端/后端联调的开发者。
> 目标：在**不改变纸感简约基调**的前提下，统一三端页面（阅读器 / 书架 / 笔记本）的质感与布局，补齐动效与交互反馈，并让后续新增页面只需 3 步即可接入同一套视觉语言。
> 文档版本：v2.0（2026-11-29）

---

## 1. 一句话架构

```
页面样式（styles.css / library.css / notebooks.css / sheets.css）  ← 保留原有布局骨架，不动
        ↓ 被覆盖
design-system.css   ← 统一令牌 + 共享组件 + 动效（覆盖层，最后加载）
ui.js              ← 共享交互行为（零依赖，渐进增强）
        ↓ 业务脚本调用
reader.js / library.js / notebooks.js   ← 只管业务，可选调用 window.ShuguUI
```

设计原则：**覆盖而不重写**。页面原有 CSS 一行不删，DS v2 通过「后加载 + 更高优先级选择器」统一外观。任何时刻删掉 DS v2 的两行引入，页面即回落到改造前状态（见 §9 回滚）。

---

## 2. 文件与引入顺序（关键）

| 文件 | 体积 | 作用 |
|---|---|---|
| `web/design-system.css` | 约 26 KB / 1065 行 | 设计令牌、共享组件、动效、像素对齐 |
| `web/ui.js` | 约 11.6 KB | 滚动状态、悬浮提示、toast、快捷键面板、入场浮现、复制 |

**引入顺序硬约束**：`design-system.css` 必须排在**该页所有 CSS 的最后**（它是覆盖层，提前加载会被页面样式反压）。`ui.js` 用 `defer`，放在页面业务脚本之前。

`web/index.html`（阅读器）

```html
<link rel="stylesheet" href="/web/styles.css" />
<link rel="stylesheet" href="/web/sheets.css" />
<link rel="stylesheet" href="/web/design-system.css" />   <!-- 必须最后 -->

<script src="/web/vendor/notebook-editor.js"></script>
<script src="/web/ui.js" defer></script>
<script type="module" src="/web/reader.js"></script>
```

`web/library.html`（书架）

```html
<link rel="stylesheet" href="/web/library.css" />
<link rel="stylesheet" href="/web/design-system.css" />

<script src="/web/ui.js" defer></script>
<script type="module" src="/web/library.js"></script>
```

`web/notebooks.html`（笔记本）

```html
<link rel="stylesheet" href="/web/styles.css" />
<link rel="stylesheet" href="/web/notebooks.css" />
<link rel="stylesheet" href="/web/design-system.css" />

<script src="/web/vendor/notebook-editor.js"></script>
<script src="/web/ui.js" defer></script>
<script src="/web/notebooks.js"></script>
```

> daemon 每次请求实时读盘，**改 CSS/JS 无需重启 daemon**，浏览器强刷即可（`Ctrl+F5`）。

---

## 3. 设计令牌（`design-system.css` §1）

所有颜色 / 尺寸 / 阴影 / 动效只允许引用令牌，**禁止再写死色值**。常用清单：

### 3.1 色板

| 令牌 | 值 | 用途 |
|---|---|---|
| `--paper` | `#fffdf8` | 纸面主色（页面主背景） |
| `--paper-2` | `#fffcf3` | 卡片 / 浮层底色 |
| `--paper-3` | `#fbf8ef` | 工具条 / 底色块 |
| `--bg` / `--bg-2` | `#efece4` / `#e6e1d4` | 页面底色（双层） |
| `--ink` / `--ink-soft` / `--ink-faint` / `--ink-ghost` | 四级文字灰 | 主/次/弱/占位 |
| `--line` / `--line-soft` / `--line-strong` | 三级描边 | 常规 / 弱分隔 / hover |
| `--accent` / `--accent-strong` / `--accent-soft` / `--accent-line` | 松绿系 | **主操作**（三页面统一 chip.primary） |
| `--warm` / `--warm-soft` / `--warm-line` / `--warm-ink` | 琥珀系 | 次操作 / 提示 |
| `--danger` / `--danger-soft` / `--danger-line` | 砖红系 | 危险 / 拒收 |
| `--dot-l1/l2/l3`、`--dot-deepblue/red/green/purple` | 打点色板 | 与 `daemon/src/dotstyle.ts` 视觉语法对齐 |

### 3.2 尺寸 / 圆角 / 间距

| 令牌 | 值 | 说明 |
|---|---|---|
| `--h-top` | 48px | **三页面顶栏统一高度** |
| `--h-ctl` | 28px | 常规控件高度（button / chip / select / icon） |
| `--h-mini` | 26px | 小号控件（DS v2 §13 已把顶栏内的 `.mini` 拉齐到 28px） |
| `--r-xs … --r-xl`、`--r-pill` | 4 / 6 / 8 / 10 / 14 / 999 | 圆角梯度 |
| `--s-1 … --s-8` | 4 / 6 / 8 / 10 / 12 / 16 / 20 / 28 | 间距梯度 |
| `--f-2xs … --f-4xl` | 10.5 → 19px | 字号梯度 |
| `--serif` / `--sans` | `"Long Cang"` → 系统兜底 | 正文与界面统一「有字库龙藏体」（书法体）；首项 `Long Cang`，缺字回落 Noto Serif SC / system-ui。资产与 `@font-face` 见 `design-system.css` §0 与 `web/fonts/` |
| `--mono` | JetBrains Mono / Cascadia Code / Consolas | 代码、数字、LaTeX 等宽场景，**不随书法体替换** |

### 3.3 阴影 / 层级 / 动效

| 令牌 | 值 | 用途 |
|---|---|---|
| `--sh-1` / `--sh-2` / `--sh-3` | 逐级加深 | 悬浮签 / 卡片 / 浮层抽屉 |
| `--sh-paper` | 三层叠加 | 纸页专用（保留原有纸感层次） |
| `--ring` / `--ring-warm` | 2px 焦点环 | 无障碍焦点（`§2` 统一 `:focus-visible`） |
| `--d-1 … --d-4` | 120 / 180 / 260 / 420ms | 微反馈 / 过渡 / 结构变化 / 入场 |
| `--e-out` / `--e-spring` | 两条贝塞尔 | 标准缓出 / 弹性（**注意：没有 `--ease` 这个令牌**） |
| `--z-top` / `--z-pop` / `--z-modal` / `--z-tip` | 20 / 40 / 60 / 80 | 层级 |

---

## 4. 共享组件契约（按章节）

| 章节 | 覆盖对象 | 后端/前端只需知道 |
|---|---|---|
| §2 基础层 | 选中色、`:focus-visible` 焦点环、滚动条、`prefers-reduced-motion` 降级 | 全局生效，无需改页面 |
| §3 共享外壳 | `.topbar` 与 `.nb-topbar` 归一：同高 48px、同内边距、同品牌字号、同状态点 `.conn` | 两个顶栏不再各写一套 |
| §4 控件族 | 顶栏内 `button` / `.chip` / `select` / `.toggle` / `.density-chip` / `.conn` | **作用域限定在 `.topbar` / `.nb-topbar`**，不污染页面内小按钮 |
| §5 阅读舞台 | `.stage`、`.page-wrap`、翻页动效 `.page-wrap.page-turn`、`.drop-mask` 拖拽提示、`.boot` 载入骨架 | 纸张阴影统一为 `--sh-paper` |
| §6 批注栏 | `.rail`、`.rail-tools`、`.rail-pending`、`.rail .card`、卡内按钮 | 全部收窄到 `.rail` 之下，**不与书架 `.card` 冲突** |
| §7 浮层 | `.popover` | 阴影/圆角/出现动效统一 |
| §8 书架浮层 | `.shelf`、`.book-card`、`.book-cover` | 仅阅读器内唤起的书架抽屉 |
| §9 通用组件 | `.ds-empty`、`.ds-skeleton`、`.ds-kbd`、`.ds-tip`、`.ds-toast`、`.ds-toast-host`、`.ds-sheet-mask`、`.ds-sheet`、`.ds-reveal` | 新组件统一 `ds-` 前缀，供任意页面复用 |
| §10 响应式 | 窄屏收紧顶栏 | 避免控件换行顶破 |
| §11 关键帧 | `ds-rise` / `ds-fade` / `ds-pulse` / `ds-shimmer` 等 | 命名统一 `ds-` 前缀 |
| §12 活页纸润色 | `.sheet.is-collapsed` / `.is-pulled` / `.sheet-tool` | **只改颜色、阴影、过渡，绝不碰几何**（见 §8 禁忌） |
| §13 像素对齐 | `.mini`、`.search input`、`.nb-toolbar button` | 收敛到 `--h-ctl`，消除 0.6~2px 残差 |

---

## 5. 交互行为层 `window.ShuguUI`（`web/ui.js`）

零依赖、无框架、可重复引入（内部有 `window.__shuguUI__` 守卫）。**全部为渐进增强**：不接管既有事件，不改 DOM 结构，业务脚本可完全无视它。

| API | 说明 |
|---|---|
| `ShuguUI.toast(msg, {duration})` | 底部轻提示，默认 1800ms 自动消失 |
| `ShuguUI.copy(text)` | 复制到剪贴板，返回 `Promise<boolean>`（含 `execCommand` 兜底） |
| `ShuguUI.flashPageTurn(el)` | 给指定元素（默认取 `#page-wrap`）重放一次纸页入场动效 |
| `ShuguUI.openShortcuts(list?)` / `closeShortcuts()` | 打开/关闭快捷键面板；`list` 形如 `[['上一页', ['←']], …]`，省略用内置表 |
| `ShuguUI.observeReveal(root?)` | 为新增的 `.ds-reveal` 节点挂入场观察（动态插入内容后调用） |
| `ShuguUI.version` | 版本号，当前 `2.0.0` |

自动行为（无需调用）：

1. **顶栏滚动加深**：任一滚动容器滚动后给 `.topbar` / `.nb-topbar` 写 `data-scrolled="1"`（增强层次，不影响布局）。
2. **悬浮提示**：给任意元素加 `data-tip="文案"` 即可获得自绘 tooltip（自动避让上/下边界，`pointerdown`/滚动即隐藏）。**注意**：页面原有 `title` 属性仍保留（原生 tooltip），两者不要同时用在同一元素上。
3. **快捷键面板**：带 `data-shortcut-open` 的元素点击打开；按 `?` 亦可（输入框内不触发），`Esc` 关闭。
4. **入场浮现**：`.ds-reveal` 进入视口后写 `data-revealed="1"`。

业务侧接入点（阅读器已接）：`reader.js` 在 `render` 末尾判断「页码真正变化」才调用 `flashPageTurn()`，缩放/重绘/标注刷新不会触发，避免阅读中被无意义闪动干扰。

---

## 6. 新增页面接入 SOP（3 步）

1. `<head>` 末尾加一行：`<link rel="stylesheet" href="/web/design-system.css" />`
2. `</body>` 前加一行：`<script src="/web/ui.js" defer></script>`
3. 页面骨架套用现有 class：顶栏用 `.topbar`（或 `.nb-topbar`）、主操作按钮用 `.chip.primary`、危险操作用 `.chip.danger`、空态用 `.ds-empty`、加载占位用 `.ds-skeleton`、需要入场动效的块加 `.ds-reveal`。

不需要接 DS 的页面：删掉上面两行即可，互不影响。

---

## 7. 修改规范（改之前先看这 5 条）

1. **改颜色/尺寸/阴影 → 只改令牌**（§1），不要在组件里写死值。
2. **新增组件类名必须 `ds-` 前缀**，避免与页面既有类名撞车。
3. **禁止写裸全局 `button` / `.card` / `.tag` / `select` 选择器**：本次已把控件族收窄到 `.topbar` / `.nb-topbar`，批注卡收窄到 `.rail .card`——原因是书架页有自己的一套 `.card`（`.card[data-kind]`、`.card.folder`），书架下拉菜单有 `.menu button`（左对齐整行），活页纸有 `.sheet-close`（18px 级小圆钮），裸全局选择器会直接把它们压坏。
4. **缓动只能用 `--e-out` / `--e-spring`**（曾有 `var(--ease)` 拼写错误导致过渡静默失效，已修正）。
5. **动效可关**：`prefers-reduced-motion: reduce` 下 §2 已统一降级，新写动画请沿用同一写法。

---

## 8. 已知约束 / 坑位

1. **活页纸几何不可覆盖**：`.sheet` 的 `width` / `top` / `transform` 由 `sheets.js` 的抽出与拖动逻辑驱动（CSS 变量 `--i`、`--tab-w`、`--dual-gap`、`--dual-shift`、`--drag` 均为 JS 运行时写入）。§12 只允许改 `background` / `box-shadow` / `transition`。
2. **打点渲染不走 CSS**：标注的圆/三角/星形是 `reader.js` 用 `clip-path` + 内联 `style` 按 `daemon/src/dotstyle.ts` 的档位（颜色 / 形状 / `size` 1~5）计算的，尺寸基准在 `DOT_BASE_DIAMETER`。改打点外观要改 `dotstyle.ts`，不是改 CSS。
3. **批注卡动画用 `nth-child` 错峰**（§6 的 1~8 条），超过 8 条后统一延迟，不会无限叠加。
4. **`--h-mini` 仍为 26px**：仅文本/微型控件使用；顶栏内的 `.mini` 由 §13 拉齐到 `--h-ctl`（28px）。若将来把 `.mini` 移出顶栏，注意补齐高度。
5. **笔记本引用卡失效态**（`.is-invalid`，红左边框 + 浅粉底）属业务状态，DS 只提供配色，不参与校验逻辑。
6. **静态资源无需重启 daemon**；但改 `daemon/src/**`（如 `dotstyle.ts`）需重新编译并重启。

---

## 9. 回滚方案

按页面粒度回滚，三处都是「两行引入」：

- 最省事：删掉该页 `<link ... design-system.css>` 与 `<script ... ui.js>`，页面立即回到改造前视觉与行为。
- 只回滚动效：删 `ui.js` 一行即可（CSS 里的动效依赖类名触发，无 JS 不会自行播放）。
- 只回滚某条规则：注释掉 `design-system.css` 对应章节（文件按 1~13 章节分区，段落头有 `======` 注释块）。
- `reader.js` 翻页动效回滚：删除 `render` 末尾的 `lastTurnPage` 判断块与 `flashPageTurn()` 函数即可。

---

## 10. 验收记录（2026-11-29，Edge 1699×887 / DPR 1.5）

| 页面 | 结论 | 说明 |
|---|---|---|
| 阅读器 `/` | 通过 | 顶栏 48px 单行不换行；纸页 578×795 居中、`--sh-paper` 三层阴影正常；批注栏 264px 独立成列，与纸页零重叠 |
| 书架 `/web/library.html` | 通过 | 侧栏 208px + 主区分层；卡片列间距恒定 12px；无文字裁切、无横向滚动 |
| 笔记本 `/web/notebooks.html` | 通过 | 头栏 48px 与保存/导出按钮同高；工具栏 13 个按钮单行排完（不触发 `flex-wrap`）；引用卡失效态配色正确 |

首轮核验发现并已修复的像素残差（§13）：`.mini` 26→28px、`.search input` 29.3→28px、`.nb-toolbar button` 统一 24px（消除表情字形导致的 0.6px 基线抖动）。

自动化校验：`node --check ui.js`、`node --check reader.js`（按 ESM 校验）均通过；`design-system.css` / `styles.css` / `sheets.css` 花括号平衡；DS 引用的 CSS 变量全部有定义（`--ease` 拼写错误已修正）。

---

## 11. 后续可选增强（未做，留待需要时）

1. 顶栏控件加 `data-tip`（现依赖原生 `title`，样式不受控）。
2. 书架卡片入场错峰（`.ds-reveal` 已具备，卡片列表渲染后调一次 `ShuguUI.observeReveal()` 即可）。
3. 深色纸感主题：令牌已集中，新增一组 `[data-theme="dark"]` 覆盖即可，无需改组件。
