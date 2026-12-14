/**
 * 笔记本块 ↔ TipTap 文档 双向映射（P6 前端）
 *
 * 设计要点：
 * - 真源是 daemon 的 D13/D14 块模型（daemon/src/types.ts），TipTap 只是编辑器视图层；
 * - 不支持的块类型（table/image/audio/embed/latex）不进入可编辑内容，改为 `rawBlock` 原子节点
 *   原样携带 JSON，保存时原样还原 —— 保证「编辑器不认识的块」也不会被静默丢弃；
 * - **块 id 往返**（P6 遗留①修复）：可编辑块把 daemon 的 id 存进 attrs.blockId，
 *   保存时随 blocks 回传；daemon 侧再按「回传 id → 同位置 → 邻域」兜底对齐。
 *   这样常规编辑保存不再洗掉全部块 id，外部按 block_id 的书签得以存活；
 * - **空段落保留**（P6 遗留③修复）：编辑区里的空段落不再一律丢弃（用户在末尾敲
 *   Enter 留白、或在段落间留空行都是有效排版意图），仅对「连续空段落」做折叠上限，
 *   避免手滑连敲 Enter 攒出成片空块；全空文档仍不落库。
 */

/** 可编辑块类型（与 daemon VALID_BLOCK_TYPES 对齐，缺失项走 rawBlock 兜底） */
export const EDITABLE_TYPES = ['p', 'heading', 'list', 'task', 'quote', 'code', 'table'];

/** 仅渲染、不编辑的块类型 */
export const RAW_TYPES = ['image', 'audio', 'embed', 'latex'];

/** 连续空段落最多保留个数（超出折叠，防手滑连敲 Enter 攒空块） */
export const MAX_CONSECUTIVE_BLANKS = 2;

const textNode = (text) => (text ? [{ type: 'text', text: String(text) }] : []);

/** 把块 id 挂到节点 attrs（无 id 则原样返回，交给 daemon 分配） */
function withBlockId(node, b) {
  const id = b?.id;
  if (!id) return node;
  return { ...node, attrs: { ...(node.attrs || {}), blockId: String(id) } };
}

/** blocks[] → ProseMirror doc */
export function blocksToDoc(blocks) {
  const content = [];
  for (const b of blocks || []) {
    const node = blockToNode(b);
    if (node) content.push(node);
  }
  if (!content.length) content.push({ type: 'paragraph' });
  return { type: 'doc', content };
}

function blockToNode(b) {
  const type = String(b?.type || 'p');
  switch (type) {
    case 'p':
      return withBlockId({ type: 'paragraph', content: textNode(b.content) }, b);
    case 'heading': {
      const level = Math.min(Math.max(Number(b.level) || 1, 1), 3);
      return withBlockId({ type: 'heading', attrs: { level }, content: textNode(b.content) }, b);
    }
    case 'list': {
      const items = Array.isArray(b.items) ? b.items : [];
      return withBlockId(
        {
          type: b.ordered ? 'orderedList' : 'bulletList',
          content: items.map((it) => ({
            type: 'listItem',
            content: [{ type: 'paragraph', content: textNode(typeof it === 'string' ? it : it?.text) }],
          })),
        },
        b,
      );
    }
    case 'task': {
      const items = Array.isArray(b.items) ? b.items : [];
      return withBlockId(
        {
          type: 'taskList',
          content: items.map((it) => ({
            type: 'taskItem',
            attrs: { checked: Boolean(it?.checked) },
            content: [{ type: 'paragraph', content: textNode(typeof it === 'string' ? it : it?.text) }],
          })),
        },
        b,
      );
    }
    case 'quote':
      return withBlockId(
        { type: 'blockquote', content: [{ type: 'paragraph', content: textNode(b.content) }] },
        b,
      );
    case 'code':
      return withBlockId(
        { type: 'codeBlock', attrs: { language: b.lang || null }, content: textNode(b.content) },
        b,
      );
    case 'table': {
      // 活页纸 v2（B1）：表格走真实 table 节点，单元格可直接改字（不再退化为 rawBlock）
      const headers = Array.isArray(b.headers) ? b.headers : [];
      const rows = Array.isArray(b.rows) ? b.rows : [];
      const cell = (text, isHeader) => ({
        type: isHeader ? 'tableHeader' : 'tableCell',
        content: [{ type: 'paragraph', content: textNode(text) }],
      });
      const tr = (cells, isHeader) => ({
        type: 'tableRow',
        content: (Array.isArray(cells) ? cells : []).map((c) => cell(c, isHeader)),
      });
      const content = [];
      if (headers.length) content.push(tr(headers, true));
      for (const r of rows) content.push(tr(r, false));
      // table schema 要求至少一行一格，空表补一个占位单元格
      if (!content.length) content.push(tr([''], true));
      return withBlockId({ type: 'table', content }, b);
    }
    case 'ref': {
      const ref = b.ref || {};
      return {
        type: 'notebookRef',
        // blockId：块自身 id，保存时带回以保持 refs 快照键稳定（否则每次保存后卡片全部变「已失效」）
        attrs: { kind: String(ref.kind || ''), id: String(ref.id || ''), blockId: b.id || null },
      };
    }
    default:
      // 不认识的块：原样塞进 rawBlock，保存时还原
      return { type: 'rawBlock', attrs: { payload: JSON.stringify(b) } };
  }
}

/** 取节点内纯文本（递归） */
export function nodeText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  return (node.content || []).map(nodeText).join('');
}

/** ProseMirror doc → blocks[] */
export function docToBlocks(doc) {
  const out = [];
  let blankRun = 0;
  for (const node of doc?.content || []) {
    const block = nodeToBlock(node);
    if (!block) {
      blankRun = 0;
      continue;
    }
    const blank = block.type === 'p' && !block.content;
    if (blank) {
      blankRun += 1;
      if (blankRun > MAX_CONSECUTIVE_BLANKS) continue; // 超出上限的连续空段落折叠掉
    } else {
      blankRun = 0;
    }
    out.push(block);
  }
  // 全空文档（只有一个空段落）不落库，避免刷出空块
  if (out.every((b) => b.type === 'p' && !b.content)) return [];
  return out;
}

/** 从节点 attrs 取回块 id */
function idOf(node) {
  const id = node.attrs?.blockId;
  return id ? String(id) : undefined;
}

function nodeToBlock(node) {
  switch (node.type) {
    case 'paragraph': {
      const text = nodeText(node);
      // 空段落保留（遗留③）：content 留空串，daemon 侧允许 p 块无正文
      return text ? { type: 'p', content: text, id: idOf(node) } : { type: 'p', content: '', id: idOf(node) };
    }
    case 'heading':
      return {
        type: 'heading',
        level: Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 3),
        content: nodeText(node),
        id: idOf(node),
      };
    case 'bulletList':
    case 'orderedList':
      return {
        type: 'list',
        ordered: node.type === 'orderedList',
        items: (node.content || []).map((li) => nodeText(li)),
        id: idOf(node),
      };
    case 'taskList':
      return {
        type: 'task',
        items: (node.content || []).map((ti) => ({
          text: nodeText(ti),
          checked: Boolean(ti.attrs?.checked),
        })),
        id: idOf(node),
      };
    case 'blockquote': {
      const text = (node.content || []).map(nodeText).join('\n');
      return { type: 'quote', content: text, id: idOf(node) };
    }
    case 'codeBlock':
      return {
        type: 'code',
        content: nodeText(node),
        lang: node.attrs?.language || undefined,
        id: idOf(node),
      };
    case 'table': {
      // 活页纸 v2（B1）：table 节点还原为块；首行全为 tableHeader 时作为表头
      const rowNodes = node.content || [];
      const rows = rowNodes.map((tr) => (tr.content || []).map((cell) => nodeText(cell)));
      const first = rowNodes[0];
      const hasHeader = Boolean(
        first && (first.content || []).length && (first.content || []).every((c) => c.type === 'tableHeader'),
      );
      const headers = hasHeader ? rows.shift() || [] : [];
      return { type: 'table', headers, rows, id: idOf(node) };
    }
    case 'notebookRef': {
      const { kind, id, blockId } = node.attrs || {};
      if (!kind || !id) return null;
      const block = { type: 'ref', ref: { kind, id } };
      if (blockId) block.id = blockId; // 有则沿用（保持 refs 键稳定），无则交给 daemon 生成
      return block;
    }
    case 'rawBlock': {
      // 原样还原（含原 id）：daemon 侧会按 id 命中上一版，保持 raw 块 id 稳定
      try {
        return JSON.parse(node.attrs?.payload || 'null');
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}
