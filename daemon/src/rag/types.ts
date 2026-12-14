/**
 * P5 RAG 域类型：外部资料检索（D5 来源强制 + P5 验收）
 *
 * 设计约束：
 *  - 每条命中必须携带可追溯的 source（标题 + 页码），缺 source 的命中一律丢弃并计入 dropped；
 *  - 命中只提供「素材」，最终 supplement 卡由 Agent 调用 add_annotation（type=supplement）落库，
 *    服务端仍会二次校验 source（annotations.ts），双闸门保证 100% 带来源；
 *  - 提供方（provider）可插拔：shelf = 本机书架跨书 TextMap 检索；http = 外部检索端点。
 */

/**
 * 命中来源提供方
 *  - shelf：本机书架其它书的 TextMap 检索
 *  - http：外部检索端点（SHUGU_RAG_ENDPOINT）
 *  - anchor：本书内锚点检索（只产出 anchors，不产出 hits，用于诊断「为什么没有可引句」）
 */
export type RagProvider = 'shelf' | 'http' | 'anchor';

/** 可追溯的资料出处（title 必填，page 可为空表示整本/无页码资料） */
export interface RagSource {
  title: string;
  page?: number | null;
  /** 外部资料链接（provider=http 时可能有） */
  url?: string | null;
}

/** 一条外部资料命中 */
export interface RagHit {
  source: RagSource;
  excerpt: string;
  /** 0~1 归一化相关度，用于合并排序 */
  score: number;
  provider: RagProvider;
  /** provider=shelf 时给出，便于回到原书精读 */
  book_id?: string;
}

/** 本书内的锚点候选（可直接作 supplement 的 quote） */
export interface RagAnchor {
  page: number;
  quote: string;
  /**
   * 短引文（≤30 字，围绕关键词截取）。
   * supplement 落库有密度门（单页覆盖率 ≤20%），直接用长 excerpt 作 quote 易触发 DENSITY_EXCEEDED，
   * 故额外给出可直接落库的短引文；quote 保留原文上下文供 Agent 判断相关性。
   */
  quote_short: string;
  char_start: number;
  char_end: number;
  score: number;
  match: 'exact' | 'normalized' | 'fuzzy';
}

/** 检索入参 */
export interface RagSearchInput {
  query: string;
  /** 返回条数上限，默认 8、最大 20 */
  top_k?: number;
  /** 是否启用外部 HTTP 提供方（默认启用；未配置端点时自动跳过） */
  include_http?: boolean;
  /** 跨书检索时排除某本书（通常是当前书，避免自引用） */
  exclude_book_id?: string;
}

/** 单个提供方的执行状态，便于 Agent 判断「为什么没结果」 */
export interface RagProviderStatus {
  provider: RagProvider;
  /** ok=有结果 / empty=无结果 / skipped=未启用或未配置 / error=执行失败 */
  status: 'ok' | 'empty' | 'skipped' | 'error';
  hits: number;
  error?: string;
}

export interface RagSearchResult {
  query: string;
  /** 本书锚点候选（page + excerpt），供 supplement 取 quote */
  anchors: RagAnchor[];
  /** 外部资料命中（已按 score 降序、已去重、100% 带 source） */
  hits: RagHit[];
  providers: RagProviderStatus[];
  /** 因缺 source 被丢弃的命中条数 */
  dropped: number;
}
