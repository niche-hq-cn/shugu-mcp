/**
 * P7 书架管理体系（D15）类型定义。
 *
 * 设计要点：
 * - workspace.json 只作**索引**：分组 / 标签 / 置顶 / 排序 / 归档，条目本身永不挪目录；
 * - 索引键 item_id = `${kind}:${id}`，kind ∈ { book, notebook }；
 * - 源数据（books/<id>/meta.json、notebooks/<id>）永远是标题与内容的事实来源，
 *   workspace 里的 title 只是「显示名覆盖」，为空时回落到源标题；
 * - 删除 = 目录移动到 trash/<kind>/<id>-<stamp>/ 并写入 trash 台账，可 restore。
 */

/** 书架条目种类 */
export type LibraryKind = 'book' | 'notebook';

/** 合法 kinds（供路由 / MCP 校验） */
export const LIBRARY_KINDS: LibraryKind[] = ['book', 'notebook'];

/** 分组：id 稳定、name 可改；order 决定书架分组顺序 */
export interface WorkspaceGroup {
  id: string;
  name: string;
  order: number;
}

/** 单条目元数据（索引态，不含内容） */
export interface WorkspaceItem {
  kind: LibraryKind;
  id: string;
  /** 显示名覆盖；null 表示跟随源标题 */
  title: string | null;
  /** 所属分组 id；null = 未分组 */
  group: string | null;
  tags: string[];
  pinned: boolean;
  /** 组内手动排序位（小的在前） */
  order: number;
  archived: boolean;
  /** 非空表示已进回收站（list 默认不返回） */
  trashed_at: string | null;
  /**
   * P12：封面版本戳（如 20261129T201533），null = 无封面。
   * 只存版本戳不存路径：真实文件固定为 covers/<kind>-<id>.<ext>，
   * 前端用 `?v=<cover>` 触发缓存失效，换封面后无需清浏览器缓存即可看到新图。
   */
  cover: string | null;
  updated_at: string;
}

/** workspace.json 完整结构 */
export interface WorkspaceFile {
  version: 1;
  updated_at: string;
  groups: WorkspaceGroup[];
  items: Record<string, WorkspaceItem>;
}

/** 可经 update_item_meta 修改的字段白名单 */
export interface WorkspacePatch {
  title?: string | null;
  group?: string | null;
  tags?: string[];
  pinned?: boolean;
  order?: number;
  archived?: boolean;
  /** P12 内部字段：由封面接口写入版本戳，不接受外部 PATCH 直接改 */
  cover?: string | null;
}

/** 书架卡片（list_library 返回单元） */
export interface LibraryCard {
  item_id: string;
  kind: LibraryKind;
  id: string;
  title: string;
  group: string | null;
  group_name: string | null;
  tags: string[];
  pinned: boolean;
  order: number;
  archived: boolean;
  created_at: string | null;
  updated_at: string;
  /** P12：封面版本戳，null = 无封面（前端按它决定占位块 / 图片） */
  cover: string | null;
  /** P12：封面可直接访问的 URL（带版本戳），null = 无封面 */
  cover_url: string | null;
  /** 轻量统计：书 = 标注数，笔记本 = 块数 */
  badge: Record<string, unknown>;
  /** 预警清单（如笔记本引用失效、书缺 textmap） */
  alerts: string[];
}

/** library_stats 返回 */
export interface LibraryStats {
  scope: 'all' | 'item';
  item_id?: string;
  kind?: LibraryKind;
  counts: Record<string, number>;
  detail: Record<string, unknown>;
}

/** 全局检索命中 */
export interface LibrarySearchHit {
  item_id: string;
  kind: LibraryKind;
  id: string;
  title: string;
  /** 命中位置：page（书内文本）/ block_id（笔记本）/ annotation_id（旁批） */
  locator: Record<string, unknown>;
  excerpt: string;
  match_type: 'exact' | 'normalized' | 'contains';
}

/** 回收站台账条目 */
export interface TrashEntry {
  item_id: string;
  kind: LibraryKind;
  id: string;
  title: string;
  deleted_at: string;
  trash_dir: string;
  /** 原始绝对路径，restore 时回迁 */
  original_dir: string;
  meta: Record<string, unknown>;
}

/** item_id 构造 */
export function itemKey(kind: LibraryKind, id: string): string {
  return `${kind}:${id}`;
}

/** item_id 解析（非法返回 null） */
export function parseItemKey(key: string): { kind: LibraryKind; id: string } | null {
  const raw = String(key ?? '').trim();
  const idx = raw.indexOf(':');
  if (idx <= 0) return null;
  const kind = raw.slice(0, idx) as LibraryKind;
  const id = raw.slice(idx + 1);
  if (!LIBRARY_KINDS.includes(kind) || !id) return null;
  return { kind, id };
}
