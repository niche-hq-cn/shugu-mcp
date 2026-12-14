/**
 * P1 教学程度标注数据层验收脚本（回归用）
 * 覆盖：annotations v1→v2 迁移懒回写、loose 自由矩形框、字符锚定框、贴纸上限、
 *      unmentioned 文案闸门、if_rev 乐观并发、rev 自增、旧数据向后兼容。
 *
 * 前置：daemon 已启动且可写；脚本会在 ROOT 下建隔离书 `books/__p1t`（复制 books/book-4）。
 * 用法（默认打 7480，会写真实 books 目录，建议用隔离 home）：
 *   P1_HOME=temp/p1home P1_BASE=http://127.0.0.1:7481 node scripts/p1-data-acceptance.mjs
 * 相关：`scripts/p1-rev-acceptance.mjs` 覆盖 restyle/review 的 rev 递增与 stats.by_teaching。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.env.P1_HOME || process.cwd();
const SRC_BOOK = path.join(process.cwd(), 'books', 'book-4');
const BOOK = '__p1t';
const DIR = path.join(ROOT, 'books', BOOK);
const BASE = process.env.P1_BASE || 'http://127.0.0.1:7480';

const out = [];
const check = (name, pass, extra = '') => out.push({ name, pass: !!pass, extra });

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

async function prepare() {
  await fs.mkdir(DIR, { recursive: true });
  for (const f of ['meta.json', 'textmap.json', 'book.pdf']) {
    const dst = path.join(DIR, f);
    try {
      await fs.access(dst);
    } catch {
      await fs.copyFile(path.join(SRC_BOOK, f), dst);
    }
  }
  // 旧书样本：取真实 v1 标注文件，只改 book_id，保持无 rev / stickers / teaching
  const legacy = JSON.parse(
    await fs.readFile(path.join(process.cwd(), 'books', 'ref-physiology-01', 'annotations.json'), 'utf8')
  );
  legacy.book_id = BOOK;
  legacy.version = 1;
  legacy.annotations = legacy.annotations.map((a) => ({ ...a, book_id: BOOK }));
  await fs.writeFile(path.join(DIR, 'annotations.json'), JSON.stringify(legacy, null, 2), 'utf8');
  return { legacyCount: legacy.annotations.length, legacyData: legacy };
}

async function readAnnFile() {
  return JSON.parse(await fs.readFile(path.join(DIR, 'annotations.json'), 'utf8'));
}

async function main() {
  const { legacyCount } = await prepare();
  const textmap = JSON.parse(await fs.readFile(path.join(DIR, 'textmap.json'), 'utf8'));
  const page1 = textmap.pages[0];
  const quoteLine = page1.lines[0].text;
  const quote = quoteLine.slice(0, 4);

  // 1. 旧书打开：v1 可读，不报错
  const list1 = await api('GET', `/books/${BOOK}/annotations`);
  const items1 = list1.body?.annotations?.annotations ?? list1.body?.annotations ?? [];
  check('旧书 v1 读取成功', list1.status === 200 && list1.body?.ok === true, `status=${list1.status}`);
  check(
    '旧书标注条数不丢',
    Array.isArray(items1) && items1.length === legacyCount,
    `got=${Array.isArray(items1) ? items1.length : 'n/a'} expect=${legacyCount}`
  );

  // 2. 懒回写：读取不应改写磁盘版本
  const fileBefore = await readAnnFile();
  check('读取后磁盘仍为 v1（懒回写）', fileBefore.version === 1, `version=${fileBefore.version}`);

  // 3. loose 自由矩形框
  const looseRes = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'box',
    loose: true,
    rect: [80, 100, 400, 300],
    teaching: 'core',
    note: '本章重点',
    box_style: { color: '#B4232A', dash: 'solid', width: 2 },
    stickers: [{ text: '必考：光合作用两步反应' }],
  });
  const looseAnn = looseRes.body?.annotation ?? looseRes.body?.result?.annotation;
  check('loose 框创建成功', looseRes.status === 200, `status=${looseRes.status} msg=${looseRes.body?.error?.message ?? ''}`);
  check('loose 框带 rect 与 loose=true', looseAnn?.loose === true && Array.isArray(looseAnn?.rect), JSON.stringify(looseAnn?.rect));
  check('loose 框 rev=1', Number(looseAnn?.rev) === 1, `rev=${looseAnn?.rev}`);
  check('loose 框 teaching 落库', looseAnn?.teaching === 'core', `teaching=${looseAnn?.teaching}`);
  check('loose 框贴纸 1 张', Array.isArray(looseAnn?.stickers) && looseAnn.stickers.length === 1, `n=${looseAnn?.stickers?.length}`);

  // 4. 字符锚定框（非 loose）无 quote 应报错
  const boxNoQuote = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'box',
    note: '缺 quote',
  });
  check('非 loose 框缺 quote 被拒', boxNoQuote.status >= 400, `status=${boxNoQuote.status} code=${boxNoQuote.body?.error?.code}`);

  // 5. 字符锚定框带 quote 应成功
  const boxQuote = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'box',
    quote,
    teaching: 'familiar',
    note: '熟悉即可',
  });
  const boxQuoteAnn = boxQuote.body?.annotation ?? boxQuote.body?.result?.annotation;
  check('字符锚定框创建成功', boxQuote.status === 200, `status=${boxQuote.status} msg=${boxQuote.body?.error?.message ?? ''}`);
  check('字符锚定框未标记 loose', boxQuoteAnn?.loose !== true, `loose=${boxQuoteAnn?.loose}`);

  // 6. loose 必须是 box 类型
  const looseWrongType = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'dot',
    loose: true,
    rect: [10, 10, 50, 50],
  });
  check('非 box 传 loose 被拒', looseWrongType.status >= 400, `status=${looseWrongType.status} code=${looseWrongType.body?.error?.code}`);

  // 7. rect 越界应报 INVALID_RECT
  const badRect = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'box',
    loose: true,
    rect: [10, 10, 99999, 99999],
  });
  check(
    'rect 越界被拒（INVALID_RECT）',
    badRect.status >= 400 && badRect.body?.error?.code === 'INVALID_RECT',
    `status=${badRect.status} code=${badRect.body?.error?.code}`
  );

  // 8. unmentioned 禁用词闸门
  const banned = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'box',
    loose: true,
    rect: [60, 60, 300, 200],
    teaching: 'unmentioned',
    note: '本节不考，直接跳过',
  });
  check(
    'unmentioned 禁用词被拒（UNMENTIONED_WORDING）',
    banned.status >= 400 && banned.body?.error?.code === 'UNMENTIONED_WORDING',
    `status=${banned.status} code=${banned.body?.error?.code}`
  );

  // 9. unmentioned 合规文案放行
  const okWord = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'box',
    loose: true,
    rect: [60, 400, 300, 500],
    teaching: 'unmentioned',
    note: '材料中未涉及，未获课堂说明，需自行判断',
  });
  check('unmentioned 合规文案放行', okWord.status === 200, `status=${okWord.status} msg=${okWord.body?.error?.message ?? ''}`);

  // 10. 贴纸上限 8
  const tooMany = await api('POST', `/books/${BOOK}/annotations`, {
    page: 1,
    type: 'box',
    loose: true,
    rect: [60, 600, 300, 700],
    teaching: 'core',
    stickers: Array.from({ length: 9 }, (_, i) => ({ text: `贴纸${i + 1}` })),
  });
  check(
    '贴纸超 8 张被拒（STICKER_TOO_MANY）',
    tooMany.status >= 400 && tooMany.body?.error?.code === 'STICKER_TOO_MANY',
    `status=${tooMany.status} code=${tooMany.body?.error?.code}`
  );

  // 11. if_rev 冲突 → STALE_WRITE 409
  const targetId = looseAnn?.id;
  const stale = await api('PATCH', `/annotations/${targetId}`, { note: '并发覆盖', if_rev: 99 });
  check(
    'if_rev 不匹配返回 STALE_WRITE/409',
    stale.status === 409 && stale.body?.error?.code === 'STALE_WRITE',
    `status=${stale.status} code=${stale.body?.error?.code}`
  );

  // 12. if_rev 匹配 → 更新成功且 rev+1
  const upd = await api('PATCH', `/annotations/${targetId}`, {
    teaching: 'skip',
    stickers: [{ text: '了解即可，不深入' }],
    if_rev: 1,
  });
  const updAnn = upd.body?.annotation ?? upd.body;
  check('if_rev 匹配更新成功', upd.status === 200, `status=${upd.status} msg=${upd.body?.error?.message ?? ''}`);
  check('更新后 rev=2', Number(updAnn?.rev) === 2, `rev=${updAnn?.rev}`);
  check('更新后 teaching=skip', updAnn?.teaching === 'skip', `teaching=${updAnn?.teaching}`);
  check(
    '贴纸全量替换为 1 张',
    Array.isArray(updAnn?.stickers) && updAnn.stickers.length === 1,
    `n=${updAnn?.stickers?.length}`
  );

  // 13. 更新期 unmentioned 闸门
  const updBanned = await api('PATCH', `/annotations/${targetId}`, { teaching: 'unmentioned', note: '不用掌握' });
  check(
    '更新为 unmentioned 时禁用词被拒',
    updBanned.status >= 400 && updBanned.body?.error?.code === 'UNMENTIONED_WORDING',
    `status=${updBanned.status} code=${updBanned.body?.error?.code}`
  );

  // 14. 落盘检查：v2 + 教学字段 + 旧标注补默认值
  const fileAfter = await readAnnFile();
  check('首次写入后磁盘升为 v2', fileAfter.version === 2, `version=${fileAfter.version}`);
  const legacyAfter = fileAfter.annotations.filter((a) => a.type === 'supplement' && a.rev === 0);
  check(
    '旧标注保留且补 rev=0',
    legacyAfter.length === legacyCount,
    `matched=${legacyAfter.length} expect=${legacyCount}`
  );
  const boxSaved = fileAfter.annotations.find((a) => a.id === targetId);
  check('教学字段已落盘', boxSaved?.teaching === 'skip' && Array.isArray(boxSaved?.stickers), JSON.stringify({ teaching: boxSaved?.teaching, stickers: boxSaved?.stickers?.length }));
  check('loose 矩形已落盘', boxSaved?.loose === true && Array.isArray(boxSaved?.rect), JSON.stringify(boxSaved?.rect));

  // 15. stats / density 不因 box 崩
  const stats = await api('GET', `/books/${BOOK}/annotations/stats`);
  const density = await api('GET', `/books/${BOOK}/annotations/density`);
  check('stats 正常', stats.status === 200, `status=${stats.status}`);
  check('density 正常', density.status === 200, `status=${density.status}`);

  // 输出
  const pass = out.filter((r) => r.pass).length;
  for (const r of out) console.log(`${r.pass ? 'PASS' : 'FAIL'} | ${r.name}${r.extra ? ' | ' + r.extra : ''}`);
  console.log(`\n合计 ${pass}/${out.length} 通过`);
  if (pass !== out.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error('脚本异常：', e);
  process.exitCode = 2;
});
