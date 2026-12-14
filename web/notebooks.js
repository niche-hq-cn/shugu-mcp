/**
 * 书蛊 · 独立笔记本前端（P6）
 *
 * 职责边界：
 * - 本文件只管页面（列表/保存/导出/引用抽屉），编辑器全部委托 /web/vendor/notebook-editor.js；
 * - 真源永远是 daemon（notebooks/<id>/notebook.json），前端不缓存为权威；
 * - 引用块只存指针，保存后必须重新拿服务端快照（refs），否则卡片会显示旧/失效。
 */
(() => {
  const el = (id) => document.getElementById(id);

  const S = {
    list: [],
    currentId: null,
    notebook: null,
    refs: {},
    editor: null,
    dirty: false,
    saving: false,
    saveTimer: null,
    books: [],
    refBookId: '',
    refKind: 'annotation',
    refItems: [],
  };

  const STATUS = { idle: '未打开', saved: '已保存', dirty: '未保存', saving: '保存中…' };

  /* ---------------- 基础 ---------------- */

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data || data.ok === false) {
      const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return data;
  }

  let toastTimer = null;
  /**
   * 底部提示条（P6 遗留②修复）
   *
   * kind 明确三档：'info'（默认，中性）/ 'warn'（黄色，非阻断提醒）/ 'error'（红色，真失败）。
   * 历史实现只有 `isError` 布尔：保存成功后的「引用已失效 / 块数超限」这类**非阻断提醒**
   * 也被涂成红色 error 样式，语义与视觉不一致（且用户会误以为保存失败）。
   * 为兼容存量调用，仍接受 boolean（true→error / false→info），新代码一律传字符串级别。
   */
  function toast(msg, kind = 'info') {
    const level = typeof kind === 'boolean' ? (kind ? 'error' : 'info') : kind;
    const t = el('nb-toast');
    t.textContent = msg;
    t.classList.toggle('is-warn', level === 'warn');
    t.classList.toggle('is-error', level === 'error');
    t.hidden = false;
    clearTimeout(toastTimer);
    // 驻留时长按级别：真错误留久一点，提醒次之，普通反馈最短
    toastTimer = setTimeout(
      () => {
        t.hidden = true;
      },
      level === 'error' ? 4200 : level === 'warn' ? 3400 : 2400,
    );
  }

  function setStatus(kind) {
    const s = el('nb-status');
    s.textContent = STATUS[kind] || kind;
    s.classList.toggle('is-dirty', kind === 'dirty');
    s.classList.toggle('is-ok', kind === 'saved');
    s.classList.toggle('is-error', kind === 'error');
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /* ---------------- 列表 ---------------- */

  async function loadList() {
    try {
      const data = await api('GET', '/notebooks');
      S.list = data.notebooks || [];
    } catch (err) {
      toast(`列表加载失败：${err.message}`, true);
      S.list = [];
    }
    renderList();
  }

  function renderList() {
    const ul = el('nb-items');
    ul.innerHTML = '';
    el('nb-count').textContent = String(S.list.length);
    el('nb-list-empty').hidden = S.list.length > 0;
    for (const nb of S.list) {
      const li = document.createElement('li');
      if (nb.id === S.currentId) li.classList.add('is-active');
      li.dataset.id = nb.id;
      li.innerHTML = `<div class="nb-item-title">${esc(nb.title || '（无标题）')}</div>
        <div class="nb-item-meta">${nb.block_count} 块 · ${nb.ref_count} 引用 · ${esc(fmtTime(nb.updated_at))}</div>`;
      li.addEventListener('click', () => openNotebook(nb.id));
      ul.appendChild(li);
    }
  }

  /* ---------------- 编辑器 ---------------- */

  function ensureEditor() {
    if (S.editor) return S.editor;
    const NS = window.ShuguNotebook;
    if (!NS || typeof NS.createNotebookEditor !== 'function') {
      toast('编辑器脚本未加载（/web/vendor/notebook-editor.js 缺失，先跑 npm run build:web）', true);
      return null;
    }
    S.editor = NS.createNotebookEditor({
      element: el('nb-editor'),
      blocks: [],
      refs: {},
      onJump: handleJump,
      onUpdate: markDirty,
    });
    return S.editor;
  }

  function markDirty() {
    if (!S.currentId) return;
    S.dirty = true;
    setStatus('dirty');
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(() => {
      save({ silent: true });
    }, 2200);
  }

  async function openNotebook(id) {
    if (S.dirty && S.currentId && S.currentId !== id) {
      await save({ silent: true });
    }
    const ed = ensureEditor();
    if (!ed) return;
    try {
      const data = await api('GET', `/notebooks/${encodeURIComponent(id)}`);
      const nb = data.notebook;
      S.currentId = nb.id;
      S.notebook = nb;
      S.refs = nb.refs || {};
      ed.load(nb.blocks || [], S.refs);
      el('nb-title').value = nb.title || '';
      el('nb-title').disabled = false;
      el('nb-save').disabled = false;
      el('nb-export').disabled = false;
      el('nb-editor').hidden = false;
      el('nb-empty').hidden = true;
      S.dirty = false;
      setStatus('saved');
      renderList();
      const invalid = (nb.invalid_refs || []).length;
      // 失效引用是「提醒」不是「打开失败」：降级为 warn，别再涂红
      if (invalid) toast(`本笔记有 ${invalid} 个引用已失效（源已删除），导出时会保留占位`, 'warn');
    } catch (err) {
      toast(`打开失败：${err.message}`, true);
    }
  }

  async function createNotebook() {
    const template = el('nb-template').value;
    const stamp = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const title =
      {
        outline: '考点提纲',
        mistakes: '错题本',
        compare: '易混对比',
        '': '未命名笔记',
      }[template] || '未命名笔记';
    try {
      const data = await api('POST', '/notebooks', {
        title: `${title} ${stamp.getMonth() + 1}-${p(stamp.getDate())}`,
        template: template || null,
      });
      await loadList();
      await openNotebook(data.notebook.id);
      el('nb-title').focus();
      el('nb-title').select();
    } catch (err) {
      toast(`新建失败：${err.message}`, true);
    }
  }

  async function save({ silent = false } = {}) {
    if (!S.currentId || !S.editor || S.saving) return;
    S.saving = true;
    setStatus('saving');
    try {
      const blocks = S.editor.getBlocks();
      const data = await api('PATCH', `/notebooks/${encodeURIComponent(S.currentId)}`, {
        title: el('nb-title').value.trim() || S.notebook?.title || '未命名笔记',
        blocks,
      });
      const nb = data.notebook || {};
      S.notebook = { ...(S.notebook || {}), ...nb };
      // 服务端快照才是权威：保存后用它刷新卡片（新插入的引用块此时才拿到正式 label/text）
      if (nb.refs) {
        S.refs = nb.refs;
      } else {
        const fresh = await api('GET', `/notebooks/${encodeURIComponent(S.currentId)}`);
        S.notebook = fresh.notebook;
        S.refs = fresh.notebook.refs || {};
      }
      S.editor.setRefs(S.refs);
      S.dirty = false;
      setStatus('saved');
      await loadList();
      // 保存结果与 warnings 合并成**一条**提示：
      // 旧实现先 toast('已保存') 再用 isError=true 弹 warnings，后一条直接把前一条覆盖掉，
      // 用户只看到一片红色提示，误判「保存失败」——语义与样式双重不一致。
      const warn = (data.warnings || []).filter(Boolean);
      if (warn.length) {
        const more = warn.length > 1 ? `（共 ${warn.length} 条）` : '';
        toast(`${silent ? '保存提示' : '已保存'}${more}：${warn[0]}`, 'warn');
      } else if (!silent) {
        toast('已保存到本地');
      }
    } catch (err) {
      setStatus('error');
      toast(`保存失败：${err.message}`, true);
    } finally {
      S.saving = false;
    }
  }

  async function exportMarkdown() {
    if (!S.currentId) return;
    if (S.dirty) await save({ silent: true });
    try {
      const data = await api('GET', `/notebooks/${encodeURIComponent(S.currentId)}/export`);
      const blob = new Blob([data.markdown || ''], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${S.currentId}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast(`已导出：${data.path || ''}（引用 ${data.ref_count ?? 0} 处，失效 ${data.invalid_ref_count ?? 0}）`);
    } catch (err) {
      toast(`导出失败：${err.message}`, true);
    }
  }

  /* ---------------- 工具栏 ---------------- */

  const CMDS = {
    h1: (c) => c.toggleHeading({ level: 1 }),
    h2: (c) => c.toggleHeading({ level: 2 }),
    h3: (c) => c.toggleHeading({ level: 3 }),
    p: (c) => c.setParagraph(),
    bullet: (c) => c.toggleBulletList(),
    ordered: (c) => c.toggleOrderedList(),
    task: (c) => c.toggleTaskList(),
    quote: (c) => c.toggleBlockquote(),
    code: (c) => c.toggleCodeBlock(),
    bold: (c) => c.toggleBold(),
    italic: (c) => c.toggleItalic(),
    strike: (c) => c.toggleStrike(),
  };

  function bindToolbar() {
    el('nb-toolbar').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-cmd]');
      if (!btn) return;
      const cmd = btn.dataset.cmd;
      if (cmd === 'ref') {
        toggleRefPanel(true);
        return;
      }
      if (!S.editor) return;
      const chain = S.editor.editor.chain().focus();
      CMDS[cmd]?.(chain)?.run();
    });
  }

  /* ---------------- 引用抽屉 ---------------- */

  async function toggleRefPanel(open) {
    const panel = el('ref-panel');
    const willOpen = open ?? panel.hidden;
    panel.hidden = !willOpen;
    if (!willOpen) return;
    if (!S.books.length) await loadBooks();
    await loadRefItems();
  }

  async function loadBooks() {
    try {
      const data = await api('GET', '/books');
      S.books = data.books || [];
    } catch (err) {
      toast(`课本列表加载失败：${err.message}`, true);
      S.books = [];
    }
    const sel = el('ref-book');
    sel.innerHTML = '';
    for (const b of S.books) {
      const opt = document.createElement('option');
      opt.value = String(b.book_id || b.id || '');
      opt.textContent = b.title || opt.value;
      sel.appendChild(opt);
    }
    S.refBookId = sel.value || '';
    sel.onchange = () => {
      S.refBookId = sel.value;
      loadRefItems();
    };
    el('ref-kind').onchange = () => {
      S.refKind = el('ref-kind').value;
      loadRefItems();
    };
    el('ref-search').oninput = () => renderRefItems();
  }

  async function loadRefItems() {
    S.refItems = [];
    if (!S.refBookId) {
      renderRefItems();
      return;
    }
    try {
      if (S.refKind === 'annotation') {
        const data = await api('GET', `/books/${encodeURIComponent(S.refBookId)}/annotations`);
        const raw = data.annotations?.annotations || data.annotations || [];
        S.refItems = (Array.isArray(raw) ? raw : []).map((a) => ({
          id: a.id,
          kind: 'annotation',
          page: a.anchor?.page ?? 0,
          mode: a.mode,
          type: a.type,
          text: [a.anchor?.quote, a.note].filter(Boolean).join('\n'),
        }));
      } else {
        const data = await api('GET', `/books/${encodeURIComponent(S.refBookId)}/sheets`);
        const raw = data.sheets?.sheets || data.sheets || [];
        S.refItems = (Array.isArray(raw) ? raw : []).map((s) => ({
          id: s.id,
          kind: 'sheet',
          page: s.page ?? 0,
          template: s.template,
          title: s.title || '',
          text: (s.blocks || [])
            .map((b) => b.content || (Array.isArray(b.items) ? b.items.map((i) => (typeof i === 'string' ? i : i?.text)).join('；') : ''))
            .filter(Boolean)
            .join('\n'),
        }));
      }
    } catch (err) {
      toast(`引用源加载失败：${err.message}`, true);
    }
    renderRefItems();
  }

  const MODE_LABEL = { 'self-study': '自学', lecture: '听课', exam: '真题', supplement: '补充' };

  function renderRefItems() {
    const ul = el('ref-items');
    ul.innerHTML = '';
    const kw = el('ref-search').value.trim().toLowerCase();
    const items = S.refItems.filter((it) => {
      if (!kw) return true;
      return `${it.text || ''} ${it.title || ''} P${it.page}`.toLowerCase().includes(kw);
    });
    el('ref-hint').textContent = items.length
      ? `共 ${items.length} 条，点一条插入到光标处`
      : '这本书没有可引用的条目';
    for (const it of items) {
      const li = document.createElement('li');
      const meta =
        it.kind === 'annotation'
          ? `P${it.page} · ${MODE_LABEL[it.mode] || it.mode || ''} · ${it.type || ''}`
          : `P${it.page} · 活页纸${it.title ? ' · ' + it.title : ''}`;
      li.innerHTML = `<div class="ref-item-meta">${esc(meta)}</div>
        <div class="ref-item-text">${esc(it.text || '（无正文）')}</div>`;
      li.addEventListener('click', () => insertRef(it));
      ul.appendChild(li);
    }
  }

  function insertRef(it) {
    if (!S.editor) return;
    const book = S.books.find((b) => String(b.book_id || b.id) === S.refBookId);
    const preview = {
      label: it.kind === 'annotation' ? `P${it.page} · ${MODE_LABEL[it.mode] || it.mode || '标注'}` : `P${it.page} · 活页纸`,
      title: book?.title || '',
      text: it.text || '',
      jump:
        it.kind === 'annotation'
          ? { book_id: S.refBookId, page: it.page, annotation_id: it.id }
          : { book_id: S.refBookId, page: it.page, sheet_id: it.id },
    };
    S.editor.insertRef(it.kind, it.id, preview);
    toggleRefPanel(false);
    markDirty();
    toast('已插入引用块（保存后与源保持同步）');
  }

  function handleJump(jump) {
    if (!jump || !jump.book_id) return;
    const q = new URLSearchParams({ book: String(jump.book_id), page: String(jump.page || 1) });
    if (jump.annotation_id) q.set('ann', String(jump.annotation_id));
    if (jump.sheet_id) q.set('sheet', String(jump.sheet_id));
    if (jump.block_id) q.set('block', String(jump.block_id));
    window.open(`/web/index.html?${q.toString()}`, '_blank');
  }

  /* ---------------- 启动 ---------------- */

  function boot() {
    bindToolbar();
    el('nb-create').addEventListener('click', createNotebook);
    el('nb-save').addEventListener('click', () => save());
    el('nb-export').addEventListener('click', exportMarkdown);
    el('nb-title').addEventListener('input', () => {
      if (S.currentId) markDirty();
    });
    el('ref-close').addEventListener('click', () => toggleRefPanel(false));
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save();
      }
      if (e.key === 'Escape' && !el('ref-panel').hidden) toggleRefPanel(false);
    });
    loadList().then(() => {
      const wanted = new URLSearchParams(location.search).get('id');
      if (wanted) openNotebook(wanted);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
