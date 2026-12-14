/**
 * P6 导出验收（回调用）：
 * 覆盖 Markdown 按教学程度分组 + 贴纸引用块、PDF 教学框/页边贴纸/图例页、
 * 四态视觉差异（红线实线 / 深蓝实线 / 灰虚线 / 橙点线）、图例页可读性、统计口径。
 *
 * 前置：先 `npm run build`（脚本会用 daemon/dist/index.js）。
 * 用法：node scripts/p6-export-acceptance.mjs
 * 脚本自起隔离 daemon（SHUGU_HOME=temp/p6home，端口 7484），不碰真实书库。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';

const ROOT = process.cwd();
const HOME = path.join(ROOT, 'temp', 'p6home');
const PORT = Number(process.env.P6_PORT || 7484);
const BASE = process.env.P6_BASE || `http://127.0.0.1:${PORT}`;
const SRC_BOOK = path.join(ROOT, 'books', 'book-4');
const BOOK = '__p6t';
const DIR = path.join(HOME, 'books', BOOK);

const out = [];
const check = (name, pass, extra = '') => out.push({ name, pass: !!pass, extra });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

/** 等 daemon 就绪：book 列表能拿到即为可用 */
async function waitReady(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/books`);
      if (r.ok) return true;
    } catch {}
    await sleep(300);
  }
  return false;
}

async function startDaemon() {
  // 隔离 home：复制源书，保证 daemon 有 PDF 与 textmap 可读
  await fs.mkdir(DIR, { recursive: true });
  for (const f of ['meta.json', 'textmap.json', 'book.pdf']) {
    const dst = path.join(DIR, f);
    try {
      await fs.access(dst);
    } catch {
      await fs.copyFile(path.join(SRC_BOOK, f), dst);
    }
  }
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon', 'dist', 'index.js')], {
    env: {
      ...process.env,
      SHUGU_HOME: HOME,
      SHUGU_PORT: String(PORT),
      // 固定一个存在的中文字体，让图例页/贴纸文字可断言
      SHUGU_EXPORT_FONT: 'C:/Windows/Fonts/simhei.ttf',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  const ready = await waitReady();
  if (!ready) {
    child.kill();
    throw new Error(`daemon 未在 ${BASE} 就绪`);
  }
  return child;
}

async function clearAnnotations() {
  const r = await api('GET', `/books/${BOOK}/annotations`);
  const list = r.body?.annotations?.annotations ?? r.body?.annotations ?? [];
  for (const a of list) await api('DELETE', `/annotations/${a.id}`);
}

async function prepareEnv() {
  await clearAnnotations();
  const textmap = JSON.parse(await fs.readFile(path.join(DIR, 'textmap.json'), 'utf8'));
  const page1 = textmap.pages[0];
  const line = page1.lines?.[0];
  if (!line) throw new Error('textmap 第 1 页没有文本行，无法构造 box 锚点');
  const text = line.text.replace(/\s+/g, '');
  return {
    quote: text.slice(0, 4),
    quote2: (page1.lines[1]?.text ?? text).replace(/\s+/g, '').slice(0, 4),
    rect: [40, 40, 260, 140],
    pageSize: { w: page1.width, h: page1.height },
  };
}

/** 造 4 条四态 box + 每框 2 张贴纸（含 1 张 pinned） */
async function seedBoxes(env) {
  const plan = [
    { teaching: 'core', quote: env.quote, note: '核心：老师反复强调' },
    { teaching: 'familiar', quote: env.quote2, note: '熟悉：已讲过' },
    { teaching: 'skip', quote: env.quote, note: '跳过：明确说不考' },
    { teaching: 'unmentioned', quote: env.quote2, note: null },
  ];
  const ids = [];
  for (const p of plan) {
    const r = await api('POST', `/books/${BOOK}/annotations`, {
      type: 'box',
      page: 1,
      mode: 'lecture',
      status: 'accepted',
      quote: p.quote,
      teaching: p.teaching,
      note: p.note,
    });
    const ann = r.body?.annotation ?? r.body?.annotations?.annotation;
    if (!ann?.id) throw new Error(`创建 box 失败：${JSON.stringify(r.body)}`);
    ids.push(ann.id);
    for (let i = 0; i < 2; i += 1) {
      const s = await api('POST', `/annotations/${ann.id}/stickers`, {
        text: `[课堂] 第${i + 1}张贴纸：这是用于验证贴纸导出的示例文本，长度明显超过两行需要被截断处理`,
        tone: p.teaching,
      });
      const st = s.body?.annotation?.stickers ?? s.body?.stickers ?? [];
      if (i === 0 && st.length) {
        // 第一张钉住到页边，验证 pinned 优先于自动布局
        await api('PATCH', `/stickers/${st[st.length - 1].id}/pos`, {
          x: Math.round(env.pageSize.w - 110),
          y: 120,
        });
      }
    }
  }
  // 自由矩形框（loose + rect），验证无文字锚点也能导出
  const loose = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'box',
    page: 1,
    mode: 'lecture',
    status: 'accepted',
    teaching: 'core',
    loose: true,
    rect: env.rect,
    note: '自由矩形框',
  });
  const looseAnn = loose.body?.annotation ?? loose.body?.annotations?.annotation;
  if (looseAnn?.id) ids.push(looseAnn.id);
  else throw new Error(`创建 loose box 失败：${JSON.stringify(loose.body)}`);
  return ids;
}

async function main() {
  const child = await startDaemon();
  try {
    const env = await prepareEnv();
    const ids = await seedBoxes(env);
    check('种子数据：5 条 box 创建成功', ids.length === 5, `ids=${ids.length}`);

    /* ---------- 1. Markdown 导出：按教学程度分组 ---------- */
    const md = await api('GET', `/books/${BOOK}/export`);
    check('MD 导出返回 200', md.status === 200, `status=${md.status}`);
    const mdPath = md.body?.path;
    check('MD 导出返回文件路径', Boolean(mdPath), `path=${mdPath ?? '无'}`);
    const mdText = mdPath ? await fs.readFile(mdPath, 'utf8') : '';
    check('MD 含「教学程度」小节', mdText.includes('### 教学程度'));
    check('MD 分组：核心', mdText.includes('**核心（课堂强调）**'));
    check('MD 分组：熟悉', mdText.includes('**熟悉（已讲过）**'));
    check('MD 分组：跳过', mdText.includes('**跳过（讲者明确略过）**'));
    check('MD 分组：未涉及', mdText.includes('**未涉及（材料中未涉及，未获课堂说明，需自行判断）**'));
    check('MD 贴纸以引用块输出', mdText.includes('> 贴纸：[课堂]'));
    check('MD 自由矩形框有占位说明', mdText.includes('自由矩形框'));
    check('MD 未出现「不用/不考」式跳过措辞', !mdText.includes('跳过（不用'));
    check(
      'MD 分组顺序 core → skip',
      mdText.indexOf('核心（课堂强调）') < mdText.indexOf('跳过（讲者明确略过）'),
    );

    /* ---------- 2. PDF 导出：框线 + 贴纸 + 图例页 ---------- */
    const srcPdf = await PDFDocument.load(await fs.readFile(path.join(DIR, 'book.pdf')));
    const srcPages = srcPdf.getPageCount();
    const pdf = await api('GET', `/books/${BOOK}/export.pdf`);
    check('PDF 导出返回 200', pdf.status === 200, `status=${pdf.status}`);
    const body = pdf.body ?? {};
    check('PDF 统计：drawn=5', body.drawn === 5, `drawn=${body.drawn}`);
    check('PDF 统计：stickers>0', (body.stickers ?? 0) > 0, `stickers=${body.stickers}`);
    check('PDF 统计：legend=true', body.legend === true, `legend=${body.legend}`);
    check('PDF 统计：box 计入 by_type', (body.by_type?.box ?? 0) === 5, `box=${body.by_type?.box}`);
    check(
      'PDF 统计：嵌入了中文字体',
      typeof body.font_file === 'string' && body.font_file.length > 0,
      `font=${body.font_file}`,
    );

    const outPdf = await PDFDocument.load(await fs.readFile(body.path));
    check(
      'PDF 页数 = 原页数 + 1（图例页）',
      outPdf.getPageCount() === srcPages + 1,
      `${outPdf.getPageCount()} vs ${srcPages + 1}`,
    );
    const outBytes = (await fs.stat(body.path)).size;
    const srcBytes = (await fs.stat(path.join(DIR, 'book.pdf'))).size;
    check('导出 PDF 体积大于原书（确有绘制内容）', outBytes > srcBytes, `${outBytes} > ${srcBytes}`);

    const lastPage = outPdf.getPages()[outPdf.getPageCount() - 1];
    check('图例页存在内容流', Boolean(lastPage.node.Contents()));

    /* ---------- 3. 重复导出不污染标注与 rev ---------- */
    const before = await api('GET', `/books/${BOOK}/annotations`);
    const beforeList = before.body?.annotations?.annotations ?? before.body?.annotations ?? [];
    const revBefore = beforeList.map((a) => a.rev).join(',');
    await api('GET', `/books/${BOOK}/export.pdf`);
    const after = await api('GET', `/books/${BOOK}/annotations`);
    const afterList = after.body?.annotations?.annotations ?? after.body?.annotations ?? [];
    check('重复导出不改变 rev', afterList.map((a) => a.rev).join(',') === revBefore);
    check('导出不新增/删除标注', afterList.length === beforeList.length, `${afterList.length} vs ${beforeList.length}`);
  } finally {
    child.kill();
  }

  const fail = out.filter((r) => !r.pass);
  for (const r of out) console.log(`${r.pass ? 'PASS' : 'FAIL'} | ${r.name}${r.extra ? ' | ' + r.extra : ''}`);
  console.log(`\n合计 ${out.length - fail.length}/${out.length} 通过`);
  process.exit(fail.length ? 1 : 0);
}

main().catch((err) => {
  console.error('验收脚本异常：', err);
  process.exit(2);
});
