/** 书蛊 MCP —— 共享类型定义（对齐 DESIGN.md §4 / §7） */

export type BBox = [number, number, number, number];

export interface CharBox {
  /** 单个字符 */
  c: string;
  /** [x0, y0, x1, y1]，PDF point，原点左上 */
  bbox: BBox;
}

export interface TextLine {
  text: string;
  bbox: BBox;
  chars: CharBox[];
  /** 该行在 canonical text 中的起始偏移（含换行符的全局偏移） */
  char_start?: number;
  char_end?: number;
}

export interface TextPage {
  page: number;
  width: number;
  height: number;
  lines: TextLine[];
}

export interface TextMap {
  book_id: string;
  source: 'native' | 'ocr';
  ocr_engine: string | null;
  unit: 'pt';
  generated_at: string;
  generator: string;
  pages: TextPage[];
  stats?: {
    page_count: number;
    line_count: number;
    char_count: number;
    raw_char_count: number;
    canonical_length: number;
  };
}

export interface TocNode {
  title: string;
  page: number | null;
  level: number;
  children?: TocNode[];
}

export interface BookMeta {
  book_id: string;
  title: string;
  pages: number;
  has_textmap: boolean;
  ocr: boolean;
  ocr_engine?: string | null;
  source_pdf: string;
  imported_at: string;
  toc: TocNode[];
  stats?: {
    page_count: number;
    char_count: number;
    line_count: number;
    textmap_generated_at: string;
  };
  /**
   * P15：导入时文字层探测结论（仅 native 通道记录，OCR 通道无需探测）。
   * 结构内联而非引用 textlayer-probe，避免 types.ts 反向依赖 pdfjs。
   */
  text_layer?: {
    verdict: 'native' | 'sparse' | 'empty';
    pages: number;
    sampled_pages: number;
    pages_with_text: number;
    chars_per_page: number;
    max_chars_per_page: number;
    checked_at: string;
    /** 人工确认「明知稀疏仍用文字层」时为 true，便于事后追溯 */
    accepted_sparse?: boolean;
  } | null;
}

export type AnnotationType =
  | 'dot'
  | 'highlight'
  | 'underline'
  | 'wavy'
  | 'strike'
  | 'margin-note'
  | 'symbol'
  | 'bracket'
  | 'supplement'
  /** 框：默认字符锚定 + 外扩边距；自由矩形需 loose=true 且带 rect（spec-teaching-level-mark §2 D1） */
  | 'box';

export type AnnotationMode = 'self-study' | 'lecture' | 'exam' | 'supplement';
export type AnnotationStatus = 'pending' | 'accepted' | 'rejected';

/* ---------------- P4：打点视觉语法（DESIGN §9.5 / spec-dot-style） ---------------- */

/** 打点内置色板（四主色 + 两个兼容旧 level 的色） */
export type DotColorName = 'deepblue' | 'red' | 'green' | 'purple' | 'amber' | 'gray';

/** 打点形状：默认圆，三角/五角星用于区分异类或强调 */
export type DotShape = 'circle' | 'triangle' | 'star';

/** 基础大小档：1..5，3 为默认（直径≈6pt） */
export type DotSizeLevel = 1 | 2 | 3 | 4 | 5;

export interface DotStyle {
  /** 颜色：内置色名（deepblue/red/green/purple/amber/gray）或 #RRGGBB */
  color?: string;
  /** 形状，缺省 circle */
  shape?: DotShape;
  /** 基础大小档 1..5，缺省 3 */
  size?: DotSizeLevel;
  /** 是否按字符重要性渐变（虚词小、实词大、平滑过渡），缺省 true */
  graded?: boolean;
  /** 服务端派生的逐字符尺寸（px），只读，不落盘 */
  charSizes?: number[];
  /** 服务端派生的逐字符颜色，只读，不落盘 */
  charColors?: string[];
}

/**
 * 教学程度四态（spec-teaching-level-mark D2）。
 * 与文字重要度 `level`（1..3，仅 dot）完全独立：level 描述「这段文字多重要」，
 * teaching 描述「课堂对这段的要求」，二者可同时存在、互不推导。
 * unmentioned 的语义是「材料中未涉及，未获课堂说明，需自行判断」，
 * 禁止表述为「不用/不考/跳过/忽略」（由 teaching.ts 的文案模板与校验保证）。
 */
export type TeachingLevel = 'core' | 'familiar' | 'skip' | 'unmentioned';

/** 框线线型：与 Canvas setLineDash 语义一致，dash 为 PDF point 数组 */
export type BoxDash = 'solid' | 'dashed' | 'dotted';

/** 框的视觉样式（缺省由 teaching 派生，见 teaching.ts deriveTeachingVisual） */
export interface BoxStyle {
  /** 内置色名或 #RRGGBB */
  stroke_color?: string;
  /** 线宽，PDF point */
  stroke_width?: number;
  /** 线型，缺省 solid */
  dash?: BoxDash;
  /** 填充色（#RRGGBB 或 rgba 串），缺省不填充 */
  fill?: string;
  /** 框相对锚定字符盒的外扩边距（PDF point），缺省 3 */
  pad?: number;
  /** 圆角半径（PDF point），缺省 2；0 表示直角 */
  radius?: number;
}

/** 贴纸语气：决定贴纸底/边配色，缺省由宿主标注的 teaching 派生 */
export type StickerTone = 'core' | 'familiar' | 'skip' | 'unmentioned' | 'plain';

/** 贴纸布局：auto 由自动布局算法放置，pinned 为用户拖动后固定 */
export type StickerLayout = 'auto' | 'pinned';

/** 贴纸来源：agent 生成 / human 手写 */
export type StickerSource = 'agent' | 'human';

/**
 * 贴纸：教学要求的载体，挂在标注上（1:N，0~8 张），不是标注字符串的属性
 * （spec-teaching-level-mark D4）。删除标注级联删除其贴纸；贴纸可单独删除而保留宿主。
 */
export interface AnnotationSticker {
  id: string;
  /** 宿主标注 id */
  annotation_id: string;
  /** 正文，硬上限 200 字；超限由服务端截断并置 truncated */
  text: string;
  tone?: StickerTone;
  /** 缺省 auto */
  layout?: StickerLayout;
  /** 左上角坐标（PDF point），pinned 时为用户拖动后的落点，auto 时为布局算出值 */
  pos?: { x: number; y: number };
  /** 实际矩形（PDF point），渲染后按实测回填，非必要不落盘 */
  box?: { x: number; y: number; w: number; h: number };
  /** 折叠态标记，缺省 true（2 行 ≈ 28 字） */
  collapsed?: boolean;
  /** 文本被截断标记，只读 */
  truncated?: boolean;
  source?: StickerSource;
  created_at: string;
  updated_at: string;
}

/**
 * 每页坐标系相互独立（PDF point，原点各自左上），因此跨页引文必须按页切段，
 * 渲染/导出时逐段换算，禁止把不同页的盒混进同一坐标系绘制。
 */
export interface AnchorSegment {
  /** 页码（1-based） */
  page: number;
  /** 该段在 canonical text 中的起止偏移（全书口径，含换行符） */
  char_start: number;
  char_end: number;
  /** 该段对应的原文（可能含行内换行，不含页外字符） */
  quote: string;
  /** 与段内实体字符一一对应的字符盒 */
  bboxes: BBox[];
  /** 段内按行聚合的盒 */
  line_bboxes: BBox[];
}

export interface ResolvedAnchor {
  /** 起始页：跨页时为第一段所在页，单页时即唯一页 */
  page: number;
  quote: string;
  char_start: number;
  char_end: number;
  /** 全引文字符盒（跨页时为各段拼接，绘制请优先用 spans 分段） */
  bboxes: BBox[];
  /** 全引文行盒（跨页时同上） */
  line_bboxes: BBox[];
  /** 分页片段：单页引文长度 1，跨页引文按页升序切分 */
  spans: AnchorSegment[];
  /** 引文涉及的页码（升序去重） */
  pages: number[];
  /** 是否跨页（等价于 spans.length > 1） */
  spans_pages: boolean;
  /**
   * 自由矩形锚（spec-teaching-level-mark D1）：为 true 时坐标系完全由 rect 决定，
   * 不查 textmap，quote、char_start/char_end、spans 均为占位值。读取方必须先判 loose 再走字符路径，
   * 分支已统一收口在 anchorPages() / anchorBoxesOnPage()。
   */
  loose?: boolean;
  /** 自由矩形（PDF point，[x0,y0,x1,y1]，宿主页坐标系）；仅 loose=true 时有效 */
  rect?: BBox;
  match: 'exact' | 'normalized' | 'fuzzy';
  score: number;
}

export interface AnnotationInput {
  book_id: string;
  quote: string;
  page?: number;
  occurrence?: number;
  /**
   * 人类选区直接给出的字符区间（canonical 口径，0-based，含换行）。
   * P1：前端文本层已持有精确偏移，优先按偏移锚定，必须与 page 同时传；
   * 偏移非法或与 quote 不一致时回退到 quote 四级匹配。
   */
  char_start?: number;
  char_end?: number;
  type: AnnotationType;
  level?: 1 | 2 | 3;
  /** type=dot 的视觉语法（颜色/形状/大小），缺省按 level 回退 */
  style?: DotStyle;
  symbol?: '?' | '!' | '△' | '★';
  note?: string;
  mode?: AnnotationMode;
  source?: { title: string; page?: number | string } | null;
  status?: AnnotationStatus;
  author?: { kind: 'agent' | 'human'; name?: string };
  /** 教学程度四态；缺省表示未标注程度（与 level 相互独立） */
  teaching?: TeachingLevel;
  /** 框视觉样式，缺省由 teaching 派生；仅 type=box 有效 */
  box_style?: BoxStyle;
  /** 自由矩形锚；true 时 rect 必填，quote 可为空（须 trim 后为 ''） */
  loose?: boolean;
  /** 自由矩形（PDF point）；loose=true 时必填，越界报 INVALID_RECT */
  rect?: BBox;
  /** 随标注一并写入的贴纸，0~8 张；超 8 张报 STICKER_TOO_MANY */
  stickers?: AnnotationSticker[];
  /**
   * 乐观并发前置条件（spec §16.3）：请求方带上自己读到的 rev，
   * 与库中不一致即 409 STALE_WRITE，避免覆盖他人并发修改。
   */
  if_rev?: number;
}

export interface Annotation {
  id: string;
  book_id: string;
  status: AnnotationStatus;
  type: AnnotationType;
  level?: 1 | 2 | 3;
  /** 打点视觉语法；旧数据无此字段时按 level 回退（见 dotstyle.ts） */
  style?: DotStyle;
  /** 服务端派生：逐字符尺寸与颜色对不上时的退化提示，只读不落盘 */
  style_warning?: string;
  symbol?: string;
  anchor: ResolvedAnchor;
  note: string | null;
  mode: AnnotationMode;
  author: { kind: 'agent' | 'human'; name?: string };
  source: { title: string; page?: number | string | null } | null;
  created_at: string;
  updated_at: string;
  /**
   * 乐观并发版本号（spec §16.3）。新建为 1，每次成功写入 +1；
   * 旧数据无此字段，读取期迁移补 0（表示「从未经本版本写入」）。
   */
  rev: number;
  /** 教学程度四态；旧数据无此字段表示「未标注程度」，不虚构默认值 */
  teaching?: TeachingLevel;
  /** 框视觉样式；仅 type=box 有效，读取时按 teaching 派生补全 */
  box_style?: BoxStyle;
  /**
   * 运行时视图字段（不落盘）：本次 box_style 是否完全由 teaching 派生。
   * true = 用户/Agent 未显式给样式，读到的描边是默认视觉；false = 至少有显式覆盖。
   */
  box_style_derived?: boolean;
  /** 自由矩形锚标记，等价于 anchor.loose；落库冗余一份便于 filter 与导出 */
  loose?: boolean;
  /** 自由矩形（PDF point），loose=true 时与 anchor.rect 一致 */
  rect?: BBox;
  /**
   * 贴纸列表（1:N）。读取时缺省归一化为 []，写入仅在非空时落盘，
   * 避免给全部旧标注凭空增加字段。
   */
  stickers?: AnnotationSticker[];
}

export interface AnnotationsFile {
  /**
   * 数据版本：1 = 教学程度标注前；2 = 引入 box/teaching/stickers/loose-rect。
   * 迁移只补字段不删字段，未知字段原样保留（forward-compatible）。
   */
  version: 1 | 2;
  book_id: string;
  updated_at: string;
  annotations: Annotation[];
}

export interface AnnotationFilter {
  status?: AnnotationStatus;
  mode?: AnnotationMode;
  page?: number;
  type?: AnnotationType;
  /** 教学程度筛选；'unlabeled' 表示 teaching 缺省（未标）的标注 */
  teaching?: TeachingLevel | 'unlabeled';
}

/* ---------------- P3：密度闸门（DESIGN §10.4） ---------------- */

/** 单页密度量：覆盖率 = 本页标注覆盖字符并集 / 本页字符数 */
export interface PageDensity {
  page: number;
  char_count: number;
  covered_chars: number;
  /** 覆盖率 0~1，保留 4 位 */
  ratio: number;
  /** 本页标注条数（跨页标注在每页各计一次） */
  marks: number;
  /** 本页 L3 打点数（≤3） */
  l3: number;
  /** 本页命中的违规项，如 ['ratio=0.31>0.20', 'marks=12>10'] */
  violations: string[];
}

/**
 * 密度闸门模式（spec-teaching-level-mark D3 / §7.2）：
 *  - off           默认：一律不拦截（教学程度标注放开后，密度不再作为落库闸门）
 *  - teaching-only 仅含教学程度标注的条目豁免，其余照旧拦截
 *  - all           全部拦截（旧行为，用户可手动恢复严格）
 * 取值优先级：环境变量 SHUGU_DENSITY_GATE > workspace.json settings.density_gate > 代码默认 off。
 */
export type DensityGateMode = 'off' | 'teaching-only' | 'all';

/** 闸门配置的生效来源，便于 Agent / 前端解释「为什么现在是豁免态」 */
export type DensityGateSource = 'env' | 'workspace' | 'default';

export interface DensityGateState {
  mode: DensityGateMode;
  source: DensityGateSource;
}

export interface DensityReport {
  book_id: string;
  /** 覆盖率上限（默认 0.2，可用 SHUGU_DENSITY_MAX_RATIO 覆盖） */
  max_ratio: number;
  page_max_marks: number;
  page_max_l3: number;
  /** 有标注的页 */
  pages: PageDensity[];
  max_ratio_actual: number;
  violation_count: number;
  /** 整本是否通过闸门 */
  ok: boolean;
  /** 当前生效的闸门模式：off 时 violations 仅供参考，不构成拦截 */
  gate_mode: DensityGateMode;
  gate_source: DensityGateSource;
}

/** 全局设置（workspace.json 的 settings 段，spec §7.2 / §9 GET|PUT /settings） */
export interface WorkspaceSettings {
  density_gate: DensityGateMode;
}

/** 一键改色（仅 Agent 接口）：筛选条件，全部为可选，命中取交集 */
export interface RestyleFilter {
  ids?: string[];
  pages?: number[];
  types?: AnnotationType[];
  levels?: number[];
  modes?: AnnotationMode[];
  status?: AnnotationStatus[];
  from_color?: string;
  from_shape?: DotShape;
}

/** 一键改色入参：显式 book_id 或 filter 至少要给一个，防止误伤全库 */
export interface RestyleInput {
  book_id?: string;
  filter?: RestyleFilter;
  set?: DotStyle;
  dry_run?: boolean;
}

export interface RestyleResult {
  book_id: string;
  matched: number;
  changed: number;
  by_page: { page: number; n: number }[];
  sample: string[];
  dry_run: boolean;
}

/** 批量审阅：把一批标注改为 accepted / rejected（D9） */
export interface ReviewInput {
  /** 显式 id 列表；与 filter 二选一，都不传则按 status 过滤全量 */
  ids?: string[];
  /** 目标状态，仅允许 accepted | rejected | pending */
  status: AnnotationStatus;
  /** 按条件审阅，如 { status: 'pending', page: 3 } */
  filter?: AnnotationFilter;
  /** 只统计将被影响的条数，不改状态 */
  dry_run?: boolean;
}

export interface SearchHit {
  page: number;
  excerpt: string;
  char_start: number;
  char_end: number;
  score: number;
  match: 'exact' | 'normalized' | 'fuzzy';
}

export interface AnchorCandidate {
  page: number;
  excerpt: string;
  score: number;
}

/** 结构化错误：适配器把它翻译成 Agent 可处理的错误码 */
export class ApiError extends Error {
  code: string;
  status: number;
  details?: unknown;

  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const ERROR_CODES = {
  ANCHOR_NOT_FOUND: 'ANCHOR_NOT_FOUND',
  AMBIGUOUS_ANCHOR: 'AMBIGUOUS_ANCHOR',
  PAGE_OUT_OF_RANGE: 'PAGE_OUT_OF_RANGE',
  BOOK_NOT_FOUND: 'BOOK_NOT_FOUND',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  DAEMON_OFFLINE: 'DAEMON_OFFLINE',
  ANNOTATION_NOT_FOUND: 'ANNOTATION_NOT_FOUND',
  DENSITY_EXCEEDED: 'DENSITY_EXCEEDED',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  // P5 新增：活页纸（D13）域。Agent 契约里归入"参数/状态修正"类，不影响既有分支。
  SHEET_NOT_FOUND: 'SHEET_NOT_FOUND',
  SHEET_LIMIT_EXCEEDED: 'SHEET_LIMIT_EXCEEDED',
  // P7 新增：书架域（D15）。条目未登记 / 已在回收站 / 回收站无此台账。
  LIBRARY_NOT_FOUND: 'LIBRARY_NOT_FOUND',
  LIBRARY_CONFLICT: 'LIBRARY_CONFLICT',
  // P2（收尾 3）新增：标签体系（D20）。标签本身不存在用 LABEL_NOT_FOUND，成员标注不存在复用 ANNOTATION_NOT_FOUND。
  LABEL_NOT_FOUND: 'LABEL_NOT_FOUND',
  // P15 新增：文字层质量拦截。扫描件上叠加了极少量广告文字层时，native 通道会「有字但不可读」，
  // 导入前探测判定 sparse/empty 即抛此码，由调用方决定「改走 OCR」还是「确认接受文字层」。
  SPARSE_TEXT_LAYER: 'SPARSE_TEXT_LAYER',
  // P1（教学程度标注）新增：自由矩形越界 / 未提及文案违规 / 贴纸张数超限。
  // 由 annotations.ts buildAnnotation 抛出，P2 起对 Agent 可见。
  INVALID_RECT: 'INVALID_RECT',
  UNMENTIONED_WORDING: 'UNMENTIONED_WORDING',
  STICKER_TOO_MANY: 'STICKER_TOO_MANY',
  // P1 新增：乐观并发写冲突（spec §16.3）。请求携带 if_rev 且与库中 rev 不一致时返回，
  // 调用方应重新 get_annotations 后至多重试 1 次，仍冲突则如实报告未写入。
  STALE_WRITE: 'STALE_WRITE',
  // P2（教学程度标注·写入链路）新增：贴纸地址不存在。贴纸是独立实体，
  // 因此不复用 ANNOTATION_NOT_FOUND，便于调用方区分「标注没了」与「标注还在但贴纸被删」。
  STICKER_NOT_FOUND: 'STICKER_NOT_FOUND',
} as const;

/* ============================================================================
 * P5：活页纸（D13）
 * 存储于 books/<id>/sheets.json；块 JSON 数组由 Agent 产出，渲染样式全归前端。
 * 设计约束：本书 §9 三级放置 + §10.4 密度纪律——块数软上限 30、文字必须精炼。
 * ========================================================================== */

/** 块类型集（DESIGN §9 D13 定稿，不得随意扩项；扩项需同步 DESIGN 与导出序列化器） */
export type SheetBlockType =
  | 'p'
  | 'heading'
  | 'list'
  | 'task'
  | 'table'
  | 'quote'
  | 'code'
  | 'image'
  | 'audio'
  | 'embed'
  | 'latex';

/** 通用来源描述（quote 块必填，sheet 级可作缺省继承） */
export interface SheetSource {
  title: string;
  page?: number | string | null;
}

/** 活页纸块：只描述内容，不描述外观 */
export interface SheetBlock {
  /** 块类型 */
  type: SheetBlockType;
  /** 稳定 id，供 notebook 的 ref(block) 引用；缺省由服务端生成 */
  id?: string;
  /** 纯文本内容：p/heading/code/latex/quote 必填 */
  content?: string;
  /** heading 层级 1|2|3 */
  level?: 1 | 2 | 3;
  /** list 是否有序 */
  ordered?: boolean;
  /** list 为 string[]；task 为 {text,checked}[] */
  items?: string[] | Array<{ text: string; checked?: boolean }>;
  /** table 表头 */
  headers?: string[];
  /** table 数据行（每行列数必须与表头一致；无表头时以首行列数对齐） */
  rows?: string[][];
  /** image/audio/embed 的资源地址：assets/<file> 相对路径，或 embed 的 http(s) URL */
  src?: string;
  /** code 语言标记 */
  lang?: string;
  /** image/audio/embed 的图注/说明 */
  caption?: string;
  /** quote 块来源；缺省继承 sheet.source */
  source?: SheetSource | null;
  /** 该块引用到的资产相对路径清单（冗余记录，便于后续清理孤儿文件） */
  assets?: string[];
}

/** 活页纸对象 */
export interface LooseSheet {
  id: string;
  book_id: string;
  /** 夹在哪一页（1-based） */
  page: number;
  /** 模板标识：tree（考点体系树）/ qa（课堂问答）/ compare（易混对比表）或自定义 */
  template: string | null;
  /** 纸名（P5 补：落库持久化；为空时前端/导出回退「活页纸 N」） */
  title: string | null;
  /** 纸上块数组 */
  blocks: SheetBlock[];
  /** 同页多张纸的展示顺序（越大越靠上/越靠前） */
  order: number;
  /** 整纸来源（quote 块可省略 source 时继承这里） */
  source: SheetSource | null;
  created_at: string;
  updated_at: string;
}

/** books/<id>/sheets.json */
export interface SheetsFile {
  version: number;
  book_id: string;
  updated_at: string;
  sheets: LooseSheet[];
}

/** create_loose_sheet 入参 */
export interface CreateSheetInput {
  page: number;
  template?: string | null;
  /** 纸名，最长 SHEET_TITLE_MAX 字符；省略为 null */
  title?: string | null;
  blocks: SheetBlock[];
  source?: SheetSource | null;
  order?: number;
}

/** update_loose_sheet 入参（整纸替换式更新） */
export interface UpdateSheetInput {
  blocks?: SheetBlock[];
  template?: string | null;
  /** 纸名；传 null/'' 表示清空，回退「活页纸 N」 */
  title?: string | null;
  page?: number;
  source?: SheetSource | null;
  order?: number;
}

/* ============================================================================
 * P2（收尾 3）：标签体系（D20）
 * 独立文件 books/<id>/labels.json，不修改 annotations.json 结构；
 * 成员只存标注 id，删除标注后由 LabelStore 清理悬空引用；
 * 禁止标签嵌套（member_ids 不接受标签 id），从根上避免循环引用。
 * ========================================================================== */

/** 标签名上限（字符） */
export const LABEL_NAME_MAX = 40;
/** 标签备注上限（字符） */
export const LABEL_NOTE_MAX = 200;
/** 单标签成员数上限 */
export const LABEL_MAX_MEMBERS = 200;
/** 单本书标签数上限 */
export const LABEL_MAX_PER_BOOK = 200;

/** 标签来源：用户手建 / Agent 生成 */
export type LabelSource = 'human' | 'agent';

export interface Label {
  id: string;
  book_id: string;
  name: string;
  /** 内置色名（deepblue/red/green/purple/amber/gray）或 #RRGGBB */
  color: string;
  /** 省略时前端按 dot 默认圆形渲染 */
  shape?: DotShape;
  /** 省略时前端按 dot 默认档位渲染 */
  size?: DotSizeLevel;
  note?: string;
  /** 成员标注 id 列表，顺序即加入顺序；跨页成员合法 */
  member_ids: string[];
  source: LabelSource;
  created_at: string;
  updated_at: string;
}

/** books/<id>/labels.json */
export interface LabelsFile {
  version: number;
  book_id: string;
  updated_at: string;
  labels: Label[];
}

/** POST /books/:id/labels 入参（member_ids 可选，允许建空标签后逐步加入） */
export interface CreateLabelInput {
  name?: string;
  color?: string;
  shape?: DotShape;
  size?: DotSizeLevel;
  note?: string;
  member_ids?: string[];
  source?: LabelSource;
}

/** PATCH /labels/:id 入参：字段出现即修改，null 表示清空可选字段 */
export interface UpdateLabelInput {
  name?: string;
  color?: string;
  shape?: DotShape | null;
  size?: DotSizeLevel | null;
  note?: string | null;
  /** true 时同步把 color/shape/size 写进成员 dot 的 style（restyle by ids），默认 false */
  sync_members?: boolean;
}

/** POST /books/:id/labels/compose 入参：N 条标注 + 1 个标签，原子完成 */
export interface ComposeLabelInput {
  name?: string;
  color?: string;
  shape?: DotShape;
  size?: DotSizeLevel;
  note?: string;
  /** 要加入标签的标注 id（跨页/跨段均可） */
  ids?: string[];
  source?: LabelSource;
  /** 命中同名标签时把成员合并进已有标签，而不是新建 */
  merge?: boolean;
}

/** 读标签时一并返回的成员明细，供「查看成员清单 / 跳转到成员所在页」使用 */
export interface LabelMemberView {
  id: string;
  type: AnnotationType;
  /** 成员首段所在页（跳转用） */
  page: number;
  /** 成员覆盖的全部页（跨页标注 >1 项） */
  pages: number[];
  quote: string;
  note: string | null;
  status: AnnotationStatus;
  author_kind: 'agent' | 'human';
}

/** 标签视图：列表项字段 = Label + 统计，成员清单单独返回 */
export interface LabelView extends Label {
  member_count: number;
  /** 成员覆盖的页号（升序去重） */
  pages: number[];
  /** 成员是否跨页分布 */
  spans_pages: boolean;
  /** 悬空成员数（读时已清理，正常为 0；仅异常数据回显提示） */
  dangling_count: number;
}
