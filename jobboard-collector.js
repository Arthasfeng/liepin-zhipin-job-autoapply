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

function loadBuffer() {
  try {
    var f = BUFFER_FILE;
    if (!fs.existsSync(f) && fs.existsSync(LEGACY_BUFFER_FILE)) f = LEGACY_BUFFER_FILE;  // 一次性继承旧缓冲
    if (fs.existsSync(f)) {
      _buffer = JSON.parse(fs.readFileSync(f, 'utf8'));
    }
  } catch (e) { _buffer = []; }
}

function saveBuffer() {
  try {
    fs.mkdirSync(path.dirname(BUFFER_FILE), { recursive: true });
    fs.writeFileSync(BUFFER_FILE, JSON.stringify(_buffer));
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

// 2026-10-05: 上报失败后 60 秒重试一次 —— 链路有间歇抖动, 单次失败不代表真的不通;
// 只重试一次, 之后交给 10 分钟定期 flush, 避免链路上长时间不通时反复打。
let _retryTimer = null;
function scheduleRetry() {
  if (_retryTimer) return;
  _retryTimer = setTimeout(function () { _retryTimer = null; flush(); }, 60000);
  if (_retryTimer.unref) _retryTimer.unref();
}

/** 异步 flush 到服务端 */
function flush() {
  if (!_enabled || _buffer.length === 0) return Promise.resolve();
  const payload = JSON.stringify({ client: _clientName, events: _buffer.splice(0, _buffer.length) });
  saveBuffer();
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
          if (res.statusCode >= 200 && res.statusCode < 300) {
            console.log('[JobBoard] 上报成功 ' + body);
          } else {
            console.log('[JobBoard] 上报失败 HTTP ' + res.statusCode);
            // 失败重新入队
            try { _buffer = JSON.parse(payload).events.concat(_buffer); saveBuffer(); } catch(e){}
            scheduleRetry();
          }
          resolve();
        });
      });
      req.on('error', (err) => {
        console.log('[JobBoard] 上报错误 ' + err.message);
        try { _buffer = JSON.parse(payload).events.concat(_buffer); saveBuffer(); } catch(e){}
        scheduleRetry();
        resolve();
      });
      // 超时保护: 服务端无响应时避免 flush 永久挂起 (2026-09-16)
      req.setTimeout(15000, function() { try { req.destroy(new Error('flush timeout')); } catch(e) {} });
      req.write(payload);
      req.end();
    } catch (e) {
      try { _buffer = JSON.parse(payload).events.concat(_buffer); saveBuffer(); } catch(e2){}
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
    require('child_process').execSync(
      "curl -s -m 20 -X POST " + JSON.stringify(SERVER_URL + '/api/upload') +
      " -H 'Content-Type: application/json' --data-binary @-",
      { input: payload, timeout: 25000, stdio: ['pipe', 'ignore', 'ignore'] }
    );
    _buffer = [];
    saveBuffer();
    console.log('[JobBoard] 退出前同步上报成功 (' + JSON.parse(payload).events.length + ' 条)');
  } catch (e) {
    console.log('[JobBoard] 退出前同步上报失败(保留buffer待下次重发): ' + e.message);
    saveBuffer();
  }
}

module.exports = { init, record, recordScanned, recordApplyResult, recordReplied, flush };
