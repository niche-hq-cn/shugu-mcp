/**
 * 笔记本编辑器封装（P6 前端）
 *
 * 只做三件事：把 daemon 块渲染成可编辑文档、把编辑结果还原成块、维护引用卡片快照。
 * 页面层（web/notebooks.js）不直接接触 ProseMirror。
 *
 * 注意：TipTap 3 的 setContent 第二参已改为 options 对象（emitUpdate），不要传布尔。
 */
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Placeholder from '@tiptap/extension-placeholder';
import { blocksToDoc, docToBlocks } from './blocks.js';
import { BlockIdAttr } from './block-id.js';
import { NotebookRefNode, RawBlockNode, refreshRefDom } from './ref-node.js';
// 活页纸 v2（B1）：表格进入可编辑态，不再退化为 rawBlock 原子节点
import { Table, TableRow, TableHeader, TableCell } from '@tiptap/extension-table';

export function createNotebookEditor({ element, blocks, refs, onJump, onUpdate }) {
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: { openOnClick: false },
      }),
      TaskList,
      TaskItem.configure({ nested: false }),
      Placeholder.configure({ placeholder: '在这里写笔记… 用工具栏插入标题、待办、引用块' }),
      BlockIdAttr, // 块 id 往返（P6 遗留①）：保存时带回 daemon 分配的 id
      NotebookRefNode,
      RawBlockNode,
      // 活页纸 v2（B1）：表格可编辑（单元格可直接改字），列宽由内容自适应，不做拖拽调宽
      Table.configure({ resizable: false, allowTableNodeSelection: true }),
      TableRow,
      TableHeader,
      TableCell,
    ],
    content: blocksToDoc(blocks),
    editorProps: { attributes: { class: 'nb-prose' } },
    onUpdate: ({ editor: ed }) => onUpdate?.(ed),
  });

  editor.storage.notebookRef.refs = refs || {};
  editor.storage.notebookRef.onJump = onJump || null;
  // NodeView 首次构建时快照可能还没到，这里补一次
  requestAnimationFrame(() => refreshRefDom(element, refs || {}));

  return {
    editor,
    /** 拉过新快照后刷新所有引用卡片 */
    setRefs(next) {
      editor.storage.notebookRef.refs = next || {};
      refreshRefDom(element, next || {});
    },
    /** 当前文档 → daemon 块数组 */
    getBlocks() {
      return docToBlocks(editor.getJSON());
    },
    /** 换一本笔记本 */
    load(nextBlocks, nextRefs) {
      editor.commands.setContent(blocksToDoc(nextBlocks), { emitUpdate: false });
      this.setRefs(nextRefs);
    },
    /**
     * 在光标处插入引用块。
     * 块 id 由前端先定（ref_<时间>_<随机>），并把抽屉里已取的预览快照挂上，
     * 这样插入当场就能看到内容；保存后由服务端快照覆盖为权威值。
     */
    insertRef(kind, id, preview) {
      const blockId = `ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      if (preview) {
        editor.storage.notebookRef.refs[blockId] = { kind, id, status: 'ok', ...preview };
      }
      editor.chain().focus().insertContent({ type: 'notebookRef', attrs: { kind, id, blockId } }).run();
      refreshRefDom(element, editor.storage.notebookRef.refs);
      return blockId;
    },
    destroy() {
      editor.destroy();
    },
  };
}
