#!/usr/bin/env node
/**
 * 影子评分链路测试（v2）
 * 运行：node fit/test-shadow.js
 * 用临时目录，不污染 ~/.yuanquan-v2
 */
'use strict';

var fs = require('fs');
var path = require('path');
var os = require('os');
var cp = require('child_process');

var TMP_HOME = path.join(os.tmpdir(), 'shadow-test-' + process.pid);
process.env.YUANQUAN_HOME = TMP_HOME;

var shadow = require('./shadow');

var pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
}

console.log('\n[1] 带完整任职要求的岗位（应高分）');
var good = shadow.observe({
  platform: 'boss', account: 'boss-a', keyword: '客服总监', status: 'success',
  info: { title: '客服总监', company: '某上市电商', area: '上海', salary: '120-180K' },
  jd: {
    title: '客服总监', company: '某上市电商', city: '上海', salary: '120-180K',
    must: ['10年以上客服或服务运营经验', '管理过100人以上团队', '有客服体系搭建经验', '电商行业背景'],
    nice: ['有NPS提升案例'], description: '负责全渠道客服体系',
  },
});
ok('返回记录', !!good);
ok('分数 >= 85', good.score >= 85, '实际 ' + good.score);
ok('must_count = 4', good.must_count === 4, String(good.must_count));
ok('has_must = true', good.has_must === true);
ok('pass_at.t75 = true', good.pass_at.t75 === true);

console.log('\n[2] 只有卡片信息、没有任职要求（分数的天花板）');
var nocap = shadow.observe({
  platform: 'liepin', account: 'liepin-a', keyword: '运营总监', status: 'success',
  info: { title: '用户运营总监', company: '某新零售', area: '杭州', salary: '150-200K' },
  jd: null,
});
ok('仍能打分', !!nocap);
ok('has_must = false', nocap.has_must === false);
ok('分数低于"有要求"的同级岗位', nocap.score < good.score, nocap.score + ' vs ' + good.score);

console.log('\n[3] 噪音岗位（应低分）');
var noise = shadow.observe({
  platform: 'boss', account: 'boss-a', keyword: '客服总监', status: 'scanned',
  info: { title: '电话销售', company: '某保险代理', area: '杭州', salary: '8-15K' },
  jd: { must: ['有电话销售经验'] },
});
ok('噪音分 < 45', noise.score < 45, '实际 ' + noise.score);
ok('噪音不通过 60 档', noise.pass_at.t60 === false);

console.log('\n[4] 薪资低于期望（不淘汰但有缺口）');
var lowSalary = shadow.observe({
  platform: 'liepin', account: 'liepin-b', keyword: '客服总监', status: 'success',
  info: { title: '客服总监', company: '某快消', area: '杭州', salary: '30-40K' },
  jd: { must: ['8年以上客服管理经验'] },
});
ok('仍能打分', !!lowSalary);
ok('总分被扣（< 60）', lowSalary.score < 60, '实际 ' + lowSalary.score);
ok('不给强烈推荐', lowSalary.verdict !== '强烈推荐', lowSalary.verdict);
ok('缺口里提到薪资', (lowSalary.gaps || []).join('').indexOf('薪资') >= 0, JSON.stringify(lowSalary.gaps));

console.log('\n[5] 异常输入不抛错');
var r1 = shadow.observe(null);
var r2 = shadow.observe({ info: null, jd: null });
var r3 = shadow.observe({ info: { title: '' } });
ok('observe(null) 返回 null 不抛错', r1 === null);
ok('空 info 返回 null 不抛错', r2 === null);
ok('空标题返回 null 不抛错', r3 === null);

console.log('\n[6] 落盘与读取');
var rows = shadow.all();
ok('已写入 4 条记录', rows.length === 4, String(rows.length));
ok('记录含 dims', !!(rows[0].dims && typeof rows[0].dims.skill === 'number'));
ok('记录含 ts', !!rows[0].ts);

console.log('\n[7] 日报脚本可运行');
var out = cp.execSync(process.execPath + ' ' + path.join(__dirname, 'shadow-report.js') + ' --all',
  { env: Object.assign({}, process.env, { YUANQUAN_HOME: TMP_HOME }), encoding: 'utf8' });
ok('日报有"分数分布"', out.indexOf('分数分布') >= 0);
ok('日报有"各档闸门"', out.indexOf('各档保留') >= 0 || out.indexOf('若开闸') >= 0);
ok('日报统计到 4 个去重岗位', out.indexOf('去重岗位 4 个') >= 0, out.split('\n')[2]);

try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch (e) {}

console.log('\n====================');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
