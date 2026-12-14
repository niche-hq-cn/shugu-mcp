/**
 * P5 活页纸（D13）域：常量与校验归一化
 *
 * 纪律（DESIGN §9/§10.4）：
 *  - 块 JSON 由 Agent 产出，服务端只校验「结构 / 来源 / 长度」，绝不描述外观；
 *  - quote 块必须有来源：自身 source 或继承 sheet 级 source，两者皆无即拒绝（D5 来源强制）；
 *  - 每页张数、单纸张数均有上限，超限用 SHEET_LIMIT_EXCEEDED 而非静默截断。
 *
 * 全部上限可用环境变量覆盖，便于隔离测试。
 */
import { ApiError, ERROR_CODES } from '../types.js';
import type { SheetBlock, SheetBlockType, SheetSource } from '../types.js';

/** 每页活页纸张数上限（默认 5） */
export const PAGE_MAX_SHEETS = Number(process.env.SHUGU_PAGE_MAX_SHEETS ?? 5);
/** 单张纸块数上限（默认 30；软上限，超出提示但不截断正文） */
export const SHEET_MAX_BLOCKS = Number(process.env.SHUGU_SHEET_MAX_BLOCKS ?? 30);
/** 单块正文硬上限（字符），防止把整页课本抄到纸上 */
export const BLOCK_MAX_CHARS = 1200;
/** 纸名长度上限（P5 补）：纸舌宽度有限，过长在前端会截断 */
export const SHEET_TITLE_MAX = 40;
/** 单个资产体积上限（MB） */
export const ASSET_MAX_MB = Number(process.env.SHUGU_ASSET_MAX_MB ?? 20);

/** 资产扩展名白名单；扩项必须同步 web 端渲染能力 */
export const ASSET_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'svg',
  'mp3',
  'm4a',
  'wav',
  'ogg',
  'webm',
  'mp4',
  'pdf',
]);

/** 允许的块类型（与 types.ts SheetBlockType 严格一致） */
export const VALID_BLOCK_TYPES = new Set<SheetBlockType>([
  'p',
  'heading',
  'list',
  'task',
  'table',
  'quote',
  'code',
  'image',
  'audio',
  'embed',
  'latex',
]);

/** 内置模板标识；自定义模板不在白名单内也允许（仅作展示标签） */
export const BUILTIN_TEMPLATES = new Set(['tree', 'qa', 'compare']);

/** 需要正文的块类型 */
const TEXT_REQUIRED = new Set<SheetBlockType>(['p', 'heading', 'code', 'latex', 'quote']);
/** 需要 src 的块类型 */
const SRC_REQUIRED = new Set<SheetBlockType>(['image', 'audio', 'embed']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function bad(message: string, detail?: Record<string, unknown>): ApiError {
  return new ApiError(ERROR_CODES.VALIDATION_ERROR, message, 400, detail);
}

/** 生成稳定块 id（短、可读、易在 notebook ref 中引用） */
export function makeBlockId(index: number): string {
  return `b${index + 1}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 归一化来源描述。
 * @param raw 原始输入
 * @param field 出错时的字段名，用于报错定位
 * @returns 合法来源对象；raw 为空时返回 null
 */
export function normalizeSource(raw: unknown, field = 'source'): SheetSource | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const title = raw.trim();
    if (!title) throw bad(`${field} 不能为空字符串`);
    return { title };
  }
  if (!isPlainObject(raw)) throw bad(`${field} 必须是对象或字符串`, { got: typeof raw });
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) throw bad(`${field}.title 不能为空（来源强制）`);
  const page = raw.page;
  if (page !== undefined && page !== null && typeof page !== 'number' && typeof page !== 'string') {
    throw bad(`${field}.page 必须是数字或字符串`);
  }
  return { title, page: (page as number | string | null | undefined) ?? null };
}

/** src 形式校验：assets/<file> 相对路径，或 embed 允许 http(s) URL */
function normalizeSrc(raw: unknown, type: SheetBlockType): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw bad(`${type} 块必须提供 src`);
  }
  const src = raw.trim();
  if (type === 'embed' && /^(https?):\/\//i.test(src)) return src;
  if (!src.startsWith('assets/')) {
    throw bad(`${type} 块 src 必须以 assets/ 开头（收到 ${src}）`, { src });
  }
  const ext = src.split('.').pop()?.toLowerCase() ?? '';
  if (!ASSET_EXTS.has(ext)) {
    throw bad(`不支持的资产扩展名 .${ext}（白名单：${[...ASSET_EXTS].join('/')}）`, { src });
  }
  return src;
}

/**
 * 归一化单个块。
 * @param raw 原始块
 * @param index 在纸内的序号（用于生成缺省 id 与报错定位）
 * @param sheetSource sheet 级来源，quote 块可继承
 */
export function normalizeBlock(
  raw: unknown,
  index: number,
  sheetSource: SheetSource | null,
): SheetBlock {
  const at = `blocks[${index}]`;
  if (!isPlainObject(raw)) throw bad(`${at} 必须是对象`);
  const type = raw.type as SheetBlockType;
  if (!VALID_BLOCK_TYPES.has(type)) {
    throw bad(`${at}.type 非法：${String(raw.type)}`, { allowed: [...VALID_BLOCK_TYPES] });
  }

  const block: SheetBlock = { type };
  block.id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeBlockId(index);

  // 正文：TEXT_REQUIRED 必填，其余类型也允许带 content（如 image 以外的说明）
  if (raw.content !== undefined && raw.content !== null) {
    if (typeof raw.content !== 'string') throw bad(`${at}.content 必须是字符串`);
    if (raw.content.length > BLOCK_MAX_CHARS) {
      throw bad(`${at}.content 超过 ${BLOCK_MAX_CHARS} 字（活页纸要求精炼，禁止抄录整段课本）`, {
        length: raw.content.length,
      });
    }
    block.content = raw.content;
  } else if (TEXT_REQUIRED.has(type)) {
    throw bad(`${at}（type=${type}）必须提供 content`);
  }

  if (type === 'heading') {
    const level = raw.level ?? 2;
    if (level !== 1 && level !== 2 && level !== 3) throw bad(`${at}.level 仅支持 1|2|3`);
    block.level = level;
  }

  if (type === 'list' || type === 'task') {
    if (!Array.isArray(raw.items) || raw.items.length === 0) {
      throw bad(`${at}（type=${type}）必须提供非空 items`);
    }
    if (type === 'list') {
      block.ordered = raw.ordered === true;
      block.items = raw.items.map((it, i) => {
        if (typeof it !== 'string') throw bad(`${at}.items[${i}] 必须是字符串`);
        return it;
      });
    } else {
      block.items = raw.items.map((it, i) => {
        if (typeof it === 'string') return { text: it, checked: false };
        if (!isPlainObject(it) || typeof it.text !== 'string') {
          throw bad(`${at}.items[${i}] 必须是字符串或 {text,checked}`);
        }
        return { text: it.text, checked: it.checked === true };
      });
    }
  }

  if (type === 'table') {
    if (!Array.isArray(raw.rows) || raw.rows.length === 0) {
      throw bad(`${at}（type=table）必须提供非空 rows`);
    }
    const headers = Array.isArray(raw.headers)
      ? raw.headers.map((h, i) => {
          if (typeof h !== 'string') throw bad(`${at}.headers[${i}] 必须是字符串`);
          return h;
        })
      : undefined;
    const rows = raw.rows.map((row, ri) => {
      if (!Array.isArray(row)) throw bad(`${at}.rows[${ri}] 必须是数组`);
      return row.map((cell, ci) => {
        if (typeof cell !== 'string' && typeof cell !== 'number') {
          throw bad(`${at}.rows[${ri}][${ci}] 必须是字符串或数字`);
        }
        return String(cell);
      });
    });
    const width = headers ? headers.length : rows[0].length;
    rows.forEach((row, ri) => {
      if (row.length !== width) {
        throw bad(`${at}.rows[${ri}] 列数 ${row.length} 与表头 ${width} 不一致`);
      }
    });
    if (headers) block.headers = headers;
    block.rows = rows;
  }

  if (SRC_REQUIRED.has(type)) {
    block.src = normalizeSrc(raw.src, type);
    if (raw.caption !== undefined && raw.caption !== null) {
      if (typeof raw.caption !== 'string') throw bad(`${at}.caption 必须是字符串`);
      block.caption = raw.caption;
    }
  }

  if (type === 'code' && typeof raw.lang === 'string' && raw.lang.trim()) {
    block.lang = raw.lang.trim();
  }

  if (type === 'quote') {
    // 来源强制：自身 source 优先，否则继承 sheet 级 source
    const own = normalizeSource(raw.source, `${at}.source`);
    const source = own ?? sheetSource;
    if (!source) {
      throw bad(`${at}（type=quote）缺少来源：请提供 source.title 或为整张纸设置 source`, {
        hint: 'D5 来源强制：引用外部资料必须留痕',
      });
    }
    block.source = source;
  } else if (raw.source !== undefined) {
    block.source = normalizeSource(raw.source, `${at}.source`);
  }

  return block;
}

export interface NormalizedBlocks {
  blocks: SheetBlock[];
  /** 软约束提示（不阻断写入） */
  warnings: string[];
}

/**
 * 归一化整张纸的块数组。
 * 硬失败：类型非法 / 缺必填字段 / quote 无来源 / 单块超长；
 * 软提示：块数超上限（仍写入，由 Agent 自行精简）。
 */
export function normalizeBlocks(raw: unknown, sheetSource: SheetSource | null): NormalizedBlocks {
  if (!Array.isArray(raw)) throw bad('blocks 必须是数组');
  const warnings: string[] = [];
  if (raw.length > SHEET_MAX_BLOCKS) {
    warnings.push(`块数 ${raw.length} 超过软上限 ${SHEET_MAX_BLOCKS}，建议拆分或精简（DESIGN §10.4）`);
  }
  const blocks = raw.map((item, i) => normalizeBlock(item, i, sheetSource));
  return { blocks, warnings };
}

/** 收集块中引用的资产相对路径（去重，保持出现顺序） */
export function collectAssets(blocks: SheetBlock[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of blocks) {
    if (b.src && b.src.startsWith('assets/') && !seen.has(b.src)) {
      seen.add(b.src);
      out.push(b.src);
    }
    if (Array.isArray(b.assets)) {
      for (const a of b.assets) {
        if (typeof a === 'string' && a.startsWith('assets/') && !seen.has(a)) {
          seen.add(a);
          out.push(a);
        }
      }
    }
  }
  return out;
}

/** 页级张数校验：新增前调用，超限抛 SHEET_LIMIT_EXCEEDED */
export function assertPageLimit(onPage: number, adding = 1): void {
  if (onPage + adding > PAGE_MAX_SHEETS) {
    throw new ApiError(
      ERROR_CODES.SHEET_LIMIT_EXCEEDED,
      `第 ${onPage + adding} 张纸超出每页上限 ${PAGE_MAX_SHEETS}（该页已有 ${onPage} 张）`,
      409,
      { limit: PAGE_MAX_SHEETS, existing: onPage },
    );
  }
}

/** 页号校验：1-based，且不超过本书页数 */
export function normalizePageNumber(raw: unknown, maxPage: number): number {
  const page = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) {
    throw bad(`page 必须是 ≥1 的整数（收到 ${String(raw)}）`);
  }
  if (maxPage > 0 && page > maxPage) {
    throw new ApiError(ERROR_CODES.PAGE_OUT_OF_RANGE, `页码 ${page} 超出本书页数 ${maxPage}`, 400, {
      max_page: maxPage,
    });
  }
  return page;
}

/** 模板标识归一化：空值即 null，非白名单仅作自定义标签保留 */
export function normalizeTemplate(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw bad('template 必须是字符串或 null');
  const t = raw.trim();
  return t ? t : null;
}

/**
 * 纸名归一化（P5 补：title 落库）。
 * 空串 / null 一律视为「未命名」，返回 null，由前端与导出回退「活页纸 N」。
 */
export function normalizeSheetTitle(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw bad('title 必须是字符串或 null');
  const t = raw.trim().replace(/\s+/g, ' ');
  if (!t) return null;
  if (t.length > SHEET_TITLE_MAX) {
    throw bad(`title 过长（${t.length} > ${SHEET_TITLE_MAX}）`, { max: SHEET_TITLE_MAX });
  }
  return t;
}

