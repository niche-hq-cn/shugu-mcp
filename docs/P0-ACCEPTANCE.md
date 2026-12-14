---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: c7cfd5ab1fc2bae6f6ea489bdd1dd272_0dc47bbae8d211f1afe3525400ffa3eb
    ReservedCode1: 7fIcpXstRlagk3WBShPdcvvjI4YS3cr3Uw2Hp5OG8UzHM7jaC9nbES1VjZ5sq3e/gcHUT9FlDYdV6LeTKTjiUrpn5t59WH7pxC1TBAq6H5PMplXM4QJNFFuoHU9KIPlCRrj9B+yNXrW8JG5wj2ZpcAxirha8YL3Unyj9t9IzO70R9X2N9NpzZk4vt9Q=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: c7cfd5ab1fc2bae6f6ea489bdd1dd272_0dc47bbae8d211f1afe3525400ffa3eb
    ReservedCode2: 7fIcpXstRlagk3WBShPdcvvjI4YS3cr3Uw2Hp5OG8UzHM7jaC9nbES1VjZ5sq3e/gcHUT9FlDYdV6LeTKTjiUrpn5t59WH7pxC1TBAq6H5PMplXM4QJNFFuoHU9KIPlCRrj9B+yNXrW8JG5wj2ZpcAxirha8YL3Unyj9t9IzO70R9X2N9NpzZk4vt9Q=
---

# 书蛊 MCP · P0 验收报告

> 验收日期：2026-11-25
> 依据：`DESIGN.md` §12 P0 验收标准（导入 1 本真实课本 PDF；通过适配器 add_annotation 10 条且 quote 全部解析成功；Daemon 重启数据不丢）
> 结论：**P0 三项验收标准全部通过**（`get_page_image` 按设计为 P0 留桩，返回 `NOT_IMPLEMENTED`）

---

## 1. 环境与依赖（真实安装）

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11 (Build 26200) |
| Node.js | v22.12.0 |
| npm | 10.9.0（registry：npmmirror） |
| 安装结果 | `npm install` → added 103 packages |

关键依赖实际版本：

| 包 | 版本 |
|---|---|
| @modelcontextprotocol/sdk | 1.32.2 |
| hono | 4.13.22 |
| @hono/node-server | 1.19.19 |
| pdfjs-dist | 4.10.38 |
| ws | 8.23.0 |
| zod | 3.25.76 |
| typescript | 5.9.3 |

## 2. 编译

`npm run build`（`tsc -p tsconfig.daemon.json && tsc -p tsconfig.adapter.json`）退出码 **0**，daemon 与 adapter 均无 TypeScript 报错（strict 模式）。

## 3. 真实课本 PDF 导入

命令：`npm run import -- "<本地教材目录>\测试教材_光合作用.pdf" --book-id photosynthesis-p0`

| 指标 | 实测值 |
|---|---|
| 源 PDF 字节数 | 147,644 |
| book_id / 书名 | photosynthesis-p0 / 光合作用与植物生理 - 测试教材 |
| 页数 | 10 |
| 字符数（textmap） | 4,478 |
| 字符数（pdfjs 直接提取） | 4,478 |
| 一致性自检 | **PASS（textmap = pdfjs）** |
| 行数（几何聚类） | 166 |
| canonical 长度（含换行） | 4,644 |
| TOC 节点数 | 15（PDF outline 优先，启发式回退已过滤公式行） |
| 空文本页 | 无 |
| 导入耗时 | ≈302 ms |

产物：`books/photosynthesis-p0/{book.pdf, meta.json, textmap.json}`

## 4. MCP 适配器真实验收（stdio → Daemon HTTP）

验收方式：`@modelcontextprotocol/sdk` 的 `Client` + `StdioClientTransport` 真实拉起 `adapter/dist/index.js`，全部调用走 **MCP 协议**（非直接 HTTP）。

- 工具面：**13 个**工具全部注册成功（list_books / get_book_info / get_toc / get_page_text / get_chapter_text / search_text / add_annotation / batch_add_annotations / update_annotation / delete_annotation / get_annotations / get_page_image / export_notes）
- 10 条 `add_annotation`：**10/10 成功，quote 全部解析为字符区间与实测 bbox**（`all_quotes_resolved=true`）

10 条标注明细（page / type / level / mode / quote / bbox 数）：

| # | 页 | type | level | mode | quote | bbox |
|---|---|---|---|---|---|---|
| 1 | 3 | dot | L2 | self-study | 经历了数百年的科学探索 | 11 |
| 2 | 3 | dot | L1 | self-study | 著名的柳树实验 | 7 |
| 3 | 3 | dot | L2 | exam | 普利斯特里 | 5 |
| 4 | 3 | highlight | — | self-study | 植物只有在光照条件下才能释放氧气（跨行） | 16 |
| 5 | 3 | dot | L3 | exam | 光合作用产生的氧气全部来自水的光解 | 17 |
| 6 | 5 | dot | L3 | exam | 叶绿素a | 4 |
| 7 | 5 | underline | — | self-study | 类囊体膜 | 4 |
| 8 | 7 | margin-note | — | lecture | 卡尔文循环 | 5 |
| 9 | 8 | dot | L2 | self-study | 光饱和点 | 4 |
| 10 | 9 | supplement | — | supplement | 氧化磷酸化（带 source 来源） | 5 |

错误契约实测：
- `ANCHOR_NOT_FOUND`：伪造引文 → 返回该错误码，并附 **3 条**候选片段（含 page / excerpt / score），候选保底生效
- 多处命中：quote 全书命中 4 处且未传 occurrence → 取第一处并返回 `warning` 提示（符合 DESIGN §5.3）
- `BOOK_NOT_FOUND`、`PAGE_OUT_OF_RANGE`、`VALIDATION_ERROR`（supplement 缺 source）均按契约返回

补充工具面核验（`scripts/p0-tools-check.mjs`）：

| 工具 | 结果 |
|---|---|
| search_text | `query=叶绿素` 命中 11 处，首条 P5 / char_start=1333 / match=exact |
| get_page_text | P5 返回 831 字符 / 28 行 |
| update_annotation | ok（note 写入成功，status 保持 pending） |
| delete_annotation | ok（新建后删除，total 回到 12） |
| export_notes | ok，12 条导出为 Markdown，落盘 `books/photosynthesis-p0/exports/notes-*.md` |
| get_page_image | `NOT_IMPLEMENTED`（P0 设计留桩，渲染管线在 P1） |

## 5. 落盘与持久化

- `books/photosynthesis-p0/annotations.json`：12 条（10 条主验收 + 2 条错误契约/工具面辅助用例），状态全部 `pending`，**12/12 锚点有效**（char_start/char_end/bboxes 齐全）
- 统计：by_type `dot 7 / highlight 1 / underline 1 / margin-note 1 / supplement 1 / wavy 1`；by_mode `self-study 6 / exam 4 / lecture 1 / supplement 1`；by_level `L1 2 / L2 3 / L3 2`
- **Daemon 重启验证**：pid 11384 → 57180，重启前后 API `total=12` 且标注 ID 集合完全一致（`IDS_EQUAL=True`），锚点 bbox 全在 → **数据不丢**

## 6. 已交付产物

| 路径 | 说明 |
|---|---|
| `daemon/src/{index,store,textmap,anchoring,books,annotations,importer,render,types}.ts` | Daemon：HTTP API + WS 广播 + 唯一写入者 |
| `daemon/src/cli/{import,status}.ts` | 导入 CLI、状态 CLI |
| `adapter/src/index.ts` | 薄 MCP 适配器（stdio → HTTP 转发，无状态） |
| `AGENT.md` | Agent 行为手册草案（6845 字节） |
| `books/photosynthesis-p0/` | 真实书籍数据（book.pdf / meta.json / textmap.json / annotations.json / exports/） |
| `scripts/p0-acceptance.mjs`、`scripts/p0-tools-check.mjs`、`scripts/daemon-bg.mjs` | 验收与运维脚本 |

## 7. 已知偏差与未实现项（如实记录）

1. **PDF 化学式下标字符**：该 PDF 的下标数字缺少 ToUnicode 映射，pdfjs 提取为 `U+0000`；char_count 与 pdfjs 完全一致（4478），字符框独立存在，锚定归一化已忽略控制字符，不影响中文文本匹配；渲染时下标需在 P1 按字体 glyph 兜底。
2. **TOC 来源**：本书无有效 PDF outline，TOC 15 节点来自启发式回退（已排除公式行与控制字符）；扫描版/样式特殊的书仍需 P2 校对。
3. **P0 明确未实现**：`get_page_image`（`NOT_IMPLEMENTED`）、`--ocr`（`NOT_IMPLEMENTED`）、活页纸/笔记本/书架相关工具、pending 审阅 UI —— 均属 P1 及以后分期。
4. 顶层 `exports/` 目录已废弃，导出统一落 `books/<id>/exports/`（对齐 DESIGN §7.1）。

## 8. 接入方式（附录 A 对照）

```json
{
  "mcpServers": {
    "shugu": {
      "command": "node",
      "args": ["<项目根>\\adapter\\dist\\index.js"],
      "env": { "SHUGU_DAEMON": "http://127.0.0.1:7480" }
    }
  }
}
```

Daemon 需常驻：`npm run daemon`（当前以分离进程方式运行于 `127.0.0.1:7480`，日志见 `temp/daemon.out.log`）。
*（内容由AI生成，仅供参考）*
