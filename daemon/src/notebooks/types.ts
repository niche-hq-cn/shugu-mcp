/**
 * P6 独立笔记本（DESIGN §7.1.1 D14）类型定义。
 *
 * 设计要点（不变量）：
 *  - 笔记本与书解耦：存于顶层 notebooks/，不属于任何 book 目录；
 *  - **存引用不存副本**：ref 块只记录 (kind,id)，源内容在读取/导出时实时解析；
 *  - 块模型复用 D13（SheetBlockType），仅新增一个 `ref` 块类型。
 *
 * 依赖方向：本文件只依赖 ../types.js，不依赖 store / resolver，避免循环引用。
 */
import type { Annotation, LooseSheet, SheetBlock, SheetBlockType, SheetSource } from '../types.js';

/** 引用目标类型：整条标注 / 整张活页纸 / 活页纸单块（DESIGN §7.1.1） */
export type NotebookRefKind = 'annotation' | 'sheet' | 'sheet_block';

/** ref 块里记录的最小引用信息——只存指针，不存内容 */
export interface NotebookRef {
  kind: NotebookRefKind;
  /** 目标对象 id：annotation_id / sheet_id / block_id */
  id: string;
}

/** 笔记本块类型 = D13 块类型 + ref */
export type NotebookBlockType = SheetBlockType | 'ref';

/**
 * 笔记本块。
 * 字段与 SheetBlock 保持一致（导出/渲染器可复用），仅在 type='ref' 时启用 ref 字段。
 */
export interface NotebookBlock extends Omit<SheetBlock, 'type'> {
  type: NotebookBlockType;
  /** 稳定块 id（ref 目标也可能是块，故服务端统一补全） */
  id: string;
  /** 仅 type='ref' 使用 */
  ref?: NotebookRef;
}

/** notebooks/<id>/notebook.json 落盘结构 */
export interface Notebook {
  id: string;
  /** 本名（最长 NB_TITLE_MAX） */
  title: string;
  /** 块数组，顺序即文档顺序 */
  blocks: NotebookBlock[];
  created_at: string;
  updated_at: string;
}

/** list_notebooks / 书架卡片用的摘要 */
export interface NotebookSummary {
  id: string;
  title: string;
  block_count: number;
  /** ref 块数量（书架「引用失效预警」的分母） */
  ref_count: number;
  updated_at: string;
  created_at: string;
}

/**
 * ref 解析状态。
 *  - ok      ：源仍存在，附带实时快照；
 *  - invalid ：源已删除/被改坏，前端渲染「已失效」占位（**不得静默消失**，DESIGN §7.1.1）。
 */
export type RefStatus = 'ok' | 'invalid';

export type RefInvalidReason =
  | 'ANNOTATION_NOT_FOUND'
  | 'SHEET_NOT_FOUND'
  | 'BLOCK_NOT_FOUND'
  | 'REF_MALFORMED';

/** 点击 ref 跳回原文所需的最小定位信息（前端据此拼 /web/index.html?book=..&page=..） */
export interface RefJump {
  book_id: string;
  page: number;
  annotation_id?: string;
  sheet_id?: string;
  block_id?: string;
}

/** ref 块的解析结果：实时快照 + 出处标签 */
export interface RefSnapshot {
  kind: NotebookRefKind;
  id: string;
  status: RefStatus;
  reason?: RefInvalidReason;
  /** 出处标签，如「P148 · 真题考点」「P12 · 活页纸 考点树」；失效时为「已失效」 */
  label: string;
  /** 源标题（书名 / 纸名），供导出与卡片展示 */
  title?: string;
  /** 纯文本快照（标注 quote / 活页纸渲染文本），供 Agent 直接读、前端兜底渲染 */
  text?: string;
  jump?: RefJump;
  /** 结构化快照（按 kind 取其一），Agent 需要细节时可读 */
  annotation?: Annotation;
  sheet?: LooseSheet;
  block?: SheetBlock;
  /** 源自身的来源描述（supplement 的出处、活页纸整纸来源） */
  source?: SheetSource | null;
}

/** get_notebook 的返回：笔记本本体 + 每个 ref 块的解析结果（key 为块 id） */
export interface NotebookResolved extends Notebook {
  refs: Record<string, RefSnapshot>;
  /** 失效 ref 的块 id 清单，前端据此高亮「引用失效预警」 */
  invalid_refs: string[];
}

/** create_notebook 入参 */
export interface CreateNotebookInput {
  title: string;
  /** 可选 id（缺省服务端生成 nb_<date>_<hex>） */
  id?: string;
  blocks?: unknown[];
  /** 内置模板：outline（纲要）/ mistakes（错题本）/ compare（易混清单） */
  template?: string | null;
}

/** update_notebook 入参：整文档替换式更新（与 update_loose_sheet 同构） */
export interface UpdateNotebookInput {
  title?: string;
  blocks?: unknown[];
}
