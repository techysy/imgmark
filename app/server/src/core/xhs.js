'use strict';
/**
 * 小红书笔记解析：抓笔记页的 window.__INITIAL_STATE__（SSR 数据，无需签名/cookies），
 * 从 noteDetailMap 拿笔记类型、相册图直链、视频信息。
 * 实测（2026-11）：带浏览器请求头（关键是 Accept-Encoding）匿名可拿完整数据；
 * 相册图 urlDefault 匿名可直接访问（sns-webpic-qc.xhscdn.com，无防盗链）。
 * 视频流 masterUrl 有时效签名，交给 yt-dlp 下载（它原生支持小红书视频）。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';
const PAGE_HEADERS = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br', // 缺了这个小红书只回 37KB 的空壳页（无 SSR 数据）
};

const isXhsUrl = (url) => /xiaohongshu\.com|xhslink\.com/i.test(url || '');

/** 从粘贴文本里提取第一条 http(s) 链接（各平台分享文本通用） */
function extractUrl(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  // 匹配到空白/引号/全角标点为止（全角标点不可能是 URL 的一部分）；半角括号合法，
  // 是否剥尾由下面的括号配对逻辑决定
  const m = s.match(/https?:\/\/[^\s"'<>【】,，。;；!！？、·…—：]+/i);
  if (!m) return '';
  let u = m[0];
  // 剥掉紧跟的中英文标点尾巴；右括号只在没配对时剥（维基类 URL 里括号是合法字符）
  for (;;) {
    const before = u;
    u = u.replace(/[,.:;!?、。；！？…—]+$/, '');
    while (/\)$/.test(u)) {
      const opens = (u.match(/\(/g) || []).length;
      const closes = (u.match(/\)/g) || []).length;
      if (closes > opens) u = u.slice(0, -1); else break;
    }
    if (u === before) break;
  }
  return u;
}

/** 拉笔记页并解析出 note 对象；失败返回 null（调用方回落原 yt-dlp 流程） */
async function fetchNote(url) {
  const res = await fetch(url, { headers: PAGE_HEADERS, redirect: 'follow' });
  if (!res.ok) throw new Error(`笔记页请求失败 HTTP ${res.status}`);
  const html = await res.text();
  const m = html.match(/window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)<\/script>/);
  if (!m) throw new Error('页面没有 INITIAL_STATE（可能被风控或需登录）');
  // SSR 数据里的 undefined 不是合法 JSON，全部换 null（与 yt-dlp 的 js_to_json 同语义）
  const state = JSON.parse(m[1].replace(/undefined/g, 'null'));
  const map = state.note && state.note.noteDetailMap;
  if (!map) throw new Error('页面数据里没有笔记（可能需要登录或 xsec_token 失效）');
  const key = Object.keys(map).find((k) => map[k] && map[k].note);
  if (!key) throw new Error('笔记数据为空');
  return map[key].note;
}

/** note → 任务产物清单：图片直链 + 视频（视频信息原样交给 yt-dlp） */
function noteToItems(note) {
  const images = (note.imageList || [])
    .map((img) => img.urlDefault || img.urlPre || (img.infoList || [])[1] && img.infoList[1].url)
    .filter(Boolean);
  return { type: note.type, title: note.title || note.desc || '', images };
}

module.exports = { isXhsUrl, extractUrl, fetchNote, noteToItems, PAGE_HEADERS, UA };
