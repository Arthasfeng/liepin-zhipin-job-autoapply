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

// 2026-10-31 调整：城市从硬门禁改为偏好分级（上海>杭州>苏州>江浙沪其他>全国其他），
// 因此新增 location 维度并重新分配权重（合计 1.00）。
var WEIGHTS = { skill: 0.28, experience: 0.22, roleFamily: 0.15, career: 0.20, location: 0.10, culture: 0.05 };

var LEVEL_UP = ['总监', '总经理', '副总裁', 'vp', 'coo', 'ceo', '合伙人', '负责人', 'head', 'director'];
var LEVEL_DOWN = ['专员', '主管', '助理', '实习生', '组长', '班长', '客服员'];

function norm(s) { return String(s || '').toLowerCase().replace(/[\s\u3000]+/g, ''); }

/**
 * 标题清洗：平台卡片常把结构化信息拼进标题，例如
 *   "客服总监【深圳-罗湖区】80-110k·15薪10年以上统招本科"
 *   "新药研发总监【珠海-香洲区】30-40k·13薪5年"
 * 不清掉会污染岗位族判定（"客服总监"被"本科"干扰）与职级下沉判断。
 */
function cleanTitle(s) {
  return String(s || '')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\d+(?:\.\d+)?\s*[-~到至]\s*\d+(?:\.\d+)?\s*[kK万][^\s]*/g, ' ')
    .replace(/\d+(?:\.\d+)?\s*[kK万][^\s]*/g, ' ')
    .replace(/\d+\s*[-~到至]\s*\d+\s*年/g, ' ')
    .replace(/\d+\s*年以上/g, ' ')
    .replace(/统招|本科|大专|硕士|博士|学历/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

/** 解析 "30-50k" "30-50K·14薪" "20k-40k" "面议" → {min,max} 单位 k */
// 月薪口径统一为 k（千元/月）。中文岗位两种写法：
//   "30-50k"      → 月薪，直接取
//   "50-80万"     → 年薪（万元），换算月薪 = 万 / 1.2
function toMonthlyK(v, unit) {
  return unit === '万' ? Math.round((v / 1.2) * 10) / 10 : v;
}
function parseSalary(text) {
  var s = String(text || '').replace(/\s+/g, '');
  if (!s || /面议|negotiable/i.test(s)) return null;
  // 历史数据把"30k"存成了 30000（元）—— 大于 1000 一律按元除以 1000
  function fixUnit(v) { return v > 1000 ? Math.round(v / 10) / 100 : v; }
  var m = s.match(/(\d+(?:\.\d+)?)[-~到至](\d+(?:\.\d+)?)(万|[kK])/);
  if (m) return { min: fixUnit(toMonthlyK(parseFloat(m[1]), m[3])), max: fixUnit(toMonthlyK(parseFloat(m[2]), m[3])), unit: m[3], raw: text };
  m = s.match(/(\d+(?:\.\d+)?)(万|[kK])/);
  if (m) { var v = fixUnit(toMonthlyK(parseFloat(m[1]), m[2])); return { min: v, max: v, unit: m[2], raw: text }; }
  return null;
}

/** 城市偏好分档：0-100。未在分档表内 → 默认档（全国其他城市） */
function cityTier(profile, city) {
  var tiers = (profile.preferences && profile.preferences.city_tiers) || [];
  var c = norm(city);
  if (c) {
    for (var i = 0; i < tiers.length; i++) {
      for (var j = 0; j < tiers[i].cities.length; j++) {
        if (c.indexOf(norm(tiers[i].cities[j])) >= 0) return { tier: tiers[i].tier, label: tiers[i].label };
      }
    }
  }
  return { tier: (profile.preferences && profile.preferences.city_default_tier) || 50, label: c ? '全国其他' : '未写城市' };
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

var CITY_HINTS = ['上海', '北京', '深圳', '广州', '杭州', '苏州', '南京', '成都', '武汉', '西安', '重庆',
  '天津', '宁波', '无锡', '常州', '嘉兴', '绍兴', '金华', '温州', '台州', '湖州', '南通', '扬州',
  '合肥', '青岛', '长沙', '郑州', '厦门', '福州', '东莞', '佛山', '珠海', '济南', '大连', '沈阳'];

/** 从原始标题里回收城市（平台的卡片文本常带【城市-区】），回收不到返回空 */
function guessCity(rawTitle) {
  var t = String(rawTitle || '');
  var m = t.match(/【([^】-]+)/);
  if (m) {
    for (var i = 0; i < CITY_HINTS.length; i++) {
      if (m[1].indexOf(CITY_HINTS[i]) >= 0) return CITY_HINTS[i];
    }
  }
  for (var j = 0; j < CITY_HINTS.length; j++) {
    if (t.indexOf(CITY_HINTS[j] + '-') >= 0 || t.indexOf(CITY_HINTS[j] + '】') >= 0) return CITY_HINTS[j];
  }
  return '';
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

  // 2) 城市：偏好分级，不作为硬门禁（可接受全国，只是偏好递减）
  if (job.city) {
    var ct = cityTier(profile, job.city);
    gates.push({ id: 'city', status: 'PASS', note: '城市 ' + job.city + ' → 偏好档 ' + ct.tier + (ct.label ? '（' + ct.label + '）' : '') });
  } else {
    gates.push({ id: 'city', status: 'FLAG', note: '岗位未写城市，按默认档计分' });
  }

  // 3) 薪资下限
  var sal = parseSalary(job.salary);
  var minK = (profile.preferences.salary && profile.preferences.salary.min_monthly_k) || 0;
  if (sal) {
    var passSal = sal.max >= minK;
    // 薪资是「期望」不是硬门槛：低于期望仍参与评分，但会被降档（见 scoreJob）
    gates.push({ id: 'salary', status: passSal ? 'PASS' : 'LOW', note: '薪资 ' + job.salary + '（折算月薪 ' + sal.min + '-' + sal.max + 'k），期望下限 ' + minK + 'k' });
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

  // 学历/年龄/语言这类要求由硬门禁负责，不该算进"技能覆盖"的分母
  function isNonSkill(item) {
    return /学历|本科|硕士|博士|大专|全日制|岁以下|周岁|英语|外语|母语/.test(String(item));
  }

  var matched = [], missed = [], skipped = [], hitWeight = 0, totalWeight = 0;
  must.forEach(function (item) {
    if (isNonSkill(item)) { skipped.push(item); return; }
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
  var counted = must.length - skipped.length;
  if (!counted) score = titleHit ? 65 : 25;   // 没有可评的技能项，只看标题

  return { score: score, matched: matched, missed: missed, skipped: skipped, titleHit: titleHit };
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
  // 入口统一清洗标题（平台卡片会把城市/薪资/学历拼进标题）
  job = Object.assign({}, job, { title: cleanTitle(job.title) });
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

  // 薪资门禁结果提前取出：后面降档与缺口说明都要用（之前放在后面导致 var 提升取到 undefined）
  var salGate = gates.filter(function (g) { return g.id === 'salary'; })[0];

  var sk = skillScore(profile, job);
  var ex = experienceScore(profile, job);
  var rf = roleFamilyScore(profile, job);
  var ca = careerScore(profile, job);
  var lo = cityTier(profile, job.city);
  var cu = cultureScore(profile, job);

  var dims = {
    skill: sk.score, experience: ex.score, roleFamily: rf.score, career: ca.score,
    location: lo.tier, culture: cu.score,
  };
  var total = Math.round(
    dims.skill * WEIGHTS.skill + dims.experience * WEIGHTS.experience +
    dims.roleFamily * WEIGHTS.roleFamily + dims.career * WEIGHTS.career +
    dims.location * WEIGHTS.location + dims.culture * WEIGHTS.culture
  );

  var strengths = [];
  var mustCounted = (job.must || []).length - (sk.skipped || []).length;
  if (sk.matched.length) strengths.push('技能命中 ' + sk.matched.length + '/' + mustCounted + '：' + sk.matched.map(function (m) { return m.skill; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join('、'));
  if (rf.family) strengths.push('岗位族匹配：' + rf.family);
  if (ca.titleHit) strengths.push('目标职级命中：' + ca.titleHit);
  if (lo.tier >= 85) strengths.push('城市偏好命中：' + lo.label);
  if (ex.requiredYears && ex.haveYears >= ex.requiredYears) strengths.push('年限满足（要求 ' + ex.requiredYears + ' 年，本人 ' + ex.haveYears + ' 年）');

  var gaps = [];
  if (sk.missed.length) gaps.push('未覆盖要求：' + sk.missed.slice(0, 4).join('；'));
  if (rf.downgraded) gaps.push('职级可能下沉：' + rf.downgraded);
  if (ca.drainer) gaps.push('命中消耗项：' + ca.drainer);
  if (ex.requiredYears && ex.haveYears < ex.requiredYears) gaps.push('年限不足（要求 ' + ex.requiredYears + ' 年，本人 ' + ex.haveYears + ' 年）');
  if (salGate && salGate.status === 'LOW') gaps.push('薪资低于期望：' + salGate.note + '（可谈则仍值得接触）');

  var flagged = gates.filter(function (g) { return g.status === 'FLAG'; }).map(function (g) { return g.note; });

  // 薪资低于期望 → 阶梯扣分（不做一刀切封顶）
  // 一刀切会让"90k 的好岗位"和"20k 的垃圾"同分，排序信息全丢；
  // 阶梯扣分既保住排序，又能让严重低于期望的岗位自然沉底。
  if (salGate && salGate.status === 'LOW') {
    var minK2 = (profile.preferences.salary && profile.preferences.salary.min_monthly_k) || 0;
    var salObj = parseSalary(job.salary);
    if (minK2 > 0 && salObj) {
      var midK = (salObj.min + salObj.max) / 2;
      var ratio = Math.min(1, midK / minK2);
      var penalty = Math.min(45, Math.round((1 - ratio) * 60));
      total = Math.max(0, total - penalty);
    }
  }

  // 异地封顶：城市偏好分低于 60 时，即使总分够也不给"强烈推荐"（异地成本是真实约束）
  var verdict = verdictOf(total);
  if (dims.location < 60 && verdict === '强烈推荐') verdict = '可以投递';
  // 薪资低于期望时不给"强烈推荐"（再好也是将就）
  if (salGate && salGate.status === 'LOW' && verdict === '强烈推荐') verdict = '可以投递';

  return {
    job: job.title, company: job.company || '',
    gates: gates, dims: dims, total: total, verdict: verdict,
    strengths: strengths, gaps: gaps, flags: flagged,
    reasons: [
      '技能 ' + dims.skill + '×28%',
      '经验 ' + dims.experience + '×22%',
      '岗位族 ' + dims.roleFamily + '×15%',
      '职业方向 ' + dims.career + '×20%',
      '城市 ' + dims.location + '×10%',
      '环境 ' + dims.culture + '×5%',
    ],
  };
}

module.exports = { scoreJob: scoreJob, cleanTitle: cleanTitle, guessCity: guessCity, parseSalary: parseSalary, parseRequiredYears: parseRequiredYears, cityTier: cityTier, verdictOf: verdictOf, WEIGHTS: WEIGHTS };
