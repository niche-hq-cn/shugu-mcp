/**
 * P6 独立笔记本（D14）校验层。
 *
 * 职责：入参校验 + 规范化，**不触碰磁盘**（写盘纪律见 store.ts）。
 * 与 sheets/limits.ts 的关系：复用其块类型集与单块字数上限常量，
 * 但笔记本的块数上限更大（NB_MAX_BLOCKS），因此不复用 normalizeBlocks
 * （后者内置 30 块活页纸软上限，会在笔记本场景误报）。
 */
import { ApiError, ERROR_CODES } from '../types.js';
import type { SheetBlock } from '../types.js';
import { BLOCK_MAX_CHARS, VALID_BLOCK_TYPES, makeBlockId } from '../sheets/limits.js';
import type {
  NotebookBlock,
  NotebookBlockType,
  NotebookRef,
  NotebookRefKind,
  UpdateNotebookInput,
} from './types.js';

/** 本名长度上限 */
export const NB_TITLE_MAX = 60;
/** 单本块数上限（软限制：超出仅告警，不拒绝，便于长文档） */
export const NB_MAX_BLOCKS = 300;
/** ref 目标 id 长度上限（防脏数据/注入超长串） */
export const NB_REF_ID_MAX = 120;
/** 引用目标类型白名单 */
export const VALID_REF_KINDS: readonly NotebookRefKind[] = ['annotation', 'sheet', 'sheet_block'];
/** 内置模板（create_notebook 的 template 参数） */
export const NB_BUILTIN_TEMPLATES = ['outline', 'mistakes', 'compare'] as const;

function bad(message: string, details?: unknown): never {
  throw new ApiError(ERROR_CODES.VALIDATION_ERROR, message, 400, details);
}

/** 本名校验：去空白 + 长度上限 */
export function normalizeTitle(raw: unknown): string {
  const title = String(raw ?? '').trim();
  if (!title) bad('title 不能为空');
  if (title.length > NB_TITLE_MAX) bad(`title 最长 ${NB_TITLE_MAX} 字（当前 ${title.length}）`);
  return title;
}

/**
 * 笔记本 id 校验 / 生成。
 * - 显式 id：仅允许 [a-zA-Z0-9_-]{1,64}（同时是目录名，必须防路径穿越）；
 * - 缺省：nb_<yyyymmdd>_<4hex>
 */
export function normalizeNotebookId(raw: unknown): string {
  const id = String(raw ?? '').trim();
  if (!id) {
    const d = new Date();
    const date = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const hex = Math.random().toString(16).slice(2, 6);
    return `nb_${date}_${hex}`;
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    bad('notebook_id 只允许字母、数字、下划线与连字符，且 ≤64 字符', { id });
  }
  return id;
}

/** ref 校验：kind 白名单 + id 非空非超长 */
export function normalizeRef(raw: unknown): NotebookRef {
  if (!raw || typeof raw !== 'object') bad('ref 必须是对象 {kind,id}');
  const obj = raw as Record<string, unknown>;
  const kind = String(obj.kind ?? '').trim() as NotebookRefKind;
  if (!VALID_REF_KINDS.includes(kind)) {
    bad(`ref.kind 必须是 ${VALID_REF_KINDS.join('/')}`, { kind: obj.kind });
  }
  const id = String(obj.id ?? '').trim();
  if (!id) bad('ref.id 不能为空');
  if (id.length > NB_REF_ID_MAX) bad(`ref.id 最长 ${NB_REF_ID_MAX} 字符`);
  return { kind, id };
}

/**
 * 块数组规范化。
 * - ref 块：校验 ref，content 丢弃（引用块不自带正文）；
 * - 普通块：type 必须在 D13 块类型集内，content 超 BLOCK_MAX_CHARS 报错；
 * - 所有块补齐稳定 id（前端/Agent 都可省略）。
 * 返回 warnings 供路由层透传（不阻断写入）。
 */
export function normalizeNotebookBlocks(raw: unknown): { blocks: NotebookBlock[]; warnings: string[] } {
  if (!Array.isArray(raw)) bad('blocks 必须是数组');
  const warnings: string[] = [];
  if (raw.length > NB_MAX_BLOCKS) {
    warnings.push(`块数 ${raw.length} 超过建议上限 ${NB_MAX_BLOCKS}，渲染/导出会变慢，建议拆分`);
  }
  const seen = new Set<string>();
  const blocks: NotebookBlock[] = raw.map((item, index) => {
    if (!item || typeof item !== 'object') bad(`blocks[${index}] 必须是对象`);
    const src = item as Record<string, unknown>;
    const type = String(src.type ?? '').trim() as NotebookBlockType;
    if (!type) bad(`blocks[${index}].type 不能为空`);

    let id = String(src.id ?? '').trim();
    if (!id) id = type === 'ref' ? `ref_${index}_${Math.random().toString(16).slice(2, 8)}` : makeBlockId(index);
    if (seen.has(id)) bad(`块 id 重复：${id}`, { block_id: id });
    seen.add(id);

    if (type === 'ref') {
      const ref = normalizeRef(src.ref);
      return { id, type, ref };
    }

    if (!VALID_BLOCK_TYPES.has(type as SheetBlock['type'])) {
      bad(`blocks[${index}].type 非法：${type}（允许 ${[...VALID_BLOCK_TYPES].join('/')}/ref）`);
    }
    const content = src.content === undefined || src.content === null ? undefined : String(src.content);
    if (content !== undefined && content.length > BLOCK_MAX_CHARS) {
      bad(`blocks[${index}] 正文 ${content.length} 字超过 ${BLOCK_MAX_CHARS} 字上限（D13/D12 精炼原则）`);
    }
    // 透传其余 D13 字段（level/items/headers/rows/src/lang/caption/source/assets）
    const block = { ...(src as unknown as SheetBlock), type: type as SheetBlock['type'], id } as NotebookBlock;
    if (content === undefined) delete (block as { content?: string }).content;
    else block.content = content;
    delete (block as { ref?: NotebookRef }).ref;
    return block;
  });
  return { blocks, warnings };
}

/** update_notebook 补丁校验：只校验出现的字段 */
export function normalizeUpdatePatch(raw: unknown): UpdateNotebookInput {
  if (!raw || typeof raw !== 'object') bad('patch 必须是对象');
  const src = raw as Record<string, unknown>;
  const patch: UpdateNotebookInput = {};
  if (src.title !== undefined) patch.title = normalizeTitle(src.title);
  if (src.blocks !== undefined) {
    // 具体规范化由调用方（store）执行，便于把 warnings 一并带回
    if (!Array.isArray(src.blocks)) bad('blocks 必须是数组');
    patch.blocks = src.blocks;
  }
  if (patch.title === undefined && patch.blocks === undefined) {
    bad('patch 至少包含 title 或 blocks 之一');
  }
  return patch;
}

/**
 * 内置模板的初始块。
 * 只给骨架，具体内容留给 Agent/用户填（D12 精炼原则：模板不写废话）。
 */
export function templateBlocks(template: string | null | undefined, title: string): NotebookBlock[] {
  const name = String(template ?? '').trim();
  if (!name) return [];
  if (!(NB_BUILTIN_TEMPLATES as readonly string[]).includes(name)) {
    bad(`template 必须是 ${NB_BUILTIN_TEMPLATES.join('/')} 或留空`, { template: name });
  }
  const stamp = (i: number) => `tpl_${i}_${Math.random().toString(16).slice(2, 8)}`;
  if (name === 'outline') {
    return [
      { id: stamp(1), type: 'heading', level: 1, content: title },
      { id: stamp(2), type: 'heading', level: 2, content: '一、必背考点' },
      { id: stamp(3), type: 'list', content: '', items: [''], ordered: true },
      { id: stamp(4), type: 'heading', level: 2, content: '二、易错辨析' },
      { id: stamp(5), type: 'p', content: '' },
    ];
  }
  if (name === 'mistakes') {
    return [
      { id: stamp(1), type: 'heading', level: 1, content: title },
      { id: stamp(2), type: 'table', headers: ['错题', '错因', '正解'] },
      { id: stamp(3), type: 'heading', level: 2, content: '待追问' },
      { id: stamp(4), type: 'task', items: [{ text: '回看对应课本页码', checked: false }] },
    ];
  }
  // compare：易混清单
  return [
    { id: stamp(1), type: 'heading', level: 1, content: title },
    { id: stamp(2), type: 'table', headers: ['概念 A', '概念 B', '区分要点'] },
    { id: stamp(3), type: 'quote', content: '区别一句话说清：', source: { title: '自记' } },
  ];
}
