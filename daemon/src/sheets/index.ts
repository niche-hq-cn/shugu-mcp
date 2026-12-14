/**
 * P5 活页纸（D13）barrel
 * 对外只暴露 SheetStore 与校验层公共工具，内部实现按需直接引用。
 */
export { SheetStore } from './store.js';
export type { SheetListResult, SheetWriteResult } from './store.js';
export {
  ASSET_EXTS,
  ASSET_MAX_MB,
  BLOCK_MAX_CHARS,
  BUILTIN_TEMPLATES,
  PAGE_MAX_SHEETS,
  SHEET_MAX_BLOCKS,
  VALID_BLOCK_TYPES,
  assertPageLimit,
  collectAssets,
  makeBlockId,
  normalizeBlock,
  normalizeBlocks,
  normalizePageNumber,
  normalizeSource,
  normalizeTemplate,
} from './limits.js';
export type { NormalizedBlocks } from './limits.js';
export { exportAssetsHint, rebaseAssetsForExport, renderBlock, renderPageSheets, renderSheet, sourceLine } from './markdown.js';
