/**
 * RAG provider：本机书架跨书 TextMap 检索（shelf）
 *
 * 语义：把书架上「其它课本」当作外部资料源——教材互证、同类教材交叉印证。
 * 全部走 BookService.searchText（原文精确 → 归一化 → 可选模糊），因此出处页码天然可追溯。
 *
 * 性能约束：
 *  - 单本命中数 per_book 默认 3，最多 10；
 *  - 参与检索的书最多 max_books 本（默认 20），避免书架上百本时把内存拉爆；
 *  - 并发 3 个 worker，单本失败静默跳过（不影响整体检索）。
 */
import type { BookService } from '../books.js';
import type { SearchHit } from '../types.js';
import type { RagHit } from './types.js';

/** match 类型 → 归一化相关度 */
const MATCH_SCORE: Record<string, number> = { exact: 1, normalized: 0.9, fuzzy: 0.7 };

export interface ShelfSearchOptions {
  /** 每本书返回条数（默认 3，1~10） */
  per_book?: number;
  /** 最多检索多少本书（默认 20，1~100） */
  max_books?: number;
  /** 排除的书（通常为当前书） */
  exclude_book_id?: string;
}

/** 跨书检索：返回带 source（书名 + 页码）的命中列表 */
export async function searchShelf(
  books: BookService,
  query: string,
  options: ShelfSearchOptions = {},
): Promise<RagHit[]> {
  const perBook = Math.min(Math.max(options.per_book ?? 3, 1), 10);
  const maxBooks = Math.min(Math.max(options.max_books ?? 20, 1), 100);

  const rows = await books.listBooks();
  const titles = new Map<string, string>();
  const targets: string[] = [];
  for (const row of rows) {
    const id = String(row.book_id ?? '');
    if (!id) continue;
    titles.set(id, String(row.title ?? id));
    // 无 TextMap 的书（扫描件未 OCR）无法字符级检索，跳过
    if (row.has_textmap === false) continue;
    if (options.exclude_book_id && id === options.exclude_book_id) continue;
    if (targets.length < maxBooks) targets.push(id);
  }

  const out: RagHit[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      const id = targets[cursor];
      cursor += 1;
      try {
        const res = await books.searchText(id, query, { limit: perBook });
        const hits = (res.hits ?? []) as SearchHit[];
        for (const raw of hits) {
          const page = typeof raw.page === 'number' ? raw.page : null;
          const excerpt = String(raw.excerpt ?? '').trim();
          if (!excerpt) continue;
          out.push({
            provider: 'shelf',
            book_id: id,
            // 书名缺失时回退 book_id，保证 source.title 永远非空（D5）
            source: { title: titles.get(id) ?? id, page },
            excerpt,
            score: MATCH_SCORE[String(raw.match)] ?? 0.6,
          });
        }
      } catch {
        /* 单本检索失败不影响其它书 */
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return out;
}
