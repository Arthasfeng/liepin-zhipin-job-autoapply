#!/usr/bin/env node
/**
 * JD 解析 + 本地仓 测试（v2 / P1.5）
 * 运行：node fit/test-jd.js
 * 用临时目录，不污染 ~/.yuanquan-v2
 */
'use strict';

var fs = require('fs');
var path = require('path');
var os = require('os');

// 必须在 require 之前设置，instance.js 在加载时读 env
var TMP_HOME = path.join(os.tmpdir(), 'jd-test-' + process.pid);
process.env.YUANQUAN_HOME = TMP_HOME;

var extract = require('./jd-extract');
var store = require('./jd-store');

var pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
}

var SAMPLE = [
  '客服总监',
  '某上市电商公司',
  '杭州·余杭区',
  '120-180K·14薪',
  '岗位职责：',
  '1、负责全渠道客服体系的规划与搭建，管理300人以上坐席团队；',
  '2、推动VOC闭环与NPS提升，建立服务质量监控机制；',
  '3、统筹客服中心的成本与效率，制定年度预算。',
  '任职要求：',
  '1、10年以上客服或服务运营管理经验；',
  '2、管理过100人以上团队，有从0搭建客服体系的经验；',
  '3、熟悉电商业务流程，有上市或大型集团背景；',
  '4、本科及以上学历。',
  '加分项：',
  '1、有智能客服/AI工具落地经验；',
  '2、有NPS从30以下提升到50以上的实操案例。'
].join('\n');

console.log('\n[1] 标准 JD 解析');
var r = extract.parseJD(SAMPLE, { title: '客服总监', company: '某上市电商公司' });
ok('识别出任职要求 4 条', r.must.length === 4, '实际 ' + r.must.length + '：' + JSON.stringify(r.must));
ok('任职要求含"10年以上客服"', r.must.some(function (t) { return t.indexOf('10年以上客服') >= 0; }));
ok('识别出加分项 2 条', r.nice.length === 2, '实际 ' + r.nice.length);
ok('薪资解析 120-180k', r.salary_min_k === 120 && r.salary_max_k === 180, r.salary_min_k + '-' + r.salary_max_k);
ok('城市识别为杭州', r.city === '杭州', r.city);
ok('职责段落非空', (r.duties || []).length >= 3, String((r.duties || []).length));

console.log('\n[2] 无小标题的 JD（兜底抽取）');
var bare = '任职条件不限格式，要求：8年以上运营经验，熟悉私域与会员体系，带过50人团队。工作地点上海。';
var r2 = extract.parseJD(bare, { title: '运营总监' });
ok('兜底仍能抽出要求', r2.must.length >= 1, JSON.stringify(r2.must));
ok('城市识别为上海', r2.city === '上海', r2.city);

console.log('\n[3] 条目切分');
var items = extract.splitItems('1、负责全渠道客服体系的搭建；2、推动VOC闭环落地\n3、统筹客服中心成本');
ok('分号与序号都能切', items.length === 3, JSON.stringify(items));

console.log('\n[4] 本地仓入库与去重');
var rec = {
  platform: 'liepin', account: 'liepin-a', keyword: '客服总监',
  title: r.title, company: r.company, city: r.city, salary: r.salary,
  salary_min_k: r.salary_min_k, salary_max_k: r.salary_max_k,
  must: r.must, nice: r.nice, description: r.description,
};
var a1 = store.add(rec);
ok('首次入库 added=true', a1.added === true);
var a2 = store.add(rec);
ok('重复入库 added=false', a2.added === false && a2.reason === 'duplicate', JSON.stringify(a2));
ok('seen 累加到 2', store.all()[0].seen === 2, String(store.all()[0].seen));

var rec2 = Object.assign({}, rec, { title: '运营总监', city: '上海' });
var a3 = store.add(rec2);
ok('不同岗位入库（共 2 条）', a3.added === true && store.all().length === 2, String(store.all().length));

var rec3 = Object.assign({}, rec, { salary: '150-200K' });
var a4 = store.add(rec3);
ok('同岗位薪资变化 → updated', a4.updated === true && a4.added === false, JSON.stringify(a4));
ok('revisions 累加到 2', store.all().filter(function (x) { return x.uid === a4.id; })[0].revisions === 2);

console.log('\n[5] 统计与导出');
var st = store.stats();
ok('统计 total=2', st.total === 2, JSON.stringify(st));
ok('按平台分组有 liepin', st.byPlatform.liepin === 2);
var exp = store.exportJobs(path.join(TMP_HOME, 'export.json'));
ok('导出 2 条', exp.count === 2);
var exported = JSON.parse(fs.readFileSync(exp.file, 'utf8'));
ok('导出格式含 must 数组', Array.isArray(exported[0].must) && exported[0].must.length > 0);

// 清理
try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch (e) {}

console.log('\n====================');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
