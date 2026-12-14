/**
 * 打点视觉语法（spec-dot-style §1/§2）：颜色 / 形状 / 逐字符渐变大小。
 *
 * 设计要点
 * - 颜色：四主色（深蓝 deepblue / 红 red / 墨绿 green / 紫 purple）+ 两个兼容旧 level 的色（amber / gray），
 *   也允许自由配色 #RRGGBB；落盘只存色名或十六进制，不存派生色。
 * - 形状：默认圆 circle；三角 triangle / 五角星 star 用于区分异类或强调。
 * - 大小：基础档 1..5 决定基准直径 base（≈5..11px），实际逐字符尺寸在 [0.68, 1.35]×base 内按字的重要性取值，
 *   经 5 点核（0.15/0.7/1.0/0.7/0.15）平滑 2 轮，保证「虚词小、实词大、平滑过渡且视觉可辨」。
 * - 颜色深浅与尺寸联动：大 → 主题色本色，小 → 提亮 28%，形成自带的层级感。
 *
 * 本模块只做纯计算，不碰存储；调用方负责把 normalizeDotStyle 的结果落盘、把
 * computeCharStyle 的结果挂到读取态（charSizes / charColors 不落盘）。
 */
import { ApiError, ERROR_CODES } from './types.js';
import type { DotColorName, DotShape, DotSizeLevel, DotStyle } from './types.js';

/** 内置色板（sRGB 0~1，便于 PDF / Canvas 直接复用） */
export const DOT_PALETTE: Record<DotColorName, { hex: string; rgb: [number, number, number]; label: string }> = {
  deepblue: { hex: '#1A3A6B', rgb: [26 / 255, 58 / 255, 107 / 255], label: '深蓝（默认）' },
  red: { hex: '#B4232A', rgb: [180 / 255, 35 / 255, 42 / 255], label: '红' },
  green: { hex: '#1F6B4A', rgb: [31 / 255, 107 / 255, 74 / 255], label: '墨绿' },
  purple: { hex: '#6B3FA0', rgb: [107 / 255, 63 / 255, 160 / 255], label: '紫' },
  amber: { hex: '#D99A0B', rgb: [0.85, 0.6, 0.05], label: '琥珀（旧 L2）' },
  gray: { hex: '#9EA6B3', rgb: [0.62, 0.65, 0.7], label: '灰（旧 L1）' },
};

/** 基础档位 → 基准直径（px @ scale=1），3 档 ≈6px，与改造前 L2 视觉量级一致 */
export const DOT_BASE_DIAMETER: Record<DotSizeLevel, number> = { 1: 4, 2: 5, 3: 6, 4: 8, 5: 10 };

/** 逐字符尺寸区间（相对 base），与规格 §2.3 一致 */
export const DOT_SIZE_RANGE: [number, number] = [0.68, 1.35];

/** 相邻字符尺寸差上限（相对 base），与规格 §2.3 一致 */
export const DOT_MAX_STEP_RATIO = 0.12;

/** 小尺寸时的提亮比例（相对 base 最小端） */
export const DOT_LIGHTEN_MAX = 0.28;

/** 旧 level 数据的回退样式（D16：1 灰 / 2 深蓝 / 3 红） */
export const LEVEL_STYLE_FALLBACK: Record<1 | 2 | 3, { color: DotColorName; shape: DotShape; size: DotSizeLevel }> = {
  1: { color: 'gray', shape: 'circle', size: 2 },
  2: { color: 'deepblue', shape: 'circle', size: 3 },
  3: { color: 'red', shape: 'circle', size: 5 },
};

const VALID_SHAPES = new Set<string>(['circle', 'triangle', 'star']);
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export function isPaletteColor(value: unknown): value is DotColorName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DOT_PALETTE, value);
}

/** 归一化颜色：内置色名 → 小写色名；#RRGGBB → 大写十六进制；非法抛 400 */
export function normalizeDotColor(value: unknown, field = 'style.color'): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `${field} 必须是非空字符串`, 400, {
      allowed: [...Object.keys(DOT_PALETTE), '#RRGGBB'],
    });
  }
  const raw = value.trim();
  const lower = raw.toLowerCase();
  if (isPaletteColor(lower)) return lower;
  if (HEX_RE.test(raw)) return raw.toUpperCase();
  throw new ApiError(
    ERROR_CODES.VALIDATION_ERROR,
    `${field} 不可识别：${value}（仅支持 ${Object.keys(DOT_PALETTE).join('/')} 或 #RRGGBB）`,
    400,
    { allowed: [...Object.keys(DOT_PALETTE), '#RRGGBB'] },
  );
}

/** 色名或十六进制 → sRGB 0~1 */
export function colorToRgb(color: string): [number, number, number] {
  const lower = String(color ?? '').toLowerCase();
  if (isPaletteColor(lower)) return DOT_PALETTE[lower].rgb;
  if (HEX_RE.test(lower)) {
    return [
      parseInt(lower.slice(1, 3), 16) / 255,
      parseInt(lower.slice(3, 5), 16) / 255,
      parseInt(lower.slice(5, 7), 16) / 255,
    ];
  }
  return DOT_PALETTE.deepblue.rgb;
}

/** 色名或十六进制 → #RRGGBB */
export function colorToHex(color: string): string {
  const lower = String(color ?? '').toLowerCase();
  if (isPaletteColor(lower)) return DOT_PALETTE[lower].hex;
  if (HEX_RE.test(lower)) return lower.toUpperCase();
  return DOT_PALETTE.deepblue.hex;
}

export function dotBaseDiameter(size: number | undefined): number {
  const n = Number(size);
  const key = ([1, 2, 3, 4, 5].includes(n) ? n : 3) as DotSizeLevel;
  return DOT_BASE_DIAMETER[key];
}

/**
 * 归一化并校验 DotStyle：只保留可落盘字段（color/shape/size/graded），
 * charSizes / charColors 这类派生字段一律剔除。undefined → undefined。
 */
export function normalizeDotStyle(input: unknown, field = 'style'): DotStyle | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `${field} 必须是对象`, 400, {
      allowed: ['color', 'shape', 'size', 'graded'],
    });
  }
  const src = input as Record<string, unknown>;
  const out: DotStyle = {};
  if (src.color !== undefined && src.color !== null) out.color = normalizeDotColor(src.color, `${field}.color`);
  if (src.shape !== undefined && src.shape !== null) {
    const shape = String(src.shape);
    if (!VALID_SHAPES.has(shape)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `${field}.shape 仅支持 circle|triangle|star（收到 ${shape}）`, 400, {
        allowed: [...VALID_SHAPES],
      });
    }
    out.shape = shape as DotShape;
  }
  if (src.size !== undefined && src.size !== null) {
    const n = Number(src.size);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `${field}.size 仅支持整数 1..5（收到 ${src.size}）`, 400, {
        allowed: [1, 2, 3, 4, 5],
      });
    }
    out.size = n as DotSizeLevel;
  }
  if (src.graded !== undefined && src.graded !== null) {
    if (typeof src.graded !== 'boolean') {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `${field}.graded 必须是布尔值`, 400);
    }
    out.graded = src.graded;
  }
  return out;
}

/** 补齐缺省值：color=deepblue / shape=circle / size=3 / graded=true */
export function withDotStyleDefaults(style: DotStyle | undefined): Required<Pick<DotStyle, 'color' | 'shape' | 'size' | 'graded'>> {
  return {
    color: style?.color ?? 'deepblue',
    shape: (style?.shape ?? 'circle') as DotShape,
    size: (style?.size ?? 3) as DotSizeLevel,
    graded: style?.graded ?? true,
  };
}

/** 旧 level → 回退样式（用于无 style 的历史标注） */
export function styleFromLevel(level: number | undefined): Required<Pick<DotStyle, 'color' | 'shape' | 'size' | 'graded'>> {
  const lv = ([1, 2, 3].includes(Number(level)) ? Number(level) : 2) as 1 | 2 | 3;
  const fb = LEVEL_STYLE_FALLBACK[lv];
  return { color: fb.color, shape: fb.shape, size: fb.size, graded: true };
}

/**
 * 由基础大小档派生语义等级（D16：level 由 style 派生）。
 * 与规格 §7 回退表互逆：L1↔2、L2↔3|4、L3↔5。
 */
export function levelFromSize(size: number | undefined): 1 | 2 | 3 {
  const n = Number(size);
  const key = ([1, 2, 3, 4, 5].includes(n) ? n : 3) as DotSizeLevel;
  if (key <= 2) return 1;
  if (key <= 4) return 2;
  return 3;
}

/** 单个字符的重要性权重（1.0 = 实词；虚词/标点显著更小） */
const VIRTUAL_WEIGHT: Record<string, number> = {
  的: 0.45, 了: 0.45, 着: 0.45, 是: 0.5, 和: 0.5, 与: 0.5, 在: 0.5, 也: 0.5, 就: 0.5,
  都: 0.5, 而: 0.5, 及: 0.5, 或: 0.5, 等: 0.5, 被: 0.5, 个: 0.5, 者: 0.5, 之: 0.55,
  把: 0.55, 对: 0.55, 为: 0.55, 以: 0.55, 于: 0.55, 其: 0.55, 这: 0.6, 那: 0.6,
  有: 0.6, 很: 0.6, 更: 0.6, 最: 0.6, 又: 0.6, 还: 0.6, 只: 0.6, 才: 0.6, 并: 0.6,
  则: 0.6, 若: 0.6, 如: 0.6, 上: 0.6, 下: 0.6, 内: 0.6, 外: 0.6, 后: 0.6, 前: 0.6,
  时: 0.6, 中: 0.65, 不: 0.65, 无: 0.65, 但: 0.7, 因: 0.7, 所: 0.7, 由: 0.7, 会: 0.7,
  可: 0.7, 能: 0.7, 要: 0.7, 到: 0.7,
};

const PUNCT_RE = /[，。、；：？！“”‘’（）《》〈〉【】—…·,.;:?!"'()[\]{}\-~/\\|+*=<>@#$%^&_`]/;

function charWeight(ch: string): number {
  if (!ch) return 0.7;
  const hit = VIRTUAL_WEIGHT[ch];
  if (hit !== undefined) return hit;
  if (/\s/.test(ch)) return 0.4;
  if (PUNCT_RE.test(ch)) return 0.5;
  if (/[0-9０-９]/.test(ch)) return 0.9;
  if (/[A-Za-z]/.test(ch)) return 0.8;
  if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) return 1;
  return 0.6;
}

/** 5 点平滑核（中心 1.0，±1 为 0.7，±2 为 0.15），边界截断后按可用权重归一化 */
function smoothOnce(values: number[]): number[] {
  if (values.length <= 1) return values.slice();
  const kernel = [0.15, 0.7, 1.0, 0.7, 0.15];
  const out = new Array<number>(values.length);
  for (let i = 0; i < values.length; i += 1) {
    let acc = 0;
    let wsum = 0;
    for (let k = -2; k <= 2; k += 1) {
      const j = i + k;
      if (j < 0 || j >= values.length) continue;
      const w = kernel[k + 2];
      acc += values[j] * w;
      wsum += w;
    }
    out[i] = wsum > 0 ? acc / wsum : values[i];
  }
  return out;
}

function maxAdjacentStep(values: number[]): number {
  let max = 0;
  for (let i = 1; i < values.length; i += 1) max = Math.max(max, Math.abs(values[i] - values[i - 1]));
  return max;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

export interface CharStyleResult {
  /** 逐字符直径（px） */
  charSizes: number[];
  /** 逐字符颜色 #RRGGBB */
  charColors: string[];
  /** 基准直径（px） */
  base: number;
  /** 是否触发了额外平滑（正常为 2 轮即满足约束） */
  extraSmoothPasses: number;
}

/**
 * 逐字符渐变计算（规格 §2.3）：返回与「去换行后的引文」逐字一一对应的尺寸与颜色。
 * @param quote 引文原文（可含 \r\n，内部按「实体字符」对齐 bbox）
 */
export function computeCharStyle(quote: string, style: DotStyle | undefined): CharStyleResult {
  const st = withDotStyleDefaults(style);
  const base = dotBaseDiameter(st.size);
  const seq = Array.from(String(quote ?? '').replace(/[\r\n]/g, ''));
  const n = seq.length;
  if (!n) return { charSizes: [], charColors: [], base, extraSmoothPasses: 0 };

  const weights = seq.map((ch) => charWeight(ch));
  let smooth = weights;
  let extra = 0;

  if (st.graded) {
    smooth = smoothOnce(smoothOnce(weights));
    const limit = DOT_MAX_STEP_RATIO * base;
    while (maxAdjacentStep(smooth) > limit * 0.95 && extra < 8) {
      smooth = smoothOnce(smooth);
      extra += 1;
    }
  } else {
    smooth = new Array<number>(n).fill(1);
  }

  if (st.graded) {
    // 谷值保护：原始权重里的局部极小（虚词）不得被平滑抹平，
    // 否则最低点会漂移到相邻实词（规格 §9-3 要求「的」位 <「诊断」位）
    for (let i = 0; i < n; i += 1) {
      const w = weights[i];
      const left = i > 0 ? weights[i - 1] : Number.POSITIVE_INFINITY;
      const right = i < n - 1 ? weights[i + 1] : Number.POSITIVE_INFINITY;
      if (w < left && w < right) smooth[i] = Math.min(smooth[i], w);
    }
  }

  const minW = Math.min(...smooth);
  const maxW = Math.max(...smooth);
  const [loR, hiR] = DOT_SIZE_RANGE;
  const baseRgb = colorToRgb(st.color);

  const charSizes: number[] = [];
  const charColors: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = maxW - minW < 1e-6 ? 0.5 : (smooth[i] - minW) / (maxW - minW);
    const size = base * (loR + (hiR - loR) * t);
    charSizes.push(Number(size.toFixed(2)));
    const lift = DOT_LIGHTEN_MAX * (1 - t);
    const rgb = baseRgb.map((c) => clamp01(1 - (1 - c) * (1 - lift)));
    charColors.push(
      '#' +
        rgb
          .map((c) => Math.round(c * 255).toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase(),
    );
  }

  // 量化后再兜一次：四舍五入可能让相邻差略超 12% 阈值。
  // 这里用对称松弛（超限相邻对同时向中点收敛），而不是左锚定钳制：
  // 左锚定只能压低后一个字符，遇到「虚词低谷」会把谷底整段抬平，
  // 导致最低点漂移到相邻实词，破坏「虚词最小」的语义。
  const limitAfterRound = Number((DOT_MAX_STEP_RATIO * base).toFixed(2));
  // 锥形腐蚀（两次扫描求下包络）：保证 |ΔS| <= limit，同时天然保留低谷谷底
  // —— 只把过陡的「肩部」压下来形成缓坡，而不是把谷底抬平。
  for (let i = 1; i < charSizes.length; i += 1) {
    const cap = Number((charSizes[i - 1] + limitAfterRound).toFixed(2));
    if (charSizes[i] > cap) charSizes[i] = cap;
  }
  for (let i = charSizes.length - 2; i >= 0; i -= 1) {
    const cap = Number((charSizes[i + 1] + limitAfterRound).toFixed(2));
    if (charSizes[i] > cap) charSizes[i] = cap;
  }

  return { charSizes, charColors, base, extraSmoothPasses: extra };
}
