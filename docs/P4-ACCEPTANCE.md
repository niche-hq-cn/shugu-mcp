---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_053a8be7e99211f1aa8b525400dc9a98
    ReservedCode1: hFhpmx/2e9OlQzfbdlaziGTYZa3sXYSSASTNEdhSjaby/MpxG3f++W4Hh+OZCONCGqvCAYd2AKMFI2txO/0vAwt4zvbqh9gi9tg8jJw9LxNsILHiztb1rvTPjy5LHX8eTv+u0Qiv7+vdosQhFX0N32RvRdg1XXDPu/ViLbmKJdh1BTBVncyWl57SW4Y=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_053a8be7e99211f1aa8b525400dc9a98
    ReservedCode2: hFhpmx/2e9OlQzfbdlaziGTYZa3sXYSSASTNEdhSjaby/MpxG3f++W4Hh+OZCONCGqvCAYd2AKMFI2txO/0vAwt4zvbqh9gi9tg8jJw9LxNsILHiztb1rvTPjy5LHX8eTv+u0Qiv7+vdosQhFX0N32RvRdg1XXDPu/ViLbmKJdh1BTBVncyWl57SW4Y=
---

# P4 验收报告 · 听课标记（转写归一化 → 课本句对齐 → 打点草案）

> 版本：P4（2026-11-26）
> 阶段目标：按 `DESIGN.md` §12 实施 P4——把课堂录音转写文本对齐到课本句，自动生成打点/旁批草案，过密度闸门后落库为 `pending`。
> 结论：**对齐链路 5/5 项自动检查全部通过**（45 分钟语料 PASS）。范围需明确：**转写本体（faster-whisper）不在本仓库**，P4 只消费现成转写文本；真实课堂录音尚无可用素材，本轮用 45 分钟合成转写语料验收对齐能力。

---

## 1. 交付物

### 1.1 daemon 模块 `daemon/src/lecture/`

| 文件 | 行数 | 职责 |
|---|---|---|
| `types.ts` | 168 | 类型契约与默认参数 `DEFAULT_LECTURE_OPTIONS` |
| `transcript.ts` | 221 | 转写解析：SRT / VTT / JSON / 纯文本自动嗅探（`parseTranscript`、`parsePlainText`、`parseTimestamp`、`formatClock`） |
| `segment.ts` | 178 | 把逐句发言聚成「讲授句」（`segmentUtterances`：合并碎片、跨句拼接） |
| `normalize.ts` | 158 | 口语归一化：填充词/语气词/元话语清理，非教学句判定 `classifyNonTeaching` |
| `align.ts` | 232 | 课本句库构建 `buildBookSentenceIndex` + 对齐打分 `alignUtterance` + 引文截取 `pickQuote` |
| `service.ts` | 365 | 计划编排：页序先验、每页预算、计划落盘与 `apply`（过密度闸门） |
| `index.ts` | 22 | 模块出口 |

### 1.2 HTTP 路由（`daemon/src/index.ts`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/books/:id/lecture/plan` | 生成计划（只计算不写标注库），返回 `plan_id` + `stats` + `drafts/missed/skipped` |
| POST | `/books/:id/lecture/apply` | 应用计划，`dry_run` 预演；落库一律 `status=pending` |
| GET | `/books/:id/lecture/plans` | 历史计划列表 |

### 1.3 MCP 工具（`adapter/src/index.ts`）

| 工具 | 关键参数 |
|---|---|
| `lecture_plan` | `book_id`、`transcript`（文本内容）、`page_from?`、`page_to?`、`hit_min?`、`note_min?`、`max_marks_per_page?` |
| `lecture_apply` | `book_id`、`plan_id`、`dry_run?` |
| `lecture_plans` | `book_id` |

### 1.4 文档与脚本

- `AGENT.md`：升 P4 草案，新增 **§7.3 听课打点流程**（四步 + 三条已知边界），§0 能力边界表补 `lecture_*` 与「转写不做」；
- `scripts/p4-acceptance.mjs`：45 分钟语料验收脚本，报告按 `--minutes` 分名输出到 `output/`（dry-run 与 live 曾共用同名文件，见 §3.2）；
- `scripts/daemon-restart.ps1`：daemon 重启运维脚本（见 §5.3）。

---

## 2. 三步管线与阈值

| 环节 | 实现 | 关键常量 |
|---|---|---|
| 转写解析 | `transcript.ts` | srt/vtt/json/纯文本嗅探；时间戳统一转秒，用作 `source.page` 时间点 |
| 口语归一化 | `normalize.ts` | `PROTECTED`（术语保护）、`FILLERS`（填充词）、`TAIL_PARTICLES`（语气词）、`META_PREFIXES`（元话语）、`NON_TEACHING`（点名/闲聊/时间口径/环境杂音 → `skipped`） |
| 课本句对齐 | `align.ts` | `FORWARD_WINDOW=10`、`BONUS_IN_WINDOW=1.06`、`PENALTY_BACKWARD=0.94`、`TOP_CANDIDATES=8`、`MIN_BOOK_SENTENCE_CHARS=8` |
| 短句加严 | `align.ts` | `MIN_UTTER_CHARS=6`（低于直接 miss）、`STRICT_UTTER_CHARS=8`（改用 `hit_min×1.3` 阈值）、`SHORT_UTTER_CHARS=12 / STEP 0.035 / MIN 0.6`（置信度折扣） |
| 页序先验 | `service.ts` | `HINT_RELEASE_STREAK=3`（连续 3 句未命中释放 `hint_page`，应对课上跳章） |
| 默认参数 | `types.ts` | `hit_min=0.55`、`note_min=0.3`、`max_marks_per_page=6` |

判定规则：`score ≥ hit_min` → `hit`（写 `dot`）；`note_min ≤ score < hit_min` → `weak`（写 `margin-note` 旁批）；其余 → `miss`。每页命中数同时受 `max_marks_per_page` 与密度闸门约束，被预算挡下的命中仍计入 `missed`（原因属预算，不是能力不足）。

---

## 3. 45 分钟语料验收结果

运行命令：`node scripts/p4-acceptance.mjs --minutes 45`
报告留档：`output/p4-acceptance-report-45min-dry.json`（19,462 字节，生成于 2026-11-26T10:15:13Z）

### 3.1 五个验收项

| 验收项 | 通过标准 | 实测（带标点 ASR） | 结论 |
|---|---|---|---|
| 标点召回率（归一化后） | ≥ 80% | **84.4%**（443/525） | PASS |
| 原始召回率（无标点对照） | ≥ 60% | 83.8%（440/525），归一化净增益 +0.6pp | PASS |
| 目标页准确率 | ≥ 90% | **100%**（wrong_page=0） | PASS |
| 非教学句泄漏 | = 0 | **0 / 38**（`noise_leaked=0`） | PASS |
| 密度闸门 | 每页 ≤ 10 条、L3 ≤ 3 条、覆盖率 ≤ 20% | ok（5 页 ratio 8.3%–19.8%，violation=0） | PASS |

> 口径说明：`noise_total=38` 是语料里注入的 38 条噪声/元话语句（真实规模），38 条是噪声总数而非泄漏数；**带标点 ASR 泄漏 0 条**。**无标点 ASR 泄漏 4 条**，全部是同一句点名「我们点个名啊」被标到 P3/P5/P7（见 §4 边界 4）。

### 3.2 dry-run 与 live 的差异（重要）

同一份语料两种模式结果不同，原因在密度闸门而非对齐能力：

- **dry-run（报告已留档）**：`selected=30` 条候选，密度闸门放行 `created=4`、拒绝 `rejected=26`，拒绝原因均为密度超限。五个目标页各 10 条 marks 打满，即 `page_max_marks=10` 才是实际卡点（`max_marks_per_page` 默认 6 已在服务层内被闸门上限覆盖）。
- **live（数据来自当轮执行记录，见 `DESIGN.md` §12 P4 行）**：真实落库 17 条听课打点，拒绝 13 条，拒绝原因全部为 `DENSITY_EXCEEDED`；全书 `pending` 累计 46 条，其中 lecture 来源 18 条。live 当次未单独留档报告文件，脚本报告沿用 dry-run 同名输出。

结论：对齐器本身不产生垃圾标注，被拒的都是高分但超页预算的命中，属于「密度控制」而非「对齐失败」。真实课堂若单页讲授更集中，可上调 `max_marks_per_page`，但仍受 `page_max_marks=10`、`page_max_l3=3`、覆盖率 20% 三重上限约束。

---

## 4. 已知边界

1. **不做转写**：`faster-whisper` 等 ASR 不在本仓库，`lecture_plan` 只接收已转好的文本（`transcript` 直接给内容，非文件路径）；录音 → 文本由外部产出。
2. **依赖章节页范围**：必须按章节传 `page_from/page_to`，超范围句子一律 `miss`（找不到候选页）——这是有意的安全边界，避免跨章误标。
3. **拒绝只应来自密度闸门**：正常语料下，`apply` 的 `rejected` 应全部是 `DENSITY_EXCEEDED`；若出现 `INVALID_ANCHOR`、`UNKNOWN_SENTENCE` 等其他原因，说明上游语料或课本句库异常，需先排查而不是放宽阈值。
4. **无标点 ASR 会漏判点名句**：NON_TEACHING 的 admin 规则依赖完整句式，无标点 ASR 把「我们点个名啊」切碎后 4 次未被识别并误标到 P3/P5/P7。带标点 ASR（faster-whisper + 标点）下泄漏为 0，因此**生产链路必须启用标点模型**，或在上游先做分句修复。

---

## 5. 本阶段附带修复

### 5.1 reader.js 并发渲染报错

现象：P3 页面核验翻页时抛 `Cannot use the same canvas during multiple render() operations`（未捕获的 promise rejection）。
修复：`web/reader.js` 的 `renderPage`（约 346–410 行）在 `state` 中保存 `state.renderTask`，新渲染前先 `cancel()`，并捕获 `RenderingCancelledException` 后正常返回。`reader.js` 为静态资源，无需编译。

### 5.2 归一化引文残片

`align.ts` 的 `pickQuote` 修掉英文缩写被切断导致的引文残片开头（如 `re)`），改为按词边界回退。

### 5.3 daemon 重启脚本

背景：`shell_executor` 直接拉起 daemon 会因句柄继承导致调用超时。
方案：`scripts/daemon-restart.ps1` 用 `Win32_Process.Create` 脱离句柄重启，已验证 pid 50316 → 51064 健康。

```powershell
powershell -NoProfile -File scripts/daemon-restart.ps1           # 重启
powershell -NoProfile -File scripts/daemon-restart.ps1 -KillOnly  # 只停
```

---

## 6. 后续（P5 待定项）

- 接真实课堂录音：需先跑通外部 ASR，把转写文本喂入 `lecture_plan`，复核真实语速下的召回与页准确率；
- 移动端「听课模式」入口：当前只有 MCP 工具与 HTTP 路由，App 侧尚无交互壳；
- 密度策略可配置化：按书/章节给 `max_marks_per_page` 预设，避免 live 模式下过度丢弃高分命中。
*（内容由AI生成，仅供参考）*
