/**
 * 当日停投（RULE-1）测试 —— 2026-10-09
 * 运行: node tools/test-daystop.js
 *
 * 锁死:
 *  1) 触发 A: Boss 当日 ≥150 → 停投; liepin ≥60 → 停投
 *  2) 触发 B: 平台拦截 → 立即停投
 *  3) 跨日自动恢复（今天停, 明天不停）
 *  4) 账号隔离（A 停不影响 B）
 *  5) 模式: off 完全不动作; shadow 记录"本应停"但不拦
 *  6) 健壮性: 状态文件损坏/缺失 → 不抛错、不影响主流程
 *  7) 持久化: 状态落盘且是合法 JSON（跨轮次存活 —— 托盘每轮 spawn 新进程）
 */
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');

// 隔离测试状态文件（必须在 require 之前设置）
var TEST_FILE = path.join(os.tmpdir(), 'daystop-test-' + process.pid + '.json');
process.env.DAYSTOP_STATE_FILE = TEST_FILE;
try { fs.unlinkSync(TEST_FILE); } catch (e) {}

var ds = require('../risk/daystop');
var pass = 0;
function ok(m) { console.log('  ✅ ' + m); pass++; }

var BOSS = { id: 'boss-a', name: 'Boss直聘A账号', platform: 'boss' };
var LP = { id: 'liepin-a', name: '猎聘A账号', platform: 'liepin' };

// ---------- 1) 触发 A: 日预算 ----------
console.log('1) 触发 A — 当日投递达预算');
assert(ds.budgetFor(BOSS) === 150, 'Boss 预算应为 150, 实际 ' + ds.budgetFor(BOSS));
assert(ds.budgetFor(LP) === 60, 'liepin 预算应为 60, 实际 ' + ds.budgetFor(LP));
assert(ds.isStopped(BOSS.id) === false, '初始不应停投');

for (var i = 0; i < 149; i++) ds.bumpApplied(BOSS.id, 1, BOSS);
var r149 = ds.bumpApplied(BOSS.id, 1, BOSS);            // 第 150 单
assert(r149.applied === 150, '计数应为 150, 实际 ' + r149.applied);
assert(r149.justStopped === true, '达 150 应触发停投');
assert(ds.isStopped(BOSS.id) === true, '停投后 isStopped 应为 true');
ok('Boss 第 150 单 → 当天停投（149 单时不停）');

// ---------- 2) 触发 B: 平台拦截 ----------
var rStop = ds.stop(LP.id, 'platform_pause: 每日沟通上限(已达120次)', LP);
assert(rStop.justStopped === true, '平台拦截应立即停投');
assert(ds.isStopped(LP.id) === true, '拦截后应停投');
var st = ds.getState(LP.id);
assert(/platform_pause/.test(st.stopReason), '停投原因应可回溯, 实际 ' + st.stopReason);
ok('平台侧拦截 → 立即停投（不等预算），原因可回溯');

// 重复拦截不重复触发（避免刷屏）
var rAgain = ds.stop(LP.id, 'again', LP);
assert(rAgain.alreadyStopped === true && !rAgain.justStopped, '重复停投不应再次触发');
ok('重复拦截不重复告警');

// ---------- 3) 账号隔离 ----------
assert(ds.isStopped(BOSS.id) === true && ds.isStopped(LP.id) === true, '两个都应停');
var OTHER = { id: 'boss-b', name: 'Boss直聘B账号', platform: 'boss' };
assert(ds.isStopped(OTHER.id) === false, '未达预算的账号不应被牵连');
ds.bumpApplied('boss-b', 1, OTHER);
assert(ds.getState('boss-b').applied === 1, 'b 账号独立计量');
ok('账号之间互不牵连');

// ---------- 4) 跨日自动恢复 ----------
var tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
assert(ds.isStopped(BOSS.id, tomorrow) === false, '次日应自动恢复');
assert(ds.isStopped(LP.id, tomorrow) === false, '次日应自动恢复');
ok('跨日自动恢复（今天停, 明天照常）');

// ---------- 5) 模式开关 ----------
process.env.RISK_POLICY_MODE = 'shadow';
assert(ds.isStopped(BOSS.id) === false, 'shadow 模式不得拦截');
var rShadow = ds.bumpApplied('shadow-x', 1, { id: 'shadow-x', platform: 'liepin' });
assert(ds.isStopped('shadow-x') === false, 'shadow 模式只记录不动手');
process.env.RISK_POLICY_MODE = 'off';
assert(ds.isStopped(BOSS.id) === false, 'off 模式完全不动作');
assert(ds.stop('off-x', 'x', LP).stopped === false, 'off 模式不得写停投');
process.env.RISK_POLICY_MODE = 'enforce';
assert(ds.isStopped(BOSS.id) === true, 'enforce 模式恢复拦截');
ok('模式开关生效: off 不动手 / shadow 只记录 / enforce 执行');

// ---------- 6) 持久化与健壮性 ----------
assert(fs.existsSync(TEST_FILE), '状态文件应已落盘');
var parsed = JSON.parse(fs.readFileSync(TEST_FILE, 'utf8'));   // 必须是合法 JSON
assert(typeof parsed === 'object' && parsed !== null, '落盘内容应为对象');
ok('状态落盘且为合法 JSON（跨轮次/spawn 存活）');

fs.writeFileSync(TEST_FILE, '这不是JSON{{{');                     // 损坏文件
assert(ds.isStopped(BOSS.id) === false, '坏文件应安全降级为"不停"（不误杀）');
var rBad = ds.bumpApplied('bad-x', 1, { id: 'bad-x', platform: 'boss' });
assert(rBad && typeof rBad.applied === 'number', '坏文件下计量仍不抛错');
ok('状态文件损坏 → 安全降级, 不抛错、不误杀');

// 缺失文件
try { fs.unlinkSync(TEST_FILE); } catch (e) {}
assert(ds.isStopped('nothing') === false, '文件缺失时不应抛错');
ok('状态文件缺失 → 不抛错');

// 人工解锁
process.env.DAYSTOP_STATE_FILE = TEST_FILE;
ds.stop('reset-x', 'test', LP);
assert(ds.isStopped('reset-x') === true, '解锁前应停');
ds.reset('reset-x');
assert(ds.isStopped('reset-x') === false, '人工解锁后应恢复');
ok('人工解锁可用（用户明确放回某账号时）');

try { fs.unlinkSync(TEST_FILE); } catch (e) {}
console.log('\n全部通过（' + pass + ' 项）');
process.exit(0);
