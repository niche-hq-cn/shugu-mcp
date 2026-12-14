/**
 * P1 文本层（方案 A：透明文本层）
 * ------------------------------------------------------------------
 * 为什么需要：阅读器正文是 pdf-canvas 位图，没有字符级 DOM，无法用浏览器原生选区。
 * 本模块按 TextMap 的 CharBox 在 #page-wrap 内叠一层“透明文字 span”，
 * 位置/字号与位图逐字对齐，颜色透明——用户看到的是 PDF，选中的是 DOM 文本。
 *
 * 硬约束（docs/USER-FEATURES-DESIGN.md §6）：
 *  1. 锚点必须同时给 page 与字符偏移：本模块产出 char_start/char_end（canonical 口径，
 *     与 daemon textmap.buildBookIndex 一致：行文本按 "\n" 拼接）。
 *  2. #text-layer 在 #pdf-canvas 之上、#overlay(.dot) 之下，绝不遮挡打点点击。
 *  3. 大页（>3000 字符）分批创建 span，每批 300，用 rAF 逐批追加，避免长任务卡顿。
 */

const CHAR_BATCH = 300;
const BIG_PAGE_CHARS = 3000;
/** 与 daemon annotations.ts 的 quote 上限一致（2~120） */
const MAX_QUOTE_CHARS = 120;
const MIN_QUOTE_CHARS = 2;

let layerEl = null;
let hostEl = null;
let mounted = false;

const state = {
  page: 0,
  scale: 0,
  lines: [],
  chars: [],
  byIndex: new Map(),
  charText: new Map(),
  rendered: 0,
  rafId: 0,
};

let altAnchor = null;
/** Shift 拖选状态：{ idx, moved }。moved=false 表示只是 Shift+单击（保留原生扩展选区） */
let shiftAnchor = null;
let bindOpts = { onSelect: null, onQuick: null };

/* ------------------------------------------------------------------ */
/* 定位辅助                                                            */
/* ------------------------------------------------------------------ */

function findSpan(node) {
  let n = node && node.nodeType === 1 ? node : node?.parentElement;
  while (n && n !== layerEl) {
    if (n.dataset && n.dataset.charIndex !== undefined) return n;
    n = n.parentElement;
  }
  return null;
}

function charIndexAtPoint(x, y) {
  if (!layerEl) return null;
  const hit = document.elementFromPoint(x, y);
  const span = hit ? findSpan(hit) : null;
  if (!span) return null;
  const idx = Number(span.dataset.charIndex);
  return Number.isFinite(idx) ? idx : null;
}

/** 本页字符文本（行间补 "\n"，与 canonical 口径一致） */
function spanText(start, end) {
  let out = '';
  for (let i = start; i < end; i++) {
    const ch = state.charText.get(i);
    if (ch === undefined) {
      if (!out.endsWith('\n')) out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 按字符区间回读 canonical 文本（导出给框选创建用）。
 * 为什么必须回读：框选命中依赖 span 的真实几何，页面缩放/虚拟化会让部分 span 无尺寸而漏命中，
 * 若直接用「命中的字」拼 quote，会出现 quote 与 char_start/char_end 区间不一致 → daemon 422。
 */
export function readRange(start, end) {
  const range = pageRange();
  const s = Math.max(range.start, Math.min(start, end));
  let e = Math.min(range.end, Math.max(start, end));
  if (!(e > s)) return null;
  if (e - s > MAX_QUOTE_CHARS) e = s + MAX_QUOTE_CHARS;
  const quote = spanText(s, e);
  if (quote.replace(/\s/g, '').length < MIN_QUOTE_CHARS) return null;
  return { start: s, end: e, quote };
}

function pageRange() {
  if (!state.lines.length) return { start: 0, end: 0 };
  return {
    start: state.lines[0].char_start ?? 0,
    end: state.lines[state.lines.length - 1].char_end ?? 0,
  };
}

/* ------------------------------------------------------------------ */
/* 选区读取（供 reader.js 调用）                                        */
/* ------------------------------------------------------------------ */

/**
 * 读取当前选区，返回 SelectionAnchor：
 * { page, quote, char_start, char_end, segments, rect, truncated }
 * 非本页选区 / 空选区返回 null。
 */
export function readSelection() {
  if (!layerEl || !state.page) return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!layerEl.contains(range.commonAncestorContainer) && !layerEl.contains(range.startContainer)) {
    return null;
  }

  const sEl = findSpan(range.startContainer);
  const eEl = findSpan(range.endContainer);
  if (!sEl || !eEl) return null;

  let start = Number(sEl.dataset.charIndex);
  let end = Number(eEl.dataset.charIndex) + 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;

  // 单字不构成标注（daemon 要求 quote ≥ 2）
  if (end - start < MIN_QUOTE_CHARS) return null;

  // 超长选区按字符数截到 120，保证与 daemon 的 quote 上限一致
  let truncated = false;
  if (end - start > MAX_QUOTE_CHARS) {
    end = start + MAX_QUOTE_CHARS;
    truncated = true;
  }

  const quote = spanText(start, end);
  if (quote.replace(/\s/g, '').length < MIN_QUOTE_CHARS) return null;

  const segments = [];
  for (const line of state.lines) {
    const ls = line.char_start ?? 0;
    const le = line.char_end ?? ls + (line.text ?? '').length;
    const s = Math.max(start, ls);
    const e = Math.min(end, le);
    if (e > s) segments.push({ page: state.page, char_start: s, char_end: e, quote: spanText(s, e) });
  }

  let rect = range.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) rect = sEl.getBoundingClientRect();

  return {
    page: state.page,
    quote,
    char_start: start,
    char_end: end,
    segments,
    rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
    truncated,
  };
}

/** 程序化选中 [startIdx, endIdx) —— 双击选词 / Alt 划选共用 */
export function selectRange(startIdx, endIdx) {
  if (!layerEl) return false;
  const s = Math.min(startIdx, endIdx);
  const e = Math.max(startIdx, endIdx);
  const a = state.byIndex.get(s);
  const b = state.byIndex.get(e - 1);
  if (!a || !b) return false;
  const range = document.createRange();
  range.setStart(a.firstChild ?? a, 0);
  range.setEnd(b.firstChild ?? b, (b.textContent ?? '').length);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

/* ------------------------------------------------------------------ */
/* Alt 划选 + 双击选词                                                  */
/* ------------------------------------------------------------------ */

function cjk(ch) {
  return /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(ch ?? '');
}

function wordChar(ch) {
  return /[A-Za-z0-9_'-]/.test(ch ?? '');
}

/** 自点击处向两侧扩词：CJK 连续串 / 拉丁字母数字串，最多 30 字 */
function expandWord(idx) {
  const ch = state.charText.get(idx);
  if (ch === undefined) return null;
  const isCjk = cjk(ch);
  const inClass = (c) => (isCjk ? cjk(c) : wordChar(c));
  let s = idx;
  let e = idx + 1;
  while (s - 1 >= 0 && inClass(state.charText.get(s - 1)) && idx - s < 30) s--;
  while (inClass(state.charText.get(e)) && e - idx < 30) e++;
  return { s, e };
}

function onMouseDown(ev) {
  if (ev.button !== 0) return;
  // Alt 拖选：精确划选（既有行为，保持不变）
  if (ev.altKey) {
    const idx = charIndexAtPoint(ev.clientX, ev.clientY);
    if (idx === null) return;
    ev.preventDefault();
    altAnchor = idx;
    selectRange(idx, idx + 1);
    return;
  }
  // Shift 拖选：按下时先不拦截，保留 Shift+单击扩展选区的原生行为；
  // 一旦检测到真实拖动，onMouseMove 切换为本层精确字符划选，松开即按预设标注。
  if (ev.shiftKey) {
    const idx = charIndexAtPoint(ev.clientX, ev.clientY);
    if (idx === null) return;
    shiftAnchor = { idx, moved: false };
  }
}

function onMouseMove(ev) {
  if (altAnchor !== null) {
    const idx = charIndexAtPoint(ev.clientX, ev.clientY);
    if (idx === null) return;
    ev.preventDefault();
    selectRange(altAnchor, idx + 1);
    return;
  }
  if (!shiftAnchor) return;
  const idx = charIndexAtPoint(ev.clientX, ev.clientY);
  if (idx === null) return;
  if (!shiftAnchor.moved && idx === shiftAnchor.idx) return;
  shiftAnchor.moved = true;
  ev.preventDefault();
  selectRange(shiftAnchor.idx, idx + 1);
}

function onMouseUp() {
  if (altAnchor !== null) {
    altAnchor = null;
    if (typeof bindOpts.onSelect === 'function') bindOpts.onSelect(readSelection(), { source: 'alt' });
    return;
  }
  if (!shiftAnchor) return;
  const st = shiftAnchor;
  shiftAnchor = null;
  // 只有 Shift+单击（未拖动）→ 不标注，保留浏览器扩展选区的结果交给工具条
  if (!st.moved) return;
  const anchor = readSelection();
  if (!anchor) return;
  if (typeof bindOpts.onQuick === 'function') bindOpts.onQuick(anchor, { source: 'shift-drag' });
  else if (typeof bindOpts.onSelect === 'function') bindOpts.onSelect(anchor, { source: 'shift-drag' });
}

function onDblClick(ev) {
  const idx = charIndexAtPoint(ev.clientX, ev.clientY);
  if (idx === null) return;
  const word = expandWord(idx);
  if (!word) return;
  ev.preventDefault();
  if (!selectRange(word.s, word.e)) return;
  const anchor = readSelection();
  if (!anchor) return;
  // Shift+双击 → 直接用激活预设标注；普通双击 → 照旧浮出工具条
  if (ev.shiftKey && typeof bindOpts.onQuick === 'function') {
    bindOpts.onQuick(anchor, { source: 'shift-dblclick' });
  } else if (typeof bindOpts.onSelect === 'function') {
    bindOpts.onSelect(anchor, { source: 'dblclick' });
  }
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */

/**
 * 挂载文本层。host 为 #page-wrap，layer 为 #text-layer。
 * options.onSelect(anchor|null, ctx) 在 Alt 划选/双击选词结束时回调，便于立即浮出工具条；
 * options.onQuick(anchor, ctx) 在 Shift 拖选松开 / Shift 双击选词时回调，
 *   ctx.source 取值 'shift-drag' | 'shift-dblclick'，供阅读器直接按预设落标注。
 */
export function mountTextLayer(host, layer, options = {}) {
  hostEl = host;
  layerEl = layer;
  bindOpts = Object.assign({ onSelect: null, onQuick: null }, options);
  if (mounted || !layerEl) return;
  mounted = true;
  layerEl.addEventListener('mousedown', onMouseDown);
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);
  layerEl.addEventListener('dblclick', onDblClick);
}

/** 清空本页字符 span（翻页 / 关闭书本时调用） */
export function clearTextLayer() {
  if (state.rafId) cancelAnimationFrame(state.rafId);
  state.rafId = 0;
  state.page = 0;
  state.scale = 0;
  state.lines = [];
  state.chars = [];
  state.byIndex.clear();
  state.charText.clear();
  state.rendered = 0;
  altAnchor = null;
  shiftAnchor = null;
  if (layerEl) {
    layerEl.innerHTML = '';
    layerEl.style.height = '';
  }
}

/**
 * 同步当前页字符层。pageData 为 textmap.pages 的一项；scale 为 pt → px 的换算系数。
 * 同页同缩放重复调用直接跳过（renderPage 会被多次触发）。
 */
export function syncTextLayer(pageData, scale) {
  // 本页无 textmap（旧书未生成索引）时必须清空，否则残留上一页的 span 会让选区算错页
  if (!layerEl || !pageData || !Array.isArray(pageData.lines)) {
    if (layerEl && state.chars.length) clearTextLayer();
    return;
  }
  if (state.page === pageData.page && state.scale === scale) return;

  clearTextLayer();
  state.page = pageData.page;
  state.scale = scale;

  let total = 0;
  for (const line of pageData.lines) total += (line.chars ?? []).length;

  // 行文本在 canonical 中按 "\n" 分隔，本层仅记录实体字符与行边界
  state.lines = pageData.lines.map((line) => ({
    char_start: line.char_start ?? 0,
    char_end: line.char_end ?? (line.char_start ?? 0) + (line.chars ?? []).length,
    text: line.text ?? '',
  }));

  const items = [];
  for (const line of pageData.lines) {
    const base = line.char_start ?? 0;
    const chars = line.chars ?? [];
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const idx = base + i;
      if (ch?.c) state.charText.set(idx, ch.c);
      const [x0, y0, x1, y1] = ch.bbox ?? [0, 0, 0, 0];
      const w = Math.max(0.5, (x1 - x0) * scale);
      const h = Math.max(0.5, (y1 - y0) * scale);
      const span = document.createElement('span');
      span.className = 'tl-ch';
      span.dataset.charIndex = String(idx);
      span.textContent = ch.c ?? '';
      span.style.cssText =
        `left:${(x0 * scale).toFixed(2)}px;top:${(y0 * scale).toFixed(2)}px;` +
        `width:${w.toFixed(2)}px;height:${h.toFixed(2)}px;font-size:${(h * 0.88).toFixed(2)}px;` +
        `line-height:${h.toFixed(2)}px;`;
      state.byIndex.set(idx, span);
      state.chars.push(span);
      items.push(span);
    }
  }

  // 大页分批：每批 300，rAF 逐批追加，避免一次性插入几千节点造成长任务
  const batch = total > BIG_PAGE_CHARS ? CHAR_BATCH : items.length || 1;
  let from = 0;
  const flush = () => {
    const to = Math.min(items.length, from + batch);
    for (let i = from; i < to; i++) layerEl.appendChild(items[i]);
    from = to;
    state.rendered = from;
    if (from < items.length) {
      state.rafId = requestAnimationFrame(flush);
    } else {
      state.rafId = 0;
    }
  };
  flush();
}

/** 诊断用：本层已渲染字符数 / 总分批状态 */
export function textLayerStats() {
  return {
    mounted,
    page: state.page,
    scale: state.scale,
    chars: state.chars.length,
    rendered: state.rendered,
    pending: state.rafId !== 0,
    pageRange: pageRange(),
  };
}
