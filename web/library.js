/**
 * 书蛊 · P7 书架前端（D15）
 * ---------------------------------------------------------------
 * 职责：
 *  - 把「书 / 独立笔记本」两类条目渲染成统一书架卡片（分组 / 标签 / 置顶 / 归档）
 *  - 元数据维护（改显示名、分组、标签、置顶、排序）
 *  - 全局检索（跨书内正文 / 笔记本块 / 旁批），命中可直达原文或笔记
 *  - 回收站（软删除条目的还原与彻底清空）
 *
 * 后端契约：daemon/src/library/*，REST 前缀 /library
 * 响应统一为 { ok: true, data } / { ok: false, error }
 *
 * P12 增补（教材管理界面）：
 *  - 卡片封面（替换 / 移除）、双击标题内联重命名
 *  - 文件夹（沿用 groups 实体）以卡片呈现，可进入 / 重命名 / 删除
 *  - 多选批量（Ctrl/Cmd 加选、Shift 范围选、Esc 清空）与批量移动 / 归档 / 删除
 *  - HTML5 拖拽：同层排序（POST /library/reorder）+ 拖入文件夹或侧栏归组
 */

/* ================= 基础工具 ================= */

const el = (id) => document.getElementById(id);

/** 统一 API 调用：自动解包 data、错误转异常 */
async function api(path, init) {
  const res = await fetch(path, init);
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) {
    const message =
      json?.error?.message ?? json?.error ?? json?.message ?? `请求失败（HTTP ${res.status}）`;
    throw new Error(typeof message === 'string' ? message : JSON.stringify(message));
  }
  return json?.data ?? json;
}

/** HTML 转义，所有来自接口的文本都必须过这里 */
function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

/** 检索摘要高亮（先转义再包 mark，避免注入） */
function highlight(text, query) {
  const safe = esc(text);
  if (!query) return safe;
  const q = esc(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!q) return safe;
  return safe.replace(new RegExp(q, 'gi'), (m) => `<mark>${m}</mark>`);
}

function toast(text, isError = false) {
  const node = document.createElement('div');
  node.className = `toast${isError ? ' err' : ''}`;
  node.textContent = text;
  el('toast-wrap').appendChild(node);
  setTimeout(() => node.remove(), isError ? 4200 : 2400);
}

/** 千分位（统计数字可读性） */
const num = (n) => Number(n ?? 0).toLocaleString('zh-CN');

/* ================= 状态 ================= */

const S = {
  /** shelf | trash | search */
  view: 'shelf',
  kind: null,
  archived: false,
  group: null,
  tag: null,
  query: '',
  items: [],
  groups: [],
  tags: [],
  counts: {},
  trash: [],
  draft: null, // 正在编辑元数据的卡片
  menu: null, // 当前展开的卡片菜单节点
  /* ---- P12 ---- */
  batch: new Set(), // 多选集合（item_id）
  anchor: null, // Shift 范围选的锚点 item_id
  drag: null, // { type: 'item' | 'group', ids: string[], groupId?: string } 当前拖拽载荷
  dropHint: null, // 当前高亮的放置目标节点
  coverTarget: null, // 待写入封面的条目
  pendingGroup: null, // 待删除的文件夹（删除弹窗用）
};

/* ================= 导入任务进度（P14） ================= */
/**
 * 一次浏览器导入 = 「领号 → 上传 → 等 OCR」三段，前端只做三件事：
 *   1) 上传前先 POST /admin/import/jobs 领 job_id（book_id 也由后端分配，避免前端拼 slug
 *      与后端「同名自动加序号」规则不一致，导致进度串到别的书）；
 *   2) 用 XHR 而不是 fetch 上传——fetch 拿不到上传进度，而几百 MB 教材光上传就要几十秒；
 *   3) 订阅 WS 的 import.progress，按 job_id 落到对应卡片。
 *
 * 用 Map 而非单条状态：书架支持一次选多本，串行导入时前一本的卡片要留到用户看完。
 */
const IMPORTS = new Map(); // job_id -> { job, el, uploadLoaded, uploadTotal, closeTimer }
/** 成功卡片自动收起延时；失败卡片不自动收起，避免用户没看清错误就消失 */
const IMPORT_AUTOCLOSE_MS = 8000;

/** OCR 细阶段 → 中文（key 与 daemon/src/import-jobs.ts 的 ImportOcrPhase 一致）
 *  注意 parse 在管线里其实是「本页识别+解析完成」，文案用「识别页面」而不是字面的「整理行块」，
 *  否则主行显示「整理行块 5/10 页」会让人误以为还在前期准备。 */
const OCR_PHASE_TEXT = { render: '渲染页面', recognize: '识别文字', parse: '识别页面', build: '生成文本层' };
/** 整体阶段 → 中文（key 与 daemon/src/import-jobs.ts 的 ImportJobPhase 一致） */
const IMPORT_PHASE_TEXT = {
  queued: '排队中',
  uploading: '上传中',
  ocr: 'OCR 识别',
  textmap: '提取文字层',
  done: '已完成',
  failed: '失败',
};

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 百分比：上传段独占前 15%，导入段（textmap/OCR）占 15%-100%。
 *  这样做的原因有两个：
 *  1) 上传字节比例到 100% 后，后端导入进度会从个位数重新开始，直接显示会让进度条倒退；
 *  2) 后端 percent 是阶段权重估算值，映射到 15%-100% 后与上传段拼接仍保持单调不减。 */
const UPLOAD_PERCENT_SPAN = 15;

function importPercent(item) {
  const job = item.job ?? {};
  const back = Math.max(0, Math.min(100, Number(job.percent) || 0));
  if (job.phase === 'uploading') {
    const ratio = item.uploadTotal > 0 ? Math.min(1, (item.uploadLoaded || 0) / item.uploadTotal) : 0;
    return Math.round(ratio * UPLOAD_PERCENT_SPAN);
  }
  if (job.phase === 'done') return 100;
  return Math.round(UPLOAD_PERCENT_SPAN + back * (1 - UPLOAD_PERCENT_SPAN / 100));
}

/** 主行：OCR 阶段必须显示「第几页 / 共几页」，这是用户判断「还在动 / 卡死了」的关键信息 */
function importPhaseText(item) {
  const job = item.job ?? {};
  if (job.phase === 'ocr') {
    const stage = OCR_PHASE_TEXT[job.ocr_phase] ?? '识别中';
    return job.total ? `${stage} ${job.index}/${job.total} 页` : stage;
  }
  if (job.phase === 'uploading' && item.uploadTotal > 0) {
    return `上传 ${formatBytes(item.uploadLoaded)} / ${formatBytes(item.uploadTotal)}`;
  }
  return IMPORT_PHASE_TEXT[job.phase] ?? '处理中';
}

/** 副行：失败给原因、完成给概要、OCR 给本页字数与后端 message */
function importNoteText(item) {
  const job = item.job ?? {};
  if (job.phase === 'failed') return job.error || '未知错误';
  if (job.phase === 'done' && job.summary) {
    const s = job.summary;
    const bits = [`${num(s.pages)} 页`, `${num(s.chars)} 字`];
    if (s.elapsed_ms > 0) bits.push(`${(s.elapsed_ms / 1000).toFixed(1)}s`);
    return bits.join(' · ');
  }
  if (job.phase === 'ocr') {
    const bits = [];
    if (job.page) bits.push(`第 ${job.page} 页`);
    if (job.chars != null) bits.push(`${num(job.chars)} 字`);
    if (job.message) bits.push(job.message);
    return bits.join(' · ');
  }
  return job.message ?? '';
}

/** 建卡片（只建一次，之后只改文本与条宽，避免整块重绘打断过渡动画） */
function ensureImportCard(jobId, filename, useOcr) {
  const host = el('import-jobs');
  if (!host) return null;
  host.hidden = false;
  const card = document.createElement('article');
  card.className = 'imp-card';
  card.dataset.job = jobId;
  card.dataset.phase = 'queued';

  const row = document.createElement('div');
  row.className = 'imp-row';
  const name = document.createElement('span');
  name.className = 'imp-name';
  name.textContent = filename;
  name.title = filename;
  row.append(name);
  if (useOcr) {
    const badge = document.createElement('span');
    badge.className = 'imp-badge';
    badge.textContent = 'OCR';
    row.append(badge);
  }
  const pct = document.createElement('span');
  pct.className = 'imp-pct';
  pct.textContent = '0%';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'imp-close';
  close.textContent = '×';
  close.title = '收起这条进度';
  close.addEventListener('click', () => removeImport(jobId));
  row.append(pct, close);

  const barWrap = document.createElement('div');
  barWrap.className = 'imp-bar';
  const bar = document.createElement('i');
  barWrap.append(bar);

  const meta = document.createElement('div');
  meta.className = 'imp-meta';
  const phase = document.createElement('span');
  phase.className = 'imp-phase';
  const note = document.createElement('span');
  note.className = 'imp-note';
  meta.append(phase, note);

  card.append(row, barWrap, meta);
  host.append(card);
  return { card, pct, bar, phase, note };
}

/** 重绘一条卡片：本地上传进度与 WS 进度都走这里，保证显示口径统一 */
function paintImport(jobId) {
  const item = IMPORTS.get(jobId);
  if (!item?.el) return;
  const { card, pct, bar, phase, note } = item.el;
  const percent = importPercent(item);
  card.dataset.phase = item.job?.phase ?? 'queued';
  pct.textContent = `${percent}%`;
  bar.style.width = `${percent}%`;
  phase.textContent = importPhaseText(item);
  note.textContent = importNoteText(item);
}

/** 统一进度入口：WS 推送、本地上传进度、页面恢复时的兜底查询都走它 */
function applyImportJob(job) {
  if (!job?.job_id) return;
  const item = IMPORTS.get(job.job_id);
  if (!item) return; // 非本页发起的导入（MCP / CLI 触发）不在书架页显示，避免误导
  item.job = { ...item.job, ...job };
  paintImport(job.job_id);
  // 成功后延时收起；失败留到用户手动关闭
  if (job.phase === 'done' && !item.closeTimer) {
    item.closeTimer = setTimeout(() => removeImport(job.job_id), IMPORT_AUTOCLOSE_MS);
  }
}

function removeImport(jobId) {
  const item = IMPORTS.get(jobId);
  if (item?.closeTimer) clearTimeout(item.closeTimer);
  item?.el?.card.remove();
  IMPORTS.delete(jobId);
  const host = el('import-jobs');
  if (host && !IMPORTS.size) host.hidden = true;
}

/** XHR 上传：唯一目的是拿到 upload.onprogress（fetch 没有上传进度事件） */
function uploadWithProgress(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url.toString(), true);
    xhr.setRequestHeader('Content-Type', file.type || 'application/pdf');
    xhr.upload.addEventListener('progress', (ev) => {
      if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
    });
    xhr.upload.addEventListener('load', () => onProgress(file.size, file.size));
    xhr.addEventListener('load', () => {
      let json = null;
      try {
        json = JSON.parse(xhr.responseText);
      } catch {
        /* 非 JSON 响应按失败处理，错误信息由状态码兜底 */
      }
      if (xhr.status < 200 || xhr.status >= 300 || json?.ok === false) {
        // P15：把结构化错误（code / details）原样带出去——「文字层稀疏」需要拿到探测统计与
        // 已落盘 book.pdf 路径才能让用户决定改走 OCR，只留 message 就只能干瞪眼。
        const err = new Error(json?.error?.message ?? `导入失败（HTTP ${xhr.status}）`);
        err.code = json?.error?.code ?? null;
        err.details = json?.error?.details ?? null;
        err.status = xhr.status;
        reject(err);
        return;
      }
      resolve(json?.data ?? json);
    });
    xhr.addEventListener('error', () => reject(new Error('上传失败：网络中断或 daemon 已停止')));
    xhr.addEventListener('abort', () => reject(new Error('上传已取消')));
    xhr.send(file);
  });
}

/**
 * P15：文字层稀疏拦截后的强提示（方案 B —— 不改默认行为，但绝不静默导入）。
 * 后端在 native 通道发现「有字但极稀疏」（扫描件叠了广告文字层）时抛 SPARSE_TEXT_LAYER，
 * 这里把真实统计摊给用户看，并给出两条出路：
 * - 改用 OCR 重导（推荐）
 * - 仍按当前文字层导入（保留用户明知后果仍要导的可能性）
 * 两条出路都复用 /admin/upload 已落盘的 book.pdf，不重传整本。
 */
async function handleSparseTextLayer(jobId, item, file, title, details) {
  const probe = details?.probe ?? {};
  const pages = Number(probe.pages ?? 0);
  const charsTotal = Number(probe.chars_total ?? 0);
  const textPages = Number(probe.pages_with_text ?? 0);
  const sampled = Array.isArray(probe.sampled_pages) ? probe.sampled_pages.length : textPages;
  const charsPerPage = Number(probe.chars_per_page ?? 0);
  const sample =
    Array.isArray(probe.text_pages) && probe.text_pages.length
      ? `（有字页：${probe.text_pages
          .slice(0, 5)
          .map((p) => `P${p.page} ${p.chars} 字`)
          .join('、')}）`
      : '';
  const name = file?.name ?? title ?? '本书';

  // 拦截不是失败，但也不能留着「已完成」的假象：先把卡片钉成中止态，用户看得见发生了什么
  item.job = { ...item.job, phase: 'failed', percent: 0, error: `文字层仅 ${charsTotal} 字，疑似扫描版，已中止导入` };
  paintImport(jobId);
  toast(`${name} 疑似扫描版，已中止导入`, true);

  const wantOcr = window.confirm(
    [
      `《${name}》疑似扫描版，已中止导入`,
      '',
      `本书共 ${pages} 页。`,
      // 统计口径统一由后端 description 给，前端不再自己换算，避免两处数字对不上
      details.description ?? `抽样 ${sampled} 页中仅 ${textPages} 页有字。`,
      `抽样页合计 ${charsTotal} 字，按抽样估算约 ${charsPerPage} 字/页${sample}。`,
      '按当前文字层导入，整本书将无法检索、无法标注引文。',
      '',
      '【确定】改用 OCR 重导（耗时较长，但全书可读可标注）',
      '【取消】不改用 OCR，进入下一步选择',
    ].join('\n'),
  );
  if (wantOcr) return reimportStaged(file, title, details, { useOcr: true });

  const accept = window.confirm(
    `确定仍按当前文字层导入《${name}》吗？\n\n该书只能翻页看图，无法检索、无法标注引文。`,
  );
  if (!accept) {
    toast(`${name} 已取消导入`);
    return false;
  }
  return reimportStaged(file, title, details, { useOcr: false, acceptSparse: true });
}

/**
 * 复用已落盘的 book.pdf 重跑一次导入（走 /admin/import，不再上传文件）。
 * 为什么要复用而不是重传：拦截发生在复制之后，源文件已在 books/<book_id>/book.pdf，
 * 重跑同一份 PDF 才能保证「重导的就是刚才那本书」，也省掉几百 MB 的二次上传。
 */
async function reimportStaged(file, title, details, { useOcr, acceptSparse = false }) {
  const stagedPdf = details?.staged_pdf;
  const bookId = details?.book_id;
  const name = file?.name ?? `${bookId ?? 'book'}.pdf`;
  if (!stagedPdf || !bookId) {
    toast('无法复用已上传的 PDF，请重新拖入该书再试', true);
    return false;
  }
  const created = await api('/admin/import/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: name, title, book_id: bookId, ocr: useOcr }),
  });
  const jobId = created.job_id;
  IMPORTS.set(jobId, {
    job: created.job ?? { job_id: jobId, phase: 'queued', percent: 0 },
    el: null,
    uploadLoaded: 0,
    uploadTotal: 0,
    closeTimer: null,
  });
  const item = IMPORTS.get(jobId);
  item.el = ensureImportCard(jobId, name, useOcr);
  paintImport(jobId);
  try {
    const data = await api('/admin/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: stagedPdf,
        book_id: bookId,
        job_id: jobId,
        title,
        // 目录已存在（含 book.pdf），必须覆盖文本索引；annotations.json 不受影响
        force: true,
        ocr: useOcr,
        ...(useOcr ? { ocr_engine: 'winocr' } : {}),
        ...(acceptSparse ? { accept_sparse_textlayer: true } : {}),
      }),
    });
    const report = data?.import;
    if (report && item.job?.phase !== 'done') {
      applyImportJob({
        job_id: jobId,
        phase: 'done',
        percent: 100,
        message: '导入完成',
        summary: { pages: report.pages ?? 0, chars: report.stats?.char_count ?? 0, elapsed_ms: 0 },
      });
    }
    toast(`${useOcr ? '已用 OCR 重新导入' : '已按文字层导入'}：${name}`);
    return true;
  } catch (err) {
    item.job = { ...item.job, phase: 'failed', error: err.message };
    paintImport(jobId);
    toast(`${name} 重新导入失败：${err.message}`, true);
    return false;
  }
}

/**
 * 导入单本：领号 → 上传 → 交给 WS 续进度。
 * 不在 UI 上等整条 OCR 链路的关键是「反馈前置」：/admin/upload 要等 importBook 跑完才返回，
 * 而进度卡在上传阶段就已在滚，用户不必盯一个静态 toast 干等几分钟。
 */
async function importOne(file, useOcr) {
  const title = file.name.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').trim();
  // ① 领号：后端同时定下 book_id，上传时回传，保证任务与书目录一一对应
  const created = await api('/admin/import/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: file.name, title, ocr: useOcr }),
  });
  const jobId = created.job_id;
  IMPORTS.set(jobId, {
    job: created.job ?? { job_id: jobId, phase: 'queued', percent: 0 },
    el: null,
    uploadLoaded: 0,
    uploadTotal: file.size || 0,
    closeTimer: null,
  });
  const item = IMPORTS.get(jobId);
  item.el = ensureImportCard(jobId, file.name, useOcr);
  paintImport(jobId);

  // ② 上传：OCR 参数必须在这里透传，否则后端只会走 pdfjs 文字层通道（P8 遗留缺口）
  const url = new URL('/admin/upload', location.origin);
  url.searchParams.set('filename', file.name);
  url.searchParams.set('title', title);
  url.searchParams.set('job_id', jobId);
  url.searchParams.set('book_id', created.book_id);
  if (useOcr) {
    url.searchParams.set('ocr', '1');
    url.searchParams.set('ocr_engine', 'winocr');
  }
  try {
    const data = await uploadWithProgress(url, file, (loaded, total) => {
      item.uploadLoaded = loaded;
      item.uploadTotal = total || item.uploadTotal;
      paintImport(jobId);
    });
    // 兜底终态：WS 若在这几分钟里断过，返回结果至少让卡片不会卡在 99%
    const report = data?.import;
    if (report && item.job?.phase !== 'done') {
      applyImportJob({
        job_id: jobId,
        phase: 'done',
        percent: 100,
        message: '导入完成',
        summary: { pages: report.pages ?? 0, chars: report.stats?.char_count ?? 0, elapsed_ms: 0 },
      });
    }
    toast(`已导入：${file.name}`);
    return true;
  } catch (err) {
    // P15：文字层稀疏是需要用户拍板的拦截，不是导入失败，别渲染成「导入失败」的普通红字卡
    if (err?.code === 'SPARSE_TEXT_LAYER' && err.details) {
      return handleSparseTextLayer(jobId, item, file, title, err.details);
    }
    item.job = { ...item.job, phase: 'failed', error: err.message };
    paintImport(jobId);
    toast(`${file.name} 导入失败：${err.message}`, true);
    return false;
  }
}

/**
 * 页面刷新 / 换设备后补齐「正在跑但本页没发起」的导入进度。
 * 只在 boot 时读一次，之后交给 WS；daemon 未就绪时静默失败，不打扰书架首屏。
 */
async function loadActiveImports() {
  let data;
  try {
    data = await api('/admin/import/jobs?active=1');
  } catch {
    return;
  }
  for (const job of data.jobs ?? []) {
    if (IMPORTS.has(job.job_id)) continue;
    IMPORTS.set(job.job_id, {
      job,
      el: null,
      uploadLoaded: job.upload_bytes ?? 0,
      uploadTotal: job.upload_total ?? 0,
      closeTimer: null,
    });
    const item = IMPORTS.get(job.job_id);
    item.el = ensureImportCard(job.job_id, job.filename ?? job.book_id, job.ocr);
    paintImport(job.job_id);
  }
}

/* ================= 书架：加载与渲染 ================= */

async function loadShelf() {
  const params = new URLSearchParams();
  if (S.kind) params.set('kind', S.kind);
  if (S.archived) params.set('archived', '1');
  if (S.group) params.set('group', S.group);
  // P12.1 根层：只在「书架根视图」下声明 scope=root（只列未分组条目）。
  // 类型筛选（书 / 笔记本）、标签、归档、检索视图仍是跨文件夹全量。
  else if (S.view === 'shelf' && !S.kind && !S.tag && !S.archived) params.set('scope', 'root');
  if (S.tag) params.set('tag', S.tag);
  if (S.query && !S.view.startsWith('search')) params.set('q', S.query);

  const data = await api(`/library?${params.toString()}`);
  S.items = data.items ?? [];
  S.groups = data.groups ?? [];
  S.tags = data.tags ?? [];
  S.counts = data.counts ?? {};
  // 刷新后剔除已不在当前视图的选中项，避免批量操作误伤不可见条目
  const visible = new Set(S.items.map((i) => i.item_id));
  S.batch = new Set([...S.batch].filter((id) => visible.has(id)));
  if (S.anchor && !visible.has(S.anchor)) S.anchor = null;
  renderSide();
  renderShelf();
}

function renderSide() {
  el('n-all').textContent = num((S.counts.books ?? 0) + (S.counts.notebooks ?? 0));
  el('n-book').textContent = num(S.counts.books ?? 0);
  el('n-nb').textContent = num(S.counts.notebooks ?? 0);
  el('n-arch').textContent = num(S.counts.archived ?? 0);

  // 文件夹（术语统一为「文件夹」，数据仍是 groups；拖拽落到这里 = 移入该文件夹）
  // 区块标题与「＋」在 library.html 的 section 头里，这里只渲染行，避免标题重复。
  const groups = el('side-groups');
  // 「未分组」是根层入口：点击回到根视图，拖到这里等于移出文件夹（group=null）
  const rootRow = `<button class="side-item root-row" data-drop-root="1"
      aria-pressed="${S.group === null && S.view === 'shelf'}" title="未分组：根层条目 · 拖到这里即移出文件夹">
      <span class="si-ico si-ico-root" aria-hidden="true"></span>
      <span class="si-name">未分组</span>
      <span class="n">${num(S.counts.ungrouped ?? 0)}</span>
    </button>`;
  if (!S.groups.length) {
    groups.innerHTML = `${rootRow}<div class="side-empty">还没有文件夹，点上方 ＋ 新建</div>`;
  } else {
    groups.innerHTML =
      rootRow +
      S.groups
        .map(
          (g) => `<div class="grp-row">
          <button class="side-item" data-group="${esc(g.id)}" aria-pressed="${S.group === g.id}"
            title="打开文件夹「${esc(g.name)}」（拖条目到此处即移入）">
            <span class="si-ico si-ico-folder" aria-hidden="true"></span>
            <span class="si-name">${esc(g.name)}</span>
            <span class="n">${num(g.item_count ?? 0)}</span>
          </button>
          <span class="grp-ops">
            <button class="grp-op" data-group-op="rename" data-gid="${esc(g.id)}" data-gname="${esc(g.name)}" title="重命名文件夹">✎</button>
            <button class="grp-op" data-group-op="delete" data-gid="${esc(g.id)}" data-gname="${esc(g.name)}" data-gcount="${num(g.item_count ?? 0)}" title="删除文件夹">✕</button>
          </span>
        </div>`,
        )
        .join('');
  }

  // 标签：无标签时整块收掉（区块标题一并隐藏），避免侧栏出现「标题 + 空态」的无效留白；
  // 有标签时恢复显示，并保持原有 data-tag / aria-pressed 筛选行为不变。
  const tags = el('side-tags');
  const tagsSec = tags.closest('.side-sec');
  if (tagsSec) tagsSec.hidden = !S.tags.length;
  if (!S.tags.length) {
    tags.innerHTML = '<div class="side-empty">尚无标签</div>';
  } else {
    tags.innerHTML = S.tags
      .map(
        (t) => `<button class="side-item" data-tag="${esc(t)}" aria-pressed="${S.tag === t}" title="按标签筛选：${esc(t)}">
          <span class="si-ico si-ico-tag" aria-hidden="true"></span>
          <span class="si-name">${esc(t)}</span></button>`,
      )
      .join('');
  }

  // 视图按钮高亮
  document.querySelectorAll('.side-item[data-view]').forEach((btn) => {
    const isShelf = btn.dataset.view === 'shelf';
    const matchKind = (btn.dataset.kind ?? null) === S.kind;
    const matchArch = (btn.dataset.archived === '1') === S.archived;
    const active = S.view === 'shelf' ? isShelf && matchKind && matchArch : btn.dataset.view === S.view;
    btn.setAttribute('aria-pressed', String(active));
  });
}

function badgeChips(item) {
  const b = item.badge ?? {};
  const chips = [];
  if (item.kind === 'book') {
    if (b.annotations !== undefined) chips.push(`<span class="badge${b.annotations ? ' hot' : ''}">标注 ${num(b.annotations)}</span>`);
    if (b.supplements) chips.push(`<span class="badge">补充 ${num(b.supplements)}</span>`);
  } else {
    if (b.blocks !== undefined) chips.push(`<span class="badge">块 ${num(b.blocks)}</span>`);
    if (b.refs) chips.push(`<span class="badge hot">引用 ${num(b.refs)}</span>`);
    if (b.tasks) chips.push(`<span class="badge">任务 ${num(b.tasks_done)}/${num(b.tasks)}</span>`);
    if (b.invalid_refs) chips.push(`<span class="badge">失效引用 ${num(b.invalid_refs)}</span>`);
  }
  return chips.join('');
}

/* ---------------- P12：封面区渲染 ---------------- */

/** 无封面时的占位：渐变底 + 书名首字（不用外链图片，离线也好看） */
function coverPlaceholder(item) {
  const first = String(item.title ?? '').trim().charAt(0) || '书';
  return `<span class="cover-ph">${esc(first)}</span>`;
}

/** 封面块：有 cover_url 用图片（带 ?v= 版本戳强制刷新），否则占位 */
function coverBlock(item) {
  if (item.cover_url) {
    return `<div class="cover"><img src="${esc(item.cover_url)}" alt="" loading="lazy" decoding="async" /></div>`;
  }
  return `<div class="cover">${coverPlaceholder(item)}</div>`;
}

/** 当前视图是否为「同层可重排」的纯书架视图（检索 / 归档 / 类型筛选下关闭拖拽排序） */
function reorderableLayer() {
  return S.view === 'shelf' && !S.archived && !S.kind && !S.tag;
}

/* ---------------- P12：文件夹卡片 ---------------- */

/**
 * 文件夹图标（内联 SVG，避免依赖图标库，也不用 emoji）。
 * P12.1：改为「叠层档案夹」形态，配色交给 CSS 变量（--folder-*），
 * 与书籍/笔记本的米白封面形成明显区分，改主题时不用动 JS。
 */
const FOLDER_SVG = `<svg class="folder-icon" viewBox="0 0 52 46" width="58" height="52" aria-hidden="true">
  <path class="fsSheet" d="M12 6h26a2 2 0 0 1 2 2v6H10V8a2 2 0 0 1 2-2z" opacity=".55"/>
  <path class="fsBack" d="M5 13a3 3 0 0 1 3-3h10l3.4 4H44a3 3 0 0 1 3 3v17a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V13z"/>
  <path class="fsFront" d="M5 20h42v14a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V20z"/>
  <path class="fsLine" d="M5 20h42"/>
</svg>`;

function folderCard(group) {
  const gid = esc(group.id);
  const n = num(group.item_count ?? 0);
  // P12.2：文件夹卡片可拖拽（根层排序），同时仍是条目拖入的落点
  return `<article class="card folder" data-folder="${gid}" draggable="true"
      title="打开文件夹「${esc(group.name)}」· 条目可直接拖到这里移入 · 拖动卡片可调整顺序">
      <div class="cover folder-cover">
        ${FOLDER_SVG}
        <span class="folder-count" title="文件夹内条目数">${n}</span>
      </div>
      <div class="card-top">
        <span class="kind kind-folder">文件夹</span>
        <button class="more" data-more-folder="${gid}" title="更多操作">⋯</button>
      </div>
      <h3 class="card-title">${esc(group.name)}</h3>
      <div class="card-sub">${n} 个条目 · 点击进入</div>
    </article>`;
}

/* ---------------- P12：书架渲染（文件夹 + 封面 + 多选 + 拖拽） ---------------- */

function renderShelf() {
  const inFolder = Boolean(S.group);
  const folder = inFolder ? S.groups.find((g) => g.id === S.group) : null;
  el('stage-title').textContent = inFolder
    ? folder?.name ?? '文件夹'
    : S.archived
      ? '已归档'
      : S.kind === 'book'
        ? '书'
        : S.kind === 'notebook'
          ? '独立笔记本'
          : '书架总览';
  el('btn-back').hidden = !inFolder;
  el('btn-new-folder').hidden = S.archived || S.view !== 'shelf';
  el('stage-count').textContent = `${S.items.length} 项`;

  // 只在根层书架显示文件夹卡片（归档 / 检索 / 类型筛选视图不混入）
  const showFolders = S.view === 'shelf' && !S.archived && !S.kind && !S.group && !S.tag;
  const folderCards = showFolders ? S.groups.map(folderCard).join('') : '';

  if (!S.items.length && !folderCards) {
    el('stage-body').innerHTML = `<div class="empty">
        <p>${S.archived ? '没有归档条目。' : '这个视图还没有条目。'}</p>
        <p>导入 PDF 会出现在「书」，新建笔记本会出现在「独立笔记本」。</p>
      </div>`;
    return;
  }

  const cards = S.items
    .map((item) => {
      const tags = (item.tags ?? []).map((t) => `<span class="tag">#${esc(t)}</span>`).join('');
      const alerts = (item.alerts ?? []).map((a) => `<div class="alert-line">⚠ ${esc(a)}</div>`).join('');
      const selected = S.batch.has(item.item_id);
      // 文件夹视图内不再重复显示所属文件夹，改为显示类型说明
      const subline = inFolder
        ? item.kind === 'book'
          ? '教材'
          : '独立笔记本'
        : item.group_name
          ? `文件夹：${esc(item.group_name)}`
          : reorderableLayer()
            ? '未分组 · 可拖入文件夹'
            : '未分组';
      return `<article class="card${item.pinned ? ' pinned' : ''}${selected ? ' selected' : ''}"
          data-item="${esc(item.item_id)}" data-kind="${esc(item.kind)}"
          draggable="${reorderableLayer() || inFolder ? 'true' : 'false'}" title="点击打开 · 双击标题重命名">
        <button class="tick" data-tick="${esc(item.item_id)}" title="加入多选" aria-pressed="${selected}"></button>
        ${coverBlock(item)}
        <div class="card-top">
          <span class="kind">${item.kind === 'book' ? '书' : '笔记本'}</span>
          ${item.pinned ? '<span class="pin">★ 置顶</span>' : ''}
          <button class="more" data-more="${esc(item.item_id)}" title="更多操作">⋯</button>
        </div>
        <h3 class="card-title" data-rename="${esc(item.item_id)}" title="双击重命名">${esc(item.title)}</h3>
        <div class="card-sub">${subline}</div>
        ${tags ? `<div class="tags">${tags}</div>` : ''}
        ${alerts}
        <div class="card-badges">${badgeChips(item)}</div>
      </article>`;
    })
    .join('');

  el('stage-body').innerHTML = `<div class="grid">${folderCards}${cards}</div>`;
  renderBatchBar();
}

/* ---------------- P12：多选批量条 ---------------- */

function renderBatchBar() {
  const bar = el('batch-bar');
  if (!bar) return;
  const n = S.batch.size;
  bar.hidden = n === 0 || S.view !== 'shelf';
  if (n) el('batch-count').textContent = `已选 ${n} 项`;
}

/** 清空多选并刷新选中态（不重新拉接口） */
function clearBatch(rerender = true) {
  S.batch.clear();
  S.anchor = null;
  if (rerender) {
    document.querySelectorAll('.card.selected').forEach((c) => c.classList.remove('selected'));
    document.querySelectorAll('.tick').forEach((t) => t.setAttribute('aria-pressed', 'false'));
    renderBatchBar();
  }
}

/* ================= 卡片动作 ================= */

/** 打开条目：书 → 阅读器；笔记本 → 笔记本编辑器 */
function openItem(itemId, locator = null) {
  const [kind, ...rest] = itemId.split(':');
  const id = rest.join(':');
  if (kind === 'book') {
    const params = new URLSearchParams({ book: id, page: String(locator?.page ?? 1) });
    if (locator?.annotation_id) params.set('ann', locator.annotation_id);
    window.open(`/web/index.html?${params.toString()}`, '_blank');
  } else {
    window.open(`/web/notebooks.html?id=${encodeURIComponent(id)}`, '_blank');
  }
}

/** 关闭并清理卡片菜单 */
function closeMenu() {
  if (S.menu) {
    S.menu.remove();
    S.menu = null;
  }
}

/** 在卡片「⋯」下方展开操作菜单（条目） */
function openMenu(anchor, item) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  // P12 菜单顺序：打开 / 重命名 / 封面 / 移动 / 置顶 / 归档 / 删除
  const actions = [
    ['打开', () => openItem(item.item_id)],
    ['重命名', () => startRename(item.item_id)],
    ['替换封面…', () => pickCover(item)],
    item.cover_url ? ['移除封面', () => clearCover(item)] : null,
    ['移动到文件夹…', () => openMoveDialog([item.item_id])],
    ['编辑信息…', () => openMeta(item)],
    [item.pinned ? '取消置顶' : '置顶', () => patchItem(item.item_id, { pinned: !item.pinned })],
    [item.archived ? '取消归档' : '归档', () => archiveItem(item, !item.archived)],
    ['sep', null],
    ['删除（进回收站）', () => removeItem(item), 'danger'],
  ].filter(Boolean);
  menu.innerHTML = actions
    .map(([label, , cls]) =>
      label === 'sep' ? '<div class="sep"></div>' : `<button class="${cls ?? ''}">${esc(label)}</button>`,
    )
    .join('');
  menu.querySelectorAll('button').forEach((btn, index) => {
    const action = actions.filter((a) => a[0] !== 'sep')[index];
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeMenu();
      action[1]?.();
    });
  });

  placeMenu(menu, anchor);
}

/** 文件夹卡片的「⋯」菜单 */
function openFolderMenu(anchor, group) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  const actions = [
    ['打开文件夹', () => enterFolder(group.id)],
    ['重命名文件夹', () => startRenameGroup(group)],
    ['sep', null],
    ['删除文件夹…', () => deleteGroupFlow(group.id, group.name, Number(group.item_count ?? 0)), 'danger'],
  ];
  menu.innerHTML = actions
    .map(([label, , cls]) =>
      label === 'sep' ? '<div class="sep"></div>' : `<button class="${cls ?? ''}">${esc(label)}</button>`,
    )
    .join('');
  menu.querySelectorAll('button').forEach((btn, index) => {
    const action = actions.filter((a) => a[0] !== 'sep')[index];
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeMenu();
      action[1]?.();
    });
  });
  placeMenu(menu, anchor);
}

/** 菜单统一挂到 body 并按锚点定位（右对齐、限位防出屏） */
function placeMenu(menu, anchor) {
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth || 148;
  const top = rect.bottom + 4 + window.scrollY;
  const left = Math.min(rect.right - width, window.innerWidth - width - 8);
  menu.style.top = `${top}px`;
  menu.style.left = `${Math.max(8, left)}px`;
  S.menu = menu;
}

/* ================= 元数据编辑 ================= */

function openMeta(item) {
  S.draft = item;
  el('meta-title').textContent = `编辑：${item.title}`;
  el('meta-name').value = item.title ?? '';
  el('meta-group').value = item.group_name ?? item.group ?? '';
  el('meta-tags').value = (item.tags ?? []).join(', ');
  el('meta-pinned').checked = item.pinned === true;
  el('meta-order').value = String(item.order ?? 0);
  el('group-options').innerHTML = S.groups.map((g) => `<option value="${esc(g.name)}"></option>`).join('');
  el('meta-mask').hidden = false;
  el('meta-name').focus();
}

async function saveMeta() {
  if (!S.draft) return;
  const tags = el('meta-tags')
    .value.split(/[,，;；]/)
    .map((t) => t.trim())
    .filter(Boolean);
  const patch = {
    title: el('meta-name').value.trim() || S.draft.title,
    group: el('meta-group').value.trim() || null,
    tags,
    pinned: el('meta-pinned').checked,
    order: Number(el('meta-order').value) || 0,
  };
  try {
    await api(`/library/items/${encodeURIComponent(S.draft.item_id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    el('meta-mask').hidden = true;
    toast('已保存');
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------- 文件夹管理（P7 group_* 的前端入口，语义即文件夹） ---------------- */

/**
 * 文件夹名前端预校验：与后端 normalizeGroupName 同口径（非空、≤40 字）。
 * 后端仍会二次校验，这里只是为了少一次往返与更快的提示。
 */
function normalizeGroupInput(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return { error: '文件夹名不能为空' };
  if (name.length > 40) return { error: `文件夹名最长 40 字（当前 ${name.length}）` };
  return { name };
}

async function createGroupFlow() {
  const input = window.prompt('新建文件夹名称（≤40 字）');
  if (input === null) return;
  const { name, error } = normalizeGroupInput(input);
  if (error) return toast(error, true);
  try {
    const data = await api('/library/groups', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    toast(data.existed ? `文件夹「${name}」已存在，直接复用` : `已新建文件夹「${name}」`);
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

async function renameGroupFlow(groupId, currentName) {
  const input = window.prompt('重命名文件夹（夹内条目自动跟随，无需逐条改）', currentName || '');
  if (input === null) return;
  const { name, error } = normalizeGroupInput(input);
  if (error) return toast(error, true);
  if (name === currentName) return;
  try {
    await api(`/library/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    toast(`文件夹已重命名为「${name}」`);
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

/**
 * 删除文件夹：弹窗二选一 —— 条目退回未分组（mode=unassign）
 * 或先移动到其他文件夹（mode=move&target=<id>）再删。
 * 条目本身与源文件都不会被删除。
 */
function deleteGroupFlow(groupId, groupName, itemCount) {
  if (!S.groups.some((g) => g.id === groupId)) return;
  S.pendingGroup = { id: groupId, name: groupName, count: itemCount };
  el('fdel-title').textContent = `删除文件夹「${groupName}」`;
  el('fdel-hint').textContent = itemCount
    ? `文件夹内 ${itemCount} 个条目不会被删除，请选择它们的去向。`
    : '这是空文件夹，删除后不可恢复（条目与源文件不受影响）。';
  // 目标文件夹候选：排除自身
  const others = S.groups.filter((g) => g.id !== groupId);
  el('fdel-target').innerHTML = others
    .map((g) => `<option value="${esc(g.id)}">${esc(g.name)}（${num(g.item_count ?? 0)}）</option>`)
    .join('');
  const canMove = itemCount > 0 && others.length > 0;
  const moveRadio = document.querySelector('input[name="fdel-mode"][value="move"]');
  if (moveRadio) {
    moveRadio.disabled = !canMove;
    if (!canMove) document.querySelector('input[name="fdel-mode"][value="unassign"]').checked = true;
  }
  document.querySelector('.fdel-opt input[name="fdel-mode"]').checked = true;
  syncFdelMode();
  el('fdel-ok').disabled = false;
  el('fdel-mask').hidden = false;
}

/** 删除文件夹弹窗内：切换「移动到」时启用下拉 */
function syncFdelMode() {
  const mode = document.querySelector('input[name="fdel-mode"]:checked')?.value ?? 'unassign';
  const sel = el('fdel-target');
  if (sel) sel.disabled = mode !== 'move';
}

/** 执行删除文件夹（由弹窗确认按钮触发） */
async function confirmDeleteGroup() {
  const pending = S.pendingGroup;
  if (!pending) return;
  const mode = document.querySelector('input[name="fdel-mode"]:checked')?.value ?? 'unassign';
  const target = el('fdel-target').value;
  if (mode === 'move' && !target) return toast('请选择要移动到的文件夹', true);
  const qs = mode === 'move' ? `?mode=move&target=${encodeURIComponent(target)}` : '?mode=unassign';
  el('fdel-ok').disabled = true;
  try {
    const data = await api(`/library/groups/${encodeURIComponent(pending.id)}${qs}`, { method: 'DELETE' });
    el('fdel-mask').hidden = true;
    S.pendingGroup = null;
    // 当前正停在该文件夹内时，删除后回到根层，否则列表会一直空白
    if (S.group === pending.id) S.group = null;
    toast(data.moved ? `已删除文件夹，${data.moved} 个条目已处理` : '已删除文件夹');
    await refresh();
  } catch (err) {
    el('fdel-ok').disabled = false;
    toast(err.message, true);
  }
}

async function patchItem(itemId, patch) {
  try {
    await api(`/library/items/${encodeURIComponent(itemId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    toast('已更新');
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

async function archiveItem(item, archived) {
  try {
    await api(`/library/items/${encodeURIComponent(item.item_id)}/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ archived }),
    });
    toast(archived ? '已归档（文件原地保留）' : '已取消归档');
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

async function removeItem(item) {
  const ok = window.confirm(`将「${item.title}」移入回收站？\n\n文件会搬到 trash/，可随时还原。`);
  if (!ok) return;
  try {
    const result = await api(`/library/items/${encodeURIComponent(item.item_id)}`, { method: 'DELETE' });
    toast(`已移入回收站：${result.trash_dir ?? ''}`);
    if (S.view === 'trash') await loadTrash();
    else await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ================= P12-1：封面替换 ================= */

/** 封面压缩参数：宽 ≤ 640，优先 webp(0.85)，不支持则回落 jpeg */
const COVER_MAX_WIDTH = 640;

/** 把 File 读成 base64（去掉 data: 前缀）与 mime */
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      const comma = text.indexOf(',');
      resolve({ data: comma >= 0 ? text.slice(comma + 1) : text, mime: file.type || 'image/png' });
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

/**
 * 用 canvas 压缩封面：等比缩到宽 ≤ 640，输出 webp(0.85)；
 * 浏览器不支持 webp 编码时回落 jpeg(0.85)。返回 {data, mime}。
 */
async function compressCover(file) {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return readFileAsBase64(file); // 解不出位图（如 svg）时原样上传，由后端校验
  const scale = Math.min(1, COVER_MAX_WIDTH / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();

  let url = canvas.toDataURL('image/webp', 0.85);
  if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/jpeg', 0.85);
  const comma = url.indexOf(',');
  return { data: url.slice(comma + 1), mime: url.slice(5, url.indexOf(';')) };
}

/** 打开封面选择：记住当前目标条目，交由隐藏 input 处理 */
function pickCover(item) {
  S.coverTarget = item;
  el('cover-input').value = '';
  el('cover-input').click();
}

/** 隐藏 input 选中文件后：压缩 → POST → 刷新 */
async function onCoverChosen(ev) {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  const item = S.coverTarget;
  S.coverTarget = null;
  if (!file || !item) return;
  if (!file.type.startsWith('image/')) return toast('请选择图片文件', true);
  try {
    toast('封面处理中…');
    const payload = await compressCover(file);
    const data = await api(`/library/items/${encodeURIComponent(item.item_id)}/cover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: payload.data, mime: payload.mime }),
    });
    toast('封面已更新');
    await refresh();
    // 局部更新：避免整页重绘后图片缓存问题（url 自带 ?v= 版本戳）
    const card = document.querySelector(`.card[data-item="${CSS.escape(item.item_id)}"]`);
    if (card && data?.url) card.querySelector('.cover')?.replaceWith(coverNode(data.url));
  } catch (err) {
    toast(`封面更新失败：${err.message}`, true);
  }
}

/** 构造带版本戳的封面节点（供局部替换使用） */
function coverNode(url) {
  const wrap = document.createElement('div');
  wrap.className = 'cover';
  const img = document.createElement('img');
  img.src = url;
  img.alt = '';
  img.loading = 'lazy';
  wrap.appendChild(img);
  return wrap;
}

async function clearCover(item) {
  if (!window.confirm(`移除「${item.title}」的封面？`)) return;
  try {
    await api(`/library/items/${encodeURIComponent(item.item_id)}/cover`, { method: 'DELETE' });
    toast('已移除封面');
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ================= P12-2：内联重命名（条目标题 / 文件夹名） ================= */

/**
 * 把元素临时换成 input 进行就地重命名。
 * Enter 或失焦提交，Esc 取消；提交失败则还原原文并 toast。
 */
function inlineEdit(target, current, commit) {
  const original = target.innerHTML;
  const input = document.createElement('input');
  input.className = 'inline-rename';
  input.value = current ?? '';
  input.maxLength = 80;
  target.innerHTML = '';
  target.appendChild(input);
  input.focus();
  input.select();

  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    target.innerHTML = original;
    if (save && value && value !== (current ?? '')) await commit(value);
  };
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') {
      ev.preventDefault();
      finish(true);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (ev) => ev.stopPropagation());
  input.addEventListener('dblclick', (ev) => ev.stopPropagation());
}

/** 重命名条目（菜单入口按 item_id 找当前卡片数据） */
function startRename(itemId) {
  const card = document.querySelector(`.card[data-item="${CSS.escape(itemId)}"]`);
  const titleEl = card?.querySelector('.card-title');
  const item = S.items.find((i) => i.item_id === itemId);
  if (!titleEl || !item) return;
  inlineEdit(titleEl, item.title, async (value) => {
    try {
      await api(`/library/items/${encodeURIComponent(itemId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: value }),
      });
      toast('已重命名');
      await refresh();
    } catch (err) {
      toast(err.message, true);
      await refresh();
    }
  });
}

/** 重命名文件夹（卡片标题内联编辑，走 PATCH /library/groups/:id） */
function startRenameGroup(group) {
  const card = document.querySelector(`.card[data-folder="${CSS.escape(group.id)}"]`);
  const titleEl = card?.querySelector('.card-title');
  if (!titleEl) return;
  inlineEdit(titleEl, group.name, async (value) => {
    const { name, error } = normalizeGroupInput(value);
    if (error) {
      toast(error, true);
      return;
    }
    try {
      await api(`/library/groups/${encodeURIComponent(group.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      toast(`文件夹已重命名为「${name}」`);
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  });
}

/* ================= P12-3：文件夹进入 / 返回 ================= */

/** 进入文件夹视图（stage-title 显示文件夹名，出现返回上级） */
async function enterFolder(groupId) {
  S.group = groupId;
  S.view = 'shelf';
  S.archived = false;
  S.kind = null;
  S.tag = null;
  clearBatch(false);
  await loadShelf();
}

/** 返回上一层（根层书架） */
async function backToRoot() {
  S.group = null;
  S.view = 'shelf';
  clearBatch(false);
  await loadShelf();
}

/* ================= P12-4：批量操作 ================= */

/** 取当前多选（无选择时退回单项） */
function currentSelection(fallbackId) {
  if (S.batch.size) return [...S.batch];
  return fallbackId ? [fallbackId] : [];
}

/** 打开「移动到文件夹」选择器：目标为文件夹时逐条 PATCH group */
async function openMoveDialog(ids) {
  if (!ids.length) return;
  const list = el('move-list');
  el('move-hint').textContent = `将 ${ids.length} 个条目移动到：`;
  const rows = [
    `<button class="pick" data-target=""><span class="pick-name">未分组（根层）</span></button>`,
    ...S.groups.map(
      (g) => `<button class="pick" data-target="${esc(g.id)}">
        <span class="pick-name">${esc(g.name)}</span>
        <span class="pick-n">${num(g.item_count ?? 0)}</span></button>`,
    ),
  ];
  list.innerHTML = rows.join('');
  list.querySelectorAll('button[data-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.target || null;
      el('move-mask').hidden = true;
      await moveItems(ids, target);
    });
  });
  el('move-mask').hidden = false;
}

/** 批量移动：逐条 PATCH group（group 传文件夹名或 null），失败条目汇总提示 */
async function moveItems(ids, groupIdOrName) {
  const folder = groupIdOrName ? S.groups.find((g) => g.id === groupIdOrName) : null;
  const payload = { group: folder?.id ?? groupIdOrName ?? null };
  let ok = 0;
  const failed = [];
  for (const id of ids) {
    try {
      await api(`/library/items/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      ok += 1;
    } catch (err) {
      failed.push(`${id}：${err.message}`);
    }
  }
  clearBatch(false);
  if (failed.length) toast(`${ok} 项已移动，${failed.length} 项失败：${failed[0]}`, true);
  else toast(folder ? `已移动到「${folder.name}」` : '已移回未分组');
  await refresh();
}

/** 批量归档 / 取消归档 */
async function batchArchive(archived) {
  const ids = currentSelection();
  if (!ids.length) return;
  let ok = 0;
  for (const id of ids) {
    try {
      await api(`/library/items/${encodeURIComponent(id)}/archive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived }),
      });
      ok += 1;
    } catch {
      /* 单条失败不阻断整批，末尾统一提示 */
    }
  }
  clearBatch(false);
  toast(`${ok} 项${archived ? '已归档' : '已取消归档'}`);
  await refresh();
}

/** 批量删除（进回收站，可还原） */
async function batchRemove() {
  const ids = currentSelection();
  if (!ids.length) return;
  if (!window.confirm(`将选中的 ${ids.length} 个条目移入回收站？\n\n文件会搬到 trash/，可随时还原。`)) return;
  let ok = 0;
  const failed = [];
  for (const id of ids) {
    try {
      await api(`/library/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
      ok += 1;
    } catch (err) {
      failed.push(`${id}：${err.message}`);
    }
  }
  clearBatch(false);
  toast(failed.length ? `${ok} 项已移入回收站，${failed.length} 项失败` : `${ok} 项已移入回收站`, failed.length > 0);
  await refresh();
}

/** 点击勾选：默认单选开关，Ctrl/Cmd 加选，Shift 范围选 */
function toggleTick(itemId, ev) {
  // Shift 范围选择：以锚点与当前条目在列表中的位置确定区间
  if (ev?.shiftKey && S.anchor) {
    const ids = orderedItemIds();
    const from = ids.indexOf(S.anchor);
    const to = ids.indexOf(itemId);
    if (from >= 0 && to >= 0) {
      const [a, b] = from < to ? [from, to] : [to, from];
      for (let i = a; i <= b; i += 1) S.batch.add(ids[i]);
      paintSelection();
      return;
    }
  }
  if (S.batch.has(itemId)) S.batch.delete(itemId);
  else S.batch.add(itemId);
  S.anchor = itemId;
  paintSelection();
}

/** 当前视图可见条目的稳定顺序（供 Shift 范围选使用） */
function orderedItemIds() {
  return [...document.querySelectorAll('.card[data-item]')].map((c) => c.dataset.item);
}

/** 依据 S.batch 刷新卡片选中态 + 批量条（纯 DOM，不重新渲染） */
function paintSelection() {
  document.querySelectorAll('.card[data-item]').forEach((card) => {
    const on = S.batch.has(card.dataset.item);
    card.classList.toggle('selected', on);
    card.querySelector('.tick')?.setAttribute('aria-pressed', String(on));
  });
  renderBatchBar();
}

/* ================= P12-5：拖拽（排序 + 归组） ================= */

/** 当前视图所属层级：parent 为 group id 或 null */
function currentLayerParent() {
  return S.group ?? null;
}

/**
 * 拖拽开始：记录被拖载荷。
 * - 文件夹卡片 → type='group'，只拖一张（排序用）
 * - 条目卡片   → type='item'，若在选区内则整批拖动；否则只拖这一张（并清空误选）
 */
function onDragStart(ev) {
  const folderEl = ev.target.closest('.card.folder[data-folder]');
  if (folderEl) {
    const gid = folderEl.dataset.folder;
    S.drag = { type: 'group', ids: [gid], groupId: gid };
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', gid);
    folderEl.classList.add('dragging');
    document.body.classList.add('dragging-mode');
    return;
  }
  const card = ev.target.closest('.card[data-item]');
  if (!card) return;
  const itemId = card.dataset.item;
  const ids = S.batch.has(itemId) ? [...S.batch] : [itemId];
  S.drag = { type: 'item', ids };
  ev.dataTransfer.effectAllowed = 'move';
  ev.dataTransfer.setData('text/plain', ids.join('\n'));
  // 让半透明效果作用于整批选中卡片
  ids.forEach((id) => {
    document.querySelector(`.card[data-item="${CSS.escape(id)}"]`)?.classList.add('dragging');
  });
  document.body.classList.add('dragging-mode');
}

/** 清除放置提示线与高亮 */
function clearDropHint() {
  if (S.dropHint) {
    S.dropHint.classList.remove('ins-before', 'ins-after', 'drop-into');
    S.dropHint = null;
  }
  document.querySelectorAll('.side-item.drop-into').forEach((n) => n.classList.remove('drop-into'));
}

function onDragEnd() {
  document.querySelectorAll('.card.dragging').forEach((c) => c.classList.remove('dragging'));
  clearDropHint();
  document.body.classList.remove('dragging-mode');
  S.drag = null;
}

/** 计算卡片前后插入位：以卡片水平中线判断 before / after */
function dropPosition(card, ev) {
  const rect = card.getBoundingClientRect();
  return ev.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
}

/**
 * 主区 dragover：
 * - 条目拖到文件夹卡片 → 整卡高亮「放入」
 * - 文件夹之间 / 条目之间 → 显示前后插入线
 */
function onGridDragOver(ev) {
  if (!S.drag) return;
  const folder = ev.target.closest('.card.folder');
  const card = ev.target.closest('.card[data-item]');
  const target = folder ?? card;
  if (!target) {
    clearDropHint();
    return;
  }
  // 拖文件夹时不能落到自己身上
  if (S.drag.type === 'group' && folder && folder.dataset.folder === S.drag.groupId) {
    clearDropHint();
    return;
  }
  ev.preventDefault();
  ev.dataTransfer.dropEffect = 'move';
  if (S.dropHint && S.dropHint !== target) {
    S.dropHint.classList.remove('ins-before', 'ins-after', 'drop-into');
  }
  // 只有「拖条目」时文件夹才是归组落点；拖文件夹时按位置排序
  if (folder && S.drag.type !== 'group') {
    target.classList.add('drop-into');
    S.dropHint = target;
    return;
  }
  const pos = dropPosition(target, ev);
  target.classList.toggle('ins-before', pos === 'before');
  target.classList.toggle('ins-after', pos === 'after');
  S.dropHint = target;
}

/**
 * 主区 drop：
 * - 拖文件夹 → 文件夹顺序重排
 * - 条目拖到文件夹卡片 → 归组
 * - 条目拖到条目 → 同层排序
 */
async function onGridDrop(ev) {
  if (!S.drag) return;
  const folder = ev.target.closest('.card.folder');
  const card = ev.target.closest('.card[data-item]');
  if (!folder && !card) return;
  ev.preventDefault();
  clearDropHint();

  // 文件夹排序
  if (S.drag.type === 'group') {
    const dragGid = S.drag.groupId;
    if (!folder || folder.dataset.folder === dragGid) {
      onDragEnd();
      return;
    }
    const order = S.groups.map((g) => g.id).filter((id) => id !== dragGid);
    const targetGid = folder.dataset.folder;
    const idx = order.indexOf(targetGid);
    const insertAt = idx < 0 ? order.length : dropPosition(folder, ev) === 'before' ? idx : idx + 1;
    order.splice(insertAt, 0, dragGid);
    onDragEnd();
    await reorderFolders(order);
    return;
  }

  const ids = S.drag.ids;
  if (folder) {
    const groupId = folder.dataset.folder;
    onDragEnd();
    await moveItems(ids, groupId);
    return;
  }

  // 同层排序：以当前层可见条目为序列，剔除被拖条目后插到目标位置
  const targetId = card.dataset.item;
  if (ids.includes(targetId) && ids.length === 1) {
    onDragEnd();
    return; // 拖回自己原位，无需请求
  }
  const pos = dropPosition(card, ev);
  const sequence = orderedItemIds().filter((id) => !ids.includes(id));
  const anchorIndex = sequence.indexOf(targetId);
  const insertAt = anchorIndex < 0 ? sequence.length : pos === 'before' ? anchorIndex : anchorIndex + 1;
  sequence.splice(insertAt, 0, ...ids);

  const parent = currentLayerParent();
  onDragEnd();
  await reorderLayer(sequence, parent);
}

/** 调用 reorder 接口写顺序，并刷新 */
async function reorderLayer(itemIds, parent) {
  try {
    el('stage-count').textContent = '排序中…';
    await api('/library/reorder', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent: parent ?? null, item_ids: itemIds }),
    });
    toast('顺序已保存');
  } catch (err) {
    toast(`排序失败：${err.message}`, true);
  }
  await refresh();
}

/**
 * P12.2：文件夹顺序写盘（根层文件夹卡片拖拽）。
 * groupIds 顺序即目标顺序；失败时提示并回读服务端顺序，避免界面与服务端不一致。
 */
async function reorderFolders(groupIds) {
  try {
    el('stage-count').textContent = '排序中…';
    await api('/library/groups/reorder', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ group_ids: groupIds }),
    });
    toast('文件夹顺序已保存');
  } catch (err) {
    toast(`排序失败：${err.message}`, true);
  }
  await refresh();
}

/** 侧栏 dragover：文件夹行 / 未分组行均可作为落点（仅条目拖拽生效） */
function onSideDragOver(ev) {
  if (!S.drag || S.drag.type === 'group') return;
  const target = ev.target.closest('[data-group], [data-drop-root]');
  if (!target) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = 'move';
  document.querySelectorAll('.side-item.drop-into').forEach((n) => n.classList.remove('drop-into'));
  target.classList.add('drop-into');
}

/** 侧栏 drop：拖到文件夹 = PATCH group；拖到「未分组」= group=null */
async function onSideDrop(ev) {
  if (!S.drag || S.drag.type === 'group') return;
  const target = ev.target.closest('[data-group], [data-drop-root]');
  if (!target) return;
  ev.preventDefault();
  const ids = S.drag.ids;
  const groupId = target.dataset.group ?? null;
  onDragEnd();
  await moveItems(ids, groupId);
}

/* ================= 回收站 ================= */

/**
 * 拉取回收站数据。
 *
 * @param {boolean} [shouldRender=true] 是否重绘主区域。
 *   - true（默认）：同步 S.trash、侧栏计数，并把主区域渲染成回收站列表。
 *     适用于「用户就在回收站视图」以及还原 / 彻底删除 / 视图切换等场景。
 *   - false：只同步 S.trash 与侧栏计数，不触碰主区域标题、计数与列表。
 *     适用于 boot() 首屏预热——首屏主区域由 loadShelf() 负责渲染，
 *     避免首屏「全部条目」tab 高亮却被回收站列表覆盖。
 *
 * 后续若新增「只要计数不要重绘」的场景（如后台轮询、状态栏刷新），
 * 直接传 false 即可，无需再复制一份只取计数的函数。
 */
async function loadTrash(shouldRender = true) {
  const data = await api('/library/trash');
  S.trash = data.entries ?? [];
  el('n-trash').textContent = num(S.trash.length);
  if (shouldRender) renderTrash();
}

function renderTrash() {
  el('stage-title').textContent = '回收站';
  el('stage-count').textContent = `${S.trash.length} 项`;
  if (!S.trash.length) {
    el('stage-body').innerHTML = '<div class="empty"><p>回收站是空的。</p><p>删除条目时默认进入这里，可还原。</p></div>';
    return;
  }
  const rows = S.trash
    .map(
      (t) => `<div class="row" data-trash="${esc(t.item_id)}">
        <div class="row-main">
          <div class="row-title">${esc(t.title)}</div>
          <div class="row-sub">${t.kind === 'book' ? '书' : '笔记本'} · 删除于 ${esc(
            String(t.deleted_at).replace('T', ' ').slice(0, 19),
          )}</div>
        </div>
        <div class="row-acts">
          <button class="chip" data-restore="${esc(t.item_id)}">还原</button>
          <button class="chip danger" data-purge="${esc(t.item_id)}">彻底删除</button>
        </div>
      </div>`,
    )
    .join('');
  el('stage-body').innerHTML = `<div class="rows">${rows}</div>`;
}

async function restoreItem(itemId) {
  try {
    await api(`/library/trash/${encodeURIComponent(itemId)}/restore`, { method: 'POST' });
    toast('已还原');
    await loadTrash();
  } catch (err) {
    toast(err.message, true);
  }
}

async function purgeItem(itemId) {
  const ok = window.confirm('彻底删除后不可恢复（目录会被物理删除）。继续？');
  if (!ok) return;
  try {
    await api(`/library/trash/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
    toast('已彻底删除');
    await loadTrash();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ================= 全局检索 ================= */

async function runSearch(query) {
  S.query = query.trim();
  if (!S.query) {
    await refresh();
    return;
  }
  S.view = 'search';
  renderSide();
  el('stage-title').textContent = `检索：${S.query}`;
  el('stage-count').textContent = '检索中…';
  el('stage-body').innerHTML = '<div class="empty"><p>正在跨书内正文、笔记块、旁批检索…</p></div>';
  try {
    const data = await api(`/library/search?${new URLSearchParams({ q: S.query, limit: '80' }).toString()}`);
    renderSearch(data);
  } catch (err) {
    el('stage-body').innerHTML = `<div class="empty"><p>检索失败：${esc(err.message)}</p></div>`;
  }
}

function renderSearch(data) {
  const hits = data.hits ?? [];
  el('stage-count').textContent = `${hits.length} 条命中`;
  if (!hits.length) {
    el('stage-body').innerHTML = `<div class="empty"><p>没有命中「${esc(S.query)}」。</p><p>可尝试更短的词，或确认书本已生成 textmap。</p></div>`;
    return;
  }

  const sections = [
    ['书内正文', hits.filter((h) => h.locator?.source !== 'annotation' && h.kind === 'book')],
    ['旁批', hits.filter((h) => h.locator?.source === 'annotation')],
    ['笔记本', hits.filter((h) => h.kind === 'notebook')],
  ];

  el('stage-body').innerHTML = sections
    .filter(([, list]) => list.length)
    .map(([title, list]) => {
      const rows = list
        .map((h) => {
          const loc =
            h.locator?.source === 'annotation'
              ? `P${h.locator.page ?? '?'} · 旁批`
              : h.kind === 'book'
                ? `P${h.locator.page ?? '?'}`
                : `块 ${String(h.locator.block_type ?? '')}`;
          return `<div class="hit" data-hit="${esc(h.item_id)}" data-loc='${esc(JSON.stringify(h.locator ?? {}))}'>
            <div class="hit-head">
              <span class="src">${esc(h.kind === 'book' ? '书' : '笔记本')}</span>
              <span>${esc(h.title)}</span>
              <span class="loc">${esc(loc)}</span>
            </div>
            <div class="hit-excerpt">${highlight(h.excerpt ?? '', S.query)}</div>
          </div>`;
        })
        .join('');
      return `<div class="group-title">${esc(title)}（${list.length}）</div><div class="rows">${rows}</div>`;
    })
    .join('');
}

/* ================= 统计 ================= */

async function loadStats() {
  try {
    const data = await api('/library/stats');
    const c = data.counts ?? {};
    el('side-stat').innerHTML = [
      `书 <b>${num(c.books)}</b> · 笔记本 <b>${num(c.notebooks)}</b>`,
      `标注 <b>${num(c.annotations)}</b>（${num(c.annotated_books)} 本有批注）`,
      `笔记块 <b>${num(c.notebook_blocks)}</b> · 引用 <b>${num(c.notebook_refs)}</b>`,
      `文件夹 <b>${num(c.groups)}</b> · 标签 <b>${num((data.detail?.tags ?? []).length)}</b>`,
      `归档 <b>${num(c.archived)}</b> · 回收站 <b>${num(c.trashed)}</b>`,
    ].join('<br>');
  } catch {
    el('side-stat').textContent = '统计不可用';
  }
}

/* ================= 刷新与事件 ================= */

async function refresh() {
  if (S.view === 'trash') {
    await loadTrash();
    return;
  }
  if (S.view === 'search') {
    await runSearch(S.query);
    return;
  }
  await loadShelf();
}

function bindUi() {
  // 视图切换
  document.querySelectorAll('.side-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const view = btn.dataset.view;
      S.kind = btn.dataset.kind ?? null;
      S.archived = btn.dataset.archived === '1';
      S.group = view === 'shelf' ? S.group : null;
      S.tag = view === 'shelf' ? S.tag : null;
      S.query = '';
      el('search-input').value = '';
      S.view = view;
      if (view === 'trash') {
        renderSide();
        await loadTrash();
      } else {
        await loadShelf();
      }
    });
  });

  // 分组 / 标签：事件委托
  el('side-groups').addEventListener('click', async (ev) => {
    // 先处理文件夹管理操作（新建 / 重命名 / 删除），再处理筛选点击
    if (ev.target.closest('[data-group-new]')) return void createGroupFlow();
    const op = ev.target.closest('[data-group-op]');
    if (op) {
      ev.stopPropagation();
      if (op.dataset.groupOp === 'rename') return void renameGroupFlow(op.dataset.gid, op.dataset.gname);
      return void deleteGroupFlow(op.dataset.gid, op.dataset.gname, Number(op.dataset.gcount) || 0);
    }
    const btn = ev.target.closest('[data-group]');
    if (!btn) return;
    S.group = S.group === btn.dataset.group ? null : btn.dataset.group;
    S.archived = false;
    S.view = 'shelf';
    await loadShelf();
  });
  el('side-tags').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-tag]');
    if (!btn) return;
    S.tag = S.tag === btn.dataset.tag ? null : btn.dataset.tag;
    S.view = 'shelf';
    await loadShelf();
  });

  // 卡片：多选 / 文件夹 / 打开 / 菜单
  el('stage-body').addEventListener('click', (ev) => {
    // 勾选控件（多选）
    const tick = ev.target.closest('[data-tick]');
    if (tick) {
      ev.stopPropagation();
      toggleTick(tick.dataset.tick, ev);
      return;
    }
    // 内联重命名输入框内的点击不应冒泡成「打开」
    if (ev.target.closest('.inline-rename')) return;
    const moreFolder = ev.target.closest('[data-more-folder]');
    if (moreFolder) {
      ev.stopPropagation();
      const group = S.groups.find((g) => g.id === moreFolder.dataset.moreFolder);
      if (group) openFolderMenu(moreFolder, group);
      return;
    }
    const more = ev.target.closest('[data-more]');
    if (more) {
      ev.stopPropagation();
      const item = S.items.find((i) => i.item_id === more.dataset.more);
      if (item) openMenu(more, item);
      return;
    }
    const restore = ev.target.closest('[data-restore]');
    if (restore) return void restoreItem(restore.dataset.restore);
    const purge = ev.target.closest('[data-purge]');
    if (purge) return void purgeItem(purge.dataset.purge);
    const hit = ev.target.closest('[data-hit]');
    if (hit) {
      let locator = {};
      try {
        locator = JSON.parse(hit.dataset.loc ?? '{}');
      } catch {
        locator = {};
      }
      return void openItem(hit.dataset.hit, locator);
    }
    const folder = ev.target.closest('.card.folder');
    if (folder) {
      // 文件夹卡片：单击进入（双击/菜单重命名）
      return void enterFolder(folder.dataset.folder);
    }
    const card = ev.target.closest('.card[data-item]');
    if (!card) return;
    // Ctrl / Cmd 点击 = 加选，不打开
    if (ev.ctrlKey || ev.metaKey) {
      toggleTick(card.dataset.item, ev);
      return;
    }
    openItem(card.dataset.item);
  });

  // 双击标题：就地重命名（条目 / 文件夹）
  el('stage-body').addEventListener('dblclick', (ev) => {
    if (ev.target.closest('.card-title')) {
      ev.preventDefault();
      const itemCard = ev.target.closest('.card[data-item]');
      if (itemCard) return void startRename(itemCard.dataset.item);
      const folderCardEl = ev.target.closest('.card.folder');
      if (folderCardEl) {
        const group = S.groups.find((g) => g.id === folderCardEl.dataset.folder);
        if (group) startRenameGroup(group);
      }
    }
  });

  // 拖拽：排序 + 拖入文件夹归组
  el('stage-body').addEventListener('dragstart', onDragStart);
  el('stage-body').addEventListener('dragend', onDragEnd);
  el('stage-body').addEventListener('dragover', onGridDragOver);
  el('stage-body').addEventListener('drop', onGridDrop);
  // 侧栏文件夹 / 未分组行：拖入即归组
  el('side-groups').addEventListener('dragover', onSideDragOver);
  el('side-groups').addEventListener('drop', onSideDrop);

  // 返回上级 / 新建文件夹
  el('btn-back').addEventListener('click', backToRoot);
  el('btn-new-folder').addEventListener('click', () => createGroupFlow());

  // 批量操作条
  el('btn-move').addEventListener('click', () => openMoveDialog(currentSelection()));
  el('btn-archive').addEventListener('click', () => batchArchive(!S.archived));
  el('btn-delete').addEventListener('click', batchRemove);
  el('btn-clear').addEventListener('click', () => clearBatch());

  // 封面：隐藏 input
  el('cover-input').addEventListener('change', onCoverChosen);
  // 移动到文件夹弹窗
  el('move-cancel').addEventListener('click', () => {
    el('move-mask').hidden = true;
  });
  el('move-mask').addEventListener('click', (ev) => {
    if (ev.target === el('move-mask')) el('move-mask').hidden = true;
  });
  // 删除文件夹弹窗
  document.querySelectorAll('input[name="fdel-mode"]').forEach((r) => r.addEventListener('change', syncFdelMode));
  el('fdel-ok').addEventListener('click', confirmDeleteGroup);
  el('fdel-cancel').addEventListener('click', () => {
    el('fdel-mask').hidden = true;
    S.pendingGroup = null;
  });
  el('fdel-mask').addEventListener('click', (ev) => {
    if (ev.target === el('fdel-mask')) {
      el('fdel-mask').hidden = true;
      S.pendingGroup = null;
    }
  });

  // 元数据模态
  el('meta-save').addEventListener('click', saveMeta);
  el('meta-cancel').addEventListener('click', () => {
    el('meta-mask').hidden = true;
    S.draft = null;
  });
  el('meta-mask').addEventListener('click', (ev) => {
    if (ev.target === el('meta-mask')) {
      el('meta-mask').hidden = true;
      S.draft = null;
    }
  });

  // 检索
  el('search-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    runSearch(el('search-input').value);
  });
  el('search-clear').addEventListener('click', async () => {
    el('search-input').value = '';
    S.query = '';
    S.view = 'shelf';
    await loadShelf();
  });

  // 刷新 / 同步索引
  el('btn-refresh').addEventListener('click', () => refresh().catch((e) => toast(e.message, true)));
  el('btn-sync').addEventListener('click', async () => {
    try {
      const r = await api('/library/sync', { method: 'POST' });
      toast(`索引已同步：新增 ${r.added ?? 0} 条（共 ${r.total_sources ?? 0} 源）`);
      await refresh();
      await loadStats();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // 导入 PDF（P14：领号 → XHR 上传带百分比 → WS 推 OCR 逐页进度）
  el('btn-import').addEventListener('click', () => el('file-input').click());
  el('file-input').addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files ?? []);
    ev.target.value = '';
    if (!files.length) return;
    const useOcr = Boolean(el('import-ocr')?.checked);
    if (useOcr && files.length > 1) toast('OCR 逐页识别较慢，多本将串行处理，进度见顶部进度卡');
    // 串行导入：daemon 的 OCR 内部已按页并发，多本并行只会互相抢 CPU 且进度难读
    for (const file of files) {
      await importOne(file, useOcr);
    }
    await api('/library/sync', { method: 'POST' }).catch(() => null);
    await refresh();
    await loadStats();
  });

  // 点击空白处收起卡片菜单
  document.addEventListener('click', (ev) => {
    if (S.menu && !S.menu.contains(ev.target)) closeMenu();
  });
  // ---- 全局 Esc：清空多选（P12 规格承诺项，此前仅行内重命名可用 Esc） ----
  // 优先级约定（自上而下，命中即止）：
  //   ① 焦点在行内重命名输入框（.inline-rename）内：不拦截，交由 inlineEdit() 自带的 keydown 处理。
  //      该输入框已 stopPropagation，正常不会冒泡到这里；此处仍显式兜底，避免日后改监听类型
  //      或去掉 stopPropagation 时把「取消重命名」误升级成「清空多选」。
  //   ② 否则若存在选中项（S.batch 非空）：清空选中、移除卡片 selected 态并隐藏批量条，
  //      直接复用 clearBatch()，不重复实现选择态清理逻辑。
  //   ③ 其余情况：不做任何动作。
  // 与既有 Esc 的兼容：本监听不调用 preventDefault / stopPropagation，且注册在下方
  // 「关菜单 / 关遮罩」监听之前——清空多选先发生，菜单与删除确认遮罩的既有 Esc 行为照常执行，
  // 搜索框（无 Esc 绑定）也不受影响。
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (ev.target instanceof Element && ev.target.closest('.inline-rename')) return;
    if (S.batch.size === 0) return;
    clearBatch();
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeMenu();
      if (!el('meta-mask').hidden) {
        el('meta-mask').hidden = true;
        S.draft = null;
      }
    }
  });

  // WebSocket：Agent 侧改动后实时刷新（节流 400ms）
  connectWs();
  // P14：补齐页面刷新前就在跑的导入（不 await，避免拖慢书架首屏）
  loadActiveImports();
}

let wsTimer = null;
function scheduleRefresh() {
  if (wsTimer) return;
  wsTimer = setTimeout(() => {
    wsTimer = null;
    refresh().catch(() => null);
    loadStats().catch(() => null);
  }, 400);
}

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  let ws;
  try {
    ws = new WebSocket(`${proto}://${location.host}/ws`);
  } catch {
    return;
  }
  const conn = el('conn');
  ws.addEventListener('open', () => {
    conn.dataset.on = '1';
    el('conn-text').textContent = '已连接';
  });
  ws.addEventListener('close', () => {
    conn.dataset.on = '0';
    el('conn-text').textContent = '重连中…';
    setTimeout(connectWs, 2000);
  });
  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    const event = String(msg?.event ?? msg?.type ?? '');
    // P14：导入进度高频推送（节流 200ms），只更新对应卡片，不触发整页刷新
    if (event === 'import.progress') {
      applyImportJob(msg?.data);
      return;
    }
    if (event.startsWith('library.') || event === 'book.imported' || event.startsWith('notebook.')) {
      scheduleRefresh();
    }
  });
}

/* ================= 启动 ================= */

async function boot() {
  bindUi();
  try {
    await loadShelf();
    // 首屏只预热回收站计数与 S.trash，不重绘主区域：
    // 首屏默认视图是「全部条目」，主区域必须保持 loadShelf() 的渲染结果。
    await loadTrash(false).catch(() => null);
    await loadStats();
  } catch (err) {
    el('stage-body').innerHTML = `<div class="empty"><p>加载失败：${esc(err.message)}</p><p>请确认 Daemon 已启动（npm run daemon）。</p></div>`;
    toast(err.message, true);
  }
}

boot();
