/**
 * 源圈招聘数据看板 — 客户端采集上报模块 V1
 * 著作权: 杭州源源圈圈网络科技有限公司
 * 
 * 职责:
 *  1. 旁路采集投递过程中的职位统计信息 (不改动投递逻辑)
 *  2. 本地缓冲到 JSON 文件
 *  3. 定时上报到看板服务端 (data.organicomm.com)
 * 
 * 用法: 在 index.js 顶部 require, 启动时初始化
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');

// ====== 配置 ======
const SERVER_URL = process.env.JOB_BOARD_URL || 'https://data.organicomm.com';
// 2026-10-05: 缓冲区从 /tmp 迁到持久目录 —— /tmp 会被 macOS 定期清理, 未发出的数据
// 会随之消失（profile 就是这么丢的）。首次在新位置找不到文件时会自动继承旧缓冲。
const PERSIST_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'auto-apply');
const BUFFER_FILE = path.join(PERSIST_DIR, 'job-board-buffer.json');
const LEGACY_BUFFER_FILE = path.join(os.tmpdir(), 'job-board-buffer.json');
const FLUSH_INTERVAL_MS = 10 * 60 * 1000;  // 10分钟刷一次
const MAX_BUFFER = 2000;

let _buffer = [];
let _enabled = false;
let _clientName = '';

/** 读取本地缓冲。三条保证（用户 2026-10-05 明确要求：服务端不通期间的数据必须全部留在本地）:
 *  1) 新位置没有就从旧位置(/tmp)继承, 不丢历史积压
 *  2) 文件解析失败(例如写入中途被杀)只备份、不删除
 *  3) 绝不因为"读失败"就当作没有数据 */
function loadBuffer() {
  var f = BUFFER_FILE, legacy = false;
  try {
    if (!fs.existsSync(f) && fs.existsSync(LEGACY_BUFFER_FILE)) { f = LEGACY_BUFFER_FILE; legacy = true; }
    if (!fs.existsSync(f)) return;
    var arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    _buffer = Array.isArray(arr) ? arr : [];
    if (legacy && _buffer.length) { saveBuffer(); console.log('[JobBoard] 已继承旧位置缓冲 ' + _buffer.length + ' 条'); }
  } catch (e) {
    try { if (fs.existsSync(f)) fs.renameSync(f, f + '.corrupt-' + Date.now()); } catch (e2) {}
    _buffer = [];
    console.log('[JobBoard] 缓冲文件解析失败 → 已备份为 .corrupt-*, 未丢弃');
  }
}

/** 原子写: 先写临时文件再改名, 崩溃不会留下半截 JSON 把积压数据毁掉 */
function saveBuffer() {
  try {
    fs.mkdirSync(path.dirname(BUFFER_FILE), { recursive: true });
    var tmp = BUFFER_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(_buffer));
    fs.renameSync(tmp, BUFFER_FILE);
  } catch (e) {}
}

/** 初始化采集器 */
function init(clientName) {
  _clientName = clientName || 'local';
  _enabled = true;
  loadBuffer();
  // 定期 flush
  setInterval(flush, FLUSH_INTERVAL_MS);
  // 退出时 flush
  process.on('exit', () => { flushSync(); });
  console.log('[JobBoard] 数据采集已启用 → ' + SERVER_URL);
}

/** 记录一个采集事件 */
function record(evt) {
  if (!_enabled) return;
  const e = Object.assign({
    client: _clientName,
    platform: '',
    keyword: '',
    event_type: 'scanned',
    job_title: '',
    company: '',
    city: '',
    salary: '',
    status: '',
    reason: '',                       // 2026-09-22: 跳过/失败原因 (skip_title/继续聊/已处理过/聊天未打开...)
    ts: new Date().toISOString(),
  }, evt);
  _buffer.push(e);
  if (_buffer.length >= MAX_BUFFER) flush();
  saveBuffer();
}

/** 从 DOM 卡片信息生成 scanned 事件 (由平台流程调用) */
function recordScanned(acct, keyword, card) {
  record({
    account: acct ? (acct.id || acct.name || '') : '',
    platform: acct ? acct.platform : (card.platform || ''),
    keyword: keyword || '',
    event_type: 'scanned',
    job_title: card.title || '',
    company: card.company || '',
    city: card.city || '',
    salary: card.salary || '',
    matched_keyword: card.matchedKeyword || '',
  });
}

/** 记录投递结果 */
function recordApplyResult(acct, keyword, result) {
  record({
    account: acct ? (acct.id || acct.name || '') : '',
    platform: acct ? acct.platform : (result.platform || ''),
    keyword: keyword || '',
    event_type: result.status === 'success' ? 'applied' : (result.status === 'skip' ? 'scanned' : 'failed'),
    job_title: result.title || '',
    company: result.company || '',
    status: result.status === 'success' ? 'applied' : (result.status === 'skip' ? 'skip' : 'failed'),
  });
}

/** 记录回复/意向 */
function recordReplied(acct, info) {
  record({
    account: acct ? (acct.id || acct.name || '') : '',
    platform: acct ? acct.platform : (info.platform || ''),
    keyword: info.keyword || '',
    event_type: 'replied',
    job_title: info.title || '',
    company: info.company || '',
    status: 'replied',
  });
}

/**
 * 记录岗位 JD 全文（2026-10-31 新增，v2）
 *
 * 目的：投递途中顺道把真实岗位信息落到服务端，供后续评分校准使用。
 * 与 recordScanned 的区别：那条只记标题/公司/薪资（卡片摘要），
 * 这条带完整任职要求列表与 JD 正文，是"标注集"的原料。
 *
 * 设计：旁路。解析失败不抛错、不阻断投递，只在本地仓留痕。
 */
function recordJD(acct, keyword, jd) {
  try {
    var store = require('./fit/jd-store');
    var rec = {
      platform: acct ? acct.platform : (jd.platform || ''),
      account: acct ? (acct.id || acct.name || '') : '',
      keyword: keyword || '',
      title: jd.title || '',
      company: jd.company || '',
      company_stage: jd.company_stage || '',
      industry: jd.industry || '',
      city: jd.city || '',
      district: jd.district || '',
      salary: jd.salary || '',
      salary_min_k: jd.salary_min_k,
      salary_max_k: jd.salary_max_k,
      must: jd.must || [],
      nice: jd.nice || [],
      description: jd.description || '',
      tags: jd.tags || [],
      url: jd.url || '',
      source: jd.source || 'app',
      applied: !!jd.applied,
      applied_at: jd.applied_at || null,
    };
    var r = store.add(rec);
    // 同步走既有上报通道（字段随 Object.assign 透传，服务端按 event_type 分流）
    record({
      account: rec.account,
      platform: rec.platform,
      keyword: rec.keyword,
      event_type: 'jd',
      job_title: rec.title,
      company: rec.company,
      city: rec.city,
      salary: rec.salary,
      status: r.added ? 'new' : (r.updated ? 'updated' : 'duplicate'),
      uid: r.id,
      jd: rec,
    });
    return r;
  } catch (e) {
    return { added: false, updated: false, id: '', reason: 'recordJD error: ' + e.message };
  }
}


// 2026-10-05: 上报失败后 60 秒重试一次 —— 链路有间歇抖动, 单次失败不代表真的不通;
// 只重试一次, 之后交给 10 分钟定期 flush, 避免链路上长时间不通时反复打。
let _retryTimer = null;
function scheduleRetry() {
  if (_retryTimer) return;
  _retryTimer = setTimeout(function () { _retryTimer = null; flush(); }, 60000);
  if (_retryTimer.unref) _retryTimer.unref();
}

/** 上报失败/恢复本身也是要采集的"真实问题"（用户 2026-10-05: 坚持走公网多用户模式,
 *  就是要让这类真实故障在数据里暴露出来）。只记首次失败 + 一次恢复, 避免失败时雪崩。 */
let _failCount = 0, _failSince = 0;
function noteUploadFailure(reason) {
  _failCount++;
  if (!_failSince) _failSince = Date.now();
  if (_failCount === 1) {
    try { record({ platform: 'system', event_type: 'upload_failure', status: 'failed', reason: '服务端不可达: ' + String(reason).slice(0, 120) }); } catch (e) {}
  }
}
function noteUploadRecovered() {
  if (!_failCount) return;
  var sec = Math.round((Date.now() - (_failSince || Date.now())) / 1000);
  try { record({ platform: 'system', event_type: 'upload_recovered', status: 'ok', reason: '断流 ' + sec + ' 秒后恢复, 期间失败 ' + _failCount + ' 次' }); } catch (e) {}
  _failCount = 0; _failSince = 0;
}

/** 异步 flush 到服务端。核心保证（用户 2026-10-05 要求）: 只有服务端**确认收到**之后
 *  才从本地队列移除; 失败 / 中途被杀 / 网络断开一律原样保留, 等通了再一起上报。
 *  (原实现先 splice 摘除再发送 —— 进程被强杀时这批数据就地蒸发) */
let _inflight = false;
const MAX_BATCH = parseInt(process.env.JOB_BOARD_MAX_BATCH, 10) || 5000;
                                 // 单次上报最多 5000 条（≈2MB, 远低于服务端 20MB 上限）,
                                 // 积压多时自动分批补齐, 保证巨额积压也一定发得出去
                                 // （可用 JOB_BOARD_MAX_BATCH 覆盖, 便于测试分批逻辑）
function flush() {
  if (!_enabled || _buffer.length === 0 || _inflight) return Promise.resolve();
  _inflight = true;
  const batch = _buffer.slice(0, MAX_BATCH);
  const payload = JSON.stringify({ client: _clientName, events: batch });
  return new Promise((resolve) => {
    try {
      const url = new URL(SERVER_URL + '/api/upload');
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request(url, {
        method: 'POST',
        family: 4,   // 2026-10-05: node 默认走 DNS 里的 IPv6 地址（本机 IPv6 不通）→ 超时;
                     // 同机 curl 正常是因为它会回退 IPv4。这是"上报失败"的主要来源。
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => {
          var acked = 0;
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { acked = parseInt((JSON.parse(body) || {}).received, 10) || 0; } catch (e) { acked = 0; }
            if (acked <= 0) acked = batch.length;      // 兼容只回 {ok:true} 的老服务端
          }
          if (acked > 0) {
            _buffer = _buffer.slice(acked);            // 期间新记录的事件在尾部, 不受影响
            saveBuffer();
            console.log('[JobBoard] 上报成功 ' + acked + ' 条 ' + String(body).slice(0, 80));
            noteUploadRecovered();
          } else {
            console.log('[JobBoard] 上报失败 HTTP ' + res.statusCode + ' —— 数据保留在本地, 待服务端恢复后重发');
            noteUploadFailure('HTTP ' + res.statusCode);
            scheduleRetry();
          }
          _inflight = false;
          resolve();
        });
      });
      req.on('error', (err) => {
        console.log('[JobBoard] 上报错误 ' + err.message + ' —— 数据保留在本地, 待服务端恢复后重发');
        noteUploadFailure(err.message);
        scheduleRetry();
        _inflight = false;
        resolve();
      });
      // 超时保护: 服务端无响应时避免 flush 永久挂起 (2026-09-16)
      req.setTimeout(15000, function() { try { req.destroy(new Error('flush timeout')); } catch(e) {} });
      req.write(payload);
      req.end();
    } catch (e) {
      console.log('[JobBoard] 上报异常 ' + e.message + ' —— 数据保留在本地');
      noteUploadFailure(e.message);
      scheduleRetry();
      _inflight = false;
      resolve();
    }
  });
}

/** 同步 flush (进程退出时用) — curl 同步发送，确保数据真正发出 */
function flushSync() {
  if (!_enabled || _buffer.length === 0) return;
  const payload = JSON.stringify({ client: _clientName, events: _buffer });
  try {
    // 2026-09-16 修复: 原实现用异步 http.request + 立即清空 buffer,
    // 进程退出会中断未发出的请求 → 数据永久丢失。改用 curl 同步发送。
    // 2026-10-05: 加 -f（4xx/5xx 视为失败）+ 校验服务端回执 —— 只有真被接收才清本地队列。
    const out = require('child_process').execSync(
      "curl -sf -m 20 -X POST " + JSON.stringify(SERVER_URL + '/api/upload') +
      " -H 'Content-Type: application/json' --data-binary @-",
      { input: payload, timeout: 25000, stdio: ['pipe', 'pipe', 'ignore'] }
    ).toString();
    if (!/"ok"\s*:\s*true/.test(out)) throw new Error('服务端未确认: ' + String(out).slice(0, 120));
    _buffer = [];
    saveBuffer();
    console.log('[JobBoard] 退出前同步上报成功 (' + JSON.parse(payload).events.length + ' 条)');
  } catch (e) {
    console.log('[JobBoard] 退出前同步上报失败(数据保留在本地, 下次运行继续重发): ' + e.message);
    saveBuffer();
  }
}

module.exports = { init, record, recordScanned, recordApplyResult, recordReplied, recordJD, flush };
