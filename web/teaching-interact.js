/**
 * 书蛊 · 教学程度标注交互层（P5 用户交互 + P4 贴纸拖动定稿）
 *
 * 设计真源：temp/spec-teaching-level-mark.md
 *   §10.1 创建（框选 B / 贴纸输入 / Ctrl+Enter 保存 / Esc 取消）
 *   §10.2 选中与编辑（框/贴纸命中、浮出小工具条、双击详情）
 *   §10.3 删除（Delete/Backspace 二次确认、8 秒内 Ctrl+Z 撤销）
 *   §10.4 快捷键总表
 *   §5.5  贴纸拖动定稿 → layout='pinned'
 *   §14   验收：创建/编辑/删除/拖动全流程不刷新页面
 *
 * 职责边界（刻意收窄）：
 *   - 只负责「用户输入的解析与 UI 承载」，不持有阅读器全局 state，也不直接画框画贴纸；
 *   - 数据写入统一走 mount 时注入的 api（reader.js 提供 state 同步与重绘），
 *     本模块只对「贴纸级」接口自行发 HTTP（reader.js 无同类函数，避免重复造 state 同步逻辑）；
 *   - 渲染仍由 teaching-render.js 负责，本模块改完数据只调 ctx.applyAnnotation / ctx.refresh。
 *
 * 分层与 z-index（与 teaching-render.js 对齐）：
 *   #overlay 3 → 框层 4 → 贴纸层 5 → 本模块框选层/小工具条 6 → 程度选择器/贴纸编辑器 7
 *
 * 快捷键（capture 阶段优先，spec §10.4）：
 *   B 框选 · Shift+拖 自由矩形 · H 高亮 · Delete/Backspace 删除选中
 *   Enter 编辑首张贴纸 · Esc 取消 · Ctrl+Z 撤销删除/贴纸移动 · Tab 切换贴纸
 */

import { TEACHING_VISUAL } from './teaching-render.js';

/* ------------------------------------------------------------------ */
/* 常量（唯一来源，禁止散落魔法数）                                      */
/* ------------------------------------------------------------------ */

/** 四态顺序（UI 呈现顺序，与 spec §3 一致） */
export const TEACHING_ORDER = ['core', 'familiar', 'skip', 'unmentioned'];

/** 四态中文名 */
export const TEACHING_LABEL = {
  core: '必学重点',
  familiar: '需要熟悉',
  skip: '已掌握跳过',
  unmentioned: '材料未提及',
};

/** 四态 hover 说明（措辞受 D2 约束：unmentioned 禁用「不用/不考」） */
export const TEACHING_HINT = {
  core: '考试或临床必用，贴纸默认展开',
  familiar: '需要熟悉，不必背到原文',
  skip: '已掌握，课堂快速掠过',
  unmentioned: '材料中未涉及，未获课堂说明，需自行判断',
};

/** 贴纸语气（tone）可选值，与 daemon VALID_STICKER_TONES 对齐 */
const STICKER_TONES = ['core', 'familiar', 'skip', 'unmentioned', 'plain'];

/** 删除撤销有效期（spec §10.3：8 秒） */
const UNDO_TTL_MS = 8000;

/** 判定「开始拖动」的像素阈值 */
const DRAG_START_PX = 3;

/** 框选矩形小于该边长视为误触 */
const MIN_BOX_PX = 6;

/** 字符锚定框的外扩边距（pt，D1 默认外扩） */
const BOX_PAD_PT = 2;

/** 与 PDF 导出 / textlayer 对齐的 quote 上限（daemon 侧 120 字） */
const MAX_QUOTE_CHARS = 120;

/** 拖动结束后抑制一次 click 的时长（避免拖动松手触发贴纸折叠切换） */
const CLICK_SUPPRESS_MS = 220;

/* ------------------------------------------------------------------ */
/* 模块状态                                                             */
/* ------------------------------------------------------------------ */

let ctx = null;

/** 本模块自建的 DOM（懒创建，换书不销毁） */
const ui = { draw: null, bar: null, picker: null, editor: null };

/** 当前模式：null | 'box'（框选） */
let mode = null;

/** 框选拖拽现场 */
let drag = null;

/** 当前选中：{ annId, stickerId } */
let selected = null;

/** 删除撤销记录：{ ann, at } */
let undoRec = null;

/** 贴纸编辑器状态：{ kind, annId?, stickerId?, teaching?, tone? } */
let editorState = null;

/** 拖动贴纸现场 */
let stickerDrag = null;

/** 拖动后抑制 click 的时间戳 */
let suppressClickUntil = 0;

/** 全局监听是否已绑定（mount 幂等） */
let bound = false;

/** 工具条观察器（#sel-toolbar 由 reader.js 重建时补回教学行） */
let toolbarObserver = null;

/* ------------------------------------------------------------------ */
/* 对外入口                                                             */
/* ------------------------------------------------------------------ */

/**
 * 挂载交互层。
 *
 * @param {object} options
 * @param {() => number} options.getPage        当前页（1-based）
 * @param {() => number} options.getScale       当前渲染缩放（px = pt × scale）
 * @param {() => {width:number,height:number}} options.getPageSize 当前页尺寸（pt）
 * @param {() => string} options.getBookId      当前书 id
 * @param {() => Array}  options.getAnnotations 当前标注数组
 * @param {() => HTMLElement} options.getPageWrap  #page-wrap
 * @param {object} options.api
 *   create(body)            -> Promise<Annotation|null>  创建标注（走 reader 的密度闸门通道）
 *   patch(ann, patch)       -> Promise<boolean>          改标注
 *   remove(ann)             -> Promise<boolean>          删标注（reader 内做 state 清理）
 *   applyAnnotation(ann)    -> void                      把服务端返回的最新标注写回 state 并重绘
 *   refresh()               -> void                      纯重绘（贴纸变更后）
 *   createHighlight()       -> void                      H 键：创建高亮标注
 *   openDetail(ann, node)   -> void                      打开详情浮卡
 * @param {(text:string, bad?:boolean) => void} options.notify
 */
export function mountTeachingInteract(options) {
  ctx = options;
  ensureDrawLayer();
  ensureSelBar();
  ensurePicker();
  ensureEditor();
  if (!bound) {
    bindGlobalOnce();
    bound = true;
  }
  watchSelToolbar();
  return {
    enterBoxMode,
    exitBoxMode,
    select,
    clearSelect,
    dispose,
  };
}

/** 换书/卸载：清掉所有瞬时状态，不给下一本书留脏数据 */
export function dispose() {
  exitBoxMode();
  closePicker();
  closeEditor();
  clearSelect();
  undoRec = null;
  stickerDrag = null;
  drag = null;
}

/** 当前交互态（供验收脚本读取，不参与业务） */
export function teachingInteractState() {
  return {
    mode,
    selected: selected ? { ...selected } : null,
    canUndo: Boolean(undoRec && Date.now() - undoRec.at <= UNDO_TTL_MS),
    editor: editorState ? { ...editorState } : null,
    pickerOpen: Boolean(ui.picker && !ui.picker.hidden),
    dragging: Boolean(stickerDrag && stickerDrag.moved),
  };
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

function byId(id) {
  return document.getElementById(id);
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function isEditable(node) {
  if (!node || !node.nodeType) return false;
  const tag = node.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(node.isContentEditable);
}

function findAnn(annId) {
  const list = ctx?.getAnnotations?.() ?? [];
  return list.find((a) => a.id === annId) ?? null;
}

function stickersOf(ann) {
  return Array.isArray(ann?.stickers) ? ann.stickers : [];
}

/** 视口坐标 → #page-wrap 局部坐标（px，相对页面左上角） */
function pointInWrap(ev) {
  const wr = ctx.getPageWrap().getBoundingClientRect();
  return { x: ev.clientX - wr.left, y: ev.clientY - wr.top };
}

/**
 * 归一化为左上/右下矩形。
 * 兼容两种入参形态：点 `{x,y}` 与拖拽态 `{x0,y0,x1,y1}`（P5 拖框直接用后者，
 * 早期只认点形态导致 rect 全为 NaN，落到后端就是空 rect）。
 */
function normRect(a, b) {
  const ax = Number(a?.x ?? a?.x0) || 0;
  const ay = Number(a?.y ?? a?.y0) || 0;
  const bx = Number(b?.x ?? b?.x1) || 0;
  const by = Number(b?.y ?? b?.y1) || 0;
  return {
    x0: Math.min(ax, bx),
    y0: Math.min(ay, by),
    x1: Math.max(ax, bx),
    y1: Math.max(ay, by),
  };
}

/** px 矩形裁剪到页面范围（pt 单位，供 loose rect 使用） */
function clampRectPt(rect, size) {
  const x0 = clamp(Math.round(rect.x0), 0, Math.max(0, size.width - 1));
  const y0 = clamp(Math.round(rect.y0), 0, Math.max(0, size.height - 1));
  const x1 = clamp(Math.round(rect.x1), x0 + 1, size.width);
  const y1 = clamp(Math.round(rect.y1), y0 + 1, size.height);
  return { x0, y0, x1, y1 };
}

/** 统一 HTTP：返回 data，异常带 code/status 供 409 判定 */
async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) {
    const err = new Error(json?.error?.message ?? `HTTP ${res.status}`);
    err.code = json?.error?.code ?? '';
    err.status = res.status;
    throw err;
  }
  return json?.data ?? json ?? {};
}

/**
 * 贴纸类写入的 409 处理（spec §16.3：Agent/用户自由协作，rev 冲突重取一次再重放）。
 * 只有 8 秒内连续操作同一贴纸才会触发，故不做循环，最多重试 1 次。
 */
async function writeSticker(url, method, body, annId) {
  const ann = findAnn(annId);
  const payload = ann && Number.isFinite(Number(ann.rev)) ? { ...body, if_rev: Number(ann.rev) } : { ...body };
  try {
    return await request(method, url, payload);
  } catch (err) {
    if (err.status === 409 || /STALE_WRITE/.test(String(err.code))) {
      const fresh = await reloadAnnotations();
      const latest = fresh.find((a) => a.id === annId);
      if (!latest) throw err;
      ctx.applyAnnotation?.(latest);
      const rev = Number(latest.rev);
      return await request(method, url, { ...body, ...(Number.isFinite(rev) ? { if_rev: rev } : {}) });
    }
    throw err;
  }
}

/** 重取整本标注（409 后取最新 rev；只在冲突时调用，非热路径） */
async function reloadAnnotations() {
  const bid = ctx.getBookId();
  if (!bid) return ctx.getAnnotations() ?? [];
  const data = await request('GET', `/books/${encodeURIComponent(bid)}/annotations`);
  const list = data?.annotations?.annotations ?? data?.annotations ?? data?.items ?? [];
  return Array.isArray(list) ? list : [];
}

/** 选中高亮（框层/贴纸层统一用 body dataset，渲染层只认 dataset） */
function paintSelection(annId) {
  const wrap = ctx.getPageWrap();
  if (!wrap) return;
  for (const node of wrap.querySelectorAll('[data-ann-id]')) {
    if (annId && node.dataset.annId === annId) node.dataset.selected = '1';
    else delete node.dataset.selected;
  }
}

/* ------------------------------------------------------------------ */
/* 全局监听（只绑一次）                                                  */
/* ------------------------------------------------------------------ */

function bindGlobalOnce() {
  // capture 阶段：B/H/Delete/Enter/Ctrl+Z/Tab 需要在 reader.js 的全局 keydown 之前截住，
  // 否则 B 会先被 reader 当成「切书架」（P5 起 B 归框选，书架改 Ctrl+B）。
  document.addEventListener('keydown', onKeyDownCapture, true);
  // 点空白处取消选中（点在框/贴纸/小工具条/编辑器上时不动）
  document.addEventListener(
    'pointerdown',
    (ev) => {
      const t = ev.target;
      if (!t || !t.closest) return;
      if (
        t.closest('#teach-sel-bar') ||
        t.closest('#teach-level-picker') ||
        t.closest('#teach-sticker-editor') ||
        t.closest('.teach-sticker') ||
        t.closest('.teach-box') ||
        t.closest('#popover') ||
        t.closest('#sel-toolbar')
      )
        return;
      clearSelect();
      if (!t.closest('#teach-draw')) closePicker();
    },
    true,
  );
  // 贴纸拖动（spec §5.5）：贴纸节点由 teaching-render.js 生成，这里做事件委托
  document.addEventListener('pointerdown', onStickerPointerDown, true);
  document.addEventListener('pointermove', onStickerPointerMove, true);
  document.addEventListener('pointerup', onStickerPointerUp, true);
  document.addEventListener('pointercancel', onStickerPointerCancel, true);
  // 拖动结束后抑制一次 click，避免「拖完顺手把贴纸折叠了」
  document.addEventListener(
    'click',
    (ev) => {
      if (Date.now() > suppressClickUntil) return;
      const t = ev.target;
      if (!t || !t.closest || !t.closest('.teach-sticker')) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
    },
    true,
  );
}

function onKeyDownCapture(ev) {
  if (!ctx) return;
  if (isEditable(ev.target) || editorState) {
    // 编辑器内的 Esc / Ctrl+Enter 由编辑器自己处理
    return;
  }
  const key = ev.key;
  const lower = key.toLowerCase();
  const mod = ev.ctrlKey || ev.metaKey;

  // Ctrl+Z 撤销删除。过期与否统一交给 undoDelete 判断：
  // 过期时要给出「撤销窗口已过」提示，不能在这里静默 return。
  if (mod && lower === 'z' && !ev.shiftKey) {
    if (!undoRec) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    undoDelete();
    return;
  }

  // Esc：逐层退出，不阻止 reader 关闭浮卡等既有行为
  if (key === 'Escape') {
    if (ui.picker && !ui.picker.hidden) {
      closePicker();
      ev.stopImmediatePropagation();
      return;
    }
    if (mode) {
      exitBoxMode();
      ev.stopImmediatePropagation();
      return;
    }
    if (selected) {
      clearSelect();
    }
    return;
  }

  if (mod || ev.altKey) return;

  // Tab：多贴纸间切换
  if (key === 'Tab' && selected) {
    const list = stickersOf(findAnn(selected.annId));
    if (list.length > 1) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      cycleSticker(list);
      return;
    }
  }

  // Enter：编辑（或新建）首张贴纸
  if (key === 'Enter' && selected) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const ann = findAnn(selected.annId);
    if (!ann) return;
    const list = stickersOf(ann);
    const target = list.find((s) => s.id === selected.stickerId) ?? list[0];
    if (target) openEditor({ kind: 'edit-sticker', annId: ann.id, stickerId: target.id });
    else openEditor({ kind: 'add-sticker', annId: ann.id, teaching: ann.teaching ?? 'core' });
    return;
  }

  // Delete / Backspace：删除选中标注
  if ((key === 'Delete' || key === 'Backspace') && selected) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    deleteSelected();
    return;
  }

  // B：框选创建（书架让位给 Ctrl+B）
  if (lower === 'b') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    mode ? exitBoxMode() : enterBoxMode();
    return;
  }

  // H：高亮（沿用既有的选中文字标注通道）
  if (lower === 'h') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    ctx.api.createHighlight?.();
  }
}

/* ------------------------------------------------------------------ */
/* 框选层（spec §10.1）                                                 */
/* ------------------------------------------------------------------ */

function ensureDrawLayer() {
  if (ui.draw && ui.draw.isConnected) return ui.draw;
  const wrap = ctx.getPageWrap();
  if (!wrap) return null;
  const node = document.createElement('div');
  node.id = 'teach-draw';
  node.className = 'teach-draw-layer';
  node.hidden = true;
  node.innerHTML = '<div class="teach-draw-rect" hidden></div><div class="teach-draw-hint"></div>';
  wrap.appendChild(node);
  ui.draw = node;
  bindDrawLayer(node);
  return node;
}

function bindDrawLayer(node) {
  const rectEl = node.querySelector('.teach-draw-rect');

  const paint = () => {
    if (!drag) return;
    const r = normRect(drag, drag);
    rectEl.hidden = false;
    rectEl.style.left = `${r.x0}px`;
    rectEl.style.top = `${r.y0}px`;
    rectEl.style.width = `${Math.max(0, r.x1 - r.x0)}px`;
    rectEl.style.height = `${Math.max(0, r.y1 - r.y0)}px`;
  };

  node.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    node.setPointerCapture?.(ev.pointerId);
    const p = pointInWrap(ev);
    drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, moved: false, shift: ev.shiftKey };
    paint();
  });

  node.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    ev.preventDefault();
    const p = pointInWrap(ev);
    drag.x1 = p.x;
    drag.y1 = p.y;
    if (Math.abs(drag.x1 - drag.x0) > DRAG_START_PX || Math.abs(drag.y1 - drag.y0) > DRAG_START_PX) {
      drag.moved = true;
    }
    paint();
  });

  const finish = (ev) => {
    if (!drag) return;
    node.releasePointerCapture?.(ev.pointerId);
    const d = drag;
    drag = null;
    rectEl.hidden = true;
    const w = Math.abs(d.x1 - d.x0);
    const h = Math.abs(d.y1 - d.y0);
    if (!d.moved || w < MIN_BOX_PX || h < MIN_BOX_PX) {
      ctx.notify('框太小，已取消', true);
      return;
    }
    openPicker(normRect(d, d), d.shift);
  };

  node.addEventListener('pointerup', finish);
  node.addEventListener('pointercancel', () => {
    drag = null;
    rectEl.hidden = true;
  });
}

/** 进入框选模式（B 键 / 顶栏按钮） */
export function enterBoxMode() {
  if (!ctx) return;
  const node = ensureDrawLayer();
  if (!node) return;
  mode = 'box';
  node.hidden = false;
  document.body.dataset.teachMode = 'box';
  node.querySelector('.teach-draw-hint').textContent = '拖过要标注的文字后松手；按住 Shift 拖 = 自由矩形；Esc 退出';
  ctx.notify('框选模式：拖过文字松开即可标注，Esc 退出');
}

/** 退出框选模式 */
export function exitBoxMode() {
  mode = null;
  if (ui.draw) ui.draw.hidden = true;
  delete document.body.dataset.teachMode;
}

/* ------------------------------------------------------------------ */
/* 程度选择器（框选松手后 4 选 1）                                       */
/* ------------------------------------------------------------------ */

function ensurePicker() {
  if (ui.picker && ui.picker.isConnected) return ui.picker;
  const wrap = ctx.getPageWrap();
  if (!wrap) return null;
  const node = document.createElement('div');
  node.id = 'teach-level-picker';
  node.className = 'teach-level-picker';
  node.hidden = true;
  node.innerHTML = `
    <div class="tlp-title">标记为</div>
    <div class="tlp-list">
      ${TEACHING_ORDER.map(
        (k) =>
          `<button type="button" class="tlp-chip" data-teach-pick="${k}" style="--c:${TEACHING_VISUAL[k].color}" title="${TEACHING_HINT[k]}">${TEACHING_LABEL[k]}</button>`,
      ).join('')}
    </div>
    <div class="tlp-foot">
      <span class="tlp-hint"></span>
      <button type="button" class="tlp-cancel" data-teach-pick="cancel">取消</button>
    </div>
  `;
  wrap.appendChild(node);
  ui.picker = node;

  node.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  node.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-teach-pick]');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const pick = btn.dataset.teachPick;
    if (pick === 'cancel' || !pick) {
      closePicker();
      exitBoxMode();
      return;
    }
    const pending = node.__pending;
    closePicker();
    exitBoxMode();
    if (pending) createBoxFromRect(pending.rect, pending.loose, pick);
  });
  return node;
}

function openPicker(rectPx, loose) {
  const node = ensurePicker();
  if (!node) return;
  node.__pending = { rect: rectPx, loose };
  const wrap = ctx.getPageWrap();
  node.hidden = false;
  node.querySelector('.tlp-hint').textContent = loose ? '自由矩形（不锚定文字）' : '字符锚定 + 自动外扩边距';
  node.querySelectorAll('[data-teach-pick]').forEach((b) => b.classList.remove('on'));
  // 贴近矩形右下角，超出页边则回退到矩形内侧
  const w = node.offsetWidth || 240;
  const h = node.offsetHeight || 84;
  let left = rectPx.x1 + 8;
  let top = rectPx.y1 + 8;
  if (left + w > wrap.clientWidth - 4) left = Math.max(4, rectPx.x0 - w - 8);
  if (top + h > wrap.clientHeight - 4) top = Math.max(4, rectPx.y0 - h - 8);
  node.style.left = `${clamp(left, 4, Math.max(4, wrap.clientWidth - w - 4))}px`;
  node.style.top = `${clamp(top, 4, Math.max(4, wrap.clientHeight - h - 4))}px`;
}

function closePicker() {
  if (ui.picker) {
    ui.picker.hidden = true;
    ui.picker.__pending = null;
  }
}

/* ------------------------------------------------------------------ */
/* 框内字符命中（字符锚定 box 用）                                       */
/* ------------------------------------------------------------------ */

/**
 * 用 #text-layer 的逐字 span 反查框选矩形覆盖的字符区间。
 * textlayer.js 每个 span 恰好一个字（dataset.charIndex 为全文索引），故直接相交即命中。
 */
function charsInRect(rectPx) {
  const layer = byId('text-layer');
  if (!layer) return null;
  const wr = ctx.getPageWrap().getBoundingClientRect();
  const hits = [];
  for (const sp of layer.querySelectorAll('span[data-char-index]')) {
    const r = sp.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const x0 = r.left - wr.left;
    const x1 = r.right - wr.left;
    const y0 = r.top - wr.top;
    const y1 = r.bottom - wr.top;
    if (x1 <= rectPx.x0 || x0 >= rectPx.x1 || y1 <= rectPx.y0 || y0 >= rectPx.y1) continue;
    const idx = Number(sp.dataset.charIndex);
    if (!Number.isFinite(idx)) continue;
    hits.push({ idx, ch: sp.textContent ?? '' });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.idx - b.idx);
  const first = hits[0].idx;
  const last = hits[hits.length - 1].idx + 1;
  // 优先按区间回读原文：命中可能因 span 无几何而断档，拼接命中字会让 quote 短于区间 → 后端 422
  const rebuilt = ctx.api?.readRange?.(first, last) ?? null;
  if (rebuilt) return rebuilt;
  let start = first;
  let end = last;
  let quote = hits.map((h) => h.ch).join('');
  if (end - start > MAX_QUOTE_CHARS) {
    end = start + MAX_QUOTE_CHARS;
    quote = quote.slice(0, MAX_QUOTE_CHARS);
  }
  return { start, end, quote };
}

/* ------------------------------------------------------------------ */
/* 创建 box（spec §10.1）                                               */
/* ------------------------------------------------------------------ */

async function createBoxFromRect(rectPx, loose, teaching) {
  const scale = ctx.getScale() || 1;
  const page = ctx.getPage();
  const size = ctx.getPageSize();
  const body = {
    type: 'box',
    page,
    mode: 'self-study',
    status: 'accepted',
    author: { kind: 'human' },
    note: null,
    teaching,
  };

  if (loose) {
    const rect = clampRectPt(
      { x0: rectPx.x0 / scale, y0: rectPx.y0 / scale, x1: rectPx.x1 / scale, y1: rectPx.y1 / scale },
      size,
    );
    body.loose = true;
    body.rect = rect;
  } else {
    const hit = charsInRect(rectPx);
    if (!hit) {
      ctx.notify('框选没覆盖到文字；按住 Shift 拖拽可画自由矩形', true);
      return null;
    }
    if (hit.quote.replace(/\s/g, '').length < 2) {
      ctx.notify('至少覆盖 2 个字才能标注', true);
      return null;
    }
    body.char_start = hit.start;
    body.char_end = hit.end;
    body.quote = hit.quote;
  }

  const ann = await ctx.api.create(body);
  if (ann?.id) {
    select(ann.id);
    ctx.notify(`已标「${TEACHING_LABEL[teaching] ?? teaching}」，按 Enter 加贴纸`);
  }
  return ann ?? null;
}

/** 工具条入口：把「当前选中的文字」标成教学程度 box（spec §10.1 的选区创建通道） */
export async function createBoxFromSelection(teaching) {
  const wrap = ctx?.getPageWrap?.();
  if (!wrap) return null;
  const anchor = ctx.api.readSelection?.() ?? null;
  if (!anchor) {
    ctx.notify('请先在正文中拖选一段文字，或按 B 框选', true);
    return null;
  }
  const body = {
    type: 'box',
    page: anchor.page ?? ctx.getPage(),
    char_start: anchor.char_start,
    char_end: anchor.char_end,
    quote: anchor.quote,
    mode: 'self-study',
    status: 'accepted',
    author: { kind: 'human' },
    note: null,
    teaching,
  };
  const ann = await ctx.api.create(body);
  if (ann?.id) {
    select(ann.id);
    ctx.notify(`已标「${TEACHING_LABEL[teaching] ?? teaching}」，按 Enter 加贴纸`);
  }
  return ann ?? null;
}

/* ------------------------------------------------------------------ */
/* 选中与选中工具条（spec §10.2）                                        */
/* ------------------------------------------------------------------ */

/** 选中一条标注（可选指定贴纸） */
export function select(annId, stickerId = null) {
  const ann = findAnn(annId);
  if (!ann) return;
  selected = { annId, stickerId: stickerId ?? null };
  paintSelection(annId);
  syncSelBar(annId, ann, 0);
}

/**
 * 挂选中工具条。
 * 为什么需要重试：标注框由渲染层按 rAF 合批绘制，创建/改程度后这一刻页面上还没有对应 DOM，
 * 一次性查找会直接 hideSelBar，用户看到「点了没反应」。这里最多等 3 帧等它落地。
 */
function syncSelBar(annId, ann, tries) {
  const anchor = anchorNodeFor(annId);
  if (anchor) {
    showSelBar(anchor, ann);
    return;
  }
  hideSelBar();
  if (tries >= 3 || typeof requestAnimationFrame !== 'function') return;
  requestAnimationFrame(() => {
    if (selected?.annId !== annId) return;
    const cur = findAnn(annId);
    if (cur) syncSelBar(annId, cur, tries + 1);
  });
}

/** 清空选中 */
export function clearSelect() {
  selected = null;
  paintSelection(null);
  hideSelBar();
}

/** 找到标注在页面上的定位元素（优先贴纸，其次框） */
function anchorNodeFor(annId) {
  const wrap = ctx.getPageWrap();
  if (!wrap) return null;
  const sticker = wrap.querySelector(`.teach-sticker[data-ann-id="${cssEscape(annId)}"]`);
  if (sticker) return sticker;
  return wrap.querySelector(`.teach-box[data-ann-id="${cssEscape(annId)}"]`);
}

function cssEscape(v) {
  if (window.CSS?.escape) return window.CSS.escape(String(v));
  return String(v).replace(/["\\]/g, '\\$&');
}

function ensureSelBar() {
  if (ui.bar && ui.bar.isConnected) return ui.bar;
  const wrap = ctx.getPageWrap();
  if (!wrap) return null;
  const node = document.createElement('div');
  node.id = 'teach-sel-bar';
  node.className = 'teach-sel-bar';
  node.hidden = true;
  node.innerHTML = `
    <span class="tsb-key">程度</span>
    <span class="tsb-levels"></span>
    <span class="tsb-sep"></span>
    <button type="button" class="tsb-btn" data-teach-act="add-sticker" title="给这条标注加一张贴纸（Enter）">+贴纸</button>
    <button type="button" class="tsb-btn" data-teach-act="to-loose" title="字符锚定 → 自由矩形">转矩形</button>
    <button type="button" class="tsb-btn danger" data-teach-act="delete" title="删除（Delete）">删除</button>
  `;
  wrap.appendChild(node);
  ui.bar = node;

  node.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation();
    // 小工具条自身不能抢走正文焦点，否则一次点击就会清选区
    if (!String(ev.target.tagName).match(/INPUT|TEXTAREA/)) ev.preventDefault();
  });
  node.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-teach-act], [data-teach-set]');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const ann = selected ? findAnn(selected.annId) : null;
    if (!ann) return;
    if (btn.dataset.teachSet) {
      await setTeaching(ann, btn.dataset.teachSet);
      return;
    }
    const act = btn.dataset.teachAct;
    if (act === 'add-sticker') {
      openEditor({ kind: 'add-sticker', annId: ann.id, teaching: ann.teaching ?? 'core' });
    } else if (act === 'to-loose') {
      await toLooseRect(ann);
    } else if (act === 'delete') {
      deleteSelected();
    }
  });
  return node;
}

function showSelBar(anchorEl, ann) {
  const bar = ensureSelBar();
  if (!bar) return;
  // 程度 chip 随标注变化
  const levels = bar.querySelector('.tsb-levels');
  levels.innerHTML = TEACHING_ORDER.map((k) => {
    const on = (ann.teaching ?? '') === k ? ' on' : '';
    return `<button type="button" class="tsb-level${on}" data-teach-set="${k}" style="--c:${TEACHING_VISUAL[k].color}" title="${TEACHING_HINT[k]}">${TEACHING_LABEL[k]}</button>`;
  }).join('');

  bar.hidden = false;
  const wrap = ctx.getPageWrap();
  const wr = wrap.getBoundingClientRect();
  const r = anchorEl.getBoundingClientRect();
  const w = bar.offsetWidth || 320;
  const h = bar.offsetHeight || 34;
  let left = r.left - wr.left;
  let top = r.top - wr.top - h - 6;
  if (top < 4) top = r.bottom - wr.top + 6;
  left = clamp(left, 4, Math.max(4, wr.width - w - 4));
  top = clamp(top, 4, Math.max(4, wr.height - h - 4));
  bar.style.left = `${left}px`;
  bar.style.top = `${top}px`;
}

function hideSelBar() {
  if (ui.bar) ui.bar.hidden = true;
}

/* ------------------------------------------------------------------ */
/* 标注级编辑（改程度 / 转自由矩形 / 删除）                              */
/* ------------------------------------------------------------------ */

/** 改教学程度：清掉显式 box_style，让视觉回到 teaching 派生值（否则颜色不跟着变） */
async function setTeaching(ann, teaching) {
  const patch = { teaching };
  if (ann.box_style) patch.box_style = null;
  const done = await ctx.api.patch(ann, patch);
  if (!done) return;
  ctx.notify(`已改为「${TEACHING_LABEL[teaching] ?? teaching}」`);
  select(ann.id);
}

/** 字符锚定 → 自由矩形：用当前渲染框的 bbox 转 pt 落 rect */
async function toLooseRect(ann) {
  const node = ctx
    .getPageWrap()
    .querySelector(`.teach-box[data-ann-id="${cssEscape(ann.id)}"]`);
  const scale = ctx.getScale() || 1;
  const size = ctx.getPageSize();
  const rect = node
    ? clampRectPt(
        {
          x0: parseFloat(node.getAttribute('x') || '0') / scale,
          y0: parseFloat(node.getAttribute('y') || '0') / scale,
          x1: (parseFloat(node.getAttribute('x') || '0') + parseFloat(node.getAttribute('width') || '0')) / scale,
          y1: (parseFloat(node.getAttribute('y') || '0') + parseFloat(node.getAttribute('height') || '0')) / scale,
        },
        size,
      )
    : clampRectPt({ x0: 40, y0: 40, x1: size.width - 40, y1: size.height - 40 }, size);
  const done = await ctx.api.patch(ann, { loose: true, rect });
  if (!done) return;
  ctx.notify('已转为自由矩形，可继续用「转矩形」以外的操作调整');
  select(ann.id);
}

async function deleteSelected() {
  if (!selected) return;
  const ann = findAnn(selected.annId);
  if (!ann) return;
  const n = stickersOf(ann).length;
  const msg = n
    ? `删除这条标注？会同时删除 ${n} 张贴纸。8 秒内按 Ctrl+Z 可撤销。`
    : '删除这条标注？8 秒内按 Ctrl+Z 可撤销。';
  if (!window.confirm(msg)) return;
  const snapshot = JSON.parse(JSON.stringify(ann));
  const done = await ctx.api.remove(ann);
  if (!done) return;
  undoRec = { ann: snapshot, at: Date.now() };
  clearSelect();
  ctx.notify('已删除，8 秒内按 Ctrl+Z 可撤销');
}

function canUndo() {
  return Boolean(undoRec && Date.now() - undoRec.at <= UNDO_TTL_MS);
}

/** 撤销删除：原样重建（服务端会分配新 id，spec §10.3 明确允许 id 变） */
async function undoDelete() {
  if (!canUndo()) {
    undoRec = null;
    ctx.notify('撤销窗口已过（8 秒）', true);
    return;
  }
  const body = annotationToCreateBody(undoRec.ann);
  undoRec = null;
  const ann = await ctx.api.create(body);
  if (ann?.id) {
    select(ann.id);
    ctx.notify('已恢复该标注与贴纸');
  }
}

/** 删除前快照 → 重建请求体 */
function annotationToCreateBody(ann) {
  const a = ann.anchor ?? {};
  const body = {
    type: ann.type ?? 'box',
    page: Number(a.page) || ctx.getPage(),
    mode: ann.mode ?? 'self-study',
    status: ann.status ?? 'accepted',
    author: ann.author ?? { kind: 'human' },
    note: ann.note ?? null,
    teaching: ann.teaching ?? 'core',
  };
  if (ann.loose && ann.rect) {
    body.loose = true;
    body.rect = { ...ann.rect };
  } else {
    body.char_start = Number(a.char_start);
    body.char_end = Number(a.char_end);
    body.quote = String(a.quote ?? '');
  }
  if (ann.box_style) body.box_style = { ...ann.box_style };
  const list = stickersOf(ann);
  if (list.length) {
    body.stickers = list.map((s) => ({
      text: s.text,
      ...(s.tone ? { tone: s.tone } : {}),
      ...(s.source ? { source: s.source } : {}),
      ...(s.collapsed === false ? { collapsed: false } : {}),
    }));
  }
  return body;
}

/* ------------------------------------------------------------------ */
/* 贴纸拖动定稿（P4 / spec §5.5）                                        */
/* ------------------------------------------------------------------ */

function onStickerPointerDown(ev) {
  if (!ctx || ev.button !== 0) return;
  const node = ev.target?.closest?.('.teach-sticker');
  if (!node || ev.target.closest('.ts-bar')) return;
  // 拖动期间不要让正文选区/浮卡抢焦点
  const annId = node.dataset.annId;
  const stickerId = node.dataset.stickerId;
  if (!annId || !stickerId) return;
  stickerDrag = {
    node,
    annId,
    stickerId,
    startX: ev.clientX,
    startY: ev.clientY,
    baseLeft: parseFloat(node.style.left || '0'),
    baseTop: parseFloat(node.style.top || '0'),
    moved: false,
  };
  select(annId, stickerId);
}

function onStickerPointerMove(ev) {
  const d = stickerDrag;
  if (!d) return;
  const dx = ev.clientX - d.startX;
  const dy = ev.clientY - d.startY;
  if (!d.moved && Math.abs(dx) < DRAG_START_PX && Math.abs(dy) < DRAG_START_PX) return;
  d.moved = true;
  d.node.dataset.dragging = '1';
  d.node.style.left = `${d.baseLeft + dx}px`;
  d.node.style.top = `${d.baseTop + dy}px`;
  showSelBar(d.node, findAnn(d.annId) ?? { teaching: 'core' });
  ev.preventDefault();
}

async function onStickerPointerUp(ev) {
  const d = stickerDrag;
  if (!d) return;
  stickerDrag = null;
  delete d.node.dataset.dragging;
  if (!d.moved) return;

  suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
  const scale = ctx.getScale() || 1;
  const size = ctx.getPageSize();
  const x = clamp(Math.round((d.baseLeft + (ev.clientX - d.startX)) / scale), 0, Math.max(0, size.width - 8));
  const y = clamp(Math.round((d.baseTop + (ev.clientY - d.startY)) / scale), 0, Math.max(0, size.height - 8));
  try {
    const data = await writeSticker(`/stickers/${encodeURIComponent(d.stickerId)}/pos`, 'PATCH', { x, y }, d.annId);
    if (data?.annotation) ctx.applyAnnotation?.(data.annotation);
    ctx.notify('贴纸位置已定稿（已固定，不再参与自动布局）');
  } catch (err) {
    // 失败回滚到服务端真实布局
    ctx.notify(`贴纸移动失败：${err.message}`, true);
    ctx.api.refresh?.();
  }
  if (selected?.annId === d.annId) select(d.annId, d.stickerId);
}

function onStickerPointerCancel() {
  const d = stickerDrag;
  if (!d) return;
  stickerDrag = null;
  delete d.node.dataset.dragging;
  ctx.api.refresh?.();
}

/** 恢复自动布局（贴纸级或标注级） */
async function resetStickerLayout(annId, stickerId = null) {
  try {
    const data = stickerId
      ? await writeSticker(`/stickers/${encodeURIComponent(stickerId)}/layout`, 'PATCH', {}, annId)
      : await request('PATCH', `/annotations/${encodeURIComponent(annId)}/stickers/layout`, {
          ...(Number.isFinite(Number(findAnn(annId)?.rev)) ? { if_rev: Number(findAnn(annId).rev) } : {}),
        });
    if (data?.annotation) ctx.applyAnnotation?.(data.annotation);
    ctx.notify('已恢复自动布局');
  } catch (err) {
    ctx.notify(`恢复自动布局失败：${err.message}`, true);
  }
}

/* ------------------------------------------------------------------ */
/* 贴纸编辑弹层（spec §10.1 贴纸输入框 / §10.2 双击详情里的贴纸编辑）      */
/* ------------------------------------------------------------------ */

function ensureEditor() {
  if (ui.editor && ui.editor.isConnected) return ui.editor;
  const node = document.createElement('div');
  node.id = 'teach-sticker-editor';
  node.className = 'teach-sticker-editor';
  node.hidden = true;
  node.innerHTML = `
    <div class="tse-head"><span class="tse-title">贴纸</span><button type="button" class="tse-x" data-tse="close" title="Esc">×</button></div>
    <textarea class="tse-text" rows="3" maxlength="200" placeholder="一句话说明这张贴纸：为什么重要 / 怎么记 / 和什么对比"></textarea>
    <div class="tse-row">
      <span class="tse-key">语气</span>
      <span class="tse-tones">
        ${STICKER_TONES.map((t) => `<button type="button" class="tse-tone" data-tse-tone="${t}">${t === 'plain' ? '中性' : TEACHING_LABEL[t]}</button>`).join('')}
      </span>
    </div>
    <div class="tse-row">
      <span class="tse-key">插入</span>
      <span class="tse-tags">
        <button type="button" class="tse-tag" data-tse-tag="[课堂]">[课堂]</button>
        <button type="button" class="tse-tag" data-tse-tag="[PPT]">[PPT]</button>
        <button type="button" class="tse-tag" data-tse-tag="[课外]">[课外]</button>
      </span>
    </div>
    <div class="tse-foot">
      <span class="tse-msg"></span>
      <button type="button" class="tse-btn" data-tse="reset" hidden>恢复自动</button>
      <button type="button" class="tse-btn danger" data-tse="del" hidden>删除贴纸</button>
      <button type="button" class="tse-btn" data-tse="cancel">取消</button>
      <button type="button" class="tse-btn primary" data-tse="save">保存 Ctrl+Enter</button>
    </div>
  `;
  document.body.appendChild(node);
  ui.editor = node;

  const text = node.querySelector('.tse-text');
  const toneBox = node.querySelector('.tse-tones');
  const msg = node.querySelector('.tse-msg');

  text.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      saveEditor();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeEditor();
    }
  });

  toneBox.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-tse-tone]');
    if (!btn) return;
    text.dataset.tone = btn.dataset.tseTone;
    paintTones();
  });

  node.querySelector('.tse-tags').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-tse-tag]');
    if (!btn) return;
    const tag = btn.dataset.tseTag;
    const cur = text.value;
    text.value = cur.includes(tag) ? cur : `${tag}${cur}`;
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
  });

  node.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-tse]');
    if (!btn) return;
    const act = btn.dataset.tse;
    if (act === 'close' || act === 'cancel') closeEditor();
    else if (act === 'save') saveEditor();
    else if (act === 'del') deleteEditorSticker();
    else if (act === 'reset') resetEditorSticker();
  });

  function paintTones() {
    const tone = text.dataset.tone || 'plain';
    for (const b of toneBox.querySelectorAll('[data-tse-tone]')) {
      b.classList.toggle('on', b.dataset.tseTone === tone);
    }
  }
  node.__paintTones = paintTones;
  return node;
}

function openEditor(state) {
  const node = ensureEditor();
  if (!node) return;
  editorState = { ...state };
  const text = node.querySelector('.tse-text');
  const title = node.querySelector('.tse-title');
  const msg = node.querySelector('.tse-msg');
  const delBtn = node.querySelector('[data-tse="del"]');
  const resetBtn = node.querySelector('[data-tse="reset"]');
  msg.textContent = '';

  if (state.kind === 'edit-sticker') {
    const ann = findAnn(state.annId);
    const st = stickersOf(ann).find((s) => s.id === state.stickerId);
    text.value = st?.text ?? '';
    text.dataset.tone = st?.tone ?? 'plain';
    title.textContent = '编辑贴纸';
    delBtn.hidden = false;
    resetBtn.hidden = !(st?.layout === 'pinned');
  } else {
    text.value = '';
    text.dataset.tone = state.teaching && state.teaching !== 'plain' ? state.teaching : 'plain';
    title.textContent = state.kind === 'add-sticker' ? '加贴纸' : '新贴纸';
    delBtn.hidden = true;
    resetBtn.hidden = true;
  }
  node.__paintTones?.();
  node.hidden = false;
  node.style.left = 'auto';
  node.style.right = '24px';
  node.style.bottom = '24px';
  setTimeout(() => text.focus(), 0);
}

/**
 * 外部入口：选中并就地打开某张贴纸的编辑器。
 * 点贴纸（teaching-render 的 onStickerClick）与 Tab 切换多贴纸都汇到这里，
 * 保证「点哪儿就在哪儿改」，不新增第二套编辑 UI。
 * @returns {boolean} 贴纸不存在时返回 false（调用方不必处理，静默忽略即可）
 */
export function openStickerEditor(annId, stickerId) {
  const ann = findAnn(annId);
  if (!ann) return false;
  const st = stickersOf(ann).find((s) => s.id === stickerId);
  if (!st) return false;
  select(annId, stickerId);
  openEditor({ kind: 'edit-sticker', annId, stickerId });
  return true;
}

function closeEditor() {
  editorState = null;
  if (ui.editor) ui.editor.hidden = true;
}

async function saveEditor() {
  if (!editorState || !ui.editor) return;
  const text = ui.editor.querySelector('.tse-text').value.trim();
  const msg = ui.editor.querySelector('.tse-msg');
  if (!text) {
    msg.textContent = '贴纸内容不能为空';
    msg.dataset.bad = '1';
    return;
  }
  const tone = ui.editor.querySelector('.tse-text').dataset.tone || 'plain';
  const state = editorState;

  try {
    if (state.kind === 'edit-sticker') {
      const data = await writeSticker(
        `/stickers/${encodeURIComponent(state.stickerId)}`,
        'PATCH',
        { text, tone },
        state.annId,
      );
      if (data?.annotation) ctx.applyAnnotation?.(data.annotation);
      ctx.notify('贴纸已保存');
    } else {
      let annId = state.annId;
      if (state.kind === 'create-with-sticker') {
        if (!state.body) {
          msg.textContent = '缺少标注数据，无法保存';
          msg.dataset.bad = '1';
          return;
        }
        const created = await ctx.api.create(state.body);
        if (!created?.id) return;
        annId = created.id;
      }
      const data = await writeSticker(
        `/annotations/${encodeURIComponent(annId)}/stickers`,
        'POST',
        { text, tone, source: 'human' },
        annId,
      );
      if (data?.annotation) ctx.applyAnnotation?.(data.annotation);
      select(annId);
      ctx.notify('贴纸已保存');
    }
    closeEditor();
  } catch (err) {
    msg.textContent = `保存失败：${err.message}`;
    msg.dataset.bad = '1';
  }
}

async function deleteEditorSticker() {
  if (!editorState || editorState.kind !== 'edit-sticker') return;
  const { annId, stickerId } = editorState;
  if (!window.confirm('删除这张贴纸？')) return;
  try {
    const data = await writeSticker(`/stickers/${encodeURIComponent(stickerId)}`, 'DELETE', {}, annId);
    if (data?.annotation) ctx.applyAnnotation?.(data.annotation);
    closeEditor();
    ctx.notify('贴纸已删除');
  } catch (err) {
    const msg = ui.editor.querySelector('.tse-msg');
    msg.textContent = `删除失败：${err.message}`;
    msg.dataset.bad = '1';
  }
}

async function resetEditorSticker() {
  if (!editorState || editorState.kind !== 'edit-sticker') return;
  await resetStickerLayout(editorState.annId, editorState.stickerId);
  closeEditor();
}

/* ------------------------------------------------------------------ */
/* Tab 切换贴纸                                                         */
/* ------------------------------------------------------------------ */

function cycleSticker(list) {
  if (!selected) return;
  const idx = list.findIndex((s) => s.id === selected.stickerId);
  const next = list[(idx + 1) % list.length];
  select(selected.annId, next.id);
  ctx.notify(`贴纸 ${(idx + 1) % list.length + 1}/${list.length}：${String(next.text ?? '').slice(0, 20)}`);
}

/* ------------------------------------------------------------------ */
/* 选区工具条的教学行（#sel-toolbar 由 reader.js 懒构建，这里补一行）      */
/* ------------------------------------------------------------------ */

function watchSelToolbar() {
  const bar = byId('sel-toolbar');
  if (!bar) return;
  injectToolbarRow(bar);
  if (toolbarObserver) return;
  toolbarObserver = new MutationObserver(() => injectToolbarRow(byId('sel-toolbar')));
  toolbarObserver.observe(bar, { childList: true });
}

function injectToolbarRow(bar) {
  if (!bar || bar.querySelector('[data-teach-row]')) return;
  const row = document.createElement('div');
  row.className = 'st-teach-row';
  row.dataset.teachRow = '1';
  row.innerHTML = `
    <span class="st-teach-key">教学</span>
    ${TEACHING_ORDER.map(
      (k) =>
        `<button type="button" class="st-teach-chip" data-teach-pick="${k}" style="--c:${TEACHING_VISUAL[k].color}" title="${TEACHING_HINT[k]}">${TEACHING_LABEL[k]}</button>`,
    ).join('')}
    <span class="st-teach-key">框选</span>
    <button type="button" class="st-teach-chip" data-teach-mode="box" title="进入框选模式（B）">B 框选</button>
  `;
  // 选区工具条原有按钮靠 mousedown 阻止默认来保住选区，这一行同规则
  row.addEventListener('mousedown', (ev) => ev.preventDefault());
  row.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-teach-pick], [data-teach-mode]');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (btn.dataset.teachMode === 'box') {
      enterBoxMode();
      return;
    }
    await createBoxFromSelection(btn.dataset.teachPick);
  });
  bar.appendChild(row);
}

/* ------------------------------------------------------------------ */
/* 详情浮卡里的教学区（reader.js 的 showPopover 注入）                    */
/* ------------------------------------------------------------------ */

/**
 * 生成浮卡内「教学程度 + 贴纸」区块 HTML。
 * 由 reader.js 拼进 popover 模板，保持「标注详情只有一条通道」（spec §16.1）。
 */
export function teachingPopoverSection(ann) {
  if (!ann || ann.type !== 'box') return '';
  const teaching = ann.teaching ?? '';
  const list = stickersOf(ann);
  const chips = TEACHING_ORDER.map((k) => {
    const on = teaching === k ? ' on' : '';
    return `<button type="button" class="pop-pick${on}" data-pop-teach="${k}" style="--c:${TEACHING_VISUAL[k].color}" title="${TEACHING_HINT[k]}">${TEACHING_LABEL[k]}</button>`;
  }).join('');
  const rows = list.length
    ? list
        .map(
          (s, i) => `
      <div class="pop-sticker" data-pop-sticker="${escAttr(s.id)}">
        <span class="pop-sticker-idx">${i + 1}</span>
        <span class="pop-sticker-text">${escAttr(String(s.text ?? '').slice(0, 60))}</span>
        <span class="pop-sticker-tag">${s.layout === 'pinned' ? '已固定' : '自动'}</span>
        <button type="button" class="mini" data-pop-sticker-edit="1">改</button>
        <button type="button" class="mini danger" data-pop-sticker-del="1">删</button>
      </div>`,
        )
        .join('')
    : '<div class="pop-sticker-empty">暂无贴纸，按 Enter 或在下方添加</div>';
  return `
    <div class="pop-row pop-teach-row">
      <span class="pop-key">程度</span>
      ${chips}
    </div>
    <div class="pop-row pop-teach-stickers">
      <span class="pop-key">贴纸</span>
      <div class="pop-sticker-list">${rows}</div>
      <button type="button" class="mini" data-pop-add-sticker="1">+贴纸</button>
    </div>
  `;
}

/** 绑定浮卡内教学区交互（幂等：popover 元素上只绑一次，靠 pop.__ann 取最新标注） */
export function bindTeachingPopoverSection(pop) {
  if (!pop || pop.dataset.teachBound === '1') return;
  pop.dataset.teachBound = '1';

  pop.addEventListener('click', async (ev) => {
    const ann = pop.__ann;
    if (!ann || ann.type !== 'box') return;

    const teachBtn = ev.target.closest('[data-pop-teach]');
    if (teachBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      await setTeaching(ann, teachBtn.dataset.popTeach);
      return;
    }

    const addBtn = ev.target.closest('[data-pop-add-sticker]');
    if (addBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      openEditor({ kind: 'add-sticker', annId: ann.id, teaching: ann.teaching ?? 'core' });
      return;
    }

    const row = ev.target.closest('[data-pop-sticker]');
    if (!row) return;
    const stickerId = row.dataset.popSticker;
    if (ev.target.closest('[data-pop-sticker-edit]')) {
      ev.preventDefault();
      ev.stopPropagation();
      openEditor({ kind: 'edit-sticker', annId: ann.id, stickerId });
      return;
    }
    if (ev.target.closest('[data-pop-sticker-del]')) {
      ev.preventDefault();
      ev.stopPropagation();
      if (!window.confirm('删除这张贴纸？')) return;
      try {
        const data = await writeSticker(`/stickers/${encodeURIComponent(stickerId)}`, 'DELETE', {}, ann.id);
        if (data?.annotation) {
          ctx.applyAnnotation?.(data.annotation);
          const latest = findAnn(ann.id);
          if (latest) {
            // 重建浮卡内容（贴纸列表变了）
            const sec = pop.querySelector('.pop-teach-stickers');
            if (sec) sec.outerHTML = teachingPopoverSection(latest).match(/<div class="pop-row pop-teach-stickers">[\s\S]*<\/div>\s*$/)?.[0] ?? sec.outerHTML;
          }
        }
        ctx.notify('贴纸已删除');
      } catch (err) {
        ctx.notify(`删除失败：${err.message}`, true);
      }
    }
  });
}

function escAttr(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
