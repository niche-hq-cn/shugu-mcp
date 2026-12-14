/** JSON 原子读写 + 进程内写锁（DESIGN.md §7.3） */
import { mkdir, readFile, rename, writeFile, access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, ERROR_CODES } from './types.js';

/** 仓库根目录：daemon/dist/store.js → ../../ = repo root；可用 SHUGU_HOME 覆盖 */
export const REPO_ROOT = process.env.SHUGU_HOME
  ? path.resolve(process.env.SHUGU_HOME)
  : path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

export const PATHS = {
  root: REPO_ROOT,
  books: path.join(REPO_ROOT, 'books'),
  notebooks: path.join(REPO_ROOT, 'notebooks'),
  trash: path.join(REPO_ROOT, 'trash'),
  workspace: path.join(REPO_ROOT, 'workspace.json'),
  /** P12：书架封面图仓（covers/<kind>-<id>.<ext>），与 workspace.json 同级便于整体搬迁 */
  covers: path.join(REPO_ROOT, 'covers'),
};

/** 极简互斥锁：串行化同一进程内的写操作 */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function readJson<T>(file: string): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') {
      throw new ApiError(ERROR_CODES.INTERNAL_ERROR, `文件不存在: ${file}`, 500, { file });
    }
    throw err;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new ApiError(ERROR_CODES.INTERNAL_ERROR, `JSON 解析失败: ${file}`, 500, { file });
  }
}

/** 原子写：写临时文件 → rename（同分区内 rename 为原子操作） */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const text = JSON.stringify(data, null, 2);
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, file);
}

export async function writeTextAtomic(file: string, text: string): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, file);
}

function defaultWorkspace() {
  return {
    version: 1,
    updated_at: new Date().toISOString(),
    groups: [],
    items: {},
  };
}

/** 初始化数据目录（books/ notebooks/ trash/ workspace.json；导出落在 books/<id>/exports/） */
export async function ensureWorkspace(): Promise<void> {
  await mkdir(PATHS.books, { recursive: true });
  await mkdir(PATHS.notebooks, { recursive: true });
  await mkdir(PATHS.trash, { recursive: true });
  await mkdir(PATHS.covers, { recursive: true });
  if (!(await exists(PATHS.workspace))) {
    await writeJsonAtomic(PATHS.workspace, defaultWorkspace());
  }
}

export async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

export function bookDir(bookId: string): string {
  return path.join(PATHS.books, bookId);
}
