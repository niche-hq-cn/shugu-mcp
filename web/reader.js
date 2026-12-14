/**
 * 书蛊 · 浏览器阅读器（P1）
 *
 * 职责：PDF.js 渲染书页 + 按 TextMap 实测 bbox 叠加标注 overlay + WS 实时接收 Agent 标注。
 * 铁律：
 *   1) 字符盒坐标只从 textmap.json 读，任何位置都由 bbox × viewportScale 得出，禁止算术推算（D5）；
 *   2) 锚（页面上）与内容（悬浮卡/侧栏）分离，页面像素不动（D7）；
 *   3) 打点三级：L1 灰小 Ø3 / L2 琥珀中 Ø5 / L3 红大 Ø7，点悬于字下不遮笔画（D4）。
 */
import * as pdfjsLib from '/vendor/pdfjs/build/pdf.mjs';
import { initSheetLayer, loadSheets, handleSheetEvent, createSheetOnPage } from './sheets.js';
// P1 文本层：把 textmap 字符盒子渲染成透明可选中 span，提供字符级选区与精确锚点。
import { mountTextLayer, syncTextLayer, clearTextLayer, readSelection, readRange } from './textlayer.js';
// 快捷标注：预设（QuickPreset/QuickProfile）存 localStorage，Shift 拖选 / Shift 双击 / 数字键按预设落标注。
import {
  loadProfile as loadQuickProfile,
  activePreset as activeQuickPreset,
  presetByHotkey as quickPresetByHotkey,
  mountQuickPanel,
} from './quickmarks.js';
// P3 教学程度标注渲染层：box 矢量框（SVG 层）+ 1:N 贴纸（DOM 层）。
// 模块内自带 rAF 合并 / 节点 key 复用 / layoutCache[page] / 禁放区增量维护（spec §17.3），
// 本文件只负责喂数据与接点击，渲染细节不在此展开。
import {
  mountTeachingLayer,
  scheduleTeachingDraw,
  flushTeachingDraw,
  resetTeachingLayer,
  setTeachingCallbacks,
  teachingStats,
} from './teaching-render.js';
// P5 教学程度标注交互层：框选创建 / 选中编辑 / 拖动钉住 / 删除撤销 / 快捷键（spec §10）。
// 本模块只改数据与调 API，渲染仍由 teaching-render.js 承担，避免两处各画一套而打架。
import {
  mountTeachingInteract,
  dispose as disposeTeachingInteract,
  enterBoxMode,
  openStickerEditor,
  teachingPopoverSection,
  bindTeachingPopoverSection,
} from './teaching-interact.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/build/pdf.worker.mjs';

const el = (id) => document.getElementById(id);

// 打点视觉语法（D16-D19）：颜色/形状/逐字尺寸来自标注 style，无 style 时按 level 回退。
// 与 daemon/src/dotstyle.ts 保持同一套常量（色板 hex、基准直径、level 回退表）。
const DOT_PALETTE = {
  deepblue: '#1A3A6B',
  red: '#B4232A',
  green: '#1F6B4A',
  purple: '#6B3FA0',
  amber: '#D99A0B',
  gray: '#9EA6B3',
};
const DOT_BASE_DIAMETER = { 1: 4, 2: 5, 3: 6, 4: 8, 5: 10 };
// 形状用内联 clip-path（规格 §5）：三角=异类辨析，五角星=本页最高优先级
const DOT_CLIP = {
  triangle: 'polygon(50% 0,100% 100%,0 100%)',
  star: 'polygon(50% 0%,61% 35%,98% 35%,68% 57%,79% 91%,50% 70%,21% 91%,32% 57%,2% 35%,39% 35%)',
};
const LEVEL_DOT_STYLE = {
  1: { color: 'gray', shape: 'circle', size: 2, graded: true },
  2: { color: 'deepblue', shape: 'circle', size: 3, graded: true },
  3: { color: 'red', shape: 'circle', size: 5, graded: true },
};

/** 解析一条标注的有效打点样式（style 优先，缺字段按 level 回退） */
function resolveDotStyle(ann) {
  const lv = [1, 2, 3].includes(Number(ann?.level)) ? Number(ann.level) : 2;
  const fb = LEVEL_DOT_STYLE[lv];
  const st = ann?.style ?? {};
  return {
    level: lv,
    color: st.color ?? fb.color,
    shape: ['circle', 'triangle', 'star'].includes(st.shape) ? st.shape : fb.shape,
    size: DOT_BASE_DIAMETER[st.size] ? st.size : fb.size,
    graded: st.graded === undefined ? fb.graded : st.graded !== false,
    charSizes: Array.isArray(st.charSizes) ? st.charSizes : [],
    charColors: Array.isArray(st.charColors) ? st.charColors : [],
  };
}

/** 色名或 #RRGGBB → CSS 颜色 */
function dotColorCss(color, fallback) {
  if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)) return color;
  return DOT_PALETTE[color] ?? DOT_PALETTE[fallback] ?? DOT_PALETTE.deepblue;
}

/**
 * 本页那一段在逐字符样式数组里的起始下标。
 * charSizes/charColors 按整条引文顺序排列，跨页时需按各段引文长度累加偏移。
 */
function dotCharOffset(ann, page) {
  const spans = Array.isArray(ann?.anchor?.spans) ? ann.anchor.spans : [];
  if (!spans.length) return 0;
  let off = 0;
  for (const seg of spans) {
    if (Number(seg.page) === Number(page)) return off;
    off += Array.from(String(seg.quote ?? '').replace(/[\r\n]/g, '')).length;
  }
  return 0;
}

const MODE_LABEL = {
  'self-study': '自学',
  lecture: '听课',
  exam: '真题',
  supplement: '补充',
};
const TYPE_LABEL = {
  dot: '打点',
  highlight: '荧光',
  underline: '划线',
  wavy: '波浪',
  strike: '删除线',
  'margin-note': '旁批',
  symbol: '符号',
  bracket: '括线',
  supplement: '补充',
};

const state = {
  books: [],
  bookId: null,
  pdf: null,
  numPages: 0,
  page: 1,
  fit: true, // 自动缩放（fitMode 决定按页还是按宽）
  fitMode: 'page', // 'page' 整页完整可见 | 'width' 按宽度铺满
  scale: 1,
  fitScale: 1,
  fitWidthScale: 1,
  fitPageScale: 1,
  manualScale: 1.2,
  pageMap: new Map(),
  annotations: [],
  showCharBoxes: false,
  ready: false,
  renderToken: 0,
  renderTask: null, // 当前 pdf.js RenderTask，用于并发渲染前取消
  wsConnected: false,
  shelfOpen: false,
  uploading: 0,
  renderedAt: Object.create(null),
  renderLog: Object.create(null), // 跨页保留的渲染时刻记录（供延迟验收读取）
  lastLatencyMs: null,
  charBoxRenders: 0,
  annRenders: 0,
  toc: [], // 目录树（GET /books/:id/toc 归一化后的结果）
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showBoot(text, isError = false) {
  const boot = el('boot');
  boot.textContent = text;
  boot.hidden = false;
  boot.classList.toggle('err', isError);
}

function hideBoot() {
  el('boot').hidden = true;
}

function setConn(on, text) {
  state.wsConnected = on;
  el('conn').dataset.on = on ? '1' : '0';
  el('conn-text').textContent = text;
}

/** bbox（pt，PDF 左上原点）→ CSS px */
function toPx(box, scale) {
  return {
    x: box[0] * scale,
    y: box[1] * scale,
    w: (box[2] - box[0]) * scale,
    h: (box[3] - box[1]) * scale,
  };
}

/** 把逐字 bbox 按行聚类成行矩形（荧光/划线/波浪/删除线用） */
function groupRows(boxes) {
  const rows = [];
  for (const b of boxes) {
    const mid = (b[1] + b[3]) / 2;
    let row = rows.find((r) => mid >= r.top - 0.5 && mid <= r.bottom + 0.5);
    if (!row) {
      row = { top: b[1], bottom: b[3], left: b[0], right: b[2] };
      rows.push(row);
      continue;
    }
    row.top = Math.min(row.top, b[1]);
    row.bottom = Math.max(row.bottom, b[3]);
    row.left = Math.min(row.left, b[0]);
    row.right = Math.max(row.right, b[2]);
  }
  return rows.sort((a, b) => a.top - b.top);
}

/* ------------------------------------------------------------------ */
/* 载入                                                                */
/* ------------------------------------------------------------------ */

async function loadBooks() {
  const res = await fetch('/books').then((r) => r.json());
  state.books = res.books ?? [];
  const select = el('book-select');
  select.innerHTML = '';
  for (const b of state.books) {
    const opt = document.createElement('option');
    opt.value = b.book_id;
    opt.textContent = `${b.title ?? b.book_id}（${b.pages ?? '?'} 页）`;
    select.appendChild(opt);
  }
  if (state.bookId) select.value = state.bookId;
  renderShelf();
}

async function openBook(bookId, page = 1) {
  state.bookId = bookId;
  state.ready = false;
  if (el('book-select').value !== bookId) el('book-select').value = bookId;
  showBoot('正在载入书籍与 TextMap…');

  const [tm, ann, toc] = await Promise.all([
    fetch(`/books/${encodeURIComponent(bookId)}/textmap`).then((r) => r.json()),
    fetch(`/books/${encodeURIComponent(bookId)}/annotations`).then((r) => r.json()),
    // 目录：与正文/标注并行拉取；失败不阻塞开书，退化为空目录
    fetch(`/books/${encodeURIComponent(bookId)}/toc`)
      .then((r) => (r.ok ? r.json() : { toc: [] }))
      .catch(() => ({ toc: [] })),
  ]);

  state.toc = normalizeToc(toc?.toc ?? []);

  state.pageMap = new Map((tm.pages ?? []).map((p) => [p.page, p]));
  state.annotations = (ann.annotations?.annotations ?? []).slice();
  state.renderedAt = Object.create(null);
  // P3：换书必须清空教学标注层的节点池/布局缓存/禁放区，否则两本书的页号与坐标会互相串
  resetTeachingLayer();
  mountTeachingLayer(el('page-wrap'));
  // P5：清掉框选 / 选中 / 删除撤销 / 贴纸编辑器等瞬时态，避免把上一本书的 annId 带进来
  disposeTeachingInteract();

  state.pdf = await pdfjsLib.getDocument({
    url: `/books/${encodeURIComponent(bookId)}/book.pdf`,
    cMapUrl: '/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
  }).promise;
  state.numPages = state.pdf.numPages;
  el('page-total').textContent = String(state.numPages);

  renderToc();
  await goToPage(Math.min(Math.max(1, page), state.numPages));
  state.ready = true;
  hideBoot();
}

/* ------------------------------------------------------------------ */
/* 左侧目录面板                                                        */
/* 数据源：GET /books/:id/toc → { book_id, title, toc:[{title,page,   */
/*         level,children?}] }；只在 openBook 时随书加载。             */
/* ------------------------------------------------------------------ */

/** 存展开/折叠状态的节点 key 集合（key 为渲染时的索引路径） */
const tocCollapsed = new Set();

/**
 * 归一化目录树：补齐 level（缺省按嵌套深度）、page 转数字、children 递归。
 * page 为 null 表示该条无跳转目标（仅有层级意义的容器节点）。
 */
function normalizeToc(nodes, depth = 1, path = '') {
  const list = Array.isArray(nodes) ? nodes : [];
  const out = [];
  list.forEach((node, i) => {
    if (!node || typeof node !== 'object') return;
    const key = path ? `${path}.${i}` : String(i);
    const levelNum = Number(node.level);
    const level = Number.isFinite(levelNum) && levelNum > 0 ? levelNum : depth;
    const pageNum = Number(node.page);
    out.push({
      key,
      title: String(node.title ?? '（未命名）'),
      page: Number.isFinite(pageNum) && pageNum > 0 ? Math.round(pageNum) : null,
      level,
      children: normalizeToc(node.children, level + 1, key),
    });
  });
  return out;
}

/**
 * 目录条目的标题语义分级（仅用于渲染层视觉区分，不改 level 与树结构）。
 * part「第X篇」/ chapter「第X章」/ section「第X节」/ item 数字编号 1.1、1.1.1
 * / misc 无编号条目（封面、前言、目录、附录、参考文献、索引等）。
 */
const TOC_PART_RE = /^第[〇零一二三四五六七八九十百千万两\d]+[篇部]/;
const TOC_CHAPTER_RE = /^第[〇零一二三四五六七八九十百千万两\d]+章/;
const TOC_SECTION_RE = /^第[〇零一二三四五六七八九十百千万两\d]+节/;
const TOC_NUMBERED_RE = /^\d+(?:[.．]\d+)+/;

function classifyTocTier(title) {
  const text = String(title ?? '').replace(/^[\s\u3000·、,，.]+/, '');
  if (TOC_PART_RE.test(text)) return 'part';
  if (TOC_CHAPTER_RE.test(text)) return 'chapter';
  if (TOC_SECTION_RE.test(text)) return 'section';
  if (TOC_NUMBERED_RE.test(text)) return 'item';
  return 'misc';
}

function countToc(nodes) {
  return (nodes ?? []).reduce((n, node) => n + 1 + countToc(node.children), 0);
}

function renderToc() {
  const list = el('toc-list');
  const count = el('toc-count');
  const foot = el('toc-foot');
  if (!list) return;

  const total = countToc(state.toc);
  if (count) count.textContent = String(total);
  list.innerHTML = '';

  if (!total) {
    const empty = document.createElement('p');
    empty.className = 'toc-empty';
    empty.textContent = state.bookId
      ? '本书暂无目录（PDF 未提供书签大纲），可用顶栏页码框直接跳页。'
      : '尚未打开书籍。';
    list.appendChild(empty);
    if (foot) foot.textContent = state.bookId ? '无目录数据' : '—';
    return;
  }

  list.appendChild(buildTocTree(state.toc));
  if (foot) foot.textContent = '点击条目跳页 · 三角展开/折叠';
  updateTocActive();
}

function buildTocTree(nodes, ctx = { first: true }) {
  const frag = document.createDocumentFragment();
  for (const node of nodes) {
    const box = document.createElement('div');
    box.className = 'toc-node';
    box.dataset.key = node.key;
    if (tocCollapsed.has(node.key)) box.classList.add('collapsed');

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'toc-row';
    row.dataset.key = node.key;
    // 标题语义分级：只影响视觉，不改 level 与树结构
    const tier = classifyTocTier(node.title);
    row.dataset.tier = tier;
    row.classList.add(`tier-${tier}`);
    if (tier === 'part' && !ctx.first) row.classList.add('rule-top');
    ctx.first = false;
    // 按 level 缩进（每级 10px），避免与 children 容器叠加缩进
    row.style.paddingLeft = `${4 + Math.max(0, node.level - 1) * 10}px`;
    if (node.page) {
      row.dataset.page = String(node.page);
      row.title = `${node.title} · 第 ${node.page} 页`;
    }

    const caret = document.createElement('span');
    caret.className = 'toc-caret';
    if (node.children.length) {
      caret.textContent = box.classList.contains('collapsed') ? '▸' : '▾';
      caret.title = '展开/折叠';
      caret.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleTocNode(node.key);
      });
    } else {
      caret.hidden = true;
    }

    const title = document.createElement('span');
    title.className = 'toc-title';
    title.textContent = node.title;

    const pageLabel = document.createElement('span');
    pageLabel.className = 'toc-page';
    pageLabel.textContent = node.page ? `P${node.page}` : '';

    row.append(caret, title, pageLabel);
    row.addEventListener('click', () => {
      if (node.page) goToPage(node.page);
    });
    box.appendChild(row);

    if (node.children.length) {
      const kids = document.createElement('div');
      kids.className = 'toc-children';
      kids.appendChild(buildTocTree(node.children, ctx));
      box.appendChild(kids);
    }
    frag.appendChild(box);
  }
  return frag;
}

function toggleTocNode(key) {
  const box = document.querySelector(`#toc-list .toc-node[data-key="${key}"]`);
  if (!box) return;
  const collapsed = box.classList.toggle('collapsed');
  if (collapsed) tocCollapsed.add(key);
  else tocCollapsed.delete(key);
  const caret = box.querySelector(':scope > .toc-row > .toc-caret');
  if (caret) caret.textContent = collapsed ? '▸' : '▾';
}

/** 目录条目的嵌套深度（用于同页多条目时取最深的一条） */
function tocRowDepth(row) {
  let depth = 0;
  let node = row.parentElement;
  while (node && !node.classList.contains('toc-list')) {
    if (node.classList.contains('toc-node')) depth += 1;
    node = node.parentElement;
  }
  return depth;
}

/**
 * 当前页高亮：取 page ≤ state.page 且页号最大的条目（同页取层级最深者），
 * 自动展开其祖先并把条目光滑滚到面板可视区内。
 */
function updateTocActive() {
  const list = el('toc-list');
  if (!list) return;
  const rows = Array.from(list.querySelectorAll('.toc-row[data-page]'));
  if (!rows.length) return;

  let best = null;
  let bestPage = -1;
  let bestDepth = -1;
  for (const row of rows) {
    const page = Number(row.dataset.page);
    if (!Number.isFinite(page) || page > state.page) continue;
    const depth = tocRowDepth(row);
    if (page > bestPage || (page === bestPage && depth > bestDepth)) {
      best = row;
      bestPage = page;
      bestDepth = depth;
    }
  }

  for (const row of rows) row.classList.toggle('active', row === best);
  if (!best) return;

  // 展开折叠中的祖先，保证高亮条目可见
  let node = best.parentElement;
  while (node && !node.classList.contains('toc-list')) {
    if (node.classList.contains('toc-node') && node.classList.contains('collapsed')) {
      node.classList.remove('collapsed');
      tocCollapsed.delete(node.dataset.key);
      const caret = node.querySelector(':scope > .toc-row > .toc-caret');
      if (caret) caret.textContent = '▾';
    }
    node = node.parentElement;
  }

  // 仅在面板内滚动，避免带动页面
  const listRect = list.getBoundingClientRect();
  const rowRect = best.getBoundingClientRect();
  if (rowRect.top < listRect.top + 4) {
    list.scrollTop -= listRect.top + 4 - rowRect.top;
  } else if (rowRect.bottom > listRect.bottom - 4) {
    list.scrollTop += rowRect.bottom - (listRect.bottom - 4);
  }
}

function toggleTocPanel() {
  const panel = el('toc-panel');
  const toggle = el('toc-toggle');
  if (!panel) return;
  const collapsed = panel.classList.toggle('collapsed');
  if (toggle) toggle.title = collapsed ? '展开目录（T）' : '收起目录（T）';
  if (state.ready) renderPage();
}

/* ------------------------------------------------------------------ */
/* 书架（书本管理与导入入口）                                          */
/* ------------------------------------------------------------------ */

function openShelf() {
  state.shelfOpen = true;
  el('shelf').hidden = false;
  renderShelf();
}

function closeShelf() {
  state.shelfOpen = false;
  el('shelf').hidden = true;
}

function renderShelf() {
  const grid = el('shelf-grid');
  const empty = el('shelf-empty');
  const count = el('shelf-count');
  if (!grid) return;

  const books = state.books ?? [];
  count.textContent = `${books.length} 本`;
  grid.innerHTML = '';
  empty.hidden = books.length > 0;

  for (const b of books) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'book-card';
    if (b.book_id === state.bookId) card.classList.add('current');
    card.dataset.bookId = b.book_id;
    card.innerHTML = `
      <div class="book-cover"><span class="cover-title">${esc(b.title ?? b.book_id)}</span></div>
      <div class="book-meta">
        <span class="book-name">${esc(b.title ?? b.book_id)}</span>
        <span class="book-sub">${b.pages ?? '?'} 页${b.has_textmap ? '' : ' · 缺 TextMap'}</span>
      </div>
    `;
    card.addEventListener('click', () => {
      closeShelf();
      openBook(b.book_id, 1).catch((err) => showBoot(`载入失败：${err.message}`, true));
    });
    grid.appendChild(card);
  }
}

function shelfProgress(text, isError = false) {
  const bar = el('shelf-progress');
  bar.hidden = !text;
  bar.textContent = text ?? '';
  bar.classList.toggle('err', Boolean(isError));
}

/** 从文件名推一个可读标题 */
function titleFromFileName(name) {
  return String(name ?? '').replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').trim() || '未命名书本';
}

/** 单个 PDF 上传导入：文件二进制直接 POST，服务端负责落盘 + TextMap 生成 */
async function uploadOne(file) {
  const url = new URL('/admin/upload', location.origin);
  url.searchParams.set('filename', file.name);
  url.searchParams.set('title', titleFromFileName(file.name));
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/pdf' },
    body: file,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) {
    const msg = json?.error?.message ?? json?.error ?? `HTTP ${res.status}`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return json?.data?.import ?? json?.import ?? {};
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList ?? []).filter(
    (f) => f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)),
  );
  if (!files.length) {
    shelfProgress('只支持 PDF 文件', true);
    return;
  }
  openShelf();
  let done = 0;
  const failed = [];
  let lastId = null;
  for (const file of files) {
    state.uploading += 1;
    shelfProgress(`正在导入 ${file.name}（${done + 1}/${files.length}）… 生成 TextMap 需要一些时间`);
    try {
      const report = await uploadOne(file);
      done += 1;
      lastId = report?.book_id ?? lastId;
    } catch (err) {
      failed.push(`${file.name}：${err.message}`);
    } finally {
      state.uploading -= 1;
    }
  }
  await loadBooks();
  if (failed.length) {
    shelfProgress(`成功 ${done} 本，失败 ${failed.length} 本 · ${failed.join('；')}`, true);
  } else {
    shelfProgress(`已导入 ${done} 本，可在书架点击打开`, false);
    setTimeout(() => shelfProgress(''), 4000);
  }
  if (done === 1 && !failed.length) {
    const target = lastId ?? state.books[state.books.length - 1]?.book_id;
    if (target && !state.pdf) {
      closeShelf();
      await openBook(target, 1).catch((err) => showBoot(`载入失败：${err.message}`, true));
    }
  }
}

function bindDropZone() {
  let depth = 0;
  const mask = el('drop-mask');
  const hasFiles = (ev) => Array.from(ev.dataTransfer?.types ?? []).includes('Files');
  window.addEventListener('dragenter', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth += 1;
    mask.hidden = false;
  });
  window.addEventListener('dragover', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) mask.hidden = true;
  });
  window.addEventListener('drop', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    mask.hidden = true;
    uploadFiles(ev.dataTransfer.files);
  });
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

async function goToPage(page) {
  const n = Math.min(Math.max(1, Math.round(page)), state.numPages || 1);
  state.page = n;
  el('page-input').value = String(n);
  el('prev').disabled = n <= 1;
  el('next').disabled = n >= state.numPages;
  hidePopover();
  await renderPage();
  updateTocActive();
  const url = new URL(location.href);
  url.searchParams.set('book', state.bookId ?? '');
  url.searchParams.set('page', String(n));
  history.replaceState(null, '', url);
}

/**
 * 活页纸 v2（A1）：书页与活页纸并排时的页间缝宽（px），与 CSS --dual-gap 同值
 */
const DUAL_GAP = 18;

/**
 * 自动缩放：同时受 stage 的可用宽与可用高约束。
 * - width：按宽度铺满，纵向超出时滚动
 * - page ：整页完整可见（取宽/高比例较小者），这是默认模式
 */
function computeFitScale(baseViewport) {
  const stage = el('stage');
  const styles = getComputedStyle(stage);
  const padX = (parseFloat(styles.paddingLeft) || 0) + (parseFloat(styles.paddingRight) || 0);
  const padY = (parseFloat(styles.paddingTop) || 0) + (parseFloat(styles.paddingBottom) || 0);
  // 页面边框 1px × 2，留 1px 余量避免出现 1px 滚动条
  let availW = Math.max(240, stage.clientWidth - padX - 2);
  const availH = Math.max(180, stage.clientHeight - padY - 2);
  // 活页纸 v2（A1）：抽出态书页让出半宽，腾出与活页纸等宽、等高的并排位
  if (document.body.classList.contains('sheet-pulled')) {
    availW = Math.max(240, Math.floor((availW - DUAL_GAP) / 2));
  }
  return {
    width: availW / baseViewport.width,
    page: Math.min(availW / baseViewport.width, availH / baseViewport.height),
    availW,
    availH,
  };
}

async function renderPage() {
  if (!state.pdf) return;
  // 活页纸 v2：与 PDF 渲染解耦，先按当前页拉取；
  // 放到渲染尾部会因渲染竞态早退（RenderingCancelledException / token 失效）而被静默跳过。
  loadSheets().catch((err) => console.warn('活页纸载入失败', err));
  const token = ++state.renderToken;
  const pageNum = state.page;
  const page = await state.pdf.getPage(pageNum);
  if (token !== state.renderToken) return;

  // 缩放：唯一来源是 viewport.scale；自动模式按 stage 可用「宽 × 高」双约束重算
  const baseViewport = page.getViewport({ scale: 1 });
  const fit = computeFitScale(baseViewport);
  state.fitWidthScale = fit.width;
  state.fitPageScale = fit.page;
  state.availW = fit.availW;
  state.availH = fit.availH;
  state.fitScale = state.fitMode === 'width' ? fit.width : fit.page;
  const scale = state.fit ? state.fitScale : state.manualScale;
  state.scale = scale;

  const viewport = page.getViewport({ scale });
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.floor(viewport.width);
  const cssH = Math.floor(viewport.height);

  const canvas = el('pdf-canvas');
  // 活页纸 v2（A1）：抽出态把「书页 + 活页纸」整体左移半个纸宽，让两页组合保持居中
  const dualPulled = document.body.classList.contains('sheet-pulled');
  document.body.style.setProperty(
    '--dual-shift',
    dualPulled ? `${-Math.round((cssW + DUAL_GAP) / 2)}px` : '0px',
  );
  canvas.width = Math.floor(cssW * dpr);
  canvas.height = Math.floor(cssH * dpr);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const wrap = el('page-wrap');
  wrap.style.width = `${cssW}px`;
  wrap.style.height = `${cssH}px`;

  // pdf.js 不允许同一 canvas 并发 render：翻页/切缩放时先取消上一次尚未完成的 renderTask
  if (state.renderTask) {
    try {
      state.renderTask.cancel();
    } catch {
      /* 已完成的 task cancel 会抛错，忽略 */
    }
    state.renderTask = null;
  }

  const task = page.render({
    canvasContext: ctx,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
  });
  state.renderTask = task;
  try {
    await task.promise;
  } catch (err) {
    // 主动取消引起的 RenderingCancelledException 属正常流程，不上抛
    if (err?.name !== 'RenderingCancelledException') throw err;
    return;
  } finally {
    if (state.renderTask === task) state.renderTask = null;
  }
  if (token !== state.renderToken) return;

  // P1：字符级透明文本层，与当前页位图同缩放、同坐标（锚点靠它产生 char_start/char_end）
  syncTextLayer(state.pageMap.get(pageNum), scale);
  drawAnnotations();
  // 翻页/缩放后立即出图，不等 rAF，避免新页先闪一帧无框（P3）
  flushTeachingDraw(teachingContext());
  drawCharBoxes();
  renderRail();
  updateZoomLabel();
  refreshDensity();

  // 翻页动效（DS v2）：仅当「页码真正变化」时闪一次；缩放、重绘、标注刷新不触发。
  // 避免阅读过程中出现无意义的闪动；样式见 design-system.css 的 .page-wrap.page-turn
  if (lastTurnPage !== state.page) {
    lastTurnPage = state.page;
    flashPageTurn();
  }
}

/* ---------- 翻页动效 ---------- */

let lastTurnPage = 0;

/** 从文件名推一个可读标题 */
function flashPageTurn() {
  const wrap = el('page-wrap');
  if (!wrap) return;
  wrap.classList.remove('page-turn');
  void wrap.offsetWidth;
  wrap.classList.add('page-turn');
}

function updateZoomLabel() {
  const ratio = state.fit ? 1 : state.manualScale / state.fitScale;
  el('zoom-label').textContent = `${Math.round(state.scale * 100)}%`;
  el('zoom-fit').classList.toggle('active', state.fit && state.fitMode === 'page');
  el('zoom-width').classList.toggle('active', state.fit && state.fitMode === 'width');
  el('zoom-fit').dataset.ratio = ratio.toFixed(3);
}

/* ------------------------------------------------------------------ */
/* 标注 overlay                                                       */
/* ------------------------------------------------------------------ */

// B 方案：跨页锚定 —— anchor.spans 为按页切分的坐标段，pages 为涉及的页码集合
function annPages(ann) {
  const a = ann?.anchor;
  if (!a) return [];
  if (Array.isArray(a.pages) && a.pages.length) return a.pages.map(Number);
  if (Array.isArray(a.spans) && a.spans.length) {
    return Array.from(new Set(a.spans.map((s) => Number(s.page))));
  }
  return typeof a.page === 'number' ? [a.page] : [];
}

// 只取本页那一段的盒：不同页坐标系不可混用
function boxesOnPage(ann, page) {
  const a = ann?.anchor;
  if (!a) return [];
  const seg = (a.spans ?? []).find((s) => Number(s.page) === Number(page));
  if (seg) return seg.bboxes ?? [];
  return Number(a.page) === Number(page) ? a.bboxes ?? [] : [];
}

function annotationsOnPage(page = state.page) {
  return state.annotations.filter((a) => annPages(a).includes(Number(page)));
}

function drawAnnotations() {
  const overlay = el('overlay');
  overlay.innerHTML = '';
  const scale = state.scale;
  const list = annotationsOnPage();
  state.annRenders += 1;
  for (const ann of list) {
    const before = overlay.children.length;
    drawAnnotation(ann, scale, overlay);
    // P3：把审阅状态写到节点上，由 CSS 区分（已驳回淡化，便于扫读）
    const st = ann.status ?? 'pending';
    // P1：标注来源（human / agent）一并落属性，由 CSS 做视觉区分
    const author = ann.author?.kind === 'human' ? 'human' : 'agent';
    for (let i = before; i < overlay.children.length; i += 1) {
      overlay.children[i].dataset.annStatus = st;
      overlay.children[i].dataset.annAuthor = author;
    }
  }
  // 重绘后旧热区节点已销毁，索引与浮卡一并作废
  invalidateHoverIndex();
  hideHoverCard();
  // P3：教学程度标注（box 框 + 贴纸）由独立层绘制。
  // 这里用 rAF 合并：WS 密集推送时多次调用只在一帧内重绘一次（spec §17.3-1）
  scheduleTeachingDraw(teachingContext());
}

/**
 * 教学程度渲染层的入参快照。
 * 页面尺寸优先取 textmap（pt，与 bbox 同坐标系）；缺失时按当前渲染像素 ÷ scale 反推，
 * 保证兜底放置的边界计算不会因缺 textmap 而退化。
 */
function teachingContext() {
  const page = state.page;
  const scale = state.scale || 1;
  const tm = state.pageMap?.get(page);
  const wrap = el('page-wrap');
  const width = Number(tm?.width) || (wrap?.clientWidth || 0) / scale || 612;
  const height = Number(tm?.height) || (wrap?.clientHeight || 0) / scale || 792;
  return { annotations: state.annotations, page, scale, pageSize: { width, height } };
}

function drawAnnotation(ann, scale, overlay) {
  const boxes = boxesOnPage(ann, state.page);
  if (!boxes.length) return;

  const type = ann.type ?? 'dot';
  const level = Number(ann.level ?? 2);
  const id = ann.id;

  switch (type) {
    case 'dot': {
      const st = resolveDotStyle(ann);
      const offset = dotCharOffset(ann, state.page);
      const basePx = DOT_BASE_DIAMETER[st.size] ?? 6;
      const quote = String(ann.anchor?.quote ?? '');
      for (let i = 0; i < boxes.length; i += 1) {
        const r = toPx(boxes[i], scale);
        const idx = offset + i;
        // 逐字尺寸渐变（graded）；样式数组缺失或长度对不上时退化为基准直径，保证不塌
        const raw = Number(st.charSizes[idx]);
        const px = Number.isFinite(raw) && raw > 0 ? raw : basePx;
        const size = Math.max(2, px * scale);
        const dot = document.createElement('i');
        dot.className = `dot l${st.level} shape-${st.shape}`;
        dot.dataset.annId = id;
        dot.dataset.shape = st.shape;
        dot.style.width = `${size.toFixed(2)}px`;
        dot.style.height = `${size.toFixed(2)}px`;
        dot.style.background = dotColorCss(st.charColors[idx] ?? st.color, st.color);
        dot.style.left = `${r.x + r.w / 2}px`;
        if (DOT_CLIP[st.shape]) dot.style.clipPath = DOT_CLIP[st.shape];
        // 点悬于字符盒下缘之下，绝不压笔画；大点时再下移 1.5px，避免顶到字形
        const drop = 1.2 + (size > 7 ? 1.5 : 0);
        dot.style.top = `${r.y + r.h + drop}px`;
        dot.title = ann.note ? ann.note : quote;
        bindAnnClick(dot, ann);
        overlay.appendChild(dot);
      }
      break;
    }
    case 'highlight':
    case 'underline':
    case 'wavy':
    case 'strike': {
      for (const row of groupRows(boxes)) {
        const r = toPx([row.left, row.top, row.right, row.bottom], scale);
        const mark = document.createElement('span');
        mark.className = `mark ${type}`;
        mark.dataset.annId = id;
        mark.style.left = `${r.x}px`;
        if (type === 'highlight') {
          mark.style.top = `${r.y}px`;
          mark.style.width = `${r.w}px`;
          mark.style.height = `${r.h}px`;
        } else if (type === 'underline') {
          mark.style.top = `${r.y + r.h - 1}px`;
          mark.style.width = `${r.w}px`;
        } else if (type === 'wavy') {
          mark.style.top = `${r.y + r.h - 4}px`;
          mark.style.width = `${r.w}px`;
        } else {
          mark.style.top = `${r.y + r.h / 2}px`;
          mark.style.width = `${r.w}px`;
        }
        overlay.appendChild(mark);
      }
      // 行级标记本身不可点，额外挂一枚透明锚点便于点开批注
      if (ann.note || type === 'highlight') attachInvisibleBadge(ann, boxes, scale, overlay);
      break;
    }
    case 'bracket': {
      for (const row of groupRows(boxes)) {
        const r = toPx([row.left, row.top, row.right, row.bottom], scale);
        const mark = document.createElement('span');
        mark.className = 'mark bracket';
        mark.dataset.annId = id;
        mark.style.left = `${Math.max(0, r.x - 5)}px`;
        mark.style.top = `${r.y}px`;
        mark.style.height = `${r.h}px`;
        overlay.appendChild(mark);
      }
      attachInvisibleBadge(ann, boxes, scale, overlay);
      break;
    }
    case 'margin-note':
      attachBadge(ann, boxes, scale, overlay, 'mn', '?');
      break;
    case 'symbol':
      attachBadge(ann, boxes, scale, overlay, 'sym', ann.symbol || '!');
      break;
    case 'supplement':
      attachBadge(ann, boxes, scale, overlay, 'supp', '補');
      break;
    default:
      attachBadge(ann, boxes, scale, overlay, 'mn', '?');
      break;
  }
}

function attachBadge(ann, boxes, scale, overlay, cls, text) {
  const last = boxes[boxes.length - 1];
  const r = toPx(last, scale);
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = `anchor-badge ${cls}`;
  badge.dataset.annId = ann.id;
  badge.textContent = text;
  badge.style.left = `${r.x + r.w}px`;
  badge.style.top = `${r.y + r.h / 2}px`;
  badge.title = ann.note ? ann.note : ann.anchor?.quote ?? '';
  bindAnnClick(badge, ann);
  overlay.appendChild(badge);
}

function attachInvisibleBadge(ann, boxes, scale, overlay) {
  const last = boxes[boxes.length - 1];
  const r = toPx(last, scale);
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = 'anchor-badge';
  badge.dataset.annId = ann.id;
  badge.textContent = '·';
  badge.style.left = `${r.x + r.w}px`;
  badge.style.top = `${r.y + r.h / 2}px`;
  badge.style.opacity = '0.55';
  badge.style.border = 'none';
  badge.style.background = 'transparent';
  badge.title = ann.note ? ann.note : ann.anchor?.quote ?? '';
  bindAnnClick(badge, ann);
  overlay.appendChild(badge);
}

function bindAnnClick(node, ann) {
  node.addEventListener('click', (ev) => {
    ev.stopPropagation();
    // 点击进入完整面板：极简浮卡先撤，避免与 popover 重叠
    hideHoverCard();
    showPopover(ann, node);
    flashAnn(ann.id);
  });
}

function flashAnn(id) {
  for (const node of document.querySelectorAll(`#overlay [data-ann-id="${CSS.escape(id)}"]`)) {
    node.classList.remove('flash');
    void node.offsetWidth;
    node.classList.add('flash');
  }
}

/* ------------------------------------------------------------------ */
/* 悬浮即读批注：note 非空的标注，悬浮 ~150ms 浮出只含 note 的极简卡片   */
/* 热区 = 标注符号本身（dot/badge 元素包围盒）+ 文本覆盖区（bbox 行矩形） */
/* ------------------------------------------------------------------ */

const HOVER_CARD_DELAY = 150; // 悬浮判定时长（ms）
const HOVER_CARD_GAP = 8; // 卡片与标注的间距（px）
const HOVER_CARD_LINE = 6; // 限高行数（CSS line-clamp 同值）

let hoverIndex = null; // 当前页热区索引，null 表示需重建
let hoverTimer = 0;
let hoverAnnId = null; // 计时中/显示中的标注 id
let hoverPointer = null; // 最近一次指针位置 {x, y}
let hoverCardEl = null;

/** 取标注批注纯文本（去掉首尾空白）；无批注返回空串 */
function noteTextOf(ann) {
  return typeof ann?.note === 'string' ? ann.note.trim() : '';
}

/** 是否参与悬浮即读：note 非空（notedByUser 为 true 但无正文时没有可显示内容） */
function hasReadableNote(ann) {
  return noteTextOf(ann).length > 0;
}

function invalidateHoverIndex() {
  hoverIndex = null;
}

/** 重建热区索引：坐标一律用 client 坐标，滚动/缩放后整体作废重算 */
function buildHoverIndex() {
  const overlay = el('overlay');
  if (!overlay) return [];
  const base = overlay.getBoundingClientRect();
  const scale = state.scale;
  const out = [];
  for (const ann of annotationsOnPage()) {
    if (!hasReadableNote(ann)) continue;
    const rects = [];
    // 文本覆盖区：bbox 行矩形（与荧光/划线同一套行聚类）
    for (const row of groupRows(boxesOnPage(ann, state.page))) {
      const r = toPx([row.left, row.top, row.right, row.bottom], scale);
      if (!(r.w > 0 && r.h > 0)) continue;
      rects.push({
        left: base.left + r.x,
        top: base.top + r.y,
        right: base.left + r.x + r.w,
        bottom: base.top + r.y + r.h
      });
    }
    // 标注符号本身：overlay 内落点元素（打点/三角/星/锚点徽标），外扩 3px 便于命中
    for (const node of overlay.querySelectorAll(`[data-ann-id="${CSS.escape(ann.id)}"]`)) {
      const nr = node.getBoundingClientRect();
      if (!(nr.width > 0 && nr.height > 0)) continue;
      rects.push({ left: nr.left - 3, top: nr.top - 3, right: nr.right + 3, bottom: nr.bottom + 3 });
    }
    if (rects.length) out.push({ ann, rects });
  }
  return out;
}

/** 命中测试：返回命中的标注与具体热区矩形（密集时取面积最小者，减少误触大热区） */
function hitHover(x, y) {
  if (!hoverIndex) hoverIndex = buildHoverIndex();
  let best = null;
  let bestArea = Infinity;
  for (const item of hoverIndex) {
    for (const r of item.rects) {
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const area = (r.right - r.left) * (r.bottom - r.top);
      if (area < bestArea) {
        bestArea = area;
        best = { ann: item.ann, rect: r };
      }
    }
  }
  return best;
}

function ensureHoverCard() {
  if (hoverCardEl && hoverCardEl.isConnected) return hoverCardEl;
  const card = document.createElement('div');
  card.id = 'ann-hover-card';
  card.className = 'ann-hover-card';
  card.setAttribute('role', 'tooltip');
  card.hidden = true;
  document.body.appendChild(card);
  hoverCardEl = card;
  return card;
}

function hideHoverCard() {
  if (hoverTimer) {
    clearTimeout(hoverTimer);
    hoverTimer = 0;
  }
  hoverAnnId = null;
  if (hoverCardEl && !hoverCardEl.hidden) hoverCardEl.hidden = true;
}

/** 在该热区正上方居中浮出；顶部空间不足时翻转到下方 */
function showHoverCard(ann, rect) {
  const pop = el('popover');
  // 完整 popover 打开时不叠极简卡，避免两层悬浮物打架
  if (pop && !pop.hidden) return;
  const text = noteTextOf(ann);
  if (!text) return;
  const card = ensureHoverCard();
  // 只放纯文本：用 textContent，杜绝任何标签/图标/元信息混入
  if (card.textContent !== text) card.textContent = text;
  card.hidden = false;
  const cr = card.getBoundingClientRect();
  const centerX = rect.left + (rect.right - rect.left) / 2;
  const viewW = document.documentElement.clientWidth;
  const half = cr.width / 2;
  let left = Math.min(Math.max(centerX, 8 + half), viewW - 8 - half);
  let top = rect.top - HOVER_CARD_GAP;
  let side = 'above';
  if (top - cr.height < 8) {
    top = rect.bottom + HOVER_CARD_GAP;
    side = 'below';
  }
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
  card.dataset.side = side;
  card.dataset.annId = ann.id;
  hoverAnnId = ann.id;
}

/** 指针是否仍停留在该热区（滚动后 rect 已作废，故再做一次索引命中兜底） */
function stillOnRect(p, rect) {
  if (!p) return false;
  if (p.x >= rect.left && p.x <= rect.right && p.y >= rect.top && p.y <= rect.bottom) return true;
  return Boolean(hitHover(p.x, p.y));
}

function onHoverPointerMove(ev) {
  hoverPointer = { x: ev.clientX, y: ev.clientY };

  const pop = el('popover');
  if (pop && !pop.hidden) {
    hideHoverCard();
    return;
  }

  // 优先用真实落点元素（打点/星/三角/徽标），mark 类行级标记 pointer-events:none，走 bbox 判定
  let hit = null;
  const node = ev.target instanceof Element ? ev.target.closest('[data-ann-id]') : null;
  if (node && node.closest('#overlay')) {
    const ann = state.annotations.find((a) => String(a.id) === String(node.dataset.annId));
    if (ann && hasReadableNote(ann)) hit = { ann, rect: node.getBoundingClientRect() };
  }
  if (!hit) hit = hitHover(ev.clientX, ev.clientY);

  if (!hit) {
    hideHoverCard();
    return;
  }

  if (hoverAnnId === hit.ann.id) {
    if (hoverTimer) return; // 同一标注正在计时，不重置
    if (hoverCardEl && !hoverCardEl.hidden) return; // 已显示
  }

  // 换标注：旧卡立即撤下（同一时刻只允许一张），新标注重新走 150ms
  hideHoverCard();
  hoverAnnId = hit.ann.id;
  const target = { ann: hit.ann, rect: hit.rect };
  hoverTimer = setTimeout(() => {
    hoverTimer = 0;
    if (!stillOnRect(hoverPointer, target.rect)) {
      hoverAnnId = null;
      return;
    }
    showHoverCard(target.ann, target.rect);
  }, HOVER_CARD_DELAY);
}

function initAnnHoverCard() {
  document.addEventListener('pointermove', onHoverPointerMove, { passive: true });
  document.addEventListener('pointerdown', () => hideHoverCard(), true);
  document.addEventListener('pointerleave', () => hideHoverCard(), true);
  window.addEventListener('scroll', () => {
    invalidateHoverIndex();
    hideHoverCard();
  }, true);
  window.addEventListener('resize', () => {
    invalidateHoverIndex();
    hideHoverCard();
  });
  window.addEventListener('blur', () => hideHoverCard());
}

initAnnHoverCard();

/* ------------------------------------------------------------------ */
/* 悬浮卡（一级放置）                                                  */
/* ------------------------------------------------------------------ */

function tagFor(ann) {
  const type = ann.type ?? 'dot';
  const label = TYPE_LABEL[type] ?? type;
  if (type === 'dot') return { cls: `lv${ann.level ?? 2}`, text: `打点 L${ann.level ?? 2}` };
  return { cls: '', text: label };
}

const LEVEL_TAG = { 1: 'L1 略读', 2: 'L2 重点', 3: 'L3 核心' };

/**
 * 悬浮卡：P1 起从「只读展示」升级为「就地编辑」。
 * 可改：打点颜色/形状/档位、等级（L1/L2/L3）、旁注、删除。
 * anchorEl 可为元素，也可直接传一个 {left,top,right,bottom,width,height} 矩形（重绘后保持原位用）。
 */
function showPopover(ann, anchorEl) {
  const pop = el('popover');
  const wrapRect = el('page-wrap').getBoundingClientRect();
  const r =
    anchorEl && typeof anchorEl.getBoundingClientRect === 'function'
      ? anchorEl.getBoundingClientRect()
      : anchorEl;
  const tag = tagFor(ann);
  const type = ann.type ?? 'dot';
  const level = Number(ann.level ?? 2);
  const isHuman = ann.author?.kind === 'human';
  const st = resolveDotStyle(ann);

  pop.hidden = false;
  pop.dataset.annId = ann.id;
  pop.dataset.role = 'popover';
  pop.innerHTML = `
    <div class="pop-head">
      <span class="tag ${tag.cls}">${esc(tag.text)}</span>
      <span class="tag">${esc(MODE_LABEL[ann.mode] ?? ann.mode ?? '')}</span>
      <span class="tag ${STATUS_CLS[ann.status ?? 'pending'] ?? ''}">${esc(STATUS_LABEL[ann.status ?? 'pending'] ?? ann.status ?? '')}</span>
      <span class="tag pop-author ${isHuman ? 'is-human' : ''}">${isHuman ? '我标的' : 'Agent 标的'}</span>
    </div>
    <p class="quote">${esc(ann.anchor?.quote ?? '')}</p>
    ${
      type === 'dot'
        ? `<div class="pop-row" data-pop-row="style">
            <span class="pop-key">颜色</span>
            ${Object.entries(DOT_PALETTE)
              .map(
                ([k, hex]) =>
                  `<button type="button" class="sw${st.color === k ? ' on' : ''}" data-pop-color="${k}" style="--c:${hex}" title="${esc(k)}"></button>`,
              )
              .join('')}
            <span class="pop-key">形状</span>
            ${[
              ['circle', '圆'],
              ['triangle', '三角'],
              ['star', '星'],
            ]
              .map(
                ([s, l]) =>
                  `<button type="button" class="mini pop-pick${st.shape === s ? ' on' : ''}" data-pop-shape="${s}">${l}</button>`,
              )
              .join('')}
            <span class="pop-key">档位</span>
            ${[1, 2, 3, 4, 5]
              .map(
                (n) =>
                  `<button type="button" class="mini pop-pick${st.size === n ? ' on' : ''}" data-pop-size="${n}">${n}</button>`,
              )
              .join('')}
          </div>`
        : ''
    }
    ${
      // 后端 PATCH /annotations/:id 的 level 只对 type=dot 生效（其余类型返回 400），故仅打点显示等级行
      type === 'dot'
        ? `<div class="pop-row">
      <span class="pop-key">等级</span>
      ${[1, 2, 3]
        .map(
          (n) =>
            `<button type="button" class="mini pop-pick${level === n ? ' on' : ''}" data-pop-level="${n}">${LEVEL_TAG[n]}</button>`,
        )
        .join('')}
    </div>`
        : ''
    }
    <div class="pop-row pop-note-row">
      <textarea class="pop-note-input" rows="2" maxlength="500" placeholder="旁注（最多 500 字）">${esc(ann.note ?? '')}</textarea>
      <button type="button" class="mini" data-pop="save-note">存旁注</button>
    </div>
    ${ann.source ? `<div class="src">来源 · ${esc(ann.source.title ?? '')}${ann.source.page ? ` P${esc(ann.source.page)}` : ''}</div>` : ''}
    ${teachingPopoverSection(ann)}
    <div class="pop-row pop-foot">
      <button type="button" class="mini" data-pop="add-label" disabled title="P2 起可用：把这条标注加入标签">加入标签</button>
      <button type="button" class="mini danger" data-pop="delete">删除</button>
      <button type="button" class="mini" data-pop="close">关闭</button>
      <span class="pop-msg"></span>
    </div>
  `;

  const width = pop.offsetWidth;
  const height = pop.offsetHeight;
  let left = r.left - wrapRect.left;
  let top = r.bottom - wrapRect.top + 8;
  if (left + width > wrapRect.width - 4) left = Math.max(4, wrapRect.width - width - 6);
  if (top + height > wrapRect.height - 4) top = Math.max(4, r.top - wrapRect.top - height - 8);
  pop.style.left = `${Math.max(4, left)}px`;
  pop.style.top = `${Math.max(4, top)}px`;

  // 绑定只做一次；当前标注与锚点原件存在元素属性上，重绘后 handler 仍能取到最新对象。
  // __anchor 存的是元素而非快照矩形，页面滚动后重绘仍能贴住标注。
  pop.__ann = ann;
  pop.__anchor = anchorEl;
  bindPopoverActions(pop);
  // P5：教学程度 / 贴纸编辑区（模板每次重建，绑定内部做幂等）
  bindTeachingPopoverSection(pop);
}

function hidePopover() {
  const pop = el('popover');
  pop.hidden = true;
  pop.innerHTML = '';
  delete pop.dataset.annId;
  pop.__ann = null;
  pop.__anchor = null;
}

/* ------------------------------------------------------------------ */
/* P1 用户标注 · 就地编辑（PATCH / DELETE /annotations）                */
/* ------------------------------------------------------------------ */

async function patchAnnotation(ann, patch) {
  const res = await fetch(`/annotations/${encodeURIComponent(ann.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
  return json?.data ?? json ?? {};
}

async function removeAnnotation(ann) {
  const res = await fetch(`/annotations/${encodeURIComponent(ann.id)}`, { method: 'DELETE' });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
  return json?.data ?? json ?? {};
}

function popoverMsg(pop, text, bad = false) {
  const m = pop.querySelector('.pop-msg');
  if (!m) return;
  m.textContent = text;
  m.dataset.bad = bad ? '1' : '0';
}

/** 本地乐观更新 + 重绘（服务端广播 annotation.updated 会再校正一次） */
function afterAnnotationChange(ann, patch) {
  Object.assign(ann, patch);
  drawAnnotations();
  renderRail();
  refreshDensity();
}

function bindPopoverActions(pop) {
  // popover 元素常驻、内容每次 showPopover 重建，监听器必须只绑一次，否则会重复触发 PATCH
  if (pop.dataset.actionsBound === '1') return;
  pop.dataset.actionsBound = '1';

  pop.addEventListener('mousedown', (ev) => {
    // 文本框要能正常聚焦取光标；其余控件不抢焦点，避免页面滚动与选区跳变
    if (!ev.target.closest('textarea')) ev.preventDefault();
  });

  pop.addEventListener('click', async (ev) => {
    const ann = pop.__ann;
    const anchorEl = pop.__anchor;
    if (!ann) return;
    const btn = ev.target.closest('button');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const act = btn.dataset.pop;

    // 打点样式：颜色 / 形状 / 档位（三者走一次 PATCH 的局部合并）
    if (btn.dataset.popColor || btn.dataset.popShape || btn.dataset.popSize) {
      const cur = resolveDotStyle(ann);
      const next = { color: cur.color, shape: cur.shape, size: cur.size, graded: cur.graded };
      if (btn.dataset.popColor) next.color = btn.dataset.popColor;
      if (btn.dataset.popShape) next.shape = btn.dataset.popShape;
      if (btn.dataset.popSize) next.size = Number(btn.dataset.popSize);
      try {
        btn.disabled = true;
        await patchAnnotation(ann, { style: next });
        afterAnnotationChange(ann, { style: { ...(ann.style ?? {}), ...next } });
        showPopover(ann, anchorEl);
        flashAnn(ann.id);
      } catch (err) {
        popoverMsg(pop, `改样式失败：${err.message}`, true);
        btn.disabled = false;
      }
      return;
    }

    if (btn.dataset.popLevel) {
      const level = Number(btn.dataset.popLevel);
      try {
        btn.disabled = true;
        await patchAnnotation(ann, { level });
        afterAnnotationChange(ann, { level });
        showPopover(ann, anchorEl);
        flashAnn(ann.id);
      } catch (err) {
        popoverMsg(pop, `改等级失败：${err.message}`, true);
        btn.disabled = false;
      }
      return;
    }

    if (act === 'save-note') {
      const ta = pop.querySelector('.pop-note-input');
      const text = (ta?.value ?? '').trim();
      try {
        btn.disabled = true;
        await patchAnnotation(ann, { note: text || null });
        // 显式存过旁注即视为「有内容批注」，清空文本也留在批注栏，不因空串被隐藏
        ann.notedByUser = true;
        afterAnnotationChange(ann, { note: text || null });
        popoverMsg(pop, text ? '旁注已保存' : '旁注已清空');
        btn.disabled = false;
      } catch (err) {
        popoverMsg(pop, `存旁注失败：${err.message}`, true);
        btn.disabled = false;
      }
      return;
    }

    if (act === 'delete') {
      if (!window.confirm('删除这条标注？删除后不可恢复。')) return;
      try {
        btn.disabled = true;
        await removeAnnotation(ann);
        state.annotations = (state.annotations || []).filter((a) => a.id !== ann.id);
        hidePopover();
        drawAnnotations();
        renderRail();
        refreshDensity();
      } catch (err) {
        popoverMsg(pop, `删除失败：${err.message}`, true);
        btn.disabled = false;
      }
      return;
    }

    if (act === 'close') hidePopover();
  });
}

/* ------------------------------------------------------------------ */
/* P1 用户标注 · 选区工具条与创建                                      */
/* ------------------------------------------------------------------ */

const SEL_PREFS_KEY = 'shugu.sel.prefs';
const DIST_KEY = 'shugu.distinguishAuthor';
// 密度闸门开关（设计文档 §2.4）：'block' 默认拦截需用户确认；'allow' 直接越闸写入
const HUMAN_GATE_KEY = 'shugu.humanGate';
/** size（1-5 档）→ level（L1/L2/L3）：与 daemon dotstyle.levelFromSize 同口径（1-2→L1，3-4→L2，5→L3） */
const LEVEL_FROM_SIZE = { 1: 1, 2: 1, 3: 2, 4: 2, 5: 3 };
/** 与 daemon annotations.ts 的 quote 上限一致 */
const QUOTE_MAX = 120;

let selAnchor = null;
let pendingBody = null;
let selPrefs = loadSelPrefs();

function loadSelPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(SEL_PREFS_KEY) || '{}');
    return {
      color: DOT_PALETTE[raw.color] ? raw.color : 'deepblue',
      shape: ['circle', 'triangle', 'star'].includes(raw.shape) ? raw.shape : 'circle',
      size: DOT_BASE_DIAMETER[raw.size] ? Number(raw.size) : 3,
    };
  } catch {
    return { color: 'deepblue', shape: 'circle', size: 3 };
  }
}

function saveSelPrefs() {
  try {
    localStorage.setItem(SEL_PREFS_KEY, JSON.stringify(selPrefs));
  } catch {
    /* 隐私模式下 localStorage 可能不可写，偏好丢失不影响主流程 */
  }
}

function clipQuote(q) {
  const s = String(q ?? '').trim();
  return s.length <= QUOTE_MAX ? s : s.slice(0, QUOTE_MAX);
}

function buildToolbar(bar) {
  bar.innerHTML = `
    <div class="st-row">
      <span class="st-key">打点</span>
      ${Object.entries(DOT_PALETTE)
        .map(
          ([k, hex]) =>
            `<button type="button" class="sw" data-st-color="${k}" style="--c:${hex}" title="${esc(k)}"></button>`,
        )
        .join('')}
      <span class="st-sep"></span>
      ${[
        ['circle', '圆'],
        ['triangle', '三角'],
        ['star', '星'],
      ]
        .map(([s, l]) => `<button type="button" class="mini st-pick" data-st-shape="${s}">${l}</button>`)
        .join('')}
      <span class="st-sep"></span>
      ${[1, 2, 3, 4, 5]
        .map((n) => `<button type="button" class="mini st-pick" data-st-size="${n}">${n}</button>`)
        .join('')}
      <button type="button" class="st-go" data-st-type="dot">落点</button>
    </div>
    <div class="st-row">
      ${[
        ['highlight', '高亮'],
        ['underline', '下划线'],
        ['wavy', '波浪'],
        ['strike', '删除线'],
        ['margin-note', '旁批'],
      ]
        .map(([t, l]) => `<button type="button" class="st-act" data-st-type="${t}">${l}</button>`)
        .join('')}
      <button type="button" class="st-act" data-st-cite="1" title="复制「书名 P页 原文」到剪贴板">复制引用</button>
      <button type="button" class="st-act" data-st-label="1" title="P2 起可用：把选区内标注组合成一个标签">建标签</button>
    </div>
    <div class="st-hint" data-bad="0"></div>
  `;
}

function refreshToolbarState(bar) {
  bar.querySelectorAll('[data-st-color]').forEach((b) => {
    b.classList.toggle('on', b.dataset.stColor === selPrefs.color);
  });
  bar.querySelectorAll('[data-st-shape]').forEach((b) => {
    b.classList.toggle('on', b.dataset.stShape === selPrefs.shape);
  });
  bar.querySelectorAll('[data-st-size]').forEach((b) => {
    b.classList.toggle('on', Number(b.dataset.stSize) === selPrefs.size);
  });
}

function toolbarHint(text, bad = false) {
  const bar = el('sel-toolbar');
  const hint = bar?.querySelector('.st-hint');
  // 工具条可见才写提示位；否则提示会落在看不见的地方，改走全局 toast
  if (hint && bar && !bar.hidden) {
    hint.dataset.bad = bad ? '1' : '0';
    hint.textContent = text ?? '';
    return;
  }
  if (typeof window !== 'undefined' && window.ShuguUI?.toast && text) {
    window.ShuguUI.toast(text);
    return;
  }
  if (hint) {
    hint.dataset.bad = bad ? '1' : '0';
    hint.textContent = text ?? '';
  }
}

function showToolbar(anchor) {
  const bar = el('sel-toolbar');
  if (!bar || !anchor) return;
  if (!bar.dataset.ready) {
    buildToolbar(bar);
    bar.dataset.ready = '1';
  }
  selAnchor = anchor;
  refreshToolbarState(bar);
  const len = anchor.char_end - anchor.char_start;
  toolbarHint(`已选 ${len} 字 · P${anchor.page}${anchor.truncated ? '（超 120 字已截取）' : ''}`);

  const r = anchor.rect ?? { left: 0, top: 0, width: 0, height: 0, bottom: 0 };
  bar.hidden = false;
  bar.style.left = '0px';
  bar.style.top = '0px';
  const bw = bar.offsetWidth;
  const bh = bar.offsetHeight;
  let left = r.left + (r.width || 0) / 2 - bw / 2;
  left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - bw - 8));
  let top = (r.top || 0) - bh - 10;
  if (top < 8) top = Math.min(window.innerHeight - bh - 8, (r.bottom || 0) + 10);
  bar.style.left = `${Math.round(left)}px`;
  bar.style.top = `${Math.round(Math.max(8, top))}px`;
}

function hideToolbar() {
  const bar = el('sel-toolbar');
  if (!bar) return;
  bar.hidden = true;
  pendingBody = null;
}

/**
 * 组装 POST /books/:id/annotations 的请求体（严格按设计文档 §2 固定结构）
 * preset 非空时按快捷标注预设取样式（颜色/形状/尺寸/等级），否则沿用工具条当前选择。
 * note 显式写 null：纯强调型标注不带内容，右侧批注栏据此把它们排除在「有内容批注」之外。
 */
function buildAnnotationBody(anchor, type, preset = null) {
  const body = {
    type,
    page: anchor.page,
    char_start: anchor.char_start,
    char_end: anchor.char_end,
    quote: clipQuote(anchor.quote),
    mode: 'self-study',
    status: 'accepted',
    author: { kind: 'human' },
    note: null,
  };
  if (type === 'dot') {
    const color = preset?.style?.color ?? selPrefs.color;
    const shape = preset?.style?.shape ?? selPrefs.shape;
    const size = preset?.style?.size ?? selPrefs.size;
    body.style = { color, shape, size, graded: true };
    body.level = preset?.level ?? LEVEL_FROM_SIZE[size] ?? 2;
  }
  return body;
}

/** 轻提示：优先走全局 toast（工具条已隐藏时也能看见），否则回落工具条提示位 */
function notify(text, bad = false) {
  if (text && typeof window !== 'undefined' && window.ShuguUI?.toast) {
    window.ShuguUI.toast(text);
    return;
  }
  toolbarHint(text, bad);
}

/**
 * 提交标注：
 * 密度闸门（PAGE_MAX_MARKS / PAGE_MAX_L3）默认拦截：单条接口 422 时给出人话提示，
 * 用户点确定仍然添加，再走 batch + skip_density_gate:true（设计文档 §2 允许的越闸通道）。
 */
async function submitAnnotation(body, skipGate = false, opts = {}) {
  if (!state.bookId) return;
  const bid = encodeURIComponent(state.bookId);
  const url = skipGate ? `/books/${bid}/annotations/batch` : `/books/${bid}/annotations`;
  const payload = skipGate ? { annotations: [body], skip_density_gate: true } : body;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.ok === false) {
      const msg = json?.error?.message ?? `HTTP ${res.status}`;
      const code = String(json?.error?.code ?? '');
      if (!skipGate && res.status === 422 && /DENSITY|密度/i.test(`${code} ${msg}`)) {
        // 设置项 humanGate='allow' 时按用户意愿直接越闸，不再打扰
        if (localStorage.getItem(HUMAN_GATE_KEY) === 'allow') {
          pendingBody = null;
          submitAnnotation(body, true, opts);
          return;
        }
        pendingBody = body;
        const bar = el('sel-toolbar');
        const hint = bar?.querySelector('.st-hint');
        if (hint && !bar.hidden) {
          hint.dataset.bad = '1';
          hint.innerHTML = `${esc(msg)} <button type="button" class="st-force">仍然添加</button>`;
        } else {
          notify(`${msg}（可调低打点等级或按 Alt+G 放行）`, true);
        }
        return;
      }
      throw new Error(msg);
    }

    const data = json?.data ?? json ?? {};
    const created = Array.isArray(data?.results)
      ? data.results.find((r) => r && (r.id || r.annotation?.id))
      : data?.annotation ?? (data?.id ? data : null);
    const ann = created?.annotation ?? created;
    if (ann?.id) {
      state.annotations = state.annotations || [];
      // 按 id upsert：daemon 的 ws 广播可能先于此处返回并已写入同一条，
      // 直接 push 会产生重复条目（批注栏计数翻倍、overlay 重复渲染）。
      const dupIdx = state.annotations.findIndex((a) => a.id === ann.id);
      if (dupIdx >= 0) state.annotations[dupIdx] = { ...state.annotations[dupIdx], ...ann };
      else
        state.annotations.push({
          author: { kind: 'human' },
          status: 'accepted',
          mode: 'self-study',
          // 纯强调型标注的 note 统一为 null，批注栏据此判定「无旁注」
          note: body?.note ?? null,
          ...ann,
        });
    }
    // 落标注后不再自动弹 popover：批注栏与书页打点已给足反馈
    hideToolbar();
    window.getSelection()?.removeAllRanges();
    drawAnnotations();
    renderRail();
    refreshDensity();
    if (opts.notice) notify(opts.notice);
    // P5：把创建结果回给调用方——框选 / 新建贴纸必须先拿到新 id 才能继续挂贴纸
    return ann;
  } catch (err) {
    pendingBody = null;
    toolbarHint(`创建失败：${err.message}`, true);
  }
  return null;
}

function createFromSelection(type) {
  const anchor = selAnchor ?? readSelection();
  if (!anchor) {
    toolbarHint('请先在正文中拖选一段文字', true);
    return;
  }
  const body = buildAnnotationBody(anchor, type);
  if (body.quote.replace(/\s/g, '').length < 2) {
    toolbarHint('至少选中 2 个字才能标注', true);
    return;
  }
  if (type === 'margin-note') {
    const input = window.prompt('旁批内容（最多 500 字）', '');
    if (input === null) return;
    const text = input.trim();
    if (!text) {
      toolbarHint('旁批内容不能为空', true);
      return;
    }
    body.note = text.slice(0, 500);
  }
  // 纯强调型标注 note=null，不进批注栏，落点后给一句提示，避免误以为没成功
  const notice =
    type === 'margin-note'
      ? `旁批已保存 P${anchor.page}`
      : `已在 P${anchor.page} 标记（纯强调不进批注栏，可点右上「显示纯标注」查看）`;
  submitAnnotation(body, false, { notice });
}

/** 复制引用：把「《书名》 P页：原文」写入剪贴板（纯前端，不落库） */
async function copySelectionCitation(anchor) {
  if (!anchor) {
    toolbarHint('请先在正文中拖选一段文字', true);
    return;
  }
  const meta = (state.books || []).find((b) => b.book_id === state.bookId);
  const title = meta?.title ?? state.bookId ?? '';
  const text = `《${title}》 P${anchor.page}：${clipQuote(anchor.quote)}`;
  try {
    await navigator.clipboard.writeText(text);
    toolbarHint('已复制引用到剪贴板');
  } catch {
    toolbarHint('复制失败：浏览器拒绝了剪贴板写入', true);
  }
}

function bindToolbar(bar) {
  // 关键：按下即阻止默认行为，否则点击按钮会先清掉正文选区，工具条随之消失
  bar.addEventListener('mousedown', (ev) => ev.preventDefault());
  bar.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();

    if (btn.dataset.stColor) {
      selPrefs.color = btn.dataset.stColor;
      saveSelPrefs();
      refreshToolbarState(bar);
      return;
    }
    if (btn.dataset.stShape) {
      selPrefs.shape = btn.dataset.stShape;
      saveSelPrefs();
      refreshToolbarState(bar);
      return;
    }
    if (btn.dataset.stSize) {
      selPrefs.size = Number(btn.dataset.stSize);
      saveSelPrefs();
      refreshToolbarState(bar);
      return;
    }
    if (btn.classList.contains('st-force') && pendingBody) {
      submitAnnotation(pendingBody, true);
      return;
    }
    if (btn.dataset.stCite) {
      copySelectionCitation(selAnchor ?? readSelection());
      return;
    }
    if (btn.dataset.stLabel) {
      toolbarHint('建标签随 P2 标签体系开放，当前可先落点/高亮');
      return;
    }
    const type = btn.dataset.stType;
    if (type) createFromSelection(type);
  });
}

/** human 标注与 agent 标注的视觉区分开关（localStorage: '0' 关闭） */
function applyAuthorDistinguish(on) {
  document.body.classList.toggle('no-author-dist', !on);
  try {
    localStorage.setItem(DIST_KEY, on ? '1' : '0');
  } catch {
    /* 忽略存储失败 */
  }
}

/**
 * 密度闸门开关（设计文档 §2.4 设置项 humanGate）：
 * 'block'（默认）遇到 DENSITY_EXCEEDED 停在工具条等用户点「仍然添加」；'allow' 直接越闸写入。
 */
function toggleHumanGate() {
  let next = 'allow';
  try {
    next = localStorage.getItem(HUMAN_GATE_KEY) === 'allow' ? 'block' : 'allow';
    localStorage.setItem(HUMAN_GATE_KEY, next);
  } catch {
    /* 隐私模式下不可写，按默认拦截处理 */
    next = 'block';
  }
  toolbarHint(next === 'allow' ? '密度闸门已放开：超限自动越闸写入' : '密度闸门已恢复：超限时弹「仍然添加」');
}

function toggleAuthorDistinguish() {
  const off = document.body.classList.contains('no-author-dist');
  applyAuthorDistinguish(off);
  toolbarHint(off ? '已开启：我标的与 Agent 标的可区分' : '已关闭：标注来源不做视觉区分');
}

/* ------------------------------------------------------------------ */
/* 快捷标注：Shift 拖选 / Shift 双击 / 数字键 1-9 按预设落标注          */
/* ------------------------------------------------------------------ */

const quickState = { profile: null, panel: null };

function quickProfile() {
  if (!quickState.profile) quickState.profile = loadQuickProfile();
  return quickState.profile;
}

/** 当前激活预设（面板里点「激活」的那一套） */
function currentQuickPreset() {
  return activeQuickPreset(quickProfile());
}

/**
 * 按预设落一条标注。
 * preset.type 为 margin-note 时仍要一句旁批文本，走 prompt 补内容（与工具条行为一致）；
 * 其余类型（打点/高亮/下划线/波浪/删除线）都是纯强调，note 保持 null 不进批注栏。
 */
function applyQuickPreset(anchor, preset, source = 'quick') {
  if (!anchor) {
    notify('请先在正文中拖选一段文字', true);
    return;
  }
  if (!preset) {
    notify('还没有快捷预设，按 Alt+S 打开面板新建一套', true);
    return;
  }
  const body = buildAnnotationBody(anchor, preset.type, preset);
  if (body.quote.replace(/\s/g, '').length < 2) {
    notify('至少选中 2 个字才能标注', true);
    return;
  }
  if (preset.type === 'margin-note') {
    const input = window.prompt(`「${preset.name}」旁批内容（最多 500 字）`, '');
    if (input === null) return;
    const text = input.trim();
    if (!text) {
      notify('旁批内容不能为空', true);
      return;
    }
    body.note = text.slice(0, 500);
  }
  hideToolbar();
  const from = source === 'hotkey' ? `（键 ${preset.hotkey}）` : '';
  submitAnnotation(body, false, { notice: `已按「${preset.name}」${from}标注 P${anchor.page}` });
}

/** 数字键 1-9：用第 N 套预设标注当前选区；无选区或无该键位时返回 false，交回原有按键行为 */
function applyQuickByHotkey(key) {
  const preset = quickPresetByHotkey(quickProfile(), key);
  if (!preset) return false;
  const anchor = readSelection();
  if (!anchor) return false;
  applyQuickPreset(anchor, preset, 'hotkey');
  return true;
}

/** 初始化快捷标注面板（顶栏「＋快捷标注」按钮 / Alt+S 共用） */
function initQuickMarks() {
  const panel = el('quick-panel');
  quickState.panel = mountQuickPanel(panel, {
    onChange: (profile) => {
      quickState.profile = profile;
      // 面板里点「激活」/改样式后，顶栏按钮标题与高亮要立刻跟上
      syncQuickButton();
    },
    onClose: () => {
      // 面板是 fixed 浮层，不占布局，关闭时无需重排页面，只同步按钮态
      syncQuickButton();
    },
  });
  const btn = el('quick-open');
  if (btn) {
    btn.addEventListener('click', () => {
      quickState.panel.toggle();
      syncQuickButton();
    });
  }
  syncQuickButton();
}

function syncQuickButton() {
  const btn = el('quick-open');
  if (!btn) return;
  const p = currentQuickPreset();
  const open = quickState.panel?.isOpen?.() ?? false;
  btn.classList.toggle('on', open);
  btn.title = p
    ? `快捷标注预设（Alt+S）：当前「${p.name}」键 ${p.hotkey}；Shift+拖选/双击直接标注；选中后按 1-9 换套`
    : '快捷标注预设（Alt+S）';
  btn.dataset.active = p ? p.id : '';
}

/** P1 初始化：挂文本层、绑工具条、监听选区变化 */
function initUserAnnotations() {
  const host = el('page-wrap');
  const layer = el('text-layer');
  if (host && layer) {
    mountTextLayer(host, layer, {
      onSelect: (anchor) => (anchor ? showToolbar(anchor) : hideToolbar()),
      // Shift 拖选松开 / Shift 双击选词 → 直接用激活预设标注，不弹工具条
      onQuick: (anchor, ctx) => applyQuickPreset(anchor, currentQuickPreset(), ctx?.source ?? 'quick'),
    });
  } else {
    console.warn('[P1] 文本层容器缺失，选区能力不可用');
  }

  applyAuthorDistinguish(localStorage.getItem(DIST_KEY) !== '0');

  const bar = el('sel-toolbar');
  if (bar) bindToolbar(bar);

  // selectionchange 节流 60ms（设计文档 §2），避免拖选过程中每帧读选区
  let timer = 0;
  document.addEventListener('selectionchange', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const anchor = readSelection();
      if (anchor) {
        showToolbar(anchor);
        return;
      }
      const active = document.activeElement;
      if (active && active.closest && active.closest('#sel-toolbar, #popover')) return;
      if (!document.querySelector('#popover:not([hidden])')) hideToolbar();
    }, 60);
  });

  // 页面滚动后工具条会脱离选区，直接收起，避免浮在错位处
  window.addEventListener('scroll', () => hideToolbar(), true);

  // Alt+A：切换人类标注视觉区分开关
  document.addEventListener('keydown', (ev) => {
    if (ev.altKey && (ev.key === 'a' || ev.key === 'A')) {
      ev.preventDefault();
      toggleAuthorDistinguish();
      return;
    }
    // Alt+G：切换密度闸门开关（拦截 ↔ 直接越闸）
    if (ev.altKey && (ev.key === 'g' || ev.key === 'G')) {
      ev.preventDefault();
      toggleHumanGate();
      return;
    }
    // Alt+S：打开/关闭快捷标注预设面板（输入框内保留浏览器原行为）
    if (ev.altKey && (ev.key === 's' || ev.key === 'S')) {
      const t = ev.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLElement && t.isContentEditable)
      ) {
        return;
      }
      ev.preventDefault();
      quickState.panel?.toggle();
      syncQuickButton();
    }
  });
}

/* ------------------------------------------------------------------ */
/* 字符盒（TextMap 可视化，验收开关）                                   */
/* ------------------------------------------------------------------ */

function drawCharBoxes() {
  const canvas = el('charbox-canvas');
  const wrap = el('page-wrap');
  const cssW = parseFloat(wrap.style.width) || 0;
  const cssH = parseFloat(wrap.style.height) || 0;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(cssW * dpr));
  canvas.height = Math.max(1, Math.floor(cssH * dpr));
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  state.charBoxRenders += 1;

  if (!state.showCharBoxes) return;
  const pageData = state.pageMap.get(state.page);
  if (!pageData) return;

  const s = state.scale;
  // 行框：蓝
  ctx.strokeStyle = 'rgba(47, 107, 166, 0.5)';
  ctx.lineWidth = 1;
  for (const line of pageData.lines ?? []) {
    const [x0, y0, x1, y1] = line.bbox;
    ctx.strokeRect(Math.round(x0 * s) + 0.5, Math.round(y0 * s) + 0.5, Math.max(1, (x1 - x0) * s - 1), Math.max(1, (y1 - y0) * s - 1));
  }
  // 字符框：赭红
  ctx.strokeStyle = 'rgba(163, 45, 45, 0.7)';
  for (const line of pageData.lines ?? []) {
    for (const ch of line.chars ?? []) {
      const [x0, y0, x1, y1] = ch.bbox;
      ctx.strokeRect(
        Math.round(x0 * s) + 0.5,
        Math.round(y0 * s) + 0.5,
        Math.max(1, (x1 - x0) * s - 1),
        Math.max(1, (y1 - y0) * s - 1),
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* 右侧批注栏                                                          */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* P3 审阅与密度                                                        */
/* ------------------------------------------------------------------ */

const STATUS_LABEL = { pending: '待审', accepted: '已采纳', rejected: '已驳回' };
const STATUS_CLS = { pending: 'st-pending', accepted: 'st-accepted', rejected: 'st-rejected' };

/** 批量审阅：ids 或 filter + status，返回 { updated, ids } */
async function reviewApi(payload) {
  const res = await fetch(`/books/${encodeURIComponent(state.bookId)}/annotations/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) {
    throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
  }
  // daemon 直接平铺返回 { ok, matched, updated, ids }；保留 data 兼容层
  return json?.data ?? json ?? {};
}

/** 审阅单条：pending → accepted / rejected */
async function reviewOne(ann, status, event) {
  if (event) event.stopPropagation();
  if (!state.bookId) return;
  try {
    await reviewApi({ ids: [ann.id], status });
    // 服务端会广播 annotation.updated；本地先乐观更新避免等待
    ann.status = status;
    renderRail();
    drawAnnotations();
    refreshDensity();
  } catch (err) {
    el('rail-foot').textContent = `审阅失败：${err.message}`;
  }
}

/** 本页批量审阅：只针对 pending 条目，避免误改已定稿 */
async function reviewPage(status) {
  const ids = annotationsOnPage()
    .filter((a) => (a.status ?? 'pending') === 'pending')
    .map((a) => a.id);
  if (!ids.length) {
    el('rail-foot').textContent = '本页没有待审标注';
    return;
  }
  try {
    const r = await reviewApi({ ids, status });
    el('rail-foot').textContent = `本页已${STATUS_LABEL[status] ?? status} ${r.updated ?? 0} 条（命中 ${r.matched ?? ids.length}）`;
  } catch (err) {
    el('rail-foot').textContent = `批量审阅失败：${err.message}`;
  }
}

/** 拉取当前页密度（超限即高亮），失败静默只在 chip 上标注 */
/**
 * P7：密度闸门设置项。
 *
 * 为什么单独拉一次 GET /settings：闸门值可能来自环境变量覆盖（gate_source='env'），
 * 那种情况下前端不该让用户以为改得动——所以按 gate_source 决定是否禁用下拉。
 */
async function initGateSelect() {
  const sel = el('gate-select');
  if (!sel) return;
  const apply = (payload) => {
    const gate = payload?.settings?.density_gate ?? payload?.density_gate ?? 'off';
    sel.value = gate;
    // gate_source='env' 表示 daemon 被环境变量钉死，UI 改了也不生效，直接置灰
    const source = payload?.gate_source ?? '';
    sel.dataset.source = source;
    sel.disabled = source === 'env';
    sel.title = source === 'env'
      ? '当前由环境变量 SHUGU_DENSITY_GATE 固定，前端不可改'
      : '密度闸门（P7）：off 全豁免 / teaching-only 只放行教学程度标注 / all 全量拦截';
  };

  try {
    const res = await fetch('/settings').then((r) => r.json());
    apply(res);
  } catch (err) {
    sel.title = `闸门设置读取失败：${err.message}`;
  }

  sel.addEventListener('change', async () => {
    const next = sel.value;
    try {
      const res = await fetch('/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        // 注意：后端只接受 { density_gate }，多余字段会 400，这里不要顺手带别的
        body: JSON.stringify({ density_gate: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      apply(payload);
      notify(`密度闸门已切换为 ${next}`);
    } catch (err) {
      notify(`闸门切换失败：${err.message}`, true);
      // 回滚到服务端现值，避免下拉与真实状态不一致
      try {
        apply(await fetch('/settings').then((r) => r.json()));
      } catch {
        /* 读不回来就保持原样，下一次 settings.updated 广播会纠正 */
      }
    }
  });
}

async function refreshDensity() {
  const chip = el('density-chip');
  if (!chip) return;
  if (!state.bookId) {
    chip.textContent = '密度 —';
    chip.dataset.bad = '0';
    return;
  }
  try {
    const res = await fetch(
      `/books/${encodeURIComponent(state.bookId)}/annotations/density?page=${state.page}`,
    );
    const json = await res.json().catch(() => null);
    // daemon 直接平铺返回 { ok, density }，兼容 data 包裹
    const d = json?.density ?? json?.data?.density;
    const p = d?.pages?.[0];
    if (!p) {
      chip.textContent = `P${state.page} 密度 0.0% · 0 条`;
      chip.dataset.bad = '0';
      chip.title = '本页暂无标注';
      return;
    }
    const pct = (p.ratio * 100).toFixed(1);
    chip.textContent = `P${p.page} 密度 ${pct}% · ${p.marks} 条${p.violations?.length ? ' · 超限' : ''}`;
    chip.dataset.bad = p.violations?.length ? '1' : '0';
    chip.title = p.violations?.length
      ? `超限项：${p.violations.join('；')}`
      : `页内覆盖 ${p.covered_chars}/${p.char_count} 字，上限 ${(Number(d.max_ratio) * 100).toFixed(0)}%`;
  } catch {
    chip.textContent = '密度 —';
    chip.dataset.bad = '0';
  }
}

/* ------------------------------------------------------------------ */
/* 右侧批注栏：只收「有内容」的批注                                    */
/* ------------------------------------------------------------------ */

/** 批注栏视角开关：'1' = 显示本页全部标注（含纯强调），'' = 只看有旁注的批注 */
const RAIL_SCOPE_KEY = 'shugu.railShowAll';

function railShowAll() {
  try {
    return localStorage.getItem(RAIL_SCOPE_KEY) === '1';
  } catch {
    return false;
  }
}

function setRailShowAll(on) {
  try {
    localStorage.setItem(RAIL_SCOPE_KEY, on ? '1' : '0');
  } catch {
    /* 隐私模式下写不了就只影响本次会话 */
  }
}

/**
 * 判定一条标注是否「有内容批注」：
 * 1) note 是非空字符串（真的写了旁注）；
 * 2) 或本会话中用户显式给它存过旁注（ann.notedByUser），即使文本被清空也保留在批注栏。
 * 纯强调型标注（打点/高亮/下划线等，note=null）不占批注栏位置。
 */
function hasRealNote(ann) {
  if (!ann) return false;
  if (typeof ann.note === 'string' && ann.note.trim()) return true;
  return ann.notedByUser === true;
}

function renderRail() {
  const all = annotationsOnPage().slice();
  const order = { 3: 0, 2: 1, 1: 2 };
  all.sort((a, b) => (order[a.level ?? 2] ?? 3) - (order[b.level ?? 2] ?? 3));

  const noted = all.filter(hasRealNote);
  const showAll = railShowAll();
  const list = showAll ? all : noted;
  const hiddenCount = all.length - noted.length;

  // 顶部开关：默认关（只看有旁注），开启后回到全量视角
  const scope = el('rail-scope');
  if (scope) {
    scope.dataset.on = showAll ? '1' : '0';
    scope.textContent = showAll ? '显示纯标注 · 开' : '显示纯标注';
    scope.title = showAll
      ? `当前显示本页全部 ${all.length} 条标注（含 ${hiddenCount} 条纯强调标注），点击只看有旁注的批注`
      : `当前只看有旁注的批注，已隐藏 ${hiddenCount} 条纯强调标注；点击显示全部`;
  }
  const counter = el('rail-count');
  if (counter) {
    counter.textContent = !showAll && hiddenCount > 0 ? `${list.length}/${all.length}` : String(list.length);
    counter.title = `本页共 ${all.length} 条标注，其中 ${noted.length} 条有旁注、${hiddenCount} 条为纯强调标注`;
  }

  // 本页待审统计 + 工具条显隐（按全量算，与「全部采纳/驳回」作用范围一致）
  const pendingCount = all.filter((a) => (a.status ?? 'pending') === 'pending').length;
  const tools = el('rail-tools');
  if (tools) {
    tools.hidden = pendingCount === 0;
    el('rail-pending').textContent = `${pendingCount} 条待审`;
  }

  const box = el('rail-list');
  box.innerHTML = '';
  if (!list.length) {
    box.innerHTML = all.length
      ? `<div class="rail-empty">本页 ${all.length} 条标注都没有旁注<br />点右上「显示纯标注」查看全部打点与划线</div>`
      : `<div class="rail-empty">本页暂无批注<br />Agent 提交后会实时出现在这里</div>`;
    return;
  }

  for (const ann of list) {
    const tag = tagFor(ann);
    const card = document.createElement('div');
    card.className = 'card';
    card.dataset.annId = ann.id;
    card.dataset.level = String(ann.level ?? 2);
    const st = ann.status ?? 'pending';
    card.innerHTML = `
      <div class="card-head">
        <span>${esc(tag.text)}</span>
        <span>·</span>
        <span>${esc(MODE_LABEL[ann.mode] ?? ann.mode ?? '')}</span>
        <span class="st-badge ${STATUS_CLS[st] ?? ''}" style="margin-left:auto">${esc(STATUS_LABEL[st] ?? st)}</span>
      </div>
      <div class="card-quote">${esc(ann.anchor?.quote ?? '')}</div>
      ${ann.note ? `<div class="card-note">${esc(ann.note)}</div>` : ''}
      <div class="card-acts">
        <button class="mini act-accept"${st === 'accepted' ? ' disabled' : ''}>采纳</button>
        <button class="mini act-reject"${st === 'rejected' ? ' disabled' : ''}>驳回</button>
        <button class="mini act-pending"${st === 'pending' ? ' disabled' : ''}>回退待审</button>
      </div>
    `;
    card.querySelector('.act-accept').addEventListener('click', (e) => reviewOne(ann, 'accepted', e));
    card.querySelector('.act-reject').addEventListener('click', (e) => reviewOne(ann, 'rejected', e));
    card.querySelector('.act-pending').addEventListener('click', (e) => reviewOne(ann, 'pending', e));
    card.addEventListener('click', () => {
      const anchor = document.querySelector(`#overlay [data-ann-id="${CSS.escape(ann.id)}"]`);
      if (anchor) {
        anchor.scrollIntoView({ block: 'center', behavior: 'smooth' });
        showPopover(ann, anchor);
      }
      flashAnn(ann.id);
    });
    box.appendChild(card);
  }
}

/* ------------------------------------------------------------------ */
/* WebSocket 实时                                                      */
/* ------------------------------------------------------------------ */

function markRendered(annId, serverAt, event) {
  const at = Date.now();
  const latency = serverAt ? at - Date.parse(serverAt) : null;
  const rec = { at, serverAt: serverAt ?? null, latencyMs: latency, event, page: state.page };
  state.renderedAt[annId] = rec;
  state.renderLog[annId] = rec;
  const keys = Object.keys(state.renderLog);
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete state.renderLog[k];
  state.lastLatencyMs = latency;
  el('rail-foot').textContent =
    latency === null
      ? `已渲染标注 ${annId}`
      : `最近一条「${event}」渲染延迟 ${latency} ms（服务端广播 → 页面显示）`;
}

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.addEventListener('open', () => setConn(true, '实时已连接'));
  ws.addEventListener('close', () => {
    setConn(false, '断线重连中…');
    setTimeout(connectWs, 1500);
  });
  ws.addEventListener('error', () => ws.close());
  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleEvent(msg);
  });
}

function handleEvent(msg) {
  const { event, data, at } = msg ?? {};

  if (event === 'hello') {
    setConn(true, '实时已连接');
    return;
  }
  if (event === 'book.imported') {
    loadBooks();
    return;
  }

  // P7：闸门设置被别的端/别的标签页改了，跟着同步，避免两处显示不一致
  if (event === 'settings.updated') {
    const sel = el('gate-select');
    const gate = data?.settings?.density_gate ?? data?.density_gate;
    if (sel && gate) {
      sel.value = gate;
      sel.dataset.source = data?.gate_source ?? sel.dataset.source ?? '';
      sel.disabled = sel.dataset.source === 'env';
    }
    return;
  }

  if (event === 'annotation.added' || event === 'annotation.updated') {
    if (!data?.id) return;
    if (data.book_id && state.bookId && data.book_id !== state.bookId) return;
    const idx = state.annotations.findIndex((a) => a.id === data.id);
    if (idx >= 0) state.annotations[idx] = data;
    else state.annotations.push(data);

    const touched = annPages(data);
    if (touched.includes(Number(state.page))) {
      drawAnnotations();
      renderRail();
      refreshDensity();
      markRendered(data.id, at, event);
    } else {
      el('rail-foot').textContent = `其他页新增标注（P${touched[0] ?? '?'}），翻页可见`;
    }
    return;
  }

  if (event === 'annotation.deleted') {
    const id = data?.id;
    if (!id) return;
    state.annotations = state.annotations.filter((a) => a.id !== id);
    drawAnnotations();
    renderRail();
    refreshDensity();
    hidePopover();
    return;
  }

  // 活页纸：sheet.created / sheet.updated / sheet.deleted
  if (typeof event === 'string' && event.startsWith('sheet.')) {
    handleSheetEvent(msg);
  }
}

/* ------------------------------------------------------------------ */
/* UI 绑定                                                             */
/* ------------------------------------------------------------------ */

function bindUi() {
  el('book-select').addEventListener('change', (ev) => {
    const bookId = ev.target.value;
    if (bookId) openBook(bookId, 1).catch((err) => showBoot(`载入失败：${err.message}`, true));
  });

  el('prev').addEventListener('click', () => goToPage(state.page - 1));
  el('next').addEventListener('click', () => goToPage(state.page + 1));
  el('page-input').addEventListener('change', (ev) => {
    const n = Number(ev.target.value);
    if (Number.isFinite(n)) goToPage(n);
  });

  el('zoom-in').addEventListener('click', () => {
    state.fit = false;
    state.manualScale = Math.min(4, state.scale * 1.15);
    renderPage();
  });
  el('zoom-out').addEventListener('click', () => {
    state.fit = false;
    state.manualScale = Math.max(0.3, state.scale / 1.15);
    renderPage();
  });
  el('zoom-fit').addEventListener('click', () => {
    state.fit = true;
    state.fitMode = 'page';
    renderPage();
  });
  el('zoom-width').addEventListener('click', () => {
    state.fit = true;
    state.fitMode = 'width';
    renderPage();
  });

  // 书架 / 导入入口
  el('shelf-open').addEventListener('click', () => openShelf());
  el('import-open').addEventListener('click', () => el('file-input').click());
  el('shelf-import').addEventListener('click', () => el('file-input').click());
  el('shelf-close').addEventListener('click', () => closeShelf());
  el('file-input').addEventListener('change', (ev) => {
    const files = ev.target.files;
    uploadFiles(files).finally(() => {
      ev.target.value = '';
    });
  });
  bindDropZone();

  // 批注栏收起：把横向空间让给书页
  el('rail-toggle').addEventListener('click', () => {
    const rail = el('rail');
    rail.classList.toggle('collapsed');
    if (state.ready) renderPage();
  });

  // 批注栏视角切换：默认只看有旁注的批注，开了才显示纯强调标注
  const railScope = el('rail-scope');
  if (railScope) {
    railScope.addEventListener('click', () => {
      const next = !railShowAll();
      setRailShowAll(next);
      renderRail();
      notify(next ? '批注栏：显示本页全部标注（含纯强调）' : '批注栏：只看有旁注的批注');
    });
  }

  // 快捷标注面板（顶栏按钮 + Alt+S）
  initQuickMarks();

  // 目录面板收起：折叠后释放 230px 给书页（与批注栏同样的重排逻辑）
  const tocToggle = el('toc-toggle');
  if (tocToggle) tocToggle.addEventListener('click', () => toggleTocPanel());

  // 活页纸 v2：顶栏入口 —— 当前页新建一张纸并直接抽出（无纸时也能起第一张）
  const sheetNewBtn = el('sheet-new');
  if (sheetNewBtn) {
    sheetNewBtn.addEventListener('click', async () => {
      if (!state.bookId) return;
      sheetNewBtn.disabled = true;
      try {
        const created = await createSheetOnPage();
        if (!created) sheetNewBtn.textContent = '建纸失败';
      } finally {
        sheetNewBtn.disabled = false;
      }
    });
  }

  el('charbox-toggle').addEventListener('change', (ev) => {
    state.showCharBoxes = ev.target.checked;
    drawCharBoxes();
  });

  // P3：本页批量审阅（无待审时工具条隐藏）
  el('rail-accept').addEventListener('click', () => reviewPage('accepted'));
  el('rail-reject').addEventListener('click', () => reviewPage('rejected'));

  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#popover') && !ev.target.closest('[data-ann-id]')) hidePopover();
  });

  document.addEventListener('keydown', (ev) => {
    // 输入类控件内不劫持方向键（popover 的旁注 textarea、纸面编辑器等）
    if (
      ev.target instanceof HTMLInputElement ||
      ev.target instanceof HTMLSelectElement ||
      ev.target instanceof HTMLTextAreaElement ||
      (ev.target instanceof HTMLElement && ev.target.isContentEditable)
    ) {
      if (ev.key === 'Escape') {
        // 面板内的输入框里按 Esc：先收面板，不留在输入态
        if (quickState.panel?.isOpen?.()) {
          quickState.panel.close();
          syncQuickButton();
        } else {
          ev.target.blur();
        }
      }
      return;
    }
    if (ev.key === 'ArrowLeft') goToPage(state.page - 1);
    if (ev.key === 'ArrowRight') goToPage(state.page + 1);
    if (ev.key === 'Escape') {
      hidePopover();
      if (quickState.panel?.isOpen?.()) {
        quickState.panel.close();
        syncQuickButton();
      }
      if (state.shelfOpen) closeShelf();
      return;
    }
    // 书架改 Ctrl/⌘+B：裸 B 让位给 P5 的框选模式（spec §10.4 快捷键总表）
    if ((ev.key === 'b' || ev.key === 'B') && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      if (state.shelfOpen) closeShelf();
      else openShelf();
    }
    // 数字键 1-9：有选中文字时按第 N 套预设标注；无选区则不改原有行为
    if (/^[1-9]$/.test(ev.key) && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      // 排除 #pdf-canvas 上的字符盒等交互区域，仅在有文本选区时生效
      if (applyQuickByHotkey(ev.key)) {
        ev.preventDefault();
        return;
      }
    }
    if (ev.key === 't' || ev.key === 'T') toggleTocPanel();
  });

  // 窗口缩放：适宽模式重算 scale，标注随 viewport 一起重排（不会飘）
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    const ratio = state.fit ? null : state.manualScale / state.fitScale;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (ratio !== null) state.manualScale = state.fitScale * ratio;
      if (state.ready) renderPage();
    }, 140);
  });
}

/* ------------------------------------------------------------------ */
/* 书架（书本管理与导入入口）                                          */
/* ------------------------------------------------------------------ */

function installDiagnostics() {
  window.__shuguDiagnostics = () => {
    const dots = { l1: 0, l2: 0, l3: 0 };
    document.querySelectorAll('#overlay .dot').forEach((d) => {
      if (d.classList.contains('l1')) dots.l1 += 1;
      else if (d.classList.contains('l2')) dots.l2 += 1;
      else dots.l3 += 1;
    });
    const pageAnns = annotationsOnPage();
    const levelCount = { 1: 0, 2: 0, 3: 0 };
    for (const a of pageAnns) if ((a.type ?? 'dot') === 'dot') levelCount[a.level ?? 2] += 1;
    const wrapRect = el('page-wrap').getBoundingClientRect();
    const stageRect = el('stage').getBoundingClientRect();
    return {
      ready: state.ready,
      bookId: state.bookId,
      page: state.page,
      numPages: state.numPages,
      scale: Number(state.scale.toFixed(4)),
      fit: state.fit,
      fitMode: state.fitMode,
      fitPageScale: Number(state.fitPageScale.toFixed(4)),
      fitWidthScale: Number(state.fitWidthScale.toFixed(4)),
      shelfOpen: state.shelfOpen,
      bookCount: state.books.length,
      pageBox: { w: Number(wrapRect.width.toFixed(1)), h: Number(wrapRect.height.toFixed(1)) },
      stageBox: { w: Number(stageRect.width.toFixed(1)), h: Number(stageRect.height.toFixed(1)) },
      // 整页是否完整落在舞台可视区域内（宽高不超，且上下不越界）
      pageFitsStage:
        wrapRect.height <= (state.availH ?? Infinity) + 1.5 &&
        wrapRect.width <= (state.availW ?? Infinity) + 1.5 &&
        wrapRect.top >= stageRect.top - 0.5 &&
        wrapRect.bottom <= stageRect.bottom + 0.5,
      overlayNodes: document.querySelectorAll('#overlay [data-ann-id]').length,
      dots,
      dotAnnotations: levelCount,
      annotationsOnPage: pageAnns.map((a) => ({ id: a.id, type: a.type, level: a.level ?? null, quote: a.anchor?.quote })),
      annotationsTotal: state.annotations.length,
      charBoxVisible: state.showCharBoxes,
      charBoxRenders: state.charBoxRenders,
      annRenders: state.annRenders,
      wsConnected: state.wsConnected,
      lastLatencyMs: state.lastLatencyMs,
      renderedIds: Object.keys(state.renderedAt),
      // P3 教学程度标注层：DOM 实数 + 模块内部指标（rAF 合并率、布局缓存命中、禁放区增量数、单帧耗时）
      teachingNodes: {
        boxes: document.querySelectorAll('.teach-box-layer .teach-box').length,
        stickers: document.querySelectorAll('.teach-sticker-layer .teach-sticker').length,
      },
      teaching: teachingStats(),
    };
  };
  /**
   * 锚点几何自检：把 overlay 实际 DOM 位置与「TextMap bbox × 当前 scale」的期望位置比对。
   * 用于验收「窗口缩放标注不飘」——任何算术定位都会在这里暴露。
   */
  window.__shuguAssertAnchors = (tolerancePx = 1.5) => {
    const wrap = el('page-wrap');
    const wrapRect = wrap.getBoundingClientRect();
    const borderX = wrap.clientLeft;
    const borderY = wrap.clientTop;
    const s = state.scale;
    const byId = new Map(state.annotations.map((a) => [a.id, a]));
    const rows = [];
    let maxDev = 0;

    // 同一标注会给每个字符画一个 dot：按 DOM 顺序与 bboxes 一一对应比对
    const groups = new Map();
    for (const node of document.querySelectorAll('#overlay [data-ann-id]')) {
      const id = node.dataset.annId;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(node);
    }

    for (const [id, nodes] of groups) {
      const ann = byId.get(id);
      if (!ann) continue;
      const boxes = boxesOnPage(ann, state.page);
      if (!boxes.length) continue;
      const isDot = nodes[0].classList.contains('dot');

      nodes.forEach((node, i) => {
        const rect = node.getBoundingClientRect();
        const left = rect.left - wrapRect.left - borderX;
        const top = rect.top - wrapRect.top - borderY;
        let devX;
        let devY;

        if (isDot) {
          const box = boxes[Math.min(i, boxes.length - 1)];
          const expX = ((box[0] + box[2]) / 2) * s - rect.width / 2;
          const expY = box[3] * s + 1.2;
          devX = Math.abs(left - expX);
          devY = Math.abs(top - expY);
        } else {
          // 行级标记（highlight/underline/wavy/strike/bracket）与锚点徽标：
          // 要求落点位于该标注 bbox 并集覆盖范围内（放宽字底/字侧偏移）
          const pad = tolerancePx + 6;
          const minX = Math.min(...boxes.map((b) => b[0])) * s - pad;
          const maxX = Math.max(...boxes.map((b) => b[2])) * s + pad;
          const minY = Math.min(...boxes.map((b) => b[1])) * s - pad;
          const maxY = Math.max(...boxes.map((b) => b[3])) * s + pad;
          const cx = left + rect.width / 2;
          const cy = top + rect.height / 2;
          devX = cx < minX ? minX - cx : cx > maxX ? cx - maxX : 0;
          devY = cy < minY ? minY - cy : cy > maxY ? cy - maxY : 0;
        }

        const dev = Math.max(devX, devY);
        maxDev = Math.max(maxDev, dev);
        rows.push({
          id,
          type: ann.type,
          level: ann.level ?? null,
          idx: i,
          size: `${rect.width.toFixed(1)}x${rect.height.toFixed(1)}`,
          devX: Number(devX.toFixed(2)),
          devY: Number(devY.toFixed(2)),
          ok: dev <= tolerancePx,
        });
      });
    }

    return {
      tolerancePx,
      scale: Number(s.toFixed(4)),
      pageW: Number(wrapRect.width.toFixed(2)),
      checked: rows.length,
      dotChecked: rows.filter((r) => r.type === ('dot')).length,
      maxDeviation: Number(maxDev.toFixed(2)),
      allWithinTolerance: rows.every((r) => r.ok),
      failures: rows.filter((r) => !r.ok).slice(0, 5),
      rows,
    };
  };

  /** 字符盒 overlay 是否真的画出了东西（统计非透明像素） */
  window.__shuguCharBoxPixels = () => {
    const canvas = el('charbox-canvas');
    const ctx = canvas.getContext('2d');
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let n = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 8) n += 1;
    return { width: canvas.width, height: canvas.height, opaquePixels: n };
  };

  Object.defineProperty(window, '__shuguRenderTimes', { get: () => state.renderLog, configurable: true });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

/** 活页纸 v2：记录批注栏是否由「抽纸」自动收起，还原时按原样恢复 */
let railAutoCollapsed = false;

/**
 * 活页纸 v2（A1）：抽出/还原时重算书页尺寸，并联动批注栏
 * - 抽出：自动收起批注栏，把宽度让给「书页 + 活页纸」两页并排
 * - 还原：恢复用户原先的批注栏状态
 */
function bindSheetLayout() {
  document.addEventListener('shugu:sheet-layout', (ev) => {
    const pulled = Boolean(ev.detail?.pulled);
    const rail = el('rail');
    if (rail) {
      if (pulled) {
        railAutoCollapsed = !rail.classList.contains('collapsed');
        if (railAutoCollapsed) rail.classList.add('collapsed');
      } else if (railAutoCollapsed) {
        rail.classList.remove('collapsed');
        railAutoCollapsed = false;
      }
    }
    if (state.ready) renderPage();
  });
}

async function boot() {
  installDiagnostics();
  bindUi();
  // P3：教学程度标注层挂载 + 点击转发到既有浮卡（复用现有交互，不新开通道，spec §16.1）
  mountTeachingLayer(el('page-wrap'));
  setTeachingCallbacks({
    // 点框 = 看这条标注的详情，与点打点/徽标完全同一条路径
    onBoxClick(annId, node) {
      const ann = state.annotations.find((a) => a.id === annId);
      if (!ann) return;
      hideHoverCard();
      showPopover(ann, node);
      flashAnn(annId);
    },
    // 点贴纸 = 选中并就地编辑（spec §10.2「贴纸优先命中」）；拖动由交互层自行接管
    onStickerClick(annId, stickerId) {
      hideHoverCard();
      openStickerEditor(annId, stickerId);
    },
  });
  // P5：交互层挂载。所有数据读写复用本文件既有通道（密度闸门 / 409 重试 / 局部重绘），
  // 交互层不直接 fetch，避免出现第二套写入语义。
  mountTeachingInteract({
    getPage: () => state.page,
    getScale: () => state.scale || 1,
    getPageSize: () => teachingContext().pageSize,
    getBookId: () => state.bookId,
    getAnnotations: () => state.annotations ?? [],
    getPageWrap: () => el('page-wrap'),
    notify,
    api: {
      // 走 submitAnnotation：密度闸门、422 越闸、按 id upsert 全部沿用，不另开接口
      create: (body) => submitAnnotation(body),
      patch: async (ann, patch) => {
        try {
          await patchAnnotation(ann, patch);
          return true;
        } catch (err) {
          notify(`修改失败：${err.message}`, true);
          return false;
        }
      },
      remove: async (ann) => {
        try {
          await removeAnnotation(ann);
        } catch (err) {
          notify(`删除失败：${err.message}`, true);
          return false;
        }
        state.annotations = (state.annotations ?? []).filter((a) => a.id !== ann.id);
        drawAnnotations();
        renderRail();
        refreshDensity();
        return true;
      },
      applyAnnotation: (ann) => {
        if (!ann?.id) return;
        const idx = (state.annotations ?? []).findIndex((a) => a.id === ann.id);
        if (idx >= 0) state.annotations[idx] = { ...state.annotations[idx], ...ann };
        else (state.annotations ??= []).push(ann);
        drawAnnotations();
        renderRail();
        refreshDensity();
      },
      refresh: () => {
        drawAnnotations();
        renderRail();
        refreshDensity();
      },
      createHighlight: () => createFromSelection('highlight'),
      openDetail: (ann, node) => {
        if (!ann) return;
        hideHoverCard();
        showPopover(
          ann,
          node ?? document.querySelector(`#overlay [data-ann-id="${CSS.escape(ann.id)}"]`) ?? el('page-wrap'),
        );
      },
      readSelection: () => selAnchor ?? readSelection(),
      // 框选创建用：按区间回读原文，保证 quote 与 char 区间严格一致
      readRange: (start, end) => readRange(start, end),
    },
  });
  // 顶栏「＋教学框」按钮：等价 B 键，键盘与鼠标两条入口都要有
  el('teach-box')?.addEventListener('click', () => enterBoxMode());
  // P7：密度闸门下拉（后端接口早已存在，这里补前端入口）
  initGateSelect();
  // P1：透明文本层 + 选区工具条（用户侧标注创建入口）
  initUserAnnotations();
  initSheetLayer({ getBookId: () => state.bookId, getPage: () => state.page });
  bindSheetLayout();
  setConn(false, '连接中…');
  try {
    await loadBooks();
    const params = new URLSearchParams(location.search);
    if (!state.books.length) {
      hideBoot();
      renderToc();
      openShelf();
      return;
    }
    if (params.get('shelf') === '1') openShelf();
    const wantBook = params.get('book');
    const bookId =
      wantBook && state.books.some((b) => b.book_id === wantBook) ? wantBook : state.books[0].book_id;
    const wantPage = Number(params.get('page')) || 1;
    await openBook(bookId, wantPage);
    // 活页纸 v2：启动后兜底再拉一次，确保纸层不因首屏渲染竞态而为空
  loadSheets().catch((err) => console.warn('活页纸载入失败', err));
    // 由独立笔记本「跳回原文」带过来：?ann=<标注id> 定位并高亮该标注
    const wantAnn = params.get('ann');
    if (wantAnn) focusAnnotation(wantAnn);
  } catch (err) {
    console.error(err);
    showBoot(`启动失败：${err?.message ?? err}`, true);
    return;
  }
  connectWs();
}

/**
 * 定位到指定标注：overlay 是异步渲染的，故轮询等元素出现（上限 3s）。
 * 供笔记本「跳回原文」使用，静态无副作用，找不到就静默放弃。
 */
function focusAnnotation(annId, tries = 0) {
  const sel = `#overlay [data-ann-id="${CSS.escape(annId)}"]`;
  const anchor = document.querySelector(sel);
  if (anchor) {
    anchor.scrollIntoView({ block: 'center', behavior: 'smooth' });
    try {
      flashAnn(annId);
      const ann = (state.annotations || []).find((a) => a.id === annId);
      if (ann) showPopover(ann, anchor);
    } catch (err) {
      console.warn('[notebook] 高亮标注失败', err);
    }
    return;
  }
  if (tries >= 30) return;
  setTimeout(() => focusAnnotation(annId, tries + 1), 100);
}

boot();
