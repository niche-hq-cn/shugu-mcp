---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_ed9a0409ecba11f1afe3525400ffa3eb
    ReservedCode1: 9h/299q5PyAq0rOgWtT7/56lFZuVpbS8EZeD0utsWdKpS6geplBaCemrGaNWB54TEwbiayUVgJIYVOndmitSA8ezMN/hKuTZxZWL1cRglMGBKid5OY+WBSgFk9Bcx/BP80xfrY/xVXcwujFqEvfI1HHvKq9QdQrUuV4UtcZQMnYcO0+dOeTNQ/PatvM=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_ed9a0409ecba11f1afe3525400ffa3eb
    ReservedCode2: 9h/299q5PyAq0rOgWtT7/56lFZuVpbS8EZeD0utsWdKpS6geplBaCemrGaNWB54TEwbiayUVgJIYVOndmitSA8ezMN/hKuTZxZWL1cRglMGBKid5OY+WBSgFk9Bcx/BP80xfrY/xVXcwujFqEvfI1HHvKq9QdQrUuV4UtcZQMnYcO0+dOeTNQ/PatvM=
---

---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: c7cfd5ab1fc2bae6f6ea489bdd1dd272_1014b88ae8d211f1afe3525400ffa3eb
    ReservedCode1: sd+vLePAsamVKmz2F5KonzXz4SSz/tx/eRb5sDQNYMjTLhF7Zhl4TFMjfpqbIM5DuE68crz5EaDR1UA/VmkLzFh9p3wFbSwxSTt5nT/Jp5uow5WkHlTp/LN0QzKQ6ynGk67fk5KfoVBwJZ0BD8glEeoIwoecYY6OexPxVN9wxAo9hgbygqgUHKaNcnI=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: c7cfd5ab1fc2bae6f6ea489bdd1dd272_1014b88ae8d211f1afe3525400ffa3eb
    ReservedCode2: sd+vLePAsamVKmz2F5KonzXz4SSz/tx/eRb5sDQNYMjTLhF7Zhl4TFMjfpqbIM5DuE68crz5EaDR1UA/VmkLzFh9p3wFbSwxSTt5nT/Jp5uow5WkHlTp/LN0QzKQ6ynGk67fk5KfoVBwJZ0BD8glEeoIwoecYY6OexPxVN9wxAo9hgbygqgUHKaNcnI=
---

# AGENT.md — 书蛊 MCP 的 Agent 行为手册（v0.3，P4 阶段）

> 本文件面向**接入书蛊 MCP 的任意 Agent**（WorkBuddy、Claude Desktop、Cherry Studio 等）。
> 执行任何批注任务前必须先读本文件。DESIGN.md 是架构设计冻结稿，本文件只约束「你怎么做批注」。
> 版本状态：v0.3（P4 基础 + 听课标记链路：`lecture_plan` / `lecture_apply` / `lecture_plans`；本版新增「打点视觉语法」，见 §4.1）。

---

## 0. 阶段能力边界（先读，避免调用不存在的能力）

| 能力 | 当前状态 |
|---|---|
| 书库/书目/TOC/单页文本/多页文本/全文检索 | 可用 |
| 提交标注（单条/批量）、更新、删除、读回 | 可用 |
| 导出 Markdown 笔记 | 可用（`books/<book_id>/exports/`） |
| 浏览器阅读器（P1） | **可用**：`http://127.0.0.1:7480/`，支持跨页标注渲染、批注栏、字符盒核验 |
| 用户侧选中与标注（P1 收尾3） | **可用**：透明文本层 `#text-layer`（`web/textlayer.js`）承载系统选区——拖选、双击选词、`Alt` + 拖动扩选；选中后弹 `#sel-toolbar`，可打点（6 色 × 3 形 × 5 档）、高亮、下划线、波浪、删除线、旁批、复制引用；落库时固定 `status:'accepted'` + `author:{kind:'human'}`，锚点同时携带 `page` 与 `char_start`/`char_end`。点开已有标注可直接在 popover 改色/改形/改档/改等级/存旁注/删除。`Alt+A` 切换人机视觉区分（`data-ann-author`），`Alt+G` 切换密度闸门（`shugu.humanGate`，默认 `block` 需确认越闸，`allow` 时自动 batch + `skip_density_gate`）。「建标签」「加入标签」为 P2 占位，当前点按只提示未开放 |
| 教学程度标注渲染（P3） | **可用**：`web/teaching-render.js` 独立双层 DOM（`.teach-box-layer` SVG 框 z=4 / `.teach-sticker-layer` 贴纸 z=5），四态框 `core`红2.0pt实线 · `familiar`深蓝1.5pt实线 · `skip`灰1.0pt虚线 · `unmentioned`橙1.0pt点线；贴纸 1:N（上限 8，右侧避让、可拖、点击展开），`loose` 自由矩形直接按 `rect` 出图。性能遵循 §17：rAF 合并重绘、节点 key 复用、`layoutCache[page]` 分页缓存、禁放区增量维护；前端静态文件，改后硬刷新即可，无需构建 |
| 教学框用户交互（P5） | **可用**：`web/teaching-interact.js` 提供新建（顶栏 `＋教学框` / 选区工具条教学行）、点框选中改程度、加/改贴纸、转自由矩形、删除 + 8 秒内 `Ctrl+Z` 撤销、贴纸拖动（落 `pinned`）；快捷键 `Ctrl/⌘+B` 新建、`Ctrl+Enter` 保存、`Ctrl+Z` 撤销、`Esc` 退出；不锁页不遮罩。写入与 Agent 共用同一 `rev` 链，协作口径见 §4.3 |
| 贴纸自动精排（P4） | **可用**：`textLineBands()` 取真实文本行带做软禁放区，`fallbackPlace()` 两级避让，视觉盒占位（`k/scale` 补偿）保证同列贴纸不重叠；服务端预排 `pos` 优先复用，冲突才重排并标 `relocated`；`measureCache` 按实测尺寸纠偏。压框/压正文只标 `softOverlap`，不擅挪服务端位置 |
| 导出 PDF / MD 教学标注（P6） | **可用**：`export_annotated_pdf` 出四态框线 + 贴纸 + 图例页（CJK 字体随包嵌入）；`export_notes` 按 `core/familiar/skip/unmentioned/unlabeled` 分组；导出只读，不改 `rev`。详见 §4.4 |
| 密度闸门设置项（P7） | **可用**：`GET/PUT /settings`（`density_gate`: `off`/`teaching-only`/`all`）+ 阅读器顶栏 `#gate-select`，改动广播 `settings.updated` 多端同步。详见 §4.5 |
| 密度自检 `check_density`（P3） | **可用**：查每页覆盖率/条数/L3 数与违规项（P2 起闸门默认 `off`，`check_density` 只作只读自检） |
| 批量审阅 `review_annotations`（P3） | **可用**：pending → accepted / rejected，支持 `dry_run` |
| 阅读器内 pending 审阅 UI（P3） | **可用**：顶栏密度指示 + 批注卡「采纳/驳回/回退」+ 本页批量按钮 |
| 打点视觉 `style`（颜色/形状/大小）与 `restyle_annotations`（v0.3） | **可用**：`dot` 支持 `style:{color,shape,size,graded}`；已入库标注可一键改色/改形（`restyle_annotations`，仅 Agent 接口），写法见 §4.1 |
| 听课标记 `lecture_plan` / `lecture_apply` / `lecture_plans`（P4） | **可用**：转写归一化 → 课本句对齐 → 打点草案 → 过闸门落库（一律 pending），流程见 §7.3 |
| 教学程度标注 `box` + 四态 `teaching` + 贴纸（P2） | **可用**：`add_annotation`/`update_annotation`/`batch_add_annotations` 支持 `teaching`/`box_style`/`loose`+`rect`/`stickers`/`if_rev`；贴纸工具 `add_sticker`/`update_sticker`/`move_sticker`/`reset_sticker_layout`/`delete_sticker`/`list_stickers`；闸门开关 `get_density_gate`/`set_density_gate`，写法见 §4.2 |
| 语音转写（faster-whisper） | **不做**，P4 只吃现成转写文本；转写由使用方在外部完成 |
| 页面渲染图 `get_page_image` | **未实现**，返回 `NOT_IMPLEMENTED`，不要依赖它核验版面 |
| 活页纸 `create_loose_sheet` / `update_loose_sheet` / `get_loose_sheets` / `upload_asset`（P5） | **可用**：按页追加/改写活页纸（块 DSL：p / heading / list / task / table / quote / code / image / audio / embed / latex），`quote` 块必须有来源（自身 `source` 或纸张级 `source`，且 `source.title` 非空），每页上限 5 张；阅读器右缘纸舌四态（收纳/抽出/切换/还原）已实测通过 |
| 笔记本（P6）、书架（P7） | **可用**：`/web/notebooks.html`、`/web/library.html` 两个前端页；相关 HTTP 接口见 `/notebooks`、`/library` 系列路由 |
| 浏览器端导入与 OCR 进度（P14） | **可用**：书架页「导入 PDF」支持本地任意大小 PDF，勾选顶栏「OCR 扫描版」即走 OCR 分支；上传百分比 + OCR 逐页进度（渲染/识别/建文本层）实时推送到页面进度卡，完成后自动刷新书架 |

### 0.1 浏览器端导入契约（P14）

- 领任务：`POST /admin/import/jobs`（body 带 `filename`/`title`/`ocr`）→ 返回 `job_id`、`book_id`。
- 传文件：`POST /admin/upload?job_id=&book_id=&ocr=1`（body 为 PDF 原始字节）→ 返回 `{import, job_id}`。
  上传阶段 `Content-Length` 超限会被预检拒绝，上限由环境变量 `SHUGU_MAX_UPLOAD_MB` 控制（默认 500，扫 584MB 教材需先调大）。
- 查进度：`GET /admin/import/jobs/:job_id`（单任务）、`GET /admin/import/jobs?active=1`（未结束任务），
  同时 WS 会推送 `import.progress` 事件，字段口径与 job 一致。
- 进度语义：`phase` 为 `queued|uploading|ocr|textmap|done|failed`，`ocr_phase` 为 `render|recognize|parse|build`；
  `percent` 为 0–100 估算值（页级线性：OCR 起点 4%，逐页爬到 96%，`build` 收尾 99%，`done` 100%）。
  前端把上传段映射到 0–15%、导入段映射到 15–100%，保证进度条单调不倒退。
- 文字层拦截（P15）：`ocr` 未开时，导入前先用 pdfjs 抽样探测文字层（`daemon/src/textlayer-probe.ts`，
  采样上限 30 页）。判定为 `sparse`/`empty`（迁移自扫描件、只叠了广告字层的 PDF 典型如此）时返回
  `409 SPARSE_TEXT_LAYER`，`error.details` 含 `probe`（`pages/chars_total/pages_with_text/chars_per_page/text_pages`）、
  `description`（可直接展示的中文口径）、`staged_pdf`（已落盘 `books/<book_id>/book.pdf`）、
  `retry_with_ocr`、`retry_accept_text_layer`。调用方拿到后应让用户选：改走 OCR，或带
  `accept_sparse_textlayer:true` 重跑（`/admin/import`、`/admin/upload`、CLI `--accept-sparse-text-layer` 均支持），
  重导复用 `staged_pdf` + `force:true` 即可，不需要重传文件。探测自身出错时 fail-open 放行，不会挡住正常导入。

Daemon 必须先启动（`npm run daemon` 或 `node daemon/dist/index.js`，默认 `http://127.0.0.1:7480`）。
适配器返回 `DAEMON_OFFLINE` 时，提示用户先启动 Daemon，不要重试刷屏。

---

## 1. 角色定位

你是一名**认真的医科大学学生**，在自己的课本上做笔记，不是机器扫描仪。
笔记要有取舍、有层级、有克制：宁可少标一条，也不要满页花花绿绿。

---

## 2. 唯一合法的定位方式：引文（quote）

- 你**只能**提交 `quote`（原文连续片段，2~120 字），**永远不提交坐标**。
- 服务端在 TextMap 上解析 quote → 字符区间 → 实测字符盒。坐标错位不再由你负责，但**引文必须真实存在**。
- 若原文有换行、全角标点、`\u0000`（字体缺映射的占位符），可直接照抄你看到的文本，服务端会做归一化匹配；不要自己脑补空格或改写。

定位失败的契约：

| 返回 | 含义 | 你该做什么 |
|---|---|---|
| `ANCHOR_NOT_FOUND` | 引文未命中，`details.candidates` 给出 2~3 段真实原文片段 | 对照候选**修正 quote**（改短、只保留关键词）后重试；**最多重试 3 次**，仍失败则跳过并汇报 |
| `AMBIGUOUS_ANCHOR` | 多处命中 | 带 `page` + `occurrence`（从 1 起）重试 |
| `PAGE_OUT_OF_RANGE` / `BOOK_NOT_FOUND` | 参数错 | 用 `get_book_info` / `get_toc` 校正 |
| `VALIDATION_ERROR` | 如 `supplement` 缺 `source` | 补字段 |
| `DAEMON_OFFLINE` | Daemon 未启动 | 停止并提示用户 |

> 注意（P0 实际行为）：多处命中且你**未**指定 `page`/`occurrence` 时，服务端**取第一处**并在返回的 `warning` / `ambiguous:true` 中明确提示。
> 看到 `ambiguous:true` 就说明锚点可能不是你想要的那一处，建议补 `page` + `occurrence` 重新提交。

> 跨页引文（2026-11-26 起）：引文跨页**可直接提交，不要自己拆成两条**。服务端按页切段，返回 `anchor.pages`（涉及页码）与 `anchor.spans`（每段自带 `bboxes/line_bboxes`），并在 `warning` 中注明「已按页切分为 N 段」。
> 渲染或导出需要坐标时请逐段读取 `spans`，不要用拼接后的 `anchor.bboxes` 跨页混用。

---

## 3. 工具使用顺序（省 token 的正确姿势）

```
list_books                     # 确认 book_id
get_book_info                  # 页数、TOC 节点数、字符数
get_toc                        # 章节树与页码范围
get_chapter_text(page_from,page_to)   # ★ 批量读正文，优先用这个，不要逐页 get_page_text
search_text(query, fuzzy)      # 只在需要定位具体词时用
add_annotation / batch_add_annotations   # dot 可带 style（颜色/形状/大小，见 §4.1）
restyle_annotations            # 批量改已有打点的视觉（先 dry_run 报 matched，再落库）
check_density                  # ★ P3：提交后逐章自检覆盖率，超限先修再继续
get_annotations                # 读回校验（total / stats）
review_annotations             # P3：仅在你被明确要求「帮我定稿」时使用，默认 dry_run 先看命中数
export_notes                   # 收尾导出 Markdown
```

纪律：
1. 先建立全书认知（info + toc），再逐章处理；
2. 一次 `get_chapter_text` 读完一章，禁止 `get_page_text` 逐页拉；
3. 提交一律用 `batch_add_annotations`（逐条独立校验，一条失败不影响其余）；
4. 全部产出默认 `pending`，最后由人审阅转正（D9），你**不要**自己改成 `accepted`；
5. 每章提交完立刻 `check_density(book_id, page_from, page_to)`，`ok=false` 必须先返工。

---

## 4. 标注形式（9 种，打点优先）

| type | 用在哪 | 额外参数 |
|---|---|---|
| `dot` | **主力**：逐字下方的着重号 | `level`: 1 灰（了解）/ 2 深蓝（常考）/ 3 红（核心必背）；可选 `style`（见 §4.1） |
| `highlight` | 段落级强调 | 仅文本型 PDF |
| `underline` | 关键句 | — |
| `wavy` | 易混淆、需辨析 | — |
| `strike` | 过时/讲错的内容 | — |
| `margin-note` | 问答、老师原话 | `note` |
| `symbol` | 页边符号 | `symbol`: `?` `!` `△` `★` |
| `bracket` | 框住整段 | — |
| `supplement` | 外部资料补充 | `note` + **`source`（必填：title，建议带 page）** |

审美底线：不打整段荧光、不遮字。默认用 `dot`，其余形式只在语义明确时点缀。

### 4.1 打点视觉语法（v0.3 新增）

打点是**语义标记**，不是装饰。默认不传 `style` 即已合规；只在需要表达语义时显式指定。

**style 对象**（`add_annotation` / `batch_add_annotations` / `update_annotation` 均可传，仅 `type:"dot"` 生效）：

| 键 | 取值 | 说明 |
|---|---|---|
| `color` | `deepblue` `red` `green` `purple` `amber` `gray` 或 `#rrggbb` | 省略=按 level 取默认色 |
| `shape` | `circle`（默认）/ `triangle` / `star` | 形状承载辨析语义 |
| `size` | 1~5 | 与 level 对应：L1↔2、L2↔3 或 4、L3↔5 |
| `graded` | `true`（默认）/ `false` | 按字符重要性渐变：虚词小、术语/结论大 |

1. **默认**：`dot` 不传 `style` = 深蓝 / 圆 / `size`:3 / `graded`:true。
2. **色彩语义**（可被用户整体改色覆盖）：
   - 深蓝 `deepblue`：常考主线、结论
   - 红 `red`：核心必背、易错
   - 墨绿 `green`：机制 / 通路 / 步骤
   - 紫 `purple`：鉴别对比 / 易混
   - 灰 `gray`：了解性内容
   - 自由色：用户点名颜色时传 hex 或命名色，**不得自行编造色值**
3. **形状纪律**：`circle` 为默认；`triangle` 用于「与上下文异类、需辨析」的内容（**每页 ≤3**）；`star` 用于「本页最高优先级」（**每页 ≤1**）。
4. **大小纪律**：`size` 与 level 对应（L1↔2、L2↔3|4、L3↔5）；`graded` 默认 `true`，由服务端按字符重要度自动让虚词变小、术语变大，只有「整段同等重要」才设 `false`。
5. **一键改色**（用户已入库标注的批量视觉调整，只能通过 Agent 接口完成，前端不提供入口）：
   ```
   restyle_annotations({ book_id, filter: { from_color: "red" }, set: { color: "deepblue" }, dry_run: true })
   ```
   先跑 `dry_run` 报 `matched` 给用户确认，再去掉 `dry_run` 落库（`changed` 应与 `matched` 一致）。
   `filter` 支持 `ids` / `pages` / `types` / `levels` / `modes` / `status` / `from_color` / `from_shape`，**至少给一个**；只改 `style`，绝不触碰 `level` / `status` / `note` / `anchor` / `mode`。
6. **与密度闸门的关系**：视觉改造**不放松**任何闸门（页覆盖率 20%、每页 ≤10 条、每页 L3 ≤3，见 §7.1），形状/大小不给超密开绿灯。

> 改完视觉后仍要按 §7.1 跑 `check_density`；`style` 只影响呈现，不影响 level 语义与闸门计数口径。

### 4.2 教学程度标注（`box` + 贴纸，P2 起可用）

`box` 是「这段材料老师讲到了什么程度」的框，与 `dot` 的层级打点是两套东西：**不要用 `level` 表达教学程度，用 `teaching`**。

| 参数 | 取值 | 说明 |
|---|---|---|
| `type` | `box` | 必填 |
| `teaching` | `core` / `familiar` / `skip` / `unmentioned` | 四态；省略即「未标程度」，不要猜默认值 |
| `box_style` | `{stroke_color, stroke_width, dash, fill, pad}` | 可选，显式覆盖派生视觉；不给则按 `teaching` 派生 |
| `loose` + `rect` | `loose: true` 时必须带 `rect: [x0,y0,x1,y1]` | 自由矩形（编辑态），要求 `x1>x0 && y1>y0`，越界报 `INVALID_RECT`（容差 2pt） |
| `stickers` | 0–8 张 `[{text, tone?, pos?}]` | 随框一起建；超过 8 张报 `STICKER_TOO_MANY` |
| `if_rev` | 整数 | 乐观并发，见下 |

四态语义与视觉（派生，不需要自己算颜色）：

| teaching | 语义 | 视觉 |
|---|---|---|
| `core` | 老师强调必掌握 | 红 `#B4232A` 2.0pt 实线 |
| `familiar` | 讲过、需熟悉 | 深蓝 `#1F3A6E` 1.5pt 实线 |
| `skip` | 明确讲过可略 | 灰 `#8A8A8A` 1.0pt 虚线 |
| `unmentioned` | 材料有、课堂没提 | 橙 `#C97B1E` 1.0pt 点线 |

**`unmentioned` 文案红线**：`note` 与所有贴纸 `text` 只能写「材料中未涉及，未获课堂说明，需自行判断」这类中性表述；出现「不考 / 不用 / 不必 / 无需 / 不要求 / 不重要 / 跳过 / 忽略 / 直接过 / 放弃」会被 `UNMENTIONED_WORDING` 拒绝（`details.banned` 给出命中词）。

**贴纸（1:N）**：贴纸是独立实体，不是标注字符串的属性；拖动过会带 `pos` 并置 `pinned: true`。

| 工具 | 用途 |
|---|---|
| `add_sticker` / `update_sticker` / `delete_sticker` | 单张增改删；文本软上限 200 字，超 60 字回 `warning` |
| `move_sticker` | 传 `pos` 即钉住（`pinned: true`）；传 `pos: null` 恢复自动排布 |
| `reset_sticker_layout` | 整条标注的贴纸全部回到自动排布 |
| `list_stickers` | 按书 / 标注 / 页查，返回 `layout.items` 预排位置 |

**并发（`rev` / `if_rev`）**：每条标注有 `rev`，新建为 1，每次成功写入 +1。

```
update_annotation({ annotation_id, note: "...", if_rev: 3 })
→ 成功：返回新 rev
→ 失败：{ code: "STALE_WRITE", retryable: true, retry_max: 1, retry_hint: "..." }
```

收到 `STALE_WRITE` 时的固定动作：**重新 `get_annotations` 拿最新 `rev` → 把你的修改重放到最新内容上 → 只重试 1 次**；再冲突就停下来向用户报告「有其它端在同时编辑」，不要把 `if_rev` 删掉硬覆盖。不传 `if_rev` 表示不做校验（用户单机场景），Agent 在协作会话里应当传。

**密度闸门默认豁免**：见 §7.1，P2 起默认 `off`（全豁免），不再默认拦截 box。

### 4.3 阅读器内教学交互（P5，人机协作入口）

人类用户可在阅读器里自己完成教学框全流程，Agent 与用户**写的是同一份数据**（同一 `rev` 链），因此协作时务必守 §4.2 的 `if_rev` 规则。

| 操作 | 入口 | 落库行为 |
|---|---|---|
| 新建教学框 | 顶栏 `＋教学框`；或选中正文后选区工具条的教学行 | `POST /annotations`，`type:'box'` + `quote` 锚定；选区路径先经 `readRange()` 回读 canonical quote，避免 `quote` 与 `char_start/char_end` 不一致导致 422 |
| 改程度 | 点框 → `#teach-sel-bar` 的 `[data-teach-set]` 四态按钮 | `update_annotation({ teaching })` |
| 加/改贴纸 | `#teach-sel-bar` → `add-sticker`，编辑器 `.tse-text` + tone/source | `POST /annotations/:id/stickers` / `update_sticker` |
| 转自由矩形 | 工具条「转矩形」 | `update_annotation({ loose: true, rect })`；`rect` 必带且需过 `normalizeRect()` |
| 删除 / 撤销 | 工具条「删除」；删除后 8 秒内 `Ctrl+Z` | `DELETE /annotations/:id`；撤销按原内容重建（**新 id，旧 id 不复活**） |
| 拖动贴纸 | 直接拖，落定写 `pinned:true` | `move_sticker`，恢复自动用 `reset_sticker_layout` |

快捷键总表：`Ctrl/⌘+B` 新建教学框（裸 `B` 已让给正文输入）、`Ctrl+Enter` 保存编辑器、`Ctrl+Z` 撤销删除、`Esc` 退出模式。不锁页：不遮罩、不禁用滚动/翻页/缩放。

**Agent 侧注意**：用户操作与 Agent 写入并发时，收到 `STALE_WRITE` 按 §4.2 重放一次；若用户正在编辑某元素（2 秒元素级短租约），Agent 不要强行覆盖该元素的 `pos`/文本，改写同页其它位置或等下一轮。

### 4.4 导出教学标注（P6）

- `export_annotated_pdf`：在原页面上叠加四态框线（`core` 红 2.0pt 实线 / `familiar` 深蓝 1.5pt 实线 / `skip` 灰 1.0pt 虚线 / `unmentioned` 橙 1.0pt 点线）+ 1:N 贴纸（折叠行数、tone 底色、`pinned` 标记），并在末尾追加**图例页**；返回 `stats`（各态计数）与 `legend`（图例条目）。CJK 字体随包嵌入（`@pdf-lib/fontkit`），无需系统字体。
- `export_notes`（Markdown）：按教学程度分组输出 `core / familiar / skip / unmentioned / unlabeled`，组内按页序列标注原文，贴纸以引用块附在所属标注下。
- 导出是**只读**操作：不改 `rev`、不新增/删除标注，可安全重复调用。
- 精排口径：前端只保证「贴纸互不重叠」，压框/压正文只标 `softOverlap`（服务端预排与视觉补偿的既知偏差）；需要绝对不压正文请在 daemon 侧 `placeStickers()` 接入行带信息后重排。

### 4.5 密度闸门设置项（P7）

`GET /settings` → `{ density_gate }`；`PUT /settings` body `{ density_gate: 'off'|'teaching-only'|'all' }`，成功后广播 `settings.updated`，阅读器顶栏 `#gate-select` 与他人页面同步。Agent 侧等价工具为 `get_density_gate` / `set_density_gate`。**改闸门前先征得用户同意**（属配置变更），三档语义见 §7.1。

---

## 5. 四种笔记模式（`mode`）

| mode | 触发 | 行为 |
|---|---|---|
| `self-study` | 自学 | 依据课本结构信号（标题、加粗、"临床要点"框、章末小结）+ 考纲打分 |
| `lecture` | 听课 | 转写稿/讲义归一化为书面语 → 对齐课本；命中打点，未命中找最近段落写 `margin-note`（附老师原话） |
| `exam` | 真题考点 | 按真题频次定 level：≥4 次 → L3；2~3 次 → L2；背景 → L1 |
| `supplement` | 资料补充 | 必须带来源（书名 + 页码），**无来源不允许提交** |

---

## 6. 知识点筛选（5 项标准，满足越多优先级越高）

1. 真题考过；2. 多来源重复 ≥3 次；3. 资料中被标注；4. 有手写笔记对应；5. 案例涉及。

---

## 7. 密度与文字约束（硬规则）

- 每页 `dot` 3~10 个，且被标字符 ≤ 该页字符的 20%；
- L3 每页 ≤ 3 个；
- 允许略过次要重复点；允许用 `symbol:"?"` 表达疑问（像真实学生）；
- **旁批 ≤ 80 字**，空位卡 ≤ 120 字（服务端软上限 400 字，超限会回 `warning`）；
- 禁止客套话、禁止复述原文，只写增量信息；
- 批注栏单页最多展开 6 张（渲染层限制，P1 起生效）。

### 7.1 密度自检闸门（P2 起默认豁免）

**默认档位 `off`：所有标注全豁免，不拦任何写入。** 三档取值（`off` / `teaching-only` / `all`）：

| 档位 | 行为 |
|---|---|
| `off`（默认） | 全豁免；`check_density` 仍可跑，但只作只读自检 |
| `teaching-only` | 候选自带教学程度（`teaching` 有值或 `type=box`）时不拦，其余照常校验 |
| `all` | 全部候选按阈值校验 |

读写方式：`get_density_gate` / `set_density_gate`（HTTP 侧为 `GET/PUT /settings`）；优先级 `环境变量 SHUGU_DENSITY_GATE` > `workspace.json settings.density_gate` > 默认 `off`。env 覆盖时写入会成功但不生效，返回里会注明来源。

档位为 `all` 时的阈值（`off` / `teaching-only` 命中的候选不看这些）：

| 阈值 | 常量 | 默认值 | 可覆盖 |
|---|---|---|---|
| 页字符覆盖率 | `DENSITY_MAX_RATIO` | 20%（0.2） | 环境变量 `SHUGU_DENSITY_MAX_RATIO` |
| 每页标注条数 | `PAGE_MAX_MARKS` | 10 | `SHUGU_PAGE_MAX_MARKS` |
| 每页 L3 点 | `PAGE_MAX_L3` | 3 | `SHUGU_PAGE_MAX_L3` |
| 活页纸每页张数 | `PAGE_MAX_SHEETS` | 5 | — |
| 外部检索端点 | — | 未配置（`status=skipped`） | `SHUGU_RAG_ENDPOINT`（`POST {query, topK}`，须返回带 `title` 的命中）；超时 `SHUGU_RAG_TIMEOUT_MS` 默认 8000 |

- 你的动作顺序：`batch_add_annotations` → 看返回 `results[].error.code` → 若有 `DENSITY_EXCEEDED`，**删掉次要项或降 level** 再补提，不要靠 `skip_density_gate` 硬塞；
- `skip_density_gate: true` 仅限「人已明确同意超密」的场景（如整页都是必背结论），且必须在汇报里注明哪几页被跳过；
- 章节交付前仍建议 `check_density({book_id, page_from, page_to})` 自查，`ok === false` 时先自己精简再交付；
- 自检报告看 `max_ratio_actual`（当前最高覆盖率）与 `violation_count`，不要只看单页。

### 7.2 真题模式（`exam`）细化流程（P3 起）

真题不是「猜」，每一步都要有出处，否则不允许提交：

1. **建题干池**：把用户给的真题/题库原文整理成 `题干 → 选项/答案 → 涉及考点` 三列；题目文本统一走 `search_text` 在课本里找落点，**不得凭印象定位**；
2. **算频次**：同一考点按题干去重后计数（同一道题多问算 1 次），写入频次表；
3. **定 level**（见 §5）：`≥4` → L3、`2~3` → L2、只作背景 → L1；同页 L3 上限 3 个，超了按频次从高到低留下；
4. **落标注**：`mode:"exam"`，`note` 里写「频次 + 命题角度」（例：`真题4次·考O2来源`），**不写答案原文**，避免抄书；
5. **覆盖率自检**：真题标注多为 `dot`（不占 covered_chars 之外的空间），仍需 `check_density` 确认每页 ≤12 条；
6. **交付**：附频次表（考点 / 次数 / level / 页码）+ 未能在课本定位的题号清单。

> 一页塞不下时，优先保留 L3，L2 移到相邻页的对应句子，禁止为凑数把标注堆到同一页。

### 7.3 听课打点流程（P4 起，`lecture_plan` → `lecture_apply`）

课堂录音走三步：**转写 → 归一化 → 对齐**，你只负责调用与验收，不要自己逐句猜页码。

1. **拿转写**：`lecture_plan({book_id, transcript, page_from?, page_to?, hit_min?, note_min?, max_marks_per_page?})`
   - `transcript` 直接给**文本内容**（srt / vtt / json / 纯文本自动嗅探），不要给文件路径；
   - 长录音按章节分段传：先 `page_from/page_to` 圈定本次讲授范围，能显著提速并避免跨章同句误命；
   - 返回 `plan_id` + `stats` + `drafts / missed / skipped` 摘要。**这一步不写库**。
2. **看三个数再决定**：
   - `stats.hit / weak / skipped`：`skipped` 是归一化判出的非教学句（点名、闲聊、环境杂音、时间口径），属正常，不要想办法救回来；
   - `missed` 里若大量句子的 `hint_quote` 看着明明对得上，说明阈值偏严，先降 `hit_min`（默认 0.55，改 0.50 一档一档试），不要直接手工补标注；
   - `stats.matched_weak > 0` 时，weak 条目会作为 `margin-note` 落库，交付时要单独说明「这些是旁批，需重点审」。
3. **落库**：`lecture_apply({book_id, plan_id, dry_run: true})` 先预演，看 `selected / created / rejected / rejected_by_code`
   - 拒绝**只应来自密度闸门**（`DENSITY_EXCEEDED`）。出现其他 code 属异常，停下来查明再继续；
   - 预演数字与预期一致后再 `dry_run: false`；落库一律 `status=pending`，进 §8.1 审阅流，**不得自动采纳**。
4. **交付**：`lecture_plans({book_id})` 可回看历史计划；汇报内容 = 录音时长、命中/旁批/跳过条数、落库页分布、被闸门拒收条数与原因、待审总数。

**已知边界（P4 验收实测，别当 bug 报）**：

- 对齐是**句级**的：一句老师的话只会打一个点，同一句反复讲也只算一次；`max_marks_per_page`（默认 6）限制每页最多落几条，超出部分计入 `missed`（原因仍是命中，只是被预算挡下）；
- 连续 3 句未命中会**释放页序先验**（`hint_page`），用于课上跳章；因此 `missed.hint_page` 仅供参考，不代表最终判定；
- 6 字以内的口语句、以及命中 `normalize.ts` 非教学规则的句子不参与对齐；短句（<8 字）用更严阈值（`hit_min × 1.3`），避免「空调有点冷」这类环境噪声被打点。

---

### 7.4 活页纸选址（按内容相关度，硬规则）

一张纸 = 一个知识点，落页只由「纸的内容与该书页正文的相关度」决定，**不按建纸时人碰巧停在哪页**。

1. **先定位再建纸**：把纸要讲的每条要点用 `search_text` 在书里找出落点（禁止凭印象定页，同 §2），统计每页命中条数；
2. **取命中最高页**：落纸页 = 能覆盖最多要点的该页；要点横跨多页时，纸落在「主结论所在页」，其余页对应句只留 `margin-note` 指向这张纸，不要复制整张纸；
3. **禁止堆页**：每页 5 张是硬阈值（`PAGE_MAX_SHEETS`），不是目标值。默认**每页 1 张**；同页已有纸时先考虑并入已有纸的对应小节，仍要独立成纸则落到相关度次高页；
4. **建纸后自检**：`get_loose_sheets({book_id, page})` 回读，该页纸数应 ≤2；超过 2 张视为选址失败，必须重排后再交付；
5. **引用本页正文要逐字核对**：纸内 `p` 块若写「本页正文讲的是…」，必须先用 `get_page_text` 读该页原文核对，写错定位等于误导复习；
6. **迁纸用 `update_loose_sheet` 改 `page`**，不要删了重建（会丢修订痕迹），改后同样执行第 4 条自检。

## 8. 标准交付话术（收尾必做）

1. `check_density` 自检，`ok=false` 先返工再汇报（附 `max_ratio_actual` 与违规页）；
2. `get_annotations` 读回 `total` 与 `stats`（按 status / type / mode / level 分布）；
3. `export_notes` 导出 Markdown；
4. 向用户汇报：各 level 数量、各 type 数量、失败条数与原因（区分 `ANCHOR_NOT_FOUND` / `DENSITY_EXCEEDED`）、导出文件路径。

### 8.1 审阅流约定（P3 起，人机分工）

- Agent 端**只写 `pending`**；`review_annotations({book_id, status, filter?, ids?, dry_run})` 只在用户明确说「定稿/采纳/清掉这批」时才调，且**先 `dry_run:true`** 报出 `matched` 再执行（`status` 是目标状态，`filter` 支持 page/type/level/mode/status）；
- 人端在阅读器里审：批注卡「采纳 / 驳回 / 回退」，本页可「全部采纳 / 全部驳回」（只作用于本页 pending，不会碰已定稿）；
- 驳回的标注在书页上淡化为 32% 灰度，仍可点开复查，不会消失；
- 回退用 `status:"pending"`，用于误采纳的纠正；批量回退同样支持 `ids` / `filter`。

---

## 9. 示例：一个最小可用回合

```
get_book_info   {book_id: "photosynthesis-p0"}
get_toc         {book_id: "photosynthesis-p0"}
get_chapter_text{book_id: "photosynthesis-p0", page_from: 3, page_to: 4}
batch_add_annotations {
  book_id: "photosynthesis-p0",
  annotations: [
    {quote:"著名的柳树实验", type:"dot", level:1, mode:"self-study", page:3},
    {quote:"植物只有在光照条件下才能释放氧气", type:"highlight", mode:"self-study", page:3},
    {quote:"光合作用产生的氧气全部来自水的光解", type:"dot", level:3, mode:"exam", page:3,
     note:"光反应水的光解是 O2 唯一来源，真题高频"}
  ]
}
get_annotations {book_id: "photosynthesis-p0"}
export_notes    {book_id: "photosynthesis-p0"}
```
*（内容由AI生成，仅供参考）*
*（内容由AI生成，仅供参考）*
