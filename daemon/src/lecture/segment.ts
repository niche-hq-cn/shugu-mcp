/**
 * P4 切句层：Utterance[]（ASR 的时间片段）→ LectureSentence[]（语义句）
 *
 * 为什么要独立成层：ASR 的分段是按停顿切的，一句话常被切成 2~3 段，也可能一段含两句。
 * 直接拿 Utterance 去对齐课本必然打不满分，所以先按标点重组为「语义句」，再对齐。
 *
 * 切分规则：
 *   硬断：。！？；…!?;  （含其后的收尾引号/括号）
 *   软断：，、, 且当前累计长度 ≥ softLen（默认 26 字）
 *   保底：单句长度 ≥ hardLen（默认 56 字）时，即使只有逗号也断
 *   太短（< minLen，默认 6 字）并入前句；无前句则挂到下一句前缀
 */
import { normalizeUtterance } from './normalize.js';
import type { LectureSentence, Utterance } from './types.js';

const BREAK_HARD = new Set(['。', '！', '？', '；', '…', '!', '?', ';', '\n']);
const BREAK_SOFT = new Set(['，', '、', ',']);
const CLOSERS = new Set(['”', '’', '"', "'", '）', ')', '】', '」', '』', '》']);

export interface SegmentOptions {
  /** 过短句并入前句的阈值（字符数） */
  min_len?: number;
  /** 逗号处允许断句的最小长度 */
  soft_len?: number;
  /** 强制断句长度（即使没有标点） */
  hard_len?: number;
  /** 是否过滤纪律/点名等非教学句 */
  skip_non_teaching?: boolean;
  /** 无标点 ASR 的补断：相邻 utterance 间隔达到该秒数时断句（默认 1.0） */
  gap_break_sec?: number;
  /** 触发 gap 补断的最小累计长度（默认 10 字），避免把短片段切碎 */
  gap_min_len?: number;
}

interface RawSentence {
  text: string;
  raw: string;
  t_start: number;
  t_end: number;
  utterances: number[];
  meta_reason?: string;
  removed: string[];
}

/** 字符数（按 Unicode 码位，中文一字=1） */
function len(s: string): number {
  return Array.from(s).length;
}

/**
 * 把若干 Utterance 按标点重组为语义句。
 * 时间轴取「首个命中的 utterance.t_start → 最后一个命中的 utterance.t_end」。
 */
export function segmentUtterances(utterances: Utterance[], options: SegmentOptions = {}): LectureSentence[] {
  const minLen = options.min_len ?? 6;
  const softLen = options.soft_len ?? 26;
  const hardLen = options.hard_len ?? 56;
  const skipNonTeaching = options.skip_non_teaching !== false;
  const gapSec = options.gap_break_sec ?? 1.0;
  const gapMinLen = options.gap_min_len ?? 10;

  const rawSentences: RawSentence[] = [];
  let buf: string[] = [];
  let rawBuf: string[] = [];
  let bufStart = 0;
  let bufEnd = 0;
  let bufUtterances: number[] = [];
  let bufRemoved: string[] = [];

  const resetBuf = () => {
    buf = [];
    rawBuf = [];
    bufUtterances = [];
    bufRemoved = [];
    bufStart = 0;
    bufEnd = 0;
  };

  const flush = () => {
    const text = buf.join('').trim();
    if (!text) {
      resetBuf();
      return;
    }
    rawSentences.push({
      text,
      raw: rawBuf.join('').trim(),
      t_start: bufStart,
      t_end: Math.max(bufStart, bufEnd),
      utterances: [...new Set(bufUtterances)],
      removed: [...new Set(bufRemoved)],
    });
    resetBuf();
  };

  for (const utt of utterances) {
    // 无标点 ASR 的补断：上一段已攒够长度且与本段有明显停顿 → 视为句界
    if (buf.length && len(buf.join('')) >= gapMinLen && utt.t_start - bufEnd >= gapSec) {
      flush();
    }
    const norm = normalizeUtterance(utt.text, { skipNonTeaching });
    if (norm.meta_reason) {
      // 非教学句整句跳过：先结算当前 buffer，再单独记为 skip 条目
      flush();
      rawSentences.push({
        text: '',
        raw: utt.text,
        t_start: utt.t_start,
        t_end: utt.t_end,
        utterances: [utt.index],
        meta_reason: norm.meta_reason,
        removed: [],
      });
      continue;
    }
    const text = norm.text;
    if (!text) {
      // 纯元话语（如「好，我们来看下一页」）—— 无信息量，跳过并留痕
      continue;
    }
    if (!buf.length) {
      bufStart = utt.t_start;
    }
    bufEnd = utt.t_end;
    bufUtterances.push(utt.index);
    if (norm.removed.length) bufRemoved.push(...norm.removed);

    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      buf.push(ch);
      rawBuf.push(ch);
      const curLen = len(buf.join(''));

      let doBreak = false;
      if (BREAK_HARD.has(ch)) doBreak = true;
      else if (BREAK_SOFT.has(ch) && curLen >= softLen) doBreak = true;
      else if (curLen >= hardLen && !BREAK_SOFT.has(ch)) doBreak = true;

      if (doBreak) {
        // 吸收紧跟的收尾引号/括号
        while (i + 1 < chars.length && CLOSERS.has(chars[i + 1])) {
          i++;
          buf.push(chars[i]);
          rawBuf.push(chars[i]);
        }
        flush();
      }
    }
  }
  flush();

  // 短句合并 + 生成稳定 ID
  const merged: RawSentence[] = [];
  for (const s of rawSentences) {
    if (s.meta_reason) {
      merged.push(s);
      continue;
    }
    const prev = merged[merged.length - 1];
    if (len(s.text) < minLen && prev && !prev.meta_reason && len(prev.text) + len(s.text) <= hardLen + 10) {
      prev.text += s.text;
      prev.raw += s.raw;
      prev.t_end = Math.max(prev.t_end, s.t_end);
      prev.utterances = [...new Set([...prev.utterances, ...s.utterances])];
      prev.removed.push(...s.removed);
      continue;
    }
    merged.push(s);
  }

  const out: LectureSentence[] = [];
  let seq = 0;
  for (const s of merged) {
    seq++;
    const id = `L${String(seq).padStart(4, '0')}`;
    if (s.meta_reason) {
      out.push({
        id,
        t_start: s.t_start,
        t_end: s.t_end,
        raw: s.raw,
        text: s.raw,
        utterances: s.utterances,
        skip: s.meta_reason,
      });
      continue;
    }
    out.push({
      id,
      t_start: s.t_start,
      t_end: s.t_end,
      raw: s.raw,
      text: s.text,
      utterances: s.utterances,
    });
  }
  return out;
}
