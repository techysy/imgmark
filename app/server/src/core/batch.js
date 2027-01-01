'use strict';
/**
 * 文件夹批量水印引擎：并发池 + 逐文件进度回调。
 * 输入来源无关（本地 fs 已由上层保证可读：本地路径或 fnOS 授权目录）。
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const crypto = require('crypto');
const { composeWatermark, composeGroups, applyResize, IMAGE_EXTS, extOf } = require('./watermark');
const { ProcessDB } = require('./db');
const { parseExif } = require('./exif');
const { renderRename } = require('./rename');

/** 源扩展名 → encodeCompose 在 format=auto 时实际写出的扩展名 */
const AUTO_EXT = { '.jpeg': '.jpg', '.tif': '.tiff' };

/** 输出扩展名预判（skipProcessed / 监听查重用，须与 encodeCompose 的实际输出一致） */
function expectedExt(file, options) {
  const fmt = (options && options.format) || 'auto';
  if (fmt === 'auto') {
    const e = extOf(file);
    return AUTO_EXT[e] || e || '.png';
  }
  return '.' + (fmt === 'jpeg' ? 'jpg' : fmt);
}

/** child 是否位于 dir 内（含 dir 本身）；按路径段判断，避免 /a/out 误匹配 /a/out2 */
function isInside(child, dir) {
  const rel = path.relative(path.resolve(dir), path.resolve(child)); // win32 下大小写不敏感
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function normalizeSuffix(suffix = '_wm') {
  if (typeof suffix !== 'string' || suffix.length < 1 || suffix.length > 64 ||
      /[\\:<>"|?*\x00-\x1f]/.test(suffix) || suffix.includes('/') || suffix.includes('..')) {
    const e = new Error('suffix 只能包含普通文件名字符，不能包含路径分隔符或 ..');
    e.status = 400;
    throw e;
  }
  return suffix;
}

async function listImages(dir, { recursive, skipDirs, out = [] }) {
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch (e) { throw new Error(`无法读取目录 ${dir}: ${e.message}`); }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (skipDirs.has(path.resolve(full))) continue;
      if (recursive) await listImages(full, { recursive, skipDirs, out });
    } else if (IMAGE_EXTS.has(extOf(ent.name))) {
      out.push(full);
    }
  }
  return out;
}

async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try { results[i] = { ok: true, value: await worker(items[i], i) }; }
      catch (e) { results[i] = { ok: false, error: e }; }
    }
  });
  await Promise.all(runners);
  return results;
}

/** tag：重名时插在原名与后缀之间的序号，如 "(2)" → a(2)_wm.jpg。
 *  renameBase：重命名模板渲染出的主名（命中时完全替换原名，后缀不再追加 ——
 *  模板里想带 `_wm` 用户自己写，两套命名混在一起会出现 `eos7_5207_X5_1_wm` 这种双后缀） */
function outPathFor(file, inputDir, outputDir, { suffix, overwrite, keepStructure, ext, tag = '', renameBase = '' }) {
  if (overwrite) return file;
  const rel = keepStructure ? path.relative(inputDir, file) : path.basename(file);
  const dir = path.dirname(path.join(outputDir, rel));
  const originalBase = path.basename(path.join(outputDir, rel), extOf(path.join(outputDir, rel)));
  const base = renameBase || originalBase;
  const target = path.resolve(dir, renameBase
    ? `${base}${tag}${ext}`
    : `${base}${tag}${normalizeSuffix(suffix == null ? '_wm' : suffix)}${ext}`);
  if (!isInside(target, outputDir)) throw new Error('输出文件路径超出输出目录');
  if (path.resolve(target) === path.resolve(file)) throw new Error('输出路径不能覆盖输入文件');
  return target;
}

async function assertOutputTarget(target, outputDir) {
  const [rootReal, parentReal] = await Promise.all([
    fs.promises.realpath(outputDir), fs.promises.realpath(path.dirname(target)),
  ]);
  if (!isInside(parentReal, rootReal)) throw new Error('输出文件路径通过符号链接离开了输出目录');
  try {
    const st = await fs.promises.lstat(target);
    if (st.isSymbolicLink()) throw new Error('输出目标不能是符号链接');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

/** 写临时文件后原子替换，避免服务被终止时留下半张输出图。
 *  非 overwrite 模式：目标不存在时用 link 落盘（绝不覆盖并发写入的新文件）；
 *  目标已存在（同一输出目录再跑一遍批量的常态）时与旧行为一致 —— 原子替换它。 */
async function writeOutputAtomic(target, buffer, { overwrite = false } = {}) {
  const tmp = `${target}.imgmark-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(tmp, buffer);
    if (!overwrite) {
      try {
        await fs.promises.link(tmp, target);
        await fs.promises.unlink(tmp);
        return;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // 目标已存在 → 走下面的 rename 原子替换
      }
    }
    try {
      await fs.promises.rename(tmp, target);
    } catch (e) {
      // 个别平台/文件被占用时 rename 覆盖不了：退回到先删后重命名（覆盖模式明确允许替换目标）
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'ENOTEMPTY') throw e;
      await fs.promises.rm(target, { force: true });
      await fs.promises.rename(tmp, target);
    }
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}

/** 路径比较键：Windows / macOS 文件系统默认大小写不敏感 */
const pathKey = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? path.resolve(p).toLowerCase() : path.resolve(p));

/**
 * @param {object} p
 *   inputDir 输入目录（fnOS 授权目录 / 本地目录）
 *   files    显式文件列表（给了就忽略 inputDir 扫描）
 *   outputDir 输出目录（overwrite 时可省）
 *   watermark 透明 PNG Buffer
 *   watermarkAlt 反色变体 Buffer（可选；options.autoColor 开启时逐图按亮度选用）
 *   groups   分组模式 groupDefs（给了就忽略 watermark，走 composeGroups）
 *   db       ProcessDB 实例（配合 skipProcessed 做已输出校验）
 *   skipProcessed 跳过已输出过水印的文件（本地数据库 + 输出已存在双重校验；overwrite 时无效）
 *   options  composeWatermark 选项
 *   recursive, overwrite, suffix='_wm', concurrency=3
 *   rename: 输出重命名模板（如 '{model}_{date}_{n}'；null/空 = 关闭，走 原名+后缀）
 *   onProgress({done,total,current,ok,error})
 */
async function runBatch(p) {
  const {
    inputDir, files = null, outputDir, watermark, watermarkAlt = null, groups = null, options = {},
    db = null, skipProcessed = false, watermarkId = null,
    recursive = false, overwrite = false, suffix = '_wm', concurrency = 3,
    rename = null,
    minRating = 0, // 选图打分联动：只处理星级 ≥ minRating 的图（0 = 不过滤；1 = 有评星即入选）
    authorizeInput = async () => {}, authorizeOutput = async () => {},
    onProgress = () => {},
  } = p;

  let list = files;
  if (!list) {
    const skipDirs = new Set([outputDir && path.resolve(outputDir)].filter(Boolean));
    list = await listImages(inputDir, { recursive, skipDirs });
  }
  list = [...list].sort();

  if (!overwrite) {
    if (!outputDir) throw new Error('缺少输出目录');
    await fs.promises.mkdir(outputDir, { recursive: true });
  }

  // 两级过滤共用一份跳过清单：星级不足 / 数据库去重
  let skipped = [];

  // 选图打分联动：读每张图的评星（JPG 内嵌头部毫秒级 / 非 JPG 读同名 sidecar），
  // 星级不足的图计入 skipped。放最前 —— 没选中的图连解码都不该发生
  if (minRating >= 1 && minRating <= 5) {
    const { readRatingAsync } = require('./culling');
    const keep = [];
    for (const f of list) {
      let rating = 0;
      try { rating = (await readRatingAsync(f)).rating || 0; } catch { /* 读不到当 0 星 */ }
      if (rating >= minRating) keep.push(f);
      else skipped.push({ input: f, output: undefined });
    }
    list = keep;
    if (!list.length) {
      return { total: 0, ok: 0, failed: 0, skipped, results: [] };
    }
  }

  // 本地数据库去重：身份命中（路径+mtime+size 且输出仍在）或输出文件已存在 → 跳过。
  // 重命名开启时名字随序号/EXIF 变，「猜输出名」不可靠，这层只信数据库身份命中
  if (db && skipProcessed && !overwrite) {
    const keep = [];
    for (const f of list) {
      const chk = await db.alreadyDone(f);
      let done = chk.done;
      if (!done && !rename) {
        try {
          const guess = outPathFor(f, inputDir, outputDir,
            { suffix, overwrite, keepStructure: recursive && !!inputDir, ext: expectedExt(f, options) });
          await fs.promises.access(guess);
          done = true;
        } catch { /* 输出不存在，需要处理 */ }
      }
      if (done) skipped.push({ input: f, output: chk.record ? chk.record.output : undefined });
      else keep.push(f);
    }
    list = keep;
  }

  // 上传模式没有 inputDir（文件是平铺临时文件），保持目录结构仅在扫描目录时生效
  const keepStructure = recursive && !overwrite && !!inputDir;
  // 覆盖原图时强制保持原格式，避免"覆盖 a.jpg 却写入 PNG 数据"的错配
  const composeOptions = overwrite && options.format && options.format !== 'auto'
    ? { ...options, format: 'auto' } : options;
  const results = [];
  let done = 0, okCount = 0, failCount = 0;

  // 同批输出重名（a.jpg 与 a.png 强制输出 JPEG 都会落到 a_wm.jpg）时后者加序号，不再互相覆盖。
  // 按排序后的列表顺序预先分配，谁带序号是确定的，与并发完成顺序无关
  const claimed = new Set();
  const claim = (file, ext, renameBase = '') => {
    for (let n = 1; ; n++) {
      const t = outPathFor(file, inputDir, outputDir, { suffix, overwrite, keepStructure, ext, tag: n === 1 ? '' : `(${n})`, renameBase });
      if (!claimed.has(pathKey(t))) { claimed.add(pathKey(t)); return t; }
    }
  };
  // 重命名模板：逐图读 EXIF 现场渲染（同批里每张图的机身/日期都可能不同）。
  // 渲染为空（无 EXIF 等）→ renameBase 空串 → outPathFor 自动回落「原名+后缀」。
  // EXIF 已在 compose 内解析过一次，这里再 parse 一次的代价远小于一次解码（纯字节偏移读取）
  const renameBases = overwrite ? null : (await mapPool(list, 4, async (file, i) => {
    if (!rename) return '';
    try {
      // 直接从路径读元数据（sharp 只解析文件头），不必先把整张原图读进内存
      const meta = await sharp(file).metadata();
      const exif = parseExif(meta.exif);
      return renderRename(rename, { exif, index: i + 1, origBase: path.basename(file, extOf(file)) });
    } catch { return ''; }
  })).map((r) => (r && r.ok ? r.value : ''));
  const planned = overwrite ? null : list.map((f, i) => {
    const ext = expectedExt(f, composeOptions);
    return { ext, target: claim(f, ext, renameBases[i]) };
  });
  onProgress({ done: 0, total: list.length, current: null });

  // 纯重命名（无分组、无边框、无裁剪/缩放、格式 auto）：原字节复制改名，不解码不重编码 ——
  // 重编码一遍纯属掉画质；composeGroups 里什么都没配时本来就报「没有可合成的分组」，先拦下
  const composeInert = !groups && !watermark
    || (Array.isArray(groups) && !groups.length && !composeOptions.frame &&
        !composeOptions.cropRatio && !composeOptions.cropRatioPort && !composeOptions.maxLongEdge &&
        composeOptions.format === 'auto');
  const pureRename = !!rename && !!outputDir && composeInert;

  // 逐文件实时回调进度（此前在全部完成后才统一触发，进度条会停在 0% 直到瞬间跳完）
  const settled = await mapPool(list, concurrency, async (file, i) => {
    let inputStat = null;
    try {
      await authorizeInput(file);
      inputStat = await fs.promises.stat(file);
      const buf = await fs.promises.readFile(file);
      let buffer, ext;
      if (pureRename) {
        buffer = buf; // 原字节直出
        ext = expectedExt(file, composeOptions);
      } else {
        const composed = groups
          ? await composeGroups(buf, groups, composeOptions)
          : await composeWatermark(buf, watermark, composeOptions, watermarkAlt);
        // 裁剪已在合成内部（加水印前）生效，这里只做长边收敛
        buffer = await applyResize(composed.buffer, composeOptions);
        ext = composed.ext;
      }
      // 实际格式与预判不符（如扩展名是 .png 的 JPEG 文件）时现场再分配一个不冲突的名字
      const target = overwrite ? file : (planned[i].ext === ext ? planned[i].target : claim(file, ext, renameBases ? renameBases[i] : ''));
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      if (!overwrite) await assertOutputTarget(target, outputDir);
      await authorizeOutput(target);
      await writeOutputAtomic(target, buffer, { overwrite });
      if (db) db.put(ProcessDB.keyFor(file, inputStat), { output: target, watermarkId: watermarkId || null });
      done++;
      onProgress({ done, total: list.length, current: file, ok: true, error: null });
      return { file, target };
    } catch (e) {
      done++;
      onProgress({ done, total: list.length, current: file, ok: false, error: e.message });
      throw e; // mapPool 统一记为失败，避免双重包装
    }
  });

  for (let i = 0; i < list.length; i++) {
    const s = settled[i];
    if (s.ok) { okCount++; results.push({ input: list[i], output: s.value.target, ok: true }); }
    else { failCount++; results.push({ input: list[i], ok: false, error: s.error.message }); }
  }

  return { total: list.length, ok: okCount, failed: failCount, skipped, results };
}

module.exports = { runBatch, listImages, mapPool, outPathFor, expectedExt, isInside, pathKey, normalizeSuffix, assertOutputTarget, writeOutputAtomic };
