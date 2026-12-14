/**
 * TextMap 生成与查询（DESIGN.md §4）
 *
 * 关键约定：
 * - 坐标单位 pt，原点左上，与 PDF.js 的 viewport(scale=1) 坐标系一致；
 * - 逐字符记录实测盒：item 的实测宽度在其字符间按字体度量比例切分（中文≈1em、拉丁≈0.5em），
 *   不使用「每字 N px」的全局算术；
 * - canonical text = 全部行按阅读顺序 + '\n' 拼接，字符偏移含换行符。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getDocument, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { CharBox, TextLine, TextMap, TextPage, TocNode } from './types.js';

interface RawTextItem {
  str: string;
  width: number;
  height: number;
  transform: number[];
  fontName?: string;
  hasEOL?: boolean;
}

interface Fragment {
  text: string;
  chars: CharBox[];
  bbox: [number, number, number, number];
  baseline: number;
  fontSize: number;
  x0: number;
}

/**
 * 字体度量近似比例：仅用于在实测 item 宽度内分配字符位置。
 * P8 起对外导出：OCR 通道（daemon/src/ocr/builder.ts）在词元框内切分多字符
 * 时必须复用同一套比例表，禁止另写第二份。
 */
export function charRatio(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (ch === ' ' || ch === '\u00a0' || ch === '\u3000') return 0.5;
  if (code >= 0x2e80 && code <= 0x9fff) return 1.0; // CJK 统一汉字
  if (code >= 0x3000 && code <= 0x303f) return 1.0; // CJK 标点
  if (code >= 0xff00 && code <= 0xffef) return 1.0; // 全角
  if (code >= 0xac00 && code <= 0xd7af) return 1.0; // 韩文
  if (code >= 0xf900 && code <= 0xfaff) return 1.0; // 兼容汉字
  if ("iIl.,;:!|'`".includes(ch)) return 0.3;
  if ('mwMW@'.includes(ch)) return 0.9;
  if (/[A-Z0-9]/.test(ch)) return 0.62;
  if (/[a-z]/.test(ch)) return 0.52;
  if (ch === '-') return 0.38;
  return 0.55;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function itemToFragment(item: RawTextItem, viewportTransform: number[]): Fragment | null {
  const str = item.str;
  if (!str || !str.length) return null;

  const tx = Util.transform(viewportTransform, item.transform);
  const fontSize = item.height > 0 ? item.height : Math.hypot(tx[2], tx[3]) || 10;
  const startX = tx[4];
  const baseline = tx[5];
  const itemWidth = item.width > 0 ? item.width : fontSize * str.length * 0.8;

  const ratios: number[] = [];
  let ratioSum = 0;
  for (const ch of str) {
    const r = charRatio(ch);
    ratios.push(r);
    ratioSum += r;
  }
  if (ratioSum <= 0) ratioSum = str.length;

  const chars: CharBox[] = [];
  let acc = 0;
  const top = baseline - fontSize * 0.88;
  const bottom = baseline + fontSize * 0.12;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const x0 = startX + (itemWidth * acc) / ratioSum;
    acc += ratios[i];
    const x1 = startX + (itemWidth * acc) / ratioSum;
    chars.push({
      c: ch,
      bbox: [round(x0), round(top), round(x1), round(bottom)],
    });
  }

  const first = chars[0].bbox;
  const last = chars[chars.length - 1].bbox;
  return {
    text: str,
    chars,
    bbox: [first[0], round(top), last[2], round(bottom)],
    baseline,
    fontSize,
    x0: first[0],
  };
}

/** 同一页内按基线聚类成行（容差随字号变化），行内按 x 排序 */
function clusterLines(fragments: Fragment[]): TextLine[] {
  const sorted = [...fragments].sort((a, b) => a.baseline - b.baseline);
  const groups: Fragment[][] = [];
  let current: Fragment[] = [];
  let currentBaseline = 0;
  let currentTol = 0;

  for (const frag of sorted) {
    if (current.length === 0) {
      current = [frag];
      currentBaseline = frag.baseline;
      currentTol = Math.max(2, frag.fontSize * 0.45);
      continue;
    }
    if (Math.abs(frag.baseline - currentBaseline) <= currentTol) {
      current.push(frag);
    } else {
      groups.push(current);
      current = [frag];
      currentBaseline = frag.baseline;
      currentTol = Math.max(2, frag.fontSize * 0.45);
    }
  }
  if (current.length) groups.push(current);

  const lines: TextLine[] = [];
  for (const group of groups) {
    group.sort((a, b) => a.x0 - b.x0);
    const chars: CharBox[] = [];
    for (const frag of group) chars.push(...frag.chars);
    if (!chars.length) continue;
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
    lines.push({
      text: chars.map((c) => c.c).join(''),
      bbox: [round(x0), round(y0), round(x1), round(y1)],
      chars,
    });
  }
  // 行按自上而下、自左而右排序（同行已合并，按 y 主序）
  lines.sort((a, b) => (a.bbox[1] - b.bbox[1]) || (a.bbox[0] - b.bbox[0]));
  return lines;
}

export interface GenerateResult {
  textmap: TextMap;
  stats: {
    page_count: number;
    line_count: number;
    char_count: number;
    raw_char_count: number;
    canonical_length: number;
    pages: Array<{ page: number; items: number; chars: number; lines: number }>;
  };
  toc: TocNode[];
  title: string | null;
}

/** 从目录页 / 标题行启发式识别章节（PDF 无 outline 时回退） */
function heuristicToc(pages: TextPage[]): TocNode[] {
  const chapterRe = /^(第[一二三四五六七八九十百零〇\d]+[章节篇]|\d+\.\d+(?:\.\d+)?)(?:\s*[、.．]?\s*\S)/;
  /** 公式行特征：未映射字形 NUL、运算符、箭头、等号 —— 一律不视为标题 */
  const formulaRe = /[\u0000-\u0008\uFFFD+=→←↑↓±×÷]/;
  const dirPageNos = new Set<number>();
  for (const p of pages) {
    const head = p.lines.slice(0, 6).map((l) => l.text.replace(/\s/g, '')).join('');
    if (head.includes('目录') || head.includes('目次')) dirPageNos.add(p.page);
  }
  const seen = new Set<string>();
  const nodes: TocNode[] = [];
  for (const p of pages) {
    if (dirPageNos.has(p.page)) continue;
    for (const line of p.lines) {
      const text = line.text.trim();
      if (text.length < 3 || text.length > 40) continue;
      if (!chapterRe.test(text)) continue;
      if (formulaRe.test(text)) continue;
      if (seen.has(text)) continue;
      seen.add(text);
      const level = /^\d+\.\d+\.\d+/.test(text) ? 3 : /^\d+\.\d+/.test(text) ? 2 : 1;
      nodes.push({ title: text, page: p.page, level });
    }
  }
  return nodes;
}

type OutlineNode = { title: string; dest?: string | unknown[] | null; items?: OutlineNode[] };

interface PdfDocLike {
  getDestination(name: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
}

/** 解析 outline 的 dest → 页码（1-based）；无法解析返回 null */
async function resolveDestPage(doc: PdfDocLike, dest: string | unknown[] | null | undefined): Promise<number | null> {
  if (dest === null || dest === undefined) return null;
  let arr: unknown[] | null = null;
  if (typeof dest === 'string') {
    try {
      arr = await doc.getDestination(dest);
    } catch {
      return null;
    }
  } else if (Array.isArray(dest)) {
    arr = dest;
  }
  if (!arr || !arr.length) return null;
  const ref = arr[0];
  try {
    if (typeof ref === 'number') return ref + 1;
    return (await doc.getPageIndex(ref as never)) + 1;
  } catch {
    return null;
  }
}

async function outlineToTocAsync(doc: PdfDocLike, outline: OutlineNode[]): Promise<TocNode[]> {
  const walk = async (nodes: OutlineNode[], level: number): Promise<TocNode[]> => {
    const out: TocNode[] = [];
    for (const n of nodes) {
      const page = await resolveDestPage(doc, n.dest);
      out.push({
        title: n.title,
        page,
        level,
        children: Array.isArray(n.items) && n.items.length ? await walk(n.items, level + 1) : undefined,
      });
    }
    return out;
  };
  return walk(outline, 1);
}

function outlineToToc(
  outline: Array<{ title: string; dest?: string | unknown[] | null; items?: unknown[] }> | null,
  pageIndexMap: Map<string, number>,
): TocNode[] {
  if (!outline || !outline.length) return [];
  const walk = (nodes: Array<{ title: string; dest?: string | unknown[] | null; items?: unknown[] }>, level: number): TocNode[] =>
    nodes.map((n) => {
      let page: number | null = null;
      const dest = n.dest;
      if (Array.isArray(dest) && typeof dest[0] === 'string') {
        const idx = pageIndexMap.get(dest[0]);
        page = typeof idx === 'number' ? idx + 1 : null;
      } else if (typeof dest === 'string') {
        const idx = pageIndexMap.get(dest);
        page = typeof idx === 'number' ? idx + 1 : null;
      }
      return {
        title: n.title,
        page,
        level,
        children: Array.isArray(n.items) && n.items.length ? walk(n.items as never[], level + 1) : undefined,
      };
    });
  return walk(outline, 1);
}

/** 生成一本书的 TextMap（导入时执行一次） */
export async function generateTextMap(pdfPath: string, bookId: string): Promise<GenerateResult> {
  const buf = await readFile(pdfPath);
  const doc = await getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;

  const pages: TextPage[] = [];
  const pageStats: GenerateResult['stats']['pages'] = [];
  let rawCharCount = 0;
  let charCount = 0;
  let lineCount = 0;

  for (let pno = 1; pno <= doc.numPages; pno++) {
    const page = await doc.getPage(pno);
    const viewport = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const fragments: Fragment[] = [];
    let items = 0;
    for (const raw of tc.items as unknown[]) {
      const item = raw as RawTextItem;
      if (typeof item.str !== 'string') continue;
      if (!item.str.length) continue;
      items++;
      rawCharCount += item.str.length;
      const frag = itemToFragment(item, viewport.transform);
      if (frag) fragments.push(frag);
    }
    const lines = clusterLines(fragments);
    const pageChars = lines.reduce((acc, l) => acc + l.chars.length, 0);
    charCount += pageChars;
    lineCount += lines.length;
    pages.push({
      page: pno,
      width: round(viewport.width),
      height: round(viewport.height),
      lines,
    });
    pageStats.push({ page: pno, items, chars: pageChars, lines: lines.length });
  }

  let title: string | null = null;
  try {
    const meta = await doc.getMetadata();
    const info = meta.info as Record<string, unknown>;
    if (typeof info.Title === 'string' && info.Title.trim()) title = info.Title.trim();
  } catch {
    /* 元数据不可得时忽略 */
  }

  let toc: TocNode[] = [];
  try {
    const outline = (await doc.getOutline()) as OutlineNode[] | null;
    if (outline && outline.length) {
      toc = await outlineToTocAsync(doc as unknown as PdfDocLike, outline);
    }
  } catch {
    /* outline 不可得 */
  }
  if (!toc.length) toc = heuristicToc(pages);

  // 计算 canonical 偏移（生成时一次性写死，后续只读）
  let canonical = '';
  for (const page of pages) {
    for (const line of page.lines) {
      line.char_start = canonical.length;
      canonical += line.text;
      line.char_end = canonical.length;
      canonical += '\n';
    }
  }

  const textmap: TextMap = {
    book_id: bookId,
    source: 'native',
    ocr_engine: null,
    unit: 'pt',
    generated_at: new Date().toISOString(),
    generator: 'shugu-mcp/textmap v0.1 (pdfjs-dist)',
    pages,
    stats: {
      page_count: doc.numPages,
      line_count: lineCount,
      char_count: charCount,
      raw_char_count: rawCharCount,
      canonical_length: canonical.length,
    },
  };

  await doc.destroy();

  return {
    textmap,
    stats: { ...(textmap.stats ?? {}), pages: pageStats } as unknown as GenerateResult['stats'],
    toc,
    title,
  };
}

export interface BookIndex {
  canonical: string;
  charIndex: Array<{ page: number; box: CharBox } | null>;
  pageRanges: Map<number, { start: number; end: number }>;
  /** 每页首行的 canonical 偏移，便于按页限定检索 */
  pageStarts: Map<number, number>;
}

/**
 * 构建全书索引：canonical text + 偏移 → 字符盒映射 + 页范围。
 * 若 textmap 内缺少 char_start（旧文件），按阅读顺序就地补算。
 */
export function buildBookIndex(textmap: TextMap): BookIndex {
  let canonical = '';
  const charIndex: Array<{ page: number; box: CharBox } | null> = [];
  const pageRanges = new Map<number, { start: number; end: number }>();
  const pageStarts = new Map<number, number>();

  for (const page of textmap.pages) {
    const pageStart = canonical.length;
    pageStarts.set(page.page, pageStart);
    for (const line of page.lines) {
      // 以 chars 为准重建行文本，保证偏移与字符盒严格对应
      const text = line.chars.map((c) => c.c).join('');
      line.text = text;
      line.char_start = canonical.length;
      for (const ch of line.chars) {
        charIndex.push({ page: page.page, box: ch });
        canonical += ch.c;
      }
      line.char_end = canonical.length;
      canonical += '\n';
      charIndex.push(null);
    }
    pageRanges.set(page.page, { start: pageStart, end: canonical.length });
  }

  return { canonical, charIndex, pageRanges, pageStarts };
}

export function pageOfOffset(index: BookIndex, offset: number): number | null {
  for (const [page, range] of index.pageRanges) {
    if (offset >= range.start && offset < range.end) return page;
  }
  return null;
}

/**
 * 只取 PDF 书签（outline）与文档标题，不做全文文本提取。
 *
 * 供 OCR 通道使用：扫描件正文必须靠 OCR，但书签/元数据仍是可信的电子结构，
 * 直接读可省一次人工建目录的活。无 outline 时返回空数组，
 * 不回退到 heuristicToc（扫描件没有文本层，启发式只会产出噪声）。
 */
export async function extractPdfOutline(
  pdfPath: string,
): Promise<{ toc: TocNode[]; title: string | null }> {
  const buf = await readFile(pdfPath);
  const doc = await getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;

  let title: string | null = null;
  try {
    const meta = await doc.getMetadata();
    const info = meta.info as Record<string, unknown>;
    if (typeof info.Title === 'string' && info.Title.trim()) title = info.Title.trim();
  } catch {
    /* 元数据不可得时忽略 */
  }

  let toc: TocNode[] = [];
  try {
    const outline = (await doc.getOutline()) as OutlineNode[] | null;
    if (outline && outline.length) {
      toc = await outlineToTocAsync(doc as unknown as PdfDocLike, outline);
    }
  } catch {
    /* outline 不可得 */
  }

  await doc.destroy();
  return { toc, title };
}
