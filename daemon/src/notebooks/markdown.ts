/**
 * P6 独立笔记本（D14）Markdown 导出。
 *
 * 验收项④：**导出 md 时 ref 展开为带出处内容**——因此这里不是简单序列化块，
 * 而是把 ref 解析快照「就地展开」并追加出处行；失效 ref 保留显式占位（不静默丢弃）。
 *
 * 与 sheets/markdown.ts 的分工：块级渲染规则保持同构（都是 D13 块模型 → md），
 * 但活页纸导出追求紧凑（页内嵌纸），笔记本导出追求可独立阅读（带引用出处）。
 */
import type { LooseSheet, SheetBlock } from '../types.js';
import { blockText } from './refs.js';
import type { Notebook, NotebookBlock, RefSnapshot } from './types.js';

function renderSourceLine(source?: { title: string; page?: number | string | null } | null): string {
  if (!source?.title) return '';
  return source.page !== undefined && source.page !== null && source.page !== ''
    ? `《${source.title}》P${source.page}`
    : `《${source.title}》`;
}

/** 普通 D13 块 → md */
export function renderBlockMd(block: SheetBlock): string {
  const c = block.content ?? '';
  switch (block.type) {
    case 'heading': {
      const level = Math.min(3, Math.max(1, Number(block.level ?? 2)));
      return `${'#'.repeat(level + 1)} ${c}`.trimEnd();
    }
    case 'list': {
      const items = Array.isArray(block.items) ? block.items : [];
      return items
        .map((it, i) => {
          const text = typeof it === 'string' ? it : String((it as Record<string, unknown>).text ?? '');
          return block.ordered ? `${i + 1}. ${text}` : `- ${text}`;
        })
        .join('\n');
    }
    case 'task': {
      const items = Array.isArray(block.items) ? block.items : [];
      return items
        .map((it) => {
          const rec = (it ?? {}) as Record<string, unknown>;
          return `- [${rec.checked ? 'x' : ' '}] ${String(rec.text ?? '')}`;
        })
        .join('\n');
    }
    case 'table': {
      const headers = block.headers ?? [];
      const rows = block.rows ?? [];
      const head = headers.length
        ? `| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |`
        : '';
      const body = rows.map((r) => `| ${r.join(' | ')} |`).join('\n');
      return [head, body].filter(Boolean).join('\n');
    }
    case 'quote': {
      const body = c
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      const src = renderSourceLine(block.source);
      return src ? `${body}\n>\n> —— ${src}` : body;
    }
    case 'code':
      return `\`\`\`${block.lang ?? ''}\n${c}\n\`\`\``;
    case 'latex':
      return `$$\n${c}\n$$`;
    case 'image':
      return `![${block.caption ?? '图片'}](${block.src ?? ''})`;
    case 'audio':
      return `[音频${block.caption ? `：${block.caption}` : ''}](${block.src ?? ''})`;
    case 'embed':
      return block.caption ? `[${block.caption}](${block.src ?? ''})` : `[${block.src ?? ''}](${block.src ?? ''})`;
    default:
      return c;
  }
}

/** 整张活页纸展开（引用 sheet 时用） */
function renderSheetMd(sheet: LooseSheet): string {
  const body = sheet.blocks
    .map((b) => renderBlockMd(b))
    .filter((t) => t.trim())
    .join('\n\n');
  const src = renderSourceLine(sheet.source);
  return src ? `${body}\n\n> 出处：${src}` : body;
}

/**
 * ref 快照 → md（带出处）。
 * 失效时保留占位块，便于导出文件仍能看出「这里原本有一处引用」。
 */
export function renderRefMd(snapshot: RefSnapshot): string {
  if (snapshot.status === 'invalid') {
    return `> ⚠️ 已失效引用：${snapshot.kind} ${snapshot.id}（${snapshot.reason ?? 'UNKNOWN'}）`;
  }
  const sourceTitle = snapshot.kind === 'annotation' ? renderSourceLine(snapshot.source ?? null) : '';
  const bookLine = snapshot.title ? `《${snapshot.title}》` : '';
  const where = [bookLine + snapshot.label].filter(Boolean).join(' · ');

  if (snapshot.kind === 'annotation') {
    const quote = (snapshot.annotation?.anchor?.quote ?? snapshot.text ?? '').trim();
    const note = (snapshot.annotation?.note ?? '').trim();
    const lines = [`> ${quote}`];
    if (note) lines.push(`>`, `> 📝 ${note}`);
    lines.push(`>`, `> —— ${where}${sourceTitle ? `，${sourceTitle}` : ''}`);
    return lines.join('\n');
  }
  if (snapshot.kind === 'sheet' && snapshot.sheet) {
    return `#### 引用 · ${where}\n\n${renderSheetMd(snapshot.sheet)}`;
  }
  // sheet_block
  const text = (snapshot.text ?? '').trim();
  return `> ${text.replace(/\n/g, '\n> ')}\n>\n> —— ${where}`;
}

/** 笔记本 → 完整 md（含标题与引用解析结果） */
export function renderNotebookMd(notebook: Notebook, refs: Record<string, RefSnapshot>): string {
  const parts: string[] = [`# ${notebook.title}`, '', `> 更新于 ${notebook.updated_at}`, ''];
  for (const block of notebook.blocks as NotebookBlock[]) {
    if (block.type === 'ref') {
      const snap = refs[block.id];
      parts.push(snap ? renderRefMd(snap) : `> ⚠️ 已失效引用：${block.ref?.kind ?? '?'} ${block.ref?.id ?? '?'}`);
      continue;
    }
    const md = renderBlockMd(block as SheetBlock);
    if (md.trim()) parts.push(md);
  }
  return parts.join('\n\n').replace(/\n{3,}/g, '\n\n') + '\n';
}
