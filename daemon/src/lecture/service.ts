/**
 * P4 听课标记服务：plan（纯计算，可审）→ apply（落库，走密度闸门）
 *
 * 两阶段刻意分开，理由：
 *   1) 对齐必然有误差，主人需要先看「命中/旁批/未命中」三张清单再决定是否落库；
 *   2) plan 是纯函数产物，落盘后可复现、可 diff、可只落一部分（only=hit）。
 *
 * 落库一律 status=pending，进 P3 的审阅流（web 端可逐条采纳/驳回），
 * 不允许绕过 AGENT.md §7.1 的密度闸门。
 */
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { bookDir, exists, readJson, writeJsonAtomic } from '../store.js';
import { ApiError, ERROR_CODES } from '../types.js';
import type { AnnotationInput } from '../types.js';
import { AnnotationStore } from '../annotations.js';
import { BookService } from '../books.js';
import { alignSentence, buildBookSentenceIndex, pickQuote } from './align.js';
import { segmentUtterances } from './segment.js';
import { formatClock, parseTranscript } from './transcript.js';
import { DEFAULT_LECTURE_OPTIONS } from './types.js';
import type {
  LectureDraft,
  LectureMiss,
  LectureOptions,
  LecturePlan,
  LecturePlanStats,
  TranscriptFormat,
} from './types.js';

export interface LecturePlanRequest {
  /** 转写原文（srt/vtt/json/text 皆可，格式自动嗅探） */
  transcript: string;
  format?: TranscriptFormat;
  options?: Partial<LectureOptions>;
}

export interface LectureApplyRequest {
  plan_id: string;
  /** 只落哪一类：hit（仅打点）/ hit+weak（含旁批，默认）/ weak（仅旁批） */
  only?: 'hit' | 'hit+weak' | 'weak';
  /** 只预演不写盘 */
  dry_run?: boolean;
}

export interface LectureApplySummary {
  book_id: string;
  plan_id: string;
  dry_run: boolean;
  selected: number;
  created: number;
  rejected: number;
  /** 拒绝原因分布（错误码 → 条数），多为 DENSITY_EXCEEDED */
  rejected_by_code?: Record<string, number>;
  density?: unknown;
  samples: Array<{ id?: string; type: string; page: number; quote: string; note?: string; error?: string }>;
}

function nowIso(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function makePlanId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
    d.getMinutes(),
  )}${pad(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `lp_${stamp}_${rand}`;
}

/** 老师原话 → 旁批文本（D12：≤80 字，超长按句截断并加省略号） */
export function toNote(teacherWords: string, maxLen: number): string {
  const clean = teacherWords.replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= maxLen) return clean;
  const budget = maxLen - 1;
  let out = chars.slice(0, budget).join('');
  const lastStop = Math.max(out.lastIndexOf('，'), out.lastIndexOf('。'), out.lastIndexOf('；'));
  if (lastStop >= Math.floor(budget * 0.5)) out = out.slice(0, lastStop);
  return `${out}…`;
}

export class LectureService {
  constructor(
    private books: BookService,
    private annotations: AnnotationStore,
  ) {}

  private plansDir(bookId: string): string {
    return path.join(bookDir(bookId), 'lecture_plans');
  }

  private planFile(bookId: string, planId: string): string {
    if (!/^lp_[A-Za-z0-9_]{6,64}$/.test(planId)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 plan_id：${planId}`, 400);
    }
    return path.join(this.plansDir(bookId), `${planId}.json`);
  }

  /**
   * 阶段一：纯计算，不写一本书的标注。
   * 输出对齐统计 + 三张清单（drafts / missed / skipped），并把 plan 落盘供 apply 复用。
   */
  async plan(bookId: string, req: LecturePlanRequest): Promise<LecturePlan> {
    if (!req || typeof req.transcript !== 'string') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'transcript 必填（字符串）', 400);
    }
    const options: LectureOptions = { ...DEFAULT_LECTURE_OPTIONS, ...(req.options ?? {}) };
    if (options.hit_min <= options.note_min) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `阈值非法：hit_min(${options.hit_min}) 必须大于 note_min(${options.note_min})`,
        400,
      );
    }

    const parsed = parseTranscript(req.transcript, { format: req.format });
    const sentences = segmentUtterances(parsed.utterances, {
      skip_non_teaching: options.skip_non_teaching,
    });
    if (!sentences.length) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '转写内容切句后为空，无法对齐', 400);
    }

    const { meta, textmap } = await this.books.getBook(bookId);
    const index = buildBookSentenceIndex(textmap, {
      page_from: options.page_from,
      page_to: options.page_to,
    });

    const drafts: LectureDraft[] = [];
    const missed: LectureMiss[] = [];
    const skipped: Array<{ sentence_id: string; reason: string; text: string }> = [];
    const marksPerPage = new Map<number, number>();
    let hintPage: number | undefined;
    let hitCount = 0;
    let weakCount = 0;
    // 连续未命中后释放页序先验：课堂跳到新章节（或本次合成的课本回卷）时，旧 hint 会把整段拖偏（P4 45min 实测 recall 84%→回卷段丢失）
    let missStreak = 0;
    const HINT_RELEASE_STREAK = 3;

    for (const sentence of sentences) {
      if (sentence.skip) {
        skipped.push({ sentence_id: sentence.id, reason: sentence.skip, text: sentence.raw });
        continue;
      }
      if (missStreak >= HINT_RELEASE_STREAK) hintPage = undefined;
      const aligned = alignSentence(sentence.text, index, {
        hit_min: options.hit_min,
        note_min: options.note_min,
        tie_epsilon: options.tie_epsilon,
        hint_page: hintPage,
      });

      if (aligned.verdict === 'miss' || !aligned.book) {
        missStreak++;
        missed.push({
          sentence_id: sentence.id,
          text: sentence.text,
          t_start: sentence.t_start,
          t_end: sentence.t_end,
          best_score: aligned.score,
          hint_page: aligned.runner_book?.page,
          hint_quote: aligned.runner_book ? pickQuote(aligned.runner_book, 40) : undefined,
        });
        continue;
      }

      const page = aligned.book.page;
      // 每页标注预算：超预算的命中降级为未命中，避免整批被密度闸门拒收
      const used = marksPerPage.get(page) ?? 0;
      if (used >= options.max_marks_per_page) {
        missStreak = 0; // 这是有效命中，只是被页面预算挡下，不释放页序先验
        missed.push({
          sentence_id: sentence.id,
          text: sentence.text,
          t_start: sentence.t_start,
          t_end: sentence.t_end,
          best_score: aligned.score,
          hint_page: page,
          hint_quote: pickQuote(aligned.book, 40),
        });
        continue;
      }

      const clock = formatClock(sentence.t_start);
      if (aligned.verdict === 'hit') {
        hitCount++;
        marksPerPage.set(page, used + 1);
        drafts.push({
          sentence_id: sentence.id,
          verdict: 'hit',
          type: 'dot',
          level: 2,
          quote: pickQuote(aligned.book, options.max_quote, 'whole'),
          page_hint: page,
          note: '', // DESIGN §7.4：命中只打点，不塞旁批
          source: { title: options.source_title, page: clock },
          score: aligned.score,
          t_start: sentence.t_start,
          t_end: sentence.t_end,
          teacher_words: sentence.text,
        });
      } else {
        weakCount++;
        marksPerPage.set(page, used + 1);
        drafts.push({
          sentence_id: sentence.id,
          verdict: 'weak',
          type: 'margin-note',
          quote: pickQuote(aligned.book, options.max_quote, 'head'),
          page_hint: page,
          note: toNote(sentence.text, options.max_note),
          source: { title: options.source_title, page: clock },
          score: aligned.score,
          t_start: sentence.t_start,
          t_end: sentence.t_end,
          teacher_words: sentence.text,
        });
      }
      hintPage = page;
      missStreak = 0;
    }

    const alignedSentences = sentences.length - skipped.length;
    const stats: LecturePlanStats = {
      sentences_total: sentences.length,
      sentences_skipped: skipped.length,
      sentences_aligned: alignedSentences,
      matched_hit: hitCount,
      matched_weak: weakCount,
      missed: missed.length,
      align_rate: alignedSentences ? Number((hitCount / alignedSentences).toFixed(4)) : 0,
      duration_sec: parsed.duration_sec,
      pages: [...new Set(drafts.map((d) => d.page_hint))].sort((a, b) => a - b),
    };

    const plan: LecturePlan = {
      book_id: bookId,
      plan_id: makePlanId(),
      created_at: nowIso(),
      transcript: {
        format: parsed.format,
        time_estimated: parsed.time_estimated,
        utterance_count: parsed.utterance_count,
        char_count: parsed.char_count,
      },
      options,
      stats,
      drafts,
      missed,
      skipped,
    };

    await writeJsonAtomic(this.planFile(bookId, plan.plan_id), plan);
    return plan;
  }

  /** 阶段二：把 plan 里的草案落库（默认走密度闸门，默认 pending） */
  async apply(bookId: string, req: LectureApplyRequest): Promise<LectureApplySummary> {
    if (!req?.plan_id) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'plan_id 必填（由 lecture_plan 返回）', 400);
    }
    const file = this.planFile(bookId, req.plan_id);
    if (!(await exists(file))) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `听课方案不存在或已过期：${req.plan_id}`, 404, {
        plan_id: req.plan_id,
      });
    }
    const plan = await readJson<LecturePlan>(file);
    const only = req.only ?? 'hit+weak';
    if (!['hit', 'hit+weak', 'weak'].includes(only)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `only 只能是 hit / hit+weak / weak`, 400);
    }
    const selected = plan.drafts.filter((d) =>
      only === 'hit+weak' ? true : only === 'hit' ? d.verdict === 'hit' : d.verdict === 'weak',
    );
    if (!selected.length) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `方案内没有符合 only=${only} 的草案`, 400);
    }

    const dryRun = req.dry_run === true;
    const inputs: AnnotationInput[] = selected.map((d) => ({
      book_id: bookId,
      quote: d.quote,
      page: d.page_hint,
      type: d.type,
      ...(d.type === 'dot' ? { level: d.level ?? 2 } : {}),
      ...(d.note ? { note: d.note } : {}),
      mode: 'lecture',
      source: d.source,
      status: 'pending',
      author: { kind: 'agent', name: 'lecture-aligner' },
    }));

    const result = await this.annotations.addMany(bookId, inputs, { dryRun });
    const created = result.results.filter((r) => r.ok).length;
    const rejected = result.results.length - created;

    // 拒绝样本优先展示：Agent 需要看到"为什么没写进去"（多为密度闸门），而不是清一色成功项
    const paired = result.results.map((r, i) => ({ r, i }));
    const picked = [
      ...paired.filter((x) => !x.r.ok).slice(0, 8),
      ...paired.filter((x) => x.r.ok).slice(0, 4),
    ];
    const samples = picked.map(({ r, i }) => ({
      id: r.annotation?.id,
      type: selected[i]?.type ?? 'unknown',
      page: selected[i]?.page_hint ?? 0,
      quote: selected[i]?.quote ?? '',
      note: selected[i]?.note || undefined,
      error: r.ok ? undefined : r.error?.message,
    }));
    const rejected_by_code: Record<string, number> = {};
    for (const r of result.results) {
      if (r.ok) continue;
      const code = r.error?.code ?? 'UNKNOWN';
      rejected_by_code[code] = (rejected_by_code[code] ?? 0) + 1;
    }

    if (!dryRun) {
      plan.applied = {
        at: nowIso(),
        dry_run: false,
        created,
        rejected,
        density: result.density ?? null,
      };
      await writeJsonAtomic(file, plan);
    }

    return {
      book_id: bookId,
      plan_id: req.plan_id,
      dry_run: dryRun,
      selected: selected.length,
      created,
      rejected,
      rejected_by_code,
      density: result.density,
      samples,
    };
  }

  /** 列出历史听课方案（按创建时间倒序） */
  async listPlans(bookId: string): Promise<Record<string, unknown>> {
    await this.books.getBook(bookId); // 校验 book 存在
    const dir = this.plansDir(bookId);
    if (!(await exists(dir))) return { book_id: bookId, total: 0, plans: [] };
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
    const plans: Array<Record<string, unknown>> = [];
    for (const name of names.slice(-40)) {
      try {
        const p = await readJson<LecturePlan>(path.join(dir, name));
        plans.push({
          plan_id: p.plan_id,
          created_at: p.created_at,
          duration_sec: p.stats?.duration_sec ?? 0,
          align_rate: p.stats?.align_rate ?? 0,
          hit: p.stats?.matched_hit ?? 0,
          weak: p.stats?.matched_weak ?? 0,
          missed: p.stats?.missed ?? 0,
          applied: p.applied ?? null,
        });
      } catch {
        /* 跳过损坏方案 */
      }
    }
    plans.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return { book_id: bookId, total: plans.length, plans };
  }

  /**
   * plan 的对外摘要：完整 plan 可能有数百条草案，直接回给 Agent 会爆 token。
   * 默认只回统计 + 前 sampleLimit 条草案 + 前 8 条未命中。
   */
  summarize(plan: LecturePlan, sampleLimit = 24): Record<string, unknown> {
    return {
      book_id: plan.book_id,
      plan_id: plan.plan_id,
      created_at: plan.created_at,
      transcript: plan.transcript,
      options: plan.options,
      stats: plan.stats,
      drafts: plan.drafts.slice(0, sampleLimit),
      drafts_truncated: Math.max(0, plan.drafts.length - sampleLimit),
      missed_sample: plan.missed.slice(0, 8),
      skipped_sample: plan.skipped.slice(0, 8),
      next: `确认后调用 lecture_apply(book_id="${plan.book_id}", plan_id="${plan.plan_id}") 落库（默认 hit+weak，dry_run 可预演）`,
    };
  }
}
