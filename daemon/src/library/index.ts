/**
 * P7 书架（D15）barrel：对外只暴露 LibraryService 与类型/常量。
 */
export { LibraryService } from './service.js';
export type { ListLibraryInput, RemoveInput, SearchLibraryInput } from './service.js';
export { LibraryStore, defaultWorkspace } from './workspace.js';
export { LIBRARY_KINDS, itemKey, parseItemKey } from './types.js';
export type {
  LibraryCard,
  LibraryKind,
  LibrarySearchHit,
  LibraryStats,
  TrashEntry,
  WorkspaceFile,
  WorkspaceGroup,
  WorkspaceItem,
  WorkspacePatch,
} from './types.js';
