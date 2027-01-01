'use strict';
/**
 * ImgMark 前端逻辑。
 * fnOS 宿主环境（桌面 iframe，manifest micro_app=true）：用 @trimjs/web-app 的 pickUserFile/pickSharedFile 选目录即授权；
 * 独立浏览器：授权需经 fnOS 宿主路由，这里给出提示并保留"后端查询已授权目录"能力（此前在宿主内授权过的目录仍可用）。
 */

const $ = (id) => document.getElementById(id);
const native = window.imgmarkDesktop || null; // Electron 桌面壳桥接（纯浏览器环境为 null）
const state = {
  watermarkId: null,      // logo 组 id（split 模式：每个 logo 独立去底）
  logoSet: null,          // {id, logos:[{key,name,width,height,preview,monochrome,inkDark,sourcePreview,sourceWidth,sourceHeight,hasAlt}]}
  groups: [],             // 分组布局：{logos:[idx], position, sizePct, marginPct, direction, gapX, gapY, ratios, opacity}
  wmFiles: [],            // 本次待准备/已准备的 logo 文件
  mode: 'fnos',
  fnosPicked: null,
  localPicked: null,
  uploadCount: 0,
  nativePaths: [], // 桌面壳：原生对话框选出的图片绝对路径
  renameTemplate: '',    // 输出重命名模板（'' = 未启用，走 原名_wm）；编辑在重命名弹窗里
  sdk: null,
  fnosAvailable: false,
  fnosFolders: [],
  // 裁剪（每个 logo 各自一份裁剪框）
  crops: [],
  editingIdx: 0,
  // 水印类型：logo / 文字·画框 / Strava 运动 三个标签页三选一
  layers: { logo: true, text: false, strava: false },
  layerNoteExtra: '', // 恢复混合方案时的临时提醒，手动切页后清掉
};
// 三类水印是三选一的标签页：一次只跑一类，配置区也只显示一类
const LAYERS = ['logo', 'text', 'strava'];
const LAYER_NOTE = {
  logo: '上传 logo 后按分组布局叠到画面上；支持多 logo、九宫格定位、平铺与亮度自适应换色',
  text: '把每张照片自己的 EXIF 渲成文字：浮在画面上，或写进条幅 / 白框 / 装裱的留白里',
  strava: '上传 FIT / GPX 或连接 Strava Panel 拉取最近活动，生成运动轨迹与数据透明贴图叠到照片上',
};
function layerNote() {
  const active = LAYERS.find((k) => state.layers[k]) || 'logo';
  const el = $('layer-note');
  if (!el) return;
  el.textContent = LAYER_NOTE[active] + (state.layerNoteExtra || '');
}
// 切到某一类：另一类自动收起（二选一），面板显隐、状态持久化、联动预览与运行判定
function setLayer(name) {
  for (const k of LAYERS) state.layers[k] = k === name;
  localStorage.setItem('imgmark_layers', JSON.stringify(state.layers));
  applyLayers();
  updateRun();
  refreshPreview();
}
function applyLayers() {
  for (const k of LAYERS) $(`type-${k}`).classList.toggle('hidden', !state.layers[k]);
  document.querySelectorAll('#wm-layer-tabs .tab').forEach((b) => {
    b.classList.toggle('on', !!state.layers[b.dataset.layer]);
  });
  layerNote();
}
let cropMode = false, dragStart = null;
let previewOrient = 'landscape'; // 样式预览示例图方向：landscape|portrait（仅预览用）
let prepareGeneration = 0;
let dlTimer = null; // 下载页轮询定时器（goView → ensureDlPolling 引用；声明必须在这之前，否则 TDZ 崩页面）

// ---------- 视图导航（CreditDaddy 模式：三个视图 DOM 常驻、只做显隐） ----------
// 表单状态/预览/事件绑定都不随切走而销毁，切回即原样；当前视图存 localStorage
const VIEWS = ['style', 'cull', 'batch', 'watch', 'copy', 'download'];
function goView(v) {
  if (!VIEWS.includes(v)) v = 'style';
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  VIEWS.forEach((k) => $(`view-${k}`).classList.toggle('active', k === v));
  localStorage.setItem('imgmark_view', v);
  if (v === 'cull') {
    checkCullDirHelper();
    updateCullExportSummary();
  }
  if (v === 'download') ensureDlPolling();
}

// ---------- 图标（Lucide 风格线性图标，与 CreditDaddy 同款，currentColor） ----------
const svg = (d) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
const I = {
  github: svg('<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65S8.93 17.38 9 18v4"/><path d="M9 18c-4.51 2-5-2-7-2"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
  // 单张导出工具条：同样是 Lucide（ISC 开源）线性图标，不用 emoji —— emoji 各平台字形不一
  image: svg('<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>'),
  download: svg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>'),
  x: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    // 复制成图到剪贴板（分享到社交平台）
    clipboard: svg('<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>'),
    // 模型服务设置（顶栏齿轮）
    gear: svg('<path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    // 饱满五角星（打星选图）
    star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    // 导出文件（文件+外发箭头，纯线性 SVG）
    export: svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="m15 18 3-3-3-3"/><path d="M9 15h9"/>'),
};

// 空状态占位图（与 index.html 中的初始 src 保持一致）
const PLACEHOLDER_WM = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='190' height='150'%3E%3Ctext x='95' y='70' text-anchor='middle' font-family='sans-serif' font-size='12' fill='%239aa0a6'%3E添加 logo 后预览%3C/text%3E%3Ctext x='95' y='92' text-anchor='middle' font-family='sans-serif' font-size='11' fill='%23b9bec5'%3E支持 AI / SVG / PNG / JPG%3C/text%3E%3C/svg%3E";
const PLACEHOLDER_STYLE = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='420' height='280'%3E%3Crect x='0' y='0' width='420' height='280' fill='%23dde3ea'/%3E%3Ccircle cx='90' cy='70' r='42' fill='%23ffffff' opacity='.35'/%3E%3Crect x='280' y='180' width='110' height='66' fill='%233d4f63' opacity='.3' rx='8'/%3E%3Ctext x='210' y='145' text-anchor='middle' font-family='sans-serif' font-size='13' fill='%237a8494'%3E选择水印样式后预览%3C/text%3E%3C/svg%3E";

// ---------- 工具 ----------
// API 路径一律相对文档解析（去掉开头的 /）：直连 /、fnOS 网关 /app/imgmark/ 两种入口都对
function apiUrl(p) { return String(p).replace(/^\//, ''); }
async function api(path, opts) {
  const res = await fetch(apiUrl(path), opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || body.message || `HTTP ${res.status}`);
  return body;
}
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
// 文件名中间截断，保留头部与尾部序号/扩展名（如 20261024-YSY05378.jpg -> 202610…05378.jpg）
function truncMid(name, max = 16) {
  if (!name || name.length <= max) return name;
  const extDot = name.lastIndexOf('.');
  const ext = extDot > 0 ? name.slice(extDot) : '';
  const base = extDot > 0 ? name.slice(0, extDot) : name;
  const keepTail = Math.min(base.length - 2, 5) + ext.length;
  const keepHead = Math.max(3, max - 1 - keepTail);
  return name.slice(0, keepHead) + '…' + name.slice(-keepTail);
}
// 生成饱满矢量五角星按钮
function starBtn(n, rating) {
  const on = n <= rating;
  return `<button type="button" class="cull-star${on ? ' on' : ''}" data-n="${n}" title="${n} 星" aria-label="${n} 星">${I.star}</button>`;
}
// 统一确认框(替代原生 confirm):点遮罩/Esc/取消 → false,确定 → true
function appConfirm(message, { okText = '确定', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = $('app-dlg');
    $('app-dlg-msg').textContent = message;
    const okBtn = dlg.querySelector('[data-act="ok"]');
    dlg.querySelector('[data-act="cancel"]').textContent = cancelText;
    okBtn.textContent = okText;
    okBtn.classList.toggle('danger', danger);
    okBtn.classList.toggle('primary', !danger);
    dlg.classList.remove('hidden');
    const done = (v) => {
      dlg.classList.add('hidden');
      dlg.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    const onClick = (e) => {
      const b = e.target.closest('[data-act]');
      if (b) return done(b.dataset.act === 'ok');
      if (e.target === dlg) done(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') done(false); };
    dlg.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    okBtn.focus();
  });
}

// 统一提示框（替代原生 alert）
function appAlert(message) {
  return appConfirm(message, { okText: '我知道了', cancelText: '' });
}

// 从飞牛服务端读取授权文件的二进制数据并包装成浏览器 File 对象
async function fetchFnosFile(filePath) {
  const uid = +$('fnos-uid')?.value || 0;
  const res = await fetch(apiUrl('/api/fnos/file-content'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid, path: filePath }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `读取飞牛文件失败: HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const name = filePath.split(/[/\\]/).pop() || 'file';
  return new File([blob], name, { type: blob.type });
}

// 调用飞牛官方原生文件选择器挑选文件（Logo / 图片）
async function pickFnosFiles({ accept = [], multiple = false, title = '选择文件' } = {}) {
  if (!state.sdk) return [];
  try {
    if (typeof state.sdk.pickFile === 'function') {
      const res = await state.sdk.pickFile({ multiple, accept, title });
      return Array.isArray(res) ? res : (res ? [res] : []);
    }
    if (typeof state.sdk.pickUserFile === 'function') {
      const res = await state.sdk.pickUserFile({ multiple, accept, title });
      const data = res?.data;
      return Array.isArray(data) ? data : (data ? [data] : []);
    }
  } catch (e) {
    console.warn('[pickFnosFiles error]', e);
    appAlert('选择文件未完成：' + (e.message || e));
  }
  return [];
}

// ---------- 自定义下拉（统一替换原生 select） ----------
// 原生 <select> 保留在 DOM 中作为数据源与 change 事件目标：外部读 .value / 绑定 change 的代码完全不变，
// 只在它旁边渲染一层自定义按钮 + 菜单，并负责触底向上弹、右侧空间不足时右对齐。
const ddRegistry = new Set(); // 所有已增强的 select，用于全局关闭 / 重绘

function ddLabelOf(sel) {
  const opt = sel.options[sel.selectedIndex];
  return opt ? opt.textContent : '';
}

function enhanceSelect(sel) {
  if (!sel || sel.dataset.ddDone === '1') return sel;
  sel.dataset.ddDone = '1';
  sel.classList.add('dd-native'); // 视觉隐藏但保留可访问性与表单语义

  const wrap = document.createElement('div');
  wrap.className = 'dd';
  // 原生 select 已在 DOM 里，把它挪进 wrapper 保证位置对应
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dd-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = `<span class="dd-label"></span><span class="dd-caret"></span>`;

  const menu = document.createElement('div');
  menu.className = 'dd-menu hidden';
  menu.setAttribute('role', 'listbox');

  wrap.appendChild(btn);
  wrap.appendChild(menu);

  const instance = { sel, wrap, btn, menu, close: () => closeDD(instance), render: () => renderDD(instance) };
  ddRegistry.add(instance);

  function renderDD(self) {
    self.btn.querySelector('.dd-label').textContent = ddLabelOf(self.sel);
    // optgroup 渲染成不可点的组头（裁剪的横图/竖图、字体的中文/西文…），拍平的列表分不开组；
    // hidden 的选项与整组藏掉的 optgroup（横竖拆分后收窄共用下拉用）不进菜单，data-i 仍用原生索引
    let html = '';
    let openGroup = null;
    Array.from(self.sel.options).forEach((o, i) => {
      const g = o.parentNode.tagName === 'OPTGROUP' ? o.parentNode : null;
      if (o.hidden || (g && g.hidden)) return;
      if (g !== openGroup) {
        if (g) html += `<div class="dd-group">${esc(g.label)}</div>`;
        openGroup = g;
      }
      html += `<button type="button" class="dd-item ${i === self.sel.selectedIndex ? 'on' : ''}" role="option"
        aria-selected="${i === self.sel.selectedIndex}" data-i="${i}">${esc(o.textContent)}</button>`;
    });
    self.menu.innerHTML = html;
    self.menu.querySelectorAll('.dd-item').forEach((el) => el.addEventListener('click', () => {
      pickDD(self, +el.dataset.i);
    }));
  }

  function pickDD(self, i) {
    if (i === self.sel.selectedIndex) { closeDD(self); return; }
    self.sel.selectedIndex = i;
    // 先关闭：change 可能触发 renderGroups() 重建 DOM，导致本实例失效
    closeDD(self);
    // 触发原生 change，让既有业务逻辑（预览刷新/格式联动/裁剪提示等）照常执行
    self.sel.dispatchEvent(new Event('change', { bubbles: true }));
  }
  instance.destroy = () => { ddRegistry.delete(instance); };

  function openDD(self) {
    closeAllDD(self);
    renderDD(self);
    self.menu.classList.remove('hidden', 'up', 'down', 'right');
    self.btn.classList.add('open');
    self.btn.setAttribute('aria-expanded', 'true');

    // 触底避让：下方放不下就向上弹；默认向下
    const r = self.btn.getBoundingClientRect();
    const menuH = Math.min(self.menu.scrollHeight, 300);
    const spaceBelow = window.innerHeight - r.bottom - 12;
    const spaceAbove = r.top - 12;
    if (spaceBelow < menuH && spaceAbove > spaceBelow) self.menu.classList.add('up');
    else self.menu.classList.add('down');

    // 右侧空间不足则右对齐，避免横向溢出
    if (r.left + self.menu.offsetWidth > window.innerWidth - 8) self.menu.classList.add('right');
  }

  function closeDD(self) {
    self.menu.classList.add('hidden');
    self.btn.classList.remove('open');
    self.btn.setAttribute('aria-expanded', 'false');
  }

  instance.open = () => {
    if (instance.menu.classList.contains('hidden')) openDD(instance); else closeDD(instance);
  };
  btn.addEventListener('click', (e) => { e.stopPropagation(); instance.open(); });
  // 原生 select 被程序改动（如恢复方案）时同步显示
  sel.addEventListener('change', () => { if (instance.menu.classList.contains('hidden')) renderDD(instance); });

  renderDD(instance);
  return sel;
}

function closeAllDD(except) {
  for (const inst of ddRegistry) if (inst !== except) inst.close();
}
// 容器被 innerHTML 重建前调用：回收其内部的自定义下拉实例（DOM 即将消失，仅需清理注册表）
function destroyDDWithin(container) {
  if (!container) return;
  for (const inst of [...ddRegistry]) {
    if (container.contains(inst.sel)) inst.destroy();
  }
}
// 外部（恢复方案等）改完原生 select 后调用，刷新显示文字
function refreshDD(sel) {
  for (const inst of ddRegistry) if (inst.sel === sel || !sel) inst.render();
}

// 全局关闭：点击组件外 / Esc
document.addEventListener('click', (e) => {
  if (!e.target.closest || !e.target.closest('.dd')) closeAllDD();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAllDD(); });
window.addEventListener('resize', () => closeAllDD());


// ---------- 水印准备（split：每个 logo 独立去底；布局在 ② 分组里配置） ----------
async function prepareWatermark() {
  const generation = ++prepareGeneration;
  state.watermarkId = null;
  updateRun();
  if (!state.wmFiles.length) {
    state.logoSet = null;
    $('wm-preview').src = PLACEHOLDER_WM;
    $('style-preview').src = PLACEHOLDER_STYLE;
    $('style-preview-auto').classList.add('hidden');
    $('preview-cap-auto').classList.add('hidden');
    renderLogoList(); renderGroups();
    updateCropUI();
    updateAutoColorUI();
    updateRun();
    return;
  }
  const fd = new FormData();
  for (const f of state.wmFiles) fd.append('watermark', f);
  fd.append('split', 'true');
  fd.append('bg', $('wm-bg').value);
  fd.append('tolerance', $('wm-tol').value);
  fd.append('force', $('wm-force').checked ? 'true' : 'false');
  fd.append('trim', $('wm-trim').checked ? 'true' : 'false');
  if (state.crops.some(Boolean)) fd.append('crop', JSON.stringify(state.crops));
  $('wm-notes').textContent = '处理中…';
  try {
    const r = await api('/api/prepare', { method: 'POST', body: fd });
    if (generation !== prepareGeneration) return;
    state.watermarkId = r.id;
    state.logoSet = { id: r.id, logos: r.logos };
    if (state.editingIdx >= r.logos.length) state.editingIdx = 0;
    // 首次上传：建一个含全部 logo 的默认分组；已有分组则清掉失效引用、对齐比例数组
    if (!state.groups.length) {
      state.groups = [defaultGroup(r.logos.map((_, i) => i))];
    } else {
      state.groups.forEach((g) => { g.logos = g.logos.filter((i) => i < r.logos.length); });
      state.groups = state.groups.filter((g) => g.logos.length);
      if (!state.groups.length) state.groups = [defaultGroup(r.logos.map((_, i) => i))];
      state.groups.forEach((g) => { g.ratios = g.logos.map((_, k) => (g.ratios && g.ratios[k]) || 1); });
    }
    $('crop-btn').disabled = false;
    $('wm-preview').src = cropMode && logoSource(state.editingIdx) ? logoSource(state.editingIdx) : r.logos[0].preview;
    $('wm-notes').textContent = r.logos.map((l) => `[${l.name}] ${l.width}×${l.height}${l.monochrome ? ' · 纯黑白' : ' · 含彩色'}${l.hasAlt ? ' · 已生成反色变体' : ''}`).join('\n');
    renderLogoList();
    renderGroups();
    updateCropUI();
    updateAutoColorUI();
    refreshPreview();
    updateRun();
  } catch (e) {
    if (generation !== prepareGeneration) return;
    $('wm-notes').textContent = '✗ ' + e.message;
    state.watermarkId = null;
    state.logoSet = null;
    updateAutoColorUI();
    updateRun();
  }
}
const prepareDebounced = debounce(prepareWatermark, 500);

function defaultGroup(idxs) {
  return {
    logos: idxs.slice(), position: 'se', sizePct: 20, marginPct: 3,
    direction: 'h', gapX: 12, gapY: 12, ratios: idxs.map(() => 1), opacity: 80,
  };
}
const logoOf = (i) => (state.logoSet ? state.logoSet.logos[i] : null);
const logoSource = (i) => { const l = logoOf(i); return l && l.sourcePreview ? l.sourcePreview : null; };

// ---------- 方案（服务端持久化：参数与 logo 文件都存到程序数据目录，换浏览器/清缓存不丢） ----------
let presets = [];         // [{id,name,time,files,data,summary}]，由 /api/presets 拉取
let selectedPresetId = ''; // 当前在下拉/详情里选中的方案 id（仅 UI 状态）

async function loadPresets() {
  try { presets = await api('/api/presets'); } catch { presets = []; }
  if (selectedPresetId && !presets.some((p) => p.id === selectedPresetId)) selectedPresetId = '';
  renderPresetMenu();
  renderPresetDetail();
}

/** 摘要标签 HTML（服务端 presetSummary 产出的 tags） */
function presetTagsHtml(p, limit = 0) {
  const tags = (p.summary && p.summary.tags) || [];
  const shown = limit ? tags.slice(0, limit) : tags;
  return shown.map((t) => `<span class="tag pt-tag pt-tag-${esc(t.k)}">${esc(t.label)}</span>`).join('');
}

function renderPresetMenu() {
  const menu = $('preset-menu');
  const cur = $('preset-current');
  if (!menu) return;
  if (!presets.length) {
    menu.innerHTML = '<div class="pt-empty muted">还没有保存的方案：填名称后点「保存当前」</div>';
  } else {
    menu.innerHTML = presets.map((p) => `
      <button type="button" class="pt-item ${p.id === selectedPresetId ? 'on' : ''}" data-id="${esc(p.id)}" role="option" aria-selected="${p.id === selectedPresetId}">
        <div class="pt-item-head">
          <b class="pt-item-name">${esc(p.name)}</b>
          <span class="pt-item-time">${new Date(p.time).toLocaleString()}</span>
        </div>
        <div class="pt-item-tags">${presetTagsHtml(p)}</div>
        ${p.files.length ? `<div class="pt-item-files muted">${p.files.length} 个 logo：${esc(p.files.map((f) => f.name).join('、').slice(0, 60))}${p.files.map((f) => f.name).join('、').length > 60 ? '…' : ''}</div>` : ''}
      </button>`).join('');
    menu.querySelectorAll('.pt-item').forEach((el) => el.addEventListener('click', () => {
      const id = el.dataset.id;
      selectedPresetId = id;
      closePresetMenu();
      renderPresetMenu();
      renderPresetDetail();
      applyPreset(id);
    }));
  }
  const sel = presets.find((p) => p.id === selectedPresetId);
  if (cur) cur.textContent = sel ? sel.name : '选择已保存方案…';
}

function renderPresetDetail() {
  const box = $('preset-detail');
  if (!box) return;
  const p = presets.find((x) => x.id === selectedPresetId);
  if (!p) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const s = p.summary || {};
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="pd-head">
      <b>${esc(p.name)}</b>
      <span class="muted">${new Date(p.time).toLocaleString()}</span>
    </div>
    <div class="pd-tags">${presetTagsHtml(p)}</div>
    ${p.files.length ? `<div class="pd-files muted">logo 文件（${p.files.length}）：${esc(p.files.map((f) => f.name).join('、'))}</div>` : ''}
    <div class="pd-actions">
      <button class="btn tiny" id="preset-reload">重新加载</button>
      <button class="btn tiny ghost" id="preset-use-name">用此名称覆盖保存</button>
    </div>`;
  const reload = $('preset-reload');
  if (reload) reload.addEventListener('click', () => applyPreset(p.id));
  const useName = $('preset-use-name');
  if (useName) useName.addEventListener('click', () => { $('preset-name').value = p.name; });
}

function openPresetMenu() {
  $('preset-menu').classList.remove('hidden');
  $('preset-toggle').setAttribute('aria-expanded', 'true');
  $('preset-toggle').classList.add('open');
}
function closePresetMenu() {
  const m = $('preset-menu');
  if (m) m.classList.add('hidden');
  const t = $('preset-toggle');
  if (t) { t.setAttribute('aria-expanded', 'false'); t.classList.remove('open'); }
}
function togglePresetMenu() {
  const m = $('preset-menu');
  if (m && m.classList.contains('hidden')) { renderPresetMenu(); openPresetMenu(); } else closePresetMenu();
}

async function savePreset() {
  const hint = $('preset-hint');
  const name = $('preset-name').value.trim();
  if (!name) { hint.textContent = '先填方案名称'; return; }
  const groups = groupsForPayload();
  const frame = frameDef();
  // 只开相机参数、Strava 运动或纯边框时不需要 logo 原文件
  const hasLogoGroup = groups.some((g) => !g.text && !g.strava);
  if (!groups.length && !frame) { hint.textContent = '当前没有可保存的配置（先配置任一水印样式）'; return; }
  if (hasLogoGroup && (!state.logoSet || !state.wmFiles.length)) {
    hint.textContent = '缺少 logo 原文件，无法保存'; return;
  }
  hint.textContent = '保存中…';
  try {
    const fd = new FormData();
    for (const f of state.wmFiles) fd.append('logos', f);
    fd.append('payload', JSON.stringify({ name, groups: JSON.parse(JSON.stringify(groups)), options: options() }));
    const p = await api('/api/presets', { method: 'POST', body: fd });
    presets = presets.filter((x) => x.id !== p.id); presets.unshift(p);
    selectedPresetId = p.id;
    renderPresetMenu();
    renderPresetDetail();
    hint.textContent = `已保存 ✓ ${p.summary ? p.summary.text : ''}`;
  } catch (e) {
    hint.textContent = '✗ 保存失败：' + e.message;
  }
}

async function delPreset() {
  const id = selectedPresetId || '';
  if (!id) { $('preset-hint').textContent = '先在下拉里选中要删除的方案'; return; }
  const p = presets.find((x) => x.id === id);
  try {
    await api('/api/presets/' + encodeURIComponent(id), { method: 'DELETE' });
    presets = presets.filter((x) => x.id !== id);
    selectedPresetId = '';
    renderPresetMenu();
    renderPresetDetail();
    $('preset-hint').textContent = `已删除${p ? `：${p.name}` : ''}`;
  } catch (e) {
    $('preset-hint').textContent = '✗ ' + e.message;
  }
}

async function applyPreset(id) {
  const hint = $('preset-hint');
  const meta = presets.find((p) => p.id === id);
  if (!meta) return;
  hint.textContent = '恢复中…';
  let files;
  try {
    files = [];
    for (let i = 0; i < meta.files.length; i++) {
      const res = await fetch(apiUrl(`/api/presets/${encodeURIComponent(id)}/file/${i}`));
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `读取第 ${i + 1} 个 logo 失败`);
      files.push(new File([await res.blob()], meta.files[i].name));
    }
  } catch (e) {
    hint.textContent = '✗ ' + e.message;
    return;
  }
  const hasStrava = ((meta.data && meta.data.groups) || []).some(isStravaGroup);
  // 恢复方案内落盘的 Strava 轨迹（不依赖文件重新上传）
  let restoredStravaTracks = [];
  if (hasStrava) {
    try {
      const sr = await api(`/api/presets/${encodeURIComponent(id)}/strava`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      restoredStravaTracks = Array.isArray(sr.tracks) ? sr.tracks : [];
    } catch (e) {
      hint.textContent = '✗ ' + e.message;
      return;
    }
  }
  // 纯相机参数 / Strava 运动方案没有 logo：不走 prepare 流程，直接套用分组与选项
  if (!files.length) {
    onWmFiles([]);
    applyPresetData(meta, restoredStravaTracks);
    hint.textContent = `已恢复 ✓ ${meta.summary ? meta.summary.text : ''}`;
    return;
  }
  onWmFiles(files); // 走真实准备流程，prepare 完成后再套用分组与选项
  let tries = 0;
  const timer = setInterval(() => {
    // prepare 失败会把 watermarkId 置回 null，不设上限这里会永远空转
    if (++tries > 40) { clearInterval(timer); hint.textContent = '✗ 恢复超时：logo 准备未完成，请重试'; return; }
    if (!state.watermarkId || !state.logoSet) return;
    clearInterval(timer);
    applyPresetData(meta, restoredStravaTracks);
  }, 250);
}

/** 相机参数组判定：enabled 显式 false 才算关（老方案数据里可能没有 enabled，别把它当成没配） */
function isTextGroup(g) {
  return !!(g && g.text && g.text.enabled !== false && Array.isArray(g.text.fields) && g.text.fields.length);
}
function isStravaGroup(g) {
  return !!(g && g.strava && g.strava.enabled !== false);
}

/** 把方案里的分组与选项套用到界面（logo 已就绪时调用；无 logo 的纯相机参数/Strava 方案也走这里） */
function applyPresetData(meta, restoredStravaTracks = []) {
  const hint = $('preset-hint');
  const logoCount = state.logoSet ? state.logoSet.logos.length : 0;
  const restored = JSON.parse(JSON.stringify(meta.data.groups || []));
  // 相机参数与 Strava 组没有 logos，会被下面的 logo 过滤丢掉 —— 先摘出来单独还原到 UI
  const textGroup = restored.find((g) => isTextGroup(g)) || null;
  const stravaGroup = restored.find((g) => isStravaGroup(g)) || null;
  // 标签页按方案内容选：有 logo 落 Logo，有 Strava 落 Strava，其余落文字/画框
  const savedOpts = meta.data.options || {};
  const hasFrame = !!(savedOpts.frame && savedOpts.frame.style);
  const hasText = restored.some(isTextGroup);
  const hasStrava = !!stravaGroup;
  const hasLogoGroups = restored.some((g) => !isTextGroup(g) && !isStravaGroup(g));
  if (hasLogoGroups || hasText || hasFrame || hasStrava) {
    const showLogo = hasLogoGroups || !(hasText || hasFrame || hasStrava);
    const showStrava = !showLogo && hasStrava;
    const showText = !showLogo && !showStrava;
    state.layers = { logo: showLogo, text: showText, strava: showStrava };
    state.layerNoteExtra = (hasLogoGroups && (hasText || hasFrame || hasStrava))
      ? '　｜　该方案同时含多类水印，现按标签页单选应用当前这一类；切换标签页可配置另一半'
      : '';
    localStorage.setItem('imgmark_layers', JSON.stringify(state.layers));
    applyLayers();
  }
  applyExifGroup(textGroup);
  applyStravaGroup(stravaGroup, restoredStravaTracks);
  state.groups = restored
    .filter((g) => !isTextGroup(g) && !isStravaGroup(g))
    .map((g) => ({ ...g, logos: (g.logos || []).filter((i) => i < logoCount) }))
    .filter((g) => g.logos.length);
  if (!state.groups.length && logoCount) state.groups = [defaultGroup(state.logoSet.logos.map((_, i) => i))];
  state.groups.forEach((g) => { g.ratios = g.logos.map((_, k) => (g.ratios && g.ratios[k]) || 1); });
  const o = meta.data.options || {};
  if (o.format) $('opt-format').value = o.format;
  if (o.quality) $('opt-quality').value = o.quality;
  if ($('opt-mozjpeg')) $('opt-mozjpeg').checked = !!o.mozjpeg;
  if (o.sizeBase) $('opt-sizebase').value = o.sizeBase;
  if ($('opt-cropratio')) $('opt-cropratio').value = o.cropRatio || '';
  // 方案里带竖图比例 → 自动勾上「横竖分开设置」并把第二个下拉填好；
  // 老方案（只有 cropRatio）保持不勾，行为与拆分前一致
  if ($('opt-cropsplit')) {
    $('opt-cropsplit').checked = !!o.cropRatioPort;
    $('opt-cropratio-port').value = o.cropRatioPort || '';
    updateCropSplitUI(); // 标签/选项组收窄/提示都在这里统一收口
  } else if ($('opt-cropratio')) {
    cropHintRefresh();
  }
  if ($('opt-maxedge')) $('opt-maxedge').value = o.maxLongEdge || '';
  state.renameTemplate = o.rename || '';
  renameSummaryRefresh();
  if (o.autoColor && !$('opt-autocolor').disabled) $('opt-autocolor').checked = true;
  applyFrameOpt(o.frame);
  refreshDD(); // 程序改了原生 select，同步刷新自定义下拉的显示文字
  renderLogoList(); renderGroups();
  updateAutoColorUI(); refreshPreview(); updateRun();
  hint.textContent = `已恢复 ✓ ${meta.summary ? meta.summary.text : ''}`;
}

// logo 文件入口（网页 input / 桌面壳原生对话框 / 方案恢复共用）
function onWmFiles(files) {
  state.wmFiles = files;
  state.watermarkId = null;
  state.logoSet = null;
  if (files.length && !state.layers.logo) setLayer('logo'); // 传了 logo 自动切到 Logo 水印页
  const names = files.map((f) => f.name);
  $('wm-name').textContent = files.length
    ? (files.length > 1 ? `${files.length} 个文件：` : '') + (names.join('、').length > 60 ? names.join('、').slice(0, 60) + '…' : names.join('、'))
    : '未选择';
  // 换文件：清空裁剪状态
  state.crops = files.map(() => null);
  state.editingIdx = 0;
  cropMode = false; dragStart = null;
  hideRect();
  renderLogoList();
  renderGroups();
  updateCropUI();
  prepareWatermark();
}

function removeWmFile(index) {
  if (index < 0 || index >= state.wmFiles.length) return;
  state.wmFiles.splice(index, 1);
  state.crops.splice(index, 1);
  state.watermarkId = null;
  if (state.wmFiles.length && state.logoSet) {
    state.logoSet = { ...state.logoSet, id: null, logos: state.logoSet.logos.filter((_, i) => i !== index) };
  } else if (!state.wmFiles.length) {
    state.logoSet = null;
  }

  // 移除 logo 时按新序号重映射每个分组，并保持比例对应原 logo。
  state.groups = state.groups.map((g) => {
    const entries = (g.logos || []).map((logoIndex, k) => ({
      logoIndex,
      ratio: g.ratios && g.ratios[k] || 1,
    })).filter(({ logoIndex }) => logoIndex !== index)
      .map(({ logoIndex, ratio }) => ({ logoIndex: logoIndex > index ? logoIndex - 1 : logoIndex, ratio }));
    return { ...g, logos: entries.map((entry) => entry.logoIndex), ratios: entries.map((entry) => entry.ratio) };
  }).filter((g) => g.logos.length);

  if (state.wmFiles.length && !state.groups.length) {
    state.groups = [defaultGroup(state.wmFiles.map((_, i) => i))];
  }
  if (state.editingIdx === index) state.editingIdx = Math.min(index, Math.max(0, state.wmFiles.length - 1));
  else if (state.editingIdx > index) state.editingIdx -= 1;
  if (!state.wmFiles.length) {
    state.editingIdx = 0;
    cropMode = false;
    dragStart = null;
    hideRect();
  }

  const names = state.wmFiles.map((f) => f.name);
  $('wm-name').textContent = names.length
    ? (names.length > 1 ? `${names.length} 个文件：` : '') + (names.join('、').length > 60 ? names.join('、').slice(0, 60) + '…' : names.join('、'))
    : '未选择';
  renderLogoList();
  renderGroups();
  updateCropUI();
  prepareWatermark();
}

// ---------- logo 列表（点击选中某个 logo 进行框选裁剪） ----------
function renderLogoList() {
  const box = $('logo-list');
  const logos = state.logoSet ? state.logoSet.logos : [];
  if (!logos.length) { box.innerHTML = '<span class="muted">未添加 logo</span>'; return; }
  box.innerHTML = logos.map((l, i) => `
    <div class="logo-item ${i === state.editingIdx ? 'on' : ''}" data-i="${i}" title="${esc(l.name)}（点击选中后可框选裁剪）">
      <img src="${l.preview}" alt="">
      <div class="li-meta"><b>${esc(l.name.length > 14 ? l.name.slice(0, 13) + '…' : l.name)}</b>
        <span>${l.width}×${l.height}${l.monochrome ? ' · 纯黑白' : ' · 含彩色'}${state.crops[i] ? ' · ✂' : ''}</span></div>
      <button type="button" class="li-remove" data-i="${i}" aria-label="移除 ${esc(l.name)}" title="移除此 logo">×</button>
    </div>`).join('');
  box.querySelectorAll('.logo-item').forEach((el) => el.addEventListener('click', () => {
    state.editingIdx = +el.dataset.i;
    renderLogoList();
    if (cropMode) {
      const src = logoSource(state.editingIdx);
      if (src) $('wm-preview').src = src;
      if (state.crops[state.editingIdx]) drawRectPct(state.crops[state.editingIdx]); else hideRect();
    }
    updateCropUI();
  }));
  box.querySelectorAll('.li-remove').forEach((button) => button.addEventListener('click', (e) => {
    e.stopPropagation();
    removeWmFile(+button.dataset.i);
  }));
}

// ---------- 分组（每组：logo 组合 + 九宫格定位 + 大小/间距/比例） ----------
const POS_NAMES = { nw: '左上', n: '上', ne: '右上', w: '左', c: '中', e: '右', sw: '左下', s: '下', se: '右下' };

function renderGroups() {
  updateAutoColorUI(); // 分组变动会改变哪些组能自动换色
  const box = $('groups-box');
  destroyDDWithin(box); // 重建前回收旧的自定义下拉实例，避免注册表累积
  if (!state.groups.length) {
    box.innerHTML = '<div class="muted">还没有分组：点「＋ 添加分组」，每组可放 1 个或多个 logo</div>';
    return;
  }
  const logos = state.logoSet ? state.logoSet.logos : [];
  box.innerHTML = state.groups.map((g, gi) => {
    const multi = g.logos.length > 1;
    // 只剩一个分组时不显示删除：最少保留 1 组，删掉最后一张卡会让整个分组区变空
    const canDel = state.groups.length > 1;
    return `
    <div class="group-card" data-gi="${gi}">
      <div class="row-inline gc-head">
        <b>分组 ${gi + 1}</b>
        <span class="gc-logos">${logos.map((l, li) => `
          <label class="gc-logo ${g.logos.includes(li) ? 'on' : ''}" title="${esc(l.name)}">
            <input type="checkbox" data-li="${li}" ${g.logos.includes(li) ? 'checked' : ''}>
            <img src="${l.preview}" alt=""><span>${li + 1}</span>
          </label>`).join('')}</span>
      </div>
      <div class="row-inline gc-ctrl">
        <div class="field"><label>位置</label>
          <div class="grid9 gc-pos">${Object.entries(POS_NAMES).map(([k, v]) =>
            `<button data-pos="${k}" class="${g.position === k ? 'on' : ''}" title="${v}">${v}</button>`).join('')}</div>
        </div>
        ${multi ? `
        <div class="field"><label>排列</label>
          <select class="gc-dir">
            <option value="h" ${g.direction !== 'v' ? 'selected' : ''}>横排</option>
            <option value="v" ${g.direction === 'v' ? 'selected' : ''}>竖排</option>
          </select></div>` : ''}
        <div class="field"><label>大小 <b class="gc-sv">${esc(g.sizePct)}</b>%</label>
          <input type="range" class="gc-size" min="2" max="90" value="${esc(g.sizePct)}"></div>
        <div class="field"><label>边距 <b class="gc-mv">${esc(g.marginPct)}</b>%</label>
          <input type="range" class="gc-mg" min="0" max="25" value="${esc(g.marginPct)}"></div>
        ${multi ? `
        <div class="field ${g.direction === 'v' ? 'dim' : ''}"><label>水平间距 <b class="gc-gxv">${esc(g.gapX)}</b></label>
          <input type="range" class="gc-gapx" min="0" max="100" value="${esc(g.gapX)}"></div>
        <div class="field ${g.direction === 'h' ? 'dim' : ''}"><label>垂直间距 <b class="gc-gyv">${esc(g.gapY)}</b></label>
          <input type="range" class="gc-gapy" min="0" max="100" value="${esc(g.gapY)}"></div>
        ${g.logos.map((li, k) => `
        <div class="field"><label>logo ${li + 1} ${g.direction === 'v' ? '宽' : '高'}比 <b class="gc-rv" data-k="${k}">${(g.ratios[k] || 1).toFixed(2)}</b></label>
          <input type="range" class="gc-ratio" data-k="${k}" min="0.2" max="3" step="0.05" value="${g.ratios[k] || 1}"></div>`).join('')}` : ''}
        <div class="field"><label>不透明度 <b class="gc-ov">${esc(g.opacity)}</b></label>
          <input type="range" class="gc-op" min="5" max="100" value="${esc(g.opacity)}"></div>
      </div>
      ${canDel ? `<button class="btn tiny gc-del" data-gi="${gi}">✕ 删除分组</button>` : ''}
    </div>`;
  }).join('');
  bindGroupEvents();
}

function bindGroupEvents() {
  const box = $('groups-box');
  box.querySelectorAll('.group-card').forEach((card) => {
    const gi = +card.dataset.gi;
    const g = state.groups[gi];
    // 只剩一个分组时没有删除按钮（见 renderGroups 的 canDel）
    const del = card.querySelector('.gc-del');
    if (del) del.addEventListener('click', () => {
      state.groups.splice(gi, 1);
      renderGroups(); refreshPreview();
    });
    card.querySelectorAll('.gc-logo input').forEach((c) => c.addEventListener('change', () => {
      const li = +c.dataset.li;
      if (c.checked) { if (!g.logos.includes(li)) g.logos.push(li); }
      else g.logos = g.logos.filter((x) => x !== li);
      const old = g.ratios;
      g.ratios = g.logos.map((_, k) => old[k] || 1);
      renderGroups(); refreshPreview();
    }));
    card.querySelectorAll('.gc-pos button').forEach((b) => b.addEventListener('click', () => {
      card.querySelectorAll('.gc-pos button').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      g.position = b.dataset.pos;
      refreshPreview();
    }));
    const dir = card.querySelector('.gc-dir');
    if (dir) dir.addEventListener('change', () => { g.direction = dir.value; renderGroups(); refreshPreview(); });
    const bindSlider = (cls, fn) => {
      const el = card.querySelector(cls);
      if (el) el.addEventListener('input', () => { fn(+el.value); refreshPreview(); });
    };
    bindSlider('.gc-size', (v) => { g.sizePct = v; card.querySelector('.gc-sv').textContent = v; });
    bindSlider('.gc-mg', (v) => { g.marginPct = v; card.querySelector('.gc-mv').textContent = v; });
    bindSlider('.gc-gapx', (v) => { g.gapX = v; card.querySelector('.gc-gxv').textContent = v; });
    bindSlider('.gc-gapy', (v) => { g.gapY = v; card.querySelector('.gc-gyv').textContent = v; });
    bindSlider('.gc-op', (v) => { g.opacity = v; card.querySelector('.gc-ov').textContent = v; });
    card.querySelectorAll('.gc-ratio').forEach((el) => el.addEventListener('input', () => {
      const k = +el.dataset.k;
      g.ratios[k] = +el.value;
      const lbl = card.querySelector(`.gc-rv[data-k="${k}"]`);
      if (lbl) lbl.textContent = (+el.value).toFixed(2);
      refreshPreview();
    }));
    // 动态生成的「排列」下拉也走统一的自定义下拉组件
    if (dir) enhanceSelect(dir);
  });
}

function addGroup() {
  if (!state.logoSet || !state.logoSet.logos.length) return;
  state.groups.push(defaultGroup([0]));
  renderGroups();
  refreshPreview();
}

// ---------- 相机参数水印 ----------
// 与水印分组并列，但配置只有一份（同一批照片通常一台相机），
// 勾选后作为「额外的一组」追加到 groups 末尾交给服务端。
const EXIF_DEFAULT_FIELDS = ['camera', 'lens', 'exposure', 'date'];

const exifUI = {
  // 字段元信息由服务端给（/api/exif-fields），避免前后端两份清单失配
  meta: [],
  selected: EXIF_DEFAULT_FIELDS.slice(),
  // 字体清单同理由服务端给（/api/fonts）：它只列本机真装了的字体。
  // 这点很要紧 —— librsvg 找不到字体时不报错，会悄悄回落默认字体，
  // 界面上给一份「全平台通用」的清单等于给出一堆选了没变化的选项
  fonts: [],
  fontDefault: 'sans-serif',
};

/** 当前选中的字体族；清单没加载出来时回落默认族 */
function currentFontFamily() {
  const v = $('exif-font') && $('exif-font').value;
  return v || exifUI.fontDefault;
}

/** 设字体：清单里没有这个名字（方案存了一款本机没装的）就回落默认族 */
function setFontFamily(family) {
  const sel = $('exif-font');
  if (sel && [...sel.options].some((o) => o.value === family)) sel.value = family;
  else if (sel) sel.value = exifUI.fontDefault;
}

async function loadFonts() {
  try {
    const r = await api('/api/fonts');
    exifUI.fonts = Array.isArray(r.fonts) ? r.fonts : [];
    if (typeof r.default === 'string') exifUI.fontDefault = r.default;
  } catch {
    exifUI.fonts = []; // 拿不到就只留默认族，不给一份可能装不上的清单
  }
  const sel = $('exif-font');
  if (!sel) return;
  // 保留当前选中项（切页、恢复方案时不该被重置）
  const keep = sel.value || exifUI.fontDefault;
  sel.innerHTML = '';
  if (!exifUI.fonts.length) {
    const o = document.createElement('option');
    o.value = exifUI.fontDefault; o.textContent = '系统默认';
    sel.appendChild(o);
  } else {
    // 按 kind 分组：中文正文 / 西文 / 等宽 / 通用族
    const GROUPS = [['cjk', '中文'], ['latin', '西文'], ['mono', '等宽'], ['generic', '通用']];
    for (const [kind, title] of GROUPS) {
      const list = exifUI.fonts.filter((f) => f.kind === kind);
      if (!list.length) continue;
      const og = document.createElement('optgroup');
      og.label = title;
      for (const f of list) {
        const o = document.createElement('option');
        o.value = f.family;
        o.textContent = f.note ? `${f.label}（${f.note}）` : f.label;
        og.appendChild(o);
      }
      sel.appendChild(og);
    }
  }
  // 旧方案存的字体这台上没装 → 留在默认族，别把 select 留在一个不存在的选项上
  const has = [...sel.options].some((o) => o.value === keep);
  sel.value = has ? keep : exifUI.fontDefault;
  // 清单是异步到的，若这个 select 已被 enhanceSelect 包过，按钮上的当前项文字要跟着刷
  refreshDD(sel);
}

async function loadExifFields() {
  try {
    const r = await api('/api/exif-fields');
    exifUI.meta = Array.isArray(r.fields) ? r.fields : [];
  } catch {
    // 接口拿不到就退回默认清单，功能不至于不可用
    exifUI.meta = EXIF_DEFAULT_FIELDS.map((k) => ({ key: k, label: k, hint: '' }));
  }
  renderExifFields();
}

function renderExifFields() {
  const box = $('exif-fields');
  if (!box) return;
  box.innerHTML = exifUI.meta.map((f) => `
    <label title="${esc(f.hint || '')}">
      <input type="checkbox" data-ek="${esc(f.key)}" ${exifUI.selected.includes(f.key) ? 'checked' : ''}>
      <span>${esc(f.label)}</span>
      <span class="hint">${esc(f.hint || '')}</span>
    </label>`).join('');
  box.querySelectorAll('input[data-ek]').forEach((el) => {
    el.addEventListener('change', () => {
      const k = el.dataset.ek;
      const i = exifUI.selected.indexOf(k);
      if (el.checked && i < 0) exifUI.selected.push(k);
      else if (!el.checked && i >= 0) exifUI.selected.splice(i, 1);
      // 至少留一项，否则等于开着这个功能却什么都不输出
      if (!exifUI.selected.length) { el.checked = true; exifUI.selected.push(k); }
      syncExifSample();
      refreshPreview();
    });
  });
}

/** 位置九宫格（与分组卡同款，但作用于文字这一组） */
function renderExifPos() {
  const box = $('exif-pos');
  if (!box) return;
  const cur = exifUI.pos || 'se';
  box.innerHTML = Object.entries(POS_NAMES).map(([k, v]) =>
    `<button type="button" data-epos="${k}" class="${cur === k ? 'on' : ''}" title="${v}">${v}</button>`).join('');
  box.querySelectorAll('button[data-epos]').forEach((b) => {
    b.addEventListener('click', () => {
      exifUI.pos = b.dataset.epos;
      box.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      refreshPreview();
    });
  });
}

/** 用本地拼出的示例文案预览这一组会输出什么（真正的文字由服务端按每张图的 EXIF 生成） */
function exifSampleText() {
  const parts = exifUI.selected.map((k) => {
    const m = exifUI.meta.find((x) => x.key === k);
    return m && m.hint ? m.hint : '';
  }).filter(Boolean);
  if (!parts.length) return '—';
  const sep = $('exif-sep') ? $('exif-sep').value : ' · ';
  const pre = $('exif-prefix') ? $('exif-prefix').value : '';
  const suf = $('exif-suffix') ? $('exif-suffix').value : '';
  return `${pre}${parts.join(sep)}${suf}`;
}
function syncExifSample() {
  const el = $('exif-sample');
  if (el) el.textContent = exifSampleText();
}

/** 勾选状态 → 面板显隐；关掉时把这一组从 groups 里摘掉（由 exifGroupDef 决定是否追加） */
function updateExifUI() {
  syncExifSample();
}

/** 文字组定义（读界面配置；不判图层/样式门控，供 exifGroupDef 与缩略图共用） */
function textSpecDef() {
  const fields = exifUI.selected.slice();
  if (!fields.length) return null;
  const color = $('exif-color').value;
  return {
    text: {
      enabled: true,
      fields,
      color,
      fontFamily: currentFontFamily(),
      fontWeight: $('exif-weight').value,
      separator: $('exif-sep').value,
      prefix: $('exif-prefix').value,
      suffix: $('exif-suffix').value,
    },
    position: exifUI.pos || 'se',
    sizePct: +$('exif-size').value,
    marginPct: +$('exif-mg').value,
    opacity: +$('exif-op').value,
    autoColor: $('exif-autocolor').checked,
  };
}

/** 相机参数组的定义：仅「文字 / 画框」页签选中且样式为浮动文字时生效 */
function exifGroupDef() {
  if (!state.layers.text) return null;
  if ($('exif-frame') && $('exif-frame').value) return null; // 容器样式：文字写进画框留白，走 options.frame
  return textSpecDef();
}

/** 组装 payload 的 groups：按当前标签页三选一，logo 分组 / 相机参数组 / Strava 运动组 */
function groupsForPayload() {
  if (state.layers.logo) return state.groups.map((g) => ({ ...g }));
  if (state.layers.text) {
    const eg = exifGroupDef();
    return eg ? [eg] : [];
  }
  if (state.layers.strava) {
    const sg = stravaGroupDef();
    return sg ? [sg] : [];
  }
  return [];
}

/** 方案恢复：把存下来的相机参数组回填到 UI（传 null 表示这套方案没开这项） */
function applyExifGroup(g) {
  const on = isTextGroup(g);
  if (!on) {
    // 老方案没有这一项：清成默认值，别把上一次的配置留在界面上
    exifUI.selected = EXIF_DEFAULT_FIELDS.slice();
    exifUI.pos = 'se';
    $('exif-color').value = '#ffffff';
    setFontFamily(exifUI.fontDefault);
    $('exif-weight').value = 'bold';
    $('exif-sep').value = ' · ';
    $('exif-prefix').value = '';
    $('exif-suffix').value = '';
    $('exif-size').value = 30; $('exif-sizev').textContent = '30';
    $('exif-mg').value = 3; $('exif-mgv').textContent = '3';
    $('exif-op').value = 90; $('exif-opv').textContent = '90';
    $('exif-autocolor').checked = false;
  } else {
    const t = g.text;
    exifUI.selected = (Array.isArray(t.fields) ? t.fields : []).slice();
    exifUI.pos = g.position || 'se';
    if (t.color) $('exif-color').value = t.color;
    if (t.fontFamily) setFontFamily(t.fontFamily);
    if (t.fontWeight) $('exif-weight').value = t.fontWeight;
    if (typeof t.separator === 'string') $('exif-sep').value = t.separator;
    $('exif-prefix').value = t.prefix || '';
    $('exif-suffix').value = t.suffix || '';
    const set = (id, lv, v) => { $(id).value = v; $(lv).textContent = v; };
    set('exif-size', 'exif-sizev', g.sizePct ?? 30);
    set('exif-mg', 'exif-mgv', g.marginPct ?? 3);
    set('exif-op', 'exif-opv', g.opacity ?? 90);
    $('exif-autocolor').checked = !!g.autoColor;
  }
  renderExifFields();
  renderExifPos();
  if ($('exif-sep')) refreshDD();
  updateExifUI();
}

/** 方案恢复：把 options.frame 回填到 UI */
function applyFrameOpt(f) {
  const has = !!(f && f.style);
  $('exif-frame').value = has ? f.style : '';
  $('exif-frame-align').value = (f && f.align) || 'left';
  if (f && f.bg) $('exif-frame-bg').value = f.bg;
  $('exif-line1').value = has && Array.isArray(f.lines) ? (f.lines[0] || '') : '';
  $('exif-line2').value = has && Array.isArray(f.lines) ? (f.lines[1] || '') : '';
  // 字体与浮动文字共用一套：画框存的和文字组存的是同一个字段，谁后恢复谁说了算
  if (has && f.fontFamily) setFontFamily(f.fontFamily);
  refreshDD($('exif-frame'));
  refreshDD($('exif-frame-align'));
  updateFrameUI();
}

function bindExifUI() {
  if (!$('exif-color')) return;
  ['exif-sep', 'exif-prefix', 'exif-suffix', 'exif-color', 'exif-weight', 'exif-font'].forEach((id) => {
    $(id).addEventListener('change', () => { syncExifSample(); refreshPreview(); });
    $(id).addEventListener('input', syncExifSample);
  });
  $('exif-autocolor').addEventListener('change', refreshPreview);
  // 滑杆：数字跟手 + 防抖重绘预览
  [['exif-size', 'exif-sizev'], ['exif-mg', 'exif-mgv'], ['exif-op', 'exif-opv']].forEach(([sl, lb]) => {
    $(sl).addEventListener('input', () => { $(lb).textContent = $(sl).value; refreshPreview(); });
  });
  ['exif-frame', 'exif-frame-align'].forEach((id) => {
    $(id).addEventListener('change', () => { updateFrameUI(); refreshPreview(); });
  });
  ['exif-line1', 'exif-line2'].forEach((id) => {
    $(id).addEventListener('change', refreshPreview);
  });
  $('exif-frame-bg').addEventListener('change', refreshPreview);
  renderExifPos();
  updateExifUI();
  updateFrameUI();
}

// ---------- Strava 运动水印 ----------
const STRAVA_DEFAULT_METRICS = ['distance', 'speedOrPace', 'time', 'elevGain', 'avgPower', 'avgHr'];
const stravaUI = {
  meta: null,
  trackId: null,
  summary: null,
  activities: [],
  panelOpen: false,
  preset: 'classic',
  brandStyle: 'strava-orange',
  font: 'sans',
  routeColor: '#fc4c02',
  textTheme: 'light',
  aspect: 'auto',
  scale: 2,
  lineWidth: 7,
  unit: 'metric',
  speedMode: 'auto',
  showRoute: true,
  showStart: true,
  showEnd: true,
  showDate: false,
  showCps: true,
  title: null,
  metrics: STRAVA_DEFAULT_METRICS.slice(),
  i0: 0,
  i1: 0,
  pos: 'se',
  sizePct: 32,
  marginPct: 3,
  opacity: 95,
  autoColor: false,
  routeScale: 1,
  textScale: 1,
};

function fmtStravaDur(sec) {
  if (sec == null || !Number.isFinite(sec)) return '--';
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m${String(r).padStart(2, '0')}s`;
  return `${r}s`;
}

function renderStravaPos() {
  const box = $('strava-pos');
  if (!box) return;
  const cur = stravaUI.pos || 'se';
  box.innerHTML = Object.entries(POS_NAMES).map(([k, v]) =>
    `<button type="button" data-spos="${k}" class="${cur === k ? 'on' : ''}" title="${v}">${v}</button>`).join('');
  box.querySelectorAll('button[data-spos]').forEach((b) => {
    b.addEventListener('click', () => {
      stravaUI.pos = b.dataset.spos;
      box.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      refreshPreview();
    });
  });
}

const STRAVA_PRESET_ICONS = {
  classic:     '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="1" width="14" height="14" rx="2" opacity=".45"/><path d="M6 5h8M5 8.5h10M7 12h6" stroke-linecap="round"/></svg>',
  frostedCard: '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="1.5" width="16" height="13" rx="2.5"/><path d="M5 5.5c2-2 4 1 6-1s2-1 4 0" stroke-linecap="round"/><rect x="4.5" y="9" width="5" height="3.5" rx="1"/><rect x="10.5" y="9" width="5" height="3.5" rx="1"/></svg>',
  magazine:    '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 2.5h14M5 6.5h10" stroke-linecap="round"/><path d="M5 6.5h10" stroke-width="2.6"/><path d="M3 11.5h14M6.5 11.5v3M13.5 11.5v3" stroke-linecap="round"/></svg>',
  pills:       '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="2" width="11" height="3.5" rx="1.7"/><rect x="6" y="6.5" width="11" height="3.5" rx="1.7"/><rect x="3" y="11" width="10" height="3.5" rx="1.7"/></svg>',
  dotted:      '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 4c3-2 6 2 12-1" stroke-linecap="round"/><path d="M3 8.5h4M13 8.5h4M3 12h5M12 12h5" stroke-linecap="round"/><circle cx="10" cy="8.5" r=".7" fill="currentColor"/><circle cx="10" cy="12" r=".7" fill="currentColor"/></svg>',
  receipt:     '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M4 1.5h12v12l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5-2 1.5z"/><path d="M6.5 5.5h7M6.5 8.5h7" stroke-linecap="round"/></svg>',
  medal:       '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="10" cy="6" r="4.2"/><path d="M6 12.5h8M4.5 14.5h11" stroke-linecap="round"/></svg>',
  cornerStamp: '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="1.5" width="14" height="13" rx="2.5"/><path d="M6 4.5v3M6 10h6M6 12.5h8" stroke-linecap="round"/></svg>',
  routeOnly:   '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 12.5C5 7 9 11 11 6.5S15 4 16.5 3.5" stroke-linecap="round"/><circle cx="4" cy="12.5" r="1.4" fill="currentColor"/><circle cx="16.5" cy="3.5" r="1.4" fill="currentColor"/></svg>',
  split:       '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 11.5C4.5 6 7 9 9.5 4.5" stroke-linecap="round"/><path d="M12 4.5h5M12 8h5M12 11.5h5" stroke-linecap="round"/></svg>',
  leftRail:    '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 2.5v11" stroke-width="2.2" stroke-linecap="round"/><path d="M5.5 4.5h3M5.5 8h3M5.5 11.5h3M11.5 11.5c2-5 4-2 5.5-7" stroke-linecap="round"/></svg>',
  bar:         '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 7.5C6.5 3 10 8 16 3.5" stroke-linecap="round"/><path d="M3 12.5h3.5M8.2 12.5h3.5M13.5 12.5H17" stroke-linecap="round" stroke-width="2"/></svg>',
  minimalDual: '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 6.5C7 3 11 6.5 16 3" stroke-linecap="round"/><path d="M3 9.5h14" opacity=".6"/><path d="M3 12.5h4M8.5 12.5h4M14 12.5h3" stroke-linecap="round"/></svg>',
  stravaPro:   '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="4" width="5" height="8" rx="1"/><path d="M9 6h3.5M9 10h4.5" stroke-linecap="round"/><path d="M15.5 6h2M15.5 10h2" stroke-linecap="round"/></svg>',
  climb:       '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 5c3-2.5 7 1.5 14-2" stroke-linecap="round"/><path d="M3 11l4-3 4 1.5 6-3V11z" opacity=".8"/><path d="M3 13.5h14" stroke-linecap="round"/></svg>',
  hud:         '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 5V2.5h2.5M15.5 2.5H18V5M2 11v2.5h2.5M15.5 13.5H18V11" stroke-linecap="round"/><path d="M4.5 11.5l3.5-2.5 3 1.5 4.5-3" stroke-linecap="round"/></svg>',
  badge:       '<svg viewBox="0 0 20 16" width="18" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 7c2.5-3.5 6 0 10-3" stroke-linecap="round"/><path d="M4 12h3M8.5 12h3M13 12h3" stroke-linecap="round"/></svg>',
};

function renderStravaPresets() {
  const box = $('strava-presets');
  if (!box) return;
  const list = (stravaUI.meta && stravaUI.meta.presets) || [];
  box.innerHTML = list.map((p) => {
    const ic = STRAVA_PRESET_ICONS[p.id] || STRAVA_PRESET_ICONS.badge;
    return `<button type="button" class="strava-preset-btn${stravaUI.preset === p.id ? ' on' : ''}" data-spreset="${esc(p.id)}" title="${esc(p.zh)}"><span class="strava-preset-ic" aria-hidden="true">${ic}</span><span class="strava-preset-name">${esc(p.zh)}</span></button>`;
  }).join('');
  box.querySelectorAll('[data-spreset]').forEach((b) => b.addEventListener('click', () => {
    stravaUI.preset = b.dataset.spreset;
    renderStravaPresets();
    refreshPreview();
  }));
}

function renderStravaFonts() {
  const box = $('strava-fonts');
  if (!box) return;
  const list = (stravaUI.meta && stravaUI.meta.fonts) || [];
  box.innerHTML = list.map((f) => {
    const st = `font-family:${esc(f.family)};font-weight:${f.w || '700'};font-style:${f.style || 'normal'};letter-spacing:${f.tracking ? `${f.tracking}em` : '0'}`;
    return `<button type="button" class="strava-font-btn${stravaUI.font === f.id ? ' on' : ''}" data-sfont="${esc(f.id)}" title="${esc(f.zh)}"><span class="strava-font-sample" style="${st}">${esc(f.sample || '42.8km')}</span><span class="strava-font-name">${esc(f.zh)}</span></button>`;
  }).join('');
  const cur = list.find((f) => f.id === stravaUI.font) || list[0];
  if ($('strava-font-cur') && cur) $('strava-font-cur').textContent = `${cur.zh} · ${list.length} 款`;
  box.querySelectorAll('[data-sfont]').forEach((b) => b.addEventListener('click', () => {
    stravaUI.font = b.dataset.sfont;
    renderStravaFonts();
    refreshPreview();
  }));
}

function renderStravaColors() {
  const box = $('strava-colors');
  if (!box) return;
  const list = (stravaUI.meta && stravaUI.meta.colors) || [];
  box.innerHTML = list.map((c) =>
    `<button type="button" class="strava-swatch${stravaUI.routeColor === c.id ? ' on' : ''}" data-scolor="${esc(c.id)}" title="${esc(c.zh)}" style="background:${esc(c.hex)}"></button>`
  ).join('');
  box.querySelectorAll('[data-scolor]').forEach((b) => b.addEventListener('click', () => {
    stravaUI.routeColor = b.dataset.scolor;
    renderStravaColors();
    refreshPreview();
  }));
}

function renderStravaSelects() {
  const meta = stravaUI.meta || {};
  const bSel = $('strava-brand');
  if (bSel && Array.isArray(meta.brandStyles)) {
    bSel.innerHTML = meta.brandStyles.map((b) => `<option value="${esc(b.id)}">${esc(b.zh)}</option>`).join('');
    bSel.value = stravaUI.brandStyle;
    refreshDD(bSel);
  }
  renderStravaFonts();
}

function renderStravaMetrics() {
  const box = $('strava-metrics');
  if (!box) return;
  const sum = stravaUI.summary;
  if (!sum || !Array.isArray(sum.availableMetrics) || !sum.availableMetrics.length) {
    box.innerHTML = '<span class="muted">导入运动轨迹后勾选要展示的指标</span>';
    return;
  }
  box.innerHTML = sum.availableMetrics.map((m) => {
    const on = stravaUI.metrics.includes(m.key) || stravaUI.metrics.includes(m.actualKey);
    return `<label title="${esc(m.label)}">
      <input type="checkbox" data-sm="${esc(m.key)}" ${on ? 'checked' : ''}>
      <span>${esc(m.label)}</span>
      <span class="hint">${esc(m.text)}</span>
    </label>`;
  }).join('');
  box.querySelectorAll('input[data-sm]').forEach((el) => el.addEventListener('change', () => {
    const k = el.dataset.sm;
    const clean = stravaUI.metrics.filter((x) => x !== k && !(k === 'speedOrPace' && (x === 'speed' || x === 'pace')));
    if (el.checked) clean.push(k);
    stravaUI.metrics = clean;
    refreshPreview();
  }));
}

function renderStravaMiniProfile() {
  const host = $('strava-mini-profile');
  const sum = stravaUI.summary;
  if (!host || !sum) return;
  const prof = sum.miniProfile || [];
  if (prof.length < 2) {
    host.innerHTML = '';
    host.classList.add('hidden');
    return;
  }
  host.classList.remove('hidden');
  let minE = Infinity, maxE = -Infinity;
  for (const p of prof) { if (p.ele < minE) minE = p.ele; if (p.ele > maxE) maxE = p.ele; }
  const spanE = Math.max(5, maxE - minE);
  const W = 480, H = 42, maxI = Math.max(1, (sum.pointCount || 1) - 1);
  const pts = prof.map((p) => {
    const x = (p.idx / maxI) * W;
    const y = H - 3 - ((p.ele - minE) / spanE) * (H - 8);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const x0 = ((stravaUI.i0 / maxI) * W).toFixed(1);
  const x1 = ((stravaUI.i1 / maxI) * W).toFixed(1);
  const wSel = Math.max(2, Number(x1) - Number(x0));
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <polygon points="0,${H} ${pts} ${W},${H}" fill="rgba(148,163,184,0.22)"/>
    <polyline points="${pts}" fill="none" stroke="rgba(148,163,184,0.65)" stroke-width="1.4"/>
    <rect x="${x0}" y="0" width="${wSel}" height="${H}" fill="rgba(252,76,2,0.18)"/>
    <line x1="${x0}" y1="0" x2="${x0}" y2="${H}" stroke="#10b981" stroke-width="2"/>
    <line x1="${x1}" y1="0" x2="${x1}" y2="${H}" stroke="#ef4444" stroke-width="2"/>
  </svg>`;
}

function renderStravaTrackCard() {
  const sum = stravaUI.summary;
  const badge = $('strava-track-badge');
  const card = $('strava-track-card');
  if (!sum || !stravaUI.trackId) {
    if (badge) badge.textContent = '未导入运动轨迹';
    if (card) card.classList.add('hidden');
    renderStravaMetrics();
    return;
  }
  const st = sum.stats || sum.fullStats || {};
  const kindTag = sum.kind === 'db' ? 'Panel' : String(sum.kind || '').toUpperCase();
  const parts = [kindTag, `${Number(st.distanceKm || 0).toFixed(2)} km`];
  if (st.moveTimeSec != null) parts.push(fmtStravaDur(st.moveTimeSec));
  if (st.elevGain != null) parts.push(`↑${st.elevGain}m`);
  if (st.avgPower != null) parts.push(`${st.avgPower}W`);
  if (st.avgHr != null) parts.push(`${st.avgHr}bpm`);
  if (badge) badge.textContent = `${sum.title || sum.name} · ${Number(st.distanceKm || 0).toFixed(1)} km`;
  if (card) card.classList.remove('hidden');
  if ($('strava-track-title')) $('strava-track-title').textContent = sum.title || sum.name || '未命名活动';
  if ($('strava-track-meta')) $('strava-track-meta').textContent = parts.join(' · ');

  const cropWrap = $('strava-crop-wrap');
  const n = sum.pointCount || 0;
  if (cropWrap) {
    cropWrap.classList.toggle('hidden', n <= 1);
    if (n > 1) {
      $('strava-i0').max = String(n - 1);
      $('strava-i1').max = String(n - 1);
      $('strava-i0').value = String(stravaUI.i0);
      $('strava-i1').value = String(stravaUI.i1);
      if ($('strava-crop-info')) {
        $('strava-crop-info').textContent = `点 ${stravaUI.i0 + 1}..${stravaUI.i1 + 1} / ${n} · ${Number(st.distanceKm || 0).toFixed(2)} km`;
      }
      renderStravaMiniProfile();
    }
  }
  renderStravaMetrics();
}

function setStravaTrack(summary, resetTitle = false) {
  stravaUI.trackId = summary ? summary.trackId : null;
  stravaUI.summary = summary || null;
  const maxIdx = summary && summary.pointCount > 0 ? summary.pointCount - 1 : 0;
  stravaUI.i0 = 0;
  stravaUI.i1 = maxIdx;
  if (resetTitle && summary) {
    stravaUI.title = summary.title || '';
    if ($('strava-title')) $('strava-title').value = stravaUI.title;
  }
  renderStravaTrackCard();
  updateRun();
  refreshPreview();
}

const refreshStravaStats = debounce(async () => {
  if (!stravaUI.trackId) return;
  try {
    const r = await api('/api/strava/stats', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trackId: stravaUI.trackId, i0: stravaUI.i0, i1: stravaUI.i1,
        unit: stravaUI.unit, speedMode: stravaUI.speedMode,
      }),
    });
    stravaUI.summary = r;
    renderStravaTrackCard();
    refreshPreview();
  } catch { /* ignore */ }
}, 180);

function stravaGroupDef() {
  if (!state.layers.strava || !stravaUI.trackId) return null;
  const st = stravaUI.summary && (stravaUI.summary.stats || stravaUI.summary.fullStats);
  return {
    strava: {
      enabled: true,
      trackId: stravaUI.trackId,
      stravaFile: stravaUI.stravaFile || null,
      sourceMeta: stravaUI.summary ? {
        kind: stravaUI.summary.kind,
        name: stravaUI.summary.name,
        title: stravaUI.summary.title,
        distanceKm: st && st.distanceKm != null ? Math.round(st.distanceKm * 100) / 100 : null,
      } : null,
      preset: stravaUI.preset,
      brandStyle: stravaUI.brandStyle,
      font: stravaUI.font,
      routeColor: stravaUI.routeColor,
      textTheme: stravaUI.textTheme,
      aspect: stravaUI.aspect,
      scale: stravaUI.scale,
      lineWidth: stravaUI.lineWidth,
      unit: stravaUI.unit,
      speedMode: stravaUI.speedMode,
      showRoute: stravaUI.showRoute,
      showStart: stravaUI.showStart,
      showEnd: stravaUI.showEnd,
      showDate: stravaUI.showDate,
      showCps: stravaUI.showCps,
      title: stravaUI.title,
      metrics: stravaUI.metrics.slice(),
      i0: stravaUI.i0,
      i1: stravaUI.i1,
      routeScale: stravaUI.routeScale,
      textScale: stravaUI.textScale,
    },
    position: stravaUI.pos || 'se',
    sizePct: stravaUI.sizePct,
    marginPct: stravaUI.marginPct,
    opacity: stravaUI.opacity,
    autoColor: stravaUI.autoColor,
  };
}

function applyStravaGroup(g, restoredTracks = []) {
  const on = isStravaGroup(g);
  if (!on) {
    stravaUI.stravaFile = null;
    return;
  }
  const s = g.strava;
  stravaUI.preset = s.preset || 'classic';
  stravaUI.brandStyle = s.brandStyle || 'strava-orange';
  stravaUI.font = s.font || 'sans';
  stravaUI.routeColor = s.routeColor || '#fc4c02';
  stravaUI.textTheme = s.textTheme || 'light';
  stravaUI.aspect = s.aspect || 'auto';
  stravaUI.scale = s.scale || 2;
  stravaUI.lineWidth = s.lineWidth ?? 7;
  stravaUI.unit = s.unit || 'metric';
  stravaUI.speedMode = s.speedMode || 'auto';
  stravaUI.showRoute = s.showRoute !== false;
  stravaUI.showStart = s.showStart !== false;
  stravaUI.showEnd = s.showEnd !== false;
  stravaUI.showDate = s.showDate === true;
  stravaUI.showCps = s.showCps !== false;
  stravaUI.title = s.title != null ? s.title : '';
  stravaUI.metrics = Array.isArray(s.metrics) && s.metrics.length ? s.metrics.slice() : STRAVA_DEFAULT_METRICS.slice();
  stravaUI.pos = g.position || 'se';
  stravaUI.sizePct = g.sizePct ?? 32;
  stravaUI.marginPct = g.marginPct ?? 3;
  stravaUI.opacity = g.opacity ?? 95;
  stravaUI.autoColor = !!g.autoColor;
  stravaUI.routeScale = s.routeScale ?? 1;
  stravaUI.textScale = s.textScale ?? 1;
  stravaUI.stravaFile = s.stravaFile || null;

  const hit = restoredTracks.find((x) => x.stravaFile === s.stravaFile) || restoredTracks[0];
  if (hit && hit.summary) {
    stravaUI.trackId = hit.trackId;
    stravaUI.summary = hit.summary;
    const maxIdx = Math.max(0, (hit.summary.pointCount || 1) - 1);
    stravaUI.i0 = s.i0 != null ? Math.min(maxIdx, Math.max(0, s.i0)) : 0;
    stravaUI.i1 = s.i1 != null ? Math.min(maxIdx, Math.max(stravaUI.i0, s.i1)) : maxIdx;
  }
  syncStravaControls();
}

function syncStravaControls() {
  renderStravaPresets();
  renderStravaColors();
  renderStravaSelects();
  renderStravaPos();
  if ($('strava-theme')) { $('strava-theme').value = stravaUI.textTheme; refreshDD($('strava-theme')); }
  if ($('strava-unit')) { $('strava-unit').value = stravaUI.unit; refreshDD($('strava-unit')); }
  if ($('strava-speedmode')) { $('strava-speedmode').value = stravaUI.speedMode; refreshDD($('strava-speedmode')); }
  if ($('strava-aspect')) { $('strava-aspect').value = stravaUI.aspect; refreshDD($('strava-aspect')); }
  if ($('strava-scale')) { $('strava-scale').value = String(stravaUI.scale); refreshDD($('strava-scale')); }
  if ($('strava-lw')) { $('strava-lw').value = stravaUI.lineWidth; $('strava-lwv').textContent = String(stravaUI.lineWidth); }
  if ($('strava-title')) $('strava-title').value = stravaUI.title ?? '';
  if ($('strava-show-route')) $('strava-show-route').checked = stravaUI.showRoute;
  if ($('strava-show-start')) $('strava-show-start').checked = stravaUI.showStart;
  if ($('strava-show-end')) $('strava-show-end').checked = stravaUI.showEnd;
  if ($('strava-show-date')) $('strava-show-date').checked = stravaUI.showDate;
  if ($('strava-show-cps')) $('strava-show-cps').checked = stravaUI.showCps;
  if ($('strava-size')) { $('strava-size').value = stravaUI.sizePct; $('strava-sizev').textContent = String(stravaUI.sizePct); }
  if ($('strava-mg')) { $('strava-mg').value = stravaUI.marginPct; $('strava-mgv').textContent = String(stravaUI.marginPct); }
  if ($('strava-op')) { $('strava-op').value = stravaUI.opacity; $('strava-opv').textContent = String(stravaUI.opacity); }
  if ($('strava-autocolor')) $('strava-autocolor').checked = stravaUI.autoColor;
  if ($('strava-rs')) { const p = Math.round(stravaUI.routeScale * 100); $('strava-rs').value = p; $('strava-rsv').textContent = String(p); }
  if ($('strava-ts')) { const p = Math.round(stravaUI.textScale * 100); $('strava-ts').value = p; $('strava-tsv').textContent = String(p); }
  renderStravaTrackCard();
}

async function uploadStravaFile(file) {
  if (!file) return;
  const badge = $('strava-track-badge');
  if (badge) badge.textContent = `解析 ${file.name}…`;
  try {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('unit', stravaUI.unit);
    fd.append('speedMode', stravaUI.speedMode);
    const summary = await api('/api/strava/parse', { method: 'POST', body: fd });
    stravaUI.stravaFile = null;
    if (!state.layers.strava) setLayer('strava');
    setStravaTrack(summary, true);
  } catch (e) {
    if (badge) badge.textContent = '✗ ' + e.message;
  }
}

async function fetchStravaActivities() {
  const urlInp = $('strava-panel-url');
  const tokInp = $('strava-panel-token');
  const status = $('strava-panel-status');
  const listEl = $('strava-activity-list');
  const baseUrl = (urlInp ? urlInp.value : '').trim();
  const token = tokInp ? tokInp.value.trim() : '';
  const search = $('strava-panel-search') ? $('strava-panel-search').value.trim() : '';
  if (!baseUrl) { if (status) status.textContent = '请填写 Strava Panel 服务地址'; return; }
  localStorage.setItem('imgmark_strava_url', baseUrl);
  if (token) localStorage.setItem('imgmark_strava_token', token);
  else localStorage.removeItem('imgmark_strava_token');

  if (status) status.textContent = '正在连接 Strava Panel 拉取活动…';
  try {
    const r = await api('/api/strava/panel/activities', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, token, search, limit: 30 }),
    });
    const acts = Array.isArray(r.activities) ? r.activities : [];
    stravaUI.activities = acts;
    if (status) status.textContent = acts.length ? `已获取 ${acts.length} 条最近活动，点击即可导入` : '未找到匹配的活动';
    const curActId = stravaUI.summary && stravaUI.summary.activityId;
    if (listEl) {
      listEl.innerHTML = acts.map((a) => {
        const km = (Number(a.distance || 0) / 1000).toFixed(2);
        const ele = Math.round(Number(a.total_elevation_gain || 0));
        const dur = fmtStravaDur(Number(a.moving_time || 0));
        const dt = String(a.start_date_local || a.start_date || '').slice(0, 10);
        const pw = a.average_watts ? ` · ${Math.round(a.average_watts)}W` : '';
        const on = curActId && Number(curActId) === Number(a.id);
        return `<button type="button" class="strava-act-item${on ? ' on' : ''}" data-act-id="${Number(a.id)}">
          <div class="strava-act-main">
            <b>${esc(a.name || ('#' + a.id))}</b>
            <span>${esc(dt)} · ${esc(a.type || '')} · ${km} km · ${dur} · ↑${ele}m${pw}</span>
          </div>
          <span class="tag">${on ? '已选' : '导入'}</span>
        </button>`;
      }).join('');
      listEl.querySelectorAll('[data-act-id]').forEach((b) => b.addEventListener('click', () => {
        importStravaActivity(+b.dataset.actId);
      }));
    }
  } catch (e) {
    if (status) status.textContent = '✗ ' + e.message;
  }
}

async function importStravaActivity(activityId) {
  const baseUrl = ($('strava-panel-url') ? $('strava-panel-url').value : '').trim();
  const token = $('strava-panel-token') ? $('strava-panel-token').value.trim() : '';
  const status = $('strava-panel-status');
  if (status) status.textContent = '正在加载活动轨迹与 Streams…';
  try {
    const summary = await api('/api/strava/panel/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, token, activityId, unit: stravaUI.unit, speedMode: stravaUI.speedMode }),
    });
    stravaUI.stravaFile = null;
    if (status) status.textContent = `已导入：${summary.title}（${summary.pointCount ? `${summary.pointCount} 个轨迹点` : '摘要模式'}）`;
    document.querySelectorAll('#strava-activity-list .strava-act-item').forEach((el) => {
      const hit = +el.dataset.actId === Number(activityId);
      el.classList.toggle('on', hit);
      const tag = el.querySelector('.tag');
      if (tag) tag.textContent = hit ? '已选' : '导入';
    });
    if (!state.layers.strava) setLayer('strava');
    setStravaTrack(summary, true);
  } catch (e) {
    if (status) status.textContent = '✗ ' + e.message;
  }
}

async function loadStravaMeta() {
  try {
    stravaUI.meta = await api('/api/strava/meta');
  } catch {
    stravaUI.meta = { presets: [], brandStyles: [], fonts: [], colors: [] };
  }
  syncStravaControls();
}

function bindStravaUI() {
  if (!$('type-strava')) return;
  if ($('strava-panel-url')) {
    $('strava-panel-url').value = localStorage.getItem('imgmark_strava_url') || 'http://127.0.0.1:9346';
  }
  if ($('strava-panel-token')) {
    $('strava-panel-token').value = localStorage.getItem('imgmark_strava_token') || '';
  }
  $('strava-file').addEventListener('change', (e) => {
    const f = (e.target.files || [])[0];
    e.target.value = '';
    if (f) uploadStravaFile(f);
  });
  $('strava-file-btn').addEventListener('click', async (e) => {
    if (state.fnosAvailable && state.sdk) {
      e.preventDefault();
      const paths = await pickFnosFiles({
        multiple: false, accept: ['.fit', '.gpx'], title: '选择 FIT / GPX 运动轨迹文件',
      });
      if (paths && paths.length) {
        const file = await fetchFnosFile(paths[0]);
        uploadStravaFile(file);
      }
    }
  });
  $('strava-panel-toggle').addEventListener('click', () => {
    stravaUI.panelOpen = !stravaUI.panelOpen;
    $('strava-panel-box').classList.toggle('hidden', !stravaUI.panelOpen);
    $('strava-panel-toggle').classList.toggle('on', stravaUI.panelOpen);
  });
  document.querySelectorAll('[data-panel-url]').forEach((b) => b.addEventListener('click', () => {
    $('strava-panel-url').value = b.dataset.panelUrl;
    fetchStravaActivities();
  }));
  $('strava-panel-fetch').addEventListener('click', fetchStravaActivities);
  $('strava-panel-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') fetchStravaActivities(); });
  $('strava-track-clear').addEventListener('click', () => {
    stravaUI.stravaFile = null;
    setStravaTrack(null, false);
  });
  $('strava-i0').addEventListener('input', () => {
    const v = +$('strava-i0').value;
    stravaUI.i0 = Math.min(v, Math.max(0, stravaUI.i1 - 1));
    $('strava-i0').value = String(stravaUI.i0);
    renderStravaMiniProfile();
    refreshStravaStats();
  });
  $('strava-i1').addEventListener('input', () => {
    const v = +$('strava-i1').value;
    stravaUI.i1 = Math.max(v, Math.min(+$('strava-i1').max, stravaUI.i0 + 1));
    $('strava-i1').value = String(stravaUI.i1);
    renderStravaMiniProfile();
    refreshStravaStats();
  });
  $('strava-crop-reset').addEventListener('click', () => {
    if (!stravaUI.summary) return;
    stravaUI.i0 = 0;
    stravaUI.i1 = Math.max(0, (stravaUI.summary.pointCount || 1) - 1);
    refreshStravaStats();
  });

  $('strava-brand').addEventListener('change', () => { stravaUI.brandStyle = $('strava-brand').value; refreshPreview(); });
  $('strava-theme').addEventListener('change', () => { stravaUI.textTheme = $('strava-theme').value; refreshPreview(); });
  $('strava-aspect').addEventListener('change', () => { stravaUI.aspect = $('strava-aspect').value; refreshPreview(); });
  $('strava-scale').addEventListener('change', () => { stravaUI.scale = +$('strava-scale').value || 2; refreshPreview(); });
  $('strava-unit').addEventListener('change', () => { stravaUI.unit = $('strava-unit').value; refreshStravaStats(); });
  $('strava-speedmode').addEventListener('change', () => { stravaUI.speedMode = $('strava-speedmode').value; refreshStravaStats(); });
  $('strava-title').addEventListener('input', () => { stravaUI.title = $('strava-title').value; refreshPreview(); });

  const bindChk = (id, key) => {
    $(id).addEventListener('change', () => { stravaUI[key] = $(id).checked; refreshPreview(); });
  };
  bindChk('strava-show-route', 'showRoute');
  bindChk('strava-show-start', 'showStart');
  bindChk('strava-show-end', 'showEnd');
  bindChk('strava-show-date', 'showDate');
  bindChk('strava-show-cps', 'showCps');
  bindChk('strava-autocolor', 'autoColor');

  const bindRng = (id, lbl, fn) => {
    $(id).addEventListener('input', () => { $(lbl).textContent = $(id).value; fn(+$(id).value); refreshPreview(); });
  };
  bindRng('strava-lw', 'strava-lwv', (v) => { stravaUI.lineWidth = v; });
  bindRng('strava-size', 'strava-sizev', (v) => { stravaUI.sizePct = v; });
  bindRng('strava-mg', 'strava-mgv', (v) => { stravaUI.marginPct = v; });
  bindRng('strava-op', 'strava-opv', (v) => { stravaUI.opacity = v; });
  bindRng('strava-rs', 'strava-rsv', (v) => { stravaUI.routeScale = v / 100; });
  bindRng('strava-ts', 'strava-tsv', (v) => { stravaUI.textScale = v / 100; });

  renderStravaPos();
  loadStravaMeta();
}

// ---------- 框选裁剪 ----------
const previewWrap = $('wm-preview-wrap');

function pctFromEvent(e) {
  const imgRect = $('wm-preview').getBoundingClientRect();
  if (!imgRect.width || !imgRect.height) return null;
  return {
    x: Math.max(0, Math.min(100, (e.clientX - imgRect.left) / imgRect.width * 100)),
    y: Math.max(0, Math.min(100, (e.clientY - imgRect.top) / imgRect.height * 100)),
  };
}
function drawRectPct(r) {
  const el = $('crop-rect');
  el.classList.remove('hidden');
  el.style.left = r.x + '%'; el.style.top = r.y + '%';
  el.style.width = r.w + '%'; el.style.height = r.h + '%';
}
function hideRect() { $('crop-rect').classList.add('hidden'); }
function normRect(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}
function updateCropUI() {
  $('crop-btn').classList.toggle('on', cropMode);
  previewWrap.classList.toggle('cropmode', cropMode);
  $('crop-btn').textContent = cropMode ? '✕ 取消裁剪' : '✂ 框选裁剪';
  $('crop-btn').disabled = !state.logoSet;
  const cur = state.crops[state.editingIdx];
  $('crop-reset').disabled = !cur;
  const l = logoOf(state.editingIdx);
  $('crop-status').textContent = cropMode
    ? `在「${l ? l.name : 'logo ' + (state.editingIdx + 1)}」的原图上拖拽框选要保留的区域`
    : cur
      ? `logo ${state.editingIdx + 1} 裁剪：${cur.x.toFixed(0)},${cur.y.toFixed(0)} 起 ${cur.w.toFixed(0)}×${cur.h.toFixed(0)}%（原图 ${l ? [l.sourceWidth, l.sourceHeight].join('×') : ''}）`
      : '';
}

previewWrap.addEventListener('mousedown', (e) => {
  if (!cropMode) return;
  e.preventDefault();
  dragStart = pctFromEvent(e);
  if (dragStart) drawRectPct({ x: dragStart.x, y: dragStart.y, w: 0, h: 0 });
});
window.addEventListener('mousemove', (e) => {
  if (!cropMode || !dragStart) return;
  const p = pctFromEvent(e);
  if (p) drawRectPct(normRect(dragStart, p));
});
window.addEventListener('mouseup', (e) => {
  if (!cropMode || !dragStart) return;
  const p = pctFromEvent(e) || dragStart;
  const r = normRect(dragStart, p);
  dragStart = null;
  if (r.w < 2 || r.h < 2) {
    if (state.crops[state.editingIdx]) drawRectPct(state.crops[state.editingIdx]); else hideRect();
    return; // 太小视为误触
  }
  state.crops[state.editingIdx] = r;
  cropMode = false;
  renderChips();
  updateCropUI();
  prepareWatermark(); // 退出裁剪模式，按新范围重新准备
});

function toggleCropMode() {
  if (!state.logoSet) return;
  cropMode = !cropMode;
  if (cropMode) {
    const src = logoSource(state.editingIdx);
    if (src) $('wm-preview').src = src; // 参考系=当前 logo 的原始画布
    if (state.crops[state.editingIdx]) drawRectPct(state.crops[state.editingIdx]); else hideRect();
  } else {
    if (state.crops[state.editingIdx]) drawRectPct(state.crops[state.editingIdx]); else hideRect();
    prepareWatermark();
  }
  updateCropUI();
}

// ---------- 亮度自适应黑白 ----------
// 按分组判断（与服务端 resolveGroups 一致：组内 logo 都有反色变体才换色）。
// 此前只要有一个彩色 logo 就整体禁用，「黑白文字 logo 一组 + 彩色徽标一组」这种典型用法无法开启
function updateAutoColorUI() {
  const t = $('opt-autocolor');
  const logos = state.logoSet ? state.logoSet.logos : [];
  const groups = state.groups || [];
  const eligible = groups.filter((g) => g.logos.length && g.logos.every((i) => logos[i] && logos[i].hasAlt));
  t.disabled = !eligible.length;
  if (!eligible.length) t.checked = false;
  $('autocolor-hint').textContent = !logos.length ? ''
    : eligible.length === groups.length ? '全部分组为纯黑白 logo：每组按图片落点亮度自动选黑/白标'
    : eligible.length ? `第 ${eligible.map((g) => groups.indexOf(g) + 1).join('、')} 组为纯黑白 logo，可自动换黑/白标；含彩色 logo 的分组保持原色`
    : '没有纯黑白 logo 的分组：把黑白 logo 单独放一组即可启用';
}

// 输出裁剪：勾了「横竖分开设置」就露出竖图下拉，并把第一个下拉收窄为只管横图
//（藏掉竖图选项组、标签改名）；不勾则共用一个下拉，选中的比例只作用于对应方向
function updateCropSplitUI() {
  const split = $('opt-cropsplit').checked;
  $('cropsplit-extra').classList.toggle('hidden', !split);
  const portGroup = $('opt-cropratio').querySelector('optgroup[label="竖图"]');
  if (portGroup) portGroup.hidden = split;
  $('cropratio-label').textContent = split ? '横图裁剪' : '输出裁剪';
  if (split) {
    // 共用下拉里选的若是竖图比例：拆分后它归「竖图裁剪」管，搬过去而不是悄悄丢掉
    if (/^port@/.test($('opt-cropratio').value)) {
      if (!$('opt-cropratio-port').value) $('opt-cropratio-port').value = $('opt-cropratio').value;
      $('opt-cropratio').value = '';
    }
  } else {
    // 收起时清掉竖图那个值，避免它留在 payload 里却看不见
    $('opt-cropratio-port').value = '';
  }
  cropHintRefresh();
  refreshDD($('opt-cropratio'));
  refreshDD($('opt-cropratio-port'));
}

// ---------- 样式预览（单张实时：任一分组参数变化都重新合成示例图） ----------
async function doRefreshPreview() {
  refreshFrameThumbs(); // 防抖独立：样式墙跟着当前配置重渲
  // 预览区放的是真图时就地重渲它 —— 改样式看到的仍是自己那张照片，而不是换回示例图
  if (previewOwnMode && previewOwn) { await renderOwn(); return; }
  const groups = groupsForPayload();
  const hasLogoGroup = groups.some((g) => !g.text && !g.strava);
  const frame = frameDef();
  // 三类型任一有内容就预览：logo 组需要水印就绪；文字/Strava/纯边框不需要 logo
  if ((!groups.length && !frame) || (hasLogoGroup && !state.watermarkId)) {
    $('style-preview').src = PLACEHOLDER_STYLE;
    $('style-preview-auto').classList.add('hidden');
    $('preview-cap-auto').classList.add('hidden');
    updatePreviewCaps();
    return;
  }
  try {
    const r = await api('/api/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ watermarkId: state.watermarkId, options: options(), groups: groupsForPayload(), orient: previewOrient }),
    });
    $('style-preview').src = r.preview;
    const auto = !!r.previewAuto;
    if (auto) $('style-preview-auto').src = r.previewAuto; // 此前只切换显隐、从未赋 src，暗图预览显示为破损图标
    $('style-preview-auto').classList.toggle('hidden', !auto);
    $('preview-cap-auto').classList.toggle('hidden', !auto);
    updatePreviewCaps();
  } catch { /* 预览失败不打断 */ }
}
const refreshPreview = debounce(doRefreshPreview, 350);

// 说明文案跟随示例图方向（横图保持原文案）；显示真图时改为「合成结果 + 文件名 + 自动识别的横竖」
function updatePreviewCaps() {
  if (previewOwnMode && previewOwn && previewOwn.file) {
    const o = previewOwn.orient;
    $('preview-cap').textContent = `合成结果 · ${previewOwn.file.name}`
      + (o ? ` · ${previewOwn.w}×${previewOwn.h} ${ORIENT_CN[o]}` : '');
    return;
  }
  const p = previewOrient === 'portrait';
  $('preview-cap').textContent = p ? '样式预览（亮图·竖图示例）' : '样式预览（亮图示例）';
  $('preview-cap-auto').textContent = p ? '暗图·竖图示例（自动换白标）' : '暗图示例（自动换白标）';
}

const ORIENT_CN = { portrait: '竖图', landscape: '横图', square: '方图' };
// 真图方向由图自己决定：读成图的实际像素，横/竖/方各给一个高度（竖图给足，横图与方图维持 280px 的版面）。
// 横/竖 tab 已在进入真图模式时收起 —— 那个切换只对示例图有意义，对真图是噪音
function applyOwnOrient(w, h) {
  const st = previewOwn;
  if (!st || !w || !h) return;
  st.w = w; st.h = h;
  st.orient = h > w ? 'portrait' : w > h ? 'landscape' : 'square';
  const box = document.querySelector('.preview-box');
  box.classList.remove('own-portrait', 'own-landscape', 'own-square');
  box.classList.add(`own-${st.orient}`);
  updatePreviewCaps();
}

// 横/竖示例图切换：sizeBase=long 时两者水印实际像素一致，可直观验证竖幅构图。
// 只在示例图模式下出现（真图模式已把这组 tab 收起）
document.querySelectorAll('#preview-orient .tab').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.orient === previewOrient) return;
  previewOrient = b.dataset.orient;
  document.querySelectorAll('#preview-orient .tab').forEach((x) => x.classList.toggle('on', x === b));
  updatePreviewCaps();
  doRefreshPreview();
}));

// ---------- 用自己的图试样式 + 顺带单张导出 ----------
// 真图与示例图共用这一块预览：服务端 /api/render 与批量是同一条合成管线，
// 所以预览到的画面就是导出的那张 —— 所见即所得，不必先跑一遍批量再打开文件夹确认
let previewOwn = null;       // {file, blob, name, url, gen, orient, w, h}：正在预览的真图
let previewOwnMode = false;  // 预览区当前显示的是不是真图
const oneHint = (s) => { $('one-hint').textContent = s; };

function previewOwnOff() {
  if (previewOwn && previewOwn.url) URL.revokeObjectURL(previewOwn.url);
  previewOwn = null;
  previewOwnMode = false;
  // 回到示例：示例图没有真图那个横/竖自适应，高度与 tab 都还原
  const box = document.querySelector('.preview-box');
  box.classList.remove('own-portrait', 'own-landscape');
  $('preview-orient').classList.remove('hidden');
  $('one-save').classList.add('hidden');
  $('one-clear').classList.add('hidden');
  $('one-save').disabled = true;
  oneHint('');
}

async function renderOwn() {
  const st = previewOwn;
  if (!st || !st.file) return;
  const groups = groupsForPayload();
  if (!groups.length && !frameDef()) { oneHint('先配好水印样式'); return; }
  const gen = ++st.gen; // 连着改样式时只认最后一次响应，旧的直接丢弃
  $('one-save').disabled = true;
  oneHint('合成中…');
  try {
    const fd = new FormData();
    fd.append('file', st.file);
    fd.append('payload', JSON.stringify({ watermarkId: state.watermarkId, groups, options: options() }));
    const r = await fetch(apiUrl('/api/render'), { method: 'POST', body: fd });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const blob = await r.blob();
    if (gen !== st.gen || previewOwn !== st) return; // 期间又改了样式，或已经换了图
    if (st.url) URL.revokeObjectURL(st.url);
    st.blob = blob;
    st.name = decodeURIComponent(r.headers.get('X-ImgMark-Name') || 'image_wm.jpg');
    st.url = URL.createObjectURL(blob);
    const im = $('style-preview');
    im.onload = () => applyOwnOrient(im.naturalWidth, im.naturalHeight); // 方向自己认，不问用户
    im.src = st.url;
    if (im.complete && im.naturalWidth) applyOwnOrient(im.naturalWidth, im.naturalHeight); // 缓存命中时不再触发 onload
    // 暗图示例是配给示例图的，对真图没有意义
    $('style-preview-auto').classList.add('hidden');
    $('preview-cap-auto').classList.add('hidden');
    updatePreviewCaps();
    $('one-save').classList.remove('hidden');
    $('one-clear').classList.remove('hidden');
    $('one-save').disabled = false;
    oneHint(r.headers.get('X-ImgMark-Skipped') === '1'
      ? '这张图没有可用的相机参数（EXIF），水印/边框已跳过，画面原样返回'
      : `输出 ${st.name} · ${(blob.size / 1024).toFixed(0)} KB · 导出存为新文件，不动原图`);
  } catch (e) {
    if (gen !== st.gen || previewOwn !== st) return;
    oneHint('✗ ' + e.message);
  }
}

async function saveOwn() {
  const st = previewOwn;
  if (!st || !st.blob) return;
  // 桌面壳问用户存哪；浏览器只能触发下载（落到下载目录）
  if (native && native.saveImage) {
    oneHint('保存中…');
    try {
      const r = await native.saveImage(st.name, await st.blob.arrayBuffer());
      oneHint(r && r.saved ? `已保存：${r.path}` : '已取消保存');
    } catch (e) { oneHint('✗ ' + e.message); }
    return;
  }
  const a = document.createElement('a');
  a.href = st.url;
  a.download = st.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  oneHint(`已下载：${st.name}`);
}

// ---------- 复制成图到剪贴板（分享到微信 / QQ / 小红书等） ----------
// 分享场景默认按「短边 1080」缩放：主流社交平台（微信/QQ/小红书/Instagram）的通行
// 上限都是长边 ~1080~1350，原图 3000×4500 直接粘过去既慢又会被平台再压一遍，
// 白白占剪贴板和上传流量。只缩不放：本来短边就 ≤1080 的原样复制。
const SHARE_SHORT_EDGE = 1080;

// 缩到短边 n。返回 {blob, w, h, scaled}
async function scaleToShortEdge(blob, n) {
  if (!n || n <= 0) return { blob, w: 0, h: 0, scaled: false };
  const bmp = await createImageBitmap(blob);
  const w0 = bmp.width, h0 = bmp.height;
  const short = Math.min(w0, h0);
  if (short <= n) { bmp.close(); return { blob, w: w0, h: h0, scaled: false }; }
  const k = n / short;
  const w = Math.round(w0 * k), h = Math.round(h0 * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  // 大比例缩小时默认的双线性会产生锯齿；高质量滤波对照片这类连续色调友好得多
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const out = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('缩放失败'))), 'image/png'));
  return { blob: out, w, h, scaled: true };
}

// 两条路：桌面壳走主进程（写 Windows 原生剪贴板格式，微信一类才认），
// 浏览器走 navigator.clipboard.write —— 它只接受 PNG，JPEG/WebP 得先转一道。
// 两种都拿不到就退回「下载」，别让右键点了没反应。
async function copyImageToClipboard(blob, name, hint, shortEdge) {
  const say = (s) => { if (hint) hint(s); };
  if (!blob) { say('这张图还没渲染出来'); return; }
  try {
    const sc = await scaleToShortEdge(blob, shortEdge || 0);
    const outBlob = sc.blob;
    const suffix = sc.scaled ? `（短边 ${sc.w < sc.h ? sc.w : sc.h}px）` : '';
    if (native && native.copyImage) {
      const r = await native.copyImage(await outBlob.arrayBuffer(), sc.scaled ? 'share.png' : name);
      if (r && r.copied) { say('已复制' + suffix + '，可直接粘贴到微信 / QQ 等'); return; }
      throw new Error((r && r.error) || '复制失败');
    }
    if (!navigator.clipboard || !window.ClipboardItem) throw new Error('浏览器不支持直接写剪贴板');
    // navigator.clipboard 只收 image/png：缩放后必然是 PNG，非缩放时看原格式
    let pngBlob = outBlob;
    if (outBlob.type !== 'image/png') {
      pngBlob = await new Promise((res, rej) => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth; c.height = img.naturalHeight;
          c.getContext('2d').drawImage(img, 0, 0);
          c.toBlob((b) => (b ? res(b) : rej(new Error('转 PNG 失败'))), 'image/png');
        };
        img.onerror = () => rej(new Error('图片解码失败'));
        img.src = URL.createObjectURL(outBlob);
      });
    }
    await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': pngBlob })]);
    say('已复制' + suffix + '，可直接粘贴到微信 / QQ 等');
  } catch (e) {
    // 剪贴板这条路走不通（权限/非安全上下文/格式不支持）时，至少让用户能拿到文件
    say('复制失败：' + (e.message || e) + '，已改为下载');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name || 'image_wm.png';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
}

// ---------- 预览图右键菜单 ----------
// 桌面壳默认不弹 Chromium 菜单，浏览器默认菜单里也只有「复制图像地址」（一个 blob: URL，
// 粘到别处毫无意义），所以自己做一套，选项跟当前显示的是真图还是示例图有关。
let ctxTarget = null;
function closeCtxMenu() {
  const m = $('ctx-menu');
  if (m) m.classList.add('hidden');
  ctxTarget = null;
}
function openCtxMenu(x, y, items) {
  const m = $('ctx-menu');
  m.innerHTML = items.map((it) => (it.sep ? '<div class="ctx-sep"></div>'
    : `<button type="button" class="ctx-item"${it.disabled ? ' disabled' : ''}>${esc(it.label)}</button>`)).join('');
  m.classList.remove('hidden');
  // 贴着鼠标放；贴到视口边缘时向内收
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(6, Math.min(x, window.innerWidth - r.width - 6)) + 'px';
  m.style.top = Math.max(6, Math.min(y, window.innerHeight - r.height - 6)) + 'px';
  m.querySelectorAll('.ctx-item').forEach((b, i) => {
    if (items[i].disabled) return;
    b.addEventListener('click', () => { const fn = items[i].onClick; closeCtxMenu(); if (fn) fn(); });
  });
}
// 当前预览区显示的这张图：真图模式拿原始 blob，示例模式取 data: URL
function currentPreviewImage() {
  if (previewOwnMode && previewOwn && previewOwn.blob) {
    return { blob: previewOwn.blob, name: previewOwn.name || 'image_wm.jpg', own: true };
  }
  const im = $('style-preview');
  const src = im.getAttribute('src') || '';
  if (!src.startsWith('data:image/')) return null;
  return { dataUrl: src, name: 'imgmark-sample.jpg', own: false };
}
async function blobFromImage(img) {
  if (img.blob) return img.blob;
  const r = await fetch(img.dataUrl);
  return await r.blob();
}
// img 描述 → 剪贴板。取字节这步可能失败（data: URL 解不出图），失败也要有话说，
// 所以统一在这里兜住，别把 Promise 当 Blob 传下去（createObjectURL 会直接抛）
function copyImageDesc(img, hint, shortEdge) {
  return blobFromImage(img)
    .then((blob) => copyImageToClipboard(blob, img.name, hint, shortEdge))
    .catch((e) => { if (hint) hint('✗ ' + (e.message || e)); });
}
// 分享尺寸：默认短边 1080（主流社交平台的通行上限）。工具条上不再放一个常驻下拉 ——
// 那是低频设置，占一行里第五个位置不值当；要换尺寸在右键菜单里直接选「原始尺寸」那条。
// 挂在预览图与大图上：右键复制、左键大图照旧放大
function bindCtxCopy(imgEl, capEl, isLightbox) {
  imgEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const img = isLightbox ? lightboxImage() : currentPreviewImage();
    if (!img) return;
    ctxTarget = img;
    const say = (s) => { if (isLightbox) lightboxSay(s); else oneHint(s); };
    // 两条复制并排给，点哪条就用哪种尺寸 —— 不用再藏一个开关去设置
    openCtxMenu(e.clientX, e.clientY, [
      { label: `复制图片 · 短边 ${SHARE_SHORT_EDGE}（分享）`, onClick: () => copyImageDesc(img, say, SHARE_SHORT_EDGE) },
      { label: '复制图片 · 原始尺寸', onClick: () => copyImageDesc(img, say, 0) },
      { sep: true },
      { label: '在新标签页打开图片', disabled: !img.own, onClick: () => window.open(
        previewOwn && previewOwn.url ? previewOwn.url : '', '_blank') },
    ]);
  });
}
function lightboxImage() {
  const src = $('lightbox-img').getAttribute('src') || '';
  if (!src) return null;
  if (previewOwnMode && previewOwn && src === previewOwn.url) {
    return { blob: previewOwn.blob, name: previewOwn.name || 'image_wm.jpg', own: true };
  }
  if (!src.startsWith('data:image/')) return null;
  return { dataUrl: src, name: 'imgmark-sample.jpg', own: false };
}
function lightboxSay(s) {
  const el = $('lightbox-cap');
  if (!el) return;
  el.textContent = s;
  el.style.color = s.startsWith('已') ? '#8ce99a' : '#ffd8a8';
  clearTimeout(lightboxSay._t);
  lightboxSay._t = setTimeout(() => {
    el.textContent = $('lightbox-copy').dataset.cap || '';
    el.style.color = '';
  }, 2600);
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.ctx-menu')) closeCtxMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtxMenu(); });
window.addEventListener('scroll', closeCtxMenu, true);

// ---------- 预览放大（点击亮/暗示例图看原尺寸；点击任意处或 Esc 关闭；
// ---------- 下载页复用：视频预览 + 组图翻页） ----------
// 组图/视频态：{ items:[{url,name,isVideo}], idx }；null = 单图模式（原行为）
let lbAlbum = null;
function openLightbox(imgEl, capEl) {
  const src = imgEl.getAttribute('src') || '';
  // 单张导出的成图走 blob: URL，其余预览是 data: URL；占位 SVG 两种都不匹配
  if (!/^(data:image\/(jpeg|png|webp|avif)|blob:)/.test(src)) return;
  lbAlbum = null;
  $('lightbox-img').src = src;
  $('lightbox-cap').textContent = capEl.textContent;
  $('lightbox-copy').dataset.cap = capEl.textContent;
  // 有真实字节可复制时才给这个角标；示例图虽是 data: URL 也能复制，一并留着
  $('lightbox-copy').classList.remove('hidden');
  $('lightbox').classList.remove('hidden');
}
/** 下载页：媒体预览。items=[{url,name,isVideo}]，从 idx 放起；图片/视频混排，可翻页 */
function openLightboxMedia(items, idx) {
  lbAlbum = { items, idx };
  renderLightboxMedia();
  $('lightbox').classList.remove('hidden');
}
function renderLightboxMedia() {
  if (!lbAlbum) return;
  const it = lbAlbum.items[lbAlbum.idx];
  const img = $('lightbox-img'), vid = $('lightbox-video');
  const multi = lbAlbum.items.length > 1;
  $('lightbox').classList.toggle('video-mode', !!it.isVideo);
  if (it.isVideo) {
    img.removeAttribute('src');
    img.classList.add('hidden');
    vid.classList.remove('hidden');
    if (vid.getAttribute('src') !== it.url) vid.src = it.url;
    vid.play().catch(() => { /* 自动播放被策略拦就手动点 */ });
  } else {
    vid.pause(); vid.removeAttribute('src'); vid.load();
    vid.classList.add('hidden');
    img.classList.remove('hidden');
    img.src = it.url;
  }
  // 「保存到本机」角标：仅在带下载地址的项（下载页预览）显示
  const save = $('lightbox-save');
  if (it.downloadUrl) {
    save.href = it.downloadUrl;
    save.download = it.name || '';
    save.classList.remove('hidden');
  } else {
    save.removeAttribute('href');
    save.classList.add('hidden');
  }
  $('lightbox-cap').textContent = `${it.name || ''}（${lbAlbum.idx + 1}/${lbAlbum.items.length}）`;
  $('lightbox-prev').classList.toggle('hidden', !multi);
  $('lightbox-next').classList.toggle('hidden', !multi);
}
function stepLightbox(delta) {
  if (!lbAlbum || lbAlbum.items.length < 2) return;
  lbAlbum.idx = (lbAlbum.idx + delta + lbAlbum.items.length) % lbAlbum.items.length;
  renderLightboxMedia();
}
function closeLightbox() {
  lbAlbum = null;
  $('lightbox').classList.add('hidden');
  $('lightbox-copy').classList.add('hidden');
  const save = $('lightbox-save');
  save.removeAttribute('href');
  save.classList.add('hidden');
  $('lightbox-img').removeAttribute('src');
  const vid = $('lightbox-video');
  vid.pause(); vid.removeAttribute('src'); vid.load(); // 停播停载，别在后台偷流量
  $('lightbox-prev').classList.add('hidden');
  $('lightbox-next').classList.add('hidden');
  $('lightbox').classList.remove('video-mode');
}
$('style-preview').addEventListener('click', () => openLightbox($('style-preview'), $('preview-cap')));
$('style-preview-auto').addEventListener('click', () => openLightbox($('style-preview-auto'), $('preview-cap-auto')));
// 大图上的「复制图片」角标：点它别触发下面的「点任意处关闭」
$('lightbox-copy').addEventListener('click', (e) => {
  e.stopPropagation();
  const img = lightboxImage();
  if (!img) return;
  copyImageDesc(img, lightboxSay, SHARE_SHORT_EDGE);
});
$('lightbox').addEventListener('click', closeLightbox);
// 组图翻页：按钮点翻（别冒泡到关灯）、← → 键翻
$('lightbox-prev').addEventListener('click', (e) => { e.stopPropagation(); stepLightbox(-1); });
$('lightbox-next').addEventListener('click', (e) => { e.stopPropagation(); stepLightbox(1); });
$('lightbox-video').addEventListener('click', (e) => e.stopPropagation()); // 视频控件别误关
$('lightbox-save').addEventListener('click', (e) => e.stopPropagation()); // 保存别误关弹窗
document.addEventListener('keydown', (e) => {
  if ($('lightbox').classList.contains('hidden')) return;
  if (e.key === 'ArrowLeft') stepLightbox(-1);
  else if (e.key === 'ArrowRight') stepLightbox(1);
});
// 预览图与大图都支持右键复制
bindCtxCopy($('style-preview'), $('preview-cap'), false);
bindCtxCopy($('style-preview-auto'), $('preview-cap-auto'), false);
bindCtxCopy($('lightbox-img'), $('lightbox-cap'), true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('lightbox').classList.contains('hidden')) closeLightbox();
});


// ---------- 选项（全局：大小基准/输出格式/质量 + 亮度自适应开关；布局参数在各分组里） ----------
function options() {
  return {
    format: $('opt-format').value,
    quality: +$('opt-quality').value,
    mozjpeg: !!($('opt-mozjpeg') && $('opt-mozjpeg').checked),
    sizeBase: $('opt-sizebase') ? $('opt-sizebase').value : 'long',
    autoColor: state.layers.strava
      ? !!($('strava-autocolor') && $('strava-autocolor').checked)
      : state.layers.text
        ? !!($('exif-autocolor') && $('exif-autocolor').checked)
        : (!$('opt-autocolor').disabled && $('opt-autocolor').checked),
    cropRatio: $('opt-cropratio') ? $('opt-cropratio').value || null : null,
    // 裁剪取景方式：智能（保细节）/ 居中（合照）
    cropAnchor: $('opt-cropanchor') ? $('opt-cropanchor').value : 'smart',
    // 只有勾了「横竖分开设置」才把竖图比例一起发出去；不勾时 cropRatio 两个方向都管
    cropRatioPort: $('opt-cropsplit') && $('opt-cropsplit').checked
      ? ($('opt-cropratio-port').value || null) : null,
    // 输出长边上限：空/0 = 不限（服务端 null = 保持原始尺寸）
    maxLongEdge: $('opt-maxedge') ? Math.max(0, Math.round(+$('opt-maxedge').value) || 0) || null : null,
    // 输出重命名模板（如 'eos7_5207_X5_{n:3}'）；空 = 走 原名_wm。存在 state 里，
    // 编辑走弹窗（行内空间放不下 token 面板）
    rename: state.renameTemplate || null,
    frame: frameDef(),
  };
}

// ---------- 边框 / 条幅 ----------
// 与「文字水印」的区别：文字浮在画面上，边框是把画布撑大、参数写进留白。
// 两行都留空时交给服务端用机型/曝光参数自动填（见 /api/preview 的 previewFrame）。
function frameDef() {
  if (!state.layers.text) return null;
  const style = $('exif-frame') ? $('exif-frame').value : '';
  if (!style) return null;
  return {
    style,
    lines: [$('exif-line1').value.trim(), $('exif-line2').value.trim()],
    bg: $('exif-frame-bg').value,
    align: $('exif-frame-align').value,
    fontFamily: currentFontFamily(),
  };
}

function updateFrameUI() {
  const container = !!($('exif-frame') && $('exif-frame').value); // '' = 浮动文字，其余为容器样式
  if ($('float-cfg')) $('float-cfg').classList.toggle('hidden', container);
  if ($('frame-cfg')) $('frame-cfg').classList.toggle('hidden', !container);
  syncFramePresets();
}

// ---- 样式预设缩略图墙（Liit 式交互：每种样式用当前配置真实合成一张小图，点缩略图直接选用） ----
const FRAME_STYLES = [['', '浮动'], ['band', '条幅'], ['frame', '白框'], ['inset', '装裱']];
let frameThumbGen = 0;
const refreshFrameThumbs = debounce(async () => {
  if (!state.layers.text) return;
  const gen = ++frameThumbGen;
  const orient = previewOrient;
  const spec = textSpecDef();
  const frameBase = {
    lines: [$('exif-line1').value.trim(), $('exif-line2').value.trim()],
    bg: $('exif-frame-bg').value,
    align: $('exif-frame-align').value,
    fontFamily: currentFontFamily(),
  };
  const reqs = FRAME_STYLES.map(async ([val]) => {
    const payload = val === ''
      ? { groups: spec ? [spec] : [], options: { format: 'jpeg', quality: 90 }, orient }
      : { options: { format: 'jpeg', quality: 90, frame: { ...frameBase, style: val } }, orient };
    try {
      const r = await api('/api/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      return [val, r.preview || null];
    } catch { return [val, null]; }
  });
  const results = await Promise.all(reqs);
  if (gen !== frameThumbGen) return; // 过期响应丢弃
  for (const [val, src] of results) {
    const img = document.querySelector(`.frame-preset[data-style="${val}"] img`);
    if (img && src) img.src = src;
  }
}, 700);

function renderFramePresets() {
  const box = $('frame-presets');
  if (!box || box.dataset.built === '1') return;
  box.dataset.built = '1';
  box.innerHTML = FRAME_STYLES.map(([val, label]) => `
    <button type="button" class="frame-preset" data-style="${val}" title="${label}">
      <img alt="${label}"><span>${label}</span>
    </button>`).join('');
  box.querySelectorAll('.frame-preset').forEach((btn) => btn.addEventListener('click', () => {
    if ($('exif-frame').value === btn.dataset.style) return;
    $('exif-frame').value = btn.dataset.style;
    $('exif-frame').dispatchEvent(new Event('change', { bubbles: true }));
  }));
  syncFramePresets();
}
function syncFramePresets() {
  const cur = $('exif-frame') ? $('exif-frame').value : '';
  document.querySelectorAll('.frame-preset').forEach((btn) => btn.classList.toggle('on', btn.dataset.style === cur));
}
function bindPreviewOn(selector, ev = 'input') {
  document.querySelectorAll(selector).forEach((el) => el.addEventListener(ev, refreshPreview));
}

// 裁剪提示文案：刻意压到 14 字以内（168px 容器一行只放得下 14 字，实测），
// 换行会让 .field 变高。两个裁剪下拉共用同一条文案，各更新自己那一格。
// 输出裁剪提示：讲清 land@ / port@ 前缀的方向 scope（旧版这里写死「智能裁剪…」，
// 与旁边「裁剪方式」下拉的选中项重复，选了居中也照旧显示）。拆分后两个下拉的标签
// 已各自写明方向，scope 不言自明，提示不再需要
function cropHintRefresh() {
  const v = $('opt-cropratio').value;
  const scope = !v ? '' : v.startsWith('land@') ? '只作用于横图，竖图保持原样'
    : v.startsWith('port@') ? '只作用于竖图，横图保持原样' : '横图、竖图都裁到此比例';
  $('cropratio-hint').textContent = $('opt-cropsplit').checked ? '' : scope;
}

// ---------- 来源模式切换 ----------
function switchSourceTab(mode) {
  document.querySelectorAll('#source-tabs .tab').forEach((x) => x.classList.toggle('on', x.dataset.mode === mode));
  ['fnos', 'local', 'upload'].forEach((m) => $(`src-${m}`).classList.toggle('hidden', m !== mode));
  state.mode = mode;
  $('opt-recursive').disabled = state.mode === 'upload';
  updateRun();
}

// ---------- fnOS 目录 ----------
async function loadFnosStatus() {
  try {
    const s = await api('/api/fnos/status');
    state.fnosAvailable = s.available;
    if (s.available) {
      $('fnos-dot').className = 'dot ok';
      $('fnos-text').textContent = `fnOS 开放 API 已连接（${esc(s.appName)}）`;
      // 飞牛场景纯粹走飞牛文件授权框架：隐藏「本地路径」Tab，直接激活「飞牛授权目录」
      const localTab = document.querySelector('.tab[data-mode="local"]');
      if (localTab) localTab.classList.add('hidden');
      const fnosTab = document.querySelector('.tab[data-mode="fnos"]');
      if (fnosTab) fnosTab.classList.remove('hidden');
      switchSourceTab('fnos');
      // 选图打分页签展示飞牛授权目录选择器（与批量处理对齐）
      if ($('cull-fnos-box')) $('cull-fnos-box').classList.remove('hidden');
      // 隐藏冗余的原生按钮，统一用授权目录框架
      $('cull-dir-pick').classList.add('hidden');
      // 尝试加载 SDK；在宿主 iframe 内可直接选目录授权
      try {
        let mod;
        try {
          mod = await import('./vendor/index.js');
        } catch {
          mod = await import('/app/imgmark/vendor/index.js');
        }
        const TrimApp = mod?.TrimApp || mod?.default || mod;
        state.sdk = new TrimApp();
        $('fnos-hint').textContent = state.sdk.isStandaloneWeb
          ? '当前是独立浏览器页面：fnOS 目录访问需要应用网关注入当前用户身份，请从 fnOS 应用入口打开。'
          : '';
      } catch (err) {
        console.warn('[fnos sdk load failed]', err);
        $('fnos-hint').textContent = `加载 fnOS SDK 失败：${err.message || err}`;
      }
      await refreshFolders();
    } else {
      $('fnos-dot').className = 'dot off';
      $('fnos-text').textContent = 'fnOS 不可用（本地模式）';
      $('fnos-hint').textContent = '当前不是 fnOS 应用环境：请用「本地路径」或「上传图片」。在 fnOS 上安装 ImgMark 后，此页可用飞牛授权目录。';
      $('fnos-pick').disabled = true;
      const fnosTab = document.querySelector('.tab[data-mode="fnos"]');
      if (fnosTab) fnosTab.classList.add('hidden');
      const localTab = document.querySelector('.tab[data-mode="local"]');
      if (localTab) localTab.classList.remove('hidden');
      if ($('cull-fnos-box')) $('cull-fnos-box').classList.add('hidden');
      if (native) $('cull-dir-pick').classList.remove('hidden');
      switchSourceTab('local');
    }
  } catch {
    $('fnos-dot').className = 'dot off';
    $('fnos-text').textContent = 'fnOS 状态未知';
  }
}

async function refreshFolders() {
  if (!state.fnosAvailable) return;
  const uid = +$('fnos-uid').value || 0;
  try {
    const r = await api(`/api/fnos/folders?uid=${uid}`);
    $('fnos-uid').value = String(r.uid);
    const items = [
      ...r.shared.map((f) => ({ ...f, tag: '共享' })),
      ...r.user.map((f) => ({ ...f, tag: '个人' })),
    ];
    state.fnosFolders = items;

    // 1. 批量处理页签的授权目录列表
    const box = $('fnos-folders');
    if (box) {
      box.innerHTML = items.length
        ? items.map((f) => `<div class="folder-item" data-path="${esc(f.path)}">
            <span>📁 ${esc(f.semanticPath || f.path)} <span class="muted">${esc(f.path)}</span></span>
            <span class="tag">${f.tag}</span></div>`).join('')
        : '<div class="muted">暂无已授权目录：点击上方「授权新目录」添加图片文件夹</div>';
      box.querySelectorAll('.folder-item').forEach((el) => el.addEventListener('click', () => browseFnos(el.dataset.path, 'batch')));
    }

    // 2. 选图打分页签的授权目录列表（对齐相同模式）
    const cullBox = $('cull-fnos-folders');
    if (cullBox) {
      cullBox.innerHTML = items.length
        ? items.map((f) => `<div class="folder-item" data-path="${esc(f.path)}">
            <span>📁 ${esc(f.semanticPath || f.path)} <span class="muted">${esc(f.path)}</span></span>
            <span class="tag">${f.tag}</span></div>`).join('')
        : '<div class="muted">暂无已授权目录：点击上方「授权新目录」添加图片文件夹</div>';
      cullBox.querySelectorAll('.folder-item').forEach((el) => el.addEventListener('click', () => browseFnos(el.dataset.path, 'cull')));
    }

    if (items.length) {
      await browseFnos(items[0].path, 'batch');
      if (!$('cull-dir').value.trim()) {
        $('cull-dir').value = items[0].path;
        await browseFnos(items[0].path, 'cull');
      }
    }
  } catch (e) {
    $('fnos-hint').textContent = '✗ ' + e.message;
  }
}

let sdkBusy = false;
async function pickFnosDirectory() {
  if (sdkBusy) return;
  if (!state.sdk) {
    appAlert('未能连接飞牛 fnOS 授权组件：请确认当前是从飞牛 NAS 桌面中打开的应用窗口。');
    return;
  }
  sdkBusy = true;
  try {
    // 确定 = 当前用户个人目录；取消 = 管理员共享目录（仅管理员可操作）
    const personal = await appConfirm(
      '选择授权类型：\n\n当前用户个人目录 —— 授权给当前登录用户\n共享目录 —— 需要管理员身份，所有人可用',
      { okText: '个人目录', cancelText: '共享目录' }
    );
    const result = personal
      ? await state.sdk.pickUserFile({ directory: true, title: '选择授权目录', okText: '确认授权' })
      : await state.sdk.pickSharedFile({ title: '选择共享授权目录', okText: '确认授权' });
    if (result?.data?.length) {
      await refreshFolders();
    } else if (result && result.code !== 0) {
      $('fnos-hint').textContent = '授权未完成：' + (result.msg || `code=${result.code}`);
    }
  } catch (e) {
    $('fnos-hint').textContent = '授权失败：' + (e?.msg || e?.message || e);
  } finally {
    sdkBusy = false;
  }
}

async function browseFnos(dir, target = 'batch') {
  try {
    const r = await api('/api/fnos/list', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: +$('fnos-uid').value || 0, path: dir }),
    });

    // 高亮当前选中的授权目录卡片
    const folderBox = target === 'cull' ? $('cull-fnos-folders') : $('fnos-folders');
    if (folderBox) {
      folderBox.querySelectorAll('.folder-item').forEach((el) => {
        const itemPath = el.dataset.path;
        const hit = dir === itemPath || dir.startsWith(itemPath.replace(/\/+$/, '') + '/');
        el.classList.toggle('active', hit);
      });
    }

    if (target === 'cull') {
      $('cull-dir').value = dir;
      $('cull-fnos-crumbs').textContent = r.semanticPath || dir;
      $('cull-fnos-browser').classList.remove('hidden');
      const parentBtn = r.parents && r.parents.length > 1
        ? `<button data-up="${esc(r.parents[r.parents.length - 2])}">⬆ 上一级</button>` : '';
      $('cull-fnos-entries').innerHTML =
        parentBtn +
        r.dirs.map((d) => `<button data-sub="${esc(d.name)}">📁 ${esc(d.name)}</button>`).join('') +
        `<button class="img-count picked-dir" data-pick="${esc(dir)}">✓ 用这个目录开始选图打分（${r.imageCount} 张图）</button>`;
      $('cull-fnos-entries').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
        if (b.dataset.up) browseFnos(b.dataset.up, 'cull');
        else if (b.dataset.sub) browseFnos(dir.replace(/\/+$/, '') + '/' + b.dataset.sub, 'cull');
        else if (b.dataset.pick) {
          $('cull-dir').value = b.dataset.pick;
          loadCullGrid();
        }
      }));
      if (r.imageCount) loadCullGrid();
      return;
    }

    state.fnosPicked = dir;
    $('fnos-picked').textContent = `${dir}（${r.imageCount} 张图片，${r.writable ? '可写' : '只读'}）`;
    $('fnos-to-cull').classList.toggle('hidden', !r.imageCount);
    $('fnos-crumbs').textContent = r.semanticPath || dir;
    $('fnos-browser').classList.remove('hidden');
    const parentBtn = r.parents && r.parents.length > 1
      ? `<button data-up="${esc(r.parents[r.parents.length - 2])}">⬆ 上一级</button>` : '';
    $('fnos-entries').innerHTML =
      parentBtn +
      r.dirs.map((d) => `<button data-sub="${esc(d.name)}">📁 ${esc(d.name)}</button>`).join('') +
      (r.imageCount ? `<button class="img-count picked-dir" data-pick="${esc(dir)}">✓ 用这个目录（${r.imageCount} 张图）</button>` : '');
    $('fnos-entries').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.up) browseFnos(b.dataset.up, 'batch');
      else if (b.dataset.sub) browseFnos(dir.replace(/\/+$/, '') + '/' + b.dataset.sub, 'batch');
      else if (b.dataset.pick) { state.fnosPicked = b.dataset.pick; $('fnos-picked').textContent = b.dataset.pick; updateRun(); }
    }));
    updateRun();
  } catch (e) {
    if (target === 'batch') $('fnos-hint').textContent = '✗ ' + e.message;
    else gridStatus('✗ ' + e.message);
  }
}

// ---------- 本地目录 ----------
async function browseLocal(dir) {
  // fnOS 模式下的容错与引导：如果输入为空，不要去打 / 导致 403
  if (!dir && state.fnosAvailable) {
    if (state.fnosFolders && state.fnosFolders.length) {
      dir = state.fnosFolders[0].path;
      $('local-path').value = dir;
    } else {
      $('local-picked').innerHTML = '<span style="color:var(--bad)">💡 飞牛 NAS 请先在「飞牛授权目录」中添加并选择授权文件夹</span>';
      switchSourceTab('fnos');
      return;
    }
  }
  try {
    const r = await api('/api/browse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dir }),
    });
    state.localPicked = r.path;
    $('local-picked').textContent = `${r.path}（${r.imageCount} 张图片）`;
    $('local-to-cull').classList.toggle('hidden', !r.imageCount); // 有图才值得去打分
    $('local-browser').classList.remove('hidden');
    $('local-crumbs').textContent = r.path;
    $('local-entries').innerHTML =
      `<button data-go="${esc(r.parent)}">⬆ 上一级</button>` +
      r.dirs.map((d) => `<button data-go="${esc(r.path.replace(/\/+$/, '') + '/' + d)}">📁 ${esc(d)}</button>`).join('') +
      (r.imageCount ? `<button class="img-count picked-dir" data-pick="1">✓ 用这个目录（${r.imageCount} 张图）</button>` : '');
    $('local-entries').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.go) { browseLocal(b.dataset.go); $('local-path').value = b.dataset.go; }
      else { state.localPicked = r.path; $('local-picked').textContent = `${r.path}（${r.imageCount} 张图片）`; updateRun(); }
    }));
    updateRun();
  } catch (e) {
    $('local-to-cull').classList.add('hidden');
    $('local-picked').innerHTML = `<span style="color:var(--bad)">✗ ${esc(e.message)}</span>`;
  }
}

// 批量 → 选图的闭环：把当前选中的目录带去选图页并直接加载缩略图
function goCullForPicked(dir) {
  if (!dir) return;
  $('cull-dir').value = dir;
  cullGrid.filter = 'all';
  goView('cull');
  loadCullGrid();
}

// 检查是否需要在选图页显示「载入批量选定目录」的快捷引导
function checkCullDirHelper() {
  const cullDir = $('cull-dir') ? $('cull-dir').value.trim() : '';
  const hint = $('cull-batch-dir-hint');
  if (!hint) return;
  const src = currentSource();
  const srcDir = src && (src.inputDir || '');
  if (!cullDir && srcDir) {
    const pathEl = $('cull-batch-dir-path');
    if (pathEl) pathEl.textContent = srcDir;
    hint.classList.remove('hidden');
  } else {
    hint.classList.add('hidden');
  }
}

// 「只处理打星图片」的联动控件状态与数量统计
function syncMinRatingControls() {
  const on = $('opt-minrating') ? $('opt-minrating').checked : false;
  if ($('opt-minrating-ctrls')) $('opt-minrating-ctrls').classList.toggle('hidden', !on);
  if (!on) return;
  const val = +($('opt-minrating-val')?.value || 3);
  const note = $('opt-minrating-note');
  if (!note) return;

  const src = currentSource();
  const srcDir = src && (src.inputDir || '');
  const cullDir = $('cull-dir') ? $('cull-dir').value.trim() : '';

  if (srcDir && cullDir && srcDir === cullDir && cullGrid.items.length) {
    const matchCount = cullGrid.items.filter((x) => (x.rating || 0) >= val).length;
    note.textContent = `(符合: ${matchCount} / ${cullGrid.items.length} 张)`;
  } else {
    note.textContent = `(处理 ${'★'.repeat(val)} 及以上)`;
  }
}

// ---------- 运行 ----------
function currentSource() {
  if (state.mode === 'fnos') return state.fnosPicked ? { mode: 'fnos', inputDir: state.fnosPicked, uid: +$('fnos-uid').value || 0 } : null;
  if (state.mode === 'local') return state.localPicked ? { mode: 'local', inputDir: state.localPicked } : null;
  if (native && state.nativePaths.length) return { mode: 'local-files', files: state.nativePaths };
  return state.uploadCount ? { mode: 'upload' } : null;
}
function updateRun() {
  // 当前标签页这一类判定「已配好」，才算样式就绪
  const style = $('exif-frame') ? $('exif-frame').value : '';
  const ready = {
    logo: !!state.watermarkId && state.groups.length > 0,
    text: style === '' ? !!exifGroupDef() : !!frameDef(),
    strava: !!stravaUI.trackId,
  };
  const active = LAYERS.filter((k) => state.layers[k]);
  const styleReady = active.length > 0 && active.every((k) => ready[k]);
  // 仅导出：不需要任何水印样式，有输出动作（裁剪/长边/格式/重命名）即可跑
  const exportOnly = !!$('opt-exportonly') && $('opt-exportonly').checked;
  const o = options();
  const hasExportAction = !!(o.cropRatio || o.cropRatioPort || o.maxLongEdge || o.rename || ($('opt-format').value !== 'auto'));
  const ok = !!currentSource() && (exportOnly ? hasExportAction : styleReady);
  $('run').disabled = !ok;
  $('group-add').disabled = !state.logoSet; // 有 logo 才能建分组
  $('watch-create').disabled = !styleReady; // 监听复用当前选中的这一类水印
  const pending = active.find((k) => !ready[k]);
  $('run-hint').textContent = ok ? '准备就绪'
    : !currentSource() ? '先选择图片来源'
    : exportOnly ? '仅导出：请至少配置裁剪、长边上限、输出格式或重命名中的一项'
    : !active.length ? '先选择一类水印'
    : pending === 'logo' ? (!state.logoSet ? 'Logo 水印：先添加 logo' : 'Logo 水印：等待水印准备…')
    : pending === 'strava' ? 'Strava 运动：请先上传 FIT/GPX 文件或从 Strava Panel 导入活动'
    : style === '' ? '文字 / 画框：先勾选要输出的字段'
    : '文字 / 画框：请选择边框样式';
}

// ---------- 输出重命名：入口按钮 + 居中弹窗（token 面板 / 即时示例 / 停用） ----------
// 示例值与 core/rename.js 的 token 语义一一对应；前端本地渲染不发请求
const RENAME_SAMPLES = { model: 'EOS R6', camera: 'Canon EOS R6', brand: 'Canon', lens: 'RF24-70_F2.8',
  date: '2026-11-03', time: '163055', dt: '2026-11-03_163055', n: '1', orig: 'IMG_0001' };
const RENAME_TOKENS = [
  ['{model}', '机身型号'], ['{camera}', '品牌+型号'], ['{brand}', '品牌'], ['{lens}', '镜头'],
  ['{date}', '拍摄日期'], ['{time}', '拍摄时间'], ['{dt}', '日期_时间'],
  ['{n}', '序号'], ['{n:3}', '序号补零'], ['{orig}', '原文件名'],
];

/** 与服务端 normalizeRenameTemplate 同规则的前端预检；合法返回模板，非法返回 null */
function renameTplValidate(tpl) {
  const s = (tpl || '').trim();
  if (!s) return '';
  return (s.length <= 120 && !/[\\/]|\.\./.test(s)) ? s : null;
}

/** 模板 → 示例文件名（含非法检查）；返回 {ok, text} */
function renameSample(tpl) {
  const s = renameTplValidate(tpl);
  if (s === null) return { ok: false, text: '模板不能含路径分隔符或 ..，长度 ≤ 120' };
  if (!s) return { ok: true, text: '未启用（输出 原名_wm）' };
  const shown = s.replace(/\{(\w+)(?::(\d+))?\}/g, (m, k, pad) => {
    const v = Object.prototype.hasOwnProperty.call(RENAME_SAMPLES, k) ? RENAME_SAMPLES[k] : m;
    return k === 'n' && pad ? v.padStart(Math.min(6, +pad), '0') : v;
  });
  return { ok: true, text: `效果示例：${shown}.jpg` };
}

/** 汇总行：入口按钮旁一句当前状态（模板长了截断，完整内容在弹窗里） */
function renameSummaryRefresh() {
  const el = $('rename-summary');
  if (el) {
    const tpl = state.renameTemplate || '';
    el.textContent = !tpl ? '未启用（输出 原名_wm）' : `已启用：${tpl}`;
    el.title = tpl;
  }
  updateCullExportSummary();
}

function openRenameDialog() {
  $('rename-input').value = state.renameTemplate || '';
  renameSampleRefresh();
  renameTokensRender();
  renamePresetsRender();
  $('rename-dlg').classList.remove('hidden');
  $('rename-input').focus();
}
function closeRenameDialog() { $('rename-dlg').classList.add('hidden'); }

function renameSampleRefresh() {
  const el = $('rename-sample');
  if (!el) return;
  const r = renameSample($('rename-input').value);
  el.innerHTML = r.ok ? esc(r.text) : `<span style="color:var(--bad)">${esc(r.text)}</span>`;
}

// 命名预设（本机 localStorage）：ReNamer 式预置清单 —— 存一批常用模板（eos7 x5、数码日期…），
// 点选用、悬停 × 删。与「方案」互不影响：方案存的是整套水印+命名，预设只是命名这一件
const RENAME_PRESETS_KEY = 'imgmark_rename_presets';
function renamePresetsLoad() {
  try { return JSON.parse(localStorage.getItem(RENAME_PRESETS_KEY) || '[]'); } catch { return []; }
}
function renamePresetsSave(list) { localStorage.setItem(RENAME_PRESETS_KEY, JSON.stringify(list.slice(0, 20))); }

function renamePresetsRender() {
  const box = $('rename-presets');
  if (!box) return;
  const list = renamePresetsLoad();
  box.innerHTML = list.length ? list.map((p, i) =>
    `<span class="rp-item" data-i="${i}"><button type="button" class="rp-use" data-i="${i}" title="点击套用">${esc(p.name)}</button><button type="button" class="rp-del" data-i="${i}" title="删除预设">×</button></span>`).join('')
    : '<span class="notes" style="margin:0">还没有预设：填好模板后在下面存一个</span>';
  box.querySelectorAll('.rp-use').forEach((b) => b.addEventListener('click', () => {
    const p = renamePresetsLoad()[+b.dataset.i];
    if (!p) return;
    $('rename-input').value = p.template;
    renameSampleRefresh();
    renameTokensRender();
  }));
  box.querySelectorAll('.rp-del').forEach((b) => b.addEventListener('click', async () => {
    const list2 = renamePresetsLoad();
    const p = list2[+b.dataset.i];
    if (p && !(await appConfirm(`删除预设「${p.name}」？`, { okText: '删除', danger: true }))) return;
    list2.splice(+b.dataset.i, 1);
    renamePresetsSave(list2);
    renamePresetsRender();
  }));
}

// token 面板：开关式 —— 模板里已有的 token 高亮，再点从模板里删掉，杜绝「点了多次插了多个」。
// 删除时连带清掉紧邻的分隔符（_ 或 -），避免留下 eos7___520 这种残串
function renameTokensRender() {
  const tpl = $('rename-input').value;
  $('rename-tokens').querySelectorAll('[data-token]').forEach((b) => {
    b.classList.toggle('on', tpl.includes(b.dataset.token));
  });
}

function renameTokenToggle(token) {
  const inp = $('rename-input');
  if (inp.value.includes(token)) {
    // 已有 → 删除（连带一个紧邻分隔符）
    let s = inp.value.split(token).join('');
    s = s.replace(/([_-]){2,}/g, '$1').replace(/^[_-]+|[_-]+$/g, '');
    inp.value = s;
  } else {
    // 没有 → 追加到模板末尾（胶片式命名是「机身_胶卷_冲扫_序号」的固定次序，追加比插光标处更符合直觉）
    inp.value = (inp.value.trimEnd() && !/[_-]$/.test(inp.value.trimEnd())
      ? inp.value.trimEnd() + '_' : inp.value) + token;
  }
  inp.focus();
  renameSampleRefresh();
  renameTokensRender();
}

function bindRenameDialog() {
  if (! $('rename-open')) return;
  // token 面板：开关式（高亮 = 已在模板里，再点删除）
  $('rename-tokens').innerHTML = RENAME_TOKENS.map(([t, label]) =>
    `<button type="button" class="btn tiny ghost rt-token" data-token="${t}" title="${label}">${t}</button>`).join('');
  $('rename-tokens').querySelectorAll('[data-token]').forEach((b) =>
    b.addEventListener('click', () => renameTokenToggle(b.dataset.token)));
  $('rename-input').addEventListener('input', () => { renameSampleRefresh(); renameTokensRender(); });
  $('rename-open').addEventListener('click', openRenameDialog);
  $('rename-save').addEventListener('click', () => {
    const tpl = renameTplValidate($('rename-input').value);
    if (tpl === null) { renameSampleRefresh(); return; }
    state.renameTemplate = tpl;
    renameSummaryRefresh();
    closeRenameDialog();
  });
  $('rename-clear').addEventListener('click', () => {
    state.renameTemplate = '';
    renameSummaryRefresh();
    closeRenameDialog();
  });
  // 命名预设：存当前模板 / 点选用 / × 删除
  $('rename-preset-save').addEventListener('click', () => {
    const tpl = renameTplValidate($('rename-input').value);
    if (tpl === null || !tpl) { renameSampleRefresh(); return; }
    const name = $('rename-preset-name').value.trim() || tpl.slice(0, 20);
    const list = renamePresetsLoad().filter((p) => p.template !== tpl);
    list.unshift({ name, template: tpl });
    renamePresetsSave(list);
    $('rename-preset-name').value = '';
    renamePresetsRender();
  });
  renamePresetsRender();
  $('rename-dlg').querySelector('[data-act="cancel"]').addEventListener('click', closeRenameDialog);
  // 点遮罩空白处关闭（与全局确认框一致）；Esc 同理
  $('rename-dlg').addEventListener('click', (e) => { if (e.target === $('rename-dlg')) closeRenameDialog(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('rename-dlg').classList.contains('hidden')) closeRenameDialog();
  });
}

// ---------- 文件夹监听 ----------
async function refreshWatchers() {
  try {
    const r = await api('/api/watchers');
    const box = $('watch-list');
    box.innerHTML = r.watchers.length ? r.watchers.map((w) => `
      <div class="watch-item ${w.status}">
        <div class="row-inline" style="gap:8px;justify-content:space-between;margin:0">
          <span>📁 ${esc(w.inputDir)}${w.recursive ? '（含子目录）' : ''}</span>
          <span class="tag">${w.status === 'watching' ? '● 监听中' : w.status === 'paused' ? '⏸ 已暂停' : w.status}</span>
        </div>
        <div class="muted">输出至 ${esc(w.outputDir)}${w.presetId ? ' · 绑定方案「' + esc((presets.find((p) => p.id === w.presetId) || {}).name || w.presetId.slice(0, 8)) + '」' : ''} · 已处理 ${w.stats.processed} · 跳过 ${w.stats.skipped} · 失败 ${w.stats.failed}${w.lastError ? ' · ' + esc(w.lastError) : ''}${w.note ? ' · ' + esc(w.note) : ''}</div>
        <div class="row-inline" style="gap:6px;margin:0">
          <button class="btn tiny" data-rescan="${w.id}">立即扫描</button>
          <button class="btn tiny ghost" data-del="${w.id}">删除</button>
        </div>
      </div>`).join('') : '<div class="muted">暂无监听：填好监听目录，点「建立监听」</div>';
    // 导航角标同步：运行中的监听数（0 当没监听看，不显示）
    const watching = r.watchers.filter((w) => w.status === 'watching').length;
    const cw = $('cnt-watch');
    if (cw) { cw.textContent = watching; cw.classList.toggle('hidden', !watching); }
    box.querySelectorAll('[data-rescan]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/watchers/${b.dataset.rescan}/rescan`, { method: 'POST' });
      refreshWatchers();
    }));
    box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/watchers/${b.dataset.del}`, { method: 'DELETE' });
      refreshWatchers();
    }));
  } catch (e) { $('watch-hint').textContent = '✗ ' + e.message; }
}

async function createWatcher() {
  if ($('watch-create').disabled) return; // 样式未配好（updateRun 里判定）
  const dir = $('watch-dir').value.trim();
  if (!dir) { $('watch-hint').textContent = '填监听目录绝对路径'; return; }
  $('watch-hint').textContent = '建立中…';
  try {
    await api('/api/watchers', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputDir: dir, outputDir: $('watch-outdir').value.trim(),
        recursive: $('watch-recursive').checked,
        // 下拉里选中了方案就绑定方案（重启自恢复）；否则按当前选中的这一类水印建立
        presetId: selectedPresetId || undefined,
        watermarkId: state.watermarkId, groups: groupsForPayload(), options: options() }) });
    $('watch-hint').textContent = '监听已建立 ✓ 新图片落盘将自动加水印';
    refreshWatchers();
  } catch (e) { $('watch-hint').textContent = '✗ ' + e.message; }
}

async function run() {
  const src = currentSource();
  const groups = groupsForPayload();
  const frame = frameDef();
  const exportOnly = $('opt-exportonly').checked;
  // 纯相机参数 / 纯边框（不传 logo）/ 仅导出（什么都不叠）都能跑，服务端都放行
  if (!src || (!groups.length && !frame && !exportOnly)) return;
  if (!exportOnly && groups.some((g) => !g.text && !g.strava) && !state.watermarkId) return; // 有 logo 组但水印失效
  const overwrite = $('opt-overwrite').checked;
  if (overwrite && !(await appConfirm('⚠ 将直接覆盖原图片文件（不可恢复），确定继续？', { okText: '覆盖并继续', danger: true }))) return;

  const payload = {
    watermarkId: exportOnly ? null : state.watermarkId,
    mode: src.mode,
    inputDir: src.inputDir,
    uid: src.uid,
    options: options(),
    groups: exportOnly ? [] : groups,
    exportOnly,
    skipProcessed: $('opt-skipdone').checked && !$('opt-overwrite').checked,
    recursive: $('opt-recursive').checked && src.mode !== 'local-files',
    // 只处理打星图片：读取选定档位（1-5，默认 3 星推荐档）
    minRating: $('opt-minrating').checked ? (+($('opt-minrating-val')?.value) || 3) : 0,
    overwrite,
    outputDir: overwrite ? null : $('opt-outdir').value.trim() || null,
  };
  if (src.files) payload.files = src.files;
  const fd = new FormData();
  fd.append('payload', JSON.stringify(payload));
  if (src.mode === 'upload') {
    for (const f of $('up-files').files) fd.append('files', f);
  }
  $('run').disabled = true;
  $('job-log').textContent = '';
  $('job-summary').textContent = '提交任务…';
  try {
    const { jobId } = await api('/api/process', { method: 'POST', body: fd });
    pollJob(jobId);
  } catch (e) {
    $('job-summary').innerHTML = `<span style="color:var(--bad)">✗ ${esc(e.message)}</span>`;
    $('run').disabled = false;
  }
}

async function pollJob(jobId) {
  try {
    const j = await api(`/api/jobs/${jobId}`);
    // 批量处理页签的角标：任务运行中显示进度，结束/出错就收起（详情都在任务卡里）
    const cj = $('cnt-job');
    if (cj) {
      if (j.status === 'running') { cj.textContent = `${j.done}/${j.total || '…'}`; cj.classList.remove('hidden'); }
      else cj.classList.add('hidden');
    }
    const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
    $('bar').style.width = pct + '%';
    $('job-summary').textContent = j.status === 'running'
      ? `处理中 ${j.done}/${j.total || '…'}（成功 ${j.ok}，失败 ${j.failed}）`
      : j.status === 'done'
        ? `完成：成功 ${j.ok}，失败 ${j.failed}${j.skipped ? `，跳过 ${j.skipped}` : ''}，共 ${j.total + (j.skipped || 0)}`
        : `✗ ${j.error}`;
    const lines = (j.results || []).slice(-200).map((r) =>
      `<div class="${r.ok ? 'done' : 'fail'}">${r.ok ? '✓' : '✗'} ${esc(r.name)}${r.ok ? '' : '  ' + esc(r.error)}</div>`);
    if (j.status === 'done' && j.dirKind !== 'upload' && j.outputDir) {
      // 「打开文件夹」：桌面版走原生文件管理器；浏览器端 download 属性触发不了目录打开，
      // 就只显示路径。勾了「完成后打开文件夹」的本地任务自动打开一次
      lines.push(`<div class="done">输出目录：${esc(j.outputDir)}${native ? ` <button type="button" class="btn tiny" id="open-outdir">打开文件夹</button>` : ''}</div>`);
      if (native) {
        const ob = $('open-outdir');
        if (ob) ob.addEventListener('click', () => native.openPath(j.outputDir));
      }
      if ($('opt-openafter') && $('opt-openafter').checked && j.ok > 0 && !j._openedOnce) {
        j._openedOnce = true; // 轮询可能多轮，只自动打开一次
        if (native) native.openPath(j.outputDir);
      }
    }
    if (j.status === 'done' && j.dirKind === 'upload') {
      (j.results || []).forEach((r, i) => { if (r.ok) lines.push(`<div><a href="${apiUrl(`/api/jobs/${jobId}/file/${i}`)}" style="color:#7dd3fc">⬇ ${esc(r.name)}</a></div>`); });
    }
    $('job-log').innerHTML = lines.join('');
    if (j.status === 'running') setTimeout(() => pollJob(jobId), 700);
    else $('run').disabled = false;
  } catch (e) {
    $('job-summary').textContent = '✗ ' + e.message;
    $('run').disabled = false;
  }
}

// ---------- 初始化 ----------
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('imgmark_theme', t);
  const b = $('btn-theme');
  if (b) b.innerHTML = t === 'dark' ? I.sun : I.moon;
}

// ---------- 文案生成 ----------
const copyState = { platforms: [], refs: [], selectedRefs: new Set(), images: [], imageUrls: [], models: [], model: '', genAbort: null, lastResult: null };

// 待发布图片（组图，最多 9 张）：文件选择、拖入、Ctrl+V 共用入口
function addCopyImages(files) {
  const imgs = files.filter((f) => f && f.type && f.type.startsWith('image/'));
  if (!imgs.length) { $('copy-status').textContent = '只支持图片文件'; return; }
  if (copyState.images.length + imgs.length > 9) imgs.length = 9 - copyState.images.length;
  if (!imgs.length) { $('copy-status').textContent = '最多 9 张待发布图片'; return; }
  copyState.images.push(...imgs);
  renderCopyImages();
  $('copy-status').textContent = '';
}
function renderCopyImages() {
  for (const u of copyState.imageUrls) URL.revokeObjectURL(u);
  copyState.imageUrls = copyState.images.map((f) => URL.createObjectURL(f));
  $('copy-image-name').textContent = copyState.images.length ? `已选 ${copyState.images.length} 张` : '未选择';
  $('copy-image-preview').innerHTML = copyState.images.length
    ? copyState.images.map((f, i) => `
      <div class="copy-img-tile">
        <img src="${copyState.imageUrls[i]}" alt="">
        <button type="button" class="copy-img-rm" data-rm="${i}" title="移除这张">✕</button>
        ${copyState.images.length > 1 ? `<span class="copy-img-idx">${i + 1}</span>` : ''}
      </div>`).join('')
      + '<div class="notes" style="grid-column:1/-1">组图会一起发给模型写一篇覆盖整组的文案；把图片直接拖进本卡片也能添加。</div>'
    : '';
}

function renderCopyPlatforms() {
  const sel = $('copy-platform');
  sel.innerHTML = copyState.platforms.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
  renderCopyRules();
}

function renderCopyRules() {
  const p = copyState.platforms.find((x) => x.id === $('copy-platform').value);
  $('copy-platform-rules').innerHTML = p
    ? `<b>${esc(p.label)} 默认规则:</b>${p.rules.map((r) => `<br>· ${esc(r)}`).join('')}`
    : '';
}

async function loadCopyConfig() {
  const cfg = await api('/api/copy/config');
  if (!document.activeElement || document.activeElement.id !== 'llm-key') {
    $('llm-base').value = cfg.baseUrl || '';
    // 密钥不回显:输入框始终为空,占位符提示是否已存
    $('llm-key').placeholder = cfg.hasKey ? '已保存(留空则不修改)' : 'sk-…';
  }
  return cfg;
}

function modelProviderOf(m) {
  return m.id.includes('/') ? m.id.split('/')[0] : (m.owned_by || '其他');
}
function modelShortName(id) {
  return id.includes('/') ? id.split('/').slice(1).join('/') : id;
}

// 模型面板按供应商分组,每组一排卡片;选中记在 copyState.model
function renderCopyModelMenu() {
  const q = ($('copy-model-filter').value || '').trim().toLowerCase();
  const list = copyState.models.filter((m) => !q || m.id.toLowerCase().includes(q));
  const groups = new Map();
  for (const m of list) {
    const p = modelProviderOf(m);
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(m);
  }
  $('copy-model-list').innerHTML = [...groups.entries()].map(([prov, ms]) => `
    <div class="mdl-group">
      <div class="mdl-group-head">${esc(prov)}<span>${ms.length} 个</span></div>
      <div class="mdl-cards">${ms.map((m) => `
        <button type="button" class="pt-item mdl-card${m.id === copyState.model ? ' on' : ''}" data-id="${esc(m.id)}">
          <div class="pt-item-head">
            <span class="pt-item-name">${esc(modelShortName(m.id))}</span>
            ${m.contextWindow ? `<span class="pt-item-time">${Math.round(m.contextWindow / 1000)}k</span>` : ''}
          </div>
        </button>`).join('')}</div>
    </div>`).join('') || '<div class="pt-empty">没有匹配的模型</div>';
  $('copy-model-current').textContent = copyState.model ? modelShortName(copyState.model) : '选择模型…';
}

async function loadCopyModels() {
  try {
    const cfg = await loadCopyConfig();
    copyState.models = await api('/api/copy/models');
    if (cfg.model && copyState.models.some((m) => m.id === cfg.model)) copyState.model = cfg.model;
    renderCopyModelMenu();
  } catch (e) {
    copyState.models = [];
    $('copy-model-list').innerHTML = `<div class="pt-empty">${esc(e.message)}</div>`;
    $('copy-model-current').textContent = '选择模型…';
    $('copy-status').textContent = e.message;
  }
}

async function loadCopyRefs() {
  copyState.refs = await api('/api/copy/refs');
  renderCopyRefs();
}

// 文件按钮 / 拖拽 / 粘贴共用的入口:逐张上传,新存的自动勾选(选满 3 张为止)
async function uploadCopyRefFiles(files) {
  const imgs = files.filter((f) => f && f.type && f.type.startsWith('image/'));
  if (!imgs.length) { $('copy-status').textContent = '只支持图片文件'; return; }
  let saved = 0;
  for (const f of imgs) {
    const fd = new FormData();
    fd.append('file', f);
    fd.append('name', f.name || '粘贴截图');
    try {
      const r = await fetch(apiUrl('/api/copy/refs'), { method: 'POST', body: fd });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      saved++;
      if (copyState.selectedRefs.size < 3) copyState.selectedRefs.add(body.id);
    } catch (e) {
      $('copy-status').textContent = e.message;
      break;
    }
  }
  if (saved) {
    await loadCopyRefs();
    $('copy-status').textContent = `已保存 ${saved} 张参考截图`;
  }
}

function renderCopyRefs() {
  const box = $('copy-refs');
  if (!copyState.refs.length) {
    box.innerHTML = '<div class="notes">还没有参考截图。点「添加参考截图」、拖图进来,或 Ctrl+V 粘贴;保存在本地,下次直接勾选。</div>';
    return;
  }
  box.innerHTML = copyState.refs.map((r) => {
    const on = copyState.selectedRefs.has(r.id);
    return `<div class="copy-ref${on ? ' on' : ''}" data-id="${esc(r.id)}">
      <img src="${apiUrl(`/api/copy/refs/${encodeURIComponent(r.id)}/file`)}" alt="">
      <div class="copy-ref-name">${esc(r.name)}</div>
      <div class="row-inline">
        <button class="btn ghost" data-act="toggle">${on ? '取消选用' : '选用'}</button>
        <button class="btn ghost" data-act="del">删除</button>
      </div>
    </div>`;
  }).join('');
}

function bindCopy() {
  $('copy-platform').addEventListener('change', renderCopyRules);

  // 模型卡片选择器:展开/收起、搜索、点卡片选中(并记住到配置)
  $('copy-model-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('copy-model-menu');
    const open = menu.classList.toggle('hidden') === false;
    $('copy-model-toggle').setAttribute('aria-expanded', String(open));
    $('copy-model-toggle').classList.toggle('open', open);
    if (open) $('copy-model-filter').focus();
  });
  $('copy-model-filter').addEventListener('input', renderCopyModelMenu);
  $('copy-model-list').addEventListener('click', (e) => {
    const card = e.target.closest('.mdl-card');
    if (!card) return;
    copyState.model = card.dataset.id;
    renderCopyModelMenu();
    $('copy-model-menu').classList.add('hidden');
    $('copy-model-toggle').classList.remove('open');
    $('copy-model-toggle').setAttribute('aria-expanded', 'false');
    api('/api/copy/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: copyState.model }) }).catch(() => {});
  });
  document.addEventListener('click', (e) => {
    if (e.target.closest('#copy-model-picker')) return;
    $('copy-model-menu').classList.add('hidden');
    $('copy-model-toggle').classList.remove('open');
    $('copy-model-toggle').setAttribute('aria-expanded', 'false');
  });


  // 待发布图片：多选组图 + 拖入直接选（点 ✕ 移除单张）
  $('copy-image-btn').addEventListener('click', async (e) => {
    if (state.fnosAvailable && state.sdk) {
      e.preventDefault();
      const paths = await pickFnosFiles({
        multiple: true,
        accept: ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.avif'],
        title: '选择待发布图片（飞牛 NAS，最多 9 张）',
      });
      if (paths && paths.length) {
        const files = await Promise.all(paths.map(fetchFnosFile));
        addCopyImages(files);
      }
    }
  });
  $('copy-image').addEventListener('change', (e) => {
    addCopyImages([...e.target.files]);
    e.target.value = '';
  });
  const imgCard = $('copy-image-preview').closest('.card');
  imgCard.addEventListener('dragover', (e) => {
    if (![...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    imgCard.classList.add('drag-over');
  });
  imgCard.addEventListener('dragleave', () => imgCard.classList.remove('drag-over'));
  imgCard.addEventListener('drop', (e) => {
    // 拖进参考截图卡片走参考图，其余区域视为待发布图片
    if (e.target.closest('#copy-refs') || e.target.closest('#copy-ref-file-btn')) return;
    e.preventDefault();
    imgCard.classList.remove('drag-over');
    addCopyImages([...(e.dataTransfer?.files || [])]);
  });
  $('copy-image-preview').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm]');
    if (!rm) return;
    copyState.images.splice(+rm.dataset.rm, 1);
    renderCopyImages();
  });

  $('copy-ref-file').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    await uploadCopyRefFiles(files);
  });

  // 参考截图支持拖进 ⑧ 卡片、或在「发布」页任意位置 Ctrl+V 粘贴
  const refCard = $('copy-refs').closest('.card');
  refCard.addEventListener('dragover', (e) => {
    if (![...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    refCard.classList.add('drag-over');
  });
  refCard.addEventListener('dragleave', () => refCard.classList.remove('drag-over'));
  refCard.addEventListener('drop', async (e) => {
    e.preventDefault();
    refCard.classList.remove('drag-over');
    await uploadCopyRefFiles([...(e.dataTransfer?.files || [])]);
  });
  document.addEventListener('paste', async (e) => {
    if (!$('view-copy').classList.contains('active')) return;
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    await uploadCopyRefFiles(files);
  });

  $('copy-refs').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('.copy-ref').dataset.id;
    if (btn.dataset.act === 'toggle') {
      if (copyState.selectedRefs.has(id)) copyState.selectedRefs.delete(id);
      else if (copyState.selectedRefs.size < 3) copyState.selectedRefs.add(id);
      else { $('copy-status').textContent = '最多选 3 张参考截图'; return; }
      renderCopyRefs();
    } else if (btn.dataset.act === 'del') {
      if (!(await appConfirm('删除这张参考截图?', { okText: '删除', danger: true }))) return;
      await api(`/api/copy/refs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      copyState.selectedRefs.delete(id);
      await loadCopyRefs();
    }
  });

  $('copy-generate').addEventListener('click', async () => {
    const status = $('copy-status');
    const out = $('copy-result');
    const btn = $('copy-generate');
    // 生成中再点一次 = 停止（中断请求，不再傻等）
    if (copyState.genAbort) { copyState.genAbort.abort(); return; }
    if (!copyState.images.length) { status.textContent = '请先选择待发布图片'; return; }
    const scene = $('copy-scene').value.trim();
    if (!scene) { status.textContent = '请简单描述场景'; return; }
    const model = copyState.model;
    if (!model) { status.textContent = '请先选择模型'; return; }
    // 修改意见：有上一版结果且填了意见 → 带上上一版让模型在原基础上改（单次上下文）
    const feedback = $('copy-feedback').value.trim();
    const revise = feedback && copyState.lastResult;
    if (feedback && !copyState.lastResult) { status.textContent = '还没有上一版结果，先不带意见生成一次'; return; }
    const fd = new FormData();
    for (const f of copyState.images) fd.append('image', f);
    fd.append('payload', JSON.stringify({
      platform: $('copy-platform').value,
      scene,
      model,
      refIds: [...copyState.selectedRefs],
      ...(revise ? { feedback, previous: JSON.stringify(copyState.lastResult) } : {}),
    }));
    copyState.genAbort = new AbortController();
    btn.classList.add('danger');
    btn.textContent = '停止生成';
    status.textContent = revise ? '按修改意见重写中…再次点击可停止' : '生成中,通常需要十几秒…再次点击可停止';
    out.innerHTML = '';
    try {
      const r = await fetch(apiUrl('/api/copy/generate'), { method: 'POST', body: fd, signal: copyState.genAbort.signal });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      status.textContent = body.revised ? '已按修改意见更新' : '';
      copyState.lastResult = body; // 记住这一版，供下一次「意见修改」做上下文
      out.innerHTML = renderCopyResult(body);
    } catch (e) {
      status.textContent = e.name === 'AbortError' ? '已停止' : e.message;
    } finally {
      copyState.genAbort = null;
      btn.classList.remove('danger');
      btn.textContent = '生成文案';
    }
  });

  $('copy-result').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-copy]');
    if (!b) return;
    const el = $('copy-result').querySelector(`[data-field="${b.dataset.copy}"]`);
    if (!el) return;
    navigator.clipboard.writeText(el.textContent).then(() => { b.textContent = '已复制'; setTimeout(() => { b.textContent = '复制'; }, 1200); });
  });
}

function renderCopyResult(r) {
  const field = (key, text, label) => `<div class="copy-field">
      <div class="copy-field-head"><b>${label}</b><button class="btn ghost" data-copy="${key}">复制</button></div>
      <pre data-field="${key}">${esc(text)}</pre>
    </div>`;
  const titles = r.titles.map((t, i) => field(`title-${i}`, t, `标题 ${i + 1}`)).join('');
  return titles
    + field('body', r.body, '正文')
    + field('hashtags', r.hashtags.join(' '), '话题')
    + (r.mentions.length ? field('mentions', r.mentions.join(' '), '@ 建议') : '');
}

async function initCopy() {
  copyState.platforms = await api('/api/copy/platforms');
  renderCopyPlatforms();
  await Promise.all([loadCopyModels(), loadCopyRefs()]);
  bindCopy();
}

// ---------- 选图打分（评星 + 问题标记写 XMP sidecar，LR 按星筛选） ----------
// ---------- 模型服务设置（顶栏齿轮弹层，发布文案与选图打分共用） ----------
function bindLlmSettings() {
  $('btn-llm').innerHTML = I.gear;
  const close = () => {
    $('llm-pop').classList.add('hidden');
    $('btn-llm').setAttribute('aria-expanded', 'false');
  };
  $('btn-llm').addEventListener('click', (e) => {
    e.stopPropagation();
    const open = $('llm-pop').classList.toggle('hidden') === false;
    $('btn-llm').setAttribute('aria-expanded', String(open));
    if (open) loadCopyConfig().catch(() => {});
  });
  $('llm-pop').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', (e) => {
    if (!$('llm-pop').classList.contains('hidden') && !e.target.closest('#btn-llm')) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('llm-pop').classList.contains('hidden')) close();
  });
  $('llm-save').addEventListener('click', async () => {
    const status = $('llm-status');
    const payload = { baseUrl: $('llm-base').value.trim() };
    const key = $('llm-key').value.trim();
    if (key) payload.apiKey = key;
    try {
      await api('/api/copy/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      $('llm-key').value = '';
      status.textContent = '已保存';
      await loadCopyModels();
    } catch (e) { status.textContent = e.message; }
  });
  $('llm-refresh').addEventListener('click', async () => {
    $('llm-status').textContent = '刷新中…';
    try {
      await loadCopyModels();
      $('llm-status').textContent = `已刷新 ${copyState.models.length} 个模型`;
    } catch (e) { $('llm-status').textContent = e.message; }
  });
  $('llm-clear').addEventListener('click', async () => {
    if (!(await appConfirm('清除已保存的 API Key？', { okText: '清除', danger: true }))) return;
    try {
      await api('/api/copy/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clearKey: true }) });
      $('llm-key').value = '';
      $('llm-status').textContent = '密钥已清除';
    } catch (e) { $('llm-status').textContent = e.message; }
  });
  loadCopyConfig().catch(() => {});
}

// ---------- 快速打星：缩略图网格，点星 / 键盘即刻写 sidecar ----------
// filter：星级过滤档（'all', 'unrated', 'rated', 或 '1'-'5'）
const cullGrid = { items: [], focus: -1, filter: 'all' };
function gridStatus(msg) { $('cull-grid-status').textContent = msg || ''; }

// 当前过滤档下的可见项（原数组索引），渲染与键盘导航都走这份
function cullVisibleIdx() {
  const f = cullGrid.filter;
  return cullGrid.items.map((it, i) => {
    const r = it.rating || 0;
    if (f === 'all') return i;
    if (f === 'unrated') return r === 0 ? i : -1;
    if (f === 'rated') return r >= 1 ? i : -1;
    const min = +f;
    return r >= min ? i : -1;
  }).filter((i) => i >= 0);
}

// 统计各档位数量并更新胶囊徽章与批量导出按钮状态
function updateCullCounts() {
  const total = cullGrid.items.length;
  const unrated = cullGrid.items.filter((x) => !x.rating).length;
  const rated = cullGrid.items.filter((x) => x.rating >= 1).length;
  const star3 = cullGrid.items.filter((x) => x.rating >= 3).length;

  if ($('cull-cnt-all')) $('cull-cnt-all').textContent = total;
  if ($('cull-cnt-unrated')) $('cull-cnt-unrated').textContent = unrated;
  if ($('cull-cnt-rated')) $('cull-cnt-rated').textContent = rated;
  if ($('cull-cnt-3')) $('cull-cnt-3').textContent = star3;

  // 更新胶囊高亮态
  document.querySelectorAll('.cull-chip').forEach((chip) => {
    chip.classList.toggle('on', chip.dataset.filter === cullGrid.filter);
  });
  if ($('cull-filter')) $('cull-filter').value = cullGrid.filter;

  const vis = cullVisibleIdx();
  const exportBtn = $('cull-to-batch');
  const exportCnt = $('cull-export-count');
  if (exportBtn && exportCnt) {
    if (total > 0) {
      exportBtn.classList.remove('hidden');
      exportCnt.textContent = vis.length;
      exportBtn.disabled = vis.length === 0;
    } else {
      exportBtn.classList.add('hidden');
    }
  }

  // 同步刷新批量处理页的匹配数量提示
  syncMinRatingControls();
  // 同步刷新已关联的输出规则（重命名/裁剪/尺寸）
  updateCullExportSummary();
}

// 刷新选图页导出栏关联的输出规则摘要（方案/重命名/裁剪/尺寸）
function updateCullExportSummary() {
  const syncGroup = $('cull-export-sync');
  if (!syncGroup) return;

  const total = cullGrid.items.length;
  if (!total) {
    syncGroup.classList.add('hidden');
    return;
  }
  syncGroup.classList.remove('hidden');

  // 0. 水印方案规则
  const presetEl = $('cull-val-preset');
  if (presetEl) {
    let presetText = '默认配置';
    if ($('opt-exportonly') && $('opt-exportonly').checked) {
      presetText = '仅导出(无水印)';
    } else if (selectedPresetId) {
      const p = presets.find((x) => x.id === selectedPresetId);
      if (p) presetText = p.name;
    } else if (state.layers.strava) {
      presetText = stravaUI.trackId ? 'Strava运动' : '未导轨迹';
    } else if (state.layers.text) {
      const f = frameDef();
      presetText = f ? (f.style ? `边框(${f.style})` : '相机文字') : '相机文字';
    } else if (state.layers.logo) {
      presetText = state.watermarkId ? 'Logo水印' : '未配水印';
    }
    presetEl.textContent = presetText.length > 12 ? truncMid(presetText, 12) : presetText;
    const pill = $('cull-sync-preset');
    if (pill) pill.title = `当前水印方案：${presetText}（点击弹窗切换方案或设为仅导出）`;
  }

  // 1. 重命名规则
  const tpl = state.renameTemplate || '';
  const renameEl = $('cull-val-rename');
  if (renameEl) {
    renameEl.textContent = tpl ? (tpl.length > 14 ? truncMid(tpl, 14) : tpl) : '原名_wm';
    const pill = $('cull-sync-rename');
    if (pill) pill.title = tpl ? `当前重命名模板：${tpl}（点击弹窗修改）` : '未启用重命名，保持 原名_wm（点击弹窗设置）';
  }

  // 2. 裁剪规则
  const cropEl = $('cull-val-crop');
  const cropRatio = $('opt-cropratio') ? $('opt-cropratio').value : '';
  const splitOn = $('opt-cropsplit') && $('opt-cropsplit').checked;
  const cropPort = splitOn && $('opt-cropratio-port') ? $('opt-cropratio-port').value : '';
  let cropText = '不裁剪';
  if (cropRatio) {
    const m = cropRatio.match(/(\d+:\d+)/);
    cropText = m ? m[1] : cropRatio;
    if (splitOn && cropPort) {
      const mp = cropPort.match(/(\d+:\d+)/);
      cropText += ` / 竖${mp ? mp[1] : cropPort}`;
    }
  }
  if (cropEl) {
    cropEl.textContent = cropText;
    const pill = $('cull-sync-crop');
    if (pill) pill.title = `当前输出裁剪：${cropText}（点击弹窗调整）`;
  }

  // 3. 尺寸/长边上限规则
  const sizeEl = $('cull-val-size');
  const maxEdge = $('opt-maxedge') ? $('opt-maxedge').value.trim() : '';
  const sizeText = (maxEdge && +maxEdge > 0) ? `≤${maxEdge}px` : '原尺寸';
  if (sizeEl) {
    sizeEl.textContent = sizeText;
    const pill = $('cull-sync-size');
    if (pill) pill.title = `当前长边上限：${sizeText}（点击弹窗调整）`;
  }
}

async function loadCullGrid() {
  const dir = $('cull-dir').value.trim();
  if (!dir) { gridStatus('请先在上面填写图片目录'); return; }
  gridStatus('加载中…');
  try {
    const r = await api(`/api/cull/list?dir=${encodeURIComponent(dir)}${$('cull-recursive').checked ? '&recursive=1' : ''}`);
    cullGrid.items = r.files;
    cullGrid.focus = -1;
    if ($('cull-filter-chips')) $('cull-filter-chips').classList.toggle('hidden', !r.files.length);
    if ($('cull-filter-box')) $('cull-filter-box').classList.toggle('hidden', !r.files.length);
    if ($('cull-batch-dir-hint')) $('cull-batch-dir-hint').classList.add('hidden');
    renderCullGrid();
    gridStatus(r.files.length ? `共 ${r.files.length} 张` : '目录里没有图片');
  } catch (e) { gridStatus(e.message); }
}

function renderCullGrid() {
  const box = $('cull-grid');
  const vis = cullVisibleIdx();
  updateCullCounts();

  if (!cullGrid.items.length) { box.innerHTML = ''; return; }
  if (!vis.length) {
    box.innerHTML = '<div class="notes" style="padding:16px 0">当前筛选条件下没有图片 —— 可点击上方胶囊切换，或放宽星级要求</div>';
    return;
  }
  box.innerHTML = vis.map((idx) => {
    const it = cullGrid.items[idx];
    const r = it.rating || 0;
    const isReject = r === 1;
    const isTop = r === 5;
    const isStar = r >= 2 && r < 5;
    const cls = ['cull-tile',
      idx === cullGrid.focus ? 'focus' : '',
      isReject ? 'rated-reject' : '',
      isTop ? 'rated-top' : '',
      isStar ? 'rated-star' : '',
    ].filter(Boolean).join(' ');

    const badgeText = isReject ? '✕ 淘汰' : (isTop ? '★ 5 精选' : `★ ${r}`);

    return `
    <div class="${cls}" data-idx="${idx}" tabindex="0">
      <div class="cull-tile-badge">${badgeText}</div>
      <img loading="lazy" src="${apiUrl(`/api/cull/thumb?file=${encodeURIComponent(it.file)}`)}" alt="">
      <div class="cull-tile-overlay">
        <div class="cull-tile-name" title="${esc(it.file)}">${esc(truncMid(it.name, 17))}</div>
        <div class="cull-tile-stars" data-i="${idx}">
          ${[1, 2, 3, 4, 5].map((n) => starBtn(n, r)).join('')}
        </div>
      </div>
    </div>`;
  }).join('');
}

// 只刷新一张卡片的星星、角标与聚焦态
function refreshCullTile(i) {
  const el = $('cull-grid').querySelector(`[data-idx="${i}"]`);
  const it = cullGrid.items[i];
  if (!el || !it) return;
  el.classList.toggle('focus', i === cullGrid.focus);
  const r = it.rating || 0;
  el.classList.toggle('rated-reject', r === 1);
  el.classList.toggle('rated-top', r === 5);
  el.classList.toggle('rated-star', r >= 2 && r < 5);
  const badge = el.querySelector('.cull-tile-badge');
  if (badge) {
    badge.textContent = r === 1 ? '✕ 淘汰' : (r === 5 ? '★ 5 精选' : `★ ${r}`);
  }
  el.querySelectorAll('.cull-tile-stars .cull-star').forEach((s) => {
    s.classList.toggle('on', +s.dataset.n <= r);
  });
}

async function setCullRating(i, n) {
  const it = cullGrid.items[i];
  if (!it || it.rating === n) return;
  const prev = it.rating;
  it.rating = n;
  updateCullCounts();

  const vis = cullVisibleIdx();
  if (cullGrid.filter !== 'all') {
    // 若当前项因为星级变动被滤除，将焦点转移给下一个可见项
    if (!vis.includes(cullGrid.focus)) {
      const nextVis = vis.find((idx) => idx > i) ?? vis[vis.length - 1] ?? -1;
      cullGrid.focus = nextVis;
    }
    renderCullGrid();
  } else {
    refreshCullTile(i);
  }

  try {
    await api('/api/cull/set', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: it.file, rating: n, labels: it.labels })
    });
  } catch (e) {
    it.rating = prev;
    updateCullCounts();
    if (cullGrid.filter !== 'all') renderCullGrid(); else refreshCullTile(i);
    gridStatus(e.message);
  }
}

// 核心闭环：把选图页筛选出的这批图片一键带去批量处理并配置好
function exportCullFiltered() {
  const dir = $('cull-dir').value.trim();
  if (!dir) return;
  const vis = cullVisibleIdx();
  if (!vis.length) return;

  // 1. 同步目录到批量处理来源
  if (state.fnosAvailable && state.mode === 'fnos') {
    state.fnosPicked = dir;
    $('fnos-picked').textContent = `${dir}（${cullGrid.items.length} 张图片）`;
  } else {
    state.mode = 'local';
    state.localPicked = dir;
    $('local-path').value = dir;
    $('local-picked').textContent = `${dir}（${cullGrid.items.length} 张图片）`;
  }

  // 2. 勾选「只处理打星图片」，并把档位设为当前筛选档
  $('opt-minrating').checked = true;
  const optVal = $('opt-minrating-val');
  if (optVal) {
    const f = cullGrid.filter;
    if (/^[1-5]$/.test(f)) {
      optVal.value = f;
    } else if (f === 'rated') {
      optVal.value = '1';
    } else {
      // 'all' 或 'unrated' 默认推荐 3 星
      optVal.value = '3';
    }
  }
  syncMinRatingControls();
  updateRun();

  // 3. 切到批量处理并平滑滚动到操作区
  goView('batch');
  const runRow = document.querySelector('.run-row');
  if (runRow) runRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ---------- 选图页输出裁剪弹窗 ----------
function openCropDialog() {
  const dlg = $('crop-dlg');
  if (!dlg) return;
  const ratio = $('opt-cropratio') ? $('opt-cropratio').value : '';
  const anchor = $('opt-cropanchor') ? $('opt-cropanchor').value : 'smart';
  const split = $('opt-cropsplit') && $('opt-cropsplit').checked;
  const port = $('opt-cropratio-port') ? $('opt-cropratio-port').value : 'port@4:5';

  if ($('crop-dlg-ratio')) $('crop-dlg-ratio').value = ratio;
  if ($('crop-dlg-anchor')) $('crop-dlg-anchor').value = anchor;
  if ($('crop-dlg-split')) $('crop-dlg-split').checked = split;
  if ($('crop-dlg-port')) $('crop-dlg-port').value = port;
  if ($('crop-dlg-port-wrap')) $('crop-dlg-port-wrap').classList.toggle('hidden', !split);

  dlg.classList.remove('hidden');
}
function closeCropDialog() {
  if ($('crop-dlg')) $('crop-dlg').classList.add('hidden');
}
function bindCropDialog() {
  if (!$('crop-dlg')) return;
  $('crop-dlg-split').addEventListener('change', () => {
    $('crop-dlg-port-wrap').classList.toggle('hidden', !$('crop-dlg-split').checked);
  });
  $('crop-dlg-cancel').addEventListener('click', closeCropDialog);
  $('crop-dlg-reset').addEventListener('click', () => {
    $('crop-dlg-ratio').value = '';
    $('crop-dlg-split').checked = false;
    $('crop-dlg-port-wrap').classList.add('hidden');
  });
  $('crop-dlg-save').addEventListener('click', () => {
    const ratio = $('crop-dlg-ratio').value;
    const anchor = $('crop-dlg-anchor').value;
    const split = $('crop-dlg-split').checked;
    const port = $('crop-dlg-port').value;

    if ($('opt-cropratio')) {
      $('opt-cropratio').value = ratio;
      $('opt-cropratio').dispatchEvent(new Event('change'));
    }
    if ($('opt-cropanchor')) {
      $('opt-cropanchor').value = anchor;
      $('opt-cropanchor').dispatchEvent(new Event('change'));
    }
    if ($('opt-cropsplit')) {
      $('opt-cropsplit').checked = split;
      $('opt-cropsplit').dispatchEvent(new Event('change'));
    }
    if ($('opt-cropratio-port')) {
      $('opt-cropratio-port').value = port;
      $('opt-cropratio-port').dispatchEvent(new Event('change'));
    }

    updateCropSplitUI();
    updateRun();
    refreshPreview();
    cropHintRefresh();
    updateCullExportSummary();
    closeCropDialog();
  });
  $('crop-dlg').addEventListener('click', (e) => {
    if (e.target === $('crop-dlg')) closeCropDialog();
  });
}

// ---------- 选图页输出尺寸与画质弹窗 ----------
function openSizeDialog() {
  const dlg = $('size-dlg');
  if (!dlg) return;
  const maxEdge = $('opt-maxedge') ? $('opt-maxedge').value : '';
  const format = $('opt-format') ? $('opt-format').value : 'auto';
  const quality = $('opt-quality') ? $('opt-quality').value : '90';

  if ($('size-dlg-maxedge')) $('size-dlg-maxedge').value = maxEdge;
  if ($('size-dlg-format')) $('size-dlg-format').value = format;
  if ($('size-dlg-quality')) {
    $('size-dlg-quality').value = quality;
    if ($('size-dlg-q-val')) $('size-dlg-q-val').textContent = quality;
  }
  dlg.classList.remove('hidden');
}
function closeSizeDialog() {
  if ($('size-dlg')) $('size-dlg').classList.add('hidden');
}
function bindSizeDialog() {
  if (!$('size-dlg')) return;
  $('size-dlg-quality').addEventListener('input', () => {
    $('size-dlg-q-val').textContent = $('size-dlg-quality').value;
  });
  document.querySelectorAll('#size-dlg-chips button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const s = btn.dataset.size;
      $('size-dlg-maxedge').value = s === '0' ? '' : s;
    });
  });
  $('size-dlg-cancel').addEventListener('click', closeSizeDialog);
  $('size-dlg-reset').addEventListener('click', () => {
    $('size-dlg-maxedge').value = '';
  });
  $('size-dlg-save').addEventListener('click', () => {
    const edge = $('size-dlg-maxedge').value.trim();
    const format = $('size-dlg-format').value;
    const q = $('size-dlg-quality').value;

    if ($('opt-maxedge')) {
      $('opt-maxedge').value = edge;
      $('opt-maxedge').dispatchEvent(new Event('input'));
    }
    if ($('opt-format')) {
      $('opt-format').value = format;
      $('opt-format').dispatchEvent(new Event('change'));
    }
    if ($('opt-quality')) {
      $('opt-quality').value = q;
      $('opt-quality').dispatchEvent(new Event('input'));
      if ($('q-v')) $('q-v').textContent = q;
    }

    updateRun();
    refreshPreview();
    updateCullExportSummary();
    closeSizeDialog();
  });
  $('size-dlg').addEventListener('click', (e) => {
    if (e.target === $('size-dlg')) closeSizeDialog();
  });
}

// ---------- 选图页水印方案弹窗 ----------
let presetDlgChosenId = null;
function openPresetDialog() {
  const dlg = $('preset-dlg');
  if (!dlg) return;
  presetDlgChosenId = selectedPresetId;
  const isExportOnly = $('opt-exportonly') && $('opt-exportonly').checked;
  if ($('preset-dlg-exportonly')) $('preset-dlg-exportonly').checked = isExportOnly;
  renderPresetDlgList();
  dlg.classList.remove('hidden');
}
function closePresetDialog() {
  if ($('preset-dlg')) $('preset-dlg').classList.add('hidden');
}
function renderPresetDlgList() {
  const box = $('preset-dlg-list');
  if (!box) return;
  if (!presets.length) {
    box.innerHTML = '<div class="muted" style="padding:12px 0;font-size:12px">暂未保存水印方案，可在「水印样式」页配置并保存方案后在此选用</div>';
    return;
  }
  const isExportOnly = $('preset-dlg-exportonly') && $('preset-dlg-exportonly').checked;
  box.innerHTML = presets.map((p) => {
    const active = !isExportOnly && p.id === presetDlgChosenId;
    return `
      <div class="preset-dlg-item${active ? ' on' : ''}" data-id="${esc(p.id)}">
        <div class="preset-dlg-item-head">
          <span class="preset-dlg-item-name">${esc(p.name)}</span>
          <span class="preset-dlg-item-time">${new Date(p.time).toLocaleDateString()}</span>
        </div>
        <div class="preset-dlg-item-tags">${presetTagsHtml(p)}</div>
      </div>
    `;
  }).join('');
  box.querySelectorAll('.preset-dlg-item').forEach((item) => {
    item.addEventListener('click', () => {
      presetDlgChosenId = item.dataset.id;
      if ($('preset-dlg-exportonly')) $('preset-dlg-exportonly').checked = false;
      renderPresetDlgList();
    });
  });
}
function bindPresetDialog() {
  if (!$('preset-dlg')) return;
  $('preset-dlg-exportonly').addEventListener('change', () => {
    renderPresetDlgList();
  });
  $('preset-dlg-to-style').addEventListener('click', () => {
    closePresetDialog();
    goView('style');
  });
  $('preset-dlg-cancel').addEventListener('click', closePresetDialog);
  $('preset-dlg-save').addEventListener('click', () => {
    const exportOnly = $('preset-dlg-exportonly') && $('preset-dlg-exportonly').checked;
    if ($('opt-exportonly')) $('opt-exportonly').checked = exportOnly;
    if (exportOnly) {
      selectedPresetId = '';
    } else if (presetDlgChosenId) {
      applyPreset(presetDlgChosenId);
      selectedPresetId = presetDlgChosenId;
    }
    updateRun();
    updateCullExportSummary();
    closePresetDialog();
  });
  $('preset-dlg').addEventListener('click', (e) => {
    if (e.target === $('preset-dlg')) closePresetDialog();
  });
}

function bindCullGrid() {
  $('cull-grid-load').addEventListener('click', loadCullGrid);

  // 鼠标悬停星星实时预览打星效果
  $('cull-grid').addEventListener('mouseover', (e) => {
    const star = e.target.closest('.cull-star');
    if (!star) return;
    const box = star.closest('.cull-tile-stars');
    if (!box) return;
    const n = +star.dataset.n;
    box.querySelectorAll('.cull-star').forEach((s) => {
      s.classList.toggle('on', +s.dataset.n <= n);
    });
  });
  $('cull-grid').addEventListener('mouseout', (e) => {
    const box = e.target.closest('.cull-tile-stars');
    if (!box) return;
    const rel = e.relatedTarget;
    if (rel && box.contains(rel)) return;
    const tile = box.closest('.cull-tile');
    if (!tile) return;
    const it = cullGrid.items[+tile.dataset.idx];
    const rating = it ? it.rating : 0;
    box.querySelectorAll('.cull-star').forEach((s) => {
      s.classList.toggle('on', +s.dataset.n <= rating);
    });
  });

  $('cull-grid').addEventListener('click', (e) => {
    const star = e.target.closest('.cull-star');
    const tile = e.target.closest('.cull-tile');
    if (!tile) return;
    const i = +tile.dataset.idx; // 原始索引（过滤后 DOM 位置 ≠ 索引）
    const prevFocus = cullGrid.focus;
    cullGrid.focus = i;
    if (prevFocus >= 0 && prevFocus !== i) refreshCullTile(prevFocus);
    if (star) {
      const n = +star.dataset.n;
      // 点当前星数 = 0 星取消打星，点其他星数 = 切换星级
      const to = cullGrid.items[i].rating === n ? 0 : n;
      setCullRating(i, to);
    } else {
      refreshCullTile(i);
      openCullViewer(i); // 点缩略图本体 → 全屏逐张打星
    }
  });

  // 胶囊快捷过滤
  document.querySelectorAll('.cull-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      cullGrid.filter = chip.dataset.filter;
      cullGrid.focus = -1;
      renderCullGrid();
    });
  });

  // 完整档位下拉过滤
  $('cull-filter').addEventListener('change', () => {
    cullGrid.filter = $('cull-filter').value;
    cullGrid.focus = -1;
    renderCullGrid();
  });

  // 关联规则快捷弹窗配置（全部弹窗原地修改，不跳出当前选图页）
  if ($('cull-sync-preset')) {
    $('cull-sync-preset').addEventListener('click', openPresetDialog);
  }
  if ($('cull-sync-rename')) {
    $('cull-sync-rename').addEventListener('click', openRenameDialog);
  }
  if ($('cull-sync-crop')) {
    $('cull-sync-crop').addEventListener('click', openCropDialog);
  }
  if ($('cull-sync-size')) {
    $('cull-sync-size').addEventListener('click', openSizeDialog);
  }

  // 核心闭环按钮（线性 SVG 图标，无 emoji）
  if ($('cull-export-ic')) {
    $('cull-export-ic').innerHTML = I.export;
  }
  if ($('cull-to-batch')) {
    $('cull-to-batch').addEventListener('click', exportCullFiltered);
  }

  // 键盘快捷键系统：全屏与网格共用
  document.addEventListener('keydown', (e) => {
    if (!$('view-cull').classList.contains('active')) return;
    if (e.key === 'Escape') {
      if (!$('preset-dlg')?.classList.contains('hidden')) { closePresetDialog(); return; }
      if (!$('crop-dlg')?.classList.contains('hidden')) { closeCropDialog(); return; }
      if (!$('size-dlg')?.classList.contains('hidden')) { closeSizeDialog(); return; }
      if (!$('rename-dlg')?.classList.contains('hidden')) { closeRenameDialog(); return; }
    }
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!cullGrid.items.length) return;
    const viewerOpen = !$('cull-viewer').classList.contains('hidden');

    // 全屏模式下的快捷键
    if (viewerOpen) {
      if (e.key === 'Escape') { closeCullViewer(); return; }
      if (e.key === 'ArrowLeft') { cullViewerNav(-1); return; }
      if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); cullViewerNav(1); return; }
      if (e.key === '0' || e.key === 'Delete' || e.key === 'Backspace' || e.key.toLowerCase() === 'u') {
        cullViewerRate(0);
        return;
      }
      if (/^[1-5]$/.test(e.key)) {
        cullViewerRate(+e.key);
        return;
      }
      if (e.key.toLowerCase() === 'x') {
        cullViewerRate(1); // 1 星 = 淘汰
        return;
      }
      if (e.key.toLowerCase() === 'p') {
        cullViewerRate(5); // 5 星 = 精选
        return;
      }
      return;
    }

    // 网格模式下的快捷键
    const vis = cullVisibleIdx();
    if (!vis.length) return;
    const visPos = cullGrid.focus < 0 ? -1 : vis.indexOf(cullGrid.focus);

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const prev = cullGrid.focus;
      const nextPos = Math.max(0, Math.min(vis.length - 1, (visPos < 0 ? 0 : visPos) + (e.key === 'ArrowRight' ? 1 : -1)));
      cullGrid.focus = vis[nextPos];
      if (prev >= 0 && prev !== cullGrid.focus) refreshCullTile(prev);
      refreshCullTile(cullGrid.focus);
      const el = $('cull-grid').querySelector(`[data-idx="${cullGrid.focus}"]`);
      if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if (e.key === '0' || e.key === 'Delete' || e.key === 'Backspace' || e.key.toLowerCase() === 'u') {
      if (cullGrid.focus >= 0) setCullRating(cullGrid.focus, 0);
    } else if (/^[1-5]$/.test(e.key)) {
      if (cullGrid.focus < 0 && vis.length) cullGrid.focus = vis[0];
      const cur = cullGrid.items[cullGrid.focus]?.rating || 0;
      const to = cur === +e.key ? 0 : +e.key;
      setCullRating(cullGrid.focus, to);
    } else if (e.key.toLowerCase() === 'x') {
      if (cullGrid.focus < 0 && vis.length) cullGrid.focus = vis[0];
      const cur = cullGrid.items[cullGrid.focus]?.rating || 0;
      setCullRating(cullGrid.focus, cur === 1 ? 0 : 1);
    } else if (e.key.toLowerCase() === 'p') {
      if (cullGrid.focus < 0 && vis.length) cullGrid.focus = vis[0];
      const cur = cullGrid.items[cullGrid.focus]?.rating || 0;
      setCullRating(cullGrid.focus, cur === 5 ? 0 : 5);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (cullGrid.focus >= 0) openCullViewer(cullGrid.focus);
    }
  });
}

// ---------- 选图全屏预览：大图 + 滚轮缩放/拖动 + 左右切换 + 打星 ----------
const cullZoom = { scale: 1, x: 0, y: 0, dragging: false, startX: 0, startY: 0 };

function resetCullZoom() {
  cullZoom.scale = 1;
  cullZoom.x = 0;
  cullZoom.y = 0;
  cullZoom.dragging = false;
  applyCullZoom();
}

function applyCullZoom() {
  const img = $('cull-viewer-img');
  if (!img) return;
  if (cullZoom.scale <= 1.02) {
    cullZoom.scale = 1;
    cullZoom.x = 0;
    cullZoom.y = 0;
    img.style.transform = '';
    img.style.cursor = 'zoom-in';
  } else {
    img.style.transform = `translate(${cullZoom.x}px, ${cullZoom.y}px) scale(${cullZoom.scale})`;
    img.style.cursor = cullZoom.dragging ? 'grabbing' : 'grab';
  }
}

function openCullViewer(i) {
  if (i < 0 || i >= cullGrid.items.length) return;
  cullGrid.focus = i;
  document.body.style.overflow = 'hidden'; // 锁定背景滚动
  resetCullZoom();
  $('cull-viewer').classList.remove('hidden');
  renderCullViewer();
}

function closeCullViewer() {
  $('cull-viewer').classList.add('hidden');
  document.body.style.overflow = '';
  resetCullZoom();
}

async function cullViewerRate(targetRating) {
  if (cullGrid.focus < 0 || !cullGrid.items[cullGrid.focus]) return;
  const cur = cullGrid.items[cullGrid.focus].rating || 0;
  const to = cur === targetRating ? 0 : targetRating;
  await setCullRating(cullGrid.focus, to);
  renderCullViewer();
  const autoAdvance = $('cull-auto-advance') && $('cull-auto-advance').checked;
  if (autoAdvance) {
    setTimeout(() => {
      cullViewerNav(1);
    }, 120);
  }
}

function cullViewerNav(d) {
  const vis = cullVisibleIdx();
  if (!vis.length) return;
  const curPos = vis.indexOf(cullGrid.focus);
  let nextPos;
  if (curPos < 0) {
    nextPos = d > 0 ? 0 : vis.length - 1;
  } else {
    nextPos = curPos + d;
    if (nextPos < 0 || nextPos >= vis.length) return;
  }
  const prev = cullGrid.focus;
  cullGrid.focus = vis[nextPos];
  resetCullZoom();
  renderCullViewer();
  // 网格里同步聚焦与滚动（关掉预览时停在看的那张）
  if (prev >= 0 && prev !== next) refreshCullTile(prev);
  refreshCullTile(cullGrid.focus);
  const el = $('cull-grid').querySelector(`[data-idx="${cullGrid.focus}"]`);
  if (el) el.scrollIntoView({ block: 'nearest' });
}

function renderCullViewer() {
  const it = cullGrid.items[cullGrid.focus];
  if (!it) return;
  const vis = cullVisibleIdx();
  const curPos = vis.indexOf(cullGrid.focus);
  const posText = curPos >= 0 ? `${curPos + 1} / ${vis.length}` : `${cullGrid.focus + 1} / ${cullGrid.items.length}`;
  const url = apiUrl(`/api/cull/thumb?file=${encodeURIComponent(it.file)}&size=big`);
  $('cull-viewer-img').src = url;
  $('cull-viewer-name').textContent = `${posText} · ${it.name}`;
  $('cull-viewer-stars').innerHTML = [1, 2, 3, 4, 5].map((n) => starBtn(n, it.rating || 0)).join('');
}

function bindCullViewer() {
  $('cull-viewer-close').addEventListener('click', closeCullViewer);
  $('cull-viewer-prev').addEventListener('click', () => cullViewerNav(-1));
  $('cull-viewer-next').addEventListener('click', () => cullViewerNav(1));

  // 全屏模式打星：点击当前星数 = 0 星取消打星
  $('cull-viewer-stars').addEventListener('click', (e) => {
    const s = e.target.closest('.cull-star');
    if (!s) return;
    const n = +s.dataset.n;
    cullViewerRate(n);
  });
  // 全屏星星 Hover 预览连续点亮
  $('cull-viewer-stars').addEventListener('mouseover', (e) => {
    const star = e.target.closest('.cull-star');
    if (!star) return;
    const n = +star.dataset.n;
    $('cull-viewer-stars').querySelectorAll('.cull-star').forEach((s) => {
      s.classList.toggle('on', +s.dataset.n <= n);
    });
  });
  $('cull-viewer-stars').addEventListener('mouseout', (e) => {
    const rel = e.relatedTarget;
    if (rel && $('cull-viewer-stars').contains(rel)) return;
    const it = cullGrid.items[cullGrid.focus];
    const rating = it ? it.rating : 0;
    $('cull-viewer-stars').querySelectorAll('.cull-star').forEach((s) => {
      s.classList.toggle('on', +s.dataset.n <= rating);
    });
  });

  // 全屏预览：鼠标滚轮缩放放大，阻止背后页面乱滚
  $('cull-viewer').addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 0.85;
    const nextScale = Math.max(1, Math.min(6, cullZoom.scale * factor));
    if (nextScale <= 1.05) {
      resetCullZoom();
      return;
    }
    cullZoom.scale = nextScale;
    applyCullZoom();
  }, { passive: false });

  // 鼠标拖拽平移放大后的画面
  $('cull-viewer-img').addEventListener('mousedown', (e) => {
    if (cullZoom.scale <= 1) return;
    e.preventDefault();
    cullZoom.dragging = true;
    cullZoom.startX = e.clientX - cullZoom.x;
    cullZoom.startY = e.clientY - cullZoom.y;
    applyCullZoom();
  });
  window.addEventListener('mousemove', (e) => {
    if (!cullZoom.dragging) return;
    cullZoom.x = e.clientX - cullZoom.startX;
    cullZoom.y = e.clientY - cullZoom.startY;
    applyCullZoom();
  });
  window.addEventListener('mouseup', () => {
    if (cullZoom.dragging) {
      cullZoom.dragging = false;
      applyCullZoom();
    }
  });

  // 双击图片快速在 1x 与 2.5x 之间切换
  $('cull-viewer-img').addEventListener('dblclick', (e) => {
    e.preventDefault();
    if (cullZoom.scale > 1.05) {
      resetCullZoom();
    } else {
      cullZoom.scale = 2.5;
      applyCullZoom();
    }
  });

  // 点击背景遮罩关闭（仅当未缩放时生效，防止拖拽松开误关闭）
  $('cull-viewer').addEventListener('click', (e) => {
    if (cullZoom.scale > 1.05) return;
    if (e.target === $('cull-viewer')) closeCullViewer();
  });
}

function bindCull() {
  bindCullGrid();
  bindCullViewer();
  $('cull-dir-pick').addEventListener('click', async () => {
    if (native) {
      const dir = await native.pickFolder('选择要评分的图片文件夹');
      if (dir) {
        $('cull-dir').value = dir;
        loadCullGrid();
      }
    } else if (state.fnosAvailable) {
      // 飞牛模式：如果已有授权目录，优先填入；如多个则提示，如无则引导授权
      if (state.fnosFolders && state.fnosFolders.length > 0) {
        if (state.fnosFolders.length === 1) {
          $('cull-dir').value = state.fnosFolders[0].path;
          loadCullGrid();
        } else {
          const listStr = state.fnosFolders.map((f, i) => `${i + 1}. ${f.semanticPath || f.path}`).join('\n');
          const choice = await appConfirm(`请选择要评分的飞牛已授权目录：\n\n${listStr}\n\n（确定使用第 1 个，取消前往选择新目录）`, {
            okText: '使用第 1 个',
            cancelText: '授权新目录',
          });
          if (choice) {
            $('cull-dir').value = state.fnosFolders[0].path;
            loadCullGrid();
          } else {
            await pickFnosDirectory();
            if (state.fnosFolders.length) {
              $('cull-dir').value = state.fnosFolders[state.fnosFolders.length - 1].path;
              loadCullGrid();
            }
          }
        }
      } else {
        await pickFnosDirectory();
        if (state.fnosFolders && state.fnosFolders.length) {
          $('cull-dir').value = state.fnosFolders[0].path;
          loadCullGrid();
        }
      }
    }
  });
  if (native) {
    $('cull-dir-pick').classList.remove('hidden');
    $('cull-dir-pick').textContent = '选择文件夹';
  }
  if ($('cull-fnos-pick')) {
    $('cull-fnos-pick').addEventListener('click', pickFnosDirectory);
  }
}

function init() {
  applyTheme(document.documentElement.dataset.theme || 'light');
  $('btn-theme').addEventListener('click', () =>
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
  $('btn-home').innerHTML = I.github;
  // 单张导出工具条的图标：index.html 里只留 .pv-ic[data-ic] 占位，图形统一在这里注入
  document.querySelectorAll('.pv-ic[data-ic]').forEach((el) => { el.innerHTML = I[el.dataset.ic] || ''; });
  // 视图导航：点击切换 + 记住上次所在视图
  $('nav').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b) { goView(b.dataset.view); window.scrollTo(0, 0); }
  });
  goView(localStorage.getItem('imgmark_view') || 'style');
  initCopy().catch((e) => { $('copy-status').textContent = e.message; });
  bindLlmSettings();
  bindCull();
  initDownload();
  // 桌面壳：fnOS 状态无意义，隐藏；页脚换桌面版文案
  if (native) {
    document.querySelector('header .status').classList.add('hidden');
    document.getElementById('page-footer').textContent = '桌面版 · 图片与水印数据均在本机处理 · 关闭窗口即缩到托盘，监听持续运行';
  }

  // 全局滑杆联动（布局滑杆在各分组卡片内自绑定）
  const slider = (bar, label) => { const b = $(bar); if (b) b.addEventListener('input', () => { $(label).textContent = b.value; }); };
  slider('wm-tol', 'tol-v'); slider('opt-quality', 'q-v');

  // 原生 select 统一升级为自定义下拉（保留原生元素做数据源与事件目标）
  ['wm-bg', 'opt-sizebase', 'opt-format', 'opt-cropratio', 'opt-cropratio-port', 'opt-cropanchor',
    'exif-sep', 'exif-weight', 'exif-font', 'exif-frame-align',
    'strava-brand', 'strava-theme', 'strava-unit', 'strava-speedmode', 'strava-aspect', 'strava-scale'].forEach((id) => enhanceSelect($(id)));
  renderFramePresets();
  ['wm-tol', 'opt-quality'].forEach((id) => $(id).addEventListener('input', refreshPreview));
  bindPreviewOn('#opt-maxedge', 'input');
  bindPreviewOn('#opt-format', 'change');
  bindPreviewOn('#opt-sizebase', 'change');
  // 仅导出：开关本身及它依赖的输出动作（裁剪/长边/格式）变化都要重判「开始处理」
  ['opt-exportonly', 'opt-cropratio', 'opt-cropratio-port', 'opt-format'].forEach((id) =>
    $(id).addEventListener('change', () => { updateRun(); updateCullExportSummary(); }));
  $('opt-maxedge').addEventListener('input', debounce(() => { updateRun(); updateCullExportSummary(); }, 300));
  bindPreviewOn('#opt-cropratio', 'change');
  bindPreviewOn('#opt-cropratio-port', 'change');
  bindPreviewOn('#opt-cropanchor', 'change');
  $('opt-autocolor').addEventListener('change', refreshPreview);
  $('opt-cropratio').addEventListener('change', cropHintRefresh);
  // 横竖分开设置：切换会收窄/展开共用下拉，还可能搬移竖图比例，就绪判定跟着重算
  $('opt-cropsplit').addEventListener('change', () => {
    updateCropSplitUI();
    refreshPreview();
    updateRun();
    updateCullExportSummary();
  });
  // 质量只对 jpeg/webp 输出生效：非这类格式时整块压暗；进页面时也先按当前格式算一遍
  const applyQualityDim = () => { $('quality-wrap').style.opacity = ['jpeg', 'webp'].includes($('opt-format').value) ? 1 : .4; };
  $('opt-format').addEventListener('change', () => { applyQualityDim(); refreshPreview(); });
  applyQualityDim();
  // 水印类型标签页：两类二选一，状态记住；旧存档的 exif/frame 键迁移为合并后的 text 页
  document.querySelectorAll('#wm-layer-tabs .tab').forEach((b) => {
    b.addEventListener('click', () => {
      const k = b.dataset.layer;
      if (state.layers[k]) return;
      state.layerNoteExtra = ''; // 手动切换后不再挂着方案混合的那条提醒
      setLayer(k);
    });
  });
  let savedLayers = null;
  try { savedLayers = JSON.parse(localStorage.getItem('imgmark_layers') || '{}'); } catch { /* 损坏则用默认 */ }
  if (savedLayers && typeof savedLayers === 'object') {
    // 旧存档里多层可能同时开着（或 exif/frame 分开存），此时按单一标签页收拢
    const stravaOn = !!savedLayers.strava;
    const textOn = !stravaOn && !!(savedLayers.text ?? savedLayers.exif ?? savedLayers.frame);
    const logoOn = !stravaOn && !textOn && savedLayers.logo !== false;
    state.layers = { logo: logoOn || (!textOn && !stravaOn), text: textOn, strava: stravaOn };
    localStorage.setItem('imgmark_layers', JSON.stringify(state.layers));
  }
  applyLayers();
  updateRun();
  $('group-add').addEventListener('click', addGroup);
  bindExifUI();
  bindStravaUI();
  loadExifFields(); // 字段清单来自服务端，回来后会重绘勾选区
  loadFonts();     // 字体清单来自服务端（只给本机真装了的）
  $('preset-save').addEventListener('click', savePreset);
  $('preset-del').addEventListener('click', delPreset);
  $('preset-toggle').addEventListener('click', (e) => { e.stopPropagation(); togglePresetMenu(); });
  // 点击菜单外部 / Esc 关闭
  document.addEventListener('click', (e) => {
    if (!$('preset-menu') || $('preset-menu').classList.contains('hidden')) return;
    if (!e.target.closest('.preset-picker')) closePresetMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('preset-menu').classList.contains('hidden')) closePresetMenu();
  });
  loadPresets();
  // 预览区换真图：一次合成同时用于「看效果」与「导出」，不额外跑一遍
  $('one-file-btn').addEventListener('click', async (e) => {
    if (state.fnosAvailable && state.sdk) {
      e.preventDefault();
      const paths = await pickFnosFiles({
        multiple: false,
        accept: ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.avif'],
        title: '选择真实照片试当前样式（飞牛 NAS）',
      });
      if (paths && paths.length) {
        const file = await fetchFnosFile(paths[0]);
        previewOwnOff();
        $('preview-orient').classList.add('hidden');
        previewOwn = { file, blob: null, name: '', url: '', gen: 0, orient: null, w: 0, h: 0 };
        previewOwnMode = true;
        renderOwn();
      }
    }
  });
  $('one-file').addEventListener('change', (e) => {
    const f = (e.target.files || [])[0] || null;
    e.target.value = ''; // 允许重选同一个文件
    previewOwnOff();
    if (!f) { doRefreshPreview(); return; }
    // 横/竖示例 tab 立即收起：真图的方向自己会识别，用不着让用户切
    $('preview-orient').classList.add('hidden');
    previewOwn = { file: f, blob: null, name: '', url: '', gen: 0, orient: null, w: 0, h: 0 };
    previewOwnMode = true;
    renderOwn();
  });
  $('one-clear').addEventListener('click', () => { previewOwnOff(); doRefreshPreview(); });
  $('one-save').addEventListener('click', saveOwn);
  $('watch-create').addEventListener('click', createWatcher);
  $('watch-refresh').addEventListener('click', refreshWatchers);
  if (native) {
    // 桌面壳：原生选目录。监听目录要绝对路径，手打容易错；输出目录既能给绝对路径
    // 也能给子目录名，所以选完填绝对路径（同样被服务端接受）
    $('watch-dir-pick').classList.remove('hidden');
    $('watch-dir-pick').addEventListener('click', async () => {
      const dir = await native.pickFolder('选择要监听的文件夹（新图片落盘后自动加水印）');
      if (dir) $('watch-dir').value = dir;
    });
    $('watch-outdir-pick').classList.remove('hidden');
    $('watch-outdir-pick').addEventListener('click', async () => {
      const dir = await native.pickFolder('选择监听输出的文件夹');
      if (dir) $('watch-outdir').value = dir;
    });
  }
  refreshWatchers();

  $('wm-file').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = ''; // 允许移除后再次选择同一个文件
    if (files.length) onWmFiles(files);
  });
  $('wm-file-btn').addEventListener('click', async (e) => {
    if (native) {
      e.preventDefault();
      const picked = await native.pickWatermark();
      const list = (Array.isArray(picked) ? picked : picked ? [picked] : [])
        .map((p) => new File([Uint8Array.from(atob(p.base64), (c) => c.charCodeAt(0))], p.name));
      if (list.length) onWmFiles(list);
    } else if (state.fnosAvailable && state.sdk) {
      e.preventDefault();
      const paths = await pickFnosFiles({
        multiple: true,
        accept: ['.ai', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff'],
        title: '选择 Logo 水印图片（飞牛 NAS）',
      });
      if (paths && paths.length) {
        const files = await Promise.all(paths.map(fetchFnosFile));
        onWmFiles(files);
      }
    }
  });

  ['wm-bg'].forEach((id) => $(id).addEventListener('change', prepareDebounced));
  $('wm-tol').addEventListener('input', prepareDebounced);
  $('wm-force').addEventListener('change', prepareDebounced);
  $('wm-trim').addEventListener('change', prepareDebounced);
  $('crop-btn').addEventListener('click', toggleCropMode);
  $('crop-reset').addEventListener('click', () => {
    state.crops[state.editingIdx] = null;
    hideRect();
    renderLogoList();
    updateCropUI();
    prepareWatermark();
  });

  // 来源 tabs（限定 data-mode，避免误伤预览区的横/竖示例 tab）
  document.querySelectorAll('.tab[data-mode]').forEach((t) => t.addEventListener('click', () => {
    switchSourceTab(t.dataset.mode);
  }));
  switchSourceTab('local'); // 初始默认，loadFnosStatus 探测到 fnOS 时会自动切为 fnos

  // fnOS
  $('fnos-refresh').addEventListener('click', refreshFolders);
  $('fnos-uid').addEventListener('change', refreshFolders);
  $('fnos-pick').addEventListener('click', pickFnosDirectory);
  window.addEventListener('message', (ev) => {
    if (ev.origin !== location.origin) return;
    if (ev.data?.type === 'imgmark:auth-result') refreshFolders();
  });

  // 本地
  if (native) $('local-pick').classList.remove('hidden');
  $('local-pick').addEventListener('click', async () => {
    const dir = await native.pickFolder('选择要加水印的图片文件夹');
    if (dir) { $('local-path').value = dir; browseLocal(dir); }
  });
  $('local-browse').addEventListener('click', () => browseLocal($('local-path').value.trim()));
  // 选好本地目录 → 一键跳选图打分（闭环入口）
  $('local-to-cull').addEventListener('click', () => goCullForPicked(state.localPicked));
  $('fnos-to-cull').addEventListener('click', () => goCullForPicked(state.fnosPicked));
  $('local-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') browseLocal($('local-path').value.trim()); });

  // 上传（桌面壳：原生多选对话框，直接走 local-files 模式处理本地路径，不上传内容）
  if (native) {
    $('up-file-btn').textContent = '选择图片（原生对话框，可多选）';
    $('up-file-btn').addEventListener('click', async (e) => {
      e.preventDefault();
      state.nativePaths = await native.pickImages();
      state.uploadCount = state.nativePaths.length;
      $('up-count').textContent = state.uploadCount;
      updateRun();
    });
  } else {
    $('up-files').addEventListener('change', (e) => { state.uploadCount = e.target.files.length; $('up-count').textContent = state.uploadCount; updateRun(); });
  }

  // 输出与规则弹窗
  bindRenameDialog();
  bindCropDialog();
  bindSizeDialog();
  bindPresetDialog();
  // 只处理打星图片联动
  $('opt-minrating').addEventListener('change', syncMinRatingControls);
  if ($('opt-minrating-val')) $('opt-minrating-val').addEventListener('change', syncMinRatingControls);
  if ($('opt-minrating-goto')) $('opt-minrating-goto').addEventListener('click', () => {
    const src = currentSource();
    const srcDir = src && (src.inputDir || '');
    if (srcDir) goCullForPicked(srcDir);
    else goView('cull');
  });
  if ($('cull-use-batch-dir')) $('cull-use-batch-dir').addEventListener('click', () => {
    const src = currentSource();
    const srcDir = src && (src.inputDir || '');
    if (srcDir) {
      $('cull-dir').value = srcDir;
      $('cull-batch-dir-hint').classList.add('hidden');
      loadCullGrid();
    }
  });
  // 完成后打开文件夹：纯浏览器没有文件管理器可调，禁用并说明；桌面版记住勾选偏好
  if ($('opt-openafter')) {
    const oa = $('opt-openafter');
    if (!native) { oa.disabled = true; oa.parentElement.title = '仅桌面版支持（浏览器无法打开本地文件夹）'; }
    else oa.checked = localStorage.getItem('imgmark_openafter') === '1';
    oa.addEventListener('change', () => localStorage.setItem('imgmark_openafter', oa.checked ? '1' : '0'));
  }
  $('opt-overwrite').addEventListener('change', () => {
    $('outdir-wrap').style.opacity = $('opt-overwrite').checked ? .4 : 1;
    $('opt-outdir').disabled = $('opt-overwrite').checked;
    if (native) $('outdir-pick').disabled = $('opt-overwrite').checked;
  });
  if (native) {
    // 桌面壳：原生选择输出文件夹（绝对路径），并移除 fnOS 页签（壳内无 fnOS 开放 API）
    $('outdir-pick').classList.remove('hidden');
    $('outdir-pick').addEventListener('click', async () => {
      const dir = await native.pickFolder('选择水印输出的文件夹');
      if (dir) $('opt-outdir').value = dir;
    });
    document.querySelector('.tab[data-mode="fnos"]').classList.add('hidden');
  }
  $('run').addEventListener('click', run);
  $('run').disabled = true;

  api('/api/config').then((c) => {
    $('opt-outdir').value = c.outputDirName || '_watermarked';
    $('app-ver').textContent = `v${c.version} · ${native ? '桌面版' : '批量图片水印'}`;
  }).catch(() => {});
  loadFnosStatus();
}

init();
window.__imgmarkState = state; // 调试句柄（module 作用域外部不可见，故显式暴露）

// ---------- 下载 tab（yt-dlp） ----------
// 切到下载页才轮询，离开页面停止；任务列表由服务端持久化，刷新即恢复
// （dlTimer 声明在文件前部 goView 之前 —— goView 在 init 时就可能调 ensureDlPolling）
let dlDir = null; // 下载目录（/api/download/jobs 给出），「打开下载文件夹」入口用
function fmtDlSize(n) {
  if (!n && n !== 0) return '';
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}
function renderDlList(jobs, dir) {
  const wrap = $('dl-list');
  if (!jobs.length) { wrap.innerHTML = '<div class="dl-empty">还没有下载记录，粘一条链接试试。</div>'; return; }
  wrap.innerHTML = jobs.map((j) => {
    const statusTxt = j.status === 'done' ? `<span style="color:var(--ok)">✓ 完成</span>`
      : j.status === 'running' ? `下载中 ${j.progress || 0}%`
      : j.status === 'queued' ? '排队中…'
      : j.status === 'cancelled' ? '<span style="color:var(--muted)">已取消</span>'
      : `<span style="color:var(--bad)">✗ ${esc(j.error || '失败')}</span>`;
    const meta = [j.tool ? (j.tool === 'gallery-dl' ? '图片' : '视频') : '', j.status === 'done' ? fmtDlSize(j.size) : '', j.createdAt ? new Date(j.createdAt).toLocaleString() : '']
      .filter(Boolean).join(' · ');
    const bar = (j.status === 'running') ? `<div class="progress"><div id="dl-bar-${j.id}" style="height:100%;width:${j.progress || 0}%;background:var(--pri);transition:width .3s"></div></div>` : '';
    const urlLine = `<div class="dl-meta" style="margin-top:4px;word-break:break-all">${esc(j.url)}</div>`;
    const actions = [];
    if (j.status === 'done') {
      const items = dlPreviewItems(j);
      if (items.length) actions.push(`<button type="button" class="btn tiny" data-dl-preview="${j.id}">预览</button>`);
      if (j.isDir && Array.isArray(j.files) && j.files.length) {
        // 组图：文件名点击 = 从这张开始弹窗预览（可翻页）；下载入口在预览弹窗与「打开文件夹」
        actions.push(`<span class="dl-meta">共 ${j.files.length} 个文件，点文件名预览：</span>`);
        j.files.slice(0, 30).forEach((f, i) => {
          const type = dlMediaType(f.name);
          const idx = items.findIndex((x) => x.name === f.name.split('/').pop());
          if (type && idx >= 0) {
            actions.push(`<a class="btn tiny" href="javascript:void(0)" data-dl-preview-at="${j.id}:${idx}">${i + 1}. ${esc(truncMid(f.name.split('/').pop(), 22))}</a>`);
          } else {
            actions.push(`<a class="btn tiny" href="${apiUrl(`/api/download/${j.id}/file/${encodeURIComponent(f.name)}`)}" download="${esc(f.name.split('/').pop())}">${i + 1}. ${esc(truncMid(f.name.split('/').pop(), 22))}</a>`);
          }
        });
        if (j.files.length > 30) actions.push(`<span class="dl-meta">…其余在服务器目录里</span>`);
      } else {
        actions.push(`<a class="btn tiny" href="${apiUrl(`/api/download/${j.id}/file`)}" download="${esc(j.title)}">保存到本机</a>`);
      }
      if (native) actions.push(`<button type="button" class="btn tiny" data-dl-open="${j.id}">打开文件夹</button>`);
      actions.push(`<button type="button" class="btn tiny ghost" data-dl-del="${j.id}">删记录</button>`);
    } else if (j.status === 'running' || j.status === 'queued') {
      actions.push(`<button type="button" class="btn tiny ghost" data-dl-cancel="${j.id}">取消</button>`);
    } else {
      actions.push(`<button type="button" class="btn tiny ghost" data-dl-del="${j.id}">删记录</button>`);
    }
    const videoWarn = (j.status === 'done' && j.videoError)
      ? `<div class="dl-meta" style="color:var(--bad)">视频部分下载失败：${esc(String(j.videoError).slice(0, 120))}（图片已保存）</div>` : '';
    return `<div class="dl-item">
      <div class="dl-item-head"><span class="dl-title">${esc(j.title || '未命名')}</span><span class="dl-meta">${statusTxt}${meta ? ' · ' + meta : ''}</span></div>
      ${bar}${urlLine}${videoWarn}
      ${actions.length ? `<div class="dl-actions">${actions.join('')}</div>` : ''}
    </div>`;
  }).join('');
  wrap.querySelectorAll('[data-dl-cancel]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/api/download/${b.dataset.dlCancel}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (e) { $('dl-hint').textContent = '✗ ' + e.message; }
    pollDlJobs();
  }));
  wrap.querySelectorAll('[data-dl-del]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/api/download/${b.dataset.dlDel}/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (e) { $('dl-hint').textContent = '✗ ' + e.message; }
    pollDlJobs();
  }));
  wrap.querySelectorAll('[data-dl-preview]').forEach((b) => b.addEventListener('click', () => {
    const j = jobs.find((x) => x.id === b.dataset.dlPreview);
    if (!j) return;
    const items = dlPreviewItems(j);
    if (items.length) openLightboxMedia(items, 0);
  }));
  // 点单个文件名：从那张开始预览（不是下载 —— 下载入口在预览弹窗里）
  wrap.querySelectorAll('[data-dl-preview-at]').forEach((b) => b.addEventListener('click', () => {
    const [id, idx] = b.dataset.dlPreviewAt.split(':');
    const j = jobs.find((x) => x.id === id);
    if (!j) return;
    const items = dlPreviewItems(j);
    if (items.length) openLightboxMedia(items, +idx);
  }));
  wrap.querySelectorAll('[data-dl-open]').forEach((b) => b.addEventListener('click', () => {
    const j = jobs.find((x) => x.id === b.dataset.dlOpen);
    // 打开文件所在目录（openPath 对文件会直接用默认程序打开，不是想要的）
    if (j && j.file && native) native.openPath(j.file.replace(/[\\/][^\\/]+$/, ''));
  }));
}
// 下载页预览：按扩展名分媒体类型（服务器只存这些，其余文件不给预览）
const DL_IMG_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
const DL_VID_RE = /\.(mp4|mov|m4v|webm|mkv)$/i;
function dlMediaType(name) {
  if (DL_IMG_RE.test(name)) return 'image';
  if (DL_VID_RE.test(name)) return 'video';
  return null;
}
/** 组图任务：全部媒体文件组装成 lightbox 翻页清单；单文件任务：单项清单 */
function dlPreviewItems(j) {
  if (j.isDir && Array.isArray(j.files) && j.files.length) {
    return j.files
      .map((f) => ({ name: f.name, type: dlMediaType(f.name) }))
      .filter((x) => x.type)
      .map((x) => ({
        url: apiUrl(`/api/download/${j.id}/file/${encodeURIComponent(x.name)}`),
        downloadUrl: apiUrl(`/api/download/${j.id}/file/${encodeURIComponent(x.name)}`),
        name: x.name.split('/').pop(),
        isVideo: x.type === 'video',
      }));
  }
  if (!j.isDir && j.file) {
    const type = dlMediaType(j.title || j.file);
    if (!type) return [];
    return [{ url: apiUrl(`/api/download/${j.id}/file`), downloadUrl: apiUrl(`/api/download/${j.id}/file`), name: j.title || 'media', isVideo: type === 'video' }];
  }
  return [];
}
async function pollDlJobs() {
  try {
    const d = await api('/api/download/jobs');
    renderDlList(d.jobs || [], d.dir);
    dlDir = d.dir || null;
    // 常驻「打开下载文件夹」入口：桌面版可开原生文件管理器；记录删除后文件仍在，从这里找
    const dirBtn = $('dl-open-dir');
    if (dirBtn) {
      dirBtn.classList.toggle('hidden', !(native && dlDir));
      dirBtn.onclick = () => { if (native && dlDir) native.openPath(dlDir); };
    }
    // cookies 与工具可用性状态（只在首次或有变化时更新）
    const cs = $('dl-cookie-state');
    if (cs) {
      const tools = [d.available ? 'yt-dlp ✓' : 'yt-dlp ✗（pip install -U yt-dlp）', d.galleryDl ? 'gallery-dl ✓' : 'gallery-dl ✗（图片帖需要，pip install -U gallery-dl）'].join(' · ');
      cs.textContent = `${tools} · cookies：${d.hasCookies ? '已配置 ✓' : '未配置（Instagram / 小红书需要登录的内容要配）'}`;
    }
    const active = (d.jobs || []).some((j) => j.status === 'running' || j.status === 'queued');
    if (active && !$('view-download').classList.contains('active')) {
      // 有任务在跑但人不在下载页：停下轮询，切回页面时 pollDlJobs 再启动
      clearInterval(dlTimer); dlTimer = null;
      return;
    }
    if (!active && dlTimer) { clearInterval(dlTimer); dlTimer = null; }
  } catch (e) {
    $('dl-hint').textContent = '✗ ' + e.message;
  }
}
function ensureDlPolling() {
  if (dlTimer) return;
  pollDlJobs();
  dlTimer = setInterval(pollDlJobs, 1000);
}
function initDownload() {
  $('dl-start').addEventListener('click', async () => {
    const url = $('dl-url').value.trim();
    if (!url) { $('dl-hint').textContent = '请先粘贴视频链接'; return; }
    $('dl-start').disabled = true;
    try {
      await api('/api/download/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
      $('dl-url').value = '';
      $('dl-hint').textContent = '已开始下载，进度见下方列表';
      ensureDlPolling();
    } catch (e) {
      $('dl-hint').textContent = '✗ ' + e.message;
    }
    $('dl-start').disabled = false;
  });
  // 粘贴整段分享文本时，当场把输入框清成纯链接（所见即所得；服务端提交时还会再兜一次底）
  $('dl-url').addEventListener('paste', () => {
    setTimeout(() => {
      const raw = $('dl-url').value;
      const m = raw.match(/https?:\/\/[^\s"'<>【】,，。;；!！？、·…—：]+/i);
      if (m && m[0] !== raw.trim()) {
        let u = m[0];
        // 右括号只在没配对时剥（维基类 URL 里括号是合法字符），与服务端 extractUrl 同逻辑
        while (/\)$/.test(u)) {
          const opens = (u.match(/\(/g) || []).length;
          const closes = (u.match(/\)/g) || []).length;
          if (closes > opens) u = u.slice(0, -1); else break;
        }
        u = u.replace(/[),.:;!?、。；！？…—]+$/, '');
        $('dl-url').value = u;
        $('dl-hint').textContent = '已从分享文本提取链接，点「开始下载」即可';
      }
    }, 0);
  });
  $('dl-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('dl-start').click(); });
  $('dl-refresh').addEventListener('click', () => pollDlJobs());
  // 桌面版打开文件夹需要绝对路径：服务端把 dir 一起给了，但列表项只存了文件路径，
  // native.openPath 打开的是文件所在目录（Electron openPath 对文件也能打开所在位置）
}
