/**
 * P4 自动布局验收：贴纸精排（同页多条标注 + 多张贴纸不重叠、不压字、不压框）
 *
 * 与 p3-render-acceptance.mjs 的分工：
 *   P3 验渲染层（四态框、节点复用、rAF 合并、缓存、禁放区增量）
 *   P4 只验几何结果 —— 贴纸到底被排到哪儿，是否守住了「不重叠 / 不压字 / 不压框」
 *
 * jsdom 没有布局引擎，offsetTop/offsetLeft/offsetWidth/offsetHeight 恒为 0，
 * 所以这里把四个 getter 改成读数据集（data-mock-*），用它模拟真实文本行几何。
 *
 * 运行：npm run p4:layout
 */
import { JSDOM } from 'jsdom';

const dom = new JSDOM(
  `<!doctype html><html><body><div id="page-wrap"><div id="text-layer"></div></div></body></html>`,
  { pretendToBeVisual: true },
);

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
globalThis.MutationObserver = dom.window.MutationObserver;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

// 几何 getter：从 dataset 读取（单位 px，与 textLineBands 的 /scale 换算对接）
for (const [prop, key] of [
  ['offsetTop', 'mockTop'],
  ['offsetLeft', 'mockLeft'],
  ['offsetWidth', 'mockWidth'],
  ['offsetHeight', 'mockHeight'],
]) {
  Object.defineProperty(dom.window.HTMLElement.prototype, prop, {
    configurable: true,
    get() {
      return Number(this.dataset[key] ?? 0);
    },
  });
}

const T = await import('../web/teaching-render.js');

const PAGE = { width: 595, height: 842 };
const SCALE = 1.5;

let passed = 0;
const results = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push({ ok: true, name, detail: '' });
  } catch (err) {
    const at = err?.stack ? String(err.stack).split('\n').slice(1, 3).join(' | ') : '';
    results.push({ ok: false, name, detail: `${err?.message || '(空消息)'} ${at}` });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}：期望 ${expected}，实际 ${actual}`);
}

function near(actual, expected, tol, label) {
  if (!(Math.abs(actual - expected) <= tol)) {
    throw new Error(`${label}：期望 ${expected}±${tol}，实际 ${actual}`);
  }
}

/**
 * 铺一段模拟正文：rows 行，逐行 left~right（pt），行高 18pt，行距 24pt。
 * 每个 span 覆盖整行，足够让 textLineBands 合成一条行带。
 */
// 默认铺到页底（31 行 ≈ 838pt）：否则贴纸可以躲到页脚空白，测不出「右侧空白列精排」
function seedTextLayer({ left = 60, right = 430, top = 100, rows = 31, rowGap = 24, lineH = 18 } = {}) {
  const layer = document.getElementById('text-layer');
  layer.innerHTML = '';
  for (let i = 0; i < rows; i += 1) {
    const sp = document.createElement('span');
    sp.className = 'tl-ch';
    sp.textContent = '字'.repeat(20);
    sp.dataset.mockLeft = String(left * SCALE);
    sp.dataset.mockTop = String((top + i * rowGap) * SCALE);
    sp.dataset.mockWidth = String((right - left) * SCALE);
    sp.dataset.mockHeight = String(lineH * SCALE);
    layer.appendChild(sp);
  }
}

/** 一条 loose box 标注（pt 矩形），stickers 由调用方给 */
function looseBox(id, rect, stickers, extra = {}) {
  return {
    id,
    type: 'box',
    loose: true,
    rect,
    teaching: extra.teaching ?? 'core',
    rev: extra.rev ?? 1,
    anchor: { pages: [1], page: 1 },
    stickers,
  };
}

function sticker(id, text, extra = {}) {
  return { id, text, tone: extra.tone ?? 'core', source: 'agent', collapsed: true, ...extra };
}

function baseCtx(annotations, scale = SCALE, page = 1) {
  return { annotations, page, scale, pageSize: PAGE };
}

function draw(annotations, scale = SCALE) {
  T.resetTeachingLayer();
  T.mountTeachingLayer(document.getElementById('page-wrap'));
  T.flushTeachingDraw(baseCtx(annotations, scale));
  return readStickers();
}

/** 从 DOM 读回贴纸几何（px），并还原成 pt 便于与标注框比较 */
function readStickers(scale = SCALE) {
  return [...document.querySelectorAll('.teach-sticker')].map((node) => {
    const left = parseFloat(node.style.left);
    const top = parseFloat(node.style.top);
    const w = parseFloat(node.style.width);
    // 折叠 1~2 行的估算高度：与 estimateStickerHeight 同源，避免两套口径漂移
    const h = T.estimateStickerHeight(node.querySelector('.ts-text')?.textContent ?? '', true);
    return {
      id: node.dataset.stickerId,
      annId: node.dataset.annId,
      layout: node.dataset.layout,
      overflow: node.dataset.overflow === '1',
      softOverlap: node.dataset.softOverlap === '1',
      rect: [left, top, left + w, top + h],
      pt: [left / scale, top / scale, (left + w) / scale, (top + h) / scale],
    };
  });
}

function intersects(a, b) {
  // 容差 0.5pt：相邻贴纸贴着放不算重叠（视觉上不压即可）
  return a[0] < b[2] - 0.5 && b[0] < a[2] - 0.5 && a[1] < b[3] - 0.5 && b[1] < a[3] - 0.5;
}

function pairOverlaps(list) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (intersects(list[i].pt, list[j].pt)) out.push([list[i].id, list[j].id]);
    }
  }
  return out;
}

function bandsOf() {
  // 与 textLineBands 同源：行带 = [left, top, right, bottom]（pt）
  const layer = document.getElementById('text-layer');
  const spans = [...layer.querySelectorAll('span.tl-ch')];
  return spans.map((sp) => [
    Number(sp.dataset.mockLeft) / SCALE,
    Number(sp.dataset.mockTop) / SCALE,
    (Number(sp.dataset.mockLeft) + Number(sp.dataset.mockWidth)) / SCALE,
    (Number(sp.dataset.mockTop) + Number(sp.dataset.mockHeight)) / SCALE,
  ]);
}

/* ------------------------------------------------------------------ */
/* L1–L3 正常场景：右侧有空白列，6 张贴纸应全部精排且不压字不压框      */
/* ------------------------------------------------------------------ */

await check('L1 同页 3 条标注 6 张贴纸：两两不重叠', async () => {
  seedTextLayer();
  const anns = [
    looseBox('x1', [60, 100, 430, 180], [sticker('s1', '核心概念，必考'), sticker('s2', '课堂强调三遍')]),
    looseBox('x2', [60, 200, 430, 300], [sticker('s3', '熟悉即可'), sticker('s4', '了解定义')], { teaching: 'familiar' }),
    looseBox('x3', [60, 320, 430, 420], [sticker('s5', '跳过'), sticker('s6', '不展开')], { teaching: 'skip' }),
  ];
  const list = draw(anns);
  eq(list.length, 6, '应画出 6 张贴纸');
  const dup = pairOverlaps(list);
  eq(dup.length, 0, `不应有重叠，实际重叠对：${JSON.stringify(dup)}`);
  return '6 张贴纸零重叠';
});

await check('L2 贴纸不压标注框（硬禁放含 2pt 外扩）', async () => {
  seedTextLayer();
  const anns = [
    looseBox('x1', [60, 100, 430, 180], [sticker('s1', '核心概念，必考'), sticker('s2', '课堂强调三遍')]),
    looseBox('x2', [60, 200, 430, 300], [sticker('s3', '熟悉即可'), sticker('s4', '了解定义')], { teaching: 'familiar' }),
    looseBox('x3', [60, 320, 430, 420], [sticker('s5', '跳过'), sticker('s6', '不展开')], { teaching: 'skip' }),
  ];
  const list = draw(anns);
  const boxes = anns.map((a) => [a.rect[0] - 2, a.rect[1] - 2, a.rect[2] + 2, a.rect[3] + 2]);
  const hits = list.filter((st) => boxes.some((b) => intersects(st.pt, b))).map((st) => st.id);
  eq(hits.length, 0, `贴纸不应压框，实际压框：${hits.join(',')}`);
  return '6 张贴纸零压框';
});

await check('L3 贴纸不压文本行带，且无 overflow', async () => {
  seedTextLayer();
  const anns = [
    looseBox('x1', [60, 100, 430, 180], [sticker('s1', '核心概念，必考'), sticker('s2', '课堂强调三遍')]),
    looseBox('x2', [60, 200, 430, 300], [sticker('s3', '熟悉即可'), sticker('s4', '了解定义')], { teaching: 'familiar' }),
    looseBox('x3', [60, 320, 430, 420], [sticker('s5', '跳过'), sticker('s6', '不展开')], { teaching: 'skip' }),
  ];
  const list = draw(anns);
  const bands = bandsOf();
  const hits = list.filter((st) => bands.some((b) => intersects(st.pt, b))).map((st) => st.id);
  eq(hits.length, 0, `贴纸不应压字，实际压字：${hits.join(',')}`);
  const soft = list.filter((st) => st.softOverlap).map((st) => st.id);
  eq(soft.length, 0, `右侧有空白列时不该降级压字：${soft.join(',')}`);
  const over = list.filter((st) => st.overflow).map((st) => st.id);
  eq(over.length, 0, `不该 overflow：${over.join(',')}`);
  return '零压字、零 overflow';
});

/* ------------------------------------------------------------------ */
/* L4 降级场景：正文占满页宽，只能压字，也绝不许压框/互相重叠            */
/* ------------------------------------------------------------------ */

await check('L4 页宽占满 → 允许压字但守死压框与重叠', async () => {
  // 版心右界顶到页边、正文从页眉铺到页脚：四周无可用空白，逼出软降级
  seedTextLayer({ left: 40, right: 555, top: 30, rows: 34 });
  const anns = [
    looseBox('x1', [40, 100, 555, 180], [sticker('s1', '核心概念，必考'), sticker('s2', '课堂强调三遍')]),
    looseBox('x2', [40, 200, 555, 300], [sticker('s3', '熟悉即可'), sticker('s4', '了解定义')], { teaching: 'familiar' }),
  ];
  const list = draw(anns);
  eq(list.length, 4, '应画出 4 张贴纸');
  const dup = pairOverlaps(list);
  eq(dup.length, 0, `降级也不许重叠：${JSON.stringify(dup)}`);
  const boxes = anns.map((a) => [a.rect[0] - 2, a.rect[1] - 2, a.rect[2] + 2, a.rect[3] + 2]);
  const boxHits = list.filter((st) => boxes.some((b) => intersects(st.pt, b))).map((st) => st.id);
  eq(boxHits.length, 0, `降级也不许压框：${boxHits.join(',')}`);
  const soft = list.filter((st) => st.softOverlap);
  assert(soft.length > 0, '正文占满页宽时应标记 softOverlap（降透明提示）');
  return `${soft.length} 张降级压字并标记 softOverlap`;
});

/* ------------------------------------------------------------------ */
/* L5–L6 拖动定稿（pinned）与自动布局共存                              */
/* ------------------------------------------------------------------ */

await check('L5 pinned 贴纸按 pos 精确落位（pt→px 按 scale 换算）', async () => {
  seedTextLayer();
  const anns = [
    looseBox('x1', [60, 100, 430, 180], [
      sticker('s1', '已拖动定稿', { layout: 'pinned', pos: { x: 455, y: 700 } }),
    ]),
  ];
  const list = draw(anns);
  eq(list.length, 1, '应画出 1 张贴纸');
  near(list[0].pt[0], 455, 0.6, 'pos.x 应原样落位');
  near(list[0].pt[1], 700, 0.6, 'pos.y 应原样落位');
  eq(list[0].layout, 'pinned', 'layout 应标记 pinned');
  return 'pinned 精确落位';
});

await check('L6 pinned 占位生效：同页自动贴纸不得压住它', async () => {
  seedTextLayer();
  const anns = [
    looseBox('x1', [60, 100, 430, 180], [
      // 故意把 pinned 放在右侧空白列的中段，逼自动贴纸绕开
      sticker('s1', '已定稿', { layout: 'pinned', pos: { x: 455, y: 300 } }),
      sticker('s2', '自动排甲'),
      sticker('s3', '自动排乙'),
    ]),
  ];
  const list = draw(anns);
  eq(list.length, 3, '应画出 3 张贴纸');
  const pinned = list.find((s) => s.id === 's1');
  const others = list.filter((s) => s.id !== 's1');
  const hits = others.filter((s) => intersects(s.pt, pinned.pt)).map((s) => s.id);
  eq(hits.length, 0, `自动贴纸不应压 pinned：${hits.join(',')}`);
  return 'pinned 参与占位';
});

/* ------------------------------------------------------------------ */
/* L7–L8 缓存与失效                                                    */
/* ------------------------------------------------------------------ */

await check('L7 文本行带变化 → 布局签名失效并重排', async () => {
  seedTextLayer({ left: 60, right: 430 });
  const anns = [looseBox('x1', [60, 100, 430, 180], [sticker('s1', '甲'), sticker('s2', '乙')])];
  const first = draw(anns);
  const before = first.map((s) => `${s.id}:${s.pt[0]},${s.pt[1]}`).join('|');

  // 正文右边界变宽 → 空白列收窄 → 布局必须重算，不能沿用旧坐标
  seedTextLayer({ left: 60, right: 460 });
  T.flushTeachingDraw(baseCtx(anns));
  const second = readStickers();
  const after = second.map((s) => `${s.id}:${s.pt[0]},${s.pt[1]}`).join('|');
  assert(before !== after, `行带变化后坐标应变化，实际未变：${before}`);
  const bands = bandsOf();
  const hits = second.filter((st) => bands.some((b) => intersects(st.pt, b))).map((st) => st.id);
  eq(hits.length, 0, `重排后仍不应压字：${hits.join(',')}`);
  return '行带指纹生效';
});

await check('L8 同输入重复绘制命中缓存，坐标稳定', async () => {
  seedTextLayer();
  const anns = [looseBox('x1', [60, 100, 430, 180], [sticker('s1', '甲'), sticker('s2', '乙')])];
  draw(anns);
  const before = T.teachingStats().layoutComputes;
  const first = readStickers().map((s) => `${s.id}:${s.pt[0]},${s.pt[1]}`).join('|');
  T.flushTeachingDraw(baseCtx(anns));
  const after = T.teachingStats().layoutComputes;
  eq(after, before, '同签名不应重算布局');
  const second = readStickers().map((s) => `${s.id}:${s.pt[0]},${s.pt[1]}`).join('|');
  eq(second, first, '坐标应完全一致');
  return '缓存命中且坐标稳定';
});

/* ------------------------------------------------------------------ */

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? `    ${r.detail}` : `    ${r.detail}`}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n通过 ${passed}/${results.length}`);
process.exit(failed ? 1 : 0);
