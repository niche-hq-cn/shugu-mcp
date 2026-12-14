# 书蛊 · shugu-mcp

把 PDF 课本阅读器做成 **MCP Server**：阅读器本身不含 AI（瘦客户端，只负责渲染与存储），所有智能由外部 Agent 通过 MCP 工具调用完成——Agent 读文本、做决策、提交批注，阅读器实时把批注画在书页上。

## 架构

```
┌──────────────┐   MCP stdio    ┌────────────────┐   HTTP(localhost)   ┌──────────────┐
│  AI Agent /  │ ─────────────► │  adapter       │ ──────────────────► │  daemon      │
│  MCP Client  │ ◄───────────── │ (薄壳·无状态)   │ ◄────────────────── │ (Hono·7480)  │
└──────────────┘                └────────────────┘                     └──────┬───────┘
                                                                              │
                                                                   ┌──────────▼────────┐
                                                                   │ web/ 前端(原生ESM) │
                                                                   │ 书架 / 阅读器 / 笔记 │
                                                                   └───────────────────┘
```

- **daemon**：Hono HTTP 服务，监听 `127.0.0.1:7480`，承载 40 条 HTTP 路由与全部业务逻辑（书籍、OCR、批注、贴纸、讲义、笔记本、书架）。
- **adapter**：MCP stdio 适配器，注册 **49 个 MCP 工具**，把工具调用转发给 daemon；无状态，可被多个 MCP 客户端同时拉起。
- **web**：原生 ES 模块前端，无需构建，由 daemon 直接托管（`/shelf`、`/web/index.html`）。

## 核心特性

| 能力 | 说明 |
|---|---|
| 课本导入与 OCR | `npm run import` / `npm run ocr`，产出 `textmap.json` 供 Agent 检索 |
| 章节级文本检索 | `get_chapter_text` / `get_page_text` / `search_text` |
| 教学程度批注 | 四态框、1:N 贴纸、loose 手写层，带 `rev` 乐观并发 |
| 批注渲染 | 前端实时渲染，rAF 合并 + 节点复用 + 分页布局缓存 + 禁放区避让 |
| 讲义与笔记本 | 讲义计划生成与应用、笔记本编辑与 Markdown 导出 |
| 导出 | 批注 PDF 导出（pdf-lib）、笔记导出 |
| 密度闸门 | 批注密度检查与阈值设置，避免批注压页 |

## 快速开始

```bash
# 前置：Node.js >= 20（建议 22）
npm install
npm run build:all        # tsc daemon + tsc adapter + esbuild 前端
npm run daemon           # 启动后端 http://127.0.0.1:7480
npm run adapter          # 启动 MCP 适配器（由 MCP 客户端拉起亦可）
```

| 项 | 值 |
|---|---|
| 后端端口 | 7480 |
| 前端入口 | `/shelf`、`/web/index.html` |
| 健康检查 | `GET /healthz` |
| 导入课本 | `npm run import` |
| OCR | `npm run ocr` |
| 状态查询 | `npm run status` |
| 验收脚本 | `npm run p1:acceptance` ~ `npm run p6:export` |

### MCP 客户端配置

```json
{
  "mcpServers": {
    "shugu": {
      "command": "node",
      "args": ["<绝对路径>/shugu-mcp/adapter/dist/index.js"]
    }
  }
}
```

可用环境变量 `SHUGU_DAEMON` 覆盖 daemon 地址（默认 `http://127.0.0.1:7480`）。

## 目录结构

```
shugu-mcp/
├─ daemon/src/           后端服务（Hono HTTP + 业务逻辑，59 个 TS 文件）
│  ├─ index.ts           入口与路由（40 条 HTTP 路由）
│  ├─ annotations.ts     批注写入/查询
│  └─ ...
├─ adapter/src/index.ts  MCP 适配器（49 个 MCP 工具）
├─ web/                  前端（原生 ES 模块，无构建）：HTML + js/css
├─ web-src/notebook/     笔记本编辑器源码（esbuild 打包到 web/vendor）
├─ scripts/              验收与调试脚本（P1~P7 分阶段）
├─ docs/                 设计与验收文档
├─ AGENT.md / DESIGN.md  协作约定与总体设计
└─ package.json
```

### 运行时数据目录（不入库）

`books/<book-id>/` 内含 `book.pdf`、`meta.json`、`textmap.json`（单本可达 127MB）、`annotations.json`、`sheets.json`、`ocr-stats.json`、`exports/`。

> 仓库已用 `.gitignore` 排除 `books/`、`temp/`、`trash/`、`output/`、`node_modules/`、`daemon/dist/`、`adapter/dist/`。**请勿提交任何 PDF 或 textmap.json**（体积与版权原因）。

## MCP 工具清单（49）

| 类别 | 工具 |
|---|---|
| 书籍与文本 | `list_books` `get_book_info` `get_toc` `get_page_text` `get_chapter_text` `search_text` `get_page_image` |
| 批注 | `add_annotation` `batch_add_annotations` `update_annotation` `restyle_annotations` `delete_annotation` `get_annotations` `review_annotations` |
| 贴纸 | `list_stickers` `add_sticker` `update_sticker` `move_sticker` `reset_sticker_layout` `delete_sticker` |
| 密度闸门 | `check_density` `set_density_gate` `get_density_gate` |
| 讲义与手写层 | `lecture_plan` `lecture_apply` `lecture_plans` `create_loose_sheet` `get_loose_sheets` `update_loose_sheet` `delete_loose_sheet` |
| 素材与补充 | `upload_asset` `search_supplement` `add_supplement` |
| 导出 | `export_notes` `export_annotated_pdf` `export_notebook_markdown` |
| 笔记本 | `list_notebooks` `create_notebook` `get_notebook` `update_notebook` |
| 书架与分组 | `list_library` `create_group` `rename_group` `delete_group` `update_item_meta` `archive_item` `delete_item` `library_stats` `global_search` |

## 文档

`docs/` 下含 `DESIGN.md`、`FRONTEND-DESIGN.md`、`USER-FEATURES-DESIGN.md`、`P0~P7` 验收记录、`P7.1-FIX.md`、`CHANGELOG.md`。

## 已知技术债

1. 前端单体大 JS：`web/reader.js`、`web/library.js`、`web/teaching-interact.js`。
2. 六套 CSS 并行，待合并。
3. 前端双轨（`web/` 与 `web-src/`）。
4. `web/vendor/notebook-editor.js` 为 esbuild 构建产物，当前入库以便 clone 后免构建直接运行；改编辑时可 `npm run build:web` 重新生成。
5. daemon 超大模块：`annotations.ts`、`index.ts` 待拆分。

## License

MIT，见 [LICENSE](LICENSE)。
