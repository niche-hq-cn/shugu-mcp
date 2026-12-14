/**
 * P5 RAG 域出口（补充卡外部资料检索）
 */
export { RagService } from './service.js';
export { searchHttp } from './http.js';
export { searchShelf } from './shelf.js';
export type {
  RagAnchor,
  RagHit,
  RagProvider,
  RagProviderStatus,
  RagSearchInput,
  RagSearchResult,
  RagSource,
} from './types.js';
