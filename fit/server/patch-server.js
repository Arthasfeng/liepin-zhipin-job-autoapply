#!/usr/bin/env node
/**
 * 源圈职场经济（job-board）数据扩展补丁 —— 一次性执行，可重复跑（幂等）
 *
 * 目标：让 /api/upload 能接收 event_type='jd' 的岗位记录，落独立 JSONL，
 *      并异步导入 SQLite，供后续统计分析。不改动原有事件统计链路。
 *
 * 安全：每处替换都带断言；任何一处匹配数不是 1 就整体放弃、不写文件。
 * 执行前自动备份 server.js。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DIR = '/volume2/web/job-board';
const FILE = path.join(DIR, 'server.js');

let src = fs.readFileSync(FILE, 'utf8');
const originalLen = src.length;

if (src.indexOf('JD 数据扩展') >= 0) {
  console.log('已打过补丁，跳过（幂等）');
  process.exit(0);
}

const edits = [];

/* ---------- 1) 常量 ---------- */
edits.push({
  name: 'JD 目录常量',
  from: "if (!fs.existsSync(RISK_DIR)) fs.mkdirSync(RISK_DIR, { recursive: true });",
  to: `if (!fs.existsSync(RISK_DIR)) fs.mkdirSync(RISK_DIR, { recursive: true });

// ===== JD 数据扩展 (2026-10-31) =====
// 投递途中采集的岗位明细（标题/公司/城市/薪资/要求列表）落独立 JSONL，
// 不进 events.json —— 那里已经是 30MB 级，每条 JD 带要求数组，混进去会拖垮聚合。
// JSONL 先落盘保证不丢，再异步导入 SQLite 供统计查询。
const JD_DIR = path.join(DATA_DIR, 'jd');
const JD_FILE = path.join(JD_DIR, 'jd.jsonl');
const JD_DB = path.join(JD_DIR, 'jd.sqlite');
if (!fs.existsSync(JD_DIR)) fs.mkdirSync(JD_DIR, { recursive: true });`,
});

/* ---------- 2) 判定 + 落库 + 查询 ---------- */
edits.push({
  name: 'JD 处理函数',
  from: "function storeRiskEvent(e, client) {",
  to: `function isJdEvent(e) {
  return String((e && e.event_type) || '') === 'jd';
}

/** JD 记录入库：append-only 写 JSONL，再异步导入 SQLite */
function storeJdEvent(e, client) {
  const j = (e && e.jd) || {};
  const rec = {
    uid: e.uid || j.uid || '',
    jd_hash: j.jd_hash || '',
    client: client || '',
    account: e.account || j.account || '',
    platform: e.platform || j.platform || '',
    keyword: e.keyword || j.keyword || '',
    title: e.job_title || j.title || '',
    company: e.company || j.company || '',
    company_stage: j.company_stage || '',
    industry: j.industry || '',
    company_size: j.company_size || '',
    city: e.city || j.city || '',
    district: j.district || '',
    salary: e.salary || j.salary || '',
    salary_min: (j.salary_min_k === undefined ? null : j.salary_min_k),
    salary_max: (j.salary_max_k === undefined ? null : j.salary_max_k),
    must: Array.isArray(j.must) ? j.must.slice(0, 30) : [],
    nice: Array.isArray(j.nice) ? j.nice.slice(0, 20) : [],
    tags: Array.isArray(j.tags) ? j.tags.slice(0, 20) : [],
    url: j.url || '',
    source: j.source || 'app',
    applied: !!j.applied,
    applied_at: j.applied_at || null,
    seen: j.seen || 1,
    revisions: j.revisions || 1,
    first_seen: j.first_seen || '',
    last_seen: j.last_seen || '',
    ts: e.ts || new Date().toISOString(),
  };
  if (!rec.title) return false;
  try {
    fs.appendFileSync(JD_FILE, JSON.stringify(rec) + '\\n');
  } catch (err) {
    try {
      fs.appendFileSync(path.join(JD_DIR, 'error.log'),
        new Date().toISOString() + ' append failed: ' + err.message + '\\n');
    } catch (e2) {}
    return false;
  }
  scheduleJdImport();
  return true;
}

// SQLite 导入节流：一次上报可能带几十条 JD，5 秒内只导一次
let _jdImportTimer = null;
function scheduleJdImport() {
  if (_jdImportTimer) return;
  _jdImportTimer = setTimeout(function () {
    _jdImportTimer = null;
    try {
      const cp = require('child_process');
      cp.execFile('python3', [path.join(JD_DIR, 'import.py')], { timeout: 120000 }, function (err) {
        if (err) {
          try {
            fs.appendFileSync(path.join(JD_DIR, 'error.log'),
              new Date().toISOString() + ' import failed: ' + err.message + '\\n');
          } catch (e) {}
        }
      });
    } catch (e) {}
  }, 5000);
}

/** 读 JD 列表：优先 SQLite（已建库），否则回退 JSONL */
function getJdList(limit, offset, q) {
  const lim = Math.max(1, Math.min(parseInt(limit) || 100, 2000));
  const off = Math.max(0, parseInt(offset) || 0);
  if (fs.existsSync(JD_DB)) {
    try {
      const cp = require('child_process');
      let sql = 'SELECT uid,title,company,company_stage,city,salary,salary_min,salary_max,' +
        'must,nice,tags,url,platform,account,keyword,source,seen,revisions,first_seen,last_seen,applied,applied_at ' +
        'FROM jobs';
      const where = [];
      if (q) {
        const safe = String(q).replace(/'/g, "''");
        where.push("(title LIKE '%" + safe + "%' OR company LIKE '%" + safe + "%' OR must LIKE '%" + safe + "%')");
      }
      if (where.length) sql += ' WHERE ' + where.join(' AND ');
      sql += ' ORDER BY last_seen DESC LIMIT ' + lim + ' OFFSET ' + off;
      const out = cp.execFileSync('sqlite3', ['-json', JD_DB, sql], { timeout: 30000 }).toString();
      const rows = out.trim() ? JSON.parse(out) : [];
      rows.forEach(function (r) {
        try { r.must = r.must ? JSON.parse(r.must) : []; } catch (e) { r.must = []; }
        try { r.nice = r.nice ? JSON.parse(r.nice) : []; } catch (e) { r.nice = []; }
        try { r.tags = r.tags ? JSON.parse(r.tags) : []; } catch (e) { r.tags = []; }
      });
      const cnt = cp.execFileSync('sqlite3', [JD_DB, 'SELECT COUNT(*) FROM jobs'], { timeout: 15000 }).toString().trim();
      return { total: parseInt(cnt) || rows.length, limit: lim, offset: off, source: 'sqlite', rows: rows };
    } catch (e) { /* 落到 JSONL 兜底 */ }
  }
  return { total: null, limit: lim, offset: off, source: 'jsonl', rows: jdReadLatest(lim) };
}

/** JSONL 兜底：按 uid 取最后一次出现 */
function jdReadLatest(limit) {
  try {
    if (!fs.existsSync(JD_FILE)) return [];
    const lines = fs.readFileSync(JD_FILE, 'utf8').split('\\n').filter(Boolean);
    const map = new Map();
    lines.forEach(function (l) {
      try {
        const r = JSON.parse(l);
        if (r.uid) map.set(r.uid, r);
      } catch (e) {}
    });
    return Array.from(map.values()).slice(-limit).reverse();
  } catch (e) { return []; }
}

function getJdStats() {
  const list = jdReadLatest(100000);
  const byCity = {}, byPlatform = {}, byKeyword = {};
  let withSalary = 0, appliedCount = 0;
  list.forEach(function (r) {
    byCity[r.city || '-'] = (byCity[r.city || '-'] || 0) + 1;
    byPlatform[r.platform || '-'] = (byPlatform[r.platform || '-'] || 0) + 1;
    byKeyword[r.keyword || '-'] = (byKeyword[r.keyword || '-'] || 0) + 1;
    if (r.salary_min != null) withSalary++;
    if (r.applied) appliedCount++;
  });
  return { total: list.length, withSalary: withSalary, applied: appliedCount, byCity: byCity, byPlatform: byPlatform, byKeyword: byKeyword };
}

function storeRiskEvent(e, client) {`,
});

/* ---------- 3) upload 分流 ---------- */
edits.push({
  name: 'upload 计数变量',
  from: "    let riskCount = 0;",
  to: "    let riskCount = 0;\n    let jdCount = 0;",
});

edits.push({
  name: 'upload 分流 JD',
  from: "      if (isRiskEvent(e)) { if (storeRiskEvent(e, client)) riskCount++; continue; }",
  to: `      if (isRiskEvent(e)) { if (storeRiskEvent(e, client)) riskCount++; continue; }
      if (isJdEvent(e)) { if (storeJdEvent(e, client)) jdCount++; continue; }`,
});

edits.push({
  name: 'upload 回执带 jd 计数',
  from: "    send(res, 200, { ok: true, received: events.length, risk: riskCount });",
  to: "    send(res, 200, { ok: true, received: events.length, risk: riskCount, jd: jdCount });",
});

/* ---------- 4) 读取接口 ---------- */
edits.push({
  name: 'JD 查询接口',
  from: `    if (p === '/api/events') {
      const limit = Math.min(parseInt(url.searchParams.get('limit')) || 100, 500);
      return send(res, 200, getEvents(range, fromStr, toStr, limit));
    }`,
  to: `    if (p === '/api/events') {
      const limit = Math.min(parseInt(url.searchParams.get('limit')) || 100, 500);
      return send(res, 200, getEvents(range, fromStr, toStr, limit));
    }
    // ===== JD 明细（投递途中采集的真实岗位）=====
    if (p === '/api/jd' && req.method === 'GET') {
      return send(res, 200, getJdList(
        url.searchParams.get('limit'),
        url.searchParams.get('offset'),
        url.searchParams.get('q')
      ));
    }
    if (p === '/api/jd/stats' && req.method === 'GET') {
      return send(res, 200, getJdStats());
    }
    if (p === '/api/jd/export' && req.method === 'GET') {
      const rows = getJdList(2000, 0, url.searchParams.get('q')).rows;
      if ((url.searchParams.get('format') || 'json') === 'csv') {
        const head = ['title', 'company', 'city', 'salary', 'must', 'url', 'platform', 'last_seen'];
        const esc = function (v) {
          const s = Array.isArray(v) ? v.join(' / ') : String(v == null ? '' : v);
          return '"' + s.replace(/"/g, '""') + '"';
        };
        const csv = [head.join(',')].concat(rows.map(function (r) {
          return head.map(function (k) { return esc(r[k]); }).join(',');
        })).join('\\n');
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': Buffer.byteLength(csv) });
        return res.end(csv);
      }
      return send(res, 200, { total: rows.length, rows: rows });
    }`,
});

/* ---------- 执行 ---------- */
let out = src;
for (const ed of edits) {
  const n = out.split(ed.from).length - 1;
  if (n !== 1) {
    console.error('ABORT: 「' + ed.name + '」匹配 ' + n + ' 次（应为 1），未写入任何改动');
    process.exit(2);
  }
  out = out.replace(ed.from, ed.to);
}

const backup = path.join(DIR, 'server.js.bak-jd-' + Date.now());
fs.writeFileSync(backup, src);
fs.writeFileSync(FILE + '.tmp', out);
fs.renameSync(FILE + '.tmp', FILE);

console.log('OK 补丁已应用');
console.log('  原大小 ' + originalLen + ' → ' + out.length + ' 字节');
console.log('  备份 ' + backup);
