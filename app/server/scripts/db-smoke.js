'use strict';
/**
 * 本地数据库与选图写盘的冒烟测试。
 * 覆盖：ProcessDB.ownerOf 索引（写入 / 覆盖 / 清理 / 重启重建）、
 * culling.writeRating 的原子写（JPG 内嵌与 sidecar 都不残留 .tmp、原图仍可解码）。
 * 用法：node scripts/db-smoke.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const { ProcessDB } = require('../src/core/db');
const { writeOutputAtomic } = require('../src/core/batch');
const culling = require('../src/core/culling');

const pass = [];
const fail = [];
const t = async (name, fn) => {
  try { await fn(); pass.push(name); console.log(`  ✓ ${name}`); }
  catch (e) { fail.push(`${name} :: ${e.message}`); console.log(`  ✗ ${name}\n      ${e.message}`); }
};
const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const keyFor = (input, out) => `${path.resolve(input)}|1|10`; // 测试用固定身份 key

(async () => {
  console.log('\nProcessDB.ownerOf 索引');

  await t('put 后 ownerOf 返回输入路径；查不到返回 null', () => {
    const dir = tmpDir('imgmark-db-');
    const db = new ProcessDB(path.join(dir, 'db.json'));
    db.put(keyFor('a.jpg', 'out.jpg'), { output: path.join(dir, 'out.jpg') });
    assert.strictEqual(db.ownerOf(path.join(dir, 'out.jpg')), path.resolve('a.jpg'));
    assert.strictEqual(db.ownerOf(path.join(dir, 'other.jpg')), null);
  });

  await t('同一 key 换输出后，旧输出不再归属它', () => {
    const dir = tmpDir('imgmark-db-');
    const db = new ProcessDB(path.join(dir, 'db.json'));
    const k = keyFor('a.jpg', '');
    db.put(k, { output: path.join(dir, 'old.jpg') });
    db.put(k, { output: path.join(dir, 'new.jpg') });
    assert.strictEqual(db.ownerOf(path.join(dir, 'old.jpg')), null);
    assert.strictEqual(db.ownerOf(path.join(dir, 'new.jpg')), path.resolve('a.jpg'));
  });

  await t('compact 删掉的记录同时从索引里移除', async () => {
    const dir = tmpDir('imgmark-db-');
    const input = path.join(dir, 'in.jpg');
    const output = path.join(dir, 'out.jpg');
    fs.writeFileSync(input, 'x');
    fs.writeFileSync(output, 'y');
    const st = fs.statSync(input);
    const db = new ProcessDB(path.join(dir, 'db.json'));
    db.put(ProcessDB.keyFor(input, st), { output });
    assert.strictEqual(db.ownerOf(output), path.resolve(input));
    fs.rmSync(output); // 输出没了 → compact 应清掉
    const removed = await db.compact();
    assert.strictEqual(removed, 1);
    assert.strictEqual(db.size, 0);
    assert.strictEqual(db.ownerOf(output), null, '索引里也不该再有这条');
  });

  await t('重启后从落盘文件重建索引', () => {
    const dir = tmpDir('imgmark-db-');
    const file = path.join(dir, 'db.json');
    const db = new ProcessDB(file);
    db.put(keyFor('b.jpg', ''), { output: path.join(dir, 'b_wm.jpg') });
    db.flushNow();
    const db2 = new ProcessDB(file);
    assert.strictEqual(db2.ownerOf(path.join(dir, 'b_wm.jpg')), path.resolve('b.jpg'));
  });

  console.log('\n输出图原子写（writeOutputAtomic）');

  await t('非覆盖模式：目标已存在（同一输出目录再跑一遍批量）时原子替换，不报 EEXIST', async () => {
    const dir = tmpDir('imgmark-out-');
    const target = path.join(dir, 'a_wm.jpg');
    await writeOutputAtomic(target, Buffer.from('first'), { overwrite: false });
    await writeOutputAtomic(target, Buffer.from('second'), { overwrite: false });
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'second');
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  });

  await t('覆盖模式：替换已有文件', async () => {
    const dir = tmpDir('imgmark-out-');
    const target = path.join(dir, 'a.jpg');
    fs.writeFileSync(target, 'old');
    await writeOutputAtomic(target, Buffer.from('new'), { overwrite: true });
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  });

  console.log('\n选图写盘（原子写）');

  await t('JPG 内嵌评星：星级可读回、图片仍可解码、不残留 .tmp', async () => {
    const dir = tmpDir('imgmark-cull-');
    const file = path.join(dir, 'photo.jpg');
    await sharp({ create: { width: 64, height: 48, channels: 3, background: '#336699' } }).jpeg().toFile(file);
    const res = culling.writeRating(file, { rating: 4, labels: ['备选'] });
    assert.strictEqual(res.embedded, true);
    const back = culling.readRating(file);
    assert.strictEqual(back.rating, 4);
    assert.ok(back.labels.includes('备选'));
    const meta = await sharp(file).metadata();
    assert.strictEqual(meta.width, 64);
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  });

  await t('非 JPG 写 sidecar：内容可读回、不残留 .tmp', () => {
    const dir = tmpDir('imgmark-cull-');
    const file = path.join(dir, 'photo.png');
    fs.writeFileSync(file, 'not-really-a-png'); // writeRating 对非 JPG 不解析原图，只看扩展名
    const res = culling.writeRating(file, { rating: 2, labels: ['曝光不足'] });
    assert.strictEqual(res.sidecar, true);
    const back = culling.readRating(file);
    assert.strictEqual(back.rating, 2);
    assert.ok(back.labels.includes('曝光不足'));
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  });

  console.log(`\n${fail.length ? `失败 ${fail.length} 项` : `全部通过（${pass.length} 项）`}`);
  if (fail.length) { fail.forEach((f) => console.error('  ' + f)); process.exit(1); }
})();
