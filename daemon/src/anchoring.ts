/**
 * quote → 字符区间 → 实测 bbox 的锚定解析（DESIGN.md §5 / P0 已实现四级匹配基础）
 * 铁律：Agent 只提交 quote，绝不接受坐标；失败不猜、不降级。
 */
import { ApiError, ERROR_CODES } from './types.js';
import type { AnchorCandidate, AnchorSegment, BBox, ResolvedAnchor, TextMap } from './types.js';
import type { BookIndex } from './textmap.js';

const MAX_HITS = 50;

export interface NormalizedText {
  norm: string;
  /** norm 中每个字符对应的原文索引 */
  map: number[];
}

/** 归一化：NFKC（全角→半角）+ 去控制字符 + 去空白 + 去标点/符号 + 小写 */
function normalizeChar(ch: string): string | null {
  // PDF 字体缺 ToUnicode 映射时 pdfjs 会抽出 U+0000，属不可检索占位，直接丢弃
  if (/[\u0000-\u001F\u007F]/.test(ch)) return null;
  const n = ch.normalize('NFKC');
  if (!n) return null;
  if (/[\s\u3000]/.test(n)) return null;
  if (/[\p{P}\p{S}]/u.test(n)) return null;
  return n.toLowerCase();
}

export function normalizeWithMap(text: string, from = 0, to = text.length): NormalizedText {
  let norm = '';
  const map: number[] = [];
  for (let i = from; i < to; i++) {
    const c = normalizeChar(text[i]);
    if (c === null) continue;
    for (const cc of c) {
      norm += cc;
      map.push(i);
    }
  }
  return { norm, map };
}

export function normalizeText(text: string): string {
  return normalizeWithMap(text).norm;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

interface Hit {
  start: number;
  end: number;
  score: number;
  match: 'exact' | 'normalized' | 'fuzzy';
}

function findExact(index: BookIndex, quote: string, from: number, to: number): Hit[] {
  const hits: Hit[] = [];
  let pos = from;
  let guard = 0;
  while (pos <= to && guard++ < MAX_HITS * 4) {
    const found = index.canonical.indexOf(quote, pos);
    if (found < 0 || found + quote.length > to) break;
    hits.push({ start: found, end: found + quote.length, score: 1, match: 'exact' });
    if (hits.length >= MAX_HITS) break;
    pos = found + 1;
  }
  return hits;
}

function findNormalized(index: BookIndex, quote: string, from: number, to: number): Hit[] {
  const q = normalizeText(quote);
  if (!q.length) return [];
  const scope = normalizeWithMap(index.canonical, from, to);
  const hits: Hit[] = [];
  let pos = 0;
  let guard = 0;
  while (guard++ < MAX_HITS * 4) {
    const found = scope.norm.indexOf(q, pos);
    if (found < 0) break;
    const startOrig = scope.map[found];
    const endOrig = scope.map[found + q.length - 1] + 1;
    hits.push({ start: startOrig, end: endOrig, score: 1, match: 'normalized' });
    if (hits.length >= MAX_HITS) break;
    pos = found + 1;
  }
  return hits;
}

function fuzzyScan(index: BookIndex, quote: string, from: number, to: number): Array<Hit & { window: number }> {
  const q = normalizeText(quote);
  if (q.length < 2) return [];
  const scope = normalizeWithMap(index.canonical, from, to);
  const n = q.length;
  if (scope.norm.length < n) return [];
  const out: Array<Hit & { window: number }> = [];
  const maxWindow = Math.min(scope.norm.length - n, 50000);
  let best = -1;
  let bestScore = 0;
  for (let w = 0; w <= maxWindow; w++) {
    const win = scope.norm.slice(w, w + n);
    if (win === q) {
      best = w;
      bestScore = 1;
      break;
    }
    const dist = levenshtein(q, win);
    const score = 1 - dist / Math.max(n, n);
    if (score > bestScore) {
      bestScore = score;
      best = w;
    }
    if (score >= 0.98) break;
  }
  if (best >= 0 && bestScore >= 0.9) {
    out.push({
      start: scope.map[best],
      end: scope.map[Math.min(best + n - 1, scope.map.length - 1)] + 1,
      score: Number(bestScore.toFixed(4)),
      match: 'fuzzy',
      window: best,
    });
  }
  return out;
}

/** 失败时给出 3 个最相似候选片段 */
function topCandidates(index: BookIndex, quote: string, from: number, to: number, limit = 3): AnchorCandidate[] {
  const q = normalizeText(quote);
  if (q.length < 2) return [];
  const scope = normalizeWithMap(index.canonical, from, to);
  const n = q.length;
  if (scope.norm.length < n) return [];
  const scored: Array<{ w: number; score: number }> = [];
  const step = Math.max(1, Math.floor(n / 6));
  for (let w = 0; w + n <= scope.norm.length; w += step) {
    const win = scope.norm.slice(w, w + n);
    const dist = levenshtein(q, win);
    const score = 1 - dist / n;
    if (score >= 0.2) scored.push({ w, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked: Array<{ w: number; score: number }> = [];
  for (const s of scored) {
    if (picked.some((p) => Math.abs(p.w - s.w) < n)) continue;
    picked.push(s);
    if (picked.length >= limit) break;
  }
  // 保底：整页都与 quote 差异极大（如 Agent 臆造引文）时，给出该范围内均匀分布的片段，
  // 让 Agent 有真实文本可对照修正，而不是收到一个空候选列表。
  if (!picked.length) {
    const span = Math.max(1, scope.norm.length - n);
    for (let k = 0; k < limit; k++) {
      const w = Math.min(scope.norm.length - n, Math.floor((span * k) / Math.max(1, limit - 1 || 1)));
      if (w < 0) break;
      picked.push({ w, score: 0 });
    }
  }
  return picked.map((p) => {
    const start = scope.map[p.w];
    const end = scope.map[Math.min(p.w + n - 1, scope.map.length - 1)] + 1;
    return {
      page: pageOf(index, start),
      excerpt: makeExcerpt(index.canonical, start, end),
      score: Number(p.score.toFixed(4)),
    };
  });
}

export function pageOf(index: BookIndex, offset: number): number {
  for (const [page, range] of index.pageRanges) {
    if (offset >= range.start && offset < range.end) return page;
  }
  return 1;
}

function makeExcerpt(canonical: string, start: number, end: number, padding = 18): string {
  const s = Math.max(0, start - padding);
  const e = Math.min(canonical.length, end + padding);
  return canonical
    .slice(s, e)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 按页切分锚定片段（B 方案：跨页锚定）。
 * 每页坐标系独立，跨页引文不再拒绝，而是切成 segments 交由渲染层逐段换算。
 */
function collectSpans(
  index: BookIndex,
  textmap: TextMap,
  start: number,
  end: number,
): { segments: AnchorSegment[]; page: number } {
  const segments: AnchorSegment[] = [];
  let cur: AnchorSegment | null = null;
  for (let o = start; o < end; o++) {
    const ci = index.charIndex[o];
    if (!ci) continue; // 换行等无盒字符不产生坐标，也不切段
    if (!cur || cur.page !== ci.page) {
      cur = { page: ci.page, char_start: o, char_end: o + 1, quote: '', bboxes: [], line_bboxes: [] };
      segments.push(cur);
    }
    cur.char_end = o + 1;
    cur.bboxes.push(ci.box.bbox);
  }
  const page = segments.length ? segments[0].page : pageOf(index, start);
  for (const seg of segments) {
    seg.quote = index.canonical.slice(seg.char_start, seg.char_end);
    const tp = textmap.pages.find((p) => p.page === seg.page);
    if (!tp) continue;
    for (const line of tp.lines) {
      const ls = line.char_start ?? 0;
      const le = line.char_end ?? 0;
      if (ls < seg.char_end && le > seg.char_start) seg.line_bboxes.push(line.bbox);
    }
  }
  return { segments, page };
}

export interface ResolveOptions {
  page?: number;
  occurrence?: number;
  /** P1：人类选区给出的字符区间（canonical 口径），优先级高于 quote 反查 */
  char_start?: number;
  char_end?: number;
}

/**
 * P1：按字符区间直接锚定（用户侧选中用）。
 * 为什么需要：仅靠 quote 反查时，同一句话在书内多处出现会按“首次出现”兜底，
 * 历史上已出现过 quote 落到别的页的事故；前端文本层本来就持有精确偏移，
 * 直接按偏移取 bbox 既准又快。返回 null 表示区间不可用（越界 / 与 page 矛盾 /
 * 与 quote 归一化后完全对不上），由调用方回退到四级匹配，绝不猜测。
 */
function tryAnchorByRange(
  index: BookIndex,
  textmap: TextMap,
  quote: string,
  options: ResolveOptions,
): ResolveResult | null {
  const s0 = options.char_start;
  const e0 = options.char_end;
  if (typeof s0 !== 'number' || typeof e0 !== 'number') return null;
  const start = Math.floor(s0);
  const end = Math.floor(e0);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start || end > index.canonical.length) return null;
  // 硬约束：page 与字符偏移必须同时成立，起始字符不在声明页上即视为不可信
  if (typeof options.page === 'number' && pageOf(index, start) !== options.page) return null;

  const actual = index.canonical.slice(start, end);
  // 与前端 quote 做归一化一致性校验，防止前端 textmap 与本机版本错位
  const qn = normalizeText(quote ?? '');
  const an = normalizeText(actual);
  if (qn && an && !an.includes(qn) && !qn.includes(an)) return null;

  const { segments, page } = collectSpans(index, textmap, start, end);
  if (!segments.length) return null;

  const pages = Array.from(new Set(segments.map((seg) => seg.page))).sort((a, b) => a - b);
  const anchor: ResolvedAnchor = {
    page,
    quote: actual,
    char_start: start,
    char_end: end,
    bboxes: segments.flatMap((seg) => seg.bboxes),
    line_bboxes: segments.flatMap((seg) => seg.line_bboxes),
    spans: segments,
    pages,
    spans_pages: segments.length > 1,
    match: 'exact',
    score: 1,
  };
  const warning = anchor.spans_pages
    ? `quote 跨 ${pages.map((p) => `P${p}`).join('–')}，已按页切分为 ${segments.length} 段；渲染请用 spans 逐段取坐标`
    : undefined;
  return { anchor, warning };
}

export interface ResolveResult {
  anchor: ResolvedAnchor;
  ambiguous?: boolean;
  candidates?: AnchorCandidate[];
  warning?: string;
}

/**
 * 四级匹配解析：精确 → 归一化 → 模糊（≥0.90）→ 失败（带候选）。
 * occurrence/page 用于消歧；不传时取第一处并显式提示 ambiguous。
 */
export function resolveQuote(
  index: BookIndex,
  textmap: TextMap,
  quote: string,
  options: ResolveOptions = {},
): ResolveResult {
  // P1：人类选区带精确字符区间时直接锚定（绕过 quote 长度上限与多处命中歧义）
  const byRange = tryAnchorByRange(index, textmap, quote ?? '', options);
  if (byRange) return byRange;

  const q = quote ?? '';
  if (q.length < 2 || q.length > 120) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'quote 长度必须在 2~120 字符之间', 400, {
      length: q.length,
    });
  }

  let from = 0;
  let to = index.canonical.length;
  if (typeof options.page === 'number') {
    const range = index.pageRanges.get(options.page);
    if (!range) {
      throw new ApiError(ERROR_CODES.PAGE_OUT_OF_RANGE, `页码超出范围：${options.page}`, 400, {
        page: options.page,
        max_page: textmap.pages.length,
      });
    }
    from = range.start;
    to = range.end;
  }

  let hits: Hit[] = findExact(index, q, from, to);
  if (!hits.length) hits = findNormalized(index, q, from, to);
  if (!hits.length) {
    const fuzzy = fuzzyScan(index, q, from, to);
    if (fuzzy.length) {
      const best = fuzzy[0];
      hits = [{ start: best.start, end: best.end, score: best.score, match: 'fuzzy' }];
    }
  }

  if (!hits.length) {
    const candidates = topCandidates(index, q, from, to);
    throw new ApiError(ERROR_CODES.ANCHOR_NOT_FOUND, `quote 匹配失败：${q}`, 422, {
      quote: q,
      page: options.page ?? null,
      candidates,
    });
  }

  if (typeof options.occurrence === 'number') {
    if (options.occurrence < 1 || options.occurrence > hits.length) {
      throw new ApiError(ERROR_CODES.ANCHOR_NOT_FOUND, `occurrence=${options.occurrence} 超出命中数 ${hits.length}`, 422, {
        quote: q,
        total_hits: hits.length,
        candidates: hits.slice(0, 3).map((h) => ({
          page: pageOf(index, h.start),
          excerpt: makeExcerpt(index.canonical, h.start, h.end),
          score: h.score,
        })),
      });
    }
    hits = [hits[options.occurrence - 1]];
  }

  const hit = hits[0];
  const { segments, page } = collectSpans(index, textmap, hit.start, hit.end);
  const anchor: ResolvedAnchor = {
    page,
    quote: index.canonical.slice(hit.start, hit.end),
    char_start: hit.start,
    char_end: hit.end,
    bboxes: segments.flatMap((s) => s.bboxes),
    line_bboxes: segments.flatMap((s) => s.line_bboxes),
    spans: segments,
    pages: Array.from(new Set(segments.map((s) => s.page))),
    spans_pages: segments.length > 1,
    match: hit.match,
    score: hit.score,
  };
  const spanWarning = anchor.spans_pages
    ? `quote 跨 ${anchor.pages.map((p) => `P${p}`).join('–')}，已按页切分为 ${anchor.spans.length} 段；渲染请用 spans 逐段取坐标`
    : undefined;;

  if (hits.length > 1 && typeof options.occurrence !== 'number') {
    const candidates: AnchorCandidate[] = hits.slice(0, 5).map((h) => ({
      page: pageOf(index, h.start),
      excerpt: makeExcerpt(index.canonical, h.start, h.end),
      score: h.score,
    }));
    return {
      anchor,
      ambiguous: true,
      candidates,
      warning: [spanWarning, `quote 在${options.page ? '该页' : '全书'}命中 ${hits.length} 处，已取第一处；如需其它位置请传 page + occurrence`]
        .filter(Boolean)
        .join('；'),
    };
  }

  return { anchor, warning: spanWarning };
}
