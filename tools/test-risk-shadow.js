/**
 * 风控层 · 影子模式测试（2026-10-05）
 * 运行: node tools/test-risk-shadow.js
 *
 * 锁死四条:
 *  1) 分级正确性: 平台典型文案 → 正确等级（L4 宁可判高不可漏）
 *  2) 识别器健壮性: 假引擎/异常页面 → 不抛错、不影响主流程
 *  3) 影子模式红线: 页面探针必须**只读**（不含点击/赋值/派发事件等任何写操作）
 *  4) 记录形状: 轮次开始/信号/轮次结束的字段完整（服务端要靠这些字段做相关性分析）
 *  5) 并发隔离: 多个账号并行时, 各自实例不串数据（2026-10-05 review 修复回归）
 */
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var levels = require('../risk/levels');
var detector = require('../risk/detector');
var recorder = require('../risk/recorder');

var pass = 0;
function ok(m) { console.log('  ✅ ' + m); pass++; }

// ---------- 1) 分级 ----------
console.log('1) 分级正确性');
var cases = [
  ['正常页面：这里是职位列表', 'L0', null],
  ['操作过于频繁，请稍后再试', 'L1', 'rate_limit'],
  ['今日沟通次数已达上限', 'L1', 'rate_limit'],
  ['请完成安全验证后继续', 'L2', 'captcha'],
  ['请拖动滑块完成验证', 'L2', 'captcha'],
  ['登录状态已失效，请重新登录', 'L3', 'session_invalid'],
  ['您的账号已被限制登录', 'L4', 'account_restricted'],
  ['账号被封禁', 'L4', 'account_restricted'],
  ['该账号已被冻结', 'L4', 'account_restricted'],
  ['您的账号存在异常，已被限制', 'L4', 'account_restricted'],
  ['已被限制登录，本账号无法继续使用', 'L4', 'account_restricted'],
  ['因涉嫌违规，账号已封禁', 'L4', 'account_restricted'],
  // 反向: 正常内容不得误判为 L4（职位描述里出现"限制"二字很常见）
  ['岗位要求：年龄限制 35 岁以下，学历限制本科', 'L0', null],
  // ★ 2026-10-09 实录: 猎聘临时锁页（原词典一个词都没撞上 → 漏报成 L0）
  ['账号行为异常', 'L4', 'account_restricted'],
  ['您的账号存在异常访问行为，为了保障您的账号安全，已暂时禁止访问！', 'L4', 'temp_lock'],
  ['解锁剩余时间', 'L4', 'temp_lock'],
  // 反向: 职位描述里的"异常"极其常见, 不得误判为 L4
  ['岗位职责：负责异常订单处理与异常数据排查', 'L0', null],
  ['要求具备较强的异常处理能力和应急响应经验', 'L0', null],
  ['网络异常，请稍后重试', 'L1', null],
];
cases.forEach(function (c) {
  var r = levels.classify(c[0], 'https://www.liepin.com/zhaopin/');
  assert(r.level === c[1], '"' + c[0].slice(0, 20) + '" 应为 ' + c[1] + ', 实际 ' + r.level);
  if (c[2]) assert(r.hits.indexOf(c[2]) >= 0, '应命中 tag ' + c[2] + ', 实际 ' + JSON.stringify(r.hits));
});
ok(cases.length + ' 条平台文案分级全部正确');

// URL 类信号
assert(levels.classify('', 'https://www.zhipin.com/web/captcha?x=1').level === 'L2', 'URL 命中 captcha 应为 L2');
assert(levels.classify('', 'https://passport.liepin.com/login').level === 'L0', '普通登录页不应误判为风控');
ok('URL 信号分级正确, 普通登录页不误判');

// ★ 2026-10-09 实录: 猎聘临时锁页 URL（safe.liepin.com/v/intercept/blankpage?euuid=…）
var lockUrl = 'https://safe.liepin.com/v/intercept/blankpage?euuid=aa0188a34a03cf89f5d24438228ff1e4&backurl=https://www.liepin.com/zhaopin/&miniBackUrl=';
var lockR = levels.classify('', lockUrl);
assert(lockR.level === 'L4', '临时锁页 URL 应为 L4, 实际 ' + lockR.level);
assert(lockR.hits.indexOf('intercept_url') >= 0, '应命中 intercept_url, 实际 ' + JSON.stringify(lockR.hits));
assert(levels.classify('', 'https://static.a.com/interceptor.js').level === 'L0', 'interceptor.js 不得误判');
ok('临时锁页 URL → L4（intercept_url）');

// 多信号并存取最高级
var mix = levels.classify('操作过于频繁，请完成安全验证', 'https://a/verify');
assert(mix.level === 'L2', '多信号应取最高级 L2, 实际 ' + mix.level);
ok('多信号并存 → 取最高级（不低估）');

// 宁可判高: L4 关键词与其他信号并存时必须是 L4
assert(levels.classify('操作频繁，且您的账号已被封禁', '').level === 'L4', 'L4 优先级最高');
ok('L4 优先级最高（宁可判高不可漏）');

// ---------- 2) 识别器 ----------
(async function () {
  console.log('2) 识别器健壮性');
  function fakeEngine(payload, throwErr) {
    return {
      evaluate: async function () {
        if (throwErr) throw new Error('CDP 挂了');
        return payload;
      },
    };
  }
  var pageOK = JSON.stringify({ url: 'https://www.liepin.com/zhaopin/', title: '猎聘', text: '职位列表 正常', length: 12, overlays: 0, iframes: 2 });
  var s1 = await detector.detect(fakeEngine(pageOK));
  assert(s1.level === 'L0' && s1.ok === true, '正常页应 L0 且 ok');
  ok('正常页面 → L0');

  var pageRisk = JSON.stringify({ url: 'https://www.zhipin.com/web/geek/job', title: 'Boss直聘', text: '请完成安全验证', length: 8, overlays: 1, iframes: 0 });
  var s2 = await detector.detect(fakeEngine(pageRisk));
  assert(s2.level === 'L2' && s2.hits.indexOf('captcha') >= 0, '验证码页应 L2');
  ok('验证码页面 → L2（命中 captcha）');

  var s3 = await detector.detect(fakeEngine(null, true));      // 引擎异常
  assert(s3.level === 'L0' && s3.ok === false, '引擎异常应安全降级, 不抛错');
  ok('引擎异常 → 安全降级（不抛错, 不影响投递）');

  var s4 = await detector.detect(fakeEngine('这不是JSON'));
  assert(s4.level === 'L0' && s4.ok === false, '非法返回应安全降级');
  ok('非法返回 → 安全降级');

  // ---------- 3) 影子模式红线: 探针只读 ----------
  console.log('3) 影子模式红线（探针只读）');
  var probe = detector.PROBE;
  var forbidden = ['.click(', '.value =', '.value=', 'innerHTML =', 'dispatchEvent', '.submit(', '.remove(', '.appendChild', 'location.href =', 'location.assign'];
  var bad = forbidden.filter(function (f) { return probe.indexOf(f) >= 0; });
  assert(bad.length === 0, '探针里不得出现任何写操作, 发现: ' + bad.join(', '));
  ok('页面探针不含任何写操作（纯读取）');
  var src = fs.readFileSync(path.join(__dirname, '..', 'risk', 'recorder.js'), 'utf8');
  assert(src.indexOf('click') < 0 && src.indexOf('navigate') < 0, '记录器不得有动作能力');
  ok('记录器代码中不含任何页面动作');

  // ---------- 4) 记录形状 ----------
  console.log('4) 记录形状（服务端相关性分析的输入）');
  var out = [];
  var rk = recorder.create({ record: function (e) { out.push(e); }, trace: function () {} });
  rk.roundStart({ account: 'liepin-a', platform: 'liepin', gapMs: 2000, concurrency: 4, modes: ['新零售', '电商运营'] });
  rk.tally({ event_type: 'scanned' });
  rk.tally({ event_type: 'scanned' });
  rk.tally({ event_type: 'applied' });
  rk.tally({ event_type: 'failed' });
  rk.page();
  rk.skip(); rk.skip();
  rk.signal({ level: 'L2', hits: ['captcha'], url: 'https://x/captcha', ts: new Date().toISOString() });
  var end = rk.roundEnd({});
  assert(out.length === 3, '应产生 开始/信号/结束 三条记录, 实际 ' + out.length);
  var st = out[0], sg = out[1], en = out[2];
  assert(st.event_type === 'risk_round_start' && st.platform === 'risk', '开始记录形状');
  assert(st.gap_ms === 2000 && st.concurrency === 4, '开始记录应含节奏与并发（核心变量）');
  assert(sg.event_type === 'risk_signal' && sg.status === 'L2' && sg.risk_hits === 'captcha', '信号记录形状');
  assert(en.event_type === 'risk_round_end', '结束记录形状');
  assert(en.scanned === 2 && en.applied === 1 && en.failed === 1, '结束记录应含结果统计');
  assert(en.skipped === 2 && en.pages === 1, '结束记录应含跳过数与页数（不得恒为 0）');
  assert(en.risk_max_level === 'L2' && en.risk_signal_total >= 1, '结束记录应含风控汇总');
  assert(typeof en.scanned_per_min === 'number' && typeof en.applied_per_min === 'number', '应含速率（相关性分析用）');
  assert(end.maxLevel === 'L2' && end.signals['captcha'] === 1, 'roundEnd 返回值应含汇总');
  ok('三条记录字段完整（节奏/并发/结果/速率/风控汇总）');

  // ---------- 5) 并发隔离（2026-10-05 review 修复回归） ----------
  console.log('5) 并发隔离（多账号不串数据）');
  var outA = [], outB = [];
  var ra = recorder.create({ record: function (e) { outA.push(e); } });
  var rb = recorder.create({ record: function (e) { outB.push(e); } });
  ra.roundStart({ account: 'A', platform: 'liepin', gapMs: 1000, concurrency: 2 });
  rb.roundStart({ account: 'B', platform: 'boss', gapMs: 3000, concurrency: 2 });
  ra.tally({ event_type: 'scanned' });
  rb.tally({ event_type: 'applied' });
  rb.tally({ event_type: 'applied' });
  ra.signal({ level: 'L2', hits: ['captcha'] });
  var ea = ra.roundEnd({});
  var eb = rb.roundEnd({});
  assert(outA.length === 3 && outB.length === 2, '两实例各自记录(3/2), 互不串, 实际 ' + outA.length + '/' + outB.length);
  assert(ea.account === 'A' && eb.account === 'B', '账号字段不串');
  assert(ea.scanned === 1 && ea.applied === 0, 'A 只计自己的 scanned');
  assert(eb.applied === 2 && eb.scanned === 0, 'B 只计自己的 applied');
  assert(ea.maxLevel === 'L2' && eb.maxLevel === 'L0', '等级不串');
  assert(ea.gap_ms === 1000 && eb.gap_ms === 3000, '节奏参数不串');
  ok('两个并发实例互不串数据（旧单例会在此处失败）');

  // 影子保证: 记录失败不影响调用方
  var rk2 = recorder.create({ record: function () { throw new Error('通道炸了'); } });
  rk2.roundStart({ account: 'x', platform: 'liepin' });
  rk2.signal({ level: 'L2', hits: ['captcha'] });
  rk2.roundEnd({});
  ok('记录通道异常时也不抛错（旁路设计）');

  console.log('\n全部通过（' + pass + ' 项）');
  process.exit(0);
})().catch(function (e) {
  console.error('测试失败: ' + e.message);
  process.exit(1);
});
