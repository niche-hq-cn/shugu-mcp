/**
 * 贴纸自动布局（spec-teaching-level-mark §5）
 *
 * 职责边界：
 *  - 本模块只做「服务端预排」：给 auto 贴纸算出落点，供 add_sticker/move_sticker 立即返回可用坐标，
 *    Agent 与导出都能拿到确定的 pos，不依赖前端是否在线。
 *  - 前端 P4 会做精排（考虑展开态、字体实测、缩放），届时以服务端 pos 为初值再微调；
 *    因此这里刻意保持「估算高度」口径（§4.3），不做渲染后实测回填。
 *
 * 全部参数集中在 STICKER_LAYOUT，禁止在调用处散落魔法数（§5.6）。
 */
import { BBox, TextPage } from './types.js';
import type { Annotation, AnnotationSticker } from './types.js';
import { estimateStickerHeight, STICKER_WIDTH } from './teaching.js';

export const STICKER_LAYOUT = {
  /** 贴纸固定宽度（pt） */
  w: STICKER_WIDTH,
  /** 标注与贴纸的最小间距 */
  gap: 6,
  /** 纵向试探步进 */
  step: 4,
  /** 页边留白 */
  pad: 8,
  /** 同列贴纸堆叠间距 */
  stackGap: 4,
  /** 标注盒外扩，避免贴到字上 */
  anchorInflate: 2,
} as const;

export interface PlaceContext {
  /** 本页尺寸（PDF point） */
  pageWidth: number;
  pageHeight: number;
  /** 本页正文行盒 */
  lineBoxes: BBox[];
  /** 本页其他标注盒（调用方已按页取好，含宿主标注自身之外的都算禁区） */
  annotationBoxes: BBox[];
  /** 本页已固定（pinned）贴纸的实际矩形 */
  pinnedBoxes: BBox[];
}

export interface PlaceResult {
  /** 被放置（或被保留）的贴纸，pos 已写回 */
  stickers: AnnotationSticker[];
  /** 是否有贴纸因为放不下退了兜底位（渲染时用虚线边框提示，§5.2） */
  overflow: boolean;
}

const inflate = (b: BBox, d: number): BBox => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];

/** 严格相交（贴边不算相交，便于排满） */
function intersects(a: BBox, b: BBox): boolean {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

const rectOf = (pos: { x: number; y: number }, w: number, h: number): BBox => [pos.x, pos.y, pos.x + w, pos.y + h];

/** 与宿主标注保持最小间距：矩形外扩 gap 后仍不得与标注盒相交 */
function gapOk(rect: BBox, anchorBox: BBox): boolean {
  return !intersects(rect, inflate(anchorBox, STICKER_LAYOUT.gap));
}

export function unionBoxes(boxes: BBox[]): BBox | null {
  if (!boxes.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b[0]);
    y0 = Math.min(y0, b[1]);
    x1 = Math.max(x1, b[2]);
    y1 = Math.max(y1, b[3]);
  }
  return [x0, y0, x1, y1];
}

interface Column {
  x: number;
  top: number;
  bottom: number;
}

function columns(ctx: PlaceContext, anchorBox: BBox): Column[] {
  const { pad, w, gap } = STICKER_LAYOUT;
  const top = pad;
  const bottom = Math.max(pad, ctx.pageHeight - pad);
  const rightX = Math.min(ctx.pageWidth - w - pad, anchorBox[2] + gap);
  const leftX = Math.max(pad, anchorBox[0] - w - gap);
  const cols: Column[] = [];
  // 右侧优先（常规页右边距最空）
  if (rightX + w <= ctx.pageWidth - pad + 0.5) cols.push({ x: Math.max(pad, rightX), top, bottom });
  if (leftX >= pad && leftX !== rightX) cols.push({ x: leftX, top, bottom });
  // 兜底：整页单列扫描（罕见）
  if (!cols.length) cols.push({ x: pad, top, bottom });
  return cols;
}

/**
 * 为一条标注的全部贴纸重排 auto 贴纸。
 *  - pinned 贴纸原样保留（其矩形作为禁区，由调用方放进 ctx.pinnedBoxes）
 *  - auto 贴纸按 created_at 升序依次寻找落点（顺序即阅读顺序，§4.1）
 * 返回新的 stickers 数组（浅拷贝，不修改入参对象本身，除 pos 字段写回）。
 */
export function placeStickers(
  ctx: PlaceContext,
  anchorBox: BBox,
  stickers: AnnotationSticker[],
): PlaceResult {
  const { w, step, pad, stackGap, anchorInflate } = STICKER_LAYOUT;
  // 禁区 = 本页其他标注盒 + 已 pinned 的贴纸矩形（两者均由调用方按页准备好）
  const forbidden = [...ctx.annotationBoxes, ...ctx.pinnedBoxes];
  const anchorSafe = inflate(anchorBox, anchorInflate);
  const cols = columns(ctx, anchorBox);

  const ordered = [...stickers].sort((a, b) => {
    const ta = Date.parse(a.created_at || '') || 0;
    const tb = Date.parse(b.created_at || '') || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });

  let overflow = false;
  let lastByColumn = new Map<number, number>(); // 同列最新贴纸底部，用于 stackGap
  const placed: AnnotationSticker[] = [];

  for (const st of ordered) {
    const h = Math.max(16, estimateStickerHeight(st.text ?? '', st.collapsed !== false));
    if (st.layout === 'pinned' && st.pos) {
      placed.push(st);
      const rect = rectOf(st.pos, st.box?.w ?? w, st.box?.h ?? h);
      forbidden.push(rect);
      continue;
    }

    let pos: { x: number; y: number } | null = null;
    for (const col of cols) {
      let y = Math.max(col.top, anchorBox[1] - 0);
      const prevBottom = lastByColumn.get(col.x);
      if (prevBottom !== undefined) y = Math.max(y, prevBottom + stackGap);
      while (y + h <= col.bottom) {
        const rect: BBox = [col.x, y, col.x + w, y + h];
        if (!forbidden.some((f) => intersects(rect, f)) && gapOk(rect, anchorSafe)) {
          pos = { x: col.x, y };
          forbidden.push(rect);
          lastByColumn.set(col.x, y + h);
          break;
        }
        y += step;
      }
      if (pos) break;
    }

    if (!pos) {
      // 退化：贴页面右下角外侧，允许轻微压边但不压正文；由前端虚线提示被挤位置
      overflow = true;
      const fallbackY = Math.max(pad, ctx.pageHeight - pad - h);
      const fallbackX = Math.max(pad, ctx.pageWidth - w - pad);
      pos = { x: fallbackX, y: fallbackY };
      forbidden.push(rectOf(pos, w, h));
    }

    placed.push({ ...st, pos, layout: st.layout === 'pinned' ? 'pinned' : 'auto' });
  }

  return { stickers: placed, overflow };
}

/**
 * 从 TextMap 里取某页的布局上下文原料（正文行盒）。
 * 页面不存在或没有 textmap 时返回空盒集合，让布局退化为「只有一个标注、无正文禁区」。
 */
export function pageLayoutSource(pageText: TextPage | undefined | null): { pageWidth: number; pageHeight: number; lineBoxes: BBox[] } {
  if (!pageText) return { pageWidth: 0, pageHeight: 0, lineBoxes: [] };
  return {
    pageWidth: Number(pageText.width) || 0,
    pageHeight: Number(pageText.height) || 0,
    lineBoxes: (pageText.lines ?? []).map((l) => l.bbox).filter((b): b is BBox => Array.isArray(b) && b.length === 4),
  };
}

/** 收集某页所有标注的盒（用于禁区），排除指定标注 id */
export function collectAnnotationBoxes(
  annotations: Annotation[],
  page: number,
  boxesOf: (ann: Annotation, page: number) => BBox[],
  excludeId?: string,
): BBox[] {
  const out: BBox[] = [];
  for (const ann of annotations) {
    if (excludeId && ann.id === excludeId) continue;
    for (const b of boxesOf(ann, page)) out.push(b);
  }
  return out;
}

/** 收集某页 pinned 贴纸的实测矩形（禁区） */
export function collectPinnedBoxes(annotations: Annotation[], page: number): BBox[] {
  const out: BBox[] = [];
  for (const ann of annotations) {
    for (const st of ann.stickers ?? []) {
      if (st.layout !== 'pinned' || !st.pos) continue;
      // 贴纸归属页 = 宿主标注所在页（跨页标注时以首段页为准，P4 再细化为多页分布）
      const hostPage = Number(ann?.anchor?.page) || 0;
      if (hostPage && hostPage !== Number(page)) continue;
      const w = st.box?.w ?? STICKER_LAYOUT.w;
      const h = st.box?.h ?? Math.max(16, estimateStickerHeight(st.text ?? '', st.collapsed !== false));
      out.push(rectOf(st.pos, w, h));
    }
  }
  return out;
}
