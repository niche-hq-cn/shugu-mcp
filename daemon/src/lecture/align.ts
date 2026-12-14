/**
 * P4 对齐层：口语句 ↔ 课本句
 *
 * 为什么用字符二元组（bigram）而不是分词：中文课堂口语无标点、术语密集，
 * 引入分词器既增加依赖又带来未登录词问题；bigram 对「光反应阶段」这类术语
 * 仍然敏感（光反/反应/应阶/阶段），且无需词典，可解释、可调参。
 *
 * 打分（对候选句）：
 *   coverage = 命中 gram 数 / 口语句 gram 数        —— 口语句有多少落在课本句里
 *   dice     = 2 × 命中 / (两侧 gram 数之和)        —— 长度平衡约束
 *   score    = 0.6 × coverage + 0.4 × dice
 * 再叠加「课堂按书序推进」的顺序先验（hint_page 附近微加成）。
 *
 * 候选召回靠倒排索引（gram → 句序号），复杂度与口语句数线性相关，
 * 不随课本句数爆炸；45 分钟课程（约 400 句）× 整本教材句库可在秒级完成。
 */
import { ApiError, ERROR_CODES } from '../types.js';
import type { TextMap } from '../types.js';
import type { AlignResult, BookSentence, LectureOptions } from './types.js';

/** 顺序先验：候选页在 hint_page 之后（含）的允许窗口 */
const FORWARD_WINDOW = 10;
/** 顺序先验系数：窗口内轻微加成，明显回退则轻微衰减 */
const BONUS_IN_WINDOW = 1.06;
const PENALTY_BACKWARD = 0.94;
/** 单句最多重排的候选数 */
const TOP_CANDIDATES = 8;
/** 进句库的最小长度（过滤页码、图注、孤立编号） */
const MIN_BOOK_SENTENCE_CHARS = 8;
/** 过短口语句的置信度折扣：短句 gram 少、dice 分母小，容易虚高命中闲聊句 */
const SHORT_UTTER_CHARS = 12;
const SHORT_UTTER_STEP = 0.035;
const SHORT_UTTER_MIN = 0.6;
/** 低于此字数的口语句不参与对齐（打点没有信息量，且极易偶然命中） */
const MIN_UTTER_CHARS = 6;
/** 8 字以下的口语句按更严阈值判定，避免"空调有点冷"这类环境噪声打点 */
const STRICT_UTTER_CHARS = 8;
const STRICT_HIT_FACTOR = 1.3;

const SENT_END = new Set(['。', '！', '？', '；', '…', '!', '?', ';']);
const KEEP_RE = /[\u4e00-\u9fa5A-Za-z0-9]/;

export interface BookSentenceIndex {
  sentences: BookSentence[];
  /** gram → 句序号列表（倒排索引） */
  postings: Map<string, number[]>;
  pages: number[];
}

/** 提取参与匹配的字符序列：仅汉字/字母/数字，去标点空白 */
export function matchChars(text: string): string[] {
  const out: string[] = [];
  for (const ch of text) {
    if (KEEP_RE.test(ch)) out.push(ch.toLowerCase());
  }
  return out;
}

/** 字符二元组集合；单字文本退化为 unigram */
export function gramsOf(text: string): Set<string> {
  const chars = matchChars(text);
  const grams = new Set<string>();
  if (chars.length === 1) {
    grams.add(chars[0]);
    return grams;
  }
  for (let i = 0; i + 1 < chars.length; i++) grams.add(chars[i] + chars[i + 1]);
  return grams;
}

function countHanChars(text: string): number {
  let n = 0;
  for (const ch of text) if (/[\u4e00-\u9fa5]/.test(ch)) n++;
  return n;
}

/** 按句末标点切分一段文本（保留标点），返回带行内偏移的片段 */
function splitLineSentences(lineText: string): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  const chars = Array.from(lineText);
  let buf = '';
  let start = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (!buf) start = i;
    buf += ch;
    if (SENT_END.has(ch)) {
      out.push({ text: buf, offset: start });
      buf = '';
    }
  }
  if (buf.trim()) out.push({ text: buf, offset: start });
  return out;
}

/**
 * 构建课本句库 + 倒排索引。
 * page_from / page_to 限定范围（只讲某章时显著提速，也避免跨章同句误命）；
 * 若 textmap 的行缺少 canonical 偏移，直接报错并提示重建 —— 锚点不可靠时宁可拒绝。
 */
export function buildBookSentenceIndex(
  textmap: TextMap,
  range: { page_from?: number; page_to?: number } = {},
): BookSentenceIndex {
  const from = range.page_from ?? 1;
  const to = range.page_to ?? Number.MAX_SAFE_INTEGER;
  const sentences: BookSentence[] = [];
  const postings = new Map<string, number[]>();
  const pages = new Set<number>();

  for (const page of textmap.pages) {
    if (page.page < from || page.page > to) continue;
    for (const line of page.lines) {
      if (typeof line.char_start !== 'number' || typeof line.char_end !== 'number') {
        throw new ApiError(
          ERROR_CODES.INTERNAL_ERROR,
          `TextMap 缺少行级 canonical 偏移（P${page.page}），无法做听课对齐；请重新导入该书以重建 textmap`,
          409,
          { page: page.page },
        );
      }
      for (const piece of splitLineSentences(line.text)) {
        const text = piece.text.trim();
        if (Array.from(text).length < MIN_BOOK_SENTENCE_CHARS) continue;
        if (countHanChars(text) < 6) continue;
        const charStart = line.char_start + piece.offset;
        const charEnd = charStart + Array.from(piece.text).length;
        if (charEnd > line.char_end + 1) continue; // 防御：脏行直接丢，不产出错锚点
        const grams = gramsOf(text);
        if (!grams.size) continue;
        const idx = sentences.length;
        sentences.push({
          id: `B${String(idx + 1).padStart(5, '0')}`,
          page: page.page,
          char_start: charStart,
          char_end: charEnd,
          text,
          grams,
        });
        pages.add(page.page);
        for (const g of grams) {
          const list = postings.get(g);
          if (list) list.push(idx);
          else postings.set(g, [idx]);
        }
      }
    }
  }

  if (!sentences.length) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      `指定页区间（${from}-${to === Number.MAX_SAFE_INTEGER ? '末页' : to}）内没有可用课本句，无法对齐`,
      400,
      { page_from: from, page_to: range.page_to ?? null },
    );
  }

  return { sentences, postings, pages: [...pages].sort((a, b) => a - b) };
}

export interface AlignOptions {
  hit_min: number;
  note_min: number;
  tie_epsilon: number;
  /** 上一命中页：用于顺序先验 */
  hint_page?: number;
}

/**
 * 单句对齐。hint_page 由调用方沿时间轴滚动维护（课堂按书序推进），
 * 用于化解「同一句话在不同页重复出现」的歧义。
 */
export function alignSentence(text: string, index: BookSentenceIndex, options: AlignOptions): AlignResult {
  const grams = gramsOf(text);
  if (!grams.size) {
    return { verdict: 'miss', score: 0, runner_up: 0, book: null };
  }

  // 0) 长度门槛 + 长度置信度：短口语句即使 bigram 全中也不宜直接判 hit（闲聊/环境噪声）
  const utterChars = matchChars(text).length;
  if (utterChars < MIN_UTTER_CHARS) {
    return { verdict: 'miss', score: 0, runner_up: 0, book: null };
  }
  const lenConfidence =
    utterChars >= SHORT_UTTER_CHARS
      ? 1
      : Math.max(SHORT_UTTER_MIN, 1 - (SHORT_UTTER_CHARS - utterChars) * SHORT_UTTER_STEP);
  const hitMin =
    utterChars < STRICT_UTTER_CHARS ? Math.min(0.92, options.hit_min * STRICT_HIT_FACTOR) : options.hit_min;

  // 1) 倒排召回：累计每句命中的 gram 数
  const counts = new Map<number, number>();
  for (const g of grams) {
    const list = index.postings.get(g);
    if (!list) continue;
    for (const i of list) counts.set(i, (counts.get(i) ?? 0) + 1);
  }
  if (!counts.size) {
    return { verdict: 'miss', score: 0, runner_up: 0, book: null };
  }

  // 2) 只对命中数最高的若干候选做完整打分
  const candidates = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_CANDIDATES)
    .map(([idx, inter]) => {
      const book = index.sentences[idx];
      const coverage = inter / grams.size;
      const dice = (2 * inter) / (grams.size + book.grams.size);
      let score = 0.6 * coverage + 0.4 * dice;
      const hint = options.hint_page;
      if (typeof hint === 'number') {
        if (book.page >= hint && book.page <= hint + FORWARD_WINDOW) score *= BONUS_IN_WINDOW;
        else if (book.page < hint - 1) score *= PENALTY_BACKWARD;
      }
      return { book, score: Math.min(1, score * lenConfidence), inter };
    })
    .sort((a, b) => b.score - a.score);

  const best = candidates[0];
  const second = candidates[1];
  const runnerUp = second?.score ?? 0;
  const ambiguous = Boolean(second && best.score - second.score < options.tie_epsilon);

  const verdict: AlignResult['verdict'] =
    best.score >= hitMin ? 'hit' : best.score >= options.note_min ? 'weak' : 'miss';

  return {
    verdict,
    score: Number(best.score.toFixed(4)),
    runner_up: Number(runnerUp.toFixed(4)),
    book: verdict === 'miss' ? null : best.book,
    runner_book: ambiguous ? second?.book ?? null : null,
    ambiguous: ambiguous || undefined,
  };
}

/**
 * 从课本句里取一段"可落库的引文"：
 * - hit：整句（超过 maxQuote 时按逗号/顿号截到预算内），保持语义完整
 * - weak：取句首短引文（8~16 字）作为旁批锚点，避免旁批挂在一长串文字上
 */
export function pickQuote(book: BookSentence, maxQuote: number, mode: 'whole' | 'head' = 'whole'): string {
  // textmap 行切会把英文缩写（如 "Re）"）劈在词中，导致引文以 "re）" 之类残片开头；落库前统一去掉
  const cleaned = book.text.trim().replace(/^[A-Za-z]{1,4}[）)]/, '').trim();
  const text = cleaned || book.text.trim();
  const chars = Array.from(text);
  if (mode === 'head') {
    const headLen = Math.min(chars.length, 14);
    let slice = chars.slice(0, Math.max(8, Math.min(headLen, 14))).join('');
    // 收尾不要停在标点上
    slice = slice.replace(/[，、,。；;：:]+$/, '');
    // 太短则回归整句（整句通常也不长）
    return Array.from(slice).length >= 4 ? slice : text;
  }
  if (chars.length <= maxQuote) return text;

  // 超过预算：按标点切段累积
  const segments = text.split(/(?<=[，、,。；;：:])/);
  let out = '';
  for (const seg of segments) {
    if (Array.from(out + seg).length > maxQuote) break;
    out += seg;
  }
  if (!out) out = chars.slice(0, maxQuote).join('');
  out = out.replace(/[，、,；;：:]+$/, '');
  return Array.from(out).length >= 4 ? out : chars.slice(0, maxQuote).join('');
}
