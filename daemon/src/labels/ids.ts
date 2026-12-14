/**
 * P2 标签体系（D20）：id / 时间戳工具
 *
 * 与 AnnotationStore 的 id 风格保持一致（ann_YYYYMMDD_HHMMSS_RAND4），
 * 标签用 lb_ 前缀，肉眼即可分辨「标签 id」与「标注 id」。
 */

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** 本地时区 ISO（与 annotations.json 的 updated_at 口径一致，便于人读） */
export function nowIso(): string {
  const d = new Date();
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomSuffix(len = 4): string {
  let out = '';
  for (let i = 0; i < len; i += 1) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return out;
}

/** 生成不冲突的标签 id：lb_YYYYMMDD_HHMMSS_RAND4 */
export function makeLabelId(taken: Set<string> = new Set()): string {
  const d = new Date();
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  for (let i = 0; i < 50; i += 1) {
    const id = `lb_${stamp}_${randomSuffix()}`;
    if (!taken.has(id)) return id;
  }
  return `lb_${stamp}_${randomSuffix(8)}`;
}

/** 标签 id 前缀判定：用于「禁止标签嵌套」的快速拦截 */
export function looksLikeLabelId(value: string): boolean {
  return /^lb_/.test(String(value ?? ''));
}
