/**
 * P6 笔记本前端入口：esbuild 打包为 web/vendor/notebook-editor.js（IIFE，挂到 window.ShuguNotebook）
 */
import { createNotebookEditor } from './editor.js';
import { blocksToDoc, docToBlocks, nodeText } from './blocks.js';
import { REF_KIND_LABEL, refreshRefDom } from './ref-node.js';

const api = { createNotebookEditor, blocksToDoc, docToBlocks, nodeText, REF_KIND_LABEL, refreshRefDom };
window.ShuguNotebook = api;
export default api;
