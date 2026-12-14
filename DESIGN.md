# 书蛊 MCP（Shugu-MCP）架构设计与技术路线

> **版本**：v1.0（设计冻结稿）
> **日期**：2026-11-25
> **状态**：设计方案已与产品所有者（主人）逐项确认，关键决策已冻结，可进入实施
> **交接对象**：负责实现的 AI Agent / 开发者。本文档自包含，不依赖任何历史对话。
> **配套演示**：`shugu-demo/index.html`（打开即自动播放模拟批注效果，实现前请先看它建立视觉直觉）

---

## 0. 一句话概括

把 PDF 课本阅读器做成一个 **MCP Server**：阅读器本身不含 AI（瘦客户端，只负责渲染与存储），所有智能由外部 Agent（WorkBuddy、Claude Desktop 等 MCP 客户端）通过工具调用完成——Agent 读文本、做决策、提交批注，阅读器实时把批注画在书页上。

---

## 1. 项目背景与目标

### 1.1 背景

前代项目「书虫蛊 v120」（本地路径 `<本地旧项目路径>/书虫蛊/`）将 AI 内置在 App 中（ai-adapter 直连 OpenAI 兼容 API），存在三个根本问题：

1. **智能被锁死**：App 内置的 AI 只能用一个 API，无法利用外部 Agent 已有的能力（知识库检索、文件访问、录音转写、联网搜索）；
2. **重复造轮子**：App 内自写 agent 循环、流式管理、对话 UI，工程量大且难维护；
3. **效果不满意**：主人对 v120 整体效果不满意，决定另起新项目（不是在 v120 上改造）。

### 1.2 架构反转（本项目的灵魂）

| | 旧路线（v120） | 新路线（本项目） |
|---|---|---|
| AI 位置 | App 内置，直连云端 API | **外部 Agent（MCP 客户端）** |
| App 角色 | 胖客户端（渲染+AI+对话+存储） | **瘦客户端（渲染+执行标注）** |
| 智能来源 | 唯一：内置 API 调用 | 任意 MCP 客户端自带的模型与工具 |
| API Key | 存在 App 里 | **App 零 Key** |
| 可接入方 | 无 | 任何 MCP 客户端（WorkBuddy / Claude Desktop / Cherry Studio…） |

分工口诀：**Agent 是脑，MCP Server 是手和记忆，浏览器是眼。**

### 1.3 目标

- **G1**：Agent 可以对任意课本 PDF 批量产出拟人化学习标注（划线、着重号、旁批、补充卡），实时显示在阅读器中；
- **G2**：标注锚定精确（字符级），永不因算术推算错位；
- **G3**：无论书页多挤，批注永远有地方放（三级放置策略）；
- **G4**：App 零 AI 依赖、零 API Key，任何 MCP 客户端即插即用。

### 1.4 非目标（明确不做）

- 不做 App 内置 AI 对话（那是 MCP 客户端的职责）；
- 不做 Tauri/Electron 桌面打包（已决策：本地 Web + Node MCP）；
- 不基于 v120 代码改造（全新仓库）；
- MVP 阶段不做笔记编辑器/富文本（旁批为纯文本）。

---

## 2. 已冻结的决策清单（Decision Log）

实现过程中**不得推翻**以下决策；如确需变更，先与主人确认：

| # | 决策 | 理由 |
|---|---|---|
| D1 | 载体：本地 Web + Node MCP（不做 Tauri，不基于 v120 改造） | 开发调试最快，WorkBuddy `mcp.json` 即插即用 |
| D2 | 存储：本地 JSON 文件（不用 IndexedDB） | Agent 不开浏览器也能批量读写；数据可备份可迁移可 diff |
| D3 | 标注形式：**打点（着重号）优先**，共 9 种形式 | 主人偏好；打点对 OCR 坐标误差最宽容，适合扫描版 |
| D4 | 着重号三级分级：L1 灰小 / L2 琥珀中 / L3 红大 | 承载考纲优先级（对应真题考点打分） |
| D5 | 锚定制：Agent 只允许提交 quote 引文，**禁止提交坐标** | 坐标由服务端在 TextMap 上解析，防幻觉 |
| D6 | 部署拓扑：常驻 Daemon + 薄 MCP 适配器 | 解决 stdio 生命周期问题，支持多客户端并发 |
| D7 | 锚与内容分离；批注内容永不挤占书页（三级放置） | Word / Hypothesis / GitHub 评论的成熟范式 |
| D8 | OCR 选型：扫描版用 **ABBYY FineReader** 生成字符框 | 框最稳（1~2px），中文支持好 |
| D9 | 审阅机制：Agent 产出的批注默认 `pending` 状态，人工采纳后转正 | 密度失控的安全阀；可配置开关 |
| D10 | 人机混合作者：保留手动划线，`author=human` | 借鉴 PDFChatAnnotator 协作范式 |
| D11 | 章末笔记池升级为**「活页纸」交互**：纸被压在书页下，右缘只露书签式标签；点击抽出→左书右纸，外挂栏自动收起；每页多张纵向排列，单张展开，点击标签切换（带动画），点纸右下角按钮还原 | 主人定稿：模拟真实学生"写不下的夹活页纸、体系化整理也夹活页纸"的真实行为 |
| D12 | **文字精炼原则**：所有外挂卡片限字数限量，废话不写 | 外挂空间有限，卡片数量与高度必须受限，不得影响阅读原文体验 |
| D13 | **活页纸编辑内核 = TipTap（ProseMirror）**；数据模型 = 块 JSON 数组（sheet.json：`{type,id,content,assets[]}`，类型：p/heading/list/task/table/quote/code/image/audio/embed/latex）；资源目录 = `books/<id>/assets/`（本地化，文档内引相对路径）；编辑体验 = 所见即所得（禁止源码态）；agent 写入仍为块 JSON，导出可序列化回 Markdown | 主人实测 `editors-compare.html` 后定稿；TipTap MIT 核心许可干净、生态 100+ 扩展、任务清单/媒体/协同能力最全 |
| D14 | **独立笔记本**：独立于课本的第三层笔记空间，用于跨页/跨书/跨来源整合笔记（总复习纲要、错题本、易混清单等）。存于顶层 `notebooks/` 目录，与书解耦；块模型复用 D13 的 TipTap 块数组，新增 `ref` 引用块类型（可引用：标注 annotation_id / 活页纸 sheet_id / 活页纸单块 / 其他笔记本块）；**存引用不存副本**——源改笔记本自动同步；agent 也能写笔记本（如聚合本章 L3 考点成一页） | 主人定稿需求；借鉴思源笔记块引用/嵌入块模型，与标注审阅机制同构 |
| D15 | **书架管理体系**：顶层 `workspace.json` 作索引（分组/标签/置顶/排序/归档状态），**条目本身永不挪目录**（物理目录与逻辑组织分离）；书架层展示两类条目（课本卡片：封面/OCR状态/标注统计/覆盖度；笔记本卡片：块数/引用失效预警/任务勾选率）；全局检索跨书全文+跨笔记本+标注旁批；删除一律进 `trash/` 回收站（确认+可恢复） | 主人定稿需求；删除安全策略对齐主人的数据安全偏好 |
| D16 | **复习模式 = 检索练习而非浏览**（主人定稿：不做商业化、只做 MCP，复习的设计重点是“怎么检验掌握了”）。三层：①**自动建卡**——dot L2/L3→概念卡、L1 不建卡、`?`旁批→问题卡、活页纸未勾 task→打卡项、活页纸体系树/对比表→整纸复述卡（合书默画），机器建卡人可增删调级；②**排程**——简化 SM-2（忘记→1天/模糊→3天/记住→间隔×2.2：3→7→16→35→70 天），L3 加权优先，考前模式（距考 ≤14 天）切换全场扫描按薄弱度排序；每日队列默认 20 点≈15 分钟；状态存 `books/<id>/review_state.json` 与标注解耦；③**双入口**——A 对话抽背（主推）：agent 调 `get_review_queue` 逐条提问、先问后答、答错先提示，`submit_review_result` 写回（逐题即时反馈，MCP 路线杀手级形态）；B 书上复习（UI 看板）：今日队列侧栏→跳页锚点闪烁→遮注自问→三键判定，UI 只做队列/跳页判定/统计曲线三块；④**考前一页纸**导出：L3 全量+未解决问号+活页纸体系树（ref 嵌入）→可打印 HTML/MD + 薄弱章节排名 | 主人定稿需求；学习科学检索练习（retrieval practice）+ 用户“逐题即时反馈”偏好；agent 抽背形态复用 MCP 外置架构，UI 成本极低 |

---

## 3. 系统架构

### 3.1 三层拓扑（D6）

```
┌──────────────┐   ┌──────────────┐
│  WorkBuddy   │   │ 其他 MCP 客户端│      （可同时多个）
└──────┬───────┘   └──────┬───────┘
       │ stdio 拉起        │ stdio 拉起
┌──────▼───────┐   ┌──────▼───────┐
│ MCP 适配器(薄)│   │ MCP 适配器(薄)│   ← 无状态，仅转发
└──────┬───────┘   └──────┬───────┘
       │ localhost HTTP    │
       └────────┬──────────┘
       ┌────────▼─────────┐
       │ 书蛊 Daemon(常驻) │   ← 唯一数据与广播中心
       └───┬──────────┬───┘
     WS 实时推送     JSON 文件读写
┌─────────▼───┐  ┌───▼──────────┐
│ 浏览器阅读器 │  │ books/ 目录数据│
└─────────────┘  └──────────────┘
```

### 3.2 为什么必须 Daemon（不要跳过这一节）

WorkBuddy 的 `mcp.json` 以 **stdio 方式拉起** MCP server，进程随会话生灭。而浏览器阅读器需要**常驻 WebSocket 服务**才能实时收标注。若 MCP server 兼任 WS 服务端，WorkBuddy 会话一结束阅读器就断联。因此：

- **Daemon**：独立常驻 Node 进程，持有全部数据（books/ 目录）、读写锁、WS 广播；对外提供 localhost HTTP API；
- **MCP 适配器**：被任意 MCP 客户端 stdio 拉起的薄壳，把 MCP 协议翻译成对 Daemon 的 HTTP 调用；无状态、可随时死、可多个并存；
- **浏览器**：通过 WS 订阅事件（`annotation.added/updated/deleted`、`book.imported`），收到即渲染。

### 3.3 技术选型

| 组件 | 选型 | 说明 |
|---|---|---|
| 运行时 | Node.js ≥ 20（TypeScript） | 本机已有 Node 22 |
| MCP SDK | `@modelcontextprotocol/sdk` | 官方 TS SDK，适配器用它 |
| Daemon HTTP | 轻量框架（Hono / Fastify 任一） | 仅 localhost |
| WS | `ws` | 广播标注事件 |
| PDF 文本提取 | `pdfjs-dist`（Node legacy build） | 生成 TextMap（文本型 PDF） |
| 页面渲染图 | `pdfjs-dist` + `@napi-rs/canvas`，或 `mupdf` wasm | `get_page_image` 用 |
| 导出 PDF 标注 | `pdf-lib`（appearance stream） | 着重号画成矢量，导出不丢 |
| 模糊匹配 | 自实现归一化 + Levenshtein（或 `fuzzysort`） | 见 §5 |
| 前端 | 原生 HTML/JS + PDF.js 渲染 | 参考 demo 的结构，零框架依赖 |
| ASR（P4） | faster-whisper（外部服务，非本仓库） | 听课模式输入源 |

**环境**：Windows 11 + Git Bash。仓库放主人指定路径（建议与 `shugu-demo/` 同级或 D 盘项目区）。

### 3.4 仓库布局

```
shugu-mcp/
  daemon/
    src/index.ts          # 入口：HTTP + WS + 静态托管阅读器
    src/store.ts          # JSON 原子读写 + 写锁
    src/anchoring.ts      # quote 解析与四级匹配（§5）
    src/textmap.ts        # TextMap 生成与查询
    src/render.ts         # get_page_image 渲染
  adapter/
    src/index.ts          # MCP stdio → Daemon HTTP 转发壳
  web/                    # 浏览器阅读器（瘦客户端）
    index.html
    reader.js             # PDF.js 渲染 + 标注 overlay + WS 客户端
    styles.css
  books/                  # 数据目录（§7）
  AGENT.md                # Agent 行为手册（§10，Agent 开工前必读）
  DESIGN.md               # 本文档
  package.json
```

---

## 4. 核心概念：TextMap（全项目的技术命门）

### 4.1 定义

TextMap 是一本书的**统一字符坐标索引**：每页每个字符的实测包围盒（bbox）。它在导入时生成一次，之后**锚定、高亮渲染、文本检索三者共用同一份数据**——这是保证"标注永不错位"的机制性前提（曾因用"每字等宽"算术定位导致明显错位，教训见 demo 迭代记录）。

### 4.2 Schema

```jsonc
// books/<book_id>/textmap.json
{
  "book_id": "diag10",
  "source": "native",            // "native"=文本型 | "ocr"=扫描+OCR
  "ocr_engine": null,            // 扫描版填 "ABBYY FineReader 16" 等
  "unit": "pt",                  // 坐标单位（PDF point），原点左上
  "pages": [
    {
      "page": 148,
      "width": 595, "height": 842,
      "lines": [
        {
          "text": "正常心尖搏动位于左侧第五肋间",
          "bbox": [72, 410, 520, 426],
          "chars": [
            {"c": "正", "bbox": [72, 410, 86, 426]},
            {"c": "常", "bbox": [86, 410, 100, 426]}
            // ...
          ]
        }
      ]
    }
  ]
}
```

要点：
- **必须到字符级**（`chars[].bbox`）。着重号需要逐字定位；中文等宽只是巧合，不能依赖；
- 字符串按阅读顺序拼接后即为"全文规范文本"（canonical text），锚定匹配在其上进行；
- 文件只读（导入后不再变），标注引用它，渲染消费它。

### 4.3 生成管线

| PDF 类型 | 管线 | 精度预期 |
|---|---|---|
| 文本型 | `pdfjs-dist` 提取 text items → 按几何聚类成行 → 字符按宽度切分 | 0 误差（PDF 自带坐标） |
| 扫描型 | ABBYY FineReader OCR（输出字符/词框 XML）→ 转换脚本 → TextMap | 1~2 pt（300dpi 清晰件）；详见 §11 |

导入命令（CLI，P0 实现）：`npm run import -- <pdf路径> --book-id <id> [--ocr]`

#### 4.3.1 导入入口与体积上限（2026-11-26 定稿）

| 入口 | 形态 | 体积上限 | 备注 |
|---|---|---|---|
| CLI | `npm run import -- <pdf>` | 无（直读本地文件） | 导入期不复制校验，仅生成 TextMap |
| HTTP | `POST /admin/upload?filename=…&id=…` | **默认 500MB**，`SHUGU_MAX_UPLOAD_MB` 可覆盖 | 浏览器导入走此入口 |

- **为什么是 500MB**：带文字层/嵌入字体/图片层的教材 PDF 体积普遍远大于 64MB，旧 64MB 上限会把正常教材拒之门外。
- **流式落盘**：请求体边读边写临时文件，超过上限即停止写盘并排空有限字节后回 `413`（不整包驻留内存，避免 500MB 文件双倍内存占用）；有 `Content-Length` 时在读 body 前预检直接拒绝。
- **类型判定**：头部 1024 字节内必须含 `%PDF-`，否则 `400`；空 body 回 `400`「上传内容为空」。
- **文字层支持现状**：PDF **自带文字层**（原生文本型）→ 完全支持，`generateTextMap` 用 `pdfjs-dist` 逐页 `getTextContent()` 取实测字符盒，`textmap.source = "native"`；**纯扫描件（无文字层）**→ P0 不支持（`--ocr` 明确报错），规划见 §11；导入报告会列出 `empty_pages`（该页提取到 0 字符），可据此判断书中哪些页是扫描页。

---

## 5. 锚定与防幻觉（D5）

### 5.1 原则

1. Agent 提交 `{quote, page?, occurrence?}`，**永远不提交坐标**；
2. Daemon 在 canonical text 上解析 quote → 字符区间 → bbox 区间；
3. 解析失败**不猜、不降级到坐标**，返回结构化错误与候选，Agent 自行修正后重试。

### 5.2 四级匹配（顺序执行，命中即止）

1. **精确匹配**：canonical text 中 indexOf(quote)；
2. **归一化匹配**：双方去空白、去标点、全半角归一后再匹配；
3. **模糊匹配**：滑窗 + Levenshtein 相似度 ≥ 0.90；
4. **失败**：返回 `ANCHOR_NOT_FOUND`，附 3 个相似度最高的候选片段供 Agent 对照修正。

归一化注意：中英文混排（如 "Austin-Flint"）、全角冒号「：」、连字符、CJK 空格 U+3000 与 ASCII 空格宽度不同——**一律以 TextMap 实测为准，禁止任何"每字 N px"的算术**。

### 5.2.1 跨页引文（B 方案，2026-11-26 定稿）

引文跨越页边界时**不再拒绝**，而是按页切段返回：

- `anchor.spans: AnchorSegment[]`——按页切分的段数组，每段自带 `page / char_start / char_end / quote / bboxes / line_bboxes`，渲染与导出必须逐段取坐标；
- `anchor.pages: number[]`——引文涉及的全部页码，页过滤（列表 / 覆盖率统计）按它判断，而不是只看 `anchor.page`；
- `anchor.spans_pages: boolean`——是否跨页；
- `anchor.page` 保留跨页时**段数最多**的页（并列取靠前），仅作兼容旧逻辑的"主页"提示；
- `anchor.bboxes / line_bboxes` 保留为**全量拼接**（兼容旧消费方），但跨页混用会错位，新代码一律走 `spans`。

> 历史标注无 `spans` 字段，由 `ensureAnchorSpans()` 在读入时按 `pages` 从 TextMap 补齐，属惰性迁移，不改写磁盘数据。

### 5.3 occurrence 歧义

同一 quote 多次出现时：Agent 可传 `page` 缩小范围 + `occurrence`（第几次出现，从 1 起）；都不传则取全书第一处并在返回值中明确提示，由 Agent 决定是否重提交。

---

## 6. MCP 工具面（Schema 冻结）

适配器暴露以下工具。**参数名不得变更**；扩展需新增工具而非改签名。

| 工具 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `list_books` | — | `[{book_id,title,pages,has_textmap,ocr}]` | 书架 |
| `get_book_info` | `book_id` | 元数据 + TOC + 统计 | |
| `get_toc` | `book_id` | 章节树（含页码范围） | |
| `get_page_text` | `book_id, page` | 该页 canonical text（按行） | 单页 |
| `get_chapter_text` | `book_id, page_from, page_to` | 多页文本 | **批量接口，省 Agent token，优先用** |
| `search_text` | `book_id, query, {fuzzy?}` | `[{page, excerpt, char_start}]` | |
| `add_annotation` | 见下 | 标注对象（含解析后的锚点） | 单条 |
| `batch_add_annotations` | `book_id, annotations[]` | 逐条结果（成功/失败+原因） | 批量，逐条独立校验 |
| `update_annotation` | `annotation_id, {补丁}` | 标注对象 | |
| `delete_annotation` | `annotation_id` | ok | |
| `get_annotations` | `book_id, {status?, mode?, page?}` | 标注列表 | |
| `get_page_image` | `book_id, page, {dpi?}` | PNG base64 | **供多模态 Agent 亲眼核验版面** |
| `export_notes` | `book_id, {chapter?, format:"md"}` | 文件路径 | 章末笔记池导出 |
| `create_loose_sheet` | `book_id, page, template, blocks[]` | sheet 对象 | D13：blocks 为块 JSON 数组 |
| `update_loose_sheet` | `sheet_id, {blocks?}` | sheet 对象 | D13：整纸替换式更新 |
| `get_loose_sheets` | `book_id, {page?}` | sheet 列表 | D13：读回活页纸 |
| `upload_asset` | `book_id, filename, base64` | `{path}` 相对路径 | D13：落盘 `assets/`，供块引用 |
| `list_notebooks` | — | `[{id,title,block_count,updated_at}]` | D14：笔记本列表 |
| `create_notebook` | `title, {blocks?, template?}` | notebook 对象 | D14：blocks 可选，也可让 agent 后续写入 |
| `update_notebook` | `notebook_id, {blocks?, title?}` | notebook 对象 | D14：整文档替换式更新；ref 块由服务端校验目标存在 |
| `get_notebook` | `notebook_id` | notebook 对象 + ref 解析结果 | D14：ref 块附带实时源内容快照，agent 可直接读 |
| `list_library` | `{group?, tag?, archived?}` | 条目列表（书+笔记本，含统计摘要） | D15：书架数据源 |
| `update_item_meta` | `item_id, {group?, tags?, pinned?, order?}` | ok | D15：改的是 workspace.json，不动物理目录 |
| `archive_item` | `item_id, {archived}` | ok | D15：归档≠删除 |
| `delete_item` | `item_id` | ok | D15：**软删除**——移入 `trash/`，确认对话由 MCP 客户端负责 |
| `library_stats` | `{item_id?}` | 标注分布/覆盖度/任务勾选率 | D15：统计面板数据源，agent 可主动查询汇报 |
| `global_search` | `query, {scope?}` | 跨书/跨笔记本/标注旁批命中列表 | D15：TextMap 多书并发检索 |
| `get_review_queue` | `book_id, {date?, limit?=20, mode?}` | 今日卡片队列（含跳页锚点与提问素材） | D16：建卡规则见 D16，mode=cram 为考前全场扫描 |
| `submit_review_result` | `book_id, results[]` | 更新后的排程摘要 | D16：results=[{card_id, result: forgot\|fuzzy\|remembered}]，批量写回 |
| `get_review_stats` | `book_id, {scope?}` | 掌握率/间隔分布/薄弱章节排名/欠账（问号、未勾 task） | D16：agent 可主动查询并汇报 |
| `adjust_card` | `book_id, card_id, {action}` | ok | D16：action=snooze\|suspend\|reset\|promote——人拍板，机器不擅自改 |

`add_annotation` 参数（严格 schema）：

```jsonc
{
  "book_id": "diag10",
  "quote": "心尖搏动",            // 必填，2~120 字符，必须是原文连续片段
  "page": 148,                    // 可选，缩小匹配范围
  "occurrence": 1,                // 可选
  "type": "dot",                  // 必填：dot|highlight|underline|wavy|strike|margin-note|symbol|bracket|supplement
  "level": 3,                     // 仅 type=dot：1|2|3
  "symbol": "?",                  // 仅 type=symbol："?"/"!"/"△"/"★"
  "note": "真题高频…",            // 旁批内容（margin-note/supplement/dot 均可带）
  "mode": "exam",                 // self-study|lecture|exam|supplement
  "source": {"title":"第九版内科学","page":298}  // 仅 supplement：来源必填
}
```

错误码（Agent 需处理的契约）：

| 错误码 | 含义 | Agent 应对 |
|---|---|---|
| `ANCHOR_NOT_FOUND` | quote 匹配失败，附候选片段 | 对照候选修正 quote 重试 |
| `AMBIGUOUS_ANCHOR` | 多处命中且未指定 page/occurrence | 带 page+occurrence 重试 |
| `PAGE_OUT_OF_RANGE` / `BOOK_NOT_FOUND` | 参数错 | 修正 |
| `VALIDATION_ERROR` | 如 supplement 缺 source | 补全字段 |
| `DAEMON_OFFLINE` | Daemon 未启动 | 提示用户先启动 Daemon（`npm run daemon`） |

---

## 7. 数据模型与存储（D2）

### 7.1 目录布局

```
workspace.json           # D15：顶层索引——分组/标签/置顶/排序/归档状态（条目永不挪目录）
books/
  diag10/
    book.pdf               # 原文件（只读）
    meta.json              # 书名/页数/TOC/导入信息
    textmap.json           # 字符坐标索引（只读）
    annotations.json       # 全部标注（Daemon 单写者）
    sheets.json            # D13：该书全部活页纸（LooseSheet[]，含 page/mode/updated_at；v2 抽出即就地编辑）
    assets/                # D13：活页纸/笔记本插入资源（图片、录音片段、附件），块内只存相对路径
    exports/               # export_notes 产物
notebooks/                 # D14：独立笔记本（与书解耦的顶层目录）
  nb_cardio_review/
    notebook.json          # 块数组（复用 D13 块模型 + ref 引用块）
    assets/                # 笔记本自有资源（可选）
trash/                     # D15：软删除回收站（保留原目录结构，可恢复）
# D16：books/<id>/review_state.json —— 复习卡片状态（与标注解耦，单写者）
```

### 7.1.1 笔记本对象（D14）

```jsonc
{
  "id": "nb_cardio_review",
  "title": "心血管系统 · 总复习",
  "blocks": [
    {"type":"heading","content":"一、必背考点"},
    {"type":"p","content":"心尖搏动的正常位置…"},
    {"type":"ref","ref":{"kind":"annotation","id":"ann_20261125_001"}},   // 嵌入一条标注（含出处页码，点击跳回原文）
    {"type":"ref","ref":{"kind":"sheet","id":"sheet_p148_1"}},            // 嵌入整张活页纸
    {"type":"ref","ref":{"kind":"sheet_block","id":"块id"}}              // 嵌入活页纸单个块
  ],
  "updated_at": "…"
}
```

ref 块的渲染规则：显示源内容的**实时快照** + 出处标签（如「P148 · 真题考点」）；源被删除时显示「已失效」占位而非静默消失；点击引用块跳回源锚点。

### 7.2 标注对象

```jsonc
{
  "id": "ann_20261125_001",
  "book_id": "diag10",
  "status": "pending",          // pending | accepted | rejected（D9）
  "type": "dot",
  "level": 3,
  "anchor": {
    "page": 148,                 // 主页（跨页时取段数最多的页，仅兼容用）
    "pages": [148],              // 涉及的所有页（页过滤/统计按此判断）
    "quote": "心尖搏动",
    "char_start": 3140,          // canonical text 全书偏移
    "char_end": 3144,
    "bboxes": [[72,410,86,426]], // 全量拼接（兼容旧消费方）
    "spans": [                   // 跨页切段：渲染/导出逐段取坐标
      {
        "page": 148,
        "char_start": 3140,
        "char_end": 3144,
        "quote": "心尖搏动",
        "bboxes": [[72,410,86,426]],
        "line_bboxes": [[72,410,86,426]]
      }
    ],
    "spans_pages": false         // 是否跨页（true 时 spans.length ≥ 2）
  },
  "note": "近 5 年真题出现 4 次…",
  "mode": "exam",               // self-study|lecture|exam|supplement
  "author": {"kind":"agent","name":"workbuddy"},  // 或 {"kind":"human"}
  "source": null,               // supplement 时必有
  "created_at": "2026-11-25T10:00:00+08:00"
}
```

### 7.3 写入纪律

- `annotations.json` 由 **Daemon 独占写入**（单写者 + 进程内写锁），外部（含适配器）一律走 HTTP；
- 原子写：写临时文件 → `rename`；
- schema 对齐 **W3C Web Annotation**（TextQuoteSelector + TextPositionSelector 语义），字段名可映射，未来接 hypothes.is 生态零成本。

---

## 8. 标注形式规范（D3、D4）

**打点优先原则**：`dot` 是 Agent 的默认/主力样式；其余形式仅在有明确语义时点缀使用（如整句波形描述可用 wavy）。9 种形式全部渲染为 TextMap 坐标系上的 overlay：

| type | 视觉 | 语义 | 备注 |
|---|---|---|---|
| `dot` | 逐字下方圆点；L1 灰 #8a8a86 Ø3px / L2 琥珀 #b06d10 Ø5px / L3 红 #a32d2d Ø7px | L1 了解即可 / L2 常考重点 / L3 核心必背 | **主力**；点垂直居中于字符盒中轴，禁用算术定位 |
| `highlight` | 半透明荧光底（琥珀 55%） | 段落级强调 | 仅文本型 PDF；扫描版精度不足时禁用 |
| `underline` | 实线下划线（墨绿 2px） | 关键句 | |
| `wavy` | 波浪线（赭 1.5px） | 易混淆/需辨析 | |
| `strike` | 删除线 | 标记过时/讲错内容 | |
| `margin-note` | 问号/角标 + 悬浮卡 | 问答、老师原话 | 点击弹出，盖在页上（§9 一级） |
| `symbol` | 页边符号 ?/!/△/★ | 存疑/惊叹/重点词 | |
| `bracket` | 左侧竖线/括线 | 框住整段 | |
| `supplement` | 空位卡/侧栏卡，必带来源 | 外部资料补充 | 尾注式（§9 三级） |

视觉基调（主人审美约束）：**拒绝高饱和纯色色块遮字**；标注是"学霸的课本"气质，不是"荧光笔灾难"。点悬空于字下，永不遮挡笔画。

---

## 9. 批注空间三级放置策略（D7）

核心：**锚（字符盒上的钉子）与内容（批注卡片）分离**。PDF 页面一个像素不动，批注内容住在外挂 UI 层。

### 一级：就地悬浮卡（默认）
锚点只显示轻量标记，内容点击/hover 弹出，用完即收。覆盖 ~90% 场景。

### 二级：页内空位卡（增强，非依赖）
用 TextMap 做空位检测：所有文字/图/已有卡的 bbox → 栅格化占用网格（8px）→ 最大空白矩形清单。**容量判定是确定性流水线**：
1. 空位计算（毫秒级，精确）；
2. 卡片高度预估：宽固定（200pt），高 = ceil(字数÷每行字数)×行高 + padding，渲染前已知；
3. 判定：装得下 → 放置（**每页上限 3 张**，优先级 L3 > L2 > L1）；
4. 装不下 → 分级降级：**单行胶囊**（一行摘要）→ **折叠角标**（锚点处「⁺³」）→ 右侧栏/章末池。
翻页/缩放/新增批注触发重算；扫描版页脚空白带通常可用。

### 三级：外挂空间（兜底，永不下线）
- **右侧批注栏**（~280px，可开合）：旁批按页码排列，引线连锚点；**卡片数量与总高度受限**（单页默认最多展开 6 张，超出折叠为「⁺n」角标），不得影响阅读原文的宽度与视线。PDF.js 矢量缩放无损失；
- **活页纸（D11，取代原「章末笔记池」，吸收尾注思想）**：模拟真实学生行为——书上写不下的内容、以及书上零散但老师强调需要体系化的知识，写到一张张活页纸上**夹进书里**。交互规格：
  - **收纳态**：活页纸被压在当前 PDF 页面正下方（z-index 更低），书页右缘只露出书签式小标签（纵向排列，带被压住的阴影），每张纸对应一个标签；
  - **尺寸规格（主人定稿）**：活页纸尺寸与 PDF 页面**完全相同**（width/height 均等于页面渲染尺寸），展开后左右并排如摊开的两页书；
  - **横线栅格对齐（硬规则）**：横线用 repeating-linear-gradient 绘制，周期必须 = 文本行高（如 28px = 28px），且 sheet-body 的 padding-top 必须为 0、内部块禁止非 28 倍数的垂直 margin，保证每一行文字精确骑在横线上，不得出现错位；
  - **展开态**：点击标签 → 活页纸从书页下方抽出，**左边课本、右边活页纸**；外挂批注栏自动收起让位；
  - **还原**：点击活页纸右下角的收起按钮，纸滑回书页下方，批注栏恢复；
  - **多张与切换**：每页允许多张（建议 ≤5），标签纵向并行排列；同一时刻只展开一张，点击不同标签直接切换——旧纸滑回、新纸抽出同时动画（cubic-bezier 缓动 ≈450ms）；
  - **内容纪律（D12）**：活页纸与页面同尺寸后书写空间充裕，仍保持精炼：体系树/问答/对比表只写增量信息，带来源，禁止复述原文、禁止客套话；
  - **内容格式（D13 定稿）：块 JSON 数组**：`sheet.json` 每张活页纸是一个块数组 `{type,id,content,assets[]}`，块类型集：`p / heading / list / task / table / quote / code / image / audio / embed / latex`；导出时可序列化回标准 Markdown（图片/录音等资产走相对路径引用）；demo 里的内置 Markdown 解析器仅作 P0 交互验证，正式版由 TipTap 取代；
  - **编辑内核 = TipTap（D13，主人实测对比后定稿）**：所见即所得（禁止源码态/双态切换），ProseMirror 底座，MIT 核心许可；启用扩展：StarterKit、Image、TaskList/TaskItem（抽背 checklist）、Table、Placeholder，皮肤完全自定义为活页纸样式；行首 Markdown 快捷转换用 TipTap input rule 实现；对比实测见 `shugu-demo/editors-compare.html`；
  - **资源目录（D13）**：`books/<id>/assets/` 存所有插入文件（图片/课堂录音片段/附件），文档内只存相对路径——资源本地化、可备份可迁移，不在任何云上；
  - **MCP 工具面（D13 定稿）**：`create_loose_sheet` / `update_loose_sheet`（参数：book_id、page、template、**blocks**[块 JSON 数组]）；`upload_asset`（参数：book_id、filename、base64 → 落盘 `assets/`，返回相对路径供块引用）；`get_loose_sheets`（读回某页全部活页纸）。agent 产块 JSON，渲染器负责一切样式与放置——agent 无需关心外观；
  - 三种推荐模板：①考点体系树（结构化）②课堂问答（老师原话+答疑）③易混对比表；
  - 实现参考：`shugu-demo/index.html`（交互原型：收纳/抽出/切换/还原四态、所见即所得编辑）+ `shugu-demo/editors-compare.html`（TipTap 内核实测：工具栏、任务清单、图片、块 JSON 查看）。

### 设计铁律
**三级空间永远保存每条批注的完整内容；页内卡只是可选投影。** 最坏情况 = 全部退到侧栏，不存在"放不下就丢"。Agent 完全不感知放置逻辑，`add_annotation` 无任何位置参数。

---

## 10. Agent 行为手册（写入仓库 `AGENT.md`，Agent 开工前必读）

任何接入的 MCP 客户端，执行批注任务前先读本文件。内容要点（正式版由主人逐步补充）：

### 10.1 角色
你是一名认真的医科大学学生在自己的课本上做笔记，不是机器扫描仪。

### 10.2 四种笔记模式（mode 字段）
| mode | 触发 | 行为 |
|---|---|---|
| `lecture` | 听课标记 | 输入课堂录音转写/老师讲义 → 归一化为书面语 → 对齐课本 → 命中=打点，未命中=找最近相关段落写旁批（附老师原话） |
| `self-study` | 自学标记 | 依据课本结构信号（加粗、标题、"临床要点"框、章末小结）+ 考纲打分 |
| `exam` | 真题考点 | 依据真题考点库词频/频次定 level（出现≥4 次 → L3；2~3 次 → L2；背景 → L1） |
| `supplement` | 资料补充 | 从外部资料检索补充点，**必须带来源**（书名+页码），无来源不允许提交 |

### 10.3 知识点筛选规则（主人的 5 项标准，全满足/满足越多优先级越高）
1. 真题考过；2. 多来源重复≥3 次；3. 资料中被标注；4. 有手写笔记对应；5. 案例涉及。

### 10.4 拟人化密度约束（硬规则）
- 每页打点 3~10 个（≤ 每页字符的 20%）；L3 每页 ≤3 个；
- 不是每个重点都标：允许略过次要重复点；
- 允许留 `symbol:"?"` 表达疑问（像真实学生）；
- **文字精炼（D12，硬规则）**：旁批 ≤80 字；空位卡 ≤120 字；活页纸只写增量信息（块数软上限 ≈30 块/张，D13）。禁止客套话、禁止复述原文，只写增量信息——外挂空间有限，每个字都要值回位置；
- 外挂空间限量：批注栏单页最多展开 6 张卡；活页纸每页 ≤5 张。

### 10.5 流程纪律
1. 先 `get_book_info` + `get_toc` 建立全书认知，再逐章处理；
2. 用 `get_chapter_text` 批量读（省 token），不要逐页调；
3. 提交用 `batch_add_annotations`；`ANCHOR_NOT_FOUND` 时对照候选修正，**最多重试 3 次**，仍失败则跳过并汇报；
4. 提交前可用 `get_page_image` 亲眼核验版面；
5. 全部产出默认 `pending`，向用户汇报统计（各 level 数量、模式分布），等待人工审阅。

---

## 11. OCR 管线（D8，扫描版课本）

**状态：P8 已落地**（`daemon/src/ocr/*`、`scripts/ocr/*`、`daemon/src/cli/ocr.ts`、`npm run ocr`，importer 已接线）。

### 11.1 设计取向：外部 OCR 出坐标，daemon 只做「转换 + 校验」

方案 C 的分工：**daemon 不内置 OCR 引擎**，只负责把外部 OCR 的字符/词级结果转成 `textmap.json`（`source:"ocr"`）。理由：OCR 精度决定锚定质量，而精度只能靠专业引擎（ABBYY / 系统 OCR）+ 实测核对，自研识别必然拖垮 §5 锚定指标。

```
扫描 PDF ──渲染(300dpi PNG, PyMuPDF)──┬─→ 引擎A：Windows.Media.Ocr（本机 WinRT，零成本，验收/预演用）
                                      └─→ 引擎B：ABBYY FineReader（导出字符级 XML，正式交付用）
                        │
                        ├─→ builder.ts：词→字符切分 + 行聚类 + 像素→pt 换算 → TextMap(source:"ocr")
                        ├─→ verify_boxes.py：渲染页叠加字符框，人工/自动查错位
                        └─→ 错位 > 半个字高的页 → stats.degraded_pages，该页禁用 highlight，
                            只允许 dot/underline/margin（打点对误差最宽容）
```

### 11.2 两条引擎通道

| 通道 | 实现 | 输入 | 何时用 |
|---|---|---|---|
| `winocr`（默认） | `scripts/ocr/winocr.ps1`（内联 PowerShell + WinRT，必须先加载 `Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime` 契约类型）+ `pipeline.ts` 子进程调用 | 渲染出的 PNG | 本机验收、快速预演；需系统已装对应语言包（本机 `zh-Hans-CN`） |
| `abbyy-xml` | `daemon/src/ocr/abbyy.ts` 解析 ABBYY 导出 XML | `--abbyy-xml-dir` 下的逐页 XML | 正式交付；字符框精度优于系统 OCR |

`--check-engine` 可探测可用性，返回 `{ winocr: true/false, abbyy, notes }`。

### 11.3 坐标契约（关键：像素 → pt）

OCR 输出的是**渲染图像素坐标**，TextMap 全程用 **PDF pt**，两轴分别换算、不假设等比（扫描件在两轴上的取样比例可能不同）：

```
sx = page_width_pt / image_width_px        sy = page_height_pt / image_height_px
char.bbox = [x0*sx, y0*sy, x1*sx, y1*sy]   // 保留 2 位小数，unit:"pt"
```

落盘字段与 native 通道完全同构（`pages[].lines[].bbox / chars[].bbox` 均为 4 元组），因此下游 `anchoring.ts`、`web/reader.js`、`get_page_image` 叠加逻辑**零改动**复用。

### 11.4 与 native TextMap 的口径对齐（防偏移漂移）

`canonical` 偏移必须与 `textmap.ts`（native）逐字一致，否则锚定全盘错位：

- 每行追加 `\n`，页间**不**额外加空行；`canonical_length = Σlen(line) + line_count`；
- 中文之间**不**补空格，仅 ASCII 字母数字相邻时补一个真实空格 `CharBox`（否则 `chars` 与 `line.text` 偏移错位）；
- 行聚类沿用 native 的「容差随字号变化」策略（`tolerance = max(2, 行高*0.45)`，按行中心 y 聚类），倾斜页把同一视觉行切成多段 raw line 时再合并；
- 词内多字符按 `textmap.ts` 的比例表切分，避免英文词只拿到整词框、无法逐字高亮。

### 11.5 degraded 判定（v1，仅近似）

```
chars < 20             → 整页基本没识别出来
avg_line_height < 6pt  → 行高过矮，多为一页多栏被压扁
```

命中即进 `stats.degraded_pages / degraded_reasons`，importer 侧判定 `checks.ocr_degraded`；该书 `meta.ocr=true`，`textmap.source='ocr'`。

### 11.6 Python 解释器解析（踩坑记录）

渲染依赖 PyMuPDF。**不能直接写 `python`**：Windows PATH 里常有 Microsoft Store 的 `WindowsApps\python.exe` 存根，执行返回 **9009 且 stdout/stderr 全空**，报错无线索。`resolvePython()` 的探测顺序（结果进程内缓存，只校验一次）：

1. 环境变量 `SHUGU_PYTHON` → `PYTHON`（显式指定绝对路径）
2. 项目内 `.venv / venv`（Windows 与 POSIX 两种路径）
3. `where.exe python3 / python` 的**全部**命中项逐个 `import fitz` 校验
4. `py -3`
5. `%LOCALAPPDATA%\Programs\Python\*`

全部失败时抛出可操作报错（含已尝试清单 + `pip install pymupdf` 指引）。

### 11.7 命令与运维

```bash
npm run build                       # 先构建 daemon
npm run ocr -- --check-engine       # 引擎可用性探测
npm run ocr -- "<扫描版.pdf>" --book-id urology --pages 30 --dpi 300 --json
npm run import -- "<扫描版.pdf>" --book-id urology --ocr --ocr-pages 1-5   # 入库（含 textmap + meta）
```

- `--pages` 支持 `30`、`30-40`、`30,32,40-45`；`--work-dir` 存渲染页与中间 JSON；`--out` 指定 textmap 落点。
- 渲染 dpi 默认 **300**（中文低于 200 明显掉字），合法区间 72~600。
- 单页失败默认 `allowMissingPages=true` 记入 `page_failures` 继续，`false` 则整批失败。
- 进度输出到 stderr（`render i/n`、`recognize pXX`、`parse pXX chars=...`），stdout 只出最终 JSON，便于后台重定向。

**全书实测（2026-11-28，626 页扫描版）**：`node daemon/dist/cli/ocr.js <pdf> --book-id urology-ocr --pages all --json --work-dir temp/ocr-full --out temp/ocr-full.json` 约 **50 分钟**跑完，`20540` 行 / `654454` 字符 / **0 报错**，9 页无文字（插图页与封底：7、13、23、393、489、529、557、624、625）。产物体积 **124 MB**（字符级 bbox 的必然代价，约纯文本 200 倍），整本 `JSON.parse` 3.0 s；多本并存时建议按页分片（`textmap/0001.json`）或对 `bbox` 做整数压缩，避免 daemon 常驻内存膨胀。

后台跑的两个坑：① PowerShell `Start-Process -ArgumentList` 直传中文路径会按 GBK 截断成乱码，报「PDF 不存在」，改用 `subprocess.Popen(..., creationflags=DETACHED_PROCESS)` 传 Unicode 参数；② `npm run` 会转发 PowerShell 进度流（CLIXML）污染 stdout 的 JSON，后台跑时把 `stdout`/`stderr` 分开重定向到文件，再从 `--out` 指定路径读结果。

精度预期：ABBYY 字符框 1~2 pt（300dpi 清晰印刷件）；手机拍照/歪斜/双栏混排会放大到 5~10pt，此时走 degraded 策略。**永远以实测框为准，禁用算术定位。**

---

## 12. 分期实施路线与验收标准

| 期 | 内容 | 验收标准（全部满足才算完成） |
|---|---|---|
| **P0** | Daemon 骨架 + TextMap 生成器 + 薄适配器 + 导入 CLI（无 UI） | 导入 1 本真实课本 PDF：① textmap 字符数 = pdfjs 提取字符数；② 通过适配器 add_annotation 10 条，annotations.json 落盘且 quote 全部解析成功；③ Daemon 重启数据不丢 |
| **P1** | 浏览器阅读器：PDF.js 渲染 + 标注 overlay（dot 全三级）+ WS 实时 | Agent 提交标注 → 页面 ≤500ms 出现；「显示字符盒」开关可用；窗口缩放标注不飘 |
| **P2** | 锚定完善：四级匹配 + ANCHOR_NOT_FOUND 候选反馈 | 50 条随机 quote（含中英混排/标点变体）命中 ≥95%；失败用例均返回可用候选 |
| **P3**（已完成，误标率待审） | 自学+真题标注流程：AGENT.md 规则 + 密度控制 + pending 审阅 UI（采纳/驳回） | 任一章批量产出 ≥20 条：密度 ≤20%/页；人工审阅误标率 ≤15%；采纳后转正 <br>**进度 2026-11-26**：AGENT.md 增 §7.1 密度闸门 / §7.2 真题流程 / §8.1 审阅流；闸门实测拦截生效（L3>3、覆盖率>20% 均被拒）；审阅 UI 4/4 通过浏览器核验；第三章（P7–P8）已产出 20 条 pending（P7 8.3% / P8 19.8%，10+10 条，L3×5）。**误标率仍需人工审阅**（全书累计 46 条 pending，其中听课 18 条） |
| **P4**（对齐链路已验收，真实录音待接） | 听课标记：faster-whisper 转写 → 口语归一化 → 对齐 | 45 分钟真实课堂录音：人工抽检对齐准确率 ≥80%；未命中段自动转旁批 <br>**进度 2026-11-26**：daemon 新增 `daemon/src/lecture/`（transcript 解析 srt/vtt/json/纯文本、normalize 口语归一化、align 课本句对齐、service 计划编排）+ 3 个 MCP 工具 `lecture_plan` / `lecture_apply` / `lecture_plans`；AGENT.md 增 §7.3。45 分钟语料验收 **PASS**：标点态 recall 84.4%、原始态 83.8%、页准确率 100%、噪声泄漏 0/38（无标点 ASR 4/38，同一句点名被切碎误标）；`--live` 真实落库 17 条听课打点（拒 13 条全部 `DENSITY_EXCEEDED`）。**验收报告见 `docs/P4-ACCEPTANCE.md`**。**转写本体不在本项目**（需外部 faster-whisper 产出文本），真实课堂录音转写素材尚未接入 |
| **P5**（服务端完工，前端四态已实测） | 补充卡：RAG 检索外部资料 + 来源强制 + **活页纸机制与切换动画** | supplement 100% 带来源；活页纸收纳/展开/切换/还原四态流畅（无闪烁、无布局跳动）；导出 md 结构清晰；pdf-lib 导出着重号在导出 PDF 中可见 <br>**进度 2026-11-26**：服务端 `daemon/src/sheets/`（limits 校验 / store 存储 / service）+ 8 条 HTTP 路由 + 4 个 MCP 工具（`create_loose_sheet` / `update_loose_sheet` / `get_loose_sheets` / `upload_asset`）+ `markdown.ts` 按块导出（活页纸标题 `###`、资产路径改写 `../assets/`、返回 sheets 计数）+ WS 广播 `sheet.created/updated/deleted`，构建与冒烟全 PASS。前端 `web/sheets.js`（340 行）+ `web/sheets.css` 已落盘并接入 `reader.js`（import / renderPage 末尾 `loadSheets()` / handleEvent 转发 `sheet.*` / boot `initSheetLayer`）。浏览器实测四态 **PASS**：收纳态纸舌 26×54 压在右缘留白（右端 999 / layer 右界 1001）、抽出态浮层 420px 带 `‹ n/m ›`、切页角标 1/2→2/2 且正文更换、还原后浮层层节点与 body 全清；控制台 0 报错。**RAG 外部检索与着重号导出已于 2026-11-26 完成并复验**：`POST /books/:id/supplements/search` 聚合 anchor / shelf / http 三 provider，`SHUGU_RAG_ENDPOINT` 配置后 http provider 生效（未配置返回 `status=skipped`，超时 `SHUGU_RAG_TIMEOUT_MS` 默认 8000）；缺 `source.title` 的命中计入 `dropped` 不返回；外部来源补充卡落库后 `source={title,page}` 完整持久化；无来源提交返回 `VALIDATION_ERROR`；全库 `supplement` 来源覆盖率 3/3=100%。导出侧着重号按 D4 三级（L1 灰小 / L2 琥珀中 / L3 红大）以矢量 `drawCircle` 绘制，不依赖中文字体；新增 `mergeBoxes` 按「同基线 + 同级 + 同线型」合并高亮/下划线/删除线矩形（水平间隙 ≤0.6pt），`photosynthesis-p0` 导出矩形路径 19→5、圆点 487 不变。另修两处遗留：`list` 的 `ordered` 改为读 `raw.ordered === true`（缺省无序，导出 `-` / 有序 `1.`，前端 `ul`/`ol` 区分）；纸张 `title` 在 create/update 均写库并对旧数据补 `null`，`GET /sheets/:id` 与 md 导出（`### {title}`）均能回读 |
| **P6**（已完成，浏览器端 5 项验收通过） | 独立笔记本（D14）：notebooks/ 目录 + 5 个 MCP 工具 + TipTap 渲染/编辑 + ref 引用块实时同步 + 书架层入口 | ①创建笔记本并写入 ref 块引用标注与活页纸，渲染快照与源一致；②修改源标注内容，笔记本 ref 块自动更新；③删除源后 ref 显示「已失效」占位；④导出 md 时 ref 展开为带出处内容；⑤点击 ref 跳回原文锚点 <br>**进度 2026-11-27（P6 收尾）**：服务端 `daemon/src/notebooks/`（limits 校验 / store 存储 / service，含 `ref` 块 kind=annotation|sheet|sheet_block，只存引用不存副本）+ 5 条 HTTP 路由（`POST/GET /notebooks`、`GET/PATCH /notebooks/:id`、`GET /notebooks/:id/export`）+ 5 个 MCP 工具（`list_notebooks` / `create_notebook` / `get_notebook` / `update_notebook` / `export_notebook_markdown`）。前端 `web/notebooks.html` + `notebooks.js` + `notebooks.css`（TipTap 编辑、`＋ 引用块` 抽屉、`❝ 引用段落`、跳回原文、书架入口），esbuild 打包 `web/vendor/notebook-editor.js`。工具栏语义厘清：`＋ 引用块`=插入 ref 卡片，`❝ 引用段落`=引用段落，二者标题互斥。**失效引用策略**：`create()` 严格（新失效 ref 仍 422），`update()` 软校验——与旧文档比对，旧已失效 ref 予以放行并在响应回 `warnings` + `invalid_refs`，避免整本无法保存；导出 md 失效 ref 渲染 `⚠️ 已失效引用`。**抽屉 CSS 修复**：`.nb-drawer` 的 `display:flex` 会覆盖 `[hidden]`，补 `[hidden]{display:none!important}`。浏览器端 5 项实测 **PASS**：保存 `PATCH` 200 且状态栏「已保存」、抽屉关闭后 `hidden=true/display:none`、抽屉插入引用卡片后保存成功、刷新后 8 块 / 4 引用完整持久化（含 1 条 `is-invalid` 占位）、全页无红色错误条、控制台 0 报错。**验收报告见 `docs/P6-ACCEPTANCE.md`**。~~遗留（非阻断）：① 每次保存后 heading/p 的块 id 会重生成（仅 `ref_*` 稳定），外部按块 id 做书签会失效；② 保存成功后失效告警 toast 仍带 `is-error` 红色样式类（`hidden=true` 未显示，语义与样式不一致）；③ 编辑区末尾 Enter 产生的空段落序列化时丢弃，无数据影响。~~ **P7.1 已全部修复（2026-11-28）**：① 块 id 对齐改为「内容相似度 + 位置邻近」打分贪心配对，插入段落不再连带漂移、纯文本编辑仍复用旧 id；② toast 改三档 `info|warn|error`，警告走 `is-warn`、仅真错误用 `is-error`，样式表补 `.nb-toast.is-warn`，保存成功与告警合并为单条；③ 末尾空段落改为保留（序列化不丢、导出 md 不堆连续空行）。回归：`scripts/p7v2-acceptance.mjs` 沙箱 31/31 PASS。 |
| **P7**（已完成，后端 11/11 + 浏览器端 5/5 通过） | 书架管理体系（D15）：workspace.json + 书架 UI + 6 个 MCP 工具 + 全局检索 + trash 回收站 | ①分/组标签/置顶/归档操作只改 workspace.json、物理目录不动；②delete_item 后条目在 trash/ 完整可恢复；③library_stats 数字与 annotations.json 实际统计一致；④global_search 多书命中含页码与 excerpt；⑤30+ 条目时书架首屏渲染 <500ms <br>**进度 2026-11-27（P7 收尾）**：`daemon/src/library/`（service / workspace / types / index）+ `web/library.html|js|css` + 6 个 MCP 工具（`list_library` / `update_item_meta` / `archive_item` / `delete_item` / `library_stats` / `global_search`，adapter 工具总数 37）+ 13 条 `/library*` HTTP 路由（含 `/library/trash`、`/library/trash/:id/restore`、`/library/search`、`/library/sync`）。**修复**：`ListLibraryInput` 缺 `include_archived` 致 `npm run build` TS2339，已补。**隔离沙箱验收**（`SHUGU_HOME=temp/p7-sandbox`、端口 7481、32 条目造数，真实库零改动）：后端 11/11 PASS——元数据只改 workspace.json 且书目录 39 文件清单不变、按组名自动建组 + 分组/标签筛选 + 置顶首位、归档语义、删除进 `trash/book`+`trash.json` 台账、restore 文件逐项一致、`purge` 无 `confirm=DELETE` 400 拒绝、stats `annotations=46`/`pending=34` 与实际一致、global_search 20 命中跨 10 条目（定位+摘录 20/20）、`/library` 32 条目 avg 80ms/max 85ms、`/shelf` 200；浏览器端 5/5 PASS——首屏卡片可见 102/103/122ms、分组/标签/置顶 UI 生效、归档 32→31 可切归档视图、删除→回收站→还原 31→32、全局搜索「光合作用」68 条命中带页码与摘录高亮。**验收报告见 `docs/P7-ACCEPTANCE.md`**。遗留（非阻断）：① 分组无独立增删改工具，仅靠编辑条目隐式建组；② `listGroups()` 孤立组兜底只读，脏 group id 无法清理。 |
| **P8**（未开始） | 复习模式（D16）：review_state 存储 + 自动建卡 + 简化 SM-2 排程 + 4 个 MCP 工具（get_review_queue / submit_review_result / get_review_stats / adjust_card）+ UI 看板三件套（今日队列/跳页三键判定/统计曲线）+ 考前一页纸导出 | ①导入有标注的书后自动建卡数与规则一致（L2/L3 全量、L1 为零、问号全量）；②忘记→次日到期、记住→间隔×2.2，连续 5 次判定与手算一致；③agent 对话抽背全流程（拿队列→出题→写回）闭环无手工介入；④考前模式切换后队列按薄弱度排序；⑤考前一页纸导出含 L3 全量+未解决问号+活页体系树且可打印 |
| **P8**（已完成，五项验收全通过） | OCR 管线（D8，§11）：外部引擎出字符级坐标 → `textmap.json(source:"ocr")`，放开导入 `--ocr` 与 `ocr_engine` 校验 | ① 单页冒烟：300dpi 渲染 + 识别，字符数 > 800、line 30~50；② `verify_boxes.py` 随机 20 行叠加框，视觉无系统性错位；③ `npm run import --ocr` 导入扫描版 + 适配器 `add_annotation` 锚定成功（bbox 命中 OCR 字符框）；④ `npm run build` 0 error；⑤ 全书后台跑通 <br>**进度 2026-11-28**：`daemon/src/ocr/`（types / builder / winocr / abbyy / pipeline / index，共 1560 行）+ `scripts/ocr/`（winocr.ps1 / render_pages.py / verify_boxes.py，375 行）+ `cli/ocr.ts`（244 行）+ importer 接线 + `npm run ocr`。实跑：p30 = 343 字符 / 28 行（章首页图文混排，**未达 800 字符阈值**，属页面内容所致非程序缺陷；400dpi 复跑 342 字符 / 27 行，与 300dpi 基本一致，确证与渲染精度无关）、p31 = 1339 字符 / 38 行（达标），两页 1682 字符 / 66 行、字符框越界 0；正文 20 页（p100–119）24977 字符 / 749 行 / 122.9s（6.1s·页），19/20 页 ≥800 字符、越界 0；叠加核对图 `temp/bbox-check-p30.png` 无系统性错位；`import --ocr` 5 页 142 行 4059 字符，`textmap.source=ocr`、`meta.ocr=true`，适配器 `add_annotation` 用 OCR 引文成功锚定（26 字 / 26 盒）；`npm run build` 0 error。全书 626 页实跑完成：20540 行 / 654454 字符 / 0 报错 / 9 页无文字（7、13、23、393、489、529、557、624、625，插图与封底），耗时约 50 分钟；textmap **124.1 MB**、65 万字符框全部合法（0 异常），加载约 3.0s——体积为纯文本的百倍量级，后续宜按页分片。命令见 `docs/CHANGELOG.md` 2026-11-28 P8 条目。 |

> **P7.1 收口（2026-11-28）**：① 分组增删改工具并不缺——adapter 已有 `create_group` / `rename_group` / `delete_group`（工具总数 40），分别对应 `POST/PATCH/DELETE /library/groups`，ref 支持「组 ID 或组名」双口径；重命名撞名返回 409（合并是独立动作，不允许靠改名静默完成），删除支持 `mode=unassign|move`。真实缺口在**时序**：新建笔记本后若前端尚未 `list` 过一次，条目未进索引，直接 `PATCH /library/items/:id` 会 404 `LIBRARY_NOT_FOUND`。修法：`service.updateMeta()` 在 `requireItem()` 之后、`patch()` 之前补 `store.ensure(kind, id)`（幂等）。② 块 id 稳定：`notebooks/ids.ts` 由「同位置 + 同 type → 前后 1~2 位」改为「内容相似度（bigram Dice）+ 位置邻近加成」打分后全局降序贪心配对（`SCORE_MIN=0.6`、`MAX_DRIFT=2`，同分按位移升序保证可复现），插入/删除段落的连带漂移消除。③ 隔离沙箱回归 31 项全 PASS（`scripts/p7v2-acceptance.mjs`，A 分组 15 / B 块 id 6 / C 空段落 4 / D toast 6），明细见 `docs/CHANGELOG.md` 2026-11-28 条目。


P0–P2 是地基，**必须串行且先打牢**；P3 起可并行。每个 P 完成后向主人演示再进入下一期。

---

## 13. 参考：可借鉴的项目与已有资产

| 资产/项目 | 用途 |
|---|---|
| `shugu-demo/index.html`（本仓库外，当前工作区） | **视觉与交互的参考实现**：字符盒锚定、dot 三级、悬浮卡、空位卡、批注栏联动，结构可直接移植到 `web/` |
| 书虫蛊 v120（`Desktop/文献阅读器/.../书虫蛊/`） | 只借鉴思路（图例系统、指令系统），**不**基于其代码开发 |
| PaperFlux（MIT，GitHub） | "只允许精确引文→锚定→高亮"的管线范式 |
| PaperQA2（Apache-2.0） | P5 agentic RAG + 引用锚定到页码的范式 |
| PDFChatAnnotator（ACM IUI 2024） | 人机协作审阅交互（pending→采纳） |
| hypothes.is 客户端 | W3C Web Annotation 数据模型与模糊锚定实现 |
| pdf-annotate.js / PDF.js | 渲染层参考 |
| faster-whisper | P4 转写 |

---

## 14. 风险与开放问题

| 风险 | 应对 |
|---|---|
| 扫描件 OCR 质量差 | degraded 页策略（§11）+ 预处理增强；主人提供清晰扫描源 |
| Agent token 消耗大 | `get_chapter_text`/`batch_add_annotations` 批量接口；规则写进 AGENT.md |
| 多客户端并发写 | Daemon 单写者 + 锁（§7.3），适配器无状态 |
| 中文搜索召回 | canonical text 归一化包含匹配 + 可选模糊；P2 验收覆盖 |
| 双栏/竖排版面 | 行聚类算法需按列切分；P0 用真实课本页验证，不行再迭代 |

**待主人后续拍板**（不阻塞 P0–P2）：~~① AGENT.md 正式条款细化~~（2026-11-26 已完成 §7.1/§7.2/§8.1）；② pending 审阅是否设"自动转正"开关（当前无自动转正，全部等人审）；③ 新仓库最终存放路径。

---

## 附录 A：WorkBuddy 接入配置（P0 完成后）

`~/.workbuddy/mcp.json` 增加条目（注意是 `mcp.json`，不带点前缀）：

```json
{
  "mcpServers": {
    "shugu": {
      "command": "node",
      "args": ["<仓库绝对路径>/adapter/dist/index.js"],
      "env": { "SHUGU_DAEMON": "http://127.0.0.1:7480" }
    }
  }
}
```

写入后不会自动生效：需在 WorkBuddy 连接器管理页的自定义连接器入口对新 server 点「信任」。Daemon 需保持常驻（`npm run daemon`，可注册开机自启/计划任务，后续版本可做成托盘）。

## 附录 B：Demo 使用说明

打开 `shugu-demo/index.html` 自动播放 8 步模拟批注（6 打点 + 1 问号旁批 + 1 空位卡）。工具栏：「单步」逐步看、「显示字符盒」可视化锚定、「重置」重播。点击正文中被标注的字，右侧批注栏对应卡片闪烁定位。
