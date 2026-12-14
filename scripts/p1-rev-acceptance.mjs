/**
 * P1 补充验收：rev 递增覆盖面（restyle / review 幂等）与 stats.by_teaching
 *
 * 前置：先跑过 `scripts/p1-data-acceptance.mjs`（会建好 books/__p1t），同一 daemon 上执行。
 * 用法：P1_BASE=http://127.0.0.1:7481 P1_QUOTE=<textmap 第 1 页存在的短语> node scripts/p1-rev-acceptance.mjs
 * 说明：P1_QUOTE 必须能在该书 textmap 里匹配到，否则创建阶段即 422 quote 匹配失败。
 */
const BASE = process.env.P1_BASE || 'http://127.0.0.1:7481';
const BOOK = '__p1t';
const QUOTE = process.env.P1_QUOTE || '静息电位';
const NOTE_TAG = 'rev 递增测试';
const out = [];
const check = (name, pass, extra = '') => out.push({ name, pass: !!pass, extra });

async function api(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const LIST = async () => ((await api('GET', `/books/${BOOK}/annotations`)).json.annotations || {}).annotations || [];
const findMine = async (id) => (await LIST()).find((a) => a.id === id);

function finish() {
  const fail = out.filter((r) => !r.pass);
  for (const r of out) console.log(`${r.pass ? 'PASS' : 'FAIL'} | ${r.name}${r.extra ? ' | ' + r.extra : ''}`);
  console.log(`\n合计 ${out.length - fail.length}/${out.length} 通过`);
  process.exit(fail.length ? 1 : 0);
}

async function main() {
  const add = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'dot',
    quote: QUOTE,
    page: 1,
    level: 2,
    note: NOTE_TAG,
    author: { kind: 'agent', name: 'p1-test2' },
  });
  check('dot 创建成功', add.status === 200, `status=${add.status} msg=${add.json.error?.message ?? ''}`);
  const created = (await LIST()).find((a) => a.note === NOTE_TAG);
  check('dot rev=1', created && created.rev === 1, `rev=${created && created.rev}`);
  if (!created) return finish();

  // restyle 只改样式，也应递增 rev
  const rs = await api('POST', `/annotations/restyle`, {
    book_id: BOOK,
    filter: { ids: [created.id] },
    set: { color: 'red' },
  });
  check('restyle 成功', rs.status === 200 && rs.json.changed === 1, `status=${rs.status} changed=${rs.json.changed}`);
  const afterRs = await findMine(created.id);
  check('restyle 后 rev=2', afterRs && afterRs.rev === 2, `rev=${afterRs && afterRs.rev}`);
  check('restyle 后样式生效', afterRs && afterRs.style && afterRs.style.color === 'red', JSON.stringify(afterRs && afterRs.style));

  // review 改状态也应递增 rev
  const rv = await api('POST', `/books/${BOOK}/annotations/review`, { status: 'accepted', ids: [created.id] });
  check('review 成功', rv.status === 200 && rv.json.updated === 1, `status=${rv.status} updated=${rv.json.updated}`);
  const afterRv = await findMine(created.id);
  check('review 后 rev=3', afterRv && afterRv.rev === 3, `rev=${afterRv && afterRv.rev}`);

  // review 幂等：状态不变时不应再递增
  const rv2 = await api('POST', `/books/${BOOK}/annotations/review`, { status: 'accepted', ids: [created.id] });
  const afterIdem = await findMine(created.id);
  check(
    'review 幂等不涨 rev',
    rv2.json.updated === 0 && afterIdem.rev === 3,
    `updated=${rv2.json.updated} rev=${afterIdem && afterIdem.rev}`,
  );

  // stats.by_teaching：四态 + unlabeled 都要有，且合计等于 total
  const st = await api('GET', `/books/${BOOK}/annotations/stats`);
  const statData = st.json.stats || {};
  const bt = statData.by_teaching || {};
  const keys = ['core', 'familiar', 'skip', 'unmentioned', 'unlabeled'];
  check('stats 返回 by_teaching', st.status === 200 && typeof bt === 'object', JSON.stringify(bt));
  check('by_teaching 含 5 个键', keys.every((k) => typeof bt[k] === 'number'), JSON.stringify(bt));
  const sum = keys.reduce((s, k) => s + (bt[k] || 0), 0);
  check('by_teaching 合计等于 total', sum === statData.total, `sum=${sum} total=${statData.total}`);

  // 清理：删掉本轮新建标注，保持隔离书干净
  const del = await api('DELETE', `/annotations/${created.id}`);
  check('删除测试标注', del.status === 200, `status=${del.status}`);

  finish();
}

main().catch((e) => {
  console.log('验收脚本异常：', e.message);
  process.exit(2);
});
