/**
 * P4 转写解析层：把 ASR 产出的各种格式统一成 Utterance[]
 *
 * 支持格式（format=auto 时自动嗅探）：
 *   srt   —— SubRip：`1` / `00:00:01,000 --> 00:00:04,000` / 文本
 *   vtt   —— WebVTT：`WEBVTT` 头 + `00:00:01.000 --> 00:00:04.000`
 *   json  —— faster-whisper 原生段列表：[{start,end,text}] 或 {segments|utterances|transcript:[...]}
 *   text  —— 纯文本；每行可带 `[00:12]` / `00:12:03` 前缀，无前缀按语速估算时间轴
 *
 * 不做的事：不调用 ASR（DESIGN §7.1：faster-whisper 是外部服务），不猜说话人分离。
 */
import { ApiError, ERROR_CODES } from '../types.js';
import type { ParsedTranscript, ResolvedTranscriptFormat, TranscriptFormat, Utterance } from './types.js';

/** 无时间轴纯文本的估算语速：中文课堂讲话约 4.5 字/秒 */
const CHARS_PER_SEC = 4.5;
/** 估算模式下每句之间的停顿 */
const ESTIMATE_GAP_SEC = 0.3;

/** `00:01:02,500` / `01:02.5` / `62.5` → 秒 */
export function parseTimestamp(raw: string): number {
  const s = raw.trim().replace(',', '.');
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(':');
  if (parts.length < 2 || parts.length > 3) return 0;
  let sec = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isFinite(n)) return 0;
    sec = sec * 60 + n;
  }
  return sec;
}

/** 秒 → `mm:ss` / `hh:mm:ss`，用于 source.page 与人工核对 */
export function formatClock(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function sniffFormat(raw: string): ResolvedTranscriptFormat {
  const head = raw.slice(0, 2000);
  if (/^\uFEFF?WEBVTT/m.test(head)) return 'vtt';
  if (/-->/.test(head)) {
    // SubRip 用逗号做毫秒分隔，WebVTT 用点；无逗号且无 WEBVTT 头时仍按 srt 解析（兼容多数导出）
    return /-->/.test(head) && /\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(head) ? 'srt' : 'vtt';
  }
  const t = head.trimStart();
  if (t.startsWith('[') || t.startsWith('{')) return 'json';
  return 'text';
}

/** `00:00:01,000 --> 00:00:04,000( align:start)` → [start, end] */
function parseCueLine(line: string): { start: number; end: number } | null {
  const m = /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}|\d{1,2}:\d{2}:\d{2})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}|\d{1,2}:\d{2}:\d{2})/.exec(
    line,
  );
  if (!m) return null;
  return { start: parseTimestamp(m[1]), end: parseTimestamp(m[2]) };
}

function parseCues(raw: string, format: 'srt' | 'vtt'): Utterance[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: Utterance[] = [];
  let cur: { start: number; end: number; buf: string[] } | null = null;

  const flush = () => {
    if (!cur) return;
    const text = cur.buf.join(' ').replace(/<[^>]+>/g, '').trim();
    if (text) out.push({ index: out.length + 1, t_start: cur.start, t_end: cur.end, text });
    cur = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^WEBVTT/.test(trimmed) || /^NOTE\b/.test(trimmed) || /^STYLE\b/.test(trimmed)) continue;
    const cue = parseCueLine(trimmed);
    if (cue) {
      flush();
      cur = { start: cue.start, end: cue.end, buf: [] };
      continue;
    }
    // 纯数字行是 srt 序号，跳过
    if (!cur && /^\d+$/.test(trimmed) && format === 'srt') continue;
    if (cur) {
      cur.buf.push(trimmed);
    } else {
      // 无 cue 头的孤立文本：按估算时间追加
      out.push({
        index: out.length + 1,
        t_start: estimateStart(out),
        t_end: estimateStart(out) + Math.max(1, trimmed.length / CHARS_PER_SEC),
        text: trimmed,
      });
    }
  }
  flush();
  return out;
}

function estimateStart(list: Utterance[]): number {
  const last = list[list.length - 1];
  return last ? last.t_end + ESTIMATE_GAP_SEC : 0;
}

interface JsonSegmentLike {
  start?: number | string;
  end?: number | string;
  t_start?: number | string;
  t_end?: number | string;
  from?: number | string;
  to?: number | string;
  text?: string;
  content?: string;
}

function pickTime(v: number | string | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) return parseTimestamp(v);
  return fallback;
}

function parseJsonSegments(raw: string): Utterance[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `转写 JSON 解析失败：${(err as Error).message}`, 400);
  }
  let list: JsonSegmentLike[] | null = null;
  if (Array.isArray(data)) list = data as JsonSegmentLike[];
  else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of ['segments', 'utterances', 'transcript', 'items']) {
      if (Array.isArray(obj[key])) {
        list = obj[key] as JsonSegmentLike[];
        break;
      }
    }
    if (!list && typeof obj.text === 'string') {
      return parsePlainText(obj.text, false);
    }
  }
  if (!list) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      '转写 JSON 结构不支持：需为 [{start,end,text}] 或 {segments:[...]}',
      400,
    );
  }

  const out: Utterance[] = [];
  for (const seg of list) {
    const text = String(seg.text ?? seg.content ?? '').trim();
    if (!text) continue;
    const start = pickTime(seg.start ?? seg.t_start ?? seg.from, estimateStart(out));
    const end = pickTime(seg.end ?? seg.t_end ?? seg.to, start + Math.max(1, text.length / CHARS_PER_SEC));
    out.push({ index: out.length + 1, t_start: start, t_end: Math.max(start, end), text });
  }
  return out;
}

/** `[00:12] 文本` / `00:12:03 文本` / 纯文本 */
export function parsePlainText(raw: string, withTimestamps = true): Utterance[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: Utterance[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let start: number | null = null;
    let text = trimmed;
    if (withTimestamps) {
      const m = /^[\[（(]?(\d{1,2}:\d{2}(?::\d{2})?)[\]）)]?\s*[-–—:、]?\s*(.+)$/.exec(trimmed);
      if (m) {
        start = parseTimestamp(m[1]);
        text = m[2].trim();
      }
    }
    if (!text) continue;
    const dur = Math.max(1, text.length / CHARS_PER_SEC);
    const t0 = start ?? estimateStart(out);
    out.push({ index: out.length + 1, t_start: t0, t_end: t0 + dur, text });
  }
  return out;
}

export interface ParseOptions {
  format?: TranscriptFormat;
}

/**
 * 主入口：任意格式 → Utterance[]
 * 抛 ApiError(400) 的情形：内容为空、JSON 结构不支持。
 */
export function parseTranscript(raw: string, options: ParseOptions = {}): ParsedTranscript {
  const input = (raw ?? '').replace(/^\uFEFF/, '');
  if (!input.trim()) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '转写内容为空：transcript 不能为空', 400);
  }
  const format: ResolvedTranscriptFormat =
    !options.format || options.format === 'auto' ? sniffFormat(input) : options.format;

  let utterances: Utterance[];
  let timeEstimated = false;
  switch (format) {
    case 'srt':
    case 'vtt':
      utterances = parseCues(input, format);
      break;
    case 'json':
      utterances = parseJsonSegments(input);
      break;
    case 'text':
      utterances = parsePlainText(input, true);
      timeEstimated = !/^[\[（(]?\d{1,2}:\d{2}/m.test(input);
      break;
    default:
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `不支持的转写格式：${String(format)}`, 400);
  }

  if (!utterances.length) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '转写内容解析后没有任何有效句段', 400);
  }

  const charCount = utterances.reduce((n, u) => n + u.text.length, 0);
  const duration = utterances.reduce((max, u) => Math.max(max, u.t_end), 0);
  return {
    format,
    duration_sec: Number(duration.toFixed(1)),
    utterance_count: utterances.length,
    char_count: charCount,
    time_estimated: timeEstimated,
    utterances,
  };
}
