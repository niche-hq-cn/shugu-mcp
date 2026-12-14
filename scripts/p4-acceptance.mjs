#!/usr/bin/env node
/**
 * P4 验收脚本：听课标记（转写 → 归一化 → 对齐）
 *
 * 验收口径（DESIGN §12 P4 行）：45 分钟课堂录音对齐率 ≥ 80%。
 * 本机没有真实课堂录音，故按「可控合成 + ground truth 回评」的方式验收：
 *   1) 从真实教材 TextMap 抽课本句（12~26 字、句内无逗号，保证一句对应一条转写）；
 *   2) 反向"口语化"：加填充词、句尾语气词、口吃、随机漏词，逼真模拟 ASR 输出；
 *   3) 按 4.5 字/秒 + 停顿估算时间轴，输出 SRT（45 分钟量级）；
 *   4) 掺入 5% 课堂行政句（点名/纪律）与 5% 闲聊句，检验非教学句过滤；
 *   5) 调 /lecture/plan 取完整草案，用 ground truth 回算 recall / precision / 页命中率。
 *
 * 用法：
 *   node scripts/p4-acceptance.mjs [--book=photosynthesis-p0] [--minutes=45] [--live]
 *   --live 会真实落库（默认只 dry_run），落库后可用 review_annotations 清理。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.SHUGU_DAEMON || 'http://127.0.0.1:7480';
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const BOOK = argOf('book', 'photosynthesis-p0');
const MINUTES = Number(argOf('minutes', '45'));
const LIVE = args.includes('--live');
const CPS = 4.5; // 中文口述语速：字/秒

/* ── 基础工具 ───────────────────────────────────────────── */

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${p} 非 JSON 响应: ${text.slice(0, 200)}`);
  }
  return json;
}

function mulberry32(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261126);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const fmtTime = (ms) => {
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
  const mm = String(ms % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${mm}`;
};

/* ── 课本句抽取（与 daemon 端切句口径一致：句末标点 + 行长过滤） ── */

const SENT_END = new Set(['。', '！', '？', '；', '…', '!', '?', ';']);
const hanCount = (s) => (s.match(/[\u4e00-\u9fa5]/g) || []).length;

function splitSentences(text) {
  const out = [];
  let buf = '';
  for (const ch of text) {
    buf += ch;
    if (SENT_END.has(ch)) {
      out.push(buf);
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf);
  return out;
}

function collectBookSentences(textmap) {
  const out = [];
  for (const page of textmap.pages ?? []) {
    for (const line of page.lines ?? []) {
      for (const raw of splitSentences(line.text ?? '')) {
        const text = raw.trim();
        const len = [...text].length;
        if (len < 12 || len > 26) continue; // 保证一句 ↔ 一条转写
        if (/[，、,]/.test(text)) continue; // 句内无逗号，避免软断拆句
        if (/^\d+(\.\d+)*\s/.test(text)) continue; // 章节标题（如「1.2 光合作用的总反应式」）不作讲稿句
        if (/^第[一二三四五六七八九十\d]+[章节]/.test(text)) continue;
        if (hanCount(text) < 8) continue;
        out.push({ page: page.page, text });
      }
    }
  }
  return out;
}

/* ── 口语化：课本句 → 逼真 ASR 文本 ────────────────────── */

const FILLER_PREFIX = ['嗯，', '那个，', '就是说，', '然后呢，', '这个，', '好我们来看，', '那么，'];
const TAIL = ['啊', '对吧', '嗯', '是吧', '对不对'];
const ADMIN = [
  '大家安静一下别说话了',
  '我们点个名啊',
  '手机都收起来',
  '下课休息十分钟',
  '这个平时分要算的',
  '期末考试时间到时候通知',
];
const CHATTER = [
  '上次课我们讲到细胞呼吸',
  '这个内容考试的时候会用到',
  '窗外怎么这么吵',
  '空调有点冷啊',
  '今天是几号来着',
];

function oralize(text, mode = 'punct') {
  let s = text.replace(/[。！？；：]/g, '');
  // 随机漏词：模拟 ASR 丢字（删一个 2 字词），不破坏主谓
  if (rnd() < 0.25 && [...s].length > 14) {
    const chars = [...s];
    const i = 6 + Math.floor(rnd() * (chars.length - 10));
    chars.splice(i, 2);
    s = chars.join('');
  }
  // 口吃：重复首字（如「光光合」）
  if (rnd() < 0.12) {
    const chars = [...s];
    s = chars[0] + chars.slice(0, 2).join('') + chars.slice(2).join('');
  }
  const head = pick(FILLER_PREFIX);
  const tail = pick(TAIL);
  // punct：模拟带句读的 ASR（faster-whisper + 中文标点模型）；raw：无标点，只能靠停顿补断
  return mode === 'punct' ? `${head}${s}${tail}。` : `${head}${s}${tail}`;
}

/* ── 合成 45 分钟 SRT + ground truth ───────────────────── */

function buildTranscript(bookSentences, mode = 'punct') {
  const avgLen = bookSentences.reduce((n, s) => n + [...s.text].length, 0) / bookSentences.length;
  const perSentenceSec = avgLen / CPS + 0.7;
  const targetCount = Math.round((MINUTES * 60) / perSentenceSec);
  const gapBase = mode === 'punct' ? 300 : 1100; // raw 模式靠停顿补断，间隙必须 > gap_break_sec(1.0)

  const items = [];
  let cursor = 0;
  let cycle = 0;
  while (items.length < targetCount) {
    const s = bookSentences[cursor % bookSentences.length];
    cursor++;
    if (cursor % bookSentences.length === 0) cycle++;
    items.push({ kind: 'book', page: s.page, src: s.text, text: oralize(s.text, mode) });
    // 每 ~22 句掺一条闲聊，每 ~40 句掺一条行政
    if (items.length % 22 === 0) items.push({ kind: 'chatter', page: null, src: '', text: pick(CHATTER) });
    if (items.length % 40 === 0) items.push({ kind: 'admin', page: null, src: '', text: pick(ADMIN) });
  }

  let t = 0;
  const srt = [];
  items.forEach((it, i) => {
    const dur = Math.max(900, Math.round(([...it.text].length / CPS) * 1000));
    it.t_start = Number((t / 1000).toFixed(3));
    it.t_end = Number(((t + dur) / 1000).toFixed(3));
    srt.push(`${i + 1}\n${fmtTime(t)} --> ${fmtTime(t + dur)}\n${it.text}\n\n`);
    t += dur + gapBase + Math.round(rnd() * 300);
  });

  return { srt: srt.join(''), items, durationSec: Math.round(t / 1000), cycles: cycle };
}

/* ── 回评：ground truth × plan 结果 ────────────────────── */

function evaluate(plan, items) {
  const byStart = new Map();
  for (const d of plan.drafts) byStart.set(Number(d.t_start.toFixed(2)), d);
  const missedStart = new Map();
  for (const m of plan.missed) missedStart.set(Number(m.t_start.toFixed(2)), m);
  const skippedStart = new Set(plan.skipped.map((s) => Number(s.sentence_id ? s.sentence_id : 0)));

  const book = items.filter((i) => i.kind === 'book');
  let matched = 0;
  let pageOk = 0;
  let wrongPage = 0;
  const wrongSamples = [];
  for (const it of book) {
    const d = byStart.get(Number(it.t_start.toFixed(2)));
    if (!d) continue;
    matched++;
    if (d.page_hint === it.page) pageOk++;
    else {
      wrongPage++;
      if (wrongSamples.length < 6) wrongSamples.push({ page_truth: it.page, page_got: d.page_hint, src: it.src });
    }
  }

  const noise = items.filter((i) => i.kind !== 'book');
  let noiseLeaked = 0;
  const leakedSamples = [];
  for (const it of noise) {
    const d = byStart.get(Number(it.t_start.toFixed(2)));
    if (d) {
      noiseLeaked++;
      if (leakedSamples.length < 5) leakedSamples.push({ kind: it.kind, text: it.text, page_got: d.page_hint });
    }
  }

  return {
    recall: book.length ? Number((matched / book.length).toFixed(4)) : 0,
    page_precision: matched ? Number((pageOk / matched).toFixed(4)) : 0,
    matched,
    book_sentences: book.length,
    wrong_page: wrongPage,
    wrong_samples: wrongSamples,
    noise_total: noise.length,
    noise_leaked: noiseLeaked,
    noise_leak_samples: leakedSamples,
    // 仅统计用，避免 lint 未使用
    skipped_count: skippedStart.size,
    missed_count: missedStart.size,
  };
}

/* ── 主流程 ─────────────────────────────────────────────── */

async function main() {
  const health = await api('GET', '/healthz');
  if (!health.ok) throw new Error('daemon 未就绪');
  console.log(`[p4] daemon pid=${health.pid} data_root=${health.data_root}`);

  const tmRes = await api('GET', `/books/${BOOK}/textmap`);
  const textmap = tmRes.textmap ?? tmRes;
  const bookSentences = collectBookSentences(textmap);
  if (bookSentences.length < 20) throw new Error(`课本可用句太少(${bookSentences.length})，无法验收`);
  console.log(`[p4] 课本可用句 ${bookSentences.length}（页 ${[...new Set(bookSentences.map((s) => s.page))].join(',')}）`);

  const cases = {};
  const srts = {};
  for (const mode of ['punct', 'raw']) {
    const { srt, items, durationSec } = buildTranscript(bookSentences, mode);
    srts[mode] = srt;
    console.log(`[p4] 合成转写(${mode}) ${items.length} 句 / ${(durationSec / 60).toFixed(1)} 分钟`);
    // 场景 A：算法能力（解除每页上限，量 recall）
    const planA = await api('POST', `/books/${BOOK}/lecture/plan?full=1`, {
      transcript: srt,
      format: 'srt',
      options: { max_marks_per_page: 100 },
    });
    if (!planA.ok) throw new Error(`plan 失败(${mode}): ${JSON.stringify(planA.error ?? planA)}`);
    const evalA = evaluate(planA, items);
    console.log(
      `[p4] ${mode}/能力：recall=${(evalA.recall * 100).toFixed(1)}% 页准确=${(evalA.page_precision * 100).toFixed(
        1,
      )}% 命中=${evalA.matched}/${evalA.book_sentences} 噪声泄漏=${evalA.noise_leaked}/${evalA.noise_total}`,
    );
    cases[mode] = {
      plan_id: planA.plan_id,
      duration_sec: durationSec,
      utterances: items.length,
      book_sentences: items.filter((i) => i.kind === 'book').length,
      noise_sentences: items.filter((i) => i.kind !== 'book').length,
      stats: planA.stats,
      evaluation: evalA,
    };
  }

  // 场景 B：默认参数（每页 6 条上限 + 密度闸门联动）+ 落库预演
  const planB = await api('POST', `/books/${BOOK}/lecture/plan`, { transcript: srts.punct, format: 'srt' });
  if (!planB.ok) throw new Error(`planB 失败: ${JSON.stringify(planB.error ?? planB)}`);

  const apply = await api('POST', `/books/${BOOK}/lecture/apply`, {
    plan_id: planB.plan_id,
    only: 'hit+weak',
    dry_run: LIVE !== true,
  });
  if (!apply.ok) throw new Error(`apply 失败: ${JSON.stringify(apply.error ?? apply)}`);

  // 被拒只允许来自密度闸门（该书已有 P3 的 29 条 pending，页容量本就紧张，拒绝是设计行为而非缺陷）
  const codes = Object.keys(apply.rejected_by_code ?? {});
  const pass = {
    recall_punct_ge_80pct: cases.punct.evaluation.recall >= 0.8,
    page_precision_ge_90pct: cases.punct.evaluation.page_precision >= 0.9,
    recall_raw_ge_60pct: cases.raw.evaluation.recall >= 0.6,
    noise_leak_ok:
      cases.punct.evaluation.noise_leaked <= Math.max(1, Math.round(cases.punct.evaluation.noise_total * 0.1)),
    density_gate_ok: apply.rejected === 0 || codes.every((c) => c === 'DENSITY_EXCEEDED'),
  };
  const allPass = Object.values(pass).every(Boolean);

  // 转写原文留档，便于复现同一份输入
  const tempDir = path.join(repoRoot, 'temp');
  await mkdir(tempDir, { recursive: true });
  for (const [mode, srt] of Object.entries(srts)) {
    await writeFile(path.join(tempDir, `p4-transcript-${mode}.srt`), srt, 'utf8');
  }

  const report = {
    phase: 'P4',
    generated_at: new Date().toISOString(),
    book_id: BOOK,
    daemon: { pid: health.pid, data_root: health.data_root },
    input: {
      minutes: MINUTES,
      book_sentences_available: bookSentences.length,
      source_pages: [...new Set(bookSentences.map((s) => s.page))].sort((a, b) => a - b),
      modes: { punct: '带句读 ASR（faster-whisper + 标点）', raw: '无标点 ASR（仅靠停顿补断）' },
    },
    case_a_capability: cases,
    case_b_default: {
      plan_id: planB.plan_id,
      stats: planB.stats,
      sample_drafts: planB.drafts,
      apply: {
        mode: LIVE ? 'live' : 'dry_run',
        selected: apply.selected,
        created: apply.created,
        rejected: apply.rejected,
        density: apply.density,
        samples: apply.samples,
      },
    },
    checks: pass,
    verdict: allPass ? 'PASS' : 'FAIL',
  };

  const outDir = path.join(repoRoot, 'output');
  await mkdir(outDir, { recursive: true });
  // 报告按参数分名留档（避免不同时长/模式互相覆盖），同时刷新一份固定名指向最近一次
  const stamp = `${MINUTES}min${LIVE ? '-live' : '-dry'}`;
  report.params = { book: BOOK, minutes: MINUTES, live: LIVE, daemon: BASE };
  const outFile = path.join(outDir, `p4-acceptance-report-${stamp}.json`);
  await writeFile(outFile, JSON.stringify(report, null, 2), 'utf8');
  await writeFile(path.join(outDir, 'p4-acceptance-report.json'), JSON.stringify(report, null, 2), 'utf8');

  console.log(`[p4] B/默认：命中 ${planB.stats.matched_hit} 及旁批 ${planB.stats.matched_weak}，未命中 ${planB.stats.missed}，跳过 ${planB.stats.sentences_skipped}`);
  console.log(`[p4] apply(${LIVE ? 'live' : 'dry_run'})：选中 ${apply.selected} 建 ${apply.created} 拒 ${apply.rejected}`);
  console.log(`[p4] checks=${JSON.stringify(pass)} → ${report.verdict}`);
  console.log(`[p4] 报告：${outFile}`);
  if (!allPass) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[p4] 验收失败:', err?.message ?? err);
  if (err?.stack) console.error(err.stack.split('\n').slice(0, 4).join('\n'));
  process.exitCode = 1;
});
