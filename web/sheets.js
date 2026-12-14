/**
 * 活页纸（D13）前端表现层
 * ------------------------------------------------------------------
 * 数据契约：
 *   GET  /books/:id/sheets?page=N   -> { ok, sheets: LooseSheet[] }
 *   ws   sheet.created / sheet.updated / sheet.deleted
 * 资产约定：块内 src 形如 assets/<file>，浏览器地址为 /books/<id>/<src>
 *
 * 四态（DESIGN §7.5）：
 *   collapsed 收纳 / pulled 抽出 / switch 切换 / restore 还原
 *
 * 结构约定：所有元素挂在 #page-wrap 内，随缩放翻页自动跟随；
 * 本模块独占 DOM 与状态，reader.js 只注入上下文并调用导出函数。
 */
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TEMPLATE_LABEL = {
  tree: '考点树',
  qa: '问答',
  compare: '对比表',
  flow: '流程',
  timeline: '时间轴',
  cards: '卡片',
  blank: '白纸',
};

/** 纸名长度上限，与 daemon sheets/limits.ts 的 SHEET_TITLE_MAX 保持一致 */
const SHEET_TITLE_MAX = 40;

/** 同页第 index 张纸的默认名（title 为空时用于区分同页多张纸） */
function defaultSheetName(index) {
  return `第${index + 1}张`;
}

/**
 * 纸的显示名：优先自定义 title；为空时用「第N张」而不是模板名「白纸」。
 * 模板名退居 tooltip / 抽出态胶囊标签，避免页舌上只看到「白纸」无法区分。
 */
function sheetDisplayName(sheet, index) {
  const t = String(sheet?.title ?? '').trim();
  return t || defaultSheetName(index);
}

/** 页舌/纸头的悬浮提示：名字 + 模板 + 页号 + 操作提示 */
function sheetTabHint(sheet, index, active) {
  const tpl = TEMPLATE_LABEL[sheet.template] ?? sheet.template ?? '活页';
  const page = sheet.page ? `P${sheet.page}` : '';
  const acts = active ? '双击标题改名 / 右键菜单' : '点击抽出 · 双击改名 · 右键菜单';
  return [sheetDisplayName(sheet, index), tpl, page, acts].filter(Boolean).join(' · ');
}


const s = {
  byPage: new Map(),
  bookId: null,
  activeId: null,
  mode: 'collapsed',
  pos: Object.create(null),
  /** 自写保护：{ id, at } —— 标记本端刚 PATCH 过的纸，避免 ws 回弹触发重绘 */
  writeGuard: null,
  /** 同页并发请求复用：{ key, promise } */
  inflight: null,
  /** 上次加载的数据签名，用于编辑态免重绘判定 */
  sig: null,
  /** 同页加载节流：{ key, at }，避免首屏与兜底重复拉取 */
  lastLoad: null,
  /** 排序/删除等批量写入进行中：抑制 ws 回弹触发的重绘，避免闪动 */
  busy: false,
  /** 一次性强制重绘：排序/删除后需要在抽出态下也重建纸舌顺序 */
  forceRender: false,
};

let ctx = { getBookId: () => null, getPage: () => 1 };
let layer = null;
let keyBound = false;

export function initSheetLayer(options = {}) {
  ctx = { ...ctx, ...options };
  const wrap = document.getElementById('page-wrap');
  if (!wrap) return;
  layer = document.getElementById('sheet-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'sheet-layer';
    layer.className = 'sheet-layer';
    layer.setAttribute('aria-label', '活页纸');
    wrap.appendChild(layer);
  }
  if (!keyBound) {
    keyBound = true;
    document.addEventListener('keydown', onKeyDown);
  }
}

function onKeyDown(ev) {
  if (s.mode !== 'pulled' || !s.activeId) return;
  // v2：Esc 优先放行，避免光标停在编辑器正文时无法还原
  if (ev.key === 'Escape') {
    ev.preventDefault();
    restoreActive();
    return;
  }
  const tag = (ev.target?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || ev.target?.isContentEditable) return;
  if (ev.key === '[' || ev.key === ']') stepSheet(ev.key === ']' ? 1 : -1);
}

/* ------------------------------------------------------------------ */
/* 数据获取                                                            */
/* ------------------------------------------------------------------ */

export async function loadSheets() {
  const bookId = ctx.getBookId();
  if (!bookId) {
    // v2 诊断：缺 bookId 时给出可观测信号，避免「活页纸静默消失」
    console.warn('[sheets] 未就绪 bookId，跳过活页纸加载');
    s.byPage.clear();
    s.bookId = null;
    renderSheets();
    return [];
  }
  if (s.bookId !== bookId) {
    s.byPage.clear();
    s.bookId = bookId;
    s.activeId = null;
    s.mode = 'collapsed';
    s.pos = Object.create(null);
  }
  const page = ctx.getPage();
  const key = `${bookId}#${page}`;
  // 去重：启动兜底与首屏渲染会各触发一次，同一页并发请求复用同一个 promise
  if (s.inflight?.key === key) return s.inflight.promise;
  // 节流：1.5 秒内同一页已成功加载过则直接用缓存，避免同页 GET 随渲染次数增长
  if (s.lastLoad?.key === key && Date.now() - s.lastLoad.at < 1500) return s.byPage.get(page) ?? [];

  const promise = (async () => {
    const res = await fetch(`/books/${encodeURIComponent(bookId)}/sheets?page=${page}`);
    const data = await res.json().catch(() => ({}));
    const list = (data.sheets ?? []).slice().sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
    const sig = JSON.stringify(list.map((x) => [x.id, x.updated_at ?? '']));
    s.byPage.set(page, list);
    if (s.activeId && !list.some((x) => x.id === s.activeId)) restoreActive(false);
    const editing = s.mode === 'pulled' && Boolean(s.activeId);
    // 编辑中且服务端数据无变化：不重建 DOM，避免销毁正在使用的 TipTap 实例（丢光标）
    if (editing && sig === s.sig) {
      if (s.inflight?.key === key) s.inflight = null;
      return list;
    }
    s.sig = sig;
    s.lastLoad = { key, at: Date.now() };
    if (s.inflight?.key === key) s.inflight = null;
    renderSheets();
    return list;
  })();

  s.inflight = { key, promise };
  return promise;
}

/** WS 事件：只处理当前书；命中当前页则重绘 */
export function handleSheetEvent(msg) {
  const { event, data } = msg ?? {};
  const bookId = ctx.getBookId();
  if (!bookId || (data?.book_id && data.book_id !== bookId)) return;

  if (event === 'sheet.deleted') {
    for (const [p, list] of s.byPage) s.byPage.set(p, list.filter((x) => x.id !== data?.sheet_id));
    if (s.activeId === data?.sheet_id) restoreActive(false);
    renderSheets();
    return;
  }
  if (event !== 'sheet.created' && event !== 'sheet.updated') return;
  const sheet = data?.sheet;
  if (!sheet?.page) return;
  const list = (s.byPage.get(sheet.page) ?? []).filter((x) => x.id !== sheet.id);
  list.push(sheet);
  list.sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
  s.byPage.set(sheet.page, list);
  // v2：自身 PATCH 引起的 ws 回弹若立刻重绘，会重建 DOM 掐断正在编辑的纸，
  // 造成「已保存」状态错位与光标丢失；2 秒内的自写回弹只更新缓存不重绘。
  const selfWrite = s.writeGuard && s.writeGuard.id === sheet.id && Date.now() - s.writeGuard.at < 2000;
  // P3：排序/删除批量写入期间只更新缓存，等本次操作结束统一重绘一次
  if (s.busy) return;
  if (!selfWrite && sheet.page === ctx.getPage()) renderSheets();
}

/* ------------------------------------------------------------------ */
/* 四态                                                               */
/* ------------------------------------------------------------------ */

function sheetsOfPage() {
  return s.byPage.get(ctx.getPage()) ?? [];
}

/**
 * 活页纸 v2（A1）：抽出状态变化时同步 body 类并广播给阅读器
 * 阅读器据此把书页缩到半宽，让出与活页纸等宽、等高的并排位。
 */
function broadcastLayout() {
  const pulled = s.mode === 'pulled' && Boolean(s.activeId);
  document.body.classList.toggle('sheet-pulled', pulled);
  document.dispatchEvent(new CustomEvent('shugu:sheet-layout', { detail: { pulled } }));
}

export async function pullSheet(id) {
  if (!sheetsOfPage().some((x) => x.id === id)) return;
  await flushActive(); // 切纸前先把上一张的未保存改动落库
  s.activeId = id;
  s.mode = 'pulled';
  renderSheets();
  broadcastLayout();
}

export async function restoreActive(redraw = true) {
  await flushActive(); // 还原前落库，避免丢掉最后一次防抖窗口内的编辑
  if (s.activeId) delete s.pos[s.activeId];
  s.activeId = null;
  s.mode = 'collapsed';
  if (redraw) renderSheets();
  broadcastLayout();
}

export function stepSheet(delta) {
  const list = sheetsOfPage();
  if (list.length < 2) return;
  const idx = Math.max(0, list.findIndex((x) => x.id === s.activeId));
  const next = list[(idx + delta + list.length) % list.length];
  pullSheet(next.id);
}

/** 供外部（如批注栏）读取本页纸数 */
export function sheetCountOnPage() {
  return sheetsOfPage().length;
}

/* ------------------------------------------------------------------ */
/* 渲染                                                               */
/* ------------------------------------------------------------------ */

export function renderSheets() {
  if (!layer) return;
  const list = sheetsOfPage();
  const bookId = ctx.getBookId();

  // 书页换页时清空拖动位移，避免纸飘到别的页；同时退出编辑态，防止抽出布局带到新页
  if (layer.dataset.page !== String(ctx.getPage())) {
    s.pos = Object.create(null);
    layer.dataset.page = String(ctx.getPage());
    // 换页前先把未落库的编辑刷出去（不等待，避免同步重绘被阻塞）
    if (activeFlush) activeFlush();
    s.activeId = null;
    s.mode = 'collapsed';
    document.body.classList.remove('sheet-pulled');
  }

  // 编辑中不重建 DOM：服务端 PATCH 广播可能早于 HTTP 响应到达本端（writeGuard 尚未置位），
  // 一旦重建就会销毁 TipTap 实例、丢光标；编辑中的纸内容以编辑器为真相，还原时再重建。
  // 注意：这里必须以「DOM 中确实已存在该纸的抽出节点」为准，不能只看 s.mode/s.activeId——
  // pullSheet 是「先置抽出态、再调 renderSheets」，只按状态判断会把首次抽出整段吞掉
  // （表现为书页缩半但纸层不展开，且之后一直卡住）。见 CHANGELOG 2026-11-29 第三次修复。
  if (s.mode === 'pulled' && s.activeId && list.some((x) => x.id === s.activeId)) {
    const cur = Array.prototype.find.call(layer.children, (n) => n.dataset && n.dataset.id === s.activeId);
    if (cur && cur.classList.contains('is-pulled') && !s.forceRender) return;
  }
  s.forceRender = false;

  layer.innerHTML = '';
  layer.classList.toggle('has-sheets', list.length > 0);
  if (!list.length) {
    if (s.mode === 'pulled') restoreActive(false);
    return;
  }
  if (s.activeId && !list.some((x) => x.id === s.activeId)) {
    s.activeId = null;
    s.mode = 'collapsed';
  }

  list.forEach((sheet, i) => {
    layer.appendChild(buildSheetEl(sheet, i, list, bookId));
  });
}

function buildSheetEl(sheet, index, list, bookId) {
  const active = s.activeId === sheet.id && s.mode === 'pulled';
  const node = document.createElement('article');
  node.className = `sheet ${active ? 'is-pulled' : 'is-collapsed'}`;
  node.dataset.id = sheet.id;
  node.dataset.index = String(index);
  node.style.setProperty('--i', String(index));
  node.style.zIndex = String(active ? 60 + index : 40 - index);

  const label = TEMPLATE_LABEL[sheet.template] ?? sheet.template ?? '活页';
  const nameText = sheetDisplayName(sheet, index);
  const pos = s.pos[sheet.id];
  if (active && pos) node.style.setProperty('--drag', `translate(${pos.x}px, ${pos.y}px)`);

  const sw = list.length > 1
    ? `<span class="sheet-switch"><button type="button" class="sheet-nav" data-nav="-1" title="上一张（[）">‹</button>`
      + `<span class="sheet-idx">${index + 1}/${list.length}</span>`
      + `<button type="button" class="sheet-nav" data-nav="1" title="下一张（]）">›</button></span>`
    : '';

  node.innerHTML = `
    <header class="sheet-head" title="${esc(sheetTabHint(sheet, index, active))}">
      <span class="sheet-tag">${esc(label)}</span>
      <span class="sheet-title" data-role="title" title="${esc(nameText)}">${esc(nameText)}</span>
      ${active ? sw : ''}
      ${active ? `<span class="sheet-tools"><span class="sheet-save" data-state="idle"></span><button type="button" class="sheet-tool" data-act="add" title="在本页新建一张活页纸">＋纸</button><button type="button" class="sheet-tool" data-act="rename" title="重命名这张活页纸（也可双击标题）">改名</button></span>` : ''}
      ${active ? '<button type="button" class="sheet-close" title="还原（Esc）">还原</button>' : ''}
    </header>
    <div class="sheet-body">${active ? renderBlocks(sheet, bookId) : ''}</div>
  `;

  const headEl = node.querySelector('.sheet-head');
  headEl.addEventListener('click', (ev) => {
    // v2：纸头新增「＋纸 / 改名」按钮，命中按钮时不触发抽出
    if (ev.target.closest('button')) return;
    // P3：收纳态单击抽出延后 220ms，给双击改名留出判定窗（否则第一击就抽走，双击打不到纸舌）
    if (!active) schedulePull(sheet.id);
  });
  headEl.addEventListener('dblclick', (ev) => {
    if (ev.target.closest('button')) return;
    ev.preventDefault();
    // P3：双击标题即就地改名（收纳态纸舌与抽出态纸头都支持），双击其他位置仍是抽出/还原
    if (ev.target.closest('[data-role="title"]')) {
      cancelPull();
      if (active) beginRename(node, sheet);
      else beginTabRename(node, sheet);
      return;
    }
    cancelPull();
    if (active) restoreActive();
    else pullSheet(sheet.id);
  });
  // P3：纸舌 / 纸头右键菜单：重命名 / 上移 / 下移 / 删除
  // 只在纸头（收纳态整枚纸舌就是纸头）上响应，纸身正文保持浏览器原生右键
  node.addEventListener('contextmenu', (ev) => {
    if (!ev.target.closest('.sheet-head')) return;
    ev.preventDefault();
    ev.stopPropagation();
    openSheetMenu(ev.clientX, ev.clientY, sheet);
  });
  const closeBtn = node.querySelector('.sheet-close');
  if (closeBtn) closeBtn.addEventListener('click', (ev) => { ev.stopPropagation(); restoreActive(); });
  for (const btn of node.querySelectorAll('.sheet-nav')) {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      stepSheet(Number(btn.dataset.nav));
    });
  }
  const addBtn = node.querySelector('[data-act="add"]');
  if (addBtn) addBtn.addEventListener('click', (ev) => { ev.stopPropagation(); createSheetOnPage(); });
  const renameBtn = node.querySelector('[data-act="rename"]');
  if (renameBtn) renameBtn.addEventListener('click', (ev) => { ev.stopPropagation(); beginRename(node, sheet); });
  // v2（B1/C1）：抽出态挂编辑器，活页纸成为可编辑笔记主载体；并排模式不再自由拖动
  if (active) mountSheetEditor(node, sheet);
  return node;
}

/** 抽出态可拖动；松手记住位移，还原时清零 */
function bindDrag(node) {
  const head = node.querySelector('.sheet-head');
  let start = null;
  head.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button')) return;
    start = { x: ev.clientX, y: ev.clientY, base: { ...(s.pos[node.dataset.id] ?? { x: 0, y: 0 }) } };
    head.setPointerCapture(ev.pointerId);
    node.classList.add('is-dragging');
  });
  head.addEventListener('pointermove', (ev) => {
    if (!start) return;
    const x = start.base.x + (ev.clientX - start.x);
    const y = start.base.y + (ev.clientY - start.y);
    node.style.setProperty('--drag', `translate(${x}px, ${y}px)`);
  });
  const end = (ev) => {
    if (!start) return;
    const x = start.base.x + (ev.clientX - start.x);
    const y = start.base.y + (ev.clientY - start.y);
    s.pos[node.dataset.id] = { x, y };
    node.classList.remove('is-dragging');
    start = null;
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
}

/* ------------------------------------------------------------------ */
/* 块渲染（与 daemon/src/sheets/markdown.ts 的字段口径保持一致）        */
/* ------------------------------------------------------------------ */

function renderBlocks(sheet, bookId) {
  const blocks = sheet.blocks ?? [];
  if (!blocks.length) return '<p class="sh-empty">这张纸还空着</p>';
  return blocks.map((b) => renderBlock(b, sheet, bookId)).join('');
}

function renderBlock(b, sheet, bookId) {
  const t = b?.type;
  switch (t) {
    case 'heading': {
      const lv = Math.min(6, Math.max(4, (b.level ?? 2) + 2));
      return `<h${lv} class="sh-h">${esc(b.content)}</h${lv}>`;
    }
    case 'p':
      return `<p class="sh-p">${esc(b.content)}</p>`;
    case 'list': {
      const tag = b.ordered ? 'ol' : 'ul';
      const items = (b.items ?? []).map((it) => `<li>${esc(it)}</li>`).join('');
      return `<${tag} class="sh-list">${items}</${tag}>`;
    }
    case 'task': {
      const items = (b.items ?? []).map((it) => {
        const done = it.done ?? it.checked;
        return `<li class="${done ? 'is-done' : ''}"><i class="sh-box">${done ? '✓' : ''}</i>${esc(it.text ?? it.content ?? it)}</li>`;
      }).join('');
      return `<ul class="sh-task">${items}</ul>`;
    }
    case 'table': {
      const head = (b.headers ?? []).map((h) => `<th>${esc(h)}</th>`).join('');
      const rows = (b.rows ?? []).map((r) => `<tr>${(r ?? []).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('');
      return `<div class="sh-table-wrap"><table class="sh-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
    }
    case 'quote': {
      const src = b.source ?? sheet.source ?? null;
      const line = sourceLine(src);
      const cap = b.caption ? `<figcaption class="sh-cap">${esc(b.caption)}</figcaption>` : '';
      return `<figure class="sh-quote"><blockquote>${esc(b.content)}</blockquote>`
        + (line ? `<div class="sh-src">——${esc(line)}</div>` : '') + cap + '</figure>';
    }
    case 'code':
      return `<pre class="sh-code" data-lang="${esc(b.lang ?? '')}"><code>${esc(b.content)}</code></pre>`;
    case 'image': {
      const url = assetUrl(bookId, b.src);
      const cap = b.caption ? `<figcaption class="sh-cap">${esc(b.caption)}</figcaption>` : '';
      return url ? `<figure class="sh-media"><img src="${esc(url)}" alt="${esc(b.caption ?? '活页纸图片')}" loading="lazy">${cap}</figure>`
        : '<p class="sh-p sh-muted">[图片引用缺少 assets 路径]</p>';
    }
    case 'audio': {
      const url = assetUrl(bookId, b.src);
      const cap = b.caption ? `<div class="sh-cap">${esc(b.caption)}</div>` : '';
      return url ? `<div class="sh-media"><audio controls preload="none" src="${esc(url)}"></audio>${cap}</div>`
        : '<p class="sh-p sh-muted">[音频引用缺少 assets 路径]</p>';
    }
    case 'embed': {
      const url = /^https?:\/\//.test(b.src ?? '') ? b.src : assetUrl(bookId, b.src);
      return url ? `<p class="sh-p sh-embed"><a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(b.caption ?? url)}</a></p>` : '';
    }
    case 'latex':
      return `<div class="sh-latex">${esc(b.content)}</div>`;
    default:
      return b?.content ? `<p class="sh-p">${esc(b.content)}</p>` : '';
  }
}

function sourceLine(src) {
  if (!src) return '';
  const parts = [src.title, src.author, src.page ? `P${src.page}` : '', src.time ?? ''].filter(Boolean);
  return parts.join(' ');
}

function assetUrl(bookId, src) {
  if (!src) return '';
  if (/^https?:\/\//.test(src)) return src;
  if (!bookId) return '';
  return `/books/${encodeURIComponent(bookId)}/${String(src).replace(/^\/+/, '')}`;
}


/* ------------------------------------------------------------------ */
/* 活页纸 v2：可编辑 / 保存 / 建纸 / 改名（2026-11-28）                  */
/* ------------------------------------------------------------------ */

/** 抽出中活页纸的「立即落库」句柄，切纸或还原前由 flushActive 调用 */
let activeFlush = null;

async function flushActive() {
  const fn = activeFlush;
  activeFlush = null;
  if (typeof fn !== 'function') return;
  try {
    await fn();
  } catch {
    /* 保存失败已由纸头状态提示，不阻断切纸 */
  }
}

/** 纸头保存状态：idle / dirty / saving / saved / error（始终打到当前挂载的纸上） */
function setSaveState(node, state, text) {
  const host = node && node.isConnected ? node : document.querySelector('.sheet.is-pulled');
  const el = host?.querySelector?.('.sheet-save');
  if (!el) return;
  el.dataset.state = state;
  el.textContent = text || '';
}

/** PATCH 整纸（blocks/title 等），成功后就地更新本页缓存，避免整页重绘打断编辑 */
async function patchSheet(id, patch) {
  const res = await fetch(`/sheets/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  const sheet = data?.sheet ?? data;
  if (sheet?.id) {
    s.writeGuard = { id: sheet.id, at: Date.now() };
    const list = s.byPage.get(sheet.page ?? ctx.getPage());
    if (list) {
      const i = list.findIndex((x) => x.id === sheet.id);
      if (i >= 0) list[i] = { ...list[i], ...sheet };
    }
  }
  return sheet;
}

/**
 * 活页纸 v2：在当前书页新建一张纸并立即抽出
 * 模板沿用本页已有纸（无则 blank），起始内容给一个二级标题占位。
 */
export async function createSheetOnPage() {
  const bookId = ctx.getBookId();
  if (!bookId) return null;
  const page = ctx.getPage();
  const list = sheetsOfPage();
  const order = list.reduce((m, x) => Math.max(m, x.order ?? 0), 0) + 1;
  const body = {
    page,
    template: list[0]?.template ?? 'blank',
    title: null,
    blocks: [{ type: 'heading', level: 2, content: '新活页纸' }],
    order,
  };
  try {
    const res = await fetch(`/books/${encodeURIComponent(bookId)}/sheets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    const sheet = data?.sheet ?? data;
    if (!res.ok || !sheet?.id) return null;
    // 本地先行插入，等 ws 广播到达时按 id 去重
    const next = (s.byPage.get(page) ?? []).filter((x) => x.id !== sheet.id);
    next.push(sheet);
    next.sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
    s.byPage.set(page, next);
    await pullSheet(sheet.id);
    return sheet;
  } catch {
    return null;
  }
}

/** 纸头「改名」：就地换成输入框，Enter 提交、Esc 取消、失焦提交 */
function beginRename(node, sheet) {
  const titleEl = node.querySelector('.sheet-title');
  if (!titleEl || titleEl.querySelector('input')) return;
  const old = (sheet.title ?? '').trim();
  const input = document.createElement('input');
  input.className = 'sheet-title-input';
  input.type = 'text';
  input.maxLength = SHEET_TITLE_MAX;
  input.placeholder = defaultSheetName(Math.max(0, sheetsOfPage().findIndex((x) => x.id === sheet.id)));
  input.value = old;
  titleEl.textContent = '';
  titleEl.appendChild(input);
  input.focus();
  input.select();

  let done = false;
  // P3：抽出态输入框嵌在 .sheet-title 内部，提交/取消后必须移除，否则标题文本无法回填
  const closeInput = () => { if (input.isConnected) input.remove(); };
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (commit && next !== old) {
      setSaveState(node, 'saving', '改名中');
      try {
        await patchSheet(sheet.id, { title: next || null });
        sheet.title = next || null;
        setSaveState(node, 'saved', '已保存');
      } catch {
        setSaveState(node, 'error', '改名失败');
        closeInput();
        applyTitleToNode(node, sheet);
        return;
      }
    }
    // 抽出态不能整体重建 DOM（会销毁 TipTap 实例、丢光标），只就地回填标题
    closeInput();
    applyTitleToNode(node, sheet);
  };

  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

/**
 * 收纳态纸舌就地改名：纸舌只有 36px 宽，输入框以浮层形式贴在其左侧展开，
 * 视觉上仍在页舌原位，Enter 提交 / Esc 取消 / 失焦提交。
 */
function beginTabRename(node, sheet) {
  if (document.querySelector('.sheet-tab-input')) return;
  const idx = Math.max(0, sheetsOfPage().findIndex((x) => x.id === sheet.id));
  const old = (sheet.title ?? '').trim();
  const rect = node.getBoundingClientRect();
  const input = document.createElement('input');
  input.className = 'sheet-title-input sheet-tab-input';
  input.type = 'text';
  input.maxLength = SHEET_TITLE_MAX;
  input.placeholder = defaultSheetName(idx);
  input.value = old;
  const width = 180;
  const left = Math.max(8, rect.left - width - 8);
  input.style.width = `${width}px`;
  input.style.top = `${Math.min(window.innerHeight - 40, rect.top + 4)}px`;
  input.style.left = `${left}px`;
  document.body.appendChild(input);
  input.focus();
  input.select();

  let done = false;
  const close = () => { if (input.isConnected) input.remove(); };
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    close();
    if (commit && next !== old) {
      try {
        await patchSheet(sheet.id, { title: next || null });
        sheet.title = next || null;
      } catch {
        return;
      }
    }
    const list = sheetsOfPage();
    const i = list.findIndex((x) => x.id === sheet.id);
    if (i >= 0) applyTitleToNode(node, list[i]);
  };

  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

/** 就地回填某张纸的显示名与悬浮提示（不重建 DOM，避免打断编辑） */
function applyTitleToNode(node, sheet) {
  if (!node || !sheet) return;
  const list = sheetsOfPage();
  const idx = Math.max(0, list.findIndex((x) => x.id === sheet.id));
  const nameText = sheetDisplayName(sheet, idx);
  const titleEl = node.querySelector('.sheet-title');
  if (titleEl && !titleEl.querySelector('input')) {
    titleEl.textContent = nameText;
    titleEl.title = nameText;
  }
  const headEl = node.querySelector('.sheet-head');
  if (headEl) headEl.title = sheetTabHint(sheet, idx, node.classList.contains('is-pulled'));
}

/* ------------------------------------------------------------------ */
/* P3：纸舌右键菜单（重命名 / 上移 / 下移 / 删除）与排序、删除           */
/* ------------------------------------------------------------------ */

let menuEl = null;

/** P3：收纳态单击抽出延时器——为双击改名留出判定窗，双击时撤销这次延时 */
let pullTimer = null;

function schedulePull(id) {
  cancelPull();
  pullTimer = setTimeout(() => {
    pullTimer = null;
    pullSheet(id);
  }, 220);
}

function cancelPull() {
  if (!pullTimer) return;
  clearTimeout(pullTimer);
  pullTimer = null;
}

function closeSheetMenu() {
  if (!menuEl) return;
  menuEl.remove();
  menuEl = null;
  document.removeEventListener('pointerdown', onMenuOutside, true);
  document.removeEventListener('keydown', onMenuKey, true);
}

function onMenuOutside(ev) {
  if (menuEl && !menuEl.contains(ev.target)) closeSheetMenu();
}

function onMenuKey(ev) {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    closeSheetMenu();
  }
}

function openSheetMenu(x, y, sheet) {
  closeSheetMenu();
  const list = sheetsOfPage();
  const i = list.findIndex((v) => v.id === sheet.id);
  if (i < 0) return;
  const el = document.createElement('div');
  el.className = 'sheet-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = `
    <button type="button" role="menuitem" data-m="rename">重命名</button>
    <button type="button" role="menuitem" data-m="up"${i <= 0 ? ' disabled' : ''}>上移</button>
    <button type="button" role="menuitem" data-m="down"${i >= list.length - 1 ? ' disabled' : ''}>下移</button>
    <div class="sheet-menu-sep"></div>
    <button type="button" role="menuitem" class="is-danger" data-m="del">删除</button>
  `;
  el.style.left = `${Math.max(8, x)}px`;
  el.style.top = `${Math.max(8, y)}px`;
  document.body.appendChild(el);
  menuEl = el;
  // 贴边回弹：菜单超出视口时向内收
  const r = el.getBoundingClientRect();
  if (r.right > window.innerWidth - 8) el.style.left = `${window.innerWidth - r.width - 8}px`;
  if (r.bottom > window.innerHeight - 8) el.style.top = `${window.innerHeight - r.height - 8}px`;

  el.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-m]');
    if (!btn || btn.disabled) return;
    ev.stopPropagation();
    const act = btn.dataset.m;
    closeSheetMenu();
    if (act === 'rename') {
      const node = findSheetNode(sheet.id);
      if (!node) return;
      if (node.classList.contains('is-pulled')) beginRename(node, sheet);
      else beginTabRename(node, sheet);
      return;
    }
    if (act === 'up') return moveSheet(sheet.id, -1);
    if (act === 'down') return moveSheet(sheet.id, 1);
    if (act === 'del') return removeSheet(sheet.id);
  });

  document.addEventListener('pointerdown', onMenuOutside, true);
  document.addEventListener('keydown', onMenuKey, true);
}

function findSheetNode(id) {
  if (!layer) return null;
  return Array.prototype.find.call(layer.children, (n) => n?.dataset?.id === id) ?? null;
}

/** 单张纸改名 order（POST /sheets/:id/order，daemon 语义不变：只改这一张） */
async function postOrder(id, order) {
  const res = await fetch(`/sheets/${encodeURIComponent(id)}/order`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  const sheet = data?.sheet ?? data;
  if (sheet?.id) {
    s.writeGuard = { id: sheet.id, at: Date.now() };
    const list = s.byPage.get(sheet.page ?? ctx.getPage());
    const hit = list?.find?.((x) => x.id === sheet.id);
    if (hit) Object.assign(hit, sheet);
  }
  return sheet;
}

/**
 * 上移 / 下移：页舌顺序按 order 降序（order 大的排在上、距页顶更近）。
 * 正常路径只交换这两张纸的 order（两次轻量请求）；若两张 order 相同（历史数据），
 * 退化为按当前顺序对整页重新编号。
 */
async function moveSheet(id, dir) {
  const list = sheetsOfPage();
  const i = list.findIndex((x) => x.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  await flushActive();
  const a = list[i];
  const b = list[j];
  const ao = Number(a.order ?? 0);
  const bo = Number(b.order ?? 0);
  s.busy = true;
  try {
    if (ao === bo) {
      const n = list.length;
      for (let k = 0; k < n; k++) {
        const want = n - k;
        if (Number(list[k].order ?? 0) !== want) {
          await postOrder(list[k].id, want);
          list[k].order = want;
        }
      }
    } else {
      await postOrder(a.id, bo);
      await postOrder(b.id, ao);
    }
    list.sort((x, y) => (y.order ?? 0) - (x.order ?? 0));
  } catch (err) {
    console.warn('[sheets] 排序失败', err);
  } finally {
    s.busy = false;
    s.forceRender = true;
    renderSheets();
  }
}

/** 删除一张纸：二次确认后 DELETE /sheets/:id，daemon 会广播 sheet.deleted */
async function removeSheet(id) {
  const list = sheetsOfPage();
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return;
  const sheet = list[i];
  if (!window.confirm(`删除活页纸「${sheetDisplayName(sheet, i)}」？\n\n删除后不可恢复。`)) return;
  await flushActive();
  try {
    const res = await fetch(`/sheets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  } catch (err) {
    window.alert(`删除失败：${err?.message ?? err}`);
    return;
  }
  const next = (s.byPage.get(ctx.getPage()) ?? []).filter((x) => x.id !== id);
  s.byPage.set(ctx.getPage(), next);
  if (s.activeId === id) {
    delete s.pos[id];
    s.activeId = null;
    s.mode = 'collapsed';
    broadcastLayout();
  }
  s.forceRender = true;
  renderSheets();
}

/**
 * 活页纸 v2（B1/C1）：把抽出纸的纸身换成 TipTap 编辑器
 * - 编辑器产物由 `npm run build:web` 生成，通过 window.ShuguNotebook 暴露
 * - 改动防抖 0.9s 自动 PATCH 整纸；Ctrl/⌘+S 立即保存
 * - 产物缺失时不做任何事，纸身保留 v1 的只读渲染
 */
function mountSheetEditor(node, sheet) {
  const api = window.ShuguNotebook;
  const body = node.querySelector('.sheet-body');
  if (!api?.createNotebookEditor || !body) return;

  let timer = null;
  let pending = false;
  let editor = null;

  const flush = async () => {
    if (!pending || !editor) return;
    pending = false;
    if (timer) { clearTimeout(timer); timer = null; }
    const blocks = editor.getBlocks();
    setSaveState(node, 'saving', '保存中');
    console.info('[sheets] autosave', sheet.id, blocks.length);
    try {
      await patchSheet(sheet.id, { blocks });
      sheet.blocks = blocks;
      setSaveState(node, 'saved', '已保存');
    } catch {
      pending = true; // 失败保留待存标记，下次触发重试
      setSaveState(node, 'error', '保存失败');
    }
  };
  activeFlush = flush;

  body.classList.add('is-editing');
  body.innerHTML = '<div class="sheet-body-inner"></div>';
  editor = api.createNotebookEditor({
    element: body.firstElementChild,
    blocks: Array.isArray(sheet.blocks) ? sheet.blocks : [],
    refs: {},
    onUpdate: () => {
      pending = true;
      setSaveState(node, 'dirty', '待保存');
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, 700);
    },
  });

  // C1：Ctrl/⌘+S 立即保存
  node.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && String(ev.key).toLowerCase() === 's') {
      ev.preventDefault();
      flush();
    }
  });

  setSaveState(node, 'idle', '');
}
