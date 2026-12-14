#!/usr/bin/env node
/** 书库状态：npm run status —— 列出 books/ 下全部书目与标注统计 */
import path from 'node:path';
import { AnnotationStore } from '../annotations.js';
import { BookService } from '../books.js';
import { PATHS, ensureWorkspace, exists } from '../store.js';

async function main(): Promise<void> {
  await ensureWorkspace();
  const books = new BookService();
  const annotations = new AnnotationStore(books);
  const list = await books.listBooks();
  console.log(`数据目录: ${PATHS.root}`);
  console.log(`书籍数量: ${list.length}`);
  for (const b of list) {
    const bookId = String(b.book_id);
    const stats = await annotations.stats(bookId);
    console.log(
      `- ${bookId} | ${b.title} | ${b.pages} 页 | 标注 ${stats.total} 条 | 覆盖 ${stats.pages_annotated}/${stats.total_pages} 页`,
    );
    const p = path.join(PATHS.books, bookId, 'textmap.json');
    console.log(`  textmap: ${p} (${(await exists(p)) ? '存在' : '缺失'})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
