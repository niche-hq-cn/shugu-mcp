/**
 * 教学程度标注的 PDF 导出（P6）。
 *
 * 职责边界
 * - 本模块只负责「教学程度」这一层：box 四态框线 + 1:N 贴纸 + 末尾图例页；
 * - 普通标注（dot/highlight/underline…）仍由 export/pdf.ts 负责，两者在同一页上叠加；
 * - 不读文件、不写库、不发网络：输入是已过滤好的标注数组，输出是绘制指令。
 *
 * 为什么单独成文件
 * pdf.ts 已经承担「旧标注 → 矢量」的老逻辑，P6 的框/贴纸/图例是另一套语义（教学程度四态、
 * 页边贴纸、可选中文字）。混进去会让 planAnnotation 的 switch 越来越难维护，故按「标注类型域」拆开，
 * 后续要改贴纸排版或图例内容只需动本文件。
 *
 * 坐标系
 * - 上层（plan）统一用「左上原点、单位 pt」，与 textmap / 前端一致，便于和阅读器对照；
 * - 只有 draw 阶段才翻成 pdf-lib 的左下原点（`h - y`），翻转逻辑集中在一处，避免每处各翻一次翻错。
 */
import { PDFDocument, PDFPage, rgb, type PDFFont, type RGB } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { deriveTeachingVisual } from '../teaching.js';
import type { BBox } from '../types.js';

/** 供导出使用的教学标注视图（只取需要的字段，避免和 daemon 内部类型耦合） */
export interface TeachingDrawAnnotation {
  id: string;
  type: string;
  status?: string;
  teaching?: string;
  box_style?: {
    stroke_color?: string;
    stroke_width?: number;
    dash?: string;
    pad?: number;
    radius?: number;
    fill?: string;
  };
  loose?: boolean;
  rect?: BBox;
  stickers?: {
    id?: string;
    text?: string;
    tone?: string;
    layout?: string;
    pos?: { x: number; y: number };
    collapsed?: boolean;
  }[];
  anchor: {
    page: number;
    quote?: string;
    bboxes?: BBox[];
    spans?: { page: number; quote?: string; bboxes?: BBox[] }[];
  };
}

export interface TeachBoxPlan {
  /** 左上原点 pt */
  box: BBox;
  color: RGB;
  width: number;
  dash: number[];
  fill?: { color: RGB; opacity: number };
  teaching: string;
}

export interface StickerPlan {
  annId: string;
  /** 页面左上原点 pt */
  box: { x: number; y: number; w: number; h: number };
  lines: string[];
  text: string;
  tone: string;
  teaching: string;
  /** pinned：用户拖定过，位置是权威值，不再参与自动排布 */
  pinned: boolean;
}

export interface TeachingPagePlan {
  boxes: TeachBoxPlan[];
  stickers: StickerPlan[];
}

/* ------------------------------------------------------------------ 视觉 */

const FALLBACK_VISUAL = deriveTeachingVisual(undefined);

/** 四态中文名（图例与贴纸落款共用；unmentioned 严格按 D2 表述） */
export const TEACHING_LABEL: Record<string, string> = {
  core: '核心：必须掌握',
  familiar: '熟悉：听懂即可',
  skip: '跳过：课堂已明确略过',
  unmentioned: '未涉及：材料中未涉及，未获课堂说明',
};

const STICKER_TONE_BG: Record<string, string> = {
  core: '#F7E7E8',
  familiar: '#E7ECF5',
  skip: '#EFEFEF',
  unmentioned: '#F8EEDF',
  plain: '#FBF7EC',
};

/** 支持 #RGB / #RRGGBB / rgb() / rgba()；解析失败返回 null 由调用方兜底 */
export function parseColor(value?: string | null): { color: RGB; alpha?: number } | null {
  if (!value) return null;
  const s = String(value).trim();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    if (full.length !== 6 || /[^0-9a-fA-F]/.test(full)) return null;
    const n = parseInt(full, 16);
    return { color: rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255) };
  }
  const m = s.match(/^rgba?\(([^)]+)\)$/i);
  if (m) {
    const parts = m[1].split(',').map((p) => Number(p.trim()));
    if (parts.length < 3 || parts.slice(0, 3).some((p) => !Number.isFinite(p))) return null;
    const [r, g, b, a] = parts;
    return {
      color: rgb(clamp01(r / 255), clamp01(g / 255), clamp01(b / 255)),
      alpha: Number.isFinite(a) ? clamp01(a) : undefined,
    };
  }
  return null;
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function dashArray(dash?: string): number[] {
  if (dash === 'dashed') return [4, 3];
  if (dash === 'dotted') return [1, 2];
  return [];
}

/** 汇总一条标注的框线视觉：显式 box_style 覆盖四态默认值 */
function boxVisual(ann: TeachingDrawAnnotation): {
  color: RGB;
  width: number;
  dash: number[];
  fill?: { color: RGB; opacity: number };
  pad: number;
  teaching: string;
} {
  const teaching = ann.teaching ?? '';
  const base = teaching ? deriveTeachingVisual(teaching as never) : FALLBACK_VISUAL;
  const explicit = ann.box_style ?? {};
  const strokeParse = parseColor(explicit.stroke_color ?? base.color) ?? parseColor(FALLBACK_VISUAL.color);
  return {
    color: strokeParse?.color ?? rgb(0.12, 0.23, 0.43),
    width: Math.max(0.4, Number(explicit.stroke_width ?? base.width)),
    dash: dashArray(explicit.dash ?? base.dash),
    // 填充只在 core 等显式给了 fill 时出现；alpha 从颜色里解析，缺省 0.06 保持极淡
    fill: (() => {
      const parsed = parseColor(explicit.fill ?? base.fill);
      if (!parsed) return undefined;
      return { color: parsed.color, opacity: parsed.alpha ?? 0.06 };
    })(),
    pad: Number(explicit.pad ?? 3),
    teaching,
  };
}

/* ------------------------------------------------------------------ 几何 */

function segForPage(ann: TeachingDrawAnnotation, page: number): { page: number; quote?: string; boxes: BBox[] } {
  if (ann.anchor.spans?.length) {
    const hit = ann.anchor.spans.find((s) => s.page === page);
    if (hit) return { page, quote: hit.quote, boxes: hit.bboxes ?? [] };
    // 目标页没有对应片段：视为无锚点（跨页标注只在该页有自己的片段时才画）
    return { page, boxes: [] };
  }
  return { page: ann.anchor.page, quote: ann.anchor.quote, boxes: ann.anchor.bboxes ?? [] };
}

function unionBoxes(boxes: BBox[]): BBox | null {
  if (!boxes.length) return null;
  let [x0, y0, x1, y1] = boxes[0];
  for (const b of boxes.slice(1)) {
    x0 = Math.min(x0, b[0]);
    y0 = Math.min(y0, b[1]);
    x1 = Math.max(x1, b[2]);
    y1 = Math.max(y1, b[3]);
  }
  return [x0, y0, x1, y1];
}

/** box 的最终矩形：loose 用 rect，字符锚定用覆盖字盒并集 + pad */
function boxRect(ann: TeachingDrawAnnotation, segBoxes: BBox[], pad: number): BBox | null {
  if (ann.loose && ann.rect) {
    const [x0, y0, x1, y1] = ann.rect;
    if (x1 > x0 && y1 > y0) return [x0, y0, x1, y1];
  }
  const union = unionBoxes(segBoxes);
  if (!union) return null;
  return [union[0] - pad, union[1] - pad, union[2] + pad, union[3] + pad];
}

/* ------------------------------------------------------------------ 贴纸 */

export const STICKER_PT_WIDTH = 96;
const STICKER_PAD = 5;
const STICKER_BAR = 3;
const STICKER_FONT = 7.5;
const STICKER_LINE_H = 9.5;
const STICKER_MAX_LINES = 2;
const PAGE_MARGIN = 12;

/** 没有字体时按「中日韩字符 1em、ASCII 0.55em」估算宽度，保证截断不越界 */
function measure(text: string, font: PDFFont | null, size: number): number {
  if (font) {
    try {
      return font.widthOfTextAtSize(text, size);
    } catch {
      /* 字体子集里没有字形时会抛错，走下面的估算 */
    }
  }
  let w = 0;
  for (const ch of text) w += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? size : size * 0.55;
  return w;
}

/** 按可用宽度把一条贴纸文字切成最多 2 行，超出行数用省略号收尾 */
function wrapLines(text: string, maxWidth: number, font: PDFFont | null): string[] {
  const chars = Array.from(String(text).replace(/\s+/g, ' ').trim());
  if (!chars.length) return [];
  const lines: string[] = [];
  let cur = '';
  for (let i = 0; i < chars.length; i += 1) {
    const next = cur + chars[i];
    if (measure(next, font, STICKER_FONT) > maxWidth && cur) {
      lines.push(cur);
      cur = chars[i];
      if (lines.length === STICKER_MAX_LINES) {
        // 已满两行，剩余内容统一截断，保留原文语义「还有更多」
        const rest = chars.slice(i).join('');
        if (rest.trim()) {
          let last = lines[STICKER_MAX_LINES - 1];
          while (last && measure(`${last}…`, font, STICKER_FONT) > maxWidth) last = last.slice(0, -1);
          lines[STICKER_MAX_LINES - 1] = `${last}…`;
        }
        return lines;
      }
    } else {
      cur = next;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, STICKER_MAX_LINES);
}

function planStickers(
  anns: TeachingDrawAnnotation[],
  page: number,
  pageSize: { width: number; height: number },
  font: PDFFont | null,
): StickerPlan[] {
  const w = Math.min(STICKER_PT_WIDTH, Math.max(60, pageSize.width * 0.22));
  const innerW = w - STICKER_PAD * 2 - STICKER_BAR;
  const out: StickerPlan[] = [];
  // 自动排布游标：右侧页边自上而下堆叠，堆到底再溢出到左侧
  let cursorRight = PAGE_MARGIN * 2;
  let cursorLeft = PAGE_MARGIN * 2;
  const bottom = pageSize.height - PAGE_MARGIN;

  const queue: { annId: string; teaching: string; sticker: NonNullable<TeachingDrawAnnotation['stickers']>[number] }[] = [];
  for (const ann of anns) {
    for (const st of ann.stickers ?? []) queue.push({ annId: ann.id, teaching: ann.teaching ?? '', sticker: st });
  }
  // 排序：pinned 先占位（位置权威），其余按计数字典序，保证多次导出结果稳定
  queue.sort((a, b) => {
    const pa = a.sticker.pos ? 0 : 1;
    const pb = b.sticker.pos ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const ka = `${a.annId}#${a.sticker.id ?? ''}`;
    const kb = `${b.annId}#${b.sticker.id ?? ''}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  for (const item of queue) {
    const text = String(item.sticker.text ?? '').replace(/\s+/g, ' ').trim();
    const lines = wrapLines(text, innerW, font);
    const h = STICKER_PAD * 2 + Math.max(1, lines.length) * STICKER_LINE_H;
    const pinned = Boolean(item.sticker.pos);
    let x: number;
    let y: number;
    if (pinned) {
      // 用户拖定过：尊重原位置（pos 已由前端按 scale 换算成 pt，左上原点）
      x = clampNum(Number(item.sticker.pos!.x), 0, Math.max(0, pageSize.width - w));
      y = clampNum(Number(item.sticker.pos!.y), 0, Math.max(0, pageSize.height - h));
    } else {
      x = pageSize.width - PAGE_MARGIN - w;
      y = cursorRight;
      if (y + h > bottom) {
        // 右列满，改用左列，避免与右侧堆叠重叠
        x = PAGE_MARGIN;
        y = cursorLeft;
        cursorLeft = y + h + 4;
      } else {
        cursorRight = y + h + 4;
      }
    }
    out.push({
      annId: item.annId,
      box: { x, y, w, h },
      lines,
      text,
      tone: item.sticker.tone ?? 'plain',
      teaching: item.teaching,
      pinned,
    });
  }
  return out;
}

function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

/* ------------------------------------------------------------------ plan */

/**
 * 生成单页绘制计划。
 * @param anns 该页涉及的标注（可含普通标注，非 box 类型只取贴纸）
 * @param page 页码（1 基）
 * @param pageSize pt，页宽高
 * @param font 用于贴纸文字测宽；缺省时按字符估算
 */
export function planTeachingPage(
  anns: TeachingDrawAnnotation[],
  page: number,
  pageSize: { width: number; height: number },
  font: PDFFont | null = null,
): TeachingPagePlan {
  const boxes: TeachBoxPlan[] = [];
  for (const ann of anns) {
    if (ann.type !== 'box') continue;
    const seg = segForPage(ann, page);
    const visual = boxVisual(ann);
    const rect = boxRect(ann, seg.boxes, visual.pad);
    if (!rect) continue;
    boxes.push({
      box: rect,
      color: visual.color,
      width: visual.width,
      dash: visual.dash,
      fill: visual.fill,
      teaching: visual.teaching,
    });
  }
  return { boxes, stickers: planStickers(anns, page, pageSize, font) };
}

/* ------------------------------------------------------------------ draw */

function flip(page: PDFPage, box: { x: number; y: number; w: number; h: number }) {
  const H = page.getHeight();
  return { x: box.x, y: H - box.y - box.h, width: box.w, height: box.h };
}

/**
 * 把计划画到页面上。
 * @param mode 'fill' 只画框内底色（要垫在所有笔画之下），'ink' 画框描边 + 贴纸（要在最上层）
 */
export function drawTeachingPlan(
  page: PDFPage,
  plan: TeachingPagePlan,
  font: PDFFont | null,
  mode: 'fill' | 'ink',
): void {
  if (mode === 'fill') {
    for (const b of plan.boxes) {
      if (!b.fill) continue;
      const r = flip(page, { x: b.box[0], y: b.box[1], w: b.box[2] - b.box[0], h: b.box[3] - b.box[1] });
      page.drawRectangle({ ...r, color: b.fill.color, opacity: b.fill.opacity, borderWidth: 0 });
    }
    return;
  }

  for (const b of plan.boxes) {
    const r = flip(page, { x: b.box[0], y: b.box[1], w: b.box[2] - b.box[0], h: b.box[3] - b.box[1] });
    page.drawRectangle({
      ...r,
      borderColor: b.color,
      borderWidth: b.width,
      // pdf-lib 的 dashArray 需要相邻数组；空数组表示实线
      borderDashArray: b.dash.length ? b.dash : undefined,
    });
  }

  for (const s of plan.stickers) {
    const r = flip(page, s.box);
    const bg = parseColor(STICKER_TONE_BG[s.tone] ?? STICKER_TONE_BG.plain)?.color ?? rgb(0.98, 0.97, 0.93);
    const bar = parseColor(deriveTeachingVisual((s.teaching || undefined) as never).color)?.color ?? rgb(0.12, 0.23, 0.43);
    page.drawRectangle({ ...r, color: bg, opacity: 0.94, borderColor: rgb(0.85, 0.83, 0.77), borderWidth: 0.4 });
    // 左侧色条标识教学程度，比在贴纸上写「核心」两个字更省空间也更耐看
    page.drawRectangle({
      x: r.x,
      y: r.y,
      width: STICKER_BAR,
      height: r.height,
      color: bar,
      opacity: 0.95,
    });
    if (!font) continue; // 无中文字体时只留色块与边框，正文见 markdown 导出
    let baseline = r.y + r.height - STICKER_PAD - STICKER_FONT;
    for (const line of s.lines) {
      page.drawText(line, {
        x: r.x + STICKER_BAR + STICKER_PAD,
        y: baseline,
        size: STICKER_FONT,
        font,
        color: rgb(0.17, 0.16, 0.15),
      });
      baseline -= STICKER_LINE_H;
    }
  }
}

/* ------------------------------------------------------------------ 字体 */

const FONT_CANDIDATES = [
  process.env.SHUGU_EXPORT_FONT,
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/Deng.ttf',
  'C:/Windows/Fonts/simsunb.ttf',
  '/System/Library/Fonts/Supplemental/Songti.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
].filter((p): p is string => Boolean(p));

/**
 * 嵌入一份中文字体（subset，只带用到的字形，输出体积可控）。
 * 找不到可用字体时返回 null——图例与贴纸退化为「无色块无文字」的保守形态，不阻断导出。
 */
export async function loadCjkFont(
  doc: PDFDocument,
): Promise<{ font: PDFFont; file: string } | null> {
  doc.registerFontkit(fontkit as never);
  const { readFile } = await import('node:fs/promises');
  for (const file of FONT_CANDIDATES) {
    try {
      const bytes = await readFile(file);
      const font = await doc.embedFont(bytes, { subset: true });
      return { font, file };
    } catch {
      // ttc 集合、权限不足、文件缺失都走下一个候选
    }
  }
  return null;
}

/* ------------------------------------------------------------------ 图例 */

export interface LegendStats {
  core: number;
  familiar: number;
  skip: number;
  unmentioned: number;
  unlabeled: number;
  boxes: number;
  stickers: number;
}

/**
 * 在文末追加一页图例：四态色块 + 命名 + 说明 + 统计 + 贴纸说明。
 * 为什么必须有：教学框是纯颜色语义，脱离图例单独看无法判断「红线」和「虚线」的差别。
 */
export function appendLegendPage(
  doc: PDFDocument,
  opts: { font: PDFFont | null; stats: LegendStats; generatedAt?: string; title?: string },
): boolean {
  const pages = doc.getPages();
  const size = pages.length ? pages[0].getSize() : { width: 595.28, height: 841.89 };
  const page = doc.addPage([size.width, size.height]);
  const font = opts.font;
  const left = 64;
  let y = size.height - 92;

  if (font) {
    page.drawText('教学程度标注图例', { x: left, y, size: 16, font, color: rgb(0.17, 0.16, 0.15) });
  } else {
    page.drawText('Teaching level legend', { x: left, y, size: 16, color: rgb(0.17, 0.16, 0.15) });
  }
  y -= 10;
  page.drawLine({ start: { x: left, y }, end: { x: size.width - left, y }, thickness: 0.6, color: rgb(0.75, 0.73, 0.68) });
  y -= 30;

  const rows: { level: string; sample: string }[] = [
    { level: 'core', sample: '核心' },
    { level: 'familiar', sample: '熟悉' },
    { level: 'skip', sample: '跳过' },
    { level: 'unmentioned', sample: '未涉及' },
  ];

  for (const row of rows) {
    const visual = deriveTeachingVisual(row.level as never);
    const stroke = parseColor(visual.color)?.color ?? rgb(0.12, 0.23, 0.43);
    const dash = dashArray(visual.dash);
    // 样例框：24pt 高、120pt 宽，用真实线宽与线型，用户可据此对照正文里的框
    page.drawRectangle({
      x: left,
      y: y - 24,
      width: 120,
      height: 24,
      borderColor: stroke,
      borderWidth: visual.width,
      borderDashArray: dash.length ? dash : undefined,
      color: parseColor(visual.fill)?.color,
      opacity: parseColor(visual.fill) ? (parseColor(visual.fill)!.alpha ?? 0.06) : 0,
    });
    const label = TEACHING_LABEL[row.level] ?? row.level;
    if (font) {
      page.drawText(label, { x: left + 136, y: y - 12, size: 10, font, color: rgb(0.2, 0.19, 0.18) });
      const count = (opts.stats as unknown as Record<string, number>)[row.level] ?? 0;
      page.drawText(`计 ${count} 处`, { x: left + 136, y: y - 26, size: 8.5, font, color: rgb(0.45, 0.43, 0.4) });
    } else {
      page.drawText(`${row.level} (${(opts.stats as unknown as Record<string, number>)[row.level] ?? 0})`, {
        x: left + 136,
        y: y - 14,
        size: 10,
        color: rgb(0.2, 0.19, 0.18),
      });
    }
    y -= 46;
  }

  y -= 6;
  page.drawLine({ start: { x: left, y }, end: { x: size.width - left, y }, thickness: 0.4, color: rgb(0.85, 0.83, 0.78) });
  y -= 22;

  if (font) {
    const notes = [
      `贴纸：页边小卡，左侧色条对应上表四态；文字最多两行，超长以省略号收尾，完整正文见 Markdown 导出。`,
      `统计：教学框 ${opts.stats.boxes} 个，贴纸 ${opts.stats.stickers} 张，未标程度 ${opts.stats.unlabeled} 处。`,
      `生成：书蛊 · ${opts.generatedAt ?? new Date().toISOString()}`,
    ];
    for (const line of notes) {
      page.drawText(line, { x: left, y, size: 9, font, color: rgb(0.35, 0.33, 0.3) });
      y -= 16;
    }
  } else {
    page.drawText('Stickers: right-margin cards, left bar = level color, 2 lines max.', {
      x: left,
      y,
      size: 9,
      color: rgb(0.35, 0.33, 0.3),
    });
    y -= 16;
    page.drawText(`Boxes ${opts.stats.boxes} / Stickers ${opts.stats.stickers} / Unlabeled ${opts.stats.unlabeled}`, {
      x: left,
      y,
      size: 9,
      color: rgb(0.35, 0.33, 0.3),
    });
  }
  return true;
}

/** 供 pdf.ts 复用：四态收集统计 */
export function collectTeachingStats(anns: TeachingDrawAnnotation[]): LegendStats {
  const stats: LegendStats = { core: 0, familiar: 0, skip: 0, unmentioned: 0, unlabeled: 0, boxes: 0, stickers: 0 };
  for (const ann of anns) {
    if (ann.type === 'box') {
      stats.boxes += 1;
      const key = ann.teaching ?? '';
      if (key === 'core' || key === 'familiar' || key === 'skip' || key === 'unmentioned') stats[key] += 1;
      else stats.unlabeled += 1;
    }
    stats.stickers += ann.stickers?.length ?? 0;
  }
  return stats;
}
