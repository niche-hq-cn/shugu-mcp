/** 书库服务：加载/缓存 TextMap，提供书目、TOC、文本与检索能力 */
import path from 'node:path';
import { normalizeText, normalizeWithMap } from './anchoring.js';
import { bookDir, exists, listDirs, readJson } from './store.js';
import { buildBookIndex } from './textmap.js';
import { ApiError, ERROR_CODES } from './types.js';
import type { BookIndex } from './textmap.js';
import type { BookMeta, SearchHit, TextMap } from './types.js';

export interface BookRuntime {
  meta: BookMeta;
  textmap: TextMap;
  index: BookIndex;
}

function assertBookId(bookId: string): void {
  if (!bookId || !/^[A-Za-z0-9_-]{1,64}$/.test(bookId)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 book_id：${bookId}`, 400);
  }
}

export class BookService {
  private cache = new Map<string, BookRuntime>();

  async listBooks(): Promise<Array<Record<string, unknown>>> {
    const ids = await listDirs(bookDir(''));
    const out: Array<Record<string, unknown>> = [];
    for (const id of ids) {
      const metaPath = path.join(bookDir(id), 'meta.json');
      if (!(await exists(metaPath))) continue;
      try {
        const meta = await readJson<BookMeta>(metaPath);
        out.push({
          book_id: meta.book_id,
          title: meta.title,
          pages: meta.pages,
          has_textmap: meta.has_textmap,
          ocr: meta.ocr,
          imported_at: meta.imported_at,
        });
      } catch {
        /* 跳过损坏的条目 */
      }
    }
    out.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh-CN'));
    return out;
  }

  async getBook(bookId: string): Promise<BookRuntime> {
    assertBookId(bookId);
    const cached = this.cache.get(bookId);
    if (cached) return cached;

    const dir = bookDir(bookId);
    const metaPath = path.join(dir, 'meta.json');
    const textmapPath = path.join(dir, 'textmap.json');
    if (!(await exists(metaPath))) {
      throw new ApiError(ERROR_CODES.BOOK_NOT_FOUND, `书籍不存在：${bookId}`, 404, { book_id: bookId });
    }
    const meta = await readJson<BookMeta>(metaPath);
    if (!(await exists(textmapPath))) {
      throw new ApiError(ERROR_CODES.BOOK_NOT_FOUND, `书籍缺少 textmap：${bookId}`, 409, { book_id: bookId });
    }
    const textmap = await readJson<TextMap>(textmapPath);
    const index = buildBookIndex(textmap);
    const runtime: BookRuntime = { meta, textmap, index };
    this.cache.set(bookId, runtime);
    return runtime;
  }

  /** 导入后调用，丢弃旧缓存 */
  invalidate(bookId: string): void {
    this.cache.delete(bookId);
  }

  async getBookInfo(bookId: string): Promise<Record<string, unknown>> {
    const { meta, textmap, index } = await this.getBook(bookId);
    return {
      ...meta,
      canonical_length: index.canonical.length,
      page_ranges: Array.from(index.pageRanges.entries()).map(([page, r]) => ({
        page,
        char_start: r.start,
        char_end: r.end,
      })),
      textmap_stats: textmap.stats ?? null,
    };
  }

  async getToc(bookId: string): Promise<Record<string, unknown>> {
    const { meta } = await this.getBook(bookId);
    return { book_id: bookId, title: meta.title, toc: meta.toc ?? [] };
  }

  async getPageText(bookId: string, page: number): Promise<Record<string, unknown>> {
    const { textmap } = await this.getBook(bookId);
    const p = textmap.pages.find((x) => x.page === page);
    if (!p) {
      throw new ApiError(ERROR_CODES.PAGE_OUT_OF_RANGE, `页码超出范围：${page}`, 400, {
        page,
        max_page: textmap.pages.length,
      });
    }
    return {
      book_id: bookId,
      page,
      width: p.width,
      height: p.height,
      text: p.lines.map((l) => l.text).join('\n'),
      lines: p.lines.map((l) => ({ text: l.text, bbox: l.bbox, char_start: l.char_start })),
    };
  }

  async getChapterText(bookId: string, pageFrom: number, pageTo: number): Promise<Record<string, unknown>> {
    const { textmap } = await this.getBook(bookId);
    const max = textmap.pages.length;
    if (!Number.isInteger(pageFrom) || !Number.isInteger(pageTo) || pageFrom < 1 || pageTo < pageFrom || pageTo > max) {
      throw new ApiError(ERROR_CODES.PAGE_OUT_OF_RANGE, `页码范围非法：${pageFrom}-${pageTo}（全书 ${max} 页）`, 400, {
        page_from: pageFrom,
        page_to: pageTo,
        max_page: max,
      });
    }
    const pages = textmap.pages.filter((p) => p.page >= pageFrom && p.page <= pageTo);
    const text = pages.map((p) => `【P${p.page}】\n${p.lines.map((l) => l.text).join('\n')}`).join('\n\n');
    return {
      book_id: bookId,
      page_from: pageFrom,
      page_to: pageTo,
      page_count: pages.length,
      char_count: text.length,
      text,
    };
  }

  async searchText(
    bookId: string,
    query: string,
    options: { fuzzy?: boolean; limit?: number } = {},
  ): Promise<Record<string, unknown>> {
    const { index } = await this.getBook(bookId);
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const q = query ?? '';
    if (q.length < 1) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'query 不能为空', 400);
    }

    const hits: SearchHit[] = [];
    const canonical = index.canonical;

    // 1) 原文精确
    let pos = 0;
    while (hits.length < limit) {
      const found = canonical.indexOf(q, pos);
      if (found < 0) break;
      hits.push(this.makeHit(index, found, found + q.length, 1, 'exact', limit));
      pos = found + Math.max(1, q.length);
    }

    // 2) 归一化
    if (!hits.length) {
      const nq = normalizeText(q);
      if (nq.length) {
        const scope = normalizeWithMap(canonical);
        let np = 0;
        while (hits.length < limit) {
          const found = scope.norm.indexOf(nq, np);
          if (found < 0) break;
          const s = scope.map[found];
          const e = scope.map[found + nq.length - 1] + 1;
          hits.push(this.makeHit(index, s, e, 1, 'normalized', limit));
          np = found + Math.max(1, nq.length);
        }
      }
    }

    // 3) 模糊（可选）
    if (!hits.length && options.fuzzy) {
      const nq = normalizeText(q);
      if (nq.length >= 2) {
        const scope = normalizeWithMap(canonical);
        const n = nq.length;
        let best = -1;
        let bestScore = 0;
        for (let w = 0; w + n <= scope.norm.length; w++) {
          const win = scope.norm.slice(w, w + n);
          let same = 0;
          for (let i = 0; i < n; i++) if (win[i] === nq[i]) same++;
          const score = same / n;
          if (score > bestScore) {
            bestScore = score;
            best = w;
            if (score === 1) break;
          }
        }
        if (best >= 0 && bestScore >= 0.5) {
          const s = scope.map[best];
          const e = scope.map[Math.min(best + n - 1, scope.map.length - 1)] + 1;
          hits.push(this.makeHit(index, s, e, Number(bestScore.toFixed(3)), 'fuzzy', limit));
        }
      }
    }

    return {
      book_id: bookId,
      query,
      total: hits.length,
      hits,
    };
  }

  private makeHit(
    index: BookIndex,
    start: number,
    end: number,
    score: number,
    match: SearchHit['match'],
    limit: number,
  ): SearchHit {
    const canonical = index.canonical;
    const s = Math.max(0, start - 30);
    const e = Math.min(canonical.length, end + 30);
    const excerpt = canonical.slice(s, e).replace(/\s+/g, ' ').trim();
    let page = 1;
    for (const [p, range] of index.pageRanges) {
      if (start >= range.start && start < range.end) {
        page = p;
        break;
      }
    }
    return { page, excerpt, char_start: start, char_end: end, score, match };
  }
}
