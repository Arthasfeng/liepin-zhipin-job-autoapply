/**
 * 确定性适配度评分（v2 / P1）
 *
 * 设计原则（来自实测结论）：
 *   1. 事实层一律用代码算 —— 集合匹配、年限比较、薪资/地点判断，可解释、可复现。
 *   2. 不调用任何模型。模型只在灰区复核（后续 P3 接入），这里给出 baseline。
 *   3. 硬门禁先于评分：命中即 FAIL，不进入加权。
 *
 * 输入：profile（fit/profile.json）、job（见 fit/fixtures/jobs.sample.json）
 * 输出：{ gates, dims, total, verdict, strengths, gaps, reasons }
 */

'use strict';

var WEIGHTS = { skill: 0.30, experience: 0.25, roleFamily: 0.15, career: 0.20, culture: 0.10 };

var LEVEL_UP = ['总监', '总经理', '副总裁', 'vp', 'coo', 'ceo', '合伙人', '负责人', 'head', 'director'];
var LEVEL_DOWN = ['专员', '主管', '助理', '实习生', '组长', '班长', '客服员'];

function norm(s) { return String(s || '').toLowerCase().replace(/[\s\u3000]+/g, ''); }

/** 解析 "30-50k" "30-50K·14薪" "20k-40k" "面议" → {min,max} 单位 k */
function parseSalary(text) {
  var s = String(text || '');
  if (!s || /面议|薪资面议|negotiable/i.test(s)) return null;
  var m = s.match(/(\d+(?:\.\d+)?)\s*[-~到至]\s*(\d+(?:\.\d+)?)\s*[kK千万]/);
  if (m) return { min: parseFloat(m[1]), max: parseFloat(m[2]) };
  m = s.match(/(\d+(?:\.\d+)?)\s*[kK]/);
  if (m) return { min: parseFloat(m[1]), max: parseFloat(m[1]) };
  return null;
}

/** 从文本里取最大年限要求，如 "10年以上" "3-5年" → 10 / 5 */
function parseRequiredYears(text) {
  var s = String(text || '');
  var all = s.match(/(\d+)\s*年(?:以上|及以上|\+)?/g) || [];
  var max = 0;
  all.forEach(function (t) {
    var n = parseInt(t, 10);
    if (n >= 1 && n <= 30 && n > max) max = n;
  });
  return max || 0;
}

function hitAny(text, words) {
  var t = norm(text);
  for (var i = 0; i < words.length; i++) {
    if (words[i] && t.indexOf(norm(words[i])) >= 0) return words[i];
  }
  return null;
}

/* ---------------- 硬门禁 ---------------- */

function runGates(profile, job) {
  var gates = [];
  var text = [job.title, job.company, job.description, (job.must || []).join(' '), (job.nice || []).join(' ')].join(' ');

  // 1) 行业黑名单 / 明确排除
  var bad = hitAny(text, profile.preferences.deal_breakers || []);
  gates.push({ id: 'blacklist', status: bad ? 'FAIL' : 'PASS', note: bad ? '命中排除词：' + bad : '无排除词' });
  if (bad) return gates;

  // 2) 城市
  var cities = profile.preferences.cities || [];
  if (job.city) {
    var okCity = cities.some(function (c) { return norm(job.city).indexOf(norm(c)) >= 0 || norm(c).indexOf(norm(job.city)) >= 0; });
    gates.push({ id: 'city', status: okCity ? 'PASS' : 'FAIL', note: '岗位城市 ' + job.city + (okCity ? ' 在可接受范围' : ' 不在可接受范围') });
    if (!okCity) return gates;
  } else {
    gates.push({ id: 'city', status: 'FLAG', note: '岗位未写城市，需人工确认' });
  }

  // 3) 薪资下限
  var sal = parseSalary(job.salary);
  var minK = profile.preferences.min_salary_k || 0;
  if (sal) {
    var passSal = sal.max >= minK;
    gates.push({ id: 'salary', status: passSal ? 'PASS' : 'FAIL', note: '薪资 ' + job.salary + '，下限要求 ' + minK + 'k' });
    if (!passSal) return gates;
  } else {
    gates.push({ id: 'salary', status: 'FLAG', note: '薪资未写明（' + (job.salary || '空') + '），需人工确认' });
  }

  // 4) 学历门槛
  var edu = hitAny(text, ['硕士以上', '硕士及以上', '研究生以上', '博士']);
  var eduOk = !edu;
  gates.push({ id: 'education', status: eduOk ? 'PASS' : 'FAIL', note: edu ? '要求 ' + edu + '，本人为本科' : '无更高学历门槛' });
  if (!eduOk) return gates;

  // 5) 年龄门槛
  var age = String(text).match(/(\d{2})\s*(?:岁|周岁)\s*(?:以下|以内)/);
  gates.push({ id: 'age', status: age ? 'FLAG' : 'PASS', note: age ? '岗位限 ' + age[1] + ' 岁以下，需确认年龄' : '无年龄限制' });

  // 6) 语言门槛
  var lang = hitAny(text, ['英语流利', 'fluentenglish', 'englishfluent', 'nativeenglish', '英语作为工作语言']);
  gates.push({ id: 'language', status: lang ? 'FLAG' : 'PASS', note: lang ? '岗位要求较高英语水平（本人读写熟练，口语待确认）' : '无强制语言门槛' });

  return gates;
}

/* ---------------- 五维评分 ---------------- */

function skillScore(profile, job) {
  var must = job.must || [];
  var aliases = [];
  profile.skills.forEach(function (s) {
    aliases.push({ name: s.name, weight: s.weight, words: [s.name].concat(s.aliases || []) });
  });

  var matched = [], missed = [], hitWeight = 0, totalWeight = 0;
  must.forEach(function (item) {
    var found = null;
    for (var i = 0; i < aliases.length; i++) {
      if (hitAny(item, aliases[i].words)) { found = aliases[i]; break; }
    }
    // 单条要求权重按技能表权重归一化，找不到则计 6 分（中等）
    var w = found ? found.weight : 6;
    totalWeight += w;
    if (found) { matched.push({ item: item, skill: found.name }); hitWeight += w; }
    else missed.push(item);
  });

  // 标题也能体现技能
  var titleHit = null;
  for (var j = 0; j < aliases.length; j++) {
    if (hitAny(job.title || '', aliases[j].words)) { titleHit = aliases[j].name; break; }
  }

  var ratio = totalWeight ? hitWeight / totalWeight : (titleHit ? 0.6 : 0.2);
  var score = Math.round(ratio * 100);
  if (titleHit) score = Math.min(100, score + 8);
  if (!must.length) score = titleHit ? 65 : 25;   // 无硬性清单，只看标题

  return { score: score, matched: matched, missed: missed, titleHit: titleHit };
}

function experienceScore(profile, job) {
  var need = parseRequiredYears((job.must || []).join(' ') + ' ' + (job.description || ''));
  var have = profile.identity.years_total || 0;
  var score;
  if (!need) score = 65;                       // 未写年限
  else if (have >= need) score = 95;
  else if (have >= need - 2) score = 78;
  else if (have >= need - 4) score = 58;
  else score = 35;

  // 行业相关性加成
  var industryHits = 0;
  profile.target_roles.forEach(function (f) {
    if (hitAny((job.title || '') + ' ' + (job.description || ''), f.keywords)) industryHits++;
  });
  score = Math.min(100, score + Math.min(10, industryHits * 3));

  return { score: score, requiredYears: need, haveYears: have, industryHits: industryHits };
}

function roleFamilyScore(profile, job) {
  // 标题优先：岗位族应由岗位名称决定，描述里的偶然提及（如"与服务团队协同"）不应改判
  var title = job.title || '';
  var best = null;
  profile.target_roles.forEach(function (f) {
    var hit = hitAny(title, f.keywords);
    if (hit && (!best || f.weight > best.weight)) best = { family: f.family, weight: f.weight, hit: hit };
  });
  var matchedFrom = 'title';
  if (!best) {
    var t = title + ' ' + (job.description || '');
    profile.target_roles.forEach(function (f) {
      var hit = hitAny(t, f.keywords);
      if (hit && (!best || f.weight > best.weight)) best = { family: f.family, weight: f.weight, hit: hit };
    });
    matchedFrom = 'description';
  }
  var score;
  if (!best) score = 12;
  else if (best.weight >= 9) score = 95;
  else if (best.weight >= 8) score = 85;
  else if (best.weight >= 7) score = 70;
  else score = 55;

  // 职级下沉惩罚（总监→经理/专员）
  var down = hitAny(job.title || '', LEVEL_DOWN);
  if (down) score = Math.round(score * 0.55);

  return { score: score, family: best ? best.family : null, hit: best ? best.hit : null, downgraded: down, matchedFrom: best ? matchedFrom : null };
}

function careerScore(profile, job) {
  var t = (job.title || '') + ' ' + (job.description || '');
  var score = 50;

  var titleHit = hitAny(job.title || '', profile.target_titles || []);
  if (titleHit) score += 25;

  var up = hitAny(job.title || '', LEVEL_UP);
  if (up) score += 15;

  var dream = hitAny(t, ['从0到1', '0-1', '搭建', '体系', 'AI', '大模型', '数字化转型', '创新业务']);
  if (dream) score += 10;

  var drain = hitAny(t, profile.preferences.drainers || []);
  if (drain) score -= 20;

  return { score: Math.max(0, Math.min(100, score)), titleHit: titleHit, levelUp: up, energizer: dream, drainer: drain };
}

function cultureScore(profile, job) {
  var text = (job.company_stage || '') + ' ' + (job.description || '');
  var stageHit = hitAny(text, profile.preferences.company_stages || []);
  var team = String(job.description || '').match(/(\d{2,4})\s*(?:人|坐席|团队)/);
  var score = 55;
  if (stageHit) score += 20;
  if (team) {
    var n = parseInt(team[1], 10);
    if (n >= 200) score += 15;         // 大规模团队是他的强项
    else if (n >= 50) score += 8;
    else if (n < 20) score -= 10;      // 小团队非其优势
  }
  return { score: Math.max(0, Math.min(100, score)), stage: stageHit, teamSize: team ? parseInt(team[1], 10) : null };
}

/* ---------------- 合成 ---------------- */

function verdictOf(total) {
  if (total >= 75) return '强烈推荐';
  if (total >= 60) return '可以投递';
  if (total >= 45) return '需斟酌';
  if (total >= 30) return '大概率跳过';
  return '跳过';
}

function scoreJob(profile, job) {
  var gates = runGates(profile, job);
  var failed = gates.filter(function (g) { return g.status === 'FAIL'; });
  if (failed.length) {
    return {
      job: job.title, company: job.company || '',
      gates: gates, dims: {}, total: 0, verdict: '门禁未通过',
      strengths: [], gaps: failed.map(function (g) { return '硬门槛：' + g.note; }),
      reasons: ['命中硬门禁，不进入评分'],
    };
  }

  var sk = skillScore(profile, job);
  var ex = experienceScore(profile, job);
  var rf = roleFamilyScore(profile, job);
  var ca = careerScore(profile, job);
  var cu = cultureScore(profile, job);

  var dims = {
    skill: sk.score, experience: ex.score, roleFamily: rf.score, career: ca.score, culture: cu.score,
  };
  var total = Math.round(
    dims.skill * WEIGHTS.skill + dims.experience * WEIGHTS.experience +
    dims.roleFamily * WEIGHTS.roleFamily + dims.career * WEIGHTS.career + dims.culture * WEIGHTS.culture
  );

  var strengths = [];
  if (sk.matched.length) strengths.push('技能命中 ' + sk.matched.length + '/' + (job.must || []).length + '：' + sk.matched.map(function (m) { return m.skill; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join('、'));
  if (rf.family) strengths.push('岗位族匹配：' + rf.family);
  if (ca.titleHit) strengths.push('目标职级命中：' + ca.titleHit);
  if (ex.requiredYears && ex.haveYears >= ex.requiredYears) strengths.push('年限满足（要求 ' + ex.requiredYears + ' 年，本人 ' + ex.haveYears + ' 年）');

  var gaps = [];
  if (sk.missed.length) gaps.push('未覆盖要求：' + sk.missed.slice(0, 4).join('；'));
  if (rf.downgraded) gaps.push('职级可能下沉：' + rf.downgraded);
  if (ca.drainer) gaps.push('命中消耗项：' + ca.drainer);
  if (ex.requiredYears && ex.haveYears < ex.requiredYears) gaps.push('年限不足（要求 ' + ex.requiredYears + ' 年，本人 ' + ex.haveYears + ' 年）');

  var flagged = gates.filter(function (g) { return g.status === 'FLAG'; }).map(function (g) { return g.note; });

  return {
    job: job.title, company: job.company || '',
    gates: gates, dims: dims, total: total, verdict: verdictOf(total),
    strengths: strengths, gaps: gaps, flags: flagged,
    reasons: [
      '技能 ' + dims.skill + '×30%',
      '经验 ' + dims.experience + '×25%',
      '岗位族 ' + dims.roleFamily + '×15%',
      '职业方向 ' + dims.career + '×20%',
      '环境 ' + dims.culture + '×10%',
    ],
  };
}

module.exports = { scoreJob: scoreJob, parseSalary: parseSalary, parseRequiredYears: parseRequiredYears, verdictOf: verdictOf, WEIGHTS: WEIGHTS };
