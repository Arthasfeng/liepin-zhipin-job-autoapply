#!/usr/bin/env node
/**
 * 离线评分器 CLI（v2 / P1）
 *
 * 用法：
 *   node fit/rank.js                        # 用内置夹具跑一遍
 *   node fit/rank.js <jobs.json>            # 跑指定岗位文件
 *   node fit/rank.js <jobs.json> --json     # 输出 JSON（供程序消费）
 *
 * 只读：不投递、不改账号、不联网。产出写到 fit/out/。
 */
'use strict';

var fs = require('fs');
var path = require('path');
var rules = require('./rules');

var ROOT = path.join(__dirname, '..');
var profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'profile.json'), 'utf8'));

var args = process.argv.slice(2);
var jsonOut = args.indexOf('--json') >= 0;
var fileArg = args.filter(function (a) { return a.indexOf('--') !== 0; })[0];
var jobsFile = fileArg || path.join(__dirname, 'fixtures', 'jobs.sample.json');
var jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));

var results = jobs.map(function (j) { var r = rules.scoreJob(profile, j); r.city = j.city || ''; return r; });
results.sort(function (a, b) { return b.total - a.total; });

if (jsonOut) {
  console.log(JSON.stringify({ generated: new Date().toISOString(), source: jobsFile, results: results }, null, 2));
  process.exit(0);
}

// 报表
function pad(s, n) {
  s = String(s == null ? '' : s);
  var w = 0;
  for (var i = 0; i < s.length; i++) w += s.charCodeAt(i) > 255 ? 2 : 1;
  return s + ' '.repeat(Math.max(0, n - w));
}

console.log('');
console.log('源圈求职 · 岗位适配度评分（离线，不投递）');
var pref = profile.preferences;
var salCfg = pref.salary || {};
var cityOrder = (pref.city_tiers || []).map(function (t) { return t.label; }).join(' > ');
console.log('画像：' + profile.identity.name + ' / ' + profile.identity.years_total + '年 / 月薪下限 ' + (salCfg.min_monthly_k || '-') + 'k / 城市偏好 ' + cityOrder + ' > 全国其他');
console.log('样本：' + path.basename(jobsFile) + '（' + jobs.length + ' 个）');
console.log('');
console.log(pad('#', 3) + pad('岗位', 20) + pad('公司', 18) + pad('城市', 8) + pad('总分', 6) + pad('技能', 6) + pad('经验', 6) + pad('岗位族', 8) + pad('方向', 6) + pad('城市分', 8) + pad('环境', 6) + '结论');
console.log('-'.repeat(108));

results.forEach(function (r, i) {
  var d = r.dims || {};
  console.log(
    pad(i + 1, 3) + pad(r.job, 20) + pad(r.company, 18) + pad(r.city || '-', 8) +
    pad(r.total, 6) + pad(d.skill == null ? '-' : d.skill, 6) + pad(d.experience == null ? '-' : d.experience, 6) +
    pad(d.roleFamily == null ? '-' : d.roleFamily, 8) + pad(d.career == null ? '-' : d.career, 6) +
    pad(d.location == null ? '-' : d.location, 8) + pad(d.culture == null ? '-' : d.culture, 6) +
    r.verdict + (d.location != null && d.location < 60 ? '（异地）' : '')
  );
});

console.log('');
console.log('明细：');
results.forEach(function (r) {
  console.log('');
  console.log('[' + r.total + '] ' + r.job + ' @ ' + (r.company || '-') + '  → ' + r.verdict);
  if (r.strengths && r.strengths.length) r.strengths.forEach(function (s) { console.log('   + ' + s); });
  if (r.gaps && r.gaps.length) r.gaps.forEach(function (s) { console.log('   - ' + s); });
  if (r.flags && r.flags.length) r.flags.forEach(function (s) { console.log('   ? ' + s); });
  if (r.reasons && r.reasons.length) console.log('   · ' + r.reasons.join(' | '));
});

// 落盘
var outDir = path.join(__dirname, 'out');
try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) {}
var ymd = new Date().toISOString().slice(0, 10);
var outFile = path.join(outDir, 'shortlist-' + ymd + '.json');
fs.writeFileSync(outFile, JSON.stringify({ generated: new Date().toISOString(), source: jobsFile, results: results }, null, 2));
console.log('');
console.log('结果已写入：' + outFile);
