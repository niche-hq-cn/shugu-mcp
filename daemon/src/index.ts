/**
 * 书蛊 Daemon：HTTP API + WebSocket 广播 + 数据目录（唯一写入者）
 * 默认监听 127.0.0.1:7480，可用 SHUGU_PORT / SHUGU_HOST 覆盖。
 */
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { AnnotationStore } from './annotations.js';
import { BookService } from './books.js';
import { importBook, type ImportOptions, type ImportReport, type ImportStage } from './importer.js';
import { ImportJobRegistry, ocrProgressPercent } from './import-jobs.js';
import { LectureService } from './lecture/service.js';
import type { LectureApplyRequest, LecturePlanRequest } from './lecture/service.js';
import { RagService } from './rag/index.js';
import type { RagSearchInput } from './rag/index.js';
import { renderPageImage } from './render.js';
import { exportAnnotatedPdf, type DrawAnnotation } from './export/pdf.js';
import { renderTeachingSection } from './export/markdown-teaching.js';
import { SheetStore, rebaseAssetsForExport, renderPageSheets } from './sheets/index.js';
import { getSettings, updateSettings } from './settings.js';
import { PDFJS_ROOT, WEB_ROOT, safeJoin, sendFile, serveUnder } from './static.js';
import { PATHS, REPO_ROOT, ensureWorkspace, exists, writeTextAtomic } from './store.js';
import { ApiError, ERROR_CODES, type AnnotationFilter } from './types.js';
import { NotebookService, NotebookStore, RefResolver } from './notebooks/index.js';
import { LibraryService } from './library/index.js';
import type { ListLibraryInput, RemoveInput, SearchLibraryInput } from './library/index.js';
import type { CreateNotebookInput, UpdateNotebookInput } from './notebooks/index.js';
import type {
  AnnotationInput,
  AnnotationStatus,
  AnnotationType,
  CreateSheetInput,
  RestyleInput,
  ReviewInput,
  UpdateSheetInput,
} from './types.js';

const PORT = Number(process.env.SHUGU_PORT ?? 7480);
const HOST = process.env.SHUGU_HOST ?? '127.0.0.1';

const books = new BookService();
const annotations = new AnnotationStore(books);
const lectures = new LectureService(books, annotations);
const sheets = new SheetStore(books);
const rag = new RagService(books);
// P6 独立笔记本（D14）：存储与引用解析分离，service 负责组合二者
const notebookStore = new NotebookStore();
const notebookRefs = new RefResolver(books, annotations, sheets);
const notebooks = new NotebookService(notebookStore, notebookRefs);
// P7 书架管理体系（D15）：workspace.json 作索引，条目内容永不挪目录
const library = new LibraryService(books, annotations, sheets, notebookStore, notebookRefs);

const app = new Hono();
const clients = new Set<WebSocket>();

function broadcast(event: string, data: unknown): void {
  const payload = JSON.stringify({ event, data, at: new Date().toISOString() });
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  }
}

/**
 * 导入任务登记表（P14）：OCR 进度经此节流后以 WS `import.progress` 推送。
 * 广播函数注入进来，避免 import-jobs.ts 反向依赖本文件造成循环引用。
 */
const importJobs = new ImportJobRegistry(broadcast);

function ok(c: { json: (d: unknown, s?: number) => Response }, data: unknown): Response {
  return c.json({ ok: true, ...(data as object) });
}

function num(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/* ---------------- 浏览器上传导入的辅助函数 ---------------- */

/**
 * 上传体积上限（DESIGN §4.3 导入入口）。
 * 教材 PDF 常含文字层、嵌入字体与图片，体积普遍偏大，默认放宽到 500MB；
 * 可用 SHUGU_MAX_UPLOAD_MB 覆盖（本地 daemon 无鉴权，需要时可收紧）。
 */
const MAX_UPLOAD_MB = (() => {
  const raw = Number(process.env.SHUGU_MAX_UPLOAD_MB ?? 500);
  return Number.isFinite(raw) && raw > 0 ? raw : 500;
})();
const MAX_UPLOAD_BYTES = Math.round(MAX_UPLOAD_MB * 1024 * 1024);
/** PDF 头按规范位于文件开头 1024 字节内 */
const PDF_HEADER_PROBE_BYTES = 1024;
/** 超限后为「让客户端收到 413 JSON」额外排空的上限；超出则直接断连，避免被超大流量拖死 */
const MAX_OVERSIZE_DRAIN_BYTES = 64 * 1024 * 1024;

/* ---------------- 导入参数（OCR）解析 ---------------- */

/**
 * 布尔参数归一：query 传字符串、JSON body 传布尔，两种都接受；缺省返回 undefined（= 未表态）。
 * 只把 '1/true/yes/on' 视为真，避免 `?ocr=` 这类空值被误判成开启。
 */
function parseBoolFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && value !== '') {
    return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
  }
  return undefined;
}

/** 正整数参数归一：非法值（NaN / 0 / 负数）一律视为未提供，避免脏值透传进 OCR 管线 */
function parsePositiveInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

/** ImportOptions 中与 OCR 相关的子集（/admin/import 与 /admin/upload 共用同一套参数口径） */
type OcrRequestOptions = Pick<
  ImportOptions,
  'ocr' | 'ocrEngine' | 'ocrPages' | 'ocrDpi' | 'ocrLang' | 'ocrConcurrency' | 'ocrForce'
>;

/**
 * 从 query / JSON body 读取 OCR 参数（对齐 CLI `--ocr` 系列开关）。
 *
 * - `ocr` 缺省或不为真 → 返回空对象，走 pdfjs 文字层通道，行为与改造前完全一致；
 * - `ocr_engine` 仅认 `abbyy-xml`，其余一律回落 winocr（Windows 自带，零安装）；
 * - `ocr_pages` 支持 'all' / '1-30' / '1,5,9-12'，交给 OCR 管线自行解析；
 * - `ocr_force` 表示忽略 work-dir 内既有识别结果重跑，默认断点续跑。
 */
function readOcrRequestOptions(read: (key: string) => unknown): OcrRequestOptions {
  if (parseBoolFlag(read('ocr')) !== true) return {};
  const engineRaw = String(read('ocr_engine') ?? '').trim();
  const pagesRaw = read('ocr_pages');
  const langRaw = String(read('ocr_lang') ?? '').trim();
  const pages =
    typeof pagesRaw === 'string' && pagesRaw.trim()
      ? pagesRaw.trim()
      : Array.isArray(pagesRaw)
        ? (pagesRaw as number[])
        : undefined;
  return {
    ocr: true,
    ocrEngine: engineRaw === 'abbyy-xml' ? 'abbyy-xml' : 'winocr',
    ocrPages: pages,
    ocrDpi: parsePositiveInt(read('ocr_dpi')),
    ocrLang: langRaw || undefined,
    ocrConcurrency: parsePositiveInt(read('ocr_concurrency')),
    ocrForce: parseBoolFlag(read('ocr_force')),
  };
}

/** P15：导入阶段文案（进度卡 message 直接复用，避免前端硬编码） */
const IMPORT_STAGE_MESSAGES: Record<ImportStage, string> = {
  copy: '正在写入 PDF 副本',
  probe: '正在检测文字层质量',
  textmap: '正在提取文字层',
  ocr: '正在启动 OCR 管线',
};

/**
 * 把一次 importBook() 包成 job 生命周期：过程走 importJobs.update（节流广播），
 * 成功 / 失败必定落终态，前端据此切换进度卡的「完成 / 失败」样式。
 *
 * 注意：这里不改 importBook 的返回值与异常语义——路由层照旧拿到 ImportReport 或抛 ApiError，
 * 进度只是旁挂观测，不影响既有 CLI 与自动化脚本的行为。
 */
async function runImportJob(jobId: string, options: ImportOptions): Promise<ImportReport> {
  const startedAt = Date.now();
  importJobs.update(jobId, {
    phase: options.ocr ? 'ocr' : 'textmap',
    // 3% 必须低于 ocrProgressPercent 里 render 阶段的下限权重（0.04），
    // 否则第一条 render 进度会让前端百分比从 5% 退到 4%，看起来像卡住后倒退。
    percent: 3,
    message: options.ocr ? '正在启动 OCR 管线' : '正在提取文字层',
  });
  try {
    const report = await importBook({
      ...options,
      // P15：把 copy / probe / textmap 阶段文案推给进度卡，避免探测期间前端长时间停在「正在提取文字层」
      onStage: (stage) => {
        importJobs.update(jobId, {
          phase: options.ocr || stage === 'ocr' ? 'ocr' : 'textmap',
          percent: 3,
          message: IMPORT_STAGE_MESSAGES[stage],
        });
      },
      onOcrProgress: options.ocr
        ? (p) => {
            importJobs.update(jobId, {
              phase: 'ocr',
              ocr_phase: p.phase,
              page: p.page ?? null,
              index: p.index,
              total: p.total,
              chars: p.chars ?? null,
              message: p.message ?? null,
              percent: ocrProgressPercent(p.phase, p.index, p.total),
            });
          }
        : undefined,
    });
    importJobs.finish(jobId, {
      phase: 'done',
      percent: 100,
      ocr_phase: null,
      message: '导入完成',
      summary: { pages: report.pages, chars: report.stats.char_count, elapsed_ms: Date.now() - startedAt },
    });
    return report;
  } catch (err) {
    // P15：文字层稀疏拦截不是「导入失败」，而是「等用户决策」：
    // 进度卡写清结论与去处，具体统计（页数/字数/有字页）与二次请求参数走 HTTP 响应 details。
    if (err instanceof ApiError && err.code === ERROR_CODES.SPARSE_TEXT_LAYER) {
      importJobs.fail(jobId, '疑似扫描版，已中止导入：请按提示改用 OCR 重导');
    } else {
      importJobs.fail(jobId, (err as Error).message);
    }
    throw err;
  }
}

function tooLargeError(): ApiError {
  return new ApiError(ERROR_CODES.VALIDATION_ERROR, `文件过大，单个 PDF 上限 ${MAX_UPLOAD_MB}MB`, 413);
}

/**
 * 请求体流式落盘（替代 arrayBuffer 整包读取，避免 500MB 级 PDF 双倍驻留内存）。
 * - 累计写入超过 MAX_UPLOAD_BYTES → 抛 413（调用方 finally 负责清理临时目录）
 * - 头部探测窗口凑满仍无 `%PDF-` → 抛 400，且不再继续写盘
 * 返回实际写入字节数与头部内容。
 */
async function writeUploadBody(raw: Request, destPath: string): Promise<{ bytes: number; head: Buffer }> {
  const body = raw.body;
  if (!body) {
    // 兜底：无可读流（理论上 POST 二进制不会走到这里），退回一次性读取
    const buf = Buffer.from(await raw.arrayBuffer());
    await writeFile(destPath, buf);
    return { bytes: buf.length, head: buf.subarray(0, PDF_HEADER_PROBE_BYTES) };
  }

  const out = createWriteStream(destPath);
  // 写流错误统一由下方的 end/write Promise 与 catch 分支处理，避免 'error' 事件抛出导致进程退出
  out.on('error', () => {});
  const headChunks: Buffer[] = [];
  let headLen = 0;
  let bytes = 0;
  let headerVerified = false;

  const collectHead = (chunk: Buffer): Buffer => {
    if (headLen >= PDF_HEADER_PROBE_BYTES) return Buffer.concat(headChunks, headLen);
    const take = chunk.subarray(0, PDF_HEADER_PROBE_BYTES - headLen);
    headChunks.push(take);
    headLen += take.length;
    return Buffer.concat(headChunks, headLen);
  };

  const reader = body.getReader();
  let overLimit = false;
  let drainedBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      if (!chunk.length) continue;

      if (overLimit) {
        // 已判定超限：停止写盘，继续排空有限字节，让客户端能正常收到 413 而不是连接被 reset
        drainedBytes += chunk.length;
        if (drainedBytes > MAX_OVERSIZE_DRAIN_BYTES) throw tooLargeError();
        continue;
      }

      bytes += chunk.length;
      if (bytes > MAX_UPLOAD_BYTES) {
        // 超过上限：停止写盘但不 destroy（destroy 会让待完成的 write 触发 stream error），
        // 后续 chunk 走上面的「排空」分支，收尾后统一返回 413，临时文件由调用方删除
        overLimit = true;
        continue;
      }

      const head = collectHead(chunk);
      if (!headerVerified && headLen >= PDF_HEADER_PROBE_BYTES) {
        headerVerified = true;
        if (!head.toString('latin1').includes('%PDF-')) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '只支持 PDF 文件', 400);
        }
      }

      if (!out.write(chunk)) await once(out, 'drain');
    }
    if (!overLimit) {
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } else {
      // 超限收尾：正常关流，保证响应能写出后再删临时目录
      await new Promise<void>((resolve) => out.end(() => resolve()));
    }
  } catch (err) {
    out.destroy();
    throw err;
  } finally {
    reader.releaseLock();
  }

  if (overLimit) throw tooLargeError();

  const head = Buffer.concat(headChunks, headLen);
  // 空 body 交由调用方判定（文案「上传内容为空」）；文件小于探测窗口时循环内未及判定头部，这里补判
  if (bytes > 0 && !head.toString('latin1').includes('%PDF-')) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '只支持 PDF 文件', 400);
  }
  return { bytes, head };
}

/** 文件名 → 合法 book_id（importBook 要求 /^[A-Za-z0-9_-]{1,64}$/） */
function slugFromFileName(name: string): string {
  const base = name.replace(/\.pdf$/i, '');
  const slug = base
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 48);
  return slug || `book-${Date.now().toString(36)}`;
}

/** 同名书已存在时自动追加序号，避免浏览器导入直接失败 */
async function pickFreeBookId(baseId: string): Promise<string> {
  if (!(await exists(path.join(PATHS.books, baseId)))) return baseId;
  for (let i = 2; i <= 50; i += 1) {
    const candidate = `${baseId}-${i}`.slice(0, 64);
    if (!(await exists(path.join(PATHS.books, candidate)))) return candidate;
  }
  return `${baseId}-${Date.now().toString(36)}`.slice(0, 64);
}

app.onError((err, c) => {
  if (err instanceof ApiError) {
    return c.json(
      { ok: false, error: { code: err.code, message: err.message, details: err.details ?? null } },
      err.status as never,
    );
  }
  console.error('[shugu-daemon] 未捕获错误:', err);
  return c.json(
    { ok: false, error: { code: ERROR_CODES.INTERNAL_ERROR, message: String((err as Error)?.message ?? err) } },
    500 as never,
  );
});

app.get('/healthz', (c) =>
  ok(c, {
    service: 'shugu-daemon',
    version: '0.1.0',
    pid: process.pid,
    uptime_sec: Math.round(process.uptime()),
    data_root: REPO_ROOT,
    ws_clients: clients.size,
  }),
);

/** 阅读器首页（P1 静态托管）。web/ 缺失时回落到 API 说明页。 */
app.get('/', async (c) => {
  const indexPath = path.join(WEB_ROOT, 'index.html');
  if (await exists(indexPath)) return sendFile(c, indexPath);
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>书蛊 Daemon</title>
<body style="font-family:system-ui;padding:32px;max-width:720px">
<h1>书蛊 Daemon 运行中</h1>
<p>阅读器资源（web/）尚未就绪，当前仅提供 HTTP API 与 WebSocket 广播。</p>
<ul>
<li><a href="/healthz">/healthz</a></li>
<li><a href="/books">/books</a></li>
</ul>
<p>WebSocket: <code>ws://${HOST}:${PORT}/ws</code></p>
</body>`,
  );
});

/** 阅读器静态资源：/web/<相对路径> */
app.get('/web/*', async (c) => serveUnder(c, WEB_ROOT, c.req.path.replace(/^\/web\//, '')));

/** PDF.js 运行时：/vendor/pdfjs/<build|cmaps|standard_fonts|web>/... */
app.get('/vendor/pdfjs/*', async (c) => {
  const rel = c.req.path.replace(/^\/vendor\/pdfjs\//, '');
  if (!/^(build|cmaps|standard_fonts|web)\//.test(rel)) return c.text('Forbidden', 403);
  return serveUnder(c, PDFJS_ROOT, rel);
});

/** 书籍原文件：供浏览器 PDF.js 直接拉取（支持 Range 分片） */
app.get('/books/:id/book.pdf', async (c) => {
  const bookId = c.req.param('id');
  if (!/^[A-Za-z0-9_.-]+$/.test(bookId)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'book_id 非法', 400);
  }
  const pdfPath = path.join(PATHS.books, bookId, 'book.pdf');
  if (!(await exists(pdfPath))) throw new ApiError(ERROR_CODES.BOOK_NOT_FOUND, `书籍不存在：${bookId}`, 404);
  return sendFile(c, pdfPath, true);
});

/** TextMap：overlay 唯一的坐标来源（D5：前端不做任何算术定位） */
app.get('/books/:id/textmap', async (c) => {
  const bookId = c.req.param('id');
  if (!/^[A-Za-z0-9_.-]+$/.test(bookId)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'book_id 非法', 400);
  }
  const tmPath = path.join(PATHS.books, bookId, 'textmap.json');
  if (!(await exists(tmPath))) throw new ApiError(ERROR_CODES.BOOK_NOT_FOUND, `TextMap 不存在：${bookId}`, 404);
  return sendFile(c, tmPath);
});

app.get('/books', async (c) => ok(c, { books: await books.listBooks() }));

app.get('/books/:id', async (c) => ok(c, { book: await books.getBookInfo(c.req.param('id')) }));

app.get('/books/:id/toc', async (c) => ok(c, await books.getToc(c.req.param('id'))));

app.get('/books/:id/pages/:page', async (c) => {
  const page = num(c.req.param('page'));
  if (page === undefined) throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'page 必须是数字', 400);
  return ok(c, { page_data: await books.getPageText(c.req.param('id'), page) });
});

app.get('/books/:id/text', async (c) => {
  const from = num(c.req.query('page_from'));
  const to = num(c.req.query('page_to'));
  if (from === undefined || to === undefined) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '需要 page_from 与 page_to 查询参数', 400);
  }
  return ok(c, { chapter: await books.getChapterText(c.req.param('id'), from, to) });
});

app.get('/books/:id/search', async (c) => {
  const q = c.req.query('q') ?? '';
  const fuzzy = c.req.query('fuzzy') === 'true' || c.req.query('fuzzy') === '1';
  return ok(c, { search: await books.searchText(c.req.param('id'), q, { fuzzy, limit: num(c.req.query('limit')) }) });
});

app.get('/books/:id/search_canonical', async (c) => {
  // search_text 的 canonical 偏移检索（供 P2 验收与调试）
  const q = c.req.query('q') ?? '';
  return ok(c, { search: await books.searchText(c.req.param('id'), q, { fuzzy: false, limit: 100 }) });
});

app.get('/books/:id/annotations', async (c) => {
  const filter = {
    status: c.req.query('status') as AnnotationStatus | undefined,
    mode: c.req.query('mode') as never,
    type: c.req.query('type') as AnnotationType | undefined,
    page: num(c.req.query('page')),
    teaching: c.req.query('teaching') as AnnotationFilter['teaching'],
  };
  return ok(c, { annotations: await annotations.list(c.req.param('id'), filter) });
});

app.get('/books/:id/annotations/stats', async (c) => ok(c, { stats: await annotations.stats(c.req.param('id')) }));

/** P3 密度自检：GET ?page=3 只看单页；不传 page 返回整本 */
app.get('/books/:id/annotations/density', async (c) =>
  ok(c, { density: await annotations.density(c.req.param('id'), num(c.req.query('page'))) }),
);

/** P3 批量审阅（D9）：accept / reject / 回退 pending */
app.post('/books/:id/annotations/review', async (c) => {
  const bookId = c.req.param('id');
  const body = (await c.req.json()) as ReviewInput;
  const result = await annotations.review(bookId, body);
  if (!result.dry_run && result.ids.length) {
    for (const id of result.ids) {
      try {
        const { ann } = await annotations.find(id);
        broadcast('annotation.updated', ann);
      } catch {
        /* 已被并发删除的标注直接跳过广播 */
      }
    }
  }
  return ok(c, result);
});

app.post('/books/:id/annotations', async (c) => {
  const bookId = c.req.param('id');
  const body = (await c.req.json()) as AnnotationInput;
  const result = await annotations.add(bookId, { ...body, book_id: body.book_id ?? bookId });
  if (!result.ok) {
    const code = result.error?.code ?? ERROR_CODES.VALIDATION_ERROR;
    throw new ApiError(code, result.error?.message ?? '标注创建失败', 422, result.error?.details);
  }
  broadcast('annotation.added', result.annotation);
  return ok(c, { annotation: result.annotation, warning: result.warning ?? null });
});

app.post('/books/:id/annotations/batch', async (c) => {
  const bookId = c.req.param('id');
  const body = (await c.req.json()) as {
    annotations?: AnnotationInput[];
    dry_run?: boolean;
    skip_density_gate?: boolean;
  };
  if (!Array.isArray(body.annotations) || !body.annotations.length) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'annotations 必须是非空数组', 400);
  }
  const result = await annotations.addMany(
    bookId,
    body.annotations.map((a) => ({ ...a, book_id: a.book_id ?? bookId })),
    { dryRun: body.dry_run === true, skipDensityGate: body.skip_density_gate === true },
  );
  const succeeded = result.results.filter((r) => r.ok).length;
  const blocked = result.results.filter((r) => !r.ok && r.error?.code === ERROR_CODES.DENSITY_EXCEEDED).length;
  if (!result.dry_run) {
    for (const r of result.results) if (r.ok && r.annotation) broadcast('annotation.added', r.annotation);
  }
  return ok(c, {
    book_id: bookId,
    total: result.results.length,
    succeeded,
    failed: result.results.length - succeeded,
    blocked_by_density: blocked,
    dry_run: result.dry_run,
    density: result.density,
    results: result.results,
  });
});


// ── 教学程度标注：贴纸（spec-teaching-level-mark §5 / §8）────────────
// 贴纸是挂在标注上的独立实体（1:N，0~8 张），因此既有「按标注」入口，
// 也有「按 stickerId 直连」入口——stickerId 全局唯一，前端拖动时不必带标注 id。

/** 全书/单页/单条标注的贴纸清单；?layout=1 顺带返回服务端预排结果 */
app.get('/books/:id/stickers', async (c) => {
  const bookId = c.req.param('id');
  const page = num(c.req.query('page'));
  const annotationId = c.req.query('annotation_id') || undefined;
  const listed = await annotations.listStickers(bookId, { page, annotation_id: annotationId });
  if (c.req.query('layout') !== '1') return ok(c, listed);
  const layout = await annotations.layoutStickers(bookId, page);
  return ok(c, { ...listed, layout });
});

/** 新增贴纸：POST body { text, tone?, collapsed?, source?, if_rev? } */
app.post('/annotations/:id/stickers', async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  const result = await annotations.addSticker(c.req.param('id'), body, {
    ifRev: body.if_rev === undefined || body.if_rev === null ? undefined : Number(body.if_rev),
  });
  broadcast('annotation.updated', result.annotation);
  return ok(c, result);
});

/** 改贴纸文本 / 语气 / 折叠态（不动位置） */
app.patch('/stickers/:stickerId', async (c) => {
  const host = await annotations.findBySticker(c.req.param('stickerId'));
  const body = (await c.req.json()) as Record<string, unknown>;
  const result = await annotations.updateSticker(host.annotation_id, c.req.param('stickerId'), body);
  broadcast('annotation.updated', result.annotation);
  return ok(c, result);
});

/** 拖动定稿：写 pos 并置 layout='pinned' */
app.patch('/stickers/:stickerId/pos', async (c) => {
  const host = await annotations.findBySticker(c.req.param('stickerId'));
  const body = (await c.req.json()) as { x?: unknown; y?: unknown; if_rev?: unknown };
  const result = await annotations.moveSticker(host.annotation_id, c.req.param('stickerId'), body, {
    ifRev: body.if_rev === undefined || body.if_rev === null ? undefined : Number(body.if_rev),
  });
  broadcast('annotation.updated', result.annotation);
  return ok(c, result);
});

/** 恢复自动布局：单张或整条标注（?all=1） */
app.patch('/stickers/:stickerId/layout', async (c) => {
  const host = await annotations.findBySticker(c.req.param('stickerId'));
  const body = (await c.req.json().catch(() => ({}))) as { if_rev?: unknown; all?: unknown };
  const target = body.all === true ? undefined : c.req.param('stickerId');
  const result = await annotations.resetStickerLayout(host.annotation_id, target ?? null, {
    ifRev: body.if_rev === undefined || body.if_rev === null ? undefined : Number(body.if_rev),
  });
  broadcast('annotation.updated', result.annotation);
  return ok(c, result);
});

/** 整条标注的贴纸一键重排（恢复 auto）：PATCH /annotations/:id/stickers/layout */
app.patch('/annotations/:id/stickers/layout', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { if_rev?: unknown };
  const result = await annotations.resetStickerLayout(c.req.param('id'), null, {
    ifRev: body.if_rev === undefined || body.if_rev === null ? undefined : Number(body.if_rev),
  });
  broadcast('annotation.updated', result.annotation);
  return ok(c, result);
});

/** 删单张贴纸（标注本体保留；删标注会级联带走贴纸） */
app.delete('/stickers/:stickerId', async (c) => {
  const host = await annotations.findBySticker(c.req.param('stickerId'));
  const result = await annotations.deleteSticker(host.annotation_id, c.req.param('stickerId'));
  broadcast('annotation.updated', result.annotation);
  return ok(c, result);
});

// ── 设置（spec §7 密度闸门）──────────────────────────────────────
/** GET /settings：返回当前设置 + 闸门生效值与来源（env / workspace / default） */
app.get('/settings', async (c) => ok(c, await getSettings()));

/** PUT /settings：body { density_gate }；env 覆盖时写入成功但不生效 */
app.put('/settings', async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  const result = await updateSettings(body);
  broadcast('settings.updated', result);
  return ok(c, result);
});


// ── P4 听课标记：转写 → 归一化 → 对齐 → 分页打点/旁批 ─────────────
// plan 是纯计算（可审、可复现），apply 才落库，且一律 status=pending 进审阅流。
app.post('/books/:id/lecture/plan', async (c) => {
  const body = (await c.req.json()) as LecturePlanRequest;
  const plan = await lectures.plan(c.req.param('id'), body);
  const full = c.req.query('full') === '1';
  if (full) return ok(c, plan);
  const sample = num(c.req.query('sample')) ?? 24;
  return ok(c, lectures.summarize(plan, sample));
});

app.post('/books/:id/lecture/apply', async (c) => {
  const body = (await c.req.json()) as LectureApplyRequest;
  const result = await lectures.apply(c.req.param('id'), body);
  if (!result.dry_run) {
    broadcast('lecture.applied', {
      book_id: result.book_id,
      plan_id: result.plan_id,
      created: result.created,
      rejected: result.rejected,
    });
  }
  return ok(c, result);
});

app.get('/books/:id/lecture/plans', async (c) => ok(c, await lectures.listPlans(c.req.param('id'))));

/* ---------------- P5 活页纸（D13）：读回 / 建纸 / 改纸 / 删纸 / 资产 ---------------- */

/** 列活页纸：?page=N 只看某页（阅读器翻页时按页取） */
app.get('/books/:id/sheets', async (c) =>
  ok(c, await sheets.list(c.req.param('id'), num(c.req.query('page')))),
);

app.get('/books/:id/sheets/stats', async (c) => ok(c, await sheets.stats(c.req.param('id'))));

app.post('/books/:id/sheets', async (c) => {
  const bookId = c.req.param('id');
  const body = await c.req.json<CreateSheetInput>();
  const result = await sheets.create(bookId, body);
  broadcast('sheet.created', { book_id: bookId, sheet: result.sheet });
  return ok(c, { sheet: result.sheet, warnings: result.warnings });
});

app.get('/sheets/:id', async (c) => ok(c, { sheet: (await sheets.getById(c.req.param('id'))).sheet }));

/** 整纸替换式更新（D13）；只传需变更的字段 */
app.patch('/sheets/:id', async (c) => {
  const sheetId = c.req.param('id');
  const patch = await c.req.json<UpdateSheetInput>();
  const result = await sheets.update(sheetId, patch);
  broadcast('sheet.updated', { book_id: result.sheet.book_id, sheet: result.sheet });
  return ok(c, { sheet: result.sheet, warnings: result.warnings });
});

app.post('/sheets/:id/order', async (c) => {
  const body = await c.req.json<{ order?: number }>();
  const sheet = await sheets.reorder(c.req.param('id'), Number(body.order));
  broadcast('sheet.updated', { book_id: sheet.book_id, sheet });
  return ok(c, { sheet });
});

app.delete('/sheets/:id', async (c) => {
  const result = await sheets.remove(c.req.param('id'));
  broadcast('sheet.deleted', { book_id: result.sheet.book_id, sheet_id: result.sheet.id });
  return ok(c, { sheet_id: result.sheet.id, orphan_assets: result.orphan_assets });
});

/** 资产上传：{ filename, base64 } → { path: 'assets/<file>' } */
app.post('/books/:id/assets', async (c) => {
  const bookId = c.req.param('id');
  const body = await c.req.json<{ filename?: string; base64?: string }>();
  const asset = await sheets.uploadAsset(bookId, String(body.filename ?? ''), String(body.base64 ?? ''));
  return ok(c, asset);
});

/* ---------------- P6 独立笔记本（D14）：存引用不存副本 ---------------- */

/** 列笔记本：书架卡片数据源（块数 / ref 数 / 更新时间） */
app.get('/notebooks', async (c) => ok(c, { notebooks: await notebooks.list() }));

/**
 * 建本：body { title, id?, blocks?, template? }
 * - blocks 与 template 二选一（blocks 优先），都省略则建空本（Agent 常两步走）；
 * - ref 块写入前校验目标存在，缺失返回 422 + missing 明细。
 */
app.post('/notebooks', async (c) => {
  const body = await c.req.json<CreateNotebookInput>();
  const result = await notebooks.create(body);
  broadcast('notebook.created', { notebook: result.notebook });
  return ok(c, { notebook: result.notebook, warnings: result.warnings });
});

/** 读本：默认附带每个 ref 块的实时快照（refs[blockId]）与失效块清单（invalid_refs） */
app.get('/notebooks/:id', async (c) => {
  const resolve = c.req.query('resolve') !== '0';
  return ok(c, { notebook: await notebooks.get(c.req.param('id'), { resolve }) });
});

/** 整文档替换式更新：只传需变更字段；传 blocks 即整体覆盖块数组 */
app.patch('/notebooks/:id', async (c) => {
  const id = c.req.param('id');
  const patch = await c.req.json<UpdateNotebookInput>();
  const result = await notebooks.update(id, patch);
  broadcast('notebook.updated', { notebook: result.notebook });
  return ok(c, { notebook: result.notebook, warnings: result.warnings });
});

/**
 * 导出 md：ref 就地展开为「带出处内容」（验收项④）。
 * 落盘 notebooks/<id>/exports/<id>-<时间戳>.md，同时把正文回给调用方（web 可直接下载）。
 */
app.get('/notebooks/:id/export', async (c) => {
  const id = c.req.param('id');
  const { notebook, markdown, refs } = await notebooks.exportMarkdown(id);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
  const dir = path.join(PATHS.notebooks, notebook.id, 'exports');
  const file = path.join(dir, `${notebook.id}-${stamp}.md`);
  await mkdir(dir, { recursive: true });
  await writeTextAtomic(file, markdown);
  const invalid = Object.entries(refs).filter(([, s]) => s.status === 'invalid').length;
  return ok(c, {
    path: file,
    markdown,
    block_count: notebook.blocks.length,
    ref_count: Object.keys(refs).length,
    invalid_ref_count: invalid,
  });
});

/* ---------------- P7 书架管理体系（D15）：索引态 + 归档 + 回收站 + 全局检索 ---------------- */

/**
 * 书架页（前端）：/shelf → web/library.html
 * 与 /web/library.html 等价，短链便于人工访问与分享。
 */
app.get('/shelf', async (c) => sendFile(c, path.join(WEB_ROOT, 'library.html')));

/**
 * 书架列表：books/ 与 notebooks/ 的目录清单 + workspace.json 元数据合并。
 * query: group / tag / kind / archived=1（含归档）/ q / resolve_refs=1 / limit / offset
 * scope=root：只列「未分组」条目（书架根层视图用，P12.1）。
 *   不传 scope 时是全量（跨文件夹），供类型筛选 / 检索 / MCP 工具使用。
 */
app.get('/library', async (c) => {
  const q = c.req.query();
  const input: ListLibraryInput = {
    group: q.group ?? null,
    root_only: q.scope === 'root',
    tag: q.tag ?? null,
    kind: q.kind === 'book' || q.kind === 'notebook' ? q.kind : null,
    archived: q.archived === '1' || q.archived === 'true',
    q: q.q ?? null,
    include_stats: q.stats !== '0',
    resolve_refs: q.resolve_refs === '1' || q.resolve_refs === 'true',
    limit: q.limit ? Number(q.limit) : undefined,
    offset: q.offset ? Number(q.offset) : undefined,
  };
  return ok(c, await library.list(input));
});

/** 分组与标签清单（书架侧栏） */
app.get('/library/groups', async (c) => {
  const data = await library.list({ include_stats: false });
  return ok(c, { groups: data.groups, tags: data.tags, counts: data.counts });
});

/**
 * 分组增删改（P7 补齐的 group_* 后端）：只改索引层归属，条目文件一律不动。
 * POST   /library/groups          { name }                       新建（同名幂等，返回 existed）
 * PATCH  /library/groups/:ref     { name }                       重命名（ref 可传组 id 或旧组名）
 * DELETE /library/groups/:ref     ?mode=unassign|move&target=xxx  删除（组内条目退回未分组或迁到 target）
 */
app.post('/library/groups', async (c) => {
  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  const result = await library.createGroup(body.name ?? '');
  broadcast('library.groups.changed', { action: 'create', group: result.group });
  return ok(c, result);
});

app.patch('/library/groups/:groupRef', async (c) => {
  const groupRef = c.req.param('groupRef');
  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  const result = await library.renameGroup(groupRef, body.name ?? '');
  broadcast('library.groups.changed', { action: 'rename', group: result.group });
  return ok(c, result);
});

app.delete('/library/groups/:groupRef', async (c) => {
  const groupRef = c.req.param('groupRef');
  const modeRaw = c.req.query('mode');
  const mode: 'unassign' | 'move' | undefined = modeRaw === 'move' ? 'move' : modeRaw === 'unassign' ? 'unassign' : undefined;
  const result = await library.deleteGroup(groupRef, { mode, target: c.req.query('target') });
  broadcast('library.groups.changed', { action: 'delete', group: result.deleted });
  return ok(c, result);
});

/**
 * 元数据维护：改显示名 / 分组 / 标签 / 置顶 / 排序 / 归档。
 * body: { title?, group?, tags?, pinned?, order?, archived? }
 */
app.patch('/library/items/:itemId', async (c) => {
  const itemId = c.req.param('itemId');
  const patch = await c.req.json<Record<string, unknown>>();
  const result = await library.updateMeta(itemId, patch as never);
  broadcast('library.updated', { item_id: itemId, item: result.item });
  return ok(c, result);
});

/** 归档 / 取消归档：body { archived?: boolean }，默认归档 */
app.post('/library/items/:itemId/archive', async (c) => {
  const itemId = c.req.param('itemId');
  const body = await c.req.json<{ archived?: boolean }>().catch(() => ({}) as { archived?: boolean });
  const result = await library.archive(itemId, body.archived !== false);
  broadcast('library.archived', { item_id: itemId, archived: result.archived });
  return ok(c, result);
});

/**
 * 删除：默认软删除进 trash/（可还原）；
 * query purge=1 且 confirm=DELETE 时物理删除（不可恢复）。
 */
app.delete('/library/items/:itemId', async (c) => {
  const itemId = c.req.param('itemId');
  const input: RemoveInput = {
    purge: c.req.query('purge') === '1' || c.req.query('purge') === 'true',
    confirm: c.req.query('confirm') ?? '',
  };
  const result = await library.remove(itemId, input);
  broadcast('library.removed', { item_id: itemId, purged: result.purged });
  return ok(c, result);
});

/** 统计：全局概览，或 item_id=（book:xxx / notebook:xxx）的单条深度统计 */
app.get('/library/stats', async (c) => {
  const itemId = c.req.query('item_id') ?? undefined;
  return ok(c, await library.stats(itemId));
});

/**
 * 全局检索：跨书内正文 / 笔记块 / 旁批。
 * query: q（必填）/ scope=all|book|notebook|annotation / per_item / limit / include_archived=1
 */
app.get('/library/search', async (c) => {
  const q = c.req.query();
  const scopeRaw = q.scope ?? 'all';
  const scope: SearchLibraryInput['scope'] =
    scopeRaw === 'book' || scopeRaw === 'notebook' || scopeRaw === 'annotation' ? scopeRaw : 'all';
  const input: SearchLibraryInput = {
    query: q.q ?? q.query ?? '',
    scope,
    kind: q.kind === 'book' || q.kind === 'notebook' ? q.kind : null,
    per_item: q.per_item ? Number(q.per_item) : undefined,
    limit: q.limit ? Number(q.limit) : undefined,
    include_archived: q.include_archived === '1' || q.include_archived === 'true',
  };
  return ok(c, await library.search(input));
});

/** 回收站台账 */
app.get('/library/trash', async (c) => {
  const entries = await library.listTrash();
  return ok(c, { total: entries.length, entries });
});

/** 从回收站还原 */
app.post('/library/trash/:itemId/restore', async (c) => {
  const itemId = c.req.param('itemId');
  const result = await library.restore(itemId);
  broadcast('library.restored', { item_id: itemId });
  return ok(c, result);
});

/** 彻底清空单条回收站条目（不可恢复） */
app.delete('/library/trash/:itemId', async (c) => {
  const itemId = c.req.param('itemId');
  const result = await library.purge(itemId);
  broadcast('library.purged', { item_id: itemId });
  return ok(c, result);
});

/** 存量同步：把磁盘上已有、索引里缺失的条目补登记 */
app.post('/library/sync', async (c) => ok(c, await library.sync()));

/**
 * P12 封面上传 / 替换：body { data_url | base64, content_type? }
 * 前端 canvas 压到宽 ≤640 后以 data URL 提交；写 covers/<kind>-<id>.<ext>，返回带版本戳的 url。
 */
app.post('/library/items/:itemId/cover', async (c) => {
  const itemId = c.req.param('itemId');
  type CoverBody = {
    data?: string;
    data_url?: string;
    base64?: string;
    mime?: string;
    content_type?: string;
  };
  const body = await c.req
    .json<CoverBody>()
    .catch(() => ({}) as CoverBody);
  const result = await library.setCover(itemId, body);
  broadcast('library.cover.changed', { item_id: itemId, cover: result.cover });
  return ok(c, result);
});

/** 删除封面：回到渐变占位，不影响书/笔记本本体 */
app.delete('/library/items/:itemId/cover', async (c) => {
  const itemId = c.req.param('itemId');
  const result = await library.clearCover(itemId);
  broadcast('library.cover.changed', { item_id: itemId, cover: null });
  return ok(c, result);
});

/**
 * P12 拖拽排序 / 归组：body { item_ids: string[], parent?: string | null }
 * item_ids 顺序即新顺序；parent=null 表示移到「未分组」根层。
 */
app.post('/library/reorder', async (c) => {
  const body = await c.req
    .json<{ item_ids?: unknown; parent?: string | null }>()
    .catch(() => ({}) as { item_ids?: unknown; parent?: string | null });
  const ids = Array.isArray(body.item_ids) ? (body.item_ids as string[]) : [];
  const parent = body.parent === undefined ? null : body.parent;
  const result = await library.reorder(ids, parent);
  broadcast('library.reordered', { moved: result.moved, parent });
  return ok(c, result);
});

/**
 * P12.2 文件夹顺序：root 层文件夹卡片拖拽排序（group_ids 顺序即新顺序）。
 * 独立于 /library/reorder（后者只做条目同层排序），两者语义不可混用。
 */
app.post('/library/groups/reorder', async (c) => {
  const body = await c.req
    .json<{ group_ids?: unknown }>()
    .catch(() => ({}) as { group_ids?: unknown });
  const ids = Array.isArray(body.group_ids) ? (body.group_ids as string[]) : [];
  const result = await library.reorderGroups(ids);
  broadcast('library.groups_reordered', { count: result.count });
  return ok(c, result);
});

/** P12 封面静态读取：/covers/<kind>-<id>.<ext>，safeJoin 防穿越，Cache-Control no-cache */
app.get('/covers/:file', async (c) => {
  const target = safeJoin(PATHS.covers, c.req.param('file'));
  if (!target) return c.text('Forbidden', 403);
  return sendFile(c, target);
});

/* ---------------- P5 RAG：补充卡（外部资料检索 + 来源强制） ---------------- */

/**
 * 外部资料检索：一次返回两类素材
 *  - anchors：本书内命中句（page + excerpt），可直接作 supplement 的 quote；
 *  - hits   ：外部资料命中（书架其它书 / SHUGU_RAG_ENDPOINT 端点），全部带 source（书名 + 页码）。
 * body: { query, top_k?, include_http?, exclude_book_id? }
 */
app.post('/books/:id/supplements/search', async (c) => {
  const bookId = c.req.param('id');
  const body = await c.req.json<RagSearchInput>();
  try {
    return ok(c, await rag.search(bookId, body));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, message, 400);
  }
});

/**
 * supplement 卡落库：服务端二次强制来源（title 必填），并固定 type/mode=supplement。
 * 与 POST /books/:id/annotations 等价，但把「来源强制 + 模式固定」收紧到一处，降低 Agent 误用。
 */
app.post('/books/:id/supplements', async (c) => {
  const bookId = c.req.param('id');
  const body = await c.req.json<AnnotationInput>();
  const title = String(body.source?.title ?? '').trim();
  if (!title) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      'supplement 必须提供 source.title（D5/AGENT.md 强制来源）',
      400,
    );
  }
  const result = await annotations.add(bookId, {
    ...body,
    book_id: bookId,
    type: 'supplement',
    mode: 'supplement',
    source: { title, page: body.source?.page ?? undefined },
  });
  if (!result.ok) {
    const code = result.error?.code ?? ERROR_CODES.VALIDATION_ERROR;
    throw new ApiError(code, result.error?.message ?? 'supplement 创建失败', 422, result.error?.details);
  }
  broadcast('annotation.added', result.annotation);
  return ok(c, { annotation: result.annotation });
});

/** 资产静态读取：/books/<id>/assets/<file>，供阅读器 img/audio 直接引用（开 Range 以支持音视频拖动） */
app.get('/books/:id/assets/*', async (c) => {
  const bookId = c.req.param('id');
  const rel = c.req.path.replace(`/books/${bookId}/assets/`, '');
  const root = path.join(PATHS.books, bookId, 'assets');
  const target = safeJoin(root, rel);
  if (!target) return c.text('Forbidden', 403);
  return sendFile(c, target, true);
});

/**
 * POST /annotations/restyle —— 一键改色（规格 §3.3，仅 Agent 接口，前端不暴露入口）。
 * body: { book_id, filter: {...}, set: { color?/shape?/size?/graded? }, dry_run? }
 * 必须显式给 book_id + 至少一个 filter，避免误改全库；dry_run=true 只统计不写盘。
 * 注意：本路由必须注册在 /annotations/:id 之前，否则会被当成 id="restyle"。
 */
app.post('/annotations/restyle', async (c) => {
  const body = (await c.req.json()) as RestyleInput;
  const bookId = String(body?.book_id ?? '').trim();
  const result = await annotations.restyle(bookId, body);
  if (!result.dry_run && result.changed > 0) broadcast('annotations.restyled', result);
  return ok(c, result);
});

app.patch('/annotations/:id', async (c) => {
  const patch = (await c.req.json()) as never;
  const ann = await annotations.update(c.req.param('id'), patch);
  broadcast('annotation.updated', ann);
  return ok(c, { annotation: ann });
});

app.delete('/annotations/:id', async (c) => {
  const id = c.req.param('id');
  const res = await annotations.remove(id);
  broadcast('annotation.deleted', { id, ...res });
  return ok(c, res);
});

app.get('/books/:id/pages/:page/image', async (c) => {
  const page = num(c.req.param('page'));
  await renderPageImage(c.req.param('id'), page ?? 1, num(c.req.query('dpi')) ?? 144);
  return ok(c, {});
});

/** markdown 导出：标注（P0 基线）+ 活页纸（P5），按页合并 */
app.get('/books/:id/export', async (c) => {
  const bookId = c.req.param('id');
  const info = await books.getBookInfo(bookId);
  const list = await annotations.list(bookId, {});
  const items = list.annotations as unknown as Array<{
    id: string;
    status: string;
    type: string;
    level?: number;
    mode: string;
    note: string | null;
    source: { title: string; page?: string | number } | null;
    anchor: { page: number; quote: string; pages?: number[]; spans?: { page: number; quote?: string }[] };
    /** P6：教学程度四态（仅 box 有意义） */
    teaching?: string;
    loose?: boolean;
    stickers?: { id: string; text: string; tone: string }[];
  }>;
  const exportDir = path.join(PATHS.books, bookId, 'exports');
  await mkdir(exportDir, { recursive: true });
  // 活页纸按页归组（P5）：与标注同页输出，纸上内容紧随该页批注
  const sheetsAll = (await sheets.list(bookId)).sheets;
  const byPageSheets = new Map<number, typeof sheetsAll>();
  for (const s of sheetsAll) {
    const arr = byPageSheets.get(s.page) ?? [];
    arr.push(s);
    byPageSheets.set(s.page, arr);
  }
  if (!items.length && !sheetsAll.length) {
    const outPath = path.join(exportDir, `notes-${Date.now()}.md`);
    await writeTextAtomic(outPath, `# ${info.title} · 学习标注\n\n（暂无标注与活页纸）\n`);
    return ok(c, { book_id: bookId, format: 'md', path: outPath, count: 0, sheets: 0 });
  }
  // B 方案：跨页标注在涉及的每一页都进入导出清单
  const byPage = new Map<number, typeof items>();
  for (const a of items) {
    const pages = a.anchor.pages?.length ? a.anchor.pages : [a.anchor.page];
    for (const page of Array.from(new Set(pages))) {
      const arr = byPage.get(page) ?? [];
      arr.push(a);
      byPage.set(page, arr);
    }
  }
  const lines: string[] = [`# ${info.title} · 学习标注`, '', `> 导出时间：${new Date().toISOString()}`, ''];
  const allPages = new Set<number>([...byPage.keys(), ...byPageSheets.keys()]);
  for (const page of Array.from(allPages).sort((a, b) => a - b)) {
    lines.push(`## P${page}`, '');
    for (const a of byPage.get(page) ?? []) {
      const tag = a.type === 'dot' ? `dot L${a.level ?? 2}` : a.type;
      const note = a.note ? ` — ${a.note}` : '';
      const src = a.source ? `（来源：${a.source.title}${a.source.page ? ` P${a.source.page}` : ''}）` : '';
      const spanTag = a.anchor.pages && a.anchor.pages.length > 1 ? `（跨 ${a.anchor.pages.map((p) => `P${p}`).join('–')}）` : '';
      // B 方案：跨页标注在每页只展示该页对应的片段，避免整段重复
      const seg = a.anchor.spans?.find((s) => s.page === page);
      const quoteText = (seg?.quote ?? a.anchor.quote).replace(/\s+/g, ' ').trim();
      lines.push(`- **${quoteText}**${spanTag} [${tag}/${a.mode}/${a.status}]${note}${src}`);
    }
    // P6：教学程度按四态分组，贴纸作为引用块跟在所属框下（spec §11）
    const teachLines = renderTeachingSection(byPage.get(page) ?? [], page);
    if (teachLines.length) lines.push('', ...teachLines);
    const pageSheets = byPageSheets.get(page) ?? [];
    if (pageSheets.length) lines.push('', ...renderPageSheets(pageSheets));
    lines.push('');
  }
  const outPath = path.join(exportDir, `notes-${Date.now()}.md`);
  await writeTextAtomic(outPath, rebaseAssetsForExport(lines).join('\n'));
  return ok(c, { book_id: bookId, format: 'md', path: outPath, count: items.length, sheets: sheetsAll.length });
});

/**
 * PDF 标注导出（P5）：把标注矢量画进课本 PDF。
 * 与 markdown 导出互补——md 保存旁批文字，pdf 保存「看得见」的着重号/划线/高亮。
 * 默认跳过 rejected（已否决）标注；include_rejected=1 可包含。
 */
app.get('/books/:id/export.pdf', async (c) => {
  const bookId = c.req.param('id');
  const info = await books.getBookInfo(bookId);
  const includeRejected = c.req.query('include_rejected') === '1';
  const list = await annotations.list(bookId, {});
  const items = list.annotations as unknown as DrawAnnotation[];
  const target = includeRejected ? items : items.filter((a) => a.status !== 'rejected');
  const pdfPath = path.join(PATHS.books, bookId, 'book.pdf');
  if (!(await exists(pdfPath))) {
    throw new ApiError(ERROR_CODES.BOOK_NOT_FOUND, `原书 PDF 不存在：${pdfPath}`, 404);
  }
  const outDir = path.join(PATHS.books, bookId, 'exports');
  await mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, `annotated-${Date.now()}.pdf`);
  let result;
  try {
    result = await exportAnnotatedPdf(pdfPath, outPath, target);
  } catch (err) {
    throw new ApiError(
      ERROR_CODES.INTERNAL_ERROR,
      `PDF 导出失败：${(err as Error).message}`,
      500,
    );
  }
  broadcast('book.exported', {
    book_id: bookId,
    format: 'pdf',
    path: result.path,
    drawn: result.drawn,
    stickers: result.stickers,
    legend: result.legend,
  });
  return ok(c, { book_id: bookId, title: info.title, format: 'pdf', ...result });
});

/**
 * 申请导入任务号（P14）。
 *
 * 为什么上传前要先领号：上传 + OCR 是一条分钟级长链路，只有先拿到 job_id，
 * 前端才能在「上传中」阶段就开始按 job_id 过滤 WS 的 import.progress。
 * 若前端跳过本步直接上传，/admin/upload 会自动补建 job，但此时前端拿不到 job_id，
 * 只能靠 GET /admin/import/jobs?active=1 轮询发现，属兜底路径。
 *
 * 顺带把 book_id 的分配也收在这里：前端不必自己拼 slug，避免与 daemon 的
 * 「同 slug 自动加序号」逻辑不一致导致书目录错配。
 */
app.post('/admin/import/jobs', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const filename = String(body.filename ?? 'book.pdf').slice(0, 200);
  const wantedTitle = String(body.title ?? '').trim().slice(0, 120);
  const explicitId = String(body.book_id ?? '').trim();
  const ocrOptions = readOcrRequestOptions((key) => body[key]);
  const bookId = explicitId || (await pickFreeBookId(slugFromFileName(filename)));
  const job = importJobs.create({
    book_id: bookId,
    filename,
    title: wantedTitle || null,
    ocr: ocrOptions.ocr === true,
    ocr_engine: ocrOptions.ocrEngine ?? null,
  });
  return ok(c, { job_id: job.job_id, book_id: bookId, job });
});

/** 导入任务列表：active=1 只回未结束任务（页面刷新后补齐正在跑的进度） */
app.get('/admin/import/jobs', (c) => {
  const activeOnly = parseBoolFlag(c.req.query('active')) === true;
  const limit = parsePositiveInt(c.req.query('limit'));
  return ok(c, { jobs: importJobs.list({ activeOnly, limit }) });
});

/** 单任务查询：WS 断线 / 移动端休眠时前端的兜底轮询入口 */
app.get('/admin/import/jobs/:job_id', (c) => {
  const jobId = c.req.param('job_id');
  const job = importJobs.get(jobId);
  if (!job) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '导入任务不存在或已被回收', 404);
  }
  return ok(c, { job });
});

/**
 * 导入入口（CLI 的 HTTP 等价物，便于自动化验证）。
 *
 * P14 起支持两件事：
 * - OCR 参数透传（ocr / ocr_engine / ocr_pages / ocr_dpi / ocr_lang / ocr_concurrency / ocr_force），
 *   与 CLI `--ocr` 系列开关同口径；
 * - job 追踪：body.job_id 可复用前端预领的任务号，不传则内部补建，
 *   老的纯脚本调用（只给 path + book_id）行为与之前完全一致。
 */
app.post('/admin/import', async (c) => {
  const body = (await c.req.json()) as {
    path?: string;
    book_id?: string;
    force?: boolean;
    title?: string;
    job_id?: string;
    ocr?: boolean;
    ocr_engine?: string;
    ocr_pages?: string | number[];
    ocr_dpi?: number;
    ocr_lang?: string;
    ocr_concurrency?: number;
    ocr_force?: boolean;
    /** P15：明知文字层稀疏仍按文字层导入（用户已在强提示里确认接受） */
    accept_sparse_textlayer?: boolean;
  };
  if (!body.path || !body.book_id) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '需要 path 与 book_id', 400);
  }
  const ocrOptions = readOcrRequestOptions((key) => (body as Record<string, unknown>)[key]);
  const preJob = body.job_id ? importJobs.get(body.job_id) : null;
  const job =
    preJob && preJob.book_id === body.book_id
      ? preJob
      : importJobs.create({
          book_id: body.book_id,
          filename: path.basename(body.path),
          title: body.title ?? null,
          ocr: ocrOptions.ocr === true,
          ocr_engine: ocrOptions.ocrEngine ?? null,
        });
  const report = await runImportJob(job.job_id, {
    pdfPath: body.path,
    bookId: body.book_id,
    force: body.force,
    title: body.title,
    acceptSparseTextlayer: parseBoolFlag(body.accept_sparse_textlayer),
    ...ocrOptions,
  });
  books.invalidate(body.book_id);
  broadcast('book.imported', { book_id: body.book_id, title: report.title, pages: report.pages });
  return ok(c, { import: report, job_id: job.job_id });
});

/**
 * 浏览器上传导入：请求体为 PDF 原始二进制（前端 fetch body 直接给 File），
 * filename / title / book_id / force / job_id / ocr 系列参数通过 query 传入。
 * 落临时文件后走与 CLI 完全相同的 importBook 链路（copyFile + TextMap 生成），完成后清理临时文件。
 *
 * P14 起进度可见：前端先 POST /admin/import/jobs 领 job_id 并带上 book_id 一起传过来，
 * 上传开始即进入 job 的 uploading 阶段，OCR 过程由 runImportJob 逐页推送到 WS。
 */
app.post('/admin/upload', async (c) => {
  const filename = (c.req.query('filename') ?? 'book.pdf').slice(0, 200);
  const rawTitle = (c.req.query('title') ?? '').trim().slice(0, 120);
  const force = ['1', 'true', 'yes'].includes((c.req.query('force') ?? '').toLowerCase());
  const explicitId = (c.req.query('book_id') ?? '').trim();
  const ocrOptions = readOcrRequestOptions((key) => c.req.query(key));
  // P15：文字层稀疏时用户选择「接受当前文字层」，带此参数重跑即跳过拦截
  const acceptSparseTextlayer = parseBoolFlag(c.req.query('accept_sparse_textlayer'));

  // 声明长度预检：浏览器 fetch / XHR 会带 Content-Length，超大文件在读取 body 前直接拒绝
  const declared = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    throw tooLargeError();
  }

  const bookId = explicitId ? explicitId : await pickFreeBookId(slugFromFileName(filename));

  // 复用前端预领的任务号；带了 job_id 但 book_id 对不上时按新任务处理，防止进度串到别的书
  const preJobId = (c.req.query('job_id') ?? '').trim();
  const preJob = preJobId ? importJobs.get(preJobId) : null;
  const job =
    preJob && preJob.book_id === bookId
      ? preJob
      : importJobs.create({
          book_id: bookId,
          filename,
          title: rawTitle || null,
          ocr: ocrOptions.ocr === true,
          ocr_engine: ocrOptions.ocrEngine ?? null,
        });
  importJobs.update(job.job_id, {
    phase: 'uploading',
    percent: 1,
    ocr: ocrOptions.ocr === true,
    ocr_engine: ocrOptions.ocrEngine ?? null,
    message: '正在接收上传',
  });

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'shugu-upload-'));
  const tmpPdf = path.join(tmpDir, 'upload.pdf');
  try {
    // 流式落盘（含空文件、超限、非 PDF 三重校验）
    const { bytes } = await writeUploadBody(c.req.raw, tmpPdf);
    if (!bytes) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '上传内容为空', 400);
    }
    importJobs.update(job.job_id, {
      upload_bytes: bytes,
      upload_total: bytes,
      message: '上传完成，开始解析',
    });

    const report = await runImportJob(job.job_id, {
      pdfPath: tmpPdf,
      bookId,
      force,
      title: rawTitle || undefined,
      acceptSparseTextlayer,
      ...ocrOptions,
    });
    books.invalidate(bookId);
    broadcast('book.imported', { book_id: bookId, title: report.title, pages: report.pages });
    return ok(c, { import: { ...report, book_id: bookId }, job_id: job.job_id });
  } catch (err) {
    // 上传阶段就失败（空文件 / 超限 / 非 PDF）时 runImportJob 还没介入，这里补终态；
    // runImportJob 已经写过失败时 fail() 是幂等的，不会重复推送。
    importJobs.fail(job.job_id, (err as Error).message);
    throw err;
  } finally {
    // Windows 下 destroy 后的 fd 释放是异步的，rm 失败时重试一次再放弃
    await rm(tmpDir, { recursive: true, force: true }).catch(async () => {
      await new Promise((r) => setTimeout(r, 100));
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });
  }
});

app.notFound((c) => c.json({ ok: false, error: { code: 'NOT_FOUND', message: `未知接口：${c.req.path}` } }, 404));

async function main(): Promise<void> {
  await ensureWorkspace();
  if (!(await exists(path.join(PATHS.books)))) {
    throw new Error('books/ 目录初始化失败');
  }

  const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
    console.log(`[shugu-daemon] listening on http://${HOST}:${PORT}`);
    console.log(`[shugu-daemon] data root: ${REPO_ROOT}`);
    console.log(`[shugu-daemon] ws: ws://${HOST}:${PORT}/ws`);
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws: WebSocket) => {
    clients.add(ws);
    ws.send(JSON.stringify({ event: 'hello', data: { service: 'shugu-daemon', ws_clients: clients.size } }));
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
  });

  server.on('upgrade', (req, socket, head) => {
    if (req.url && req.url.startsWith('/ws')) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } else {
      socket.destroy();
    }
  });

  const shutdown = (signal: string) => {
    console.log(`[shugu-daemon] ${signal} received, shutting down`);
    for (const ws of clients) ws.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[shugu-daemon] 启动失败:', err);
  process.exit(1);
});
