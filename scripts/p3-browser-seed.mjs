/**
 * P3 浏览器实测种子：为隔离书建好四态 box + 贴纸，供浏览器打开验证渲染。
 *
 * 前置：daemon 已用同一 SHUGU_HOME 启动（默认 temp/p3home，端口 7483）。
 * 用法：
 *   $env:P3_HOME='<abs>/temp/p3home'; $env:P3_BASE='http://127.0.0.1:7483'; node scripts/p3-browser-seed.mjs
 *
 * 说明：样例书 book-4 每页行数不多（首页 4 行），因此四态分布在首页 4 行，
 *      另在次页补 2 条带贴纸条目，保证「首屏即可见四态 + 贴纸」。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.env.P3_HOME || path.join(process.cwd(), 'temp', 'p3home');
const SRC_BOOK = path.join(process.cwd(), 'books', 'book-4');
const BOOK = '__p3v';
const DIR = path.join(ROOT, 'books', BOOK);
const BASE = process.env.P3_BASE || 'http://127.0.0.1:7483';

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

const listAll = async () => {
  const r = await api('GET', `/books/${BOOK}/annotations`);
  return r.body?.annotations?.annotations ?? r.body?.annotations ?? [];
};

// 1) 复制书文件
await fs.mkdir(DIR, { recursive: true });
for (const f of ['meta.json', 'textmap.json', 'book.pdf']) {
  const dst = path.join(DIR, f);
  try {
    await fs.access(dst);
  } catch {
    await fs.copyFile(path.join(SRC_BOOK, f), dst);
  }
}

// 2) 清空既有标注（走 HTTP，保证 daemon 缓存与磁盘同时失效）
for (const a of await listAll()) await api('DELETE', `/annotations/${a.id}`);
await fs.writeFile(
  path.join(DIR, 'annotations.json'),
  JSON.stringify({ book_id: BOOK, version: 2, annotations: [] }, null, 2),
  'utf8',
);

// 3) 组装待建条目：首页放满四态，次页补两条带贴纸
const textmap = JSON.parse(await fs.readFile(path.join(DIR, 'textmap.json'), 'utf8'));
const usable = (pg) => (pg.lines ?? []).filter((l) => (l.text ?? '').trim().length >= 4);
const p1 = textmap.pages[0];
const p2 = textmap.pages[1] ?? textmap.pages[0];
const l1 = usable(p1);
const l2 = usable(p2);
if (l1.length < 4) throw new Error(`首页可用行不足：${l1.length}`);

const jobs = [
  { page: 1, text: l1[0].text, level: 'core', stickers: ['核心考点：定义与三条判断标准都要能默写', '近 3 年考过 2 次'] },
  { page: 1, text: l1[1].text, level: 'familiar', stickers: ['熟悉即可，知道结论即可'] },
  { page: 1, text: l1[2].text, level: 'skip', stickers: [] },
  { page: 1, text: l1[3].text, level: 'unmentioned', stickers: ['课件未提及，可自行延伸'] },
];
if (l2.length >= 2) {
  jobs.push({ page: 2, text: l2[0].text, level: 'core', stickers: [] });
  jobs.push({ page: 2, text: l2[1].text, level: 'familiar', stickers: [] });
}

const created = [];
for (const job of jobs) {
  const quote = job.text.trim().slice(0, 8);
  const r = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'box',
    quote,
    page: job.page,
    teaching: job.level,
    note: `P3 渲染验收 · ${job.level}`,
    stickers: job.stickers.map((text) => ({ text })),
  });
  created.push({
    page: job.page,
    level: job.level,
    quote,
    id: r.body?.annotation?.id ?? r.body?.id,
    status: r.status,
    code: r.body?.error?.code,
  });
}

// 4) 首页再建一个 loose 自由矩形（无文字锚，验证 rect 直出）
const loose = await api('POST', `/books/${BOOK}/annotations`, {
  type: 'box',
  loose: true,
  rect: [60, p1.height - 200, 300, p1.height - 140],
  page: 1,
  teaching: 'unmentioned',
  note: 'P3 渲染验收 · loose 自由矩形',
});

const all = await listAll();
const stickers = all.reduce((n, a) => n + (a.stickers?.length ?? 0), 0);
console.log(
  JSON.stringify(
    {
      book: BOOK,
      home: DIR,
      annotations: all.length,
      stickers,
      onPage1: all.filter((a) => (a.anchor?.spans?.[0]?.page ?? a.anchor?.page ?? a.page) === 1).length,
      levels: all.map((a) => `${a.teaching ?? '-'}@${a.page ?? '?'}`),
      loose: { status: loose.status, code: loose.body?.error?.code },
      created: created.map((c) => `${c.level}p${c.page}:${c.status}${c.code ? '/' + c.code : ''}`),
      url: `${BASE}/web/index.html?book=${BOOK}&page=1`,
    },
    null,
    2,
  ),
);
