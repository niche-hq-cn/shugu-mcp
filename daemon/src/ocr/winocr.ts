/**
 * Windows.Media.Ocr 通道（DESIGN.md §11 / 方案 C 的默认引擎）
 *
 * 两侧职责：
 * - 本文件负责「调 PowerShell 跑 WinRT OCR」+「把 JSON 解析成 OcrRawPage」；
 * - 真正的进程编排（何时渲染、何时识别、失败怎么记账）在 pipeline.ts。
 *
 * 为什么走 PowerShell：Windows.Media.Ocr 是 WinRT API，Node 侧无官方绑定；
 * WinRT 投影只保证在 .NET / PowerShell 里可用，因此用一次性 PS 进程换取零依赖。
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { OcrRawLine, OcrRawPage, OcrRawWord } from './types.js';

/** 仓库内脚本位置：daemon/src|dist/ocr → ../../../scripts/ocr/winocr.ps1 */
export const WINOCR_SCRIPT = fileURLToPath(new URL('../../../scripts/ocr/winocr.ps1', import.meta.url));

export const WINOCR_ENGINE_ID = 'Windows.Media.Ocr(zh-Hans-CN)';

export interface WinOcrRunOptions {
  /** 待识别 PNG 绝对路径 */
  imagePath: string;
  /** 结果 JSON 落地路径（避免从 stdout 读被 BOM / 编码污染） */
  outJson: string;
  /** 识别语言，默认 zh-Hans-CN */
  lang?: string;
  /** 单页识别超时，默认 120s */
  timeoutMs?: number;
  /** 自定义脚本路径（测试用） */
  scriptPath?: string;
}

interface WinOcrWordJson {
  text?: unknown;
  x?: unknown;
  y?: unknown;
  w?: unknown;
  h?: unknown;
}

interface WinOcrLineJson {
  text?: unknown;
  words?: unknown;
}

interface WinOcrPageJson {
  image_width?: unknown;
  image_height?: unknown;
  engine?: unknown;
  lines?: unknown;
}

function num(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 引擎名归一化：'Windows.Media.Ocr/zh-Hans-CN' → 'Windows.Media.Ocr(zh-Hans-CN)' */
export function normalizeWinOcrEngine(raw: string): string {
  const s = (raw ?? '').trim();
  if (!s) return WINOCR_ENGINE_ID;
  if (s.includes('(') && s.includes(')')) return s;
  const m = /^([^/]+)\/\s*(.+)$/.exec(s);
  if (m) return `${m[1].trim()}(${m[2].trim()})`;
  return s;
}

/**
 * 解析 winocr.ps1 的 JSON 输出。
 * 容错原则：结构缺失的字段一律降级处理，绝不抛错——OCR 本身就会丢字，
 * 让单页结构瑕疵打断整本导入是不可接受的。
 */
export function parseWinOcrJson(
  raw: string | WinOcrPageJson,
  ctx: { page: number; widthPt: number; heightPt: number; dpi: number },
): OcrRawPage {
  let obj: WinOcrPageJson;
  if (typeof raw === 'string') {
    const text = raw.replace(/^\uFEFF/, '').trim();
    try {
      obj = JSON.parse(text) as WinOcrPageJson;
    } catch (err) {
      throw new Error(`winocr 输出不是合法 JSON：${(err as Error).message}；前 200 字符：${text.slice(0, 200)}`);
    }
  } else {
    obj = raw;
  }

  const lines: OcrRawLine[] = [];
  // PowerShell 5.1 的 ConvertTo-Json 会把单元素数组退化成对象，这里统一兜底成数组
  const rawLines = Array.isArray(obj.lines)
    ? (obj.lines as WinOcrLineJson[])
    : obj.lines
      ? [obj.lines as WinOcrLineJson]
      : [];
  for (const rawLine of rawLines) {
    const words: OcrRawWord[] = [];
    const srcWords = rawLine?.words;
    const rawWords = Array.isArray(srcWords)
      ? (srcWords as WinOcrWordJson[])
      : srcWords
        ? [srcWords as WinOcrWordJson]
        : [];

    for (const rawWord of rawWords) {
      const text = str(rawWord?.text);
      if (!text) continue;
      words.push({
        text,
        x: num(rawWord?.x),
        y: num(rawWord?.y),
        w: num(rawWord?.w),
        h: num(rawWord?.h),
      });
    }
    if (!words.length) continue;
    lines.push({ text: str(rawLine?.text) || words.map((w) => w.text).join(''), words });
  }

  const imageWidth = num(obj.image_width);
  const imageHeight = num(obj.image_height);

  return {
    page: ctx.page,
    image_width: imageWidth > 0 ? imageWidth : Math.round((ctx.widthPt / 72) * ctx.dpi),
    image_height: imageHeight > 0 ? imageHeight : Math.round((ctx.heightPt / 72) * ctx.dpi),
    width_pt: ctx.widthPt,
    height_pt: ctx.heightPt,
    dpi: ctx.dpi,
    lines,
    engine: normalizeWinOcrEngine(str(obj.engine)),
  };
}

/** 调 PowerShell 识别单张 PNG，返回解析后的原始页 */
export async function recognizePageWithWinOcr(
  opts: WinOcrRunOptions & { page: number; widthPt: number; heightPt: number; dpi: number },
): Promise<OcrRawPage> {
  const script = opts.scriptPath ?? WINOCR_SCRIPT;
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    '-ImagePath',
    opts.imagePath,
    '-OutJson',
    opts.outJson,
    '-Lang',
    opts.lang ?? 'zh-Hans-CN',
  ];

  await new Promise<void>((resolve, reject) => {
    execFile(
      'powershell.exe',
      args,
      { timeout: opts.timeoutMs ?? 120_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = [String(stdout ?? '').trim(), String(stderr ?? '').trim()]
            .filter(Boolean)
            .join(' | ')
            .slice(0, 800);
          reject(new Error(`winocr 识别失败（page ${opts.page}）：${err.message}${detail ? ` :: ${detail}` : ''}`));
          return;
        }
        resolve();
      },
    );
  });

  const json = await readFile(opts.outJson, 'utf8');
  return parseWinOcrJson(json, {
    page: opts.page,
    widthPt: opts.widthPt,
    heightPt: opts.heightPt,
    dpi: opts.dpi,
  });
}

export interface WinOcrBatchItem {
  page: number;
  imagePath: string;
  widthPt: number;
  heightPt: number;
  dpi: number;
}

export interface WinOcrBatchResult {
  pages: OcrRawPage[];
  failures: Array<{ page: number; error: string }>;
  engine: string | null;
  elapsedMs: number;
}

interface WinOcrBatchSummary {
  batch?: unknown;
  engine?: unknown;
  ok?: unknown;
  failed?: unknown;
  elapsed_ms?: unknown;
}

/**
 * 调 PowerShell 批量识别多张 PNG（同进程复用 OcrEngine）。
 *
 * 与 recognizePageWithWinOcr 的差别只在「进程数」：单页模式每页都要新建
 * PowerShell 进程 + OcrEngine（实测固定开销 0.3-0.6s/页），页级并发时这部分
 * 会与识别本身同量级，必须靠批处理摊掉。
 *
 * 结果读取不依赖 stdout 里的逐页明细：ps1 只回一行汇总 JSON，逐页结果各自
 * 落盘为 <outDir>/<prefix><页号4位>.json，由本函数回读解析——这样即使某页
 * 写盘失败也不会与相邻页串味。
 */
export async function recognizeBatchWithWinOcr(opts: {
  items: WinOcrBatchItem[];
  outDir: string;
  lang?: string;
  timeoutMs?: number;
  scriptPath?: string;
  prefix?: string;
}): Promise<WinOcrBatchResult> {
  if (!opts.items.length) return { pages: [], failures: [], engine: null, elapsedMs: 0 };
  const startedAt = Date.now();
  const script = opts.scriptPath ?? WINOCR_SCRIPT;
  const prefix = opts.prefix ?? 'p';
  await mkdir(opts.outDir, { recursive: true });

  const first = opts.items[0].page;
  const last = opts.items[opts.items.length - 1].page;
  const manifestPath = path.join(opts.outDir, `batch-${String(first).padStart(4, '0')}-${String(last).padStart(4, '0')}.json`);
  const manifest = opts.items.map((it) => ({
    page: it.page,
    png: it.imagePath,
    width_pt: it.widthPt,
    height_pt: it.heightPt,
    dpi: it.dpi,
  }));
  await writeFile(manifestPath, JSON.stringify(manifest), 'utf8');

  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    '-BatchManifest',
    manifestPath,
    '-OutDir',
    opts.outDir,
    '-Prefix',
    prefix,
    '-Lang',
    opts.lang ?? 'zh-Hans-CN',
  ];

  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      'powershell.exe',
      args,
      { timeout: opts.timeoutMs ?? 300_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, out, stderr) => {
        if (err) {
          const detail = [String(out ?? '').trim(), String(stderr ?? '').trim()].filter(Boolean).join(' | ').slice(0, 800);
          reject(
            new Error(
              `winocr 批识别失败（p${first}-p${last}，${opts.items.length} 页）：${err.message}${detail ? ` :: ${detail}` : ''}`,
            ),
          );
          return;
        }
        resolve(String(out ?? ''));
      },
    );
  });

  // 汇总行可能被前置告警挤到后面，取最后一个能解析出 batch=true 的行
  let summary: WinOcrBatchSummary | null = null;
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const text = line.replace(/^\uFEFF/, '').trim();
    if (!text.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(text) as WinOcrBatchSummary;
      if (parsed && parsed.batch === true) {
        summary = parsed;
        break;
      }
    } catch {
      // 非 JSON 行，继续往前找
    }
  }
  if (!summary) {
    throw new Error(`winocr 批识别输出缺少汇总 JSON（p${first}-p${last}）；stdout 前 300 字符：${stdout.slice(0, 300)}`);
  }

  const failures: Array<{ page: number; error: string }> = [];
  if (Array.isArray(summary.failed)) {
    for (const f of summary.failed as Array<{ page?: unknown; error?: unknown }>) {
      failures.push({ page: num(f?.page), error: str(f?.error) || '识别失败' });
    }
  }

  const pages: OcrRawPage[] = [];
  for (const it of opts.items) {
    if (failures.some((f) => f.page === it.page)) continue;
    const outJson = path.join(opts.outDir, `${prefix}${String(it.page).padStart(4, '0')}.json`);
    let json: string;
    try {
      json = await readFile(outJson, 'utf8');
    } catch (err) {
      failures.push({ page: it.page, error: `识别结果未落盘：${(err as Error).message}` });
      continue;
    }
    try {
      pages.push(
        parseWinOcrJson(json, {
          page: it.page,
          widthPt: it.widthPt,
          heightPt: it.heightPt,
          dpi: it.dpi,
        }),
      );
    } catch (err) {
      failures.push({ page: it.page, error: (err as Error).message });
    }
  }

  return {
    pages,
    failures: failures.sort((a, b) => a.page - b.page),
    engine: str(summary.engine) || null,
    elapsedMs: num(summary.elapsed_ms, Date.now() - startedAt),
  };
}

/**
 * 引擎可用性探测：PowerShell 能否枚举到中文识别器。
 * 返回 { ok, langs, engine }，供 CLI 在启动前给出可执行的修复建议。
 */
export async function detectWinOcr(): Promise<{ ok: boolean; langs: string[]; detail: string }> {
  const ps = [
    '$ErrorActionPreference = "Stop";',
    'try {',
    // PowerShell 5.1 未预加载 WinRT 元数据时，直接引用 [Windows.Media.Ocr.OcrEngine]
    // 会报“找不到类型”，必须先按 ContentType=WindowsRuntime 显式加载一次。
    '  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime];',
    '  $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag };',
    '  $obj = @{ ok = $true; langs = @($langs) };',
    '} catch {',
    '  $obj = @{ ok = $false; langs = @(); error = $_.Exception.Message };',
    '}',
    '$obj | ConvertTo-Json -Compress',
  ].join(' ');

  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', ps],
        { timeout: 30_000, windowsHide: true },
        (err, out) => (err ? reject(err) : resolve(String(out ?? ''))),
      );
    });
    const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim()) as {
      ok?: boolean;
      langs?: string[];
      error?: string;
    };
    const langs = Array.isArray(parsed.langs) ? parsed.langs.filter(Boolean) : [];
    if (!parsed.ok) {
      return { ok: false, langs, detail: `PowerShell 探测失败：${parsed.error ?? '未知错误'}` };
    }
    if (!langs.length) {
      return {
        ok: false,
        langs,
        detail: '系统未安装任何 OCR 语言包，请到「设置 → 时间和语言 → 语言 → 中文(简体) → 可选功能」添加“光学字符识别”',
      };
    }
    return { ok: true, langs, detail: `可用识别语言：${langs.join(', ')}` };
  } catch (err) {
    return { ok: false, langs: [], detail: `无法调用 powershell.exe：${(err as Error).message}` };
  }
}

/** 该语言是否被系统 OCR 支持（zh-Hans-CN 与 zh-Hans 互通） */
export function hasLang(langs: string[], lang: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/_/g, '-');
  const target = norm(lang);
  return langs.some((l) => {
    const got = norm(l);
    return got === target || got.startsWith(target) || target.startsWith(got);
  });
}
