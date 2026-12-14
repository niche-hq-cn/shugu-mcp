/**
 * RagService：外部资料检索编排（P5 补充卡）
 *
 * 一次检索同时产出两类素材：
 *  1) anchors —— 本书内命中句（page + excerpt），Agent 可直接取作 supplement 的 quote；
 *  2) hits    —— 外部资料命中（书架上其它课本 / 外部端点），带 source（书名 + 页码）。
 *
 * 编排规则：
 *  - 两个 provider 并行；任一失败不阻断（状态记入 providers）；
 *  - 合并后按 source.title + page + excerpt 前 60 字去重，保留最高分；
 *  - 缺 source.title 的命中丢弃并计入 dropped（D5 来源强制）；
 *  - 最终按 score 降序取 top_k（默认 8，上限 20）。
 */
import type { BookService } from '../books.js';
import type { SearchHit } from '../types.js';
import { searchHttp } from './http.js';
import { searchShelf } from './shelf.js';
import type { RagAnchor, RagHit, RagProviderStatus, RagSearchInput, RagSearchResult } from './types.js';

const DEFAULT_TOP_K = 8;
const MAX_TOP_K = 20;
const MAX_QUERY_CHARS = 200;

/** 排序稳定性：分数相同则外部端点优先（网页资料通常更"新"），再按标题字典序 */
function compareHits(a: RagHit, b: RagHit): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.provider !== b.provider) return a.provider === 'http' ? -1 : 1;
  return a.source.title.localeCompare(b.source.title, 'zh-CN');
}

function dedupKey(hit: RagHit): string {
  return `${hit.source.title}#${hit.source.page ?? '-'}#${hit.excerpt.slice(0, 60)}`;
}

/** 短引文最大字数：supplement 密度门按覆盖率算，短引文可显著降低 DENSITY_EXCEEDED 概率 */
const QUOTE_SHORT_MAX = 30;

/**
 * 从 excerpt 中围绕关键词截出一段可直接落库的短引文。
 * 命中关键词时取「前 9 字 + 关键词 + 后补足」，避免把整段 excerpt 当 quote 触发密度门。
 */
function makeQuoteShort(excerpt: string, query: string): string {
  const text = excerpt.replace(/\s+/g, ' ').trim();
  if (text.length <= QUOTE_SHORT_MAX) return text;
  const q = query.trim();
  let idx = q ? text.indexOf(q) : -1;
  if (idx < 0 && q) idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text.slice(0, QUOTE_SHORT_MAX);
  const before = Math.min(9, idx);
  const start = idx - before;
  const end = Math.min(text.length, Math.max(start + QUOTE_SHORT_MAX, idx + q.length));
  // 尽量在标点处收尾，避免半句话
  const slice = text.slice(start, Math.min(end, start + QUOTE_SHORT_MAX + 6));
  const cut = slice.search(/[。；，、,.;\s]/);
  const final = cut >= 6 ? slice.slice(0, cut) : slice;
  return final.slice(0, QUOTE_SHORT_MAX);
}

export class RagService {
  constructor(private readonly books: BookService) {}

  /** 本书锚点候选：供 supplement 取 quote（不跨书） */
  private async anchorCandidates(bookId: string, query: string, limit = 5): Promise<RagAnchor[]> {
    const res = await this.books.searchText(bookId, query, { limit });
    const hits = (res.hits ?? []) as SearchHit[];
    return hits.map((h) => ({
      page: h.page,
      quote: h.excerpt,
      quote_short: makeQuoteShort(h.excerpt, query),
      char_start: h.char_start,
      char_end: h.char_end,
      score: h.score,
      match: h.match,
    }));
  }

  async search(bookId: string, input: RagSearchInput): Promise<RagSearchResult> {
    const query = String(input.query ?? '').trim();
    if (!query) {
      throw new Error('query 不能为空');
    }
    if (query.length > MAX_QUERY_CHARS) {
      throw new Error(`query 超长（>${MAX_QUERY_CHARS} 字），请改用关键词`);
    }

    const topK = Math.min(Math.max(input.top_k ?? DEFAULT_TOP_K, 1), MAX_TOP_K);
    const includeHttp = input.include_http !== false;
    const excludeId = input.exclude_book_id ?? bookId;

    const providers: RagProviderStatus[] = [];
    const [anchorsRes, shelfRes, httpRes] = await Promise.allSettled([
      this.anchorCandidates(bookId, query),
      searchShelf(this.books, query, { exclude_book_id: excludeId, per_book: 3 }),
      includeHttp ? searchHttp(query, topK) : Promise.resolve(null),
    ]);

    // 锚点：失败不致命（常见于扫描件无 TextMap），返回空数组并把原因交给调用方看 providers
    const anchors = anchorsRes.status === 'fulfilled' ? anchorsRes.value : [];
    if (anchorsRes.status === 'fulfilled') {
      providers.push({ provider: 'anchor', status: anchors.length > 0 ? 'ok' : 'empty', hits: anchors.length });
    } else {
      const message = anchorsRes.reason instanceof Error ? anchorsRes.reason.message : String(anchorsRes.reason);
      providers.push({ provider: 'anchor', status: 'error', hits: 0, error: message });
    }

    let dropped = 0;

    if (shelfRes.status === 'fulfilled') {
      const n = shelfRes.value.length;
      providers.push({ provider: 'shelf', status: n > 0 ? 'ok' : 'empty', hits: n });
    } else {
      const message = shelfRes.reason instanceof Error ? shelfRes.reason.message : String(shelfRes.reason);
      providers.push({ provider: 'shelf', status: 'error', hits: 0, error: message });
    }

    if (!includeHttp) {
      providers.push({ provider: 'http', status: 'skipped', hits: 0, error: 'include_http=false' });
    } else if (httpRes.status === 'fulfilled' && httpRes.value) {
      const value = httpRes.value;
      dropped += value.dropped;
      if (value.skipped) {
        providers.push({ provider: 'http', status: 'skipped', hits: 0, error: 'SHUGU_RAG_ENDPOINT 未配置' });
      } else if (value.error) {
        providers.push({ provider: 'http', status: 'error', hits: 0, error: value.error });
      } else {
        providers.push({ provider: 'http', status: value.hits.length > 0 ? 'ok' : 'empty', hits: value.hits.length });
      }
    } else if (httpRes.status === 'rejected') {
      const message = httpRes.reason instanceof Error ? httpRes.reason.message : String(httpRes.reason);
      providers.push({ provider: 'http', status: 'error', hits: 0, error: message });
    }

    const merged: RagHit[] = [];
    const shelfHits = shelfRes.status === 'fulfilled' ? shelfRes.value : [];
    const httpHits = httpRes.status === 'fulfilled' && httpRes.value ? httpRes.value.hits : [];

    const seen = new Map<string, RagHit>();
    for (const hit of [...shelfHits, ...httpHits]) {
      if (!hit.source.title || !hit.source.title.trim() || !hit.excerpt) {
        dropped += 1;
        continue;
      }
      const key = dedupKey(hit);
      const prev = seen.get(key);
      if (!prev || hit.score > prev.score) seen.set(key, hit);
    }
    merged.push(...seen.values());
    merged.sort(compareHits);

    // 分数归一化到 0~1，保留 3 位小数
    for (const hit of merged) hit.score = Number(hit.score.toFixed(3));

    return {
      query,
      anchors,
      hits: merged.slice(0, topK),
      providers,
      dropped,
    };
  }
}
