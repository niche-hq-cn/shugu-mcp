---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: c7cfd5ab1fc2bae6f6ea489bdd1dd272_c1f2e123e8db11f1afe3525400ffa3eb
    ReservedCode1: g3Q9O3w4nvuKYlN27VHmhqsHDr+3+b8YJ5ZSiQSf1XVBX88gAkmVqWLBD1QLMHVGt5H8Ee24xIEi0eWyTqqmR0BQLRcW1bgklBlvoZNcgg8ymFpqiJFRzTLxrd9yCI3K/vIJcg+DyDx4mRrssj0Nco2fj+Z27+hJMocnd07GSSpWxFuLi/M6BMOMGe0=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: c7cfd5ab1fc2bae6f6ea489bdd1dd272_c1f2e123e8db11f1afe3525400ffa3eb
    ReservedCode2: g3Q9O3w4nvuKYlN27VHmhqsHDr+3+b8YJ5ZSiQSf1XVBX88gAkmVqWLBD1QLMHVGt5H8Ee24xIEi0eWyTqqmR0BQLRcW1bgklBlvoZNcgg8ymFpqiJFRzTLxrd9yCI3K/vIJcg+DyDx4mRrssj0Nco2fj+Z27+hJMocnd07GSSpWxFuLi/M6BMOMGe0=
---

# P1 验收报告 · 浏览器阅读器（PDF.js + TextMap overlay + WS 实时）

> 版本：P1（2026-11-25）
> 阶段目标：按 `DESIGN.md` §12 实施 P1——浏览器阅读器（PDF.js 渲染 + 标注 overlay（dot 全三级）+ WS 实时），由 Daemon 静态托管。
> 结论：**17/17 项自动验收全部通过**，四项 P1 硬性验收标准（≤500ms 实时出现、dot L1-L3 三级正确、「显示字符盒」开关可用、窗口缩放标注不飘）均以实测数据达标。

---

## 1. 可访问地址

Daemon 常驻于本机回环地址，阅读器由 Daemon 同源静态托管（无独立前端服务、无跨域）：

| 用途 | URL |
|---|---|
| 阅读器首页（默认打开 photosynthesis-p0 第 1 页） | `http://127.0.0.1:7480/` |
| 直达验收页（第 3 页，含 dot L1/L2/L3 + highlight） | `http://127.0.0.1:7480/?book=photosynthesis-p0&page=3` |
| 健康检查 | `http://127.0.0.1:7480/healthz` |
| WebSocket 实时通道 | `ws://127.0.0.1:7480/ws` |

启动 / 重启方式：

```bash
npm run build       # 编译 daemon + adapter
npm run daemon      # 前台常驻（或分离进程方式后台启动）
```

本次验收时 Daemon 状态：`service=shugu-daemon`、`pid=54176`、`data_root=<仓库根>`。

---

## 2. 本期实现内容

### 2.1 新增前端（`web/`，零框架、原生 HTML/JS/CSS）

| 文件 | 职责 |
|---|---|
| `web/index.html` | 阅读器骨架：顶栏（书目选择、翻页、缩放、显示字符盒开关、WS 状态灯）、书页舞台（pdf canvas / charbox canvas / overlay / popover）、右侧批注栏、启动遮罩 |
| `web/styles.css` | 纸感低饱和视觉（`--paper:#fffdf8`、`--bg:#efece4`），dot 三级规格、行级标记、锚点徽标、悬浮卡、批注栏；禁用高饱和色块遮字 |
| `web/reader.js` | PDF.js 渲染、TextMap 坐标映射、overlay 绘制、字符盒开关、WS 客户端、诊断/自检接口 |

关键实现点：

1. **唯一缩放来源**：以 `page.getViewport({ scale })` 为坐标换算基准，TextMap 中 PDF point 坐标统一乘 `state.scale` 得到 CSS 像素，禁止任何「每字 N px」算术（对齐 D5）。
2. **坐标对齐**：`page-wrap` 尺寸由 viewport 决定，overlay 与其同尺寸绝对定位；canvas 按 `devicePixelRatio` 放大绘制、CSS 尺寸回退，避免高分屏模糊。
3. **dot 三级**（D4）：`bboxes[]` 逐字生成圆点，L1 灰 `#8a8a86` Ø3 / L2 琥珀 `#b06d10` Ø5 / L3 红 `#a32d2d` Ø7；点以 `left = 字符盒水平中点`、`top = 字符盒底 + 1.2px`、`translate(-50%, 0)` 悬于字下中轴，不压笔画。
4. **其余形式**：`highlight / underline / wavy / strike` 由逐字盒按行合并成行级矩形；`bracket` 画左侧竖线；`margin-note / symbol / supplement` 画锚点徽标并绑定点击弹卡。
5. **字符盒开关**：独立 `charbox-canvas` 图层绘制行框（蓝）与字符框（赭红），开关切换仅重绘该图层，不影响标注层。
6. **WS 实时**：连接 `/ws`，处理 `hello / annotation.added / annotation.updated / annotation.deleted / book.imported`；`added/updated` 若属于当前页即增量重绘 overlay 与右栏，并记录「服务端广播 → 页面显示」延迟。
7. **缩放不飘**：`window resize` 140ms debounce；fit 模式按 stage 宽度重算 scale，手动模式按比例保持；重排后 overlay 全量按新 scale 重绘。
8. **诊断接口（自测专用）**：`window.__shuguDiagnostics()`、`window.__shuguAssertAnchors(tolerancePx)`、`window.__shuguCharBoxPixels()`、`window.__shuguRenderTimes`（跨页保留的渲染时刻记录）。

### 2.2 Daemon 侧改造（静态托管）

| 路由 | 说明 |
|---|---|
| `GET /` | 返回 `web/index.html`（缺失时回退 P0 API 说明页） |
| `GET /web/*` | 托管阅读器静态资源（js/css/html） |
| `GET /vendor/pdfjs/*` | 托管 PDF.js 运行时，仅放行 `build / cmaps / standard_fonts / web` 前缀 |
| `GET /books/:id/book.pdf` | 托管原书 PDF，支持 `Range` 分片（`206` + `Content-Range`） |
| `GET /books/:id/textmap` | 返回 `textmap.json`，前端 overlay 的唯一坐标来源 |

安全约束：新增 `daemon/src/static.ts`，所有路径经 `safeJoin()` 解析后必须落在允许根目录内，`../` 穿越与非法 `book_id` 一律拒绝（实测 `/web/../../package.json`、`/vendor/pdfjs/../package.json` 返回 404，`/books/..%2F..%2Fpackage.json/book.pdf` 返回 400 `VALIDATION_ERROR`）。

### 2.3 自动验收脚本

`scripts/p1-acceptance.mjs`：Puppeteer（内置 Chromium 不可用时回退本机 Edge）+ MCP SDK `Client/StdioClientTransport` 真实拉起 `adapter/dist/index.js`，全程走 MCP 协议提交标注，浏览器侧读取 DOM/计算样式/几何断言，输出 `temp/p1-acceptance.json` 与截图。

```bash
node scripts/p1-acceptance.mjs                 # 默认 book=photosynthesis-p0 page=3
node scripts/p1-acceptance.mjs --keep          # 保留探针标注（不清理）
```

---

## 3. 验收结果（17/17 通过）

测试数据：`books/photosynthesis-p0`（10 页真实中文教材 PDF，TextMap 10 页 / 4478 字符），页 3 上同时存在 dot L1、L2、L3 与 highlight，适合一次覆盖三级。

| # | 验收项 | 实测数据 | 结果 |
|---|---|---|---|
| 1 | PDF.js 渲染书页 | `page=3 / numPages=10`，overlay 字符节点 43 | PASS |
| 2 | dot 三级同时存在 | 节点数 `l1=7 / l2=16 / l3=17` | PASS |
| 3 | dot L1 灰小 Ø3px | `rgb(138,138,134)`，3×3，`border-radius:50%` | PASS |
| 4 | dot L2 琥珀中 Ø5px | `rgb(176,109,16)`，5×5 | PASS |
| 5 | dot L3 红大 Ø7px | `rgb(163,45,45)`，7×7 | PASS |
| 6 | dot 为圆形 | `border-radius:50%` | PASS |
| 7 | 「显示字符盒」开关可用 | 关：非透明像素 0 → 开：79544 → 关：0 | PASS |
| 8 | 缩放下不飘（1600px 视口） | 43 节点，最大偏差 **0.02px**（scale 2.0898） | PASS |
| 9 | 缩放下不飘（1100px 视口重排） | 43 节点，最大偏差 **0.02px**（scale 1.2498，已换 scale） | PASS |
| 10 | 缩放恢复后仍不飘 | 最大偏差 **0.02px**（scale 2.0898） | PASS |
| 11 | 翻页并重建 overlay | 页 4，最大偏差 0px | PASS |
| 12 | WS 连接已建立 | `wsConnected=true` | PASS |
| 13 | **MCP 提交标注后 ≤500ms 出现** | MCP 返 60ms；服务端广播→页面显示 **3ms**；端到端 **60ms** | PASS |
| 14 | 新标注即时落入 overlay 与右栏 | overlay 节点 43 → 55（+12 字符点） | PASS |
| 15 | 点击标注弹出悬浮卡 | 卡片内容含「打点 L3 · 真题 · pending」+ quote + note | PASS |
| 16 | 删除标注后实时移除 | 残留节点 0 | PASS |
| 17 | 页面无 JS 报错 | `errors=[]` | PASS |

四项 P1 硬性标准对照：

| DESIGN §12 P1 标准 | 实测 |
|---|---|
| Agent 提交标注 → 页面 ≤500ms 出现 | 端到端 60ms（广播到渲染 3ms） |
| dot 全三级正确 | 颜色/直径/形状逐项匹配 D4（灰3/琥珀5/红7） |
| 「显示字符盒」开关可用 | 开关前后像素 0 ↔ 79544 |
| 窗口缩放标注不飘 | 1600/1100/恢复三态最大偏差 0.02px（容差 1.5px） |

截图与原始记录（中间产物目录）：

- `temp/p1-reader.png`（阅读器整页，dot 可见、右栏有批注卡）
- `temp/p1-reader-charbox.png`、`temp/p1-charbox-on.png`（字符盒叠加）
- `temp/p1-popover.png`（点击 dot 弹出就地悬浮卡）
- `temp/p1-acceptance.json`、`temp/p1-run2.log`（逐项实测数据与日志）

---

## 4. 已知限制与后续期次接口

1. **逐页渲染**：当前一次只渲染当前页 canvas，非连续滚动；书籍切换后回到指定页（P1 验收范围内）。
2. **`get_page_image` 仍为 P0 桩**（`NOT_IMPLEMENTED`）：前端不依赖该接口，直接在浏览器用 PDF.js 渲染。
3. **symbol 类型无实测数据**：现有 12 条标注覆盖 dot/highlight/underline/wavy/margin-note/supplement，`symbol` 的徽标样式已实现但缺真实数据验证，待 Agent 产出后复核。
4. **三级放置策略未实现**：P1 只有一级「就地悬浮卡」+ 右侧批注栏；页内空位卡（二级）与活页纸（D11，P5）尚未实现。
5. **扫描版 PDF**：OCR 管线（§11）属后续期次，P1 只对文本型 TextMap 负责。
6. **验收脚本依赖本机 Edge**：全局 Puppeteer 自带 Chromium 未下载，脚本自动回退 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`。

---

## 5. 数据状态

验收全程使用 MCP 协议写入探针标注并在结束时清理，最终数据与 P0 交付一致：

- `books/photosynthesis-p0/annotations.json`：12 条（`dot 7 / highlight 1 / underline 1 / margin-note 1 / supplement 1 / wavy 1`；`by_level: L1 2 / L2 3 / L3 2`）。
- 无遗留探针标注（按 `note="P1 验收实时性探针"` 已核对清空）。
*（内容由AI生成，仅供参考）*
