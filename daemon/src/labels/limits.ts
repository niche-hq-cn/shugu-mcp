/**
 * P2 标签体系（D20）：入参规范化与校验
 *
 * 颜色/形状/尺寸直接复用 dotstyle.ts 的校验器，保证「标签色」与「打点色」
 * 使用同一套色板与命名（内置色名或 #RRGGBB），前端不必维护第二套映射。
 */
import { normalizeDotColor, normalizeDotStyle } from '../dotstyle.js';
import {
  ApiError,
  ERROR_CODES,
  LABEL_MAX_MEMBERS,
  LABEL_NAME_MAX,
  LABEL_NOTE_MAX,
  type DotShape,
  type DotSizeLevel,
} from '../types.js';

export interface NormalizedLabelStyle {
  color?: string;
  shape?: DotShape;
  size?: DotSizeLevel;
}

function bad(message: string, details?: unknown): never {
  throw new ApiError(ERROR_CODES.VALIDATION_ERROR, message, 400, details);
}

/** 标签名：去首尾空白 + 折叠内部空白；超长直接报错（不静默截断，避免重名歧义） */
export function normalizeLabelName(value: unknown, fallback?: string): string {
  if (value === undefined || value === null || value === '') {
    if (fallback === undefined) bad('标签名不能为空（name 必填，≤40 字）');
    return fallback;
  }
  if (typeof value !== 'string') bad('标签名必须是字符串');
  const name = value.replace(/\s+/g, ' ').trim();
  if (!name) bad('标签名不能为空（name 必填，≤40 字）');
  if ([...name].length > LABEL_NAME_MAX) {
    bad(`标签名超长（上限 ${LABEL_NAME_MAX} 字，当前 ${[...name].length} 字）`, { max: LABEL_NAME_MAX });
  }
  return name;
}

/** 标签备注：null / '' 表示清空，返回 null；未出现返回 undefined */
export function normalizeLabelNote(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') bad('标签备注必须是字符串');
  const note = value.trim();
  if (!note) return null;
  if ([...note].length > LABEL_NOTE_MAX) {
    bad(`标签备注超长（上限 ${LABEL_NOTE_MAX} 字，当前 ${[...note].length} 字）`, { max: LABEL_NOTE_MAX });
  }
  return note;
}

/** 标签颜色：缺省给 deepblue；空串/非法值报 400（与 normalizeDotColor 语义一致） */
export function normalizeLabelColor(value: unknown, fallback = 'deepblue'): string {
  if (value === undefined || value === null) return fallback;
  return normalizeDotColor(value, 'color');
}

/** 标签形状/尺寸：交给 normalizeDotStyle 校验，返回可直接展开的对象 */
export function normalizeLabelStyle(input: { shape?: unknown; size?: unknown }): NormalizedLabelStyle {
  const patch: Record<string, unknown> = {};
  if (input.shape !== undefined && input.shape !== null) patch.shape = input.shape;
  if (input.size !== undefined && input.size !== null) patch.size = input.size;
  if (!Object.keys(patch).length) return {};
  const style = normalizeDotStyle(patch, 'label.style') ?? {};
  const out: NormalizedLabelStyle = {};
  if (style.shape !== undefined) out.shape = style.shape;
  if (style.size !== undefined) out.size = style.size;
  return out;
}

/**
 * 成员 id 列表规范化：必须是字符串数组、去重、保序、非空校验与上限校验。
 * `required=true` 时空数组报 400（compose 场景必须带成员）。
 */
export function normalizeMemberIds(value: unknown, field = 'member_ids', required = false): string[] {
  if (value === undefined || value === null) {
    if (required) bad(`${field} 必填：至少一个标注 id`);
    return [];
  }
  const raw = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) bad(`${field} 只接受非空字符串形式的标注 id`);
    const id = item.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  if (required && !out.length) bad(`${field} 必填：至少一个标注 id`);
  if (out.length > LABEL_MAX_MEMBERS) {
    bad(`单个标签成员数超限（上限 ${LABEL_MAX_MEMBERS}，本次 ${out.length}）`, { max: LABEL_MAX_MEMBERS });
  }
  return out;
}

/** 禁止标签嵌套：成员只能是标注 id，出现 lb_ 前缀一律拒绝 */
export function assertNoNestedLabel(ids: string[]): void {
  const nested = ids.filter((id) => /^lb_/.test(id));
  if (nested.length) {
    bad('不支持标签嵌套：member_ids 只接受标注 id，不能把标签加入标签', { nested });
  }
}

/** 同名判断口径：折叠空白后完全相等 */
export function sameLabelName(a: string, b: string): boolean {
  return a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
}

/** 未命名标签的默认名：标签 N，与既有名冲突时顺延 */
export function defaultLabelName(existing: string[]): string {
  const taken = new Set(existing);
  for (let n = existing.length + 1; n < existing.length + 500; n += 1) {
    const name = `标签 ${n}`;
    if (!taken.has(name)) return name;
  }
  return `标签 ${Date.now()}`;
}
