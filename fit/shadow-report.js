#!/usr/bin/env node
/**
 * 影子模式日报（v2）
 *
 * 用法：
 *   node fit/shadow-report.js            # 最近 7 天
 *   node fit/shadow-report.js --days 1   # 只看今天
 *   node fit/shadow-report.js --all      # 全部
 *
 * 回答三个问题：
 *   1. 分数分布长什么样（决定阈值该定在哪）
 *   2. 各档闸门会砍掉多少（投递量会降到多少）
 *   3. JD 抓到了几条任职要求（抓取质量够不够做校准）
 */
'use strict';

var shadow = require('./shadow');

function arg(name, def) {
  var i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  var v = process.argv[i + 1];
  if (v && v.indexOf('--') !== 0) return v;
  return true;
}

var ALL = arg('all', false);
var DAYS = parseInt(arg('days', '7'), 10) || 7;

var rows = shadow.all();
if (!rows.length) {
  console.log('还没有影子数据：' + shadow.FILE);
  process.exit(0);
}

var cutoff = ALL ? '' : new Date(Date.now() - DAYS * 86400000).toISOString();
var rows2 = ALL ? rows : rows.filter(function (r) { return r.ts >= cutoff; });

if (!rows2.length) {
  console.log('最近 ' + DAYS + ' 天没有新数据（总记录 ' + rows.length + ' 条）');
  process.exit(0);
}

// 去重：同一岗位多次扫到只算一次（按 title|company|city）
var seen = {};
var uniq = [];
rows2.forEach(function (r) {
  var k = [r.title || '', r.company || '', r.city || ''].join('|');
  if (seen[k]) { seen[k].times++; return; }
  r.times = 1;
  seen[k] = r;
  uniq.push(r);
});

function pct(a, b) { return b ? (a / b * 100).toFixed(1) + '%' : '-'; }
function pad(s, n) { s = String(s == null ? '' : s); var w = 0; for (var i = 0; i < s.length; i++) w += s.charCodeAt(i) > 255 ? 2 : 1; return s + ' '.repeat(Math.max(0, n - w)); }

console.log('');
console.log('影子评分日报  ' + (ALL ? '（全部）' : '最近 ' + DAYS + ' 天'));
console.log('记录 ' + rows2.length + ' 条，去重岗位 ' + uniq.length + ' 个');
console.log('数据文件：' + shadow.FILE);
console.log('');

// 1) 分数分布
var bands = { '<45': 0, '45-59': 0, '60-69': 0, '70-74': 0, '75-84': 0, '≥85': 0 };
uniq.forEach(function (r) {
  var s = r.score || 0;
  if (s < 45) bands['<45']++;
  else if (s < 60) bands['45-59']++;
  else if (s < 70) bands['60-69']++;
  else if (s < 75) bands['70-74']++;
  else if (s < 85) bands['75-84']++;
  else bands['≥85']++;
});
console.log('一、分数分布（去重后）');
Object.keys(bands).forEach(function (k) {
  var bar = '#'.repeat(Math.round(bands[k] / uniq.length * 50));
  console.log('  ' + pad(k, 7) + pad(bands[k], 6) + pad(pct(bands[k], uniq.length), 8) + bar);
});

// 2) 各档闸门
console.log('');
console.log('二、若开闸，各档保留多少');
var byDay = {};
uniq.forEach(function (r) {
  var d = (r.ts || '').slice(0, 10);
  byDay[d] = byDay[d] || { n: 0, t60: 0, t65: 0, t70: 0, t75: 0 };
  byDay[d].n++;
  ['t60', 't65', 't70', 't75'].forEach(function (t) { if (r.pass_at && r.pass_at[t]) byDay[d][t]++; });
});
var days = Object.keys(byDay).sort();
var avgDays = Math.max(1, days.length);
console.log('  ' + pad('阈值', 8) + pad('保留', 8) + pad('占比', 10) + '日均');
['t60', 't65', 't70', 't75'].forEach(function (t) {
  var n = uniq.filter(function (r) { return r.pass_at && r.pass_at[t]; }).length;
  console.log('  ' + pad('≥' + t.slice(1), 8) + pad(n, 8) + pad(pct(n, uniq.length), 10) + (n / avgDays).toFixed(1));
});
console.log('  有效天数 ' + days.length + ' 天');

// 3) JD 抓取质量
console.log('');
console.log('三、JD 抓取质量');
var withMust = uniq.filter(function (r) { return r.has_must; });
console.log('  拿到任职要求: ' + withMust.length + '/' + uniq.length + ' (' + pct(withMust.length, uniq.length) + ')');
if (withMust.length) {
  var avgMust = withMust.reduce(function (s, r) { return s + (r.must_count || 0); }, 0) / withMust.length;
  console.log('  平均要求条数: ' + avgMust.toFixed(1));
}
var noCity = uniq.filter(function (r) { return !r.city; }).length;
var noSal = uniq.filter(function (r) { return !r.salary; }).length;
console.log('  缺城市: ' + noCity + ' (' + pct(noCity, uniq.length) + ')   缺薪资: ' + noSal + ' (' + pct(noSal, uniq.length) + ')');

// 4) 结论分布
console.log('');
console.log('四、结论分布');
var verd = {};
uniq.forEach(function (r) { verd[r.verdict] = (verd[r.verdict] || 0) + 1; });
Object.keys(verd).sort(function (a, b) { return verd[b] - verd[a]; }).forEach(function (k) {
  console.log('  ' + pad(k, 12) + pad(verd[k], 6) + pct(verd[k], uniq.length));
});

// 5) 最高分
console.log('');
console.log('五、分数最高的 15 个');
uniq.slice().sort(function (a, b) { return (b.score || 0) - (a.score || 0); }).slice(0, 15).forEach(function (r) {
  console.log('  [' + pad(r.score, 4) + '] ' + pad((r.title || '').slice(0, 24), 26) + pad((r.company || '-').slice(0, 14), 16) + pad(r.city || '-', 8) + pad(r.salary || '-', 12) + '要求' + (r.must_count || 0));
});

console.log('');
