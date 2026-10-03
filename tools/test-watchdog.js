/**
 * 看门狗逻辑测试（2026-10-03）
 * 用"注入时间"覆盖关键场景, 确保该告警时一定告警、不该告警时不误报。
 * 运行: node tools/test-watchdog.js
 */
var path = require('path');
var fs = require('fs');
var assert = require('assert');
var WD = require('./watchdog');

var LOG_DIR = path.join(__dirname, '..', 'logs');
function ymd(d) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
function ts(s) { return new Date(s).getTime(); }      // 显式带时区, 避免歧义
var created = [];

function mkLog(dateStr, content) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  var f = path.join(LOG_DIR, 'run-' + dateStr + '.log');
  fs.writeFileSync(f, content);
  created.push(f);
}
function cleanup() {
  created.forEach(function (f) { try { fs.unlinkSync(f); } catch (e) {} });
  created = [];
  ['watchdog.log', 'watchdog-state.json'].forEach(function (n) { try { fs.unlinkSync(path.join(LOG_DIR, n)); } catch (e) {} });
  try { fs.unlinkSync('/tmp/auto-apply-heartbeat.json'); } catch (e) {}
}
function keys(now) { return WD.checks(now).map(function (i) { return i.key; }); }
function has(now, key) { return keys(now).indexOf(key) >= 0; }

// 2026-10-04 = 周日(排程日) ; 2026-10-03 = 周六(休息) ; 2026-10-02 = 周五(排程日)
var SUN10 = ts('2026-10-04T10:00:00+08:00');
var SAT10 = ts('2026-10-03T10:00:00+08:00');
var SUN07 = ts('2026-10-04T07:00:00+08:00');

// 1) 排程日、过了触发点、毫无日志 → 必须报"该跑没跑"
cleanup();
assert(has(SUN10, 'missed-run'), '1) 排程日无任何日志应告警 missed-run');
console.log('1) 排程日无日志        → 告警 missed-run   OK');

// 2) 非排程日(周六) → 不该报
cleanup();
assert(!has(SAT10, 'missed-run'), '2) 非排程日不应告警');
console.log('2) 非排程日(周六)      → 不告警            OK');

// 3) 排程日但还没到触发点(07:00) → 不该报
cleanup();
assert(!has(SUN07, 'missed-run'), '3) 未到触发点不应告警');
console.log('3) 排程日未到点        → 不告警            OK');

// 4) 有正常启动日志 → 不该报
cleanup();
mkLog('2026-10-04', '[2026-10-04T00:00:00Z] ==== 本轮启动 pid=1 ====\n[2026-10-04T00:05:00Z]  成功:3 | 失败:0 | 跳过:20\n');
assert(!has(SUN10, 'missed-run'), '4) 有启动日志不应告警');
assert(!has(SUN10, 'no-success'), '4) 有成功记录不应告警');
console.log('4) 有启动且成功        → 不告警            OK');

// 5) 心跳在刷新但进度停住 → 必须报"卡死"
cleanup();
fs.writeFileSync('/tmp/auto-apply-heartbeat.json', JSON.stringify({ updated: SUN10 - 20 * 60000, written: SUN10 - 60000, pid: 999, what: '等待登录' }));
assert(has(SUN10, 'stalled'), '5) 心跳刷新但 20 分钟无进度应告警 stalled');
console.log('5) 心跳刷新/进度停住   → 告警 stalled      OK');

// 6) 连续多天有运行但零成功 → 必须报"数据静默"
cleanup();
mkLog('2026-10-04', '[2026-10-04T00:00:00Z] ==== 本轮启动 pid=1 ====\n[2026-10-04T00:05:00Z]  成功:0 | 失败:0 | 跳过:45\n');
mkLog('2026-10-02', '[2026-10-02T00:00:00Z] ==== 本轮启动 pid=2 ====\n[2026-10-02T00:05:00Z]  成功:0 | 失败:0 | 跳过:30\n');
assert(has(SUN10, 'no-success'), '6) 连续有运行但零成功应告警 no-success');
console.log('6) 有运行但零成功      → 告警 no-success   OK');

// 7) 日志出现 STALL → 必须报
cleanup();
mkLog('2026-10-04', '==== 本轮启动 ====\nSTALL: 300 秒无任何进度 → 强制中止本轮\n');
assert(has(SUN10, 'stall-log'), '7) 日志含 STALL 应告警 stall-log');
console.log('7) 日志含 STALL 记录   → 告警 stall-log    OK');

cleanup();
console.log('\n全部通过（7/7）');
