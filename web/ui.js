/* ============================================================================
 * 书蛊 · 前端共享交互层（DS v2 / ui.js）
 * ----------------------------------------------------------------------------
 * 目标：把「三个页面各写一遍」的小交互收敛到一个零依赖、可直接 <script defer>
 *       引入的脚本里，避免每页重复实现，也方便后端只改一处。
 *
 * 提供的能力（全部为「有则增强、无则跳过」的渐进增强）：
 *   1) 顶栏滚动加深        —— 任一滚动容器滚动后给 .topbar / .nb-topbar 写
 *                            data-scrolled="1"
 *   2) 悬浮提示            —— 给任意元素加 data-tip="文案"，鼠标/键盘聚焦出现
 *   3) 轻提示 toast        —— ShuguUI.toast('已保存')
 *   4) 快捷键面板          —— 带 data-shortcut-open 的元素点击打开；按 ? 亦可
 *   5) 入场浮现            —— .ds-reveal 元素进入视口后写 data-revealed="1"
 *   6) 翻页闪动            —— ShuguUI.flashPageTurn(el)
 *   7) 复制到剪贴板        —— ShuguUI.copy(text)
 *
 * 约定：
 *   - 不读写业务状态，不接管任何已有事件，不改变 DOM 结构；
 *   - 所有 API 挂在 window.ShuguUI 上，业务脚本可自由调用；
 *   - 重复引入不会重复绑定（内部有守卫）。
 * ========================================================================== */

(function () {
  'use strict';

  if (window.__shuguUI__) return;
  window.__shuguUI__ = true;

  /* ------------------------------------------------------------------ *
   * 0. 小工具
   * ------------------------------------------------------------------ */

  const $ = (sel, root) => (root || document).querySelector(sel);

  function on(target, type, handler, opts) {
    if (!target) return;
    target.addEventListener(type, handler, opts);
  }

  function isTyping(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  }

  /* ------------------------------------------------------------------ *
   * 1. 顶栏滚动加深
   *    页面主体是 overflow:hidden + 内部滚动，故用 capture 监听全局 scroll
   * ------------------------------------------------------------------ */

  function initScrollState() {
    const bars = Array.from(document.querySelectorAll('.topbar, .nb-topbar'));
    if (!bars.length) return;

    let ticking = false;

    function apply() {
      ticking = false;
      let scrolled = window.scrollY > 4;
      if (!scrolled) {
        // 检查任一可滚动容器
        const nodes = document.querySelectorAll('.stage, .rail, .shelf, .main, .list, .nb-list');
        for (const n of nodes) {
          if (n.scrollTop > 4) {
            scrolled = true;
            break;
          }
        }
      }
      for (const bar of bars) bar.setAttribute('data-scrolled', scrolled ? '1' : '0');
    }

    function schedule() {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(apply);
    }

    on(window, 'scroll', schedule, { passive: true, capture: true });
    apply();
  }

  /* ------------------------------------------------------------------ *
   * 2. 悬浮提示（data-tip）
   * ------------------------------------------------------------------ */

  function initTooltip() {
    let tip = null;
    let current = null;
    let showTimer = 0;

    function ensure() {
      if (tip) return tip;
      tip = document.createElement('div');
      tip.className = 'ds-tip';
      tip.setAttribute('role', 'tooltip');
      document.body.appendChild(tip);
      return tip;
    }

    function place(anchor) {
      const el = ensure();
      const text = anchor.getAttribute('data-tip');
      if (!text) return hide();
      el.textContent = text;
      el.setAttribute('data-show', '0');

      const r = anchor.getBoundingClientRect();
      const tr = el.getBoundingClientRect();
      let top = r.top - tr.height - 8;
      let left = r.left + r.width / 2 - tr.width / 2;

      if (top < 6) top = r.bottom + 8; // 上方空间不足则翻到下方
      left = Math.max(8, Math.min(left, window.innerWidth - tr.width - 8));

      el.style.top = `${Math.round(top)}px`;
      el.style.left = `${Math.round(left)}px`;
      el.setAttribute('data-show', '1');
    }

    function hide() {
      window.clearTimeout(showTimer);
      current = null;
      if (tip) tip.setAttribute('data-show', '0');
    }

    on(
      document,
      'pointerover',
      (e) => {
        const anchor = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
        if (!anchor || anchor === current) return;
        current = anchor;
        window.clearTimeout(showTimer);
        showTimer = window.setTimeout(() => place(anchor), 260);
      },
      true,
    );

    on(
      document,
      'pointerout',
      (e) => {
        const anchor = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
        if (anchor && anchor === current) hide();
      },
      true,
    );

    on(document, 'focusin', (e) => {
      const anchor = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
      if (anchor) {
        current = anchor;
        place(anchor);
      }
    });

    on(document, 'focusout', hide);
    on(document, 'pointerdown', hide, true);
    on(window, 'scroll', hide, { passive: true, capture: true });
    on(window, 'resize', hide, { passive: true });
  }

  /* ------------------------------------------------------------------ *
   * 3. 轻提示
   * ------------------------------------------------------------------ */

  let toastHost = null;

  function toast(message, opts) {
    if (!message) return;
    const duration = (opts && opts.duration) || 1800;
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.className = 'ds-toast-host';
      document.body.appendChild(toastHost);
    }
    const node = document.createElement('div');
    node.className = 'ds-toast';
    node.setAttribute('role', 'status');
    node.textContent = String(message);
    toastHost.appendChild(node);

    window.setTimeout(() => {
      node.setAttribute('data-leaving', '1');
      window.setTimeout(() => node.remove(), 220);
    }, duration);
  }

  /* ------------------------------------------------------------------ *
   * 4. 快捷键面板
   * ------------------------------------------------------------------ */

  const DEFAULT_SHORTCUTS = [
    ['上一页 / 下一页', ['←', '→']],
    ['翻到首页 / 末页', ['Ctrl', '←/→']],
    ['放大 / 缩小', ['+', '−']],
    ['适应宽度 / 整页', ['W', 'F']],
    ['新建批注', ['N']],
    ['收起 / 展开批注栏', ['R']],
    ['抽出 / 收回活页纸', ['S']],
    ['打开书架', ['L']],
    ['本面板', ['?']],
  ];

  let sheetNode = null;

  function closeShortcuts() {
    if (!sheetNode) return;
    sheetNode.remove();
    sheetNode = null;
    document.removeEventListener('keydown', onSheetKey, true);
  }

  function onSheetKey(e) {
    if (e.key === 'Escape') closeShortcuts();
  }

  function openShortcuts(list) {
    closeShortcuts();
    const items = Array.isArray(list) && list.length ? list : DEFAULT_SHORTCUTS;

    const mask = document.createElement('div');
    mask.className = 'ds-sheet-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.setAttribute('aria-label', '快捷键');

    const sheet = document.createElement('div');
    sheet.className = 'ds-sheet';

    const title = document.createElement('h3');
    title.textContent = '快捷键';
    sheet.appendChild(title);

    const dl = document.createElement('dl');
    for (const [label, keys] of items) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      for (const k of keys) {
        const kbd = document.createElement('span');
        kbd.className = 'ds-kbd';
        kbd.textContent = k;
        dd.appendChild(kbd);
      }
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    sheet.appendChild(dl);
    mask.appendChild(sheet);
    document.body.appendChild(mask);
    sheetNode = mask;

    mask.addEventListener('click', (e) => {
      if (e.target === mask) closeShortcuts();
    });
    document.addEventListener('keydown', onSheetKey, true);
    sheet.focus?.();
  }

  function initShortcuts() {
    on(document, 'click', (e) => {
      const trigger = e.target instanceof Element ? e.target.closest('[data-shortcut-open]') : null;
      if (!trigger) return;
      e.preventDefault();
      openShortcuts();
    });

    on(document, 'keydown', (e) => {
      if (e.key === '?' && !isTyping(e.target)) {
        e.preventDefault();
        openShortcuts();
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * 5. 入场浮现
   * ------------------------------------------------------------------ */

  function observeReveal(root) {
    const nodes = (root || document).querySelectorAll('.ds-reveal:not([data-revealed])');
    if (!nodes.length) return;

    if (!('IntersectionObserver' in window)) {
      nodes.forEach((n) => n.setAttribute('data-revealed', '1'));
      return;
    }

    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.setAttribute('data-revealed', '1');
          io.unobserve(entry.target);
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.08 },
    );

    nodes.forEach((n) => io.observe(n));
  }

  /* ------------------------------------------------------------------ *
   * 6. 翻页闪动
   * ------------------------------------------------------------------ */

  function flashPageTurn(el) {
    const node = typeof el === 'string' ? $(el) : el;
    if (!node) return;
    node.classList.remove('page-turn');
    // 强制回流以重启动画
    void node.offsetWidth;
    node.classList.add('page-turn');
  }

  /* ------------------------------------------------------------------ *
   * 7. 复制
   * ------------------------------------------------------------------ */

  function copy(text) {
    if (!text) return Promise.resolve(false);
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard
        .writeText(String(text))
        .then(() => true)
        .catch(() => false);
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Promise.resolve(ok);
    } catch {
      return Promise.resolve(false);
    }
  }

  /* ------------------------------------------------------------------ *
   * 8. 启动
   * ------------------------------------------------------------------ */

  function boot() {
    initScrollState();
    initTooltip();
    initShortcuts();
    observeReveal(document);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  window.ShuguUI = {
    toast,
    copy,
    flashPageTurn,
    openShortcuts,
    closeShortcuts,
    observeReveal,
    version: '2.0.0',
  };
})();
