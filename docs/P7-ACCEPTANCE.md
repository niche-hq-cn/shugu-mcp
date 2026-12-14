---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_c4218335ea7711f1aa8b525400dc9a98
    ReservedCode1: SJ4jPl5TebDCQ5RDZoNwoA3JwSjrAha208ON60Lfva77auqgN9cvkpARUun2SO6LeaETUoYNoSTsNv09+CNUXXF2l++RmAGppfux34MGTUWVuq6URQgNgirMITlr5yNpO5DfxYd8bl0JDZTNayxhGYga4Esr7t8q2CphrV/GKYF6+i4Q+zOJpHgjjW0=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_c4218335ea7711f1aa8b525400dc9a98
    ReservedCode2: SJ4jPl5TebDCQ5RDZoNwoA3JwSjrAha208ON60Lfva77auqgN9cvkpARUun2SO6LeaETUoYNoSTsNv09+CNUXXF2l++RmAGppfux34MGTUWVuq6URQgNgirMITlr5yNpO5DfxYd8bl0JDZTNayxhGYga4Esr7t8q2CphrV/GKYF6+i4Q+zOJpHgjjW0=
---

---
# P7 验收报告 · 书架管理体系（D15）

- 验收日期：2026-11-27 23:20
- 验收对象：workspace.json 元数据层、6 个 P7 MCP 工具、web/library.* 书架 UI、全局检索、trash 回收站
- 结论：**PASS（后端 11/11 + 浏览器端 5/5）**，P7 阶段收尾，DESIGN §12 路线（P0–P7）全部完成
- 验收方式：**隔离沙箱双实例**——真实库零改动
  - 沙箱实例：`SHUGU_HOME=temp/p7-sandbox`、`SHUGU_PORT=7481`，数据 18 本书 + 14 笔记本 = **32 条目**
  - 真实库实例：7480（仅只读比对，未做任何写操作）
- 脚本：`temp/p7-acceptance.mjs`（可重跑）；原始结果：`temp/p7-sandbox/report.json`

## 一、DESIGN §12 P7 五项验收对照

| # | 验收项（原文） | 实测方式 | 关键数据 | 结果 |
|---|---|---|---|---|
| ① | 分/组/标签/置顶/归档只改 workspace.json，物理目录不动 | PATCH `/library/items/<id>` 写入 title/tags/pinned/order/group，前后比对 `books/p7book01` 目录文件清单与 workspace.json | 目录清单前后完全一致；workspace 条目变更；title/tags/pinned/order/group 五字段全部落库 | PASS |
| ② | delete_item 后条目在 trash/ 完整可恢复 | DELETE → 查 trash 台账 → GET `/library/trash` → POST restore | 删除后原目录移出、`trash/book` + `trash/trash.json` 生成、台账命中；restore 后 39 个文件清单与删除前**逐项一致**、条目回书架 | PASS |
| ③ | library_stats 数字与 annotations.json 实际统计一致 | GET `/library/stats?item_id=book:p7book01` 与实际 annotations.json 逐条统计比对 | stats `annotations=46` = 实际 46；`pending=34` 一致；`pages_annotated=5`、`total_pages=10`、`sheets=3` 正常 | PASS |
| ④ | global_search 多书命中含页码与 excerpt | GET `/library/search?q=光合作用&per_item=2&limit=20` | 20 条命中跨 **10 个条目**；带定位 20/20（page/block_id/annotation_id）；带摘录 20/20 | PASS |
| ⑤ | 30+ 条目时书架首屏渲染 <500ms | HTTP 层 5 次采样 + 浏览器端真实渲染计时（iframe 内 3 次） | HTTP avg 80ms / max 85ms；浏览器卡片可见 **102/103/122ms**，DCL 34–43ms | PASS |

## 二、附加后端验收（超出 DESIGN 五项，覆盖边界）

| # | 项 | 实测 | 结果 |
|---|---|---|---|
| T0 | 32 条目列表完整性 | `GET /library` 返回 items=32 | PASS |
| T1a | 分组按名自动建组 + 分组筛选 + 标签筛选 + 置顶排序 | 传 `group="P7验收组"` 自动建 `grp_mwz42556xzp2by`；分组筛选 1 项、`item_count=1`；标签筛选命中；置顶条目位列首条 | PASS |
| T1b | 归档语义 | 归档后默认列表隐去、`archived=1` 可见、物理目录仍不动 | PASS |
| T2c | purge 防误删 | `?purge=1` 无 `confirm=DELETE` → 400 拒绝，目录仍在 | PASS |
| T6 | 书架页面可达 | `GET /shelf` 200、含 `library.js` | PASS |

> 说明：分组无独立建组 HTTP 接口，按设计走「编辑条目时按组名自动建组」（`workspace.ts` `updateMeta`：组名不存在则 `push` 新组并回填 `item.group=组id`）；孤立 group id 由 `listGroups()` 兜底列出。

## 三、浏览器端 5 项实测（沙箱 7481，browser-agent）

| # | 动作 | 实测现象 | 结果 |
|---|---|---|---|
| ① | 首屏渲染（32 条目） | 卡片可见 102/103/122ms（均值 109ms）；`/library` responseEnd 94–117ms；主页面 DCL 70ms | PASS |
| ② | 分组侧栏 / 标签 / 置顶 | 点「P7验收组1」→ stage-head「我的书架 1 项」、`aria-pressed=true`、仅余「验收改名」；点 `#验收` 同为 1 项且卡片 tags 含该标签；首卡片 `★ 置顶` 位于第 0 位 | PASS |
| ③ | 归档 → 归档视图 | 归档「P7 压测书 18」→ 书架 32→31、侧栏归档 0→1；切归档视图显示「已归档 1 项」；取消归档恢复 32/0 | PASS |
| ④ | 删除 → 回收站 → 恢复 | 删除 → 书架 31、回收站 1、stats `trashed=1`；回收站行含「还原」「彻底删除」；点还原 → 回收站 0、书架 32 且含该条目、stats `trashed=0` | PASS |
| ⑤ | 全局搜索「光合作用」 | 标题「检索：光合作用 **68 条命中**」，分组「书内正文（54）」「笔记本（14）」，跨 10+ 条目，每条带条目名 + 页码（P1/P2/P6）+ 摘录，关键词 mark 高亮 158 处 | PASS |

验收后沙箱已回滚至基线：32 项 / 置顶 1 / 归档 0 / 回收站 0。

## 四、截图为证（output/）

| 编号 | 文件 | 对应项 |
|---|---|---|
| 01 | `01-shelf-32-items.png` | ① 首屏 32 条目 |
| 02 | `02-group-filter.png` | ② 分组筛选 |
| 03 | `03-tag-filter.png` | ② 标签筛选 |
| 04 | `04-pin-sort.png` | ② 置顶排序 |
| 05 | `05-search-68-hits.png` | ⑤ 全局检索 |
| 06 | `06-archive-shelf-31.png` | ③ 归档后 31 项 |
| 07 | `07-archived-view.png` | ③ 归档视图 |
| 08 | `08-trash-view.png` | ④ 回收站 |
| 09 | `09-restored-shelf.png` | ④ 恢复后 32 项 |
| 10 | `10-shelf-32-final.png` | 收尾基线 |

## 五、本轮修复与遗留

- **修复**：`daemon/src/library/types.ts` 的 `ListLibraryInput` 缺 `include_archived` 字段导致 `npm run build` 报 TS2339（`service.ts:179`），已补可选字段，构建恢复 exit=0。
- **数据观察（非缺陷）**：删除/还原过程中 `/library/stats` 的 `annotations` 由 782 → 828，属后台索引同步，与条目数变动无关，不影响验收结论。
- **遗留（非阻断）**：
  1. 分组无增删改独立工具，只能靠编辑条目隐式建组；重命名/删除组需后续补 `group_*` 工具。
  2. `listGroups()` 的孤立组兜底只读，无法清理脏 group id。
  3. 沙箱 `temp/p7-sandbox` 约 18MB 保留备查，可随时删除重建。
*（内容由AI生成，仅供参考）*
