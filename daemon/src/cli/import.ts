#!/usr/bin/env node
/**
 * 导入 CLI：npm run import -- <pdf路径> --book-id <id> [--title 书名] [--force] [--json]
 * 真实执行 TextMap 生成并落盘，输出验收数据。
 */
import { importBook } from '../importer.js';
import { ApiError } from '../types.js';

interface Args {
  pdf?: string;
  bookId?: string;
  title?: string;
  force: boolean;
  json: boolean;
  ocr: boolean;
  ocrEngine?: 'winocr' | 'abbyy-xml';
  ocrXmlDir?: string;
  ocrPages?: string;
  ocrDpi?: number;
  ocrLang?: string;
  ocrConcurrency?: number;
  ocrForce?: boolean;
  /** P15：文字层稀疏拦截时仍按文字层导入（等价于网页端「接受当前文字层」） */
  acceptSparseTextLayer?: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { force: false, json: false, ocr: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--book-id' || a === '--book_id' || a === '-b') {
      args.bookId = argv[++i];
    } else if (a.startsWith('--book-id=')) {
      args.bookId = a.split('=')[1];
    } else if (a === '--title' || a === '-t') {
      args.title = argv[++i];
    } else if (a.startsWith('--title=')) {
      args.title = a.split('=')[1];
    } else if (a === '--force' || a === '-f') {
      args.force = true;
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--ocr') {
      args.ocr = true;
    } else if (a === '--ocr-engine') {
      args.ocrEngine = argv[++i] as 'winocr' | 'abbyy-xml';
    } else if (a.startsWith('--ocr-engine=')) {
      args.ocrEngine = a.split('=')[1] as 'winocr' | 'abbyy-xml';
    } else if (a === '--ocr-xml-dir' || a === '--abbyy-xml-dir') {
      args.ocrXmlDir = argv[++i];
    } else if (a.startsWith('--ocr-xml-dir=')) {
      args.ocrXmlDir = a.split('=')[1];
    } else if (a === '--ocr-pages') {
      args.ocrPages = argv[++i];
    } else if (a.startsWith('--ocr-pages=')) {
      args.ocrPages = a.split('=')[1];
    } else if (a === '--ocr-dpi') {
      args.ocrDpi = Number(argv[++i]);
    } else if (a.startsWith('--ocr-dpi=')) {
      args.ocrDpi = Number(a.split('=')[1]);
    } else if (a === '--ocr-concurrency' || a === '--concurrency') {
      args.ocrConcurrency = Number(argv[++i]);
    } else if (a.startsWith('--ocr-concurrency=')) {
      args.ocrConcurrency = Number(a.split('=')[1]);
    } else if (a === '--ocr-force') {
      args.ocrForce = true;
    } else if (a === '--accept-sparse-text-layer') {
      args.acceptSparseTextLayer = true;
    } else if (a === '--ocr-lang') {
      args.ocrLang = argv[++i];
    } else if (a.startsWith('--ocr-lang=')) {
      args.ocrLang = a.split('=')[1];
    } else if (a === '--help' || a === '-h') {
      printUsage();
      process.exit(0);
    } else {
      rest.push(a);
    }
  }
  args.pdf = rest[0];
  return args;
}

function printUsage(): void {
  console.log(`用法：npm run import -- <pdf路径> --book-id <id> [选项]

选项：
  -b, --book-id <id>   书籍唯一 ID（字母/数字/下划线/短横，1~64 位，必填）
  -t, --title <书名>    覆盖书名（默认取 PDF 元数据或文件名）
  -f, --force          覆盖已存在的 book_id（不会删除已有 annotations.json）
      --json           仅输出 JSON 报告
      --ocr            扫描版 PDF 走 OCR 管线（默认 WinOCR）
      --ocr-engine <k>  OCR 引擎：winocr（默认）/ abbyy-xml
      --ocr-xml-dir <d> abbyy-xml 模式的 XML 目录（可用 --abbyy-xml-dir 别名）
      --ocr-pages <p>   OCR 页范围：all / 1-5 / 1-20,35（默认全书）
      --ocr-dpi <n>     OCR 渲染 dpi（默认 300）
      --ocr-lang <tag>  WinOCR 识别语言（默认 zh-Hans-CN）
      --ocr-concurrency <n>
                        OCR 页级并发度（默认 min(6, max(2, cpus/2))；1 = 串行）
      --ocr-force       忽略既有 OCR 单页结果，强制重跑（默认断点续跑）
      --accept-sparse-text-layer
                        文字层稀疏（疑似扫描版）时仍按文字层导入（默认拦截并提示改用 --ocr）
  -h, --help           显示帮助`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.pdf || !args.bookId) {
    printUsage();
    process.exit(2);
  }

  const report = await importBook({
    pdfPath: args.pdf,
    bookId: args.bookId,
    title: args.title,
    force: args.force,
    ocr: args.ocr,
    ocrEngine: args.ocrEngine,
    ocrXmlDir: args.ocrXmlDir,
    ocrPages: args.ocrPages,
    ocrDpi: Number.isFinite(args.ocrDpi) ? args.ocrDpi : undefined,
    ocrLang: args.ocrLang,
    ocrConcurrency: Number.isFinite(args.ocrConcurrency) ? args.ocrConcurrency : undefined,
    ocrForce: args.ocrForce,
    acceptSparseTextlayer: args.acceptSparseTextLayer,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('=== 导入完成 ===');
  console.log(`book_id        : ${report.book_id}`);
  console.log(`书名           : ${report.title}`);
  console.log(`页数           : ${report.pages}`);
  console.log(`输出目录       : ${report.out_dir}`);
  console.log(`textmap        : ${report.textmap_path}`);
  console.log(`meta           : ${report.meta_path}`);
  console.log(`原 PDF 字节数  : ${report.pdf_bytes}`);
  console.log(`字符数(textmap): ${report.stats.char_count}`);
  console.log(`字符数(pdfjs)  : ${report.stats.raw_char_count}`);
  console.log(`行数           : ${report.stats.line_count}`);
  console.log(`canonical 长度 : ${report.stats.canonical_length}（含换行符）`);
  console.log(`TOC 节点数     : ${report.toc_nodes}`);
  console.log(`空文本页       : ${report.checks.empty_pages.length ? report.checks.empty_pages.join(', ') : '无'}`);
  // P15：文字层探测结论（native 通道才有；sparse/empty 能走到这里说明带了 --accept-sparse-text-layer）
  if (report.checks.text_layer) {
    const tl = report.checks.text_layer;
    console.log(
      `文字层探测     : ${tl.verdict}（采样 ${tl.sampled_pages.length} 页，有字 ${tl.pages_with_text} 页，平均 ${tl.chars_per_page} 字/页）`,
    );
  }
  if (report.ocr) {
    console.log('--- OCR 通道 ---');
    console.log(`引擎           : ${report.ocr.engine}（${report.ocr.engine_kind}）`);
    console.log(`请求/识别页数  : ${report.ocr.requested_pages} / ${report.ocr.recognized_pages}`);
    console.log(`缺页           : ${report.ocr.missing_pages.length ? report.ocr.missing_pages.join(', ') : '无'}`);
    console.log(`degraded 页    : ${report.ocr.degraded_pages.length ? report.ocr.degraded_pages.join(', ') : '无'}`);
    console.log(`工作目录       : ${report.ocr.work_dir}`);
    console.log(`OCR 耗时       : ${(report.ocr.elapsed_ms / 1000).toFixed(1)} s`);
    if (report.ocr.page_failures.length) {
      console.log(`页级失败       : ${report.ocr.page_failures.map((f) => `p${f.page}(${f.error})`).join('; ')}`);
    }
    console.log(`自检说明       : ${report.checks.note ?? '(无)'}`);
  } else {
    console.log(`字符数一致性   : ${report.checks.char_count_equals_pdfjs ? 'PASS（textmap = pdfjs）' : 'FAIL'}`);
  }
  console.log(`耗时           : ${report.elapsed_ms} ms`);
}

main().catch((err) => {
  if (err instanceof ApiError) {
    console.error(`[导入失败] ${err.code}: ${err.message}`);
    if (err.details) console.error(JSON.stringify(err.details, null, 2));
  } else {
    console.error('[导入失败]', err);
  }
  process.exit(1);
});
