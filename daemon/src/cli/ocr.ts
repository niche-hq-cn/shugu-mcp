#!/usr/bin/env node
/**
 * OCR 管线 CLI（DESIGN.md §11 方案 C / 规格 §5）
 *
 *   npm run ocr -- <pdf路径> --book-id <id> [选项]
 *
 * 设计取舍：
 * - 默认把 textmap.json 写到系统临时目录的沙箱（<tmp>/shugu-ocr/<book_id>/），
 *   不碰 books/<id>/，避免调试把半成品塞进真实书库；要落库请走 npm run import -- --ocr，
 *   或显式给 --out 指向目标路径。
 * - 只做「渲染 → 识别 → 转 textmap」三件事，不写 meta.json（那是 importer 的职责）。
 */
import { copyFile, mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  detectOcrEngines,
  runOcrPipeline,
  writeOcrOutputs,
  type OcrEngineKind,
  type OcrProgress,
} from '../ocr/index.js';
import { writeJsonAtomic } from '../store.js';
import { ApiError } from '../types.js';

interface Args {
  pdf?: string;
  bookId?: string;
  pages?: string;
  dpi?: number;
  lang?: string;
  engine?: OcrEngineKind;
  xmlDir?: string;
  workDir?: string;
  out?: string;
  concurrency?: number;
  force?: boolean;
  json: boolean;
  checkEngine: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { json: false, checkEngine: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const takeValue = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${a} 缺少取值`);
      return v;
    };
    if (a === '--book-id' || a === '--book_id' || a === '-b') {
      args.bookId = takeValue();
    } else if (a.startsWith('--book-id=')) {
      args.bookId = a.slice('--book-id='.length);
    } else if (a === '--pages' || a === '-p') {
      args.pages = takeValue();
    } else if (a.startsWith('--pages=')) {
      args.pages = a.slice('--pages='.length);
    } else if (a === '--dpi') {
      args.dpi = Number(takeValue());
    } else if (a.startsWith('--dpi=')) {
      args.dpi = Number(a.slice('--dpi='.length));
    } else if (a === '--lang') {
      args.lang = takeValue();
    } else if (a.startsWith('--lang=')) {
      args.lang = a.slice('--lang='.length);
    } else if (a === '--engine' || a === '-e') {
      args.engine = takeValue() as OcrEngineKind;
    } else if (a.startsWith('--engine=')) {
      args.engine = a.slice('--engine='.length) as OcrEngineKind;
    } else if (a === '--abbyy-xml-dir' || a === '--ocr-xml-dir' || a === '--xml-dir') {
      args.xmlDir = takeValue();
    } else if (a.startsWith('--abbyy-xml-dir=')) {
      args.xmlDir = a.slice('--abbyy-xml-dir='.length);
    } else if (a.startsWith('--ocr-xml-dir=')) {
      args.xmlDir = a.slice('--ocr-xml-dir='.length);
    } else if (a === '--work-dir') {
      args.workDir = takeValue();
    } else if (a.startsWith('--work-dir=')) {
      args.workDir = a.slice('--work-dir='.length);
    } else if (a === '--out' || a === '-o') {
      args.out = takeValue();
    } else if (a.startsWith('--out=')) {
      args.out = a.slice('--out='.length);
    } else if (a === '--concurrency' || a === '-j') {
      args.concurrency = Number(takeValue());
    } else if (a.startsWith('--concurrency=')) {
      args.concurrency = Number(a.slice('--concurrency='.length));
    } else if (a === '--force') {
      args.force = true;
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--check-engine') {
      args.checkEngine = true;
    } else if (a === '--help' || a === '-h') {
      printUsage();
      process.exit(0);
    } else {
      rest.push(a);
    }
  }
  args.pdf = rest[0];
  if (args.engine && args.engine !== 'winocr' && args.engine !== 'abbyy-xml') {
    throw new Error(`未知引擎：${args.engine}（可选 winocr / abbyy-xml）`);
  }
  if (args.dpi !== undefined && (!Number.isFinite(args.dpi) || args.dpi < 72 || args.dpi > 600)) {
    throw new Error(`dpi 非法：${args.dpi}（建议 200~400）`);
  }
  if (args.concurrency !== undefined && (!Number.isFinite(args.concurrency) || args.concurrency < 1 || args.concurrency > 16)) {
    throw new Error(`并发度非法：${args.concurrency}（1~16）`);
  }
  return args;
}

function printUsage(): void {
  console.log(`用法：npm run ocr -- <pdf路径> [选项]

选项：
  -b, --book-id <id>          书 ID（默认由文件名生成；写入 textmap.book_id）
  -p, --pages <spec>          页范围：all / 30 / 1-20,35（默认 all）
      --dpi <n>               渲染 dpi（默认 300；中文识别低于 200 明显掉字）
      --lang <tag>            WinOCR 识别语言（默认 zh-Hans-CN）
  -e, --engine <kind>         winocr（默认）/ abbyy-xml
      --abbyy-xml-dir <dir>   abbyy-xml 模式的 XML 目录（.xml / hOCR .html 均可）
      --work-dir <dir>        中间产物目录（默认 <tmp>/shugu-ocr/<book_id>）
  -j, --concurrency <n>       页级并发度（默认 min(6, max(2, cpus/2))；1 = 串行）
      --force                 忽略 work-dir 内既有单页识别结果，强制重跑（默认断点续跑）
  -o, --out <path>            textmap.json 输出路径（默认 <work-dir>/textmap.json）
      --json                  仅输出 JSON 结果
      --check-engine          只探测引擎可用性后退出
  -h, --help                  显示帮助`);
}

function slugFromPdf(pdfPath: string): string {
  const base = path.basename(pdfPath, path.extname(pdfPath));
  const slug = base
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `ocr-${slug || 'book'}-${Date.now().toString(36)}`;
}

function printProgress(ev: OcrProgress): void {
  const page = ev.page !== undefined ? ` p${ev.page}` : '';
  const chars = ev.chars !== undefined ? ` chars=${ev.chars}` : '';
  const msg = ev.message ? ` ${ev.message}` : '';
  console.error(`[ocr] ${ev.phase}${page} ${ev.index}/${ev.total}${chars}${msg}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.checkEngine) {
    const engines = await detectOcrEngines();
    console.log(JSON.stringify(engines, null, 2));
    return;
  }

  if (!args.pdf) {
    printUsage();
    process.exit(2);
  }

  const pdfPath = path.resolve(args.pdf);
  const pdfStat = await stat(pdfPath).catch(() => null);
  if (!pdfStat || !pdfStat.isFile()) throw new Error(`PDF 不存在：${pdfPath}`);

  const bookId = args.bookId ?? slugFromPdf(pdfPath);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(bookId)) throw new Error(`非法 book_id：${bookId}`);
  if (args.engine === 'abbyy-xml' && !args.xmlDir) throw new Error('engine=abbyy-xml 时必须给 --abbyy-xml-dir');

  const workDir = args.workDir ? path.resolve(args.workDir) : path.join(os.tmpdir(), 'shugu-ocr', bookId);
  await mkdir(workDir, { recursive: true });

  const result = await runOcrPipeline({
    pdfPath,
    bookId,
    engine: args.engine ?? 'winocr',
    xmlDir: args.xmlDir ? path.resolve(args.xmlDir) : undefined,
    pages: args.pages,
    dpi: args.dpi,
    lang: args.lang,
    workDir,
    concurrency: args.concurrency,
    force: args.force,
    onWarn: (msg) => console.error(`[ocr:warn] ${msg}`),
    onProgress: printProgress,
  });

  const outPath = args.out ? path.resolve(args.out) : path.join(workDir, 'textmap.json');
  const written = await writeOcrOutputs(result, path.dirname(outPath), writeJsonAtomic);
  let textmapPath = written.textmapPath;
  if (path.basename(outPath) !== 'textmap.json') {
    await copyFile(written.textmapPath, outPath);
    textmapPath = outPath;
  }
  const stats = result.stats;

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          book_id: bookId,
          engine: result.engine,
          engine_kind: result.engine_kind,
          pdf: pdfPath,
          work_dir: workDir,
          textmap: textmapPath,
          stats_path: written.statsPath,
          requested_pages: result.requested_pages,
          recognized_pages: result.recognized_pages,
          missing_pages: result.missing_pages,
          page_failures: result.page_failures,
          warnings: result.warnings,
          stats,
          elapsed_ms: result.elapsed_ms,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log('=== OCR 完成 ===');
  console.log(`book_id      : ${bookId}`);
  console.log(`引擎         : ${result.engine}（${result.engine_kind}）`);
  console.log(`原 PDF       : ${pdfPath}`);
  console.log(`工作目录     : ${workDir}`);
  console.log(`textmap      : ${textmapPath}`);
  console.log(`统计         : ${written.statsPath}`);
  console.log(`请求页数     : ${result.requested_pages.length}`);
  console.log(`识别成功页   : ${result.recognized_pages.length}`);
  console.log(`缺页         : ${result.missing_pages.length ? result.missing_pages.join(', ') : '无'}`);
  console.log(`空文本页     : ${stats.empty_pages.length ? stats.empty_pages.join(', ') : '无'}`);
  console.log(`degraded 页  : ${stats.degraded_pages.length ? stats.degraded_pages.join(', ') : '无'}`);
  console.log(`字符数       : ${stats.char_count}（原始词元 ${stats.raw_char_count}）`);
  console.log(`行数         : ${stats.line_count}`);
  console.log(`canonical    : ${stats.canonical_length}（含换行符）`);
  console.log(`耗时         : ${(result.elapsed_ms / 1000).toFixed(1)} s`);
  if (result.page_failures.length) {
    console.log('页级失败：');
    for (const f of result.page_failures) console.log(`  p${f.page}: ${f.error}`);
  }
  if (result.warnings.length) {
    console.log('警告：');
    for (const w of result.warnings.slice(0, 20)) console.log(`  - ${w}`);
  }
}

main().catch((err) => {
  if (err instanceof ApiError) {
    console.error(`[OCR 失败] ${err.code}: ${err.message}`);
  } else {
    console.error('[OCR 失败]', err instanceof Error ? err.message : err);
  }
  process.exit(1);
});
