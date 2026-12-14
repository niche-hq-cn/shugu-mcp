/**
 * P7 书架索引存储（D15）：workspace.json 的读写者。
 *
 * 与 store.ts 的分工：
 * - store.ts 负责路径与原子写基础能力（readJson / writeJsonAtomic / Mutex）；
 * - 本文件只负责 workspace.json 的**结构校验 + 增量改写**，绝不触碰 books/ 与 notebooks/ 目录内容。
 *
 * 兼容性：早期 ensureWorkspace() 写入的默认结构为 { version, groups, items }，
 * 其中 items 可能是空数组或对象；load() 统一规范化为对象字典，避免历史数据抛错。
 */
import { exists, Mutex, PATHS, readJson, writeJsonAtomic } from '../store.js';
import { ApiError, ERROR_CODES } from '../types.js';
import {
  itemKey,
  type LibraryKind,
  type WorkspaceFile,
  type WorkspaceGroup,
  type WorkspaceItem,
  type WorkspacePatch,
} from './types.js';

/** 本地时间戳（ISO，毫秒精度足够排序） */
function nowIso(): string {
  return new Date().toISOString();
}

/** 默认空索引 */
export function defaultWorkspace(): WorkspaceFile {
  return { version: 1, updated_at: nowIso(), groups: [], items: {} };
}

/** 生成稳定 id（分组等） */
function randId(prefix: string): string {
  const rnd = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${rnd}`;
}

/** 分组名长度上限（与条目显示名 120 区分开：组名是侧栏标签，过长会挤爆 UI） */
export const GROUP_NAME_MAX = 40;

/** 分组名归一化：去空白 + 长度上限，空名直接拒绝 */
function normalizeGroupName(raw: unknown): string {
  const name = String(raw ?? '').trim();
  if (!name) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, '分组名不能为空', 400);
  }
  if (name.length > GROUP_NAME_MAX) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `分组名最长 ${GROUP_NAME_MAX} 字（当前 ${name.length}）`, 400, {
      name,
    });
  }
  return name;
}

/**
 * 按 id 或名称定位分组（先 id 精确、再名称精确）。
 * 孤组兜底：条目里引用了未登记的 group id（历史脏数据）时，就地登记进 groups 再返回，
 * 保证「看得到的组就能改名/删掉」，不留下无法清理的幽灵分组。
 */
function adoptGroup(data: WorkspaceFile, ref: unknown): WorkspaceGroup {
  const key = String(ref ?? '').trim();
  if (!key) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'group_ref 不能为空（传分组 id 或分组名）', 400);
  }
  const known = data.groups.find((g) => g.id === key) ?? data.groups.find((g) => g.name === key);
  if (known) return known;
  const orphan = Object.values(data.items).find((it) => it.group === key);
  if (!orphan) {
    throw new ApiError(ERROR_CODES.LIBRARY_NOT_FOUND, `分组不存在：${key}（先 list_library 取分组 id 或名称）`, 404, {
      group_ref: key,
    });
  }
  const adopted: WorkspaceGroup = { id: key, name: key, order: data.groups.length };
  data.groups.push(adopted);
  return adopted;
}

/** 归一化：容忍缺字段 / 老结构（数组型 items） */
function normalize(raw: unknown): WorkspaceFile {
  const base = defaultWorkspace();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;

  const groups: WorkspaceGroup[] = Array.isArray(obj.groups)
    ? (obj.groups as unknown[])
        .filter((g): g is Record<string, unknown> => !!g && typeof g === 'object')
        .map((g, i) => ({
          id: String(g.id ?? randId('grp')),
          name: String(g.name ?? '未命名分组'),
          order: Number.isFinite(Number(g.order)) ? Number(g.order) : i,
        }))
    : [];

  const items: Record<string, WorkspaceItem> = {};
  const rawItems = obj.items;
  const list: unknown[] = Array.isArray(rawItems)
    ? rawItems
    : rawItems && typeof rawItems === 'object'
      ? Object.values(rawItems as Record<string, unknown>)
      : [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const it = entry as Record<string, unknown>;
    const kind = String(it.kind ?? '') as LibraryKind;
    const id = String(it.id ?? '');
    if ((kind !== 'book' && kind !== 'notebook') || !id) continue;
    const key = itemKey(kind, id);
    items[key] = {
      kind,
      id,
      title: it.title === null || it.title === undefined ? null : String(it.title),
      group: it.group === null || it.group === undefined ? null : String(it.group),
      tags: Array.isArray(it.tags) ? (it.tags as unknown[]).map((t) => String(t)).filter(Boolean) : [],
      pinned: it.pinned === true,
      order: Number.isFinite(Number(it.order)) ? Number(it.order) : 0,
      archived: it.archived === true,
      trashed_at: it.trashed_at === null || it.trashed_at === undefined ? null : String(it.trashed_at),
      // P12：老索引没有 cover 字段，统一补 null，避免前端出现 undefined 分支
      cover: it.cover === null || it.cover === undefined || it.cover === '' ? null : String(it.cover),
      updated_at: String(it.updated_at ?? nowIso()),
    };
  }

  return {
    version: 1,
    updated_at: String(obj.updated_at ?? nowIso()),
    groups,
    items,
  };
}

export class LibraryStore {
  private mutex = new Mutex();
  private cache: WorkspaceFile | null = null;

  /** 读索引（带进程内缓存；文件不存在时返回默认结构，不落盘） */
  async load(): Promise<WorkspaceFile> {
    if (this.cache) return this.cache;
    let data: WorkspaceFile;
    try {
      data = (await exists(PATHS.workspace)) ? normalize(await readJson<unknown>(PATHS.workspace)) : defaultWorkspace();
    } catch {
      // 索引损坏不应阻断书架：退化为默认结构，由下一次写操作修正
      data = defaultWorkspace();
    }
    this.cache = data;
    return data;
  }

  /** 落盘：串行化 + 原子写 + 更新缓存 */
  private async flush(data: WorkspaceFile): Promise<void> {
    data.updated_at = nowIso();
    await writeJsonAtomic(PATHS.workspace, data);
    this.cache = data;
  }

  /** 读单条目（不存在返回 null） */
  async get(kind: LibraryKind, id: string): Promise<WorkspaceItem | null> {
    const data = await this.load();
    return data.items[itemKey(kind, id)] ?? null;
  }

  /**
   * 确保条目已登记（幂等）。
   * titleHint 仅作为「首次登记」的显示名；之后不会覆盖用户改过的名字。
   */
  async ensure(kind: LibraryKind, id: string, titleHint?: string): Promise<WorkspaceItem> {
    return this.mutex.run(async () => {
      const data = await this.load();
      const key = itemKey(kind, id);
      const existing = data.items[key];
      if (existing) return existing;
      const item: WorkspaceItem = {
        kind,
        id,
        title: titleHint ?? null,
        group: null,
        tags: [],
        pinned: false,
        order: 0,
        archived: false,
        trashed_at: null,
        cover: null,
        updated_at: nowIso(),
      };
      data.items[key] = item;
      await this.flush(data);
      return item;
    });
  }

  /**
   * 批量登记（书架首屏用：把磁盘上存在但索引里没有的条目补进来）。
   * 只补缺失项，已有项原样保留；一次写盘，避免逐条 flush。
   */
  async ensureMany(entries: Array<{ kind: LibraryKind; id: string; title?: string }>): Promise<WorkspaceFile> {
    return this.mutex.run(async () => {
      const data = await this.load();
      let dirty = false;
      for (const e of entries) {
        const key = itemKey(e.kind, e.id);
        if (data.items[key]) continue;
        data.items[key] = {
          kind: e.kind,
          id: e.id,
          title: e.title ?? null,
          group: null,
          tags: [],
          pinned: false,
          order: 0,
          archived: false,
          trashed_at: null,
          cover: null,
          updated_at: nowIso(),
        };
        dirty = true;
      }
      if (dirty) await this.flush(data);
      return data;
    });
  }

  /** 改元数据（白名单字段 + 入参校验） */
  async patch(kind: LibraryKind, id: string, patch: WorkspacePatch): Promise<WorkspaceItem> {
    return this.mutex.run(async () => {
      const data = await this.load();
      const key = itemKey(kind, id);
      const item = data.items[key];
      if (!item) {
        throw new ApiError(ERROR_CODES.LIBRARY_NOT_FOUND, `书架条目不存在：${key}（先 list_library 取 item_id）`, 404);
      }

      if (patch.title !== undefined) {
        if (patch.title === null) {
          item.title = null;
        } else {
          const t = String(patch.title).trim();
          if (!t) throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'title 不能为空字符串（要恢复源标题请传 null）', 400);
          item.title = t.slice(0, 120);
        }
      }
      if (patch.group !== undefined) {
        if (patch.group === null || String(patch.group).trim() === '') {
          item.group = null;
        } else {
          const gid = String(patch.group).trim();
          // 分组不存在则按名称自动建：Agent 只需传名字即可，降低两步走成本
          let found = data.groups.find((g) => g.id === gid);
          if (!found) found = data.groups.find((g) => g.name === gid);
          if (!found) {
            found = { id: randId('grp'), name: gid, order: data.groups.length };
            data.groups.push(found);
          }
          item.group = found.id;
        }
      }
      if (patch.tags !== undefined) {
        if (!Array.isArray(patch.tags)) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'tags 必须是字符串数组', 400);
        }
        item.tags = Array.from(new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))).slice(0, 20);
      }
      if (patch.pinned !== undefined) item.pinned = patch.pinned === true;
      if (patch.order !== undefined) {
        const n = Number(patch.order);
        if (!Number.isFinite(n)) throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'order 必须是数字', 400);
        item.order = n;
      }
      if (patch.archived !== undefined) item.archived = patch.archived === true;
      // P12：封面版本戳只由封面接口写入（内部调用），外部 PATCH 不开放该字段
      if (patch.cover !== undefined) {
        item.cover = patch.cover === null || String(patch.cover).trim() === '' ? null : String(patch.cover).trim();
      }

      item.updated_at = nowIso();
      await this.flush(data);
      return item;
    });
  }

  /**
   * P12：批量排序（同层重排，拖拽落点后调用）。
   * 语义是「整段重排」：item_ids 的顺序即新顺序，逐个写入 order=index，
   * parent 为 null 表示根层（未分组），否则为该分组 id / 组名。
   *
   * P12.2 修复两点：
   * 1) parent 非法此前抛 404（分组不存在），语义上属于入参错误，改为 400；
   * 2) 补齐「条目原本归属校验」——reorder 只负责同层排序，条目当前 group 必须
   *    等于目标 parent，跨层移动请走 move / update_item_meta，避免一次误传 parent
   *    就把整批条目静默搬走。
   * 校验全部通过后再写盘，杜绝「先改了一半再抛错」的中间态。
   * 单次 flush：拖 20 张卡片只写一次盘，避免 N 次原子写。
   */
  async reorder(itemIds: string[], parent: string | null): Promise<WorkspaceItem[]> {
    return this.mutex.run(async () => {
      const data = await this.load();
      const rawParent = parent === null || parent === undefined ? '' : String(parent).trim();
      let groupId: string | null = rawParent === '' ? null : rawParent;
      if (groupId) {
        const found = data.groups.find((g) => g.id === groupId) ?? data.groups.find((g) => g.name === groupId);
        if (!found) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `分组不存在：${groupId}（先取 groups 里的 id）`, 400, {
            group_ref: groupId,
          });
        }
        // 允许前端传组名，内部统一落 id
        groupId = found.id;
      }

      // ---- 第一轮：只校验，不改数据 ----
      const targets: WorkspaceItem[] = [];
      itemIds.forEach((key) => {
        const item = data.items[key];
        if (!item) {
          throw new ApiError(ERROR_CODES.LIBRARY_NOT_FOUND, `书架条目不存在：${key}`, 404, { item_id: key });
        }
        const currentGroup = item.group ?? null;
        if (currentGroup !== groupId) {
          throw new ApiError(
            ERROR_CODES.VALIDATION_ERROR,
            `条目 ${key} 不属于该层级（当前归属：${currentGroup ?? '根层'}），跨层级移动请用 move 接口`,
            400,
            { item_id: key, current_group: currentGroup, parent: groupId },
          );
        }
        targets.push(item);
      });

      // ---- 第二轮：写顺序 ----
      const stamp = nowIso();
      targets.forEach((item, index) => {
        item.order = index;
        item.updated_at = stamp;
      });
      await this.flush(data);
      return targets;
    });
  }

  /**
   * P12.2：文件夹（分组）顺序重排——根层文件夹卡片拖拽排序入口。
   * group_ids 的顺序即新顺序，逐个写入 order=index；
   * 未出现在列表中的分组保持原有相对顺序、统一排到末尾，
   * 避免前端漏传某个分组就把它挤到最前面。
   */
  async reorderGroups(groupIds: string[]): Promise<WorkspaceGroup[]> {
    return this.mutex.run(async () => {
      const data = await this.load();
      const ids = (Array.isArray(groupIds) ? groupIds : [])
        .map((x) => String(x ?? '').trim())
        .filter(Boolean);
      if (!ids.length) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'group_ids 不能为空', 400);
      }
      if (ids.length !== new Set(ids).size) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'group_ids 存在重复项', 400);
      }
      const known = new Set(data.groups.map((g) => g.id));
      const unknown = ids.filter((id) => !known.has(id));
      if (unknown.length) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `文件夹不存在：${unknown.join(', ')}`, 400, {
          group_ids: unknown,
        });
      }
      const rest = data.groups
        .map((g) => g.id)
        .filter((id) => !ids.includes(id))
        .sort(
          (a, b) =>
            (data.groups.find((g) => g.id === a)?.order ?? 0) - (data.groups.find((g) => g.id === b)?.order ?? 0),
        );
      const ordered = [...ids, ...rest];
      const byId = new Map(data.groups.map((g) => [g.id, g]));
      data.groups = ordered.map((id, index) => ({ ...(byId.get(id) as WorkspaceGroup), order: index }));
      await this.flush(data);
      return data.groups;
    });
  }

  /** 归档 / 取消归档（archive_item 工具入口） */
  async setArchived(kind: LibraryKind, id: string, archived: boolean): Promise<WorkspaceItem> {
    return this.patch(kind, id, { archived });
  }

  /** 标记进回收站（软删除第一步，目录搬迁由 service 负责） */
  async markTrashed(kind: LibraryKind, id: string, at: string): Promise<WorkspaceItem> {
    return this.mutex.run(async () => {
      const data = await this.load();
      const key = itemKey(kind, id);
      const item = data.items[key] ?? {
        kind,
        id,
        title: null,
        group: null,
        tags: [],
        pinned: false,
        order: 0,
        archived: false,
        trashed_at: null,
        cover: null,
        updated_at: nowIso(),
      };
      item.trashed_at = at;
      item.updated_at = at;
      data.items[key] = item;
      await this.flush(data);
      return item;
    });
  }

  /** 从回收站还原：清除 trashed_at 标记 */
  async markRestored(kind: LibraryKind, id: string): Promise<WorkspaceItem> {
    return this.mutex.run(async () => {
      const data = await this.load();
      const key = itemKey(kind, id);
      const item = data.items[key];
      if (!item) {
        throw new ApiError(ERROR_CODES.LIBRARY_NOT_FOUND, `书架条目不存在：${key}`, 404);
      }
      item.trashed_at = null;
      item.updated_at = nowIso();
      await this.flush(data);
      return item;
    });
  }

  /** 彻底移除索引项（purge / restore 前清理） */
  async forget(kind: LibraryKind, id: string): Promise<void> {
    await this.mutex.run(async () => {
      const data = await this.load();
      delete data.items[itemKey(kind, id)];
      await this.flush(data);
    });
  }

  /** 分组清单（显式 groups + 条目中出现的孤立 group id 兜底） */
  async listGroups(): Promise<WorkspaceGroup[]> {
    const data = await this.load();
    const known = new Set(data.groups.map((g) => g.id));
    const orphan: WorkspaceGroup[] = [];
    for (const item of Object.values(data.items)) {
      if (item.group && !known.has(item.group)) {
        known.add(item.group);
        orphan.push({ id: item.group, name: item.group, order: data.groups.length + orphan.length });
      }
    }
    return [...data.groups, ...orphan].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  }

  /* ---------------- 分组增删改（D15 补齐：group_* 三件套） ---------------- */

  /**
   * 新建分组。
   * 同名（trim 后完全一致）视为幂等：返回既有组 + existed=true，不报错也不重复建，
   * 避免 Agent 反复 create 出「生理学 ×3」这种脏数据。
   */
  async createGroup(rawName: unknown): Promise<{ group: WorkspaceGroup; existed: boolean }> {
    const name = normalizeGroupName(rawName);
    return this.mutex.run(async () => {
      const data = await this.load();
      const found = data.groups.find((g) => g.name === name);
      if (found) return { group: { ...found }, existed: true };
      const group: WorkspaceGroup = { id: randId('grp'), name, order: data.groups.length };
      data.groups.push(group);
      await this.flush(data);
      return { group: { ...group }, existed: false };
    });
  }

  /**
   * 重命名分组（groupRef 可传组 id 或当前组名，组 id 不变 → 条目归属不受影响）。
   * 与 createGroup 的幂等语义刻意不同：改名撞到其它组同名直接 409，
   * 因为「合并两个组」是不可逆动作，不能靠改名静默完成。
   */
  async renameGroup(ref: unknown, rawName: unknown): Promise<{ group: WorkspaceGroup; previous_name: string }> {
    const name = normalizeGroupName(rawName);
    return this.mutex.run(async () => {
      const data = await this.load();
      const group = adoptGroup(data, ref);
      if (data.groups.some((g) => g.id !== group.id && g.name === name)) {
        throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `分组名已被占用：${name}`, 409, { name });
      }
      const previous = group.name;
      group.name = name;
      await this.flush(data);
      return { group: { ...group }, previous_name: previous };
    });
  }

  /**
   * 删除分组（条目本体永不删除，只调整索引归属）。
   * - mode='unassign'（默认）：组内条目 group 置 null，回到未分组；
   * - mode='move'：组内条目整批迁到 target 组，target 必须已存在 —— 不允许隐式新建，
   *   否则组名拼错会凭空多出一个空组、原条目也追溯不到。
   * 删除后对剩余组重排 order，避免长期增删后 order 出现大空洞。
   */
  async deleteGroup(
    ref: unknown,
    opts: { mode?: 'unassign' | 'move'; target?: unknown } = {},
  ): Promise<{
    group: WorkspaceGroup;
    mode: 'unassign' | 'move';
    target: WorkspaceGroup | null;
    moved: number;
  }> {
    const mode: 'unassign' | 'move' = opts.mode === 'move' ? 'move' : 'unassign';
    return this.mutex.run(async () => {
      const data = await this.load();
      const group = adoptGroup(data, ref);

      let target: WorkspaceGroup | null = null;
      if (mode === 'move') {
        const key = String(opts.target ?? '').trim();
        if (!key) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'mode=move 时必须提供 target（目标分组 id 或名称）', 400);
        }
        target = data.groups.find((g) => g.id === key) ?? data.groups.find((g) => g.name === key) ?? null;
        if (!target) {
          throw new ApiError(ERROR_CODES.LIBRARY_NOT_FOUND, `目标分组不存在：${key}（先 create_group）`, 404, {
            target: key,
          });
        }
        if (target.id === group.id) {
          throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'target 不能与待删除分组相同', 400);
        }
      }

      const at = nowIso();
      let moved = 0;
      for (const item of Object.values(data.items)) {
        if (item.group !== group.id) continue;
        item.group = target ? target.id : null;
        item.updated_at = at;
        moved += 1;
      }

      data.groups = data.groups
        .filter((g) => g.id !== group.id)
        .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
        .map((g, index) => ({ ...g, order: index }));

      await this.flush(data);
      return { group: { ...group }, mode, target: target ? { ...target } : null, moved };
    });
  }

  /** 强制重读（测试 / 外部改动后刷新） */
  invalidate(): void {
    this.cache = null;
  }
}
