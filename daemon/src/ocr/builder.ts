/**
 * OCR 原始结果 → TextMap（DESIGN.md §11 / 方案 C）
 *
 * 契约红线：产出必须与 daemon/src/textmap.ts 的 native TextMap 完全同构——
 * - 坐标单位 pt、原点左上，保留 2 位小数；
 * - canonical text 每行后追加 '\n'（含最后一行），偏移口径与 buildBookIndex 一致；
 * - 行内 chars 与 line.text 严格一一对应（补空格也必须是真实 CharBox）。
 */
import { charRatio } from '../textmap.js';
import type { CharBox, TextLine, TextMap, TextPage } from '../types.js';
import type { OcrPageStat, OcrRawLine, OcrRawPage, OcrRawWord, OcrStats } from './types.js';

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** 词元内按 charRatio 比例切分（复用 textmap.ts 的唯一比例表） */
function splitWord(word: OcrRawWord, sx: number, sy: number): CharBox[] {
  const chars = Array.from(word.text ?? '');
  if (!chars.length) return [];
  const x = word.x * sx;
  const y = word.y * sy;
  const w = word.w * sx;
  const h = word.h * sy;

  if (chars.length === 1) {
    return [{ c: chars[0], bbox: [round(x), round(y), round(x + w), round(y + h)] }];
  }

  const ratios = chars.map((ch) => charRatio(ch));
  let sum = ratios.reduce((acc, r) => acc + r, 0);
  if (sum <= 0) sum = chars.length;

  const out: CharBox[] = [];
  let acc = 0;
  for (let i = 0; i < chars.length; i++) {
    const x0 = x + (w * acc) / sum;
    acc += ratios[i];
    const x1 = x + (w * acc) / sum;
    out.push({ c: chars[i], bbox: [round(x0), round(y), round(x1), round(y + h)] });
  }
  return out;
}

/** 行框：优先用引擎给的行 bbox，缺失时由 words 聚合 */
function lineBoxOf(line: OcrRawLine): { x: number; y: number; w: number; h: number } {
  if (line.bbox && line.bbox.w > 0 && line.bbox.h > 0) return line.bbox;
  const words = line.words ?? [];
  if (!words.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const w of words) {
    x0 = Math.min(x0, w.x);
    y0 = Math.min(y0, w.y);
    x1 = Math.max(x1, w.x + w.w);
    y1 = Math.max(y1, w.y + w.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

interface LineGroup {
  /** 行中心 y（px），聚类主键 */
  center: number;
  /** 行高（px），用于算容差 */
  height: number;
  tolerance: number;
  members: OcrRawLine[];
}

/**
 * 行聚类：照抄 textmap.ts clusterLines 的「容差随字号变化」策略。
 * 扫描页常有轻微倾斜，OCR 会把同一视觉行切成 y 略有差异的多个 line，
 * 若不做这步会把一行拆成多行，导致引文锚定断句失败。
 */
function clusterRawLines(lines: OcrRawLine[]): LineGroup[] {
  const items = lines
    .filter((l) => (l.words?.length ?? 0) > 0)
    .map((l) => {
      const box = lineBoxOf(l);
      return { line: l, box, center: box.y + box.h / 2 };
    })
    .sort((a, b) => a.center - b.center);

  const groups: LineGroup[] = [];
  let current: LineGroup | null = null;
  for (const it of items) {
    if (!current) {
      current = {
        center: it.center,
        height: it.box.h,
        tolerance: Math.max(2, it.box.h * 0.45),
        members: [it.line],
      };
      continue;
    }
    if (Math.abs(it.center - current.center) <= current.tolerance) {
      current.members.push(it.line);
    } else {
      groups.push(current);
      current = {
        center: it.center,
        height: it.box.h,
        tolerance: Math.max(2, it.box.h * 0.45),
        members: [it.line],
      };
    }
  }
  if (current) groups.push(current);
  return groups;
}

/** 相邻字符是否需要补空格：仅 ASCII 字母数字之间补（中文之间绝不补） */
function needSpace(prev: string | undefined, next: string | undefined): boolean {
  if (!prev || !next) return false;
  return /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next);
}

/** 单个视觉行 → TextLine（多 raw line 的 words 按 x 合并） */
function mergeGroupToLine(group: LineGroup, sx: number, sy: number): TextLine | null {
  const words: OcrRawWord[] = [];
  for (const line of group.members) {
    const sorted = [...line.words].sort((a, b) => a.x - b.x);
    words.push(...sorted);
  }
  if (!words.length) return null;
  // 同一视觉行内多 line 的 words 可能交错，按 x 再排一次
  words.sort((a, b) => a.x - b.x);

  const chars: CharBox[] = [];
  let prevWord: OcrRawWord | null = null;
  let prevChar: string | undefined;
  for (const word of words) {
    const text = (word.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const normalized: OcrRawWord = { ...word, text };
    if (prevWord && needSpace(prevChar, Array.from(text)[0])) {
      // 空格必须落成真实 CharBox，才能保证 chars 与 line.text 偏移严格对应
      const gapStart = prevWord.x + prevWord.w;
      const gapEnd = word.x;
      const widthPx = gapEnd - gapStart > 0.5 ? gapEnd - gapStart : Math.max(1, word.w * 0.3);
      const y = Math.min(prevWord.y, word.y);
      const h = Math.max(prevWord.h, word.h);
      chars.push({
        c: ' ',
        bbox: [round(gapStart * sx), round(y * sy), round((gapStart + widthPx) * sx), round((y + h) * sy)],
      });
    }
    chars.push(...splitWord(normalized, sx, sy));
    prevWord = normalized;
    const arr = Array.from(text);
    prevChar = arr[arr.length - 1];
  }
  if (!chars.length) return null;

  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const ch of chars) {
    x0 = Math.min(x0, ch.bbox[0]);
    y0 = Math.min(y0, ch.bbox[1]);
    x1 = Math.max(x1, ch.bbox[2]);
    y1 = Math.max(y1, ch.bbox[3]);
  }

  return {
    text: chars.map((c) => c.c).join(''),
    bbox: [round(x0), round(y0), round(x1), round(y1)],
    chars,
  };
}

/**
 * canonical 偏移：与 native（textmap.ts generateTextMap）逐行同口径——
 * 每行追加 '\n'、页间不额外加空行，因此 canonical_length = Σlen(line)+line_count。
 * 若 native 口径变更，此处必须同步（buildBookIndex 也按同一规则重建）。
 */
function computeOffsets(pages: TextPage[]): number {
  let canonical = '';
  for (const page of pages) {
    for (const line of page.lines) {
      line.char_start = canonical.length;
      canonical += line.text;
      line.char_end = canonical.length;
      canonical += '\n';
    }
  }
  return canonical.length;
}

/** degraded v1 近似判定：字符过少或平均行高过矮（识别基本崩了） */
function degradedReasonOf(chars: number, lines: TextLine[]): string | null {
  if (chars < 20) return `chars=${chars}<20`;
  const heights = lines.map((l) => l.bbox[3] - l.bbox[1]).filter((h) => h > 0);
  if (heights.length) {
    const avg = heights.reduce((a, b) => a + b, 0) / heights.length;
    if (avg < 6) return `avg_line_height=${round(avg)}pt<6pt`;
  }
  return null;
}

/**
 * OCR 原始页 → TextMap + stats。
 * 坐标分别换算（不假设等比），因为扫描件像素与页面 pt 的比例在两轴上可能不同。
 */
export function buildOcrTextMap(pages: OcrRawPage[], bookId: string): { textmap: TextMap; stats: OcrStats } {
  const sorted = [...pages].sort((a, b) => a.page - b.page);
  const outPages: TextPage[] = [];
  const pageStats: OcrPageStat[] = [];
  const emptyPages: number[] = [];
  const degradedPages: number[] = [];
  const degradedReasons: Array<{ page: number; reason: string }> = [];
  const engines = new Set<string>();

  let rawCharCount = 0;
  let charCount = 0;
  let lineCount = 0;

  for (const page of sorted) {
    const sx = page.image_width > 0 ? page.width_pt / page.image_width : 1;
    const sy = page.image_height > 0 ? page.height_pt / page.image_height : 1;
    if (page.engine) engines.add(page.engine);

    let items = 0;
    for (const line of page.lines) items += line.words?.length ?? 0;
    for (const line of page.lines) {
      for (const word of line.words ?? []) rawCharCount += Array.from(word.text ?? '').length;
    }

    const lines: TextLine[] = [];
    for (const group of clusterRawLines(page.lines)) {
      const merged = mergeGroupToLine(group, sx, sy);
      if (merged) lines.push(merged);
    }
    // 与 native 一致：按 y 主序、x 次序
    lines.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);

    const pageChars = lines.reduce((acc, l) => acc + l.chars.length, 0);
    charCount += pageChars;
    lineCount += lines.length;

    outPages.push({ page: page.page, width: round(page.width_pt), height: round(page.height_pt), lines });
    pageStats.push({ page: page.page, items, chars: pageChars, lines: lines.length });

    if (pageChars === 0) emptyPages.push(page.page);
    const reason = degradedReasonOf(pageChars, lines);
    if (reason) {
      degradedPages.push(page.page);
      degradedReasons.push({ page: page.page, reason });
    }
  }

  const canonicalLength = computeOffsets(outPages);
  const ocrEngine = engines.size ? Array.from(engines).join(', ') : 'unknown';

  const textmap: TextMap = {
    book_id: bookId,
    source: 'ocr',
    ocr_engine: ocrEngine,
    unit: 'pt',
    generated_at: new Date().toISOString(),
    generator: 'shugu-ocr/1.0',
    pages: outPages,
    stats: {
      page_count: outPages.length,
      line_count: lineCount,
      char_count: charCount,
      raw_char_count: rawCharCount,
      canonical_length: canonicalLength,
    },
  };

  const stats: OcrStats = {
    page_count: outPages.length,
    line_count: lineCount,
    char_count: charCount,
    raw_char_count: rawCharCount,
    canonical_length: canonicalLength,
    pages: pageStats,
    text_pages: outPages.length - emptyPages.length,
    empty_pages: emptyPages,
    degraded_pages: degradedPages,
    degraded_reasons: degradedReasons,
  };

  return { textmap, stats };
}
