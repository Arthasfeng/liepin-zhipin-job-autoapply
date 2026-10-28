/**
 * 看门狗逻辑测试（2026-10-03 初版 / 2026-10-05 加固 / 2026-10-28 告警模型重构）
 * 用"注入时间 + 独立日志目录"覆盖关键场景: 该告警时一定告警, 不该告警时绝不误报。
 * 运行: node tools/test-watchdog.js
 *
 * 2026-10-28: "该跑没跑"由复读式 missed-run 改为状态机 tray-stopped + 日报 missed-start，
 *             断言同步更新；并新增"状态未变不重复告警"的回归锁。
 *
 * ⚠️ 测试与生产共用 logs/ 会互相污染，所有用例通过 AUTO_APPLY_LOG_DIR /
 *    AUTO_APPLY_HEARTBEAT 注入临时目录，可在任何机器上跑。
 */
var path = require('path');
var fs = require('fs');
var os = require('os');
var assert = require('assert');

// ⚠️ 必须在 require('./watchdog') 之前设置: 模块在加载时读取这两个环境变量
var TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-test-'));
process.env.AUTO_APPLY_LOG_DIR = TMP;
process.env.AUTO_APPLY_HEARTBEAT = path.join(TMP, 'heartbeat.json');

var WD = require('./watchdog');

var LOG_DIR = TMP;
var SCHED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'schedule-data.json'), 'utf8'));
var DAY_MAP = [6, 0, 1, 2, 3, 4, 5];      // 与 watchdog.js 一致: JS getDay(0=周日) → 周一=0

function ymd(d) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
function isSched(d) { return (SCHED.days || []).indexOf(DAY_MAP[d.getDay()]) >= 0; }

/** 干净目录: 每个用例从零开始 */
function cleanup() {
  try {
    fs.readdirSync(LOG_DIR).forEach(function (f) { try { fs.unlinkSync(path.join(LOG_DIR, f)); } catch (e) {} });
  } catch (e) {}
}
process.on('exit', function () { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} });

function mkLog(dateStr, content) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.writeFileSync(path.join(LOG_DIR, 'run-' + dateStr + '.log'), content);
}
/** 预置"运行中"状态 + 新鲜心跳，避免状态机把无关用例判成 stopped_unexpected */
function seedRunning() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.writeFileSync(path.join(LOG_DIR, 'alert-state.json'), JSON.stringify({ tray: 'running', trayChangedAt: Date.now() }));
  fs.writeFileSync(process.env.AUTO_APPLY_HEARTBEAT, JSON.stringify({ written: Date.now(), updated: Date.now(), pid: 1, what: 'test' }));
}
function keys(now) { return WD.checks(now).map(function (i) { return i.key; }); }
function has(now, key) { return keys(now).indexOf(key) >= 0; }

/** 从今天算的下一个满足条件的日子 */
function nextDayMatching(pred, hour) {
  var base = new Date(); base.setHours(hour === undefined ? 10 : hour, 0, 0, 0);
  for (var i = 1; i <= 8; i++) { var t = new Date(base.getTime() + i * 86400000); if (pred(t)) return t; }
  return null;
}
/** 把回扫窗口内其他排程日铺上正常日志 */
function coverBack(ms) {
  for (var b = 1; b < 4; b++) {
    var d = new Date(ms - b * 86400000);
    if (!isSched(d)) continue;
    var s = ymd(d);
    mkLog(s, '[' + s + 'T00:00:00Z] ==== 本轮启动 pid=1 ====\n[' + s + 'T00:05:00Z]  成功:2 | 失败:0 | 跳过:10\n');
  }
}
function prevSchedDay(ms) {
  for (var b = 1; b <= 6; b++) { var d = new Date(ms - b * 86400000); if (isSched(d)) return d; }
  return null;
}

var schedD = nextDayMatching(isSched, 10);
var restD = nextDayMatching(function (d) { return !isSched(d); }, 10);
var SCHED10 = schedD.getTime();
var SCHED07 = (function () { var d = new Date(schedD.getTime()); d.setHours(7, 0, 0, 0); return d.getTime(); })();
var REST10 = restD ? restD.getTime() : null;
var SCHED_DATE = ymd(schedD);

// 1) 排程日、过了触发点、毫无日志 → 必须报（状态机 tray-stopped + 日报 missed-start）
cleanup();
var k1 = keys(SCHED10);
assert(k1.indexOf('tray-stopped') >= 0, '1) 排程日无任何日志应告警 tray-stopped: ' + k1.join(','));
assert(k1.indexOf('missed-start') >= 0, '1) 排程日无任何日志应入日报 missed-start: ' + k1.join(','));
console.log('1) 排程日无日志        → tray-stopped + missed-start  OK');

// 2) 状态未变，再巡检 → 不得重复 tray-stopped（2026-10-28 回归锁）
var k1b = keys(SCHED10 + 15 * 60000);
assert(k1b.indexOf('tray-stopped') < 0, '1b) 状态未变不得重复告警 tray-stopped: ' + k1b.join(','));
console.log('1b) 状态未变再巡检     → 不重复 tray-stopped        OK');

// 3) 休息日 → 不该报"排程未启动"
cleanup();
if (REST10 === null) {
  console.log('3) 休息日              → 跳过（排程覆盖了整周）');
} else {
  seedRunning();
  coverBack(REST10);
  assert(!has(REST10, 'missed-start'), '3) 休息日不应告警 missed-start');
  console.log('3) 休息日              → 不告警                    OK');
}

// 4) 排程日但还没到点(07:00) → 不该报
cleanup();
seedRunning();
coverBack(SCHED07);
assert(!has(SCHED07, 'missed-start'), '4) 未到触发点不应告警 missed-start');
console.log('4) 排程日未到点        → 不告警                    OK');

// 5) 有正常启动日志 → 不该报
cleanup();
seedRunning();
coverBack(SCHED10);
mkLog(SCHED_DATE, '[' + SCHED_DATE + 'T00:00:00Z] ==== 本轮启动 pid=1 ====\n[' + SCHED_DATE + 'T00:05:00Z]  成功:3 | 失败:0 | 跳过:20\n');
assert(!has(SCHED10, 'missed-start'), '5) 有启动日志不应告警 missed-start');
assert(!has(SCHED10, 'no-success'), '5) 有成功记录不应告警 no-success');
console.log('5) 有启动且成功        → 不告警                    OK');

// 6) 心跳在刷新但进度停住 → 必须报"卡死"
cleanup();
fs.writeFileSync(process.env.AUTO_APPLY_HEARTBEAT, JSON.stringify({ updated: SCHED10 - 20 * 60000, written: SCHED10 - 60000, pid: 999, what: '等待登录' }));
assert(has(SCHED10, 'stalled'), '6) 心跳刷新但 20 分钟无进度应告警 stalled');
console.log('6) 心跳刷新/进度停住   → 告警 stalled              OK');

// 7) 连续多天有运行但零成功 → 必须报"数据静默"
cleanup();
seedRunning();
mkLog(SCHED_DATE, '[' + SCHED_DATE + 'T00:00:00Z] ==== 本轮启动 pid=1 ====\n[' + SCHED_DATE + 'T00:05:00Z]  成功:0 | 失败:0 | 跳过:45\n');
var ps = prevSchedDay(SCHED10);
if (ps) { var sd = ymd(ps); mkLog(sd, '[' + sd + 'T00:00:00Z] ==== 本轮启动 pid=2 ====\n[' + sd + 'T00:05:00Z]  成功:0 | 失败:0 | 跳过:30\n'); }
assert(has(SCHED10, 'no-success'), '7) 连续有运行但零成功应告警 no-success');
console.log('7) 有运行但零成功      → 告警 no-success           OK');

// 8) 日志出现 STALL → 必须报
cleanup();
mkLog(SCHED_DATE, '==== 本轮启动 ====\nSTALL: 300 秒无任何进度 → 强制中止本轮\n');
assert(has(SCHED10, 'stall-log'), '8) 日志含 STALL 应告警 stall-log');
console.log('8) 日志含 STALL 记录   → 告警 stall-log            OK');

// 9) 增量扫描: 已报过的 STALL 不得在下次巡检时被重复发现
cleanup();
mkLog(SCHED_DATE, '==== 本轮启动 ====\nSTALL: 300 秒无任何进度 → 强制中止本轮\n');
assert(has(SCHED10, 'stall-log'), '9a) 首次应报 stall-log');
assert(!has(SCHED10 + 60000, 'stall-log'), '9b) 同一段日志第二次检查不应重复报');
console.log('9) 增量扫描防风暴      → 首次报/二次不报           OK');

// 10) 增量扫描不得漏报: 之后新增的 STALL 仍必须报
cleanup();
mkLog(SCHED_DATE, '==== 本轮启动 ====\n');
assert(!has(SCHED10, 'stall-log'), '10a) 无 STALL 时不应报');
fs.appendFileSync(path.join(LOG_DIR, 'run-' + SCHED_DATE + '.log'), 'STALL: 300 秒无任何进度 → 强制中止本轮\n');
assert(has(SCHED10 + 60000, 'stall-log'), '10b) 新增的 STALL 必须报');
console.log('10) 增量扫描不漏报     → 新增行仍报警              OK');

// 11) 主动退出标记 → 状态机判定 stopped_intentional，不告警
cleanup();
require('./alert-policy').markIntentionalStop('test');
var k11 = keys(SCHED10);
assert(k11.indexOf('tray-stopped') < 0, '11) 主动退出不应告警 tray-stopped: ' + k11.join(','));
assert(k11.indexOf('missed-start') < 0, '11) 主动退出不应入日报 missed-start: ' + k11.join(','));
assert(k11.indexOf('no-success') < 0, '11) 主动退出不应报数据静默: ' + k11.join(','));
console.log('11) 用户主动退出       → 不告警                    OK');

// 11b) 过时的主动退出标记：之后又运行过（日志比标记新）→ 标记失效，应按异常停止处理
cleanup();
require('./alert-policy').markIntentionalStop('test');
var yDate = ymd(new Date(SCHED10 - 86400000));
mkLog(yDate, '==== 本轮启动 ====\n');
var fut = new Date(Date.now() + 60000);
fs.utimesSync(path.join(LOG_DIR, 'run-' + yDate + '.log'), fut, fut);
var k11b = keys(SCHED10);
assert(k11b.indexOf('tray-stopped') >= 0, '11b) 标记早于日志应失效并告警: ' + k11b.join(','));
console.log('11b) 过时主动退出标记  → 失效并按异常告警        OK');

// 12) 服务端可达性: 抖动不得误报, 连续不可达必须报
(async function () {
  var old = process.env.JOB_BOARD_URL;
  process.env.JOB_BOARD_URL = 'https://127.0.0.1:9';
  var r1 = await WD.boardCheck();
  var r2 = await WD.boardCheck();
  assert(r1.length === 0 && r2.length === 0, '12a) 一两次探测失败属抖动, 不应告警');
  var r3 = await WD.boardCheck();
  assert(r3.length === 1 && r3[0].key === 'board-down', '12b) 连续 3 次不可达必须告警');
  assert(r3[0].level === 'P1', '12c) 看板掉线应进日报（P1）');
  if (old === undefined) delete process.env.JOB_BOARD_URL; else process.env.JOB_BOARD_URL = old;
  console.log('12) 服务端可达性       → 抖动不报/连3次必报       OK');
  console.log('\n全部通过（12/12）   临时目录: ' + TMP + '（退出时自动清理）');
})().catch(function (e) {
  console.error('测试失败: ' + e.message);
  process.exitCode = 1;
});
