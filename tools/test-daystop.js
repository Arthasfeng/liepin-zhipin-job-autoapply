/**
 * 当日停投（平台拦截即收工）测试 —— 2026-10-09 初版 / 2026-10-11 修订（去自设预算）
 * 运行: node tools/test-daystop.js
 *
 * 锁死:
 *  1) 平台拦截 → 当天停投（stop）
 *  2) 重复拦截不重复触发
 *  3) 账号隔离（A 停不影响 B）
 *  4) 跨日自动恢复
 *  5) 模式: off 完全不动作; shadow 只记录不动手
 *  6) 健壮性: 状态文件损坏/缺失 → 不抛错、不影响主流程
 *  7) 持久化: 落盘且合法 JSON（跨 spawn 存活）
 *  8) 人工解锁 reset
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

// ---------- 1) 平台拦截 → 当天停投 ----------
console.log('1) 平台拦截 → 当天停投');
assert(ds.isStopped(BOSS.id) === false, '初始不应停投');
var r = ds.stop(BOSS.id, 'platform_pause: 每日沟通上限', BOSS);
assert(r.justStopped === true, '拦截后应触发停投');
assert(ds.isStopped(BOSS.id) === true, 'isStopped 应为 true');
var st = ds.getState(BOSS.id);
assert(/每日沟通上限/.test(st.stopReason), '停投原因应可回溯, 实际 ' + st.stopReason);
ok('平台拦截 → 停投, 原因可回溯');

// ---------- 2) 重复拦截不重复触发 ----------
var r2 = ds.stop(BOSS.id, 'again', BOSS);
assert(r2.alreadyStopped === true && !r2.justStopped, '重复停投不应再次触发');
ok('重复拦截不重复告警');

// ---------- 3) 账号隔离 ----------
assert(ds.isStopped(LP.id) === false, '未拦的账号不应被牵连');
ok('账号之间互不牵连');

// ---------- 4) 跨日自动恢复 ----------
var tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
assert(ds.isStopped(BOSS.id, tomorrow) === false, '次日应自动恢复');
ok('跨日自动恢复（今天停, 明天照常）');

// ---------- 5) 模式开关 ----------
process.env.RISK_POLICY_MODE = 'shadow';
assert(ds.isStopped(BOSS.id) === false, 'shadow 模式不得拦截');
process.env.RISK_POLICY_MODE = 'off';
assert(ds.stop('off-x', 'x', LP).stopped === false, 'off 模式不得写停投');
process.env.RISK_POLICY_MODE = 'enforce';
assert(ds.isStopped(BOSS.id) === true, 'enforce 模式恢复拦截');
ok('模式开关生效: off 不动手 / shadow 只记录 / enforce 执行');

// ---------- 6) 持久化与健壮性 ----------
assert(fs.existsSync(TEST_FILE), '状态文件应已落盘');
var parsed = JSON.parse(fs.readFileSync(TEST_FILE, 'utf8'));
assert(typeof parsed === 'object' && parsed !== null, '落盘内容应为对象');
fs.writeFileSync(TEST_FILE, '这不是JSON{{{');
assert(ds.isStopped(BOSS.id) === false, '坏文件应安全降级为"不停"（不误杀）');
try { fs.unlinkSync(TEST_FILE); } catch (e) {}
assert(ds.isStopped('nothing') === false, '文件缺失时不应抛错');
ok('落盘合法 JSON; 坏文件/缺失安全降级');

// ---------- 7) 人工解锁 ----------
ds.stop('reset-x', 'test', LP);
assert(ds.isStopped('reset-x') === true, '解锁前应停');
ds.reset('reset-x');
assert(ds.isStopped('reset-x') === false, '人工解锁后应恢复');
ok('人工解锁可用');

try { fs.unlinkSync(TEST_FILE); } catch (e) {}
console.log('\n全部通过（' + pass + ' 项）');
process.exit(0);
