'use strict';
/**
 * 视频下载器：调本机 yt-dlp 把链接（Instagram / 抖音 / YouTube 等）下到下载目录。
 * 图片帖走 gallery-dl（Instagram / 小红书等）；cookies.txt 放到下载目录 cookies.txt
 * 或在 UI 里设置后，对要登录的平台（Instagram / 小红书）自动带上。
 * 任务在内存里跑，记录持久化到 downloads/jobs.json；重启后 running 的任务标失败，文件保留。
 * 限制：同时最多 2 个下载（与批量处理上限同量级）；URL 仅接受 http/https。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const xhs = require('./xhs');
const { writeFileAtomic } = require('./db');

const MAX_ACTIVE_DOWNLOADS = 2;
const KEEP_JOBS = 50;

/** 找 Python Scripts 目录下的可执行文件（pip 装的命令行工具） */
function findScriptExe(name) {
  const cands = [];
  for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    cands.push(path.join(d, `${name}.exe`), path.join(d, name));
  }
  for (const base of [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Python'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'Python'),
  ].filter(Boolean)) {
    try {
      for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
        if (ent.isDirectory()) cands.push(path.join(base, ent.name, 'Scripts', `${name}.exe`));
      }
    } catch { /* 目录不存在则跳过 */ }
  }
  for (const c of cands) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* 不存在或不可执行 */ }
  }
  return null;
}

const findYtDlpExe = () => findScriptExe('yt-dlp');
const findGalleryDlExe = () => findScriptExe('gallery-dl');

/** 看文件头判断图片扩展名（小红书 CDN 后缀是自定义的，按字节认） */
function sniffImageExt(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  return '';
}

/** 图片帖判定：小红书图片帖 gallery-dl 无能为力（需签名），Instagram 图片帖要看内容。
 *  策略：一律先 yt-dlp（视频 + 小红书图片帖报"没有视频"都出自它），
 *  yt-dlp 失败且是"无视频"类错误时自动降级 gallery-dl 重试一次。 */
function pickTool(url) {
  return 'yt-dlp';
}

/** yt-dlp 的报错是否值得用 gallery-dl 重试（图片帖没有视频流） */
function isNoVideoError(err) {
  return /No video formats|没有视频|unsupported URL|no video/i.test(err || '');
}

/** 是否登录墙类报错（各工具文案不一：401 / empty media response / login…） */
function isAuthError(err) {
  return /login|登录|Unauthorized|401|认证|Forbidden|403|empty media response|cookies/i.test(err || '');
}

/** 统计目录总大小（gallery-dl / 小红书 组图子目录） */
function countDirSize(dir) {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      total += ent.isDirectory() ? countDirSize(full) : (fs.statSync(full).size || 0);
    }
  } catch { /* 忽略 */ }
  return total;
}

/** 删除目录（小红书图文笔记一张图都没下成时清理空目录用） */
function rmDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

/** 列出目录下全部文件（相对路径），供前端逐个下载 */
function listDirFiles(dir, base) {
  base = base || dir;
  const out = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...listDirFiles(full, base));
      else out.push({ name: path.relative(base, full).replace(/\\/g, '/'), size: fs.statSync(full).size });
    }
  } catch { /* 忽略 */ }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 从输出里挑出下载完成的最终文件路径（--print after_move:filepath 打印的绝对路径） */function pickFinalFile(lines, dir) {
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
    this.dirFiles = new Map(); // 组图任务的产物清单缓存（前端每秒轮询，不能每次都同步遍历目录）
    this.load();
    this.exe = findYtDlpExe();
    this.gdlExe = findGalleryDlExe();
    // cookies 文件：下载目录下 cookies.txt（用户可从浏览器扩展导出后放这里，或在 UI 里指定路径）
    this.cookiesFile = path.join(this.dir, 'cookies.txt');
  }

  get cookies() { return fs.existsSync(this.cookiesFile) ? this.cookiesFile : ''; }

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

  /** 该保留的记录（保持插入顺序）：进行中的全部保留（删了就没法取消/查进度），
   *  已完成的只留最近的若干条，总数凑满 KEEP_JOBS */
  _keep(all = [...this.jobs.values()]) {
    const isActive = (j) => j.status === 'running' || j.status === 'queued';
    const active = all.filter(isActive);
    const finished = all.filter((j) => !isActive(j));
    const room = Math.max(0, KEEP_JOBS - active.length);
    const keep = new Set(finished.slice(Math.max(0, finished.length - room)));
    return all.filter((j) => isActive(j) || keep.has(j));
  }

  /** 丢掉超出上限的旧已完成记录（Map 按插入顺序，最早的在前面） */
  _trim() {
    const keep = new Set(this._keep().map((j) => j.id));
    for (const id of [...this.jobs.keys()]) {
      if (keep.has(id)) continue;
      this.jobs.delete(id);
      this.dirFiles.delete(id);
    }
  }

  save() {
    this._trim();
    const arr = this._keep();
    try { writeFileAtomic(this.jobsFile, JSON.stringify(arr, null, 2)); } catch { /* 刷盘失败下次再试 */ }
  }

  /** ownerUid 给了（fnOS 多用户）就只返回该用户的记录 ——
   *  先过滤再截断，别让别的用户的记录把当前用户的新任务挤出列表 */
  list(ownerUid = undefined) {
    const all = ownerUid == null
      ? [...this.jobs.values()]
      : [...this.jobs.values()].filter((j) => j.ownerUid === ownerUid);
    return this._keep(all).map((j) => {
      // 组图目录任务附带文件清单，前端逐个提供下载（产物落盘后不再变，按任务缓存）
      if (j.status === 'done' && j.isDir && j.file) {
        let files = this.dirFiles.get(j.id);
        if (!files) {
          try { files = listDirFiles(j.file); this.dirFiles.set(j.id, files); } catch { return j; }
        }
        return { ...j, files };
      }
      return j;
    });
  }

  get(id) { return this.jobs.get(id) || null; }

  activeCount() {
    return [...this.jobs.values()].filter((j) => j.status === 'running' || j.status === 'queued').length;
  }

  /** 发起下载；返回任务。同一 URL 正在下载时返回已有任务，不重复开。
   *  url 可以是整段分享文本：先自动提取其中的 http(s) 链接再校验。 */
  start(rawInput, ownerUid = null) {
    let input = String(rawInput || '').trim();
    if (!input || input.length > 8192) throw new Error('请提供有效的视频或图片链接');
    // 分享文本通用：从「35 【骑行｜…】 😆 bYP4sAlhUDjwrw0 😆 https://…」这类文本里提取链接
    const extracted = xhs.extractUrl(input);
    if (extracted) input = extracted;
    if (!/^https?:\/\//i.test(input)) {
      throw new Error(extracted ? '提取到的链接不完整，请重新复制' : '链接必须以 http:// 或 https:// 开头（可直接粘贴整段分享文本，会自动提取链接）');
    }
    const url = input;
    if (url.length > 2048) throw new Error('链接过长，请检查是否复制完整');
    const normalizedOwner = Number.isInteger(ownerUid) && ownerUid > 0 ? ownerUid : null;
    for (const j of this.jobs.values()) {
      if (j.url === url && (j.ownerUid || null) === normalizedOwner && (j.status === 'running' || j.status === 'queued')) return j;
    }
    if (this.activeCount() >= MAX_ACTIVE_DOWNLOADS) throw new Error(`下载队列已满（最多同时 ${MAX_ACTIVE_DOWNLOADS} 个），请稍后重试`);
    const job = {
      id: crypto.randomBytes(8).toString('hex'),
      url,
      tool: pickTool(url),
      ownerUid: normalizedOwner,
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
    // 小红书走页面解析：视频笔记 = 视频交 yt-dlp + 相册图直链一起下；图文笔记 = 只下相册图。
    // 解析失败（风控/xsec_token 失效）时回落原 yt-dlp 流程，不让任务直接死掉
    if (xhs.isXhsUrl(job.url)) {
      this.runXhs(job).catch((e) => {
        job.status = 'failed';
        job.error = `小红书笔记解析失败：${e.message}`;
        job.finishedAt = new Date().toISOString();
        this.save();
      });
      return;
    }
    this.runTool(job);
  }

  /** 小红书：抓页面 INITIAL_STATE 拿相册图直链 + 视频交给 yt-dlp */
  async runXhs(job) {
    let note;
    try {
      note = await xhs.fetchNote(job.url);
    } catch (e) {
      // 页面拿不到（风控/需登录）→ 回落 yt-dlp，行为与旧版一致
      job.noteFallback = e.message;
      this.runTool(job);
      return;
    }
    const { type, title, images } = xhs.noteToItems(note);
    if (title) job.title = title.slice(0, 80);
    job.progress = 5;

    // 目标子目录：下载目录/小红书_<笔记id或hash>/<文件按序号命名>
    const noteId = (job.url.match(/(?:explore|discovery\/item)\/([0-9a-f]{16,24})/i) || [])[1]
      || crypto.randomBytes(6).toString('hex');
    const safeTitle = (title || 'note').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 50) || 'note';
    const destDir = path.join(this.dir, `小红书_${safeTitle}_${noteId.slice(-8)}`);
    fs.mkdirSync(destDir, { recursive: true });

    let downloaded = 0;
    for (let i = 0; i < images.length; i++) {
      if (job.status === 'cancelled') return;
      try {
        const res = await fetch(images[i], { headers: { 'User-Agent': xhs.UA, 'Referer': 'https://www.xiaohongshu.com/' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const ext = sniffImageExt(buf) || 'jpg';
        fs.writeFileSync(path.join(destDir, String(i + 1).padStart(2, '0') + '.' + ext), buf);
        downloaded++;
        job.progress = 5 + Math.round((downloaded / Math.max(1, images.length)) * (type === 'video' ? 45 : 90));
      } catch (e) {
        (job.warnLines = job.warnLines || []).push(`第 ${i + 1} 张图下载失败：${e.message}`);
      }
    }

    // 图文笔记：图片下完就收工（一张都没下成 → 清掉空目录、报错）
    if (type !== 'video') {
      if (!downloaded) {
        rmDirSafe(destDir);
        throw new Error((job.warnLines || []).length
          ? `图片下载全部失败（${job.warnLines[0]}）`
          : '笔记里没有可下载的图片');
      }
      job.file = destDir;
      job.isDir = true;
      try { job.size = countDirSize(destDir); } catch { /* 忽略 */ }
      job.status = 'done';
      job.progress = 100;
      job.finishedAt = new Date().toISOString();
      this.save();
      return;
    }

    // 视频笔记：视频交 yt-dlp 下到刚才的子目录（图片已在里面），yt-dlp 失败也不影响已下的图
    const ytArgs = ['--newline', '--no-playlist', '--no-warnings',
      ...(this.cookies ? ['--cookies', this.cookies] : []),
      '-o', path.join(destDir, '%(title).80s [%(id)s].%(ext)s'),
      '--print', 'after_move:filepath', job.url];
    const videoJob = { ...job, errLines: [] };
    const ytCmd = this.exe || 'python';
    const ytFullArgs = this.exe ? ytArgs : ['-m', 'yt_dlp', ...ytArgs];
    await new Promise((resolve) => {
      const child = spawn(ytCmd, ytFullArgs, { windowsHide: true });
      this.children.set(job.id, child);
      let outBuf = [];
      const onLine = (line, intoErr) => {
        line = line.trim();
        if (!line) return;
        if (intoErr) { videoJob.errLines.push(line); return; }
        outBuf.push(line);
        const m = line.match(/^\[download\]\s+([\d.]+)%/);
        if (m) job.progress = 50 + Math.round(parseFloat(m[1]) * 0.5);
      };
      const onData = (chunk, intoErr) => {
        String(chunk).split(/\r?\n|\r/).forEach((l) => onLine(l, intoErr));
      };
      child.stdout.on('data', (c) => onData(c, false));
      child.stderr.on('data', (c) => onData(c, true));
      child.on('error', (e) => {
        this.children.delete(job.id);
        videoJob.videoErr = `无法启动 yt-dlp（${e.message}）`;
        resolve();
      });
      child.on('close', (code) => {
        this.children.delete(job.id);
        if (code === 0) {
          const f = pickFinalFile(outBuf, destDir);
          if (f) videoJob.videoFile = f;
        } else if (!videoJob.videoErr) {
          // spawn 失败时 error 回调已写好更具体的错误，别被「退出码 -2」覆盖
          videoJob.videoErr = (videoJob.errLines || []).filter((l) => /ERROR|错误/i.test(l))
            .slice(-1)[0] || `yt-dlp 退出码 ${code}`;
        }
        resolve();
      });
    });
    if (job.status === 'cancelled') { rmDirSafe(destDir); return; }
    // 收尾：目录作成果；视频失败不推翻任务（图片已在），错误挂在 videoError 上
    if (!downloaded && videoJob.videoErr) {
      rmDirSafe(destDir);
      job.status = 'failed';
      job.error = `视频下载失败：${videoJob.videoErr}`;
      job.finishedAt = new Date().toISOString();
      this.save();
      return;
    }
    job.file = destDir;
    job.isDir = true;
    try { job.size = countDirSize(destDir); } catch { /* 忽略 */ }
    job.status = 'done';
    job.progress = 100;
    if (videoJob.videoErr) job.videoError = videoJob.videoErr;
    if (videoJob.videoFile) job.videoFile = videoJob.videoFile;
    delete job.errLines;
    job.finishedAt = new Date().toISOString();
    this.save();
  }

  runTool(job) {
    job.status = 'running';
    job.progress = 0;
    const outLines = [];
    const cookieArgs = this.cookies ? ['--cookies', this.cookies] : [];
    let cmd, cmdArgs, toolLabel;
    if (job.tool === 'gallery-dl') {
      // 图片帖：gallery-dl 下整个帖子（组图全部，按帖子建子目录）
      toolLabel = 'gallery-dl';
      if (!this.gdlExe) {
        job.status = 'failed';
        job.error = '服务器未安装 gallery-dl，无法下载图片帖。请安装：pip install -U gallery-dl';
        job.finishedAt = new Date().toISOString();
        this.save();
        return;
      }
      cmd = this.gdlExe;
      cmdArgs = [...cookieArgs, '-D', this.dir, job.url];
    } else {
      toolLabel = 'yt-dlp';
      cmd = this.exe ? this.exe : 'python';
      cmdArgs = this.exe
        ? ['--newline', '--no-playlist', '--no-warnings', ...cookieArgs,
           '-o', path.join(this.dir, '%(title).80s [%(id)s].%(ext)s'),
           '--print', 'after_move:filepath', job.url]
        : ['-m', 'yt_dlp', '--newline', '--no-playlist', '--no-warnings', ...cookieArgs,
           '-o', path.join(this.dir, '%(title).80s [%(id)s].%(ext)s'),
           '--print', 'after_move:filepath', job.url];
    }
    let child;
    try {
      child = spawn(cmd, cmdArgs, { windowsHide: true });
    } catch (e) {
      job.status = 'failed';
      job.error = `无法启动 ${toolLabel}（${e.message}）。请在服务器上安装：pip install -U ${toolLabel}`;
      job.finishedAt = new Date().toISOString();
      this.save();
      return;
    }
    this.children.set(job.id, child);
    const buf = [];
    // gallery-dl 的 -D 直接按 URL 起子目录；完成后从子目录取产物
    let gdlDir = null;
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
        // gallery-dl 进度行形如 ./instagram/USER/post/xxx.jpg
        const gd = line.match(/^\.?[/\\]([a-z0-9_-]+)[/\\].+\.(jpe?g|png|webp|gif|mp4)$/i);
        if (gd) {
          gdlDir = path.join(this.dir, gd[1]);
          job.progress = Math.min(99, (job.progress || 0) + 8);
        }
      }
    };
    child.stdout.on('data', (c) => onData(c, false));
    child.stderr.on('data', (c) => onData(c, true));
    let spawnFailed = false;
    child.on('error', (e) => {
      spawnFailed = true;
      this.children.delete(job.id);
      job.status = 'failed';
      job.error = `无法启动 ${toolLabel}（${e.message}）。请在服务器上安装：pip install -U ${toolLabel}`;
      job.finishedAt = new Date().toISOString();
      this.save();
    });
    child.on('close', (code) => {
      if (spawnFailed) return; // error 回调已收尾，别再用「退出码」覆盖掉更具体的错误
      this.children.delete(job.id);
      if (job.status === 'cancelled') { this.save(); return; }
      if (code === 0) {
        let file = pickFinalFile(outLines, this.dir);
        // gallery-dl：产物在按平台起的子目录里，把整个子目录当成果
        if (!file && gdlDir && fs.existsSync(gdlDir)) {
          file = gdlDir;
        } else if (!file) {
          file = pickFinalFile(outLines, this.dir);
        }
        if (file) {
          job.file = file;
          job.isDir = fs.statSync(file).isDirectory();
          job.title = path.basename(file);
          try { job.size = job.isDir ? countDirSize(file) : fs.statSync(file).size; } catch { /* 拿不到大小就算了 */ }
          job.status = 'done';
        } else {
          job.status = 'failed';
          job.error = `${toolLabel} 正常退出但没找到产物文件`;
        }
      } else {
        const errs = (job.errLines || []).filter((l) => /ERROR|错误|要求登录|login|private|available|Unauthorized|401|认证|Forbidden|403/i.test(l));
        const lastErr = errs.length ? errs[errs.length - 1].slice(0, 300)
          : `${toolLabel} 退出码 ${code}（可能需要登录或地区受限）`;
        // yt-dlp 说"没有视频"→ 可能是 Instagram 图片帖：自动降级 gallery-dl 重试一次。
        // 小红书不降级：gallery-dl 没有小红书提取器（笔记接口要签名），重试只会白跑
        const isXhs = /xiaohongshu\.com|xhslink\.com/i.test(job.url);
        if (toolLabel === 'yt-dlp' && !isXhs && isNoVideoError(lastErr) && this.gdlExe) {
          job.status = 'queued';
          job.progress = 0;
          job.tool = 'gallery-dl';
          job.retriedWith = 'gallery-dl';
          delete job.errLines;
          this.save();
          this.run(job);
          return;
        }
        job.error = lastErr;
        // 明确的登录墙提示用户配 cookies（IG 图片帖的报错是 "empty media response"，同属登录墙）
        if (isAuthError(job.error)) {
          job.error = job.error.split(/\.\s*Check if|。\s*See\s/)[0].slice(0, 200)
            + '。此内容需要登录才能访问：请导出浏览器 cookies.txt 放到下载目录 cookies.txt（页面顶部有说明），配好后重试';
        }
        // 小红书：页面解析已回落 yt-dlp 仍失败 —— 链接里的 xsec_token 大概率失效或内容需登录
        if (isXhs) {
          job.error = '小红书笔记下载失败：页面解析没拿到数据，yt-dlp 也下载不了。常见原因是链接里的 xsec_token 已失效（小红书分享链接有时效），请从小红书 App 重新分享一次再试；若仍失败，导出浏览器 cookies.txt 放到下载目录 cookies.txt 后重试';
        }
        job.status = 'failed';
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

  /** 删除记录；deleteFile 为真时连文件一起删（组图任务产出的是目录，要递归删） */
  remove(id, deleteFile) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('记录不存在');
    if (job.status === 'running' || job.status === 'queued') throw new Error('任务还在下载，请先取消');
    if (deleteFile && job.file) {
      try { fs.rmSync(job.file, { recursive: true, force: true }); } catch { /* 文件可能已被手动移走 */ }
    }
    this.jobs.delete(id);
    this.dirFiles.delete(id);
    this.save();
  }
}

module.exports = { DownloadManager, MAX_ACTIVE_DOWNLOADS };
