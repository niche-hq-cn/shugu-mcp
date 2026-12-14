/**
 * 书蛊 · 教学程度标注渲染层（P3）
 *
 * 设计真源：temp/spec-teaching-level-mark.md §3（视觉映射）、§4（贴纸模型）、
 *           §10.5（渲染）、§16（实时协作约束）、§17（性能预算）
 *
 * 职责边界（刻意收窄，便于后续 P4/P5 扩展）：
 *   只负责「把 annotations 中的 box 与 stickers 画到覆盖层」。
 *   不写库、不发网络请求、不改 reader.js 的 state；数据全部由调用方每次传入。
 *
 * 分层（z-index，spec §10.5）：
 *   #pdf-canvas 0 → #text-layer / #charbox-canvas 2 → #overlay 3 → 框层 4 → 贴纸层 5
 *   - 框：独立 SVG 矢量层，rect 坐标单位 CSS px = PDF pt × scale
 *   - 贴纸：绝对定位 DOM（便于文本选择/点击展开），1pt 基准排版 + transform: scale() 跟随缩放
 *
 * 性能四项（spec §17.3，P3 起必须一并实现，不允许后补）：
 *   1) scheduleDraw()：rAF 合并，一帧最多一次重绘；
 *   2) 节点 key 复用：框 key=`box:{annId}:{i}`、贴纸 key=`sticker:{stickerId}`，复用节点只改样式/文本；
 *   3) layoutCache[page]：签名未变直接复用上次布局结果，不重跑分组与兜底放置；
 *   4) 禁放区增量维护：forbiddenByPage 按 annId 增删，标注变动只动受影响条目。
 *
 * 后续期次落点（本文件已留位，勿在别处另起炉灶）：
 *   P4 → computeStickerPlacements() 内接精排（实测字高、展开态、多列试探）；
 *   P5 → data-lease 呼吸态与按钮置灰（spec §16.6）；本模块只认 dataset，不自行发 WS。
 */

/* ------------------------------------------------------------------ */
/* 常量（唯一来源，禁止在函数内散落魔法数）                              */
/* ------------------------------------------------------------------ */

/**
 * 教学程度 → 视觉映射（spec §3）。
 * 与 daemon/src/teaching.ts 的 DEFAULT_TEACHING_VISUAL 保持一致：
 * 改色值必须两边同改，否则阅读器与导出 PDF 会出现色差。
 */
export const TEACHING_VISUAL = {
  core: { color: '#B4232A', width: 2.0, dash: 'solid', fill: 0.06, stickerTone: 'core' },
  familiar: { color: '#1F3A6E', width: 1.5, dash: 'solid', fill: 0, stickerTone: 'familiar' },
  skip: { color: '#8A8A8A', width: 1.0, dash: 'dashed', fill: 0, stickerTone: 'skip' },
  unmentioned: { color: '#C97B1E', width: 1.0, dash: 'dotted', fill: 0, stickerTone: 'unmentioned' },
};

/** teaching 缺省时的全局默认（spec §3 优先级末位） */
export const TEACHING_FALLBACK = {
  color: '#1F3A6E',
  width: 1.5,
  dash: 'solid',
  fill: 0,
  stickerTone: 'plain',
};

/** 线型 → SVG stroke-dasharray（单位 pt，绘制时再 × scale） */
const DASH_PATTERN = { solid: [], dashed: [4, 3], dotted: [1, 2] };

/** 贴纸几何（spec §4.3 / §5.6，单位 pt 或基准 px） */
export const STICKER_LAYOUT = {
  w: 132, // 固定宽 132pt（约 4.66cm），保证右侧窄栏放得下
  gap: 6, // 贴纸与标注框的最小间距
  step: 4, // 兜底纵向试探步进
  pad: 8, // 距页边
  stackGap: 4, // 同列相邻贴纸间距
  lineChars: 22, // 1 行约 22 字（估算折叠溢出用，不做 reflow 测量）
  collapseLines: 2, // 折叠 2 行
  minReadPx: 9, // 最小可读字号（spec §10.5）
  baseFontPx: 11, // 1pt=1px 基准下的字号
};

/** 贴纸色条/底色调（spec §3 末列） */
const STICKER_TONE_COLOR = {
  core: '#B4232A',
  familiar: '#1F3A6E',
  skip: '#8A8A8A',
  unmentioned: '#C97B1E',
  plain: '#6B7280',
};

/** 贴纸折叠态占位高度估算：padding 上下 6+6，行高 15（与 teaching.css 对齐） */
const STICKER_METRICS = { padY: 6, lineHeight: 15 };

/* ------------------------------------------------------------------ */
/* 模块内状态                                                          */
/* ------------------------------------------------------------------ */

const dom = {
  mounted: false,
  boxLayer: null, // <svg>
  stickerLayer: null, // <div>
};

/** 已绘制节点池：key → Element（节点 key 复用，spec §17.3-2） */
const nodePool = new Map();

/** 每页布局缓存：page → { sig, boxes, stickers }（spec §17.3-3） */
const layoutCache = new Map();

/** 每页禁放区：page → Map<annId, { sig, boxes }>（spec §17.3-4，pt 坐标） */
const forbiddenByPage = new Map();

/** rAF 合并句柄 */
let rafHandle = 0;
let pendingCtx = null;

/** 运行指标（供 scripts/p3-render-acceptance.mjs 读取，不做业务逻辑） */
const stats = {
  draws: 0,
  scheduled: 0,
  coalesced: 0, // 被 rAF 合并掉的重绘请求数
  layoutComputes: 0,
  layoutHits: 0,
  forbiddenDiff: 0, // 禁放区增量更新条目数
  lastDrawMs: 0,
  maxDrawMs: 0,
  boxNodes: 0,
  stickerNodes: 0,
  relayouts: 0, // 实测尺寸回填后的重排次数（每页上限 2）
  relayoutsByPage: new Map(),
};

/** 点击回调（由 reader.js 注入，保持本模块不依赖 reader 内部函数） */
let callbacks = { onBoxClick: null, onStickerClick: null };

/* ------------------------------------------------------------------ */
/* 对外接口                                                            */
/* ------------------------------------------------------------------ */

/** 挂载覆盖层（幂等）；pageWrap 为 #page-wrap */
export function mountTeachingLayer(pageWrap) {
  if (!pageWrap) return;
  if (dom.mounted && dom.boxLayer?.isConnected) return;

  let boxLayer = pageWrap.querySelector('.teach-box-layer');
  if (!boxLayer) {
    boxLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    boxLayer.setAttribute('class', 'teach-box-layer');
    boxLayer.setAttribute('aria-hidden', 'true');
    pageWrap.appendChild(boxLayer);
  }
  let stickerLayer = pageWrap.querySelector('.teach-sticker-layer');
  if (!stickerLayer) {
    stickerLayer = document.createElement('div');
    stickerLayer.className = 'teach-sticker-layer';
    pageWrap.appendChild(stickerLayer);
  }
  dom.boxLayer = boxLayer;
  dom.stickerLayer = stickerLayer;
  dom.mounted = true;
}

/** 注入点击回调（reader.js 侧负责弹 popover，本模块只管画和派发） */
export function setTeachingCallbacks(next = {}) {
  callbacks = { ...callbacks, ...next };
}

/**
 * 重绘请求入口（rAF 合并）。
 * ctx: { annotations, page, scale, pageSize: { width, height } }，pageSize 单位 pt。
 */
export function scheduleTeachingDraw(ctx) {
  if (!ctx) return;
  pendingCtx = ctx;
  stats.scheduled += 1;
  if (rafHandle) {
    stats.coalesced += 1;
    return;
  }
  rafHandle = requestAnimationFrame(() => {
    rafHandle = 0;
    const job = pendingCtx;
    pendingCtx = null;
    if (job) drawNow(job);
  });
}

/** 立即重绘（翻页/换书后需要同步呈现时用，跳过 rAF 等待） */
export function flushTeachingDraw(ctx) {
  if (ctx) pendingCtx = ctx;
  const job = pendingCtx;
  pendingCtx = null;
  if (rafHandle) {
    cancelAnimationFrame(rafHandle);
    rafHandle = 0;
  }
  if (job) drawNow(job);
}

/** 丢弃某页布局缓存（标注内容变了但签名算不出来时的保险丝） */
export function invalidateTeachingLayout(page) {
  if (page === undefined) layoutCache.clear();
  else layoutCache.delete(Number(page));
}

/** 换书/卸载时清空：节点、缓存、禁放区全丢，避免跨书串页 */
export function resetTeachingLayer() {
  nodePool.clear();
  layoutCache.clear();
  forbiddenByPage.clear();
  measureCache.clear();
  pendingCtx = null;
  if (rafHandle) {
    cancelAnimationFrame(rafHandle);
    rafHandle = 0;
  }
  if (dom.boxLayer) dom.boxLayer.replaceChildren();
  if (dom.stickerLayer) dom.stickerLayer.replaceChildren();
}

/** 运行指标快照（验收用，返回副本避免外部改状态） */
export function teachingStats() {
  const { relayoutsByPage, ...rest } = stats;
  return { ...rest, relayoutsByPage: Object.fromEntries(relayoutsByPage) };
}

/** 贴纸几何（P4 精排、P5 拖动共用同一套估算，避免两处漂移） */
export function estimateStickerHeight(text = '', collapsed = true) {
  const chars = [...String(text)].length;
  const lines = Math.max(1, Math.ceil(chars / STICKER_LAYOUT.lineChars));
  const shown = collapsed ? Math.min(lines, STICKER_LAYOUT.collapseLines) : lines;
  return STICKER_METRICS.padY * 2 + shown * STICKER_METRICS.lineHeight;
}

/* ------------------------------------------------------------------ */
/* 数据取用（loose 分支在此统一处理，spec §12.3）                        */
/* ------------------------------------------------------------------ */

/** 本页涉及的标注页集合 */
function annPages(ann) {
  const a = ann?.anchor;
  if (!a) return [];
  if (Array.isArray(a.pages) && a.pages.length) return a.pages.map(Number);
  if (Array.isArray(a.spans) && a.spans.length) {
    return Array.from(new Set(a.spans.map((s) => Number(s.page))));
  }
  return typeof a.page === 'number' ? [a.page] : [];
}

/**
 * 取本页几何盒子（pt）。
 * loose 自由矩形：坐标系完全由 rect 决定，不查 textmap（spec §12.3）。
 */
function boxesForPage(ann, page) {
  if (ann?.loose && Array.isArray(ann.rect) && ann.rect.length === 4) {
    return annPages(ann).includes(Number(page)) || !annPages(ann).length ? [ann.rect] : [];
  }
  const a = ann?.anchor;
  if (!a) return [];
  const seg = (a.spans ?? []).find((s) => Number(s.page) === Number(page));
  if (seg) return seg.bboxes ?? [];
  return Number(a.page) === Number(page) ? a.bboxes ?? [] : [];
}

/** teaching → 视觉；box_style 显式字段 > teaching 派生 > 全局默认（spec §3 优先级） */
function resolveBoxVisual(ann) {
  const derived = ann?.box_style_derived;
  if (derived && derived.color) {
    return {
      color: derived.color,
      width: Number(derived.width ?? TEACHING_FALLBACK.width),
      dash: derived.dash ?? 'solid',
      fill: Number(derived.fill ?? 0),
      stickerTone: derived.stickerTone ?? TEACHING_FALLBACK.stickerTone,
    };
  }
  const explicit = ann?.box_style;
  if (explicit && explicit.color) {
    return {
      color: explicit.color,
      width: Number(explicit.width ?? TEACHING_FALLBACK.width),
      dash: explicit.dash ?? 'solid',
      fill: Number(explicit.fill ?? 0),
      stickerTone: explicit.stickerTone ?? TEACHING_FALLBACK.stickerTone,
    };
  }
  return TEACHING_VISUAL[ann?.teaching] ?? TEACHING_FALLBACK;
}

/** 行聚类：把逐字盒按行合并，再按「x 重叠 + 行距紧邻」合块（框要包住一段字，不能一行一个框） */
function clusterBoxes(boxes) {
  const rows = [];
  for (const b of boxes) {
    const mid = (b[1] + b[3]) / 2;
    const row = rows.find((r) => mid >= r.top - 0.6 && mid <= r.bottom + 0.6);
    if (!row) {
      rows.push({ top: b[1], bottom: b[3], left: b[0], right: b[2] });
      continue;
    }
    row.top = Math.min(row.top, b[1]);
    row.bottom = Math.max(row.bottom, b[3]);
    row.left = Math.min(row.left, b[0]);
    row.right = Math.max(row.right, b[2]);
  }
  rows.sort((a, b) => a.top - b.top);

  const blocks = [];
  for (const row of rows) {
    const h = Math.max(1, row.bottom - row.top);
    const last = blocks[blocks.length - 1];
    const xOverlap = last ? Math.min(last.right, row.right) - Math.max(last.left, row.left) : -1;
    const minW = Math.min(last ? last.right - last.left : 0, row.right - row.left);
    const near = last ? row.top - last.bottom <= h * 0.9 : false;
    if (last && near && xOverlap > minW * 0.5) {
      last.top = Math.min(last.top, row.top);
      last.bottom = Math.max(last.bottom, row.bottom);
      last.left = Math.min(last.left, row.left);
      last.right = Math.max(last.right, row.right);
    } else {
      blocks.push({ ...row });
    }
  }
  return blocks;
}

/* ------------------------------------------------------------------ */
/* 禁放区（spec §17.3-4：增量维护，不整页重算）                          */
/* ------------------------------------------------------------------ */

/**
 * 同步本页禁放区。
 * 只对「新增 / 版本变化 / 已删除」的标注做增删，未变化的条目直接复用上次结果。
 * 返回本页禁放区条目（pt 坐标）。
 */
function syncForbidden(page, anns) {
  const prev = forbiddenByPage.get(page) ?? new Map();
  const next = new Map();
  let changed = 0;
  for (const ann of anns) {
    const boxes = boxesForPage(ann, page);
    if (!boxes.length) continue;
    const sig = `${ann.rev ?? 0}|${ann.updated_at ?? ''}|${boxes.length}`;
    const hit = prev.get(ann.id);
    if (hit && hit.sig === sig) {
      next.set(ann.id, hit);
      continue;
    }
    // 外扩 2pt：贴纸不贴边（spec §5.1.2）
    next.set(ann.id, {
      sig,
      boxes: boxes.map((b) => [b[0] - 2, b[1] - 2, b[2] + 2, b[3] + 2]),
    });
    changed += 1;
  }
  const removed = [...prev.keys()].filter((id) => !next.has(id)).length;
  stats.forbiddenDiff += changed + removed;
  forbiddenByPage.set(page, next);
  return next;
}

function intersects(a, b) {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

/**
 * 文本层行框 → 行带（单位 pt，供软禁放使用）。
 *
 * textlayer 只产出 span.tl-ch（inline），没有行容器，所以按 offsetTop 分组聚合：
 * 同一行内取左右端极值，一条带就是一行可读文字。缩放换算用传入的 scale，
 * 保证与 computeLayout 的 pt 坐标系一致（否则缩放后贴纸会压字）。
 *
 * @param {number} scale 当前渲染缩放
 * @returns {Array<[number,number,number,number]>} [l,t,r,b]（pt）
 */
function textLineBands(scale) {
  const layer = document.getElementById('text-layer');
  if (!layer || !scale) return [];
  const spans = layer.querySelectorAll('span.tl-ch');
  if (!spans.length) return [];
  const byRow = new Map();
  for (const sp of spans) {
    const h = sp.offsetHeight;
    if (!h) continue;
    const t = sp.offsetTop;
    const l = sp.offsetLeft;
    const r = l + sp.offsetWidth;
    // 4px 容差归并：同一视觉行可能因字体基线产生 1~2px 抖动
    const key = String(Math.round(t / 4));
    const cur = byRow.get(key);
    if (cur) {
      cur[0] = Math.min(cur[0], l);
      cur[1] = Math.min(cur[1], t);
      cur[2] = Math.max(cur[2], r);
      cur[3] = Math.max(cur[3], t + h);
    } else {
      byRow.set(key, [l, t, r, t + h]);
    }
  }
  const out = [];
  for (const band of byRow.values()) {
    out.push([band[0] / scale, band[1] / scale, band[2] / scale, band[3] / scale]);
  }
  return out;
}

/** 贴纸实测盒（CSS px，未含 transform）：首帧后回填，第二帧起布局按真实尺寸排，避免估矮导致压叠 */
const measureCache = new Map();

/** 视觉放大倍数：DOM 用 transform: scale(k) 保证最小可读，布局空间是 pt，占位需按 k/scale 折算 */
function visualGrow(scale) {
  const k = Math.max(scale, STICKER_LAYOUT.minReadPx / STICKER_LAYOUT.baseFontPx);
  return scale > 0 ? k / scale : 1;
}

/** 候选列（pt）：右侧空白、左侧空白、页右边距、页左边距，按优先级去重 */
function stickerColumns(anchorBox, w, pageSize, bands) {
  const pad = STICKER_LAYOUT.pad;
  const gap = STICKER_LAYOUT.gap;
  let textRight = 0;
  let textLeft = pageSize.width;
  for (const b of bands) {
    textRight = Math.max(textRight, b[2]);
    textLeft = Math.min(textLeft, b[0]);
  }
  const cols = [];
  // ① 锚点右侧紧邻（最贴合「贴纸指着这段」的阅读动线）
  if (anchorBox) cols.push(anchorBox[2] + gap);
  // ② 全页文字右侧空白列
  if (textRight > 0) cols.push(textRight + gap);
  // ③ 页右边距
  cols.push(pageSize.width - w - pad);
  // ④ 页左边距 / 文字左侧空白
  cols.push(pad);
  if (textLeft < pageSize.width) cols.push(Math.max(pad, textLeft - w - gap));
  const seen = new Set();
  return cols.filter((x) => {
    if (!Number.isFinite(x) || x < pad || x + w > pageSize.width - 1) return false;
    const key = Math.round(x);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 无 pos 时的兜底放置（P4 精排）。
 *
 * @param {Array|null} anchorBox  锚点框（pt）
 * @param {number} w 贴纸宽（pt）
 * @param {number} h 贴纸高（pt）
 * @param {{width:number,height:number}} pageSize 页尺寸（pt）
 * @param {Array} occupied 硬禁放（标注框 + 已钉住贴纸），命中后会把自身追加进去
 * @param {Array} soft 软禁放（文本行带）
 * @returns {{x:number,y:number,overflow:boolean,softOverlap:boolean}}
 *   永不返回 null —— 放不下就贴右下角并标记 overflow，保证「一定看得见」。
 */
function fallbackPlace(anchorBox, w, h, pageSize, occupied, soft = []) {
  const pad = STICKER_LAYOUT.pad;
  const step = STICKER_LAYOUT.step;
  const top = anchorBox ? Math.max(pad, anchorBox[1]) : pad;
  const maxY = pageSize.height - h - pad;
  const cols = stickerColumns(anchorBox, w, pageSize, soft);

  const hardHit = (rect) => occupied.some((o) => intersects(rect, o));
  const softHit = (rect) => soft.some((o) => intersects(rect, o));

  // 第一轮：硬 + 软都不撞（既不压框也不压字）
  for (const x of cols) {
    for (let y = Math.min(top, maxY); y <= maxY; y += step) {
      const rect = [x, y, x + w, y + h];
      if (hardHit(rect) || softHit(rect)) continue;
      occupied.push(rect);
      return { x, y, overflow: false, softOverlap: false };
    }
  }
  // 第一轮补扫：锚点上方（框在页底时，贴纸往上走更自然）
  for (const x of cols) {
    for (let y = maxY; y >= pad; y -= step) {
      const rect = [x, y, x + w, y + h];
      if (hardHit(rect) || softHit(rect)) continue;
      occupied.push(rect);
      return { x, y, overflow: false, softOverlap: false };
    }
  }
  // 第二轮：只避硬禁放（允许压字边缘），标记 softOverlap 供 UI 降透明
  for (const x of cols) {
    for (let y = Math.min(top, maxY); y <= maxY; y += step) {
      const rect = [x, y, x + w, y + h];
      if (hardHit(rect)) continue;
      occupied.push(rect);
      return { x, y, overflow: false, softOverlap: true };
    }
  }
  // 终局：右下角，一定可见
  const x = Math.max(pad, pageSize.width - w - pad);
  const y = Math.max(pad, maxY);
  occupied.push([x, y, x + w, y + h]);
  return { x, y, overflow: true, softOverlap: true };
}

/* ------------------------------------------------------------------ */
/* 布局计算（结果进 layoutCache）                                       */
/* ------------------------------------------------------------------ */

/**
 * 行带指纹：把每条行带的四条边按整数折进两个滚动哈希。
 * 逐条拼接字符串在 40 行正文下也可接受，但每帧一次仍嫌浪费，这里用 O(n) 整数运算代替。
 */
function bandsFingerprint(bands) {
  if (!bands.length) return '0';
  let h1 = 0;
  let h2 = 0;
  for (const b of bands) {
    h1 = (h1 * 31 + Math.round(b[0]) * 7 + Math.round(b[2])) | 0;
    h2 = (h2 * 31 + Math.round(b[1]) + Math.round(b[3]) * 13) | 0;
  }
  return `${bands.length}:${h1}:${h2}`;
}

/** 布局签名：影响几何的因素全在这里，命中即复用 */
function buildSignature(anns, page, scale, pageSize, bands = []) {
  const parts = [`p${page}`, `s${scale.toFixed(4)}`, `w${pageSize.width}x${pageSize.height}`];
  // 行带指纹：文本层变化（换页/换缩放/重排/改版心宽度）必须让布局缓存失效，否则按旧空白排贴纸
  // 早期只取首尾行的 y，正文宽度变了但首尾 y 不变时会假命中（P4 验收 L7 暴露），这里改为全行带哈希
  parts.push(`lb${bandsFingerprint(bands)}`);
  for (const ann of anns) {
    parts.push(`${ann.id}:${ann.rev ?? 0}:${ann.updated_at ?? ''}:${ann.teaching ?? ''}`);
    for (const st of ann.stickers ?? []) {
      parts.push(`${st.id}:${st.updated_at ?? ''}:${st.layout ?? 'auto'}:${st.pos?.x ?? '-'},${st.pos?.y ?? '-'}:${st.collapsed === false ? 'e' : 'c'}`);
    }
  }
  return parts.join('|');
}

function computeLayout(anns, page, scale, pageSize, bands = []) {
  const forbidden = syncForbidden(page, anns);
  // occupied = 硬禁放（框 + 已钉住贴纸）；bands = 软禁放（文本行带，由 drawNow 统一算一次）
  const occupied = [];
  for (const entry of forbidden.values()) occupied.push(...entry.boxes);

  const boxes = [];
  const stickers = [];
  const pending = [];

  // 两阶段：先让 pinned 占位，再排 auto —— 否则 auto 先占会把 pinned 的落点挤掉（P4 验收 X4/L6）
  const layoutSpace = visualGrow(scale);
  // 贴纸之间的互压才需要前端挪位；压框/压正文属于服务端预排与视觉补偿的既知偏差，
  // 只标记不挪动，否则「服务端 pos 原样落地」这条口径会被打破（P3 B5/B7）
  const stickerOccupied = [];
  const placeOne = (ann, st, anchorBox, pinnedPhase) => {
    const measured = measureCache.get(st.id);
    // 高度取「实测 > 声明 > 估算」：估算只算行高，漏掉内边距与来源行，单用会比真实矮 10px 左右
    const h = Math.max(
      Number(st.box?.h ?? 0),
      Number(measured?.h ?? 0),
      estimateStickerHeight(st.text, st.collapsed !== false),
    );
    const w = Math.max(Number(st.box?.w ?? STICKER_LAYOUT.w), Number(measured?.w ?? 0));
    // 视觉盒 = DOM 尺寸 × k；布局空间是 pt（渲染时再乘 scale），故占位要按 k/scale 放大，
    // 否则 k > scale 的时刻（小缩放下的最小可读补偿）贴纸视觉上会比占位大，同列相邻就会压在一起
    const wOcc = w * layoutSpace;
    const hOcc = h * layoutSpace;
    const isPinned = (st.layout ?? 'auto') === 'pinned';
    let pos = st.pos;
    let overflow = false;
    let softOverlap = false;
    let relocated = false;

    const validPos = pos && Number.isFinite(pos.x) && Number.isFinite(pos.y);
    if (validPos && (isPinned || pinnedPhase)) {
      // 固定位：一律照服务端 pos 落（用户已拖定，不参与自动精排）
      const rect = [pos.x, pos.y, pos.x + wOcc, pos.y + hOcc];
      occupied.push(rect);
      stickerOccupied.push(rect);
    } else if (validPos) {
      const rect = [pos.x, pos.y, pos.x + wOcc, pos.y + hOcc];
      const hard = stickerOccupied.some((o) => intersects(rect, o));
      const soft = bands.some((o) => intersects(rect, o));
      if (!hard) {
        // 只有「被别的贴纸占住」才挪：压框/压正文只做 softOverlap 标记，
        // 否则服务端预排的合法位置会被无谓挪动，违背「贴纸位置以服务端为准」的口径
        occupied.push(rect);
        stickerOccupied.push(rect);
        softOverlap = soft;
      } else {
        // 服务端预排按 pt 尺寸算，前端视觉盒更大时可能压邻居 → 就地重排，宁可挪位也不重叠
        const placed = fallbackPlace(anchorBox, wOcc, hOcc, pageSize, occupied, bands);
        pos = { x: placed.x, y: placed.y };
        overflow = placed.overflow;
        softOverlap = Boolean(placed.softOverlap);
        relocated = true;
        const moved = [pos.x, pos.y, pos.x + wOcc, pos.y + hOcc];
        occupied.push(moved);
        stickerOccupied.push(moved);
      }
    } else {
      const placed = fallbackPlace(anchorBox, wOcc, hOcc, pageSize, occupied, bands);
      pos = { x: placed.x, y: placed.y };
      overflow = placed.overflow;
      softOverlap = Boolean(placed.softOverlap);
      const fresh = [pos.x, pos.y, pos.x + wOcc, pos.y + hOcc];
      occupied.push(fresh);
      stickerOccupied.push(fresh);
    }

    stickers.push({
      key: `sticker:${st.id}`,
      id: st.id,
      annId: ann.id,
      text: st.text ?? '',
      tone: st.tone ?? resolveBoxVisual(ann).stickerTone,
      layout: st.layout ?? 'auto',
      collapsed: st.collapsed !== false,
      truncated: Boolean(st.truncated),
      source: st.source ?? 'agent',
      overflow,
      softOverlap,
      relocated,
      // 定位用 px：left/top 按页面 scale 走，尺寸再吃 transform: scale(k)
      x: pos.x * scale,
      y: pos.y * scale,
      w,
      k: Math.max(scale, STICKER_LAYOUT.minReadPx / STICKER_LAYOUT.baseFontPx),
    });
  };

  for (const ann of anns) {
    const ptBoxes = boxesForPage(ann, page);
    if (!ptBoxes.length) continue;
    const visual = resolveBoxVisual(ann);

    // —— 框：type=box 才画矢量框；其他类型沿用既有 #overlay 渲染，不重复画 ——
    if (ann.type === 'box') {
      const blocks = clusterBoxes(ptBoxes);
      blocks.forEach((blk, i) => {
        boxes.push({
          key: `box:${ann.id}:${i}`,
          annId: ann.id,
          rect: [
            blk.left * scale,
            blk.top * scale,
            (blk.right - blk.left) * scale,
            (blk.bottom - blk.top) * scale,
          ],
          visual,
          scale,
          teaching: ann.teaching ?? '',
          status: ann.status ?? 'pending',
          author: ann.author?.kind === 'human' ? 'human' : 'agent',
        });
      });
    }

    const anchorBox = ptBoxes.length ? unionOf(ptBoxes) : null;
    pending.push({ ann, anchorBox });
  }

  for (const phase of [true, false]) {
    for (const { ann, anchorBox } of pending) {
      for (const st of ann.stickers ?? []) {
        if (((st.layout ?? 'auto') === 'pinned') !== phase) continue;
        placeOne(ann, st, anchorBox, phase);
      }
    }
  }

  return { boxes, stickers, pageSize, scale, bands };
}

function unionOf(boxes) {
  let l = Infinity;
  let t = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  for (const x of boxes) {
    l = Math.min(l, x[0]);
    t = Math.min(t, x[1]);
    r = Math.max(r, x[2]);
    b = Math.max(b, x[3]);
  }
  return [l, t, r, b];
}

/* ------------------------------------------------------------------ */
/* 绘制                                                                */
/* ------------------------------------------------------------------ */

function drawNow(ctx) {
  const { annotations = [], page, scale, pageSize } = ctx ?? {};
  if (!dom.mounted) mountTeachingLayer(document.getElementById('page-wrap'));
  if (!dom.boxLayer || !dom.stickerLayer) return;

  const started = performance.now();
  const pageAnns = annotations.filter((a) => annPages(a).includes(Number(page)));
  // 行带只取一次：签名与布局必须基于同一份文本层快照，否则缓存会假命中
  const bands = textLineBands(scale);
  const sig = buildSignature(pageAnns, page, scale, pageSize, bands);

  let layout = layoutCache.get(page);
  if (layout && layout.sig === sig) {
    stats.layoutHits += 1;
  } else {
    layout = { sig, ...computeLayout(pageAnns, page, scale, pageSize, bands) };
    layoutCache.set(page, layout);
    stats.layoutComputes += 1;
  }

  const used = new Set();
  renderBoxes(layout.boxes, used);
  renderStickers(layout.stickers, used);
  recycle(used);

  // 首帧后回填实测盒：DOM 高度依赖字体与内边距，纯估算必然偏矮，实测一次即可精确避让
  if (dom.stickerLayer) {
    let dirty = false;
    for (const node of dom.stickerLayer.children) {
      const id = node.dataset?.stickerId;
      if (!id) continue;
      const h = node.offsetHeight;
      const w = node.offsetWidth;
      if (!h || !w) continue;
      const prev = measureCache.get(id);
      if (!prev) {
        measureCache.set(id, { h, w });
        dirty = true;
      } else if (Math.abs(prev.h - h) > 1.5) {
        measureCache.set(id, { h, w });
        dirty = true;
      }
    }
    // 实测与旧布局不一致时重排一次；每页限 2 次，防止字体加载抖动导致无限重排
    if (dirty) {
      const done = (stats.relayoutsByPage.get(page) ?? 0);
      if (done < 2) {
        stats.relayoutsByPage.set(page, done + 1);
        stats.relayouts += 1;
        layoutCache.delete(page);
        scheduleTeachingDraw(ctx);
      }
    }
  }

  stats.boxNodes = layout.boxes.length;
  stats.stickerNodes = layout.stickers.length;
  stats.draws += 1;
  stats.lastDrawMs = performance.now() - started;
  if (stats.lastDrawMs > stats.maxDrawMs) stats.maxDrawMs = stats.lastDrawMs;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function renderBoxes(list, used) {
  for (const b of list) {
    used.add(b.key);
    let node = nodePool.get(b.key);
    if (!node) {
      node = document.createElementNS(SVG_NS, 'rect');
      node.setAttribute('class', 'teach-box');
      node.dataset.key = b.key;
      node.dataset.annId = b.annId;
      node.addEventListener('click', (ev) => {
        ev.stopPropagation();
        callbacks.onBoxClick?.(b.annId, node);
      });
      nodePool.set(b.key, node);
      dom.boxLayer.appendChild(node);
    }
    // 只在值变化时写属性，避免无谓的 SVG 属性重解析
    setAttr(node, 'x', b.rect[0].toFixed(2));
    setAttr(node, 'y', b.rect[1].toFixed(2));
    setAttr(node, 'width', Math.max(0.5, b.rect[2]).toFixed(2));
    setAttr(node, 'height', Math.max(0.5, b.rect[3]).toFixed(2));
    setAttr(node, 'rx', '1.2');
    setAttr(node, 'fill', b.visual.fill > 0 ? b.visual.color : 'none');
    setAttr(node, 'fill-opacity', b.visual.fill > 0 ? String(b.visual.fill) : '0');
    setAttr(node, 'stroke', b.visual.color);
    // 线宽 pt → px，并保底 1px，避免 0.3x 缩放下虚线碎成点
    setAttr(node, 'stroke-width', Math.max(1, b.visual.width * b.scale).toFixed(2));
    const dash = DASH_PATTERN[b.visual.dash] ?? [];
    setAttr(
      node,
      'stroke-dasharray',
      dash.length ? dash.map((d) => Math.max(1, d * b.scale).toFixed(2)).join(' ') : 'none',
    );
    setAttr(node, 'data-teaching', b.teaching);
    setAttr(node, 'data-status', b.status);
    setAttr(node, 'data-author', b.author);
  }
}

function setAttr(node, name, value) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

function renderStickers(list, used) {
  for (const s of list) {
    used.add(s.key);
    let node = nodePool.get(s.key);
    if (!node) {
      node = buildStickerNode(s);
      nodePool.set(s.key, node);
      dom.stickerLayer.appendChild(node);
    }
    styleStickerNode(node, s);
  }
}

/** 贴纸 DOM 结构（一次性建好，之后只改 style/text，见 renderStickers） */
function buildStickerNode(s) {
  const node = document.createElement('div');
  node.className = 'teach-sticker';
  node.dataset.key = s.key;
  node.dataset.annId = s.annId;
  node.dataset.stickerId = s.id;

  const bar = document.createElement('span');
  bar.className = 'ts-bar';

  const main = document.createElement('div');
  main.className = 'ts-main';
  const text = document.createElement('div');
  text.className = 'ts-text';
  const foot = document.createElement('div');
  foot.className = 'ts-foot';
  const src = document.createElement('span');
  src.className = 'ts-src';
  const more = document.createElement('span');
  more.className = 'ts-more';
  more.textContent = '…';
  foot.append(src, more);
  main.append(text, foot);

  node.append(bar, main);

  // 单击贴纸 = 展开/收起（不弹窗、不抢焦点，spec §16.2-D）
  node.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const expanded = node.dataset.state === 'expanded';
    node.dataset.state = expanded ? 'collapsed' : 'expanded';
    callbacks.onStickerClick?.(s.annId, s.id, node, !expanded);
  });
  return node;
}

function styleStickerNode(node, s) {
  const color = STICKER_TONE_COLOR[s.tone] ?? STICKER_TONE_COLOR.plain;
  node.style.left = `${s.x.toFixed(2)}px`;
  node.style.top = `${s.y.toFixed(2)}px`;
  node.style.width = `${s.w}px`;
  node.style.transform = `scale(${s.k.toFixed(4)})`;
  node.style.setProperty('--ts-tone', color);
  node.dataset.tone = s.tone;
  node.dataset.layout = s.layout;
  node.dataset.overflow = s.overflow ? '1' : '0';
  node.dataset.truncated = s.truncated ? '1' : '0';
  node.dataset.softOverlap = s.softOverlap ? '1' : '0';
  if (!node.dataset.state) node.dataset.state = s.collapsed ? 'collapsed' : 'expanded';

  const text = node.querySelector('.ts-text');
  const html = renderInline(textPlain(s.text));
  if (text.dataset.html !== html) {
    text.innerHTML = html;
    text.dataset.html = html;
  }
  // 溢出省略号：按字符估算，避免测量触发 reflow（40 张贴纸时 reflow 是主要开销）
  const chars = [...textPlain(s.text)].length;
  const ellipsis = chars > STICKER_LAYOUT.lineChars * STICKER_LAYOUT.collapseLines;
  node.querySelector('.ts-more').style.display =
    ellipsis && node.dataset.state === 'collapsed' ? 'inline' : 'none';

  const src = node.querySelector('.ts-src');
  const label = node.dataset.state === 'expanded' ? '收起' : s.source === 'human' ? '我' : 'AI';
  if (src.textContent !== label) src.textContent = label;
}

function textPlain(t) {
  return String(t ?? '');
}

/**
 * 行内标记渲染（spec §4.2）：`[课堂]/[PPT]/[课外]` → 小徽章，`**粗**` → strong，`~斜体~` → em。
 * 先转义再替换，文本全部当纯文本处理，不执行任何 HTML。
 */
function renderInline(raw) {
  const esc = String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return esc
    .replace(/\[(课堂|PPT|课外)\]/g, '<span class="ts-tag">$1</span>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~([^~]+)~/g, '<em>$1</em>');
}

/** 回收本轮未使用的节点（结构变化时才增删，spec §17.3-2） */
function recycle(used) {
  for (const [key, node] of nodePool) {
    if (used.has(key)) continue;
    node.remove();
    nodePool.delete(key);
  }
}
