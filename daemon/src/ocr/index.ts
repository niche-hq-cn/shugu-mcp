/**
 * OCR 通道统一出口（DESIGN.md §11 / 方案 C）
 *
 * 上层（cli/ocr.ts、importer.ts）只从这里取能力，不直接依赖具体引擎文件，
 * 这样后续加第三个引擎（Tesseract / 云端 API）时不必改调用点。
 */
export type {
  OcrPageMeta,
  OcrPageStat,
  OcrRawLine,
  OcrRawPage,
  OcrRawWord,
  OcrStats,
} from './types.js';

export { buildOcrTextMap } from './builder.js';

export {
  looksLikeAbbyyXml,
  looksLikeHocr,
  parseAbbyyXml,
  parseAbbyyXmlPages,
  splitMultiPageXml,
} from './abbyy.js';
export type { ParseAbbyyOptions } from './abbyy.js';

export {
  WINOCR_ENGINE_ID,
  WINOCR_SCRIPT,
  detectWinOcr,
  hasLang,
  normalizeWinOcrEngine,
  parseWinOcrJson,
  recognizePageWithWinOcr,
} from './winocr.js';
export type { WinOcrRunOptions } from './winocr.js';

export { detectOcrEngines, probePdfPages, runOcrPipeline, writeOcrOutputs } from './pipeline.js';
export type {
  OcrEngineKind,
  OcrPipelineOptions,
  OcrProgress,
  RasterMeta,
  RunOcrOptions,
  RunOcrResult,
} from './pipeline.js';
