/**
 * P6 独立笔记本（D14）引用解析器。
 *
 * 核心约束（DESIGN §7.1.1）：**存引用不存副本**。
 *  - 每次读取/导出笔记本时，ref 块按 (kind,id) 现查源对象，取「实时快照」；
 *  - 源被删除时不抛错、不静默消失，而是返回 status='invalid' + 明确原因，
 *    由前端渲染「已失效」占位；
 *  - 快照中带 jump 字段（book_id + page + 目标 id），供前端点击跳回原文锚点。
 *
 * 依赖方向：refs.ts → annotations / sheets / books（只读，不写任何存储）。
 */
import type { AnnotationStore } from '../annotations.js';
import type { BookService } from '../books.js';
import type { SheetStore } from '../sheets/store.js';
import { ApiError } from '../types.js';
import type { AnnotationMode, LooseSheet, SheetBlock } from '../types.js';
import type { NotebookRef, RefInvalidReason, RefSnapshot } from './types.js';

/** 标注模式的中文标签（出处标签用，DESIGN §7.1.1 示例「P148 · 真题考点」） */
const MODE_LABEL: Record<AnnotationMode, string> = {
  'self-study': '自学标注',
  lecture: '听课标记',
  exam: '真题考点',
  supplement: '补充资料',
};

/** 纯文本快照：把块压成一行，供 Agent 直接读 / 前端兜底渲染 */
export function blockText(block: SheetBlock): string {
  const joinItems = (items: unknown): string => {
    if (!Array.isArray(items)) return '';
    return items
      .map((it) => {
        if (typeof it === 'string') return it;
        if (it && typeof it === 'object') {
          const rec = it as Record<string, unknown>;
          const box = rec.checked ? '[x] ' : '[ ] ';
          return `${rec.checked === undefined ? '' : box}${String(rec.text ?? '')}`;
        }
        return '';
      })
      .filter(Boolean)
      .join('；');
  };
  switch (block.type) {
    case 'list':
    case 'task':
      return joinItems(block.items);
    case 'table': {
      const head = (block.headers ?? []).join(' | ');
      const rows = (block.rows ?? []).map((r) => r.join(' | ')).join('\n');
      return [head, rows].filter(Boolean).join('\n');
    }
    case 'image':
    case 'audio':
    case 'embed':
      return block.caption || block.src || '';
    default:
      return block.content ?? '';
  }
}

/** 整张活页纸的纯文本快照 */
export function sheetText(sheet: LooseSheet): string {
  return sheet.blocks
    .map((b) => blockText(b))
    .filter((t) => t && t.trim())
    .join('\n');
}

/**
 * 引用解析器：唯一职责是把 (kind,id) 解析成 RefSnapshot。
 * 无缓存——笔记本读取频率低，实时性优先（源一改就必须看到新快照，验收项②）。
 */
export class RefResolver {
  constructor(
    private books: BookService,
    private annotations: AnnotationStore,
    private sheets: SheetStore,
  ) {}

  async resolve(ref: NotebookRef): Promise<RefSnapshot> {
    if (ref.kind === 'annotation') return this.resolveAnnotation(ref.id);
    if (ref.kind === 'sheet') return this.resolveSheet(ref.id);
    return this.resolveSheetBlock(ref.id);
  }

  /** 批量解析（顺序执行：本地 IO 为主，避免并发读同一 annotations.json 的抖动） */
  async resolveMany(refs: Array<{ blockId: string; ref: NotebookRef }>): Promise<Record<string, RefSnapshot>> {
    const out: Record<string, RefSnapshot> = {};
    for (const item of refs) {
      out[item.blockId] = await this.resolve(item.ref);
    }
    return out;
  }

  private invalid(
    kind: NotebookRef['kind'],
    id: string,
    reason: RefInvalidReason,
  ): RefSnapshot {
    return {
      kind,
      id,
      status: 'invalid',
      reason,
      label: '已失效',
      text: `引用源已不存在（${reason}），原内容不可恢复显示`,
    };
  }

  private async resolveAnnotation(id: string): Promise<RefSnapshot> {
    let found: { bookId: string; ann: import('../types.js').Annotation };
    try {
      found = await this.annotations.find(id);
    } catch (err) {
      // ANNOTATION_NOT_FOUND（404）→ 失效占位；其余异常（IO 损坏等）也应占位而非让整本打不开
      const code = err instanceof ApiError ? err.code : '';
      return this.invalid('annotation', id, code === 'ANNOTATION_NOT_FOUND' ? 'ANNOTATION_NOT_FOUND' : 'ANNOTATION_NOT_FOUND');
    }
    const { bookId, ann } = found;
    const page = ann.anchor?.page ?? 0;
    const modeLabel = MODE_LABEL[ann.mode] ?? ann.mode;
    let bookTitle: string | undefined;
    try {
      const info = await this.books.getBookInfo(bookId);
      bookTitle = typeof info.title === 'string' ? info.title : undefined;
    } catch {
      /* 书目录损坏也不影响引用本身可用 */
    }
    return {
      kind: 'annotation',
      id,
      status: 'ok',
      label: page ? `P${page} · ${modeLabel}` : modeLabel,
      title: bookTitle,
      text: [ann.anchor?.quote ?? '', ann.note ?? ''].filter(Boolean).join('\n'),
      source: ann.source ?? null,
      jump: { book_id: bookId, page, annotation_id: id },
      annotation: ann,
    };
  }

  private async resolveSheet(id: string): Promise<RefSnapshot> {
    let found: { bookId: string; sheet: LooseSheet };
    try {
      found = await this.sheets.getById(id);
    } catch {
      return this.invalid('sheet', id, 'SHEET_NOT_FOUND');
    }
    const { bookId, sheet } = found;
    const paperName = sheet.title?.trim() || `活页纸 P${sheet.page}`;
    return {
      kind: 'sheet',
      id,
      status: 'ok',
      label: `P${sheet.page} · ${sheet.template ? templateLabel(sheet.template) : paperName}`,
      title: paperName,
      text: sheetText(sheet),
      source: sheet.source ?? null,
      jump: { book_id: bookId, page: sheet.page, sheet_id: id },
      sheet,
    };
  }

  /**
   * 活页纸单块引用：ref 只存块 id，需跨书扫描定位所在纸。
   * 书本数量与纸张数量都是本地小规模（几十本/每本几十张），全量扫描成本可忽略；
   * 命中后返回块快照 + 所属纸的跳转信息。
   */
  private async resolveSheetBlock(blockId: string): Promise<RefSnapshot> {
    const books = await this.books.listBooks();
    for (const book of books) {
      const bookId = String(book.book_id ?? '');
      if (!bookId) continue;
      let list: { sheets: LooseSheet[] };
      try {
        list = await this.sheets.list(bookId);
      } catch {
        continue;
      }
      for (const sheet of list.sheets) {
        const block = sheet.blocks.find((b) => b.id === blockId);
        if (!block) continue;
        const paperName = sheet.title?.trim() || `活页纸 P${sheet.page}`;
        return {
          kind: 'sheet_block',
          id: blockId,
          status: 'ok',
          label: `P${sheet.page} · ${paperName}`,
          title: paperName,
          text: blockText(block),
          source: block.source ?? sheet.source ?? null,
          jump: { book_id: bookId, page: sheet.page, sheet_id: sheet.id, block_id: blockId },
          sheet,
          block,
        };
      }
    }
    return this.invalid('sheet_block', blockId, 'BLOCK_NOT_FOUND');
  }
}

/** 活页纸模板中文标签（与 web/sheets.js 的 TEMPLATE_LABEL 保持一致） */
export function templateLabel(template: string): string {
  const map: Record<string, string> = {
    tree: '考点树',
    qa: '问答',
    compare: '对比表',
    flow: '流程',
    timeline: '时间轴',
    cards: '卡片',
    blank: '白纸',
  };
  return map[template] ?? template;
}
