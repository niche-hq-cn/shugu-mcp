/**
 * 活页纸 → Markdown 渲染（P5 导出用）
 *
 * 设计约束：
 * - 块渲染顺序 = 存活页纸 blocks 原序，不重排（DESIGN §10 一致性要求）；
 * - 图片/音频统一输出为相对 assets/ 路径，导出文件与 books/<id>/assets 同级可读；
 * - 引用块保留来源行，保证「无来源不引用」（D12）在导出物里也可追责。
 */
import path from 'node:path';
import type { LooseSheet, SheetBlock, SheetSource } from '../types.js';

/** 来源行统一格式：> ——《标题》P12 */
export function sourceLine(source: SheetSource | null | undefined): string | null {
  if (!source?.title) return null;
  const page = source.page === undefined || source.page === null || source.page === '' ? '' : ` P${source.page}`;
  return `——${source.title}${page}`;
}

function cell(v: string | number): string {
  return String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function assetRef(src: string): string {
  // 站内资源保持相对路径（导出文件与 assets 同级）；外链原样保留
  if (/^https?:\/\//i.test(src)) return src;
  return src.replace(/^\.?\//, '');
}

/** 单个块 → markdown 行数组 */
export function renderBlock(block: SheetBlock): string[] {
  const out: string[] = [];
  switch (block.type) {
    case 'heading': {
      // 页标题占 ##、活页纸占 ###，块内标题从 #### 起，保证导出层级不打架
      const level = Math.min(6, Math.max(4, (block.level ?? 2) + 2));
      out.push(`${'#'.repeat(level)} ${block.content ?? ''}`.trimEnd());
      break;
    }
    case 'p':
      out.push((block.content ?? '').trim());
      break;
    case 'list':
      (block.items ?? []).forEach((item, i) => {
        out.push(`  ${block.ordered ? `${i + 1}.` : '-'} ${item}`);
      });
      break;
    case 'task':
      (block.items ?? []).forEach((item) => out.push(`- ${item}`));
      break;
    case 'table': {
      const rows = block.rows ?? [];
      const headers = block.headers ?? rows[0]?.map((_, i) => `列${i + 1}`) ?? [];
      out.push(`| ${headers.map(cell).join(' | ')} |`);
      out.push(`| ${headers.map(() => '---').join(' | ')} |`);
      for (const row of rows) out.push(`| ${row.map(cell).join(' | ')} |`);
      break;
    }
    case 'quote': {
      const body = (block.content ?? '').trim().split(/\r?\n/);
      for (const line of body) out.push(`> ${line}`);
      const src = sourceLine(block.source);
      if (src) out.push(`>`, `> ${src}`);
      break;
    }
    case 'code': {
      out.push('```' + (block.lang ?? ''));
      out.push((block.content ?? '').replace(/\r?\n$/, ''));
      out.push('```');
      break;
    }
    case 'image':
      out.push(`![${block.caption ?? ''}](${assetRef(block.src ?? '')})`);
      if (block.caption) out.push(`*${block.caption}*`);
      break;
    case 'audio':
      out.push(`[音频${block.caption ? `：${block.caption}` : ''}](${assetRef(block.src ?? '')})`);
      break;
    case 'embed':
      out.push(`[嵌入${block.caption ? `：${block.caption}` : ''}](${assetRef(block.src ?? '')})`);
      break;
    case 'latex':
      out.push('$$');
      out.push((block.content ?? '').trim());
      out.push('$$');
      break;
    default:
      if (block.content) out.push(String(block.content));
      break;
  }
  return out;
}

/** 一张纸 → markdown 行数组（含小标题与整纸来源） */
export function renderSheet(sheet: LooseSheet, seq: number): string[] {
  const template = sheet.template ? ` · ${sheet.template}` : '';
  // P5 补：output 纸名优先用落库 title，缺失才回退序号
  const name = (sheet.title ?? '').trim() || `活页纸 ${seq}`;
  const out: string[] = [`### ${name}${template}`, ''];
  for (const block of sheet.blocks) {
    const lines = renderBlock(block);
    if (lines.length) out.push(...lines, '');
  }
  const src = sourceLine(sheet.source);
  if (src) out.push(`*${src}*`, '');
  return out;
}

/** 一页的多张纸（order 大者在前，与阅读器展示序一致） */
export function renderPageSheets(sheets: LooseSheet[]): string[] {
  const sorted = [...sheets].sort((a, b) => b.order - a.order || a.id.localeCompare(b.id));
  const out: string[] = [];
  sorted.forEach((sheet, i) => out.push(...renderSheet(sheet, i + 1)));
  return out;
}

/** 导出文件落到 books/<id>/exports 时，把 assets 引用改写为 ../assets/ 可读相对路径 */
export function rebaseAssetsForExport(lines: string[]): string[] {
  return lines.map((line) => line.replace(/\]\((assets\/)/g, '](../assets/'));
}

/** 便于调用方拼路径（导出目录 → 资产目录） */
export function exportAssetsHint(bookId: string): string {
  return path.posix.join('books', bookId, 'assets');
}
