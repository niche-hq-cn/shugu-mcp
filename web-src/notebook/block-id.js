/**
 * TipTap 全局属性扩展：块 id 往返（P6 遗留①前端侧）
 *
 * 为什么需要它：
 * 保存走 `update_notebook` 整本覆盖，历史上前端**不回传块 id**，daemon 每次
 * 都重新生成 → 每保存一次所有块 id 全变，外部按 block_id 的书签失效。
 *
 * 做法：给所有可编辑的块级节点挂一个 `blockId` 属性，
 * - parseHTML 读 `data-block-id`（复制粘贴时也能带上，daemon 侧会去重兜底）；
 * - renderHTML 回写 `data-block-id`，便于调试与外部脚本定位；
 * - 默认 null，新块由 daemon 对齐阶段分配。
 *
 * 注意：rawBlock / notebookRef 自带 blockId 语义，不在此扩展范围内。
 */
import { Extension } from '@tiptap/core';

/** 需要挂块 id 的节点类型（与 blocks.js 的 EDITABLE_TYPES 映射后的 TipTap 名一致） */
export const BLOCK_ID_NODES = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'taskList',
  'blockquote',
  'codeBlock',
];

export const BlockIdAttr = Extension.create({
  name: 'blockIdAttr',

  addGlobalAttributes() {
    return [
      {
        types: BLOCK_ID_NODES,
        attributes: {
          blockId: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element) => element.getAttribute('data-block-id') || null,
            renderHTML: (attributes) =>
              attributes.blockId ? { 'data-block-id': String(attributes.blockId) } : {},
          },
        },
      },
    ];
  },
});
