/**
 * P6 独立笔记本（D14）存储层。
 *
 * 写盘纪律（与 annotations/sheets 对齐）：
 *  - Daemon 独占写入：外部（adapter/web）一律走 HTTP；
 *  - 原子写：writeJsonAtomic（写临时文件 → rename）；
 *  - 进程内写锁：Mutex 串行化 create/update，避免并发覆盖；
 *  - 目录布局：notebooks/<id>/notebook.json（DESIGN §7.1）。
 *
 * 本层**不做 ref 解析**（那是 service.ts 的事），保证存储层可单测、无外部依赖。
 */
import path from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { ApiError, ERROR_CODES } from '../types.js';
import { PATHS, Mutex, exists, listDirs, readJson, writeJsonAtomic } from '../store.js';
import { normalizeNotebookBlocks, normalizeNotebookId, normalizeTitle, normalizeUpdatePatch } from './limits.js';
import { alignBlockIds, dedupeBlockIds } from './ids.js';
import type {
  CreateNotebookInput,
  Notebook,
  NotebookBlock,
  NotebookRef,
  NotebookSummary,
  UpdateNotebookInput,
} from './types.js';

export const NOTEBOOK_FILE = 'notebook.json';
export const NOTEBOOK_VERSION = 1;

/** 落盘文件结构（带版本号，便于后续迁移） */
interface NotebookFile extends Notebook {
  version: number;
}

function nbDir(id: string): string {
  return path.join(PATHS.notebooks, id);
}

function nbFile(id: string): string {
  return path.join(nbDir(id), NOTEBOOK_FILE);
}

/** 从块数组里抽出所有 ref（供 service 批量解析） */
export function collectRefs(blocks: NotebookBlock[]): Array<{ blockId: string; ref: NotebookRef }> {
  const out: Array<{ blockId: string; ref: NotebookRef }> = [];
  for (const b of blocks) {
    if (b.type === 'ref' && b.ref) out.push({ blockId: b.id, ref: b.ref });
  }
  return out;
}

export function summarize(nb: Notebook): NotebookSummary {
  return {
    id: nb.id,
    title: nb.title,
    block_count: nb.blocks.length,
    ref_count: collectRefs(nb.blocks).length,
    created_at: nb.created_at,
    updated_at: nb.updated_at,
  };
}

export class NotebookStore {
  private mutex = new Mutex();

  /** 列出全部笔记本（按 updated_at 倒序；损坏条目跳过不阻断） */
  async list(): Promise<NotebookSummary[]> {
    const ids = await listDirs(PATHS.notebooks);
    const out: NotebookSummary[] = [];
    for (const id of ids) {
      try {
        const nb = await this.get(id);
        out.push(summarize(nb));
      } catch {
        /* 跳过损坏/半写入的条目 */
      }
    }
    out.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return out;
  }

  async get(id: string): Promise<Notebook> {
    const notebookId = normalizeNotebookId(id);
    const file = nbFile(notebookId);
    if (!(await exists(file))) {
      throw new ApiError(ERROR_CODES.INTERNAL_ERROR, `笔记本不存在：${notebookId}`, 404, {
        notebook_id: notebookId,
      });
    }
    const data = await readJson<NotebookFile>(file);
    return {
      id: data.id ?? notebookId,
      title: data.title ?? notebookId,
      blocks: Array.isArray(data.blocks) ? data.blocks : [],
      created_at: data.created_at ?? new Date().toISOString(),
      updated_at: data.updated_at ?? new Date().toISOString(),
    };
  }

  async exists(id: string): Promise<boolean> {
    return exists(nbFile(normalizeNotebookId(id)));
  }

  /**
   * 新建笔记本。
   * blocks 可选：Agent 常分两步走（先建本、后写内容），故允许空本。
   * template 给了就铺骨架（outline/mistakes/compare），与显式 blocks 互斥（blocks 优先）。
   */
  async create(input: CreateNotebookInput): Promise<{ notebook: Notebook; warnings: string[] }> {
    const id = normalizeNotebookId(input.id);
    const title = normalizeTitle(input.title);
    const rawBlocks = input.blocks ?? [];
    const { blocks, warnings: blockWarnings } = normalizeNotebookBlocks(rawBlocks);
    // ref 目标存在性校验放在 service 层（需要 resolver），这里只落盘
    return this.mutex.run(async () => {
      if (await this.exists(id)) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `笔记本 id 已存在：${id}`, 409, { notebook_id: id });
      }
      const now = new Date().toISOString();
      const notebook: Notebook = {
        id,
        title,
        blocks,
        created_at: now,
        updated_at: now,
      };
      await mkdir(nbDir(id), { recursive: true });
      await writeJsonAtomic(nbFile(id), { version: NOTEBOOK_VERSION, ...notebook });
      return { notebook, warnings: blockWarnings };
    });
  }

  /**
   * 整文档替换式更新（与 update_loose_sheet 同构，不做块级 diff）。
   * 传 blocks 即整体覆盖；只传 title 则仅改名。
   *
   * 两处与「朴素覆盖」不同的处理（P6 遗留修复）：
   * - `dedupeBlockIds`：前端粘贴造成的重复块 id 先清空，避免整个保存被 422 打断；
   * - `alignBlockIds`：把上一版块 id 按「回传 id → 同位置 → 邻域」找回，
   *   使常规编辑保存不再洗掉全部块 id（外部按 block_id 的书签得以存活）。
   */
  async update(id: string, patch: UpdateNotebookInput): Promise<{ notebook: Notebook; warnings: string[] }> {
    const notebookId = normalizeNotebookId(id);
    const safePatch = normalizeUpdatePatch(patch);
    const normalized =
      safePatch.blocks !== undefined ? normalizeNotebookBlocks(dedupeBlockIds(safePatch.blocks)) : null;
    return this.mutex.run(async () => {
      const current = await this.get(notebookId);
      const aligned = normalized ? alignBlockIds(current.blocks, normalized.blocks) : null;
      const next: Notebook = {
        ...current,
        title: safePatch.title ?? current.title,
        blocks: aligned ? aligned.blocks : current.blocks,
        updated_at: new Date().toISOString(),
      };
      await writeJsonAtomic(nbFile(notebookId), { version: NOTEBOOK_VERSION, ...next });
      return { notebook: next, warnings: normalized ? normalized.warnings : [] };
    });
  }

  /**
   * 物理删除整本（含 notebook.json 与 assets/）。
   * 注意：用户级删除入口走 D15 软删除（trash/）；本方法供内部/测试与将来的回收站实现调用。
   */
  async destroy(id: string): Promise<void> {
    const notebookId = normalizeNotebookId(id);
    await this.mutex.run(async () => {
      await rm(nbDir(notebookId), { recursive: true, force: true });
    });
  }
}
