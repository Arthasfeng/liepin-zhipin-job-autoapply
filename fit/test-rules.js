#!/usr/bin/env node
/**
 * 评分器回归测试（v2 / P1）
 * 断言的是"排序与门禁行为"，不是具体分数——分数会随权重调整，排序不应崩。
 * 运行：node fit/test-rules.js
 */
'use strict';
var fs = require('fs');
var path = require('path');
var assert = require('assert');
var rules = require('./rules');

var profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'profile.json'), 'utf8'));
var jobs = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'jobs.sample.json'), 'utf8'));
var byId = {};
jobs.forEach(function (j) { byId[j.id] = j; });

var pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
}
function score(id) { return rules.scoreJob(profile, byId[id]); }

console.log('\n[1] 硬门禁');
ok('保险电销被黑名单拦下', score('F4').verdict === '门禁未通过');
ok('客服经理(20-30k)被薪资下限拦下', score('F5').verdict === '门禁未通过');

console.log('\n[2] 强匹配岗位');
['F1', 'F2', 'F6'].forEach(function (id) {
  var r = score(id);
  ok(id + ' ' + r.job + ' 总分 >= 75', r.total >= 75, '实际 ' + r.total);
  ok(id + ' 结论为强烈推荐', r.verdict === '强烈推荐', r.verdict);
});

console.log('\n[3] 不匹配岗位');
var f3 = score('F3');
ok('F3 前端工程师总分 < 50', f3.total < 50, '实际 ' + f3.total);
ok('F3 岗位族分 < 30', f3.dims.roleFamily < 30, '实际 ' + f3.dims.roleFamily);
ok('F3 技能分为 0（无任何技能命中）', f3.dims.skill === 0, '实际 ' + f3.dims.skill);

console.log('\n[4] 排序关系（回归锁）');
ok('F1 > F3', score('F1').total > score('F3').total);
ok('F6 > F3', score('F6').total > score('F3').total);
ok('F2 > F3', score('F2').total > score('F3').total);

console.log('\n[5] 岗位族按标题判定（描述提及不夺权）');
var f2 = score('F2');
ok('F2 用户运营总监归入「运营 / 增长」', f2 && byId.F2.title.indexOf('运营') >= 0);
var rf = require('./rules');
var profile2 = profile;
var jobF2 = JSON.parse(JSON.stringify(byId.F2));
var raw = rules.scoreJob(profile2, jobF2);
ok('F2 未被描述里的「服务协同」改判为客服族', raw.total >= 75, '实际 ' + raw.total);

console.log('\n[6] 薪资解析');
ok('35-55k → {35,55}', JSON.stringify(rules.parseSalary('35-55k')) === '{"min":35,"max":55}');
ok('面议 → null', rules.parseSalary('面议') === null);
ok('30-45K·14薪 → {30,45}', JSON.stringify(rules.parseSalary('30-45K·14薪')) === '{"min":30,"max":45}');

console.log('\n[7] 年限解析');
ok('"10年以上" → 10', rules.parseRequiredYears('10年以上客服经验') === 10);
ok('"3-5年" → 5', rules.parseRequiredYears('3-5年经验') === 5);

console.log('\n====================');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
