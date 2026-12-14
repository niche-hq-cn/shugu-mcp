#!/usr/bin/env node
/**
 * 书蛊 MCP 适配器（薄壳）：MCP stdio ↔ Daemon localhost HTTP 转发。
 * 无状态、可被多个 MCP 客户端同时拉起；Daemon 地址取 SHUGU_DAEMON（默认 http://127.0.0.1:7480）。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const DAEMON = (process.env.SHUGU_DAEMON ?? 'http://127.0.0.1:7480').replace(/\/+$/, '');

interface ApiFailure {
  ok: false;
  error: { code: string; message: string; details?: unknown };
}

class DaemonError extends Error {
  payload: ApiFailure['error'];
  constructor(payload: ApiFailure['error']) {
    super(payload.message);
    this.payload = payload;
  }
}

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${DAEMON}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new DaemonError({
      code: 'DAEMON_OFFLINE',
      message: `无法连接书蛊 Daemon（${DAEMON}）：${(err as Error).message}。请先在仓库根执行 npm run daemon 保持常驻。`,
      details: { daemon: DAEMON },
    });
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const payload = (data as { error?: ApiFailure['error'] }).error ?? {
      code: `HTTP_${res.status}`,
      message: text || `HTTP ${res.status}`,
    };
    throw new DaemonError(payload);
  }
  return data;
}

function asText(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * STALE_WRITE（409）重试语义（spec D5）：非抢占 + 乐观并发，最多重试 1 次。
 * Daemon 的 details 已带 { annotation_id, rev（当前）, if_rev（你传的）}，
 * 这里再补一层 Agent 可直接照做的动作指引，避免模型把冲突当致命错误放弃。
 */
function staleWriteHint(payload: ApiFailure['error']) {
  const details = (payload.details ?? {}) as { annotation_id?: string; rev?: number; if_rev?: number };
  return {
    ...payload,
    retryable: true,
    retry_max: 1,
    retry_of: 'same_tool',
    current_rev: details.rev,
    expected_rev: details.if_rev,
    current_annotation_id: details.annotation_id,
    retry_hint:
      '写冲突：该标注已被其他写入更新（人类拖动/另一个 Agent）。请先调用 get_annotations' +
      (details.annotation_id ? `（annotation_id=${details.annotation_id}）` : '') +
      `取回最新 rev（当前 ${details.rev ?? '未知'}），用新 rev 重填 if_rev 后重放本次请求；` +
      '最多重试 1 次，仍冲突就停下并把冲突详情告诉用户，不要凭旧坐标/旧内容静默覆盖。',
  };
}

async function run(fn: () => Promise<unknown>) {
  try {
    return asText(await fn());
  } catch (err) {
    if (err instanceof DaemonError) {
      const payload = err.payload;
      const body = payload?.code === 'STALE_WRITE' ? staleWriteHint(payload) : payload;
      return asText({ ok: false, error: body }, true);
    }
    return asText({ ok: false, error: { code: 'INTERNAL_ERROR', message: String((err as Error)?.message ?? err) } }, true);
  }
}

const qs = (params: Record<string, string | number | boolean | undefined>): string => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
};

const server = new McpServer({ name: 'shugu-mcp', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: '书蛊：课本 PDF 的文本锚定与批注服务。开工前请先读取仓库内 AGENT.md。' });
const annotationTypes = [
  'dot',
  'highlight',
  'underline',
  'wavy',
  'strike',
  'margin-note',
  'symbol',
  'bracket',
  'supplement',
  'box',
] as const;

/**
 * 教学程度（spec-teaching-level-mark D2）：四态 + 缺省（不传=未标）。
 * unmentioned 是「材料未涉及」的中性表述，禁止写「不考/跳过/忽略」等确定性结论。
 */
const teachingLevels = ['core', 'familiar', 'skip', 'unmentioned'] as const;

const teachingDesc =
  '教学程度：core=核心必掌握 / familiar=熟悉了解 / skip=课堂明确不讲 / unmentioned=材料未涉及。' +
  '缺省不传表示未标。unmentioned 的旁批与贴纸文案必须为中性表述，禁用「不考/跳过/不用/忽略」，否则报 UNMENTIONED_WORDING。';

const teachingSchema = z.enum(teachingLevels).describe(teachingDesc);

/** 框的视觉样式；字段缺省时由 teaching 派生（deriveTeachingVisual） */
const boxStyleSchema = z
  .object({
    stroke_color: z.string().optional().describe('描边色：色名或 #RRGGBB'),
    stroke_width: z.number().positive().optional().describe('线宽，PDF point'),
    dash: z.enum(['solid', 'dashed', 'dotted']).optional().describe('线型，缺省 solid'),
    fill: z.string().optional().describe('填充色，#RRGGBB 或 rgba 串；缺省不填充'),
    pad: z.number().optional().describe('框相对字符盒外扩边距（PDF point），缺省 3'),
  })
  .strict()
  .describe('仅 type=box：框样式，不传则按 teaching 派生（core 红实线 / familiar 深蓝 / skip 灰虚线 / unmentioned 橙点线）');

/** 自由矩形 [x0,y0,x1,y1]，PDF point，原点左上 */
const rectSchema = z
  .tuple([z.number(), z.number(), z.number(), z.number()])
  .describe('自由矩形 [x0,y0,x1,y1]（PDF point，原点左上）；需 x1>x0 且 y1>y0，服务端按 2pt 容差校验不越出页面');

/** 贴纸输入（新增场景）：可省略 id/tone/layout/pos，由服务端补齐 */
const stickerInputSchema = z
  .object({
    text: z.string().min(1).max(200).describe('贴纸正文，硬上限 200 字（超限截断并置 truncated，建议 ≤60 字）'),
    tone: z.enum(['core', 'familiar', 'skip', 'unmentioned', 'plain']).optional().describe('语气色，缺省按宿主 teaching 派生'),
    collapsed: z.boolean().optional().describe('是否折叠，缺省 true（折叠态最多显示 2 行）'),
    layout: z.enum(['auto', 'pinned']).optional().describe('auto=自动布局，pinned=固定 pos'),
    pos: z.object({ x: z.number(), y: z.number() }).optional().describe('左上角坐标，layout=pinned 时使用'),
    source: z.enum(['agent', 'human']).optional().describe('来源，Agent 生成请留空（默认 agent）'),
  })
  .strict();

/**
 * 打点视觉语法（D16-D19）：color 支持色名与 #RRGGBB 自由色；
 * shape 默认 circle，triangle=异类需辨析、star=本页最高优先级（语义标记非装饰）；
 * size L1..L5 为基准直径档位（2/3/4/5/6 → 直径像素）；
 * graded=true 时按字符重要性做平滑渐变（虚词小、术语大），false 时全等大。
 */
const dotStyleSchema = z
  .object({
    color: z
      .string()
      .optional()
      .describe('颜色：deepblue/red/green/purple/gray/orange 或 #RRGGBB 自由色'),
    shape: z.enum(['circle', 'triangle', 'star']).optional().describe('形状，默认 circle'),
    size: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional()
      .describe('基准尺寸档 1-5（默认 3）；与 level 对应：L1↔2、L2↔3|4、L3↔5'),
    graded: z.boolean().optional().describe('是否按字符重要性渐变，默认 true'),
  })
  .strict();

const dotStyleDesc =
  '仅 type=dot：视觉样式 {color,shape,size,graded}。不传=深蓝圆点 size3 graded；' +
  '只传部分字段时其余取默认值。size 与 level 不一致时以 size 为准（level 由 size 派生）。';

const dotFilterSchema = z
  .object({
    ids: z.array(z.string()).optional().describe('按标注 ID 精确命中'),
    pages: z.array(z.number().int().positive()).optional().describe('按锚点页命中'),
    types: z.array(z.enum(annotationTypes)).optional().describe('按标注类型命中'),
    levels: z.array(z.union([z.literal(1), z.literal(2), z.literal(3)])).optional().describe('按 level 命中'),
    modes: z.array(z.enum(['self-study', 'lecture', 'exam', 'supplement'])).optional().describe('按笔记模式命中'),
    status: z.array(z.enum(['pending', 'accepted', 'rejected'])).optional().describe('按审核状态命中'),
    from_color: z.string().optional().describe('只改当前是这个颜色的标注（色名或 #RRGGBB）'),
    from_shape: z.enum(['circle', 'triangle', 'star']).optional().describe('只改当前是这个形状的标注'),
  })
  .strict();
server.registerTool('list_books', {
  title: '书架',
  description: '列出已导入的书本：[{book_id,title,pages,has_textmap,ocr}]',
  inputSchema: {},
}, async () => run(() => call('GET', '/books')));
server.registerTool('get_book_info', {
  title: '书籍元数据',
  description: '返回书籍元数据、TOC、字符统计与页字符区间。批量标注前建议先调用。',
  inputSchema: { book_id: z.string().describe('书籍 ID') },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}`)));
server.registerTool('get_toc', {
  title: '章节目录',
  description: '返回章节树（含起始页码）。',
  inputSchema: { book_id: z.string().describe('书籍 ID') },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/toc`)));
server.registerTool('get_page_text', {
  title: '单页文本',
  description: '返回某页 canonical text（按行）。省 token 请优先用 get_chapter_text。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    page: z.number().int().positive().describe('页码，从 1 开始'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/pages/${args.page}`)));
server.registerTool('get_chapter_text', {
  title: '批量文本（省 token，优先用）',
  description: '按页码区间返回多页文本，带【P页码】分隔。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    page_from: z.number().int().positive().describe('起始页（含）'),
    page_to: z.number().int().positive().describe('结束页（含）'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/text${qs({ page_from: args.page_from, page_to: args.page_to })}`)));
server.registerTool('search_text', {
  title: '全文检索',
  description: '检索书名正文，返回 [{page, excerpt, char_start}]。fuzzy=true 时启用模糊匹配。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    query: z.string().describe('检索词'),
    fuzzy: z.boolean().optional().describe('是否模糊匹配，默认 false'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/search${qs({ q: args.query, fuzzy: args.fuzzy === true })}`)));
server.registerTool('add_annotation', {
  title: '新增标注',
  description:
    '提交一条标注。两种定位方式：① 字符锚定（默认，quote 必填 2~120 字原文连续片段，坐标由 Daemon 在 TextMap 上解析）；' +
    '② 自由矩形（type=box 且 loose=true 时改传 rect，允许框住图片/表格等无文字区域，quote 可为空）。' +
    '教学程度用 teaching 标四态，贴纸随标注一起提交用 stickers（0~8 张）。返回含 rev 的标注对象。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    quote: z.string().min(2).max(120).optional().describe('原文连续片段；loose 自由矩形框可为空，其余情况必填'),
    page: z.number().int().positive().optional().describe('可选，缩小匹配范围；loose 框必填'),
    occurrence: z.number().int().positive().optional().describe('可选，同 quote 第几次出现（从 1 起）'),
    type: z.enum(annotationTypes).describe('标注类型；dot 为默认主力，教学程度框用 box'),
    teaching: teachingSchema.optional(),
    box_style: boxStyleSchema.optional(),
    loose: z.boolean().optional().describe('仅 type=box：true 时改用 rect 自由矩形锚定（不受字符精度影响）'),
    rect: rectSchema.optional().describe('仅 type=box 且 loose=true：自由矩形'),
    stickers: z.array(stickerInputSchema).max(8).optional().describe('随标注一并创建的贴纸，0~8 张'),
    if_rev: z.number().int().min(0).optional().describe('乐观并发：期望的当前 rev，不匹配返回 409 STALE_WRITE'),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe('仅 type=dot：视觉等级 1 灰/2 深蓝/3 红；给了 style.size 时 level 由 size 派生'),
    style: dotStyleSchema.optional().describe(dotStyleDesc),
    symbol: z.enum(['?', '!', '△', '★']).optional().describe('仅 type=symbol'),
    note: z.string().max(500).optional().describe('旁批文本（D12：≤80 字）'),
    mode: z.enum(['self-study', 'lecture', 'exam', 'supplement']).optional().describe('笔记模式'),
    source: z
      .object({
      title: z.string().describe('来源书名/资料名'),
      page: z.union([z.number(), z.string()]).optional().describe('来源页码'),
    })
      .optional()
      .describe('仅 type=supplement 必填'),
  },
}, async (args) => {
  const { book_id, ...rest } = args;
  return run(() => call('POST', `/books/${encodeURIComponent(book_id)}/annotations`, { book_id, ...rest }));
});
server.registerTool('batch_add_annotations', {
  title: '批量新增标注',
  description:
    '批量提交标注，逐条独立校验。返回 total/succeeded/failed 与逐条结果（失败含错误码与候选）。' +
    '每条支持与其他标注相同的字段（含 teaching/box_style/loose/rect/stickers）。' +
    '注意密度闸门默认 off（全豁免）；如需拦截，先用 set_density_gate 打开。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    annotations: z
      .array(z
      .object({
      quote: z.string().optional(),
      page: z.number().int().positive().optional(),
      occurrence: z.number().int().positive().optional(),
      type: z.enum(annotationTypes),
      teaching: teachingSchema.optional(),
      box_style: boxStyleSchema.optional(),
      loose: z.boolean().optional(),
      rect: rectSchema.optional(),
      stickers: z.array(stickerInputSchema).max(8).optional(),
      level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      style: dotStyleSchema.optional().describe(dotStyleDesc),
      symbol: z.enum(['?', '!', '△', '★']).optional(),
      note: z.string().max(500).optional(),
      mode: z.enum(['self-study', 'lecture', 'exam', 'supplement']).optional(),
      source: z.object({ title: z.string(), page: z.union([z.number(), z.string()]).optional() }).optional(),
    })
      .passthrough())
      .describe('标注数组'),
    dry_run: z.boolean().optional().describe('true 只预演不落库，返回各条校验结果与密度报告'),
    skip_density_gate: z.boolean().optional().describe('true 强制跳过密度闸门（闸门为 off 时本就跳过）'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/annotations/batch`, {
  annotations: args.annotations,
  dry_run: args.dry_run === true,
  skip_density_gate: args.skip_density_gate === true,
})));
server.registerTool('update_annotation', {
  title: '更新标注',
  description:
    '按 annotation_id 打补丁：note / status / level / style / symbol / mode / source / teaching / box_style / loose / rect。' +
    'style 与 box_style 为浅合并（只改传入字段）。loose=true 需同时给 rect；loose=false 清空 rect 回到字符锚定。' +
    '传 if_rev 做乐观并发，不匹配返回 409 STALE_WRITE（此时请重新 get_annotations 拿新 rev 后重试一次）。',
  inputSchema: {
    annotation_id: z.string().describe('标注 ID'),
    note: z.string().max(500).nullable().optional(),
    status: z.enum(['pending', 'accepted', 'rejected']).optional(),
    teaching: teachingSchema.optional(),
    box_style: boxStyleSchema.optional(),
    loose: z.boolean().optional().describe('仅 type=box：切自由矩形锚 / 回到字符锚'),
    rect: rectSchema.optional().describe('仅 type=box 且 loose=true'),
    if_rev: z.number().int().min(0).optional().describe('期望的当前 rev，不匹配返回 409 STALE_WRITE'),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    style: dotStyleSchema.nullable().optional().describe(dotStyleDesc + '置 null 表示清除显式样式、回到按 level 回退'),
    symbol: z.enum(['?', '!', '△', '★']).optional(),
    mode: z.enum(['self-study', 'lecture', 'exam', 'supplement']).optional(),
    source: z.object({ title: z.string(), page: z.union([z.number(), z.string()]).optional() }).nullable().optional(),
  },
}, async (args) => {
  const { annotation_id, ...patch } = args;
  return run(() => call('PATCH', `/annotations/${encodeURIComponent(annotation_id)}`, patch));
});
server.registerTool('restyle_annotations', {
  title: '一键改色（批量改样式）',
  description:
    '按 book_id + filter 批量改打点视觉样式，仅改命中的标注、只浅合并 set 里的字段，锚点/引文/旁批一律不动。' +
    'filter 与 set 都必填：filter 至少给一个条件（ids/pages/types/levels/modes/status/from_color/from_shape）防止误改全库；' +
    'set 至少给 color/shape/size/graded 之一。强烈建议先 dry_run=true 看 matched，再落库。' +
'types 缺省时只命中 dot（打点视觉语法仅作用于打点），from_color 支持命名色与 #rrggbb 互认（"#B4232A" 与 "red" 等价）。' +
    '典型用法：用户说「把红色的点都换成深蓝」→ {filter:{from_color:"red"}, set:{color:"deepblue"}}。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID（必填，不跨书）'),
    filter: dotFilterSchema.describe('筛选条件，至少一个'),
    set: dotStyleSchema.describe('目标样式，至少一个字段'),
    dry_run: z.boolean().optional().describe('true 只返回匹配统计不写盘，默认 false'),
  },
}, async (args) =>
  run(() =>
    call('POST', '/annotations/restyle', {
      book_id: args.book_id,
      filter: args.filter,
      set: args.set,
      dry_run: args.dry_run === true,
    }),
  ));
server.registerTool('delete_annotation', {
  title: '删除标注',
  description: '按 annotation_id 删除一条标注。',
  inputSchema: { annotation_id: z.string().describe('标注 ID') },
}, async (args) => run(() => call('DELETE', `/annotations/${encodeURIComponent(args.annotation_id)}`)));
server.registerTool('get_annotations', {
  title: '查询标注',
  description:
    '按书籍/状态/模式/页码/类型/教学程度查询标注列表与统计。每条含 rev、teaching、box_style、rect/loose 与 stickers。' +
    '写冲突（409 STALE_WRITE）后调用本工具取回最新 rev，再带 if_rev 重放写请求。' +
    'teaching=unlabeled 表示筛选未标教学程度的标注。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    status: z.enum(['pending', 'accepted', 'rejected']).optional(),
    mode: z.enum(['self-study', 'lecture', 'exam', 'supplement']).optional(),
    page: z.number().int().positive().optional(),
    type: z.enum(annotationTypes).optional(),
    teaching: z.enum(['core', 'familiar', 'skip', 'unmentioned', 'unlabeled']).optional().describe('按教学程度筛选，unlabeled=未标'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/annotations${qs({
  status: args.status,
  mode: args.mode,
  page: args.page,
  type: args.type,
  teaching: args.teaching,
})}`)));
server.registerTool('get_page_image', {
  title: '页面渲染图（P1 交付）',
  description: '返回某页 PNG base64，供多模态 Agent 核验版面。P0 阶段未实现，会返回 NOT_IMPLEMENTED。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    page: z.number().int().positive().describe('页码'),
    dpi: z.number().int().positive().optional().describe('渲染分辨率，默认 144'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/pages/${args.page}/image${qs({ dpi: args.dpi })}`)));
server.registerTool('export_notes', {
  title: '导出笔记',
  description: '把全书标注导出为 markdown 文件（P0 基线版，返回落盘路径）。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    chapter: z.string().optional().describe('预留：章节筛选，P0 忽略'),
    format: z.literal('md').optional().describe('导出格式，P0 仅支持 md'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/export${qs({ format: 'md' })}`)));
server.registerTool('export_annotated_pdf', {
  title: '导出带标注 PDF（P5）',
  description: '把全书标注矢量画进课本 PDF，产出「看得见着重号」的批注版 PDF（与 export_notes 的 md 互补）。' +
    '着重号 dot 按每条标注 style 绘制（颜色/形状 circle|triangle|star/逐字尺寸渐变），无 style 时按 level 回退；highlight/underline/wavy/strike/bracket 走矢量线；' +
    'margin-note/supplement/symbol 画行末定位标记（旁批正文请用 export_notes）。' +
    '已 rejected 的标注默认不画，include_rejected=true 可包含。返回落盘路径与各形式计数。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    include_rejected: z.boolean().optional().describe('是否连同已否决（rejected）标注一起绘制，默认 false'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/export.pdf${qs({
  include_rejected: args.include_rejected ? '1' : undefined,
})}`)));
server.registerTool('check_density', {
  title: '密度自检（只读）',
  description:
    '只读自检：按页统计标注字符覆盖率与 dot 数量，返回 {pages:[{page,ratio,violations}], max_ratio, max_ratio_page, budget}。' +
    '不拦写入、不改数据。写入侧是否拦截由 set_density_gate 决定（默认 off 全豁免）；交付前建议自查一次。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    page: z.number().int().positive().optional().describe('只查某页；省略则查全书'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/annotations/density${qs({ page: args.page })}`)));
server.registerTool('review_annotations', {
  title: '批量审阅（P3）',
  description:
    '对 pending 标注批量置为 accepted/rejected。ids 与 filter 二选一（filter 支持 page/type/level/mode/teaching）。' +
    'dry_run=true 只回预演结果不落库。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    status: z.enum(['accepted', 'rejected', 'pending']).describe('目标状态'),
    ids: z.array(z.string()).optional().describe('按 ID 精确审阅'),
    filter: z
      .object({
      page: z.number().int().positive().optional(),
      type: z.enum(annotationTypes).optional(),
      level: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      mode: z.enum(['self-study', 'lecture', 'exam', 'supplement']).optional(),
      teaching: z.enum(['core', 'familiar', 'skip', 'unmentioned', 'unlabeled']).optional().describe('按教学程度筛选，unlabeled=未标'),
    })
      .optional()
      .describe('按条件批量审阅，与 ids 二选一'),
    dry_run: z.boolean().optional().describe('仅预演，不落库'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/annotations/review`, {
  status: args.status,
  ids: args.ids,
  filter: args.filter,
  dry_run: args.dry_run === true,
})));
/* ---------------- 教学程度贴纸（spec-teaching-level-mark §5）----------------
 * 贴纸挂在标注上（1:N，0~8 张），是教学要求的载体。Agent 侧常用「随标注一起提交」，
 * 增量维护用下面这组工具；拖动定稿由前端发 PATCH /stickers/:id/pos。
 */
server.registerTool('list_stickers', {
  title: '查询贴纸',
  description:
    '列出某书的贴纸：可按 page 或 annotation_id 过滤，返回扁平列表（含宿主 annotation_id 与 page）。' +
    'with_layout=true 时附服务端自动布局预排结果（只算不写）。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    page: z.number().int().positive().optional().describe('只列该页'),
    annotation_id: z.string().optional().describe('只列该标注下的贴纸'),
    with_layout: z.boolean().optional().describe('true 附自动布局预排结果，默认 false'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/stickers${qs({
  page: args.page,
  annotation_id: args.annotation_id,
  layout: args.with_layout === true ? 1 : undefined,
})}`)));
server.registerTool('add_sticker', {
  title: '新增贴纸',
  description:
    '给已有标注加一张贴纸（上限 8 张，超出 STICKER_TOO_MANY）。tone 缺省按宿主 teaching 派生；' +
    '文本建议 ≤60 字、硬上限 200 字。若宿主为 unmentioned，文案禁用「不考/跳过/不用/忽略」（UNMENTIONED_WORDING）。' +
    '返回更新后的整条标注与新建贴纸（含服务端生成的 id）。',
  inputSchema: {
    annotation_id: z.string().describe('宿主标注 ID'),
    text: z.string().min(1).max(200).describe('贴纸正文'),
    tone: z.enum(['core', 'familiar', 'skip', 'unmentioned', 'plain']).optional().describe('语气色，缺省按 teaching 派生'),
    collapsed: z.boolean().optional().describe('是否折叠，缺省 true'),
    source: z.enum(['agent', 'human']).optional().describe('来源，缺省 agent'),
    if_rev: z.number().int().min(0).optional().describe('期望的宿主标注 rev，不匹配返回 409 STALE_WRITE'),
  },
}, async (args) => {
  const { annotation_id, ...body } = args;
  return run(() => call('POST', `/annotations/${encodeURIComponent(annotation_id)}/stickers`, body));
});
server.registerTool('update_sticker', {
  title: '改贴纸内容',
  description: '改单张贴纸的 text / tone / collapsed / source，不动位置。超过 60 字会返回 warning。',
  inputSchema: {
    sticker_id: z.string().describe('贴纸 ID（stk_ 开头）'),
    text: z.string().min(1).max(200).optional(),
    tone: z.enum(['core', 'familiar', 'skip', 'unmentioned', 'plain']).optional(),
    collapsed: z.boolean().optional(),
    source: z.enum(['agent', 'human']).optional(),
    if_rev: z.number().int().min(0).optional().describe('期望的宿主标注 rev'),
  },
}, async (args) => {
  const { sticker_id, ...body } = args;
  return run(() => call('PATCH', `/stickers/${encodeURIComponent(sticker_id)}`, body));
});
server.registerTool('move_sticker', {
  title: '贴纸定稿位置',
  description:
    '把贴纸钉在指定坐标（PDF point，原点左上），layout 置 pinned 后自动布局不再移动它。' +
    '坐标一般来自 get_page_image 目测或前端拖动；误钉可用 reset_sticker_layout 恢复自动。',
  inputSchema: {
    sticker_id: z.string().describe('贴纸 ID'),
    x: z.number().min(0).describe('左上角 x（PDF point）'),
    y: z.number().min(0).describe('左上角 y（PDF point）'),
    if_rev: z.number().int().min(0).optional().describe('期望的宿主标注 rev'),
  },
}, async (args) => run(() => call('PATCH', `/stickers/${encodeURIComponent(args.sticker_id)}/pos`, {
  x: args.x,
  y: args.y,
  if_rev: args.if_rev,
})));
server.registerTool('reset_sticker_layout', {
  title: '恢复贴纸自动布局',
  description: '把贴纸从 pinned 恢复为 auto（清 pos，交给自动布局避让）。给 sticker_id 只重置一张；给 annotation_id + all=true 整条标注重排。',
  inputSchema: {
    sticker_id: z.string().optional().describe('贴纸 ID；与 annotation_id 二选一'),
    annotation_id: z.string().optional().describe('标注 ID，配合 all=true 重排该标注全部贴纸'),
    all: z.boolean().optional().describe('配合 annotation_id 使用，true 表示整条标注重排'),
    if_rev: z.number().int().min(0).optional().describe('期望的宿主标注 rev'),
  },
}, async (args) => {
  const stickerId = args.sticker_id;
  const annotationId = args.annotation_id;
  if (!stickerId && !annotationId) {
    return asText({ ok: false, error: { code: 'VALIDATION_ERROR', message: '需要 sticker_id 或 annotation_id' } }, true);
  }
  // 单张：PATCH /stickers/:id/layout；整条标注：PATCH /annotations/:id/stickers/layout
  if (stickerId) {
    return run(() => call('PATCH', `/stickers/${encodeURIComponent(stickerId)}/layout`, {
      all: args.all === true,
      if_rev: args.if_rev,
    }));
  }
  return run(() => call('PATCH', `/annotations/${encodeURIComponent(annotationId!)}/stickers/layout`, {
    if_rev: args.if_rev,
  }));
});
server.registerTool('delete_sticker', {
  title: '删除贴纸',
  description: '删除单张贴纸，宿主标注与其余贴纸保留。删除标注会级联带走它的全部贴纸。',
  inputSchema: {
    sticker_id: z.string().describe('贴纸 ID'),
    if_rev: z.number().int().min(0).optional().describe('期望的宿主标注 rev'),
  },
}, async (args) => run(() => call('DELETE', `/stickers/${encodeURIComponent(args.sticker_id)}${qs({
  if_rev: args.if_rev,
})}`)));
server.registerTool('set_density_gate', {
  title: '密度闸门设置',
  description:
    '设置写入时的密度闸门：off=全豁免（默认，推荐）/ teaching-only=只有非教学程度标注受密度限制 / all=按旧口径全量限制。' +
    '注意环境变量 SHUGU_DENSITY_GATE 优先级最高，存在时本设置会写入但不生效（返回 gate_source=env）。' +
    'check_density 始终可用作只读自检。',
  inputSchema: {
    mode: z.enum(['off', 'teaching-only', 'all']).describe('闸门档位'),
  },
}, async (args) => run(() => call('PUT', '/settings', { density_gate: args.mode })));
server.registerTool('get_density_gate', {
  title: '查看密度闸门',
  description: '返回当前设置与闸门生效值/来源（env > workspace > default）。',
  inputSchema: {},
}, async () => run(() => call('GET', '/settings')));
server.registerTool('lecture_plan', {
  title: '听课对齐方案（P4，不落库）',
  description: '把课堂录音转写（srt/vtt/json/纯文本自动嗅探）归一化为书面句，对齐课本句，生成打点/旁批草案。只计算不写入，返回 stats + 三张清单摘要；确认后用 lecture_apply 落库。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    transcript: z.string().min(10).describe('转写原文：SRT/VTT/JSON/纯文本均可'),
    format: z.enum(['auto', 'srt', 'vtt', 'json', 'text']).optional().describe('默认 auto 自动嗅探'),
    options: z
      .object({
      page_from: z.number().int().positive().optional().describe('只对齐该页起（含）'),
      page_to: z.number().int().positive().optional().describe('只对齐到该页止（含）'),
      hit_min: z.number().min(0).max(1).optional().describe('打点阈值，默认 0.55'),
      note_min: z.number().min(0).max(1).optional().describe('旁批阈值，默认 0.30，须小于 hit_min'),
      max_quote: z.number().int().positive().optional().describe('引文长度上限，默认 60'),
      max_note: z.number().int().positive().optional().describe('旁批字数上限，默认 80'),
      max_marks_per_page: z.number().int().positive().optional().describe('每页草案上限，默认 6（与密度闸门联动）'),
      source_title: z.string().optional().describe('来源名，默认「课堂录音」'),
      skip_non_teaching: z.boolean().optional().describe('过滤点名/纪律等非教学句，默认 true'),
    })
      .optional()
      .describe('对齐参数，省略即用默认'),
    sample: z.number().int().positive().optional().describe('返回的草案样例条数，默认 24'),
    full: z.boolean().optional().describe('true 返回完整草案（可能很长），默认 false'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/lecture/plan${qs({
  sample: args.sample,
  full: args.full === true ? 1 : undefined,
})}`, { transcript: args.transcript, format: args.format, options: args.options })));
server.registerTool('lecture_apply', {
  title: '听课方案落库（P4）',
  description: '把 lecture_plan 生成的草案写入标注库，走密度闸门，一律 status=pending 进审阅流。dry_run=true 只预演。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    plan_id: z.string().describe('lecture_plan 返回的 plan_id'),
    only: z.enum(['hit', 'hit+weak', 'weak']).optional().describe('默认 hit+weak'),
    dry_run: z.boolean().optional().describe('仅预演不落库'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/lecture/apply`, {
  plan_id: args.plan_id,
  only: args.only,
  dry_run: args.dry_run === true,
})));
server.registerTool('lecture_plans', {
  title: '听课方案列表（P4）',
  description: '列出该书已生成的对齐方案（时间、时长、命中率、是否已落库）。',
  inputSchema: { book_id: z.string().describe('书籍 ID') },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/lecture/plans`)));
/* ---------------- P5 活页纸（D13）：agent 只产块 JSON，外观由渲染器负责 ---------------- */
const sheetBlocks = z
  .array(z.record(z.string(), z.unknown()))
  .min(1)
  .describe('块 JSON 数组：{type,id?,content?,...}；type ∈ p/heading/list/task/table/quote/code/image/audio/embed/latex。' +
  'quote 必须带 source（或为整张纸设置 source）；image/audio/embed 的 src 须为 assets/<file>（embed 可 http(s)）。' +
  '单块正文 ≤1200 字，整纸建议 ≤30 块。禁止复述原文与客套话（D12）。');
server.registerTool('create_loose_sheet', {
  title: '新建活页纸（P5/D13）',
  description: '在指定书页夹入一张活页纸，blocks 为块 JSON 数组。每页上限 5 张，超限返回 SHEET_LIMIT_EXCEEDED。' +
    '典型用途：考点体系树（template=tree）、课堂问答（qa）、易混对比表（compare）。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    page: z.number().int().positive().describe('夹在哪一页（1-based）'),
    template: z.string().optional().describe('tree / qa / compare 或自定义标签'),
    title: z
      .string()
      .max(40)
      .optional()
      .describe('纸名（P5 补：落库持久化，最长 40 字；省略则前端/导出回退「活页纸 N」）'),
    blocks: sheetBlocks,
    source: z
      .union([z.string(), z.object({ title: z.string(), page: z.union([z.number(), z.string()]).optional() })])
      .optional()
      .describe('整纸来源（quote 块可省略各自 source 继承这里）'),
    order: z.number().optional().describe('同页展示顺序，越大越靠前；缺省按已有张数递增'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/sheets`, {
  page: args.page,
  template: args.template,
  title: args.title,
  blocks: args.blocks,
  source: args.source,
  order: args.order,
})));
server.registerTool('get_loose_sheets', {
  title: '读回活页纸（P5/D13）',
  description: '列出活页纸；给 page 只返回该页。返回按 (page, order desc) 排序，含 blocks 全文。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    page: z.number().int().positive().optional().describe('只看该页'),
  },
}, async (args) => run(() => call('GET', `/books/${encodeURIComponent(args.book_id)}/sheets${qs({ page: args.page })}`)));
server.registerTool('update_loose_sheet', {
  title: '更新活页纸（P5/D13）',
  description: '整纸替换式更新：传 blocks 即整体覆盖原块数组（不做块级 diff）。只传需要变更的字段，其余保持原值。' +
    '切忌部分更新时只传部分 blocks，否则未包含的块会丢失。',
  inputSchema: {
    sheet_id: z.string().describe('活页纸 ID（如 sheet_p148_1）'),
    blocks: z.array(z.record(z.string(), z.unknown())).optional().describe('新块数组（整体替换）'),
    template: z.string().optional().describe('模板标签'),
    title: z.string().max(40).optional().describe('纸名（P5 补）；传空串表示清空，回退「活页纸 N」'),
    page: z.number().int().positive().optional().describe('改夹到哪一页'),
    source: z
      .union([z.string(), z.object({ title: z.string(), page: z.union([z.number(), z.string()]).optional() })])
      .optional()
      .describe('整纸来源'),
    order: z.number().optional().describe('同页展示顺序'),
  },
}, async (args) => run(() => call('PATCH', `/sheets/${encodeURIComponent(args.sheet_id)}`, {
  blocks: args.blocks,
  template: args.template,
  title: args.title,
  page: args.page,
  source: args.source,
  order: args.order,
})));
server.registerTool('delete_loose_sheet', {
  title: '删除活页纸（P5）',
  description: '移除一张活页纸（同页其余纸 order 自动压紧）。返回 orphan_assets，供后续清理判断。',
  inputSchema: { sheet_id: z.string().describe('活页纸 ID') },
}, async (args) => run(() => call('DELETE', `/sheets/${encodeURIComponent(args.sheet_id)}`)));
server.registerTool('upload_asset', {
  title: '上传活页纸资产（P5/D13）',
  description: '把图片/录音等落盘到 books/<book_id>/assets/，返回相对路径 assets/<file> 供块 src 引用。' +
    '支持 png/jpg/jpeg/webp/gif/svg/mp3/m4a/wav/ogg/webm/mp4/pdf，单文件 ≤20MB。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    filename: z.string().describe('原始文件名（含扩展名），重名自动加序号，不覆盖已有文件'),
    base64: z.string().min(8).describe('文件内容 base64（可带 data:xxx;base64, 前缀）'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/assets`, {
  filename: args.filename,
  base64: args.base64,
})));
server.registerTool('search_supplement', {
  title: '检索补充卡素材（P5/RAG）',
  description: '为一个考点检索两类素材：anchors=本书内命中句（page+quote 原文上下文 + quote_short 短引文，' +
    '后者可直接作 supplement 的 quote）；hits=外部资料命中（书架其它课本跨书检索 + 可选外部端点），' +
    '每条都带 source.title/page。130 字以内关键词效果最佳。返回的 providers 字段说明各来源状态（ok/empty/skipped/error），' +
    '若 hits 为空请据 providers 判断是「书架上没别的书」还是「未配置外部端点」。',
  inputSchema: {
    book_id: z.string().describe('当前书籍 ID（anchors 从本书检索，跨书检索默认排除本书）'),
    query: z.string().min(1).max(200).describe('检索关键词/考点名，如「心力衰竭 NYHA 分级」'),
    top_k: z.number().int().min(1).max(20).optional().describe('外部命中条数，默认 8'),
    include_http: z.boolean().optional().describe('是否启用外部检索端点（默认 true；未配置则自动 skipped）'),
    exclude_book_id: z.string().optional().describe('跨书检索要排除的书，默认即当前书'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/supplements/search`, {
  query: args.query,
  top_k: args.top_k,
  include_http: args.include_http,
  exclude_book_id: args.exclude_book_id,
})));
server.registerTool('add_supplement', {
  title: '新增补充卡（P5/来源强制）',
  description: '落库一张 supplement 卡。source.title 必填（无来源直接 400 拒绝，D5 铁律），' +
    'quote 建议直接取 search_supplement 返回的 anchors[].quote_short（≤30 字），' +
    '用整段长引文会触发单页密度门 DENSITY_EXCEEDED；note 写「补充要点」。' +
    '本工具无 level 字段（level 仅 type=dot 适用）。',
  inputSchema: {
    book_id: z.string().describe('书籍 ID'),
    quote: z.string().min(1).max(60).describe('触发位置引文（建议取 anchors[].quote_short，≤30 字）'),
    page: z.number().int().positive().optional().describe('引文所在页（跨页可省略，由锚定解析）'),
    note: z.string().min(1).describe('补充内容：精炼要点，末尾标注出处'),
    source: z
      .object({
      title: z.string().min(1).describe('外部资料来源书名/资料名（必填）'),
      page: z.union([z.number(), z.string()]).optional().describe('来源页码'),
    })
      .describe('来源（必填）'),
    status: z.enum(['pending', 'accepted', 'rejected']).optional().describe('默认 pending，待人工审阅'),
    occurrence: z.number().int().min(1).optional().describe('引文第几次出现（默认 1）'),
  },
}, async (args) => run(() => call('POST', `/books/${encodeURIComponent(args.book_id)}/supplements`, {
  quote: args.quote,
  page: args.page,
  note: args.note,
  source: args.source,
  status: args.status,
  occurrence: args.occurrence,
})));
/* ---------------- P6 独立笔记本（D14）：存引用不存副本 ---------------- */

server.registerTool('list_notebooks', {
  title: '列独立笔记本',
  description: '列出顶层 notebooks/ 下的独立笔记本（跨书共享，不挂在某一本书下），返回 id/title/block_count/ref_count/updated_at，按更新时间倒序。',
  inputSchema: {},
}, async () => run(() => call('GET', '/notebooks')));

server.registerTool('create_notebook', {
  title: '新建独立笔记本',
  description:
    '建一本笔记本。blocks 与 template 二选一（blocks 优先），都省略则建空本（常见用法：先建本、再用 update_notebook 写内容）。' +
    'template 可选 outline（考点大纲）/mistakes（错题本）/compare（易混对比），仅铺骨架不写内容。' +
    '块模型与活页纸一致（p/heading/list/task/table/quote/code/image/audio/embed/latex），额外支持 ref 块；' +
    'ref 块形如 {type:"ref", ref:{kind:"annotation"|"sheet"|"sheet_block", id}}；ref 目标必须当前存在，否则整体 422 拒绝并返回 missing 明细。',
  inputSchema: {
    title: z.string().min(1).max(60).describe('笔记本名'),
    id: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/)
      .optional()
      .describe('自定义 id（字母数字下划线连字符）；省略则自动生成 nb_<日期>_<4位hex>'),
    blocks: z.array(z.record(z.string(), z.unknown())).optional().describe('初始块数组'),
    template: z.enum(['outline', 'mistakes', 'compare']).optional().describe('内置骨架模板'),
  },
}, async (args) =>
  run(() =>
    call('POST', '/notebooks', {
      title: args.title,
      id: args.id,
      blocks: args.blocks,
      template: args.template,
    }),
  ),
);

server.registerTool('get_notebook', {
  title: '读独立笔记本',
  description:
    '读回一本笔记本，默认附带每个 ref 块的实时快照 refs[blockId]（status=ok 含 label/text/source/jump，' +
    'status=invalid 表示源已删或块不存在，前端渲染「已失效」占位）以及失效块清单 invalid_refs。' +
    'resolve=false 可跳过解析只看原始块。快照里 jump 含 book_id/page(+annotation_id|sheet_id|block_id)，用于跳回原文。',
  inputSchema: {
    notebook_id: z.string().describe('笔记本 ID'),
    resolve: z.boolean().optional().describe('是否解析引用，默认 true'),
  },
}, async (args) =>
  run(() =>
    call(
      'GET',
      `/notebooks/${encodeURIComponent(args.notebook_id)}${qs({ resolve: args.resolve === false ? '0' : undefined })}`,
    ),
  ),
);

server.registerTool('update_notebook', {
  title: '更新独立笔记本',
  description:
    '整文档替换式更新：传 blocks 即整体覆盖原块数组（不做块级 diff，只传部分块会丢失其余块）；只传 title 则仅改名。' +
    'ref 块提交前由服务端校验目标存在，目标已失效会 422 拒绝（避免新造死引用）。改完返回最新块与 refs 快照。',
  inputSchema: {
    notebook_id: z.string().describe('笔记本 ID'),
    title: z.string().min(1).max(60).optional().describe('新本名'),
    blocks: z.array(z.record(z.string(), z.unknown())).optional().describe('新块数组（整体替换）'),
  },
}, async (args) =>
  run(() =>
    call('PATCH', `/notebooks/${encodeURIComponent(args.notebook_id)}`, {
      title: args.title,
      blocks: args.blocks,
    }),
  ),
);

server.registerTool('export_notebook_markdown', {
  title: '导出笔记本 Markdown',
  description:
    '把笔记本导出为 Markdown：ref 块就地展开成引文 + 出处行（源已删则渲染失效占位并保留原始 ref 信息）。' +
    '文件落盘到 notebooks/<id>/exports/<id>-<时间戳>.md，返回 {path, markdown, block_count, ref_count, invalid_ref_count}。',
  inputSchema: {
    notebook_id: z.string().describe('笔记本 ID'),
  },
}, async (args) => run(() => call('GET', `/notebooks/${encodeURIComponent(args.notebook_id)}/export`)));

/* ---------------- P7 书架管理体系（D15）：9 个工具 ---------------- */

server.registerTool('list_library', {
  title: '书架总览',
  description:
    '统一书架清单：书与独立笔记本合并为卡片（item_id 形如 book:xxx / notebook:xxx），带分组、标签、置顶、归档与轻量徽标。' +
    '排序：置顶 → 组内 order → updated_at 倒序。回收站中的条目默认不出现。',
  inputSchema: {
    group: z.string().optional().describe('按分组过滤（可传组 ID 或组名）'),
    tag: z.string().optional().describe('按标签过滤'),
    kind: z.enum(['book', 'notebook']).optional().describe('只看书或只看笔记本'),
    archived: z.boolean().optional().describe('true 时结果包含已归档条目，默认不含'),
    q: z.string().optional().describe('在标题与标签内做包含匹配'),
    resolve_refs: z.boolean().optional().describe('true 时解析笔记本引用并预警失效（较慢）'),
    limit: z.number().int().positive().optional().describe('分页大小，默认全量（上限 200）'),
    offset: z.number().int().nonnegative().optional().describe('分页偏移'),
  },
}, async (args) =>
  run(() =>
    call('GET', `/library${qs({
      group: args.group,
      tag: args.tag,
      kind: args.kind,
      archived: args.archived === true,
      q: args.q,
      resolve_refs: args.resolve_refs === true,
      limit: args.limit,
      offset: args.offset,
    })}`),
  ),
);

/* ---- 分组增删改：不必再靠 update_item_meta 隐式建组，可显式重命名/删组 ---- */

server.registerTool('create_group', {
  title: '新建分组',
  description:
    '显式新建一个书架分组（此前只能靠 update_item_meta 的 group 字段隐式建组）。' +
    '同名幂等：已存在则复用并返回 existed=true，不会产生重复分组。只动索引，不动任何文件。',
  inputSchema: {
    name: z.string().min(1).max(40).describe('分组名（≤40 字，自动去首尾空白）'),
  },
}, async (args) => run(() => call('POST', '/library/groups', { name: args.name })));

server.registerTool('rename_group', {
  title: '重命名分组',
  description:
    '只改分组名，组 id 不变 → 组内条目归属自动跟随，无需逐条改。' +
    '若新名与其它分组重名返回 409（合并分组是独立动作，不允许靠改名静默完成）。',
  inputSchema: {
    group_ref: z.string().min(1).describe('分组引用：组 ID 或当前组名'),
    name: z.string().min(1).max(40).describe('新组名'),
  },
}, async (args) =>
  run(() =>
    call('PATCH', `/library/groups/${encodeURIComponent(args.group_ref)}`, { name: args.name }),
  ));

server.registerTool('delete_group', {
  title: '删除分组',
  description:
    '删除分组本身，组内条目文件一律保留，只调整索引归属：' +
    "mode='unassign'（默认）条目退回未分组；mode='move' 整批迁到 target 指定分组（target 必须已存在，需先 create_group）。" +
    '返回 moved 表示受影响条目数。',
  inputSchema: {
    group_ref: z.string().min(1).describe('分组引用：组 ID 或组名'),
    mode: z.enum(['unassign', 'move']).optional().describe("默认 unassign（退回未分组）；move 需同时给 target"),
    target: z.string().optional().describe('mode=move 时的目标分组 ID 或名称（必须已存在）'),
  },
}, async (args) =>
  run(() =>
    call('DELETE', `/library/groups/${encodeURIComponent(args.group_ref)}${qs({
      mode: args.mode,
      target: args.target,
    })}`),
  ),
);

server.registerTool('update_item_meta', {
  title: '更新书架元数据',
  description:
    '只改索引层元数据，不动任何文件：显示名 title、分组 group（不存在则按名自动建组）、标签 tags、置顶 pinned、组内排序 order、归档 archived。' +
    '返回变更前后差异项。',
  inputSchema: {
    item_id: z.string().describe('书架条目 ID：book:<book_id> 或 notebook:<nb_id>'),
    title: z.string().min(1).max(80).optional().describe('显示名（可与源标题不同）'),
    group: z.string().nullable().optional().describe('组 ID 或组名；null 表示移出分组'),
    tags: z.array(z.string()).optional().describe('标签数组（整体替换）'),
    pinned: z.boolean().optional().describe('是否置顶'),
    order: z.number().optional().describe('组内排序值，越小越靠前'),
    archived: z.boolean().optional().describe('是否归档'),
  },
}, async (args) => {
  const { item_id, ...patch } = args;
  return run(() => call('PATCH', `/library/items/${encodeURIComponent(item_id)}`, patch));
});

server.registerTool('archive_item', {
  title: '归档 / 取消归档',
  description: '归档只是索引标记（默认列表不再展示），条目文件原地保留、仍可被全局检索命中（需 include_archived）。',
  inputSchema: {
    item_id: z.string().describe('书架条目 ID：book:<book_id> 或 notebook:<nb_id>'),
    archived: z.boolean().optional().describe('默认 true（归档）；false 表示取消归档'),
  },
}, async (args) =>
  run(() =>
    call('POST', `/library/items/${encodeURIComponent(args.item_id)}/archive`, {
      archived: args.archived !== false,
    }),
  ),
);

server.registerTool('delete_item', {
  title: '删除条目（默认进回收站）',
  description:
    '默认软删除：整目录移入 trash/<kind>/，可随时 restore 还原。' +
    'purge=true 为物理删除且不可恢复，必须同时传 confirm="DELETE" 才会执行。',
  inputSchema: {
    item_id: z.string().describe('书架条目 ID：book:<book_id> 或 notebook:<nb_id>'),
    purge: z.boolean().optional().describe('true = 物理删除（不可恢复），默认 false 走回收站'),
    confirm: z.string().optional().describe('purge=true 时必填 "DELETE" 作为二次确认口令'),
  },
}, async (args) =>
  run(() =>
    call('DELETE', `/library/items/${encodeURIComponent(args.item_id)}${qs({
      purge: args.purge === true,
      confirm: args.confirm,
    })}`),
  ),
);

server.registerTool('library_stats', {
  title: '书架统计',
  description:
    '不传 item_id：全局概览（书/笔记本数、标注总数、块数、引用数、分组/标签/归档/回收站计数）。' +
    '传 item_id：单条深度统计（书 = 标注数/覆盖页/活页纸数；笔记本 = 块类型分布/引用与失效数/任务完成度/字数）。',
  inputSchema: {
    item_id: z.string().optional().describe('可选，书架条目 ID；省略则返回全局概览'),
  },
}, async (args) => run(() => call('GET', `/library/stats${qs({ item_id: args.item_id })}`)));

server.registerTool('global_search', {
  title: '全局检索（跨书 + 笔记本 + 旁批）',
  description:
    '一次检索三类来源：书内正文（返回 page/char_start 可直接跳转）、独立笔记本块（返回 block_id）、旁批 note/quote（返回 annotation_id）。' +
    '每条目最多 per_item 条命中，汇总上限 limit。',
  inputSchema: {
    query: z.string().min(1).describe('检索词'),
    scope: z.enum(['all', 'book', 'notebook', 'annotation']).optional().describe('限定来源，默认 all'),
    kind: z.enum(['book', 'notebook']).optional().describe('限定条目类型'),
    per_item: z.number().int().positive().optional().describe('每个条目最多返回几条命中，默认 3（上限 20）'),
    limit: z.number().int().positive().optional().describe('汇总上限，默认 50（上限 200）'),
    include_archived: z.boolean().optional().describe('是否检索已归档条目，默认 false'),
  },
}, async (args) =>
  run(() =>
    call('GET', `/library/search${qs({
      q: args.query,
      scope: args.scope ?? 'all',
      kind: args.kind,
      per_item: args.per_item,
      limit: args.limit,
      include_archived: args.include_archived === true,
    })}`),
  ),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[shugu-adapter] ready (daemon: ${DAEMON})`);
}
main().catch((err) => {
  console.error('[shugu-adapter] 启动失败:', err);
  process.exit(1);
});
