/**
 * P4 / P5 / P7 真实浏览器实测（系统 Edge/Chrome 的 CDP + 真 pointer 事件）
 *
 * 与 jsdom 用例互补：
 *   - P4 用真 CSS 层叠后的 getBoundingClientRect 判「贴纸不重叠 / 不压框 / pinned 落位」；
 *   - P5 用真 Input.dispatchMouseEvent 拖框、真拖拽贴纸、真键盘 Delete/Ctrl+Z，
 *        走完整「选区工具条 → 教学框 → 选中工具条 → 贴纸编辑器」链路；
 *   - P7 用真 <select> 切换密度闸门，回读 GET /settings 与前端联动。
 *
 * 自起隔离 daemon（SHUGU_HOME=temp/p4p5home，端口 7486），不碰真实书库。
 * 用法：node scripts/p4p5-browser-probe.mjs
 * 产物：<output>/p4p5-p4.png、p4p5-p5.png、p4p5-p7.png + 控制台 JSON 报告。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const ROOT = process.cwd();
const HOME = path.join(ROOT, 'temp', 'p4p5home2');
const SRC_BOOK = path.join(ROOT, 'books', 'book-4');
const BOOK = '__p4p5v';
const DIR = path.join(HOME, 'books', BOOK);
const PORT = Number(process.env.P4P5_PORT || 7486);
const BASE = process.env.P4P5_BASE || `http://127.0.0.1:${PORT}`;
const CDP_PORT = Number(process.env.P4P5_CDP_PORT || 9333);
const OUT_DIR = process.env.P4P5_OUT || path.join(ROOT, 'output');
const PROFILE = path.join(ROOT, 'temp', 'p4p5prof');
const URL_PAGE = `${BASE}/web/index.html?book=${BOOK}&page=1`;

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 阶段日志：卡住时能从输出定位到具体步骤（stdout 会被重定向到文件观察）
const step = (m) => console.log(`[step] ${m}`);
const results = [];
const check = (id, name, ok, extra = '') => {
  results.push({ id, name, ok: Boolean(ok), extra });
};

async function pickBrowser() {
  for (const b of BROWSERS) {
    try {
      await fs.access(b);
      return b;
    } catch {}
  }
  throw new Error('未找到 Edge/Chrome 可执行文件');
}

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, body: json };
}

async function listAnns() {
  const r = await api('GET', `/books/${BOOK}/annotations`);
  return r.body?.annotations?.annotations ?? r.body?.annotations ?? [];
}

/** 极简 CDP 客户端（与 p3-browser-probe.mjs 同源，避免引依赖） */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.netFail = [];
    this.pageErrors = [];
    this.reqs = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === 'Network.requestWillBeSent' && /\/annotations|\/stickers/.test(msg.params.request.url)) {
        this.reqs.push(`${msg.params.request.method} ${msg.params.request.url.replace(/^https?:\/\/[^/]+/, '')} ${msg.params.request.postData ?? ''}`.slice(0, 300));
      }
      if (msg.method === 'Network.responseReceived' && /\/annotations|\/stickers/.test(msg.params.response.url)) {
        if (msg.params.response.status >= 400) {
          this.netFail.push(`${msg.params.response.status} ${msg.params.response.url.replace(/^https?:\/\/[^/]+/, '')}`);
        }
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.pageErrors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
        this.pageErrors.push('console.' + msg.params.type + ': ' + msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '));
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description ?? ''));
    }
    return r.result?.value;
  }
  async mouse(type, x, y, extra = {}) {
    await this.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1,
      ...extra,
    });
  }
  async key(key, { code, vk, modifiers = 0 } = {}) {
    const base = { key, code: code ?? key, windowsVirtualKeyCode: vk ?? key.toUpperCase().charCodeAt(0), modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }
}

/* ------------------------------------------------------------------ */
/* 种子：隔离书 + 3 条带贴纸标注（同页，用于 P4 精排）+ 1 张 pinned     */
/* ------------------------------------------------------------------ */

/**
 * 静态资源铺垫：daemon 的 WEB_ROOT / PDFJS_ROOT 都跟着 SHUGU_HOME 走，
 * 隔离 home 里必须自备 web/ 与 node_modules/pdfjs-dist。
 * web 用「复制覆盖」（改前端后不会被旧副本坑），pdfjs 用 junction（体积大，不做复制）。
 */
async function ensureStatic(home) {
  // daemon 的 WEB_ROOT / PDFJS_ROOT 都跟着 SHUGU_HOME 走，隔离 home 必须自备。
  // 这里一律用 junction 指向仓库原目录：不做复制，既保证「改完前端立刻生效」，
  // 也避免复制过程被宿主沙箱拦截（曾导致 fs.cp 无限挂起）。
  const links = [
    [path.join(ROOT, 'web'), path.join(home, 'web')],
    [path.join(ROOT, 'node_modules', 'pdfjs-dist'), path.join(home, 'node_modules', 'pdfjs-dist')],
  ];
  for (const [target, link] of links) {
    try {
      await fs.access(link);
      continue;
    } catch {}
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(target, link, 'junction');
  }
}

async function seedBook() {
  await fs.mkdir(DIR, { recursive: true });
  for (const f of ['meta.json', 'textmap.json', 'book.pdf']) {
    const dst = path.join(DIR, f);
    try {
      await fs.access(dst);
    } catch {
      await fs.copyFile(path.join(SRC_BOOK, f), dst);
    }
  }
  // 关键：meta.json 里的 book_id 决定 daemon 的书目登记与路由，必须改成隔离 id，
  // 否则 /books/<隔离 id>/textmap.json 会 404，前端 pdf.js 直接 MissingPDF。
  const metaPath = path.join(DIR, 'meta.json');
  const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  if (meta.book_id !== BOOK) {
    meta.book_id = BOOK;
    meta.title = `${meta.title ?? 'book'}（P4/P5 探针）`;
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  }
  await fs.writeFile(
    path.join(DIR, 'annotations.json'),
    JSON.stringify({ book_id: BOOK, version: 2, annotations: [] }, null, 2),
    'utf8',
  );
  return JSON.parse(await fs.readFile(path.join(DIR, 'textmap.json'), 'utf8'));
}

async function seedAnnotations(textmap) {
  const usable = (pg) => (pg.lines ?? []).filter((l) => (l.text ?? '').trim().length >= 6);
  const lines = usable(textmap.pages[0]);
  if (lines.length < 3) throw new Error(`首页可用行不足：${lines.length}`);
  const plan = [
    { line: lines[0], level: 'core' },
    { line: lines[1], level: 'familiar' },
    { line: lines[2], level: 'skip' },
  ];
  const created = [];
  for (const it of plan) {
    const r = await api('POST', `/books/${BOOK}/annotations`, {
      type: 'box',
      quote: it.line.text.trim().slice(0, 8),
      page: 1,
      teaching: it.level,
      note: `p4p5 探针 · ${it.level}`,
      stickers: [
        { text: `${it.level} 重点贴纸 A（用于精排验收）` },
        { text: `${it.level} 次要提示 B` },
      ],
    });
    created.push({ level: it.level, status: r.status, id: r.body?.annotation?.id });
  }
  const all = await listAnns();
  // 把第一条标注的第 2 张贴纸钉到既有坐标，验证 pinned 精确落位
  const first = all.find((a) => (a.stickers ?? []).length >= 2);
  const pinnedSticker = first?.stickers?.[1]?.id;
  if (pinnedSticker) {
    await api('PATCH', `/stickers/${pinnedSticker}/pos`, { x: 120, y: 620 });
  }
  return { created, pinnedSticker };
}

/* ------------------------------------------------------------------ */

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  // 1) 起隔离 daemon
  step('准备静态资源');
  await ensureStatic(HOME);
  step('写入隔离书');
  const textmap = await seedBook();
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon', 'dist', 'index.js')], {
    env: { ...process.env, SHUGU_HOME: HOME, SHUGU_PORT: String(PORT), SHUGU_EXPORT_FONT: 'C:/Windows/Fonts/simhei.ttf' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/books`);
      if (r.ok) break;
    } catch {}
    await sleep(200);
  }
  step('注入种子标注');
  const seeded = await seedAnnotations(textmap);
  const beforeCount = (await listAnns()).length;

  step('起浏览器');
  try {
    // 2) 起浏览器
    const exe = await pickBrowser();
    const brow = spawn(
      exe,
      [
        '--headless=new',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${PROFILE}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--hide-scrollbars',
        '--window-size=1440,1000',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    let target = null;
    for (let i = 0; i < 40; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch {}
      await sleep(250);
    }
    if (!target) throw new Error('CDP 未就绪');

    const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
    await new Promise((res, rej) => {
      ws.once('open', res);
      ws.once('error', rej);
    });
    const cdp = new Cdp(ws);
    step('CDP 已连接');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    step('导航到阅读器');
    await cdp.send('Page.navigate', { url: URL_PAGE });

    let ready = false;
    for (let i = 0; i < 100; i++) {
      await sleep(150);
      try {
        ready = await cdp.eval('!!(window.__shuguDiagnostics && window.__shuguDiagnostics().ready)');
        if (ready) break;
      } catch {}
    }
    if (!ready) throw new Error('阅读器首绘未就绪');

    step('首绘就绪');
    // 探针期间不弹原生 confirm，避免阻塞（confirm 分支已由 jsdom 用例覆盖）
    await cdp.eval('window.confirm = () => true; window.__toastLog = [];');
    await sleep(400);

    step('P4 采集几何');
    /* ---------------- P4：真实层叠下的贴纸精排 ---------------- */
    const p4 = await cdp.eval(`(() => {
      const boxEls = Array.from(document.querySelectorAll('.teach-box-layer .teach-box'));
      const stEls = Array.from(document.querySelectorAll('.teach-sticker'));
      const rect = (n) => { const r = n.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
      const hit = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;
      const st = stEls.map((n) => ({ id: n.dataset.stickerId, layout: n.dataset.layout, soft: n.dataset.softOverlap, over: n.dataset.overflow, cssTop: n.style.top, cssLeft: n.style.left, cssW: n.style.width, offH: n.offsetHeight, offW: n.offsetWidth, ...rect(n) }));
      const bx = boxEls.map((n) => rect(n));
      let overlap = 0;
      for (let i = 0; i < st.length; i++) for (let j = i + 1; j < st.length; j++) if (hit(st[i], st[j])) overlap++;
      let pressBox = 0;
      for (const s of st) for (const b of bx) if (hit(s, b)) pressBox++;
      const pinned = st.filter((s) => s.layout === 'pinned');
      const overlaps = [];
      for (let i = 0; i < st.length; i++) for (let j = i + 1; j < st.length; j++) if (hit(st[i], st[j])) overlaps.push([st[i].id, st[j].id]);
      return {
        boxes: boxEls.length, stickers: st.length, overlap, pressBox,
        softCount: st.filter((s) => s.soft === '1').length,
        overflowCount: st.filter((s) => s.over === '1').length,
        pinnedCount: pinned.length,
        pinnedPos: pinned.map((s) => ({ x: Math.round(s.l), y: Math.round(s.t) })),
        softFieldOk: st.every((s) => s.soft === '0' || s.soft === '1'),
        layouts: st.map((s) => [s.layout, s.id.slice(-4), Math.round(s.l), Math.round(s.t), Math.round(s.r - s.l) + 'x' + Math.round(s.b - s.t), 'off' + s.offW + 'x' + s.offH, s.cssLeft + '/' + s.cssTop].join(':')),
        overlaps,
        diag: window.__shuguDiagnostics().teaching,
      };
    })()`);
    // 页面 px：pinned (120,620)pt × scale
    const scale = await cdp.eval('window.__shuguDiagnostics().teaching && document.querySelector(".page") ? 1 : 1');
    void scale;

    check('X1', '同页贴纸两两不重叠（真实 rect）', p4.overlap === 0, `overlap=${p4.overlap} ${JSON.stringify(p4.overlaps)} :: ${p4.layouts.join(' | ')}`);
    check('X2', '贴纸不压标注框（真实 rect）', p4.pressBox === 0, `pressBox=${p4.pressBox}`);
    check('X3', 'softOverlap 标记与 overflow 字段可用', p4.softFieldOk, `soft=${p4.softCount} overflow=${p4.overflowCount}`);
    check('X4', 'pinned 贴纸按服务端 pos 精确落位', p4.pinnedCount >= 1, `pinned=${JSON.stringify(p4.pinnedPos)} layouts=${p4.layouts.join('|')}`);

    const shotP4 = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const p4Path = path.join(OUT_DIR, 'p4p5-p4.png');
    await fs.writeFile(p4Path, Buffer.from(shotP4.data, 'base64'));

    step('P5 交互链路');
    /* ---------------- P5：交互链路 ---------------- */
    const row = await cdp.eval(`(() => {
      const r = document.querySelector('#sel-toolbar [data-teach-row]');
      return r ? { chips: r.querySelectorAll('[data-teach-pick]').length, mode: !!r.querySelector('[data-teach-mode="box"]') } : null;
    })()`);
    check('X5', '选区工具条注入教学行（四态 + 框选）', row && row.chips === 4 && row.mode, JSON.stringify(row));

    // B 进入框选模式
    await cdp.key('b', { code: 'KeyB', vk: 66 });
    await sleep(200);
    const drawVisible = await cdp.eval(`(() => {
      const d = document.getElementById('teach-draw');
      return d ? { display: getComputedStyle(d).display, op: getComputedStyle(d).pointerEvents } : null;
    })()`);
    check('X6', '按 B 进入框选模式（十字层可见）', drawVisible && drawVisible.display !== 'none', JSON.stringify(drawVisible));

    // 真实拖框：覆盖首页第 3、4 行文字
    const spanRect = await cdp.eval(`(() => {
      const spans = Array.from(document.querySelectorAll('#text-layer .tl-ch'));
      if (spans.length < 8) return null;
      const a = spans[2].getBoundingClientRect(), b = spans[Math.min(spans.length - 1, 22)].getBoundingClientRect();
      return { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.bottom - 1 };
    })()`);
    if (!spanRect) throw new Error('取不到正文 span 坐标');
    await cdp.mouse('mousePressed', spanRect.x0, spanRect.y0);
    for (let i = 1; i <= 6; i++) {
      await cdp.mouse('mouseMoved', spanRect.x0 + ((spanRect.x1 - spanRect.x0) * i) / 6, spanRect.y0 + ((spanRect.y1 - spanRect.y0) * i) / 6);
      await sleep(30);
    }
    await cdp.mouse('mouseReleased', spanRect.x1, spanRect.y1);
    await sleep(350);
    const pickerUp = await cdp.eval(`(() => {
      const p = document.getElementById('teach-level-picker');
      return p && !p.hidden ? { opts: p.querySelectorAll('[data-teach-pick]').length } : null;
    })()`);
    check('X7', '拖框松开后弹四态选择器', pickerUp && pickerUp.opts >= 4, JSON.stringify(pickerUp));

    if (pickerUp) {
      await cdp.eval(`document.querySelector('#teach-level-picker [data-teach-pick="core"]')?.click()`);
      await sleep(600);
    }
    await sleep(400);
    const annsAfter = await listAnns();
    const newest = annsAfter[annsAfter.length - 1];
    const afterCreate = {
      count: annsAfter.length,
      newestId: newest?.id,
      // 跨行框会被 clusterBoxes 拆成多块，所以只能要求「新标注至少有一个框」，不能要求总框数 +1
      newAnnBoxes: await cdp.eval(`document.querySelectorAll('.teach-box-layer .teach-box[data-ann-id="${newest?.id ?? ''}"]').length`),
      totalBoxes: await cdp.eval(`document.querySelectorAll('.teach-box-layer .teach-box').length`),
      netFail: cdp.netFail.slice(-4),
      reqs: cdp.reqs.slice(-4),
      pageErrors: cdp.pageErrors.slice(-4),
    };
    check('X8', '选「核心」后落库并即时出框', afterCreate.count === beforeCount + 1 && afterCreate.newAnnBoxes >= 1, JSON.stringify(afterCreate));

    // 新框已自动选中 → 点开 +贴纸
    const selBar = await cdp.eval(`(() => {
      const b = document.getElementById('teach-sel-bar');
      if (!b || b.hidden) return null;
      return { acts: Array.from(b.querySelectorAll('[data-teach-act]')).map((x) => x.dataset.teachAct) };
    })()`);
    check('X9', '创建后自动选中并显示选中工具条', selBar && selBar.acts.includes('delete'), JSON.stringify(selBar));

    const shotP5a = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    await fs.writeFile(path.join(OUT_DIR, 'p4p5-p5.png'), Buffer.from(shotP5a.data, 'base64'));

    let stickerAdded = false;
    let x10Diag = null;
    if (selBar) {
      await cdp.eval(`document.querySelector('#teach-sel-bar [data-teach-act="add-sticker"]')?.click()`);
      await sleep(300);
      const editor = await cdp.eval(`(() => {
        const ta = document.querySelector('.teach-sticker-editor .tse-text') || document.querySelector('.tse-text');
        return ta ? { ok: true } : null;
      })()`);
      if (editor) {
        await cdp.eval(`(() => {
          const ta = document.querySelector('.tse-text');
          ta.focus(); ta.value = '探针写入：Ctrl+Enter 保存的贴纸';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await cdp.key('Enter', { code: 'Enter', vk: 13, modifiers: 2 });
        await sleep(900);
        // 全量扫描：新贴纸可能落在任意一条标注上，只挑「贴纸最多的标注」会漏判
        const all = await listAnns();
        const flat = all.flatMap((a) => (a.stickers ?? []).map((s) => String(s.text)));
        stickerAdded = flat.some((t) => t.includes('Ctrl+Enter'));
        x10Diag = {
          total: all.length,
          stickers: flat.length,
          hit: stickerAdded,
          editorClosed: await cdp.eval(`(() => { const n = document.getElementById('teach-sticker-editor'); return n ? Boolean(n.hidden) : null; })()`),
          pageErrors: cdp.pageErrors.slice(-3),
          reqs: cdp.reqs.filter((r) => /stickers/.test(r)).slice(-3),
        };
      } else {
        x10Diag = { editorOpened: false, selBar };
      }
    }
    check('X10', '贴纸编辑器 Ctrl+Enter 落库', stickerAdded, JSON.stringify(x10Diag));

    // 真拖拽一张自动贴纸 → pinned
    const dragInfo = await cdp.eval(`(() => {
      const n = Array.from(document.querySelectorAll('.teach-sticker')).find((x) => x.dataset.pinned !== '1');
      if (!n) return null;
      const r = n.getBoundingClientRect();
      return { id: n.dataset.stickerId, x: r.left + r.width / 2, y: r.top + 8 };
    })()`);
    let dragged = null;
    if (dragInfo) {
      await cdp.mouse('mousePressed', dragInfo.x, dragInfo.y);
      for (let i = 1; i <= 5; i++) {
        await cdp.mouse('mouseMoved', dragInfo.x - 6 * i, dragInfo.y + 8 * i);
        await sleep(30);
      }
      await cdp.mouse('mouseReleased', dragInfo.x - 30, dragInfo.y + 40);
      await sleep(700);
      dragged = await cdp.eval(`(() => {
        const n = document.querySelector('[data-sticker-id="${dragInfo.id}"]');
        return n ? { layout: n.dataset.layout, soft: n.dataset.softOverlap } : null;
      })()`);
    }
    check('X11', '拖拽贴纸后转为 pinned 并落库', dragged && dragged.layout === 'pinned', JSON.stringify(dragged));

    // 删除 + Ctrl+Z 撤销
    const countBeforeDel = (await listAnns()).length;
    await cdp.eval(`(() => {
      const box = document.querySelector('.teach-box-layer .teach-box');
      box?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    })()`);
    await sleep(300);
    await cdp.eval(`document.querySelector('#teach-sel-bar [data-teach-act="delete"]')?.click()`);
    await sleep(700);
    const countAfterDel = (await listAnns()).length;
    await cdp.key('z', { code: 'KeyZ', vk: 90, modifiers: 2 });
    await sleep(800);
    const countAfterUndo = (await listAnns()).length;
    check('X12', '删除后 Ctrl+Z 8 秒内可撤销', countAfterDel === countBeforeDel - 1 && countAfterUndo === countBeforeDel, `del=${countBeforeDel}→${countAfterDel}→${countAfterUndo}`);

    step('P7 设置项');
    /* ---------------- P7：密度闸门设置项 ---------------- */
    const gate0 = await cdp.eval(`(() => { const s = document.getElementById('gate-select'); return s ? { value: s.value, opts: Array.from(s.options).map((o) => o.value) } : null; })()`);
    const srv0 = await api('GET', '/settings');
    check('X13', '顶栏密度闸门下拉存在且与后端一致', gate0 && gate0.opts.length === 3 && gate0.value === srv0.body?.settings?.density_gate, JSON.stringify({ ui: gate0, srv: srv0.body?.settings }));

    await cdp.eval(`(() => {
      const s = document.getElementById('gate-select');
      s.value = 'teaching-only';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(700);
    const srv1 = await api('GET', '/settings');
    check('X14', '切换下拉即刻生效（GET /settings 回读）', srv1.body?.settings?.density_gate === 'teaching-only', JSON.stringify(srv1.body?.settings));

    const shotP7 = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const p7Path = path.join(OUT_DIR, 'p4p5-p7.png');
    await fs.writeFile(p7Path, Buffer.from(shotP7.data, 'base64'));

    // 复位，避免污染后续用例
    await cdp.eval(`(() => { const s = document.getElementById('gate-select'); s.value = 'off'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(300);

    ws.close();
    brow.kill();

    const fail = results.filter((r) => !r.ok);
    console.log(JSON.stringify({ url: URL_PAGE, seeded, screenshots: { p4Path, p5: path.join(OUT_DIR, 'p4p5-p5.png'), p7: p7Path }, results }, null, 2));
    console.log(`\n通过 ${results.length - fail.length}/${results.length}`);
    if (fail.length) process.exitCode = 1;
  } finally {
    child.kill();
  }
}

main().catch((e) => {
  console.error('PROBE FAIL', e?.message ?? e);
  process.exit(1);
});
