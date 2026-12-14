/**
 * 静态资源托管（P1）：浏览器阅读器与 PDF.js 运行时资源。
 *
 * - 阅读器本体：<repo>/web/
 * - PDF.js 运行时：<repo>/node_modules/pdfjs-dist/（只暴露 build / cmaps / standard_fonts / web）
 * - 书籍原文件：books/<id>/book.pdf（支持 Range，PDF.js 会按需分片拉取）
 *
 * 所有路径均做「解析后必须落在允许根内」的校验，防止 ../ 穿越。
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Context } from 'hono';
import { REPO_ROOT } from './store.js';

export const WEB_ROOT = path.join(REPO_ROOT, 'web');
export const PDFJS_ROOT = path.join(REPO_ROOT, 'node_modules', 'pdfjs-dist');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  // P12：书架封面允许 webp / gif（体积小、透明），补齐 MIME 避免退化成 octet-stream
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
};

/** 把相对路径安全地拼到 root 下；越界返回 null */
export function safeJoin(root: string, relative: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const cleaned = decoded.replace(/^[/\\]+/, '');
  const resolvedRoot = path.resolve(root);
  const abs = path.resolve(resolvedRoot, cleaned);
  if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + path.sep)) return null;
  return abs;
}

function parseRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const hasStart = m[1] !== '';
  const hasEnd = m[2] !== '';
  if (!hasStart && !hasEnd) return null;
  let start: number;
  let end: number;
  if (!hasStart) {
    // bytes=-N：末尾 N 字节
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = hasEnd ? Number(m[2]) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  end = Math.min(end, size - 1);
  if (start > end || start >= size) return null;
  return { start, end };
}

/** 发送磁盘上的单个文件；allowRange=true 时支持 206 分片（PDF 用） */
export async function sendFile(c: Context, absPath: string, allowRange = false): Promise<Response> {
  const st = await stat(absPath).catch(() => null);
  if (!st || !st.isFile()) return c.text('Not Found', 404);

  const contentType = MIME[path.extname(absPath).toLowerCase()] ?? 'application/octet-stream';
  const buffer = await readFile(absPath);

  if (allowRange) {
    const rangeHeader = c.req.header('range');
    if (rangeHeader) {
      const range = parseRange(rangeHeader, buffer.byteLength);
      if (!range) {
        return c.body(null, 416, { 'Content-Range': `bytes */${buffer.byteLength}` });
      }
      const chunk = buffer.subarray(range.start, range.end + 1);
      return c.body(chunk as unknown as ArrayBuffer, 206, {
        'Content-Type': contentType,
        'Content-Length': String(chunk.byteLength),
        'Content-Range': `bytes ${range.start}-${range.end}/${buffer.byteLength}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      });
    }
  }

  return c.body(buffer as unknown as ArrayBuffer, 200, {
    'Content-Type': contentType,
    'Content-Length': String(buffer.byteLength),
    'Accept-Ranges': allowRange ? 'bytes' : 'none',
    'Cache-Control': 'no-cache',
  });
}

/** 在指定根目录下托管静态文件（根目录本身的请求回落到 index.html） */
export async function serveUnder(c: Context, root: string, relative: string): Promise<Response> {
  const target = safeJoin(root, relative === '' ? 'index.html' : relative);
  if (!target) return c.text('Forbidden', 403);
  return sendFile(c, target);
}
