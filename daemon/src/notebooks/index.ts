/**
 * P6 独立笔记本（D14）barrel。
 * 对外只暴露 NotebookService / NotebookStore 与校验常量，内部实现按需直接引用。
 */
export { NotebookService } from './service.js';
export { NotebookStore, NOTEBOOK_FILE, NOTEBOOK_VERSION, collectRefs, summarize } from './store.js';
export { RefResolver, blockText, sheetText, templateLabel } from './refs.js';
export {
  NB_BUILTIN_TEMPLATES,
  NB_MAX_BLOCKS,
  NB_REF_ID_MAX,
  NB_TITLE_MAX,
  VALID_REF_KINDS,
  normalizeNotebookBlocks,
  normalizeNotebookId,
  normalizeRef,
  normalizeTitle,
  normalizeUpdatePatch,
  templateBlocks,
} from './limits.js';
export { renderBlockMd, renderNotebookMd, renderRefMd } from './markdown.js';
export { alignBlockIds, dedupeBlockIds } from './ids.js';
export type {
  CreateNotebookInput,
  Notebook,
  NotebookBlock,
  NotebookBlockType,
  NotebookRef,
  NotebookRefKind,
  NotebookResolved,
  NotebookSummary,
  RefInvalidReason,
  RefJump,
  RefSnapshot,
  RefStatus,
  UpdateNotebookInput,
} from './types.js';
