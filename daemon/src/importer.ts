/** 导入管线：PDF → books/<book_id>/{book.pdf, meta.json, textmap.json}（DESIGN.md §4.3 / §7.1） */
import { copyFile, mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  runOcrPipeline,
  writeOcrOutputs,
  type OcrEngineKind,
  type OcrProgress,
  type RunOcrResult,
} from './ocr/index.js';
import { bookDir, exists, readJson, writeJsonAtomic } from './store.js';
import { extractPdfOutline, generateTextMap } from './textmap.js';
import { describeTextLayer, probeTextLayer, type TextLayerProbe } from './textlayer-probe.js';
import { ApiError, ERROR_CODES } from './types.js';
import type { BookMeta } from './types.js';

/** 导入阶段（P15：探测插在 copy 与 textmap 之间，供上层把阶段文案推给进度卡） */
export type ImportStage = 'copy' | 'probe' | 'textmap' | 'ocr';

export interface ImportOptions {
  pdfPath: string;
  bookId: string;
  force?: boolean;
  title?: string;
  /** 扫描版 PDF 走外部 OCR 管线（方案 C） */
  ocr?: boolean;
  /** OCR 引擎：winocr（默认，Windows 自带）/ abbyy-xml（外部商业引擎导出） */
  ocrEngine?: OcrEngineKind;
  /** abbyy-xml 模式的 XML 目录 */
  ocrXmlDir?: string;
  /** 页范围：'all' / '1-30' / '1,5,9-12' */
  ocrPages?: string | number[];
  /** 渲染 dpi，默认 300 */
  ocrDpi?: number;
  /** 识别语言，默认 zh-Hans-CN */
  ocrLang?: string;
  /** OCR 中间产物目录（默认系统临时目录，避免把 PNG 塞进 books/） */
  ocrWorkDir?: string;
  /** OCR 页级并发度（默认 min(6, max(2, cpus/2))；1 = 串行） */
  ocrConcurrency?: number;
  /** 忽略 work-dir 内既有识别结果，强制重跑 OCR（默认断点续跑） */
  ocrForce?: boolean;
  /**
   * OCR 阶段进度回调（可选）。
   * 浏览器端导入（/admin/upload、/admin/import）靠它把进度推给任务注册表再走 WS 广播；
   * CLI 不传时退化为只打 stderr 日志，行为与改造前一致。
   */
  onOcrProgress?: (p: OcrProgress) => void;
  /**
   * P15：明知文字层稀疏仍按 native 通道导入（用户已确认接受）。
   * 默认 false —— 探测判定 sparse/empty 时抛 SPARSE_TEXT_LAYER，由调用方决定改走 OCR 还是带此开关重跑。
   */
  acceptSparseTextlayer?: boolean;
  /** P15：是否做文字层探测，默认 true；仅排查用可关掉 */
  probeTextLayer?: boolean;
  /** P15：阶段回调（copy / probe / textmap / ocr），上层用来更新进度卡文案 */
  onStage?: (stage: ImportStage) => void;
}

/** OCR 导入的附加信息（仅 ocr=true 时返回） */
export interface OcrReportSummary {
  engine: string;
  engine_kind: OcrEngineKind;
  requested_pages: number;
  recognized_pages: number;
  missing_pages: number[];
  page_failures: Array<{ page: number; error: string }>;
  degraded_pages: number[];
  warnings: string[];
  work_dir: string;
  elapsed_ms: number;
}


export interface ImportReport {
  book_id: string;
  title: string;
  pages: number;
  out_dir: string;
  textmap_path: string;
  meta_path: string;
  pdf_bytes: number;
  stats: {
    page_count: number;
    line_count: number;
    char_count: number;
    raw_char_count: number;
    canonical_length: number;
  };
  checks: {
    /** OCR 通道恒为 false：扫描版没有文字层，pdfjs 字符数不可比（字段保留以兼容既有脚本） */
    char_count_equals_pdfjs: boolean;
    char_count: number;
    pdfjs_char_count: number;
    line_count: number;
    empty_pages: number[];
    /** OCR 通道：有字符的页数 */
    text_pages?: number;
    /** OCR 通道：识别质量可疑的页（chars<20 或平均行高<6pt） */
    degraded_pages?: number[];
    /** OCR 通道：未产出结果的页 */
    missing_pages?: number[];
    /** OCR 通道：本次导入走 OCR 的标记 */
    ocr?: true;
    /** 自检口径说明（OCR 通道给出不可比原因） */
    note?: string;
    /** P15：文字层探测结论；OCR 通道不探测，为 null */
    text_layer?: TextLayerProbe | null;
  };
  /** OCR 通道附加信息；native 导入为 null */
  ocr?: OcrReportSummary | null;
  toc_nodes: number;
  elapsed_ms: number;
}

export async function importBook(options: ImportOptions): Promise<ImportReport> {
  const started = Date.now();
  const pdfPath = path.resolve(options.pdfPath);
  const bookId = options.bookId;

  if (!/^[A-Za-z0-9_-]{1,64}$/.test(bookId ?? '')) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 book_id：${bookId}（仅允许字母/数字/下划线/短横，1~64 位）`, 400);
  }
  if (!(await exists(pdfPath))) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `PDF 不存在：${pdfPath}`, 400, { path: pdfPath });
  }
  const st = await stat(pdfPath);
  if (!st.isFile() || !pdfPath.toLowerCase().endsWith('.pdf')) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `不是有效的 PDF 文件：${pdfPath}`, 400);
  }

  const dir = bookDir(bookId);
  const dirExists = await exists(dir);
  if (dirExists && !options.force) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      `book_id 已存在：${bookId}（如确认覆盖文本索引，请加 --force；已存在的 annotations.json 不会被删除）`,
      409,
      { book_id: bookId, dir },
    );
  }
  await mkdir(dir, { recursive: true });

  // 1) 复制原 PDF（只读留存）——两条通道都要 book.pdf
  const bookPdf = path.join(dir, 'book.pdf');
  // P15：拦截后前端用「已落盘的 book.pdf」二次重跑（避免重传数百 MB），此时源与目标同路径，
  // copyFile 到自身会失败（Windows EPERM），直接跳过复制。
  const samePath = path.resolve(pdfPath) === path.resolve(bookPdf);
  options.onStage?.('copy');
  if (!samePath) await copyFile(pdfPath, bookPdf);

  // 2) 分流：扫描版走 OCR 通道（DESIGN.md §11 方案 C），文本型走 pdfjs
  if (options.ocr) {
    options.onStage?.('ocr');
    return importWithOcr(options, { bookId, dir, bookPdf, pdfBytes: st.size, started });
  }

  // 2.5) P15 文字层质量探测：扫描件叠加广告文字层时 pdfjs「有字但不可读」，
  // 不在这里拦住，整本书会被当成文本型收工（实测 530 页 / 92 字 / 2.5 秒）。
  const textLayer = await detectTextLayerOrThrow(bookPdf, bookId, options);

  // 3) 生成 TextMap
  options.onStage?.('textmap');
  const generated = await generateTextMap(pdfPath, bookId);
  await writeJsonAtomic(path.join(dir, 'textmap.json'), generated.textmap);

  // 3) 写 meta
  const title = options.title?.trim() || generated.title || path.basename(pdfPath, path.extname(pdfPath));
  const meta: BookMeta = {
    book_id: bookId,
    title,
    pages: generated.stats.page_count,
    has_textmap: true,
    ocr: false,
    ocr_engine: null,
    source_pdf: pdfPath,
    imported_at: new Date().toISOString(),
    toc: generated.toc,
    stats: {
      page_count: generated.stats.page_count,
      char_count: generated.stats.char_count,
      line_count: generated.stats.line_count,
      textmap_generated_at: generated.textmap.generated_at,
    },
    // P15：把文字层探测结论落到 meta，便于事后判断本书是否「文字层可用」
    text_layer: textLayer
      ? {
          verdict: textLayer.verdict,
          pages: textLayer.pages,
          sampled_pages: textLayer.sampled_pages.length,
          pages_with_text: textLayer.pages_with_text,
          chars_per_page: textLayer.chars_per_page,
          max_chars_per_page: textLayer.max_chars_per_page,
          checked_at: new Date().toISOString(),
          accepted_sparse: options.acceptSparseTextlayer === true,
        }
      : null,
  };
  await writeJsonAtomic(path.join(dir, 'meta.json'), meta);

  // 4) 自检：textmap 字符数 vs pdfjs 提取字符数
  const emptyPages = generated.stats.pages.filter((p) => p.chars === 0).map((p) => p.page);

  return {
    book_id: bookId,
    title,
    pages: meta.pages,
    out_dir: dir,
    textmap_path: path.join(dir, 'textmap.json'),
    meta_path: path.join(dir, 'meta.json'),
    pdf_bytes: st.size,
    stats: {
      page_count: generated.stats.page_count,
      line_count: generated.stats.line_count,
      char_count: generated.stats.char_count,
      raw_char_count: generated.stats.raw_char_count,
      canonical_length: generated.stats.canonical_length,
    },
    checks: {
      char_count_equals_pdfjs: generated.stats.char_count === generated.stats.raw_char_count,
      char_count: generated.stats.char_count,
      pdfjs_char_count: generated.stats.raw_char_count,
      line_count: generated.stats.line_count,
      empty_pages: emptyPages,
      // P15：探测结论随报告回传，CLI 与前端都能直接看到「本书文字层是否可信」
      text_layer: textLayer ?? null,
    },
    toc_nodes: countToc(generated.toc),
    ocr: null,
    elapsed_ms: Date.now() - started,
  };
}

/**
 * P15：native 通道导入前的文字层质量闸门。
 *
 * 背景：扫描版教材常被塞进一层极稀疏的广告文字（如「添加微信 ZiR365」），
 * pdfjs 能取到几十个字，旧逻辑就直接当文本型 PDF 收工 —— 实测 530 页 / 92 字 / 2.5s
 * 导入「成功」，实际全书不可检索。方案 B：不改变勾选 OCR 的默认行为，
 * 只在探测到 sparse/empty 时抛结构化错误，由前端强提示并让用户二选一：
 *   1) 改用 OCR 重导（复用已落盘的 book.pdf，不必重传）；
 *   2) 确认接受当前文字层（带 acceptSparseTextlayer 重跑）。
 *
 * 探测异常一律 fail-open（返回 null 放行），避免探测器自身问题阻断正常导入。
 */
async function detectTextLayerOrThrow(
  bookPdf: string,
  bookId: string,
  options: ImportOptions,
): Promise<TextLayerProbe | null> {
  if (options.probeTextLayer === false) return null;
  options.onStage?.('probe');

  let probe: TextLayerProbe;
  try {
    probe = await probeTextLayer(bookPdf);
  } catch (e) {
    process.stderr.write(`[import] 文字层探测失败，按文字层正常放行：${(e as Error).message}\n`);
    return null;
  }

  if (probe.verdict === 'native' || options.acceptSparseTextlayer) return probe;

  const description = describeTextLayer(probe);
  throw new ApiError(
    ERROR_CODES.SPARSE_TEXT_LAYER,
    `疑似扫描版，已中止导入：${description}。请改用 OCR 重导，或确认接受当前文字层`,
    409,
    {
      book_id: bookId,
      probe,
      description,
      // 原 PDF 已落在 books/<book_id>/book.pdf，重跑可直接复用，无需前端重传
      staged_pdf: bookPdf,
      // 二次请求可用参数（source 天然指向 staged_pdf，force 用于覆盖本次已建目录）
      retry_with_ocr: { source: bookPdf, ocr: true, force: true },
      retry_accept_text_layer: { source: bookPdf, accept_sparse_textlayer: true, force: true },
    },
  );
}

interface OcrImportCtx {
  bookId: string;
  dir: string;
  bookPdf: string;
  pdfBytes: number;
  started: number;
}

/**
 * 扫描版 PDF 的 OCR 导入分支。
 *
 * 与 native 通道的差异（有意为之）：
 * - stats.raw_char_count 记的是「OCR 原始词元字符数」，不是 pdfjs 提取数，
 *   所以 char_count_equals_pdfjs 改为「覆盖率 ≥95%」的近似自检，而不是严格相等；
 * - meta.ocr=true、ocr_engine 写引擎标识，供前端提示「本书由 OCR 生成，坐标可能有偏差」；
 * - 中间 PNG/JSON 落在系统临时目录，books/ 下只留 textmap.json + ocr-stats.json。
 */
async function importWithOcr(options: ImportOptions, ctx: OcrImportCtx): Promise<ImportReport> {
  const workDir = options.ocrWorkDir?.trim()
    ? path.resolve(options.ocrWorkDir)
    : path.join(os.tmpdir(), 'shugu-ocr', ctx.bookId);

  let result: RunOcrResult;
  try {
    result = await runOcrPipeline({
      pdfPath: ctx.bookPdf,
      bookId: ctx.bookId,
      engine: options.ocrEngine ?? 'winocr',
      xmlDir: options.ocrXmlDir ? path.resolve(options.ocrXmlDir) : undefined,
      pages: options.ocrPages,
      dpi: options.ocrDpi,
      lang: options.ocrLang,
      workDir,
      concurrency: options.ocrConcurrency,
      force: options.ocrForce,
      onWarn: (msg) => console.error(`[ocr:warn] ${msg}`),
      onProgress: (p) => {
        const page = p.page !== undefined ? ` p${p.page}` : '';
        const chars = p.chars !== undefined ? ` chars=${p.chars}` : '';
        console.error(`[ocr] ${p.phase}${page} ${p.index}/${p.total}${chars}${p.message ? ` ${p.message}` : ''}`);
        // 向上透传：CLI 不注册回调时保持「只打日志」的老行为
        options.onOcrProgress?.(p);
      },
    });
  } catch (err) {
    throw new ApiError(
      ERROR_CODES.INTERNAL_ERROR,
      `OCR 管线执行失败：${(err as Error).message}`,
      500,
      { engine: options.ocrEngine ?? 'winocr', work_dir: workDir, pages: options.ocrPages ?? 'all' },
    );
  }

  // textmap.json + ocr-stats.json（与 CLI 同一份落盘实现，避免两处字段漂移）
  const written = await writeOcrOutputs(result, ctx.dir, writeJsonAtomic);
  const textmapPath = written.textmapPath;

  // 扫描件也可能带书签：有 outline 就用，没有就空 TOC（不做文本启发式）
  const outline = await extractPdfOutline(ctx.bookPdf).catch(() => ({ toc: [], title: null }));

  const stats = result.textmap.stats as NonNullable<RunOcrResult['stats']>;
  const title =
    options.title?.trim() ||
    outline.title ||
    path.basename(options.pdfPath, path.extname(options.pdfPath));

  const meta: BookMeta = {
    book_id: ctx.bookId,
    title,
    pages: stats.page_count,
    has_textmap: true,
    ocr: true,
    ocr_engine: result.engine,
    source_pdf: path.resolve(options.pdfPath),
    imported_at: new Date().toISOString(),
    toc: outline.toc,
    stats: {
      page_count: stats.page_count,
      char_count: stats.char_count,
      line_count: stats.line_count,
      textmap_generated_at: result.textmap.generated_at,
    },
  };
  await writeJsonAtomic(path.join(ctx.dir, 'meta.json'), meta);

  const ocrStats = result.stats;

  return {
    book_id: ctx.bookId,
    title,
    pages: meta.pages,
    out_dir: ctx.dir,
    textmap_path: textmapPath,
    meta_path: path.join(ctx.dir, 'meta.json'),
    pdf_bytes: ctx.pdfBytes,
    stats: {
      page_count: stats.page_count,
      line_count: stats.line_count,
      char_count: stats.char_count,
      raw_char_count: stats.raw_char_count,
      canonical_length: stats.canonical_length,
    },
    checks: {
      char_count_equals_pdfjs: false,
      char_count: stats.char_count,
      pdfjs_char_count: stats.raw_char_count,
      line_count: stats.line_count,
      empty_pages: ocrStats.empty_pages,
      text_pages: ocrStats.text_pages,
      degraded_pages: ocrStats.degraded_pages,
      missing_pages: result.missing_pages,
      ocr: true,
      note: '扫描版无文字层，pdfjs 字符数=0，以 OCR 结果为准；pdfjs_char_count 此处记 OCR 原始词元字符数',
    },
    ocr: {
      engine: result.engine,
      engine_kind: result.engine_kind,
      requested_pages: result.requested_pages.length,
      recognized_pages: result.recognized_pages.length,
      missing_pages: result.missing_pages,
      page_failures: result.page_failures,
      degraded_pages: ocrStats.degraded_pages,
      warnings: result.warnings,
      work_dir: result.work_dir,
      elapsed_ms: result.elapsed_ms,
    },
    toc_nodes: countToc(outline.toc),
    elapsed_ms: Date.now() - ctx.started,
  };
}

function countToc(nodes: Array<{ children?: unknown[] }>): number {
  let n = 0;
  for (const node of nodes) {
    n++;
    if (Array.isArray(node.children)) n += countToc(node.children as Array<{ children?: unknown[] }>);
  }
  return n;
}

/** 读取已有 meta（CLI 状态查询用） */
export async function readMeta(bookId: string): Promise<BookMeta> {
  const file = path.join(bookDir(bookId), 'meta.json');
  if (!(await exists(file))) {
    throw new ApiError(ERROR_CODES.BOOK_NOT_FOUND, `书籍不存在：${bookId}`, 404);
  }
  return readJson<BookMeta>(file);
}
