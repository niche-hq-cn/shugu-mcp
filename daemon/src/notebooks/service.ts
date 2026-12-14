/**
 * P6 独立笔记本（D14）业务门面。
 *
 * 组合 [NotebookStore 存储] + [RefResolver 引用解析]，对外只暴露 4 个动作
 * （与 MCP 工具 list/create/get/update 一一对应），并补齐两处纪律：
 *  1. 写入时校验 ref 目标**当前存在**（DESIGN §7.4：update_notebook 的 ref 由服务端校验目标存在）；
 *     目标若已失效，写入会被拒绝——避免新造死引用；旧引用失效属正常演化，读取时才降级为占位。
 *  2. 导出时把 ref 就地展开为带出处内容（验收项④）。
 */
import { ApiError, ERROR_CODES } from '../types.js';
import { collectRefs, NotebookStore } from './store.js';
import { renderNotebookMd } from './markdown.js';
import { normalizeUpdatePatch, templateBlocks } from './limits.js';
import { RefResolver } from './refs.js';
import type {
  CreateNotebookInput,
  Notebook,
  NotebookBlock,
  NotebookRef,
  NotebookResolved,
  NotebookSummary,
  RefSnapshot,
  UpdateNotebookInput,
} from './types.js';

export class NotebookService {
  constructor(
    private store: NotebookStore,
    private resolver: RefResolver,
  ) {}

  async list(): Promise<NotebookSummary[]> {
    return this.store.list();
  }

  /**
   * 解析全部 ref 块并标注失效清单。
   * 读取路径永不因 ref 失效而失败（占位而非报错）。
   */
  async resolveAll(notebook: Notebook): Promise<NotebookResolved> {
    const refs = await this.resolver.resolveMany(collectRefs(notebook.blocks));
    const invalid = Object.entries(refs)
      .filter(([, snap]) => snap.status === 'invalid')
      .map(([blockId]) => blockId);
    return { ...notebook, refs, invalid_refs: invalid };
  }

  async get(id: string, opts: { resolve?: boolean } = {}): Promise<NotebookResolved> {
    const notebook = await this.store.get(id);
    if (opts.resolve === false) return { ...notebook, refs: {}, invalid_refs: [] };
    return this.resolveAll(notebook);
  }

  async create(input: CreateNotebookInput): Promise<{
    notebook: NotebookResolved;
    warnings: string[];
  }> {
    const blocks: NotebookBlock[] = Array.isArray(input.blocks) && input.blocks.length
      ? (input.blocks as NotebookBlock[])
      : templateBlocks(input.template, input.title);
    // 新建走严格校验：不允许第一步就写入指向不存在目标的 ref（此处 known 为空，不会软放行）
    await this.assertRefsExist(blocks);
    const { notebook, warnings } = await this.store.create({ ...input, blocks });
    return { notebook: await this.resolveAll(notebook), warnings };
  }

  async update(id: string, patch: UpdateNotebookInput): Promise<{
    notebook: NotebookResolved;
    warnings: string[];
  }> {
    const safe = normalizeUpdatePatch(patch);
    const refWarnings: string[] = [];
    if (safe.blocks) {
      // 软校验：旧文档里已存在的失效引用允许随文档回存（占位展示），否则「源删掉后整本无法保存」；
      // 只拦本次新增的、指向不存在目标的引用，仍属硬错误。
      const before = await this.store.get(id);
      const known = new Set(
        collectRefs(before.blocks).map((r) => `${r.ref.kind}:${r.ref.id}`),
      );
      refWarnings.push(...(await this.assertRefsExist(safe.blocks as NotebookBlock[], known)));
    }
    const { notebook, warnings } = await this.store.update(id, safe);
    return {
      notebook: await this.resolveAll(notebook),
      warnings: [...refWarnings, ...warnings],
    };
  }

  /** 导出 markdown 文本（写盘由路由层负责，这里只产内容） */
  async exportMarkdown(id: string): Promise<{ notebook: Notebook; markdown: string; refs: Record<string, RefSnapshot> }> {
    const resolved = await this.get(id);
    const { refs, invalid_refs: _invalid, ...notebook } = resolved;
    return { notebook, markdown: renderNotebookMd(notebook as Notebook, refs), refs };
  }

  /**
   * 写入前校验 ref 目标存在。
   * 一次性收集所有失败项后统一报错，便于 Agent 一轮修正全部引用（而非挤牙膏式报错）。
   *
   * @param known 软放行集合（`kind:id`）：命中说明该引用在旧文档里就已失效，
   *              属于「源被删」的历史遗留，只告警不拦截，避免整本无法保存。
   * @returns 软放行项的告警文案（调用方拼进 warnings 回给前端/Agent）
   */
  private async assertRefsExist(
    blocks: NotebookBlock[],
    known: Set<string> = new Set(),
  ): Promise<string[]> {
    const refs: Array<{ blockId: string; ref: NotebookRef }> = collectRefs(blocks);
    if (!refs.length) return [];
    const missing: Array<{ block_id: string; kind: string; id: string; reason?: string }> = [];
    const tolerated: string[] = [];
    for (const item of refs) {
      const snap = await this.resolver.resolve(item.ref);
      if (snap.status === 'invalid') {
        const key = `${item.ref.kind}:${item.ref.id}`;
        if (known.has(key)) {
          tolerated.push(key);
          continue;
        }
        missing.push({ block_id: item.blockId, kind: item.ref.kind, id: item.ref.id, reason: snap.reason });
      }
    }
    const warnings = tolerated.length
      ? [`${tolerated.length} 处引用已失效（源已删除），已保留占位：${tolerated.join('、')}`]
      : [];
    if (missing.length) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `ref 目标不存在：${missing.map((m) => `${m.kind}:${m.id}`).join('、')}`,
        422,
        { missing },
      );
    }
    return warnings;
  }
}
