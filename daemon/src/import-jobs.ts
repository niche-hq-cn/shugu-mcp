/**
 * 导入任务注册表（P14 浏览器端导入进度上报）。
 *
 * ## 为什么需要它
 * `/admin/upload` 与 `/admin/import` 都是同步 `await importBook()`：扫描版 PDF 跑 600 页
 * OCR 需要几分钟，这段时间里 daemon 只在 stderr 打日志，前端只能看到一个静态 toast，
 * 用户无法判断「是在跑还是卡死了」。本模块把「一次导入」抽象成 job：
 *
 *   - `create()` 先分配 job_id，前端可以「先领号再上传」，从而在上传阶段就按 job_id 订阅进度；
 *   - OCR 管线的 onProgress → `update()` → 节流 `broadcast('import.progress')`，走既有 WS；
 *   - 同时保留进程内登记表，`GET /admin/import/jobs[/:id]` 可兜底轮询（WS 重连期间不丢状态）。
 *
 * ## 设计取舍（便于后续扩展，勿轻易改动这些边界）
 * - **不落盘**：job 生命周期只在本进程内。daemon 重启后前端靠 `/library/sync` 的真实结果恢复，
 *   避免为短期状态引入磁盘写入与清理逻辑。若将来要做「导入历史」，应另建审计表而非把本表持久化。
 * - **节流而非全量**：OCR 每页会触发 render/recognize/parse 多次回调，全量推送会把 WS 打满。
 *   这里按 job 维度合并推送（默认 200ms），并保证终态（`finish()`）一定立即送达。
 * - **进度是估算值**：`percent` 由阶段权重线性插值而来（见 `ocrProgressPercent`），
 *   只用于「让用户知道大致在哪」，不承担精确进度语义；需要精确值请看 index/total 页数。
 * - **广播函数由外部注入**：避免本模块反向依赖 index.ts 形成循环引用。
 */
import { randomUUID } from 'node:crypto';

/** 导入任务整体阶段 */
export type ImportJobPhase = 'queued' | 'uploading' | 'ocr' | 'textmap' | 'done' | 'failed';

/** OCR 管线细阶段，取值与 `daemon/src/ocr/pipeline.ts` 的 `OcrProgress.phase` 严格对齐 */
export type ImportOcrPhase = 'render' | 'recognize' | 'parse' | 'build';

/** 一次导入任务的可观测状态（即 WS `import.progress` 的 data 载荷） */
export interface ImportJobState {
  job_id: string;
  book_id: string;
  filename: string;
  title: string | null;
  ocr: boolean;
  ocr_engine: string | null;
  phase: ImportJobPhase;
  ocr_phase: ImportOcrPhase | null;
  /** OCR 当前页（render/recognize 阶段有值） */
  page: number | null;
  /** 已完成条目数 / 总数（OCR 语义＝页数） */
  index: number;
  total: number;
  /** 当前页识别出的字符数（recognize/parse 阶段有值） */
  chars: number | null;
  message: string | null;
  /** 整体进度 0-100（估算值，见文件头注释） */
  percent: number;
  upload_bytes: number;
  upload_total: number;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  error: string | null;
  /** 成功终态的概要，失败时为 null */
  summary: { pages: number; chars: number; elapsed_ms: number } | null;
}

export interface CreateJobInput {
  book_id: string;
  filename: string;
  title?: string | null;
  ocr?: boolean;
  ocr_engine?: string | null;
}

/**
 * OCR 细阶段 → 整体进度的区间映射（[起点, 终点]，比例制）。
 *
 * 权重依据实测：626 页教材在 6 并发下总耗时约 337s，其中页面渲染（PNG）约 15%、
 * 识别（Windows.Media.Ocr）约 70%、行聚类与 textmap 落地约 5%。
 * 上传与 textmap 生成各自预留一小段，保证「上传完成 ≠ 100%」。
 */
const OCR_STAGE_SPAN: Record<ImportOcrPhase, readonly [number, number]> = {
  render: [0.04, 0.2],
  recognize: [0.2, 0.9],
  parse: [0.9, 0.96],
  build: [0.96, 0.99],
};

/** 页级进度的统一区间：识别阶段从 4% 线性爬到 96%，96~99 留给 textmap 生成 */
const OCR_PAGE_SPAN: readonly [number, number] = [0.04, 0.96];

/**
 * 把 OCR 细阶段进度换算成整体百分比（0-100 整数）。
 *
 * 实测教训：winocr 通道是「每页渲染 + 识别完成后回调一次」，事件几乎全部落在 parse，
 * 若严格按阶段区间映射，界面会长期停在 render 段（4~20%）再一步跳到 parse 段（90%+），
 * 表现为进度条断崖、逐页进度肉眼不可见。因此只要事件带页数（total > 0），
 * 就一律按「已完成页数 / 总页数」在 OCR_PAGE_SPAN 内线性插值；
 * 阶段区间只在 build 收尾与无页数的启动类事件上兜底。
 */
export function ocrProgressPercent(phase: ImportOcrPhase, index: number, total: number): number {
  const ratio = total > 0 ? Math.min(1, Math.max(0, index / total)) : 0;
  // 无页数的启动类事件（total=0）不能落到阶段区间的终点，否则会显示 90% 这种假高位
  const span =
    total <= 0 ? OCR_PAGE_SPAN : phase === 'build' ? OCR_STAGE_SPAN.build : OCR_PAGE_SPAN;
  const percent = (span[0] + (span[1] - span[0]) * ratio) * 100;
  return Math.max(0, Math.min(99, Math.round(percent)));
}

/** 终态判定：done / failed 之后不再接受 update */
export function isTerminalPhase(phase: ImportJobPhase): boolean {
  return phase === 'done' || phase === 'failed';
}

export interface ImportJobRegistryOptions {
  /** 推送节流窗口（毫秒），默认 200 */
  throttleMs?: number;
  /** 内存中最多保留的 job 数（超出按 started_at 淘汰最旧的已完成任务），默认 50 */
  maxJobs?: number;
}

/**
 * 导入任务登记表。
 *
 * 调用顺序约定（与 index.ts 的路由一一对应）：
 *   `POST /admin/import/jobs`      → create()
 *   `/admin/upload` 落盘前后        → update({ phase: 'uploading' | 'ocr' | 'textmap' })
 *   OCR onProgress 回调             → update({ phase: 'ocr', ocr_phase, index, total, percent })
 *   导入成功 / 失败                 → finish({ phase: 'done' | 'failed' })
 */
export class ImportJobRegistry {
  private readonly jobs = new Map<string, ImportJobState>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly emit: (event: string, data: unknown) => void;
  private readonly throttleMs: number;
  private readonly maxJobs: number;

  constructor(emit: (event: string, data: unknown) => void, options: ImportJobRegistryOptions = {}) {
    this.emit = emit;
    this.throttleMs = Math.max(0, options.throttleMs ?? 200);
    this.maxJobs = Math.max(1, options.maxJobs ?? 50);
  }

  /** 新建任务；job_id 由服务端生成，book_id 由调用方（通常是 pickFreeBookId 的结果）传入 */
  create(input: CreateJobInput): ImportJobState {
    const now = new Date().toISOString();
    const job: ImportJobState = {
      job_id: `imp_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      book_id: input.book_id,
      filename: input.filename,
      title: input.title ?? null,
      ocr: input.ocr === true,
      ocr_engine: input.ocr_engine ?? null,
      phase: 'queued',
      ocr_phase: null,
      page: null,
      index: 0,
      total: 0,
      chars: null,
      message: null,
      percent: 0,
      upload_bytes: 0,
      upload_total: 0,
      started_at: now,
      updated_at: now,
      finished_at: null,
      error: null,
      summary: null,
    };
    this.jobs.set(job.job_id, job);
    this.prune();
    return { ...job };
  }

  get(jobId: string): ImportJobState | null {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : null;
  }

  /** 列表：activeOnly=true 时只回未结束的任务（前端首屏补齐 / 兜底轮询用） */
  list(options: { activeOnly?: boolean; limit?: number } = {}): ImportJobState[] {
    const all = [...this.jobs.values()]
      .filter((j) => (options.activeOnly ? !isTerminalPhase(j.phase) : true))
      .sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
    const limit = Math.max(1, options.limit ?? this.maxJobs);
    return all.slice(0, limit).map((j) => ({ ...j }));
  }

  /**
   * 合并更新并按节流窗口推送。
   * 终态任务会被忽略更新（避免迟到的 OCR 回调把 done 改回 ocr）。
   */
  update(jobId: string, patch: Partial<ImportJobState>): ImportJobState | null {
    const job = this.jobs.get(jobId);
    if (!job || isTerminalPhase(job.phase)) return job ? { ...job } : null;
    Object.assign(job, patch, { updated_at: new Date().toISOString() });
    this.schedule(jobId);
    return { ...job };
  }

  /** 终态写入：清掉待发节流计时器，立即推送，保证前端一定收到 done / failed */
  finish(jobId: string, patch: Partial<ImportJobState>): ImportJobState | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const timer = this.timers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(jobId);
    }
    const now = new Date().toISOString();
    Object.assign(job, patch, { updated_at: now, finished_at: job.finished_at ?? now });
    this.emit('import.progress', { ...job });
    return { ...job };
  }

  /**
   * 失败终态：仅对未结束任务生效，重复调用幂等。
   * 路由层 catch 里可以直接调用而无需判断「是不是 runImportJob 已经写过失败」，
   * 避免上传阶段（空文件 / 超限 / 非 PDF）与导入阶段各写一次终态造成前端收到两条失败。
   */
  fail(jobId: string, error: string, message = '导入失败'): ImportJobState | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (isTerminalPhase(job.phase)) return { ...job };
    return this.finish(jobId, { phase: 'failed', message, error });
  }

  /** 节流推送：同一 job 在窗口内的多次 update 只发最后一次 */
  private schedule(jobId: string): void {
    if (this.timers.has(jobId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(jobId);
      const job = this.jobs.get(jobId);
      if (job) this.emit('import.progress', { ...job });
    }, this.throttleMs);
    // 计时器不应阻止进程退出（daemon 关闭时不等待这批推送）
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.set(jobId, timer);
  }

  /** 淘汰最旧的非活动任务，避免长期运行后 Map 无限增长 */
  private prune(): void {
    if (this.jobs.size <= this.maxJobs) return;
    const finished = [...this.jobs.values()]
      .filter((j) => isTerminalPhase(j.phase))
      .sort((a, b) => (a.started_at < b.started_at ? -1 : 1));
    for (const job of finished) {
      if (this.jobs.size <= this.maxJobs) break;
      this.jobs.delete(job.job_id);
    }
  }
}
