/**
 * P7 书架服务（D15）：把「书 / 笔记本」两类条目统一成书架卡片，
 * 并提供元数据维护、归档、回收站与跨书 + 笔记本 + 旁批的全局检索。
 *
 * 依赖边界（只读上游，不写上游数据）：
 * - BookService        → 书清单、书内正文检索
 * - AnnotationStore    → 旁批计数 / 命中（load 自带缓存）
 * - SheetStore         → 活页纸数量（仅单条 stats 时读取，避免 list 首屏抖动）
 * - NotebookStore      → 笔记本清单与块结构
 * - RefResolver        → 笔记本引用失效预警（按需开启）
 * - LibraryStore       → workspace.json 索引（唯一写入方）
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exists, listDirs, PATHS, readJson, writeJsonAtomic } from '../store.js';
import { ApiError, ERROR_CODES } from '../types.js';
import { anchorPages, type AnnotationStore } from '../annotations.js';
import type { BookService } from '../books.js';
import type { SheetStore } from '../sheets/store.js';
import { blockText, collectRefs, type NotebookStore, type RefResolver } from '../notebooks/index.js';
import type { Notebook, NotebookBlock } from '../notebooks/types.js';
import type { Annotation } from '../types.js';
import { LibraryStore } from './workspace.js';
import {
  itemKey,
  parseItemKey,
  type LibraryCard,
  type LibraryKind,
  type LibrarySearchHit,
  type LibraryStats,
  type TrashEntry,
  type WorkspaceFile,
  type WorkspaceGroup,
  type WorkspaceItem,
  type WorkspacePatch,
} from './types.js';

/** list_library 入参 */
export interface ListLibraryInput {
  group?: string | null;
  tag?: string | null;
  kind?: LibraryKind | null;
  archived?: boolean;
  /** true = 归档条目与未归档混合返回（archived=true 时只看归档） */
  include_archived?: boolean;
  /**
   * P12.1 根层视图：true = 只返回「未分组」条目（group 为空的根层内容）。
   * 背景：此前不传 group 完全不过滤，根层会把已归入文件夹的条目一并列出，
   * 表现为「拖进文件夹后根目录仍有本体」。根层视图必须显式声明 root_only。
   */
  root_only?: boolean;
  q?: string | null;
  include_stats?: boolean;
  resolve_refs?: boolean;
  limit?: number;
  offset?: number;
}

/** 全局检索入参 */
export interface SearchLibraryInput {
  query: string;
  scope?: 'all' | 'book' | 'notebook' | 'annotation';
  kind?: LibraryKind | null;
  per_item?: number;
  limit?: number;
  include_archived?: boolean;
}

/** 删除入参 */
export interface RemoveInput {
  /** true = 直接物理删除，不进回收站（默认 false，走 trash） */
  purge?: boolean;
  /** 二次确认口令：purge=true 时必须为 DELETE，防止 Agent 误触发 */
  confirm?: string;
}

const TRASH_LEDGER = () => `${PATHS.trash}/trash.json`;

function nowIso(): string {
  return new Date().toISOString();
}

/** 目录名安全化：只允许字母数字与 . _ -，中文统一退化为哈希后缀 */
function safeDirName(id: string): string {
  const cleaned = id.replace(/[^\w.-]/g, '_').slice(0, 60);
  if (cleaned === id) return cleaned;
  const h = createHash('sha1').update(id).digest('hex').slice(0, 6);
  return `${cleaned || 'item'}_${h}`;
}

/** 笔记本块 → 单行文本：复用 refs.blockText 的规则，但放宽入参类型（NotebookBlock ≡ SheetBlock 结构） */
function nbText(block: NotebookBlock): string {
  return blockText(block as unknown as Parameters<typeof blockText>[0]);
}

/** 文本截断（检索摘要用） */
function clip(text: string, n = 120): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** 大小写不敏感包含（中文无影响，英文更友好） */
function contains(hay: string, needle: string): boolean {
  return hay.toLowerCase().includes(needle.toLowerCase());
}

/* ---------------- P12：封面常量与工具 ---------------- */

/** 允许的封面扩展名（顺序即同 id 多文件时的清理优先级，仅用于遍历） */
const COVER_EXTS = ['webp', 'jpg', 'png'];
/** 封面体积上限 4MB：前端 canvas 压到宽 ≤640 后通常 < 200KB，留足余量防异常输入 */
const COVER_MAX_BYTES = 4 * 1024 * 1024;
/** MIME → 扩展名（只认三种，避免 svg 之类可携带脚本的格式进封面目录） */
const MIME_TO_COVER_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
};

/** 魔数嗅探：识别真实图片类型，用于和声明类型比对（防伪造 content_type） */
function sniffImageExt(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/** 版本戳：本地时间 YYYYMMDDTHHmmss+毫秒，保证同秒内连续替换也能刷新缓存 */
function coverStamp(): string {
  const d = new Date();
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
}

export class LibraryService {
  private store = new LibraryStore();

  constructor(
    private books: BookService,
    private annotations: AnnotationStore,
    private sheets: SheetStore,
    private notebookStore: NotebookStore,
    private refs: RefResolver,
  ) {}

  /* ---------------- 内部：源数据读取 ---------------- */

  /** 书清单（原始） */
  private async rawBooks(): Promise<Array<Record<string, unknown>>> {
    return this.books.listBooks();
  }

  /** 书的轻量徽标：标注总数 / 页数 */
  private async bookBadge(bookId: string): Promise<Record<string, unknown>> {
    let annotationsTotal = 0;
    let supplement = 0;
    try {
      const data = await this.annotations.load(bookId);
      annotationsTotal = data.annotations.length;
      supplement = data.annotations.filter((a) => a.type === 'supplement').length;
    } catch {
      /* 损坏的 annotations.json 不影响卡片展示 */
    }
    return { annotations: annotationsTotal, supplements: supplement };
  }

  /** 笔记本的轻量徽标：块数 / 引用数 / 任务完成度 */
  private async notebookBadge(nb: Notebook): Promise<Record<string, unknown>> {
    const blocks = nb.blocks;
    const refCount = collectRefs(blocks).length;
    const tasks = blocks.filter((b) => b.type === 'task');
    const done = tasks.filter((b) => (b as unknown as { checked?: boolean }).checked === true).length;
    return {
      blocks: blocks.length,
      refs: refCount,
      tasks: tasks.length,
      tasks_done: done,
      chars: blocks.reduce((n, b) => n + nbText(b).length, 0),
    };
  }

  /* ---------------- 元数据合法性 ---------------- */

  /** 校验 item_id 并确认源数据存在 */
  private async requireItem(itemId: string): Promise<{ kind: LibraryKind; id: string }> {
    const parsed = parseItemKey(itemId);
    if (!parsed) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `非法 item_id：${itemId}（应形如 book:<book_id> 或 notebook:<nb_id>）`,
        400,
      );
    }
    const existsSource =
      parsed.kind === 'book'
        ? await exists(`${PATHS.books}/${parsed.id}/meta.json`)
        : await exists(`${PATHS.notebooks}/${parsed.id}`);
    if (!existsSource) {
      throw new ApiError(
        ERROR_CODES.LIBRARY_NOT_FOUND,
        `${parsed.kind} 不存在或已进回收站：${parsed.id}`,
        404,
      );
    }
    return parsed;
  }

  /* ---------------- list_library ---------------- */

  /**
   * 书架列表：源清单 + workspace 元数据合并。
   * 排序规则：置顶优先 → 组内 order 升序 → updated_at 倒序。
   */
  async list(input: ListLibraryInput = {}, wsOverride?: WorkspaceFile): Promise<Record<string, unknown>> {
    // archived 三态语义：true = 只看归档；false / undefined = 排除归档；include_archived = true 时与归档混合
    const onlyArchived = input.archived === true;
    const includeArchived = onlyArchived || input.include_archived === true;
    const wantKind = input.kind ?? null;

    // 1) 收集源条目
    const sources: Array<{
      kind: LibraryKind;
      id: string;
      sourceTitle: string;
      createdAt: string | null;
      sourceUpdatedAt: string;
      badge: Record<string, unknown>;
      alerts: string[];
    }> = [];

    if (!wantKind || wantKind === 'book') {
      for (const b of await this.rawBooks()) {
        const id = String(b.book_id ?? '');
        if (!id) continue;
        const alerts: string[] = [];
        if (b.has_textmap === false) alerts.push('textmap 未生成，正文检索不可用');
        sources.push({
          kind: 'book',
          id,
          sourceTitle: String(b.title ?? id),
          createdAt: b.imported_at ? String(b.imported_at) : null,
          sourceUpdatedAt: b.imported_at ? String(b.imported_at) : nowIso(),
          badge: input.include_stats === false ? {} : await this.bookBadge(id),
          alerts,
        });
      }
    }

    if (!wantKind || wantKind === 'notebook') {
      for (const nb of await this.notebookStore.list()) {
        const full = await this.notebookStore.get(nb.id);
        sources.push({
          kind: 'notebook',
          id: nb.id,
          sourceTitle: nb.title,
          createdAt: nb.created_at,
          sourceUpdatedAt: nb.updated_at,
          badge: input.include_stats === false ? {} : await this.notebookBadge(full),
          alerts: [],
        });
      }
    }

    // 2) 补齐索引（只补缺失，不覆盖已有元数据）
    const ws =
      wsOverride ??
      (await this.store.ensureMany(
        sources.map((s) => ({ kind: s.kind, id: s.id, title: s.sourceTitle })),
      ));

    const groups = await this.store.listGroups();
    const groupName = new Map(groups.map((g) => [g.id, g.name]));
    // P12：封面扩展名一次扫描成表，避免逐卡 stat（首屏只多一次 readdir）
    const coverFiles = await this.coverIndex();

    // 3) 合并 + 过滤
    const cards: LibraryCard[] = [];
    for (const s of sources) {
      const key = itemKey(s.kind, s.id);
      const meta: WorkspaceItem | undefined = ws.items[key];
      if (meta?.trashed_at) continue; // 回收站里的不出现在书架
      const archived = meta?.archived === true;
      // 注：归档条目仍进 cards（供计数与「归档」视图使用），实际展示在下方过滤阶段决定

      const card: LibraryCard = {
        item_id: key,
        kind: s.kind,
        id: s.id,
        title: meta?.title?.trim() ? meta.title : s.sourceTitle,
        group: meta?.group ?? null,
        group_name: meta?.group ? groupName.get(meta.group) ?? meta.group : null,
        tags: meta?.tags ?? [],
        pinned: meta?.pinned === true,
        order: meta?.order ?? 0,
        archived,
        created_at: s.createdAt,
        updated_at: s.sourceUpdatedAt,
        // P12：封面版本戳来自索引，文件名扩展名来自 covers 目录扫描
        cover: meta?.cover ?? null,
        cover_url: this.coverUrl(s.kind, s.id, meta?.cover ?? null, coverFiles.get(`${s.kind}-${s.id}`) ?? null),
        badge: s.badge,
        alerts: s.alerts,
      };
      cards.push(card);
    }

    // 4) 引用失效预警（可选：需要逐 ref 解析，默认关闭以保首屏）
    if (input.resolve_refs === true && (!wantKind || wantKind === 'notebook')) {
      const byId = new Map(cards.filter((c) => c.kind === 'notebook').map((c) => [c.id, c]));
      for (const nbSummary of await this.notebookStore.list()) {
        const card = byId.get(nbSummary.id);
        if (!card) continue;
        const full = await this.notebookStore.get(nbSummary.id);
        const resolved = await this.refs.resolveMany(collectRefs(full.blocks));
        const invalid = Object.values(resolved).filter((r) => r.status === 'invalid');
        card.badge.invalid_refs = invalid.length;
        if (invalid.length) {
          const reasons = Array.from(new Set(invalid.map((r) => String(r.reason ?? '源已删除'))));
          card.alerts.push(`${invalid.length} 个引用失效：${reasons.slice(0, 3).join(' / ')}`);
        }
      }
    }

    // 5) 过滤（归档 / 分组 / 标签 / 关键词）
    // 归档展示策略：只看归档 → 仅归档；include_archived → 混排；默认 → 排除归档
    const activeCards = cards.filter((c) => !c.archived);
    let filtered = onlyArchived ? cards.filter((c) => c.archived) : includeArchived ? cards : activeCards;
    // P12.1：根层视图（scope=root）只保留未分组条目。
    // 修复「教材拖进文件夹后根目录仍显示本体」：此前不传 group 等于不过滤，根层会把已归组条目一起列出。
    if (input.root_only === true) {
      filtered = filtered.filter((c) => !c.group);
    }
    if (input.group !== undefined && input.group !== null && input.group !== '') {
      const want = String(input.group);
      filtered = filtered.filter((c) => c.group === want || c.group_name === want);
    }
    if (input.tag) {
      const tag = String(input.tag);
      filtered = filtered.filter((c) => c.tags.includes(tag));
    }
    if (input.q) {
      const q = String(input.q);
      filtered = filtered.filter((c) => contains(c.title, q) || c.tags.some((t) => contains(t, q)));
    }

    filtered.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.order !== b.order) return a.order - b.order;
      return String(b.updated_at).localeCompare(String(a.updated_at));
    });

    // 6) 分页
    const offset = Math.max(0, Number(input.offset ?? 0) || 0);
    const limitRaw = Number(input.limit ?? 0);
    const limit = limitRaw > 0 ? Math.min(limitRaw, 200) : filtered.length;
    const page = filtered.slice(offset, offset + limit);

    return {
      total: filtered.length,
      offset,
      limit,
      // P12.1：侧栏计数与标签一律基于「全量未归档卡片」，不随当前视图过滤变化。
      // 原先用 filtered 计算，进入某个文件夹后其余文件夹的计数会全部塌成 0。
      groups: groups.map((g) => ({
        ...g,
        item_count: activeCards.filter((c) => c.group === g.id).length,
      })),
      tags: Array.from(new Set(activeCards.flatMap((c) => c.tags))).sort(),
      items: page,
      counts: {
        // 计数基于全量卡片（不受分组/标签/关键词/归档过滤与分页影响），供侧栏使用
        books: cards.filter((c) => c.kind === 'book' && !c.archived).length,
        notebooks: cards.filter((c) => c.kind === 'notebook' && !c.archived).length,
        pinned: cards.filter((c) => c.pinned && !c.archived).length,
        // P12.1：根层（未分组）条目数，侧栏「未分组」行据此显示
        ungrouped: cards.filter((c) => !c.group && !c.archived).length,
        archived: cards.filter((c) => c.archived).length,
        total_active: cards.filter((c) => !c.archived).length,
      },
    };
  }

  /* ---------------- 分组增删改（D15 补齐 group_*） ---------------- */

  /**
   * 分组清单 + 活跃条目数（排除回收站条目）。
   * 与 list() 的 item_count 口径差别：这里不受当前筛选条件影响，
   * 供 group_* 系列在变更后回读「全量分组视图」，UI 侧栏据此刷新。
   */
  private async groupSummaries(): Promise<Array<WorkspaceGroup & { item_count: number }>> {
    const [groups, data] = await Promise.all([this.store.listGroups(), this.store.load()]);
    const live = Object.values(data.items).filter((it) => !it.trashed_at);
    return groups.map((g) => ({ ...g, item_count: live.filter((it) => it.group === g.id).length }));
  }

  /** 新建分组（同名幂等，不重复建） */
  async createGroup(name: string): Promise<Record<string, unknown>> {
    const { group, existed } = await this.store.createGroup(name);
    return { group, existed, groups: await this.groupSummaries() };
  }

  /** 重命名分组（组 id 不变，条目归属自动跟随） */
  async renameGroup(groupRef: string, newName: string): Promise<Record<string, unknown>> {
    const { group, previous_name } = await this.store.renameGroup(groupRef, newName);
    return { group, previous_name, groups: await this.groupSummaries() };
  }

  /**
   * 删除分组：条目本体不动，仅调整归属（unassign=退回未分组 / move=迁到 target 组）。
   * 返回值带 moved 计数，便于 Agent 与 UI 向用户交代「这次动了多少条目」。
   */
  async deleteGroup(
    groupRef: string,
    opts: { mode?: 'unassign' | 'move'; target?: string } = {},
  ): Promise<Record<string, unknown>> {
    const result = await this.store.deleteGroup(groupRef, opts);
    return {
      deleted: result.group,
      mode: result.mode,
      target: result.target,
      moved: result.moved,
      groups: await this.groupSummaries(),
    };
  }

  /* ---------------- P12：封面 与 拖拽排序 ---------------- */

  /**
   * 封面目录扫描：返回 Map<"<kind>-<id>", "<ext>">。
   * 目录缺失（老数据从未上传过封面）按空表处理，不报错。
   */
  private async coverIndex(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    let names: string[] = [];
    try {
      names = await readdir(PATHS.covers);
    } catch {
      return map;
    }
    for (const name of names) {
      const ext = path.extname(name).toLowerCase().replace('.', '');
      if (!COVER_EXTS.includes(ext)) continue;
      map.set(name.slice(0, -(ext.length + 1)), ext);
    }
    return map;
  }

  /** 封面 URL：/covers/<kind>-<id>.<ext>?v=<版本戳>（版本戳变化即强制刷新缓存） */
  private coverUrl(kind: LibraryKind, id: string, stamp: string | null, ext: string | null): string | null {
    if (!stamp || !ext) return null;
    return `/covers/${kind}-${id}.${ext}?v=${stamp}`;
  }

  /**
   * 上传/替换封面。入参支持 data URL（前端 canvas 压缩后）或裸 base64。
   * 校验顺序：item 存在 → 内容类型 → base64 解码 → 魔数比对 → 体积上限，
   * 任何一步不过都抛 400，且不落盘（不产生半个文件）。
   */
  async setCover(
    itemId: string,
    input: { data?: string; data_url?: string; base64?: string; mime?: string; content_type?: string },
  ): Promise<Record<string, unknown>> {
    const { kind, id } = await this.requireItem(itemId);
    // 规格（P12 §4.1）用 { data, mime }；同时兼容前端习惯的 { data_url } / 裸 base64
    const raw = String(input.data ?? input.data_url ?? input.base64 ?? '').trim();
    if (!raw) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '缺少图片内容（data / data_url / base64）', 400);
    }
    let mime = String(input.mime ?? input.content_type ?? '').trim().toLowerCase();
    let payload = raw;
    const dataUrlMatch = /^data:([\w/+.-]+);base64,(.*)$/is.exec(raw);
    if (dataUrlMatch) {
      mime = mime || dataUrlMatch[1].toLowerCase();
      payload = dataUrlMatch[2];
    }
    if (!mime) mime = 'image/png';
    const ext = MIME_TO_COVER_EXT[mime];
    if (!ext) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `不支持的图片类型：${mime}（仅接受 image/png、image/jpeg、image/webp）`,
        400,
      );
    }
    payload = payload.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'base64 内容非法', 400);
    }
    const buffer = Buffer.from(payload, 'base64');
    if (!buffer.byteLength) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '图片内容为空', 400);
    }
    if (buffer.byteLength > COVER_MAX_BYTES) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `封面过大：${(buffer.byteLength / 1024 / 1024).toFixed(2)}MB，上限 ${COVER_MAX_BYTES / 1024 / 1024}MB`,
        400,
      );
    }
    const sniffed = sniffImageExt(buffer);
    if (sniffed !== ext) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        `内容与声明类型不符：声明 ${mime}，实测 ${sniffed ?? '无法识别'}`,
        400,
      );
    }

    await mkdir(PATHS.covers, { recursive: true });
    const fileName = `${kind}-${id}.${ext}`;
    const target = path.join(PATHS.covers, fileName);
    await writeFile(target, buffer);
    // 换扩展名时清掉旧残留，避免同 id 两份文件（读的是扩展名表，旧文件会成垃圾）
    const leftovers = await this.coverIndex();
    const stale = Array.from(leftovers.entries()).filter(([key, e]) => key === `${kind}-${id}` && e !== ext);
    for (const [key, e] of stale) {
      await unlink(path.join(PATHS.covers, `${key}.${e}`)).catch(() => undefined);
    }

    const stamp = coverStamp();
    const item = await this.store.patch(kind, id, { cover: stamp });
    return { item_id: itemKey(kind, id), cover: stamp, url: `/covers/${fileName}?v=${stamp}`, item };
  }

  /** 删除封面：文件与版本戳一并清掉，回到渐变占位 */
  async clearCover(itemId: string): Promise<Record<string, unknown>> {
    const { kind, id } = await this.requireItem(itemId);
    const covers = await this.coverIndex();
    const ext = covers.get(`${kind}-${id}`);
    if (ext) {
      await unlink(path.join(PATHS.covers, `${kind}-${id}.${ext}`)).catch(() => undefined);
    }
    const item = await this.store.patch(kind, id, { cover: null });
    return { item_id: itemKey(kind, id), cover: null, removed: Boolean(ext), item };
  }

  /**
   * 批量排序 / 归组（拖拽落点）。item_ids 顺序即新顺序，parent=null 移到根。
   * 返回变更后的条目与最新分组视图，前端一次请求即可刷新侧栏计数。
   */
  async reorder(itemIds: string[], parent: string | null = null): Promise<Record<string, unknown>> {
    const ids = Array.isArray(itemIds) ? itemIds.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
    if (!ids.length) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'item_ids 不能为空', 400);
    }
    if (ids.length !== new Set(ids).size) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'item_ids 存在重复项', 400);
    }
    const items = await this.store.reorder(ids, parent);
    // count 为规格要求的字段（P12 §4.4），moved/items/groups 供前端一次刷新拿到分组计数
    return { ok: true, count: items.length, moved: items.length, items, groups: await this.groupSummaries() };
  }

  /**
   * P12.2：文件夹顺序重排（根层文件夹卡片拖拽排序）。
   * group_ids 顺序即新顺序；返回最新分组视图供前端一次刷新侧栏与卡片。
   */
  async reorderGroups(groupIds: string[]): Promise<Record<string, unknown>> {
    const ids = Array.isArray(groupIds) ? groupIds.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
    if (!ids.length) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'group_ids 不能为空', 400);
    }
    if (ids.length !== new Set(ids).size) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'group_ids 存在重复项', 400);
    }
    const groups = await this.store.reorderGroups(ids);
    return { ok: true, count: groups.length, group_ids: groups.map((g) => g.id), groups: await this.groupSummaries() };
  }

  /* ---------------- update_item_meta ---------------- */

  /** 改显示名 / 分组 / 标签 / 置顶 / 排序 / 归档（单字段或组合） */
  async updateMeta(itemId: string, patch: WorkspacePatch): Promise<Record<string, unknown>> {
    const { kind, id } = await this.requireItem(itemId);
    // 源存在但索引里还没登记（例如刚 create_notebook、前端尚未 list 过一次）时先补登记，
    // 否则用户新建完立刻划组/加标签会撞上「书架条目不存在」的时序坑。
    await this.store.ensure(kind, id);
    const before = await this.store.get(kind, id);
    const after = await this.store.patch(kind, id, patch);
    return {
      item: after,
      item_id: itemKey(kind, id),
      changed: before
        ? Object.keys(patch).filter(
            (k) =>
              JSON.stringify((before as unknown as Record<string, unknown>)[k]) !==
              JSON.stringify((after as unknown as Record<string, unknown>)[k]),
          )
        : Object.keys(patch),
      groups: await this.store.listGroups(),
    };
  }

  /* ---------------- archive_item ---------------- */

  /** 归档 / 取消归档：归档只是索引标记，不移动任何文件 */
  async archive(itemId: string, archived = true): Promise<Record<string, unknown>> {
    const { kind, id } = await this.requireItem(itemId);
    const item = await this.store.setArchived(kind, id, archived);
    return { item, item_id: itemKey(kind, id), archived: item.archived };
  }

  /* ---------------- library_stats ---------------- */

  /**
   * 统计：不传 item_id 返回全局概览；传入则返回该条目深度统计。
   * 深度统计与源数据一致（书：annotations.json 计数 / 覆盖度；笔记本：块 / 引用 / 任务）。
   */
  async stats(itemId?: string): Promise<LibraryStats> {
    if (!itemId) {
      const ws = await this.store.load();
      const books = await this.rawBooks();
      const notebooks = await this.notebookStore.list();
      let annotationsTotal = 0;
      let annotatedBooks = 0;
      for (const b of books) {
        const id = String(b.book_id ?? '');
        if (!id) continue;
        try {
          const n = (await this.annotations.load(id)).annotations.length;
          annotationsTotal += n;
          if (n > 0) annotatedBooks += 1;
        } catch {
          /* 跳过损坏条目 */
        }
      }
      const items = Object.values(ws.items);
      return {
        scope: 'all',
        counts: {
          books: books.length,
          notebooks: notebooks.length,
          total_items: books.length + notebooks.length,
          annotated_books: annotatedBooks,
          annotations: annotationsTotal,
          notebook_blocks: notebooks.reduce((n, nb) => n + nb.block_count, 0),
          notebook_refs: notebooks.reduce((n, nb) => n + nb.ref_count, 0),
          groups: (await this.store.listGroups()).length,
          pinned: items.filter((i) => i.pinned && !i.trashed_at).length,
          archived: items.filter((i) => i.archived && !i.trashed_at).length,
          tagged: items.filter((i) => i.tags.length > 0 && !i.trashed_at).length,
          trashed: items.filter((i) => i.trashed_at).length,
        },
        detail: { tags: Array.from(new Set(items.flatMap((i) => i.tags))).sort() },
      };
    }

    const { kind, id } = await this.requireItem(itemId);
    const meta = await this.store.get(kind, id);

    if (kind === 'book') {
      const annStats = await this.annotations.stats(id);
      let sheetCount = 0;
      try {
        const sheets = await this.sheets.list(id);
        sheetCount = sheets.sheets.length;
      } catch {
        /* sheets.json 缺失不影响 */
      }
      return {
        scope: 'item',
        item_id: itemKey(kind, id),
        kind,
        counts: {
          annotations: Number(annStats.total ?? 0),
          pages_annotated: Number(annStats.pages_annotated ?? 0),
          total_pages: Number(annStats.total_pages ?? 0),
          sheets: sheetCount,
        },
        detail: { meta, annotation_stats: annStats },
      };
    }

    const nb = await this.notebookStore.get(id);
    const blockTypes: Record<string, number> = {};
    for (const b of nb.blocks) blockTypes[b.type] = (blockTypes[b.type] ?? 0) + 1;
    const resolved = await this.refs.resolveMany(collectRefs(nb.blocks));
    const invalidEntries = Object.entries(resolved).filter(([, r]) => r.status === 'invalid');
    const invalid = invalidEntries.map(([, r]) => r);
    const tasks = nb.blocks.filter((b) => b.type === 'task');
    const done = tasks.filter((b) => (b as unknown as { checked?: boolean }).checked === true).length;

    return {
      scope: 'item',
      item_id: itemKey(kind, id),
      kind,
      counts: {
        blocks: nb.blocks.length,
        refs: Object.keys(resolved).length,
        invalid_refs: invalid.length,
        tasks: tasks.length,
        tasks_done: done,
        chars: nb.blocks.reduce((n, b) => n + nbText(b).length, 0),
      },
      detail: {
        meta,
        block_types: blockTypes,
        invalid_refs: invalidEntries.map(([blockId, snap]) => ({ block_id: blockId, reason: snap.reason ?? 'unknown' })),
      },
    };
  }

  /* ---------------- global_search ---------------- */

  /**
   * 全局检索（D15 验收项⑤）：一次跨「书内正文 / 笔记块 / 旁批」三类来源。
   * - 书：复用 BookService.searchText（含归一化回退），按书限流；
   * - 笔记本：块文本包含匹配；
   * - 旁批：note / quote / title 包含匹配。
   */
  async search(input: SearchLibraryInput): Promise<Record<string, unknown>> {
    const query = String(input.query ?? '').trim();
    if (!query) throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'query 不能为空', 400);

    const scope = input.scope ?? 'all';
    const perItem = Math.min(Math.max(Number(input.per_item ?? 3) || 3, 1), 20);
    const limit = Math.min(Math.max(Number(input.limit ?? 50) || 50, 1), 200);
    const wantKind = input.kind ?? null;

    const ws = await this.store.load();
    const titles = new Map<string, string>();
    for (const [key, item] of Object.entries(ws.items)) {
      if (item.title && !item.trashed_at) titles.set(key, item.title);
    }

    const hits: LibrarySearchHit[] = [];

    // 1) 书内正文
    if ((scope === 'all' || scope === 'book') && (!wantKind || wantKind === 'book')) {
      for (const b of await this.rawBooks()) {
        if (hits.length >= limit) break;
        const id = String(b.book_id ?? '');
        if (!id) continue;
        const key = itemKey('book', id);
        const item = ws.items[key];
        if (item?.trashed_at) continue;
        if (item?.archived && input.include_archived !== true) continue;
        if (b.has_textmap === false) continue;
        let result: Record<string, unknown>;
        try {
          result = await this.books.searchText(id, query, { limit: perItem });
        } catch {
          continue; // 单本故障不阻断全局检索
        }
        const rawHits = Array.isArray(result.hits) ? (result.hits as Array<Record<string, unknown>>) : [];
        for (const h of rawHits.slice(0, perItem)) {
          hits.push({
            item_id: key,
            kind: 'book',
            id,
            title: titles.get(key) ?? String(b.title ?? id),
            locator: { page: Number(h.page ?? 0), char_start: Number(h.char_start ?? 0) },
            excerpt: clip(String(h.excerpt ?? '')),
            match_type: (h.match as LibrarySearchHit['match_type']) ?? 'exact',
          });
        }
      }
    }

    // 2) 旁批（note / quote）
    if (scope === 'all' || scope === 'annotation') {
      for (const b of await this.rawBooks()) {
        if (hits.length >= limit) break;
        const id = String(b.book_id ?? '');
        if (!id) continue;
        const key = itemKey('book', id);
        const item = ws.items[key];
        if (item?.trashed_at) continue;
        if (item?.archived && input.include_archived !== true) continue;
        let anns: Annotation[] = [];
        try {
          anns = (await this.annotations.load(id)).annotations;
        } catch {
          continue;
        }
        let matched = 0;
        for (const a of anns) {
          if (matched >= perItem || hits.length >= limit) break;
          const note = String((a as unknown as { note?: string }).note ?? '');
          const quote = String((a as unknown as { quote?: string }).quote ?? '');
          if (!contains(note, query) && !contains(quote, query)) continue;
          matched += 1;
          hits.push({
            item_id: key,
            kind: 'book',
            id,
            title: titles.get(key) ?? String(b.title ?? id),
            locator: { annotation_id: a.id, page: anchorPages(a)[0] ?? null, source: 'annotation' },
            excerpt: clip(note || quote),
            match_type: 'contains',
          });
        }
      }
    }

    // 3) 笔记本块
    if ((scope === 'all' || scope === 'notebook') && (!wantKind || wantKind === 'notebook')) {
      for (const nb of await this.notebookStore.list()) {
        if (hits.length >= limit) break;
        const key = itemKey('notebook', nb.id);
        const item = ws.items[key];
        if (item?.trashed_at) continue;
        if (item?.archived && input.include_archived !== true) continue;
        const full = await this.notebookStore.get(nb.id);
        let matched = 0;
        for (const block of full.blocks) {
          if (matched >= perItem || hits.length >= limit) break;
          const text = nbText(block);
          if (!text || !contains(text, query)) continue;
          matched += 1;
          hits.push({
            item_id: key,
            kind: 'notebook',
            id: nb.id,
            title: titles.get(key) ?? nb.title,
            locator: { block_id: block.id, block_type: block.type },
            excerpt: clip(text),
            match_type: 'contains',
          });
        }
      }
    }

    return {
      query,
      scope,
      total: hits.length,
      truncated: hits.length >= limit,
      by_kind: {
        book: hits.filter((h) => h.kind === 'book').length,
        notebook: hits.filter((h) => h.kind === 'notebook').length,
        annotation: hits.filter((h) => h.locator.source === 'annotation').length,
      },
      hits,
    };
  }

  /* ---------------- 回收站（trash） ---------------- */

  /** 读台账（容忍缺失 / 损坏） */
  async listTrash(): Promise<TrashEntry[]> {
    const file = TRASH_LEDGER();
    if (!(await exists(file))) return [];
    try {
      const data = await readJson<TrashEntry[]>(file);
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  private async writeTrash(entries: TrashEntry[]): Promise<void> {
    await writeJsonAtomic(TRASH_LEDGER(), entries);
  }

  /**
   * 删除（验收项⑥）：默认软删除，整目录搬到 trash/<kind>/<id>-<stamp>/，
   * 台账记录原始位置；purge=true 需 confirm=DELETE，直接物理删除且不可恢复。
   */
  async remove(itemId: string, input: RemoveInput = {}): Promise<Record<string, unknown>> {
    const { kind, id } = await this.requireItem(itemId);
    const sourceDir = kind === 'book' ? `${PATHS.books}/${id}` : `${PATHS.notebooks}/${id}`;
    const stamp = nowIso().replace(/[-:]/g, '').replace(/\..+$/, '');
    const dirName = `${safeDirName(id)}-${stamp}`;
    const trashDir = `${PATHS.trash}/${kind}/${dirName}`;

    if (input.purge === true) {
      if (String(input.confirm ?? '') !== 'DELETE') {
        throw new ApiError(
          ERROR_CODES.VALIDATION_ERROR,
          'purge=true 需同时传 confirm="DELETE"（不可恢复的物理删除）',
          400,
        );
      }
      const { rm } = await import('node:fs/promises');
      await rm(sourceDir, { recursive: true, force: true });
      await this.store.forget(kind, id);
      const rest = (await this.listTrash()).filter((t) => t.item_id !== itemKey(kind, id));
      await this.writeTrash(rest);
      return { item_id: itemKey(kind, id), purged: true, trash_dir: null, restorable: false };
    }

    const { mkdir, rename } = await import('node:fs/promises');
    await mkdir(`${PATHS.trash}/${kind}`, { recursive: true });
    try {
      await rename(sourceDir, trashDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ApiError(ERROR_CODES.LIBRARY_CONFLICT, `搬入回收站失败：${message}`, 409);
    }

    const meta = await this.store.get(kind, id);
    const entry: TrashEntry = {
      item_id: itemKey(kind, id),
      kind,
      id,
      title: meta?.title ?? id,
      deleted_at: nowIso(),
      trash_dir: trashDir,
      original_dir: sourceDir,
      meta: { group: meta?.group ?? null, tags: meta?.tags ?? [], item: meta },
    };
    const ledger = (await this.listTrash()).filter((t) => t.item_id !== entry.item_id);
    ledger.push(entry);
    await this.writeTrash(ledger);
    await this.store.markTrashed(kind, id, entry.deleted_at);

    return {
      item_id: entry.item_id,
      purged: false,
      trash_dir: trashDir,
      deleted_at: entry.deleted_at,
      restorable: true,
    };
  }

  /** 从回收站还原：目录回迁 + 清 trashed_at */
  async restore(itemId: string): Promise<Record<string, unknown>> {
    const ledger = await this.listTrash();
    const entry = ledger.find((t) => t.item_id === itemId);
    if (!entry) {
      throw new ApiError(ERROR_CODES.LIBRARY_NOT_FOUND, `回收站无此条目：${itemId}`, 404);
    }
    const { mkdir, rename } = await import('node:fs/promises');
    if (await exists(entry.original_dir)) {
      throw new ApiError(ERROR_CODES.LIBRARY_CONFLICT, `原位置已有同名条目：${entry.original_dir}`, 409);
    }
    await mkdir(entry.kind === 'book' ? PATHS.books : PATHS.notebooks, { recursive: true });
    try {
      await rename(entry.trash_dir, entry.original_dir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ApiError(ERROR_CODES.LIBRARY_CONFLICT, `还原失败：${message}`, 409);
    }
    await this.store.markRestored(entry.kind, entry.id);
    await this.writeTrash(ledger.filter((t) => t.item_id !== itemId));
    return { item_id: itemId, restored: true, path: entry.original_dir };
  }

  /** 彻底清空某条回收站条目 */
  async purge(itemId: string): Promise<Record<string, unknown>> {
    const ledger = await this.listTrash();
    const entry = ledger.find((t) => t.item_id === itemId);
    if (!entry) {
      throw new ApiError(ERROR_CODES.LIBRARY_NOT_FOUND, `回收站无此条目：${itemId}`, 404);
    }
    const { rm } = await import('node:fs/promises');
    await rm(entry.trash_dir, { recursive: true, force: true });
    // P12：进回收站保留封面（便于还原），彻底删除时才算真正清理
    const coverExt = (await this.coverIndex()).get(`${entry.kind}-${entry.id}`);
    if (coverExt) {
      await unlink(path.join(PATHS.covers, `${entry.kind}-${entry.id}.${coverExt}`)).catch(() => undefined);
    }
    await this.store.forget(entry.kind, entry.id);
    await this.writeTrash(ledger.filter((t) => t.item_id !== itemId));
    return { item_id: itemId, purged: true, cover_removed: Boolean(coverExt) };
  }

  /** 旧书扫描：把磁盘上有、索引里没有的条目补登记（存量数据迁移用） */
  async sync(): Promise<Record<string, unknown>> {
    const before = await this.store.load();
    const books = await this.rawBooks();
    const notebooks = await this.notebookStore.list();
    const entries = [
      ...books.map((b) => ({ kind: 'book' as LibraryKind, id: String(b.book_id ?? ''), title: String(b.title ?? '') })),
      ...notebooks.map((nb) => ({ kind: 'notebook' as LibraryKind, id: nb.id, title: nb.title })),
    ].filter((e) => e.id);
    const ws = await this.store.ensureMany(entries);
    const trashDirs = await listDirs(`${PATHS.trash}/book`).catch(() => [] as string[]);
    const trashNb = await listDirs(`${PATHS.trash}/notebook`).catch(() => [] as string[]);
    return {
      indexed: Object.keys(before.items).length,
      total_sources: entries.length,
      added: Object.keys(ws.items).length - Object.keys(before.items).length,
      trash_physical_dirs: trashDirs.length + trashNb.length,
      workspace_path: PATHS.workspace,
    };
  }
}
