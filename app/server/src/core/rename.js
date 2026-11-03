'use strict';
/**
 * 输出文件名重命名模板。
 *
 * 模板里可用 token（不认识的 token 原样保留，方便用户发现问题）：
 *   {model}  机身型号（Canon EOS R6 / Nikon Z6 II / 手机型号；naming 场景不带品牌）
 *   {camera} 品牌 + 型号（Canon EOS R6，型号里已含品牌时不再重复）
 *   {brand}  品牌（Canon / Nikon / SONY …）
 *   {lens}   镜头（RF24-70 F2.8；很多老机器/手机没有 → 空）
 *   {date}   拍摄日期 2026-11-03（EXIF DateTimeOriginal 优先，相机没设时间当没有）
 *   {time}   拍摄时间 163055（时分秒连写，文件名里不能带冒号）
 *   {dt}     日期+时间 2026-11-03_163055
 *   {n}      批内序号 1、2、3…（同一批的排序位置；不同批互不影响、不查历史）
 *   {orig}   原文件名（不含扩展名）；模板为空或全 token 都解析为空时兜底用它
 *
 * 全部 token 都解析为空（如图片没有 EXIF 且模板只用了 {model}）→ 回落「原名 + 后缀」，
 * 宁可输出 `IMG_0001_wm.jpg` 也不留一个 `__wm.jpg` 这种残名字。
 *
 * 约定：模板只决定「主名」（base name），输出目录与 `_wm` 风格的后缀仍由
 * outPathFor 负责 —— rename 命中时后缀不再追加（模板里想带 `_wm` 自己写）。
 */

const path = require('path');
const { normBrand, cleanModel } = require('./exiftext');

// token → exif 对象上的取值函数（返回 '' 表示这个 token 本图取不到）
const EXIF_TOKENS = {
  model: (e) => cleanModel(String((e && e.Model) || '').trim(), normBrand(e && e.Make)),
  camera: (e) => {
    const brand = normBrand(e && e.Make);
    const model = cleanModel(String((e && e.Model) || '').trim(), brand);
    if (!brand) return model;
    if (!model) return brand;
    const flatModel = model.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const flatBrand = brand.replace(/[^a-z0-9]/gi, '').toLowerCase();
    return flatModel.startsWith(flatBrand) ? model : `${brand} ${model}`;
  },
  brand: (e) => normBrand(e && e.Make),
  lens: (e) => String((e && e.LensModel) || '').trim(),
};

/** "2026:11:03 16:30:55" → { date:'2026-11-03', time:'163055' }（相机没设时间/无 EXIF → 全空） */
function exifDateTime(exif) {
  const raw = (exif && (exif.DateTimeOriginal || exif.DateTime)) || '';
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(raw));
  if (!m || m[1] === '0000') return { date: '', time: '' };
  const [, Y, Mo, D, H, Mi, S] = m;
  return { date: `${Y}-${Mo}-${D}`, time: `${H}${Mi}${S || '00'}` };
}

/** 文件名安全化：EXIF 字符串里可能带空格/斜杠等，压成下划线并截断 */
function safeSegment(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')   // 文件系统非法字符
    .replace(/\s+/g, '_')                      // 空格压成下划线（胶片命名习惯全小写紧凑）
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

/**
 * 校验/规范化用户输入的模板（POST /api/process、watchers、presets 的入口都走这个）。
 * 非法（非字符串/超长/含路径分隔符）→ null，调用方决定报错还是忽略。
 * 不在这里校验 token：不认识的 token 原样保留是特性（渲染时用户一眼看到问题）。
 */
function normalizeRenameTemplate(t) {
  if (t == null || t === false) return null;
  if (typeof t !== 'string') return null;
  const s = t.trim();
  if (!s) return null;
  if (s.length > 120 || /[\\/]|\.\./.test(s)) return null;
  return s;
}

/**
 * 按模板生成输出主名。
 * @param {string} template normalizeRenameTemplate 通过的模板
 * @param {object} ctx { exif, index, total, origBase }
 * @returns {string} 安全的主名（可能为空串 → 调用方回落原名）
 */
function renderRename(template, { exif = null, index = 1, origBase = 'image' } = {}) {
  const dt = exifDateTime(exif);
  let anyValue = false;
  let out = '';
  // 逐字符扫描：token 之外的文字原样保留（用户写的连字符/字面量是模板的一部分）
  for (let i = 0; i < template.length; ) {
    const ch = template[i];
    if (ch === '{') {
      const end = template.indexOf('}', i);
      if (end > i) {
        // {n} 或 {n:3}（补零到 3 位，对齐 ReNamer 序列的习惯：001、002…）
        const m = /^(\w+)(?::(\d+))?$/.exec(template.slice(i + 1, end));
        const key = m ? m[1] : template.slice(i + 1, end);
        const pad = m && m[2] ? Math.min(6, +m[2]) : 0;
        let val = '';
        if (key === 'n') {
          val = String(Math.max(1, Math.round(index) || 1));
          if (pad > 1) val = val.padStart(pad, '0');
          anyValue = true;
        }
        else if (key === 'orig') { val = safeSegment(origBase); if (val) anyValue = true; }
        else if (key === 'date') { val = dt.date; }
        else if (key === 'time') { val = dt.time; }
        else if (key === 'dt') { val = [dt.date, dt.time].filter(Boolean).join('_'); }
        else if (EXIF_TOKENS[key]) { val = safeSegment(EXIF_TOKENS[key](exif)); }
        if (val) anyValue = true;
        out += val;
        i = end + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  out = safeSegment(out).slice(0, 120);
  // 全 token 都空（图片无 EXIF 之类）→ 空串，调用方回落「原名+后缀」
  return anyValue ? out : '';
}

module.exports = { normalizeRenameTemplate, renderRename, exifDateTime, safeSegment };
