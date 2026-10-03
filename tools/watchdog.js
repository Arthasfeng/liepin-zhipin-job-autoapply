/**
 * 自动投递 独立看门狗（2026-10-03 事故加固）
 *
 * 为什么需要它: 10/2 卡死事故静默了 11 天。托盘自身的告警全挂在
 * "整轮结束/特定事件"上, 卡死时一个都到不了; 崩溃通知又把 code===null 静默了。
 * 所以这里做一个**独立于托盘代码**的巡检, 由 launchd 每 15 分钟跑, 异常直接推企业微信。
 *
 * 设计要点: 判定依据一律用 repo 内 logs/*.log（持久）, 不依赖 /tmp（macOS 会定期清理）。
 *
 * 检查项:
 *   A) 本轮卡死   — 心跳文件在刷新(说明有运行) 但 updated 超过 8 分钟没动
 *   B) 该跑没跑   — 最近的排程日里, 日志没有"本轮启动"记录
 *   C) 日志异常   — 今日日志出现 STALL / FATAL / 异常退出
 *   D) 数据静默   — 最近几天有运行, 但没有任何一次投递成功
 *
 * 用法: node tools/watchdog.js          (由 launchd 每 15 分钟调用)
 */
var fs = require('fs');
var path = require('path');
var https = require('https');

var ROOT = path.join(__dirname, '..');
var LOG_DIR = path.join(ROOT, 'logs');
var HEARTBEAT = '/tmp/auto-apply-heartbeat.json';
var SCHEDULE = path.join(ROOT, 'config', 'schedule-data.json');
var STATE = path.join(LOG_DIR, 'watchdog-state.json');
var COOLDOWN_MS = 30 * 60 * 1000;
var DAY_MAP = [6, 0, 1, 2, 3, 4, 5];   // JS getDay(0=周日) → 周一=0 的索引

function log(m) {
  var line = '[' + new Date().toISOString() + '] ' + m;
  console.log(line);
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(path.join(LOG_DIR, 'watchdog.log'), line + '\n'); } catch (e) {}
}
// 日期一律本地时区（toISOString 是 UTC, 凌晨会错位到前一天, 2026-10-03 修正）
function ymd(d) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
function logFileFor(d) { return path.join(LOG_DIR, 'run-' + ymd(d) + '.log'); }
function readLog(d) { try { return fs.readFileSync(logFileFor(d), 'utf8'); } catch (e) { return ''; } }

function webhook() {
  try {
    var f = path.join(ROOT, 'config', 'notify.local.json');
    if (fs.existsSync(f)) return String((JSON.parse(fs.readFileSync(f, 'utf8')) || {}).wecomWebhook || '');
  } catch (e) {}
  return String(process.env.WECOM_WEBHOOK || '');
}
function loadState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return {}; } }
function saveState(s) { try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s)); } catch (e) {} }

function alertOnce(key, text) {
  var st = loadState();
  var now = Date.now();
  if (st[key] && now - st[key] < COOLDOWN_MS) { log('冷却中, 跳过告警 ' + key); return false; }
  st[key] = now;
  saveState(st);
  var url = webhook();
  if (!/^https?:\/\//i.test(url)) { log('未配置 webhook, 告警仅落日志: ' + key); return false; }
  try {
    var body = JSON.stringify({ msgtype: 'text', text: { content: text } });
    var u = new URL(url);
    var req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, function (res) { res.resume(); log('告警已发送 ' + key + ' status=' + res.statusCode); });
    req.on('error', function (e) { log('告警发送失败 ' + key + ': ' + e.message); });
    req.end(body);
  } catch (e) { log('告警异常 ' + key + ': ' + e.message); }
  return true;
}

function checks(nowIn) {
  var now = nowIn || Date.now();
  var issues = [];
  var sched = {};
  try { sched = JSON.parse(fs.readFileSync(SCHEDULE, 'utf8')); } catch (e) {}

  // ---- A) 本轮卡死（心跳在刷新, 但真进度停在 8 分钟前）----
  try {
    if (fs.existsSync(HEARTBEAT)) {
      var hb = JSON.parse(fs.readFileSync(HEARTBEAT, 'utf8'));
      var written = hb.written || 0, updated = hb.updated || 0;
      if (now - written < 10 * 60 * 1000 && now - updated > 8 * 60 * 1000) {
        issues.push({ key: 'stalled', text: '🛑 自动投递疑似卡死\n心跳文件仍在刷新, 但已 ' +
          Math.round((now - updated) / 60000) + ' 分钟没有任何进度\n最后进度: ' + (hb.what || '?') + ' (pid=' + hb.pid + ')' });
      }
    }
  } catch (e) { log('检查A失败: ' + e.message); }

  // ---- B) 该跑没跑（看最近 4 天的持久日志）----
  try {
    // 只判定"日志体系建立以来"的日子, 避免刚部署时把历史日期误判为漏跑
    var earliestLog = null;
    try {
      var files = fs.readdirSync(LOG_DIR).filter(function (f) { return /^run-\d{4}-\d{2}-\d{2}\.log$/.test(f); }).sort();
      if (files.length) earliestLog = files[0].slice(4, 14);
    } catch (e) {}
    var missed = [];
    for (var back = 0; back < 4; back++) {
      var d = new Date(now - back * 86400000);
      if ((sched.days || []).indexOf(DAY_MAP[d.getDay()]) < 0) continue;        // 非排程日
      if (back === 0 && new Date(now).getHours() < 9) continue;                  // 今天还没到点, 不苛责
      if (!earliestLog && back > 0) continue;                                    // 从未有过日志: 只判今天
      if (earliestLog && ymd(d) < earliestLog) continue;                         // 日志体系之前的日子不判
      var txt = readLog(d);
      if (!txt) { missed.push(ymd(d) + '(无日志, 托盘可能已退出)'); continue; }
      if (!/托盘启动子进程|本轮启动/.test(txt)) missed.push(ymd(d) + '(0次启动)');
    }
    if (missed.length) {
      issues.push({ key: 'missed-run', text: '📭 自动投递在排程日没有运行: ' + missed.join(', ') +
        '\n说明托盘已退出 或 定时链断了\n(日志目录 ~/Downloads/job-auto-apply/logs/)' });
    }
  } catch (e) { log('检查B失败: ' + e.message); }

  // ---- C) 今日日志异常 ----
  try {
    var t = readLog(new Date(now));
    var todayStr = ymd(new Date(now));
    var tail = t.split('\n').slice(-150).join('\n');
    if (/STALL:/.test(tail)) issues.push({ key: 'stall-log', text: '🛑 日志出现卡死中止记录(STALL)\n请看 ~/Downloads/job-auto-apply/logs/run-' + todayStr + '.log' });
    if (/FATAL|未捕获异常/.test(tail)) issues.push({ key: 'fatal', text: '💀 自动投递进程崩溃(FATAL)\n' + tail.split('\n').filter(function (l) { return /FATAL|未捕获/.test(l); }).slice(-3).join('\n').slice(0, 400) });
    if (/异常退出|子进程退出: code=/.test(tail)) issues.push({ key: 'abnormal-exit', text: '⚠️ 自动投递异常退出\n' + tail.split('\n').filter(function (l) { return /异常退出|子进程退出/.test(l); }).slice(-3).join('\n').slice(0, 400) });
  } catch (e) { log('检查C失败: ' + e.message); }

  // ---- D) 数据静默（最近几天有运行, 但一次成功都没有）----
  try {
    var daysWithRun = 0, anySuccess = false;
    for (var b2 = 0; b2 < 4; b2++) {
      var dd = new Date(now - b2 * 86400000);
      var tt2 = readLog(dd);
      if (!tt2) continue;
      daysWithRun++;
      if (/成功:[1-9]/.test(tt2)) { anySuccess = true; break; }
    }
    if (daysWithRun >= 2 && !anySuccess) {
      issues.push({ key: 'no-success', text: '📉 最近 ' + daysWithRun + ' 天有运行记录, 但没有任何一次投递成功\n疑似: 登录态失效 / 职位池投穿 / 卡死\n看板 data.organicomm.com 若也无新数据, 即为断流' });
    }
  } catch (e) { log('检查D失败: ' + e.message); }

  return issues;
}

if (require.main === module) {
  var issues = checks();
  if (!issues.length) { log('巡检正常'); }
  else {
    issues.forEach(function (it) {
      log('发现问题 [' + it.key + ']: ' + it.text.split('\n')[0]);
      alertOnce(it.key, it.text + '\n时间: ' + new Date().toLocaleString('zh-CN'));
    });
  }
}

module.exports = { checks: checks, alertOnce: alertOnce };
