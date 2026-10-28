/**
 * 自动投递 独立看门狗（2026-10-03 事故加固 / 2026-10-28 告警降噪重构）
 *
 * 为什么需要它: 10/2 卡死事故静默了 11 天。托盘自身的告警全挂在
 * "整轮结束/特定事件"上, 卡死时一个都到不了; 崩溃通知又把 code===null 静默了。
 * 所以这里做一个**独立于托盘代码**的巡检, 由 launchd 每 15 分钟跑, 异常直接推企业微信。
 *
 * 设计要点: 判定依据一律用 repo 内 logs/*.log（持久）, 不依赖 /tmp（macOS 会定期清理）。
 *
 * 2026-10-28 告警模型重构（解决"一天几十条托盘已关闭"）:
 *   - 托盘运行状态改为**状态机**: 只在 运行中→异常停止 的瞬间告警一次,
 *     异常停止→恢复 时发一条"已恢复"闭环; 用户主动退出（intentional-stop 标记）完全不告警。
 *   - 分级: P0 立即推（卡死/崩溃/异常退出）; P1 合并进每天 09:00 日报; P2 只落日志。
 *   - 静默时段 22:00-08:00（P0 可穿透）; 相同内容 24h 指纹去重; 同类 6h 冷却。
 *
 * 检查项:
 *   A) 本轮卡死   — 心跳文件在刷新(说明有运行) 但 updated 超过 8 分钟没动
 *   B) 托盘状态   — 状态变化告警（异常停止 / 恢复），主动停止不告警
 *   B2) 排程未启动 — 排程日到了起投时间 +30min 仍无启动记录（进日报）
 *   C) 日志异常   — 今日新增日志出现 STALL / FATAL / 异常退出
 *   D) 数据静默   — 最近几天有运行, 但没有任何一次投递成功（进日报）
 *   E) 服务端可达性 — 连续 3 次巡检不可达才进日报
 *
 * 用法: node tools/watchdog.js          (由 launchd 每 15 分钟调用)
 */
var fs = require('fs');
var path = require('path');
var https = require('https');
var policy = require('./alert-policy');

var ROOT = path.join(__dirname, '..');
// 2026-10-05: 允许测试注入独立目录。此前测试直接读写 logs/ —— 在真实机器上跑时
// 既会读到真实日志(断言假设失效), 又误删过生产的 watchdog.log / watchdog-state.json。
var LOG_DIR = process.env.AUTO_APPLY_LOG_DIR || path.join(ROOT, 'logs');
var HEARTBEAT = process.env.AUTO_APPLY_HEARTBEAT || '/tmp/auto-apply-heartbeat.json';
var SCHEDULE = path.join(ROOT, 'config', 'schedule-data.json');
var STATE = path.join(LOG_DIR, 'watchdog-state.json');
var COOLDOWN_MS = 30 * 60 * 1000;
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

/* ==================== 告警分发 ==================== */

/** 直接推送（P0）。仍受静音/指纹/冷却约束 */
function sendNow(key, text, cooldownMs) {
  var gate = policy.shouldSend({ key: key, text: text, level: 'P0', cooldownMs: cooldownMs });
  if (!gate.ok) { log('跳过告警 [' + key + ']: ' + gate.reason); return false; }
  var url = (gate.cfg && gate.cfg.wecomWebhook) || webhook();
  if (!/^https?:\/\//i.test(url)) { log('未配置 webhook, 告警仅落日志: ' + key); policy.markSent({ key: key, text: text }); return false; }
  policy.markSent({ key: key, text: text });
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

/** P1 入日报队列（不立即打扰） */
function queue(key, text) {
  policy.updateState(function (s) {
    s.pending = s.pending || [];
    if (!s.pending.some(function (p) { return p.text === text; })) s.pending.push({ at: Date.now(), text: text });
  });
  log('已入日报队列 [' + key + ']: ' + String(text).split('\n')[0]);
}

/** 每天 digestTime 后第一次巡检发送合并日报 */
function maybeDigest() {
  var cfg = policy.config();
  var now = new Date();
  var parts = String(cfg.digestTime || '09:00').split(':');
  var dh = parseInt(parts[0], 10), dm = parseInt(parts[1] || '0', 10);
  var today = ymd(now);
  var st = policy.readState();
  if (st.digestSentOn === today) return;
  var nowMin = now.getHours() * 60 + now.getMinutes();
  var targetMin = dh * 60 + dm;
  if (nowMin < targetMin || nowMin > targetMin + 15) return;

  if (!(st.pending && st.pending.length)) {
    policy.updateState(function (s) { s.digestSentOn = today; });
    return;
  }
  var lines = st.pending.map(function (p) { return '· ' + String(p.text).split('\n')[0]; });
  var text = '📊 自动投递日报 · ' + today + '\n' + lines.join('\n') +
    '\n状态: ' + (st.tray === 'running' ? '运行中' : st.tray === 'stopped_intentional' ? '已主动停止' : '未运行') +
    '\n时间: ' + now.toLocaleString('zh-CN');

  var gate = policy.shouldSend({ key: 'digest', text: text, level: 'P1' });
  if (!gate.ok) { log('日报未发送: ' + gate.reason); return; }
  var url = gate.cfg && gate.cfg.wecomWebhook;
  if (!/^https?:\/\//i.test(url)) {
    log('未配置 webhook, 日报仅落日志:\n' + text);
    policy.updateState(function (s) { s.pending = []; s.digestSentOn = today; });
    return;
  }

  policy.markSent({ key: 'digest', text: text });
  policy.updateState(function (s) { s.pending = []; s.digestSentOn = today; });
  try {
    var body = JSON.stringify({ msgtype: 'text', text: { content: text } });
    var u = new URL(url);
    https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST', family: 4,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, function (res) { res.resume(); log('日报已发送 status=' + res.statusCode); })
      .on('error', function (e) { log('日报发送失败: ' + e.message); }).end(body);
  } catch (e) { log('日报异常: ' + e.message); }
  log('日报已发送: ' + today);
}

/** 兼容旧调用：等同 P0 直接推送 */
function alertOnce(key, text) { return sendNow(key, text, COOLDOWN_OVERRIDE[key] || COOLDOWN_MS); }

/* ==================== 巡检 ==================== */

function checks(nowIn) {
  var now = nowIn || Date.now();
  var issues = [];
  var sched = {};
  var trayStateNow = null;   // 供 B2/D 判断：主动停止时不催
  try { sched = JSON.parse(fs.readFileSync(SCHEDULE, 'utf8')); } catch (e) {}

  // ---- A) 本轮卡死（心跳在刷新, 但真进度停在 8 分钟前）----
  try {
    if (fs.existsSync(HEARTBEAT)) {
      var hb = JSON.parse(fs.readFileSync(HEARTBEAT, 'utf8'));
      var written = hb.written || 0, updated = hb.updated || 0;
      if (now - written < 10 * 60 * 1000 && now - updated > 8 * 60 * 1000) {
        issues.push({ level: 'P0', key: 'stalled', cooldownMs: 6 * 3600 * 1000,
          text: '🛑 自动投递疑似卡死\n心跳文件仍在刷新, 但已 ' +
            Math.round((now - updated) / 60000) + ' 分钟没有任何进度\n最后进度: ' + (hb.what || '?') + ' (pid=' + hb.pid + ')\n\n👉 处理: 托盘点「停止所有」再「立即运行」' });
      }
    }
  } catch (e) { log('检查A失败: ' + e.message); }

  // ---- B) 托盘运行状态（状态机：只在状态变化时告警）----
  try {
    var marker = policy.readIntentionalStop();
    var hbFresh = false;
    try {
      if (fs.existsSync(HEARTBEAT)) {
        var hb2 = JSON.parse(fs.readFileSync(HEARTBEAT, 'utf8'));
        hbFresh = (now - (hb2.written || 0)) < 30 * 60 * 1000;
      }
    } catch (e) {}
    var logFresh = false;
    try { logFresh = (now - fs.statSync(logFileFor(new Date(now))).mtimeMs) < 60 * 60 * 1000; } catch (e) {}

    // 标记有效性：主动退出标记必须晚于最近一次日志写入，否则说明程序之后又运行过（标记已过时），
    // 不能再用它掩盖真实崩溃。取今天/昨天的日志 mtime。
    var newestLogMtime = 0;
    for (var lb = 0; lb < 2; lb++) {
      try {
        var stt = fs.statSync(logFileFor(new Date(now - lb * 86400000)));
        if (stt.mtimeMs > newestLogMtime) newestLogMtime = stt.mtimeMs;
      } catch (e) {}
    }
    var markerValid = !!(marker && marker.at && marker.at >= newestLogMtime);

    var curState;
    if (hbFresh || logFresh) curState = 'running';
    else if (markerValid) curState = 'stopped_intentional';
    else curState = 'stopped_unexpected';
    trayStateNow = curState;

    var stB = policy.readState();
    var prev = stB.tray || 'unknown';
    if (curState !== prev) {
      var downMs = stB.trayChangedAt ? now - stB.trayChangedAt : 0;
      policy.updateState(function (s) { s.tray = curState; s.trayChangedAt = now; });
      log('托盘状态变化: ' + prev + ' → ' + curState);

      if (curState === 'stopped_unexpected') {
        var hrs = downMs > 0 ? Math.round(downMs / 3600000) : 0;
        issues.push({ level: 'P0', key: 'tray-stopped', cooldownMs: 6 * 3600 * 1000,
          text: '⚠️ 自动投递已停止（非正常）\n\n' +
            '状态: 已停止' + (hrs > 0 ? ' ' + hrs + ' 小时' : '（刚刚发现）') + '，仍未恢复\n' +
            '原因: 未见主动退出记录（可能是崩溃 / 被系统结束 / 强退）\n' +
            '影响: 排程时段内不会自动投递\n\n' +
            '👉 处理: 打开「源圈求职自动刷」托盘 → 点「立即运行」\n' +
            '（若今天本来就不打算投递，可忽略，本条不会再重复提醒）' });
      } else if (curState === 'running' && prev === 'stopped_unexpected') {
        // 只在"异常停止 → 恢复"时发闭环通知；主动退出后再启动，用户本来就知道，不打扰
        issues.push({ level: 'P0', key: 'tray-recovered', cooldownMs: 0,
          text: '✅ 自动投递已恢复\n恢复时间: ' + new Date(now).toLocaleString('zh-CN') +
            '\n状态: 运行中，将按定时设置继续投递' });
      }
      // stopped_intentional → 用户主动退出，不告警
    }
  } catch (e) { log('检查B失败: ' + e.message); }

  // ---- B2) 排程日到点仍未启动（进日报，不反复推）----
  try {
    var nowD = new Date(now);
    var dayIdx = DAY_MAP[nowD.getDay()];
    // 用户主动停止 → 不催"为什么没启动"
    if (trayStateNow === 'stopped_intentional') {
      // 主动停止属于预期状态，跳过
    } else if ((sched.days || []).indexOf(dayIdx) >= 0) {
      var curMin = nowD.getHours() * 60 + nowD.getMinutes();
      var firstStart = null;
      (sched.ranges || []).forEach(function (r) {
        var a = String(r.start || '09:00').split(':');
        var m = (+a[0]) * 60 + (+a[1] || 0);
        if (firstStart === null || m < firstStart) firstStart = m;
      });
      if (firstStart !== null && curMin > firstStart + 30) {
        var txt = readLog(nowD);
        if (!/托盘启动子进程|本轮启动/.test(txt)) {
          issues.push({ level: 'P1', key: 'missed-start',
            text: '📭 今天排程已开始 30 分钟，但没有启动记录（托盘未运行或定时链未触发）' });
        }
      }
    }
  } catch (e) { log('检查B2失败: ' + e.message); }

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
      if (/STALL:/.test(seg)) issues.push({ level: 'P0', key: 'stall-log', cooldownMs: 6 * 3600 * 1000,
        text: '🛑 日志出现卡死中止记录(STALL)\n请看 logs/run-' + todayStr + '.log\n\n👉 处理: 托盘点「停止所有」再「立即运行」' });
      var fat = lines.filter(function (l) { return /FATAL|未捕获异常/.test(l); }).slice(-3).join('\n');
      if (fat) issues.push({ level: 'P0', key: 'fatal', cooldownMs: 6 * 3600 * 1000,
        text: '💀 自动投递进程崩溃(FATAL)\n' + fat.slice(0, 400) + '\n\n👉 处理: 托盘点「立即运行」' });
      var ab = lines.filter(function (l) { return /异常退出|子进程退出: code=/.test(l); }).slice(-3).join('\n');
      if (ab) issues.push({ level: 'P0', key: 'abnormal-exit', cooldownMs: 6 * 3600 * 1000,
        text: '⚠️ 自动投递异常退出\n' + ab.slice(0, 400) + '\n\n👉 处理: 托盘点「立即运行」' });
      st2[scanKey] = size;
      saveState(st2);
    }
  } catch (e) { log('检查C失败: ' + e.message); }

  // ---- D) 数据静默（最近几天有运行, 但一次成功都没有）----
  try {
    var daysWithRun = 0, anySuccess = false;
    // 用户主动停止 → 不再追"有运行但没成功"（是预期内停止，不是故障）
    if (trayStateNow !== 'stopped_intentional') {
      for (var b2 = 0; b2 < 4; b2++) {
        var dd = new Date(now - b2 * 86400000);
        var tt2 = readLog(dd);
        if (!tt2) continue;
        daysWithRun++;
        if (/成功:[1-9]/.test(tt2)) { anySuccess = true; break; }
      }
      if (daysWithRun >= 2 && !anySuccess) {
        issues.push({ level: 'P1', key: 'no-success',
          text: '📉 最近 ' + daysWithRun + ' 天有运行记录, 但没有任何一次投递成功（疑似登录失效 / 职位池投穿 / 卡死）' });
      }
    }
  } catch (e) { log('检查D失败: ' + e.message); }

  return issues;
}

/**
 * E) 服务端可达性（看板 /api/health）
 * 背景: NAS 重启后看板服务没自启, data.organicomm.com 变成 502/530,
 * 客户端上报静默积压却没有任何告警。单次不可达毫无意义 → 连续 3 次巡检才进日报。
 */
function boardCheck(attempt) {
  attempt = attempt || 1;
  return new Promise(function (resolve) {
    var url = process.env.JOB_BOARD_URL || 'https://data.organicomm.com';
    var settled = false;
    function giveUp(detail) {
      if (settled) return;
      settled = true;
      if (attempt < 3) { setTimeout(function () { resolve(boardCheck(attempt + 1)); }, 3000); return; }
      var st = loadState();
      var streak = (st['board-fail-streak'] || 0) + 1;
      st['board-fail-streak'] = streak;
      saveState(st);
      if (streak < 3) { log('看板探测失败 第' + streak + '/3 次（疑似链路抖动, 暂不告警）: ' + detail); resolve([]); return; }
      resolve([{ level: 'P1', key: 'board-down',
        text: '🌐 看板服务端连续 ' + streak + ' 次巡检不可达 — ' + url + '（客户端上报会积压，数据不丢但看板停更）' }]);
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

    issues.forEach(function (it) {
      log('发现问题 [' + it.key + '] lvl=' + it.level + ': ' + it.text.split('\n')[0]);
      var full = it.text + '\n时间: ' + new Date().toLocaleString('zh-CN');
      if (it.level === 'P1') queue(it.key, it.text);
      else if (it.level === 'P2') log('P2 仅日志: ' + it.key);
      else sendNow(it.key, full, it.cooldownMs);
    });

    try { maybeDigest(); } catch (e) { log('日报失败: ' + e.message); }
    if (!issues.length) log('巡检正常');
  })();
}

module.exports = { checks: checks, alertOnce: alertOnce, sendNow: sendNow, queue: queue, maybeDigest: maybeDigest, boardCheck: boardCheck };
