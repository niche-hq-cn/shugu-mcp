#!/usr/bin/env node
/**
 * P0 验收脚本（DESIGN.md §12 P0 验收标准 ②③）
 * 通过 stdio 真实拉起 MCP 适配器，走 MCP 协议 → Daemon HTTP → 磁盘落盘的全链路。
 * 用法：node scripts/p0-acceptance.mjs [--book-id photosynthesis-p0]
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

const client = new Client({ name: 'shugu-p0-acceptance', version: '0.1.0' });
await client.connect(transport);

function parse(res) {
  const text = (res.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  try {
    return { isError: !!res.isError, data: JSON.parse(text) };
  } catch {
    return { isError: !!res.isError, data: text };
  }
}

const report = { steps: [], annotations: [], failures: [] };
const call = async (name, args) => parse(await client.callTool({ name, arguments: args }));

// ① 工具面
const tools = await client.listTools();
report.steps.push({ step: 'list_tools', count: tools.tools.length, names: tools.tools.map((t) => t.name) });

// ② 书目 + 书籍信息
const books = await call('list_books', {});
report.steps.push({ step: 'list_books', ok: !books.isError, data: books.data });

const info = await call('get_book_info', { book_id: bookId });
report.steps.push({
  step: 'get_book_info',
  ok: !info.isError,
  title: info.data?.book?.title,
  pages: info.data?.book?.pages,
  has_textmap: info.data?.book?.has_textmap,
  toc_nodes: Array.isArray(info.data?.book?.toc) ? info.data.book.toc.length : null,
  char_count: info.data?.book?.stats?.char_count,
  canonical_length: info.data?.book?.canonical_length,
});

// ③ 批量读文本（省 token 接口）
const chap = await call('get_chapter_text', { book_id: bookId, page_from: 3, page_to: 4 });
report.steps.push({
  step: 'get_chapter_text',
  ok: !chap.isError,
  chars: typeof chap.data?.chapter?.text === 'string' ? chap.data.chapter.text.length : null,
  pages: chap.data?.chapter?.page_count ?? null,
});

// ④ 10 条真实 quote 标注（覆盖多 type / level / mode / 跨行归一化匹配 / occurrence 消歧）
const cases = [
  { quote: '经历了数百年的科学探索', type: 'dot', level: 2, mode: 'self-study', page: 3 },
  { quote: '著名的柳树实验', type: 'dot', level: 1, mode: 'self-study', page: 3 },
  { quote: '普利斯特里', type: 'dot', level: 2, mode: 'exam', page: 3, note: '常考人物与结论对应' },
  { quote: '植物只有在光照条件下才能释放氧气', type: 'highlight', mode: 'self-study', page: 3 },
  { quote: '光合作用产生的氧气全部来自水的光解', type: 'dot', level: 3, mode: 'exam', page: 3, note: '高频结论，易与 CO2 误记' },
  { quote: '叶绿素a', type: 'dot', level: 3, mode: 'exam', page: 5, occurrence: 1 },
  { quote: '类囊体膜', type: 'underline', mode: 'self-study', page: 5, occurrence: 1 },
  { quote: '卡尔文循环', type: 'margin-note', mode: 'lecture', page: 7, occurrence: 1, note: '老师强调三阶段顺序' },
  { quote: '光饱和点', type: 'dot', level: 2, mode: 'exam', page: 8 },
  {
    quote: '氧化磷酸化',
    type: 'supplement',
    mode: 'supplement',
    page: 9,
    note: '化学渗透假说佐证',
    source: { title: '第十版生物化学', page: 312 },
  },
];

for (const c of cases) {
  const r = await call('add_annotation', { book_id: bookId, ...c });
  const ann = r.data?.annotation ?? r.data;
  report.annotations.push({
    quote: c.quote,
    type: c.type,
    level: c.level ?? null,
    mode: c.mode,
    page: c.page ?? null,
    ok: !r.isError && !!ann?.id,
    id: ann?.id ?? null,
    anchor_page: ann?.anchor?.page ?? null,
    char_start: ann?.anchor?.char_start ?? null,
    char_end: ann?.anchor?.char_end ?? null,
    bbox_count: Array.isArray(ann?.anchor?.bboxes) ? ann.anchor.bboxes.length : 0,
    status: ann?.status ?? null,
    error: r.isError ? r.data?.error?.code ?? r.data?.error ?? r.data : null,
  });
}

// ⑤ 失败契约验证：不存在的 quote → ANCHOR_NOT_FOUND + 候选
const miss = await call('add_annotation', {
  book_id: bookId,
  quote: '这句话在课本里根本不存在啊',
  type: 'dot',
  level: 1,
  mode: 'self-study',
});
report.steps.push({
  step: 'anchor_not_found_contract',
  code: miss.data?.error?.code ?? null,
  candidate_count: Array.isArray(miss.data?.error?.details?.candidates)
    ? miss.data.error.details.candidates.length
    : null,
  candidates: Array.isArray(miss.data?.error?.details?.candidates)
    ? miss.data.error.details.candidates.map((c) => ({ page: c.page, excerpt: c.excerpt, score: c.score }))
    : null,
});

// ⑥ 歧义契约定性验证：多处命中且不指定 page/occurrence（DESIGN §5.3：取首处 + 明确提示）
const amb = await call('add_annotation', {
  book_id: bookId,
  quote: '叶绿素a',
  type: 'dot',
  level: 1,
  mode: 'self-study',
});
report.steps.push({
  step: 'ambiguous_anchor_behavior',
  code: amb.data?.error?.code ?? null,
  warning: amb.data?.warning ?? null,
  chosen_page: amb.data?.annotation?.anchor?.page ?? null,
  ambiguous_flag: amb.data?.annotation?.anchor?.ambiguous ?? null,
});

// ⑦ 读回
const listed = await call('get_annotations', { book_id: bookId });
report.steps.push({
  step: 'get_annotations',
  total: listed.data?.annotations?.total ?? null,
  stats: listed.data?.annotations?.stats ?? null,
});

const batch = await call('batch_add_annotations', {
  book_id: bookId,
  annotations: [
    {
      quote: '景天酸代谢植物',
      type: 'wavy',
      mode: 'self-study',
      page: 7,
      note: '与 C4 易混：CAM 夜间开气孔',
    },
    { quote: '根本不存在的一段引文示例', type: 'dot', level: 1, mode: 'self-study', page: 9 },
  ],
});
report.steps.push({
  step: 'batch_add_annotations',
  succeeded: batch.data?.succeeded ?? null,
  failed: batch.data?.failed ?? null,
  per_item: batch.data?.results?.map((r) => ({ ok: r.ok, code: r.error?.code ?? null })) ?? null,
});

await client.close();

report.summary = {
  tool_count: tools.tools.length,
  annotation_success: report.annotations.filter((a) => a.ok).length,
  annotation_total: report.annotations.length,
  all_quotes_resolved: report.annotations.every((a) => a.ok && a.char_start !== null && a.bbox_count > 0),
};
console.log(JSON.stringify(report, null, 2));
