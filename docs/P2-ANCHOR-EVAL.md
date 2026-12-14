---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 0a99612920189c260ac03622408bcbb9_5a614de9e8e911f1aa8b525400dc9a98
    ReservedCode1: a1+yqu8nlaoQPVX18uglP6OP1Td5iZflmldZkxsMsm9b+Iz064jpKQfGU0E3ZowbaZyVaaorYH3imM+MfBwvxfbA1qvfxAkWnBMuSiI/I//Kb8oFsKt4Wf3XnF+ORvSjHVsmvvz76GvkIvUDz8+9ASDfHOI0btefFRhrH+NeNqQkEf0RtgkjRuJ2nY8=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 0a99612920189c260ac03622408bcbb9_5a614de9e8e911f1aa8b525400dc9a98
    ReservedCode2: a1+yqu8nlaoQPVX18uglP6OP1Td5iZflmldZkxsMsm9b+Iz064jpKQfGU0E3ZowbaZyVaaorYH3imM+MfBwvxfbA1qvfxAkWnBMuSiI/I//Kb8oFsKt4Wf3XnF+ORvSjHVsmvvz76GvkIvUDz8+9ASDfHOI0btefFRhrH+NeNqQkEf0RtgkjRuJ2nY8=
---

# P2 验收报告：锚定质量（Baseline）

> 生成时间：2026-11-25
> 样本书：`photosynthesis-p0`（10 页 / 4478 字 / 166 行）
> 脚本：`temp/p2-anchor-eval.mjs`（只读，不写任何标注）
> 原始数据：`temp/p2-anchor-eval.json`

## 1. 验收标准

DESIGN §12 P2：50 条随机 quote，锚定成功率 **≥95%**；失败用例必须**附候选片段**。

匹配契约（DESIGN §5.2）：精确 → 归一化 → 模糊（Levenshtein ≥0.90）→ 失败返回 `ANCHOR_NOT_FOUND` + 3 个候选。

## 2. 结果总览

| 指标 | 实测 | 标准 | 判定 |
|---|---|---|---|
| 核心样本锚定成功率 | **55/56 = 98.2%** | ≥95% | **PASS** |
| 失败用例附候选 | **1/1** | 必须附候选 | PASS |
| 样本量 | 56（核心）+ 4（跨页契约桶） | ≥50 | PASS |
| 延迟 p50 / p95 / max | 0.03ms / 19.19ms / 40.08ms（进程内） | — | 参考值 |
| 落页准确率 | 55/55 命中预期页 | 100% | PASS |

## 3. 分桶明细

| 桶 | 样本 | 通过 | 通过率 | 匹配层级分布 |
|---|---|---|---|---|
| A 短引文 2–4 字 | 8 | 8 | 100% | exact 8 |
| B 常规引文 8–30 字 | 8 | 8 | 100% | exact 8 |
| C 长引文 60–120 字 | 6 | 6 | 100% | exact 6 |
| D 跨行引文（含换行） | 8 | 8 | 100% | exact 8 |
| E 空格干扰（插空格） | 6 | 6 | 100% | normalized 6 |
| F 标点变体（中→英标点） | 6 | 6 | 100% | normalized 6 |
| G 全角数字字母 | 6 | 6 | 100% | exact 5 / normalized 1 |
| H 单字误标（模糊） | 8 | 7 | 87.5% | fuzzy 7 |
| **核心合计** | **56** | **55** | **98.2%** | exact 41 / normalized 13 / fuzzy 7 |
| I 跨页引文（契约桶） | 4 | 0 | 0% | 全部被 `VALIDATION_ERROR` 拒绝 |

### 3.1 唯一失败用例

```
quote: "4）化石能源基础某煤炭、石油和天然"
→ ANCHOR_NOT_FOUND，candidates=2（首位 score 0.7692，指向正确原文"化石能源基础：煤炭、石油和天然气"）
```

失败原因：单字误标使相似度降至 0.7692，低于 DESIGN 固化的 0.90 阈值。候选已给出且首位正确，Agent 可据此修正后重试——**符合 DESIGN「失败不猜、返回候选」的契约**。

### 3.2 跨页契约桶（I 桶）现状

4/4 条跨页引文全部返回：

```
VALIDATION_ERROR: quote 跨越了页面边界，请拆分为单页内的连续片段后重新提交
details: { char_start, char_end, page_start, page_end }
```

**不附候选片段**。这与 DESIGN §5.2「失败必须返回候选」不一致，且是真实使用中的高频路径：Agent 通过 `get_chapter_text` 取回的是多页文本（带 `【P页码】` 分隔），按章节语义引用时极易跨页。

## 4. 结论

1. **P2 锚定质量基线达标**：核心样本 98.2% ≥ 95%，失败用例附候选，落页 100% 准确，延迟在可接受范围。
2. **一个契约缺口**：跨页 quote 被硬拒绝且无候选，Agent 无法自助恢复。建议按 P2 完善项处理（见 §5）。
3. 模糊阈值 0.90 由 DESIGN 固化，本报告不改动，仅记录 H 桶 87.5% 的实际表现。

## 5. 待决策事项

| 编号 | 事项 | 建议 | 影响面 |
|---|---|---|---|
| P2-D1（**已结项 2026-11-26，方案 B：按页切段**） | 跨页 quote 处理 | 不再抛 `VALIDATION_ERROR`，改为返回结构化可分页候选：给出 `page_start/page_end` 与每页内的可锚定子片段（≤3 条），错误码沿用 `ANCHOR_NOT_FOUND` 加 `reason=SPANS_PAGES`，Agent 可直接改用子片段重试 | `daemon/src/anchoring.ts`、`AGENT.md`、本报告 |
| P2-D2 | 模糊阈值 | 保持 0.90 不变（DESIGN 固化）；若后续误标重试频繁，再按引文长度做自适应 | `daemon/src/anchoring.ts` |

## 6. 复现方式

```powershell
cd <项目根>
node temp\p2-anchor-eval.mjs
# 随机种子固定为 20261126，多次运行结果一致
```
## 7. B 方案复测（2026-11-26）

跨页锚定改为「按页切段」后，验收脚本升级 v3：原 I 桶（契约桶）改名「I_跨页引文」，样本由 4 条增至 8 条，并**纳入核心统计**。

| 指标 | 改造前（v2） | 改造后（v3） |
|---|---|---|
| 核心 | 55/56 = 98.2% | 63/64 = 98.4% |
| 跨页桶 | 4/4 被 `VALIDATION_ERROR` 拒绝 | 8/8 锚定成功，结构合格 8/8 |
| 失败带候选 | 1/1 | 1/1 |
| 判定 | PASS（跨页另列） | PASS（跨页纳入） |

跨页结构校验口径：`anchor.spans` 段数 ≥2、`anchor.pages` 长度 ≥2、每段 `bboxes` 与 `line_bboxes` 均非空。

端到端复核（真实 daemon，127.0.0.1:7480）：

- POST 跨 P9–P10 引文 → `pages: [9, 10]`，`spans` 为 (P9, 3 盒) + (P10, 18 盒)，`warning` =「quote 跨 P9–P10，已按页切分为 2 段」；
- `GET /annotations?page=9` 与 `?page=10` 均命中该标注，`?page=11` 不命中；
- 测试标注随后 DELETE 清理，书库标注总数仍为 12（未污染数据）。

复现：`node temp\p2-anchor-eval.mjs`

*（内容由AI生成，仅供参考）*
