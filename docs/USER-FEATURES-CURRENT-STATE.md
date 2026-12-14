---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_5866b0b6ec7d11f1afe3525400ffa3eb
    ReservedCode1: l4POikOPs/vGxcfo4In37EFgrrVmDz391QPjF+vmoZkQ03z2QoE2jCKglCPUQ68qEH2KbqdfB6OCzO2YV86Aewno3fkq9ClFXPH41yyUBp5p6dd945wZx4tdX+ZjTMbt1we5mrl1dndc2CycmNjNo2iB+lGSsnoGvp3dNy2CWUegXccerV8AsOmuoS0=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_5866b0b6ec7d11f1afe3525400ffa3eb
    ReservedCode2: l4POikOPs/vGxcfo4In37EFgrrVmDz391QPjF+vmoZkQ03z2QoE2jCKglCPUQ68qEH2KbqdfB6OCzO2YV86Aewno3fkq9ClFXPH41yyUBp5p6dd945wZx4tdX+ZjTMbt1we5mrl1dndc2CycmNjNo2iB+lGSsnoGvp3dNy2CWUegXccerV8AsOmuoS0=
---

# 书蛊（shugu-mcp）用户侧功能开发现状摸底报告

> 摸底范围：`<项目根>`
> 摸底方式：只读源码与静态资源，未修改任何文件、未启动 daemon 写库。
> 锚点格式：`文件:行号`，行号以本次读取时的文件为准（reader.js 1317 行、sheets.js 23444B、index.ts 1041 行、types.ts 426 行）。
> 结论口径：「已有」= 代码中可验证存在；「缺失」= 全库检索无对应实现。

## 0. 结论速览

| 能力 | daemon 接口 | 前端用户入口 | 判定 |
|---|---|---|---|
| 创建标注（打点/高亮等 9 类） | 有（单条 + 批量） | 无 | 仅 agent 可用 |
| 修改标注 / 删除标注 | 有 | 无 | 仅 agent 可用 |
| 一键改色改形改大小（restyle） | 有 | 无 | 仅 agent 可用 |
| 标注 → 标签组合实体 | **完全无** | 无 | 零基础，需新建 |
| 用户在正文选中文字 | 无字符级文本层，靠 textmap + canvas | 无选区逻辑 | 需从零建 |
| 活页纸创建 / 编辑 | 有（POST/PATCH） | 有（#sheet-new + 纸面编辑） | 用户部分可用 |
| 活页纸删除 / 排序 | 有 | **无**（前端未调用） | 仅 agent 可用 |
| 单页多张活页纸 | 有，但有硬上限 5 张 | 纸舌纵向堆叠 | 受上限约束，无"续纸"语义 |
| Markdown 快捷语法按钮（如插表） | — | 工具栏 13 项，无表格 | 缺失 |

---

## ① 阅读器正文渲染、选区与用户标注入口

### 1.1 DOM 分层结构（`web/index.html:64-66`）

```
#page-wrap
 ├─ #pdf-canvas      PDF 位图（pdfjs 逐页绘制）
 ├─ #charbox-canvas  字符级框可视化层（按 textmap 字符 bbox 画框）
 ├─ #layer           标注层（承载 .dot 等标注元素）
 ├─ #overlay         交互遮罩/命中层
 └─ #popover (hidden) 只读批注弹层
```

- 正文**不是 DOM 文本**，而是 canvas 像素；`web/reader.js:216` 加载 `/books/:id/book.pdf` 后由 pdfjs 渲染到 `#pdf-canvas`，`renderPage`（`web/reader.js:422` 区域）逐页重绘。
- **不存在字符级 `<span>`，也不存在 textmap 与 DOM 的字符偏移双向映射**。字符几何信息来自 textmap 接口（`web/reader.js:207` 请求 `/books/:id/textmap`，数据结构见 `daemon/src/types.ts:5-43` 的 `CharBox/TextLine/TextPage/TextMap`），仅用于坐标换算与可视化。
- `drawCharBoxes`（`web/reader.js:778-794`）按每个字符 bbox 描框，但**受开关门禁**：默认 `state.showCharBoxes=false`（`web/reader.js:109`），仅当用户勾选 `#charbox-toggle` 才绘制（`web/reader.js:1134-1136`）。该开关是**调试可视化**，不可点击、不可选择、不产生选区。
- 另有 `window.__shuguCharBoxPixels`（`web/reader.js:1309`）为像素级自检埋点，同样只读。

### 1.2 鼠标选择 / 选区处理：**完全缺失**

对 `web/reader.js` 全文件检索 `getSelection` / `selectionchange` / `mousedown` / `mousemove` / `pointerdown` —— **零命中**。当前只有三类鼠标交互：

1. **标注点点击**：`bindAnnClick`（`web/reader.js:706` 区域）命中 `.dot` 后弹出 `#popover`，只读展示批注内容，不提供编辑/删除按钮。
2. **活页纸拖拽**：`bindDrag`（`web/sheets.js:309`）改 `--drag` transform，纯视觉位移。
3. **纸舌点击抽出**：`pullSheet`（`web/sheets.js:174`）/`restoreActive`（`web/sheets.js:183`）/`stepSheet`（`web/sheets.js:192`）。

**推论（对改造的直接含义）**：因正文无文本层，"鼠标拖选文字"在现有架构下不可能直接产出字符串与偏移。可行的选中实现路径只有两条：
- (a) 在 overlay 上做"矩形框选/划选轨迹"→ 命中 textmap 字符 bbox 求并集 → 得到 `quote + page + 起止字符偏移`；
- (b) 复用已存在的检索反查接口把选中文本映射为锚点：`GET /books/:id/search`（`daemon/src/index.ts:304`）、`GET /books/:id/search_canonical`（`daemon/src/index.ts:310`）、`GET /books/:id/pages/:page`（`daemon/src/index.ts:289`）。
> 注意：agent 侧历史经验已证明「只给 quote 不给 page/occurrence 会按全书首次出现定位」，故用户侧选中必须**直接产出精确 page + 字符偏移**，不能走文本反查兜底，否则会落错页。

### 1.3 现有用户侧写入口盘点（仅 2 个）

| 入口 | 元素 | 行为 | 代码 |
|---|---|---|---|
| 新建活页纸 | `#sheet-new`（本页新建一张活页纸） | `POST /books/:id/sheets` | `web/sheets.js:470`、`:484` |
| 全部采纳 / 全部驳回批注 | `rail-accept` / `rail-reject` | `POST /books/:id/annotations/review` | `web/reader.js:834` |

其余页面元素（`#charbox-toggle`、`#density-chip`、`#zoom-*`、`shelf-*`）均为只读或视图控制。**用户侧无任何标注创建、修改、删除入口**，与目标中"标注能力向用户开放"的差距确认成立。

---

## ② 标注数据模型、写入流程与全部 HTTP 路由

### 2.1 三类对象：dot 打点 / highlight 高亮 / 标签

**关键事实：代码中只有「标注类型（type）」枚举，没有任何 `label` / `tag` / `group` / `组合` 实体**（对 `daemon/src/annotations.ts` 检索 `label|group|tag` 无有效命中；`Annotation` 字段列表亦无对应字段）。

标注类型枚举（`daemon/src/annotations.ts:36-46`），共 9 类：

```
dot / highlight / underline / wavy / strike / margin-note / symbol / bracket / supplement
```

- `dot` = 打点，独享视觉语法（颜色/形状/大小）；
- `highlight` = 高亮，仅 level 决定深浅；
- 并列约束：`VALID_MODES`（`daemon/src/annotations.ts:47`）= `self-study | lecture | exam | supplement`；`VALID_STATUS`（`:48`）= `pending | accepted | rejected`；`VALID_SYMBOLS`（`:49`）= `? ! △ ★`；
- 旁批字数阈值：`NOTE_SOFT_LIMIT=80`（`:51`）、`NOTE_HARD_LIMIT=500`（`:52`）。

### 2.2 数据模型（`daemon/src/types.ts`）

`Annotation`（`types.ts:166-185`）字段全集：

```
id, book_id, status, type, level?, style?:DotStyle, style_warning?,
symbol?, anchor:ResolvedAnchor, note|null, mode, source|null,
author:{kind:'agent'|'human', name?}, created_at, updated_at
```

- **`author.kind` 已预留 `'human'`**（`types.ts:149-165` 的 `AnnotationInput.author` 同）——即数据层早已支持"用户标注"，只是前端从未传该值。这是改造的一个低成本切入点。
- `anchor: ResolvedAnchor`（`types.ts:129`）承载页号与字符偏移，`AnchorSegment`（`types.ts:115`）为多段锚定。
- `DotStyle`（`types.ts:95-114`）：`color / shape / size / graded / charSizes`。
- 存储文件：`AnnotationsFile`（`types.ts:186-192`）= `{version, book_id, updated_at, annotations: Annotation[]}`，**单一 JSON 数组，无标签索引、无反向索引结构**。密度闸门相关类型 `PageDensity / DensityReport`（`types.ts:203-231`），批量改样式相关 `RestyleFilter / RestyleInput / RestyleResult`（`types.ts:232-260`）。

### 2.3 打点视觉语法（`daemon/src/dotstyle.ts`）

| 常量/函数 | 行号 | 取值 / 作用 |
|---|---|---|
| `DOT_PALETTE` | `:19` | 6 色：deepblue / red / green / purple / amber / gray，各带 hex、rgb、label |
| `DOT_BASE_DIAMETER` | `:29` | size 1→4px、2→5、3→6、4→8、5→10 |
| `DOT_SIZE_RANGE` | `:32` | 逐字渐变区间 `[0.68, 1.35]` × base |
| `DOT_MAX_STEP_RATIO` | `:35` | 相邻字符最大步进 0.12 |
| `DOT_LIGHTEN_MAX` | `:38` | 最大淡化 0.28 |
| `LEVEL_STYLE_FALLBACK` | `:41` | 旧数据按 level 回退样式 |
| `normalizeDotStyle` | `:105` | 入参校验与归一 |
| `computeCharStyle` | `:241` | 输出逐字符 `CharStyleResult`（`:226`） |

> 这套语法是**受限枚举**（6 色 × 3 形 × 5 档），天然适合被"标签"体系复用作视觉模板，但当前仅供 `type=dot` 渲染。

### 2.4 写入 / 更新 / 删除流程

- 存储层：`AnnotationStore`（`daemon/src/annotations.ts:279` 区域），`update`（`:561` 区域）、`restyle`（`:631` 区域）——写操作经内部串行化，先回写 `annotations.json` 再 `broadcast` WebSocket 事件。
- 锚定层：`daemon/src/anchoring.ts`（11842B）负责 quote → 字符偏移解析，支持 `page`、`occurrence` 消歧。
- 闸门：创建时校验密度（`PAGE_MAX_MARKS=10`、`PAGE_MAX_L3=3`，历史已核实常量口径），批量接口支持 `dry_run` 与 `skip_density_gate`。

### 2.5 全部 HTTP 路由签名（`daemon/src/index.ts`）

**标注相关（9 条）**

```
GET    /books/:id/annotations                     :316
GET    /books/:id/annotations/stats               :326
GET    /books/:id/annotations/density?page=N      :329
POST   /books/:id/annotations/review              :334   { ids, status, dry_run }
POST   /books/:id/annotations                     :351   AnnotationInput
POST   /books/:id/annotations/batch               :363   { annotations[], dry_run, skip_density_gate }
POST   /annotations/restyle                       :810   { filter, style } → 批量改色/形/大小
PATCH  /annotations/:id                           :818   { level?, style?, note?, status?, ... }
DELETE /annotations/:id                           :825
```

**活页纸相关（7 条）**

```
GET    /books/:id/sheets?page=N                   :426
GET    /books/:id/sheets/stats                    :430
POST   /books/:id/sheets                          :432   CreateSheetInput
GET    /sheets/:id                                :440
PATCH  /sheets/:id                                :443   UpdateSheetInput（整纸替换式）
POST   /sheets/:id/order                          :451   { order }
DELETE /sheets/:id                                :458
POST   /books/:id/assets                          :465   { filename, base64 }
```

**前端实际调用情况**：`web/reader.js` 仅调用 `:316`（`reader.js:208`）、`:329`（`reader.js:891`）、`:334`（`reader.js:834`）；`web/sheets.js` 仅调用 `GET :426`（`:108`）、`PATCH :443`（`:447`）、`POST :432`（`:484`）。**`restyle / PATCH annotations / DELETE annotations / DELETE sheets / order / assets` 六个写接口前端零调用。**

---

## ③ 标签组合机制：现状为零，需从零设计

### 3.1 检索结论

- 数据库无实体：`types.ts` 全文无 `Tag` / `Label` / `Group` / `Collection` 类型定义。
- 接口无端点：`index.ts` 无任何 `tag` / `label` 相关路由。
- 前端无展示：`web/reader.js`、`web/sheets.js`、`web/notebooks.js` 均无标签列表/标签筛选组件。
- 唯一沾边的"组合"能力是 `restyle`（`daemon/src/index.ts:810`）：按 `RestyleFilter`（模式/页/类型/level）批量改样式，可一次改多个标注的**外观**，但**不产生新实体、不可命名、不可反向查询成员**。

### 3.2 "多个标注组合为标签"的最小落点建议（供后续实现参考）

| 需求要素 | 现状 | 落点 |
|---|---|---|
| 多个标注 → 一个命名实体 | 无 | 新增 `labels.json` 或 `Annotation.label_id`，建议独立文件避免动 `annotations.json` 结构 |
| 字段 | 无 | `{id, name, color, shape, size, book_id, member_ids[], created_by:'human', created_at}` |
| 接口 | 无 | `POST/PATCH/DELETE /books/:id/labels`、`POST /labels/:id/members` |
| 前端展示 | 无 | 复用 `#rail`（批注栏）加标签分组视图；标注 popover 增加"加入标签" |
| 视觉模板来源 | `dotstyle.ts:19/:29` 受限枚举 | 标签的颜色/形状/大小直接复用 6×3×5 |

> 结论：**无任何可复用既有实现，须新建数据模型 + 接口 + 前端三件套**；唯一可白拿的是 `author.kind='human'` 与 dotstyle 枚举。

---

## ④ 活页纸体系：结构、页舌渲染、续纸路径与上限

### 4.1 数据结构

`LooseSheet`（`daemon/src/types.ts:378-397`）：

```
id, book_id, page(1-based 夹在哪页), template|null(tree/qa/compare/自定义),
title|null, blocks:SheetBlock[], order(越大越靠上), source|null, created_at, updated_at
```

- `SheetBlock`（`types.ts:348-377`）、`SheetBlockType`（`types.ts:328`）、`SheetSource`（`types.ts:342`）。
- 建纸入参 `CreateSheetInput`（`types.ts:406-415`）：`page`（必填）+ `template` + `title` + `blocks` + `source` + `order`。
- 改纸入参 `UpdateSheetInput`（`types.ts:417-426`）：**全部可选，含 `page`** —— 意味着"搬迁纸到别的页"已具备接口能力（历史上正是用 PATCH 迁移过 3 张纸）。**`page` 可改，是"一页舌续纸/跨页搬纸"的现成通道。**

### 4.2 上限常量（`daemon/src/sheets/limits.ts`）

| 常量 | 行号 | 值 | 可覆盖 |
|---|---|---|---|
| `PAGE_MAX_SHEETS` | `:15` | **5** | `SHUGU_PAGE_MAX_SHEETS` |
| `SHEET_MAX_BLOCKS` | `:17` | 30 | `SHUGU_SHEET_MAX_BLOCKS` |
| `BLOCK_MAX_CHARS` | `:19` | 1200 | 否 |
| `SHEET_TITLE_MAX` | `:21` | 40 | 否 |
| `ASSET_MAX_MB` | `:23` | 20 | `SHUGU_ASSET_MAX_MB` |
| `VALID_BLOCK_TYPES` | `:43` | 块类型白名单 | 否 |
| `BUILTIN_TEMPLATES` | `:58` | `tree / qa / compare` | 否 |

> **单页超过 5 张纸会被 limits 拦截**——目标中"任意页任意数量活页纸"必须改 `PAGE_MAX_SHEETS`（或调 env），不是纯前端问题。

### 4.3 存储与并发（`daemon/src/sheets/store.ts`）

`SheetStore`（`:79`）：`list`:123、`getById`:138、`create`:176、`update`:215、`remove`:270、`reorder`:294、`uploadAsset`:320。
写操作经 Mutex 串行化，**无版本号/乐观锁**，`PATCH /sheets/:id` 为整纸替换（`index.ts:443` 注释「整纸替换式更新（D13）」）——多人/多端同时编辑会互相覆盖，用户侧开放编辑时需注意该风险。

### 4.4 前端渲染（`web/sheets.js` + `web/sheets.css`）

| 能力 | 位置 |
|---|---|
| 层初始化 | `initSheetLayer`:48 |
| 按页加载 | `loadSheets`:83 → `GET /books/:id/sheets?page=N`（`:108`） |
| 渲染纸层 | `renderSheets`:209（按 `order` 降序排列，`:110`） |
| 单纸构建 | `buildSheetEl`:251 |
| 块渲染 | `renderBlocks`:340 / `renderBlock`:346 |
| 拖拽 | `bindDrag`:309 |
| 抽出 / 收回 / 翻页 | `pullSheet`:174 / `restoreActive`:183 / `stepSheet`:192 |
| 自动保存 | `flushActive`:425 → `patchSheet`:446（`PATCH /sheets/:id`） |
| 新建 | `createSheetOnPage`:470 |
| 重命名 / 编辑 | `beginRename`:505 / `mountSheetEditor`:551 |
| WebSocket 增量 | `handleSheetEvent`:132 |

**页舌（tab）渲染**（`web/sheets.css:29-40`）：

```css
.sheet.is-collapsed {
  right: 2px;
  top: calc(26px + var(--i, 0) * 58px);   /* 按序号纵向堆叠，间距 58px */
  width: 26px; height: 54px;
  writing-mode: vertical-rl;               /* 竖排纸名 */
  border-radius: 3px 0 0 3px;
}
```

- 纸舌**已支持一页多张纵向堆叠**（`--i` 递增），逻辑上"无限续纸"的视觉容器已具备，但被 `PAGE_MAX_SHEETS=5` 卡死；且纸舌多了会向下溢出页面可视区（无折叠/滚动策略）。
- 抽出态（`web/sheets.css:72-105`）：`width: min(420px, calc(100% - 34px))`，`is-dragging`:94、`is-pulled .sheet-body`:242 行高 28px。
- 纸内块样式齐全（`sheets.css:134-193`）：`sh-h/sh-p/sh-list/sh-task/sh-table/sh-quote/sh-code/sh-media/sh-latex/sh-embed` —— **纸面渲染器自成体系，与 TipTap 无关**。

### 4.5 用户侧 vs agent 侧

| 动作 | 用户入口 | agent 入口 |
|---|---|---|
| 新建纸 | `#sheet-new`（`index.html` 工具栏）→ `POST /books/:id/sheets` | MCP `create_loose_sheet` |
| 编辑内容 | 纸面内联编辑 → `PATCH /sheets/:id` | MCP `update_loose_sheet` |
| 重命名 | `beginRename`（`:505`） | 同上 |
| 调整顺序 | **无**（`POST /sheets/:id/order` 未调用） | 无独立工具（`order` 字段随 update） |
| 删除纸 | **无**（`DELETE /sheets/:id` 未调用） | MCP `delete_loose_sheet` |
| 上传图片/音频 | **无**（`POST /books/:id/assets` 未调用） | MCP `upload_asset` |

> 用户目前只能"建新纸 + 改内容 + 改名"，**不能删纸、不能排序、不能续纸、不能插图**。

---

## ⑤ Markdown 与笔记编辑器（TipTap）

### 5.1 版本与扩展

- TipTap **3.35.0**（`package.json`）：`@tiptap/core`、`starter-kit`、`extension-placeholder`、`extension-task-list`、`extension-task-item` 均为 3.35.0。
- **依赖清单中未见 `@tiptap/extension-table`**（也未在 `package.json` 出现 table 相关包）。历史记录中曾提及 `Table` 扩展，本次静态核查未能在依赖中确认，**若需"插入指定长宽表格"必须新增该扩展并重新打包**（待人工复核，见 §6 第 14 条）。
- 打包产物：`web/vendor/notebook-editor.js`（996KB，esbuild `--bundle --format=iife`，命令见 `package.json` 的 web 构建脚本），**仅被 `web/notebooks.html` 引用**；`web-src/notebook/index.js` 为源码入口，含 `editor.js`（StarterKit + TaskList + 自定义 RefNode）。

### 5.2 支持的节点类型（由 StarterKit + TaskList 推导）

段落、标题 h1-h6、无序/有序列表、任务列表（可勾选）、引用块、代码块、粗体、斜体、删除线、链接、分隔线、硬换行；扩展 `RefNode` 提供笔记本内引用（引用抽屉见 `web/notebooks.js` `toggleRefPanel`）。**不含：表格、图片、内联代码、字号/字色、数学公式、脚注、Markdown 源码模式。**

### 5.3 工具栏现状（`web/notebooks.js:273-286`）

```js
CMDS = {
  h1,h2,h3,p, bullet, ordered, task, quote, code, bold, italic, strike,
  ref  // 打开引用抽屉
}
```

绑定逻辑 `bindToolbar`（`web/notebooks.js:288`），`ref` 走特殊分支（`:296`），其余走 `editor.chain().focus()[cmd]().run()`。共 **13 个按钮**。

### 5.4 可扩展点（对"Markdown 快捷语法按钮"目标的含义）

1. **加按钮成本极低**：在 `CMDS`（`notebooks.js:273`）追加一项 + `notebooks.html` 工具栏加一个 `button[data-cmd]` 即可（`bindToolbar` 用事件委托，无需改绑定逻辑）。
2. **插表需先补扩展**：安装 `@tiptap/extension-table`（+ table-row/cell/header），重新执行 esbuild 打包生成 `web/vendor/notebook-editor.js`，再在 `CMDS` 加 `insertTable({rows, cols})` 的带参数封装（现有 `CMDS` 签名是 `(chain) => chain.xxx()`，带参命令需包一层或改传参方式，见 `:296` 的 `ref` 特例分支）。
3. **活页纸编辑器不是 TipTap**：`mountSheetEditor`（`web/sheets.js:551`）是自研块编辑器，块类型由 `daemon/src/sheets/markdown.ts` + `VALID_BLOCK_TYPES`（`sheets/limits.ts:43`）约束。**若要求活页纸内也能插表，需改的是 `sheets/markdown.ts` 块协议 + `renderBlock`（`sheets.js:346`），与 TipTap 无关**——这是两套并行体系，改造时不可混为一谈。

---

## ⑥ 缺口清单：daemon 已有接口 / 前端无入口

按"是否有现成接口"分两类。

### 6.1 有接口、无用户入口（直接可接）

| # | 能力 | 接口签名 | 证据 | 用户侧缺什么 |
|---|---|---|---|---|
| 1 | 创建单条标注（含 dot 视觉语法） | `POST /books/:id/annotations`（`index.ts:351`） | 前端零调用 | 选中 + 弹层 + 样式选择器 |
| 2 | 批量创建标注 | `POST /books/:id/annotations/batch`（`:363`） | 零调用 | 多选机制 + 批量提交 |
| 3 | 修改单条标注（level/style/note/status） | `PATCH /annotations/:id`（`:818`） | 零调用 | popover 就地编辑（现为只读，`reader.js:706`） |
| 4 | 删除标注 | `DELETE /annotations/:id`（`:825`） | 零调用 | 删除按钮 + 撤回 |
| 5 | 一键改色/改形/改大小 | `POST /annotations/restyle`（`:810`） | 零调用 | 工具栏"改色"入口（目标中的"一键改色"正依赖此接口） |
| 6 | 单条采纳/驳回 | `POST /books/:id/annotations/review`（`:334`） | 仅有"全部采纳/全部驳回"（`reader.js:834`） | 批注栏逐条按钮 |
| 7 | 标注统计 | `GET /books/:id/annotations/stats`（`:326`） | 零调用 | 统计面板 |
| 8 | 删除活页纸 | `DELETE /sheets/:id`（`:458`） | 前端零调用 | 纸面删除按钮 |
| 9 | 活页纸排序 | `POST /sheets/:id/order`（`:451`） | 前端零调用 | 拖拽落库（现 `bindDrag` 只改视觉） |
| 10 | 活页纸搬迁到别页 | `PATCH /sheets/:id` 带 `page`（`:443` + `types.ts:417`） | 前端未暴露 page 编辑 | 搬页 UI |
| 11 | 上传图片/音频到纸内 | `POST /books/:id/assets`（`:465`） | 零调用 | 上传入口（纸面已能渲染 `sh-media`，`sheets.css:187`） |
| 12 | 活页纸统计 | `GET /books/:id/sheets/stats`（`:430`） | 零调用 | 汇总裁剪面板 |

### 6.2 无接口也无前端（须新建）

| # | 能力 | 现状 | 需新增 |
|---|---|---|---|
| 13 | 标注 → 标签组合实体 | 全库无 `label/tag/group` 概念（§3） | 数据模型 + 增删改查接口 + 前端标签视图 |
| 14 | 正文文本选区 | 无 DOM 文本层、无 `getSelection`（§1.2） | overlay 矩形/划选命中 textmap + 字符偏移换算 |
| 15 | Markdown 插表按钮 | 工具栏 13 项无表格；`@tiptap/extension-table` 未在依赖中（§5.1，待复核） | 装扩展 + 重打包 + 带参命令封装 |
| 16 | 单页任意张活页纸 | `PAGE_MAX_SHEETS=5`（`limits.ts:15`） | 放开常量/改 env + 纸舌溢出策略（折叠或滚动） |
| 17 | 一页舌无限续纸 | 现有"新建"每次都是独立纸、需重填模板/名称 | 在 `buildSheetEl`（`sheets.js:251`）加"续一张"入口 + 复用上一张的 `template`/`source` |
| 18 | 用户标注身份区分 | `author.kind` 支持 `'human'`（`types.ts:183`）但前端从不传 | 前端固定传 `author:{kind:'human'}` + 与 agent 标注的视觉区分 |

### 6.3 改造风险提示（必须在实施前处理）

1. **锚点定位**：用户侧选中必须产出精确 `page` + 字符偏移；仅传 `quote` 会按全书首次出现兜底落错页（历史已在 P492 上踩过：`急性肾损伤(AKI)` 落到 p328）。相关闸门见 `daemon/src/anchoring.ts`。
2. **密度闸门**：单页 `marks ≤ 10`、`L3 ≤ 3`。用户随手标注极易触发 `POST /annotations` 的 422 拒绝，需前端给出人话提示或走 `skip_density_gate`（`index.ts:363` 批量接口才有该开关）。
3. **整纸替换覆盖**：`PATCH /sheets/:id` 无乐观锁（`sheets/store.ts:215`），前端自动保存（`flushActive`，`sheets.js:425`）与用户并发编辑存在覆盖风险。
4. **两套编辑器不可混用**：笔记本（TipTap，`web-src/notebook/`）与活页纸（自研块，`daemon/src/sheets/markdown.ts`）是并行体系（§5.4）。

---

## 附：关键文件索引

| 文件 | 规模 | 本次用途 |
|---|---|---|
| `web/index.html` | 5727B | 阅读器 DOM 分层、按钮清单（`:64-66` 为三层容器） |
| `web/reader.js` | 51880B | 渲染、选中（无）、popover、WebSocket、批注栏 |
| `web/styles.css` | 21806B | 阅读器版式（本次仅作背景） |
| `web/sheets.js` | 23444B | 活页纸全部前端逻辑 |
| `web/sheets.css` | 13486B | 纸舌 `:29-40`、抽出 `:72-105`、块样式 `:134-193` |
| `web/notebooks.html` | 4684B | 笔记本页面 + Tailwind？工具栏 `:47-63` |
| `web/notebooks.js` | 15956B | `CMDS` `:273-286`、`bindToolbar` `:288` |
| `web/vendor/notebook-editor.js` | 996270B | TipTap 打包件（仅 notebooks.html 引用） |
| `daemon/src/types.ts` | 426 行 | 全部数据模型（Annotation `:166`、LooseSheet `:378`） |
| `daemon/src/index.ts` | 1041 行 | 全部 HTTP 路由 |
| `daemon/src/annotations.ts` | 854 行 | 标注存储、校验、restyle |
| `daemon/src/dotstyle.ts` | — | 打点视觉语法常量与方法 |
| `daemon/src/sheets/{store,limits,markdown,index}.ts` | — | 活页纸存储/上限/块协议 |
| `adapter/src/index.ts` | — | MCP 工具注册（38 个工具，见 §6 对照） |

> 本报告仅记录现状与差距，未提出具体实施方案，也未改动任何源码。
*（内容由AI生成，仅供参考）*
