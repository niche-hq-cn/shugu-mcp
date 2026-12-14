/**
 * 书蛊 · 快捷标注预设（Quick Mark）
 * ------------------------------------------------------------------
 * 为什么需要：划选后要在工具条上逐个点「种类 → 颜色 → 形状 → 大小 → 落点」，
 * 一次标注 4~5 次点击，读文献时非常打断。本模块把「一整套样式」做成预设，
 * Shift+拖选/Shift+双击 或 数字键 1-9 一次到位。
 *
 * 数据模型（前端私有，localStorage 持久化，不写入 daemon）：
 *   QuickPreset  { id, name, hotkey, type, style{color,shape,size}, level }
 *   QuickProfile { presets: QuickPreset[]（≤9）, activeId }
 *
 * 红线：
 *  1. 预设只决定「新建标注的样式」，绝不改动已有标注；
 *  2. color/shape/size 必须落在 daemon/src/dotstyle.ts 的枚举内，否则后端 422；
 *  3. level 只对 type='dot' 生效（后端对非 dot 带 level 直接拒绝），
 *     且 level 由 size 按 LEVEL_FROM_SIZE 派生，与现有打点语义保持一致。
 */

export const QUICK_KEY = 'shugu.quickProfile';
export const MAX_PRESETS = 9;

/** 与 daemon/src/dotstyle.ts、reader.js 保持同一套色板 */
export const COLOR_HEX = {
  deepblue: '#1A3A6B',
  red: '#B4232A',
  green: '#1F6B4A',
  purple: '#6B3FA0',
  amber: '#D99A0B',
  gray: '#9EA6B3',
};
export const COLOR_LABEL = {
  deepblue: '深蓝',
  red: '红',
  amber: '琥珀',
  green: '绿',
  purple: '紫',
  gray: '灰',
};
export const SHAPE_LABEL = { circle: '圆', triangle: '三角', star: '星' };
export const TYPE_LABEL = {
  dot: '打点',
  highlight: '荧光',
  underline: '划线',
  wavy: '波浪',
  strike: '删除线',
};
/** size → level 派生表（与 reader.js 的 LEVEL_FROM_SIZE 一致） */
export const LEVEL_FROM_SIZE = { 1: 1, 2: 1, 3: 2, 4: 2, 5: 3 };

const COLORS = Object.keys(COLOR_LABEL);
const SHAPES = Object.keys(SHAPE_LABEL);
const TYPES = Object.keys(TYPE_LABEL);

let seq = 0;
function newId() {
  seq += 1;
  return `qp${Date.now().toString(36)}${seq.toString(36)}`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function clampSize(n) {
  const v = Math.round(Number(n));
  return [1, 2, 3, 4, 5].includes(v) ? v : 3;
}

function clampLevel(n) {
  const v = Math.round(Number(n));
  return [1, 2, 3].includes(v) ? v : 0;
}

/** 归一化单条预设：任何脏数据都收敛到合法枚举，保证提交后端不会 422 */
export function normalizePreset(raw, idx = 0) {
  const type = TYPES.includes(raw?.type) ? raw.type : 'dot';
  const st = raw?.style ?? {};
  const color = COLORS.includes(st.color) ? st.color : 'deepblue';
  const shape = SHAPES.includes(st.shape) ? st.shape : 'circle';
  const size = clampSize(st.size);
  const level = clampLevel(raw?.level) || LEVEL_FROM_SIZE[size];
  const hotkey = /^[1-9]$/.test(String(raw?.hotkey ?? '')) ? String(raw.hotkey) : String(Math.min(9, idx + 1));
  const name = String(raw?.name ?? '').trim().slice(0, 12) || `预设 ${idx + 1}`;
  const id = typeof raw?.id === 'string' && raw.id ? raw.id : newId();
  return { id, name, hotkey, type, style: { color, shape, size }, level };
}

/** 默认三套：深蓝圆点 / 红五角星 / 琥珀三角 */
export function defaultProfile() {
  const seeds = [
    { name: '深蓝圆点', hotkey: '1', type: 'dot', style: { color: 'deepblue', shape: 'circle', size: 3 }, level: 2 },
    { name: '红五角星', hotkey: '2', type: 'dot', style: { color: 'red', shape: 'star', size: 5 }, level: 3 },
    { name: '琥珀三角', hotkey: '3', type: 'dot', style: { color: 'amber', shape: 'triangle', size: 4 }, level: 2 },
  ];
  const presets = seeds.map((p, i) => normalizePreset(p, i));
  return { presets, activeId: presets[0].id };
}

export function normalizeProfile(raw) {
  const list = Array.isArray(raw?.presets) ? raw.presets.slice(0, MAX_PRESETS) : [];
  const presets = list.map((p, i) => normalizePreset(p, i));
  if (!presets.length) return defaultProfile();
  const activeId = presets.some((p) => p.id === raw?.activeId) ? raw.activeId : presets[0].id;
  return { presets, activeId };
}

export function loadProfile() {
  try {
    const raw = localStorage.getItem(QUICK_KEY);
    if (!raw) return defaultProfile();
    return normalizeProfile(JSON.parse(raw));
  } catch {
    // 隐私模式 / 脏数据：退回默认三套，不阻断标注能力
    return defaultProfile();
  }
}

export function saveProfile(profile) {
  try {
    localStorage.setItem(QUICK_KEY, JSON.stringify(profile));
  } catch {
    /* 存储不可写时仅在内存生效 */
  }
  return profile;
}

/** 当前激活预设（缺失时退回第一套） */
export function activePreset(profile) {
  const list = profile?.presets ?? [];
  return list.find((p) => p.id === profile?.activeId) ?? list[0] ?? null;
}

/** 数字键位查预设；键位重复时取排在前面的那一套 */
export function presetByHotkey(profile, key) {
  const k = String(key ?? '');
  return (profile?.presets ?? []).find((p) => p.hotkey === k) ?? null;
}

/** 重复占用的数字键集合（用于面板冲突提示） */
export function duplicateHotkeys(profile) {
  const seen = new Set();
  const dup = new Set();
  for (const p of profile?.presets ?? []) {
    if (seen.has(p.hotkey)) dup.add(p.hotkey);
    else seen.add(p.hotkey);
  }
  return dup;
}

/** 未被占用的最小数字键；全占满时返回首个键 */
function freeHotkey(profile) {
  for (let i = 1; i <= MAX_PRESETS; i++) {
    if (!(profile.presets ?? []).some((p) => p.hotkey === String(i))) return String(i);
  }
  return profile.presets[0]?.hotkey ?? '1';
}

/** 预设预览图形：dot 按形状裁切并着真实颜色，其余类型用同色线条 */
function previewHtml(p) {
  const hex = COLOR_HEX[p.style.color] ?? '#1A3A6B';
  if (p.type === 'dot') {
    const d = 6 + p.style.size * 1.4;
    const clip =
      p.style.shape === 'triangle'
        ? 'polygon(50% 0,100% 100%,0 100%)'
        : p.style.shape === 'star'
          ? 'polygon(50% 0%,61% 35%,98% 35%,68% 57%,79% 91%,50% 70%,21% 91%,32% 57%,2% 35%,39% 35%)'
          : 'none';
    return `<span class="qp-dot" style="width:${d.toFixed(1)}px;height:${d.toFixed(1)}px;background:${hex};clip-path:${clip}"></span>`;
  }
  return `<span class="qp-line" data-t="${p.type}" style="--c:${hex}"></span>`;
}

/**
 * 挂载快捷标注面板。panel 为 #quick-panel（空容器），opts:
 *   onChange(profile) 预设变更后回调（让阅读器同步内存缓存）
 */
export function mountQuickPanel(panel, opts = {}) {
  let profile = loadProfile();

  if (!panel) {
    return {
      getProfile: () => profile,
      open() {},
      close() {},
      toggle() {},
      isOpen: () => false,
      render() {},
    };
  }

  function notify() {
    if (typeof opts.onChange === 'function') opts.onChange(profile);
  }

  function commit() {
    saveProfile(profile);
    notify();
  }

  function msg(text, bad = false) {
    const box = panel.querySelector('.qp-msg');
    if (!box) return;
    box.dataset.bad = bad ? '1' : '0';
    box.textContent = text ?? '';
  }

  function tipText(dups) {
    const base =
      'Shift+拖选松开 / Shift+双击选词 → 直接用「激活」预设标注 · 选中文字后按 1-9 → 应用第 N 套';
    if (!dups.size) return esc(base);
    return `${esc(base)}<br><b>键位重复：${esc([...dups].join('、'))}</b>（按该键只应用靠前的一套）`;
  }

  function seg(group, value, label, on, extra = '') {
    return `<button type="button" class="qp-seg-btn${on ? ' on' : ''}" data-qp="${group}:${esc(value)}"${extra}>${label}</button>`;
  }

  function rowHtml(p, i, dups) {
    const isActive = profile.activeId === p.id;
    const dim = p.type === 'dot' ? '' : ' data-dim="1"';
    return `
      <div class="qp-row" data-id="${esc(p.id)}" data-active="${isActive ? '1' : '0'}">
        <div class="qp-row-head">
          <button type="button" class="qp-mark" data-qp="activate" title="设为激活预设：Shift 快捷标注用这一套">${previewHtml(p)}</button>
          <input class="qp-name" value="${esc(p.name)}" maxlength="12" title="预设名称" />
          <span class="qp-lv" title="打点等级由尺寸派生">${p.type === 'dot' ? `L${p.level}` : '—'}</span>
          <label class="qp-hot${dups.has(p.hotkey) ? ' dup' : ''}" title="数字键位 1-9">键
            <input class="qp-hotkey" value="${esc(p.hotkey)}" maxlength="1" inputmode="numeric" />
          </label>
          <button type="button" class="mini qp-ico" data-qp="up" title="上移"${i === 0 ? ' disabled' : ''}>↑</button>
          <button type="button" class="mini qp-ico" data-qp="down" title="下移"${i === profile.presets.length - 1 ? ' disabled' : ''}>↓</button>
          <button type="button" class="mini qp-ico" data-qp="dup" title="复制这套">⧉</button>
          <button type="button" class="mini qp-ico" data-qp="del" title="删除这套"${profile.presets.length <= 1 ? ' disabled' : ''}>✕</button>
        </div>
        <div class="qp-row-body">
          <div class="qp-seg">${TYPES.map((t) => seg('type', t, TYPE_LABEL[t], p.type === t)).join('')}</div>
          <div class="qp-seg">${COLORS.map((c) =>
            seg('color', c, `<i style="background:${COLOR_HEX[c]}"></i>${COLOR_LABEL[c]}`, p.style.color === c),
          ).join('')}</div>
          <div class="qp-seg"${dim}>${SHAPES.map((s) => seg('shape', s, SHAPE_LABEL[s], p.style.shape === s)).join('')}</div>
          <div class="qp-seg"${dim}>${[1, 2, 3, 4, 5]
            .map((n) => seg('size', n, String(n), p.style.size === n))
            .join('')}<span class="qp-lv-note">${p.type === 'dot' ? `尺寸 ${p.style.size} → L${p.level}` : '非打点类型尺寸不生效'}</span></div>
        </div>
      </div>`;
  }

  function render() {
    const dups = duplicateHotkeys(profile);
    panel.innerHTML = `
      <div class="qp-head">
        <h3>快捷标注</h3>
        <span class="qp-sub">Alt+S 开关 · 预设存本机</span>
        <button type="button" class="qp-x" data-qp="close" title="关闭（Esc）">×</button>
      </div>
      <div class="qp-tip" data-dup="${dups.size ? '1' : '0'}">${tipText(dups)}</div>
      <div class="qp-list">${profile.presets.map((p, i) => rowHtml(p, i, dups)).join('')}</div>
      <div class="qp-foot">
        <button type="button" class="mini" data-qp="add"${profile.presets.length >= MAX_PRESETS ? ' disabled title="最多 9 套预设"' : ''}>＋新增预设</button>
        <button type="button" class="mini" data-qp="reset">恢复默认三套</button>
        <span class="qp-msg" data-bad="0"></span>
      </div>`;
  }

  function onClick(ev) {
    const btn = ev.target.closest('[data-qp]');
    if (!btn || btn.disabled) return;
    ev.preventDefault();
    ev.stopPropagation();
    const act = btn.dataset.qp;
    const row = btn.closest('.qp-row');
    const idx = row ? profile.presets.findIndex((p) => p.id === row.dataset.id) : -1;
    const preset = idx >= 0 ? profile.presets[idx] : null;

    if (act === 'close') {
      api.close();
      return;
    }
    if (act === 'reset') {
      profile = defaultProfile();
      commit();
      render();
      msg('已恢复默认三套');
      return;
    }
    if (act === 'add') {
      if (profile.presets.length >= MAX_PRESETS) {
        msg('最多 9 套预设', true);
        return;
      }
      const np = normalizePreset(
        { name: `预设 ${profile.presets.length + 1}`, type: 'dot', style: { color: 'green', shape: 'circle', size: 3 } },
        profile.presets.length,
      );
      np.hotkey = freeHotkey(profile);
      profile.presets.push(np);
      commit();
      render();
      msg(`已新增「${np.name}」，键位 ${np.hotkey}`);
      return;
    }
    if (!preset) return;

    if (act === 'activate') {
      profile.activeId = preset.id;
      commit();
      render();
      msg(`已激活「${preset.name}」：Shift+拖选/双击 用它标注`);
      return;
    }
    if (act === 'dup') {
      if (profile.presets.length >= MAX_PRESETS) {
        msg('最多 9 套预设', true);
        return;
      }
      const copy = normalizePreset(
        { ...preset, id: newId(), name: `${preset.name} 副本`.slice(0, 12) },
        profile.presets.length,
      );
      copy.hotkey = freeHotkey(profile);
      profile.presets.splice(idx + 1, 0, copy);
      commit();
      render();
      msg(`已复制为「${copy.name}」，键位 ${copy.hotkey}`);
      return;
    }
    if (act === 'del') {
      if (profile.presets.length <= 1) {
        msg('至少保留 1 套预设', true);
        return;
      }
      profile.presets.splice(idx, 1);
      if (profile.activeId === preset.id) profile.activeId = profile.presets[0].id;
      commit();
      render();
      msg(`已删除「${preset.name}」`);
      return;
    }
    if (act === 'up' || act === 'down') {
      const to = act === 'up' ? idx - 1 : idx + 1;
      if (to < 0 || to >= profile.presets.length) return;
      const [moved] = profile.presets.splice(idx, 1);
      profile.presets.splice(to, 0, moved);
      commit();
      render();
      return;
    }

    const [group, value] = act.split(':');
    if (group === 'type' && TYPES.includes(value)) {
      preset.type = value;
      // 非 dot 不保留 level，避免后端 422（level 仅 dot 生效）
      if (value !== 'dot') preset.level = LEVEL_FROM_SIZE[preset.style.size];
      else preset.level = LEVEL_FROM_SIZE[preset.style.size];
    } else if (group === 'color' && COLORS.includes(value)) {
      preset.style.color = value;
    } else if (group === 'shape' && SHAPES.includes(value)) {
      preset.style.shape = value;
    } else if (group === 'size' && [1, 2, 3, 4, 5].includes(Number(value))) {
      preset.style.size = Number(value);
      preset.level = LEVEL_FROM_SIZE[preset.style.size];
    } else {
      return;
    }
    commit();
    render();
  }

  function onInput(ev) {
    const row = ev.target.closest('.qp-row');
    if (!row) return;
    const idx = profile.presets.findIndex((p) => p.id === row.dataset.id);
    if (idx < 0) return;
    const preset = profile.presets[idx];

    if (ev.target.classList.contains('qp-name')) {
      preset.name = String(ev.target.value ?? '').slice(0, 12);
      commit();
      return;
    }
    if (ev.target.classList.contains('qp-hotkey')) {
      const v = String(ev.target.value ?? '').replace(/[^1-9]/g, '').slice(-1);
      ev.target.value = v;
      if (!v) return;
      preset.hotkey = v;
      commit();
      const dups = duplicateHotkeys(profile);
      const tip = panel.querySelector('.qp-tip');
      if (tip) {
        tip.dataset.dup = dups.size ? '1' : '0';
        tip.innerHTML = tipText(dups);
      }
      panel.querySelectorAll('.qp-row').forEach((r) => {
        const p = profile.presets.find((x) => x.id === r.dataset.id);
        const hot = r.querySelector('.qp-hot');
        if (hot && p) hot.classList.toggle('dup', dups.has(p.hotkey));
      });
      return;
    }
  }

  panel.addEventListener('click', onClick);
  panel.addEventListener('input', onInput);

  const api = {
    getProfile: () => profile,
    open() {
      render();
      panel.hidden = false;
      notify();
    },
    close() {
      panel.hidden = true;
      if (typeof opts.onClose === 'function') opts.onClose(profile);
    },
    toggle() {
      if (panel.hidden) api.open();
      else api.close();
    },
    isOpen: () => !panel.hidden,
    render,
    refresh(next) {
      profile = normalizeProfile(next);
      commit();
      render();
    },
  };
  return api;
}
