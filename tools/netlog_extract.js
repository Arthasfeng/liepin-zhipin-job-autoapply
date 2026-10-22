#!/usr/bin/env node
// netlog 解析：把 Chrome .netlog 提炼成"请求时间线 + 是否命中拦截域名"，供风控反编译。
// 用法: node netlog_extract.js <file.netlog> [--full]
const fs = require('fs');
const file = process.argv[2];
const FULL = process.argv.indexOf('--full') >= 0;
if (!file) { console.log('usage: node netlog_extract.js <file.netlog>'); process.exit(1); }
const raw = fs.readFileSync(file, 'utf8');
const mtime = fs.statSync(file).mtimeMs;

// --- constants（可能是 {"constants":{...}, 未闭合）---
let constants = {};
const mi = raw.indexOf('"events":');
const constPart = (mi >= 0 ? raw.slice(0, mi) : raw).trim().replace(/,\s*$/, '');
try { constants = JSON.parse(constPart + '}').constants || {}; } catch (e) { constants = {}; }
const types = constants.logEventTypes || {};

// --- 事件（一行一个；容忍未闭合的尾行）---
let evText = (mi >= 0 ? raw.slice(mi + '"events":'.length) : '');
evText = evText.replace(/^\s*\[/, '');
const events = [];
for (let ln of evText.split('\n')) {
  ln = ln.trim(); if (!ln) continue;
  if (ln === ']' || ln === ']}' || ln[0] !== '{') continue;
  ln = ln.replace(/,\s*$/, '');
  try { events.push(JSON.parse(ln)); } catch (e) {}
}
const nameOf = (t) => (types[t] || String(t));

// --- 收集带 url 的事件 / 状态码 ---
const reqs = [];      // {t,src,type,url,method}
const statusBySrc = {}; // srcId -> status
for (const e of events) {
  const nm = nameOf(e.type);
  const p = e.params || {};
  if (p.url) reqs.push({ t: Number(e.time), src: e.source && e.source.id, type: nm, url: String(p.url), method: p.method || '' });
  if (/READ_RESPONSE_HEADERS|RECV_HEADERS/i.test(nm) && p.headers) {
    let st = '';
    const h = p.headers;
    if (Array.isArray(h)) { for (const kv of h) { if (Array.isArray(kv) && kv[0] === ':status') st = kv[1]; } }
    if (!st && p.line) { const mm = /HTTP\/[\d.]+\s+(\d{3})/.exec(p.line); if (mm) st = mm[1]; }
    if (st && e.source) statusBySrc[e.source.id] = st;
  }
}
reqs.sort((a, b) => a.t - b.t);

// --- 时间基准：用文件 mtime 反推绝对时间 ---
const maxT = reqs.length ? reqs[reqs.length - 1].t : 0;
const wall = (t) => new Date(mtime - (maxT - t)).toISOString().replace('T', ' ').slice(0, 23);

// --- 输出：去重连续同 URL，标注拦截域名 ---
const INTERCEPT = /safe\.liepin|captchaPage|\/v\/intercept\/|risk|verify/i;
const isLiepin = (u) => /liepin\.com/i.test(u);
let last = '', interceptHits = 0, liepinT = [];
const out = [];
for (const r of reqs) {
  if (r.url === last && !FULL) continue;
  last = r.url;
  const st = statusBySrc[r.src] || '';
  const hit = INTERCEPT.test(r.url);
  if (hit) interceptHits++;
  if (isLiepin(r.url)) liepinT.push(r.t);
  out.push({ wall: wall(r.t), st, hit, method: r.method, url: r.url });
}

console.log('# netlog: ' + file);
console.log('# size=' + raw.length + '  events=' + events.length + '  requests(with url)=' + reqs.length);
console.log('# 拦截域名命中(safe.liepin/captcha/intercept/verify): ' + interceptHits + ' 条');
if (out.length) {
  console.log('  时间(本地/UTC基准=文件修改时间)  状态  方法  URL');
  for (const o of out) console.log('  ' + o.wall + '  ' + (o.st || '   ').padEnd(4) + ' ' + (o.method || 'GET').padEnd(4) + (o.hit ? ' ⛔ ' : '    ') + o.url.slice(0, 120));
}
// liepin 域请求间隔
if (liepinT.length >= 2) {
  const gaps = [];
  for (let i = 1; i < liepinT.length; i++) gaps.push(liepinT[i] - liepinT[i - 1]);
  gaps.sort((a, b) => a - b);
  const med = gaps[Math.floor(gaps.length / 2)];
  const max = gaps[gaps.length - 1];
  console.log('# liepin 域请求数=' + liepinT.length + '  相邻间隔中位数=' + med + 'ms  最大=' + max + 'ms  最小=' + gaps[0] + 'ms');
}
