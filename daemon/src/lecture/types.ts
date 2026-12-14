/**
 * 书蛊 P4 —— 听课标记（lecture）链路共享类型
 *
 * 设计依据：DESIGN.md §7.4（标注模式 lecture）+ §12 P4
 *   输入 = 课堂录音转写 / 老师讲义
 *   处理 = 口语归一化 → 对齐课本
 *   输出 = 命中→打点（dot）；未命中→找最近相关段落写旁批（margin-note，附老师原话）
 *
 * 分层约定（改动时请只在对应层动刀）：
 *   transcript.ts  原始文本 → Utterance[]（带时间轴）
 *   normalize.ts   Utterance 文本 → 书面化文本（去填充词/口吃/元话语前缀）
 *   segment.ts     Utterance[] → LectureSentence[]（语义句，可溯源）
 *   align.ts       LectureSentence ↔ 课本句库（bigram Dice + 顺序先验）
 *   service.ts     plan（纯计算，可审）→ apply（落库，走密度闸门）
 */

/** 转写的最小单位：一条带时间轴的发言片段（秒） */
export interface Utterance {
  index: number;
  t_start: number;
  t_end: number;
  text: string;
}

export type TranscriptFormat = 'srt' | 'vtt' | 'json' | 'text' | 'auto';
export type ResolvedTranscriptFormat = Exclude<TranscriptFormat, 'auto'>;

export interface ParsedTranscript {
  format: ResolvedTranscriptFormat;
  duration_sec: number;
  utterance_count: number;
  char_count: number;
  /** 无时间轴输入（纯文本）时为 true，时间戳按语速估算，仅供参考 */
  time_estimated: boolean;
  utterances: Utterance[];
}

/** 归一化 + 切句后的「老师讲的一句话」 */
export interface LectureSentence {
  /** L0001 形式，plan 内稳定，用于 apply 时筛选 */
  id: string;
  t_start: number;
  t_end: number;
  /** 原始拼接文本（未归一化），用于人工复核 */
  raw: string;
  /** 书面化文本，参与对齐 */
  text: string;
  /** 溯源到 Utterance.index，便于回听核对 */
  utterances: number[];
  /** 非教学内容（纪律/点名/下课）时的跳过原因；有值则不对齐、不产标注 */
  skip?: string;
}

/** 课本侧句库条目：对齐与锚定的最小单位 */
export interface BookSentence {
  id: string;
  page: number;
  /** 全书 canonical 偏移（含换行符），可直接作为锚点 */
  char_start: number;
  char_end: number;
  text: string;
  /** 归一化字符二元组，用于 Dice 相似度 */
  grams: Set<string>;
}

export type AlignVerdict = 'hit' | 'weak' | 'miss';

export interface AlignResult {
  verdict: AlignVerdict;
  /** 综合分：0.6 × 覆盖率 + 0.4 × Dice */
  score: number;
  /** 次优候选分，用于判断"是否唯一命中" */
  runner_up: number;
  /** hit/weak 时有值 */
  book: BookSentence | null;
  /** 第二候选（仅在近似平局时给出，便于人工裁决） */
  runner_book?: BookSentence | null;
  ambiguous?: boolean;
}

/** 对齐产出的一条标注草案（尚未落库） */
export interface LectureDraft {
  sentence_id: string;
  verdict: 'hit' | 'weak';
  type: 'dot' | 'margin-note';
  /** 仅 type=dot 有值，固定 2（琥珀：课堂强调） */
  level?: 1 | 2 | 3;
  /** 落库引文（必须是课本原文连续片段） */
  quote: string;
  /** 引文所在页（提示用，落库仍由 daemon 解析坐标） */
  page_hint: number;
  /** 旁批正文；hit 时为空串（DESIGN：命中只打点，不塞旁批） */
  note: string;
  /** 来源：课堂录音 + 时间戳 */
  source: { title: string; page?: number | string } | null;
  score: number;
  t_start: number;
  t_end: number;
  /** 老师原话（归一化后），供人工抽检与旁批核对 */
  teacher_words: string;
}

/** 未命中（含弱相关的"没打到点"）的句子，进报告不落库 */
export interface LectureMiss {
  sentence_id: string;
  text: string;
  t_start: number;
  t_end: number;
  best_score: number;
  /** 最像的课本句页码，便于人工补标 */
  hint_page?: number;
  hint_quote?: string;
}

export interface LectureOptions {
  /** ≥ 该分判 hit（打点） */
  hit_min: number;
  /** ≥ 该分判 weak（写旁批）；不足则 miss */
  note_min: number;
  /** 旁批字数上限（D12：≤80 字） */
  max_note: number;
  /** 打点引文长度上限（add_annotation 上限 120） */
  max_quote: number;
  /** 只在本页区间内对齐（如只讲第 210-240 页）；缺省全书 */
  page_from?: number;
  page_to?: number;
  /** 每页最多产出多少条（与密度闸门配合，避免整批被拒） */
  max_marks_per_page: number;
  /** 近似平局阈值：最优与次优差小于此值视为 ambiguous */
  tie_epsilon: number;
  /** 是否过滤纪律/点名等非教学句，默认 true */
  skip_non_teaching: boolean;
  /** 来源标注里使用的名称，默认「课堂录音」 */
  source_title: string;
}

export const DEFAULT_LECTURE_OPTIONS: LectureOptions = {
  hit_min: 0.55,
  note_min: 0.3,
  max_note: 80,
  max_quote: 60,
  max_marks_per_page: 6,
  tie_epsilon: 0.03,
  skip_non_teaching: true,
  source_title: '课堂录音',
};

export interface LecturePlanStats {
  sentences_total: number;
  sentences_skipped: number;
  /** 参与对齐的句数 = total - skipped */
  sentences_aligned: number;
  matched_hit: number;
  matched_weak: number;
  missed: number;
  /** 对齐率 = hit / aligned（P4 验收线 ≥80%） */
  align_rate: number;
  duration_sec: number;
  /** 覆盖到的页码（升序） */
  pages: number[];
}

export interface LecturePlan {
  book_id: string;
  plan_id: string;
  created_at: string;
  transcript: {
    format: ResolvedTranscriptFormat;
    time_estimated: boolean;
    utterance_count: number;
    char_count: number;
  };
  options: LectureOptions;
  stats: LecturePlanStats;
  drafts: LectureDraft[];
  missed: LectureMiss[];
  skipped: Array<{ sentence_id: string; reason: string; text: string }>;
  /** 落库结果（apply 后回填） */
  applied?: {
    at: string;
    dry_run: boolean;
    created: number;
    rejected: number;
    density?: unknown;
  };
}
