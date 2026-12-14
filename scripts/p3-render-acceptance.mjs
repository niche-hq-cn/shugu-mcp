/**
 * P3 渲染层验收（jsdom 真跑，不是字符串匹配）
 *
 * 覆盖：教学程度框的四态视觉、1:N 贴纸、服务端预排复用、兜底放置、loose 自由矩形、
 *       点击回调、换书重置，以及 spec §17.3 的四项性能机制（rAF 合并 / 节点复用 /
 *       布局缓存 / 禁放区增量维护）。
 *
 * 运行：npm run p3:render
 * 退出码：0 全通过；1 有失败（逐条打印失败项）
 */
import { readFileSync } from 'node:fs';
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
    results.push({ ok: false, name, detail: err.message });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg}：期望 ${expected}，实际 ${actual}`);
}

function near(actual, expected, tol, msg) {
  if (Math.abs(actual - expected) > tol) throw new Error(`${msg}：期望 ${expected}±${tol}，实际 ${actual}`);
}

// ---------------- DOM 环境（模块用裸 document / requestAnimationFrame） ----------------
const dom = new JSDOM(
  '<!doctype html><html><body><div id="page-wrap" style="position:relative;width:595px;height:842px"></div></body></html>',
  { pretendToBeVisual: true },
);
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);

const T = await import('../web/teaching-render.js');
const pageWrap = document.getElementById('page-wrap');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- 测试数据 ----------------
const PAGE = { id: 1, width: 595, height: 842 };

/** 生成一段 12 字的行盒（pt），模拟 textmap 的逐字 bbox */
function lineBoxes(x0, y0, n = 12, w = 9, h = 12) {
  return Array.from({ length: n }, (_, i) => [x0 + i * w, y0, x0 + i * w + w, y0 + h]);
}

/** 一条 box 标注：两行文字，构成一个块 */
function makeBoxAnn(id, { teaching = 'core', y = 120, x = 80, stickers = [], extra = {} } = {}) {
  return {
    id,
    type: 'box',
    teaching,
    rev: 1,
    updated_at: '2026-12-08T10:00:00.000Z',
    status: 'accepted',
    author: { kind: 'agent' },
    anchor: {
      pages: [1],
      spans: [{ page: 1, bboxes: [...lineBoxes(x, y), ...lineBoxes(x, y + 14)] }],
    },
    stickers,
    ...extra,
  };
}

function makeSticker(id, annId, { pos, text = '这是课堂强调的核心考点，注意与上一节对比记', collapsed = true, tone = 'core', layout = 'auto' } = {}) {
  return {
    id,
    annotation_id: annId,
    text,
    tone,
    layout,
    pos,
    collapsed,
    truncated: false,
    source: 'agent',
    created_at: '2026-12-08T10:00:00.000Z',
    updated_at: '2026-12-08T10:00:00.000Z',
  };
}

function draw(ctx) {
  T.flushTeachingDraw(ctx);
}

function baseCtx(annotations, scale = 1) {
  return { annotations, page: 1, scale, pageSize: { width: PAGE.width, height: PAGE.height } };
}

// ==================================================================
// A. 契约一致性（前后端不能各写一套色值）
// ==================================================================
await check('A1 导出接口齐全', () => {
  const need = [
    'mountTeachingLayer',
    'scheduleTeachingDraw',
    'flushTeachingDraw',
    'resetTeachingLayer',
    'invalidateTeachingLayout',
    'setTeachingCallbacks',
    'teachingStats',
    'estimateStickerHeight',
    'TEACHING_VISUAL',
  ];
  const miss = need.filter((k) => T[k] === undefined);
  assert(miss.length === 0, `缺导出：${miss.join(',')}`);
  return `导出 ${Object.keys(T).length} 项`;
});

await check('A2 四态色值/线宽与 daemon/src/teaching.ts 一致', () => {
  const src = readFileSync(resolve(ROOT, 'daemon/src/teaching.ts'), 'utf8');
  const expected = {
    core: ['#B4232A', 2.0, 'solid'],
    familiar: ['#1F3A6E', 1.5, 'solid'],
    skip: ['#8A8A8A', 1.0, 'dashed'],
    unmentioned: ['#C97B1E', 1.0, 'dotted'],
  };
  for (const [level, [color, width, dash]] of Object.entries(expected)) {
    assert(src.includes(color), `teaching.ts 未出现 ${level} 的色值 ${color}`);
    eq(T.TEACHING_VISUAL[level].color, color, `${level} 色值`);
    eq(T.TEACHING_VISUAL[level].width, width, `${level} 线宽`);
    eq(T.TEACHING_VISUAL[level].dash, dash, `${level} 线型`);
  }
  return '4 态 × 色值/线宽/线型 全部对齐';
});

await check('A3 index.html 引入 teaching.css 且晚于 design-system', () => {
  const html = readFileSync(resolve(ROOT, 'web/index.html'), 'utf8');
  const iDs = html.indexOf('/web/design-system.css');
  const iTeach = html.indexOf('/web/teaching.css');
  assert(iDs >= 0, '缺 design-system.css');
  assert(iTeach > iDs, 'teaching.css 必须在 design-system.css 之后');
  return '样式顺序正确';
});

await check('A4 层序：#overlay(3) < 框层(4) < 贴纸层(5)', () => {
  // 先剥掉注释，否则文件头部的层序说明会先于真实规则被正则命中
  const css = readFileSync(resolve(ROOT, 'web/teaching.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const zOf = (sel) => Number(new RegExp(`${sel}[^}]*?z-index:\\s*(\\d+)`, 's').exec(css)?.[1]);
  eq(zOf('\\.teach-box-layer'), 4, '框层 z-index');
  eq(zOf('\\.teach-sticker-layer'), 5, '贴纸层 z-index');
  const styles = readFileSync(resolve(ROOT, 'web/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const overlayZ = Number(/#overlay[^}]*?z-index:\s*(\d+)/s.exec(styles)?.[1]);
  eq(overlayZ, 3, '#overlay z-index');
  return '框层位于文字层之上、贴纸之下';
});

await check('A5 reader.js 已接线（挂载/调度/换书重置/点击回浮卡）', () => {
  const src = readFileSync(resolve(ROOT, 'web/reader.js'), 'utf8');
  const hooks = [
    "from './teaching-render.js'",
    'mountTeachingLayer(',
    'scheduleTeachingDraw(teachingContext())',
    'flushTeachingDraw(teachingContext())',
    'resetTeachingLayer()',
    'onBoxClick',
    'teaching: teachingStats()',
  ];
  const miss = hooks.filter((h) => !src.includes(h));
  assert(miss.length === 0, `缺接线：${miss.join(' / ')}`);
  return `${hooks.length} 处接线齐全`;
});

// ==================================================================
// B. 渲染行为
// ==================================================================
await check('B1 挂载：page-wrap 内生成框层(SVG)与贴纸层(DIV)', () => {
  T.resetTeachingLayer();
  T.mountTeachingLayer(pageWrap);
  T.mountTeachingLayer(pageWrap); // 幂等，不能生成两层
  eq(document.querySelectorAll('.teach-box-layer').length, 1, '框层数量');
  eq(document.querySelectorAll('.teach-sticker-layer').length, 1, '贴纸层数量');
  eq(document.querySelector('.teach-box-layer').tagName.toLowerCase(), 'svg', '框层应为 SVG');
  return '幂等挂载，仅一层';
});

await check('B2 四态视觉落到 SVG 属性（含线宽 pt→px、虚线换算）', () => {
  T.resetTeachingLayer();
  const anns = [
    makeBoxAnn('a-core', { teaching: 'core', y: 100 }),
    makeBoxAnn('a-familiar', { teaching: 'familiar', y: 200 }),
    makeBoxAnn('a-skip', { teaching: 'skip', y: 300 }),
    makeBoxAnn('a-unmentioned', { teaching: 'unmentioned', y: 400 }),
  ];
  draw(baseCtx(anns));
  const byId = (id) => document.querySelector(`.teach-box[data-ann-id="${id}"]`);
  const expect = {
    'a-core': ['#B4232A', '2.00', 'none'],
    'a-familiar': ['#1F3A6E', '1.50', 'none'],
    'a-skip': ['#8A8A8A', '1.00', '4.00 3.00'],
    'a-unmentioned': ['#C97B1E', '1.00', '1.00 2.00'],
  };
  const got = {};
  for (const [id, [stroke, width, dash]] of Object.entries(expect)) {
    const node = byId(id);
    assert(node, `${id} 未画出`);
    eq(node.getAttribute('stroke'), stroke, `${id} 描边色`);
    eq(node.getAttribute('stroke-width'), width, `${id} 线宽`);
    eq(node.getAttribute('stroke-dasharray'), dash, `${id} 线型`);
    got[id] = `${stroke}/${width}/${dash}`;
  }
  // core 有 6% 同色填充，其余无填充
  eq(byId('a-core').getAttribute('fill'), '#B4232A', 'core 填充');
  eq(byId('a-core').getAttribute('fill-opacity'), '0.06', 'core 填充透明度');
  eq(byId('a-skip').getAttribute('fill'), 'none', 'skip 不填充');
  return Object.values(got).join(' · ');
});

await check('B3 缩放：线宽随 scale 放大、虚线随 scale 换算、框坐标线性', () => {
  T.resetTeachingLayer();
  const anns = [makeBoxAnn('a-zoom', { y: 120, x: 80 })];
  draw(baseCtx(anns, 2));
  const node = document.querySelector('.teach-box[data-ann-id="a-zoom"]');
  eq(node.getAttribute('stroke-width'), '4.00', '2.0pt @2x');
  const x = Number(node.getAttribute('x'));
  near(x, 80 * 2, 0.01, 'x 坐标应按 scale 缩放');
  return `x=${x} / stroke=4.00`;
});

await check('B4 1:N 贴纸：一条标注挂 3 张贴纸 → 3 个节点，全部可点', () => {
  T.resetTeachingLayer();
  const sts = [
    makeSticker('s1', 'a1', { pos: { x: 420, y: 120 } }),
    makeSticker('s2', 'a1', { pos: { x: 420, y: 170 }, tone: 'familiar' }),
    makeSticker('s3', 'a1', { pos: { x: 420, y: 220 }, tone: 'skip' }),
  ];
  draw(baseCtx([makeBoxAnn('a1', { stickers: sts })]));
  eq(document.querySelectorAll('.teach-sticker').length, 3, '贴纸节点数');
  for (const s of sts) {
    const node = document.querySelector(`.teach-sticker[data-sticker-id="${s.id}"]`);
    assert(node, `${s.id} 缺失`);
    eq(node.dataset.annId, 'a1', `${s.id} 归属标注`);
    eq(node.dataset.tone, s.tone, `${s.id} 色调`);
  }
  return '3 贴纸 / 1 标注';
});

await check('B5 服务端预排 pos 直接复用（前端不重算布局）', () => {
  T.resetTeachingLayer();
  draw(baseCtx([makeBoxAnn('a2', { stickers: [makeSticker('s9', 'a2', { pos: { x: 401.5, y: 233.25 } })] })]));
  const node = document.querySelector('.teach-sticker[data-sticker-id="s9"]');
  // jsdom 会把 401.50px 规范化成 401.5px，比较数值而非字符串
  near(parseFloat(node.style.left), 401.5, 0.01, 'left');
  near(parseFloat(node.style.top), 233.25, 0.01, 'top');
  near(parseFloat(node.style.width), 132, 0.01, '固定宽 132pt');
  return 'pos 原样落地';
});

await check('B6 pos 缺失时兜底放置：落在框外、不与正文块相交', () => {
  T.resetTeachingLayer();
  const ann = makeBoxAnn('a3', { x: 200, y: 300, stickers: [makeSticker('s10', 'a3')] });
  draw(baseCtx([ann]));
  const node = document.querySelector('.teach-sticker[data-sticker-id="s10"]');
  assert(node, '未兜底出节点');
  eq(node.dataset.overflow, '0', '正常情况下不应 overflow');
  const x = parseFloat(node.style.left);
  const y = parseFloat(node.style.top);
  const w = parseFloat(node.style.width);
  const h = T.estimateStickerHeight('这是课堂强调的核心考点，注意与上一节对比记', true);
  const anchor = [200, 300, 200 + 108, 300 + 26]; // 两行 × 12 字，pt
  const hit = x < anchor[2] && anchor[0] < x + w && y < anchor[3] && anchor[1] < y + h;
  assert(!hit, `贴纸 ${x},${y},${w}x${h} 压到了正文框 ${anchor}`);
  assert(x >= 8 && y >= 8, '不得越出页边');
  assert(x + w <= 595 - 8 + 0.01, '右侧越界');
  return `落点 (${x}, ${y}) 避让正文`;
});

await check('B7 缩放下限：缩到 0.4 时贴纸字号不低于 9px', () => {
  T.resetTeachingLayer();
  draw(baseCtx([makeBoxAnn('a4', { stickers: [makeSticker('s11', 'a4', { pos: { x: 400, y: 500 } })] })], 0.4));
  const node = document.querySelector('.teach-sticker[data-sticker-id="s11"]');
  const k = Number(/scale\(([\d.]+)\)/.exec(node.style.transform)?.[1]);
  assert(k * 11 >= 9 - 0.01, `有效字号 ${(k * 11).toFixed(2)}px < 9px`);
  near(parseFloat(node.style.left), 160, 0.01, '定位仍按页面 scale 走');
  return `k=${k}, 有效字号 ${(k * 11).toFixed(2)}px`;
});

await check('B8 loose 自由矩形：无 spans 也能按 rect 出框', () => {
  T.resetTeachingLayer();
  const ann = {
    id: 'a-loose',
    type: 'box',
    teaching: 'familiar',
    rev: 1,
    loose: true,
    rect: [100, 200, 300, 260],
    anchor: { loose: true, rect: [100, 200, 300, 260], pages: [1] },
    stickers: [],
  };
  draw(baseCtx([ann]));
  const node = document.querySelector('.teach-box[data-ann-id="a-loose"]');
  assert(node, 'loose 框未画出');
  eq(Number(node.getAttribute('x')), 100, 'x');
  eq(Number(node.getAttribute('y')), 200, 'y');
  eq(Number(node.getAttribute('width')), 200, 'w');
  eq(Number(node.getAttribute('height')), 60, 'h');
  return 'rect 直出，不查 textmap';
});

await check('B9 非 box 类型不重复绘制（打点/高亮仍归既有 overlay）', () => {
  T.resetTeachingLayer();
  const anns = [
    { id: 'a-hl', type: 'highlight', teaching: 'core', rev: 1, anchor: { pages: [1], spans: [{ page: 1, bboxes: lineBoxes(80, 150) }] } },
    { id: 'a-dot', type: 'dot', level: 3, rev: 1, anchor: { pages: [1], spans: [{ page: 1, bboxes: lineBoxes(80, 400) }] } },
  ];
  draw(baseCtx(anns));
  eq(document.querySelectorAll('.teach-box').length, 0, '不应产生框节点');
  eq(document.querySelectorAll('.teach-sticker').length, 0, '不应产生贴纸节点');
  return '类型隔离正确';
});

await check('B10 点框回调带上 annId（复用既有浮卡链路）', () => {
  T.resetTeachingLayer();
  const seen = [];
  T.setTeachingCallbacks({ onBoxClick: (id) => seen.push(id) });
  draw(baseCtx([makeBoxAnn('a-click', { y: 500 })]));
  const node = document.querySelector('.teach-box[data-ann-id="a-click"]');
  node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  eq(seen.join(','), 'a-click', '回调 annId');
  return '点击 → 浮卡链路可用';
});

// ==================================================================
// C. 性能四项（spec §17.3）
// ==================================================================
await check('C1 rAF 合并：连发 10 次只重绘 1 次', async () => {
  T.resetTeachingLayer();
  const anns = [makeBoxAnn('a-raf', { y: 200 })];
  const before = T.teachingStats();
  for (let i = 0; i < 10; i += 1) T.scheduleTeachingDraw(baseCtx(anns));
  await sleep(80);
  const after = T.teachingStats();
  eq(after.draws - before.draws, 1, '本帧重绘次数');
  eq(after.coalesced - before.coalesced, 9, '合并掉的请求数');
  return '10 次请求 → 1 次重绘';
});

await check('C2 节点复用：内容不变重绘后 DOM 节点为同一对象', () => {
  T.resetTeachingLayer();
  const anns = [makeBoxAnn('a-reuse', { stickers: [makeSticker('s-r', 'a-reuse', { pos: { x: 420, y: 300 } })] })];
  draw(baseCtx(anns));
  const box1 = document.querySelector('.teach-box');
  const st1 = document.querySelector('.teach-sticker');
  draw(baseCtx(anns));
  draw(baseCtx(anns));
  const box2 = document.querySelector('.teach-box');
  const st2 = document.querySelector('.teach-sticker');
  assert(box1 === box2, '框节点被销毁重建');
  assert(st1 === st2, '贴纸节点被销毁重建');
  eq(document.querySelectorAll('.teach-box').length, 1, '节点泄漏');
  return 'key 复用生效，零重建';
});

await check('C3 布局缓存：签名不变直接命中，不重跑布局', () => {
  T.resetTeachingLayer();
  const anns = [makeBoxAnn('a-cache', { stickers: [makeSticker('s-c', 'a-cache', { pos: { x: 420, y: 400 } })] })];
  const b = T.teachingStats();
  draw(baseCtx(anns));
  draw(baseCtx(anns));
  draw(baseCtx(anns));
  const a = T.teachingStats();
  eq(a.layoutComputes - b.layoutComputes, 1, '布局计算次数');
  eq(a.layoutHits - b.layoutHits, 2, '缓存命中次数');
  return '3 次绘制 → 1 次布局计算';
});

await check('C4 布局缓存失效：scale 变化必须重算', () => {
  T.resetTeachingLayer();
  const anns = [makeBoxAnn('a-inv', { y: 600, stickers: [makeSticker('s-i', 'a-inv', { pos: { x: 400, y: 600 } })] })];
  const b = T.teachingStats();
  draw(baseCtx(anns, 1));
  draw(baseCtx(anns, 1.5));
  const a = T.teachingStats();
  eq(a.layoutComputes - b.layoutComputes, 2, '换 scale 应重算');
  near(Number(document.querySelector('.teach-box').getAttribute('x')), 80 * 1.5, 0.01, '重算后坐标');
  return 'scale 变更触发重算';
});

await check('C5 禁放区增量维护：只改 1 条标注只更新 1 条', () => {
  T.resetTeachingLayer();
  const anns = Array.from({ length: 10 }, (_, i) => makeBoxAnn(`a-inc-${i}`, { y: 100 + i * 60 }));
  draw(baseCtx(anns));
  const b = T.teachingStats();
  // 只动第 3 条：rev 变化 → 该条禁放区重算，其余 9 条复用
  anns[3] = { ...anns[3], rev: 2, updated_at: '2026-12-08T11:00:00.000Z' };
  draw(baseCtx(anns));
  const a = T.teachingStats();
  eq(a.forbiddenDiff - b.forbiddenDiff, 1, '禁放区更新条目数');
  return '10 条中仅 1 条重算';
});

await check('C6 删除标注：对应框与禁放区条目一起回收', () => {
  T.resetTeachingLayer();
  const anns = [makeBoxAnn('a-del1', { y: 100 }), makeBoxAnn('a-del2', { y: 300 })];
  draw(baseCtx(anns));
  eq(document.querySelectorAll('.teach-box').length, 2, '初始框数');
  draw(baseCtx([anns[0]]));
  eq(document.querySelectorAll('.teach-box').length, 1, '删除后框数');
  assert(!document.querySelector('.teach-box[data-ann-id="a-del2"]'), '被删标注残留节点');
  return '节点与禁放区同步回收';
});

await check('C7 密度：40 标注 + 40 贴纸单帧耗时', () => {
  T.resetTeachingLayer();
  const anns = Array.from({ length: 40 }, (_, i) =>
    makeBoxAnn(`a-dense-${i}`, {
      teaching: ['core', 'familiar', 'skip', 'unmentioned'][i % 4],
      y: 60 + (i % 20) * 38,
      x: i < 20 ? 60 : 320,
      stickers: [makeSticker(`s-dense-${i}`, `a-dense-${i}`, { pos: { x: i < 20 ? 360 : 440, y: 60 + (i % 20) * 38 } })],
    }),
  );
  const t0 = performance.now();
  draw(baseCtx(anns));
  const first = performance.now() - t0;
  eq(document.querySelectorAll('.teach-box').length, 40, '框数');
  eq(document.querySelectorAll('.teach-sticker').length, 40, '贴纸数');
  // 缓存命中后的「纯绘制」才是 WS 密集推送时的真实帧成本
  const t1 = performance.now();
  for (let i = 0; i < 5; i += 1) draw(baseCtx(anns));
  const cached = (performance.now() - t1) / 5;
  assert(cached < 50, `缓存命中单帧 ${cached.toFixed(2)}ms 过慢`);
  return `首帧 ${first.toFixed(1)}ms / 缓存帧 ${cached.toFixed(1)}ms（jsdom 无真实排版，仅供参考）`;
});

await check('C8 换书重置：节点池、布局缓存、禁放区全部清空', () => {
  T.resetTeachingLayer();
  draw(baseCtx([makeBoxAnn('a-reset', { stickers: [makeSticker('s-reset', 'a-reset', { pos: { x: 420, y: 500 } })] })]));
  assert(document.querySelectorAll('.teach-box').length === 1, '重置前应有节点');
  T.resetTeachingLayer();
  eq(document.querySelectorAll('.teach-box').length, 0, '框节点未清');
  eq(document.querySelectorAll('.teach-sticker').length, 0, '贴纸节点未清');
  const b = T.teachingStats();
  draw(baseCtx([makeBoxAnn('a-reset2', { y: 100 })]));
  eq(T.teachingStats().layoutComputes - b.layoutComputes, 1, '重置后应重新计算布局');
  return '跨书不串页';
});

await check('C9 贴纸文本渲染：转义 HTML、行内标记生效', () => {
  T.resetTeachingLayer();
  const ann = makeBoxAnn('a-esc', {
    stickers: [
      makeSticker('s-esc', 'a-esc', {
        pos: { x: 400, y: 700 },
        text: '[课堂] **必考** <img src=x onerror=1> ~对比~ 记',
      }),
    ],
  });
  draw(baseCtx([ann]));
  const text = document.querySelector('.teach-sticker .ts-text');
  eq(text.querySelectorAll('img').length, 0, 'HTML 被当成标签执行了');
  eq(text.querySelectorAll('.ts-tag').length, 1, '[课堂] 未转成徽章');
  eq(text.querySelectorAll('strong').length, 1, '**加粗** 未生效');
  eq(text.querySelectorAll('em').length, 1, '~斜体~ 未生效');
  assert(text.textContent.includes('<img src=x onerror=1>'), '原文丢失');
  return '转义 + 三种行内标记正确';
});

// ---------------- 输出 ----------------
const pad = (s, n) => String(s).padEnd(n, ' ');
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${pad(r.name, 44)} ${r.detail ?? ''}`);
}
console.log(`\n通过 ${results.length - failed}/${results.length}`);
process.exit(failed ? 1 : 0);
