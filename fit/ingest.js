#!/usr/bin/env node
/**
 * JD 采集入口（v2 / P1.5）
 *
 * 三种来源统一走这里，保证去重口径一致：
 *   1. App 内投递途中自动采集（jobboard-collector.recordJD）
 *   2. 浏览器扩展 / 人工粘贴（本 CLI）
 *   3. 历史导出文件批量导入（JSON / NDJSON）
 *
 * 用法：
 *   node fit/ingest.js --text job.txt --title 客服总监 --company 某公司 --city 杭州 --platform liepin
 *   node fit/ingest.js --file jobs.json          # 结构化的岗位数组
 *   node fit/ingest.js --ndjson jobs.ndjson      # 一行一条
 *   node fit/ingest.js --stats                   # 看本地仓概况
 *   node fit/ingest.js --export [out.json]       # 导出给 rank.js 直接评分
 */
'use strict';

var fs = require('fs');
var path = require('path');
var store = require('./jd-store');
var extract = require('./jd-extract');

function arg(name, def) {
  var i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  var v = process.argv[i + 1];
  return (v && v.indexOf('--') !== 0) ? v : true;
}

var stats = arg('stats');
var exp = arg('export');

if (stats) {
  var st = store.stats();
  console.log('本地 JD 仓：' + store.FILE);
  console.log('总数 ' + st.total + '，已投递 ' + st.applied);
  console.log('平台：' + JSON.stringify(st.byPlatform));
  console.log('城市：' + JSON.stringify(st.byCity));
  process.exit(0);
}

if (exp) {
  var outFile = typeof exp === 'string' ? exp : undefined;
  var r0 = store.exportJobs(outFile);
  console.log('已导出 ' + r0.count + ' 条 → ' + r0.file);
  process.exit(0);
}

var textFile = arg('text');
var jsonFile = arg('file');
var ndjsonFile = arg('ndjson');

if (!textFile && !jsonFile && !ndjsonFile) {
  console.log('用法见文件头注释；先跑 --stats 看现有数据。');
  process.exit(1);
}

var added = 0, updated = 0, dup = 0;

function ingestOne(rec) {
  var r = store.add(rec);
  if (r.added) added++; else if (r.updated) updated++; else dup++;
  return r;
}

if (textFile) {
  var raw = fs.readFileSync(textFile, 'utf8');
  var parsed = extract.parseJD(raw, {
    title: arg('title', '') || '',
    company: arg('company', '') || '',
    city: arg('city', '') || '',
    salary: arg('salary', '') || '',
  });
  parsed.platform = arg('platform', 'manual');
  parsed.source = 'manual';
  parsed.url = arg('url', '') || '';
  var res = ingestOne(parsed);
  console.log(JSON.stringify({ result: res, parsed: parsed }, null, 2));
}

if (jsonFile) {
  var arr = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  if (!Array.isArray(arr)) arr = [arr];
  arr.forEach(function (j) {
    // 已是结构化字段就直接入库；只有 raw 文本才解析
    var rec = j.raw ? extract.parseJD(j.raw, j) : j;
    rec.source = rec.source || 'file';
    ingestOne(rec);
  });
}

if (ndjsonFile) {
  fs.readFileSync(ndjsonFile, 'utf8').split('\n').forEach(function (line) {
    line = line.trim();
    if (!line) return;
    try { ingestOne(JSON.parse(line)); } catch (e) { /* 跳过坏行 */ }
  });
}

console.log('入库：新增 ' + added + '，更新 ' + updated + '，重复跳过 ' + dup);
console.log('仓库：' + store.FILE);
