/** 标注存储：Daemon 独占写入 + 原子写 + 进程内写锁（DESIGN.md §7.2/§7.3） */
import path from 'node:path';
import { resolveQuote } from './anchoring.js';
import { bookDir, exists, listDirs, readJson, writeJsonAtomic, Mutex } from './store.js';
import { ApiError, ERROR_CODES } from './types.js';
import {
  colorToHex,
  computeCharStyle,
  levelFromSize,
  normalizeDotColor,
  normalizeDotStyle,
  styleFromLevel,
  withDotStyleDefaults,
} from './dotstyle.js';
import {
  STICKER_TEXT_MAX,
  STICKER_TEXT_SUGGEST,
  assertStickerCount,
  assertUnmentionedWording,
  checkUnmentionedWording,
  effectiveBoxStyle,
  ensureTeachingDefaults,
  looseRect,
  makeStickerId,
  normalizeBoxStyle,
  normalizeRect,
  normalizeStickerInput,
  normalizeTeaching,
  resolveStickerTone,
} from './teaching.js';
import type {
  AnchorSegment,
  Annotation,
  AnnotationFilter,
  AnnotationInput,
  AnnotationSticker,
  AnnotationsFile,
  BBox,
  BoxStyle,
  DensityGateState,
  DensityReport,
  DotStyle,
  DotShape,
  DotSizeLevel,
  PageDensity,
  RestyleFilter,
  RestyleInput,
  RestyleResult,
  ResolvedAnchor,
  ReviewInput,
  StickerSource,
  StickerTone,
  TeachingLevel,
  TextMap,
} from './types.js';
import { DEFAULT_DENSITY_GATE, resolveDensityGate } from './settings.js';
import {
  collectAnnotationBoxes,
  collectPinnedBoxes,
  pageLayoutSource,
  placeStickers,
  unionBoxes,
} from './stickers.js';
import type { PlaceContext } from './stickers.js';
import type { BookService } from './books.js';

const VALID_TYPES = new Set([
  'dot',
  'highlight',
  'underline',
  'wavy',
  'strike',
  'margin-note',
  'symbol',
  'bracket',
  'supplement',
  // 教学程度标注（spec-teaching-level-mark §2 D1）：框，默认字符锚定 + 外扩边距
  'box',
]);
const VALID_MODES = new Set(['self-study', 'lecture', 'exam', 'supplement']);
const VALID_STATUS = new Set(['pending', 'accepted', 'rejected']);
const VALID_SYMBOLS = new Set(['?', '!', '△', '★']);
/** 贴纸语气（spec §5.1）：与 teaching 四态 + plain 一一对应，供改色/改语义时校验 */
const VALID_STICKER_TONES = new Set(['core', 'familiar', 'skip', 'unmentioned', 'plain']);

const NOTE_SOFT_LIMIT = 80; // D12 旁批 ≤80 字（软约束，超限只提示不拒绝）
const NOTE_HARD_LIMIT = 500;

/* ---------------- P3 密度闸门（DESIGN §10.4 硬规则） ----------------
 *  - 每页覆盖率（标注覆盖字符并集 / 本页字符数）≤ maxRatio，默认 20%
 *  - 每页标注条数 ≤ 10（跨页标注在每页各计一次）
 *  - 每页 L3 打点 ≤ 3
 * 三项均可被环境变量覆盖，便于隔离测试；闸门只在「新增」时拦截，
 * 已入库的历史标注不追溯删改。
 */
const PAGE_MAX_MARKS = Number(process.env.SHUGU_PAGE_MAX_MARKS ?? 10);
const PAGE_MAX_L3 = Number(process.env.SHUGU_PAGE_MAX_L3 ?? 3);
const DENSITY_MAX_RATIO = Number(process.env.SHUGU_DENSITY_MAX_RATIO ?? 0.2);

/** 合并区间求并集长度（char 偏移为全局 canonical 坐标） */
function unionLength(ranges: Array<[number, number]>): number {
  const valid = ranges
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  if (!valid.length) return 0;
  let total = 0;
  let [cs, ce] = valid[0];
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i];
    if (s <= ce) ce = Math.max(ce, e);
    else {
      total += ce - cs;
      cs = s;
      ce = e;
    }
  }
  return total + (ce - cs);
}

/**
 * 计算一份标注集合的整本密度报告（纯函数，无 IO）。
 * 传入的 annotations 应是「合并后」的全量集合，用于新增前闸门预检。
 */
export function computeDensity(
  bookId: string,
  textmap: TextMap,
  annotations: Annotation[],
  opts: { maxRatio?: number; pageMaxMarks?: number; pageMaxL3?: number; gate?: DensityGateState } = {},
): DensityReport {
  const maxRatio = opts.maxRatio ?? DENSITY_MAX_RATIO;
  const pageMaxMarks = opts.pageMaxMarks ?? PAGE_MAX_MARKS;
  const pageMaxL3 = opts.pageMaxL3 ?? PAGE_MAX_L3;
  const gate = opts.gate ?? { mode: DEFAULT_DENSITY_GATE, source: 'default' as const };

  // 页字符数：canonical 文本按行拼接、行间无分隔符，故等于各行长度之和
  const pageCharCount = new Map<number, number>();
  for (const p of textmap.pages) {
    pageCharCount.set(p.page, (p.lines ?? []).reduce((n, l) => n + (l.text?.length ?? 0), 0));
  }

  const rangesByPage = new Map<number, Array<[number, number]>>();
  const marksByPage = new Map<number, number>();
  const l3ByPage = new Map<number, number>();

  for (const ann of annotations) {
    const a = ann?.anchor;
    if (!a) continue;
    // 自由矩形锚（loose）：只贡献「每页条数」，不贡献字符覆盖率（本身无字符区间）。
    // 把该页登记到 rangesByPage 的空数组，保证后续 page 循环里仍会产出这一页的报告。
    if (looseRect(ann)) {
      const loosePage = Number(a.page);
      if (Number.isFinite(loosePage)) {
        marksByPage.set(loosePage, (marksByPage.get(loosePage) ?? 0) + 1);
        if (!rangesByPage.has(loosePage)) rangesByPage.set(loosePage, []);
        if (ann.type === 'dot' && (ann.level ?? 2) === 3) {
          l3ByPage.set(loosePage, (l3ByPage.get(loosePage) ?? 0) + 1);
        }
      }
      continue;
    }
    const spans = a.spans?.length
      ? a.spans
      : [{ page: a.page, char_start: a.char_start, char_end: a.char_end } as AnchorSegment];
    const pages = new Set<number>();
    for (const seg of spans) {
      const page = Number(seg.page);
      if (!Number.isFinite(page)) continue;
      pages.add(page);
      const list = rangesByPage.get(page) ?? [];
      list.push([Number(seg.char_start), Number(seg.char_end)]);
      rangesByPage.set(page, list);
    }
    for (const page of pages) {
      marksByPage.set(page, (marksByPage.get(page) ?? 0) + 1);
      if (ann.type === 'dot' && (ann.level ?? 2) === 3) {
        l3ByPage.set(page, (l3ByPage.get(page) ?? 0) + 1);
      }
    }
  }

  const pages: PageDensity[] = [];
  for (const page of Array.from(rangesByPage.keys()).sort((x, y) => x - y)) {
    const charCount = pageCharCount.get(page) ?? 0;
    const covered = unionLength(rangesByPage.get(page) ?? []);
    const ratio = charCount ? Number((covered / charCount).toFixed(4)) : 0;
    const marks = marksByPage.get(page) ?? 0;
    const l3 = l3ByPage.get(page) ?? 0;
    const violations: string[] = [];
    if (charCount && ratio > maxRatio) violations.push(`ratio=${ratio.toFixed(4)}>${maxRatio}`);
    if (marks > pageMaxMarks) violations.push(`marks=${marks}>${pageMaxMarks}`);
    if (l3 > pageMaxL3) violations.push(`l3=${l3}>${pageMaxL3}`);
    pages.push({ page, char_count: charCount, covered_chars: covered, ratio, marks, l3, violations });
  }

  const maxRatioActual = pages.reduce((m, p) => Math.max(m, p.ratio), 0);
  return {
    book_id: bookId,
    max_ratio: maxRatio,
    page_max_marks: pageMaxMarks,
    page_max_l3: pageMaxL3,
    pages,
    max_ratio_actual: maxRatioActual,
    violation_count: pages.filter((p) => p.violations.length).length,
    ok: pages.every((p) => !p.violations.length),
    gate_mode: gate.mode,
    gate_source: gate.source,
  };
}

/**
 * 密度闸门判定（spec §7.2 / §7.4）。
 * 返回 null 表示「本次写入不拦截」，调用方应零成本跳过后续 merge 计算；
 * 返回报告表示按旧口径拦截（report.ok=false 即拒绝）。
 *
 * 豁免语义：
 *  - off           一律不拦（默认）
 *  - teaching-only 仅当本条候选自带教学程度（teaching 有值或 type=box）时不拦
 *  - all           全部拦截（旧行为）
 */
export function densityGateResult(
  bookId: string,
  textmap: TextMap,
  existing: Annotation[],
  candidate: Annotation,
  gate: DensityGateState,
): DensityReport | null {
  if (gate.mode === 'off') return null;
  if (gate.mode === 'teaching-only') {
    const hasTeachingLevel = candidate?.teaching !== undefined && candidate?.teaching !== null;
    const isTeachingBox = candidate?.type === 'box';
    if (hasTeachingLevel || isTeachingBox) return null;
  }
  return computeDensity(bookId, textmap, [...existing, candidate], { gate });
}


export interface AddResult {
  annotation?: Annotation;
  ok: boolean;
  warning?: string;
  ambiguous?: boolean;
  candidates?: unknown;
  error?: { code: string; message: string; details?: unknown };
}

export interface UpdatePatch {
  note?: string | null;
  status?: string;
  level?: number;
  symbol?: string;
  mode?: string;
  source?: { title: string; page?: number | string } | null;
  /** 打点视觉语法：按字段浅合并到现有 style（仅 type=dot） */
  style?: DotStyle;
  /** 教学程度四态；传 null 表示清除标注程度（回到「未标注」语义） */
  teaching?: TeachingLevel | null;
  /** 框视觉样式（仅 type=box）：按字段浅合并；传 null 清除，回落 teaching 派生 */
  box_style?: BoxStyle | null;
  /** 贴纸全量替换（0~8 张）；传 [] 清空。细粒度增删改用贴纸 CRUD 工具 */
  stickers?: unknown[];
  /** 切自由矩形锚：true 需同时给 rect；false 清空 rect 回到字符锚定（仅 type=box） */
  loose?: boolean;
  /** 自由矩形 [x0,y0,x1,y1]（PDF point），仅 loose=true 时有效 */
  rect?: [number, number, number, number] | null;
  /** 乐观并发前置条件：与库中 rev 不一致即 409 STALE_WRITE */
  if_rev?: number;
}

function nowIso(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function makeId(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
    d.getMinutes(),
  )}${pad(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `ann_${stamp}_${rand}`;
}

/** 旧数据（B 方案前无 spans）读取时补全，纯内存归一化，不改写盘内文件 */
function ensureAnchorSpans(ann: Annotation): void {
  const a = ann?.anchor as (ResolvedAnchor & { spans?: AnchorSegment[] }) | undefined;
  if (!a) return;
  // 自由矩形锚（loose）没有字符段概念：伪造 spans 会让密度计算与渲染误判为「覆盖了 0 字」，
  // 因此提前返回，页码由 anchor.page 决定（见 anchorPages 的 loose 分支）。
  if (a.loose === true || (ann as Annotation).loose === true) {
    // loose 锚不构造字符段：页码只认 anchor.page，缺失则留空（不猜测），
    // 由 anchorPages() 的 loose 分支与写入链路（P2）保证 page 必填。
    a.spans = [];
    a.spans_pages = false;
    a.pages = typeof a.page === 'number' ? [a.page] : [];
    return;
  }
  if (!Array.isArray(a.spans) || !a.spans.length) {
    a.spans = [
      {
        page: a.page,
        char_start: a.char_start,
        char_end: a.char_end,
        quote: a.quote,
        bboxes: a.bboxes ?? [],
        line_bboxes: a.line_bboxes ?? [],
      },
    ];
  }
  if (!Array.isArray(a.pages) || !a.pages.length) {
    a.pages = Array.from(new Set(a.spans.map((s) => s.page)));
  }
  if (typeof a.spans_pages !== 'boolean') a.spans_pages = a.spans.length > 1;
}

/** 剔除派生字段（charSizes / charColors 只用于读取态，禁止落盘） */
export function stripRuntimeStyle(style: DotStyle | undefined): DotStyle | undefined {
  if (!style) return undefined;
  const { charSizes, charColors, ...rest } = style;
  void charSizes;
  void charColors;
  return Object.keys(rest).length ? rest : undefined;
}

/** 标注的「有效基础样式」：有 style 用 style，无 style 按 level 回退（D16） */
export function effectiveDotStyle(ann: Annotation): { color: string; shape: DotShape; size: DotSizeLevel; graded: boolean } {
  const has = ann.style && Object.keys(stripRuntimeStyle(ann.style) ?? {}).length > 0;
  return has ? withDotStyleDefaults(ann.style) : styleFromLevel(ann.level);
}

/**
 * 读取态派生：把逐字符尺寸/颜色算好挂在克隆对象上返回，绝不污染缓存对象。
 * 字符盒数量与引文实体字符数不一致时退化为「等大等色」并打 style_warning。
 */
export function withRuntimeStyle(ann: Annotation): Annotation {
  // box（教学程度框）：API 侧统一给出「可渲染的最终描边」，
  // 显式 box_style 优先，缺省项由 teaching 派生（spec §3 的 deriveTeachingVisual 优先级），
  // 并用 box_style_derived 标记本次是否发生过派生，方便调用方区分「用户显式设定」与「默认视觉」。
  if (ann.type === 'box') {
    const explicit = ann.box_style ?? {};
    const eff = effectiveBoxStyle(ann);
    const merged: BoxStyle = {
      stroke_color: eff.stroke_color,
      stroke_width: eff.stroke_width,
      dash: eff.dash,
      pad: eff.pad,
      ...(eff.fill ? { fill: eff.fill } : {}),
    };
    const derived = Object.keys(explicit).length === 0;
    return { ...ann, box_style: merged, box_style_derived: derived };
  }
  if ((ann.type ?? 'dot') !== 'dot') return ann;
  const base = effectiveDotStyle(ann);
  const clone: Annotation = { ...ann, style: { ...base } };
  const seq = Array.from(String(ann.anchor?.quote ?? '').replace(/[\r\n]/g, ''));
  if (!seq.length) return clone;
  const boxes = ann.anchor?.bboxes ?? [];
  if (boxes.length && boxes.length !== seq.length) {
    const flat = computeCharStyle(seq.join(''), { ...base, graded: false });
    clone.style = { ...base, charSizes: flat.charSizes, charColors: flat.charColors };
    clone.style_warning = `charSeqMismatch(bboxes=${boxes.length},chars=${seq.length})`;
    return clone;
  }
  const computed = computeCharStyle(seq.join(''), base);
  clone.style = { ...base, charSizes: computed.charSizes, charColors: computed.charColors };
  return clone;
}

/** 标注覆盖的页码：跨页标注在每一相关页都显示 */
export function anchorPages(ann: Annotation): number[] {
  // 自由矩形锚（spec §12.3）：只认 rect 所在页，不查 textmap、不查 spans
  if (looseRect(ann)) {
    const page = Number(ann?.anchor?.page);
    return Number.isFinite(page) ? [page] : [];
  }
  const a = ann?.anchor;
  if (!a) return [];
  if (Array.isArray(a.pages) && a.pages.length) return a.pages;
  if (Array.isArray(a.spans) && a.spans.length) return Array.from(new Set(a.spans.map((s) => s.page)));
  return typeof a.page === 'number' ? [a.page] : [];
}

/** 取标注在指定页的字符盒（跨页时必须只画本页段，坐标系不可混用） */
export function anchorBoxesOnPage(ann: Annotation, page: number): BBox[] {
  // 自由矩形锚：整个 rect 即一个盒，页码不匹配则不返回
  const rect = looseRect(ann);
  if (rect) return Number(ann?.anchor?.page) === Number(page) ? [rect] : [];
  const a = ann?.anchor;
  if (!a) return [];
  const seg = (a.spans ?? []).find((s) => s.page === Number(page));
  if (seg) return seg.bboxes;
  return Number(a.page) === Number(page) ? a.bboxes ?? [] : [];
}

/** 当前 annotations.json 数据版本：2 = 引入 box/teaching/stickers/loose-rect（spec §12.2） */
export const CURRENT_ANNOTATIONS_VERSION = 2;

/**
 * annotations.json 结构迁移（spec §12）。
 * 只做「补字段 + 版本号升级」，绝不删除或重写未知字段，保证降级时不丢数据。
 * 返回 migrated=true 表示发生过结构变化（调用方可在下次写盘时自然落新版）。
 */
export function migrateAnnotationsFile(
  raw: unknown,
  bookId: string,
): { data: AnnotationsFile; migrated: boolean; from: number } {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<AnnotationsFile>;
  const from = Number(src.version ?? 1) || 1;
  const data: AnnotationsFile = {
    ...(src as AnnotationsFile),
    version: CURRENT_ANNOTATIONS_VERSION,
    book_id: typeof src.book_id === 'string' && src.book_id ? src.book_id : bookId,
    updated_at: typeof src.updated_at === 'string' && src.updated_at ? src.updated_at : nowIso(),
    annotations: Array.isArray(src.annotations) ? (src.annotations as Annotation[]) : [],
  };
  let structureChanged = false;
  for (const ann of data.annotations) {
    ensureAnchorSpans(ann);
    if (ensureTeachingDefaults(ann)) structureChanged = true;
  }
  return { data, migrated: from < CURRENT_ANNOTATIONS_VERSION || structureChanged, from };
}

export class AnnotationStore {
  private mutex = new Mutex();
  private cache = new Map<string, AnnotationsFile>();
  private idToBook = new Map<string, string>();
  /** stickerId → bookId，仅作反查加速；真实归属仍以磁盘数据为准 */
  private stickerToBook = new Map<string, string>();

  constructor(private books: BookService) {}

  private file(bookId: string): string {
    return path.join(bookDir(bookId), 'annotations.json');
  }

  async load(bookId: string): Promise<AnnotationsFile> {
    const cached = this.cache.get(bookId);
    if (cached) return cached;
    const file = this.file(bookId);
    let data: AnnotationsFile;
    if (await exists(file)) {
      // 读到旧版本时在内存里升级到 v2，不回写原文件（写盘只发生在业务写入时）
      data = migrateAnnotationsFile(await readJson<unknown>(file), bookId).data;
    } else {
      data = {
        version: CURRENT_ANNOTATIONS_VERSION,
        book_id: bookId,
        updated_at: nowIso(),
        annotations: [],
      };
    }
    this.cache.set(bookId, data);
    for (const ann of data.annotations) {
      this.idToBook.set(ann.id, bookId);
    }
    return data;
  }

  async list(bookId: string, filter: AnnotationFilter = {}): Promise<Record<string, unknown>> {
    const data = await this.load(bookId);
    let items = data.annotations;
    if (filter.status) items = items.filter((a) => a.status === filter.status);
    if (filter.mode) items = items.filter((a) => a.mode === filter.mode);
    if (filter.type) items = items.filter((a) => a.type === filter.type);
    if (filter.teaching) {
      const want = filter.teaching;
      // 'unlabeled' 与具体四态互斥：前者挑未标，后者精确匹配
      items = items.filter((a) => (want === 'unlabeled' ? !a.teaching : a.teaching === want));
    }
    if (typeof filter.page === 'number') {
      const page = filter.page;
      items = items.filter((a) => anchorPages(a).includes(page));
    }
    const stats = this.computeStats(items);
    return { book_id: bookId, total: items.length, stats, annotations: items.map(withRuntimeStyle) };
  }

  async add(bookId: string, input: AnnotationInput): Promise<AddResult> {
    const result = await this.addMany(bookId, [input]);
    return result.results[0];
  }

  async addMany(
    bookId: string,
    inputs: AnnotationInput[],
    opts: { dryRun?: boolean; skipDensityGate?: boolean } = {},
  ): Promise<{ book_id: string; results: AddResult[]; density?: DensityReport; dry_run: boolean }> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'annotations 不能为空', 400);
    }
    const { textmap, index } = await this.books.getBook(bookId);
    const dryRun = opts.dryRun === true;
    // 闸门配置在整批内解析一次：避免逐条读盘，同时保证本批内模式一致
    const gate = await resolveDensityGate();

    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const results: AddResult[] = [];
      const created: Annotation[] = [];

      for (const input of inputs) {
        try {
          const built = this.buildAnnotation(bookId, input, textmap, index);
          const annotation = built.annotation;

          // 密度闸门：只在新增时拦截，用「已有 + 本批已接收 + 本条」预测。
          // gate.mode=off（默认）时 densityGateResult 直接返回 null，零成本跳过合并计算。
          if (!opts.skipDensityGate) {
            const report = densityGateResult(bookId, textmap, [...data.annotations, ...created], annotation, gate);
            if (report) {
              const touched = anchorPages(annotation);
              const bad = report.pages.filter((p) => touched.includes(p.page) && p.violations.length);
              if (bad.length) {
                results.push({
                  ok: false,
                  error: {
                    code: ERROR_CODES.DENSITY_EXCEEDED,
                    message:
                      '密度超限，本条未写入：' +
                      bad.map((p) => `P${p.page} ${p.violations.join('/')}`).join('；') +
                      `（上限 覆盖率${(report.max_ratio * 100).toFixed(0)}% / 每页${report.page_max_marks}条 / L3每页${report.page_max_l3}；闸门=${report.gate_mode}/${report.gate_source}）`,
                    details: {
                      pages: bad,
                      limits: {
                        max_ratio: report.max_ratio,
                        page_max_marks: report.page_max_marks,
                        page_max_l3: report.page_max_l3,
                      },
                      gate_mode: report.gate_mode,
                      gate_source: report.gate_source,
                    },
                  },
                });
                continue;
              }
            }
          }

          created.push(annotation);

          const res: AddResult = { ok: true, annotation: withRuntimeStyle(annotation) };
          const warnings: string[] = [];
          if (annotation.note && annotation.note.length > NOTE_SOFT_LIMIT) {
            warnings.push(`注文字数 ${annotation.note.length} 超过 D12 建议上限 ${NOTE_SOFT_LIMIT} 字（已保存）`);
          }
          if (built.ambiguous) {
            res.ambiguous = true;
            res.candidates = built.candidates;
            warnings.push(built.warning ?? 'quote 多处命中，已取第一处，如需其它位置请传 page + occurrence');
          } else if (built.warning) {
            warnings.push(built.warning);
          }
          if (warnings.length) res.warning = warnings.join('；');
          results.push(res);
        } catch (err) {
          const e = err as ApiError;
          results.push({
            ok: false,
            error: {
              code: e.code ?? 'INTERNAL_ERROR',
              message: e.message ?? String(err),
              details: e.details,
            },
          });
        }
      }

      if (created.length && !dryRun) {
        data.annotations.push(...created);
        data.updated_at = nowIso();
        await writeJsonAtomic(this.file(bookId), data);
        for (const a of created) this.idToBook.set(a.id, bookId);
        this.cache.set(bookId, data);
      }

      // dry-run 时 also 回一份「假如全部写入」的密度报告，供 Agent 自检
      const density = computeDensity(
        bookId,
        textmap,
        dryRun ? [...data.annotations, ...created] : data.annotations,
        { gate },
      );
      return { book_id: bookId, results, density, dry_run: dryRun, gate };
    });
  }


  private buildAnnotation(
    bookId: string,
    input: AnnotationInput,
    textmap: Awaited<ReturnType<BookService['getBook']>>['textmap'],
    index: Awaited<ReturnType<BookService['getBook']>>['index'],
  ): { annotation: Annotation; warning?: string; ambiguous?: boolean; candidates?: unknown } {
    if (!input || typeof input !== 'object') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '标注参数必须是对象', 400);
    }
    const type = input.type;
    if (!type || !VALID_TYPES.has(type)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法标注类型：${type}`, 400, {
        allowed: Array.from(VALID_TYPES),
      });
    }
    // 自由矩形框（spec §2 D1）：loose=true 时定位完全由 rect 决定，不接受 quote。
    // quote 仍做占位（空串），下游一律先判 looseRect() 再走字符路径。
    const isLoose = type === 'box' && input.loose === true;
    if (input.loose === true && type !== 'box') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `loose 仅适用于 type=box（当前 ${type}）`, 400);
    }
    const quote = (input.quote ?? '').trim();
    if (isLoose) {
      if (quote) {
        throw new ApiError(
          ERROR_CODES.VALIDATION_ERROR,
          'loose 框由 rect 定位，不接受 quote；请改用字符锚定的 box（不传 loose/rect）',
          400,
        );
      }
    } else if (quote.length < 2 || quote.length > 120) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'quote 长度必须在 2~120 字符之间', 400, {
        length: quote.length,
      });
    }
    const mode = input.mode ?? 'self-study';
    if (!VALID_MODES.has(mode)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 mode：${mode}`, 400, {
        allowed: Array.from(VALID_MODES),
      });
    }

    let level: 1 | 2 | 3 | undefined;
    let style: DotStyle | undefined;
    if (type === 'dot') {
      style = normalizeDotStyle(input.style, 'style');
      // D16：显式给了 style.size 又没给 level 时，level 由 size 派生
      const fallbackLevel = style?.size ? levelFromSize(style.size) : 2;
      level = (input.level ?? fallbackLevel) as 1 | 2 | 3;
      if (![1, 2, 3].includes(level)) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'level 仅支持 1|2|3', 400, { level });
      }
    } else if (input.level !== undefined) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `level 仅适用于 type=dot（当前 ${type}）`, 400);
    }

    let symbol: string | undefined;
    if (type === 'symbol') {
      symbol = input.symbol ?? '?';
      if (!VALID_SYMBOLS.has(symbol)) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `symbol 仅支持 ? ! △ ★（收到 ${symbol}）`, 400, {
          allowed: Array.from(VALID_SYMBOLS),
        });
      }
    }

    const note = input.note ?? null;
    if (note !== null && typeof note !== 'string') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'note 必须是字符串', 400);
    }
    if (note && note.length > NOTE_HARD_LIMIT) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `note 超过硬上限 ${NOTE_HARD_LIMIT} 字`, 400, {
        length: note.length,
      });
    }

    let source = input.source ?? null;
    if (type === 'supplement') {
      if (!source || typeof source !== 'object' || !source.title) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'type=supplement 必须提供 source.title（D5/AGENT.md 强制来源）', 400);
      }
    }
    if (source && !source.title) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'source.title 不能为空', 400);
    }

    const status = input.status ?? 'pending';
    if (!VALID_STATUS.has(status)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 status：${status}`, 400, {
        allowed: Array.from(VALID_STATUS),
      });
    }

    // ── 教学程度标注字段（spec-teaching-level-mark §2 / §3）─────────────────
    // teaching 与 level（打点 1|2|3）是两条相互独立的语义，禁止互相推导。
    const teaching = normalizeTeaching(input.teaching);
    const boxStyle = normalizeBoxStyle(input.box_style);
    if (boxStyle && type !== 'box') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `box_style 仅适用于 type=box（当前 ${type}）`, 400);
    }
    if (input.rect !== undefined && !isLoose) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'rect 仅用于 loose 框；字符锚定的框请用 quote', 400);
    }

    // 贴纸数量闸门先于逐张归一化，避免超量数据被部分处理
    const rawStickers = input.stickers;
    if (rawStickers !== undefined && !Array.isArray(rawStickers)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'stickers 必须是数组', 400);
    }
    if (Array.isArray(rawStickers)) assertStickerCount(rawStickers.length);

    // D2 文案闸门：教学程度为「材料未提及」时，贴纸与备注都不得写成
    // 「不用/不考/跳过」这类确定性结论——信息缺失不等于考试结论。
    if (teaching === 'unmentioned') {
      const texts: string[] = [];
      if (typeof note === 'string' && note) texts.push(note);
      if (Array.isArray(rawStickers)) {
        for (const s of rawStickers) {
          const t = (s as { text?: unknown } | null)?.text;
          if (typeof t === 'string') texts.push(t);
        }
      }
      assertUnmentionedWording(texts);
    }

    const author = input.author ?? { kind: 'agent' as const, name: 'shugu-mcp' };
    if (author && !['agent', 'human'].includes(author.kind)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 author.kind：${author.kind}`, 400);
    }

    const ts = nowIso();
    const annId = makeId();

    // 贴纸：1:N 独立实体，随标注一次性写入；tone 缺省按宿主 teaching 派生
    let stickers: AnnotationSticker[] | undefined;
    if (Array.isArray(rawStickers) && rawStickers.length) {
      const tone = resolveStickerTone(teaching);
      stickers = rawStickers.map((s) => normalizeStickerInput(s, annId, { now: ts, tone }));
    }

    let rect: BBox | undefined;
    let resolved: ReturnType<typeof resolveQuote>;
    if (isLoose) {
      const loosePage = Number(input.page);
      if (!Number.isInteger(loosePage) || loosePage < 1) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'loose 框必须提供 page（>=1）', 400);
      }
      const pageText = textmap.pages.find((p) => p.page === loosePage);
      if (!pageText) {
        throw new ApiError(ERROR_CODES.PAGE_OUT_OF_RANGE, `页码 ${loosePage} 超出范围`, 400, {
          pages: textmap.pages.length,
        });
      }
      rect = normalizeRect(input.rect, loosePage, { width: pageText.width, height: pageText.height });
      // loose 锚的形状与字符锚定一致，但字符区间为占位（-1）；
      // 任何读取方都必须先判 looseRect()，此处不用假 char 数据污染 textmap 语义。
      resolved = {
        anchor: {
          page: loosePage,
          quote: '',
          char_start: -1,
          char_end: -1,
          bboxes: [rect],
          line_bboxes: [rect],
          spans: [],
          pages: [loosePage],
          spans_pages: false,
          loose: true,
          rect,
          match: 'exact',
          score: 0,
        },
        warning: undefined,
        ambiguous: false,
        candidates: undefined,
      } as ReturnType<typeof resolveQuote>;
    } else {
      resolved = resolveQuote(index, textmap, quote, {
        page: input.page,
        occurrence: input.occurrence,
        char_start: input.char_start,
        char_end: input.char_end,
      });
    }

    const annotation: Annotation = {
      id: annId,
      book_id: bookId,
      status: status as Annotation['status'],
      type,
      level,
      ...(style ? { style } : {}),
      symbol,
      anchor: resolved.anchor,
      note: note ?? null,
      mode: mode as Annotation['mode'],
      author,
      source: source ? { title: source.title, page: source.page ?? null } : null,
      created_at: ts,
      updated_at: ts,
      rev: 1,
      ...(teaching ? { teaching } : {}),
      ...(boxStyle ? { box_style: boxStyle } : {}),
      ...(isLoose ? { loose: true, rect } : {}),
      ...(stickers && stickers.length ? { stickers } : {}),
    };
    return {
      annotation,
      warning: resolved.warning,
      ambiguous: resolved.ambiguous,
      candidates: resolved.candidates,
    };
  }

  async find(annotationId: string): Promise<{ bookId: string; ann: Annotation }> {
    const known = this.idToBook.get(annotationId);
    if (known) {
      const data = await this.load(known);
      const ann = data.annotations.find((a) => a.id === annotationId);
      if (ann) return { bookId: known, ann: withRuntimeStyle(ann) };
    }
    const ids = await listDirs(bookDir(''));
    for (const bookId of ids) {
      const data = await this.load(bookId);
      const ann = data.annotations.find((a) => a.id === annotationId);
      if (ann) {
        this.idToBook.set(annotationId, bookId);
        return { bookId, ann: withRuntimeStyle(ann) };
      }
    }
    throw new ApiError(ERROR_CODES.ANNOTATION_NOT_FOUND, `标注不存在：${annotationId}`, 404, {
      annotation_id: annotationId,
    });
  }

  /**
   * 按 stickerId 反查宿主标注（贴纸 id 全局唯一，故 HTTP 层可用 /stickers/:id 直连）。
   * 与 find() 同样先查内存映射，未命中再扫全部书目录并回填映射。
   */
  async findBySticker(
    stickerId: string,
  ): Promise<{ book_id: string; annotation_id: string; sticker: AnnotationSticker }> {
    const hit = (data: AnnotationsFile): Annotation | undefined =>
      data.annotations.find((a) => (a.stickers ?? []).some((s) => s.id === stickerId));
    const known = this.stickerToBook.get(stickerId);
    if (known) {
      const data = await this.load(known);
      const ann = hit(data);
      if (ann) {
        const sticker = AnnotationStore.findSticker(ann, stickerId);
        return { book_id: known, annotation_id: ann.id, sticker };
      }
    }
    const ids = await listDirs(bookDir(''));
    for (const bookId of ids) {
      const data = await this.load(bookId);
      const ann = hit(data);
      if (ann) {
        this.stickerToBook.set(stickerId, bookId);
        return { book_id: bookId, annotation_id: ann.id, sticker: AnnotationStore.findSticker(ann, stickerId) };
      }
    }
    throw new ApiError(ERROR_CODES.STICKER_NOT_FOUND, `贴纸不存在：${stickerId}`, 404, { sticker_id: stickerId });
  }

  async update(annotationId: string, patch: UpdatePatch): Promise<Annotation> {
    const { bookId } = await this.find(annotationId);
    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const ann = data.annotations.find((a) => a.id === annotationId);
      if (!ann) {
        throw new ApiError(ERROR_CODES.ANNOTATION_NOT_FOUND, `标注不存在：${annotationId}`, 404);
      }
      // 乐观并发（spec §16.3）：仅在调用方显式带 if_rev 时校验，保持既有调用零改动。
      // 冲突不自动合并——调用方应重新 get_annotations 后至多重试 1 次。
      if (patch.if_rev !== undefined && patch.if_rev !== null) {
        const expected = Number(patch.if_rev);
        const current = Number(ann.rev ?? 0);
        if (!Number.isFinite(expected) || expected !== current) {
          throw new ApiError(
            ERROR_CODES.STALE_WRITE,
            `标注已被其他写入更新（当前 rev=${current}，请求 if_rev=${patch.if_rev}），请重新读取后再改`,
            409,
            { annotation_id: annotationId, rev: current, if_rev: patch.if_rev },
          );
        }
      }
      if (patch.note !== undefined) {
        if (patch.note !== null && typeof patch.note !== 'string') {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'note 必须是字符串', 400);
        }
        if (patch.note && patch.note.length > NOTE_HARD_LIMIT) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `note 超过硬上限 ${NOTE_HARD_LIMIT} 字`, 400);
        }
        ann.note = patch.note;
      }
      if (patch.status !== undefined) {
        if (!VALID_STATUS.has(patch.status)) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 status：${patch.status}`, 400);
        }
        ann.status = patch.status as Annotation['status'];
      }
      if (patch.mode !== undefined) {
        if (!VALID_MODES.has(patch.mode)) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 mode：${patch.mode}`, 400);
        }
        ann.mode = patch.mode as Annotation['mode'];
      }
      if (patch.level !== undefined) {
        if (ann.type !== 'dot') {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'level 仅适用于 type=dot', 400);
        }
        if (![1, 2, 3].includes(patch.level)) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'level 仅支持 1|2|3', 400);
        }
        ann.level = patch.level as 1 | 2 | 3;
      }
      if (patch.style !== undefined) {
        if (ann.type !== 'dot') {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'style 仅适用于 type=dot', 400);
        }
        const merged = { ...effectiveDotStyle(ann), ...(normalizeDotStyle(patch.style, 'style') ?? {}) };
        ann.style = stripRuntimeStyle(normalizeDotStyle(merged, 'style'));
      }
      if (patch.symbol !== undefined) {
        if (ann.type !== 'symbol' || !VALID_SYMBOLS.has(patch.symbol)) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 symbol：${patch.symbol}`, 400);
        }
        ann.symbol = patch.symbol;
      }
      if (patch.source !== undefined) {
        if (ann.type === 'supplement' && (!patch.source || !patch.source.title)) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'supplement 必须保留来源', 400);
        }
        ann.source = patch.source ? { title: patch.source.title, page: patch.source.page ?? null } : null;
      }
      // ── 教学程度相关补丁（P1 数据层）────────────────────────────────
      // 自由矩形锚切换（spec §2 D1）：字符锚定 ⇄ 矩形锚，双向可切。
      if (patch.loose !== undefined || patch.rect !== undefined) {
        if (ann.type !== 'box') {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `loose/rect 仅适用于 type=box（当前 ${ann.type}）`, 400);
        }
        const wantLoose = patch.loose === undefined ? Boolean(looseRect(ann)) : patch.loose === true;
        if (patch.rect !== undefined && patch.rect !== null && !wantLoose) {
          throw new ApiError(
            ERROR_CODES.VALIDATION_ERROR,
            'rect 仅在 loose=true 时生效；要放弃矩形锚请单独传 loose=false',
            400,
          );
        }
        if (wantLoose) {
          const { textmap } = await this.books.getBook(bookId);
          const page = Number(ann.anchor?.page);
          const pageText = textmap.pages.find((p) => p.page === page);
          if (!pageText) {
            throw new ApiError(ERROR_CODES.PAGE_OUT_OF_RANGE, `页码 ${page} 超出范围`, 400, {
              pages: textmap.pages.length,
            });
          }
          const nextRect = normalizeRect(patch.rect ?? looseRect(ann), page, {
            width: pageText.width,
            height: pageText.height,
          });
          ann.anchor = {
            ...ann.anchor,
            bboxes: [nextRect],
            line_bboxes: [nextRect],
            loose: true,
            rect: nextRect,
          } as ResolvedAnchor;
          ann.loose = true;
          ann.rect = nextRect;
        } else {
          // 回字符锚定：必须以原有 quote 与字符区间为基准重算 bbox，
          // 纯矩形的框没有字符数据，只能新建，不能用 0 宽 bbox 假装恢复。
          const legacyQuote = ann.anchor?.quote ?? '';
          const charStart = Number(ann.anchor?.char_start);
          const charEnd = Number(ann.anchor?.char_end);
          if (legacyQuote.length < 2 || !(charStart >= 0) || !(charEnd > charStart)) {
            throw new ApiError(
              ERROR_CODES.VALIDATION_ERROR,
              '该框原以自由矩形创建，没有可回退的字符锚；请改为新建字符锚定框（传 quote）',
              400,
            );
          }
          const { textmap, index } = await this.books.getBook(bookId);
          const resolved = resolveQuote(index, textmap, legacyQuote, {
            page: Number(ann.anchor.page),
            char_start: charStart,
            char_end: charEnd,
          });
          ann.anchor = resolved.anchor;
          delete ann.anchor.loose;
          delete ann.anchor.rect;
          delete ann.loose;
          delete ann.rect;
        }
      }
      if (patch.box_style !== undefined) {
        if (ann.type !== 'box') {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `box_style 仅适用于 type=box（当前 ${ann.type}）`, 400);
        }
        if (patch.box_style === null) {
          delete ann.box_style;
        } else {
          // 浅合并：未给出的字段保留原值，便于「只改描边粗细」这类局部调整
          ann.box_style = { ...(ann.box_style ?? {}), ...(normalizeBoxStyle(patch.box_style) ?? {}) };
        }
      }
      if (patch.teaching !== undefined) {
        const nextTeaching = normalizeTeaching(patch.teaching);
        if (nextTeaching) ann.teaching = nextTeaching;
        else delete ann.teaching;
      }
      if (patch.stickers !== undefined) {
        if (!Array.isArray(patch.stickers)) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'stickers 必须是数组', 400);
        }
        assertStickerCount(patch.stickers.length);
        const tsTick = nowIso();
        const nextStickers = patch.stickers.map((s) =>
          normalizeStickerInput(s, ann.id, { now: tsTick, tone: resolveStickerTone(ann.teaching) }),
        );
        if (nextStickers.length) ann.stickers = nextStickers;
        else delete ann.stickers;
      }
      // 文案闸门在补丁全部落地后统一校验：teaching、贴纸可能分别来自两次修改
      if (ann.teaching === 'unmentioned') {
        const texts: string[] = [];
        if (ann.note) texts.push(ann.note);
        for (const s of ann.stickers ?? []) texts.push(s.text);
        assertUnmentionedWording(texts);
      }
      // 每次成功写入 rev+1，作为下一次 if_rev 比对的基准
      ann.rev = Number(ann.rev ?? 0) + 1;
      ann.updated_at = nowIso();
      data.updated_at = ann.updated_at;
      await writeJsonAtomic(this.file(bookId), data);
      this.cache.set(bookId, data);
      return withRuntimeStyle(ann);
    });
  }

  // ══════════════════════════════════════════════════════════════════
  // 贴纸 CRUD（spec §5 / §8）：贴纸是挂在标注上的独立实体，1:N，0~8 张
  // ══════════════════════════════════════════════════════════════════

  /**
   * 统一「改一条标注」的事务外壳：find → load → 乐观并发校验 → 业务修改
   * → unmentioned 文案闸门 → rev+1 → 原子写盘。
   * 抽取目的：贴纸的增/改/移/重置/删共用同一套收尾，规则不会各自漂移。
   */
  private async withAnnotation<T>(
    annotationId: string,
    fn: (ann: Annotation) => T | Promise<T>,
    ifRev?: number | null,
  ): Promise<{ result: T; annotation: Annotation }> {
    const { bookId } = await this.find(annotationId);
    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const ann = data.annotations.find((a) => a.id === annotationId);
      if (!ann) {
        throw new ApiError(ERROR_CODES.ANNOTATION_NOT_FOUND, `标注不存在：${annotationId}`, 404);
      }
      if (ifRev !== undefined && ifRev !== null) {
        const expected = Number(ifRev);
        const current = Number(ann.rev ?? 0);
        if (!Number.isFinite(expected) || expected !== current) {
          throw new ApiError(
            ERROR_CODES.STALE_WRITE,
            `标注已被其他写入更新（当前 rev=${current}，请求 if_rev=${ifRev}），请重新读取后再改`,
            409,
            { annotation_id: annotationId, rev: current, if_rev: ifRev },
          );
        }
      }
      // fn / 文案闸门 / 写盘任一环节抛错时，内存里的 data 已经被 fn 改过（cache 与磁盘同一引用），
      // 必须丢弃缓存，否则下一次 load 会读到「未落盘却已生效」的脏数据（历史 bug：闸门拒绝后脏贴纸长期驻留）。
      let result: T;
      try {
        result = await fn(ann);
        // 文案闸门统一在收尾处跑一次：teaching 与贴纸文本可能来自不同次写入
        if (ann.teaching === 'unmentioned') {
          const texts: string[] = [];
          if (ann.note) texts.push(ann.note);
          for (const s of ann.stickers ?? []) texts.push(s.text);
          assertUnmentionedWording(texts);
        }
        ann.rev = Number(ann.rev ?? 0) + 1;
        ann.updated_at = nowIso();
        data.updated_at = ann.updated_at;
        await writeJsonAtomic(this.file(bookId), data);
      } catch (err) {
        this.cache.delete(bookId);
        throw err;
      }
      this.cache.set(bookId, data);
      // 反查索引只是加速缓存，无需精确失效：命中后会再到磁盘数据里核验，
      // 核验失败则回退全目录扫描，因此这里只增量登记，不做删除。
      this.idToBook.set(ann.id, bookId);
      for (const s of ann.stickers ?? []) this.stickerToBook.set(s.id, bookId);
      return { result, annotation: withRuntimeStyle(ann) };
    });
  }

  private static findSticker(ann: Annotation, stickerId: string): AnnotationSticker {
    const list = ann.stickers ?? [];
    const st = list.find((s) => s.id === stickerId);
    if (!st) {
      // 与 ANNOTATION_NOT_FOUND 区分：标注在、贴纸被删/串号
      throw new ApiError(ERROR_CODES.STICKER_NOT_FOUND, `贴纸不存在：${stickerId}`, 404, {
        annotation_id: ann.id,
        stickers: list.map((s) => s.id),
      });
    }
    return st;
  }

  /** 新增一张贴纸：数量闸门先判，再归一化（tone 缺省按宿主 teaching 派生） */
  async addSticker(
    annotationId: string,
    input: { text?: unknown; tone?: unknown; collapsed?: unknown; source?: unknown },
    opts: { ifRev?: number | null } = {},
  ): Promise<{ annotation: Annotation; sticker: AnnotationSticker }> {
    const { result, annotation } = await this.withAnnotation(
      annotationId,
      (ann) => {
        const list = ann.stickers ?? [];
        assertStickerCount(list.length + 1);
        const st = normalizeStickerInput(input, ann.id, {
          now: nowIso(),
          tone: resolveStickerTone(ann.teaching),
        });
        ann.stickers = [...list, st];
        return st;
      },
      opts.ifRev,
    );
    return { annotation, sticker: result };
  }

  /** 改贴纸文本 / 语气 / 折叠态；不改位置（改位置用 moveSticker） */
  async updateSticker(
    annotationId: string,
    stickerId: string,
    patch: { text?: unknown; tone?: unknown; collapsed?: unknown; source?: unknown; if_rev?: unknown },
  ): Promise<{ annotation: Annotation; sticker: AnnotationSticker; warning?: string }> {
    const warnings: string[] = [];
    const ifRev = patch.if_rev === undefined || patch.if_rev === null ? undefined : Number(patch.if_rev);
    const { result, annotation } = await this.withAnnotation(
      annotationId,
      (ann) => {
        const st = AnnotationStore.findSticker(ann, stickerId);
        if (patch.text !== undefined) {
          if (typeof patch.text !== 'string' || !patch.text.trim()) {
            throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '贴纸 text 必须是非空字符串', 400);
          }
          const raw = patch.text.trim();
          // 超长不报错而是截断，同时打 truncated 标记供前端折叠提示
          st.text = raw.length > STICKER_TEXT_MAX ? raw.slice(0, STICKER_TEXT_MAX) : raw;
          if (raw.length > STICKER_TEXT_MAX) st.truncated = true;
          else delete st.truncated;
          if (st.text.length > STICKER_TEXT_SUGGEST) {
            warnings.push(`贴纸文本 ${st.text.length} 字，超过建议上限 ${STICKER_TEXT_SUGGEST} 字`);
          }
        }
        if (patch.tone !== undefined) {
          const tone = String(patch.tone);
          if (!VALID_STICKER_TONES.has(tone)) {
            throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 tone：${tone}`, 400, {
              allowed: Array.from(VALID_STICKER_TONES),
            });
          }
          st.tone = tone as StickerTone;
        }
        if (patch.collapsed !== undefined) {
          if (typeof patch.collapsed !== 'boolean') {
            throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'collapsed 必须是布尔值', 400);
          }
          st.collapsed = patch.collapsed;
        }
        if (patch.source !== undefined) {
          const source = String(patch.source);
          if (!['agent', 'human'].includes(source)) {
            throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 source：${source}`, 400);
          }
          st.source = source as StickerSource;
        }
        st.updated_at = nowIso();
        return st;
      },
      ifRev,
    );
    return { annotation, sticker: result, ...(warnings.length ? { warning: warnings.join('；') } : {}) };
  }

  /** 拖动定稿：pos 一起写、layout 切 pinned（pinned 贴纸参与后续自动布局的禁区） */
  async moveSticker(
    annotationId: string,
    stickerId: string,
    pos: { x?: unknown; y?: unknown },
    opts: { ifRev?: number | null } = {},
  ): Promise<{ annotation: Annotation; sticker: AnnotationSticker }> {
    const x = Number(pos?.x);
    const y = Number(pos?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'pos.x / pos.y 必须是非负有限数字（PDF point）', 400, {
        x: pos?.x,
        y: pos?.y,
      });
    }
    const { result, annotation } = await this.withAnnotation(
      annotationId,
      (ann) => {
        const st = AnnotationStore.findSticker(ann, stickerId);
        st.layout = 'pinned';
        st.pos = { x, y };
        st.updated_at = nowIso();
        return st;
      },
      opts.ifRev,
    );
    return { annotation, sticker: result };
  }

  /**
   * 恢复自动布局：给 stickerId 只重置该张，不给则重置该标注下全部。
   * 只清 pos 与 layout，不改文本；实际落点由 layoutStickers 计算。
   */
  async resetStickerLayout(
    annotationId: string,
    stickerId?: string | null,
    opts: { ifRev?: number | null } = {},
  ): Promise<{ annotation: Annotation; reset: string[] }> {
    const { result, annotation } = await this.withAnnotation(
      annotationId,
      (ann) => {
        const list = ann.stickers ?? [];
        let targets: AnnotationSticker[];
        if (stickerId) {
          targets = [AnnotationStore.findSticker(ann, stickerId)];
        } else {
          targets = list;
        }
        for (const st of targets) {
          st.layout = 'auto';
          delete st.pos;
          st.updated_at = nowIso();
        }
        return targets.map((s) => s.id);
      },
      opts.ifRev,
    );
    return { annotation, reset: result };
  }

  /** 删单张贴纸（标注本体保留）；标注级联删除由 remove() 自然带走 */
  async deleteSticker(
    annotationId: string,
    stickerId: string,
    opts: { ifRev?: number | null } = {},
  ): Promise<{ annotation: Annotation; deleted: string }> {
    const { result, annotation } = await this.withAnnotation(
      annotationId,
      (ann) => {
        AnnotationStore.findSticker(ann, stickerId);
        const rest = (ann.stickers ?? []).filter((s) => s.id !== stickerId);
        if (rest.length) ann.stickers = rest;
        else delete ann.stickers;
        return stickerId;
      },
      opts.ifRev,
    );
    return { annotation, deleted: result };
  }

  /** 列贴纸：可按标注或按页过滤，扁平返回便于 Agent 一次看清全书贴纸分布 */
  async listStickers(
    bookId: string,
    opts: { page?: number; annotation_id?: string } = {},
  ): Promise<{ book_id: string; total: number; stickers: Array<AnnotationSticker & { annotation_id: string; page: number }> }> {
    const data = await this.load(bookId);
    const out: Array<AnnotationSticker & { annotation_id: string; page: number }> = [];
    for (const ann of data.annotations) {
      if (opts.annotation_id && ann.id !== opts.annotation_id) continue;
      const page = Number(ann.anchor?.page) || 0;
      if (typeof opts.page === 'number' && page !== opts.page) continue;
      for (const st of ann.stickers ?? []) {
        out.push({ ...st, annotation_id: ann.id, page });
      }
    }
    return { book_id: bookId, total: out.length, stickers: out };
  }

  /**
   * 服务端预排贴纸落点（spec §5）：只算 auto 贴纸位置，pinned 保持原位并作为禁区。
   * persist=true 时把计算结果写回 annotations（rev+1），供前端零重排直接渲染。
   */
  async layoutStickers(
    bookId: string,
    page?: number,
    opts: { persist?: boolean } = {},
  ): Promise<{
    book_id: string;
    pages: number[];
    overflow: boolean;
    items: Array<{ annotation_id: string; page: number; stickers: AnnotationSticker[] }>;
  }> {
    const { textmap } = await this.books.getBook(bookId);
    const persist = opts.persist === true;
    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const pageSet = new Set<number>();
      for (const ann of data.annotations) {
        if (!(ann.stickers ?? []).length) continue;
        const p = Number(ann.anchor?.page) || 0;
        if (!p) continue;
        if (typeof page === 'number' && p !== page) continue;
        pageSet.add(p);
      }
      const pages = Array.from(pageSet).sort((a, b) => a - b);
      const items: Array<{ annotation_id: string; page: number; stickers: AnnotationSticker[] }> = [];
      let overflow = false;

      for (const pg of pages) {
        const pageText = textmap.pages.find((p) => p.page === pg);
        const { pageWidth, pageHeight, lineBoxes } = pageLayoutSource(pageText);
        const annotationBoxes = collectAnnotationBoxes(
          data.annotations,
          pg,
          (ann, p) => anchorBoxesOnPage(ann, p),
        );
        const pinnedBoxes = collectPinnedBoxes(data.annotations, pg);
        const hosts = data.annotations.filter(
          (a) => Number(a.anchor?.page) === pg && (a.stickers ?? []).length > 0,
        );
        for (const ann of hosts) {
          const anchorBox = unionBoxes(anchorBoxesOnPage(ann, pg));
          if (!anchorBox) continue;
          const ctx: PlaceContext = { pageWidth, pageHeight, lineBoxes, annotationBoxes, pinnedBoxes };
          const placed = placeStickers(ctx, anchorBox, ann.stickers ?? []);
          if (placed.overflow) overflow = true;
          if (persist) {
            ann.stickers = placed.stickers;
            ann.rev = Number(ann.rev ?? 0) + 1;
            ann.updated_at = nowIso();
          }
          items.push({ annotation_id: ann.id, page: pg, stickers: placed.stickers });
        }
      }

      if (persist && items.length) {
        data.updated_at = nowIso();
        await writeJsonAtomic(this.file(bookId), data);
        this.cache.set(bookId, data);
      }
      return { book_id: bookId, pages, overflow, items };
    });
  }

  /**
   * 一键改色（规格 §3.3）：按 book_id + filter 命中后，把 set 里的 color/shape/size/graded
   * 浅合并进每条标注的 style（未指定字段保持原值）。必须显式给 book_id 与至少一个筛选条件，
   * 防止「不传条件」误改全库。dry_run=true 时只统计不写盘。
   */
  async restyle(bookId: string, input: RestyleInput): Promise<RestyleResult> {
    if (!bookId || typeof bookId !== 'string') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'restyle 必须显式指定 book_id', 400);
    }
    const filter: RestyleFilter = (input?.filter ?? {}) as RestyleFilter;
    const hasFilter = Boolean(
      (Array.isArray(filter.ids) && filter.ids.length) ||
        (Array.isArray(filter.pages) && filter.pages.length) ||
        (Array.isArray(filter.types) && filter.types.length) ||
        (Array.isArray(filter.levels) && filter.levels.length) ||
        (Array.isArray(filter.modes) && filter.modes.length) ||
        (Array.isArray(filter.status) && filter.status.length) ||
        filter.from_color ||
        filter.from_shape,
    );
    if (!hasFilter) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        'restyle 必须提供至少一个 filter 条件（ids/pages/types/levels/modes/status/from_color/from_shape），避免误改全库',
        400,
      );
    }
    if (!input?.set || typeof input.set !== 'object') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'restyle 必须提供 set（目标样式）', 400);
    }
    const setStyle = normalizeDotStyle(input.set, 'set') ?? {};
    if (!Object.keys(setStyle).length) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'set 至少要包含 color/shape/size/graded 之一', 400);
    }
    const dryRun = input?.dry_run === true;
    const fromColor = filter.from_color ? normalizeDotColor(filter.from_color, 'filter.from_color') : undefined;
    const fromShape = filter.from_shape ? normalizeDotStyle({ shape: filter.from_shape }, 'filter.from_shape')?.shape : undefined;
    const ids = Array.isArray(filter.ids) && filter.ids.length ? new Set(filter.ids.map(String)) : null;
    const pages = Array.isArray(filter.pages) && filter.pages.length ? new Set(filter.pages.map(Number)) : null;
    // 打点视觉语法只作用于 dot：filter.types 缺省时强制收窄为 ['dot']，
    // 避免「把红点换成深蓝」这类指令误写 highlight / underline / margin-note 的 style 字段
    const types = Array.isArray(filter.types) && filter.types.length ? new Set(filter.types.map(String)) : new Set(['dot']);
    const levels = Array.isArray(filter.levels) && filter.levels.length ? new Set(filter.levels.map(Number)) : null;
    const modes = Array.isArray(filter.modes) && filter.modes.length ? new Set(filter.modes.map(String)) : null;
    const statuses = Array.isArray(filter.status) && filter.status.length ? new Set(filter.status.map(String)) : null;

    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const targets = data.annotations.filter((ann) => {
        if (ids && !ids.has(String(ann.id))) return false;
        if (types && !types.has(String(ann.type))) return false;
        if (levels && !levels.has(Number(ann.level ?? 2))) return false;
        if (modes && !modes.has(String(ann.mode))) return false;
        if (statuses && !statuses.has(String(ann.status))) return false;
        if (pages && !anchorPages(ann).some((p) => pages.has(p))) return false;
        if (fromColor) {
          // 色名与十六进制互认：双方统一折算为 #RRGGBB 再比较
          const cur = colorToHex(effectiveDotStyle(ann).color ?? 'deepblue');
          if (cur !== colorToHex(fromColor)) return false;
        }
        if (fromShape) {
          const cur = String(effectiveDotStyle(ann).shape ?? 'circle');
          if (cur !== fromShape) return false;
        }
        return true;
      });

      const byPageMap = new Map<number, number>();
      for (const ann of targets) {
        for (const p of anchorPages(ann)) byPageMap.set(p, (byPageMap.get(p) ?? 0) + 1);
      }
      const by_page = [...byPageMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([page, n]) => ({ page, n }));

      let changed = 0;
      if (!dryRun && targets.length) {
        const ts = nowIso();
        for (const ann of targets) {
          const prev = effectiveDotStyle(ann);
          ann.style = stripRuntimeStyle(normalizeDotStyle({ ...prev, ...setStyle }, 'style'));
          // rev 是内容修订号：样式变更同样影响前端缓存与并发校验，必须同步递增
          ann.rev = Number(ann.rev ?? 0) + 1;
          ann.updated_at = ts;
          changed += 1;
        }
        data.updated_at = ts;
        await writeJsonAtomic(this.file(bookId), data);
        this.cache.set(bookId, data);
      }

      return {
        book_id: bookId,
        matched: targets.length,
        changed,
        by_page,
        sample: targets.slice(0, 5).map((a) => a.id),
        dry_run: dryRun,
      };
    });
  }

  async remove(annotationId: string): Promise<Record<string, unknown>> {
    const { bookId } = await this.find(annotationId);
    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const idx = data.annotations.findIndex((a) => a.id === annotationId);
      if (idx < 0) {
        throw new ApiError(ERROR_CODES.ANNOTATION_NOT_FOUND, `标注不存在：${annotationId}`, 404);
      }
      data.annotations.splice(idx, 1);
      data.updated_at = nowIso();
      await writeJsonAtomic(this.file(bookId), data);
      this.cache.set(bookId, data);
      this.idToBook.delete(annotationId);
      return { ok: true, annotation_id: annotationId, book_id: bookId, remaining: data.annotations.length };
    });
  }

  async stats(bookId: string): Promise<Record<string, unknown>> {
    const data = await this.load(bookId);
    const { textmap } = await this.books.getBook(bookId);
    const totalPages = textmap.pages.length;
    const pages = new Set(data.annotations.flatMap((a) => anchorPages(a)));
    return {
      book_id: bookId,
      total: data.annotations.length,
      ...this.computeStats(data.annotations),
      pages_annotated: pages.size,
      total_pages: totalPages,
      coverage: totalPages ? Number((pages.size / totalPages).toFixed(4)) : 0,
    };
  }

  /** 当前整本密度报告（只读，供 Agent 提交前自检 / 前端展示） */
  async density(bookId: string, page?: number): Promise<DensityReport> {
    const data = await this.load(bookId);
    const { textmap } = await this.books.getBook(bookId);
    // 只读自检：带上当前生效闸门，便于调用方判断「超限是否真的会拦」
    const gate = await resolveDensityGate();
    const report = computeDensity(bookId, textmap, data.annotations, { gate });
    if (typeof page === 'number') {
      const pages = report.pages.filter((p) => p.page === page);
      return {
        ...report,
        pages,
        max_ratio_actual: pages.reduce((m, p) => Math.max(m, p.ratio), 0),
        violation_count: pages.filter((p) => p.violations.length).length,
        ok: pages.every((p) => !p.violations.length),
      };
    }
    return report;
  }

  /**
   * 批量审阅（D9）：把 ids 或 filter 命中的标注改为目标状态。
   * 必须显式给 ids 或 filter，禁止无条件下全量改状态。
   */
  async review(
    bookId: string,
    input: ReviewInput,
  ): Promise<{ book_id: string; status: string; matched: number; updated: number; ids: string[]; dry_run: boolean }> {
    const status = input?.status;
    if (!VALID_STATUS.has(status)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 status：${status}`, 400, {
        allowed: Array.from(VALID_STATUS),
      });
    }
    const ids = Array.isArray(input?.ids) && input.ids.length ? input.ids : null;
    const filter = input?.filter ?? {};
    const hasFilter = Boolean(
      filter.status || filter.mode || filter.type || filter.teaching || typeof filter.page === 'number',
    );
    if (!ids && !hasFilter) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        '批量审阅必须提供 ids 或 filter（防止误改全部标注）',
        400,
      );
    }
    const dryRun = input?.dry_run === true;

    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const targets = data.annotations.filter((a) => {
        if (ids) return ids.includes(a.id);
        if (filter.status && a.status !== filter.status) return false;
        if (filter.mode && a.mode !== filter.mode) return false;
        if (filter.type && a.type !== filter.type) return false;
        if (filter.teaching) {
          if (filter.teaching === 'unlabeled' ? Boolean(a.teaching) : a.teaching !== filter.teaching) return false;
        }
        if (typeof filter.page === 'number' && !anchorPages(a).includes(filter.page)) return false;
        return true;
      });

      const changedIds: string[] = [];
      if (!dryRun) {
        const ts = nowIso();
        for (const ann of targets) {
          if (ann.status === status) continue; // 幂等：状态未变不刷新时间戳
          ann.status = status as Annotation['status'];
          ann.rev = Number(ann.rev ?? 0) + 1;
          ann.updated_at = ts;
          changedIds.push(ann.id);
        }
        if (changedIds.length) {
          data.updated_at = ts;
          await writeJsonAtomic(this.file(bookId), data);
          this.cache.set(bookId, data);
        }
      }

      return {
        book_id: bookId,
        status,
        matched: targets.length,
        updated: dryRun ? 0 : changedIds.length,
        ids: dryRun ? targets.map((a) => a.id) : changedIds,
        dry_run: dryRun,
      };
    });
  }

  private computeStats(items: Annotation[]): Record<string, unknown> {
    const byStatus: Record<string, number> = { pending: 0, accepted: 0, rejected: 0 };
    const byType: Record<string, number> = {};
    const byMode: Record<string, number> = {};
    const byLevel: Record<string, number> = { '1': 0, '2': 0, '3': 0 };
    // 教学程度四态（spec-teaching-level-mark D3）：未标注的计入 unlabeled，与 unmentioned 区分
    const byTeaching: Record<string, number> = { core: 0, familiar: 0, skip: 0, unmentioned: 0, unlabeled: 0 };
    for (const a of items) {
      byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
      byType[a.type] = (byType[a.type] ?? 0) + 1;
      byMode[a.mode] = (byMode[a.mode] ?? 0) + 1;
      if (a.type === 'dot' && a.level) byLevel[String(a.level)] = (byLevel[String(a.level)] ?? 0) + 1;
      const t = a.teaching ?? 'unlabeled';
      byTeaching[t] = (byTeaching[t] ?? 0) + 1;
    }
    return { by_status: byStatus, by_type: byType, by_mode: byMode, by_level: byLevel, by_teaching: byTeaching };
  }
}
