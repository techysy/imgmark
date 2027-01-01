'use strict';
/**
 * 下载管理器冒烟测试（core/downloader.js，不依赖 yt-dlp / 网络）。
 * 覆盖：记录上限保留最新 50 条、多用户过滤先于截断、组图目录删除、jobs.json 原子写、
 * 组图产物清单缓存、启动失败时保留「无法启动」错误信息。
 * 用法：node scripts/download-smoke.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DownloadManager } = require('../src/core/downloader');

const pass = [];
const fail = [];
const t = async (name, fn) => {
  try { await fn(); pass.push(name); console.log(`  ✓ ${name}`); }
  catch (e) { fail.push(`${name} :: ${e.message}`); console.log(`  ✗ ${name}\n      ${e.message}`); }
};
const mk = (id, extra = {}) => ({ id, url: `https://example.com/${id}`, status: 'done', createdAt: new Date().toISOString(), ...extra });
const fresh = () => new DownloadManager(fs.mkdtempSync(path.join(os.tmpdir(), 'imgmark-dl-')));

(async () => {
  console.log('\n下载管理器');

  await t('超过 50 条记录时保留最新 50 条（旧实现保留最早的 50 条，新任务会从列表消失）', () => {
    const dm = fresh();
    for (let i = 0; i < 55; i++) dm.jobs.set('job' + i, mk('job' + i));
    const ids = dm.list().map((j) => j.id);
    assert.strictEqual(ids.length, 50);
    assert.ok(ids.includes('job54'), '最新任务应可见');
    assert.ok(!ids.includes('job0'), '最早的任务应被淘汰');
    dm.save();
    const saved = JSON.parse(fs.readFileSync(dm.jobsFile, 'utf8')).map((j) => j.id);
    assert.strictEqual(saved.length, 50);
    assert.ok(saved.includes('job54'), '最新任务应写入 jobs.json');
    assert.ok(!saved.includes('job0'));
  });

  await t('进行中的任务不参与淘汰（哪怕它最旧）', () => {
    const dm = fresh();
    dm.jobs.set('running', { id: 'running', url: 'https://example.com/r', status: 'running' });
    for (let i = 0; i < 50; i++) dm.jobs.set('job' + i, mk('job' + i));
    dm.jobs.set('newest', mk('newest'));
    dm.save();
    const ids = dm.list().map((j) => j.id);
    assert.strictEqual(ids.length, 50, '总数仍以 KEEP_JOBS 为上限');
    assert.ok(ids.includes('running'), 'running 任务应保留（不能被 50 条已完成挤掉）');
    assert.ok(ids.includes('newest'), '最新已完成任务应保留');
    assert.ok(!ids.includes('job0'), '最旧的已完成记录应被淘汰');
    assert.strictEqual(dm.get('job0'), null, '内存里也清掉');
  });

  await t('list(ownerUid) 先按用户过滤再截断', () => {
    const dm = fresh();
    for (let i = 0; i < 60; i++) dm.jobs.set('a' + i, mk('a' + i, { ownerUid: 1 }));
    for (let i = 0; i < 3; i++) dm.jobs.set('b' + i, mk('b' + i, { ownerUid: 2 }));
    const mine = dm.list(2);
    assert.strictEqual(mine.length, 3, '用户 2 的 3 条都应在，不被用户 1 的记录挤掉');
    assert.ok(mine.every((j) => j.ownerUid === 2));
    const other = dm.list(1);
    assert.strictEqual(other.length, 50);
    assert.ok(other.every((j) => j.ownerUid === 1));
    assert.ok(other.some((j) => j.id === 'a59'));
    assert.strictEqual(dm.list().length, 50, '不过滤时仍取最近 50 条');
  });

  await t('remove(deleteFile=true) 能删掉组图目录（小红书笔记产出的是目录）', () => {
    const dm = fresh();
    const sub = path.join(dm.dir, '小红书_笔记_abcd1234');
    fs.mkdirSync(path.join(sub, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(sub, '01.jpg'), 'x');
    fs.writeFileSync(path.join(sub, 'nested', '02.jpg'), 'y');
    dm.jobs.set('dir1', mk('dir1', { file: sub, isDir: true }));
    dm.remove('dir1', true);
    assert.strictEqual(fs.existsSync(sub), false, '目录应被递归删除');
    assert.strictEqual(dm.get('dir1'), null);
  });

  await t('jobs.json 原子写：内容有效且不残留 .tmp', () => {
    const dm = fresh();
    dm.jobs.set('j1', mk('j1'));
    dm.save();
    const parsed = JSON.parse(fs.readFileSync(dm.jobsFile, 'utf8'));
    assert.strictEqual(parsed[0].id, 'j1');
    const leftovers = fs.readdirSync(dm.dir).filter((n) => n.endsWith('.tmp'));
    assert.deepStrictEqual(leftovers, []);
  });

  await t('组图产物清单按任务缓存：轮询不再每次同步遍历目录', () => {
    const dm = fresh();
    const sub = path.join(dm.dir, 'note');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, '01.jpg'), 'x');
    dm.jobs.set('d', mk('d', { file: sub, isDir: true }));
    assert.deepStrictEqual(dm.list().find((j) => j.id === 'd').files.map((f) => f.name), ['01.jpg']);
    fs.writeFileSync(path.join(sub, '02.jpg'), 'y'); // 缓存命中后不再扫目录
    assert.deepStrictEqual(dm.list().find((j) => j.id === 'd').files.map((f) => f.name), ['01.jpg']);
    dm.remove('d', false);
    assert.strictEqual(dm.dirFiles.has('d'), false, '删记录时清掉缓存');
  });

  await t('启动 yt-dlp 失败时保留「无法启动」错误，不被退出码覆盖', async () => {
    const dm = fresh();
    dm.exe = path.join(dm.dir, 'no-such-yt-dlp.exe');
    const job = dm.start('https://example.com/video');
    for (let i = 0; i < 50 && job.status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200)); // 等可能的 close 事件
    assert.strictEqual(job.status, 'failed');
    assert.match(job.error, /无法启动 yt-dlp/, `实际错误：${job.error}`);
  });

  console.log(`\n${fail.length ? `失败 ${fail.length} 项` : `全部通过（${pass.length} 项）`}`);
  if (fail.length) { fail.forEach((f) => console.error('  ' + f)); process.exit(1); }
})();
