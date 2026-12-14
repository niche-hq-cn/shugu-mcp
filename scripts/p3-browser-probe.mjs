/**
 * P3 真实浏览器探测（不改依赖：用系统 Edge/Chrome 的 CDP + 仓库已有的 ws）
 *
 * 与 jsdom 用例互补：这里跑真正的 pdf.js + 真正的 CSS 层叠，取真实首绘耗时，
 * 并用「外部高频创建标注 → daemon 广播 WS → 前端合并重绘」压测 rAF 合并收益。
 *
 * 前置：daemon 已起在同一 BASE（默认 http://127.0.0.1:7483），书 __p3v 已建好。
 * 用法：node scripts/p3-browser-probe.mjs
 * 产物：<output>/p3-probe.png 截图 + 控制台 JSON 报告。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const BASE = process.env.P3_BASE || 'http://127.0.0.1:7483';
const BOOK = process.env.P3_BOOK || '__p3v';
const CDP_PORT = Number(process.env.P3_CDP_PORT || 9222);
const OUT_DIR = process.env.P3_OUT || path.join(process.cwd(), 'temp', 'p3out');
const URL_PAGE = `${BASE}/web/index.html?book=${BOOK}&page=1`;
const PROFILE = path.join(process.cwd(), 'temp', 'p3prof');

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pickBrowser() {
  for (const b of BROWSERS) {
    try {
      await fs.access(b);
      return b;
    } catch {}
  }
  throw new Error('未找到 Edge/Chrome 可执行文件');
}

/** 极简 CDP 客户端 */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description ?? ''));
    return r.result?.value;
  }
}

const api = async (method, p, body) => {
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
};

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const exe = await pickBrowser();
  const child = spawn(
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
    { stdio: 'ignore', detached: false },
  );

  // 等 CDP 就绪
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

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url: URL_PAGE });

  // 实时性是外部注入的：把 ws 连接状态与 visibility 一起盯住
  const t0 = Date.now();
  let ready = false;
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    try {
      ready = await cdp.eval('!!(window.__shuguDiagnostics && window.__shuguDiagnostics().ready)');
      if (ready) break;
    } catch {}
  }
  const readyMs = Date.now() - t0;

  const afterFirst = await cdp.eval(`(() => {
    const d = window.__shuguDiagnostics();
    return {
      ready: d.ready, page: d.page, visibility: document.visibilityState,
      wsConnected: d.wsConnected, annRenders: d.annRenders,
      teachingNodes: d.teachingNodes, teaching: d.teaching,
      colors: Array.from(document.querySelectorAll('.teach-box')).map((n) => n.getAttribute('stroke')),
      stickers: document.querySelectorAll('.teach-sticker').length,
      stickerBlocked: Array.from(document.querySelectorAll('.teach-sticker')).filter((n) => {
        const r = n.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 8);
        return !(hit && (hit === n || n.contains(hit)));
      }).length,
    };
  })()`);

  // ---- 高频事件压测：外部并发建 20 条标注，daemon 广播，前端应按帧合并 ----
  const before = afterFirst.teaching ?? {};
  const stamps = [];
  const creates = [];
  for (let i = 0; i < 20; i++) {
    creates.push(
      api('POST', `/books/${BOOK}/annotations`, {
        type: 'box',
        quote: '光合作用与植物生理'.slice(0, 4 + (i % 4)),
        page: 1,
        teaching: ['core', 'familiar', 'skip', 'unmentioned'][i % 4],
        note: `burst ${i}`,
      }).then((r) => stamps.push({ i, status: r.status })),
    );
  }
  await Promise.all(creates);
  await sleep(1200); // 等 WS 推送 + 一帧收尾

  const afterBurst = await cdp.eval(`(() => {
    const d = window.__shuguDiagnostics();
    return { teachingNodes: d.teachingNodes, teaching: d.teaching, annRenders: d.annRenders };
  })()`);

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  const shotPath = path.join(OUT_DIR, 'p3-probe.png');
  await fs.writeFile(shotPath, Buffer.from(shot.data, 'base64'));

  const delta = {
    draws: (afterBurst.teaching.draws ?? 0) - (before.draws ?? 0),
    coalesced: (afterBurst.teaching.coalesced ?? 0) - (before.coalesced ?? 0),
    scheduled: (afterBurst.teaching.scheduled ?? 0) - (before.scheduled ?? 0),
    layoutComputes: (afterBurst.teaching.layoutComputes ?? 0) - (before.layoutComputes ?? 0),
    layoutHits: (afterBurst.teaching.layoutHits ?? 0) - (before.layoutHits ?? 0),
    annRenders: (afterBurst.annRenders ?? 0) - (afterFirst.annRenders ?? 0),
  };

  const report = {
    url: URL_PAGE,
    readyMs,
    first: afterFirst,
    burst: { created: stamps.filter((s) => s.status === 200).length, ...delta, after: afterBurst.teachingNodes },
    screenshot: shotPath,
    verdict: {
      visible: afterFirst.visibility === 'visible',
      fourTones: new Set(afterFirst.colors ?? []).size,
      boxes: afterFirst.teachingNodes?.boxes,
      stickers: afterFirst.teachingNodes?.stickers,
      stickerBlocked: afterFirst.stickerBlocked,
      rAF合并生效: delta.coalesced > 0 && delta.draws < 20,
    },
  };
  console.log(JSON.stringify(report, null, 2));

  ws.close();
  child.kill();
  if (!(delta.coalesced > 0 && delta.draws < 20 && afterFirst.teachingNodes?.boxes === 5)) {
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('PROBE FAIL', e?.message ?? e);
  process.exit(1);
});
