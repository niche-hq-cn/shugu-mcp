---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_7031a291ed2f11f1aa8b525400dc9a98
    ReservedCode1: 4KokESGMOhMDAK3WD6bUZ9jptKajILzCjf8eO0bV/lEyfe+SYkddsbkjynPmiW3E061YAY5tSpCiQlVB3iEkJiNTpxYXRDw24Ve3z1To2uG+UqtATpid1mLWSNQBOZd0MUS7i3I5eBHn25AD8EO6cxPcofIOZ75Jnd7hVb8TXtty6p8G/LyiHTPOM1g=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_7031a291ed2f11f1aa8b525400dc9a98
    ReservedCode2: 4KokESGMOhMDAK3WD6bUZ9jptKajILzCjf8eO0bV/lEyfe+SYkddsbkjynPmiW3E061YAY5tSpCiQlVB3iEkJiNTpxYXRDw24Ve3z1To2uG+UqtATpid1mLWSNQBOZd0MUS7i3I5eBHn25AD8EO6cxPcofIOZ75Jnd7hVb8TXtty6p8G/LyiHTPOM1g=
---



# 用户侧功能开放设计（收尾 3）

> 状态：已定稿（2026-11-30），按 P1 → P2 → P3 分期实施。
> 前置事实：阅读器正文为 PDF canvas 位图，正文不进 DOM；textmap 提供字符级 bbox 与偏移。
> 关联：`docs/DESIGN.md`、`docs/FRONTEND-DESIGN.md`、`docs/CHANGELOG.md`。

## 1. 目标与非目标

### 1.1 目标

1. 用户可像 agent 一样对教材正文打点标注，并创建"组合文本标签"。
2. 用户可在任意教材页创建任意数量活页纸，同一页舌可无限续纸。
3. 活页纸与笔记本的 Markdown 编辑体验补齐快捷语法按钮（含指定行列的表格）。

### 1.2 非目标

- 不做基础阅读打点（按阅读偏好自动推理）。
- 不做多人协同实时编辑（仅加乐观锁防覆盖）。
- 不改动 agent 侧的 MCP 工具语义，仅新增标签/续纸相关工具。

## 2. P1：文本层与用户标注

### 2.0 实施状态（2026-11-30 已落地）

- 落地文件：`web/textlayer.js`（新增）、`web/index.html`（`#text-layer` + `#sel-toolbar`）、`web/reader.js`、`web/styles.css`；daemon / adapter 零改动。
- 已实现：逐字符透明 span 文本层与选区锚定、工具条（打点/高亮/下划线/波浪/删除线/旁批/复制引用/建标签占位）、Alt 拖动与双击选词、popover 编辑（样式/等级/旁注/删除/加入标签占位）、人机区分（`Alt+A`）、密度闸门设置项 `humanGate`（`Alt+G`）。
- 与设计差异（以实现为准）：**跨页选择不产生多段 anchor** —— 阅读器为单页渲染，系统选区无法跨页，`segments` 实际恒为同页多行分段；`char_start` / `char_end` 为页内字符索引（由文本层 `data-char-index` 提供），与 `page` 同时传递已足以定位。
- 未实现：标签相关入口仅占位，随 P2 接入。

**2026-12-01 补充落地（用户侧体验两改，已验收）**

- 批注栏视角：`renderRail()` 只渲染 `note` 非空或 `ann.notedByUser === true` 的标注；强调型标注创建时 `note` 显式写 `null`；批注栏顶部 `#rail-scope`「显示纯标注」可切回全量，状态存 `shugu.railShowAll`；`Alt+S` / Shift 选中快捷落标注已可用（详见 §2.7、§2.8）。
- 涉及文件：新增 `web/quickmarks.js`，修改 `web/reader.js`、`web/textlayer.js`、`web/index.html`、`web/styles.css`；daemon / adapter 零改动。
- 验证：`node --check` ×3 exit=0、`npm run build` exit=0；daemon 7480 + Edge headless CDP 实测 15/15 通过（脚本 `temp/test12.mjs`，截图 `output/quickmark-01-topbar.png`、`02-panel.png`、`03-rail-showall.png`）。

**2026-12-01 补充落地（悬浮即读，已验收）**

- 悬浮即读批注：带 note 的标注悬浮约 150ms 在正上方居中浮出极简卡，卡内只有 note 纯文本；热区=标注符号（外扩 3px）+ 文本覆盖区行级 bbox；贴顶自动下翻；`pointer-events:none`、移开即消失、单卡互斥、点击仍弹完整 popover；超长批注 6 行截断不滚动（详见 §2.9）。
- 涉及文件：`web/reader.js`（悬浮卡模块 + `drawAnnotations` / `bindAnnClick` 协同撤卡）、`web/styles.css`（`.ann-hover-card`）；daemon / adapter 零改动，无新增依赖。
- 验证：`node --check web/reader.js` exit=0、`npm run build` exit=0；daemon 7480 + Edge headless CDP 实测 28/28 通过（脚本 `temp/hover-test.mjs`）。

### 2.1 架构

```
#page-wrap
 ├─ #pdf-canvas      pdfjs 位图（不变）
 ├─ #text-layer      新增：逐字符透明 span，可选中
 ├─ #charbox-canvas  调试层（不变，默认隐藏）
 ├─ #layer           标注层（.dot 等，z 高于文本层）
 └─ #overlay         矩形划选保底通道
```

### 2.2 新模块 `web/textlayer.js`

| 导出 | 职责 |
|---|---|
| `mountTextLayer(hostEl)` | 创建 `#text-layer` 容器，绑定事件 |
| `syncTextLayer(page, viewport, scale)` | 按 textmap 该页 CharBox 生成/重建字符 span；换页时销毁旧 span |
| `clearTextLayer()` | 翻页/销毁时清空 |
| `readSelection()` | 返回 `SelectionAnchor \| null` |

`SelectionAnchor`：

```js
{
  page: number,
  quote: string,            // 原文拼接，跨行用 \n
  char_start: number,       // 全局字符索引（页首 + 页内偏移）
  char_end: number,
  segments: [{ page, char_start, char_end }],  // 跨页/跨行分段
  rect: { left, top, width, height }           // 视口坐标，用于工具条定位
}
```

字符 span 属性：`data-ci`（全局字符索引）、`data-page`、`data-lx`（页内序号）。样式：`position:absolute; color:transparent; user-select:text;`，字号按行高换算，保证双击选词边界正确。

### 2.3 选中与工具条

- 事件：`selectionchange`（节流 60ms）→ 判断 anchorNode 是否在 `#text-layer` 内 → `readSelection()` → 显示 `#sel-toolbar`。
- 工具条定位：以选区 `getBoundingClientRect()` 上沿为主，越界翻转到下沿；横向夹取在视口内。
- 按钮：打点（6 色 × 3 形 × 5 档展开面板）、高亮、下划线、波浪、删除线、旁批、建标签、复制引用。
- 复制引用：把 `《书名》 P页：原文` 写入剪贴板，不落库、不产生标注。
- Alt 划选（实现口径）：按住 Alt 在文本层按下并拖动，不做矩形相交，而是用命中点换算字符索引 `charIndexAtPoint()`，以 `selectRange(startIdx, endIdx)` 程序化扩选，产出与拖选一致的 `SelectionAnchor`；双击走 `expandWord()`（CJK 连续串 / 拉丁字母数字串，最多 30 字）。
- 注：`#overlay` 的矩形划选保底通道未启用，Alt 划选统一由文本层承担，避免两套选区逻辑并存。

### 2.4 写入

`POST /books/:id/annotations`，请求体固定包含：

```js
{
  type, page, char_start, char_end, quote,
  mode: 当前阅读模式,
  status: 'accepted',
  author: { kind: 'human' },
  style: { color, shape, size },   // 仅 dot（走快捷预设时由 preset.style 提供）
  note                            // 强调型固定 null；旁批为字符串（见 §2.7）
}
```

失败处理：

- 密度闸门 422：弹提示条「本页标记已达上限，可改高亮/或强制添加」，强制添加走 `POST /books/:id/annotations/batch` + `skip_density_gate:true`。
- 设置项 `humanGate: 'block' | 'allow'`（默认 `block`）存前端 localStorage（键 `shugu.humanGate`），符合拍板 ①③。
  - 已实现：`web/reader.js` `HUMAN_GATE_KEY`；`Alt+G` 切换（`toggleHumanGate()`，工具条提示当前档位）；`'allow'` 时遇 `DENSITY_EXCEEDED` 不再弹「仍然添加」，自动改走 `/annotations/batch` + `skip_density_gate:true`。
  - 当前无顶栏 UI 入口（`web/ui.js` 未加开关），仅快捷键 + localStorage。

### 2.5 标注编辑（popover 升级）

现 `#popover` 只读 → 增加：

- 样式区：色板、形状、大小五档（`POST /annotations/restyle`，filter by ids）。
- 旁批：`textarea` + 保存（`PATCH /annotations/:id`）。
- 等级：L1/L2/L3（`PATCH`）。
- 删除（`DELETE /annotations/:id`，二次确认）。
- 加入标签（P2 接入，先留按钮位）。

### 2.6 人机区分

human 标注渲染加作者标记，默认样式：细虚线底纹 0.5px，设置项可关。

- 实现口径（与本文早期草稿的 `data-author` 差异）：`drawAnnotations` 在每条渲染节点上写 `dataset.annAuthor = 'human' | 'agent'` 与 `dataset.annStatus`，CSS 选择器为 `#overlay [data-ann-author="human"]`；开关键 `shugu.distinguishAuthor`（`DIST_KEY`），关闭时给 `body` 挂 `.no-author-dist`，快捷键 `Alt+A`。
- popover 顶部另有 `is-human` 文案角标，直接显示「我标的 / Agent 标的」，不依赖视觉开关。

### 2.7 批注栏视角（2026-12-01 已落地）

原则：批注栏是「批注集」，不是「标注集」。纯强调型标注（打点 / 高亮 / 下划线 / 波浪 / 删除线）只在正文承担视觉强调，不占批注栏位置。

- 入栏条件：`note` 为非空字符串，或该条被用户显式加过批注（前端状态 `ann.notedByUser = true`）。后者用于「用户写完旁注后又清空文本」仍留在批注栏的情形。
- 数据口径：创建强调型标注时请求体 `note` 显式写 `null`（不写空对象、不写空串），避免出现「有 note 字段但无内容」的伪批注。
- 视图切换：批注栏右上 `#rail-scope`「显示纯标注」开关（`shugu.railShowAll`，默认 `0`）。过滤模式计数显示 `入栏数/本页全量`，全量模式只显示单一数字；过滤模式空态提示「本页 N 条标注都没有旁注 / 点右上「显示纯标注」查看全部打点与划线」。
- 建点后不自动弹 popover：`submitAnnotation()` 成功后只做 `hideToolbar` / `removeAllRanges` / `drawAnnotations` / `renderRail`，需要写旁注就再点该标注；按预设标注时改用 `notify()` 一句话反馈「已按「XX」（键 N）标注 Pn」。

### 2.8 快捷标注预设（2026-12-01 已落地）

目的：把「划选 → 逐个选类型/颜色/形状/大小」的多点操作压缩成「选中即套用当前预设」。

数据模型（`web/quickmarks.js`，localStorage 键 `shugu.quickProfile`）：

```js
QuickPreset {
  id, name, hotkey,                     // hotkey: '1'…'9'
  type,                                 // dot | highlight | underline | squiggle | strike | margin-note
  style: { color, shape, size },        // 仅 dot 生效
  level                                 // 1..3，dot 之外忽略
}
QuickProfile { presets: QuickPreset[],  // 上限 9 套
               activeId }
```

- 默认三套：深蓝圆点（`deepblue/circle/size3/L2`，键 1）、红五角星（`red/star/size5/L3`，键 2）、琥珀三角（`amber/triangle/size4/L2`，键 3）。
- 面板：顶栏 `#quick-open`「＋快捷标注」或 `Alt+S` 打开，`Esc` 关闭；支持新建、复制、上移/下移、删除、恢复默认、激活切换；每行可改名称、热键、类型、颜色、形状、尺寸，样式用 `.qp-mark` 圆点/线段实时预览；重复热键行标红并在提示行给出「键位冲突」；满 9 套时新增按钮 `disabled` 且 `title="最多 9 套预设"`。
- 触发通道（互不干扰）：
  1. `Shift + 拖选` 松开 → 按激活预设落标注（`onQuick` `source='shift-drag'`）；
  2. `Shift + 双击` 选词 → 按激活预设落标注（`source='shift-dblclick'`）；
  3. 任意选中后用工具条选中，按数字键 `1-9` → 应用第 N 套预设；
  4. `Alt + 拖选` 仍是原精确划选（`charIndexAtPoint` + `selectRange`）并显示工具条，行为不变。
- 落库口径：走同一 `POST /books/:id/annotations`，`buildAnnotationBody(anchor, type, preset)` 把预设 `style`（色/形/尺寸）与 `level` 写入，`note` 仍为 `null`，因此快捷标注同样不进批注栏。
- 约束：`readSelection()` 返回 `null` 时（跨行/跨段落等无法解析为单一锚点的选区）数字键不生效；密度闸门（每页 ratio>0.2、≤10 条、L3 dot≤3）拒绝时只提示不落库，放行需 `Alt+G` 或设置项。

### 2.9 悬浮即读批注（2026-12-01 已落地）

原则：批注的「读」不该有门槛。带旁注的标注，鼠标停一下就应看到旁注原文；点开才是编辑态的完整 popover。悬浮卡只承担「读一眼」，不承担任何操作。

- 生效范围：`note` trim 后非空的标注才出卡（`notedByUser` 在数据里通常同时伴随非空 note；纯空文本的 `notedByUser` 不入卡，避免空白卡片）。无 note 的纯强调型标注悬浮无反应，与 §2.7「批注栏是批注集」同一口径。
- 热区：两段合成——①标注符号本身：`#overlay` 内 `[data-ann-id]` 落点元素（打点 / 星 / 三角 / 锚点徽标）外扩 3px；②文本覆盖区：`groupRows(boxesOnPage())` 行聚类矩形（与荧光 / 平划线 / 波浪线同一套 bbox 口径，不要求逐字符精确）。密集处取面积最小的热区，减少大矩形误触。
- 呈现：`#ann-hover-card` 固定定位挂 `document.body`，`z-index:60`，水平居中于热区中心，默认在热区上边界上方 8px；`top - 卡片高 < 8` 时翻到热区下方，方向记在 `dataset.side`（`above` / `below`）。
- 内容：`textContent` 只写 note 纯文本，不出现标题、页码、作者、时间、按钮、图标、标签，也不创建任何子元素（便于断言与避免样式外溢）。
- 样式：沿用 §1 设计系统——暗色底 `#2c2a26`、`--amber` 左边线、暖白字，`max-width:260px`，`white-space:pre-wrap`；`-webkit-line-clamp:6` + `overflow:hidden` 限高截断，不做滚动。
- 时序与互斥：`pointermove` 命中后延迟 150ms，到期前复核指针仍在热区；换标注即时替换（先撤旧卡再重新计时），**同一时刻只有一张卡**；`pointerdown` / `pointerleave` / 滚动 / `resize` / `blur` / 标注重绘 均撤卡；完整 popover 打开期间不叠卡，点击行为完全不变（仍弹完整面板）。
- 不变量：卡片 `pointer-events:none`，永不拦截指针，因此不改变任何既有命中与点击逻辑。

## 3. P2：标签体系

### 3.1 数据模型

```ts
interface Label {
  id: string;
  book_id: string;
  name: string;
  color: DotColor;
  shape?: DotShape;
  size?: number;
  note?: string;
  member_ids: string[];
  source: 'human' | 'agent';
  created_at: string;
  updated_at: string;
}
```

独立文件 `books/<id>/labels.json`，不修改 `annotations.json` 结构。

### 3.2 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/books/:id/labels` | 列标签（含成员数） |
| POST | `/books/:id/labels` | 建标签 |
| GET | `/labels/:id` | 取单标签 |
| PATCH | `/labels/:id` | 改名/改色/改备注 |
| DELETE | `/labels/:id` | 删标签（不删成员标注） |
| POST | `/labels/:id/members` | 批量加成员 |
| DELETE | `/labels/:id/members/:annId` | 移出成员 |
| POST | `/books/:id/labels/compose` | 原子操作：选区内 N 条标注 + 1 个标签 |

### 3.3 前端

批注栏新增「标签」分组：色形徽标 + 名称 + 成员数；点击聚焦正文全部成员并逐条跳转；popover「加入标签」下拉；标签改色联动成员 dot 样式（restyle by ids）。

## 4. P3：活页纸与 Markdown

### 4.1 数量与页舌

| 项 | 现状 | 改为 |
|---|---|---|
| 单页上限 | `PAGE_MAX_SHEETS=5` | 默认不限（0=不限，仍支持 `SHUGU_PAGE_MAX_SHEETS` 覆盖，防爆值 999） |
| 纸舌溢出 | 纵向堆叠、会溢出页面 | 纸舌容器 `max-height: calc(100% - 40px); overflow-y:auto`，悬停显示滚动条 |
| 纸舌命名 | 所有无标题纸舌统一显示「白纸」，不可改名 | **已落地（2026-12-01）**：无 `title` 时显示「第 N 张」（按 order 降序位次，可区分）；双击纸舌 / 抽出台标题就地改名（Enter 提交、Esc 取消、失焦提交，空串=清除标题，`SHEET_TITLE_MAX=40`）；超长标题按纸舌窄列省略并保留悬浮全名；改名走既有 `PATCH /sheets/:id`，抽出态与纸舌同步 |
| 纸舌菜单 | 无 | **已落地（2026-12-01）重命名 / 上移 / 下移 / 删除**（右键纸舌弹出，首末位自动禁用方向项，删除二次确认）；排序走 `POST /sheets/:id/order`，删除走 `DELETE /sheets/:id` |

### 4.2 续纸

`LooseSheet` 增字段：`stack_id?: string`、`stack_index?: number`。

- `POST /books/:id/sheets/:id/append`：同 `stack_id` 新建一张，`stack_index = max+1`，继承 `template` 与标题前缀。
- 纸舌合并：同 `stack_id` 只渲染一个舌，显示「标题 · N 张」；抽出后内部「‹ 1/3 ›」翻页。
- 纸舌菜单：续纸、重命名、删除、上移/下移（`order`）、搬到本页（`PATCH page`）。
  - 进度（2026-12-01）：重命名 / 删除 / 上移 / 下移已落地；**续纸、搬到本页仍未做**。

### 4.3 并发

`PATCH /sheets/:id` 增加 `updated_at` 乐观锁：请求带 `base_updated_at`，不匹配返回 409，前端提示「已在别处更新，已重载」。

### 4.4 Markdown 工具条

- 活页纸（自研块编辑器）：标题、列表、任务、引用、代码、粗/斜体、表格（行列输入 → md 表格）、公式、图片（`POST /books/:id/assets`）、分割线、链接。需扩 `VALID_BLOCK_TYPES` 与 `daemon/src/sheets/markdown.ts` 解析。
- 笔记本（TipTap）：安装 `@tiptap/extension-table` + `table-row` + `table-cell` + `table-header`，重跑 `npm run build:web`；`CMDS` 增带参 `table` 命令，补行内代码、图片、分割线按钮。

## 5. 验收标准

| 期 | 验收 |
|---|---|
| P1 | 跨行拖选建点成功；双击选词精确；跨页选择生成两段 anchor；缩放后选区不偏移；删除与一键改色生效；`npm run build` 退出码 0；浏览器 console 无报错 |
| P1 补（2026-12-01） | 批注栏只显示有旁注的标注且计数为 `入栏/全量`；纯强调标注 `note` 落库为 `null`；「显示纯标注」可切回全量；`Alt+S` 开合面板；Shift+拖选 / Shift+双击按激活预设落标注且样式与预设一致；数字键 1-9 应用预设；`Alt+拖选` 精确划选不变；建点不自动弹 popover |
| P2 | 同页/跨页组合成标签；标签改色联动成员；回读 `labels.json` 与接口一致 |
| P3 | 单页建 10 张纸；一舌续 5 张；插入 3×4 表格并回读 markdown；乐观锁冲突返回 409 |
| P3 部分（2026-12-01） | **页舌命名已落地**：无标题纸舌显示可区分的「第 N 张」；双击纸舌 / 抽出态标题就地改名并落盘（刷新后仍在）；右键菜单重命名 / 上移 / 下移 / 删除全部生效（删除有二次确认）；超长标题按纸舌宽度省略；`node --check` + `npm run build` exit=0；浏览器实测 21/21 |

## 6. 风险与约束

1. 锚点必须双传 `page` + 字符偏移，禁止仅传 quote（历史坑：落错页）。
2. 文本层不得遮挡 `.dot` 点击，z 序：`#layer` > `#text-layer`。
3. 大页（>3000 字符）建 span 需分批（每批 300，`requestAnimationFrame`），避免卡顿。
4. 两套编辑器不可混用：笔记本 TipTap / 活页纸自研块。
5. 每次实质改动必须追加 `docs/CHANGELOG.md` 条目，并同步 `DESIGN.md`、`AGENT.md`。
6. 批注栏默认只显示有旁注的标注，用户若「找不到刚打的点」是视角问题而非数据丢失：空态文案与 `#rail-scope`「显示纯标注」开关必须同时存在，禁止只做过滤不做回切入口。
7. 快捷标注依赖 `readSelection()` 的锚点解析能力，跨行/跨段落无法解析为单一锚点时不得退化为「仅传 quote」落库（历史坑同风险 1），应保持不落标注只提示。

## 7. 分期产物

- P1：`web/textlayer.js`、`web/index.html`、`web/reader.js`、`web/styles.css`、`web/ui.js`（若有设置项）
- P1 补（2026-12-01）：新增 `web/quickmarks.js`（快捷标注预设面板）；`web/reader.js`、`web/textlayer.js`、`web/index.html`、`web/styles.css`
- P2：`daemon/src/labels/*`、`daemon/src/index.ts`、`daemon/src/types.ts`、`web/reader.js`、`web/styles.css`
- P3：`daemon/src/sheets/*`、`daemon/src/types.ts`、`daemon/src/index.ts`、`web/sheets.js`、`web/sheets.css`、`web-src/notebook/*`、`web/notebooks.js`、`web/notebooks.html`

## 8. 教学程度标注落地记录（P3–P7，2026-12-08）

### 8.1 用户可见能力

- **看到**（P3）：四态教学框（`core` 红实线 / `familiar` 深蓝实线 / `skip` 灰虚线 / `unmentioned` 橙点线）+ 每条框 0–8 张贴纸（右侧避让、点击展开、可拖）。框与贴纸在独立图层，不挡选中、不挡翻页。
- **自己做**（P5）：顶栏 `＋教学框` 直接建框；或选中正文后在工具条教学行建框并顺手选程度。点框出工具条：改程度、加贴纸、转自由矩形、删除（8 秒内 `Ctrl+Z` 可撤销）。
- **不打扰**（spec §16）：不锁页、不遮罩、不禁用滚动/翻页/缩放；Agent 边标，用户边看。
- **能带走**（P6）：`export_annotated_pdf` 导出带框线、贴纸与图例页的 PDF；`export_notes` 导出按教学程度分组的 Markdown。
- **可控制**（P7）：顶栏 `#gate-select` 切密度闸门 `off` / `teaching-only` / `all`，改动即存并广播到其它页面。

### 8.2 快捷键

| 键 | 行为 |
|---|---|
| `Ctrl/⌘+B` | 新建教学框（**裸 `B` 已让给正文输入**，不再抢键） |
| `Ctrl+Enter` | 保存贴纸/标注编辑器 |
| `Ctrl+Z` | 撤销最近一次删除（8 秒窗口） |
| `Esc` | 退出当前模式 / 关闭编辑器 |

### 8.3 已知边界

- 前端只保证**贴纸互不重叠**；压框、压正文只标 `softOverlap`，不擅自挪动服务端预排位置。要彻底消除需 daemon 侧 `placeStickers()` 接入文本行带。
- 撤销是「按原内容重建」，新标注拿新 id，旧 id 不复活；引用旧 id 的外部记录会失效。
- 导出为只读操作，不改 `rev`、不动标注集合，可重复调用。
- `p1-rev-acceptance.mjs` 需 `P1_QUOTE` 指向真实中文短语，空隔离环境会 422，属验收 fixture 要求。

*（内容由AI生成，仅供参考）*
*（内容由AI生成，仅供参考）*
