/**
 * ABBYY FineReader 通道：XML / hOCR → OcrRawPage（DESIGN.md §11 / 方案 C）
 *
 * 现实约束：ABBYY 各版本导出的标签命名不统一（charParams / char / line / textline，
 * 有的带命名空间、有的是 hOCR），且本项目不允许引入 XML 依赖。因此解析器按
 * 「探测 → 分支」走：命中哪套就按哪套解析，绝不对单一命名空间写死。
 *
 * 单位策略（关键）：OcrRawPage.image_width 只要求「与词元坐标同尺度」，
 * 不要求是真的像素。builder 用它做 sx = width_pt / image_width，
 * 只要两者同尺度，1/100mm、px、乃至 hOCR 的 96dpi 都能算对。
 * 因此这里优先取 page 标签自己声明的宽高，再用实测坐标做一致性告警。
 */
import type { OcrRawLine, OcrRawPage, OcrRawWord } from './types.js';

export interface ParseAbbyyOptions {
  /** 1-based 页码；缺省时取 XML / hOCR 内声明的页序号，再退化为 1 */
  page?: number;
  /** 该页真实 pt 宽（来自 PDF，优先于 XML 自述尺寸） */
  widthPt?: number;
  heightPt?: number;
  /** 引擎标识覆盖，如 'ABBYY FineReader 15' */
  engineHint?: string;
  /** 结构/单位异常告警回调（不抛错） */
  onWarn?: (msg: string) => void;
}

function numOf(v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : null;
}

/** 取标签属性：支持 l/t/r/b、left/top/right/bottom、x/y/w/h 三套写法 */
function boxOf(attrs: string): { x: number; y: number; w: number; h: number } | null {
  const get = (name: string): number | null => {
    const re = new RegExp(`(?:^|[\\s"'])${name}\\s*=\\s*["']([^"']*)["']`, 'i');
    const m = re.exec(attrs);
    return m ? numOf(m[1]) : null;
  };

  const l = get('l') ?? get('left') ?? get('x');
  const t = get('t') ?? get('top') ?? get('y');
  const r = get('r') ?? get('right');
  const b = get('b') ?? get('bottom');
  const w = get('w') ?? get('width');
  const h = get('h') ?? get('height');

  if (l !== null && t !== null) {
    if (r !== null && b !== null) return { x: l, y: t, w: Math.max(0, r - l), h: Math.max(0, b - t) };
    if (w !== null && h !== null) return { x: l, y: t, w: Math.max(0, w), h: Math.max(0, h) };
  }
  return null;
}

function attrValue(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|[\\s"'])${name}\\s*=\\s*["']([^"']*)["']`, 'i');
  const m = re.exec(attrs);
  return m ? m[1] : null;
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .trim();
}

/** hOCR title 里的 bbox：'bbox 100 200 150 260; x_wconf 95' */
function hocrBoxOf(title: string): { x: number; y: number; w: number; h: number } | null {
  const m = /bbox\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/i.exec(title);
  if (!m) return null;
  const x0 = Number(m[1]);
  const y0 = Number(m[2]);
  const x1 = Number(m[3]);
  const y1 = Number(m[4]);
  if (![x0, y0, x1, y1].every(Number.isFinite)) return null;
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

function titleOfTag(tag: string): string {
  const m = /title\s*=\s*["']([^"']*)["']/i.exec(tag);
  return m ? m[1] : '';
}

/** 是否 hOCR：靠 class 名判定，比标签名可靠 */
export function looksLikeHocr(xml: string): boolean {
  return /\bocr_(page|line|par)\b|\bocrx_word\b/i.test(xml);
}

/** 是否 ABBYY XML：靠 charParams / textline / 命名空间判定 */
export function looksLikeAbbyyXml(xml: string): boolean {
  return /charParams|<\/?(?:\w+:)?textline\b|<\/?(?:\w+:)?char\b|FineReader/i.test(xml);
}

function pageNumberOf(xml: string, fallback: number): number {
  // hOCR: ppageno 0-based；ABBYY: index 1-based
  const hocr = /ppageno\s+(\d+)/i.exec(xml);
  if (hocr) return Number(hocr[1]) + 1;
  const abbyy = /\bindex\s*=\s*["']?(\d+)/i.exec(xml);
  if (abbyy) {
    const n = Number(abbyy[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

function parseHocr(xml: string, opts: ParseAbbyyOptions): OcrRawPage {
  const pageTag = /<[^>]*\bocr_page\b[^>]*>/i.exec(xml)?.[0] ?? '';
  const pageBox = hocrBoxOf(titleOfTag(pageTag));
  const imageWidth = pageBox?.w && pageBox.w > 0 ? pageBox.w : 0;
  const imageHeight = pageBox?.h && pageBox.h > 0 ? pageBox.h : 0;

  const lines: OcrRawLine[] = [];
  // 以 ocr_line 开标签为界切段；段内提取 ocrx_word
  const segments = xml.split(/(?=<span[^>]*\bocr_line\b)/i);
  for (const seg of segments) {
    const lineTag = /^<span[^>]*\bocr_line\b[^>]*>/i.exec(seg)?.[0];
    if (!lineTag) continue;
    const lineBox = hocrBoxOf(titleOfTag(lineTag)) ?? undefined;
    const words: OcrRawWord[] = [];
    const wordRe = /<span[^>]*\bocrx_word\b[^>]*>([^<]*)/gi;
    const wordTagRe = /<span[^>]*\bocrx_word\b[^>]*>/gi;
    let wm: RegExpExecArray | null;
    while ((wm = wordRe.exec(seg))) {
      wordTagRe.lastIndex = wm.index;
      const tag = wordTagRe.exec(seg)?.[0] ?? '';
      const box = hocrBoxOf(titleOfTag(tag));
      const text = stripTags(wm[1]);
      if (!box || !text) continue;
      words.push({ text, x: box.x, y: box.y, w: box.w, h: box.h });
    }

    if (words.length) {
      lines.push({ text: words.map((w) => w.text).join(''), words, bbox: lineBox });
    } else if (lineBox) {
      // 只有行没有词：整行当一个词元，宁可粗也不丢内容
      const text = stripTags(seg.split(/<\/span>\s*$/i)[0] ?? '');
      if (text) {
        lines.push({ text, words: [{ text, x: lineBox.x, y: lineBox.y, w: lineBox.w, h: lineBox.h }] });
      }
    }
  }

  const pageNo = opts.page ?? pageNumberOf(xml, 1);
  const widthPt = opts.widthPt ?? (imageWidth > 0 ? (imageWidth / 96) * 72 : 0);
  const heightPt = opts.heightPt ?? (imageHeight > 0 ? (imageHeight / 96) * 72 : 0);
  if (!opts.widthPt) {
    opts.onWarn?.(`hOCR 缺少 PDF 页面尺寸，按 96dpi 反推 page ${pageNo} 的 pt 尺寸（可能整体偏移）`);
  }

  return {
    page: pageNo,
    image_width: imageWidth > 0 ? imageWidth : Math.round((widthPt / 72) * 96),
    image_height: imageHeight > 0 ? imageHeight : Math.round((heightPt / 72) * 96),
    width_pt: widthPt,
    height_pt: heightPt,
    dpi: widthPt > 0 && imageWidth > 0 ? Math.round((imageWidth / widthPt) * 72) : 96,
    lines,
    engine: opts.engineHint ?? 'ABBYY FineReader (hOCR)',
  };
}

function parseAbbyy(xml: string, opts: ParseAbbyyOptions): OcrRawPage {
  // 只解析第一个 <page> 段：多页合并文件必须先经 splitMultiPageXml 拆开，
  // 否则整本的行会被塞进同一页，坐标全部错位。
  const segMatch = /<(?:\w+:)?page\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?page>/i.exec(xml);
  const pageAttrs = segMatch ? segMatch[1] : (/<(?:\w+:)?page\b([^>]*)/i.exec(xml)?.[1] ?? '');
  const scope = segMatch ? segMatch[2] : xml;

  const declaredW = numOf(attrValue(pageAttrs, 'width') ?? undefined);
  const declaredH = numOf(attrValue(pageAttrs, 'height') ?? undefined);
  const resolution = numOf(attrValue(pageAttrs, 'resolution') ?? undefined);
  const producer = attrValue(pageAttrs, 'producer') ?? '';

  const versionMatch = /FineReader[^"']*/i.exec(xml);
  const engine = opts.engineHint ?? (versionMatch ? versionMatch[0] : producer || 'ABBYY FineReader');

  const lines: OcrRawLine[] = [];
  const lineRe = /<(?:\w+:)?(?:textline|line)\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?(?:textline|line)>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = lineRe.exec(scope))) {
    const lineAttrs = lm[1];
    const body = lm[2];
    const words: OcrRawWord[] = [];

    // 1) 字符级（ABBYY 主路径）
    const charRe = /<(?:\w+:)?(?:charParams|char)\b([^>]*?)(?:\/>|>([^<]*)<\/(?:\w+:)?(?:charParams|char)>)/gi;
    let cm: RegExpExecArray | null;
    while ((cm = charRe.exec(body))) {
      const attrs = cm[1];
      const box = boxOf(attrs);
      const text = stripTags(cm[2] ?? '') || (attrValue(attrs, 'c') ?? '') || '';
      if (!box || !text) continue;
      words.push({ text, x: box.x, y: box.y, w: box.w, h: box.h });
    }

    // 2) 词级回退（某些导出没有 charParams，只有 word）
    if (!words.length) {
      const wordRe = /<(?:\w+:)?word\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?word>/gi;
      let wm: RegExpExecArray | null;
      while ((wm = wordRe.exec(body))) {
        const box = boxOf(wm[1]);
        const text = stripTags(wm[2]);
        if (!box || !text) continue;
        words.push({ text, x: box.x, y: box.y, w: box.w, h: box.h });
      }
    }

    if (!words.length) continue;
    lines.push({
      text: words.map((w) => w.text).join(''),
      words,
      bbox: boxOf(lineAttrs) ?? undefined,
    });
  }

  // 3) 页面级兜底：连 textline 都没有（极简 XML 只有 char 列表）→ 全部 char 交给聚类
  if (!lines.length) {
    const charRe = /<(?:\w+:)?(?:charParams|char)\b([^>]*?)(?:\/>|>([^<]*)<\/(?:\w+:)?(?:charParams|char)>)/gi;
    const words: OcrRawWord[] = [];
    let cm: RegExpExecArray | null;
    while ((cm = charRe.exec(scope))) {
      const box = boxOf(cm[1]);
      const text = stripTags(cm[2] ?? '') || (attrValue(cm[1], 'c') ?? '') || '';
      if (!box || !text) continue;
      words.push({ text, x: box.x, y: box.y, w: box.w, h: box.h });
    }
    if (words.length) lines.push({ text: words.map((w) => w.text).join(''), words });
  }

  const pageNo = opts.page ?? pageNumberOf(xml, 1);
  const dpi = resolution && resolution > 0 ? resolution : 300;

  // 坐标系尺度：优先用 page 声明宽高（与坐标同单位）；缺失时按 dpi + pt 反推
  let imageWidth = declaredW && declaredW > 0 ? declaredW : 0;
  let imageHeight = declaredH && declaredH > 0 ? declaredH : 0;
  const widthPt = opts.widthPt ?? (imageWidth > 0 ? (imageWidth / dpi) * 72 : 0);
  const heightPt = opts.heightPt ?? (imageHeight > 0 ? (imageHeight / dpi) * 72 : 0);
  if (!imageWidth && widthPt > 0) imageWidth = Math.round((widthPt / 72) * dpi);
  if (!imageHeight && heightPt > 0) imageHeight = Math.round((heightPt / 72) * dpi);

  // 一致性告警：坐标越界说明 XML 自述尺寸与坐标单位不一致，pt 换算会整体缩放错
  let maxX = 0;
  let maxY = 0;
  for (const line of lines) {
    for (const w of line.words) {
      maxX = Math.max(maxX, w.x + w.w);
      maxY = Math.max(maxY, w.y + w.h);
    }
  }
  if (imageWidth > 0 && maxX > 0 && (maxX > imageWidth * 1.25 || maxX < imageWidth * 0.5)) {
    opts.onWarn?.(
      `page ${pageNo} 词元坐标右界(${maxX.toFixed(0)}) 与 XML 自述页宽(${imageWidth.toFixed(0)}) 不一致，建议改用 ctx.widthPt 校准`,
    );
  }
  if (!declaredW) {
    opts.onWarn?.(`page ${pageNo} 缺少 <page width/height> 声明，已按 ${dpi}dpi 反推尺度`);
  }

  return {
    page: pageNo,
    image_width: imageWidth > 0 ? imageWidth : 1,
    image_height: imageHeight > 0 ? imageHeight : 1,
    width_pt: widthPt,
    height_pt: heightPt,
    dpi,
    lines,
    engine,
  };
}

/**
 * 解析 ABBYY 导出的单页 XML（自动区分 hOCR / ABBYY 原生 XML）。
 * 无法识别格式时抛出写清根标签的错误——宁可让 pipeline 记该页失败，
 * 也不要产出一份「看起来成功但全是空行」的 textmap。
 */
export function parseAbbyyXml(xml: string, opts: ParseAbbyyOptions = {}): OcrRawPage {
  const text = xml.replace(/^\uFEFF/, '');
  if (looksLikeHocr(text)) return parseHocr(text, opts);
  if (looksLikeAbbyyXml(text)) return parseAbbyy(text, opts);

  const root = /<([a-zA-Z][\w:-]*)/.exec(text)?.[1] ?? '(空文件)';
  throw new Error(`无法识别的 OCR XML 格式（根标签：${root}）；支持 ABBYY FineReader XML(charParams/textline) 与 hOCR(ocr_page/ocrx_word)`);
}

/** 兼容命名：部分调用点习惯叫 parseAbbyyXml → OcrRawPage[]（单页即单元素） */
export function parseAbbyyXmlPages(xml: string, opts: ParseAbbyyOptions = {}): OcrRawPage[] {
  return [parseAbbyyXml(xml, opts)];
}

/**
 * 拆分「单文件多页」的 ABBYY XML。
 * 商业引擎常把整本导成一个 xml，若直接丢给 parseAbbyyXml 只会取到第一页，
 * 因此先按 <page> 边界切开，再由 pipeline 按分片序号映射页码。
 * hOCR 通常一页一文件，不做拆分。
 */
export function splitMultiPageXml(xml: string): string[] {
  const text = xml.replace(/^\uFEFF/, '');
  if (looksLikeHocr(text)) return [text];

  const pageRe = /<(?:\w+:)?page\b[^>]*>[\s\S]*?<\/(?:\w+:)?page>/gi;
  const segs = text.match(pageRe) ?? [];
  if (segs.length <= 1) return [text];
  return segs;
}
