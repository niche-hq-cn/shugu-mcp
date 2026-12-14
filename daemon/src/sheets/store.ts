/**
 * P5 活页纸（D13）存储：Daemon 独占写入 + 原子写 + 进程内写锁
 *
 * 落盘约定：
 *  - 活页纸数据：books/<bookId>/sheets.json（SheetsFile）
 *  - 媒体资产：  books/<bookId>/assets/<file>（块内以 assets/<file> 相对路径引用）
 *
 * 并发策略与 AnnotationStore 一致：单 Mutex 串行化「读-改-写」，避免跨进程外的竞争。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { bookDir, exists, readJson, writeJsonAtomic, Mutex } from '../store.js';
import { ApiError, ERROR_CODES } from '../types.js';
import type {
  CreateSheetInput,
  LooseSheet,
  SheetSource,
  SheetsFile,
  UpdateSheetInput,
} from '../types.js';
import type { BookService } from '../books.js';
import {
  ASSET_EXTS,
  ASSET_MAX_MB,
  PAGE_MAX_SHEETS,
  SHEET_MAX_BLOCKS,
  assertPageLimit,
  collectAssets,
  normalizeBlocks,
  normalizePageNumber,
  normalizeSheetTitle,
  normalizeSource,
  normalizeTemplate,
} from './limits.js';

const SHEETS_FILE = 'sheets.json';
const ASSETS_DIR = 'assets';

function nowIso(): string {
  return new Date().toISOString();
}

/** 生成易读的 sheet id：sheet_p<page>_<序号>，同页冲突时自动加后缀 */
function makeSheetId(page: number, taken: Set<string>): string {
  let n = 1;
  while (taken.has(`sheet_p${page}_${n}`)) n += 1;
  return `sheet_p${page}_${n}`;
}

/**
 * 把「原先继承自旧整纸来源」的 quote 块换成新来源。
 * 判定：块自身 source 与旧清单来源 title/page 完全一致 → 视为继承而来。
 */
function rebindInheritedSource(
  blocks: LooseSheet['blocks'],
  from: SheetSource | null,
  to: SheetSource | null,
): LooseSheet['blocks'] {
  if (!from || !to) return blocks;
  return blocks.map((b) => {
    if (b.type !== 'quote' || !b.source) return b;
    const same = b.source.title === from.title && (b.source.page ?? null) === (from.page ?? null);
    return same ? { ...b, source: { ...to } } : b;
  });
}

export interface SheetListResult {
  book_id: string;
  total: number;
  sheets: LooseSheet[];
}

export interface SheetWriteResult {
  sheet: LooseSheet;
  /** 软约束提示（块数超上限、资产缺失等），不阻断写入 */
  warnings: string[];
}

export class SheetStore {
  private mutex = new Mutex();
  private cache = new Map<string, SheetsFile>();

  constructor(private books: BookService) {}

  /* ------------------------------ 路径 ------------------------------ */

  private file(bookId: string): string {
    return path.join(bookDir(bookId), SHEETS_FILE);
  }

  private assetsDir(bookId: string): string {
    return path.join(bookDir(bookId), ASSETS_DIR);
  }

  /* ------------------------------ 读取 ------------------------------ */

  /** 载入（带缓存）。文件缺失时返回空结构，不落盘 */
  async load(bookId: string): Promise<SheetsFile> {
    const cached = this.cache.get(bookId);
    if (cached) return cached;
    const file = this.file(bookId);
    let data: SheetsFile;
    if (await exists(file)) {
      data = await readJson<SheetsFile>(file);
      if (!Array.isArray(data.sheets)) data.sheets = [];
      // 旧数据迁移（P5 补）：历史 sheets.json 无 title 字段，统一补 null
      for (const s of data.sheets) if (typeof s.title !== 'string') s.title = null;
    } else {
      data = { version: 1, book_id: bookId, updated_at: nowIso(), sheets: [] };
    }
    this.cache.set(bookId, data);
    return data;
  }

  /** 原子落盘并刷新缓存 */
  private async save(bookId: string, data: SheetsFile): Promise<void> {
    data.updated_at = nowIso();
    await writeJsonAtomic(this.file(bookId), data);
    this.cache.set(bookId, data);
  }

  /** 列出活页纸；给 page 时只返回该页，按 (page, order desc, created_at) 排序 */
  async list(bookId: string, page?: number): Promise<SheetListResult> {
    await this.books.getBook(bookId);
    const data = await this.load(bookId);
    let items = data.sheets;
    if (typeof page === 'number') items = items.filter((s) => s.page === page);
    const sorted = [...items].sort(
      (a, b) =>
        a.page - b.page ||
        b.order - a.order ||
        a.created_at.localeCompare(b.created_at),
    );
    return { book_id: bookId, total: sorted.length, sheets: sorted };
  }

  /** 按 sheet_id 跨书查找（MCP 侧 update/delete 只给 sheet_id） */
  async getById(sheetId: string): Promise<{ bookId: string; sheet: LooseSheet }> {
    if (!sheetId || typeof sheetId !== 'string') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'sheet_id 不能为空', 400);
    }
    const ids = await this.listBookIds();
    for (const id of ids) {
      const data = await this.load(id);
      const hit = data.sheets.find((s) => s.id === sheetId);
      if (hit) return { bookId: id, sheet: hit };
    }
    throw new ApiError(ERROR_CODES.SHEET_NOT_FOUND, `活页纸不存在：${sheetId}`, 404, {
      sheet_id: sheetId,
    });
  }

  /** 扫描 books/ 下全部书（用于 sheet_id 反查所属书） */
  private async listBookIds(): Promise<string[]> {
    const root = bookDir('');
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  }

  /* ------------------------------ 写入 ------------------------------ */

  /** 资产存在性核验：缺失只提示，不拒绝（Agent 可能先写块后传资产） */
  private async checkAssets(bookId: string, blocks: LooseSheet['blocks']): Promise<string[]> {
    const refs = collectAssets(blocks);
    if (!refs.length) return [];
    const dir = this.assetsDir(bookId);
    const missing: string[] = [];
    for (const rel of refs) {
      const abs = path.join(dir, rel.slice('assets/'.length));
      if (!(await exists(abs))) missing.push(rel);
    }
    return missing.length ? [`以下资产尚未上传：${missing.join(', ')}（请调用 upload_asset）`] : [];
  }

  /** 新建活页纸：校验页号 → 页级张数 → 块结构（quote 来源强制） */
  async create(bookId: string, input: CreateSheetInput): Promise<SheetWriteResult> {
    const { meta } = await this.books.getBook(bookId);
    const maxPage = Number(meta.pages) || 0;
    const page = normalizePageNumber(input.page, maxPage);
    const source = normalizeSource(input.source, 'source');
    const template = normalizeTemplate(input.template);
    const title = normalizeSheetTitle(input.title);
    const { blocks, warnings } = normalizeBlocks(input.blocks, source);

    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const onPage = data.sheets.filter((s) => s.page === page).length;
      assertPageLimit(onPage, 1);
      const taken = new Set(data.sheets.map((s) => s.id));
      const ts = nowIso();
      const sheet: LooseSheet = {
        id: makeSheetId(page, taken),
        book_id: bookId,
        page,
        template,
        title,
        blocks,
        // order 缺省：同页已有张数 +1（越大越靠前）
        order: typeof input.order === 'number' ? input.order : onPage + 1,
        source,
        created_at: ts,
        updated_at: ts,
      };
      data.sheets.push(sheet);
      await this.save(bookId, data);
      warnings.push(...(await this.checkAssets(bookId, blocks)));
      return { sheet, warnings };
    });
  }

  /**
   * 整纸替换式更新（D13 契约：update_loose_sheet(sheet_id, {blocks?})）。
   * 未提供的字段保持原值；改 page 时重新做页级张数校验。
   */
  async update(sheetId: string, patch: UpdateSheetInput): Promise<SheetWriteResult> {
    const { bookId, sheet: current } = await this.getById(sheetId);
    const { meta } = await this.books.getBook(bookId);
    const maxPage = Number(meta.pages) || 0;
    const warnings: string[] = [];

    let page = current.page;
    if (patch.page !== undefined) page = normalizePageNumber(patch.page, maxPage);
    const source =
      patch.source === undefined ? current.source : normalizeSource(patch.source, 'source');
    const template =
      patch.template === undefined ? current.template : normalizeTemplate(patch.template);
    const title =
      patch.title === undefined ? current.title ?? null : normalizeSheetTitle(patch.title);

    let blocks = current.blocks;
    const sourceChanged =
      (source?.title ?? '') !== (current.source?.title ?? '') ||
      (source?.page ?? null) !== (current.source?.page ?? null);
    if (patch.blocks !== undefined) {
      const normalized = normalizeBlocks(patch.blocks, source);
      blocks = normalized.blocks;
      warnings.push(...normalized.warnings);
    } else if (sourceChanged) {
      // 只改整纸来源：把原先继承旧来源的 quote 块一并换成新来源（自身独立来源的块保持不动）
      const normalized = normalizeBlocks(current.blocks, current.source);
      blocks = rebindInheritedSource(normalized.blocks, current.source, source);
    }

    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const target = data.sheets.find((s) => s.id === sheetId);
      if (!target) {
        throw new ApiError(ERROR_CODES.SHEET_NOT_FOUND, `活页纸不存在：${sheetId}`, 404, {
          sheet_id: sheetId,
        });
      }
      if (page !== target.page) {
        const onTargetPage = data.sheets.filter((s) => s.page === page && s.id !== sheetId).length;
        assertPageLimit(onTargetPage, 1);
      }
      target.page = page;
      target.template = template;
      target.title = title;
      target.blocks = blocks;
      target.source = source;
      if (typeof patch.order === 'number') target.order = patch.order;
      target.updated_at = nowIso();
      await this.save(bookId, data);
      warnings.push(...(await this.checkAssets(bookId, blocks)));
      return { sheet: target, warnings };
    });
  }

  /** 删除活页纸；同页剩余张数的 order 重新压紧（1..n） */
  async remove(sheetId: string): Promise<{ sheet: LooseSheet; orphan_assets: string[] }> {
    const { bookId } = await this.getById(sheetId);
    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const idx = data.sheets.findIndex((s) => s.id === sheetId);
      if (idx < 0) {
        throw new ApiError(ERROR_CODES.SHEET_NOT_FOUND, `活页纸不存在：${sheetId}`, 404, {
          sheet_id: sheetId,
        });
      }
      const [removed] = data.sheets.splice(idx, 1);
      const siblings = data.sheets
        .filter((s) => s.page === removed.page)
        .sort((a, b) => a.order - b.order);
      siblings.forEach((s, i) => {
        s.order = i + 1;
      });
      await this.save(bookId, data);
      // 资产不自动删除：可能被其他纸/笔记本共用，交由清理流程处理
      return { sheet: removed, orphan_assets: collectAssets(removed.blocks) };
    });
  }

  /** 调整同页内顺序（抽出/切换标签时前端可持久化顺序） */
  async reorder(sheetId: string, order: number): Promise<LooseSheet> {
    if (!Number.isFinite(order)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'order 必须是数字', 400);
    }
    const { bookId } = await this.getById(sheetId);
    return this.mutex.run(async () => {
      const data = await this.load(bookId);
      const target = data.sheets.find((s) => s.id === sheetId);
      if (!target) {
        throw new ApiError(ERROR_CODES.SHEET_NOT_FOUND, `活页纸不存在：${sheetId}`, 404, {
          sheet_id: sheetId,
        });
      }
      target.order = order;
      target.updated_at = nowIso();
      await this.save(bookId, data);
      return target;
    });
  }

  /**
   * 资产落盘（D13：upload_asset(book_id, filename, base64) → {path}）。
   * - 文件名清洗：只保留安全字符，防目录穿越
   * - 扩展名必须在白名单内
   * - 重名自动加序号，绝不覆盖已有资产
   */
  async uploadAsset(
    bookId: string,
    filename: string,
    base64: string,
  ): Promise<{ path: string; bytes: number; filename: string }> {
    await this.books.getBook(bookId);
    if (typeof filename !== 'string' || !filename.trim()) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'filename 不能为空', 400);
    }
    if (typeof base64 !== 'string' || !base64.trim()) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'base64 内容不能为空', 400);
    }

    const base = path.basename(filename.trim()).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
    const ext = (base.split('.').pop() ?? '').toLowerCase();
    if (!ASSET_EXTS.has(ext)) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `不支持的资产扩展名 .${ext}（白名单：${[...ASSET_EXTS].join('/')}）`,
        400,
      );
    }

    const buf = Buffer.from(base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
    if (!buf.length) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'base64 解码后为空', 400);
    }
    if (buf.length > ASSET_MAX_MB * 1024 * 1024) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `资产体积 ${(buf.length / 1024 / 1024).toFixed(1)}MB 超过上限 ${ASSET_MAX_MB}MB`,
        413,
      );
    }

    const dir = this.assetsDir(bookId);
    await fs.mkdir(dir, { recursive: true });
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    let name = base;
    let n = 1;
    while (await exists(path.join(dir, name))) {
      n += 1;
      name = `${stem}_${n}.${ext}`;
    }
    await fs.writeFile(path.join(dir, name), buf);
    return { path: `assets/${name}`, bytes: buf.length, filename: name };
  }

  /** 该书的块数/张数概览（供 MCP 与验收脚本核对密度纪律） */
  async stats(bookId: string): Promise<Record<string, unknown>> {
    const data = await this.load(bookId);
    const perPage = new Map<number, number>();
    for (const s of data.sheets) perPage.set(s.page, (perPage.get(s.page) ?? 0) + 1);
    const overLimit = [...perPage.entries()].filter(([, n]) => n > PAGE_MAX_SHEETS);
    const overBlocks = data.sheets.filter((s) => s.blocks.length > SHEET_MAX_BLOCKS);
    return {
      book_id: bookId,
      sheets: data.sheets.length,
      pages_with_sheets: perPage.size,
      max_per_page: perPage.size ? Math.max(...perPage.values()) : 0,
      page_limit: PAGE_MAX_SHEETS,
      block_soft_limit: SHEET_MAX_BLOCKS,
      pages_over_limit: overLimit.map(([page, n]) => ({ page, count: n })),
      sheets_over_blocks: overBlocks.map((s) => ({ sheet_id: s.id, blocks: s.blocks.length })),
      updated_at: data.updated_at,
    };
  }
}
