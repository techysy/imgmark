'use strict';
/**
 * Strava 运动水印核心模块：
 *   1. FIT / GPX 文件解析与 Strava Panel 活动拉取（/api/bootstrap + /api/activities + /api/sticker/activity）
 *   2. 轨迹状态摘要与区间重算（避免向前端传输数万点原始数组）
 *   3. 基于 @napi-rs/canvas + sharp 的透明贴图 PNG 渲染（与贴图内核 100% 一致），供预览/单图/批量/监听复用
 */
const { createCanvas } = require('@napi-rs/canvas');
const sharp = require('sharp');
const FIT = require('./fit');
const GPX = require('./gpx');
const Sticker = require('./sticker');

const PRESET_IDS = new Set(Sticker.PRESETS.map((p) => p.id));
const BRAND_IDS = new Set(Sticker.BRAND_STYLES.map((b) => b.id));
const FONT_IDS = new Set(Sticker.FONTS.map((f) => f.id));
const COLOR_IDS = new Set(Sticker.COLORS.map((c) => c.id));
const THEME_IDS = new Set(['light', 'dark', 'glass']);
const ASPECT_IDS = new Set(['auto', 'portrait', 'r34', 'r45', 'square', 'landscape']);
const UNIT_IDS = new Set(['metric', 'imperial']);
const SPEED_MODE_IDS = new Set(['auto', 'speed', 'pace']);
const ALL_METRIC_KEYS = [
  'distance', 'speedOrPace', 'speed', 'pace', 'time', 'elapsed', 'elevGain',
  'avgPower', 'avgHr', 'avgCadence', 'avgGrade', 'maxEle', 'calories',
  'co2Saved', 'yearTotalKm', 'yearCount', 'monthTotalKm',
];
const METRIC_KEY_SET = new Set(ALL_METRIC_KEYS);
const DEFAULT_METRICS = ['distance', 'speedOrPace', 'time', 'elevGain', 'avgPower', 'avgHr'];

const clampNum = (v, min, max) => Math.max(min, Math.min(max, v));
const numOr = (v, def) => { const n = Number(v); return Number.isFinite(n) ? n : def; };

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---- Strava Panel 客户端 ----
const panelTokenCache = new Map(); // baseUrl -> { token, ts }
const TOKEN_TTL_MS = 10 * 60 * 1000;

function normalizePanelBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw httpError(400, '请填写 Strava Panel 服务地址');
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
  } catch {
    throw httpError(400, 'Strava Panel 服务地址格式无效');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw httpError(400, 'Strava Panel 服务地址仅支持 http / https');
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { ok: res.ok, status: res.status, json, text };
  } catch (e) {
    if (e && e.name === 'AbortError') throw httpError(504, `连接 Strava Panel 超时（>${Math.round(timeoutMs / 1000)}s）：${url}`);
    throw httpError(502, `无法连接 Strava Panel（${url}）：${e.message || e}`);
  } finally {
    clearTimeout(timer);
  }
}

async function resolvePanelToken(baseUrl, explicitToken, forceRefresh = false) {
  const manual = String(explicitToken || '').trim();
  if (manual) return manual;
  const cached = panelTokenCache.get(baseUrl);
  if (!forceRefresh && cached && Date.now() - cached.ts < TOKEN_TTL_MS) return cached.token;
  const r = await fetchJsonWithTimeout(`${baseUrl}/api/bootstrap`, {}, 10000);
  if (!r.ok || !r.json || !r.json.api_token) {
    throw httpError(r.status || 502, (r.json && r.json.error) || '未能从 Strava Panel 获取访问令牌（/api/bootstrap），可尝试手动填写 API Token');
  }
  panelTokenCache.set(baseUrl, { token: r.json.api_token, ts: Date.now() });
  return r.json.api_token;
}

async function panelGet(baseUrl, pathAndQuery, explicitToken) {
  let token = await resolvePanelToken(baseUrl, explicitToken, false);
  let r = await fetchJsonWithTimeout(`${baseUrl}${pathAndQuery}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (r.status === 401 && !String(explicitToken || '').trim()) {
    token = await resolvePanelToken(baseUrl, '', true);
    r = await fetchJsonWithTimeout(`${baseUrl}${pathAndQuery}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }
  if (!r.ok) {
    throw httpError(r.status === 401 ? 401 : (r.status || 502),
      (r.json && r.json.error) || `Strava Panel 请求失败（HTTP ${r.status}）`);
  }
  if (!r.json || typeof r.json !== 'object') {
    throw httpError(502, 'Strava Panel 返回了非 JSON 数据');
  }
  return r.json;
}

async function fetchPanelActivities(rawBaseUrl, { token = '', search = '', type = '', limit = 40 } = {}) {
  const baseUrl = normalizePanelBaseUrl(rawBaseUrl);
  const qs = new URLSearchParams();
  qs.set('limit', String(clampNum(Math.round(numOr(limit, 40)), 1, 200)));
  if (String(search || '').trim()) qs.set('search', String(search).trim());
  if (String(type || '').trim()) qs.set('type', String(type).trim());
  return panelGet(baseUrl, `/api/activities?${qs.toString()}`, token);
}

async function fetchPanelActivity(rawBaseUrl, activityId, { token = '' } = {}) {
  const baseUrl = normalizePanelBaseUrl(rawBaseUrl);
  const id = Number(activityId);
  if (!Number.isFinite(id) || id <= 0) throw httpError(400, '无效的活动 ID');
  return panelGet(baseUrl, `/api/sticker/activity?id=${encodeURIComponent(id)}`, token);
}

// ---- 轨迹解析与摘要 ----
function parseTrackBuffer(buffer, filename) {
  const name = String(filename || '');
  if (/\.fit$/i.test(name)) {
    return Sticker.parseFitTrack(new Uint8Array(buffer), name, FIT);
  }
  if (/\.gpx$/i.test(name)) {
    return Sticker.parseGpxTrack(Buffer.from(buffer).toString('utf8'), name, GPX);
  }
  throw httpError(400, '仅支持 .fit 或 .gpx 轨迹文件');
}

function parsePanelPayload(payload) {
  return Sticker.parseDbActivity(payload);
}

function computeTrackStats(track, rawI0 = 0, rawI1 = null, disabledCps = null) {
  const pts = (track && track.pts) || [];
  if (!pts.length) return Sticker.computeStats(track, 0, 0);
  const i0 = clampNum(Math.floor(numOr(rawI0, 0)), 0, Math.max(0, pts.length - 1));
  const i1 = clampNum(rawI1 == null ? pts.length - 1 : Math.floor(numOr(rawI1, pts.length - 1)), i0, Math.max(0, pts.length - 1));
  let effTrack = track;
  if (Array.isArray(disabledCps) && disabledCps.length && Array.isArray(track.cps) && track.cps.length) {
    const dis = new Set(disabledCps);
    effTrack = { ...track, cps: track.cps.map((cp) => ({ ...cp, enabled: !dis.has(cp.id) && cp.enabled !== false })) };
  }
  return Sticker.computeStats(effTrack, i0, i1);
}

function compactStats(st) {
  if (!st) return null;
  const { segments: _s, profile: _p, ...rest } = st;
  return {
    ...rest,
    segmentCount: Array.isArray(st.segments) ? st.segments.length : 0,
    cpCount: Array.isArray(st.cps) ? st.cps.length : 0,
  };
}

function buildMiniProfile(pts, maxPts = 200) {
  if (!Array.isArray(pts) || pts.length < 2) return [];
  const eles = [];
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].ele != null && Number.isFinite(pts[i].ele)) eles.push({ idx: i, ele: Math.round(pts[i].ele * 10) / 10 });
  }
  if (eles.length < 2) return [];
  if (eles.length <= maxPts) return eles;
  const out = [];
  for (let k = 0; k < maxPts; k++) {
    out.push(eles[Math.round((k * (eles.length - 1)) / (maxPts - 1))]);
  }
  return out;
}

function listAvailableMetrics(track, stats, { unit = 'metric', speedMode = 'auto', lang = 'zh' } = {}) {
  const isFoot = track.sport === 'running' || track.sport === 'walking' || track.sport === 'hiking';
  const speedKey = speedMode === 'pace' ? 'pace' : (speedMode === 'speed' ? 'speed' : (isFoot ? 'pace' : 'speed'));
  const keys = ['distance', speedKey, 'time', 'elapsed', 'elevGain', 'avgPower', 'avgHr', 'avgCadence', 'avgGrade', 'maxEle', 'calories', 'co2Saved', 'yearTotalKm', 'yearCount', 'monthTotalKm'];
  const out = [];
  for (const k of keys) {
    const val = Sticker.formatMetric(k, stats, { unit, lang, sport: track.sport });
    if (!val) continue;
    out.push({ key: k === speedKey ? 'speedOrPace' : k, actualKey: k, label: val.label, text: val.text });
  }
  return out;
}

function summarizeTrack(track, trackId, opts = {}) {
  const stats = computeTrackStats(track, opts.i0, opts.i1, opts.disabledCps);
  const fullStats = computeTrackStats(track, 0, Math.max(0, (track.pts || []).length - 1));
  return {
    trackId,
    kind: track.kind,
    name: track.name,
    title: track.title,
    sport: track.sport,
    activityId: track.activityId || null,
    pointCount: (track.pts || []).length,
    hasGps: !!track.hasGps,
    hasEle: !!track.hasEle,
    hasTime: !!track.hasTime,
    hasPower: !!track.hasPower,
    hasHr: !!track.hasHr,
    hasCad: !!track.hasCad,
    hasSpeed: !!track.hasSpeed,
    cps: (track.cps || []).map((c) => ({ id: c.id, idx: c.idx, name: c.name, type: c.type, enabled: c.enabled !== false })),
    miniProfile: buildMiniProfile(track.pts || []),
    fullStats: compactStats(fullStats),
    stats: compactStats(stats),
    availableMetrics: listAvailableMetrics(track, stats, opts),
  };
}

// ---- 配置规范化 ----
function normStravaSpec(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled === false) return null;
  const trackId = typeof raw.trackId === 'string' && raw.trackId.trim() ? raw.trackId.trim().slice(0, 128) : null;
  const stravaFile = typeof raw.stravaFile === 'string' && /^strava-track-\d+\.json$/.test(raw.stravaFile) ? raw.stravaFile : null;
  const preset = PRESET_IDS.has(raw.preset) ? raw.preset : 'classic';
  const brandStyle = BRAND_IDS.has(raw.brandStyle) ? raw.brandStyle : 'strava-orange';
  const font = FONT_IDS.has(raw.font) ? raw.font : 'sans';
  const routeColor = (COLOR_IDS.has(raw.routeColor) || /^#[0-9a-f]{6}$/i.test(raw.routeColor || '')) ? raw.routeColor : '#fc4c02';
  const textTheme = THEME_IDS.has(raw.textTheme) ? raw.textTheme : 'light';
  const aspect = ASPECT_IDS.has(raw.aspect) ? raw.aspect : 'auto';
  const scale = clampNum(Math.round(numOr(raw.scale, 2)), 1, 3);
  const lineWidth = clampNum(numOr(raw.lineWidth, 7), 1, 20);
  const unit = UNIT_IDS.has(raw.unit) ? raw.unit : 'metric';
  const speedMode = SPEED_MODE_IDS.has(raw.speedMode) ? raw.speedMode : 'auto';
  const metrics = Array.isArray(raw.metrics)
    ? [...new Set(raw.metrics.filter((m) => METRIC_KEY_SET.has(m)))].slice(0, 16)
    : DEFAULT_METRICS.slice();
  const i0 = raw.i0 != null && Number.isFinite(Number(raw.i0)) ? Math.max(0, Math.floor(Number(raw.i0))) : null;
  const i1 = raw.i1 != null && Number.isFinite(Number(raw.i1)) ? Math.max(0, Math.floor(Number(raw.i1))) : null;
  const disabledCps = Array.isArray(raw.disabledCps)
    ? raw.disabledCps.map((s) => String(s)).slice(0, 200)
    : [];
  const sourceMeta = raw.sourceMeta && typeof raw.sourceMeta === 'object' ? {
    kind: String(raw.sourceMeta.kind || '').slice(0, 16),
    name: String(raw.sourceMeta.name || '').slice(0, 120),
    title: String(raw.sourceMeta.title || '').slice(0, 80),
    distanceKm: Number.isFinite(Number(raw.sourceMeta.distanceKm)) ? Math.round(Number(raw.sourceMeta.distanceKm) * 100) / 100 : null,
  } : null;

  return {
    enabled: true,
    trackId,
    stravaFile,
    sourceMeta,
    preset,
    brandStyle,
    font,
    routeColor,
    textTheme,
    aspect,
    scale,
    lineWidth,
    unit,
    speedMode,
    showRoute: raw.showRoute !== false,
    showStart: raw.showStart !== false,
    showEnd: raw.showEnd !== false,
    showDate: raw.showDate === true,
    showCps: raw.showCps !== false,
    title: raw.title != null ? String(raw.title).slice(0, 80) : null,
    metrics,
    i0,
    i1,
    disabledCps,
    routeScale: clampNum(numOr(raw.routeScale, 1), 0.4, 2.0),
    routeX: clampNum(Math.round(numOr(raw.routeX, 0)), -450, 450),
    routeY: clampNum(Math.round(numOr(raw.routeY, 0)), -450, 450),
    textScale: clampNum(numOr(raw.textScale, 1), 0.5, 1.8),
    textX: clampNum(Math.round(numOr(raw.textX, 0)), -450, 450),
    textY: clampNum(Math.round(numOr(raw.textY, 0)), -450, 450),
  };
}

// ---- 透明贴图 PNG 渲染（@napi-rs/canvas + sharp 裁边）----
async function trimTransparentEdges(pngBuf, threshold = 2, pad = 12) {
  const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * channels + 3] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null; // 全透明空画布
  const left = Math.max(0, minX - pad);
  const top = Math.max(0, minY - pad);
  const right = Math.min(width, maxX + 1 + pad);
  const bottom = Math.min(height, maxY + 1 + pad);
  if (left === 0 && top === 0 && right === width && bottom === height) return pngBuf;
  return sharp(pngBuf).extract({ left, top, width: right - left, height: bottom - top }).png().toBuffer();
}

async function renderStickerBuffer(track, spec, { trim = true } = {}) {
  const stats = computeTrackStats(track, spec.i0, spec.i1, spec.disabledCps);
  const canvas = createCanvas(10, 10);
  Sticker.renderCanvas(canvas, track, stats, {
    ...spec,
    lang: 'zh',
  });
  const png = canvas.toBuffer('image/png');
  return trim ? trimTransparentEdges(png) : png;
}

/**
 * 为合成管线渲染 Strava 贴图（主图 + 可选自适应反色变体）。
 * 亮度自适应时，亮底切换 dark 主题、暗底切换 light 主题；glass 主题自带半透明底板不翻转。
 */
async function renderStravaWatermark(track, spec, { autoColor = false } = {}) {
  if (!track) throw httpError(404, 'Strava 轨迹数据不存在或已过期');
  const wmBuffer = await renderStickerBuffer(track, spec);
  if (!wmBuffer) return { wmBuffer: null, wmAltBuffer: null };
  let wmAltBuffer = null;
  if (autoColor && spec.textTheme !== 'glass') {
    const altTheme = spec.textTheme === 'dark' ? 'light' : 'dark';
    wmAltBuffer = await renderStickerBuffer(track, { ...spec, textTheme: altTheme });
  }
  return { wmBuffer, wmAltBuffer };
}

function getStravaMeta() {
  return {
    presets: Sticker.PRESETS,
    brandStyles: Sticker.BRAND_STYLES,
    fonts: Sticker.FONTS,
    colors: Sticker.COLORS,
    metricMeta: Sticker.METRIC_META,
    defaultMetrics: DEFAULT_METRICS,
  };
}

module.exports = {
  normalizePanelBaseUrl,
  fetchPanelActivities,
  fetchPanelActivity,
  parseTrackBuffer,
  parsePanelPayload,
  computeTrackStats,
  summarizeTrack,
  normStravaSpec,
  renderStickerBuffer,
  renderStravaWatermark,
  getStravaMeta,
  DEFAULT_METRICS,
};
