---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_e5e33366ecba11f1afe3525400ffa3eb
    ReservedCode1: iI+uunbsvXABH2mL0FH/dWNqZXFn37Z6s5ZazdQdPsH5d53/7RSebYZRDKxpXwW3luvLXd4BKfOaSf7MPxH/hwn0qmRv/QJmBfGDcjwzWqLphiFO+E//otvsdMqybdIj+QDJnsj2SaKYnlJcDZ8FTk3RNii3vqrKwDQvlJZ0KP4bJSV3wgxBaxKeq04=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_e5e33366ecba11f1afe3525400ffa3eb
    ReservedCode2: iI+uunbsvXABH2mL0FH/dWNqZXFn37Z6s5ZazdQdPsH5d53/7RSebYZRDKxpXwW3luvLXd4BKfOaSf7MPxH/hwn0qmRv/QJmBfGDcjwzWqLphiFO+E//otvsdMqybdIj+QDJnsj2SaKYnlJcDZ8FTk3RNii3vqrKwDQvlJZ0KP4bJSV3wgxBaxKeq04=
---

# 书蛊 · 设计文档索引（DESIGN）

> 本文件只做**索引与口径汇总**，不重复正文。改动设计请回各自正文，改完回来更新本页「最近同步」。
> 建立原因：多轮协作中多次出现「要求同步 docs/DESIGN.md 但仓库无此文件」的歧义，故补一份稳定入口。

## 1. 正文位置

| 主题 | 文件 | 说明 |
|---|---|---|
| 用户侧能力与分期（P1–P7） | `docs/USER-FEATURES-DESIGN.md` | 收尾 3 的能力设计权威稿：文本层与用户标注（P1）、标签体系（P2）、活页纸与 Markdown（P3）等，含硬约束 §6 |
| 前端视觉系统 DS v2 | `docs/FRONTEND-DESIGN.md` | 设计令牌、共享组件、动效、引入顺序与回滚 |
| 验收记录 | `docs/P0-ACCEPTANCE.md`、`docs/P1-ACCEPTANCE.md`、`docs/P2-ANCHOR-EVAL.md`、`docs/P4-ACCEPTANCE.md`、`docs/P6-ACCEPTANCE.md`、`docs/P7-ACCEPTANCE.md`、`docs/P7.1-FIX.md` | 各期实测结论 |
| 变更历史 | `docs/CHANGELOG.md` | 每次实质改动一条，倒序 |

## 2. P1（文本层与用户标注）落地摘要

- 前端文件：`web/textlayer.js`（新增）、`web/index.html`、`web/reader.js`、`web/styles.css`；daemon / adapter 零改动。
- 锚点：`SelectionAnchor = { page, quote, char_start, char_end, segments, rect, truncated }`，`char_start` / `char_end` 为**页内字符索引**，与 `page` 同时传递，禁止只传 `quote`。
- 分层：`#pdf-canvas(0) → #charbox-canvas(2) → #text-layer(2) → #overlay(3)`，文本层必须低于 `#overlay`，否则 `.dot` 的 `pointer-events:auto` 被吃掉。
- 写入：`status:'accepted'` + `author:{kind:'human'}`；dot 附 `style:{color,shape,size}` 与 `level`。
- 人机区分：`data-ann-author="human"` 细虚线底纹，`Alt+A` 开关（`shugu.distinguishAuthor`）。
- 密度闸门：`humanGate`（`shugu.humanGate`，默认 `block`，`Alt+G` 切换）；`allow` 时自动 `/annotations/batch` + `skip_density_gate:true`。
- 已知与早期草稿的差异：跨页选择不产生多段 anchor（阅读器单页渲染，选区无法跨页）；Alt 划选按字符索引扩选，未启用 `#overlay` 矩形相交方案。细节见 `USER-FEATURES-DESIGN.md` §2.0 / §2.3 / §2.6。

## 3. 历史引用说明

- `docs/P1-ACCEPTANCE.md`（2026-11-25，浏览器阅读器基础能力）开头引用的「`DESIGN.md` §12」对应现行 `USER-FEATURES-DESIGN.md` 与 `FRONTEND-DESIGN.md` 的前身稿，本文件建立前的 `DESIGN.md` 已不在仓库中；查旧条款请以上述两份现行文档为准。
- 用户侧标注（收尾 3 · P1）本轮未新建独立验收报告，核验结论记在 `CHANGELOG.md` 2026-11-30 18:25 条目。

## 4. 最近同步

- 2026-11-30 18:25 — P1 落地核查与补齐后同步：`USER-FEATURES-DESIGN.md` §2.0/§2.3/§2.4/§2.6 校正，`AGENT.md` 能力表新增「用户侧选中与标注（P1 收尾3）」，本索引建立。
*（内容由AI生成，仅供参考）*
