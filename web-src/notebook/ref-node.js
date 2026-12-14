/**
 * TipTap 自定义节点：notebookRef（引用块）与 rawBlock（编辑器不支持的块占位）
 *
 * notebookRef：
 * - atom 节点，属性只有 { kind, id }，**只存引用不存副本**（D14 原则）；
 * - 展示内容来自 daemon 实时解析的 refs 快照（editor.storage.notebookRef.refs），
 *   因而源标注/活页纸一改，重新拉快照即可自动更新；
 * - 源被删除时快照 status=invalid，卡片渲染「已失效」占位并禁用跳转。
 */
import { Node, mergeAttributes } from '@tiptap/core';

export const REF_KIND_LABEL = { annotation: '标注', sheet: '活页纸', sheet_block: '活页纸块' };

/** 更新一本笔记里所有引用卡片的展示（refs 快照变化后调用） */
export function refreshRefDom(root, refs) {
  const map = refs || {};
  root.querySelectorAll('[data-nb-ref]').forEach((el) => {
    const blockId = el.getAttribute('data-nb-ref-id') || '';
    renderRefCard(el, map[blockId], blockId);
  });
}

function renderRefCard(el, snap, blockId) {
  const invalid = !snap || snap.status === 'invalid';
  el.classList.toggle('is-invalid', invalid);
  const kind = snap?.kind || el.getAttribute('data-nb-ref-kind') || '';
  const label = REF_KIND_LABEL[kind] || kind || '引用';
  el.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'nb-ref-head';
  const badge = document.createElement('span');
  badge.className = 'nb-ref-badge';
  badge.textContent = label;
  head.appendChild(badge);
  const meta = document.createElement('span');
  meta.className = 'nb-ref-meta';
  meta.textContent = invalid
    ? `已失效（${snap?.reason || '源已删除'}）`
    : [snap?.title, snap?.label].filter(Boolean).join(' · ');
  head.appendChild(meta);
  const jump = document.createElement('button');
  jump.type = 'button';
  jump.className = 'nb-ref-jump';
  jump.textContent = invalid ? '无锚点' : '跳回原文';
  jump.disabled = invalid || !snap?.jump;
  jump.dataset.jump = snap?.jump ? JSON.stringify(snap.jump) : '';
  head.appendChild(jump);
  el.appendChild(head);

  const body = document.createElement('div');
  body.className = 'nb-ref-body';
  body.textContent = invalid ? '源内容已被删除，此引用仅保留占位。' : snap?.text || '（源内容为空）';
  el.appendChild(body);

  el.setAttribute('data-nb-ref-id', blockId);
  el.setAttribute('data-nb-ref-kind', kind);
}

export const NotebookRefNode = Node.create({
  name: 'notebookRef',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      kind: { default: null },
      id: { default: null },
      // 块自身 id（加载时带入、保存时沿用），保持 refs 快照键稳定
      blockId: { default: null },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-nb-ref]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-nb-ref': '',
        'data-nb-ref-id': HTMLAttributes.blockId || '',
        'data-nb-ref-kind': HTMLAttributes.kind || '',
      }),
    ];
  },

  addNodeView() {
    return ({ node, editor }) => {
      const dom = document.createElement('div');
      dom.className = 'nb-ref-card';
      dom.setAttribute('data-nb-ref', '');
      // 快照以「块 id」为键（blockId），不是源对象 id
      const snap = editor.storage.notebookRef?.refs?.[node.attrs.blockId];
      renderRefCard(dom, snap, node.attrs.blockId || '');

      // 卡片内按钮不参与编辑器选区（mousedown 拦截），点击走宿主回调
      dom.addEventListener('mousedown', (e) => {
        if (e.target?.closest?.('button')) {
          e.preventDefault();
          e.stopPropagation();
        }
      });
      dom.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('.nb-ref-jump');
        if (!btn || btn.disabled) return;
        e.preventDefault();
        const jump = btn.dataset.jump ? JSON.parse(btn.dataset.jump) : null;
        editor.storage.notebookRef?.onJump?.(jump, node.attrs);
      });
      return { dom };
    };
  },

  addStorage() {
    return { refs: {}, onJump: null };
  },
});

export const RawBlockNode = Node.create({
  name: 'rawBlock',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return { payload: { default: '{}' } };
  },

  parseHTML() {
    return [{ tag: 'div[data-nb-raw]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-nb-raw': '' })];
  },

  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('div');
      dom.className = 'nb-raw-block';
      let type = '';
      let preview = '';
      try {
        const b = JSON.parse(node.attrs.payload || '{}');
        type = b.type || '';
        preview = JSON.stringify(b).slice(0, 120);
      } catch {
        preview = '（无法解析）';
      }
      dom.innerHTML = `<span class="nb-raw-badge">${type || '未知类型'}</span>
        <span class="nb-raw-hint">编辑器暂不支持此块，保存时原样保留</span>
        <code class="nb-raw-preview">${preview.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</code>`;
      return { dom };
    };
  },
});
