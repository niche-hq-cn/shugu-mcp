/**
 * P2 写入链路验收脚本（回归用）
 * 覆盖：贴纸 1:N 增删改查、拖动定稿与恢复自动布局、贴纸上限、unmentioned 文案闸门、
 *      if_rev 冲突返回 409 STALE_WRITE（含 details 供 Agent 重试）、密度闸门设置读写、
 *      teaching 过滤（列表与批量审阅）、loose 自由矩形框、MCP adapter 工具清单。
 *
 * 前置：
 *   1) 已 npm run build；
 *   2) 起一个隔离 home 的 daemon：
 *      $env:SHUGU_HOME='temp/p2home'; $env:SHUGU_PORT='7482'; node daemon/dist/index.js
 *   3) 脚本会复制 books/book-4 建隔离书 books/__p2t。
 *
 * 用法：
 *   $env:P2_HOME='temp/p2home'; $env:P2_BASE='http://127.0.0.1:7482'; node scripts/p2-write-acceptance.mjs
 *   （加 --with-mcp 时额外拉起 adapter/dist/index.js 校验新工具是否注册成功）
 * 注意：P2_HOME 必须与 daemon 的 SHUGU_HOME 指向同一目录，否则脚本写入的书 daemon 看不到。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.env.P2_HOME || process.cwd();
const SRC_BOOK = path.join(process.cwd(), 'books', 'book-4');
const BOOK = '__p2t';
const DIR = path.join(ROOT, 'books', BOOK);
const BASE = process.env.P2_BASE || 'http://127.0.0.1:7482';
const WITH_MCP = process.argv.includes('--with-mcp');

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
  // ok(c, data) 会把 data 平铺到顶层
  return { status: res.status, body: json };
}

/** 取错误码：单条创建经 index.ts 包成 422/400，一律按 error.code 判断 */
const codeOf = (r) => r.body?.error?.code ?? r.body?.error?.error?.code ?? null;

const LIST = async (query = '') => {
  const r = await api('GET', `/books/${BOOK}/annotations${query}`);
  return r.body?.annotations?.annotations ?? r.body?.annotations ?? [];
};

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
  // 每轮从空标注开始：先经 HTTP 删掉现存标注（走 daemon 写链路，
  // 保证内存缓存与磁盘同时清空——直接改磁盘文件无法失效 daemon 缓存）
  const existing = await LIST();
  for (const a of existing) {
    await api('DELETE', `/annotations/${a.id}`);
  }
  const afterPurge = await LIST();
  if (afterPurge.length !== 0) {
    throw new Error(`环境清理失败：仍有 ${afterPurge.length} 条标注，请重启隔离 daemon 后重试`);
  }
  const empty = { book_id: BOOK, version: 2, annotations: [] };
  await fs.writeFile(path.join(DIR, 'annotations.json'), JSON.stringify(empty, null, 2), 'utf8');
  const textmap = JSON.parse(await fs.readFile(path.join(DIR, 'textmap.json'), 'utf8'));
  const page1 = textmap.pages[0];
  return {
    quote: page1.lines[0].text.slice(0, 4),
    quote2: page1.lines[1].text.slice(0, 4),
    rect: [40, 40, 240, 120],
    pageSize: { w: page1.width, h: page1.height },
  };
}

function finish() {
  const fail = out.filter((r) => !r.pass);
  for (const r of out) console.log(`${r.pass ? 'PASS' : 'FAIL'} | ${r.name}${r.extra ? ' | ' + r.extra : ''}`);
  console.log(`\n合计 ${out.length - fail.length}/${out.length} 通过`);
  process.exit(fail.length ? 1 : 0);
}

async function main() {
  const fx = await prepare();

  /* ---------- 1. box + teaching + 随标注建贴纸 ---------- */
  const addBox = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'box',
    quote: fx.quote,
    page: 1,
    teaching: 'core',
    stickers: [
      { text: '必背：定义与判断标准' },
      { text: '考过 3 次', tone: 'core' },
    ],
  });
  check('box+teaching+贴纸 创建成功', addBox.status === 200, `status=${addBox.status} code=${codeOf(addBox)}`);
  const boxId = addBox.body?.annotation?.id ?? addBox.body?.id;
  let box = (await LIST()).find((a) => a.id === boxId);
  check('创建后 rev=1', box?.rev === 1, `rev=${box?.rev}`);
  check('teaching 落库为 core', box?.teaching === 'core', `teaching=${box?.teaching}`);
  check('随建贴纸 2 张', (box?.stickers ?? []).length === 2, `n=${(box?.stickers ?? []).length}`);
  check(
    '贴纸 tone 按 teaching 派生',
    (box?.stickers ?? [])[0]?.tone === 'core',
    `tone=${(box?.stickers ?? [])[0]?.tone}`,
  );
  check('box_style 由 teaching 派生', box?.box_style?.stroke_color === '#B4232A' && box?.box_style?.stroke_width === 2, JSON.stringify(box?.box_style ?? {}));
  check('派生场景 box_style_derived=true', box?.box_style_derived === true, `derived=${box?.box_style_derived}`);

  /* ---------- 1b. 显式 box_style 覆盖派生 ---------- */
  const styled = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'box',
    quote: fx.quote2,
    page: 1,
    teaching: 'skip',
    box_style: { stroke_color: '#123456', dash: 'dashed' },
  });
  const styledId = styled.body?.annotation?.id ?? styled.body?.id;
  check('显式 box_style 创建成功', styled.status === 200 && styledId, `status=${styled.status} code=${codeOf(styled)}`);
  const styledAnn = (await LIST()).find((a) => a.id === styledId);
  check('显式描边色优先于 teaching', styledAnn?.box_style?.stroke_color === '#123456', JSON.stringify(styledAnn?.box_style ?? {}));
  check('显式 dash 生效', styledAnn?.box_style?.dash === 'dashed', `dash=${styledAnn?.box_style?.dash}`);
  check('显式场景 box_style_derived=false', styledAnn?.box_style_derived === false, `derived=${styledAnn?.box_style_derived}`);
  check(
    '显式未给的字段仍按 teaching 补齐',
    styledAnn?.box_style?.stroke_width === 1,
    `width=${styledAnn?.box_style?.stroke_width}`,
  );

  /* ---------- 2. teaching 过滤 ---------- */
  const coreList = await LIST('?teaching=core');
  check('teaching=core 过滤命中', coreList.length === 1 && coreList[0].id === boxId, `n=${coreList.length}`);
  const unlabeledList = await LIST('?teaching=unlabeled');
  check('teaching=unlabeled 不含已标条目', !unlabeledList.some((a) => a.id === boxId), `n=${unlabeledList.length}`);

  /* ---------- 3. 贴纸列表 ---------- */
  const ls = await api('GET', `/books/${BOOK}/stickers?annotation_id=${boxId}`);
  check('list_stickers 按标注过滤', ls.status === 200 && ls.body?.total === 2, `total=${ls.body?.total}`);
  const lsPage = await api('GET', `/books/${BOOK}/stickers?page=1`);
  check('list_stickers 按页过滤', lsPage.status === 200 && lsPage.body?.total === 2, `total=${lsPage.body?.total}`);
  const lsLayout = await api('GET', `/books/${BOOK}/stickers?page=1&layout=1`);
  check('list_stickers 附布局预排', lsLayout.status === 200 && Array.isArray(lsLayout.body?.layout?.items), 'layout.items');

  /* ---------- 4. add_sticker / 上限 ---------- */
  const before = box.rev;
  const st3 = await api('POST', `/annotations/${boxId}/stickers`, { text: '第三张' });
  check('add_sticker 成功', st3.status === 200 && st3.body?.sticker?.id, `status=${st3.status} code=${codeOf(st3)}`);
  box = (await LIST()).find((a) => a.id === boxId);
  check('add_sticker 递增 rev', box.rev === before + 1, `rev=${box.rev}`);

  // 补到 9 张触发上限
  for (let i = 4; i <= 9; i++) {
    await api('POST', `/annotations/${boxId}/stickers`, { text: `第${i}张` });
  }
  const overflow = await api('POST', `/annotations/${boxId}/stickers`, { text: '第九张' });
  check('贴纸超 8 张被拒', codeOf(overflow) === 'STICKER_TOO_MANY', `code=${codeOf(overflow)} status=${overflow.status}`);
  box = (await LIST()).find((a) => a.id === boxId);
  check('超限后仍为 8 张', (box.stickers ?? []).length === 8, `n=${(box.stickers ?? []).length}`);

  /* ---------- 5. update_sticker / move / reset ---------- */
  const sid = box.stickers[0].id;
  const longText = '很长'.repeat(40); // 80 字，超建议值 60
  const upd = await api('PATCH', `/stickers/${sid}`, { text: longText });
  check('update_sticker 成功', upd.status === 200, `status=${upd.status} code=${codeOf(upd)}`);
  check('超建议字数返回 warning', typeof upd.body?.warning === 'string', `warning=${upd.body?.warning ?? '无'}`);

  const mv = await api('PATCH', `/stickers/${sid}/pos`, { x: 120, y: 200 });
  check('move_sticker 成功', mv.status === 200, `status=${mv.status}`);
  box = (await LIST()).find((a) => a.id === boxId);
  const moved = box.stickers.find((s) => s.id === sid);
  check('拖动后 layout=pinned 且写 pos', moved?.layout === 'pinned' && moved?.pos?.x === 120, JSON.stringify(moved?.pos));

  const badPos = await api('PATCH', `/stickers/${sid}/pos`, { x: -5, y: 10 });
  check('非法坐标被拒', badPos.status >= 400, `status=${badPos.status} code=${codeOf(badPos)}`);

  const reset1 = await api('PATCH', `/stickers/${sid}/layout`, {});
  check('单张恢复 auto', reset1.status === 200, `status=${reset1.status}`);
  box = (await LIST()).find((a) => a.id === boxId);
  check('单张恢复后 pos 清空', !box.stickers.find((s) => s.id === sid)?.pos, 'pos 应为空');

  const resetAll = await api('PATCH', `/annotations/${boxId}/stickers/layout`, {});
  check(
    '整条标注重排成功',
    resetAll.status === 200 && Array.isArray(resetAll.body?.reset),
    `reset=${JSON.stringify(resetAll.body?.reset)}`,
  );

  const del = await api('DELETE', `/stickers/${sid}`);
  check('delete_sticker 成功', del.status === 200, `status=${del.status}`);
  box = (await LIST()).find((a) => a.id === boxId);
  check('删除后剩 7 张', (box.stickers ?? []).length === 7, `n=${(box.stickers ?? []).length}`);

  /* ---------- 6. if_rev 乐观并发 ---------- */
  const stale = await api('PATCH', `/annotations/${boxId}`, { note: '并发写', if_rev: 999 });
  check('if_rev 冲突返回 409', stale.status === 409, `status=${stale.status}`);
  check('冲突错误码 STALE_WRITE', codeOf(stale) === 'STALE_WRITE', `code=${codeOf(stale)}`);
  const d = stale.body?.error?.details ?? {};
  check('冲突 details 带 annotation_id/rev/if_rev', d.annotation_id === boxId && typeof d.rev === 'number' && d.if_rev === 999, JSON.stringify(d));

  const okWrite = await api('PATCH', `/annotations/${boxId}`, { note: '并发写', if_rev: d.rev });
  check('用最新 rev 重放成功', okWrite.status === 200, `status=${okWrite.status} code=${codeOf(okWrite)}`);
  box = (await LIST()).find((a) => a.id === boxId);
  check('重放后 rev 再 +1', box.rev === d.rev + 1, `rev=${box.rev}`);

  /* ---------- 7. unmentioned 文案闸门 ---------- */
  const unAdd = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'box',
    quote: fx.quote,
    page: 1,
    occurrence: 1,
    teaching: 'unmentioned',
  });
  const unId = unAdd.body?.annotation?.id ?? unAdd.body?.id;
  check('unmentioned 框创建成功', unAdd.status === 200 && unId, `status=${unAdd.status} code=${codeOf(unAdd)}`);
  const badWording = await api('POST', `/annotations/${unId}/stickers`, { text: '这节不考，跳过' });
  check('unmentioned 禁用词被拒', codeOf(badWording) === 'UNMENTIONED_WORDING', `code=${codeOf(badWording)}`);
  check(
    '拒绝详情带 banned 与模板',
    Array.isArray(badWording.body?.error?.details?.banned) &&
      typeof badWording.body?.error?.details?.template === 'string',
    JSON.stringify(badWording.body?.error?.details ?? {}).slice(0, 120),
  );

  // 回归：闸门拒绝后不得污染内存缓存（曾出现脏贴纸常驻、后续合法写入被旧脏文本连带拒绝）
  const goodWording = await api('POST', `/annotations/${unId}/stickers`, {
    text: '材料中未涉及，未获课堂说明，需自行判断',
  });
  check('闸门拒绝后合法文案仍可写', goodWording.status === 200, `status=${goodWording.status} code=${codeOf(goodWording)}`);
  const unAnn = (await LIST()).find((a) => a.id === unId);
  check('被拒内容未污染落库数据', (unAnn?.stickers ?? []).length === 1, `n=${(unAnn?.stickers ?? []).length}`);
  check(
    '落库贴纸仅合法文案',
    !(unAnn?.stickers ?? []).some((s) => s.text.includes('不考')),
    JSON.stringify((unAnn?.stickers ?? []).map((s) => s.text)),
  );

  // 复核：磁盘读回也不含脏数据（缓存丢弃 + 原子写的双重保证）
  const diskUn = JSON.parse(await fs.readFile(path.join(DIR, 'annotations.json'), 'utf8'));
  const diskStickers = (diskUn.annotations.find((a) => a.id === unId)?.stickers ?? []).map((s) => s.text);
  check('磁盘上无被拒文本', !diskStickers.some((t) => t.includes('不考')), JSON.stringify(diskStickers));

  /* ---------- 8. loose 自由矩形 ---------- */
  const looseAdd = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'box',
    loose: true,
    rect: fx.rect,
    page: 1,
    teaching: 'familiar',
  });
  check('loose 框创建成功', looseAdd.status === 200, `status=${looseAdd.status} code=${codeOf(looseAdd)}`);
  const looseId = looseAdd.body?.annotation?.id ?? looseAdd.body?.id;
  const looseAnn = (await LIST()).find((a) => a.id === looseId);
  check('loose 框保留 rect', Array.isArray(looseAnn?.anchor?.rect) || Array.isArray(looseAnn?.rect), JSON.stringify(looseAnn?.anchor?.rect ?? looseAnn?.rect));

  const badRect = await api('POST', `/books/${BOOK}/annotations`, {
    type: 'box',
    loose: true,
    rect: [10, 10, 5, 5],
    page: 1,
  });
  check('非法 rect 被拒 INVALID_RECT', codeOf(badRect) === 'INVALID_RECT', `code=${codeOf(badRect)}`);

  /* ---------- 9. 密度闸门设置 ---------- */
  const s0 = await api('GET', '/settings');
  check('GET /settings 可用', s0.status === 200, `status=${s0.status}`);
  check('默认闸门 off', (s0.body?.settings?.density_gate ?? s0.body?.density_gate) === 'off', JSON.stringify(s0.body?.settings ?? s0.body ?? {}).slice(0, 160));

  const s1 = await api('PUT', '/settings', { density_gate: 'all' });
  check('PUT /settings 切 all 成功', s1.status === 200, `status=${s1.status} code=${codeOf(s1)}`);
  const s2 = await api('GET', '/settings');
  const modeNow = s2.body?.settings?.density_gate ?? s2.body?.density_gate;
  check('闸门切到 all', modeNow === 'all', `mode=${modeNow} source=${s2.body?.gate_source ?? s2.body?.settings?.gate_source}`);

  await api('PUT', '/settings', { density_gate: 'off' });
  const s3 = await api('GET', '/settings');
  check('闸门恢复 off', (s3.body?.settings?.density_gate ?? s3.body?.density_gate) === 'off', 'off');

  /* ---------- 10. 批量审阅按 teaching 过滤 ---------- */
  const rv = await api('POST', `/books/${BOOK}/annotations/review`, {
    status: 'accepted',
    filter: { teaching: 'unmentioned' },
    dry_run: true,
  });
  check('review 支持 teaching 过滤', rv.status === 200 && rv.body?.matched >= 1, `matched=${rv.body?.matched}`);

  /* ---------- 11. MCP adapter 工具注册 ---------- */
  if (WITH_MCP) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const client = new Client({ name: 'p2-acceptance', version: '0.0.1' }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(process.cwd(), 'adapter', 'dist', 'index.js')],
      env: { ...process.env, SHUGU_DAEMON: BASE },
      // 必须 pipe：inherit 会把 adapter 的 stderr 接到本进程 stdout，
      // 在 shell 重定向/管道下会导致父进程读不到 EOF 而假死（实测踩坑）
      stderr: 'pipe',
    });
    transport.stderr?.on('data', () => {});
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    const want = [
      'add_sticker',
      'update_sticker',
      'move_sticker',
      'reset_sticker_layout',
      'delete_sticker',
      'list_stickers',
      'set_density_gate',
      'get_density_gate',
    ];
    const missing = want.filter((n) => !names.includes(n));
    check('adapter 注册贴纸与闸门工具', missing.length === 0, `missing=${missing.join(',') || '无'}`);
    const addAnn = tools.find((t) => t.name === 'add_annotation');
    const keys = Object.keys(addAnn?.inputSchema?.properties ?? {});
    const need = ['teaching', 'box_style', 'loose', 'rect', 'stickers', 'if_rev'];
    const lack = need.filter((k) => !keys.includes(k));
    check('add_annotation schema 扩展字段齐全', lack.length === 0, `lack=${lack.join(',') || '无'}`);
    const boxEnum = (addAnn?.inputSchema?.properties?.type?.enum ?? []).includes('box');
    check('annotationTypes 含 box', boxEnum, `enum=${JSON.stringify(addAnn?.inputSchema?.properties?.type?.enum ?? [])}`);

    // 通过 MCP 走一次真实写入 + 一次冲突重试语义
    const created = await client.callTool({
      name: 'add_annotation',
      arguments: { book_id: BOOK, type: 'box', quote: fx.quote, page: 1, teaching: 'skip' },
    });
    const createdPayload = JSON.parse(created.content?.[0]?.text ?? '{}');
    const mcpId = createdPayload?.annotation?.id ?? createdPayload?.id;
    check('MCP add_annotation 写入成功', Boolean(mcpId), `id=${mcpId ?? '无'}`);

    const conflict = await client.callTool({
      name: 'update_annotation',
      arguments: { annotation_id: mcpId, note: 'mcp 冲突', if_rev: 999 },
    });
    const conflictPayload = JSON.parse(conflict.content?.[0]?.text ?? '{}');
    const err = conflictPayload?.error ?? {};
    check('MCP 层暴露 STALE_WRITE', err.code === 'STALE_WRITE', `code=${err.code}`);
    check('MCP 层标注 retryable 与重试指引', err.retryable === true && err.retry_max === 1 && typeof err.retry_hint === 'string', `retryable=${err.retryable} max=${err.retry_max}`);

    const stickerViaMcp = await client.callTool({
      name: 'add_sticker',
      arguments: { annotation_id: mcpId, text: 'MCP 侧贴纸' },
    });
    const stickerPayload = JSON.parse(stickerViaMcp.content?.[0]?.text ?? '{}');
    check('MCP add_sticker 写入成功', Boolean(stickerPayload?.sticker?.id), `id=${stickerPayload?.sticker?.id ?? '无'}`);

    const listed = await client.callTool({ name: 'list_stickers', arguments: { book_id: BOOK, annotation_id: mcpId } });
    const listedPayload = JSON.parse(listed.content?.[0]?.text ?? '{}');
    check('MCP list_stickers 读到刚建贴纸', listedPayload?.total === 1, `total=${listedPayload?.total}`);

    const gate = await client.callTool({ name: 'get_density_gate', arguments: {} });
    const gatePayload = JSON.parse(gate.content?.[0]?.text ?? '{}');
    check('MCP get_density_gate 返回设置', gatePayload?.ok === true, JSON.stringify(gatePayload).slice(0, 120));

    await client.close();
  }

  finish();
}

main().catch((err) => {
  console.error('脚本异常：', err);
  process.exit(2);
});
