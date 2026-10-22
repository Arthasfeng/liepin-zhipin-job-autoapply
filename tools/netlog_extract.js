#!/usr/bin/env node
// netlog 解析 v2: Chrome .netlog -> 请求时间线(方法/URL/状态码/重定向链) + 拦截域名命中 + liepin 请求间隔
// 用法: node netlog_extract.js <file.netlog> [--full] [--all]
const fs = require('fs');
const file = process.argv[2];
const FULL = process.argv.indexOf('--full') >= 0;
const ALL = process.argv.indexOf('--all') >= 0;
if (!file) { console.log('usage: node netlog_extract.js <file.netlog>'); process.exit(1); }
const raw = fs.readFileSync(file, 'utf8');
const mtime = fs.statSync(file).mtimeMs;

function extractConstants(raw) {
  const key = '"constants"'; let i = raw.indexOf(key); if (i < 0) return {};
  let b = raw.indexOf('{', i + key.length); if (b < 0) return {};
  let d = 0, s = false, esc = false;
  for (let j = b; j < raw.length; j++) {
    const ch = raw[j];
    if (s) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') s = false; continue; }
    if (ch === '"') { s = true; continue; }
    if (ch === '{') d++; else if (ch === '}') { d--; if (d === 0) { try { return JSON.parse(raw.slice(b, j + 1)); } catch (e) { return {}; } } }
  }
  return {};
}
const consts = extractConstants(raw);
const types = consts.logEventTypes || {};
const id2name = {};
for (const k of Object.keys(types)) { const v = types[k]; if (typeof v === 'number') id2name[v] = k; else id2name[k] = v; }
const nameOf = (t) => id2name[t] || ('#' + t);

const mi = raw.indexOf('"events":');
let evText = (mi >= 0 ? raw.slice(mi + 9) : '').replace(/^\s*\[/, '');
const events = [];
for (let ln of evText.split('\n')) {
  ln = ln.trim(); if (!ln || ln[0] !== '{') continue;
  ln = ln.replace(/,\s*$/, '');
  try { events.push(JSON.parse(ln)); } catch (e) {}
}

function parseStatus(p) {
  const h = p && p.headers; if (!h) return '';
  const first = Array.isArray(h) ? h[0] : (typeof h === 'string' ? h : '');
  if (typeof first !== 'string') return '';
  let m = /HTTP\/[\d.]+\s+(\d{3})/.exec(first); if (m) return m[1];
  m = /^\s*:status:\s*(\d{3})/.exec(first); if (m) return m[1];
  return '';
}

const reqBySrc = {};
const reqList = [];
for (const e of events) {
  const nm = nameOf(e.type); const p = e.params || {}; const src = e.source && e.source.id;
  const t = Number(e.time);
  const isStart = (nm === 'URL_REQUEST_START_JOB') || (/URL_REQUEST/.test(nm) && /START/.test(nm) && p.url);
  if (isStart && p.url) {
    const r = { t, src, url: String(p.url), method: p.method || 'GET', redir: [], status: '' };
    reqBySrc[src] = r; reqList.push(r);
  } else if (nm === 'URL_REQUEST_REDIRECTED' && p.url && reqBySrc[src]) {
    reqBySrc[src].redir.push(String(p.url));
  } else if (/READ_RESPONSE_HEADERS|RECV_HEADERS/.test(nm)) {
    const st = parseStatus(p); if (!st) continue;
    const dep = p.source_dependency && p.source_dependency.id;
    if (dep != null && reqBySrc[dep]) reqBySrc[dep].status = st;
    else {
      let cand = null;
      for (const r of reqList) { if (r.t <= t && !r.status) cand = r; else if (r.t > t) break; }
      if (cand) cand.status = st;
    }
  }
}
reqList.sort((a, b) => a.t - b.t);

const maxT = reqList.length ? reqList[reqList.length - 1].t : 0;
const wall = (t) => new Date(mtime - (maxT - t)).toISOString().replace('T', ' ').slice(0, 23);
const INTERCEPT = /safe\.liepin|captchaPage|\/v\/intercept\/|api-security-liepin|api-passport/i;
const isLiepin = (u) => /liepin\.com/i.test(u);

let interceptHits = 0; const liepinT = [];
console.log('# netlog: ' + file);
console.log('# size=' + raw.length + '  events=' + events.length + '  requests=' + reqList.length + '  (logEventTypes=' + Object.keys(types).length + ')');
let lastUrl = '';
const lines = [];
for (const r of reqList) {
  const st = r.status || '';
  const hit = INTERCEPT.test(r.url) || r.redir.some(u => INTERCEPT.test(u));
  if (hit) interceptHits++;
  if (isLiepin(r.url)) liepinT.push(r.t);
  if (!ALL && r.url === lastUrl && r.redir.length === 0 && !FULL) { lastUrl = r.url; continue; }
  lastUrl = r.url;
  let txt = '  ' + wall(r.t) + '  ' + (st || '   ').padEnd(4) + ' ' + (r.method || 'GET').padEnd(4) + (hit ? ' ⛔ ' : '    ') + r.url.slice(0, 110);
  if (r.redir.length) txt += '  ⇢ ' + r.redir.map(u => u.slice(0, 70)).join(' ⇢ ');
  lines.push(txt);
}
console.log('# 拦截域名命中(safe.liepin/captcha/intercept/passport/security): ' + interceptHits + ' 条');
lines.forEach(l => console.log(l));
if (liepinT.length >= 2) {
  const gaps = []; for (let i = 1; i < liepinT.length; i++) gaps.push(liepinT[i] - liepinT[i - 1]);
  gaps.sort((a, b) => a - b);
  console.log('# liepin 请求数=' + liepinT.length + '  相邻间隔 中位=' + gaps[Math.floor(gaps.length / 2)] + 'ms 最大=' + gaps[gaps.length - 1] + 'ms 最小=' + gaps[0] + 'ms');
}
