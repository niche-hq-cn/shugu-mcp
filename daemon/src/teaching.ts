/* ============================================================================
 * 教学程度标注：数据层公共模块（P1）
 *
 * 设计真源：temp/spec-teaching-level-mark.md
 *   §3 教学程度 → 视觉映射（core/familiar/skip/unmentioned 四态）
 *   §4 贴纸模型（1:N，0~8 张，硬上限 200 字）
 *   §12 迁移与兼容（只补字段不删字段）
 *
 * 职责边界：
 *   本文件只做「纯函数级」的归一化、派生与校验，不读写磁盘、不碰 store/网络。
 *   写入链路的业务校验（buildAnnotation）在 P2 落到 annotations.ts，
 *   调用本文件导出的 normalize* / check* 函数，避免样式与文案规则散落。
 * ========================================================================== */

import { ApiError, ERROR_CODES } from './types.js';
import type {
  Annotation,
  AnnotationSticker,
  BoxDash,
  BoxStyle,
  StickerSource,
  StickerTone,
  TeachingLevel,
} from './types.js';

/* ------------------------------ 常量 ------------------------------ */

/** 四态合法值（顺序即文档/导出排序） */
export const TEACHING_LEVELS: readonly TeachingLevel[] = ['core', 'familiar', 'skip', 'unmentioned'];

/** 单条标注允许挂载的贴纸上限（spec §4.1） */
export const STICKER_MAX_PER_ANNOTATION = 8;
/** 贴纸正文硬上限，超出截断并置 truncated（spec §4.2） */
export const STICKER_TEXT_MAX = 200;
/** 贴纸正文建议长度，Agent 侧提示用，服务端只提示不拒绝 */
export const STICKER_TEXT_SUGGEST = 60;
/** 贴纸固定宽度（PDF point，≈4.66cm） */
export const STICKER_WIDTH = 132;
/** 折叠态可见字数（2 行 ≈ 28 字） */
export const STICKER_COLLAPSE_CHARS = 28;
/** 估算高度时每行字数（spec §4.3） */
export const STICKER_LINE_CHARS = 22;

/**
 * unmentioned 的限定表述模板（D2）。
 * 语义是「材料中未涉及，未获课堂说明，需自行判断」，不得写成「不用/不考/跳过/忽略」，
 * 否则会把「信息缺失」误表达为「确定不考」。
 */
export const UNMENTIONED_WORDING_TEMPLATE = '材料中未涉及，未获课堂说明，需自行判断';

/**
 * 禁用于 unmentioned 文案的表述。命中即报 UNMENTIONED_WORDING（P2 校验时使用）。
 * 说明：这里刻意保留宽口径的「不考/不用/忽略」等词根，宁可误伤也禁止把缺失说成结论。
 */
export const UNMENTIONED_BANNED_WORDS: readonly string[] = [
  '不用学',
  '不用背',
  '不用看',
  '不用',
  '不必',
  '无需',
  '不考',
  '不要求',
  '不重要',
  '跳过',
  '忽略',
  '直接过',
  '放弃',
];

/* --------------------------- 视觉映射（§3） --------------------------- */

/** 四态默认视觉：与 dotstyle.ts 的 effectiveDotStyle 同构，供框与贴纸共用 */
export interface TeachingVisual {
  /** 主色，内置 #RRGGBB */
  color: string;
  /** 线宽（PDF point） */
  width: number;
  /** 线型 */
  dash: BoxDash;
  /** 填充色；undefined 表示不填充 */
  fill?: string;
  /** 贴纸底/边语气 */
  stickerTone: StickerTone;
}

/** 全局默认（未标注 teaching 或显式覆盖缺失时兜底） */
export const BOX_STYLE_FALLBACK: TeachingVisual = {
  color: '#1F3A6E',
  width: 1.5,
  dash: 'solid',
  stickerTone: 'plain',
};

/** 教学程度 → 默认视觉（spec §3 表格逐项落地） */
export const TEACHING_VISUAL: Record<TeachingLevel, TeachingVisual> = {
  core: {
    color: '#B4232A',
    width: 2.0,
    dash: 'solid',
    fill: 'rgba(180,35,42,0.06)',
    stickerTone: 'core',
  },
  familiar: {
    color: '#1F3A6E',
    width: 1.5,
    dash: 'solid',
    stickerTone: 'familiar',
  },
  skip: {
    color: '#8A8A8A',
    width: 1.0,
    dash: 'dashed',
    stickerTone: 'skip',
  },
  unmentioned: {
    color: '#C97B1E',
    width: 1.0,
    dash: 'dotted',
    stickerTone: 'unmentioned',
  },
};

/** 线型 → CanvasSetLineDash / PDF dash 数组（PDF point） */
export const DASH_PATTERN: Record<BoxDash, number[]> = {
  solid: [],
  dashed: [4, 3],
  dotted: [1, 2],
};

/** 四态数学派生的视觉效果；teaching 缺省时返回全局默认 */
export function deriveTeachingVisual(teaching?: TeachingLevel | null): TeachingVisual {
  if (!teaching) return { ...BOX_STYLE_FALLBACK };
  return { ...(TEACHING_VISUAL[teaching] ?? BOX_STYLE_FALLBACK) };
}

/** 贴纸语气：显式 tone 优先，其次由宿主 teaching 派生，最后 plain */
export function resolveStickerTone(teaching?: TeachingLevel | null, explicit?: StickerTone): StickerTone {
  if (explicit) return explicit;
  return deriveTeachingVisual(teaching).stickerTone;
}

/* --------------------------- 归一化与校验 --------------------------- */

const HEX_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGBA_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/;

/** 是否为可接受的描边色（#RRGGBB / #RRGGBBAA / rgb() / rgba()） */
export function isColorValue(value: unknown): value is string {
  return typeof value === 'string' && (HEX_RE.test(value) || RGBA_RE.test(value));
}

/**
 * teaching 归一化：undefined/null 视为「未标注程度」；非法值抛 VALIDATION_ERROR。
 * 注意与 `level`（1|2|3，仅 dot）无关，禁止相互推导。
 */
export function normalizeTeaching(value: unknown, field = 'teaching'): TeachingLevel | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const v = String(value).trim().toLowerCase();
  if ((TEACHING_LEVELS as readonly string[]).includes(v)) return v as TeachingLevel;
  throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法教学程度 ${field}：${value}`, 400, {
    allowed: TEACHING_LEVELS,
  });
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const VALID_DASH: readonly BoxDash[] = ['solid', 'dashed', 'dotted'];

/**
 * box_style 归一化：只保留已知字段并做范围收敛；未知字段丢弃（避免脏数据落盘）。
 * 返回 undefined 表示「未显式指定任何样式」，由 teaching 派生。
 */
export function normalizeBoxStyle(input: unknown, field = 'box_style'): BoxStyle | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `${field} 必须是对象`, 400);
  }
  const raw = input as Record<string, unknown>;
  const out: BoxStyle = {};
  if (raw.stroke_color !== undefined && raw.stroke_color !== null && raw.stroke_color !== '') {
    if (!isColorValue(raw.stroke_color)) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `${field}.stroke_color 仅支持 #RRGGBB / #RRGGBBAA / rgb() / rgba()`,
        400,
        { received: raw.stroke_color },
      );
    }
    out.stroke_color = raw.stroke_color;
  }
  if (raw.stroke_width !== undefined && raw.stroke_width !== null) {
    out.stroke_width = clampNumber(raw.stroke_width, 0.25, 6, BOX_STYLE_FALLBACK.width);
  }
  if (raw.dash !== undefined && raw.dash !== null && raw.dash !== '') {
    const dash = String(raw.dash).trim().toLowerCase() as BoxDash;
    if (!VALID_DASH.includes(dash)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 ${field}.dash：${raw.dash}`, 400, {
        allowed: VALID_DASH,
      });
    }
    out.dash = dash;
  }
  if (raw.fill !== undefined && raw.fill !== null && raw.fill !== '') {
    if (!isColorValue(raw.fill)) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `${field}.fill 仅支持 #RRGGBB / #RRGGBBAA / rgb() / rgba()`,
        400,
        { received: raw.fill },
      );
    }
    out.fill = raw.fill;
  }
  if (raw.pad !== undefined && raw.pad !== null) out.pad = clampNumber(raw.pad, 0, 24, 3);
  if (raw.radius !== undefined && raw.radius !== null) out.radius = clampNumber(raw.radius, 0, 12, 2);
  return Object.keys(out).length ? out : undefined;
}

/** 框的「有效样式」：box_style 显式字段 > teaching 派生 > 全局默认（spec §3 优先级） */
export function effectiveBoxStyle(ann: { teaching?: TeachingLevel; box_style?: BoxStyle }): Required<
  Pick<BoxStyle, 'stroke_color' | 'stroke_width' | 'dash' | 'pad' | 'radius'>
> & { fill?: string; lineDash: number[] } {
  const base = deriveTeachingVisual(ann?.teaching);
  const explicit = ann?.box_style ?? {};
  const dash = explicit.dash ?? base.dash;
  return {
    stroke_color: explicit.stroke_color ?? base.color,
    stroke_width: explicit.stroke_width ?? base.width,
    dash,
    fill: explicit.fill ?? base.fill,
    pad: explicit.pad ?? 3,
    radius: explicit.radius ?? 2,
    lineDash: [...(DASH_PATTERN[dash] ?? [])],
  };
}

/**
 * unmentioned 文案合规检查（spec §2 D2 / §14 验收 3）。
 * 返回命中的禁用表述，空数组即合规。
 */
export function checkUnmentionedWording(text: string): string[] {
  const body = String(text ?? '');
  return UNMENTIONED_BANNED_WORDS.filter((word) => body.includes(word));
}

/**
 * 生成合规的 unmentioned 文案：给定补充说明时前置固定模板，
 * 便于 P2 在 Agent 只写「老师没讲」这类简写时补齐限定表述。
 */
export function buildUnmentionedText(detail?: string): string {
  const tail = String(detail ?? '').trim();
  return tail ? `${UNMENTIONED_WORDING_TEMPLATE}：${tail}` : UNMENTIONED_WORDING_TEMPLATE;
}

/**
 * unmentioned 文案闸门：任一文本命中禁用表述即抛 UNMENTIONED_WORDING。
 * 供 buildAnnotation / update 共用，避免两处规则漂移。
 */
export function assertUnmentionedWording(texts: readonly string[]): void {
  const hits = Array.from(
    new Set(texts.filter((t) => typeof t === 'string' && t).flatMap((t) => checkUnmentionedWording(t))),
  );
  if (hits.length) {
    throw new ApiError(
      ERROR_CODES.UNMENTIONED_WORDING,
      `teaching=unmentioned 的表述不得写成「${hits.join('/')}」，请改用「${UNMENTIONED_WORDING_TEMPLATE}」`,
      400,
      { banned: hits, template: UNMENTIONED_WORDING_TEMPLATE },
    );
  }
}

/* ----------------------------- 贴纸 ----------------------------- */

/** 贴纸 id：与 ann_ 前缀风格一致，便于日志检索 */
export function makeStickerId(d = new Date()): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(
    d.getHours(),
  )}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `stk_${stamp}_${rand}`;
}

/** 贴纸正文字数：按去换行后计，与渲染折叠阈值口径一致 */
export function stickerLength(text: string): number {
  return Array.from(String(text ?? '').replace(/[\r\n]/g, '')).length;
}

/**
 * 贴纸高度估算（spec §4.3）：h = 12 + lines * 11 + 4，折叠态最多 2 行。
 * 自动布局（P4）用估算值占位，渲染后回填实测 box。
 */
export function estimateStickerHeight(text: string, collapsed = true): number {
  const len = stickerLength(text);
  const lines = Math.max(1, Math.ceil(len / STICKER_LINE_CHARS));
  return 12 + (collapsed ? Math.min(2, lines) : lines) * 11 + 4;
}

/** 单个贴纸输入归一化：text 截断、字段补默认，不做落盘 */
export function normalizeStickerInput(
  input: unknown,
  annotationId: string,
  opts: { now?: string; source?: StickerSource; tone?: StickerTone } = {},
): AnnotationSticker {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '贴纸必须是对象', 400);
  }
  const raw = input as Record<string, unknown>;
  const text = String(raw.text ?? '').trim();
  if (!text) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '贴纸 text 不能为空', 400);
  }
  const full = Array.from(text);
  const truncated = full.length > STICKER_TEXT_MAX;
  const body = truncated ? full.slice(0, STICKER_TEXT_MAX).join('') : text;
  const ts = opts.now ?? new Date().toISOString();
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : makeStickerId(),
    annotation_id: annotationId,
    text: body,
    tone: (raw.tone as StickerTone | undefined) ?? opts.tone ?? 'plain',
    layout: raw.layout === 'pinned' ? 'pinned' : 'auto',
    ...(raw.pos && typeof raw.pos === 'object' ? { pos: raw.pos as { x: number; y: number } } : {}),
    ...(raw.box && typeof raw.box === 'object'
      ? { box: raw.box as { x: number; y: number; w: number; h: number } }
      : {}),
    collapsed: raw.collapsed === false ? false : true,
    ...(truncated ? { truncated: true } : {}),
    source: (raw.source as StickerSource | undefined) ?? opts.source ?? 'agent',
    created_at: ts,
    updated_at: ts,
  };
}

/** 贴纸张数闸门：超限报 STICKER_TOO_MANY（P2 在 buildAnnotation 中调用） */
export function assertStickerCount(count: number): void {
  if (count > STICKER_MAX_PER_ANNOTATION) {
    throw new ApiError(
      ERROR_CODES.STICKER_TOO_MANY,
      `单条标注最多 ${STICKER_MAX_PER_ANNOTATION} 张贴纸（收到 ${count}）`,
      400,
      { limit: STICKER_MAX_PER_ANNOTATION, received: count },
    );
  }
}

/* --------------------------- 读取期归一化 --------------------------- */

/**
 * 旧数据读取期补默认（spec §12.1）：内存归一化，不改写盘内文件。
 *  - stickers 缺省 → []
 *  - loose 与 anchor.loose 双向对齐，避免两处不一致导致渲染/导出分叉
 * 返回 true 表示发生过结构变更（调用方可据此打迁移日志）。
 */
export function ensureTeachingDefaults(ann: Annotation): boolean {
  let changed = false;
  // rev 缺失（v1 数据）补 0：表示「从未经本版本写入」，首次 update 会写成 1
  if (typeof ann.rev !== 'number' || !Number.isFinite(ann.rev)) {
    ann.rev = 0;
    changed = true;
  }
  if (!Array.isArray(ann.stickers)) {
    ann.stickers = [];
    changed = true;
  }
  const anchorLoose = ann.anchor?.loose === true;
  if (anchorLoose && ann.loose !== true) {
    ann.loose = true;
    if (ann.anchor?.rect && !ann.rect) ann.rect = ann.anchor.rect;
    changed = true;
  } else if (!anchorLoose && ann.loose === true && ann.rect && !ann.anchor?.rect) {
    // 反向：标注层先有 loose/rect（早期手写数据），补到 anchor 上供统一取值
    ann.anchor = { ...ann.anchor, loose: true, rect: ann.rect } as Annotation['anchor'];
    changed = true;
  }
  return changed;
}

/** 标注有效的自由矩形：返回 undefined 表示走字符锚定路径 */
export function looseRect(ann: Annotation): [number, number, number, number] | undefined {
  if (ann?.loose !== true && ann?.anchor?.loose !== true) return undefined;
  return ann.rect ?? ann.anchor?.rect;
}

/* --------------------------- 自由矩形校验 --------------------------- */

/** 允许的越界容差（PDF point）：亚像素级偏差不算错，避免前端浮点抖动被拒 */
const RECT_TOLERANCE = 2;

/**
 * 自由矩形归一化与越界校验（spec §2 D1 / §14 验收 2）。
 * 坐标系为宿主页的 PDF point，[x0, y0, x1, y1]，要求 x1 > x0、y1 > y0。
 * pageSize 存在时校验是否落在页内（含 2pt 容差），越界抛 INVALID_RECT。
 */
export function normalizeRect(
  input: unknown,
  page: number,
  pageSize?: { width: number; height: number },
): [number, number, number, number] {
  if (!Array.isArray(input) || input.length !== 4 || input.some((v) => !Number.isFinite(Number(v)))) {
    throw new ApiError(ERROR_CODES.INVALID_RECT, 'rect 必须是 4 个有限数字 [x0,y0,x1,y1]', 400, {
      received: input,
    });
  }
  const [x0, y0, x1, y1] = input.map((v) => Number(v)) as [number, number, number, number];
  if (x1 <= x0 || y1 <= y0) {
    throw new ApiError(ERROR_CODES.INVALID_RECT, 'rect 要求 x1>x0 且 y1>y0', 400, { rect: [x0, y0, x1, y1] });
  }
  if (pageSize) {
    const { width, height } = pageSize;
    const outside =
      x0 < -RECT_TOLERANCE ||
      y0 < -RECT_TOLERANCE ||
      x1 > width + RECT_TOLERANCE ||
      y1 > height + RECT_TOLERANCE;
    if (outside) {
      throw new ApiError(
        ERROR_CODES.INVALID_RECT,
        `rect 超出第 ${page} 页边界（页面 ${width}x${height}pt）`,
        400,
        { rect: [x0, y0, x1, y1], page, page_size: { width, height } },
      );
    }
  }
  return [x0, y0, x1, y1];
}
