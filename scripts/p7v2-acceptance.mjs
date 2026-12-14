#!/usr/bin/env node
/**
 * P7 补丁 / P6 遗留：分组增删改 + 块 id 稳定 + 空段落保留 验收脚本
 *
 * 覆盖两批改动：
 *   A. P7 分组 group_* 三件套（create / rename / delete）
 *      A1 新建成功 A2 同名幂等（existed=true，不重复建组） A3 空名 400
 *      A4 列表回读含新组 A5 重命名成功后 id 不变、条目跟随
 *      A6 重命名撞名 409（拒绝隐式合并） A7 删除空组
 *      A8 删除非空组 mode=unassign（条目退回未分组、条目本体不丢）
 *   B. P6 遗留①：块 id 不再每次保存重生成
 *      B1 原样回传 id → 全部沿用
 *      B2 name 不传 id（模拟纯新块）→ 同位置旧 id 被复用
 *      B3 新增块拿到新 id、旧块 id 不变（增删不影响邻块）
 *   C. P6 遗留③：末尾空段落不再被丢弃
 *   D. P6 遗留②：toast 语义/样式类（源码静态断言，无浏览器依赖）
 *
 * 用法：node scripts/p7v2-acceptance.mjs   （需先以 SHUGU_HOME 指向沙箱目录启动 daemon）
 */

const BASE = process.env.SHUGU_BASE ?? 'http://127.0.0.1:7482';

let pass = 0;
let fail = 0;
const results = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    results.push(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail += 1;
    results.push(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, json, data: json?.data ?? json };
}

/* ---------------- A. 分组 CRUD ---------------- */

async function groupSuite() {
  const A = 'A 分组增删改';
  results.push(`\n[${A}]`);

  // A1 新建
  const c1 = await call('POST', '/library/groups', { name: '验收组A' });
  check('A1 新建分组成功', c1.status === 200 && c1.data?.group?.name === '验收组A', `status=${c1.status}`);
  check('A1b 首次创建 existed=false', c1.data?.existed === false, `existed=${c1.data?.existed}`);
  const gidA = c1.data?.group?.id;

  // A2 同名幂等
  const c2 = await call('POST', '/library/groups', { name: '  验收组A  ' });
  check(
    'A2 同名幂等（trim 后视作同组，existed=true、id 不变）',
    c2.status === 200 && c2.data?.existed === true && c2.data?.group?.id === gidA,
    `existed=${c2.data?.existed}`,
  );

  // A3 空名 400
  const c3 = await call('POST', '/library/groups', { name: '   ' });
  check('A3 空名被拒（4xx）', c3.status >= 400 && c3.status < 500, `status=${c3.status}`);

  // A4 列表回读
  const l1 = await call('GET', '/library/groups');
  const names = (l1.data?.groups ?? []).map((g) => g.name);
  check('A4 分组列表可回读且无重复', names.filter((n) => n === '验收组A').length === 1, `groups=${names.join('/')}`);
  check('A4b 列表带 item_count 字段', typeof (l1.data?.groups ?? []).find((g) => g.id === gidA)?.item_count === 'number');

  // A5 重命名
  const r1 = await call('PATCH', `/library/groups/${encodeURIComponent(gidA)}`, { name: '验收组A-改名' });
  check(
    'A5 重命名成功（组 id 不变、带回 previous_name）',
    r1.status === 200 && r1.data?.group?.id === gidA && r1.data?.previous_name === '验收组A',
    `previous=${r1.data?.previous_name}`,
  );

  // A6 撞名 409
  const gB = (await call('POST', '/library/groups', { name: '验收组B' })).data?.group?.id;
  const r2 = await call('PATCH', `/library/groups/${encodeURIComponent(gidA)}`, { name: '验收组B' });
  check('A6 重命名撞名被拒（409，不做隐式合并）', r2.status === 409, `status=${r2.status}`);

  // A7 删除空组（用组名当 ref，验证 ref 双口径）
  const dB = await call('DELETE', `/library/groups/${encodeURIComponent('验收组B')}?mode=unassign`);
  check(
    'A7 删除空组成功（ref 支持组名）',
    dB.status === 200 && dB.data?.moved === 0,
    `moved=${dB.data?.moved}`,
  );
  const l2 = await call('GET', '/library/groups');
  check('A7b 删除后列表不再含该组', !(l2.data?.groups ?? []).some((g) => g.name === '验收组B'));

  // A8 非空组删除 → 条目退回未分组
  const nb = await call('POST', '/notebooks', { title: 'P7v2 分组验收笔记' });
  const nbId = nb.data?.notebook?.id;
  const nbItemKey = nbId ? `notebook:${nbId}` : null;
  check('A8a 造一条可归属条目（笔记本）', Boolean(nbId), `notebook=${nbId}`);

  if (nbId) {
    // 空笔记本不会出现在书架首屏（sources 只收有正文的笔记本），先写一段再验证
    const seeded = await call('PATCH', `/notebooks/${encodeURIComponent(nbId)}`, {
      blocks: [H('分组验收'), P('占位正文')],
    });
    check('A8a2 笔记本已写入正文（进入书架首屏）', seeded.status === 200, `status=${seeded.status}`);
  }

  if (nbItemKey) {
    const moved = await call('PATCH', `/library/items/${encodeURIComponent(nbItemKey)}`, { group: '验收组A-改名' });
    check('A8b 条目可划入该组（按组名绑定）', moved.status === 200, `status=${moved.status}`);

    const dA = await call('DELETE', `/library/groups/${encodeURIComponent(gidA)}?mode=unassign`);
    check(
      'A8c 删除非空组返回 moved 计数',
      dA.status === 200 && dA.data?.moved === 1,
      `moved=${dA.data?.moved}`,
    );

    // 书架列表路由是 GET /library（无 /library/items 列表接口），与前端渲染同源
    const list = await call('GET', '/library?limit=100');
    const target = (list.data?.items ?? []).find((i) => i.item_id === nbItemKey);
    const g = target?.group;
    check(
      'A8d 条目本体未删且已退回未分组',
      Boolean(target) && (g === null || g === undefined),
      `group=${g}`,
    );
  }

  return nbId;
}

/* ---------------- B/C. 块 id 稳定 + 空段落 ---------------- */

const H = (text, id) => ({ type: 'heading', level: 2, content: text, ...(id ? { id } : {}) });
const P = (text, id) => ({ type: 'p', content: text, ...(id ? { id } : {}) });

async function blockIdSuite(nbId) {
  results.push('\n[B 块 id 稳定 / C 空段落保留]');
  if (!nbId) {
    check('B 前置：笔记本创建成功', false, 'notebook 未创建，跳过');
    return;
  }
  const base = `/notebooks/${encodeURIComponent(nbId)}`;

  // 首次写入
  const v1 = await call('PATCH', base, {
    blocks: [H('第一章 药理学'), P('首过效应指…'), P('半衰期 t1/2 指…'), { type: 'p', content: '' }],
  });
  check('B0 首次保存成功', v1.status === 200, `status=${v1.status}`);
  const ids1 = (v1.data?.notebook?.blocks ?? []).map((b) => b.id);
  check('B0b 所有块都带 id', ids1.every(Boolean), `ids=${ids1.join(',')}`);

  // B1 原样回传 id（模拟前端 attrs.blockId → blocks 往返）
  const v2 = await call('PATCH', base, {
    blocks: [H('第一章 药理学', ids1[0]), P('首过效应指…（改）', ids1[1]), P('半衰期 t1/2 指…', ids1[2]), P('', ids1[3])],
  });
  const ids2 = (v2.data?.notebook?.blocks ?? []).map((b) => b.id);
  check('B1 回传 id 后全部沿用（外部书签不失联）', JSON.stringify(ids1) === JSON.stringify(ids2), `ids=${ids2.join(',')}`);

  // B2 不带 id 保存：同位置应复用旧 id（邻域对齐）
  const v3 = await call('PATCH', base, {
    blocks: [H('第一章 药理学'), P('首过效应指…（再改）'), P('半衰期 t1/2 指…'), P('')],
  });
  const ids3 = (v3.data?.notebook?.blocks ?? []).map((b) => b.id);
  check('B2 不带 id 保存时同位置复用旧 id', JSON.stringify(ids1) === JSON.stringify(ids3), `ids=${ids3.join(',')}`);

  // B3 插入新块：旧块 id 不变、新块拿到新 id
  const v4 = await call('PATCH', base, {
    blocks: [H('第一章 药理学'), P('首过效应指…（再改）'), P('【新增】生物利用度'), P('半衰期 t1/2 指…'), P('')],
  });
  const b4 = v4.data?.notebook?.blocks ?? [];
  const ids4 = b4.map((b) => b.id);
  check(
    'B3 插入新块后，原 heading / p 的 id 保持不变',
    ids4[0] === ids1[0] && ids4[1] === ids1[1] && ids4[3] === ids1[2],
    `ids=${ids4.join(',')}`,
  );
  check('B3b 新块拿到独立新 id（不与既有冲突）', new Set(ids4).size === ids4.length, `unique=${new Set(ids4).size}/${ids4.length}`);

  // C 空段落保留
  const emptyP = b4.filter((b) => b.type === 'p' && String(b.content ?? '') === '');
  check('C1 末尾空段落保存后仍在（不再被丢弃）', emptyP.length === 1, `empty=${emptyP.length}`);
  check('C2 空段落内容为空串而非 undefined', emptyP[0] && emptyP[0].content === '');

  // C3 导出 md 不应出现断裂空块（空段落被 md 层过滤，属预期）
  const ex = await call('GET', `${base}/export`);
  const md = ex.data?.markdown ?? '';
  check('C3 导出 md 成功且不含连续空行堆叠', ex.status === 200 && !/\n{3,}/.test(md), `len=${md.length}`);

  // 清场：删掉验收笔记本（进回收站，不动用户其它数据）
  const del = await call('DELETE', `/library/items/${encodeURIComponent(`notebook:${nbId}`)}`);
  check('C4 验收笔记本已清理（进回收站）', del.status === 200, `status=${del.status}`);
}

/* ---------------- D. toast 静态断言 ---------------- */

async function toastSuite() {
  results.push('\n[D 失效 toast 样式类语义（静态断言）]');
  const fs = await import('node:fs/promises');
  const js = await fs.readFile(new URL('../web/notebooks.js', import.meta.url), 'utf8');
  const css = await fs.readFile(new URL('../web/notebooks.css', import.meta.url), 'utf8');

  check('D1 toast 支持三档 kind（info/warn/error）', /kind = 'info'/.test(js) && /level === 'warn'/.test(js) && /level === 'error'/.test(js));
  check('D2 warn 走 is-warn 类，error 才走 is-error', /classList\.toggle\('is-warn'/.test(js) && /classList\.toggle\('is-error'/.test(js));
  check('D3 样式表定义 .nb-toast.is-warn', /\.nb-toast\.is-warn/.test(css));
  check('D4 保存后的 warnings 降级为 warn（不再涂红）', /toast\(`\$\{silent \? '保存提示' : '已保存'\}/.test(js));
  check('D5 打开含失效引用的笔记提示降级为 warn', /引用已失效（源已删除），导出时会保留占位`, 'warn'\)/.test(js));
  check('D6 保存成功与告警合并为单条（不再互相覆盖）', !/if \(!silent\) toast\('已保存到本地'\);\s*\n\s*const warn/.test(js));
}

/* ---------------- main ---------------- */

const nbId = await groupSuite();
await blockIdSuite(nbId);
await toastSuite();

console.log(results.join('\n'));
console.log(`\n=== P7v2 验收：PASS ${pass} / FAIL ${fail} ===`);
// 同时落一份 UTF-8 报告（cmd 重定向默认 GBK，中文会乱码，验收留档以本文件为准）
const fs2 = await import('node:fs');
fs2.writeFileSync(
  new URL('../temp/p7v2-acceptance-report.txt', import.meta.url),
  `${results.join('\n')}\n\n=== PASS ${pass} / FAIL ${fail} ===\n`,
  'utf8',
);
process.exit(fail === 0 ? 0 : 1);
