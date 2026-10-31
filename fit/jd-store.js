/**
 * JD 本地仓（v2 / P1.5）
 *
 * 定位：采集到的真实岗位先用本地 NDJSON 落地，再异步同步到服务器。
 * 理由：Mini 可能离线、看板服务可能断，采到的数据不能丢（沿用 jobboard-collector
 * 的"先本地后上报"原则）。
 *
 * 去重口径：
 *   uid      = platform | company | title | city        ← 同一个岗位
 *   jd_hash  = uid | salary | must 全文                ← JD 内容版本
 *   同一 uid 重复出现 → 累加 seen、更新 last_seen，不重复入库
 *
 * 纯 Node 内置模块，零依赖。
 */
'use strict';

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var INSTANCE = require('../config/instance');

var DIR = path.join(INSTANCE.DATA_DIR, 'jd');
var FILE = path.join(DIR, 'jobs.ndjson');

function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function n(s) { return String(s == null ? '' : s).replace(/[\s\u3000]+/g, '').toLowerCase(); }

function uidOf(rec) {
  return sha1([n(rec.platform), n(rec.company), n(rec.title), n(rec.city)].join('|'));
}
function jdHashOf(rec) {
  return sha1([uidOf(rec), n(rec.salary), (rec.must || []).map(n).join('|')].join('|'));
}

function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) {} }

/** 读全部记录（NDJSON，一行一条） */
function all() {
  ensureDir();
  if (!fs.existsSync(FILE)) return [];
  var out = [];
  fs.readFileSync(FILE, 'utf8').split('\n').forEach(function (line) {
    line = line.trim();
    if (!line) return;
    try { out.push(JSON.parse(line)); } catch (e) { /* 跳过坏行，不影响其余数据 */ }
  });
  return out;
}

/** 重写整个文件（记录量小，几百到几千条，原子写） */
function rewrite(records) {
  ensureDir();
  var tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, records.map(function (r) { return JSON.stringify(r); }).join('\n') + '\n');
  fs.renameSync(tmp, FILE);
}

/**
 * 入库一条岗位。
 * @returns {{added:boolean, updated:boolean, id:string, reason?:string}}
 */
function add(rec) {
  if (!rec || !rec.title) return { added: false, updated: false, id: '', reason: 'missing title' };

  var now = new Date().toISOString();
  var uid = uidOf(rec);
  var hash = jdHashOf(rec);
  var records = all();
  var idx = -1;
  for (var i = 0; i < records.length; i++) { if (records[i].uid === uid) { idx = i; break; } }

  if (idx >= 0) {
    var old = records[idx];
    old.seen = (old.seen || 1) + 1;
    old.last_seen = now;
    if (old.jd_hash !== hash) {
      // 内容变了（薪资/要求更新）：保留新内容，但记下版本变化
      old.jd_hash = hash;
      old.revisions = (old.revisions || 1) + 1;
      old.salary = rec.salary != null ? rec.salary : old.salary;
      old.must = rec.must || old.must;
      old.nice = rec.nice || old.nice;
      old.description = rec.description || old.description;
      records[idx] = old;
      rewrite(records);
      return { added: false, updated: true, id: uid };
    }
    rewrite(records);
    return { added: false, updated: false, id: uid, reason: 'duplicate' };
  }

  var doc = {
    uid: uid,
    jd_hash: hash,
    platform: rec.platform || '',
    account: rec.account || '',
    keyword: rec.keyword || '',
    title: rec.title || '',
    company: rec.company || '',
    company_stage: rec.company_stage || '',
    industry: rec.industry || '',
    company_size: rec.company_size || '',
    city: rec.city || '',
    district: rec.district || '',
    salary: rec.salary || '',
    salary_min_k: rec.salary_min_k == null ? null : rec.salary_min_k,
    salary_max_k: rec.salary_max_k == null ? null : rec.salary_max_k,
    must: rec.must || [],
    nice: rec.nice || [],
    description: rec.description || '',
    tags: rec.tags || [],
    url: rec.url || '',
    source: rec.source || 'app',
    seen: 1,
    revisions: 1,
    first_seen: now,
    last_seen: now,
    applied: !!rec.applied,
    applied_at: rec.applied_at || null,
  };
  records.push(doc);
  rewrite(records);
  return { added: true, updated: false, id: uid };
}

function stats() {
  var rs = all();
  var byPlatform = {}, byCity = {}, applied = 0;
  rs.forEach(function (r) {
    byPlatform[r.platform || '-'] = (byPlatform[r.platform || '-'] || 0) + 1;
    byCity[r.city || '-'] = (byCity[r.city || '-'] || 0) + 1;
    if (r.applied) applied++;
  });
  return { total: rs.length, applied: applied, byPlatform: byPlatform, byCity: byCity };
}

/** 导出成 rank.js 能直接吃的格式 */
function exportJobs(outFile) {
  var jobs = all().map(function (r) {
    return {
      id: r.uid.slice(0, 8),
      title: r.title, company: r.company, company_stage: r.company_stage,
      city: r.city, salary: r.salary, must: r.must, nice: r.nice,
      description: r.description, url: r.url, platform: r.platform,
    };
  });
  var target = outFile || path.join(DIR, 'export-jobs.json');
  fs.writeFileSync(target, JSON.stringify(jobs, null, 2));
  return { file: target, count: jobs.length };
}

module.exports = { add: add, all: all, stats: stats, exportJobs: exportJobs, uidOf: uidOf, jdHashOf: jdHashOf, FILE: FILE, DIR: DIR };
