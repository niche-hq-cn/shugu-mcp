/**
 * P4 听课标记 barrel（对外只暴露服务与类型，内部层按需直接引用）
 */
export { LectureService, toNote } from './service.js';
export type { LectureApplyRequest, LectureApplySummary, LecturePlanRequest } from './service.js';
export { parseTranscript, formatClock } from './transcript.js';
export { normalizeUtterance, stripMetaPrefix, classifyNonTeaching } from './normalize.js';
export { segmentUtterances } from './segment.js';
export { alignSentence, buildBookSentenceIndex, gramsOf, pickQuote } from './align.js';
export { DEFAULT_LECTURE_OPTIONS } from './types.js';
export type {
  AlignResult,
  BookSentence,
  LectureDraft,
  LectureMiss,
  LectureOptions,
  LecturePlan,
  LecturePlanStats,
  LectureSentence,
  ParsedTranscript,
  TranscriptFormat,
  Utterance,
} from './types.js';
