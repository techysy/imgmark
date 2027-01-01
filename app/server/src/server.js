'use strict';
/**
 * ImgMark — 批量图片水印服务
 * 依赖：sharp（图像）、pdfjs-dist + @napi-rs/canvas（AI 渲染）、express + multer（HTTP）
 * fnOS：src/fnos/trimapp.js（开放平台后端 API，Unix Socket）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');

const { prepareWatermark, mergeWatermarks, composeWatermark, composeGroups, buildGroupWatermark, analyzeInk, applyResize, parseCropRatio, CROP_RATIOS, IMAGE_EXTS, WM_INPUT_EXTS, extOf } = require('./core/watermark');
const { checkFontAvailable } = require('./core/textmark');
const { listAvailableFonts, normalizeFontFamily, DEFAULT_FONT_FAMILY } = require('./core/fonts');
const { formatCameraText } = require('./core/exiftext');
const { runBatch, isInside, normalizeSuffix, listImages } = require('./core/batch');
const { normalizeRenameTemplate, renderRename } = require('./core/rename');
const { parseExif } = require('./core/exif');
const { ProcessDB, writeFileAtomic } = require('./core/db');
const { WatcherManager } = require('./core/watcher');
const { TrimAppClient } = require('./fnos/trimapp');
const { createFnosRouter } = require('./fnos/routes');
const copywriting = require('./core/copywriting');
const culling = require('./core/culling');
const { DownloadManager } = require('./core/downloader');
const strava = require('./core/strava');

const PORT = Number(process.env.PORT || 28110);
const HOST = process.env.HOST || '127.0.0.1';
const APPNAME = process.env.TRIM_APPNAME || 'imgmark';
const APP_VERSION = require('../package.json').version;

// 数据目录：fpk 环境 TRIM_PKGVAR，本地开发用项目内 data/
const DATA_DIR = process.env.IMGMARK_DATA_DIR || process.env.TRIM_PKGVAR || path.join(__dirname, '..', '..', '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const WM_DIR = path.join(os.tmpdir(), 'imgmark-wm');
const JOBS_DIR = path.join(os.tmpdir(), 'imgmark-jobs');
const UPLOAD_DIR = path.join(os.tmpdir(), 'imgmark-uploads');
for (const d of [WM_DIR, JOBS_DIR, UPLOAD_DIR]) fs.mkdirSync(d, { recursive: true });

// 水印映射只在内存里，重启后旧的临时产物全是孤儿；清理 24h 前的（留余量给同机其它实例）
function sweepStale(dir, maxAgeMs) {
  const cutoff = Date.now() - maxAgeMs;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of ents) {
    const full = path.join(dir, ent.name);
    try { if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}
for (const d of [WM_DIR, JOBS_DIR, UPLOAD_DIR]) sweepStale(d, 24 * 3600 * 1000);

// ---- 配置（fpk 设置页可写 TRIM_PKGVAR/config.json）----
const DEFAULT_CFG = { outputDirName: '_watermarked', concurrency: 3, maxWatermarkSize: 1600 };
function loadConfig() {
  try { return { ...DEFAULT_CFG, ...JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')) }; }
  catch { return { ...DEFAULT_CFG }; }
}

const fnos = new TrimAppClient();
const app = express();

// 视频下载：文件落在数据目录 downloads/ 下，任务记录持久化在旁边
const downloads = new DownloadManager(path.join(DATA_DIR, 'downloads'));

// fnOS 统一网关按 gatewayPrefix 带前缀转发（/app/imgmark/… 原样到达 app.sock），
// 而应用资源都挂根路径；直连（浏览器/CLI/桌面壳访问 :端口）不带前缀。两种入口都兼容：
// 剥掉前缀再走正常路由，裸前缀补斜杠（否则相对资源会解析到 /app/ 下）。
const GATEWAY_PREFIX = process.env.IMGMARK_GATEWAY_PREFIX || '/app/imgmark';
app.use((req, res, next) => {
  const q = req.url.indexOf('?');
  const p = q === -1 ? req.url : req.url.slice(0, q);
  const rest = q === -1 ? '' : req.url.slice(q);
  if (p === GATEWAY_PREFIX) return res.redirect(302, `${GATEWAY_PREFIX}/${rest}`);
  if (p.startsWith(`${GATEWAY_PREFIX}/`)) req.url = p.slice(GATEWAY_PREFIX.length) + rest;
  next();
});

// ---- 水印与任务状态 ----
const watermarks = new Map(); // id -> {path,width,height,bgColor,notes,preview}
const logoSets = new Map();   // setId -> { logos: [{key,path,altPath,name,width,height,monochrome,inkDark}] }（分组模式）
const stravaTracks = new Map(); // trackId -> { id, track, createdAt }（Strava 运动轨迹缓存）
const presetMaterials = new Map(); // presetId -> {time,setId,stravaMap?}：方案落盘 logo/轨迹现场准备后的缓存（方案重存自动失效）
const jobs = new Map();       // id -> {status,total,done,ok,failed,current,results,error,outputDir,dirKind}
const JOB_TTL_MS = 6 * 3600 * 1000; // 结束超过该时长的任务从内存移除，上传模式的临时结果一并删除
const MAX_ACTIVE_PROCESS_JOBS = 2;
let activeProcessReservations = 0;
let activeMemoryUploadReservations = 0;
let activeRenderReservations = 0;
let activeCopyReservations = 0;

// 本地处理数据库 + 文件夹监听（DATA_DIR 下持久化）
const db = new ProcessDB(path.join(DATA_DIR, 'process-db.json'));
// 后台清理失效记录：启动时一次 + 每天一次（不阻塞启动）
const compactDb = () => db.compact()
  .then((n) => { if (n) console.log(`[db] 清理失效记录 ${n} 条，剩余 ${db.size}`); })
  .catch((e) => console.error('[db] 清理失败:', e.message));
setTimeout(compactDb, 5000).unref();
setInterval(compactDb, 24 * 3600 * 1000).unref();
const watchers = new WatcherManager({
  db,
  stateFile: path.join(DATA_DIR, 'watchers.json'),
  authorizePath: async (cfg, full, target) => {
    if (!fnos.isAvailable()) return;
    if (!cfg.ownerUid) throw httpError(403, '监听缺少 fnOS 用户身份');
    const roots = await fnosRoots(cfg.ownerUid);
    await assertFnosPath(cfg.ownerUid, full, { roots });
    if (target) await assertFnosPath(cfg.ownerUid, target, { write: true, roots });
  },
  resolveTarget: async (w) => {
    // 绑定方案的监听：分组与选项整套装自方案，logo 从数据目录现场重新准备 —— 重启后照常恢复
    if (w.cfg.presetId) {
      const preset = loadPresets()[w.cfg.presetId];
      if (!preset) return null;
      const options = { ...preset.data.options };
      const mat = await materializePreset(w.cfg.presetId);
      if (!mat) return null;
      const wantsLogo = (preset.data.groups || []).some(groupNeedsLogoSet);
      if (wantsLogo && !mat.logos.length) return null;
      return { groups: await resolveGroups(mat, preset.data.groups, !!options.autoColor, mat.stravaMap || null), options };
    }
    const options = { ...(w.cfg.options || {}) };
    if (Array.isArray(w.cfg.groups) && w.cfg.groups.length) {
      const wantsLogo = w.cfg.groups.some(groupNeedsLogoSet);
      const set = logoSets.get(w.cfg.watermarkId);
      if (wantsLogo && !set) return null;
      return { groups: await resolveGroups(set || { logos: [] }, w.cfg.groups, !!options.autoColor), options };
    }
    if (options.frame) return { groups: [], options };
    const wm = watermarks.get(w.cfg.watermarkId);
    if (!wm) return null;
    const watermarkAlt = options.autoColor && wm.altPath ? fs.readFileSync(wm.altPath) : null;
    return { watermark: fs.readFileSync(wm.path), watermarkAlt, options };
  },
});
const numOr = (v, def) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
const MAX_PREPARED_TARGETS = 64;
const MAX_STRAVA_TRACKS = 64;

function ensureStravaCapacity() {
  const referenced = new Set();
  for (const job of jobs.values()) if (job.status === 'running' && job.trackId) referenced.add(job.trackId);
  for (const watcher of watchers.list()) {
    for (const g of watcher.groups || []) if (g && g.strava && g.strava.trackId) referenced.add(g.strava.trackId);
  }
  for (const m of presetMaterials.values()) {
    if (m.stravaIds) for (const id of m.stravaIds) referenced.add(id);
  }
  while (stravaTracks.size >= MAX_STRAVA_TRACKS) {
    const candidate = [...stravaTracks.keys()].find((id) => !referenced.has(id));
    if (!candidate) throw httpError(429, '运动轨迹缓存已满，请删除旧监听或稍后重试');
    stravaTracks.delete(candidate);
  }
}

function saveStravaTrack(track, forcedId = null) {
  ensureStravaCapacity();
  const id = forcedId || crypto.randomUUID();
  stravaTracks.set(id, { id, track, createdAt: Date.now() });
  return id;
}

function discardPrepared(id) {
  const wm = watermarks.get(id);
  if (wm) for (const file of [wm.path, wm.altPath]) if (file) fs.rmSync(file, { force: true });
  const set = logoSets.get(id);
  if (set) for (const logo of set.logos) {
    for (const file of [logo.path, logo.altPath]) if (file) fs.rmSync(file, { force: true });
  }
  watermarks.delete(id);
  logoSets.delete(id);
}

function ensurePreparedCapacity() {
  const referenced = new Set();
  for (const job of jobs.values()) if (job.status === 'running' && job.watermarkId) referenced.add(job.watermarkId);
  for (const watcher of watchers.list()) if (watcher.watermarkId) referenced.add(watcher.watermarkId);
  for (const m of presetMaterials.values()) if (m.setId) referenced.add(m.setId); // 绑定方案的监听正持有这批产物
  while (watermarks.size + logoSets.size >= MAX_PREPARED_TARGETS) {
    const candidate = [...watermarks.keys(), ...logoSets.keys()].find((id) => !referenced.has(id));
    if (!candidate) throw httpError(429, '水印缓存已满，请删除旧监听或稍后重试');
    discardPrepared(candidate);
  }
}

function gatewayUid(req) {
  // fnOS 的用户头只在应用网关经 Unix socket 转发时可信。服务在 fnOS 上
  // 仍可能保留回环 TCP 端口供兼容用途，但本机其他进程可以自行构造该头，
  // 不能把它当成用户身份入口。
  if (!isTrustedGatewayTransport(req)) return 0;
  const uid = Number(req.headers['x-trim-userid'] || 0);
  return Number.isInteger(uid) && uid > 0 ? uid : 0;
}

function isTrustedGatewayTransport(req) {
  const socketPath = process.env.SOCKET_PATH || '';
  if (!socketPath || !req.socket || typeof req.socket.address !== 'function') return false;
  let address;
  try { address = req.socket.address(); } catch { return false; }
  return typeof address === 'string' && path.resolve(address) === path.resolve(socketPath);
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function requestContentLengthLimit(maxBytes) {
  return (req, res, next) => {
    const length = Number(req.headers['content-length']);
    if (Number.isFinite(length) && length > maxBytes) {
      return res.status(413).json({ error: `请求总大小不能超过 ${Math.round(maxBytes / (1024 * 1024))} MB` });
    }
    next();
  };
}

function validateMutationOrigin(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || !req.headers.origin) return next();
  // fnOS 模式：请求经应用网关（unix socket，无 TCP 监听）转发进来，x-trim-userid 只能由网关注入。
  // 网关侧 fnOS 会话 Cookie 是 SameSite=Strict，跨站请求带不上会话、到不了这里，
  // 所以带网关身份的请求豁免 Origin 校验 —— 窗口板里网关二次转发的 Host 与浏览器
  // Origin 对不上（nginx $host 不带端口），严格校验会误杀正常操作
  if (fnos.isAvailable() && gatewayUid(req)) return next();
  let origin;
  try { origin = new URL(req.headers.origin); } catch { return res.status(403).json({ error: 'Origin 无效' }); }
  // 主机名一致即放行，但候选带端口时必须端口也一致（防同主机跨端口）；
  // 网关转发的 Host 可能被剥掉端口，不能要求 Origin 一定带端口
  const normalize = (h) => String(h || '').trim().toLowerCase();
  const originHost = normalize(origin.host);        // host[:port]
  const originName = normalize(origin.hostname);    // host
  const hosts = [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',')]
    .map(normalize).filter(Boolean);
  const ok = hosts.some((h) => h === originHost || (h === originName && !h.includes(':')));
  if (!ok) return res.status(403).json({ error: '拒绝跨站修改请求' });
  next();
}

function reserveProcessSlot(req, res, next) {
  const running = [...jobs.values()].filter((job) => job.status === 'running').length;
  if (running + activeProcessReservations >= MAX_ACTIVE_PROCESS_JOBS) {
    return res.status(429).json({ error: '处理队列已满，请稍后重试' });
  }
  activeProcessReservations++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeProcessReservations = Math.max(0, activeProcessReservations - 1);
  };
  req.releaseProcessSlot = release;
  res.once('finish', release);
  res.once('close', release);
  next();
}

function reserveMemoryUploadSlot(req, res, next) {
  if (activeMemoryUploadReservations >= 1) return res.status(429).json({ error: '水印/方案上传正在处理，请稍后重试' });
  activeMemoryUploadReservations++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeMemoryUploadReservations = Math.max(0, activeMemoryUploadReservations - 1);
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

async function fnosRoots(uid) {
  const [personal, shared] = await Promise.all([
    fnos.getUserAccessibleFolders(uid),
    fnos.getSharedAccessibleFolders(),
  ]);
  return [...new Set([...personal, ...shared].filter((p) => typeof p === 'string' && path.isAbsolute(p)).map((p) => path.resolve(p)))];
}

/** Check a user path against fnOS grants and the ACL of its nearest existing directory. */
async function assertFnosPath(uid, target, { write = false, roots = null } = {}) {
  if (!path.isAbsolute(String(target || ''))) throw httpError(403, 'fnOS 路径必须为绝对路径');
  const resolved = path.resolve(target);
  const allowed = roots || await fnosRoots(uid);
  const root = allowed.find((r) => isInside(resolved, r));
  if (!root) throw httpError(403, '路径不在当前用户已授权目录内');
  const rootReal = await fs.promises.realpath(root);
  try {
    const targetReal = await fs.promises.realpath(resolved);
    if (!isInside(targetReal, rootReal)) throw httpError(403, '文件通过符号链接离开了授权目录');
  } catch (e) {
    if (e.status) throw e;
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  }

  let probe = resolved;
  while (true) {
    try {
      const st = await fs.promises.stat(probe);
      if (!st.isDirectory()) probe = path.dirname(probe);
      else break;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(probe);
      if (parent === probe) throw httpError(403, '找不到可验证权限的父目录');
      probe = parent;
    }
  }

  const probeReal = await fs.promises.realpath(probe);
  if (!isInside(probeReal, rootReal)) throw httpError(403, '路径通过符号链接离开了授权目录');
  const acl = await fnos.checkUserACL(uid, probe);
  const entry = Array.isArray(acl) ? acl[0] : acl;
  if (!entry || !entry.readable || (write && !entry.writable)) {
    throw httpError(403, write ? '当前用户对输出目录没有写权限' : '当前用户对输入目录没有读权限');
  }
  return { root, probe: probeReal, entry };
}

// 小型水印源暂存内存；批量图片落盘，并由请求体、文件数和并发上限控制资源用量。
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 24, fields: 32, fieldSize: 256 * 1024 },
  defParamCharset: 'utf8', // 浏览器按 UTF-8 发文件名，multer 默认按 latin1 解码会让中文名乱码
});
const uploadImages = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 22 * 1024 * 1024, files: 10, fields: 32, fieldSize: 256 * 1024 },
  defParamCharset: 'utf8',
});

function sweepJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.status === 'running' || !job.finishedAt || job.finishedAt > cutoff) continue;
    jobs.delete(id);
    if (job.dirKind === 'upload') fs.rm(path.join(JOBS_DIR, id), { recursive: true, force: true }, () => {});
  }
}
setInterval(sweepJobs, 10 * 60 * 1000).unref();

const POSITIONS = new Set(['nw', 'n', 'ne', 'w', 'c', 'e', 'sw', 's', 'se']);
const clampNum = (v, min, max) => Math.max(min, Math.min(max, v));

/**
 * 标记「调用方传参/配置有误」的错误。
 * 这些错跟服务自身无关（分组没给 logo、分组引用了不存在的序号），
 * 报 500 会让人以为服务坏了，其实是请求该改。带 status 属性供路由的 catch 取用。
 */
function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

function savePrepared(id, prepared) {
  const file = path.join(WM_DIR, `${id}.png`);
  fs.writeFileSync(file, prepared.buffer);
  return file;
}

async function smallPreview(buffer, width = 320) {
  const out = await sharp(buffer).resize({ width }).png().toBuffer();
  return `data:image/png;base64,${out.toString('base64')}`;
}

// ---- 基础路由 ----
app.get('/api/health', (req, res) => res.json({ ok: true, app: APPNAME, dataDir: DATA_DIR }));
app.get('/api/config', (req, res) => res.json({ ...loadConfig(), version: APP_VERSION }));
// 相机参数水印的可选字段：让前端不必硬编码一份与 exiftext.FIELD_KEYS 可能失配的清单
app.get('/api/exif-fields', (req, res) => res.json({ fields: exifFieldsMeta() }));
// 相机参数文字水印可选的字体：只给本机**确实装了的**。系统没装的字体 librsvg 会
// 悄悄回落默认字体（不报错、也不画空白），照单全收等于给用户一个「选了没变化」的选项
app.get('/api/fonts', async (req, res) => {
  try {
    res.json({ fonts: await listAvailableFonts(), default: DEFAULT_FONT_FAMILY });
  } catch (e) {
    res.status(500).json({ error: `字体探测失败：${e.message}` });
  }
});

// ---- Strava 运动贴图：FIT/GPX 解析、Strava Panel 活动拉取与区间重算 ----
const uploadTrack = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 22 * 1024 * 1024, files: 1, fields: 8, fieldSize: 256 * 1024 },
  defParamCharset: 'utf8',
});
app.get('/api/strava/meta', (req, res) => res.json(strava.getStravaMeta()));
app.post('/api/strava/parse', reserveMemoryUploadSlot, requestContentLengthLimit(32 * 1024 * 1024), uploadTrack.single('file'), (req, res) => {
  try {
    const f = req.file;
    if (!f) return res.status(400).json({ error: '未收到 FIT 或 GPX 文件' });
    const track = strava.parseTrackBuffer(f.buffer, f.originalname);
    const trackId = saveStravaTrack(track);
    const unit = req.body && req.body.unit === 'imperial' ? 'imperial' : 'metric';
    const speedMode = req.body && req.body.speedMode ? req.body.speedMode : 'auto';
    res.json(strava.summarizeTrack(track, trackId, { unit, speedMode }));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.post('/api/strava/panel/activities', express.json({ limit: '64kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    const r = await strava.fetchPanelActivities(b.baseUrl, { token: b.token, search: b.search, type: b.type, limit: b.limit });
    res.json(r);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.post('/api/strava/panel/import', express.json({ limit: '64kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    const payload = await strava.fetchPanelActivity(b.baseUrl, b.activityId, { token: b.token });
    const track = strava.parsePanelPayload(payload);
    const trackId = saveStravaTrack(track);
    res.json(strava.summarizeTrack(track, trackId, { unit: b.unit, speedMode: b.speedMode }));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.post('/api/strava/stats', express.json({ limit: '64kb' }), (req, res) => {
  try {
    const b = req.body || {};
    const entry = b.trackId ? stravaTracks.get(b.trackId) : null;
    if (!entry) return res.status(404).json({ error: 'Strava 轨迹不存在或服务已重启，请重新导入' });
    res.json(strava.summarizeTrack(entry.track, entry.id, {
      i0: b.i0, i1: b.i1, disabledCps: b.disabledCps, unit: b.unit, speedMode: b.speedMode,
    }));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.use('/vendor', express.static(path.join(__dirname, '..', 'node_modules', '@trimjs', 'web-app', 'dist')));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    // HTML 文件绝不强缓存，版本更新时用户刷新/重新打开窗口立即拿到最新版
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));
app.use('/api', validateMutationOrigin);
app.use('/api/fnos', express.json({ limit: '64kb' }), createFnosRouter({ client: fnos, listImages: null }));

// ---- 水印准备 ----
// 裁剪参数："x,y,w,h"（百分比 0-100）或 {x,y,w,h} 对象；无效返回 null
function parseCropField(v) {
  if (!v) return null;
  let c = v;
  if (typeof c === 'string') {
    const parts = c.split(',').map((s) => Number(s.trim()));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
    c = { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
  }
  if (typeof c !== 'object') return null;
  const { x, y, w, h } = c;
  if ([x, y, w, h].some((n) => !Number.isFinite(n) || n < 0 || n > 100) || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

// 多文件：每文件各自的裁剪，JSON 数组字符串 "[{x,y,w,h}|null, ...]"（无效项/ null 表示不裁）
function parseCropArray(v, count) {
  if (!v) return null;
  let arr = v;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch { return null; }
  }
  if (!Array.isArray(arr) || arr.length !== count) return null;
  return arr.map((c) => (c ? parseCropField(c) : null));
}

// 前端对单文件和多文件统一发送 JSON 数组；保留旧客户端的单文件 "x,y,w,h" 格式。
function parseCropFields(v, count) {
  const arr = parseCropArray(v, count);
  if (arr) return arr;
  return count === 1 ? [parseCropField(v)] : null;
}

app.post('/api/prepare', reserveMemoryUploadSlot, requestContentLengthLimit(128 * 1024 * 1024), upload.fields([
  { name: 'watermark', maxCount: 20 },
  { name: 'pairBlack', maxCount: 1 },
  { name: 'pairWhite', maxCount: 1 },
]), async (req, res) => {
  try {
    const groups = req.files || {};
    const wmFiles = groups.watermark || [];
    const pairBlack = (groups.pairBlack || [])[0] || null;
    const pairWhite = (groups.pairWhite || [])[0] || null;
    const pairMode = !!(pairBlack && pairWhite);
    const files = wmFiles.length ? wmFiles : [pairBlack, pairWhite].filter(Boolean);
    if (!files.length && !pairMode) return res.status(400).json({ error: '未收到水印文件' });
    for (const f of [...files, pairBlack, pairWhite].filter(Boolean)) {
      const fext = extOf(f.originalname);
      if (!WM_INPUT_EXTS.has(fext)) {
        return res.status(400).json({ error: `不支持的水印格式 ${fext || '(未知)'}：${f.originalname}，支持：AI / SVG / PNG / JPG / WebP / BMP / GIF / TIFF / AVIF` });
      }
    }
    ensurePreparedCapacity();
    const base = {
      bg: ['auto', 'white', 'black'].includes(req.body.bg) ? req.body.bg : 'auto',
      tolerance: Math.max(1, Math.min(200, numOr(req.body.tolerance, 40))),
      maxSize: Math.max(200, Math.min(4000, numOr(req.body.maxSize, loadConfig().maxWatermarkSize))),
      force: req.body.force === 'true' || req.body.force === '1',
      trim: req.body.trim === 'true' || req.body.trim === '1',
      // 逐文件单独传
      crop: null,
    };

    // ---- 黑白 logo 对模式：黑版为主变体、白版为反色变体 ----
    // 不做彩色墨分析：autoColor 开启时 composeWatermark 直接按落点亮度二选一
    if (pairMode) {
      const pb = await prepareWatermark(pairBlack.buffer, pairBlack.originalname, { ...base });
      const pw = await prepareWatermark(pairWhite.buffer, pairWhite.originalname, { ...base });
      const notes = [
        ...pb.notes.map((n) => `[黑] ${n}`),
        ...pw.notes.map((n) => `[白] ${n}`),
        '黑白 logo 对已就绪：开启「亮度自适应黑白」后亮图盖黑标、暗图自动换白标',
      ];
      const prepared = {
        buffer: pb.buffer, width: pb.width, height: pb.height, notes,
        sourcePreview: null, sourceWidth: null, sourceHeight: null,
        sourcePreviews: null, sourceSizes: null, cropApplied: null,
        bgColor: pb.bgColor,
        monochrome: false, pairMode: true, inkDark: true,
      };
      const id = crypto.randomUUID();
      savePrepared(id, prepared);
      const altPath = path.join(WM_DIR, `${id}.alt.png`);
      fs.writeFileSync(altPath, pw.buffer);
      watermarks.set(id, {
        path: path.join(WM_DIR, `${id}.png`), altPath,
        width: prepared.width, height: prepared.height,
        bgColor: prepared.bgColor, notes: prepared.notes,
        monochrome: false, inkDark: true, pairMode: true,
        preview: await smallPreview(prepared.buffer),
        sourcePreview: null, sourceWidth: null, sourceHeight: null,
        sourcePreviews: null, sourceSizes: null, cropApplied: null,
        logoCount: 1,
      });
      const { path: _p, preview, ...meta } = watermarks.get(id);
      return res.json({ id, preview, ...meta });
    }

    // ---- 分组模式：每个 logo 独立准备（不合并），布局由前端在 preview/process 时以 groups 传入 ----
    if (req.body.split === 'true' && wmFiles.length) {
      const cropArr = parseCropFields(req.body.crop, wmFiles.length);
      const entries = [];
      for (let i = 0; i < wmFiles.length; i++) {
        const crop = cropArr ? cropArr[i] : null;
        const p = await prepareWatermark(wmFiles[i].buffer, wmFiles[i].originalname, { ...base, crop });
        const ink = await analyzeInk(p.buffer);
        const key = crypto.randomUUID();
        const logoPath = path.join(WM_DIR, `${key}.png`);
        fs.writeFileSync(logoPath, p.buffer);
        let altPath = null;
        if (ink.monochrome && ink.altBuffer) {
          altPath = path.join(WM_DIR, `${key}.alt.png`);
          fs.writeFileSync(altPath, ink.altBuffer);
        }
        entries.push({
          key, name: wmFiles[i].originalname, path: logoPath, altPath,
          width: p.width, height: p.height,
          monochrome: ink.monochrome, inkDark: ink.dark,
          notes: p.notes, preview: await smallPreview(p.buffer),
          sourcePreview: p.sourcePreview, sourceWidth: p.sourceWidth, sourceHeight: p.sourceHeight,
          cropApplied: p.cropApplied,
        });
      }
      const setId = crypto.randomUUID();
      logoSets.set(setId, { logos: entries });
      res.json({
        id: setId, split: true, pairMode: false,
        logos: entries.map(({ path: _p2, altPath: _a2, ...rest }) => ({ ...rest, hasAlt: !!_a2 })),
      });
      return;
    }

    const cropList = parseCropFields(req.body.crop, files.length);
    const preparedList = [];
    for (let i = 0; i < files.length; i++) {
      const crop = cropList ? cropList[i] : null;
      const p = await prepareWatermark(files[i].buffer, files[i].originalname, { ...base, crop });
      p.ink = await analyzeInk(p.buffer); // 亮度自适应黑白：单色墨才生成反色变体
      preparedList.push(p);
    }
    const mergeOpts = {
      gapPct: Math.max(0, Math.min(100, numOr(req.body.gap, 10))),
      equalHeight: req.body.equalHeight !== 'false' && req.body.equalHeight !== '0',
    };
    const merged = await mergeWatermarks(preparedList, mergeOpts);
    // 全部 logo 都是纯黑白墨时，按同样参数合并出反色变体（供亮度自适应选用）
    const allMonochrome = preparedList.every((p) => p.ink.monochrome);
    let mergedAlt = null;
    if (allMonochrome) {
      const altList = preparedList.map((p) => ({ buffer: p.ink.altBuffer, width: p.width, height: p.height }));
      mergedAlt = await mergeWatermarks(altList, mergeOpts);
    }
    const notes = files.length > 1
      ? [...preparedList.flatMap((p, i) => p.notes.map((n) => `[${files[i].originalname}] ${n}`)), ...merged.notes]
      : preparedList[0].notes;
    if (allMonochrome) notes.push('已生成反色变体，可开启「亮度自适应黑白」按图片明暗自动切换');
    const multi = files.length > 1;
    const prepared = {
      buffer: merged.buffer, width: merged.width, height: merged.height, notes,
      // 单文件：单一裁剪参考系；多文件：每个 logo 各自的参考系数组（供逐个框选裁剪）
      sourcePreview: multi ? null : preparedList[0].sourcePreview,
      sourceWidth: multi ? null : preparedList[0].sourceWidth,
      sourceHeight: multi ? null : preparedList[0].sourceHeight,
      sourcePreviews: multi ? preparedList.map((p) => p.sourcePreview) : null,
      sourceSizes: multi ? preparedList.map((p) => [p.sourceWidth, p.sourceHeight]) : null,
      cropApplied: multi ? preparedList.map((p) => p.cropApplied) : preparedList[0].cropApplied,
      bgColor: preparedList[0].bgColor,
      monochrome: allMonochrome,
      inkDark: multi ? null : preparedList[0].ink.dark,
      pairMode: false,
    };
    const id = crypto.randomUUID();
    savePrepared(id, prepared);
    const altPath = allMonochrome ? path.join(WM_DIR, `${id}.alt.png`) : null;
    if (altPath) fs.writeFileSync(altPath, mergedAlt.buffer);
    watermarks.set(id, {
      path: path.join(WM_DIR, `${id}.png`),
      altPath,
      width: prepared.width, height: prepared.height,
      bgColor: prepared.bgColor, notes: prepared.notes,
      monochrome: prepared.monochrome, inkDark: prepared.inkDark,
      pairMode: prepared.pairMode,
      preview: await smallPreview(prepared.buffer),
      sourcePreview: prepared.sourcePreview,
      sourceWidth: prepared.sourceWidth, sourceHeight: prepared.sourceHeight,
      sourcePreviews: prepared.sourcePreviews,
      sourceSizes: prepared.sourceSizes,
      cropApplied: prepared.cropApplied,
      logoCount: files.length,
    });
    const { path: _p, preview, ...meta } = watermarks.get(id);
    res.json({ id, preview, ...meta });
  } catch (e) {
    console.error('[prepare]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ---- 分组模式：把前端 groups 配置解析成可合成的 groupDefs ----
/** 相机参数文字水印的可选字段与样式（与 exiftext.FIELD_KEYS 对应，样式交给 textmark 渲染） */
const TEXT_FIELD_KEYS = ['camera', 'lens', 'exposure', 'date', 'datetime', 'brand', 'model', 'software'];
// 给前端渲染勾选项用：label 是界面文案，hint 是示例值（用户能一眼看出这勾是干嘛的）
const TEXT_FIELD_LABELS = {
  camera: ['相机', 'FUJIFILM X-E4'],
  lens: ['镜头', 'XC15-45mmF3.5-5.6 OIS PZ'],
  exposure: ['曝光', '35mm f/2.8 1/250s ISO400'],
  date: ['日期', '2026-09-27 16:55'],
  datetime: ['日期时间', '2026-09-27 16:55:00'],
  brand: ['仅品牌', 'FUJIFILM'],
  model: ['仅型号', 'X-E4'],
  software: ['固件/软件', 'Digital Camera X-E4 Ver1.01'],
};
const exifFieldsMeta = () => TEXT_FIELD_KEYS.map((key) => ({
  key, label: (TEXT_FIELD_LABELS[key] || [key])[0], hint: (TEXT_FIELD_LABELS[key] || ['', ''])[1],
}));
const TEXT_FONT_WEIGHTS = new Set(['normal', 'bold']);

/** 把前端的文字水印配置规范化成 textSpec（enabled + fields + style），非法/空配置返回 null。
 *  归一化产物会落盘（方案 / 监听配置）并再次经过这里，所以输出形状必须能被自己的输入契约接受：
 *  enabled 只有显式 false 才算关，缺省视为开；产物带 enabled:true，前端按 enabled 恢复 UI 时也有值 */
function normTextSpec(raw) {
  if (!raw || raw.enabled === false) return null;
  const fields = [...new Set((Array.isArray(raw.fields) ? raw.fields : []).filter((f) => TEXT_FIELD_KEYS.includes(f)))].slice(0, TEXT_FIELD_KEYS.length);
  if (!fields.length) return null;
  const color = /^#[0-9a-f]{6}$/i.test(raw.color || '') ? raw.color : '#ffffff';
  const bg = raw.bg && /^#[0-9a-f]{6}$/i.test(raw.bg) ? raw.bg : 'none';
  const style = {
    color, bg,
    fontFamily: normalizeFontFamily(raw.fontFamily),
    fontWeight: TEXT_FONT_WEIGHTS.has(raw.fontWeight) ? raw.fontWeight : 'bold',
    letterSpacing: clampNum(numOr(raw.letterSpacing, 0), -5, 40),
    padding: bg === 'none' ? 0 : clampNum(numOr(raw.padding, 12), 0, 80),
    stroke: raw.stroke && /^#[0-9a-f]{6}$/i.test(raw.stroke) ? raw.stroke : null,
    strokeWidth: clampNum(numOr(raw.strokeWidth, 0), 0, 12),
  };
  return {
    enabled: true,
    fields,
    separator: typeof raw.separator === 'string' && raw.separator.length <= 4 ? raw.separator : ' · ',
    prefix: typeof raw.prefix === 'string' ? raw.prefix.slice(0, 40) : '',
    suffix: typeof raw.suffix === 'string' ? raw.suffix.slice(0, 40) : '',
    style,
  };
}

/** 这组会不会真的用到 logo 集：文字组、Strava 组不用，真正引用了 logo 的才算。
 *  既没文字/Strava 也没 logo 的组是配置错误，应交给 normalizeGroups 报 400，别在这儿误判成「缺 logo 集」404 */
function groupNeedsLogoSet(g) {
  return !normTextSpec(g && g.text) && !strava.normStravaSpec(g && g.strava) && Array.isArray(g && g.logos) && g.logos.length > 0;
}

function normGroup(g) {
  const src = g || {};
  return {
    logos: (Array.isArray(src.logos) ? src.logos : []).map((i) => Math.floor(Number(i))),
    // 文字水印组：这组不叠 logo，改为叠「本图 EXIF」文字（相机/镜头/曝光/日期）
    text: normTextSpec(src.text),
    // Strava 运动贴图组：由 @napi-rs/canvas 渲染透明贴图后进合成管线
    strava: strava.normStravaSpec(src.strava),
    position: POSITIONS.has(src.position) ? src.position : 'se',
    sizePct: clampNum(numOr(src.sizePct, 20), 2, 100),
    marginPct: clampNum(numOr(src.marginPct, 3), 0, 30),
    direction: src.direction === 'v' ? 'v' : 'h',
    gapX: clampNum(numOr(src.gapX, 12), 0, 200),
    gapY: clampNum(numOr(src.gapY, 12), 0, 200),
    ratios: Array.isArray(src.ratios) ? src.ratios.map((r) => clampNum(numOr(r, 1), 0.05, 6)) : null,
    opacity: clampNum(numOr(src.opacity, 80), 1, 100),
    offsetX: numOr(src.offsetX, 0),
    offsetY: numOr(src.offsetY, 0),
    autoColor: !!src.autoColor,
  };
}

function normalizeGroups(rawGroups, logoCount = null) {
  if (!Array.isArray(rawGroups) || rawGroups.length > 8) throw badRequest('分组数量必须为 1..8');
  return rawGroups.map((raw, groupIndex) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest(`第 ${groupIndex + 1} 组配置无效`);
    const rawLogos = Array.isArray(raw.logos) ? raw.logos : [];
    if (rawLogos.length > 8) throw badRequest(`第 ${groupIndex + 1} 组最多只能包含 8 个 logo`);
    if (Array.isArray(raw.ratios) && raw.ratios.length > 8) throw badRequest(`第 ${groupIndex + 1} 组比例数组不能超过 8 项`);
    const text = normTextSpec(raw.text);
    const stv = strava.normStravaSpec(raw.strava);
    if (!text && !stv && !rawLogos.length) throw badRequest(`第 ${groupIndex + 1} 组没有 logo、有效文字字段或 Strava 运动配置`);
    const logos = rawLogos.map((idx) => {
      const n = idx;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || (logoCount != null && n >= logoCount)) {
        throw badRequest(`第 ${groupIndex + 1} 组引用了无效的 logo 序号`);
      }
      return n;
    });
    const group = normGroup(raw);
    group.logos = logos;
    group.text = text;
    group.strava = stv;
    return group;
  });
}

async function resolveGroups(set, rawGroups, autoColor, extraStravaMap = null) {
  const defs = [];
  const groups = normalizeGroups(rawGroups, set.logos.length);
  for (const g of groups) {
    const effAuto = !!(autoColor || g.autoColor);
    const opts = {
      position: g.position, sizePct: g.sizePct, marginPct: g.marginPct,
      offsetX: g.offsetX, offsetY: g.offsetY, opacity: g.opacity, autoColor: effAuto,
    };
    // 文字组不引用 logo，也就不需要 logo 集 —— 每张图的文字在合成时按该图 EXIF 现场渲染
    if (g.text) {
      defs.push({ textSpec: g.text, options: opts });
      continue;
    }
    // Strava 运动组：由运动轨迹与样式渲染为透明 PNG，之后与 logo 走同一条合成与亮度自适应管线
    if (g.strava) {
      const track = (g.strava.stravaFile && extraStravaMap && extraStravaMap.get(g.strava.stravaFile))
        || (g.strava.trackId && stravaTracks.get(g.strava.trackId)?.track)
        || null;
      if (!track) throw httpError(404, 'Strava 运动轨迹不存在或服务已重启，请重新导入');
      const { wmBuffer, wmAltBuffer } = await strava.renderStravaWatermark(track, g.strava, { autoColor: effAuto });
      if (wmBuffer) defs.push({ wmBuffer, wmAltBuffer, options: opts });
      continue;
    }
    // 分组配置是调用方给的，出错属于请求问题而非服务故障 → 标 400（见 process 路由的 catch）
    if (!g.logos.length) throw badRequest('存在没有 logo 的分组');
    const picked = g.logos.map((i) => set.logos[i]);
    if (!picked.length) throw badRequest('分组引用了不存在的 logo');
    const baseList = picked.map((l) => ({ buffer: fs.readFileSync(l.path), width: l.width, height: l.height }));
    const useAlt = effAuto && picked.every((l) => l.altPath);
    const altList = useAlt ? picked.map((l) => ({ buffer: fs.readFileSync(l.altPath), width: l.width, height: l.height })) : null;
    defs.push({
      wmBuffer: (await buildGroupWatermark(baseList, g)).buffer,
      wmAltBuffer: useAlt ? (await buildGroupWatermark(altList, g)).buffer : null,
      options: opts,
    });
  }
  return defs;
}

// ---- 样式预览：把水印合成到内置示例图（亮/暗 × 横/竖，验证亮度自适应与竖幅构图）----
const sampleImages = {};
async function getSampleImage(kind = 'light', orient = 'landscape') {
  const key = `${kind}:${orient}`;
  if (!sampleImages[key]) {
    const dark = kind === 'dark';
    const [W, H] = orient === 'portrait' ? [640, 960] : [960, 640];
    const [c0, c1, c2] = dark ? ['#1c2530', '#2c3a4a', '#0f141a'] : ['#7f9bb3', '#b8c9d9', '#e8dfd0'];
    // 几何按画布比例缩放：左上圆形光斑、右下暗色块（横图取值与旧版逐像素一致）；色块靠边时内收防出界
    const cx = Math.round(W * 0.2083), cy = Math.round(H * 0.28125);
    const rx = Math.min(Math.round(W * 0.625), W - 280), ry = Math.min(Math.round(H * 0.59375), H - 180);
    const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
          <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="${c0}"/><stop offset="0.5" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/>
          </linearGradient></defs>
          <rect width="${W}" height="${H}" fill="url(#g)"/>
          <circle cx="${cx}" cy="${cy}" r="90" fill="#ffffff" opacity="${dark ? 0.08 : 0.25}"/>
          <rect x="${rx}" y="${ry}" width="260" height="160" fill="${dark ? '#0a0e13' : '#3d4f63'}" opacity="${dark ? 0.5 : 0.35}" rx="12"/>
        </svg>`;
    sampleImages[key] = await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
  }
  return sampleImages[key];
}

// 预览图保持示例图原生分辨率（长边 960）：面板里 CSS 缩略显示，点击放大不糊
const PREVIEW_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif' };

// 样式预览用的「典型相机参数」：示例图本身没有 EXIF，但文字水印要靠它才能渲出内容。
// 取一台全画幅 + 一支变焦头的常见组合，长度接近实拍照片，便于判断排版是否合适
const SAMPLE_EXIF = {
  Make: 'SONY', Model: 'ILCE-7M4', LensModel: 'FE 24-70mm F2.8 GM II',
  FocalLength: 35, FocalLengthIn35mmFilm: 35, FNumber: 2.8, ExposureTime: 0.004,
  ISO: 400, DateTimeOriginal: '2026-09-27 16:55:00',
};
const previewDataUrl = ({ buffer, ext }) => `data:${PREVIEW_MIME[ext] || 'image/jpeg'};base64,${buffer.toString('base64')}`;

app.post('/api/preview', express.json(), async (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: '请求内容必须是 JSON 对象' });
    const options = body.options || {};
    if (body.groups != null && !Array.isArray(body.groups)) return res.status(400).json({ error: 'groups 必须为数组' });
    const orient = body.orient === 'portrait' ? 'portrait' : 'landscape'; // 示例图方向（仅预览用，不影响处理）
    // 裁剪比例由合成引擎内部按示例图方向挑选（cropRatioPort 只对竖图生效），预览即最终画面
    // 带了边框就必须走分组那条路：边框要先把画布撑大，再让水印位置按「照片矩形」换算，
    // 老的单水印合成里没有这一步。纯边框（无分组）也归这条路，否则会被下面
    // 「水印不存在」挡掉 —— 而批量处理早就允许只加边框了，两边行为得一致。
    const groups = Array.isArray(body.groups) && body.groups.length
      ? body.groups
      : (options.frame ? [] : null);
    // 分组模式：多个分组一次性合成到示例图
    if (groups) {
      const wantsLogo = groups.some(groupNeedsLogoSet);
      const set = logoSets.get(body.watermarkId);
      if (wantsLogo && !set) return res.status(404).json({ error: 'logo 组不存在或服务已重启，请重新上传' });
      const auto = !!options.autoColor;
      // 示例图没有 EXIF，文字水印会渲染成空；预览时注入一份「典型相机参数」，
      // 让用户看到文字的实际排版与长度（真实处理时用的是每张图自己的 EXIF）
      const groupDefs = (await resolveGroups(set || { logos: [] }, groups, auto))
        .map((d) => (d.textSpec ? { ...d, previewExif: SAMPLE_EXIF } : d));
      // 边框的文案是 options.frame.lines，预览时把空行换成示例参数（真实处理时由前端填好）
      const previewFrame = options.frame ? {
        ...options.frame,
        lines: options.frame.lines && options.frame.lines.some(Boolean)
          ? options.frame.lines
          : [formatCameraText(SAMPLE_EXIF, { fields: ['camera'] }),
            formatCameraText(SAMPLE_EXIF, { fields: ['exposure'] })],
      } : null;
      const toPreviewG = async (kind) => {
        const composed = await composeGroups(await getSampleImage(kind, orient), groupDefs,
          { sizeBase: options.sizeBase, frame: previewFrame,
            cropRatio: options.cropRatio, cropRatioPort: options.cropRatioPort, cropAnchor: options.cropAnchor });
        // 预览与批量同一条管线：裁剪在合成内部（水印前）生效，最后只做长边收敛
        composed.buffer = await applyResize(composed.buffer, options);
        return previewDataUrl(composed);
      };
      const preview = await toPreviewG('light');
      // 文字组与 Strava 组也能自动换色，所以一并出暗底预览
      const previewAuto = groupDefs.some((g) => g.options?.autoColor && (g.wmAltBuffer || g.textSpec)) ? await toPreviewG('dark') : null;
      return res.json({ preview, previewAuto });
    }
    const wm = watermarks.get(body.watermarkId);
    if (!wm) return res.status(404).json({ error: '水印不存在或服务已重启，请重新上传' });
    const wmBuffer = fs.readFileSync(wm.path);
    const altBuf = options.autoColor && wm.altPath ? fs.readFileSync(wm.altPath) : null;
    const toPreview = async (sample) => {
      const composed = await composeWatermark(await getSampleImage(sample, orient), wmBuffer, options, altBuf);
      composed.buffer = await applyResize(composed.buffer, options);
      return previewDataUrl(composed);
    };
    const preview = await toPreview('light');
    // 亮度自适应开启时附暗底预览，直观看到"暗图自动换白标"
    const previewAuto = altBuf ? await toPreview('dark') : null;
    res.json({ preview, previewAuto });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ---- 单张导出：一张图 + 当前样式 → 立即回传成图 ----
// 不建任务、不落盘、不写数据库：与 /api/process 同一套解析与合成，区别只是「一张图」且当场返回。
// 存在的意义是批量之外的单次使用 —— 调完样式先拿一张真图确认效果，满意再存盘。
const uploadOne = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 22 * 1024 * 1024, files: 1, fields: 8, fieldSize: 256 * 1024 },
  defParamCharset: 'utf8',
});

// 单张合成是同步的（没有任务队列兜底），同时来太多会直接把进程压满 —— 与批量的 2 个任务同一量级
function reserveRenderSlot(req, res, next) {
  if (activeRenderReservations >= 2) return res.status(429).json({ error: '单张导出繁忙，请稍后重试' });
  activeRenderReservations++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeRenderReservations = Math.max(0, activeRenderReservations - 1);
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

function reserveCopySlot(req, res, next) {
  if (activeCopyReservations >= 2) return res.status(429).json({ error: '文案生成繁忙，请稍后重试' });
  activeCopyReservations++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeCopyReservations = Math.max(0, activeCopyReservations - 1);
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

/** Content-Disposition：中文名走 RFC 5987 的 filename*，同时留一个 ASCII 兜底给老客户端 */
function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

app.post('/api/render', reserveRenderSlot, requestContentLengthLimit(64 * 1024 * 1024),
  uploadOne.single('file'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: '未收到图片文件（表单字段名应为 file）' });
    let payload;
    try { payload = req.body && req.body.payload ? JSON.parse(req.body.payload) : (req.body || {}); }
    catch { return res.status(400).json({ error: 'payload 不是合法 JSON' }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: 'payload 必须是 JSON 对象' });
    }
    if (payload.groups != null && !Array.isArray(payload.groups)) return res.status(400).json({ error: 'groups 必须为数组' });

    const options = parseOptions(payload.options);
    const groups = Array.isArray(payload.groups) ? payload.groups : [];
    // 与 /api/process 同一套判定：logo 组要 logo 集；纯文字组 / 纯边框不需要。
    // 只支持分组管线（composeGroups）—— 单/合并水印的旧路径没有裁剪与边框，已无单独价值
    const wantsLogo = groups.some(groupNeedsLogoSet);
    const set = logoSets.get(payload.watermarkId);
    if (wantsLogo && !set) return res.status(404).json({ error: 'logo 组不存在或服务已重启，请重新上传' });
    if (!groups.length && !options.frame) {
      // 无水印单张导出：只应用裁剪 / 长边上限 / 格式 / 重命名（同批量的纯导出模式）
      const plain = options.cropRatio || options.cropRatioPort || options.maxLongEdge ||
        options.format !== 'auto' || !!normalizeRenameTemplate(payload.rename);
      if (!plain) return res.status(400).json({ error: '没有可合成的内容：请提供水印、相机参数分组、边框，或配置裁剪/长边/格式/重命名做仅导出' });
    }
    const groupDefs = groups.length
      ? await resolveGroups(set || { logos: [] }, groups, options.autoColor)
      : [];

    // 合成与缩放都交给与批量相同的两个函数（options 整体照传，含 frame / 裁剪 / 长边上限）
    const composed = await composeGroups(file.buffer, groupDefs, options);
    composed.buffer = await applyResize(composed.buffer, options);

    const ext = composed.ext || '.jpg';
    const srcName = String(file.originalname || 'image');
    const base = path.basename(srcName, path.extname(srcName)) || 'image';
    // 重命名模板：与批量同一套（options.rename 或 payload.rename 覆盖，{n} 单张固定为 1）；
    // 渲染为空回落 原名_wm
    let outName = `${base}_wm${ext}`;
    const rename = normalizeRenameTemplate(payload.rename) || options.rename;
    if (rename) {
      try {
        const meta = await sharp(file.buffer).metadata();
        const rn = renderRename(rename, { exif: parseExif(meta.exif), index: 1, origBase: base });
        if (rn) outName = `${rn}${ext}`;
      } catch { /* EXIF 读不到 → 保持原名 */ }
    }
    res.set('Content-Type', PREVIEW_MIME[ext] || 'image/jpeg');
    // 自定义头放文件名：前端 fetch 拿得到，好过从 Content-Disposition 里剥（中文名会乱码）
    res.set('X-ImgMark-Name', encodeURIComponent(outName));
    res.set('Content-Disposition', contentDisposition(outName));
    // 「这张图没画上任何东西」（全是文字组而照片没有 EXIF）时原样返回，如实告诉调用方
    if (composed.skipped) res.set('X-ImgMark-Skipped', '1');
    res.send(composed.buffer);
  } catch (e) {
    if (e && e.code && String(e.code).startsWith('LIMIT_')) throw e; // 交给全局错误处理器翻译
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ---- 方案（服务端持久化：参数存 DATA_DIR/presets.json，logo 原图拷贝进 DATA_DIR/presets/<id>/）----
// 此前存浏览器 localStorage+IndexedDB：清浏览器数据、换浏览器或桌面壳换端口都会丢；服务端存储与监听配置同等持久
const PRESET_FILE = path.join(DATA_DIR, 'presets.json');
const PRESET_DIR = path.join(DATA_DIR, 'presets');
fs.mkdirSync(PRESET_DIR, { recursive: true });
function loadPresets() { try { return JSON.parse(fs.readFileSync(PRESET_FILE, 'utf8')); } catch { return {}; } }
function savePresets(map) { fs.writeFileSync(PRESET_FILE, JSON.stringify(map, null, 2)); }

// 把已保存方案落盘的 logo 原文件现场准备成可合成的水印集（按方案缓存；方案重存 time 变化自动失效重备）。
// 监听绑定方案后，服务重启也能从这里恢复 —— 这是「监听绑方案」能跨重启自恢复的根基
async function materializePreset(presetId) {
  const preset = loadPresets()[presetId];
  if (!preset) return null;
  const cached = presetMaterials.get(presetId);
  if (cached && cached.time === preset.time) {
    const set = logoSets.get(cached.setId);
    if (set) {
      const stravaMap = new Map();
      let ok = true;
      for (const [sf, tid] of cached.stravaEntries || []) {
        const trk = stravaTracks.get(tid);
        if (!trk) { ok = false; break; }
        stravaMap.set(sf, trk.track);
      }
      if (ok) return { logos: set.logos, stravaMap, stravaEntries: cached.stravaEntries || [] };
    }
  }
  const entries = [];
  for (const f of preset.files || []) {
    const full = path.join(PRESET_DIR, presetId, f.file);
    if (!fs.existsSync(full)) return null; // logo 文件丢失 → 上层按「方案不可用」处理
    const p = await prepareWatermark(fs.readFileSync(full), f.name || f.file, { trim: true });
    const ink = await analyzeInk(p.buffer);
    const key = crypto.randomUUID();
    const logoPath = path.join(WM_DIR, `${key}.png`);
    fs.writeFileSync(logoPath, p.buffer);
    let altPath = null;
    if (ink.monochrome && ink.altBuffer) {
      altPath = path.join(WM_DIR, `${key}.alt.png`);
      fs.writeFileSync(altPath, ink.altBuffer);
    }
    entries.push({ key, name: f.name, path: logoPath, altPath, width: p.width, height: p.height,
      monochrome: ink.monochrome, inkDark: ink.dark });
  }
  const stravaMap = new Map();
  const stravaEntries = [];
  const stravaFiles = [...new Set(((preset.data && preset.data.groups) || [])
    .map((g) => g && g.strava && g.strava.stravaFile).filter(Boolean))];
  for (const sf of stravaFiles) {
    const full = path.join(PRESET_DIR, presetId, sf);
    if (!fs.existsSync(full)) return null;
    let track;
    try { track = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { return null; }
    const tid = saveStravaTrack(track);
    stravaMap.set(sf, track);
    stravaEntries.push([sf, tid]);
  }
  const setId = crypto.randomUUID();
  logoSets.set(setId, { logos: entries });
  presetMaterials.set(presetId, { time: preset.time, setId, stravaEntries, stravaIds: stravaEntries.map(([, tid]) => tid) });
  return { logos: entries, stravaMap, stravaEntries };
}

// 方案摘要：从已存 options/groups 推导出人类可读的关键参数，供前端下拉与详情卡片展示
// 摘要里裁剪切片的文案：只写比例，方向由「横向 / 竖向」前缀交代，
// 因为带 land@ / port@ 的选项本来就分方向，不加前缀两张卡片的「裁剪 5:4」会看不出区别。
const CROP_LABEL = {
  '1:1': '1:1 正方', '4:5': '4:5', '5:4': '5:4', '3:4': '3:4', '4:3': '4:3',
  '2:3': '2:3', '3:2': '3:2', '9:16': '9:16', '16:9': '16:9', '21:9': '21:9',
};
function cropLabel(raw) {
  const spec = parseCropRatio(raw);
  if (!spec) return null;
  const m = /^(land|port)@(.+)$/.exec(String(raw || ''));
  const base = CROP_LABEL[m ? m[2] : String(raw)] || (m ? m[2] : String(raw));
  if (!m) return base;                                  // 不带前缀：两个方向都裁，不加方向词
  return `${m[1] === 'port' ? '竖向' : '横向'} ${base}`;  // 只对一种方向生效，标出来
}
const FORMAT_LABEL = { auto: '保持原格式', png: 'PNG', jpeg: 'JPEG', webp: 'WebP' };
const SIZEBASE_LABEL = { long: '长边', short: '短边', width: '图宽' };
const FRAME_LABEL = { band: '条形边框', frame: '白框', inset: '装裱框' };
function presetSummary(p) {
  const o = (p && p.data && p.data.options) || {};
  const groups = Array.isArray(p && p.data && p.data.groups) ? p.data.groups : [];
  const tags = [];
  const logoCount = groups.reduce((n, g) => n + ((g && Array.isArray(g.logos)) ? g.logos.length : 0), 0);
  const textGroups = groups.filter((g) => normTextSpec(g && g.text)).length;
  const stravaGroups = groups.filter((g) => g && g.strava && g.strava.enabled !== false);
  // 相机参数水印与 Strava 运动在摘要里单独提一句，否则「1 组 · 0 logo」看着像配错了
  const groupLabel = `${groups.length} 组${logoCount ? ` · ${logoCount} logo` : ''}`
    + (textGroups ? ` · ${textGroups} 组相机参数` : '')
    + (stravaGroups.length ? ` · ${stravaGroups.length} 组 Strava 运动` : '');
  tags.push({ k: 'groups', label: groupLabel });
  for (const sg of stravaGroups) {
    const pMeta = strava.getStravaMeta().presets.find((x) => x.id === sg.strava.preset);
    const title = sg.strava.sourceMeta?.title || sg.strava.title || '';
    const dist = sg.strava.sourceMeta?.distanceKm != null ? ` ${sg.strava.sourceMeta.distanceKm}km` : '';
    tags.push({ k: 'strava', label: `${pMeta ? pMeta.zh : 'Strava'}${title ? ` · ${title}` : ''}${dist}` });
  }
  // 比例标签（4:5）单独看只有数字，跟旁边的「4 组 · 2 logo」混在一起认不出是裁剪，
  // 故这里在标签前补一个「裁剪」词：4:5 + 「裁剪」→「裁剪 4:5」。
  // 横竖分开设置时两个比例各出一个标签，靠「横向 / 竖向」区分。
  const cl = cropLabel(o.cropRatio);
  if (cl) tags.push({ k: 'crop', label: `裁剪 ${cl}` });
  const clp = o.cropRatioPort ? cropLabel(o.cropRatioPort) : null;
  if (clp) tags.push({ k: 'crop', label: `裁剪 ${clp}` });
  if (o.format && o.format !== 'auto') tags.push({ k: 'format', label: FORMAT_LABEL[o.format] || o.format });
  else tags.push({ k: 'format', label: '保持原格式' });
  if (o.quality && ['jpeg', 'webp'].includes(o.format)) tags.push({ k: 'quality', label: `质量 ${o.quality}` });
  if (o.sizeBase && SIZEBASE_LABEL[o.sizeBase]) tags.push({ k: 'sizebase', label: `基准 ${SIZEBASE_LABEL[o.sizeBase]}` });
  if (o.maxLongEdge) tags.push({ k: 'sizebase', label: `长边 ${o.maxLongEdge}px` });
  if (o.frame && FRAME_LABEL[o.frame.style]) tags.push({ k: 'frame', label: FRAME_LABEL[o.frame.style] });
  if (o.autoColor) tags.push({ k: 'autocolor', label: '亮度自适应' });
  const text = tags.map((t) => t.label).join(' · ');
  return { tags, text, groups: groups.length, logos: logoCount, cropRatio: o.cropRatio || null, format: o.format || 'auto' };
}

function safePresetData(p) {
  const data = p && p.data || {};
  let groups = [];
  try { groups = normalizeGroups(Array.isArray(data.groups) ? data.groups : [], null); } catch { /* 损坏的旧方案按无分组呈现 */ }
  const options = parseOptions(data.options);
  return { groups, options };
}

function presetBrief(id, p) {
  const data = safePresetData(p);
  const safe = { ...p, data };
  return {
    id, name: String(p.name || '').slice(0, 100), time: Number(p.time) || 0,
    files: (Array.isArray(p.files) ? p.files : []).map((f) => ({ name: String(f.name || '').slice(0, 255) })),
    data, summary: presetSummary(safe),
  };
}

app.get('/api/presets', (req, res) => {
  const uid = fnos.isAvailable() ? gatewayUid(req) : 0;
  if (fnos.isAvailable() && !uid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
  const map = loadPresets();
  res.json(Object.entries(map)
    .filter(([, p]) => !fnos.isAvailable() || p.ownerUid == null || p.ownerUid === uid)
    .map(([id, p]) => presetBrief(id, p)).sort((a, b) => b.time - a.time));
});

app.post('/api/presets', reserveMemoryUploadSlot, requestContentLengthLimit(128 * 1024 * 1024), upload.fields([{ name: 'logos', maxCount: 20 }]), async (req, res) => {
  try {
    const presetOwnerUid = fnos.isAvailable() ? gatewayUid(req) : null;
    if (fnos.isAvailable() && !presetOwnerUid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
    let body;
    try { body = JSON.parse(req.body.payload || '{}'); } catch { return res.status(400).json({ error: 'payload 不是合法 JSON' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'payload 必须是 JSON 对象' });
    const name = String(body.name || '').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: '缺少方案名称' });
    const hasFrame = !!(body.options && body.options.frame && body.options.frame.style);
    if (!Array.isArray(body.groups) || (!body.groups.length && !hasFrame)) return res.status(400).json({ error: '方案缺少分组配置或边框样式' });
    const logos = (req.files && req.files.logos) || [];
    // 只含相机参数文字水印的方案不带 logo，也是合法的
    for (const f of logos) {
      const fext = extOf(f.originalname);
      if (!WM_INPUT_EXTS.has(fext)) return res.status(400).json({ error: `不支持的水印格式 ${fext || '(未知)'}：${f.originalname}` });
    }
    let groups, options;
    try {
      groups = normalizeGroups(body.groups, logos.length);
      options = parseOptions(body.options);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    const needsLogo = groups.some((g) => !g.text && !g.strava);
    if (needsLogo && !logos.length) return res.status(400).json({ error: '方案缺少 logo 文件' });
    const map = loadPresets();
    // 同名覆盖：复用原 id 与目录（先清旧文件），列表位置按保存时间刷新
    let entry = Object.entries(map).find(([, p]) => p.name === name &&
      (!fnos.isAvailable() || p.ownerUid === presetOwnerUid));
    const id = entry ? entry[0] : crypto.randomUUID();
    const dir = path.join(PRESET_DIR, id);
    // 先把 Strava 轨迹对象准备好（必须在 rmSync 之前，避免覆盖保存时读不到旧盘上的轨迹）
    const stravaPayloads = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      if (!g.strava) continue;
      let trk = g.strava.trackId ? stravaTracks.get(g.strava.trackId)?.track : null;
      if (!trk && g.strava.stravaFile) {
        const prevFile = path.join(dir, g.strava.stravaFile);
        if (fs.existsSync(prevFile)) {
          try { trk = JSON.parse(fs.readFileSync(prevFile, 'utf8')); } catch { trk = null; }
        }
      }
      if (!trk) return res.status(404).json({ error: 'Strava 运动轨迹不存在或已过期，请重新导入后再保存方案' });
      const sf = `strava-track-${gi}.json`;
      g.strava.stravaFile = sf;
      if (!g.strava.sourceMeta) {
        const st = strava.computeTrackStats(trk, g.strava.i0, g.strava.i1, g.strava.disabledCps);
        g.strava.sourceMeta = {
          kind: trk.kind,
          name: trk.name,
          title: trk.title,
          distanceKm: st ? Math.round(st.distanceKm * 100) / 100 : null,
        };
      }
      stravaPayloads.push({ file: sf, track: trk });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    for (let i = 0; i < logos.length; i++) {
      const stored = `${i}${extOf(logos[i].originalname) || '.bin'}`;
      fs.writeFileSync(path.join(dir, stored), logos[i].buffer);
      files.push({ name: logos[i].originalname, file: stored });
    }
    for (const sp of stravaPayloads) {
      fs.writeFileSync(path.join(dir, sp.file), JSON.stringify(sp.track));
    }
    map[id] = { name, time: Date.now(), ownerUid: presetOwnerUid, data: { groups, options }, files };
    savePresets(map);
    res.json(presetBrief(id, map[id]));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/presets/:id/file/:idx', (req, res) => {
  const p = loadPresets()[req.params.id];
  if (fnos.isAvailable() && (!gatewayUid(req) || !p || (p.ownerUid != null && p.ownerUid !== gatewayUid(req)))) {
    return res.status(404).json({ error: '方案或文件不存在' });
  }
  const f = p && p.files[Number(req.params.idx)];
  if (!f) return res.status(404).json({ error: '方案或文件不存在' });
  const full = path.join(PRESET_DIR, req.params.id, f.file);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'logo 文件已丢失，请重新保存方案' });
  res.sendFile(full); // 下载名由前端 fetch 后自行构造 File，这里不强制 attachment
});

app.post('/api/presets/:id/strava', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const p = loadPresets()[req.params.id];
    if (fnos.isAvailable() && (!gatewayUid(req) || !p || (p.ownerUid != null && p.ownerUid !== gatewayUid(req)))) {
      return res.status(404).json({ error: '方案不存在' });
    }
    if (!p) return res.status(404).json({ error: '方案不存在' });
    const mat = await materializePreset(req.params.id);
    if (!mat) return res.status(404).json({ error: '方案轨迹文件已丢失，请重新导入' });
    const tracks = [];
    for (const g of (p.data && p.data.groups) || []) {
      if (!g || !g.strava) continue;
      const sf = g.strava.stravaFile;
      const hit = (mat.stravaEntries || []).find(([file]) => file === sf);
      const track = hit ? mat.stravaMap.get(sf) : null;
      if (!hit || !track) continue;
      tracks.push({
        stravaFile: sf,
        trackId: hit[1],
        summary: strava.summarizeTrack(track, hit[1], {
          i0: g.strava.i0, i1: g.strava.i1, disabledCps: g.strava.disabledCps,
          unit: g.strava.unit, speedMode: g.strava.speedMode,
        }),
      });
    }
    res.json({ tracks });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.delete('/api/presets/:id', (req, res) => {
  const map = loadPresets();
  if (!map[req.params.id]) return res.status(404).json({ error: '方案不存在' });
  if (fnos.isAvailable() && (!gatewayUid(req) || map[req.params.id].ownerUid !== gatewayUid(req))) {
    return res.status(404).json({ error: '方案不存在' });
  }
  delete map[req.params.id];
  presetMaterials.delete(req.params.id);
  savePresets(map);
  fs.rmSync(path.join(PRESET_DIR, req.params.id), { recursive: true, force: true });
  res.json({ ok: true });
});

// ---- 批量处理 ----
function parseOptions(raw) {
  const o = raw || {};
  return {
    position: o.position || 'se',
    sizePct: Math.max(2, Math.min(100, numOr(o.sizePct, 20))),
    opacity: Math.max(1, Math.min(100, numOr(o.opacity, 80))),
    marginPct: Math.max(0, Math.min(30, numOr(o.marginPct, 3))),
    offsetX: numOr(o.offsetX, 0),
    offsetY: numOr(o.offsetY, 0),
    rotate: ((numOr(o.rotate, 0) % 360) + 360) % 360,
    tile: !!o.tile,
    tileGapPct: Math.max(0, Math.min(200, numOr(o.tileGapPct, 10))),
    autoColor: !!o.autoColor, // 亮度自适应黑白（无反色变体时服务端自动忽略）
    sizeBase: ['long', 'short', 'width'].includes(o.sizeBase) ? o.sizeBase : 'long',
    format: ['auto', 'png', 'jpeg', 'webp'].includes(o.format) ? o.format : 'auto',
    quality: Math.max(50, Math.min(100, numOr(o.quality, 90))),
    mozjpeg: !!o.mozjpeg, // JPEG 体积优先（小 10-15%，编码慢约 5 倍）
    // 裁剪比例可能是 '4:5' 也可能是带方向前缀的 'land@5:4' / 'port@4:5'，
    // 用 parseCropRatio 校验（直接查 CROP_RATIOS 会把带前缀的一律判成非法而丢掉）
    cropRatio: parseCropRatio(o.cropRatio) ? o.cropRatio : null,
    cropRatioPort: parseCropRatio(o.cropRatioPort) ? o.cropRatioPort : null,
    // 裁剪取景：smart=亮度方差保细节（默认）| center=居中（合照等主体分散时更保险）
    cropAnchor: o.cropAnchor === 'center' ? 'center' : 'smart',
    // 输出长边上限（像素）：超过的图在裁剪后等比缩小（只缩不放），0/缺省 = 保持原始尺寸
    maxLongEdge: Math.max(0, Math.min(30000, numOr(o.maxLongEdge, 0))) || null,
    // 输出重命名模板（如 'eos7_5207_X5_{n:3}'）：放在 options 里随方案/监听整套走 ——
    // 恢复方案时分组、选项、命名一体继承，监听绑定方案也自动带上
    rename: normalizeRenameTemplate(o.rename),
    // 边框 / 条幅：把相机参数放进新撑出来的留白，而不是浮在画面上
    frame: normFrame(o.frame),
  };
}

const FRAME_STYLES = new Set(['band', 'frame', 'inset']);
/** 边框配置规范化；style 缺失或非法 → null（等于不加边框） */
function normFrame(raw) {
  if (!raw || !FRAME_STYLES.has(raw.style)) return null;
  const hex = (v, dflt) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : dflt);
  return {
    style: raw.style,
    lines: (Array.isArray(raw.lines) ? raw.lines : []).slice(0, 3)
      .map((s) => String(s == null ? '' : s).slice(0, 120)),
    bg: hex(raw.bg, '#ffffff'),
    color: hex(raw.color, '#111111'),
    subColor: raw.subColor ? hex(raw.subColor, null) : null,
    align: raw.align === 'center' ? 'center' : 'left',
    fontFamily: normalizeFontFamily(raw.fontFamily),
    ...(Number.isFinite(+raw.padPct) ? { padPct: clampNum(+raw.padPct, 0, 0.3) } : {}),
    ...(Number.isFinite(+raw.bottomPct) ? { bottomPct: clampNum(+raw.bottomPct, 0, 0.4) } : {}),
  };
}

app.post('/api/process', reserveProcessSlot, requestContentLengthLimit(256 * 1024 * 1024), uploadImages.array('files'), express.json(), async (req, res) => {
  // 请求结束后清掉 multer 的落盘文件（上传模式已 rename 走的不受影响）
  res.on('finish', () => { for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {}); });
  try {
    let payload;
    try { payload = req.body && req.body.payload ? JSON.parse(req.body.payload) : req.body; }
    catch { return res.status(400).json({ error: 'payload 不是合法 JSON' }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: 'payload 必须是 JSON 对象' });
    }
    if (payload.groups != null && !Array.isArray(payload.groups)) return res.status(400).json({ error: 'groups 必须为数组' });
    const mode = payload.mode; // local | fnos | upload | local-files
    if (!['local', 'fnos', 'upload', 'local-files'].includes(mode)) {
      return res.status(400).json({ error: '处理模式无效' });
    }
    const fnosUid = fnos.isAvailable() ? gatewayUid(req) : 0;
    if (fnos.isAvailable() && !fnosUid) {
      return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
    }
    if (payload.overwrite != null && typeof payload.overwrite !== 'boolean') {
      return res.status(400).json({ error: 'overwrite 必须为布尔值' });
    }
    const suffix = normalizeSuffix(payload.suffix == null ? '_wm' : payload.suffix);
    // 输出重命名模板在 options.rename（随方案/监听走）；payload.rename 是显式覆盖入口。
    // 覆盖值非法直接 400，别让用户以为存上了却在用旧名字
    const options = parseOptions(payload.options);
    if (payload.rename != null && payload.rename !== '') {
      const override = normalizeRenameTemplate(payload.rename);
      if (!override) return res.status(400).json({ error: 'rename 模板无效：不能含路径分隔符或 ..，长度 ≤ 120' });
      options.rename = override;
    }
    const rename = options.rename;
    const cfg = loadConfig();
    const overwrite = payload.overwrite === true;
    const jobId = crypto.randomUUID();

    // 分组模式：watermarkId 是 logo 组 id，groups 描述布局；否则走单/合并水印
    let groupDefs = null;
    let wm = null;
    if (Array.isArray(payload.groups) && payload.groups.length) {
      // 全是文字水印组时不需要 logo 集：不传 watermarkId 也能跑（只叠相机参数，不叠 logo）
      const wantsLogo = payload.groups.some(groupNeedsLogoSet);
      const set = logoSets.get(payload.watermarkId);
      if (wantsLogo && !set) return res.status(404).json({ error: 'logo 组不存在或服务已重启，请重新上传' });
      groupDefs = await resolveGroups(set || { logos: [] }, payload.groups, options.autoColor);
    } else if (options.frame) {
      // 只要边框、不叠任何水印：走分组管线（groups 里只有边框在起作用）
      groupDefs = [];
    } else if (options.cropRatio || options.cropRatioPort || options.maxLongEdge ||
               options.format !== 'auto' || payload.exportOnly === true) {
      // 无水印纯导出：不叠任何东西，只应用输出裁剪 / 长边上限 / 格式转换 / 重命名。
      // 四样都没配的「纯导出」等于原样复制，提前拦下说清楚
      if (!options.cropRatio && !options.cropRatioPort && !options.maxLongEdge &&
          options.format === 'auto' && !rename) {
        return res.status(400).json({ error: '仅导出模式需要至少配置裁剪、长边上限、输出格式或重命名中的一项' });
      }
      groupDefs = [];
    } else {
      // 走到这里既没有分组也没有边框。给了 watermarkId 就是想用单/合并水印，去查它；
      // 什么都没给的话「水印不存在」会让人以为是过期，其实压根没说要画什么
      if (!payload.watermarkId && !(Array.isArray(payload.groups) && payload.groups.length)) {
        return res.status(400).json({ error: '没有可合成的内容：请提供水印、相机参数分组或边框' });
      }
      wm = watermarks.get(payload.watermarkId);
      if (!wm) return res.status(404).json({ error: '水印不存在或服务已重启，请重新上传' });
    }

    let inputDir, outputDir, dirKind;
    let jobFnosRoots = null;
    let filesArgExplicit = null; // local-files：显式文件列表（桌面壳原生对话框）
    if (mode === 'upload') {
      if (!req.files || !req.files.length) return res.status(400).json({ error: '未收到图片文件' });
      const jobTmp = path.join(JOBS_DIR, jobId, 'out');
      fs.mkdirSync(jobTmp, { recursive: true });
      dirKind = 'upload';
      inputDir = null;
      outputDir = jobTmp;
    } else if (mode === 'local-files') {
      // 桌面壳：原生文件对话框选出的绝对路径列表，不走目录扫描
      const list = Array.isArray(payload.files) ? payload.files.filter((p) => typeof p === 'string' && path.isAbsolute(p)) : [];
      if (!list.length) return res.status(400).json({ error: '未提供有效的文件路径' });
      for (const fp of list) {
        if (!fs.existsSync(fp)) return res.status(400).json({ error: `文件不存在：${fp}` });
      }
      inputDir = path.dirname(list[0]);
      dirKind = 'local';
      outputDir = overwrite ? null : (payload.outputDir && String(payload.outputDir).trim()) || path.join(inputDir, cfg.outputDirName);
      filesArgExplicit = list;
    } else {
      inputDir = String(payload.inputDir || '').trim();
      if (!path.isAbsolute(inputDir)) return res.status(400).json({ error: '请输入绝对路径' });
      if (mode === 'fnos') {
        if (!fnos.isAvailable()) return res.status(501).json({ error: 'fnOS 开放 API 不可用：请在 fnOS 应用环境内使用，或改用本地路径/上传模式' });
        dirKind = 'fnos';
      } else {
        if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
          return res.status(400).json({ error: `目录不存在：${inputDir}` });
        }
        dirKind = 'local';
      }
      outputDir = overwrite ? null : (payload.outputDir && String(payload.outputDir).trim()) || path.join(inputDir, cfg.outputDirName);
    }
    // 相对输出目录名（UI 默认传 "_watermarked"）锚定到图片所在目录，而非服务进程 CWD
    if (mode !== 'upload' && outputDir && !path.isAbsolute(outputDir)) {
      outputDir = path.join(inputDir, outputDir);
    }

    // fnOS 中 local/local-files/fnos 都必须受当前登录用户授权约束，不能靠更换 mode 绕过 ACL。
    if (fnos.isAvailable() && mode !== 'upload') {
      const roots = await fnosRoots(fnosUid);
      jobFnosRoots = roots;
      const inputPaths = mode === 'local-files'
        ? [...new Set(filesArgExplicit.map((file) => path.dirname(file)))]
        : [inputDir];
      for (const sourcePath of inputPaths) {
        await assertFnosPath(fnosUid, sourcePath, { write: overwrite, roots });
      }
      if (!overwrite) await assertFnosPath(fnosUid, outputDir, { write: true, roots });
    }

    let filesArg = filesArgExplicit;
    if (mode === 'upload') {
      // multer 已落盘到 UPLOAD_DIR，按原文件名移进任务目录，统一走 fs 管线；同名文件自动加序号防互相覆盖
      const inDir = path.join(JOBS_DIR, jobId, 'in');
      fs.mkdirSync(inDir, { recursive: true });
      const used = new Set();
      filesArg = [];
      for (const f of req.files) {
        const ext = extOf(f.originalname);
        if (!IMAGE_EXTS.has(ext)) continue;
        const stem = path.basename(f.originalname, path.extname(f.originalname)).replace(/[\\/:*?"<>|]/g, '_') || 'image';
        let name = stem + ext;
        for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem}(${n})${ext}`;
        used.add(name.toLowerCase());
        const tmpFile = path.join(inDir, name);
        fs.renameSync(f.path, tmpFile);
        filesArg.push(tmpFile);
      }
    }

    if (filesArg && !filesArg.length) {
      fs.rm(path.join(JOBS_DIR, jobId), { recursive: true, force: true }, () => {});
      return res.status(400).json({ error: '没有可处理的图片文件' });
    }

    const firstStravaTrackId = Array.isArray(payload.groups)
      ? ((payload.groups.find((g) => g && g.strava && g.strava.trackId) || {}).strava || {}).trackId || null
      : null;
    const job = {
      id: jobId, status: 'running', mode, dirKind, inputDir, outputDir, overwrite,
      ownerUid: fnosUid || null, watermarkId: payload.watermarkId || null,
      trackId: firstStravaTrackId,
      total: 0, done: 0, ok: 0, failed: 0, current: null, results: [], error: null,
      startedAt: Date.now(),
    };
    jobs.set(jobId, job);
    req.releaseProcessSlot(); // 从上传/提交预留转到运行中任务计数，避免短暂双计数
    res.locals.jobId = jobId;
    res.json({ jobId, total: null });

    const watermark = groupDefs ? null : fs.readFileSync(wm.path);
    // 亮度自适应黑白：logo 有反色变体且开关开启时才读取（分组模式在 resolveGroups 内处理）
    const watermarkAlt = groupDefs || !wm ? null : (options.autoColor && wm.altPath ? fs.readFileSync(wm.altPath) : null);
    const onProgress = (p) => {
      job.total = p.total; job.done = p.done; job.current = p.current || job.current;
      if (p.ok !== undefined) {
        if (p.ok) job.ok++; else job.failed++;
        if (p.current) job.results.push({ name: path.basename(p.current), ok: p.ok, error: p.error || null });
      }
    };

    try {
      const result = await runBatch({
        inputDir, files: filesArg, outputDir,
        watermark, watermarkAlt, groups: groupDefs, options,
        db, skipProcessed: !!payload.skipProcessed && !overwrite, watermarkId: payload.watermarkId,
        recursive: !!payload.recursive,
        overwrite,
        suffix,
        rename,
        // 选图打分联动：只处理达到星级的图（1-5；缺省/越界 = 不过滤）
        minRating: Math.max(0, Math.min(5, Math.round(Number(payload.minRating) || 0))),
        concurrency: Math.max(1, Math.min(4, Number(payload.concurrency) || cfg.concurrency)),
        authorizeInput: fnosUid && mode !== 'upload' ? (file) => assertFnosPath(fnosUid, file, { roots: jobFnosRoots }) : undefined,
        authorizeOutput: fnosUid && mode !== 'upload' ? (file) => assertFnosPath(fnosUid, file, { write: true, roots: jobFnosRoots }) : undefined,
        onProgress,
      });
      job.skipped = result.skipped.length;
      Object.assign(job, { status: 'done', total: result.total, ok: result.ok, failed: result.failed, results: result.results.map((r) => ({ name: path.basename(r.input), ok: r.ok, error: r.error || null, output: r.output })), finishedAt: Date.now() });
    } catch (e) {
      job.status = 'error'; job.error = e.message; job.finishedAt = Date.now();
    } finally {
      if (mode === 'upload') fs.rm(path.join(JOBS_DIR, jobId, 'in'), { recursive: true, force: true }, () => {});
    }
  } catch (e) {
    console.error('[process]', e);
    // 已回过 jobId 后再出错：记到任务上（再写响应会抛 ERR_HTTP_HEADERS_SENT，未处理的 rejection 会让进程退出）
    const job = res.headersSent && jobs.get(res.locals.jobId);
    if (job) Object.assign(job, { status: 'error', error: e.message, finishedAt: Date.now() });
    else if (!res.headersSent) res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (fnos.isAvailable() && (!gatewayUid(req) || job.ownerUid !== gatewayUid(req))) return res.status(404).json({ error: '任务不存在' });
  res.json(job);
});

// 上传模式下逐个下载处理结果
app.get('/api/jobs/:id/file/:idx', (req, res) => {
  const job = jobs.get(req.params.id);
  const r = job && job.results[Number(req.params.idx)];
  if (!job || !r || !r.output || job.dirKind !== 'upload') return res.status(404).json({ error: '文件不存在' });
  if (fnos.isAvailable() && (!gatewayUid(req) || job.ownerUid !== gatewayUid(req))) return res.status(404).json({ error: '文件不存在' });
  res.download(r.output, r.name);
});

// ---- 文件夹监听（新图落盘自动加水印，本地数据库去重） ----
app.get('/api/watchers', (req, res) => {
  if (fnos.isAvailable() && !gatewayUid(req)) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
  const list = watchers.list();
  res.json({ watchers: fnos.isAvailable() ? list.filter((w) => w.ownerUid === gatewayUid(req)) : list });
});
app.post('/api/watchers', express.json(), async (req, res) => {
  try {
    const { inputDir, outputDir, recursive, suffix, watermarkId, presetId, groups, options, rename } = req.body || {};
    if (groups != null && !Array.isArray(groups)) return res.status(400).json({ error: 'groups 必须为数组' });
    // 显式覆盖值非法直接 400（监听是长期配置，存了个坏模板到处理时才失败更难排查）；
    // 默认值从 options/preset 里来（parseOptions 已规范化），preset 分支不再单独回填
    if (rename != null && rename !== '' && !normalizeRenameTemplate(rename)) {
      return res.status(400).json({ error: 'rename 模板无效：不能含路径分隔符或 ..，长度 ≤ 120' });
    }
    const ownerUid = fnos.isAvailable() ? gatewayUid(req) : 0;
    if (fnos.isAvailable() && !ownerUid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
    const ownedWatchers = fnos.isAvailable()
      ? watchers.list().filter((w) => w.ownerUid === ownerUid).length
      : watchers.list().length;
    if (watchers.list().length >= 64) return res.status(429).json({ error: '服务端监听数量已达上限（64）' });
    if (ownedWatchers >= 16) return res.status(429).json({ error: '监听数量已达上限（16）' });
    if (!inputDir || !path.isAbsolute(String(inputDir))) return res.status(400).json({ error: '监听目录需为绝对路径' });
    if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) return res.status(400).json({ error: `目录不存在：${inputDir}` });
    const inDir = path.resolve(inputDir);
    // 相对输出名锚定到监听目录（同 process 端点约定，避免落到服务进程 CWD）
    let outDir = outputDir && String(outputDir).trim() ? String(outputDir).trim() : loadConfig().outputDirName;
    if (!path.isAbsolute(outDir)) outDir = path.join(inDir, outDir);
    outDir = path.resolve(outDir);
    if (outDir === inDir) return res.status(400).json({ error: '输出目录不能与监听目录相同（防止水印图再次被处理）' });
    // 绑定方案：分组与选项整套装自方案（logo 原文件落盘在数据目录里），
    // 监听因此不依赖内存里的 watermarkId —— 服务重启后自己重新准备水印，不再转 paused
    let wGroups, normalizedOptions, effWatermarkId = watermarkId || null;
    if (presetId) {
      const preset = loadPresets()[presetId];
      if (!preset) return res.status(404).json({ error: '方案不存在或已删除' });
      if (fnos.isAvailable() && preset.ownerUid != null && preset.ownerUid !== ownerUid) {
        return res.status(404).json({ error: '方案不存在或已删除' });
      }
      try {
        wGroups = normalizeGroups(preset.data.groups, null); // logo 序号在 resolve 时按实际数量校验
      } catch (e) {
        return res.status(400).json({ error: `方案分组无效：${e.message}` });
      }
      normalizedOptions = parseOptions(preset.data.options);
      effWatermarkId = null;
    } else {
      // 监听的目标可能压根不是 logo：纯文字组（只写相机参数）不需要水印集，
      // 纯边框（options.frame）更是什么都不叠 —— 这两类都得放行，否则
      // 「只写参数 / 只加边框」在批量能跑、在监听里却被拒，行为割裂。
      const wantsLogo = Array.isArray(groups) && groups.some(groupNeedsLogoSet);
      const logoSet = watermarkId ? logoSets.get(watermarkId) : null;
      if (wantsLogo && !logoSet) return res.status(404).json({ error: '水印不存在或服务已重启，请先在页面重新准备' });
      wGroups = Array.isArray(groups) ? normalizeGroups(groups, logoSet?.logos.length ?? null) : [];
      for (const g of wGroups) {
        if (g.strava && (!g.strava.trackId || !stravaTracks.get(g.strava.trackId))) {
          return res.status(404).json({ error: 'Strava 运动轨迹不存在或服务已重启，请重新导入' });
        }
      }
      normalizedOptions = parseOptions(options);
      const usesLogoGroup = wGroups.some((g) => !g.text && !g.strava);
      const frameOnly = !wGroups.length && !!normalizedOptions.frame;
      const hasTarget = frameOnly ||
        (wGroups.length > 0 && !usesLogoGroup) ||
        (wGroups.length > 0 && usesLogoGroup && logoSet) ||
        (wGroups.length === 0 && watermarks.get(watermarkId));
      if (!hasTarget) return res.status(404).json({ error: '水印不存在或服务已重启，请先在页面重新准备' });
    }
    let ownerRoots = null;
    if (fnos.isAvailable()) {
      ownerRoots = await fnosRoots(ownerUid);
      await assertFnosPath(ownerUid, inDir, { roots: ownerRoots });
      await assertFnosPath(ownerUid, outDir, { write: true, roots: ownerRoots });
    }
    // 重命名模板：方案/请求 options 里的已随 parseOptions 规范化；请求体显式 rename 优先覆盖
    const effRename = rename != null && rename !== '' ? normalizeRenameTemplate(rename) : normalizedOptions.rename;
    const cfg = {
      inputDir: inDir, outputDir: outDir,
      recursive: !!recursive, overwrite: false,
      suffix: normalizeSuffix(suffix || '_wm'), watermarkId: effWatermarkId, presetId: presetId || null,
      rename: effRename || null,
      ownerUid: ownerUid || null,
      authorizedRoots: ownerRoots,
      groups: wGroups.length ? wGroups : null,
      options: normalizedOptions,
    };
    res.json(watchers.create(cfg));
  } catch (e) {
    console.error('[watchers]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});
app.delete('/api/watchers/:id', (req, res) => {
  const watcher = watchers.status(req.params.id);
  if (!watcher) return res.status(404).json({ error: '监听不存在' });
  if (fnos.isAvailable() && (!gatewayUid(req) || watcher.ownerUid !== gatewayUid(req))) return res.status(404).json({ error: '监听不存在' });
  return res.json({ ok: watchers.remove(req.params.id) });
});
app.post('/api/watchers/:id/rescan', (req, res) => {
  const watcher = watchers.status(req.params.id);
  if (!watcher) return res.status(404).json({ error: '监听不存在' });
  if (fnos.isAvailable() && (!gatewayUid(req) || watcher.ownerUid !== gatewayUid(req))) return res.status(404).json({ error: '监听不存在' });
  return res.json({ ok: watchers.rescan(req.params.id) });
});
app.get('/api/db/stats', (req, res) => res.json({ records: db.size }));

// 本地模式目录浏览（辅助选路径）
app.post('/api/browse', express.json(), async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dir = String(body.path || '').trim() || path.parse(process.cwd()).root;
    if (!path.isAbsolute(dir)) return res.status(400).json({ error: '请输入绝对路径' });
    if (fnos.isAvailable()) {
      const uid = gatewayUid(req);
      if (!uid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
      await assertFnosPath(uid, dir);
    }
    const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    const dirs = [], images = [];
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      if (d.isDirectory()) dirs.push(d.name);
      else if (WM_INPUT_EXTS.has(extOf(d.name)) && extOf(d.name) !== '.ai' && extOf(d.name) !== '.svg') images.push(d.name);
    }
    dirs.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    images.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    res.json({ path: dir, parent: path.dirname(dir), dirs: dirs.slice(0, 300), imageCount: images.length, images: images.slice(0, 50) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ---- 文案生成(历史截图 + 平台规则 + 视觉模型)----
// 密钥只存 DATA_DIR/llm.json,任何响应都不回传;配置写入仅在非 fnOS 本地模式开放,避免多用户互相覆盖
const uploadRef = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 22 * 1024 * 1024, files: 9, fields: 8, fieldSize: 256 * 1024 },
  defParamCharset: 'utf8',
});
function copyUid(req) {
  if (!fnos.isAvailable()) return 0;
  const uid = gatewayUid(req);
  if (!uid) throw httpError(403, '请求缺少 fnOS 网关注入的用户身份');
  return uid;
}
function copyVisible(entry, uid) {
  return !fnos.isAvailable() || entry.ownerUid == null || entry.ownerUid === uid;
}
function copyOwned(entry, uid) {
  return !fnos.isAvailable() || entry.ownerUid === uid;
}
function sendCopyError(res, e) {
  res.status(e.status || 500).json({ error: e.message });
}

app.get('/api/copy/platforms', (req, res) => res.json(copywriting.PLATFORMS));

app.get('/api/copy/config', (req, res) => res.json(copywriting.llmConfigPublic(DATA_DIR)));

app.put('/api/copy/config', express.json(), (req, res) => {
  if (fnos.isAvailable()) return res.status(403).json({ error: 'fnOS 版本请在部署配置中设置模型服务' });
  const b = req.body || {};
  const patch = {};
  if (typeof b.baseUrl === 'string') patch.baseUrl = b.baseUrl.trim().replace(/\/+$/, '');
  if (typeof b.model === 'string') patch.model = b.model.trim();
  if (typeof b.apiKey === 'string' && b.apiKey.trim()) patch.apiKey = b.apiKey.trim();
  if (b.clearKey === true) patch.apiKey = '';
  copywriting.saveLlmFile(DATA_DIR, patch);
  res.json(copywriting.llmConfigPublic(DATA_DIR));
});

app.get('/api/copy/models', async (req, res) => {
  try {
    copyUid(req);
    res.json(await copywriting.listVisionModels(copywriting.llmConfig(DATA_DIR)));
  } catch (e) { sendCopyError(res, e); }
});

app.get('/api/copy/refs', (req, res) => {
  try {
    const uid = copyUid(req);
    const store = copywriting.loadStore(DATA_DIR);
    res.json(Object.entries(store.refs)
      .filter(([, r]) => copyVisible(r, uid))
      .map(([id, r]) => ({ id, name: r.name, time: r.time }))
      .sort((a, b) => b.time - a.time));
  } catch (e) { sendCopyError(res, e); }
});

app.post('/api/copy/refs', uploadRef.single('file'), async (req, res) => {
  try {
    const uid = copyUid(req);
    if (!req.file) return res.status(400).json({ error: '缺少截图文件' });
    const thumb = await copywriting.makeThumb(req.file.buffer);
    const id = crypto.randomUUID();
    const name = String(req.body.name || req.file.originalname || '截图').trim().slice(0, 100) || '截图';
    fs.mkdirSync(copywriting.refDir(DATA_DIR), { recursive: true });
    fs.writeFileSync(copywriting.refFile(DATA_DIR, id), thumb);
    const store = copywriting.loadStore(DATA_DIR);
    store.refs[id] = { name, time: Date.now(), ownerUid: fnos.isAvailable() ? uid : null };
    copywriting.saveStore(DATA_DIR, store);
    res.json({ id, name, time: store.refs[id].time });
  } catch (e) { sendCopyError(res, e); }
});

app.get('/api/copy/refs/:id/file', (req, res) => {
  try {
    const uid = copyUid(req);
    const r = copywriting.loadStore(DATA_DIR).refs[req.params.id];
    if (!r || !copyVisible(r, uid)) return res.status(404).json({ error: '截图不存在' });
    const full = copywriting.refFile(DATA_DIR, req.params.id);
    if (!fs.existsSync(full)) return res.status(404).json({ error: '截图文件已丢失' });
    res.type('jpeg').sendFile(full);
  } catch (e) { sendCopyError(res, e); }
});

app.delete('/api/copy/refs/:id', (req, res) => {
  try {
    const uid = copyUid(req);
    const store = copywriting.loadStore(DATA_DIR);
    const r = store.refs[req.params.id];
    if (!r || !copyOwned(r, uid)) return res.status(404).json({ error: '截图不存在' });
    delete store.refs[req.params.id];
    copywriting.saveStore(DATA_DIR, store);
    fs.rmSync(copywriting.refFile(DATA_DIR, req.params.id), { force: true });
    res.json({ ok: true });
  } catch (e) { sendCopyError(res, e); }
});

app.post('/api/copy/generate', reserveCopySlot, uploadRef.array('image', 9), async (req, res) => {
  try {
    const uid = copyUid(req);
    if (!req.files || !req.files.length) return res.status(400).json({ error: '缺少待发布图片' });
    let body;
    try { body = JSON.parse(req.body.payload || '{}'); } catch { return res.status(400).json({ error: 'payload 不是合法 JSON' }); }
    const scene = String(body.scene || '').trim().slice(0, 1000);
    if (!scene) return res.status(400).json({ error: '请简单描述场景' });
    const refIds = Array.isArray(body.refIds) ? body.refIds.map(String).slice(0, copywriting.MAX_REFS_PER_GENERATE) : [];
    const store = copywriting.loadStore(DATA_DIR);
    const refImages = [];
    for (const id of refIds) {
      const r = store.refs[id];
      if (!r || !copyVisible(r, uid)) return res.status(404).json({ error: '截图不存在' });
      const full = copywriting.refFile(DATA_DIR, id);
      if (!fs.existsSync(full)) return res.status(404).json({ error: '截图文件已丢失,请重新上传' });
      refImages.push(fs.readFileSync(full));
    }
    const cfg = copywriting.llmConfig(DATA_DIR);
    const targetImages = [];
    for (const f of req.files) targetImages.push(await copywriting.makeThumb(f.buffer));
    const result = await copywriting.generateCopy({
      cfg,
      platformId: String(body.platform || ''),
      scene,
      model: String(body.model || cfg.model || ''),
      refImages,
      targetImages,
      // 修改意见（单次上下文）：previous 是上一版结果 JSON，feedback 是本次意见
      feedback: String(body.feedback || '').trim().slice(0, 500) || null,
      previous: String(body.previous || '').slice(0, 4000) || null,
    });
    res.json(result);
  } catch (e) { sendCopyError(res, e); }
});

// ---- 选图打分（评星 + 问题标记写 XMP sidecar，Lightroom 按星筛选）----
// 任务复用 /api/jobs/:id 轮询（job.kind='cull'）；sidecar 写在图片旁边，所以输入目录必须可写

// ---- 视频下载（yt-dlp）----
function downloadUid(req) {
  if (!fnos.isAvailable()) return null;
  const uid = gatewayUid(req);
  if (!uid) throw httpError(403, '请求缺少 fnOS 网关注入的用户身份');
  return uid;
}
function downloadVisible(job, uid) {
  return !fnos.isAvailable() || (!!job && job.ownerUid === uid);
}
app.get('/api/download/jobs', (req, res) => {
  try {
    const uid = downloadUid(req);
    const jobs = downloads.list(uid); // uid 为 null（本地模式）不过滤；fnOS 只列当前用户自己的记录
    res.json({ jobs, dir: downloads.dir, available: !!downloads.exe, galleryDl: !!downloads.gdlExe, hasCookies: !!downloads.cookies });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/download/start', express.json(), (req, res) => {
  try {
    const uid = downloadUid(req);
    const job = downloads.start(req.body && req.body.url, uid);
    res.json({ job });
  } catch (e) {
    res.status(e.message && e.message.includes('队列已满') ? 429 : 400).json({ error: e.message });
  }
});
app.post('/api/download/:id/cancel', express.json(), (req, res) => {
  try {
    const uid = downloadUid(req);
    const job = downloads.get(req.params.id);
    if (!downloadVisible(job, uid)) return res.status(404).json({ error: '任务不存在' });
    const ok = downloads.cancel(req.params.id);
    if (!ok) return res.status(400).json({ error: '任务不存在或已结束' });
    res.json({ ok: true });
  } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/download/:id/delete', express.json(), (req, res) => {
  try {
    const uid = downloadUid(req);
    const job = downloads.get(req.params.id);
    if (!downloadVisible(job, uid)) return res.status(404).json({ error: '任务不存在' });
    downloads.remove(req.params.id, !!(req.body && req.body.file));
    res.json({ ok: true });
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});
// 下载好的文件回给浏览器保存（fnOS 网关入口下没有原生「打开文件夹」，网页直接下）
app.get('/api/download/:id/file', (req, res) => {
  let uid;
  try { uid = downloadUid(req); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  const job = downloads.get(req.params.id);
  if (!downloadVisible(job, uid)) return res.status(404).json({ error: '文件不存在' });
  if (!job || !job.file) return res.status(404).json({ error: '文件不存在' });
  if (job.status !== 'done') return res.status(400).json({ error: '任务尚未完成' });
  if (!fs.existsSync(job.file)) return res.status(404).json({ error: '文件已被移动或删除' });
  if (job.isDir) return res.status(400).json({ error: '组图目录请用 /file/:name 逐个下载' });
  res.download(job.file, job.title || path.basename(job.file));
});
// 组图目录里的单个文件（name 是相对 job.file 的路径，防目录穿越）
app.get('/api/download/:id/file/:name', (req, res) => {
  let uid;
  try { uid = downloadUid(req); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  const job = downloads.get(req.params.id);
  if (!downloadVisible(job, uid)) return res.status(404).json({ error: '文件不存在' });
  if (!job || !job.file || !job.isDir) return res.status(404).json({ error: '文件不存在' });
  const rel = String(req.params.name || '');
  const full = path.resolve(job.file, rel);
  if (!full.startsWith(path.resolve(job.file) + path.sep)) return res.status(400).json({ error: '非法路径' });
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return res.status(404).json({ error: '文件不存在' });
  res.download(full, path.basename(full));
});

// 手动快速打星：列出目录里的图片与已有 sidecar 星级，配合缩略图端点渲染网格
app.get('/api/cull/list', async (req, res) => {
  try {
    const inputDir = String(req.query.dir || '').trim();
    if (!path.isAbsolute(inputDir)) return res.status(400).json({ error: '请输入绝对路径' });
    const fnosUid = fnos.isAvailable() ? gatewayUid(req) : 0;
    if (fnos.isAvailable() && !fnosUid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
    if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
      return res.status(400).json({ error: `目录不存在：${inputDir}` });
    }
    if (fnos.isAvailable()) await assertFnosPath(fnosUid, inputDir, { write: true });
    const files = await listImages(inputDir, { recursive: req.query.recursive === '1', skipDirs: new Set() });
    files.sort();
    const targetFiles = files.slice(0, 3000);
    const items = new Array(targetFiles.length);
    let nextIdx = 0;
    const concurrency = 16;
    const runners = Array.from({ length: Math.min(concurrency, targetFiles.length) }, async () => {
      while (true) {
        const i = nextIdx++;
        if (i >= targetFiles.length) break;
        const f = targetFiles[i];
        const x = await culling.readRatingAsync(f);
        items[i] = {
          file: f,
          name: path.basename(f),
          rating: x ? x.rating : 0,
          labels: x ? x.labels.filter((l) => !culling.FLAG_SET.has(l)) : [],
        };
      }
    });
    await Promise.all(runners);
    res.json({ files: items });
  } catch (e) {
    console.error('[cull/list]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// 缩略图：按需生成、磁盘缓存（路径+mtime+size 命中直接回文件），网格滚动加载不至于反复解码大图
const THUMB_DIR = path.join(os.tmpdir(), 'imgmark-cull-thumbs');
fs.mkdirSync(THUMB_DIR, { recursive: true });
app.get('/api/cull/thumb', async (req, res) => {
  try {
    const file = String(req.query.file || '');
    if (!path.isAbsolute(file) || !IMAGE_EXTS.has(extOf(file))) {
      return res.status(400).json({ error: '图片路径无效' });
    }
    const fnosUid = fnos.isAvailable() ? gatewayUid(req) : 0;
    if (fnos.isAvailable() && !fnosUid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
    if (!fs.existsSync(file)) return res.status(404).json({ error: '文件不存在' });
    if (fnos.isAvailable()) await assertFnosPath(fnosUid, file, { roots: null });

    const st = fs.statSync(file);
    // size=big 供全屏预览（1600px），默认 420px 供网格
    const edge = req.query.size === 'big' ? 1600 : 420;
    // 缓存 key 绑定 路径+尺寸+mtime+大小（打星只改 XMP，mtime 变了才重生成；原图被替换/重导出时自动失效）
    const key = crypto.createHash('sha1').update(`${file}|${edge}|${st.size}|${st.mtimeMs}`).digest('hex');
    const cache = path.join(THUMB_DIR, `${key}.jpg`);
    if (fs.existsSync(cache)) return res.type('jpeg').sendFile(cache);
    const thumb = await sharp(file, { limitInputPixels: 50_000_000 }).rotate()
      .resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: edge > 800 ? 85 : 78 }).toBuffer();
    fs.writeFile(cache, thumb, () => {});
    res.type('jpeg').send(thumb);
  } catch (e) {
    if (!res.headersSent) res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/cull', reserveProcessSlot, express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    const inputDir = String(body.inputDir || '').trim();
    if (!path.isAbsolute(inputDir)) return res.status(400).json({ error: '请输入绝对路径' });
    const fnosUid = fnos.isAvailable() ? gatewayUid(req) : 0;
    if (fnos.isAvailable() && !fnosUid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
    if (!fnos.isAvailable() && !fs.existsSync(inputDir)) {
      return res.status(400).json({ error: `目录不存在：${inputDir}` });
    }
    if (fnos.isAvailable()) await assertFnosPath(fnosUid, inputDir, { write: true });

    const jobId = crypto.randomUUID();
    const job = {
      id: jobId, kind: 'cull', status: 'running', mode: 'local', dirKind: 'local',
      inputDir, ownerUid: fnosUid || null,
      total: 0, done: 0, ok: 0, failed: 0, current: null, results: [], error: null,
      startedAt: Date.now(),
    };
    jobs.set(jobId, job);
    req.releaseProcessSlot();
    res.json({ jobId });

    const onProgress = (p) => {
      job.total = p.total; job.done = p.done; job.current = p.current || job.current;
      if (p.ok !== undefined) { if (p.ok) job.ok++; else job.failed++; }
    };
    try {
      const result = await culling.runCull({
        inputDir, recursive: !!body.recursive,
        writeXmp: body.writeXmp !== false,
        authorizeInput: fnosUid ? (file) => assertFnosPath(fnosUid, file, { write: true }) : undefined,
        onProgress,
      });
      Object.assign(job, {
        status: 'done',
        total: result.total, done: result.total, ok: result.ok, failed: result.failed,
        results: result.results.map((r) => ({ name: path.basename(r.input), input: r.input, rating: r.rating, flags: r.flags, xmp: r.xmp, ok: !r.error, error: r.error || null })),
        finishedAt: Date.now() });
    } catch (e) {
      Object.assign(job, { status: 'error', error: e.message, finishedAt: Date.now() });
    }
  } catch (e) {
    console.error('[cull]', e);
    if (!res.headersSent) res.status(e.status || 500).json({ error: e.message });
  }
});

// 手动改一张图的星级 / 关键词：读现有 sidecar 做底，合并后写回
app.post('/api/cull/set', express.json(), async (req, res) => {
  try {
    const body = req.body || {};
    const file = String(body.file || '').trim();
    if (!path.isAbsolute(file)) return res.status(400).json({ error: '请输入绝对路径' });
    if (!IMAGE_EXTS.has(extOf(file))) return res.status(400).json({ error: '不支持的图片格式' });
    const rating = Math.round(Number(body.rating));
    if (!(rating >= 0 && rating <= 5)) return res.status(400).json({ error: '星级须为 0-5' });
    const fnosUid = fnos.isAvailable() ? gatewayUid(req) : 0;
    if (fnos.isAvailable() && !fnosUid) return res.status(403).json({ error: '请求缺少 fnOS 网关注入的用户身份' });
    if (!fs.existsSync(file)) return res.status(404).json({ error: `文件不存在：${file}` });
    if (fnos.isAvailable()) await assertFnosPath(fnosUid, file, { write: true });

    const extra = (Array.isArray(body.labels) ? body.labels : [])
      .map((s) => String(s).trim().slice(0, 60)).filter(Boolean).slice(0, 12);
    // 手动改星保留之前评分写入的问题标记（「淘汰」除外，它跟着星级走）；用户额外关键词只增不删
    const existing = culling.readRating(file);
    const keepFlags = (existing ? existing.labels : []).filter((l) => culling.FLAG_SET.has(l) && l !== culling.FLAGS.reject);
    const resWrite = culling.writeRating(file, { rating, labels: [...keepFlags, ...extra] });
    res.json({ ok: true, embedded: !!resWrite.embedded, xmp: resWrite.xmp, rating: resWrite.rating });
  } catch (e) {
    console.error('[cull/set]', e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  let status = Number(err.status || err.statusCode) || 500;
  let message = err.message || '服务器内部错误';
  if (err.code && err.code.startsWith('LIMIT_')) {
    status = err.code === 'LIMIT_UNEXPECTED_FILE' ? 400 : 413;
    message = err.code === 'LIMIT_FILE_SIZE' ? '单个上传文件超过大小限制'
      : err.code === 'LIMIT_UNEXPECTED_FILE' ? '上传字段不符合接口要求'
      : '上传文件或表单字段数量超过限制';
  }
  else if (err.type === 'entity.too.large') { status = 413; message = '请求内容超过大小限制'; }
  else if (err instanceof SyntaxError && 'body' in err) { status = 400; message = '请求 JSON 格式无效'; }
  if (status >= 500) {
    console.error('[http]', err);
    message = '服务器内部错误';
  }
  res.status(status).json({ error: message });
});

/** 启动 HTTP 服务（Electron 桌面壳复用：require('./server').start({port})）
 *  SOCKET_PATH 环境变量非空时额外监听 Unix Socket（fnOS 统一网关模式，见官方 Native 示例） */
function start({ port = PORT, host = HOST, socketPath = process.env.SOCKET_PATH || '' } = {}) {
  return new Promise((resolve, reject) => {
    if (!['127.0.0.1', '::1', 'localhost'].includes(host) && process.env.IMGMARK_ALLOW_REMOTE !== '1') {
      return reject(new Error('服务没有鉴权；非回环监听需显式设置 IMGMARK_ALLOW_REMOTE=1'));
    }
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
      console.warn('[imgmark] 警告：HTTP 服务没有鉴权且绑定了非回环地址，请勿通过公网或不可信网络访问');
    }
    const srv = app.listen(port, host, () => {
      console.log(`[imgmark] 监听 http://${host}:${port}  (数据目录 ${DATA_DIR})`);
      console.log(`[imgmark] fnOS 开放 API: ${fnos.isAvailable() ? '可用' : '不可用（本地模式：本地路径 / 上传图片）'}`);
      // 相机参数水印要靠系统字体渲染文字。系统一个字体都没有时 libvips 不报错、
      // 只是画出空白 —— 不主动探一次的话，用户会以为"功能坏了"
      checkFontAvailable().then((r) => {
        if (!r.ok) console.warn(`[imgmark] 警告: ${r.reason}；相机参数水印会输出空白，请安装字体`);
      }).catch(() => {});
      if (socketPath) {
        try { fs.rmSync(socketPath, { force: true }); } catch {}
        try { fs.mkdirSync(path.dirname(socketPath), { recursive: true }); } catch {}
        // 网关 socket 只是额外通道：监听失败（路径/权限）告警即可，不能把整个服务进程带走
        const sockSrv = app.listen(socketPath, () => console.log(`[imgmark] 网关 socket: ${socketPath}`));
        sockSrv.on('error', (e) => console.warn(`[imgmark] 警告: 网关 socket 监听失败（${e.message}），HTTP 端口仍可用`));
      }
      resolve(srv);
    });
    srv.requestTimeout = 120_000;
    srv.headersTimeout = 65_000;
    srv.keepAliveTimeout = 5_000;
    srv.on('error', reject);
  });
}

if (require.main === module) {
  start().catch((e) => { console.error('[imgmark] 启动失败:', e.message); process.exit(1); });
  // fnOS stop / Ctrl+C：默认信号处理不触发 'exit'，显式 exit 让数据库在退出前刷盘
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
}

module.exports = { app, start, loadConfig };
