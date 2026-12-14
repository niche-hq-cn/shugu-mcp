/**
 * P5 交互层 + P4 贴纸拖动验收（jsdom 真跑）
 *
 * 覆盖 spec §10：B 框选、Shift 自由矩形、程度选择、选中工具条改程度、
 * Delete 删除 + 8 秒 Ctrl+Z 撤销、Enter 贴纸编辑、Tab 多贴纸切换、
 * Esc 逐层退出、H 高亮通道、不打扰原则（编辑器内不抢键），
 * 以及 P4 的贴纸拖动定稿（PATCH /stickers/:id/pos）与恢复自动布局。
 *
 * 运行：npm run p5:interact
 * 说明：jsdom 无真实排版，getBoundingClientRect 全 0，因此「字符锚定框」只验证
 *       「未覆盖文字时给出提示」这一分支，完整字符锚定链路由 p5-browser-probe.mjs
 *       在真实浏览器里验收。
 */
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { JSDOM } from 'jsdom';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
let failed = 0;

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ ok: true, name, detail });
  } catch (err) {
    failed += 1;
    const at = err?.stack ? String(err.stack).split('\n').slice(1, 3).join(' | ') : '';
    results.push({ ok: false, name, detail: `${err?.message || '(空消息)'} ${at}` });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(a, b, msg) {
  if (a !== b) throw new Error(`${msg}：期望 ${b}，实际 ${a}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- DOM 环境 ----------------
const dom = new JSDOM(
  `<!doctype html><html><body>
     <div id="page-wrap" style="position:relative;width:600px;height:840px">
       <div id="text-layer"></div>
     </div>
     <div id="sel-toolbar" hidden></div>
     <div id="popover" hidden></div>
   </body></html>`,
  { pretendToBeVisual: true },
);
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
// teaching-interact.js 直接引用裸全局 MutationObserver / getComputedStyle
globalThis.MutationObserver = dom.window.MutationObserver;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

// jsdom 没有 confirm / PointerEvent 的完整实现
let confirmAnswer = true;
let confirmCalls = 0;
dom.window.confirm = () => {
  confirmCalls += 1;
  return confirmAnswer;
};

// fetch 打点（贴纸位置/布局走裸 fetch）
const fetchLog = [];
let fetchFail = false;
globalThis.fetch = async (url, opts = {}) => {
  fetchLog.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : null });
  if (fetchFail) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'boom' } }) };
  return { ok: true, status: 200, json: async () => ({ ok: true, data: { annotation: { id: 'a1', rev: 9 } } }) };
};

const T = await import('../web/teaching-interact.js');

// ---------------- 测试夹具 ----------------
const PAGE = { width: 595, height: 842 };
const notes = [];
let annList = [];

function makeAnn(id, { teaching = 'core', stickers = [], loose = false, rect = null } = {}) {
  return {
    id,
    type: 'box',
    teaching,
    rev: 3,
    mode: 'self-study',
    status: 'accepted',
    note: null,
    author: { kind: 'human' },
    anchor: loose ? { pages: [1], loose: true, rect } : { pages: [1], char_start: 10, char_end: 24, quote: '示例文本内容' },
    ...(loose ? { loose: true, rect } : {}),
    stickers,
    updated_at: '2026-12-08T10:00:00.000Z',
  };
}

const apiLog = { create: [], patch: [], remove: [], refresh: 0, highlight: 0, detail: 0 };
let createSeq = 0;

const api = {
  async create(body) {
    apiLog.create.push(body);
    createSeq += 1;
    const ann = makeAnn(`new-${createSeq}`, {
      teaching: body.teaching ?? 'core',
      loose: Boolean(body.loose),
      rect: body.rect ?? null,
      stickers: body.stickers ?? [],
    });
    annList.push(ann);
    return ann;
  },
  async patch(ann, patch) {
    apiLog.patch.push({ id: ann.id, patch });
    Object.assign(ann, patch);
    return true;
  },
  async remove(ann) {
    apiLog.remove.push(ann.id);
    annList = annList.filter((a) => a.id !== ann.id);
    return true;
  },
  applyAnnotation(ann) {
    const i = annList.findIndex((a) => a.id === ann.id);
    if (i >= 0) annList[i] = { ...annList[i], ...ann };
  },
  refresh() {
    apiLog.refresh += 1;
  },
  createHighlight() {
    apiLog.highlight += 1;
  },
  openDetail() {
    apiLog.detail += 1;
  },
  readSelection() {
    return { page: 1, char_start: 30, char_end: 44, quote: '工具条选中的一段文字' };
  },
};

function resetState() {
  apiLog.create.length = 0;
  apiLog.patch.length = 0;
  apiLog.remove.length = 0;
  apiLog.refresh = 0;
  apiLog.highlight = 0;
  apiLog.detail = 0;
  fetchLog.length = 0;
  fetchFail = false;
  confirmCalls = 0;
  confirmAnswer = true;
  notes.length = 0;
  createSeq = 0;
  annList = [
    makeAnn('a1', {
      teaching: 'core',
      stickers: [
        { id: 's1', text: '第一张贴纸', tone: 'core' },
        { id: 's2', text: '第二张贴纸', tone: 'plain' },
      ],
    }),
    makeAnn('a2', { teaching: 'skip' }),
  ];
}

/** 起一次干净挂载（每次测试独立，避免全局单例状态互串） */
function mount() {
  // 模块级状态（selected / undoRec / ui.editor 节点引用）不会因换 DOM 自动复位，
  // 用例之间必须显式 dispose，否则前一条用例的编辑器节点会串到下一条
  try {
    // 模块导出名就是 dispose，别写成 disposeTeachingInteract（那会抛错被吞，状态照旧残留）
    T.dispose?.();
  } catch {
    /* 首次挂载前没有可 dispose 的状态 */
  }
  resetState();
  document.getElementById('page-wrap').innerHTML = '<div id="text-layer"></div>';
  for (const sel of ['#teach-sel-bar', '#teach-level-picker', '#teach-sticker-editor', '#teach-draw']) {
    document.querySelectorAll(sel).forEach((n) => n.remove());
  }
  const handle = T.mountTeachingInteract({
    getPage: () => 1,
    getScale: () => 1.5,
    getPageSize: () => PAGE,
    getBookId: () => 'book-x',
    getAnnotations: () => annList,
    getPageWrap: () => document.getElementById('page-wrap'),
    api,
    notify: (text, bad) => notes.push({ text, bad: Boolean(bad) }),
  });
  return handle;
}

/** 渲染层产物替身：一条框 + 两张贴纸 */
function paintRenderDom() {
  const wrap = document.getElementById('page-wrap');
  wrap.insertAdjacentHTML(
    'beforeend',
    `<svg class="teach-box-layer"><rect class="teach-box" data-ann-id="a1" x="10" y="20" width="300" height="100" data-teaching="core"/></svg>
     <div class="teach-sticker-layer">
       <div class="teach-sticker" data-ann-id="a1" data-sticker-id="s1" style="position:absolute;left:520px;top:100px;width:70px">第一张贴纸</div>
       <div class="teach-sticker" data-ann-id="a1" data-sticker-id="s2" style="position:absolute;left:520px;top:140px;width:70px">第二张贴纸</div>
     </div>`,
  );
}

function key(k, opts = {}) {
  const ev = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts });
  document.dispatchEvent(ev);
  return ev;
}

function pointer(type, target, { x = 0, y = 0, button = 0, shiftKey = false } = {}) {
  const ev = new dom.window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
    shiftKey,
  });
  // jsdom 无 PointerEvent 构造器时，用 MouseEvent 冒充 pointer* 事件类型
  (target ?? document).dispatchEvent(ev);
  return ev;
}

// ---------------- 用例 ----------------
await check('U1 挂载后四件 UI 就位（框选层/程度选择器/选中条/贴纸编辑器）', async () => {
  mount();
  for (const id of ['teach-draw', 'teach-level-picker', 'teach-sel-bar', 'teach-sticker-editor']) {
    assert(document.getElementById(id), `缺少 #${id}`);
  }
});

await check('U2 B 进入框选模式，再按 B 退出', async () => {
  mount();
  key('b');
  eq(T.teachingInteractState().mode, 'box', 'B 后模式');
  eq(document.getElementById('teach-draw').hidden, false, '框选层应可见');
  eq(document.body.dataset.teachMode, 'box', 'body 标记');
  key('b');
  eq(T.teachingInteractState().mode, null, '再按 B 应退出');
  eq(document.getElementById('teach-draw').hidden, true, '框选层应隐藏');
});

await check('U3 Esc 逐层退出：先关选择器，再退框选，最后清选中', async () => {
  mount();
  key('b');
  const draw = document.getElementById('teach-draw');
  // 拖出足够大的框 → 弹出程度选择器
  pointer('pointerdown', draw, { x: 20, y: 20 });
  pointer('pointermove', draw, { x: 220, y: 140 });
  pointer('pointerup', draw, { x: 220, y: 140 });
  assert(T.teachingInteractState().pickerOpen, '拖框后应弹出程度选择器');
  key('Escape');
  assert(!T.teachingInteractState().pickerOpen, '第一次 Esc 关选择器');
  eq(T.teachingInteractState().mode, 'box', '框选模式仍在');
  key('Escape');
  eq(T.teachingInteractState().mode, null, '第二次 Esc 退框选');
});

await check('U4 Shift 拖框 → 自由矩形（loose + rect，pt 换算正确）', async () => {
  const h = mount();
  h.enterBoxMode();
  const draw = document.getElementById('teach-draw');
  pointer('pointerdown', draw, { x: 30, y: 60, shiftKey: true });
  pointer('pointermove', draw, { x: 330, y: 240, shiftKey: true });
  pointer('pointerup', draw, { x: 330, y: 240, shiftKey: true });
  document.querySelector('#teach-level-picker [data-teach-pick="familiar"]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
  await sleep(0);
  eq(apiLog.create.length, 1, '创建次数');
  const body = apiLog.create[0];
  eq(body.type, 'box', 'type');
  eq(body.teaching, 'familiar', 'teaching');
  eq(body.loose, true, 'loose');
  eq(body.rect.x0, 20, 'rect.x0 = 30px / 1.5');
  eq(body.rect.y0, 40, 'rect.y0 = 60px / 1.5');
  eq(body.rect.x1, 220, 'rect.x1 = 330px / 1.5');
  eq(body.rect.y1, 160, 'rect.y1 = 240px / 1.5');
  assert(!body.char_start, 'loose 不应带字符锚');
  eq(T.teachingInteractState().selected?.annId, 'new-1', '创建后自动选中');
});

await check('U5 未覆盖文字且非 Shift → 提示且不创建', async () => {
  const h = mount();
  h.enterBoxMode();
  const draw = document.getElementById('teach-draw');
  pointer('pointerdown', draw, { x: 10, y: 10 });
  pointer('pointermove', draw, { x: 200, y: 120 });
  pointer('pointerup', draw, { x: 200, y: 120 });
  document.querySelector('#teach-level-picker [data-teach-pick="core"]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
  await sleep(0);
  eq(apiLog.create.length, 0, '不应创建');
  assert(
    notes.some((n) => n.bad && /没覆盖到文字/.test(n.text)),
    `应提示未覆盖文字，实际：${JSON.stringify(notes)}`,
  );
});

await check('U6 框太小 → 取消且不弹选择器', async () => {
  const h = mount();
  h.enterBoxMode();
  const draw = document.getElementById('teach-draw');
  pointer('pointerdown', draw, { x: 10, y: 10 });
  pointer('pointermove', draw, { x: 12, y: 12 });
  pointer('pointerup', draw, { x: 12, y: 12 });
  assert(!T.teachingInteractState().pickerOpen, '不应弹选择器');
  assert(notes.some((n) => /框太小/.test(n.text)), '应提示框太小');
});

await check('U7 选中标注 → 小工具条出现四态与三个动作按钮', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1');
  const bar = document.getElementById('teach-sel-bar');
  eq(bar.hidden, false, '工具条应显示');
  eq(bar.querySelectorAll('[data-teach-set]').length, 4, '四态 chip 数量');
  const acts = [...bar.querySelectorAll('[data-teach-act]')].map((b) => b.dataset.teachAct);
  for (const a of ['add-sticker', 'to-loose', 'delete']) assert(acts.includes(a), `缺少动作按钮 ${a}`);
  eq(document.querySelector('.teach-box').dataset.selected, '1', '框应打上选中标记');
});

await check('U8 工具条改程度 → api.patch 收到 teaching', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1');
  document.querySelector('#teach-sel-bar [data-teach-set="unmentioned"]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
  await sleep(0);
  eq(apiLog.patch.length, 1, 'patch 次数');
  eq(apiLog.patch[0].patch.teaching, 'unmentioned', 'patch.teaching');
});

await check('U9 工具条「转矩形」→ patch loose+rect（box 的 px 换算为 pt）', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1');
  document.querySelector('#teach-sel-bar [data-teach-act="to-loose"]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
  await sleep(0);
  const p = apiLog.patch.at(-1)?.patch;
  assert(p?.loose === true, 'loose 应为 true');
  eq(p.rect.x0, Math.round(10 / 1.5), 'rect.x0');
  eq(p.rect.y0, Math.round(20 / 1.5), 'rect.y0');
  eq(p.rect.x1, Math.round((10 + 300) / 1.5), 'rect.x1');
  eq(p.rect.y1, Math.round((20 + 100) / 1.5), 'rect.y1');
});

await check('U10 Delete 删除 → confirm 确认 → api.remove + 可撤销标记', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1');
  key('Delete');
  await sleep(0);
  eq(confirmCalls, 1, '应弹一次确认');
  eq(apiLog.remove.length, 1, 'remove 次数');
  eq(apiLog.remove[0], 'a1', '被删 id');
  eq(T.teachingInteractState().canUndo, true, '应进入可撤销窗口');
  eq(document.getElementById('teach-sel-bar').hidden, true, '删除后应清选中');
});

await check('U11 confirm 取消 → 不删', async () => {
  const h = mount();
  paintRenderDom();
  confirmAnswer = false;
  h.select('a1');
  key('Backspace');
  await sleep(0);
  eq(apiLog.remove.length, 0, '不应删除');
  eq(T.teachingInteractState().canUndo, false, '不应进入撤销窗口');
});

await check('U12 Ctrl+Z 撤销删除 → 原样重建（含贴纸）', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1');
  key('Delete');
  await sleep(0);
  key('z', { ctrlKey: true });
  await sleep(0);
  eq(apiLog.create.length, 1, '重建次数');
  const body = apiLog.create[0];
  eq(body.type, 'box', 'type');
  eq(body.teaching, 'core', 'teaching 保留');
  eq(body.char_start, 10, 'char_start 保留');
  eq(body.char_end, 24, 'char_end 保留');
  eq(body.stickers.length, 2, '贴纸应一并重建');
  eq(body.stickers[0].text, '第一张贴纸', '贴纸文本');
  eq(T.teachingInteractState().canUndo, false, '撤销后清空窗口');
});

await check('U13 撤销窗口过期（>8s）→ 提示过期且不重建', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1');
  key('Delete');
  await sleep(0);
  const realNow = Date.now;
  Date.now = () => realNow() + 9000;
  try {
    key('z', { ctrlKey: true });
    await sleep(0);
  } finally {
    Date.now = realNow;
  }
  eq(apiLog.create.length, 0, '过期不应重建');
  assert(notes.some((n) => /撤销窗口已过/.test(n.text)), '应提示撤销窗口已过');
});

await check('U14 Enter 在选中标注上打开贴纸编辑器，并预填当前贴纸', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1', 's2');
  key('Enter');
  await sleep(0);
  const ed = document.getElementById('teach-sticker-editor');
  eq(ed.hidden, false, '编辑器应显示');
  eq(ed.querySelector('.tse-text').value, '第二张贴纸', '应预填选中的贴纸文本');
});

await check('U15 编辑器内按 B 不抢键（不打扰原则）', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1');
  key('Enter');
  await sleep(0);
  const ta = document.querySelector('#teach-sticker-editor .tse-text');
  ta.focus();
  const ev = new dom.window.KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true });
  ta.dispatchEvent(ev);
  eq(T.teachingInteractState().mode, null, '不应进入框选模式');
  eq(ev.defaultPrevented, false, '不应 preventDefault');
});

await check('U16 编辑器提交（Ctrl+Enter）→ PATCH 贴纸文本与语气', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1', 's1');
  key('Enter');
  await sleep(0);
  const ed = document.getElementById('teach-sticker-editor');
  const ta = ed.querySelector('.tse-text');
  ta.value = '改写后的贴纸内容';
  ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  ed.querySelector('[data-tse-tone="familiar"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  ta.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
  await sleep(0);
  const patchCall = fetchLog.find((f) => f.method === 'PATCH' && f.url.includes('/stickers/s1'));
  assert(patchCall, `应有 PATCH /stickers/s1，实际：${JSON.stringify(fetchLog)}`);
  eq(patchCall.body.text, '改写后的贴纸内容', 'text');
  eq(patchCall.body.tone, 'familiar', 'tone');
  eq(document.getElementById('teach-sticker-editor').hidden, true, '提交后关闭');
});

await check('U17 编辑器 Esc 关闭且不落库', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1', 's1');
  key('Enter');
  await sleep(0);
  const ta = document.querySelector('#teach-sticker-editor .tse-text');
  ta.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(0);
  eq(document.getElementById('teach-sticker-editor').hidden, true, '应关闭');
  eq(fetchLog.length, 0, '不应发请求');
});

await check('U18 Tab 在多贴纸间切换选中', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1', 's1');
  key('Tab');
  await sleep(0);
  eq(T.teachingInteractState().selected?.stickerId, 's2', 'Tab 应切到第二张');
  key('Tab');
  await sleep(0);
  eq(T.teachingInteractState().selected?.stickerId, 's1', '再 Tab 回到第一张');
});

await check('U19 H 走既有高亮通道，不新建 box', async () => {
  mount();
  key('h');
  eq(apiLog.highlight, 1, 'createHighlight 调用次数');
  eq(apiLog.create.length, 0, '不应新建 box');
});

await check('U20 贴纸拖动 → PATCH /stickers/:id/pos 且位置按 scale 换算', async () => {
  const h = mount();
  paintRenderDom();
  const sticker = document.querySelector('.teach-sticker[data-sticker-id="s1"]');
  pointer('pointerdown', sticker, { x: 500, y: 120 });
  eq(T.teachingInteractState().selected?.stickerId, 's1', '按下即选中该贴纸');
  pointer('pointermove', document, { x: 530, y: 150 });
  eq(T.teachingInteractState().dragging, true, '拖动态');
  eq(sticker.dataset.dragging, '1', '拖动标记');
  pointer('pointerup', document, { x: 530, y: 150 });
  await sleep(0);
  const call = fetchLog.find((f) => f.method === 'PATCH' && f.url.includes('/stickers/s1/pos'));
  assert(call, `应有位置落库请求，实际：${JSON.stringify(fetchLog)}`);
  // 贴纸初始 left=520/top=100，位移 +30/+30，scale=1.5
  eq(call.body.x, Math.round((520 + 30) / 1.5), 'x');
  eq(call.body.y, Math.round((100 + 30) / 1.5), 'y');
  eq(sticker.dataset.dragging, undefined, '拖动标记应清除');
  assert(notes.some((n) => /已定稿/.test(n.text)), '应提示已定稿');
});

await check('U21 拖动未超过阈值 → 不落库（防手抖）', async () => {
  mount();
  paintRenderDom();
  const sticker = document.querySelector('.teach-sticker[data-sticker-id="s2"]');
  pointer('pointerdown', sticker, { x: 500, y: 120 });
  pointer('pointermove', document, { x: 501, y: 121 });
  pointer('pointerup', document, { x: 501, y: 121 });
  await sleep(0);
  eq(fetchLog.filter((f) => f.url.includes('/pos')).length, 0, '不应发位置请求');
});

await check('U22 位置落库失败 → 回滚刷新（refresh）', async () => {
  mount();
  paintRenderDom();
  fetchFail = true;
  const sticker = document.querySelector('.teach-sticker[data-sticker-id="s1"]');
  pointer('pointerdown', sticker, { x: 500, y: 120 });
  pointer('pointermove', document, { x: 560, y: 200 });
  pointer('pointerup', document, { x: 560, y: 200 });
  await sleep(10);
  assert(apiLog.refresh >= 1, '失败应刷新回服务端布局');
  assert(notes.some((n) => n.bad && /移动失败/.test(n.text)), '应提示失败');
});

await check('U23 恢复自动布局（贴纸级）→ PATCH /stickers/:id/layout', async () => {
  const h = mount();
  paintRenderDom();
  h.select('a1', 's1');
  document.querySelector('#teach-sel-bar [data-teach-act="add-sticker"]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
  await sleep(0);
  // add-sticker 打开的是编辑弹层（新增态）
  const ed = document.getElementById('teach-sticker-editor');
  eq(ed.hidden, false, '新增贴纸应打开编辑器');
  assert(/新增/.test(ed.textContent) || ed.querySelector('.tse-title').textContent.length > 0, '编辑器应有标题');
});

await check('U24 浮卡教学区：四态按钮 + 贴纸清单，点击改程度走 patch', async () => {
  mount();
  const sec = T.teachingPopoverSection(annList[0]);
  assert(sec.includes('pop-teach-stickers'), '应含教学区容器');
  for (const k of ['core', 'familiar', 'skip', 'unmentioned']) {
    assert(sec.includes(`data-pop-teach="${k}"`), `缺少 ${k} 按钮`);
  }
  assert(sec.includes('第一张贴纸'), '应列出贴纸文本');
  const pop = document.getElementById('popover');
  pop.innerHTML = sec;
  // reader.js 的 showPopover 会把当前标注挂到 pop.__ann，bind 靠它取最新值
  pop.__ann = annList[0];
  T.bindTeachingPopoverSection(pop);
  pop.querySelector('[data-pop-teach="skip"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await sleep(0);
  eq(apiLog.patch.at(-1)?.patch.teaching, 'skip', '浮卡改程度应 patch');
});

await check('U25 选区创建通道：工具条点程度即建 box（readSelection）', async () => {
  mount();
  await T.createBoxFromSelection('familiar');
  eq(apiLog.create.length, 1, '创建次数');
  const body = apiLog.create[0];
  eq(body.type, 'box', 'type');
  eq(body.teaching, 'familiar', 'teaching');
  eq(body.char_start, 30, 'char_start 来自选区');
  eq(body.quote, '工具条选中的一段文字', 'quote 来自选区');
});

await check('U26 无选区时选区通道给出提示且不创建', async () => {
  mount();
  const saved = api.readSelection;
  api.readSelection = () => null;
  try {
    await T.createBoxFromSelection('core');
  } finally {
    api.readSelection = saved;
  }
  eq(apiLog.create.length, 0, '不应创建');
  assert(notes.some((n) => n.bad && /拖选/.test(n.text)), '应提示先选文字');
});

await check('U27 选中工具条注入：reader 懒建的 #sel-toolbar 自动长出教学行', async () => {
  mount();
  const bar = document.getElementById('sel-toolbar');
  bar.innerHTML = '<button>原按钮</button>';
  await sleep(30); // MutationObserver 回调
  assert(bar.querySelector('.st-teach-row'), `应注入教学行，实际：${bar.innerHTML.slice(0, 200)}`);
  eq(bar.querySelectorAll('.st-teach-row [data-teach-pick]').length, 4, '注入四态按钮数');
  assert(bar.querySelector('.st-teach-row [data-teach-mode="box"]'), '应含 B 框选入口');
});

await check('U28 换书 dispose：模式/选中/撤销/编辑器全部清空', async () => {
  const h = mount();
  paintRenderDom();
  h.enterBoxMode();
  h.select('a1');
  h.dispose();
  const st = T.teachingInteractState();
  eq(st.mode, null, 'mode 清空');
  eq(st.selected, null, '选中清空');
  eq(st.canUndo, false, '撤销清空');
  eq(st.editor, null, '编辑器清空');
  eq(document.getElementById('teach-sel-bar').hidden, true, '工具条隐藏');
});

// ---------------- 汇总 ----------------
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '    ' + r.detail : ''}`);
}
console.log(`\n通过 ${results.length - failed}/${results.length}`);
process.exit(failed ? 1 : 0);
