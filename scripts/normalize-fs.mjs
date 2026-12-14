#!/usr/bin/env node
/**
 * normalize-fs.mjs — 硬编码 font-size 收口脚本（书蛊 · 书法体可读性修复 P 系列）
 *
 * 用途：
 *   把 web/ 下四个页面样式表里 <= 13.5px 的裸 px 字号，统一收口到 design-system.css 的
 *   `--f-*` 字号令牌，使全站小字统一受 `--f-bump`（书法体小字补偿基准）控制。
 *
 * 幂等性（重要）：
 *   - 只处理形如 `font-size: 12px` 的裸 px 声明；已是 `var(--f-*)` 的声明一律跳过，
 *     因此对同一文件重复执行不会二次改写，结果稳定（第二次运行 write 处数为 0）。
 *   - 不处理 rem/em/%/clamp/var() 等非裸 px 写法，也不碰 font 简写。
 *
 * 用法：
 *   node scripts/normalize-fs.mjs                 # 默认 dry-run，只出报告不落盘
 *   node scripts/normalize-fs.mjs --write         # 实际写入
 *   node scripts/normalize-fs.mjs --report a.md   # 指定报告输出路径
 *
 * 映射规则（与施工单 A/B 节一致）：
 *   9 / 10 / 10.5  -> --f-2xs
 *   11             -> --f-xs
 *   11.5 / 11.8    -> --f-sm
 *   12             -> --f-base
 *   12.5           -> --f-md
 *   13             -> --f-lg
 *   13.5           -> --f-xl
 *   > 13.5         -> 不动（标题/大字）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = [
  'web/design-system.css',
  'web/styles.css',
  'web/library.css',
  'web/notebooks.css',
  'web/sheets.css',
];

/**
 * 字形/图标/代码类选择器白名单外名单：
 * 这些 font-size 服务于「图标字形或等宽代码在固定像素盒内居中」，放大后会破盒子或破坏等宽，
 * 因此不参与令牌收口（施工单 B.2「排除图标字形与 SVG 尺寸；排除 --mono/代码块」）。
 */
const GLYPH_DENYLIST = new Map([
  ['.toc-caret', '目录折叠三角（12px 固定盒内字形）'],
  ['.si-ico', '侧栏图标字形（14×14 固定盒）'],
  ['.pin', '置顶图钉字形'],
  ['.card.selected .tick::after', '多选勾选 ✓（16×16 固定盒）'],
  ['.sheet-body .sh-task .sh-box', '任务复选框字形（12×12 固定盒）'],
  ['.sheet-body .sh-code', '代码块（等宽语义）'],
  ['.card-top .more', '卡片「⋯」菜单字形（22×20 固定盒）'],
]);

const MAP = new Map([
  [9, '--f-2xs'],
  [10, '--f-2xs'],
  [10.5, '--f-2xs'],
  [11, '--f-xs'],
  [11.5, '--f-sm'],
  [11.8, '--f-sm'],
  [12, '--f-base'],
  [12.5, '--f-md'],
  [13, '--f-lg'],
  [13.5, '--f-xl'],
]);

const ROOT_SELECTOR_RE = /^(?:html|body|:root|\*)$/;
const MONO_SELECTOR_RE = /(?:^|[\s,>+~(])(?:code|pre|kbd|samp|tt)\b|\.(?:mono|code|pre|latex|timestamp|ts)\b|\bui-monospace\b/i;
const MONO_DECL_RE = /font-family\s*:[^;]*(?:--mono|monospace|Consolas|JetBrains|Cascadia)/i;
const SVG_SELECTOR_RE = /^svg\b|\bsvg\b/i;

/** 逐字符解析 CSS，产出带选择器栈的声明列表 */
function parseDecls(src) {
  const decls = [];
  const frames = []; // { sel, isAt, start }
  let buf = '';
  let bufStart = 0;
  let line = 1;
  let lineStartOffsets = [0];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n') lineStartOffsets.push(i + 1);
  }
  const lineOf = (off) => {
    // 二分查找行号
    let lo = 0;
    let hi = lineStartOffsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStartOffsets[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      buf = '';
      i = stop - 1;
      continue;
    }
    if (ch === '{') {
      const sel = buf.trim().replace(/\s+/g, ' ');
      frames.push({ sel, isAt: sel.startsWith('@'), start: i + 1 });
      buf = '';
      bufStart = i + 1;
      continue;
    }
    if (ch === '}') {
      frames.pop();
      buf = '';
      bufStart = i + 1;
      continue;
    }
    if (ch === ';') {
      const text = buf.trim();
      const open = frames.length ? frames[frames.length - 1] : null;
      if (open && !open.isAt) {
        const m = /^(font-size)\s*:\s*(.+)$/i.exec(text);
        if (m) {
          const selectorChain = frames.filter((f) => !f.isAt).map((f) => f.sel);
          const blockText = src.slice(open.start, i);
          const declOffset = bufStart + src.slice(bufStart, i).indexOf(text);
          decls.push({
            prop: m[1].toLowerCase(),
            value: m[2].trim(),
            selector: selectorChain[selectorChain.length - 1] || '',
            selectorChain,
            blockText,
            offset: declOffset,
            textStart: declOffset,
            line: lineOf(declOffset),
          });
        }
      }
      buf = '';
      bufStart = i + 1;
      continue;
    }
    buf += ch;
  }
  void line;
  return decls;
}

function classify(decl) {
  const raw = decl.value;
  const m = /^(\d+(?:\.\d+)?)px$/i.exec(raw);
  if (!m) return { action: 'skip', reason: '非裸 px（rem/em/%/clamp/var）' };
  const num = Number(m[1]);
  if (num > 13.5) return { action: 'skip', reason: `>13.5px（标题/大字，不动）` };
  if (ROOT_SELECTOR_RE.test(decl.selector.replace(/\s+/g, ''))) {
    return { action: 'skip', reason: '根字号（html/body/:root）' };
  }
  if (GLYPH_DENYLIST.has(decl.selector)) {
    return { action: 'skip', reason: GLYPH_DENYLIST.get(decl.selector) };
  }
  if (MONO_DECL_RE.test(decl.blockText) || MONO_SELECTOR_RE.test(decl.selector)) {
    return { action: 'skip', reason: '等宽/数字/代码上下文' };
  }
  if (SVG_SELECTOR_RE.test(decl.selector)) {
    return { action: 'skip', reason: 'SVG 尺寸上下文' };
  }
  const token = MAP.get(num);
  if (!token) return { action: 'skip', reason: `无匹配档位（${num}px）` };
  return { action: 'map', token, reason: `<=13.5px 界面文字 -> var(${token})` };
}

function run({ write, reportPath }) {
  const rows = [];
  const summary = [];
  let totalMapped = 0;
  let totalSkipped = 0;

  for (const rel of TARGETS) {
    const abs = path.join(ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const decls = parseDecls(src);
    const edits = [];
    for (const d of decls) {
      const c = classify(d);
      if (c.action === 'map') {
        edits.push({ ...d, token: c.token });
        rows.push({ rel, line: d.line, from: d.value, to: `var(${c.token})`, selector: d.selector, kind: 'map' });
        totalMapped++;
      } else {
        totalSkipped++;
        rows.push({ rel, line: d.line, from: d.value, to: '—', selector: d.selector, kind: 'skip', reason: c.reason });
      }
    }
    summary.push({ rel, total: decls.length, mapped: edits.length, skipped: decls.length - edits.length });

    if (write && edits.length) {
      // 按字符偏移从后往前替换，每处替换前校验原文，防止错位
      const sorted = [...edits].sort((a, b) => b.offset - a.offset);
      let out = src;
      let replaced = 0;
      for (const e of sorted) {
        const window = out.slice(e.offset, e.offset + 48);
        const mDecl = /^font-size\s*:\s*(\d+(?:\.\d+)?px)/i.exec(window);
        if (!mDecl || mDecl[1] !== e.value) {
          throw new Error(
            `${rel}:${e.line} 原文校验失败，期望「${e.value}」实际「${window.slice(0, 24)}」，已中止写入`
          );
        }
        out = out.slice(0, e.offset) + `font-size: var(${e.token})` + out.slice(e.offset + mDecl[0].length);
        replaced++;
      }
      if (replaced !== edits.length) {
        throw new Error(`${rel}: 预期替换 ${edits.length} 处，实际 ${replaced} 处，已中止写入`);
      }
      fs.writeFileSync(abs, out, 'utf8');
    }
  }

  // 报告
  const head = [
    `# font-size 收口报告（${write ? '已写入' : 'dry-run，未写入'}）`,
    '',
    `执行时间：${new Date().toISOString()}`,
    '',
    '## 汇总',
    '',
    '| 文件 | font-size 声明总数 | 收口 | 跳过 |',
    '| --- | --- | --- | --- |',
    ...summary.map((s) => `| ${s.rel} | ${s.total} | ${s.mapped} | ${s.skipped} |`),
    `| 合计 | ${summary.reduce((a, b) => a + b.total, 0)} | ${totalMapped} | ${totalSkipped} |`,
    '',
    '## 明细（文件:行号 原值 → 目标）',
    '',
    '| 文件:行号 | 原值 | 目标 | 选择器 | 说明 |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(
      (r) =>
        `| ${r.rel}:${r.line} | ${r.from} | ${r.to} | \`${r.selector}\` | ${r.kind === 'map' ? '收口' : r.reason} |`,
    ),
    '',
  ].join('\n');

  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, head, 'utf8');
  }

  console.log(
    JSON.stringify(
      {
        mode: write ? 'write' : 'dry-run',
        report: reportPath || null,
        summary,
        mapped: totalMapped,
        skipped: totalSkipped,
      },
      null,
      2,
    ),
  );
}

const args = process.argv.slice(2);
const write = args.includes('--write');
const rIdx = args.indexOf('--report');
const reportPath = rIdx >= 0 ? path.resolve(ROOT, args[rIdx + 1]) : path.join(ROOT, 'temp', 'fs-normalize-report.md');
run({ write, reportPath });
