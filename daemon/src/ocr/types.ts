/**
 * OCR 中间契约（引擎无关）—— DESIGN.md §11 / 方案 C
 *
 * 设计要点：
 * - 本层只描述「外部 OCR 引擎吐出来的原始结果」，不掺任何 PDF / pt 换算逻辑；
 * - 坐标单位统一为像素（px），原点左上，且必须与同一页渲染图的像素尺寸同尺度；
 * - 真正换算到 pt 的工作全部由 builder.ts 完成，保证 native / ocr 两条通道
 *   最终写出同一份 TextMap 契约（daemon/src/textmap.ts 的 canonical 语义）。
 */

/** 一次识别的单个词元（英文单词 / 数字串 / 中文多为一字） */
export interface OcrRawWord {
  /** 识别文本，可能多字符 */
  text: string;
  /** 词元框，单位 px（与 OcrRawPage.image_width/image_height 同尺度） */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 一次识别的单行 */
export interface OcrRawLine {
  text: string;
  words: OcrRawWord[];
  /** 可选：引擎给的行块框（px）。缺失时由 words 聚合 */
  bbox?: { x: number; y: number; w: number; h: number };
}

/** 一次识别的单页原始结果 */
export interface OcrRawPage {
  /** 1-based 页码 */
  page: number;
  /** 识别图宽（px）；坐标换算的分母，必须与 words 坐标同尺度 */
  image_width: number;
  /** 识别图高（px） */
  image_height: number;
  /** 页面 pt 宽（PDF 原生页面尺寸，每页可能不同） */
  width_pt: number;
  /** 页面 pt 高 */
  height_pt: number;
  /** 渲染 dpi（信息性字段，不参与换算） */
  dpi: number;
  lines: OcrRawLine[];
  /** 引擎标识，如 'Windows.Media.Ocr(zh-Hans-CN)' / 'ABBYY FineReader 15' */
  engine: string;
}

/** 渲染阶段的页面元数据（Pt 尺寸 + 图片像素尺寸） */
export interface OcrPageMeta {
  page: number;
  width_pt: number;
  height_pt: number;
  image_width: number;
  image_height: number;
  dpi: number;
  /** 渲染出的 PNG 绝对路径（--meta-only 时为空串） */
  png: string;
  /** 页面旋转角（非 0 时像素坐标与 pt 坐标系不一致，需人工核对） */
  rotation?: number;
}

/** 单页统计明细（对齐 native 的 stats.pages 口径） */
export interface OcrPageStat {
  page: number;
  /** 该页原始词元数 */
  items: number;
  chars: number;
  lines: number;
}

/** builder 产出的 OCR 侧统计（native 只有前 5 项） */
export interface OcrStats {
  page_count: number;
  line_count: number;
  char_count: number;
  raw_char_count: number;
  canonical_length: number;
  pages: OcrPageStat[];
  /** 有字符的页数 */
  text_pages: number;
  /** 无字符页码（升序） */
  empty_pages: number[];
  /** 识别质量可疑的页码（升序），见 builder.ts 的 v1 近似判定 */
  degraded_pages: number[];
  /** degraded 判定原因，便于人工复核 */
  degraded_reasons: Array<{ page: number; reason: string }>;
}
