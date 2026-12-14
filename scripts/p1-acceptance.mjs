/**
 * P1 验收脚本：浏览器阅读器（PDF.js + TextMap overlay + WS 实时）
 *
 * 验收项（DESIGN §12 P1）：
 *   1) Agent 通过 MCP 提交标注后，页面 ≤500ms 出现；
 *   2) dot L1-L3 三级正确（颜色类 + 直径 3/5/7px + 全三级同时存在）；
 *   3) 「显示字符盒」开关可用（开→有像素，关→零像素）；
 *   4) 窗口缩放标注不飘（DOM 实测位置 vs TextMap bbox × scale 偏差 ≤1.5px）。
 *
 * 用法：node scripts/p1-acceptance.mjs [--book photosynthesis-p0] [--page 3] [--keep]
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const DAEMON = process.env.SHUGU_DAEMON ?? 'http://127.0.0.1:7480';

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const BOOK = argOf('book', 'photosynthesis-p0');
const PAGE = Number(argOf('page', 3));
const KEEP = argv.includes('--keep');

const OUT_DIR = path.join(REPO, 'temp');
fs.mkdirSync(OUT_DIR, { recursive: true });

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
};

function loadPuppeteer() {
  try {
    return require('puppeteer');
  } catch (err) {
    const globalPath = process.env.PUPPETEER_PATH;
    if (!globalPath) {
      throw new Error('未找到本地 puppeteer：请在项目内安装，或设置环境变量 PUPPETEER_PATH 指向全局 puppeteer 目录');
    }
    return require(globalPath);
  }
}

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

async function launchBrowser() {
  const puppeteer = loadPuppeteer();
  const base = {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
  };
  try {
    return await puppeteer.launch(base);
  } catch (err) {
    console.log(`内置 Chromium 不可用（${err.message.split('\n')[0]}），改用本机 Edge`);
    return await puppeteer.launch({ ...base, executablePath: EDGE });
  }
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

/* ------------------------------------------------------------------ */

const diag = (page) => page.evaluate(() => window.__shuguDiagnostics());

async function waitReady(page) {
  await page.waitForFunction(() => window.__shuguDiagnostics?.().ready === true, { timeout: 30000 });
}

async function openReader(page, bookId, pageNum) {
  await page.goto(`${DAEMON}/?book=${bookId}&page=${pageNum}`, { waitUntil: 'domcontentloaded' });
  await waitReady(page);
  // 等 PDF 首屏画完
  await page.waitForFunction(() => {
    const c = document.getElementById('pdf-canvas');
    return c && c.width > 100 && c.height > 100;
  });
}

let BROWSER = null;

async function main() {
  const health = await fetchJson(`${DAEMON}/healthz`);
  console.log(`Daemon: pid=${health.pid} status=${health.ok ? 'ok' : 'bad'}`);

  const browser = await launchBrowser();
  BROWSER = browser;
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });

  const consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));

  await openReader(page, BOOK, PAGE);
  const d0 = await diag(page);
  console.log(`阅读器就绪：book=${d0.bookId} page=${d0.page}/${d0.numPages} scale=${d0.scale}`);

  /* ---------- 1. 书籍与页面渲染 ---------- */
  record('PDF.js 渲染书页', d0.ready && d0.numPages === 10 && d0.overlayNodes > 0, {
    page: d0.page,
    numPages: d0.numPages,
    overlayNodes: d0.overlayNodes,
  });

  console.log('stage: dot-levels');
  /* ---------- 2. dot 三级 ---------- */
  const dots = await page.$$eval('#overlay .dot', (els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return {
        cls: e.className,
        w: Number(r.width.toFixed(2)),
        h: Number(r.height.toFixed(2)),
        color: cs.backgroundColor,
        radius: cs.borderRadius,
        annId: e.dataset.annId,
      };
    }),
  );
  const byLevel = { l1: [], l2: [], l3: [] };
  for (const d of dots) {
    if (d.cls.includes('l1')) byLevel.l1.push(d);
    else if (d.cls.includes('l2')) byLevel.l2.push(d);
    else byLevel.l3.push(d);
  }
  const sizeOk = (arr, size) => arr.length > 0 && arr.every((d) => Math.abs(d.w - size) < 0.6 && Math.abs(d.h - size) < 0.6);
  const colorOk = (arr, rgb) => arr.length > 0 && arr.every((d) => d.color === rgb);

  record('dot 三级同时存在', byLevel.l1.length > 0 && byLevel.l2.length > 0 && byLevel.l3.length > 0, {
    l1: byLevel.l1.length,
    l2: byLevel.l2.length,
    l3: byLevel.l3.length,
  });
  record('dot L1 灰小 Ø3px', sizeOk(byLevel.l1, 3) && colorOk(byLevel.l1, 'rgb(138, 138, 134)'), {
    sample: byLevel.l1[0],
  });
  record('dot L2 琥珀中 Ø5px', sizeOk(byLevel.l2, 5) && colorOk(byLevel.l2, 'rgb(176, 109, 16)'), {
    sample: byLevel.l2[0],
  });
  record('dot L3 红大 Ø7px', sizeOk(byLevel.l3, 7) && colorOk(byLevel.l3, 'rgb(163, 45, 45)'), {
    sample: byLevel.l3[0],
  });
  record('dot 为圆形', dots.every((d) => d.radius.includes('%') || parseFloat(d.radius) >= 1.5), {
    sampleRadius: dots[0]?.radius,
  });

  console.log('stage: charbox');
  /* ---------- 3. 显示字符盒开关 ---------- */
  const px0 = await page.evaluate(() => window.__shuguCharBoxPixels());
  await page.click('#charbox-toggle');
  await page.waitForFunction(() => window.__shuguDiagnostics().charBoxVisible === true);
  await new Promise((r) => setTimeout(r, 250));
  const pxOn = await page.evaluate(() => window.__shuguCharBoxPixels());
  const diagCharOn = await diag(page);
  await page.screenshot({ path: path.join(OUT_DIR, 'p1-charbox-on.png') });

  await page.click('#charbox-toggle');
  await page.waitForFunction(() => window.__shuguDiagnostics().charBoxVisible === false);
  await new Promise((r) => setTimeout(r, 250));
  const pxOff = await page.evaluate(() => window.__shuguCharBoxPixels());

  record(
    '「显示字符盒」开关可用',
    px0.opaquePixels === 0 && pxOn.opaquePixels > 500 && pxOff.opaquePixels === 0 && diagCharOn.charBoxVisible === true,
    { offBefore: px0.opaquePixels, on: pxOn.opaquePixels, offAfter: pxOff.opaquePixels, renders: diagCharOn.charBoxRenders },
  );

  console.log('stage: resize');
  /* ---------- 4. 缩放不飘 ---------- */
  const g1 = await page.evaluate(() => window.__shuguAssertAnchors(1.5));
  record('缩放下标注不飘（1600px 视口）', g1.allWithinTolerance && g1.checked > 0, {
    checked: g1.checked,
    maxDeviationPx: g1.maxDeviation,
    scale: g1.scale,
  });

  await page.setViewport({ width: 1100, height: 820, deviceScaleFactor: 1 });
  await page.waitForFunction((prev) => window.__shuguDiagnostics().scale !== prev, { timeout: 15000 }, g1.scale);
  await new Promise((r) => setTimeout(r, 400));
  const g2 = await page.evaluate(() => window.__shuguAssertAnchors(1.5));
  record('缩放下标注不飘（1100px 视口重排后）', g2.allWithinTolerance && g2.checked > 0, {
    checked: g2.checked,
    maxDeviationPx: g2.maxDeviation,
    scale: g2.scale,
    scaleChanged: g2.scale !== g1.scale,
  });

  await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
  await page.waitForFunction((prev) => window.__shuguDiagnostics().scale !== prev, { timeout: 15000 }, g2.scale);
  await new Promise((r) => setTimeout(r, 400));
  const g3 = await page.evaluate(() => window.__shuguAssertAnchors(1.5));
  record('缩放恢复后仍不飘', g3.allWithinTolerance, { maxDeviationPx: g3.maxDeviation, scale: g3.scale });

  console.log('stage: paging');
  /* ---------- 5. 翻页后又回本页（overlay 重建） ---------- */
  await page.click('#next');
  await page.waitForFunction((p) => window.__shuguDiagnostics().page === p, { timeout: 15000 }, PAGE + 1);
  await new Promise((r) => setTimeout(r, 300));
  const gNext = await page.evaluate(() => window.__shuguAssertAnchors(1.5));
  record('翻到下一页并重建 overlay', gNext.allWithinTolerance, { page: PAGE + 1, maxDeviationPx: gNext.maxDeviation });
  await page.click('#prev');
  await page.waitForFunction((p) => window.__shuguDiagnostics().page === p, { timeout: 15000 }, PAGE);
  await new Promise((r) => setTimeout(r, 300));

  console.log('stage: realtime');
  /* ---------- 6. MCP 实时性 ---------- */
  const pageText = await fetchJson(`${DAEMON}/books/${BOOK}/pages/${PAGE}`);
  const text = (pageText.page_data?.text ?? pageText.text ?? '').replace(/\s+/g, '');
  const quote = text.slice(40, 52) || text.slice(0, 10);
  console.log(`准备通过 MCP 提交 quote：「${quote}」`);

  const before = await diag(page);
  const beforeIds = new Set(before.renderedIds);

  const transport = new StdioClientTransport({
    command: process.platform === 'win32' ? 'node.exe' : 'node',
    args: [path.join(REPO, 'adapter', 'dist', 'index.js')],
    env: { ...process.env, SHUGU_DAEMON: DAEMON },
  });
  const client = new Client({ name: 'p1-acceptance', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  const wsReady = await diag(page);
  const tSend = Date.now();
  const res = await client.callTool({
    name: 'add_annotation',
    arguments: {
      book_id: BOOK,
      quote,
      page: PAGE,
      type: 'dot',
      level: 3,
      note: 'P1 验收实时性探针',
      mode: 'exam',
    },
  });
  const payload = JSON.parse(res.content?.[0]?.text ?? '{}');
  const newId = payload.annotation?.id ?? payload.id;
  if (!newId) throw new Error(`add_annotation 未返回标注：${res.content?.[0]?.text}`);

  await page.waitForFunction((id) => window.__shuguDiagnostics().renderedIds.includes(id), { timeout: 5000 }, newId);
  const diagAfter = await diag(page);
  const renderInfo = await page.evaluate((id) => window.__shuguRenderTimes[id], newId);
  const e2eMs = renderInfo.at - tSend;
  const broadcastMs = renderInfo.latencyMs;

  const liveDot = await page.evaluate((id) => {
    const el = document.querySelector(`#overlay .dot[data-ann-id="${CSS.escape(id)}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: r.width, h: r.height, cls: el.className };
  }, newId);

  record('WS 连接已建立', wsReady.wsConnected === true, { wsConnected: wsReady.wsConnected });
  record('MCP 提交标注后 ≤500ms 出现', broadcastMs !== null && broadcastMs <= 500 && e2eMs <= 500, {
    mcpReturnMs: renderInfo.at - tSend,
    broadcastToRenderMs: broadcastMs,
    endToEndMs: e2eMs,
    newId,
    dot: liveDot,
  });
  record('新标注即时落入本页 overlay 与右栏', diagAfter.overlayNodes > before.overlayNodes, {
    before: before.overlayNodes,
    after: diagAfter.overlayNodes,
  });

  console.log('stage: popover');
  /* ---------- 7. 交互：点击标注弹卡 ---------- */
  await page.evaluate((id) => {
    const dot = document.querySelector(`#overlay .dot[data-ann-id="${CSS.escape(id)}"]`);
    dot?.click();
  }, newId);
  await new Promise((r) => setTimeout(r, 250));
  const popVisible = await page.evaluate(() => {
    const pop = document.getElementById('popover');
    return pop && !pop.hidden ? pop.innerText.replace(/\s+/g, ' ').slice(0, 80) : null;
  });
  record('点击标注弹出悬浮卡', Boolean(popVisible), { popover: popVisible });
  await page.screenshot({ path: path.join(OUT_DIR, 'p1-popover.png') });

  /* ---------- 8. 清理探针 ---------- */
  if (!KEEP) {
    const del = await client.callTool({ name: 'delete_annotation', arguments: { annotation_id: newId } });
    const delText = del.content?.[0]?.text ?? '';
    await new Promise((r) => setTimeout(r, 400));
    const goneCount = await page.evaluate(
      (id) => document.querySelectorAll(`#overlay [data-ann-id="${CSS.escape(id)}"]`).length,
      newId,
    );
    record('删除标注后实时移除', goneCount === 0, { deleteResult: delText.slice(0, 80), remainingNodes: goneCount });
  }

  await client.close();
  await new Promise((r) => setTimeout(r, 300));

  /* ---------- 9. 截图 ---------- */
  await page.screenshot({ path: path.join(OUT_DIR, 'p1-reader.png') });
  await page.evaluate(() => {
    document.getElementById('charbox-toggle').click();
  });
  await new Promise((r) => setTimeout(r, 350));
  await page.screenshot({ path: path.join(OUT_DIR, 'p1-reader-charbox.png') });
  await page.evaluate(() => document.getElementById('charbox-toggle').click());

  record('页面无 JS 报错', consoleErrors.length === 0, { errors: consoleErrors.slice(0, 3) });

  await browser.close();

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n=== P1 验收：${passed}/${results.length} 通过 ===`);
  const report = { at: new Date().toISOString(), daemon: health, book: BOOK, page: PAGE, results };
  fs.writeFileSync(path.join(OUT_DIR, 'p1-acceptance.json'), JSON.stringify(report, null, 2), 'utf8');
  if (passed !== results.length) process.exitCode = 1;
}

main().catch(async (err) => {
  console.error('验收脚本异常：', err?.message ?? err);
  try { await BROWSER?.close(); } catch {}
  process.exit(2);
});
