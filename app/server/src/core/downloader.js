'use strict';
/**
 * 视频下载器：调本机 yt-dlp 把链接（Instagram / 抖音 / YouTube 等）下到下载目录。
 * 任务在内存里跑，记录持久化到 downloads/jobs.json；重启后 running 的任务标失败，文件保留。
 * 限制：同时最多 2 个下载（与批量处理上限同量级）；URL 仅接受 http/https。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');

const MAX_ACTIVE_DOWNLOADS = 2;
const KEEP_JOBS = 50;

/** 找 yt-dlp 可执行文件：PATH 上的 yt-dlp(.exe) → Python Scripts 常见位置。找不到返回 null（走 python -m 兜底） */
function findYtDlpExe() {
  const cands = [];
  for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    cands.push(path.join(d, 'yt-dlp.exe'), path.join(d, 'yt-dlp'));
  }
  for (const base of [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Python'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'Python'),
  ].filter(Boolean)) {
    try {
      for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
        if (ent.isDirectory()) cands.push(path.join(base, ent.name, 'Scripts', 'yt-dlp.exe'));
      }
    } catch { /* 目录不存在则跳过 */ }
  }
  for (const c of cands) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* 不存在或不可执行 */ }
  }
  return null;
}

/** 从输出里挑出下载完成的最终文件路径（--print after_move:filepath 打印的绝对路径） */
function pickFinalFile(lines, dir) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line.startsWith('[')) continue;
    if (!/^(?:[A-Za-z]:)?[\\/]/.test(line)) continue;
    try {
      const resolved = path.resolve(line);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    } catch { /* 下一行 */ }
  }
  // 兜底：找下载目录里最新的媒体文件
  try {
    const ents = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.endsWith('.part'))
      .map((e) => ({ full: path.join(dir, e.name), m: fs.statSync(path.join(dir, e.name)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    return ents.length ? ents[0].full : null;
  } catch { return null; }
}

class DownloadManager {
  constructor(dir) {
    this.dir = path.resolve(dir);
    fs.mkdirSync(this.dir, { recursive: true });
    this.jobsFile = path.join(this.dir, 'jobs.json');
    this.jobs = new Map();
    this.children = new Map(); // id -> ChildProcess
    this.load();
    this.exe = findYtDlpExe();
  }

  load() {
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(this.jobsFile, 'utf8')); } catch { /* 首次为空 */ }
    for (const j of arr) {
      // 重启前的 running/queued 任务没人管了：标失败，文件保留可重下
      if (j.status === 'running' || j.status === 'queued') {
        j.status = 'failed';
        j.error = '服务重启，任务中断';
        j.finishedAt = new Date().toISOString();
      }
      this.jobs.set(j.id, j);
    }
  }

  save() {
    const arr = [...this.jobs.values()].slice(0, KEEP_JOBS);
    try { fs.writeFileSync(this.jobsFile, JSON.stringify(arr, null, 2)); } catch { /* 刷盘失败下次再试 */ }
  }

  list() {
    return [...this.jobs.values()].slice(0, KEEP_JOBS);
  }

  get(id) { return this.jobs.get(id) || null; }

  activeCount() {
    return [...this.jobs.values()].filter((j) => j.status === 'running' || j.status === 'queued').length;
  }

  /** 发起下载；返回任务。同一 URL 正在下载时返回已有任务，不重复开 */
  start(url) {
    url = String(url || '').trim();
    if (!url || url.length > 2048) throw new Error('请提供有效的视频链接');
    if (!/^https?:\/\//i.test(url)) throw new Error('链接必须以 http:// 或 https:// 开头');
    for (const j of this.jobs.values()) {
      if (j.url === url && (j.status === 'running' || j.status === 'queued')) return j;
    }
    if (this.activeCount() >= MAX_ACTIVE_DOWNLOADS) throw new Error(`下载队列已满（最多同时 ${MAX_ACTIVE_DOWNLOADS} 个），请稍后重试`);
    const job = {
      id: crypto.randomBytes(8).toString('hex'),
      url,
      status: 'queued',
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.run(job);
    return job;
  }

  run(job) {
    job.status = 'running';
    job.progress = 0;
    const outLines = [];
    const args = [
      '--newline', '--no-playlist', '--no-warnings',
      '-o', path.join(this.dir, '%(title).80s [%(id)s].%(ext)s'),
      '--print', 'after_move:filepath',
      job.url,
    ];
    const cmd = this.exe ? this.exe : 'python';
    const cmdArgs = this.exe ? args : ['-m', 'yt_dlp', ...args];
    let child;
    try {
      child = spawn(cmd, cmdArgs, { windowsHide: true });
    } catch (e) {
      job.status = 'failed';
      job.error = `无法启动 yt-dlp（${e.message}）。请在服务器上安装：pip install -U yt-dlp`;
      job.finishedAt = new Date().toISOString();
      this.save();
      return;
    }
    this.children.set(job.id, child);
    const buf = [];
    const onData = (chunk, intoErr) => {
      buf.push(...String(chunk).split(/\r?\n|\r/));
      while (buf.length > 1) {
        const line = buf.shift().trim();
        if (!line) continue;
        if (intoErr) { (job.errLines = job.errLines || []).push(line); continue; }
        outLines.push(line);
        const m = line.match(/^\[download\]\s+([\d.]+)%/);
        if (m) {
          job.progress = Math.min(100, Math.round(parseFloat(m[1])));
          const dest = line.match(/\[download\] Destination: (.+)/);
          if (dest) job.title = path.basename(dest[1]).replace(/\.f\d+\.(part|ytdl)?\w*$/i, '');
        }
      }
    };
    child.stdout.on('data', (c) => onData(c, false));
    child.stderr.on('data', (c) => onData(c, true));
    child.on('error', (e) => {
      this.children.delete(job.id);
      job.status = 'failed';
      job.error = `无法启动 yt-dlp（${e.message}）。请在服务器上安装：pip install -U yt-dlp`;
      job.finishedAt = new Date().toISOString();
      this.save();
    });
    child.on('close', (code) => {
      this.children.delete(job.id);
      if (job.status === 'cancelled') { this.save(); return; }
      if (code === 0) {
        const file = pickFinalFile(outLines, this.dir);
        if (file) {
          job.file = file;
          job.title = path.basename(file);
          try { job.size = fs.statSync(file).size; } catch { /* 拿不到大小就算了 */ }
          job.status = 'done';
        } else {
          job.status = 'failed';
          job.error = 'yt-dlp 正常退出但没找到产物文件';
        }
      } else {
        const errs = (job.errLines || []).filter((l) => /ERROR|错误|要求登录|login|private|available/i.test(l));
        job.status = 'failed';
        job.error = errs.length ? errs[errs.length - 1].slice(0, 300)
          : `yt-dlp 退出码 ${code}（可能需要登录或地区受限）`;
      }
      job.progress = job.status === 'done' ? 100 : (job.progress || 0);
      delete job.errLines;
      job.finishedAt = new Date().toISOString();
      this.save();
    });
    this.save();
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job || (job.status !== 'running' && job.status !== 'queued')) return false;
    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    const child = this.children.get(id);
    if (child) { try { child.kill(); } catch { /* 已退出 */ } }
    this.children.delete(id);
    this.save();
    return true;
  }

  /** 删除记录；deleteFile 为真时连文件一起删 */
  remove(id, deleteFile) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('记录不存在');
    if (job.status === 'running' || job.status === 'queued') throw new Error('任务还在下载，请先取消');
    if (deleteFile && job.file) {
      try { fs.rmSync(job.file, { force: true }); } catch { /* 文件可能已被手动移走 */ }
    }
    this.jobs.delete(id);
    this.save();
  }
}

module.exports = { DownloadManager, MAX_ACTIVE_DOWNLOADS };
