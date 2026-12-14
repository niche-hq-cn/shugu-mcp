---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_d92bcd97ea5b11f1aa8b525400dc9a98
    ReservedCode1: EPNpjWSNE4ewjxk7jOHpHkSxtjDF4O/N3GFnwA7pa6zYXPWJRVjMKIN4Q0z/uKLWPz5zUnFo+EPZmNihAEaDhTM4nSYjV5hglkSqvJCreuvy+IhqRp2eWWVaf9Tfi7SxPH3ZgLXp5sbF/24Yv7Pb4B1h4mza+JdJnuZ42/FYJcFgJx5D3isT2DAcM5A=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_d92bcd97ea5b11f1aa8b525400dc9a98
    ReservedCode2: EPNpjWSNE4ewjxk7jOHpHkSxtjDF4O/N3GFnwA7pa6zYXPWJRVjMKIN4Q0z/uKLWPz5zUnFo+EPZmNihAEaDhTM4nSYjV5hglkSqvJCreuvy+IhqRp2eWWVaf9Tfi7SxPH3ZgLXp5sbF/24Yv7Pb4B1h4mza+JdJnuZ42/FYJcFgJx5D3isT2DAcM5A=
---

# P6 验收报告 · 独立笔记本（D14）

- 验收日期：2026-11-27
- 验收对象：`notebooks/` 顶层笔记空间、5 个 MCP 工具、`web/notebooks.*` TipTap 编辑器、`ref` 引用块实时同步、书架入口
- 结论：**PASS（5/5）**，P6 阶段收尾
- 运行环境：daemon pid 85092，`http://127.0.0.1:7480`（`/healthz` → `{"ok":true}`），数据根 `shugu-mcp/`
- 验收用本：`nb_20261127_7c91`「P6 验收·光合作用考点本」（验收后 8 块 / 4 引用：3 正常 + 1 失效占位）

## 一、DESIGN §12 P6 五项验收对照

| # | 验收项 | 实测方式 | 结果 |
|---|---|---|---|
| ① | 创建笔记本并写入 ref 块（标注 + 活页纸），渲染快照与源一致 | `POST /notebooks`（template=outline）+ `PATCH` 写入 3 ref（2 annotation + 1 sheet）；`GET /notebooks/:id` 返回 `refs` 全 `status=ok`，附 `label/text/jump` | PASS |
| ② | 修改源标注内容，笔记本 ref 块自动更新 | `GET /notebooks/:id`（默认 `resolve=1`）实时解析，不存副本 | PASS |
| ③ | 删除源后 ref 显示「已失效」占位 | 删除 `ann_20261127_112901_EXPF` 后 `ref_4_dd25c0` → `status=invalid`、`class="nb-ref-card is-invalid"`、文案「已失效（ANNOTATION_NOT_FOUND）/ 无锚点」禁用态 | PASS |
| ④ | 导出 md 时 ref 展开为带出处内容 | `GET /notebooks/:id/export` → 正常 ref 展开引文 + 出处，失效 ref 渲染 `⚠️ 已失效引用`，落盘 `notebooks/<id>/exports/` | PASS |
| ⑤ | 点击 ref 跳回原文锚点 | 卡片点击跳回原书页锚点（`jump` 字段驱动） | PASS |

## 二、浏览器端 5 项实测（首轮缺陷修复后复验）

| # | 动作 | 实测现象 | 结果 |
|---|---|---|---|
| ① | 正文末尾输入「复验OK-2」→ 保存 | 状态栏 `nb-status is-ok`「已保存」；`PATCH /notebooks/nb_20261127_7c91` **HTTP 200**；`console.error` / `console.warn` 均为空 | PASS |
| ② | `＋ 引用块` 开抽屉 → 点「关闭」 | 展开显示「插入引用」+ 课本/类型下拉 + 46 条候选；关闭后 `#ref-panel` `hidden=true`、`display:none`，64 个面板节点移出可访问树 | PASS |
| ③ | 抽屉选「著名的柳树实验」（P3·自学·dot）插入并保存 | 卡片即时插入、抽屉自动收起、状态转「未保存」并提示「已插入引用块（保存后与源保持同步）」；再次保存 200 →「已保存」 | PASS |
| ④ | F5 刷新后重开 | 侧栏 `6 块 · 3 引用` → **`8 块 · 4 引用 · 11/27 20:08`**；「复验OK-2」段落与新卡片均在；接口回读 `b7_a5xzf\|p\|复验OK-2`、`ref_mwyxtehj_fv8pt\|ref\|annotation:ann_20261125_195659_S4SE`、`status=ok` | PASS |
| ⑤ | 全页截图 | 无抽屉/弹层遮挡、无红色错误条、状态栏「已保存」 | PASS |

截图：`output/notebook_nb_20261127_7c91_复验.png`

## 三、本轮修复的两个阻断缺陷

| 缺陷 | 根因 | 修复 |
|---|---|---|
| 保存全部 422，任何改动都存不进去 | `service.ts` 的 `assertRefsExist()` 对 ref 全量硬校验，旧文档里已失效的 `ref_4_dd25c0` 每次保存都触发拒绝 | `assertRefsExist()` 返回 `warnings`；`create()` 保持严格 422，`update()` 与旧文档 `known` 集合比对后容忍旧失效 ref，响应回 `warnings` + `invalid_refs`；**新增**失效 ref 仍 422 |
| `＋ 引用块` 抽屉关不掉 | `.nb-drawer { display:flex }` 覆盖了 UA 的 `[hidden] { display:none }` | `notebooks.css` 补 `[hidden] { display:none !important }` |
| 按钮语义误导（附带） | 旧「❝ 引用」实际是引用段落，与「＋ 引用块」混淆 | 更名「❝ 引用段落」，`title` 明示“不是插入引用卡片” |

## 四、遗留问题（非阻断，留待后续）

1. **块 id 不稳定**：每次保存后 `heading` / `p` 块 id 重生成（`b1_vx6vq → b1_s702a → b1_1wuv2 → b1_wkf80 → b1_kwxkt`），仅 `ref_*` 稳定。外部若按块 id 做书签、深链或增量 diff，会全部失效。建议：块 id 由客户端生成并在 PATCH 时保留稳定 id。
2. **toast 样式与语义不一致**：保存成功后 `#nb-toast` 仍残留失效引用告警文案且带 `class="nb-toast is-error"`（红色），只是 `hidden=true` 未显示。建议：按 warning/error 分级样式，或保存成功时清空文案。
3. **末尾空段落**：编辑区末尾按 Enter 会残留空 `<p><br></p>`，序列化时被丢弃，不写后端，无数据影响。

## 五、命令与产物索引

```powershell
# 构建
cd <项目根>
npm run build        # tsc daemon + adapter
npm run build:web    # esbuild -> web/vendor/notebook-editor.js

# 重启 daemon（后台，隐藏窗口）
Start-Process -FilePath "node" -ArgumentList "daemon/dist/index.js" `
  -WorkingDirectory "<项目根>" `
  -WindowStyle Hidden -RedirectStandardOutput "daemon.log" -RedirectStandardError "daemon.err.log"

# 健康检查
(Invoke-WebRequest http://127.0.0.1:7480/healthz -UseBasicParsing).Content
```

- 前端页面：`web/notebooks.html`
- 后端模块：`daemon/src/notebooks/{limits,store,service,index}.ts`
- MCP 工具：`list_notebooks` / `create_notebook` / `get_notebook` / `update_notebook` / `export_notebook_markdown`（共 5 个）
*（内容由AI生成，仅供参考）*
