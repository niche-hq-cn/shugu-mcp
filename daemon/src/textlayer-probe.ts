/**
 * 文字层质量探测（P15）：识别「扫描件 + 极少量广告文字层」的伪文字版 PDF。
 *
 * 背景问题：某些扫描版教材被第三方在少数几页叠加了广告文字（如「获取更多资料…加微信」），
 * pdfjs 能提取到几十个字符，旧分流逻辑只要有字就当「文本型 PDF」，于是跳过 OCR，
 * 结果整本书没有可标注文本（实测：530 页 / 92 字 / 4 页有字）。
 *
 * 判定只看两件事：有字页占比 + 平均每页字符数。真正可读的文字版教材每页都在数百字以上，
 * 与「少数页几十字广告」有数量级差距，因此阈值取保守值，避免把正常书误判成扫描版。
 *
 * 只做采样（≤30 页），代价远低于全书 generateTextMap，可在导入早期拦截。
 */
import { readFile } from 'node:fs/promises';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** 判定阈值：改这里等于改口径，务必同步 docs/CHANGELOG.md 与 DESIGN.md §11 */
export const TEXT_LAYER_THRESHOLDS = {
  /** 采样页上限 */
  sampleLimit: 30,
  /** 有字页占比低于此值 → 视为扫描版（真文字版几乎页页有字） */
  minPagesWithTextRatio: 0.5,
  /** 采样页平均字符数低于此值 → 视为扫描版（真文字版每页通常数百字） */
  minCharsPerPage: 120,
} as const;

export type TextLayerVerdict = 'native' | 'sparse' | 'empty';

export interface TextLayerProbe {
  /** PDF 总页数 */
  pages: number;
  /** 实际采样的页码（1-based，升序） */
  sampled_pages: number[];
  /** 采样中有字的页数 */
  pages_with_text: number;
  /** 采样页累计字符数（去首尾空白后计长） */
  chars_total: number;
  /** 采样页平均字符数（分母为采样页数） */
  chars_per_page: number;
  /** 有字页的平均字符数（无有字页时为 0） */
  chars_per_text_page: number;
  /** 单页最大字符数 */
  max_chars_per_page: number;
  verdict: TextLayerVerdict;
  thresholds: typeof TEXT_LAYER_THRESHOLDS;
  /** 有字页明细（最多 12 条，供 UI/日志展示「哪几页只有广告」） */
  text_pages: Array<{ page: number; chars: number }>;
}

/** 采样页挑选：少页全测；多页取开头 3 页（广告常贴在封面/版权页）+ 均匀抽样补足 */
export function pickSamplePages(total: number, limit: number = TEXT_LAYER_THRESHOLDS.sampleLimit): number[] {
  if (total <= 0) return [];
  if (total <= limit) return Array.from({ length: total }, (_, i) => i + 1);
  const picked = new Set<number>();
  for (const p of [1, 2, 3]) if (p <= total) picked.add(p);
  const rest = limit - picked.size;
  const step = total / rest;
  for (let i = 0; i < rest; i++) {
    const p = Math.min(total, Math.max(1, Math.round((i + 1) * step)));
    picked.add(p);
  }
  return [...picked].sort((a, b) => a - b);
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** 探测一本书的文字层密度。任一页读取失败按「该页无字」计入，不中断整体探测。 */
export async function probeTextLayer(
  pdfPath: string,
  opts: { sampleLimit?: number } = {},
): Promise<TextLayerProbe> {
  const buf = await readFile(pdfPath);
  const doc = await getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;

  try {
    const total = doc.numPages;
    const sampled = pickSamplePages(total, opts.sampleLimit ?? TEXT_LAYER_THRESHOLDS.sampleLimit);
    let charsTotal = 0;
    let pagesWithText = 0;
    let maxChars = 0;
    const textPages: Array<{ page: number; chars: number }> = [];

    for (const pno of sampled) {
      let chars = 0;
      try {
        const page = await doc.getPage(pno);
        const tc = await page.getTextContent();
        for (const raw of tc.items as unknown[]) {
          const str = (raw as { str?: unknown }).str;
          if (typeof str !== 'string') continue;
          chars += str.trim().length ? str.replace(/\s+/g, '').length : 0;
        }
        page.cleanup?.();
      } catch {
        chars = 0;
      }
      charsTotal += chars;
      if (chars > 0) {
        pagesWithText++;
        if (textPages.length < 12) textPages.push({ page: pno, chars });
      }
      if (chars > maxChars) maxChars = chars;
    }

    const sampledCount = sampled.length || 1;
    const charsPerPage = charsTotal / sampledCount;
    const ratio = pagesWithText / sampledCount;
    const verdict: TextLayerVerdict =
      charsTotal === 0
        ? 'empty'
        : ratio < TEXT_LAYER_THRESHOLDS.minPagesWithTextRatio ||
            charsPerPage < TEXT_LAYER_THRESHOLDS.minCharsPerPage
          ? 'sparse'
          : 'native';

    return {
      pages: total,
      sampled_pages: sampled,
      pages_with_text: pagesWithText,
      chars_total: charsTotal,
      chars_per_page: round(charsPerPage),
      chars_per_text_page: round(pagesWithText ? charsTotal / pagesWithText : 0),
      max_chars_per_page: maxChars,
      verdict,
      thresholds: TEXT_LAYER_THRESHOLDS,
      text_pages: textPages,
    };
  } finally {
    await doc.destroy?.();
  }
}

/** 给人看的一句话结论：后端口径统一，前端与 CLI 直接复用，避免各写一套文案 */
export function describeTextLayer(probe: TextLayerProbe): string {
  if (probe.verdict === 'native') {
    return `文字层正常（采样 ${probe.sampled_pages.length} 页，平均 ${probe.chars_per_page} 字/页）`;
  }
  const head =
    probe.verdict === 'empty'
      ? '未检测到任何文字层'
      : `文字层异常稀疏（采样 ${probe.sampled_pages.length} 页，仅 ${probe.pages_with_text} 页有字，平均 ${probe.chars_per_page} 字/页，最多 ${probe.max_chars_per_page} 字/页）`;
  const where = probe.text_pages.length
    ? `；有字页：${probe.text_pages.map((t) => `P${t.page}(${t.chars}字)`).join('、')}`
    : '';
  return `${head}${where}`;
}
