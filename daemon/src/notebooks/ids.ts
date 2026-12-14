/**
 * 笔记本块 id 稳定性（P6 遗留①修复）
 *
 * 背景：`update_notebook` 是「整本覆盖」写入（无块级 diff），历史实现里
 * `normalizeNotebookBlocks` 对没有 id 的块一律 `makeBlockId()` 重新生成，
 * 于是**每次保存后所有普通块 id 都变**（只有前端带回 id 的 ref 块稳定）。
 * 后果：外部系统（旁批引用、导出链接、MCP 侧记下的 block_id）按块 id 书签会全线失效。
 *
 * 修复分两层，缺一不可：
 * 1. 前端（web-src/notebook/blocks.js）把 `data-block-id` 保存在 doc 的节点 attrs 里，保存时原样回传；
 * 2. 本模块做服务端兜底：即使前端没回传（旧版本前端、Agent 直接传 blocks、
 *    或复制粘贴导致 id 重复被清空），也按「位置 + 类型」把上一版 id 找回，
 *    让「编辑正文」这类最常见的保存不再洗掉全部 id。
 *
 * 纯函数、无 I/O，便于单测与复用。
 */
import type { NotebookBlock } from './types.js';

/** 对齐统计（仅用于日志/自检，不进入响应体） */
export interface AlignStats {
  /** 自身带回 id 且与上一版一致的块数（正常编辑路径应接近全部） */
  matched: number;
  /** 靠位置/邻域找回上一版 id 的块数（前端未回传时的兜底） */
  restored: number;
  /** 确实找不到归属、保留为全新 id 的块数（真正的插入块） */
  fresh: number;
}

export interface AlignResult {
  blocks: NotebookBlock[];
  stats: AlignStats;
}

/**
 * 入参净化：清掉重复的块 id。
 *
 * `normalizeNotebookBlocks` 遇到重复 id 会直接 422（这是对的：落盘前必须唯一），
 * 但「复制粘贴一段带 data-block-id 的段落」会天然造出重复 id。
 * 这里把后出现的重复 id 视作「新块」清空，交给 normalize 重新生成，
 * 再经 `alignBlockIds` 按位置找回合理 id —— 用户不会因为粘贴内容就保存失败。
 */
export function dedupeBlockIds(raw: unknown[]): unknown[] {
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const src = item as Record<string, unknown>;
    const id = String(src.id ?? '').trim();
    if (!id) return item;
    if (seen.has(id)) {
      const next = { ...src };
      delete next.id;
      return next;
    }
    seen.add(id);
    return item;
  });
}

/**
 * 把 next 的块 id 尽量对齐到 prev（上一版）：
 * 1. 先认「自带且命中上一版」的 id（前端回传 data-block-id 的主路径）；
 * 2. 其余块按「内容相似度 + 位置邻近」打分，**全局从高分到低分贪心配对**
 *    （见 buildCandidates / SCORE_MIN）；
 * 3. 配不上的 → 保留 normalize 生成的新 id（真新增块）。
 *
 * 为什么第 2 轮不能只看索引位置：`update_notebook` 是整本覆盖写入，
 * 用户在中间插一段时，后面所有块的索引都会 +1。若只按位置找回，
 * 新插入的段会抢走原位置的 id，原块再抢下一位置的 id —— 一插就全漂移。
 * 打分后「内容几乎一致 + 位移 1 位」的配对分数远高于「同位置但内容全不同」，
 * 插入/删除段落时只有真正变化的块受影响。
 *
 * 上一版 id 一旦被占用即标记 taken，保证结果内 id 唯一（与 normalize 的 422 约束一致）。
 */
export function alignBlockIds(prev: NotebookBlock[], next: NotebookBlock[]): AlignResult {
  const prevIds = new Set(prev.map((b) => String(b?.id ?? '')).filter(Boolean));
  const taken = new Set<string>();
  const blocks = next.map((b) => ({ ...b }));
  const stats: AlignStats = { matched: 0, restored: 0, fresh: 0 };
  const locked = blocks.map(() => false);

  // 第 1 轮：自带 id 命中上一版
  for (let i = 0; i < blocks.length; i++) {
    const id = String(blocks[i]?.id ?? '');
    if (id && prevIds.has(id) && !taken.has(id)) {
      taken.add(id);
      locked[i] = true;
      stats.matched += 1;
    }
  }

  // 第 2 轮：相似度 + 位置的全局贪心配对
  for (const pair of buildCandidates(prev, blocks, locked, taken)) {
    if (locked[pair.index] || taken.has(pair.id)) continue;
    blocks[pair.index].id = pair.id;
    taken.add(pair.id);
    locked[pair.index] = true;
    stats.restored += 1;
  }

  // 第 3 轮：真新增（若自身 id 已被占用则重发一个，避免与已锁定块撞车）
  for (let i = 0; i < blocks.length; i++) {
    if (locked[i]) continue;
    const own = String(blocks[i]?.id ?? '');
    if (!own || taken.has(own)) {
      blocks[i].id = `b${i + 1}_${Math.random().toString(16).slice(2, 8)}`;
    }
    taken.add(blocks[i].id);
    locked[i] = true;
    stats.fresh += 1;
  }

  return { blocks, stats };
}

/** 配对阈值：低于它的候选宁可当作新块，也不硬塞旧 id（避免"插入即漂移"） */
const SCORE_MIN = 0.6;
/** 只在 ±2 位内找候选：块级覆盖写入的位移极少超过两段，同时把复杂度控制在 O(n) */
const MAX_DRIFT = 2;

interface Pair {
  index: number;
  id: string;
  score: number;
  /** 与上一版的位置差（同分时优先位移更小的配对，结果可复现） */
  drift: number;
}

/**
 * 生成候选配对并按分数降序返回。
 * 分数 = 内容相似度（0~1） + 位置邻近加成（同位 0.5 / ±1 0.3 / ±2 0.1）。
 * 类型必须一致（heading 的 id 不会被 p 抢走）。
 */
function buildCandidates(
  prev: NotebookBlock[],
  next: NotebookBlock[],
  locked: boolean[],
  taken: Set<string>,
): Pair[] {
  const pairs: Pair[] = [];
  for (let i = 0; i < next.length; i++) {
    if (locked[i]) continue;
    const type = next[i]?.type;
    const text = blockText(next[i]);
    for (let j = Math.max(0, i - MAX_DRIFT); j <= Math.min(prev.length - 1, i + MAX_DRIFT); j++) {
      const cand = prev[j];
      const id = String(cand?.id ?? '');
      if (!id || taken.has(id) || cand.type !== type) continue;
      const score = similarity(text, blockText(cand)) + positionBonus(i, j);
      if (score < SCORE_MIN) continue;
      pairs.push({ index: i, id, score, drift: Math.abs(i - j) });
    }
  }
  // 稳定排序：同分时优先位置更近的，结果可复现
  pairs.sort((a, b) => b.score - a.score || a.drift - b.drift);
  return pairs;
}

/** 位置邻近加成 */
function positionBonus(i: number, j: number): number {
  const d = Math.abs(i - j);
  if (d === 0) return 0.5;
  if (d === 1) return 0.3;
  return 0.1;
}

/** 块文本（用于判断"这两块是不是同一段"） */
function blockText(block: NotebookBlock | undefined): string {
  if (!block) return '';
  if (typeof block.content === 'string') return block.content;
  const items = (block as unknown as { items?: unknown }).items;
  return Array.isArray(items) ? items.map((x) => String(x)).join('') : '';
}

/**
 * 文本相似度（字符 bigram Dice 系数）。
 * - 都为空：视为同一块（空段落被保留/移动）；
 * - 一方为空：给中性分 0.6 —— 在空段落里开始打字是最常见的编辑，不该换 id；
 * - 单字文本退化为全等判断。
 */
function similarity(a: string, b: string): number {
  const x = a.replace(/\s+/g, ' ').trim();
  const y = b.replace(/\s+/g, ' ').trim();
  if (!x && !y) return 1;
  if (!x || !y) return 0.6;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const gx = grams(x);
  const gy = grams(y);
  let inter = 0;
  for (const [g, c] of gx) inter += Math.min(c, gy.get(g) ?? 0);
  return (2 * inter) / (x.length - 1 + (y.length - 1));
}
