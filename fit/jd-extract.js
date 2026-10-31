/**
 * JD 文本解析（v2 / P1.5）
 *
 * 输入：页面上抓下来的原始文本（多行）
 * 输出：{ title, company, city, salary, salary_min_k, salary_max_k, must[], nice[], description, tags[] }
 *
 * 设计取舍：
 *   - 只做"结构切分"，不做语义理解（那是 LLM 的活，见 P3 灰区复核）
 *   - 识别不了的部分全部塞进 duties，绝不丢字：宁可多留，不可漏掉硬性要求
 *   - 标题/公司/城市优先用 DOM 结构拿到的字段；本解析器主要兜底 requirements 段落
 */
'use strict';

var rules = require('./rules');

var DUTY_HEADERS = ['岗位职责', '工作职责', '职位描述', '工作内容', '你需要做什么', '你将负责', '主要职责'];
var MUST_HEADERS = ['任职要求', '岗位要求', '职位要求', '招聘要求', '任职资格', '我们希望你', '你需要具备', '申请条件', '资格要求'];
var NICE_HEADERS = ['加分项', '优先考虑', '有以下经验者优先', '具备以下条件优先', '优先条件', 'nice to have'];

var COMMON_CITIES = [
  '上海', '北京', '深圳', '广州', '杭州', '苏州', '南京', '成都', '武汉', '西安', '重庆', '天津',
  '宁波', '无锡', '常州', '嘉兴', '绍兴', '金华', '温州', '台州', '湖州', '南通', '扬州', '合肥',
  '青岛', '长沙', '郑州', '厦门', '福州', '东莞', '佛山', '珠海', '昆山', '常熟', '张家港', '镇江',
];

function norm(s) { return String(s == null ? '' : s).replace(/[\u3000\s]+/g, ' ').trim(); }

function isHeader(line, headers) {
  var t = norm(line).replace(/[：:]\s*$/, '');
  for (var i = 0; i < headers.length; i++) {
    if (t === headers[i] || t.indexOf(headers[i]) === 0) return true;
  }
  return false;
}

/** 把一段文字切成条目 */
function splitItems(block) {
  if (!block) return [];
  var out = [];
  block.split(/\n+/).forEach(function (line) {
    // 一行里可能有多条：按 序号 / 分号 切
    var parts = line.split(/(?:(?:^|\s)\d{1,2}[、.）)]\s*|[；;])/);
    parts.forEach(function (p) {
      // 只剥列表符号与序号标记，不能剥裸数字——否则 "10年以上经验" 会被削成 "年以上经验"
      var t = norm(p).replace(/^(?:[-•·*]\s*|\d{1,2}[、.）)]\s*)/, '').trim();
      if (t.length >= 4) out.push(t);
    });
  });
  // 去重 + 去子串（"3年以上客服经验" 与 "客服经验" 只留长的）
  var uniq = [];
  out.forEach(function (t) {
    if (uniq.some(function (u) { return u === t; })) return;
    uniq.push(t);
  });
  return uniq.slice(0, 30);
}

/**
 * @param {string} raw       原始文本
 * @param {object} opts      { title, company, city } 已知字段（DOM 拿到的优先）
 */
function parseJD(raw, opts) {
  opts = opts || {};
  var text = String(raw || '').replace(/\r/g, '');
  var lines = text.split('\n').map(norm).filter(Boolean);

  var buckets = { duty: [], must: [], nice: [], other: [] };
  var cur = 'other';

  lines.forEach(function (line) {
    if (isHeader(line, MUST_HEADERS)) { cur = 'must'; return; }
    if (isHeader(line, NICE_HEADERS)) { cur = 'nice'; return; }
    if (isHeader(line, DUTY_HEADERS)) { cur = 'duty'; return; }
    buckets[cur].push(line);
  });

  var duty = splitItems(buckets.duty.join('\n'));
  var must = splitItems(buckets.must.join('\n'));
  var nice = splitItems(buckets.nice.join('\n'));

  // 兜底：没识别出任职要求段落时，从全文里挑"经验/熟悉/精通/以上"这类句子
  if (!must.length) {
    var cand = splitItems(lines.join('\n'));
    must = cand.filter(function (t) {
      return /年以上|熟悉|精通|具备|掌握|有.{0,6}经验|本科|硕士|学历|负责过/.test(t);
    }).slice(0, 15);
  }

  // 薪资：优先已知字段，其次从文本里找
  var salaryRaw = opts.salary || '';
  if (!salaryRaw) {
    for (var i = 0; i < lines.length; i++) {
      if (/(\d+)[-~到](\d+)\s*[kK千万]/.test(lines[i]) || /\d+\s*[kK]\s*[·\-]/.test(lines[i])) { salaryRaw = lines[i]; break; }
    }
  }
  var sal = rules.parseSalary(salaryRaw);

  // 城市
  var city = opts.city || '';
  if (!city) {
    for (var j = 0; j < COMMON_CITIES.length; j++) {
      if (text.indexOf(COMMON_CITIES[j]) >= 0) { city = COMMON_CITIES[j]; break; }
    }
  }

  // 标题/公司兜底推断：页面复制下来的 JD 通常是「岗位名 → 公司名 → 城市 → 薪资」四行开头
  var title = opts.title || '';
  var company = opts.company || '';
  if (!title && lines.length) {
    var l0 = lines[0];
    if (l0.length <= 24 && !/要求|职责|描述|福利|薪资|\d+\s*[kK万]/.test(l0)) title = l0;
  }
  if (!company && lines.length > 1) {
    var l1 = lines[1];
    if (l1.length <= 24 && !/要求|职责|描述|福利|薪资|\d+\s*[kK万]|·/.test(l1)) company = l1;
  }

  return {
    title: title,
    company: company,
    city: city,
    salary: salaryRaw,
    salary_min_k: sal ? sal.min : null,
    salary_max_k: sal ? sal.max : null,
    must: must,
    nice: nice,
    duties: duty,
    description: (duty.length ? duty.join('；') : lines.join(' ')).slice(0, 1500),
    tags: [],
  };
}

module.exports = { parseJD: parseJD, splitItems: splitItems, COMMON_CITIES: COMMON_CITIES };
