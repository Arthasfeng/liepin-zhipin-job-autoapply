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
// 2026-10-05: 允许测试注入独立目录。此前测试直接读写 logs/ —— 在真实机器上跑时
// 既会读到真实日志(断言假设失效), 又误删过生产的 watchdog.log / watchdog-state.json。
var LOG_DIR = process.env.AUTO_APPLY_LOG_DIR || path.join(ROOT, 'logs');
var HEARTBEAT = process.env.AUTO_APPLY_HEARTBEAT || '/tmp/auto-apply-heartbeat.json';
var SCHEDULE = path.join(ROOT, 'config', 'schedule-data.json');
var STATE = path.join(LOG_DIR, 'watchdog-state.json');
var COOLDOWN_MS = 30 * 60 * 1000;
// 每类告警可单独设冷却（服务端掉线是"慢事件", 6 小时提醒一次足够, 避免刷屏）
var COOLDOWN_OVERRIDE = { 'board-down': 6 * 60 * 60 * 1000 };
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
  var cd = COOLDOWN_OVERRIDE[key] || COOLDOWN_MS;
  if (st[key] && now - st[key] < cd) { log('冷却中, 跳过告警 ' + key); return false; }
  st[key] = now;
  saveState(st);
  var url = webhook();
  if (!/^https?:\/\//i.test(url)) { log('未配置 webhook, 告警仅落日志: ' + key); return false; }
  try {
    var body = JSON.stringify({ msgtype: 'text', text: { content: text } });
    var u = new URL(url);
    var req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST', family: 4,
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

  // ---- C) 今日日志异常（增量扫描：只看上次检查之后新增的行）----
  // 2026-10-05 修复: 原来每次都取"最后 150 行"重新判定, 于是同一条 STALL/异常退出
  // 被反复发现 → 冷却一到又告警 → 变成"不断报警"的风暴(实测每 30 分钟一条)。
  // 现在记录"已扫到哪个字节", 只对新增内容判定。
  try {
    var todayStr = ymd(new Date(now));
    var logPath = logFileFor(new Date(now));
    var size = 0;
    try { size = fs.statSync(logPath).size; } catch (e) {}
    var st2 = loadState();
    var scanKey = 'scanned:' + todayStr;
    var from = st2[scanKey] || 0;
    if (size < from) from = 0;                 // 换天/被截断 → 重头扫
    if (size > from) {
      var fd = fs.openSync(logPath, 'r');
      var buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      fs.closeSync(fd);
      var seg = buf.toString('utf8');
      var lines = seg.split('\n');
      if (/STALL:/.test(seg)) issues.push({ key: 'stall-log', text: '🛑 日志出现卡死中止记录(STALL)\n请看 ~/Downloads/job-auto-apply/logs/run-' + todayStr + '.log' });
      var fat = lines.filter(function (l) { return /FATAL|未捕获异常/.test(l); }).slice(-3).join('\n');
      if (fat) issues.push({ key: 'fatal', text: '💀 自动投递进程崩溃(FATAL)\n' + fat.slice(0, 400) });
      var ab = lines.filter(function (l) { return /异常退出|子进程退出: code=/.test(l); }).slice(-3).join('\n');
      if (ab) issues.push({ key: 'abnormal-exit', text: '⚠️ 自动投递异常退出\n' + ab.slice(0, 400) });
      st2[scanKey] = size;
      saveState(st2);
    }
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

/** E) 服务端可达性（看板 /api/health）—— 2026-10-05 新增
 *  背景: NAS 重启后看板服务没自启, data.organicomm.com 变成 502/530,
 *  客户端上报静默积压却没有任何告警。这条独立探测服务端, 掉线 6 小时最多提醒一次。 */
function boardCheck(attempt) {
  attempt = attempt || 1;
  return new Promise(function (resolve) {
    var url = process.env.JOB_BOARD_URL || 'https://data.organicomm.com';
    var settled = false;
    function giveUp(detail) {
      if (settled) return;
      settled = true;
      if (attempt < 3) {                       // 单次网络抖动不代表服务端挂了 → 隔 3 秒重试
        setTimeout(function () { resolve(boardCheck(attempt + 1)); }, 3000);
        return;
      }
      // 2026-10-05 实测: 这台机器到 Cloudflare 的链路成片抖动（同一分钟内 curl 4/5 超时、
      // node 5/5 正常），单次不可达毫无意义 —— 必须连续多次巡检都不可达才值得打扰人。
      var st = loadState();
      var streak = (st['board-fail-streak'] || 0) + 1;
      st['board-fail-streak'] = streak;
      saveState(st);
      if (streak < 3) {
        log('看板探测失败 第' + streak + '/3 次（疑似链路抖动, 暂不告警）: ' + detail);
        resolve([]);
        return;
      }
      resolve([{ key: 'board-down',
        text: '🌐 看板服务端连续 ' + streak + ' 次巡检不可达 — ' + url + '\n' + (detail || '') +
          '\n客户端上报会积压(本地缓冲, 数据不丢但看板停更)\n检查: NAS 在线? / job-board 进程在跑? / Cloudflare 隧道?' }]);
    }
    function success() {
      if (settled) return;
      settled = true;
      var st = loadState();
      if (st['board-fail-streak']) { st['board-fail-streak'] = 0; saveState(st); }
      resolve([]);
    }
    try {
      var u = new URL(url + '/api/health');
      // family:4 必须显式指定（2026-10-05 实测）: node 默认会走 DNS 返回的 IPv6 地址,
      // 而本机 IPv6 出网不通 → 12 秒超时/ECONNRESET, 误报"看板不可达";
      // 同机 curl 200 是因为它回退 IPv4。强制 IPv4 后稳定 200。
      var req = https.request({ hostname: u.hostname, path: u.pathname, method: 'GET', timeout: 12000, family: 4,
        headers: { 'User-Agent': 'auto-apply-watchdog/1.0' } }, function (res) {
        var body = '';
        res.on('data', function (d) { body += d; });
        res.on('end', function () {
          if (res.statusCode === 200 && /"ok"\s*:\s*true/.test(body)) success();
          else giveUp('HTTP ' + res.statusCode + ' ' + body.slice(0, 120));
        });
      });
      req.on('timeout', function () { try { req.destroy(); } catch (e) {} giveUp('请求超时 (12s)'); });
      req.on('error', function (e) { giveUp('连接错误: ' + e.message); });
      req.end();
    } catch (e) { giveUp('异常: ' + e.message); }
  });
}

if (require.main === module) {
  (async function () {
    var issues = checks();
    try { issues = issues.concat(await boardCheck()); } catch (e) {}
    if (!issues.length) { log('巡检正常'); return; }
    issues.forEach(function (it) {
      log('发现问题 [' + it.key + ']: ' + it.text.split('\n')[0]);
      alertOnce(it.key, it.text + '\n时间: ' + new Date().toLocaleString('zh-CN'));
    });
  })();
}

module.exports = { checks: checks, alertOnce: alertOnce, boardCheck: boardCheck };
