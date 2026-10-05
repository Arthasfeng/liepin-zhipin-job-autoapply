/**
 * 看门狗逻辑测试（2026-10-03 初版 / 2026-10-05 加固）
 * 用"注入时间 + 独立日志目录"覆盖关键场景: 该告警时一定告警, 不该告警时绝不误报。
 * 运行: node tools/test-watchdog.js
 *
 * 2026-10-05 加固原因（在生产目录直接跑过一轮, 连踩三个坑）:
 *  1) 硬编码 2026-10-04 当"无日志的排程日", 但生产机上那天有真实日志 → 断言失败。
 *  2) cleanup() 直接删 logs/ 下的同名文件 → 删掉了生产机真实的 watchdog.log / state。
 *  3) 断言失败时进程直接退出, 已备份的真实日志被留在 .testbak 状态。
 *  ⚠️ 三条的同一个根因: 测试和生产共用 logs/。现在通过 AUTO_APPLY_LOG_DIR /
 *  AUTO_APPLY_HEARTBEAT 注入临时目录, 与生产数据彻底隔离 —— 测试可以在任何机器上跑。
 *  期望值一律从 config/schedule-data.json 推导, 不写死星期几。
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
function keys(now) { return WD.checks(now).map(function (i) { return i.key; }); }
function has(now, key) { return keys(now).indexOf(key) >= 0; }

/** 从今天算的下一个满足条件的日子（永远晚于"今天", 于是 check B 的
 *  "日志体系之前的日子不判" 不会把测试日期跳过） */
function nextDayMatching(pred, hour) {
  var base = new Date(); base.setHours(hour === undefined ? 10 : hour, 0, 0, 0);
  for (var i = 1; i <= 8; i++) { var t = new Date(base.getTime() + i * 86400000); if (pred(t)) return t; }
  return null;
}
/** 把"回扫窗口内除当天以外"的排程日铺上正常日志, 避免无关的 missed-run 干扰断言 */
function coverBack(ms) {
  for (var b = 1; b < 4; b++) {
    var d = new Date(ms - b * 86400000);
    if (!isSched(d)) continue;
    var s = ymd(d);
    mkLog(s, '[' + s + 'T00:00:00Z] ==== 本轮启动 pid=1 ====\n[' + s + 'T00:05:00Z]  成功:2 | 失败:0 | 跳过:10\n');
  }
}
/** 找上一个排程日（用于"连续多天有运行"场景） */
function prevSchedDay(ms) {
  for (var b = 1; b <= 6; b++) { var d = new Date(ms - b * 86400000); if (isSched(d)) return d; }
  return null;
}

var schedD = nextDayMatching(isSched, 10);                                     // 下一个排程日 10:00
var restD = nextDayMatching(function (d) { return !isSched(d); }, 10);         // 下一个休息日 10:00
var SCHED10 = schedD.getTime();
var SCHED07 = (function () { var d = new Date(schedD.getTime()); d.setHours(7, 0, 0, 0); return d.getTime(); })();
var REST10 = restD ? restD.getTime() : null;
var SCHED_DATE = ymd(schedD);

// 1) 排程日、过了触发点、毫无日志 → 必须报"该跑没跑"
cleanup();
assert(has(SCHED10, 'missed-run'), '1) 排程日无任何日志应告警 missed-run');
console.log('1) 排程日无日志        → 告警 missed-run   OK');

// 2) 休息日 → 不该报（窗口内其他排程日铺上正常日志）
cleanup();
if (REST10 === null) {
  console.log('2) 休息日              → 跳过（排程覆盖了整周）');
} else {
  coverBack(REST10);
  assert(!has(REST10, 'missed-run'), '2) 休息日不应告警');
  console.log('2) 休息日              → 不告警            OK');
}

// 3) 排程日但还没到点(07:00) → 不该报
cleanup();
coverBack(SCHED07);
assert(!has(SCHED07, 'missed-run'), '3) 未到触发点不应告警');
console.log('3) 排程日未到点        → 不告警            OK');

// 4) 有正常启动日志 → 不该报
cleanup();
coverBack(SCHED10);
mkLog(SCHED_DATE, '[' + SCHED_DATE + 'T00:00:00Z] ==== 本轮启动 pid=1 ====\n[' + SCHED_DATE + 'T00:05:00Z]  成功:3 | 失败:0 | 跳过:20\n');
assert(!has(SCHED10, 'missed-run'), '4) 有启动日志不应告警');
assert(!has(SCHED10, 'no-success'), '4) 有成功记录不应告警');
console.log('4) 有启动且成功        → 不告警            OK');

// 5) 心跳在刷新但进度停住 → 必须报"卡死"
cleanup();
fs.writeFileSync(process.env.AUTO_APPLY_HEARTBEAT, JSON.stringify({ updated: SCHED10 - 20 * 60000, written: SCHED10 - 60000, pid: 999, what: '等待登录' }));
assert(has(SCHED10, 'stalled'), '5) 心跳刷新但 20 分钟无进度应告警 stalled');
console.log('5) 心跳刷新/进度停住   → 告警 stalled      OK');

// 6) 连续多天有运行但零成功 → 必须报"数据静默"
cleanup();
mkLog(SCHED_DATE, '[' + SCHED_DATE + 'T00:00:00Z] ==== 本轮启动 pid=1 ====\n[' + SCHED_DATE + 'T00:05:00Z]  成功:0 | 失败:0 | 跳过:45\n');
var ps = prevSchedDay(SCHED10);
if (ps) { var sd = ymd(ps); mkLog(sd, '[' + sd + 'T00:00:00Z] ==== 本轮启动 pid=2 ====\n[' + sd + 'T00:05:00Z]  成功:0 | 失败:0 | 跳过:30\n'); }
assert(has(SCHED10, 'no-success'), '6) 连续有运行但零成功应告警 no-success');
console.log('6) 有运行但零成功      → 告警 no-success   OK');

// 7) 日志出现 STALL → 必须报
cleanup();
mkLog(SCHED_DATE, '==== 本轮启动 ====\nSTALL: 300 秒无任何进度 → 强制中止本轮\n');
assert(has(SCHED10, 'stall-log'), '7) 日志含 STALL 应告警 stall-log');
console.log('7) 日志含 STALL 记录   → 告警 stall-log    OK');

// 8) 增量扫描(2026-10-05 回归锁): 已报过的 STALL 不得在下次巡检时被重复发现
cleanup();
mkLog(SCHED_DATE, '==== 本轮启动 ====\nSTALL: 300 秒无任何进度 → 强制中止本轮\n');
assert(has(SCHED10, 'stall-log'), '8a) 首次应报 stall-log');
assert(!has(SCHED10 + 60000, 'stall-log'), '8b) 同一段日志第二次检查不应重复报');
console.log('8) 增量扫描防风暴      → 首次报/二次不报 OK');

// 9) 增量扫描不得漏报: 之后新增的 STALL 仍必须报
cleanup();
mkLog(SCHED_DATE, '==== 本轮启动 ====\n');
assert(!has(SCHED10, 'stall-log'), '9a) 无 STALL 时不应报');
fs.appendFileSync(path.join(LOG_DIR, 'run-' + SCHED_DATE + '.log'), 'STALL: 300 秒无任何进度 → 强制中止本轮\n');
assert(has(SCHED10 + 60000, 'stall-log'), '9b) 新增的 STALL 必须报');
console.log('9) 增量扫描不漏报      → 新增行仍报警      OK');

// 10) 服务端可达性: 抖动不得误报, 连续不可达必须报（2026-10-05 新增检查）
(async function () {
  var old = process.env.JOB_BOARD_URL;
  process.env.JOB_BOARD_URL = 'https://127.0.0.1:9';
  var r1 = await WD.boardCheck();
  var r2 = await WD.boardCheck();
  assert(r1.length === 0 && r2.length === 0, '10a) 一两次探测失败属抖动, 不应告警');
  var r3 = await WD.boardCheck();
  assert(r3.length === 1 && r3[0].key === 'board-down', '10b) 连续 3 次不可达必须告警');
  if (old === undefined) delete process.env.JOB_BOARD_URL; else process.env.JOB_BOARD_URL = old;
  console.log('10) 服务端可达性        → 抖动不报/连3次必报 OK');
  console.log('\n全部通过（10/10）   临时目录: ' + TMP + '（退出时自动清理）');
})().catch(function (e) {
  console.error('测试失败: ' + e.message);
  process.exitCode = 1;
});
