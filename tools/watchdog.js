/**
 * 自动投递 独立看门狗（2026-10-03 事故加固）
 *
 * 为什么需要它: 10/2 卡死事故静默了 11 天。托盘自身的告警全都挂在
 * "整轮结束/特定事件"上, 卡死时一个都到不了; 崩溃通知又把 code===null 静默了。
 * 所以这里做一个**独立于托盘代码**的巡检, 由 launchd 定时跑, 异常直接推企业微信。
 *
 * 检查项:
 *   A) 本轮卡死     — 心跳文件在刷新(说明有运行) 但 updated 超过 8 分钟没动
 *   B) 该跑没跑     — 排程触发点已过 2 小时, 但今天日志里没有对应的"本轮启动"
 *   C) 日志异常     — 今天日志尾部出现 STALL / 崩溃 / 异常退出
 *   D) 数据静默     — 连续 24 小时没有任何投递成功记录
 *
 * 用法: node tools/watchdog.js          (由 launchd 每 15 分钟调用)
 */
var fs = require('fs');
var path = require('path');
var https = require('https');

var ROOT = path.join(__dirname, '..');
var LOG_DIR = path.join(ROOT, 'logs');
var HEARTBEAT = '/tmp/auto-apply-heartbeat.json';
var STATUS = '/tmp/auto-apply-status.json';
var DAILY = '/tmp/auto-apply-daily-stats.json';
var SCHEDULE = path.join(ROOT, 'config', 'schedule-data.json');
var STATE = '/tmp/auto-apply-watchdog-state.json';
var COOLDOWN_MS = 30 * 60 * 1000;

function log(m) {
  var line = '[' + new Date().toISOString() + '] ' + m;
  console.log(line);
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(path.join(LOG_DIR, 'watchdog.log'), line + '\n'); } catch (e) {}
}

function webhook() {
  try {
    var f = path.join(ROOT, 'config', 'notify.local.json');
    if (fs.existsSync(f)) return String((JSON.parse(fs.readFileSync(f, 'utf8')) || {}).wecomWebhook || '');
  } catch (e) {}
  return String(process.env.WECOM_WEBHOOK || '');
}

function loadState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return {}; } }
function saveState(s) { try { fs.writeFileSync(STATE, JSON.stringify(s)); } catch (e) {} }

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

function todayLog() { return path.join(LOG_DIR, 'run-' + new Date().toISOString().slice(0, 10) + '.log'); }

function checks() {
  var now = Date.now();
  var issues = [];

  // ---- A) 本轮卡死 ----
  try {
    if (fs.existsSync(HEARTBEAT)) {
      var hb = JSON.parse(fs.readFileSync(HEARTBEAT, 'utf8'));
      var written = hb.written || 0;          // 心跳文件最后一次刷新
      var updated = hb.updated || 0;          // 最后一次真进度
      if (now - written < 10 * 60 * 1000 && now - updated > 8 * 60 * 1000) {
        issues.push({ key: 'stalled', text: '🛑 自动投递疑似卡死\n心跳文件仍在刷新, 但已 ' + Math.round((now - updated) / 60000) +
          ' 分钟没有任何进度\n最后进度: ' + (hb.what || '?') + '\n在跑进程 pid=' + hb.pid });
      }
    }
  } catch (e) { log('检查A失败: ' + e.message); }

  // ---- B) 该跑没跑 ----
  try {
    var sched = JSON.parse(fs.readFileSync(SCHEDULE, 'utf8'));
    var dayMap = [6, 0, 1, 2, 3, 4, 5];       // JS getDay → 周一=0 的索引
    var todayIdx = dayMap[new Date().getDay()];
    if ((sched.days || []).indexOf(todayIdx) >= 0) {
      var nowMin = new Date().getHours() * 60 + new Date().getMinutes();
      var starts = (sched.ranges || []).map(function (r) { return parseInt(r.start.split(':')[0], 10) * 60 + parseInt(r.start.split(':')[1], 10); })
        .sort(function (a, b) { return a - b; });
      var passed = starts.filter(function (s) { return nowMin - s > 120; });
      if (passed.length) {
        var txt = fs.existsSync(todayLog()) ? fs.readFileSync(todayLog(), 'utf8') : '';
        var runs = (txt.match(/本轮启动/g) || []).length;
        if (runs < passed.length) {
          issues.push({ key: 'missed-run', text: '📭 自动投递未按计划运行\n今天已过触发点 ' + passed.length +
            ' 个(如 ' + starts.map(function (s) { return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }).join('/') +
            '), 但日志里只有 ' + runs + ' 次启动\n托盘可能已退出 或 定时链断了' });
        }
      }
    }
  } catch (e) { log('检查B失败: ' + e.message); }

  // ---- C) 日志异常 ----
  try {
    var t = fs.existsSync(todayLog()) ? fs.readFileSync(todayLog(), 'utf8') : '';
    var tail = t.split('\n').slice(-120).join('\n');
    if (/STALL:/.test(tail)) issues.push({ key: 'stall-log', text: '🛑 日志出现卡死中止记录(STALL), 请查看 ~/Downloads/job-auto-apply/logs/run-今日.log' });
    if (/FATAL|未捕获异常/.test(tail)) issues.push({ key: 'fatal', text: '💀 自动投递进程崩溃(FATAL), 日志尾部:\n' + tail.split('\n').filter(function (l) { return /FATAL|未捕获/.test(l); }).slice(-3).join('\n').slice(0, 400) });
    if (/异常退出/.test(tail)) issues.push({ key: 'abnormal-exit', text: '⚠️ 自动投递异常退出, 日志尾部:\n' + tail.split('\n').filter(function (l) { return /异常退出|子进程退出/.test(l); }).slice(-3).join('\n').slice(0, 400) });
  } catch (e) { log('检查C失败: ' + e.message); }

  // ---- D) 数据静默: 连续 24h 没有投递成功 ----
  try {
    var daily = JSON.parse(fs.readFileSync(DAILY, 'utf8'));
    var dates = Object.keys(daily).sort();
    var lastSuccessDay = null;
    for (var i = dates.length - 1; i >= 0; i--) {
      var day = daily[dates[i]];
      var sum = 0;
      Object.keys(day).forEach(function (id) { sum += (day[id].success || 0); });
      if (sum > 0) { lastSuccessDay = dates[i]; break; }
    }
    if (lastSuccessDay) {
      var ageH = (now - new Date(lastSuccessDay + 'T23:59:59+08:00').getTime()) / 3600000;
      if (ageH > 24) {
        issues.push({ key: 'no-success', text: '📉 已连续约 ' + Math.round(ageH) + ' 小时没有任何投递成功记录(最近 ' + lastSuccessDay + ')\n地址: 看板 data.organicomm.com 若同样无新数据, 说明采集已断' });
      }
    }
  } catch (e) { log('检查D失败: ' + e.message); }

  return issues;
}

(function () {
  var issues = checks();
  if (!issues.length) { log('巡检正常'); return; }
  issues.forEach(function (it) {
    log('发现问题 [' + it.key + ']');
    alertOnce(it.key, it.text + '\n时间: ' + new Date().toLocaleString('zh-CN'));
  });
})();
