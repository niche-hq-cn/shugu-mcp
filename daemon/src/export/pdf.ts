/**
 * PDF 标注导出（P5 收尾项）：把书蛊标注矢量画进课本 PDF，交付一份「已批注」的 PDF。
 *
 * 设计与约束
 * - 不嵌入文字（避免中文字体依赖 fontkit），只用矢量图形：着重号为实心圆点，导出后不丢；
 * - 坐标系：标注 bbox 来自 textmap，单位 pt、原点左上（PDF.js viewport scale=1）；
 *   pdf-lib 原点左下，故统一用 pageHeight - y 翻转；
 * - 跨页标注优先按 anchor.spans 分段，逐段在各自页面绘制，避免整段落到首页；
 * - 已拒绝（rejected）的标注默认不绘制，可用 include_rejected 打开；
 * - 输出到 <books>/<id>/exports/annotated-<ts>.pdf，不覆盖原书 book.pdf。
 */
import { PDFDocument, rgb, type PDFPage, type RGB } from 'pdf-lib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BBox, DotShape, DotStyle } from '../types.js';
import { DOT_BASE_DIAMETER, colorToRgb, computeCharStyle, styleFromLevel, withDotStyleDefaults } from '../dotstyle.js';
import {
  appendLegendPage,
  collectTeachingStats,
  drawTeachingPlan,
  loadCjkFont,
  planTeachingPage,
  type TeachingDrawAnnotation,
  type TeachingPagePlan,
} from './teaching-export.js';

/**
 * 逐字着重号的视觉参数改由 dotstyle 模块统一定义（D16-D19）：
 * 颜色/形状/大小来自标注 style，缺省按 level 回退，颜色联动亮度由 computeCharStyle 给出。
 */

/** 其它形式的配色（划线类） */
const LINE_COLOR: Record<1 | 2 | 3, RGB> = {
  1: rgb(0.62, 0.65, 0.7),
  2: rgb(0.85, 0.6, 0.05),
  3: rgb(0.9, 0.26, 0.3),
};

export interface DrawAnnotation {
  id: string;
  status: string;
  type: string;
  level?: 1 | 2 | 3;
  /** 显式视觉样式（D16）；缺省时按 level 回退，见 dotstyle.styleFromLevel */
  style?: DotStyle;
  /** P6：教学程度四态，仅 type='box' 有意义 */
  teaching?: string;
  /** 框线显式覆盖（颜色/线宽/线型/外扩/填充） */
  box_style?: TeachingDrawAnnotation['box_style'];
  /** 自由矩形框：true 时用 rect 而不是字符锚定 */
  loose?: boolean;
  rect?: BBox;
  /** 1:N 贴纸（页边小卡） */
  stickers?: TeachingDrawAnnotation['stickers'];
  anchor: {
    page: number;
    quote?: string;
    bboxes?: BBox[];
    pages?: number[];
    spans?: { page: number; quote?: string; bboxes?: BBox[]; line_bboxes?: BBox[] }[];
  };
}

export interface PdfExportResult {
  path: string;
  pages: number;
  drawn: number;
  skipped: number;
  by_type: Record<string, number>;
  /** P6：本次画出的贴纸张数 */
  stickers: number;
  /** 是否追加了教学程度图例页 */
  legend: boolean;
  /** 实际嵌入的中文字体文件；null 表示未找到可用字体（贴纸只画色块） */
  font_file: string | null;
}

/** 单页内的绘制计划：按页收集该页应画的盒与形式 */
interface PageJob {
  dots: { box: BBox; level: 1 | 2 | 3; radius: number; color: RGB; shape: DotShape }[];
  highlights: { box: BBox; level: 1 | 2 | 3 }[];
  underlines: { box: BBox; level: 1 | 2 | 3; wavy: boolean }[];
  strikes: { box: BBox; level: 1 | 2 | 3 }[];
  brackets: { boxes: BBox[]; level: 1 | 2 | 3 }[];
  markers: { box: BBox; level: 1 | 3 }[];
}

function emptyJob(): PageJob {
  return { dots: [], highlights: [], underlines: [], strikes: [], brackets: [], markers: [] };
}

/**
 * 同一行内水平相邻的盒合并成一段。
 * 逐字符画矩形/线条会产生数百个操作并留下抗锯齿接缝，合并后既省体积又更接近印刷效果；
 * 圆点（dot）不参与合并——逐字打点本身就是语义要求。
 */
function mergeBoxes<T extends { box: BBox }>(items: T[], groupKey: (t: T) => string): T[] {
  const buckets = new Map<string, T[]>();
  for (const it of items) {
    const k = groupKey(it);
    const arr = buckets.get(k);
    if (arr) arr.push(it);
    else buckets.set(k, [it]);
  }
  const out: T[] = [];
  for (const arr of buckets.values()) {
    arr.sort((a, b) => a.box[0] - b.box[0]);
    let cur: T = { ...arr[0], box: [...arr[0].box] as BBox };
    for (let i = 1; i < arr.length; i += 1) {
      const box = arr[i].box;
      if (box[0] - cur.box[2] <= 0.6) {
        // 间隔 ≤0.6pt 视为同一连续笔画，向右并集
        cur.box = [cur.box[0], Math.min(cur.box[1], box[1]), Math.max(cur.box[2], box[2]), Math.max(cur.box[3], box[3])];
      } else {
        out.push(cur);
        cur = { ...arr[i], box: [...arr[i].box] as BBox };
      }
    }
    out.push(cur);
  }
  return out;
}

/** 行分组键：同一基线（top/bottom 取整）+ 等级 + 线型 */
function rowKey<T extends { box: BBox; level: 1 | 2 | 3; wavy?: boolean }>(t: T): string {
  return `${Math.round(t.box[1])}|${Math.round(t.box[3])}|${t.level}|${t.wavy ? 1 : 0}`;
}

/** 逐字像素直径 → PDF 半径（pt）：沿用旧映射比例（5px → 1.05pt 半径） */
const DOT_PT_SCALE = 0.2;

/** #RRGGBB / 色名 → pdf-lib RGB */
function dotRgb(color: string): RGB {
  const [r, g, b] = colorToRgb(color);
  return rgb(r, g, b);
}

/** 三角形路径（SVG 坐标系：原点在字符中心，y 轴向下，因为 drawSvgPath 会做 scale(1,-1)） */
function trianglePath(r: number): string {
  const h = r * 0.866;
  return `M 0 ${-r} L ${-h} ${r * 0.5} L ${h} ${r * 0.5} Z`;
}

/** 五角星路径（同上，顶点朝上） */
function starPath(r: number): string {
  const inner = r * 0.382;
  const pts: [number, number][] = [];
  for (let i = 0; i < 10; i += 1) {
    const ang = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 === 0 ? r : inner;
    pts.push([Math.cos(ang) * rad, Math.sin(ang) * rad]);
  }
  return `${pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`).join(' ')} Z`;
}

/** 在 (cx, cy) 画一个指定形状的点 */
function drawDot(page: PDFPage, shape: DotShape, cx: number, cy: number, r: number, color: RGB): void {
  if (shape === 'triangle') {
    page.drawSvgPath(trianglePath(r), { x: cx, y: cy, color });
    return;
  }
  if (shape === 'star') {
    page.drawSvgPath(starPath(r), { x: cx, y: cy, color });
    return;
  }
  page.drawCircle({ x: cx, y: cy, size: r, color });
}

/**
 * 解析一段（页内片段）的逐字点样式。
 * 优先用 list() 派生好的 charSizes/charColors（长度与盒子数一致时）；否则按片段引文现算；
 * 引文与盒子数都对不上（跨页切分/迁移数据）时退化为等大等色，保证导出不崩。
 */
function resolveDotChars(
  ann: DrawAnnotation,
  segQuote: string | undefined,
  count: number,
): { radius: number; color: RGB }[] {
  const level = (ann.level ?? 2) as 1 | 2 | 3;
  const base: DotStyle = ann.style ? withDotStyleDefaults(ann.style) : styleFromLevel(level);
  const baseSize = base.size ?? 3;
  const baseColor = base.color ?? 'deepblue';
  const quote = String(segQuote ?? ann.anchor.quote ?? '');
  const seq = Array.from(quote.replace(/[\r\n\u3000]/g, '')).filter((ch) => ch.trim() !== '' || ch === '\u3000');
  let sizes = ann.style?.charSizes ?? [];
  let colors = ann.style?.charColors ?? [];
  if (!(sizes.length === count && colors.length === count)) {
    if (seq.length === count) {
      const computed = computeCharStyle(quote, base);
      sizes = computed.charSizes;
      colors = computed.charColors;
    } else {
      const first = computeCharStyle(seq.slice(0, Math.max(count, 1)).join('') || 'x', base);
      const px = first.charSizes[0] ?? DOT_BASE_DIAMETER[baseSize];
      const hex = first.charColors[0] ?? baseColor;
      sizes = new Array<number>(count).fill(px);
      colors = new Array<string>(count).fill(hex);
    }
  }
  return sizes.map((px, i) => ({
    radius: Math.max(0.3, Number((px * DOT_PT_SCALE).toFixed(3))),
    color: dotRgb(colors[i] ?? baseColor),
  }));
}

/** 把一条标注拆成分页绘制计划 */
function planAnnotation(ann: DrawAnnotation, jobs: Map<number, PageJob>): boolean {
  const level = (ann.level ?? 2) as 1 | 2 | 3;
  const segs = ann.anchor.spans?.length
    ? ann.anchor.spans.map((s) => ({ page: s.page, quote: s.quote, boxes: s.bboxes ?? [] }))
    : [{ page: ann.anchor.page, quote: ann.anchor.quote, boxes: ann.anchor.bboxes ?? [] }];
  const usable = segs.filter((s) => s.boxes.length > 0);
  if (!usable.length) return false;

  for (const seg of usable) {
    const job = jobs.get(seg.page) ?? emptyJob();
    switch (ann.type) {
      case 'dot': {
        const base: DotStyle = ann.style ? withDotStyleDefaults(ann.style) : styleFromLevel(level);
        const shape: DotShape = base.shape ?? 'circle';
        const baseSize = base.size ?? 3;
        const baseColor = base.color ?? 'deepblue';
        const chars = resolveDotChars(ann, seg.quote, seg.boxes.length);
        for (let i = 0; i < seg.boxes.length; i += 1) {
          const ch = chars[i] ?? { radius: DOT_BASE_DIAMETER[baseSize] * DOT_PT_SCALE, color: dotRgb(baseColor) };
          job.dots.push({ box: seg.boxes[i], level, radius: ch.radius, color: ch.color, shape });
        }
        break;
      }
      case 'highlight':
        for (const box of seg.boxes) job.highlights.push({ box, level });
        break;
      case 'underline':
        for (const box of seg.boxes) job.underlines.push({ box, level, wavy: false });
        break;
      case 'wavy':
        for (const box of seg.boxes) job.underlines.push({ box, level, wavy: true });
        break;
      case 'strike':
        for (const box of seg.boxes) job.strikes.push({ box, level });
        break;
      case 'bracket':
        job.brackets.push({ boxes: seg.boxes, level });
        break;
      default:
        // margin-note / symbol / supplement：不画文字，行末打一个定位标记（旁批正文见 markdown 导出）
        job.markers.push({ box: seg.boxes[seg.boxes.length - 1], level: level === 1 ? 1 : 3 });
    }
    jobs.set(seg.page, job);
  }
  return true;
}

/**
 * 导出带标注的 PDF。
 * @param pdfPath 源 PDF 绝对路径（通常是 books/<id>/book.pdf）
 * @param outPath 目标 PDF 绝对路径
 * @param annotations 待绘制标注（已按状态过滤）
 */
export async function exportAnnotatedPdf(
  pdfPath: string,
  outPath: string,
  annotations: DrawAnnotation[],
): Promise<PdfExportResult> {
  const jobs = new Map<number, PageJob>();
  let drawn = 0;
  let skipped = 0;
  const byType: Record<string, number> = {};
  for (const ann of annotations) {
    if (planAnnotation(ann, jobs)) {
      drawn += 1;
      byType[ann.type] = (byType[ann.type] ?? 0) + 1;
    } else {
      skipped += 1;
    }
  }

  const src = await readFile(pdfPath);
  const doc = await PDFDocument.load(src, { ignoreEncryption: true });
  const pages = doc.getPages();

  // P6：教学程度单独成层。先按页把标注分组，再在每页做 fill（框内底色）/ ink（框线+贴纸）两趟绘制，
  // 保证框底色垫在所有笔画之下、框线与贴纸压在最上层，三层的相对次序与阅读器一致。
  const teachingByPage = new Map<number, DrawAnnotation[]>();
  for (const ann of annotations) {
    const annPages = ann.anchor.pages?.length ? ann.anchor.pages : [ann.anchor.page];
    for (const p of Array.from(new Set(annPages))) {
      const arr = teachingByPage.get(p) ?? [];
      arr.push(ann);
      teachingByPage.set(p, arr);
    }
  }
  const cjk = await loadCjkFont(doc);
  const teachingFont = cjk?.font ?? null;
  const teachingPlans = new Map<number, TeachingPagePlan>();

  for (const [pageNo, job] of jobs) {
    const page = pages[pageNo - 1];
    if (!page) continue;
    const H = page.getHeight(); // pt，用于左上→左下翻转
    const teachAnns = teachingByPage.get(pageNo) ?? [];
    const teachPlan = teachAnns.length
      ? planTeachingPage(teachAnns as unknown as TeachingDrawAnnotation[], pageNo, { width: page.getWidth(), height: page.getHeight() }, teachingFont)
      : null;
    if (teachPlan) {
      teachingPlans.set(pageNo, teachPlan);
      drawTeachingPlan(page, teachPlan, teachingFont, 'fill');
    }
    // 逐字符盒先按行合并，减少操作数并消除接缝（圆点保持逐字）
    const highlights = mergeBoxes(job.highlights, rowKey);
    const underlines = mergeBoxes(job.underlines, rowKey);
    const strikes = mergeBoxes(job.strikes, rowKey);
    const flip = (box: BBox) => {
      const [x0, top, x1, bottom] = box;
      return { x: x0, y: H - bottom, w: Math.max(x1 - x0, 0.5), h: Math.max(bottom - top, 0.5) };
    };

    // 高亮铺底，先画避免盖住圆点
    for (const { box, level } of highlights) {
      const r = flip(box);
      page.drawRectangle({
        x: r.x,
        y: r.y,
        width: r.w,
        height: r.h,
        color: LINE_COLOR[level],
        opacity: 0.22,
      });
    }

    for (const { box, radius, color, shape } of job.dots) {
      const r = flip(box);
      // 字下方 2.2pt，落在字与行基线之间，不压字；尺寸随字符重要性渐变（D18）
      drawDot(page, shape, r.x + r.w / 2, r.y - 2.2, radius, color);
    }

    for (const { box, level, wavy } of underlines) {
      const r = flip(box);
      const y = r.y - 1.2;
      if (!wavy) {
        page.drawLine({
          start: { x: r.x, y },
          end: { x: r.x + r.w, y },
          thickness: 0.9,
          color: LINE_COLOR[level],
        });
      } else {
        // 波浪：3pt 一个波峰，用二次贝塞尔拼成路径
        const step = 3;
        const amp = 1.1;
        let d = `M 0 0`;
        let x = 0;
        let up = true;
        while (x < r.w) {
          const nx = Math.min(x + step, r.w);
          d += ` Q ${(x + nx) / 2} ${up ? amp : -amp} ${nx} 0`;
          x = nx;
          up = !up;
        }
        page.drawSvgPath(d, {
          x: r.x,
          y,
          borderColor: LINE_COLOR[level],
          borderWidth: 0.9,
        });
      }
    }

    for (const { box, level } of strikes) {
      const r = flip(box);
      page.drawLine({
        start: { x: r.x, y: r.y + r.h / 2 },
        end: { x: r.x + r.w, y: r.y + r.h / 2 },
        thickness: 0.8,
        color: LINE_COLOR[level],
      });
    }

    for (const { boxes, level } of job.brackets) {
      const first = flip(boxes[0]);
      const last = flip(boxes[boxes.length - 1]);
      const color = LINE_COLOR[level];
      const arm = 3;
      // 左括号
      page.drawLine({ start: { x: first.x - 2, y: first.y }, end: { x: first.x - 2, y: first.y + first.h + 2 }, thickness: 1, color });
      page.drawLine({ start: { x: first.x - 2, y: first.y + first.h + 2 }, end: { x: first.x - 2 + arm, y: first.y + first.h + 2 }, thickness: 1, color });
      page.drawLine({ start: { x: first.x - 2, y: first.y }, end: { x: first.x - 2 + arm, y: first.y }, thickness: 1, color });
      // 右括号
      page.drawLine({ start: { x: last.x + last.w + 2, y: last.y }, end: { x: last.x + last.w + 2, y: last.y + last.h + 2 }, thickness: 1, color });
      page.drawLine({ start: { x: last.x + last.w + 2, y: last.y + last.h + 2 }, end: { x: last.x + last.w + 2 - arm, y: last.y + last.h + 2 }, thickness: 1, color });
      page.drawLine({ start: { x: last.x + last.w + 2, y: last.y }, end: { x: last.x + last.w + 2 - arm, y: last.y }, thickness: 1, color });
    }

    for (const { box, level } of job.markers) {
      const r = flip(box);
      const c = level === 1 ? LINE_COLOR[1] : rgb(0.28, 0.45, 0.85);
      page.drawRectangle({ x: r.x + r.w + 3, y: r.y + r.h / 2 - 2, width: 4, height: 4, color: c, opacity: 0.85 });
    }

    const ink = teachingPlans.get(pageNo);
    if (ink) drawTeachingPlan(page, ink, teachingFont, 'ink');
  }

  // 教学框是纯颜色语义，没有图例就无法判断「红线」与「灰虚线」的差别，故有标注时始终追加一页。
  const teachStats = collectTeachingStats(annotations as unknown as TeachingDrawAnnotation[]);
  const legend = annotations.length > 0 ? appendLegendPage(doc, { font: teachingFont, stats: teachStats }) : false;

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, await doc.save());
  return {
    path: outPath,
    pages: doc.getPageCount(),
    drawn,
    skipped,
    by_type: byType,
    stickers: teachStats.stickers,
    legend,
    font_file: cjk?.file ?? null,
  };
}
