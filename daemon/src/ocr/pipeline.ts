/**
 * OCR 管线编排（DESIGN.md §11 / 方案 C）
 *
 * 两条引擎路线，产出同一份「引擎无关」中间结果 OcrRawPage[]：
 *
 *  A. winocr（默认）：PyMuPDF 渲染 PNG → Windows.Media.Ocr 识别 → 解析 JSON
 *  B. abbyy-xml：外部 OCR 已导出字符级 XML/hOCR，本管线只做「取页尺寸 + 解析」
 *
 * 为什么分两条：扫描版 PDF 的识别质量差异很大，工程上必须允许用户用商业引擎
 * （ABBYY）离线跑一遍再喂进来，而 Windows 自带引擎作为零成本默认路径。
 *
 * 并发模型（P8.1）：页级并发，N 个 worker 各领一段连续页范围，每段内部
 * 「渲染一批 PNG → 一次 PowerShell 批识别」循环推进。并发度由 concurrency 控制
 * （默认 min(6, max(2, cpus/2))，1 即退化为原来的串行行为，用于对照测速）。
 *
 * 为什么可以并发而不再受 WinRT 限制：OcrEngine 只需在单个进程内复用，跨页并发
 * 是「多进程」而非「多线程共享对象」，每个 PowerShell 进程各持一个引擎即可。
 * 内存上限靠 renderBatchSize 控制——每批渲染完就识别并释放，位图不跨批累积。
 */
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

import type { TextMap } from '../types.js';
import { parseAbbyyXml, splitMultiPageXml } from './abbyy.js';
import { buildOcrTextMap } from './builder.js';
import type { OcrRawPage, OcrStats } from './types.js';
import {
  WINOCR_ENGINE_ID,
  detectWinOcr,
  hasLang,
  parseWinOcrJson,
  recognizeBatchWithWinOcr,
  type WinOcrBatchItem,
} from './winocr.js';

const SCRIPTS_DIR = fileURLToPath(new URL('../../../scripts/ocr/', import.meta.url));

export type OcrEngineKind = 'winocr' | 'abbyy-xml';

/** 规格文档里的名字，等价于 RunOcrOptions（保留两个名字，避免调用点改来改去） */
export type OcrPipelineOptions = RunOcrOptions;

export interface RunOcrOptions {
  /** 源 PDF 绝对路径 */
  pdfPath: string;
  /** 书 ID（写入 textmap.book_id） */
  bookId: string;
  /** 引擎，默认 winocr */
  engine?: OcrEngineKind;
  /** abbyy-xml 模式的 XML 目录（递归一层） */
  xmlDir?: string;
  /** xmlDir 的语义化别名，与规格文档参数名对齐 */
  abbyyXmlDir?: string;
  /** 页范围：'all' / '30' / '1-20,35'，或已解析的页号数组，默认 all */
  pages?: string | number[];
  /** 渲染 dpi，默认 300；低于 200 中文识别质量明显下降 */
  dpi?: number;
  /** 中间产物目录（PNG / 单页 JSON），必填以免污染仓库 */
  workDir: string;
  /** 识别语言，默认 zh-Hans-CN */
  lang?: string;
  /** 每批渲染页数，默认 8（仅影响渲染进程次数，识别仍逐页串行） */
  renderBatchSize?: number;
  /** 缺页时是否继续（默认 true：扫描件常有空白页/损坏页，中断整本不可接受） */
  allowMissingPages?: boolean;
  /** 页级并发度，默认 min(6, max(2, cpus/2))；1 = 串行（对照测速用） */
  concurrency?: number;
  /** 忽略 workDir 内的既有单页识别结果，强制重跑（默认 false = 断点续跑） */
  force?: boolean;
  /** 进度回调 */
  onProgress?: (p: OcrProgress) => void;
  /** 告警回调（单位不一致、缺页、引擎回退等非致命问题） */
  onWarn?: (msg: string) => void;
}

export interface OcrProgress {
  phase: 'render' | 'recognize' | 'parse' | 'build';
  page?: number;
  index: number;
  total: number;
  chars?: number;
  message?: string;
}

export interface RasterMeta {
  page: number;
  width_pt: number;
  height_pt: number;
  image_width: number;
  image_height: number;
  png: string;
  rotation: number;
}

export interface RunOcrResult {
  /** 中间 JSON（未落盘，由调用方 writeJsonAtomic） */
  textmap: TextMap;
  stats: OcrStats;
  engine: string;
  engine_kind: OcrEngineKind;
  work_dir: string;
  requested_pages: number[];
  recognized_pages: number[];
  missing_pages: number[];
  page_failures: Array<{ page: number; error: string }>;
  warnings: string[];
  elapsed_ms: number;
}

function parsePageSpec(spec: string | number[] | undefined, total: number): number[] {
  if (Array.isArray(spec)) {
    return Array.from(new Set(spec.map((n) => Math.floor(Number(n))).filter((n) => n >= 1 && n <= total))).sort(
      (a, b) => a - b,
    );
  }
  const raw = (spec ?? '').trim();
  if (!raw || raw.toLowerCase() === 'all' || raw === '*') {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const out: number[] = [];
  for (const chunk of raw.replace(/，/g, ',').split(',')) {
    const part = chunk.trim();
    if (!part) continue;
    if (part.includes('-')) {
      const [a, b] = part.split('-');
      const s = Number(a);
      const e = Number(b);
      if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
      const from = Math.min(s, e);
      const to = Math.max(s, e);
      for (let p = from; p <= to; p++) out.push(p);
    } else {
      const n = Number(part);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return Array.from(new Set(out.filter((p) => p >= 1 && p <= total))).sort((a, b) => a - b);
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  const n = Math.max(1, Math.floor(size));
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/**
 * 并发度归一化。默认取 min(6, max(2, cpus/2))：
 * - 下限 2：单核机器也要靠「渲染进程」与「识别进程」重叠才有收益；
 * - 上限 6：每个 worker 同时握一批解码后的位图（300dpi 单页约 25MB），
 *   再往上加会把内存推到几个 GB，识别速度却是线性递减的。
 */
function normalizeConcurrency(v?: number): number {
  let cpus = 4;
  try {
    cpus = os.cpus()?.length || 4;
  } catch {
    cpus = 4;
  }
  const fallback = Math.min(6, Math.max(2, Math.floor(cpus / 2)));
  const n = Number(v ?? fallback);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(16, Math.floor(n));
}

/** 单页字符数（按词元累加，与 builder 的口径一致） */
function countPageChars(page: OcrRawPage): number {
  let n = 0;
  for (const line of page.lines) {
    for (const w of line.words) n += Array.from(w.text).length;
  }
  return n;
}

/**
 * 断点续跑：读回 workDir 里已落盘的单页 JSON。
 * 只有「解析成功且字符数 > 0」才算可复用——空页/半截文件必须重跑，
 * 否则续跑会把上次的失败固化成本次的结果。
 */
async function readCachedPage(jsonPath: string, page: number, dpi: number): Promise<OcrRawPage | null> {
  let text: string;
  try {
    text = await readFile(jsonPath, 'utf8');
  } catch {
    return null;
  }
  try {
    const meta = JSON.parse(text.replace(/^\uFEFF/, '')) as { width_pt?: unknown; height_pt?: unknown; dpi?: unknown };
    const widthPt = Number(meta?.width_pt) || 0;
    const heightPt = Number(meta?.height_pt) || 0;
    const cachedDpi = Number(meta?.dpi) || dpi;
    const raw = parseWinOcrJson(text, { page, widthPt, heightPt, dpi: cachedDpi });
    return countPageChars(raw) > 0 ? raw : null;
  } catch {
    return null;
  }
}

function runProcess(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = [String(stdout ?? '').trim(), String(stderr ?? '').trim()].filter(Boolean).join(' | ').slice(0, 1000);
        reject(new Error(`${cmd} 失败：${err.message}${detail ? ` :: ${detail}` : ''}`));
        return;
      }
      resolve(String(stdout ?? ''));
    });
  });
}

/**
 * 解析可用的 Python 解释器（必须能 import fitz）。
 *
 * 为什么不能只写 'python'：Windows 的 PATH 里常有 Microsoft Store 的
 * `WindowsApps\python.exe` 存根，直接执行返回 9009 且 stdout/stderr 全空，
 * 报错毫无线索（实测踩过）。这里改为「列出 PATH 里所有 python → 逐个试
 * import fitz → 取第一个能用的」，并支持 SHUGU_PYTHON 显式指定。
 */
let pythonCache: { cmd: string; args: string[]; exe: string } | null = null;

async function whichAll(names: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const name of names) {
    try {
      // where.exe 会列出 PATH 中所有同名可执行文件（POSIX 用 which -a）
      const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
      const args = process.platform === 'win32' ? [name] : ['-a', name];
      const stdout = await runProcess(cmd, args, 10_000);
      for (const line of stdout.split(/\r?\n/)) {
        const v = line.trim();
        if (v && !out.includes(v)) out.push(v);
      }
    } catch {
      // 找不到就跳过
    }
  }
  return out;
}

async function pythonHasFitz(cmd: string, args: string[]): Promise<string | null> {
  try {
    const stdout = await runProcess(cmd, [...args, '-c', 'import fitz, sys; print(sys.executable)'], 60_000);
    return stdout.trim() || cmd;
  } catch {
    return null;
  }
}

/**
 * 在给定根目录下递归找 `runtime\python3xx\python.exe`（深度受限）。
 *
 * 为什么递归而不是写死路径：Marvis 客户端的安装位置随版本/用户而异，实际见过
 * `D:\Program Files\Tencent\Marvis\MarvisAgent\<版本>\runtime\python311\` 和
 * `%LOCALAPPDATA%\Programs\Tencent\Marvis\...` 两种，且版本目录（如 1.x.y.z）
 * 每次升级都会变。所以按「根目录 → 逐层下钻（≤4 层）→ 命中 runtime 下的 python 目录」
 * 来找，避免每次客户端升级都要改一次代码。
 */
async function findPythonsUnder(root: string, maxDepth = 4): Promise<string[]> {
  const out: string[] = [];
  const pyDirs = new Set(['python311', 'python312', 'python313', 'python310', 'python']);
  const seen = new Set<string>();

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || seen.has(dir)) return;
    seen.add(dir);
    let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      const parent = path.basename(dir).toLowerCase();
      if (pyDirs.has(e.name.toLowerCase()) && parent === 'runtime') {
        const exe = path.join(full, 'python.exe');
        try {
          await stat(exe);
          if (!out.includes(exe)) out.push(exe);
        } catch {
          // python.exe 不在，继续
        }
        continue;
      }
      // 只下钻有意义的层级：版本目录 / Marvis 结构 / runtime
      const name = e.name.toLowerCase();
      if (name === 'node_modules' || name === '__pycache__' || name === 'cache') continue;
      await walk(full, depth + 1);
    }
  };

  await walk(root, 0);
  return out;
}

/** 扫描本机上可能的 Marvis 内置运行时根目录 */
async function findMarvisPythons(): Promise<string[]> {
  const roots: string[] = [];
  const add = (v?: string): void => {
    if (v && !roots.includes(v)) roots.push(v);
  };
  add(process.env.MARVIS_AGENT_HOME);
  const la = process.env.LOCALAPPDATA;
  add(la && path.join(la, 'Programs', 'Tencent', 'Marvis'));
  add(la && path.join(la, 'Tencent', 'Marvis'));
  for (const key of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']) {
    const base = process.env[key];
    add(base && path.join(base, 'Tencent', 'Marvis'));
  }
  // 用户把客户端装在非默认盘的常见位置
  add('D:\\Program Files\\Tencent\\Marvis');
  add('C:\\Program Files\\Tencent\\Marvis');

  const out: string[] = [];
  for (const root of roots) {
    for (const exe of await findPythonsUnder(root, 4)) {
      if (!out.includes(exe)) out.push(exe);
    }
  }
  return out;
}

/** 扫描 %LOCALAPPDATA%\Programs\Python\Python3xx\python.exe（常规用户级安装） */
async function findLocalAppDataPythons(): Promise<string[]> {
  const base = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python') : '';
  if (!base) return [];
  let dirs: string[] = [];
  try {
    dirs = (await readdir(base, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const d of dirs) {
    const exe = path.join(base, d, 'python.exe');
    try {
      await stat(exe);
      out.push(exe);
    } catch {
      // 忽略
    }
  }
  return out;
}

/**
 * 解析可用的 Python 解释器（必须能 import fitz）。
 *
 * 候选优先级（高 → 低）：
 *   1. SHUGU_PYTHON / PYTHON 显式指定
 *   2. Marvis 内置运行时（本机唯一确定带 PyMuPDF 的解释器）
 *   3. 仓库 .venv / venv
 *   4. PATH 里的 python3 / python（Store 存根会在这里被 import 校验剔除）
 *   5. py -3 启动器
 *   6. %LOCALAPPDATA%\Programs\Python\*
 *
 * 为什么不能只写 'python'：Windows 的 PATH 里常有 Microsoft Store 的
 * `WindowsApps\python.exe` 存根，直接执行返回 9009 且 stdout/stderr 全空，
 * 报错毫无线索（实测踩过）。这里改为「列候选 → 逐个试 import fitz → 取第一个
 * 能用的」，失败时把每个候选的死因一并抛出，避免只看到一句“找不到 Python”。
 */
let pythonPending: Promise<{ cmd: string; args: string[]; exe: string }> | null = null;

export async function resolvePython(): Promise<{ cmd: string; args: string[]; exe: string }> {
  if (pythonCache) return pythonCache;
  // 并发下 N 个 worker 会同时走到这里：共享同一个 in-flight Promise，
  // 避免重复跑一遍候选探测（每个失败候选最长要等几秒，重复探测会白等几十秒）
  if (!pythonPending) {
    pythonPending = resolvePythonOnce().finally(() => {
      pythonPending = null;
    });
  }
  return pythonPending;
}

async function resolvePythonOnce(): Promise<{ cmd: string; args: string[]; exe: string }> {

  const candidates: Array<{ cmd: string; args: string[]; label: string }> = [];
  const push = (cmd: string, args: string[], label: string): void => {
    if (!cmd) return;
    const key = `${cmd}\u0000${args.join('\u0000')}`;
    if (candidates.some((c) => `${c.cmd}\u0000${c.args.join('\u0000')}` === key)) return;
    candidates.push({ cmd, args, label });
  };

  const env = process.env;
  // SHUGU_PYTHON 是书蛊自己的约定：显式指定就排第一，但必须 import fitz 通过才采纳，
  // 否则告警后继续用内置候选（历史上正是因为「指定了但不可用」而整本导入失败）
  if (env.SHUGU_PYTHON) push(env.SHUGU_PYTHON, [], 'SHUGU_PYTHON');
  if (env.PYTHON) push(env.PYTHON, [], 'PYTHON');

  for (const exe of await findMarvisPythons()) push(exe, [], 'Marvis 内置');

  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  for (const rel of ['.venv', 'venv']) {
    push(
      process.platform === 'win32' ? path.join(repoRoot, rel, 'Scripts', 'python.exe') : path.join(repoRoot, rel, 'bin', 'python'),
      [],
      rel,
    );
  }

  for (const exe of await whichAll(['python3', 'python'])) push(exe, [], 'PATH');

  push('py', ['-3'], 'py -3');

  for (const exe of await findLocalAppDataPythons()) push(exe, [], 'LOCALAPPDATA');

  const tried: string[] = [];
  for (const c of candidates) {
    if (c.cmd.includes(path.sep) || c.cmd.includes('/')) {
      try {
        await stat(c.cmd);
      } catch {
        tried.push(`${c.label}: 文件不存在`);
        continue;
      }
    }
    const exe = await pythonHasFitz(c.cmd, c.args);
    if (exe) {
      pythonCache = { cmd: c.cmd, args: c.args, exe };
      console.error(`[ocr:warn] Python 解释器（${c.label}）：${exe}`);
      return pythonCache;
    }
    if (c.label === 'SHUGU_PYTHON') {
      console.error(`[ocr:warn] SHUGU_PYTHON=${c.cmd} 不可用（import fitz 失败），继续尝试内置候选`);
    }
    tried.push(`${c.label}: 无法 import fitz`);
  }
  throw new Error(
    `找不到可用的 Python 解释器（需要 PyMuPDF）。已尝试：${tried.join('；') || '(无候选)'}。` +
      `请安装 Python 3 并 pip install pymupdf，或用环境变量 SHUGU_PYTHON 指向 python.exe 绝对路径。`,
  );
}

/** pdfjs 读总页数（仅元信息，不解析内容） */
export async function probePdfPages(pdfPath: string): Promise<number> {
  const buf = await readFile(pdfPath);
  const doc = await getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  const n = doc.numPages;
  await doc.destroy();
  return n;
}

/** 调 PyMuPDF 渲染指定页 → 返回页号→元数据映射 */
async function renderPages(
  pdfPath: string,
  outDir: string,
  dpi: number,
  pages: number[],
  metaOnly: boolean,
): Promise<{ metas: RasterMeta[]; failures: Array<{ page: number; error: string }> }> {
  const metaPath = path.join(outDir, `render_${pages[0]}-${pages[pages.length - 1]}.json`);
  const script = path.join(SCRIPTS_DIR, 'render_pages.py');
  const args = [
    script,
    '--pdf',
    pdfPath,
    '--out-dir',
    outDir,
    '--dpi',
    String(dpi),
    '--pages',
    pages.join(','),
    '--prefix',
    'p',
    '--out-json',
    metaPath,
  ];
  if (metaOnly) args.push('--meta-only');

  const python = await resolvePython();
  await runProcess(python.cmd, [...python.args, ...args], Math.max(600_000, pages.length * 60_000));

  const raw = await readFile(metaPath, 'utf8');
  let parsed: { pages?: RasterMeta[]; failures?: Array<{ page: number; error: string }>; error?: string };
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`render_pages.py 输出非 JSON：${(err as Error).message}`);
  }
  if (parsed.error) throw new Error(`渲染失败：${parsed.error}`);

  const wanted = new Set(pages);
  const metas = (Array.isArray(parsed.pages) ? parsed.pages : []).filter((m) => wanted.has(Number(m.page)));
  const failures = Array.isArray(parsed.failures) ? parsed.failures : [];
  return { metas, failures };
}

/** 从 XML 文件名推断页码（p0030.xml / page_30.xml / 30.xml 都认） */
function pageFromFileName(name: string): number | null {
  const base = name.replace(/\.[^.]+$/, '');
  const m = /(\d+)(?!.*\d)/.exec(base);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 递归一层收集 *.xml / *.hocr */
async function collectXmlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, depth: number): Promise<void> => {
    const entries = await readdir(d, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth > 0) await walk(full, depth - 1);
      } else if (/\.(xml|hocr|html?)$/i.test(e.name)) {
        out.push(full);
      }
    }
  };
  await walk(dir, 1);
  return out.sort();
}

/** abbyy-xml：建立 页号 → 文件 映射，并拆分「单文件多页」的情形 */
async function loadXmlPages(xmlDir: string, onWarn?: (m: string) => void): Promise<Map<number, string[]>> {
  const files = await collectXmlFiles(xmlDir);
  const map = new Map<number, string[]>();
  for (const file of files) {
    const xml = await readFile(file, 'utf8');
    const parts = splitMultiPageXml(xml);
    if (parts.length > 1) {
      // 多页合并文件：页号取分片序号（1-based）
      parts.forEach((part, i) => {
        const pno = i + 1;
        const list = map.get(pno) ?? [];
        list.push(part);
        map.set(pno, list);
      });
      onWarn?.(`${path.basename(file)} 含 ${parts.length} 页，按分片顺序映射为第 1-${parts.length} 页`);
      continue;
    }
    const pno = pageFromFileName(path.basename(file));
    if (pno === null) {
      onWarn?.(`${path.basename(file)} 文件名无页码，已跳过（请改为 p0030.xml 这类命名）`);
      continue;
    }
    const list = map.get(pno) ?? [];
    list.push(xml);
    map.set(pno, list);
  }
  return map;
}

/** 主入口：执行整条 OCR 管线，返回 textmap + 统计（不落盘） */
export async function runOcrPipeline(opts: RunOcrOptions): Promise<RunOcrResult> {
  const startedAt = Date.now();
  const warnings: string[] = [];
  const warn = (msg: string): void => {
    warnings.push(msg);
    opts.onWarn?.(msg);
  };

  const engineKind: OcrEngineKind = opts.engine ?? 'winocr';
  const dpi = Math.max(72, Math.floor(opts.dpi ?? 300));
  const lang = opts.lang ?? 'zh-Hans-CN';
  const allowMissing = opts.allowMissingPages !== false;

  const pdfStat = await stat(opts.pdfPath).catch(() => null);
  if (!pdfStat || !pdfStat.isFile()) throw new Error(`PDF 不存在：${opts.pdfPath}`);

  const workDir = path.resolve(opts.workDir);
  const rasterDir = path.join(workDir, 'rasters');
  const jsonDir = path.join(workDir, 'ocr-json');
  await mkdir(rasterDir, { recursive: true });
  await mkdir(jsonDir, { recursive: true });

  let total: number;
  let xmlMap: Map<number, string[]> | null = null;

  if (engineKind === 'abbyy-xml') {
    const xmlDir = opts.xmlDir ?? opts.abbyyXmlDir;
    if (!xmlDir) throw new Error('engine=abbyy-xml 时必须提供 XML 目录（--abbyy-xml-dir / --ocr-xml-dir）');
    const dirStat = await stat(xmlDir).catch(() => null);
    if (!dirStat || !dirStat.isDirectory()) throw new Error(`XML 目录不存在：${xmlDir}`);
    xmlMap = await loadXmlPages(xmlDir, warn);
    if (!xmlMap.size) throw new Error(`XML 目录内没有可用文件：${xmlDir}`);
    total = Math.max(...Array.from(xmlMap.keys()));
    const pdfTotal = await probePdfPages(opts.pdfPath);
    if (total > pdfTotal) {
      warn(`XML 最大页号 ${total} 超过 PDF 页数 ${pdfTotal}，超出部分将被忽略`);
      total = pdfTotal;
    }
  } else {
    total = await probePdfPages(opts.pdfPath);
  }

  const requested = parsePageSpec(opts.pages, total);
  if (!requested.length) throw new Error(`页范围 "${opts.pages ?? 'all'}" 在 ${total} 页内没有命中任何页`);

  const rawPages: OcrRawPage[] = [];
  const pageFailures: Array<{ page: number; error: string }> = [];
  const recognized: number[] = [];

  if (engineKind === 'winocr') {
    const probe = await detectWinOcr();
    if (!probe.ok) throw new Error(`${probe.detail}`);
    if (!hasLang(probe.langs, lang)) {
      warn(`系统未安装 ${lang} 识别器（可用：${probe.langs.join(', ')}），将回退到用户配置语言，中文识别质量不可保证`);
    }

    const concurrency = normalizeConcurrency(opts.concurrency);
    const batchSize = Math.max(1, Math.floor(opts.renderBatchSize ?? 8));
    const totalPages = requested.length;
    const jsonPathOf = (p: number): string => path.join(jsonDir, `p${String(p).padStart(4, '0')}.json`);

    // 断点续跑：已有且字符数 > 0 的单页 JSON 直接复用，避免中断后从第 1 页重来
    const pending: number[] = [];
    let reused = 0;
    for (const p of requested) {
      if (!opts.force) {
        const cached = await readCachedPage(jsonPathOf(p), p, dpi);
        if (cached) {
          rawPages.push(cached);
          recognized.push(p);
          reused++;
          continue;
        }
      }
      pending.push(p);
    }
    if (reused) warn(`断点续跑：复用 ${reused} 页既有识别结果（--force 可强制重跑）`);

    const t0 = Date.now();
    let doneCount = reused;
    let charsTotal = 0;
    for (const raw of rawPages) charsTotal += countPageChars(raw);

    const emit = (page: number, chars: number): void => {
      doneCount++;
      charsTotal += chars;
      const elapsedSec = Math.max(0.001, (Date.now() - t0) / 1000);
      const fresh = doneCount - reused;
      const perMin = fresh > 0 ? (fresh / elapsedSec) * 60 : 0;
      const message = `p${page} ${chars} 字 · ${doneCount}/${totalPages} · ${perMin.toFixed(1)} 页/分钟`;
      opts.onProgress?.({ phase: 'parse', index: doneCount, total: totalPages, page, chars, message });
      // 每 10 页和收尾各打一行：全书 600+ 页要跑十几分钟，没有速度反馈等于黑箱
      if (doneCount % 20 === 0 || doneCount === totalPages) warn(`[进度] ${message}`);
    };

    if (pending.length) {
      // 连续分段而非轮询取页：每个 worker 的顺序渲染-识别局部性更好，PNG 也按页序落盘
      const workerCount = Math.min(concurrency, pending.length);
      const shards = chunk(pending, Math.ceil(pending.length / workerCount));

      await Promise.all(
        shards.map(async (shard) => {
          for (const batch of chunk(shard, batchSize)) {
            let metas: RasterMeta[] = [];
            try {
              // 先报渲染：一批 8 页的渲染 + 识别要几秒，若只在识别完成时 emit，
              // 前端会在整批时长里没有任何事件（大书尤甚），进度条看起来像卡死。
              opts.onProgress?.({
                phase: 'render',
                index: doneCount,
                total: totalPages,
                page: batch[0],
                message: `渲染 p${batch[0]}-${batch[batch.length - 1]}`,
              });
              const res = await renderPages(opts.pdfPath, rasterDir, dpi, batch, false);
              metas = res.metas;
              for (const f of res.failures) pageFailures.push({ page: Number(f.page) || 0, error: `渲染失败：${f.error}` });
            } catch (err) {
              // 整批渲染失败：逐页记账，不中断整本
              for (const p of batch) pageFailures.push({ page: p, error: `渲染失败：${(err as Error).message}` });
              continue;
            }

            const byPage = new Map(metas.map((m) => [Number(m.page), m]));
            const items: WinOcrBatchItem[] = [];
            for (const pno of batch) {
              const meta = byPage.get(pno);
              if (!meta || !meta.png) {
                pageFailures.push({ page: pno, error: '渲染结果缺失' });
                continue;
              }
              items.push({
                page: pno,
                imagePath: meta.png,
                widthPt: Number(meta.width_pt),
                heightPt: Number(meta.height_pt),
                dpi,
              });
            }
            if (!items.length) continue;

            try {
              const res = await recognizeBatchWithWinOcr({
                items,
                outDir: jsonDir,
                lang,
                timeoutMs: Math.max(180_000, items.length * 120_000),
              });
              for (const raw of res.pages) {
                rawPages.push(raw);
                recognized.push(raw.page);
                emit(raw.page, countPageChars(raw));
              }
              for (const f of res.failures) {
                pageFailures.push({ page: f.page, error: f.error });
                opts.onProgress?.({ phase: 'parse', index: doneCount, total: totalPages, page: f.page, message: '识别失败' });
              }
            } catch (err) {
              for (const it of items) pageFailures.push({ page: it.page, error: `批识别失败：${(err as Error).message}` });
            }
          }
        }),
      );
    }

    const elapsedSec = Math.max(0.001, (Date.now() - t0) / 1000);
    const freshCount = recognized.length - reused;
    const perMin = freshCount > 0 ? (freshCount / elapsedSec) * 60 : 0;
    warn(
      `winocr 结束：${recognized.length}/${totalPages} 页可用（复用 ${reused} 页），并发 ${concurrency}，` +
        `新识别 ${freshCount} 页 / ${(elapsedSec / 60).toFixed(1)} 分钟（${perMin.toFixed(1)} 页/分钟），共 ${charsTotal} 字`,
    );
  } else {
    // abbyy-xml：只需页尺寸，不渲染位图
    const withXml = requested.filter((p) => (xmlMap as Map<number, string[]>).has(p));
    const noXml = requested.filter((p) => !(xmlMap as Map<number, string[]>).has(p));
    for (const p of noXml) pageFailures.push({ page: p, error: 'XML 目录内无对应页文件' });

    const batchSize = Math.max(1, Math.floor(opts.renderBatchSize ?? 64));
    const metasByPage = new Map<number, RasterMeta>();
    for (const batch of chunk(withXml, batchSize)) {
      opts.onProgress?.({ phase: 'render', index: 0, total: withXml.length, message: `读取 ${batch[0]}-${batch[batch.length - 1]} 页尺寸` });
      try {
        const res = await renderPages(opts.pdfPath, rasterDir, dpi, batch, true);
        for (const m of res.metas) metasByPage.set(Number(m.page), m);
        for (const f of res.failures) pageFailures.push({ page: Number(f.page) || 0, error: `取页尺寸失败：${f.error}` });
      } catch (err) {
        for (const p of batch) pageFailures.push({ page: p, error: `取页尺寸失败：${(err as Error).message}` });
      }
    }

    let done = 0;
    for (const pno of withXml) {
      done++;
      const meta = metasByPage.get(pno);
      if (!meta) continue;
      const fragments = (xmlMap as Map<number, string[]>).get(pno) ?? [];
      try {
        opts.onProgress?.({ phase: 'parse', index: done, total: withXml.length, page: pno });
        let pageRaw: OcrRawPage | null = null;
        for (const frag of fragments) {
          const parsed = parseAbbyyXml(frag, {
            page: pno,
            widthPt: Number(meta.width_pt),
            heightPt: Number(meta.height_pt),
            onWarn: (m) => warn(m),
          });
          if (!pageRaw) {
            pageRaw = parsed;
          } else {
            // 同页多份导出：合并词元
            pageRaw.lines.push(...parsed.lines);
          }
        }
        if (!pageRaw) throw new Error('XML 解析结果为空');
        rawPages.push(pageRaw);
        recognized.push(pno);
        opts.onProgress?.({ phase: 'parse', index: done, total: withXml.length, page: pno, chars: pageRaw.lines.length });
      } catch (err) {
        pageFailures.push({ page: pno, error: (err as Error).message });
      }
    }
  }

  // 并发后 rawPages 是「完成顺序」，必须按页号重排，否则 textmap 的页序会乱
  rawPages.sort((a, b) => a.page - b.page);

  if (!rawPages.length) {
    const sample = pageFailures.slice(0, 3).map((f) => `p${f.page}: ${f.error}`).join('；');
    throw new Error(`没有任何页产出可用的 OCR 结果。${sample ? `前几页失败原因：${sample}` : ''}`);
  }
  if (pageFailures.length && !allowMissing) {
    throw new Error(`有 ${pageFailures.length} 页失败且未允许缺页：${pageFailures.slice(0, 3).map((f) => `p${f.page}`).join(', ')}`);
  }

  // 并发完成后 recognized 的 push 顺序是完成顺序，输出前统一升序（便于对账/做差集）
  recognized.sort((a, b) => a - b);
  const missing = requested.filter((p) => !recognized.includes(p));

  opts.onProgress?.({ phase: 'build', index: requested.length, total: requested.length, message: '生成 textmap' });
  const { textmap, stats } = buildOcrTextMap(rawPages, opts.bookId);

  return {
    textmap,
    stats,
    engine: textmap.ocr_engine ?? (engineKind === 'winocr' ? WINOCR_ENGINE_ID : 'ABBYY FineReader'),
    engine_kind: engineKind,
    work_dir: workDir,
    requested_pages: requested,
    recognized_pages: recognized,
    missing_pages: missing,
    page_failures: pageFailures,
    warnings,
    elapsed_ms: Date.now() - startedAt,
  };
}

/** 便捷封装：跑管线并把 textmap / stats 写到指定目录（供 CLI 与 importer 复用） */
export async function writeOcrOutputs(
  result: RunOcrResult,
  outDir: string,
  writeJson: (file: string, value: unknown) => Promise<void>,
): Promise<{ textmapPath: string; statsPath: string }> {
  await mkdir(outDir, { recursive: true });
  const textmapPath = path.join(outDir, 'textmap.json');
  const statsPath = path.join(outDir, 'ocr-stats.json');
  await writeJson(textmapPath, result.textmap);
  await writeJson(statsPath, {
    book_id: result.textmap.book_id,
    engine: result.engine,
    engine_kind: result.engine_kind,
    requested_pages: result.requested_pages,
    recognized_pages: result.recognized_pages,
    missing_pages: result.missing_pages,
    page_failures: result.page_failures,
    warnings: result.warnings,
    elapsed_ms: result.elapsed_ms,
    stats: result.stats,
  });
  return { textmapPath, statsPath };
}

/** 引擎可用性探测（CLI 环境自检用）：不探测 ABBYY 安装，因为它走离线 XML 输入 */
export async function detectOcrEngines(): Promise<{ winocr: boolean; abbyy: boolean; notes: string[] }> {
  const notes: string[] = [];
  let winocr = false;
  try {
    const probe = await detectWinOcr();
    winocr = probe.ok;
    if (probe.ok) {
      notes.push(`Windows.Media.Ocr 可用；识别语言：${probe.langs.length ? probe.langs.join(', ') : '(未报告)'}`);
    } else {
      notes.push(`Windows.Media.Ocr 不可用：${probe.detail}`);
    }
  } catch (err) {
    notes.push(`Windows.Media.Ocr 探测异常：${(err as Error).message}`);
  }
  notes.push('ABBYY 通道为离线 XML 输入，无需检测本地安装；用 --abbyy-xml-dir 指定导出目录即可');
  return { winocr, abbyy: false, notes };
}
