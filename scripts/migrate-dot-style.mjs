#!/usr/bin/env node
/**
 * 打点视觉语法迁移脚本（spec-dot-style.md §7）
 *
 * 作用：为 books/<id>/annotations.json 中缺显式 style 的 dot 标注写入
 *       level → style 回退表对应的显式样式，使旧数据在「改后不再随 level 默认值漂移」。
 *
 * 用法：
 *   node scripts/migrate-dot-style.mjs                 # 默认 dry-run，只打印统计
 *   node scripts/migrate-dot-style.mjs --apply          # 备份后真正写盘
 *   node scripts/migrate-dot-style.mjs --books a,b      # 只处理指定书
 *   node scripts/migrate-dot-style.mjs --apply --force  # 已带 style 的也按 level 重写
 *   node scripts/migrate-dot-style.mjs --json           # 末行输出机器可读汇总
 *
 * 只改 style 字段：level / status / note / anchor / mode / source 一律不动。
 * 写前把原文件内容聚合备份到 temp/annotations.backup.<时间戳>.json。
 */
import { readFile, writeFile, readdir, mkdir, rename, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = process.env.SHUGU_HOME
  ? path.resolve(process.env.SHUGU_HOME)
  : path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const BOOKS_DIR = path.join(REPO_ROOT, 'books');
const TEMP_DIR = path.join(REPO_ROOT, 'temp');

/** level → style 回退/迁移表（规格 §7） */
const LEVEL_STYLE = {
  1: { color: 'gray', shape: 'circle', size: 2, graded: true },
  2: { color: 'deepblue', shape: 'circle', size: 3, graded: true },
  3: { color: 'red', shape: 'circle', size: 5, graded: true },
};

function parseArgs(argv) {
  const out = { apply: false, force: false, json: false, books: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--force') out.force = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--books') {
      out.books = String(argv[i + 1] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (a.startsWith('--books=')) {
      out.books = a.slice('--books='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return out;
}

const styleOf = (level) => {
  const lv = [1, 2, 3].includes(Number(level)) ? Number(level) : 2;
  return { ...LEVEL_STYLE[lv] };
};

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** 原子写：先写 .tmp 再 rename，避免中断留下半个文件 */
async function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function usage() {
  console.log(`打点视觉语法迁移（spec-dot-style.md §7）

node scripts/migrate-dot-style.mjs [--apply] [--force] [--books a,b] [--json]

  --apply   真正写盘（默认 dry-run，只打印统计）
  --force   已带 style 的 dot 也按 level 重写为回退表样式
  --books   只处理指定 book_id（逗号分隔）
  --json    末行输出一份机器可读汇总`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  if (!(await exists(BOOKS_DIR))) {
    console.error(`[ERROR] 书籍目录不存在：${BOOKS_DIR}`);
    process.exitCode = 1;
    return;
  }

  const entries = await readdir(BOOKS_DIR, { withFileTypes: true });
  const bookIds = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((id) => !args.books || args.books.includes(id))
    .sort();

  const rawBackups = {};
  const summary = {
    mode: args.apply ? 'apply' : 'dry-run',
    force: args.force,
    books: [],
    totals: { books: 0, dots: 0, missing: 0, already: 0, rewritten: 0, nonDot: 0, skipped: 0 },
  };

  for (const bookId of bookIds) {
    const file = path.join(BOOKS_DIR, bookId, 'annotations.json');
    if (!(await exists(file))) continue;

    let raw;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch (err) {
      console.warn(`[WARN] ${bookId}: annotations.json 解析失败，跳过（${err.message}）`);
      summary.totals.skipped += 1;
      continue;
    }

    const list = Array.isArray(raw?.annotations) ? raw.annotations : Array.isArray(raw) ? raw : null;
    if (!list) {
      console.warn(`[WARN] ${bookId}: 未找到 annotations 数组，跳过`);
      summary.totals.skipped += 1;
      continue;
    }

    const byLevel = { 1: 0, 2: 0, 3: 0 };
    let dots = 0;
    let missing = 0;
    let already = 0;
    let rewritten = 0;
    let changed = false;

    for (const ann of list) {
      const type = ann?.type ?? 'dot';
      if (type !== 'dot') {
        summary.totals.nonDot += 1;
        continue;
      }
      dots += 1;
      const lv = [1, 2, 3].includes(Number(ann?.level)) ? Number(ann.level) : 2;
      byLevel[lv] += 1;

      const hasStyle = ann?.style && typeof ann.style === 'object' && Object.keys(ann.style).length > 0;
      if (hasStyle) already += 1;
      else missing += 1;

      if (!hasStyle || args.force) {
        ann.style = styleOf(ann?.level);
        rewritten += 1;
        changed = true;
      }
    }

    summary.books.push({
      book_id: bookId,
      file,
      dots,
      missing,
      already,
      rewritten,
      by_level: byLevel,
      written: args.apply && changed,
    });
    summary.totals.books += 1;
    summary.totals.dots += dots;
    summary.totals.missing += missing;
    summary.totals.already += already;
    summary.totals.rewritten += rewritten;

    const flag = args.apply ? (changed ? '写盘' : '无需改动') : 'dry-run';
    console.log(
      `[${flag}] ${bookId}: dot=${dots} 缺style=${missing} 已有=${already} 待写=${rewritten} ` +
        `(L1=${byLevel[1]} L2=${byLevel[2]} L3=${byLevel[3]})`,
    );

    if (args.apply && changed) {
      rawBackups[bookId] = JSON.parse(JSON.stringify(raw));
      await writeJsonAtomic(file, raw);
    }
  }

  if (args.apply && Object.keys(rawBackups).length) {
    await mkdir(TEMP_DIR, { recursive: true });
    const backup = path.join(TEMP_DIR, `annotations.backup.${stamp()}.json`);
    await writeJsonAtomic(backup, { created_at: new Date().toISOString(), books: rawBackups });
    summary.backup = backup;
    console.log(`[备份] ${backup}`);
  }

  console.log(
    `[合计] 书 ${summary.totals.books} 本 / dot ${summary.totals.dots} 条 / ` +
      `缺style ${summary.totals.missing} / 已有 ${summary.totals.already} / 待写 ${summary.totals.rewritten}` +
      ` / 非dot ${summary.totals.nonDot} / 跳过 ${summary.totals.skipped}`,
  );
  if (!args.apply) console.log('[提示] 当前为 dry-run，确认无误后加 --apply 落盘');

  if (args.json) console.log(JSON.stringify(summary));
}

main().catch((err) => {
  console.error('[ERROR]', err?.stack ?? err);
  process.exitCode = 1;
});
