'use strict';
/**
 * Strava 运动水印端到端自测：
 *   1. FIT 二进制与 GPX 解析、赛段裁切统计、9 套版式 @napi-rs/canvas 渲染与亮度自适应反色
 *   2. HTTP 接口：/api/strava/meta、/parse、/stats、模拟 Strava Panel 代理拉取与导入
 *   3. 样式预览（含 autoColor 双预览）、单张导出 /api/render、批量出图 /api/process、方案持久化与恢复、监听绑定方案
 *
 * 用法：node scripts/strava-smoke.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const sharp = require('sharp');

let pass = 0;
const ok = (name, fn) => { fn(); console.log(`  ✓ ${name}`); pass++; };
const eq = (a, b, msg) => assert.strictEqual(a, b, `${msg || ''}\n  实际: ${JSON.stringify(a)}\n  期望: ${JSON.stringify(b)}`);

const PORT = 28370 + (process.pid % 200);
const PANEL_PORT = PORT + 250;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'imgmark-strava-'));
process.env.IMGMARK_DATA_DIR = path.join(TMP, 'data');
process.env.PORT = String(PORT);

const FIT = require('../src/core/fit');
const Sticker = require('../src/core/sticker');
const strava = require('../src/core/strava');
const { start } = require('../src/server.js');

function makeSampleFit() {
  const SEMI = Math.pow(2, 31) / 180;
  const recFields = [
    { num: 253, size: 4, base: 6 },
    { num: 0, size: 4, base: 5 },
    { num: 1, size: 4, base: 5 },
    { num: 2, size: 2, base: 4 },
    { num: 3, size: 1, base: 2 },
    { num: 4, size: 1, base: 2 },
    { num: 5, size: 4, base: 6 },
    { num: 6, size: 2, base: 4 },
    { num: 7, size: 2, base: 4 },
  ];
  const sessFields = [{ num: 253, size: 4, base: 6 }, { num: 5, size: 1, base: 0 }, { num: 11, size: 2, base: 4 }];
  const fidFields = [{ num: 0, size: 1, base: 0 }, { num: 1, size: 2, base: 4 }, { num: 2, size: 2, base: 4 }, { num: 4, size: 4, base: 6 }];
  const baseTs = 1165000000;
  const recs = [
    { ts: baseTs + 0,  lat: 30.65, lon: 104.06, ele: 500, distM: 0,    spd: 7.5, pw: 210, hr: 142, cad: 88 },
    { ts: baseTs + 30, lat: 30.66, lon: 104.07, ele: 525, distM: 500,  spd: 8.0, pw: 240, hr: 152, cad: 90 },
    { ts: baseTs + 60, lat: 30.67, lon: 104.08, ele: 560, distM: 1200, spd: 8.5, pw: 265, hr: 160, cad: 92 },
    { ts: baseTs + 90, lat: 30.68, lon: 104.07, ele: 540, distM: 2000, spd: 9.0, pw: 230, hr: 155, cad: 91 },
  ];
  const msgs = [
    { type: 'def', local: 0, global: 0, fields: fidFields },
    { type: 'data', local: 0, global: 0, fields: fidFields, data: { 0: 4, 1: 1, 2: 1000, 4: baseTs } },
    { type: 'def', local: 1, global: 20, fields: recFields },
    ...recs.map((r) => ({
      type: 'data', local: 1, global: 20, fields: recFields,
      data: {
        253: r.ts,
        0: Math.round(r.lat * SEMI),
        1: Math.round(r.lon * SEMI),
        2: Math.round((r.ele + 500) * 5),
        3: r.hr, cad: r.cad, 4: r.cad,
        5: Math.round(r.distM * 100),
        6: Math.round(r.spd * 1000),
        7: r.pw,
      },
    })),
    { type: 'def', local: 2, global: 18, fields: sessFields },
    { type: 'data', local: 2, global: 18, fields: sessFields, data: { 253: baseTs + 90, 5: 2, 11: 320 } },
  ];
  FIT.tagDefs({ messages: msgs });
  return Buffer.from(FIT.serialize(msgs));
}

const SAMPLE_GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1"><trk><name>成都天府绿道晨骑</name><type>cycling</type><trkseg>
  <trkpt lat="30.5500" lon="104.0600"><ele>490</ele><time>2026-11-20T08:00:00Z</time><extensions><power>210</power><hr>140</hr><cad>88</cad></extensions></trkpt>
  <trkpt lat="30.5600" lon="104.0700"><ele>515</ele><time>2026-11-20T08:03:00Z</time><extensions><power>245</power><hr>155</hr><cad>92</cad></extensions></trkpt>
  <trkpt lat="30.5700" lon="104.0800"><ele>540</ele><time>2026-11-20T08:06:00Z</time><extensions><power>260</power><hr>162</hr><cad>90</cad></extensions></trkpt>
</trkseg></trk>
<wpt lat="30.5600" lon="104.0700"><name>CP1 锦城湖</name><ele>515</ele></wpt>
</gpx>`;

function reqJson(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: urlPath, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, buf, text: buf.toString('utf8') });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  console.log('\n[1] Strava 内核解析与 17 套版式 / 14 套字体渲染');
  {
    const fitBuf = makeSampleFit();
    const fitTrack = strava.parseTrackBuffer(fitBuf, 'morning.fit');
    ok('FIT 解析保留全部点位与功率/心率/踏频', () => {
      eq(fitTrack.kind, 'fit');
      eq(fitTrack.pts.length, 4);
      assert(fitTrack.hasPower && fitTrack.hasHr && fitTrack.hasCad);
    });
    const gpxTrack = strava.parseTrackBuffer(Buffer.from(SAMPLE_GPX, 'utf8'), 'greenway.gpx');
    ok('GPX 解析标题、CP 点与传感器扩展', () => {
      eq(gpxTrack.title, '成都天府绿道晨骑');
      eq(gpxTrack.cps.length, 1);
      assert(gpxTrack.hasPower && gpxTrack.hasHr);
    });
    for (const p of Sticker.PRESETS) {
      const spec = strava.normStravaSpec({ preset: p.id, routeColor: 'elev', scale: 1 });
      const { wmBuffer, wmAltBuffer } = await strava.renderStravaWatermark(gpxTrack, spec, { autoColor: true });
      const meta = await sharp(wmBuffer).metadata();
      ok(`版式 ${p.id} 渲染为透明 PNG 且生成反色变体`, () => {
        eq(meta.format, 'png');
        assert(meta.width > 40 && meta.height > 40);
        assert(Buffer.isBuffer(wmAltBuffer) && wmAltBuffer.length > 100);
      });
    }
    for (const f of Sticker.FONTS) {
      const spec = strava.normStravaSpec({ preset: 'frostedCard', font: f.id, scale: 1 });
      const { wmBuffer } = await strava.renderStravaWatermark(gpxTrack, spec, { autoColor: false });
      const meta = await sharp(wmBuffer).metadata();
      ok(`字体 ${f.id} (${f.zh}) 服务端 @napi-rs/canvas 渲染正常`, () => {
        eq(meta.format, 'png');
        assert(meta.width > 40 && meta.height > 40);
      });
    }
  }

  // 启动模拟 Strava Panel 服务（校验 /api/bootstrap + Bearer token + /api/activities + /api/sticker/activity）
  const mockToken = 'mock-panel-token-xyz';
  const mockPanel = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${PANEL_PORT}`);
    if (u.pathname === '/api/bootstrap') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ api_token: mockToken, configured: true, version: 'mock' }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${mockToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (u.pathname === '/api/activities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        activities: [{
          id: 987654,
          name: '龙泉山爬坡拉练',
          type: 'Ride',
          distance: 42600,
          moving_time: 5400,
          elapsed_time: 5700,
          total_elevation_gain: 820,
          average_speed: 7.89,
          average_watts: 235,
          average_heartrate: 158,
          start_date_local: '2026-11-30T07:30:00Z',
        }],
        count: 1,
      }));
      return;
    }
    if (u.pathname === '/api/sticker/activity' && u.searchParams.get('id') === '987654') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        activity: {
          id: 987654,
          name: '龙泉山爬坡拉练',
          type: 'Ride',
          distance: 42600,
          moving_time: 5400,
          elapsed_time: 5700,
          total_elevation_gain: 820,
          average_speed: 7.89,
          average_watts: 235,
          average_heartrate: 158,
          start_date_local: '2026-11-30T07:30:00Z',
        },
        streams: {
          latlng: { data: [[30.56, 104.25], [30.57, 104.26], [30.58, 104.27]] },
          altitude: { data: [520, 680, 910] },
          time: { data: [0, 1800, 3600] },
          distance: { data: [0, 15000, 32000] },
          watts: { data: [220, 245, 250] },
          heartrate: { data: [148, 160, 166] },
        },
        dbStats: { year: '2026', month: '2026-11', yearKm: 3210.5, yearCount: 52, monthKm: 412.8 },
      }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => mockPanel.listen(PANEL_PORT, '127.0.0.1', r));
  const srv = await start({ port: PORT, host: '127.0.0.1' });

  const inDir = path.join(TMP, 'photos');
  fs.mkdirSync(inDir, { recursive: true });
  const photoPath = path.join(inDir, 'ride-photo.jpg');
  const photoBuf = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#1e293b' } }).jpeg({ quality: 90 }).toBuffer();
  fs.writeFileSync(photoPath, photoBuf);

  try {
    console.log('\n[2] HTTP 解析、Strava Panel 拉取与赛段重算');
    const metaRes = await reqJson('GET', '/api/strava/meta');
    ok('GET /api/strava/meta 返回版式与品牌列表', () => {
      eq(metaRes.status, 200);
      eq(metaRes.json.presets.length, 17);
      eq(metaRes.json.fonts.length, 14);
      eq(metaRes.json.brandStyles.length, 5);
    });

    const fdFit = new FormData();
    fdFit.append('file', new Blob([makeSampleFit()]), 'sample.fit');
    const parseFitRes = await fetch(`http://127.0.0.1:${PORT}/api/strava/parse`, { method: 'POST', body: fdFit });
    const parsedFit = await parseFitRes.json();
    ok('POST /api/strava/parse 解析 FIT 文件并返回 trackId', () => {
      eq(parseFitRes.status, 200);
      assert(parsedFit.trackId);
      eq(parsedFit.kind, 'fit');
    });

    const statsCrop = await reqJson('POST', '/api/strava/stats', { trackId: parsedFit.trackId, i0: 1, i1: 3 });
    ok('POST /api/strava/stats 按裁切区间重算里程', () => {
      eq(statsCrop.status, 200);
      assert(statsCrop.json.stats.distanceKm < parsedFit.fullStats.distanceKm);
    });

    const actList = await reqJson('POST', '/api/strava/panel/activities', { baseUrl: `http://127.0.0.1:${PANEL_PORT}` });
    ok('POST /api/strava/panel/activities 自动握手并拉取活动列表', () => {
      eq(actList.status, 200);
      eq(actList.json.activities[0].id, 987654);
    });

    const imported = await reqJson('POST', '/api/strava/panel/import', { baseUrl: `http://127.0.0.1:${PANEL_PORT}`, activityId: 987654 });
    ok('POST /api/strava/panel/import 导入活动与 Streams（含年度统计）', () => {
      eq(imported.status, 200);
      assert(imported.json.trackId);
      assert(imported.json.availableMetrics.some((m) => m.key === 'yearTotalKm'));
    });

    console.log('\n[3] 样式预览、单图导出、批量出图、方案持久化与监听');
    const stravaGroup = {
      strava: {
        enabled: true,
        trackId: imported.json.trackId,
        preset: 'split',
        brandStyle: 'strava-orange',
        font: 'sans',
        routeColor: '#fc4c02',
        textTheme: 'light',
        metrics: ['distance', 'speedOrPace', 'time', 'elevGain', 'avgPower', 'yearTotalKm'],
      },
      position: 'se',
      sizePct: 35,
      marginPct: 3,
      opacity: 95,
      autoColor: true,
    };

    const pvRes = await reqJson('POST', '/api/preview', { orient: 'landscape', options: { autoColor: true, sizeBase: 'long' }, groups: [stravaGroup] });
    ok('POST /api/preview 输出亮/暗双示例图', () => {
      eq(pvRes.status, 200, pvRes.text);
      assert(String(pvRes.json.preview || '').startsWith('data:image/'));
      assert(String(pvRes.json.previewAuto || '').startsWith('data:image/'));
    });

    const fdRender = new FormData();
    fdRender.append('file', new Blob([photoBuf], { type: 'image/jpeg' }), 'ride-photo.jpg');
    fdRender.append('payload', JSON.stringify({ groups: [stravaGroup], options: { format: 'jpeg', quality: 92, sizeBase: 'long', autoColor: true } }));
    const renderRes = await fetch(`http://127.0.0.1:${PORT}/api/render`, { method: 'POST', body: fdRender });
    const renderBuf = Buffer.from(await renderRes.arrayBuffer());
    const renderMeta = await sharp(renderBuf).metadata();
    ok('POST /api/render 单图合成返回成图且画面已叠加水印', () => {
      eq(renderRes.status, 200);
      eq(renderMeta.width, 1200);
      eq(renderMeta.height, 800);
      assert(!renderBuf.equals(photoBuf), '成图字节应与原图不同');
    });

    const outDir = path.join(TMP, 'out-batch');
    const procRes = await reqJson('POST', '/api/process', {
      mode: 'local', inputDir: inDir, outputDir: outDir,
      options: { format: 'auto', quality: 90, sizeBase: 'long', autoColor: true },
      groups: [stravaGroup],
    });
    eq(procRes.status, 200, procRes.text);
    let job = null;
    for (let i = 0; i < 60; i++) {
      const jr = await reqJson('GET', `/api/jobs/${procRes.json.jobId}`);
      if (jr.json && jr.json.status !== 'running') { job = jr.json; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    ok('POST /api/process 批量出图完成', () => {
      assert(job && job.status === 'done');
      eq(job.ok, 1);
      assert(fs.existsSync(job.results[0].output));
    });

    const fdPreset = new FormData();
    fdPreset.append('payload', JSON.stringify({ name: '成都骑行贴图方案', groups: [stravaGroup], options: { format: 'auto', sizeBase: 'long', autoColor: true } }));
    const presetSave = await fetch(`http://127.0.0.1:${PORT}/api/presets`, { method: 'POST', body: fdPreset });
    const savedPreset = await presetSave.json();
    ok('POST /api/presets 无需 logo 即可持久化 Strava 方案与轨迹', () => {
      eq(presetSave.status, 200);
      assert(savedPreset.id);
      assert(savedPreset.summary.tags.some((t) => t.k === 'strava'));
    });

    const restoreRes = await reqJson('POST', `/api/presets/${encodeURIComponent(savedPreset.id)}/strava`, {});
    ok('POST /api/presets/:id/strava 可从落盘恢复 Strava 轨迹', () => {
      eq(restoreRes.status, 200);
      eq(restoreRes.json.tracks.length, 1);
      assert(restoreRes.json.tracks[0].trackId);
    });

    const watchOut = path.join(TMP, 'out-watch');
    const watchRes = await reqJson('POST', '/api/watchers', {
      inputDir: inDir, outputDir: watchOut, presetId: savedPreset.id,
    });
    ok('POST /api/watchers 可绑定 Strava 方案创建监听', () => {
      eq(watchRes.status, 200, watchRes.text);
      eq(watchRes.json.status, 'watching');
    });
    await reqJson('DELETE', `/api/watchers/${watchRes.json.id}`);
  } finally {
    srv.close();
    mockPanel.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(`\n全部通过（${pass} 项）\n`);
  process.exit(0);
})().catch((e) => {
  console.error('\n✗ 失败：', e && e.stack || e);
  process.exit(1);
});
