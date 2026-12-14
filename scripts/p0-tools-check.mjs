#!/usr/bin/env node
/**
 * P0 工具面补充核验：search_text / get_page_text / update_annotation / delete_annotation /
 * export_notes / get_page_image（P0 为留桩，预期 NOT_IMPLEMENTED）。
 * 全程走 MCP stdio → 适配器 → Daemon HTTP。
 * 用法：node scripts/p0-tools-check.mjs [--book-id photosynthesis-p0]
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argBookIdx = process.argv.indexOf('--book-id');
const bookId = argBookIdx > -1 ? process.argv[argBookIdx + 1] : 'photosynthesis-p0';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(repoRoot, 'adapter', 'dist', 'index.js')],
  env: { ...process.env, SHUGU_DAEMON: process.env.SHUGU_DAEMON ?? 'http://127.0.0.1:7480' },
  stderr: 'pipe',
});
const client = new Client({ name: 'shugu-p0-tools-check', version: '0.1.0' });
await client.connect(transport);

function parse(res) {
  const text = (res.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  try {
    return { isError: !!res.isError, data: JSON.parse(text) };
  } catch {
    return { isError: !!res.isError, data: text };
  }
}
const call = async (name, args) => parse(await client.callTool({ name, arguments: args }));
const report = { steps: [] };

// ① 全文检索
const s1 = await call('search_text', { book_id: bookId, query: '叶绿素' });
const hits = s1.data?.search?.hits ?? [];
report.steps.push({
  step: 'search_text',
  total: s1.data?.search?.total ?? null,
  hits: hits.length,
  first: hits[0] ? { page: hits[0].page, char_start: hits[0].char_start, match: hits[0].match, excerpt: hits[0].excerpt?.slice(0, 30) } : null,
});

// ② 单页文本
const p1 = await call('get_page_text', { book_id: bookId, page: 5 });
report.steps.push({
  step: 'get_page_text',
  chars: typeof p1.data?.page_data?.text === 'string' ? p1.data.page_data.text.length : null,
  lines: Array.isArray(p1.data?.page_data?.lines) ? p1.data.page_data.lines.length : null,
});

// ③ 更新标注（改 note，不动 status）
const listed = await call('get_annotations', { book_id: bookId });
const first = listed.data?.annotations?.annotations?.[0];
if (first) {
  const up = await call('update_annotation', {
    annotation_id: first.id,
    note: 'P0 工具面核验：update_annotation 写入成功',
  });
  report.steps.push({
    step: 'update_annotation',
    ok: !up.isError && up.data?.ok === true,
    id: first.id,
    note: up.data?.annotation?.note ?? null,
    status_unchanged: up.data?.annotation?.status ?? null,
  });
}

// ④ 删除标注（先加一条临时标注再删，不触碰已验收的 10 条）
const tmp = await call('add_annotation', {
  book_id: bookId,
  quote: '景天酸代谢植物',
  type: 'symbol',
  symbol: '?',
  mode: 'self-study',
});
const tmpId = tmp.data?.annotation?.id;
const del = tmpId ? await call('delete_annotation', { annotation_id: tmpId }) : { data: null };
const after = await call('get_annotations', { book_id: bookId });
report.steps.push({
  step: 'delete_annotation',
  created_id: tmpId ?? null,
  ok: del.data?.ok === true,
  total_after: after.data?.annotations?.total ?? null,
});

// ⑤ 导出 Markdown
const exp = await call('export_notes', { book_id: bookId });
report.steps.push({
  step: 'export_notes',
  ok: !exp.isError && exp.data?.ok === true,
  path: exp.data?.path ?? null,
  count: exp.data?.count ?? null,
  error: exp.data?.error ?? null,
});

// ⑥ P0 留桩确认：get_page_image 应返回 NOT_IMPLEMENTED
const img = await call('get_page_image', { book_id: bookId, page: 3 });
report.steps.push({ step: 'get_page_image_p0_stub', code: img.data?.error?.code ?? null });

// ⑦ 错误路径：不存在的书
const nb = await call('get_book_info', { book_id: 'no-such-book' });
report.steps.push({ step: 'book_not_found_contract', code: nb.data?.error?.code ?? null });

await client.close();
console.log(JSON.stringify(report, null, 2));
