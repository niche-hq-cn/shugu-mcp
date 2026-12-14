/**
 * 教学程度标注的 Markdown 导出片段（P6）。
 *
 * 为什么单独成文件而不是塞进 index.ts 的导出路由：
 * 1) 路由文件已经 1386 行，教学分组规则属于「导出格式」，与路由无关；
 * 2) PDF 侧同类逻辑在 export/teaching-export.ts，两边并列，便于同步改标签；
 * 3) 纯函数、零依赖，可以直接被验收脚本 import 做断言。
 *
 * 输出口径（spec §11）：
 * - 按教学程度分组：核心 / 熟悉 / 跳过 / 未涉及 / 未标程度；
 * - 分组内保持标注原有顺序（服务端按页给出，已按创建时间稳定）；
 * - 贴纸作为引用块跟在所属标注下，一行一张，保留 [课堂]/[PPT]/[课外] 徽章原文。
 */
import type { BBox } from '../types.js';

/** 与前端 teaching-interact.js、PDF 图例页保持一致的措辞 */
export const MD_TEACHING_LABEL: Record<string, string> = {
  core: '核心（课堂强调）',
  familiar: '熟悉（已讲过）',
  skip: '跳过（讲者明确略过）',
  unmentioned: '未涉及（材料中未涉及，未获课堂说明，需自行判断）',
  unlabeled: '未标程度',
};

/** 导出侧只需要这些字段，避免和 daemon 内部 Annotation 强耦合 */
export interface MdTeachingAnnotation {
  type: string;
  teaching?: string;
  loose?: boolean;
  rect?: BBox;
  note?: string | null;
  stickers?: { id: string; text: string; tone: string }[];
  anchor: { page: number; quote?: string; pages?: number[]; spans?: { page: number; quote?: string }[] };
}

const GROUP_ORDER = ['core', 'familiar', 'skip', 'unmentioned', 'unlabeled'] as const;

function groupOf(ann: MdTeachingAnnotation): string {
  const t = ann.teaching ?? '';
  return (GROUP_ORDER as readonly string[]).includes(t) ? t : 'unlabeled';
}

function quoteFor(ann: MdTeachingAnnotation, page: number): string {
  const seg = ann.anchor.spans?.find((s) => s.page === page);
  return (seg?.quote ?? ann.anchor.quote ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 生成某一页的教学程度分组行。
 * @param anns 该页涉及的标注（含跨页标注，会按页取自己的 quote 片段）
 * @param page 当前页号
 * @returns markdown 行数组；该页没有教学框时返回空数组，调用方据此跳过小节
 */
export function renderTeachingSection(anns: MdTeachingAnnotation[], page: number): string[] {
  const boxes = anns.filter((a) => a.type === 'box');
  if (!boxes.length) return [];

  const buckets = new Map<string, MdTeachingAnnotation[]>();
  for (const a of boxes) {
    const g = groupOf(a);
    const arr = buckets.get(g) ?? [];
    arr.push(a);
    buckets.set(g, arr);
  }

  const out: string[] = ['### 教学程度', ''];
  for (const g of GROUP_ORDER) {
    const list = buckets.get(g);
    if (!list?.length) continue;
    out.push(`**${MD_TEACHING_LABEL[g]}**（${list.length}）`, '');
    for (const a of list) {
      const q = quoteFor(a, page) || (a.loose ? '（自由矩形框，无文字锚点）' : '');
      const note = a.note ? ` — ${a.note}` : '';
      out.push(`- **${q}**${note}`);
      for (const s of a.stickers ?? []) {
        const text = (s.text ?? '').replace(/\s+/g, ' ').trim();
        if (text) out.push(`  > 贴纸：${text}`);
      }
    }
    out.push('');
  }
  // 去掉末尾多余空行，由调用方统一补
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}
