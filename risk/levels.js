/**
 * 风控分级 + 信号词典 —— 源圈求职自动刷 · 风控层 V1（影子模式）
 * 著作权: 杭州源源圈圈网络科技有限公司
 *
 * 设计原则（用户 2026-10-05 明确）:
 *   风控识别与预防不要关起门来臆想方案 —— 要有"从历史风控规律/经验逐步推导,
 *   越来越得出最佳方案"的软件能力。因此本文件只是**当前认知的快照**:
 *   · 识别器先跑影子模式（只记录、不动手), 用真实数据校准准确率(误报/漏报)
 *   · 分级 = 平台对这一步的**处置力度**, 不是文案的语气
 *   · 规则与假设的增删, 由服务端 knowledge 库周期性回灌（不在这里拍脑袋改）
 *
 * 红线: 永远不触碰 L4 → 一旦判定 L4, 立即停该账号并等人复核。
 */

// ===== 风控等级（按"代价"排序, 不是按文案）=====
const LEVELS = {
  L0: { code: 'L0', name: '正常',           action: '继续',                    selfHeal: true,  alert: false },
  L1: { code: 'L1', name: '频率提示/弹窗',   action: '降速 + 等待, 通常可自愈',  selfHeal: true,  alert: false },
  L2: { code: 'L2', name: '验证码/滑块',     action: '停手, 需人工点一下',       selfHeal: false, alert: true },
  L3: { code: 'L3', name: '会话作废',       action: '停该账号, 需重新登录',      selfHeal: false, alert: true },
  L4: { code: 'L4', name: '账号受限/封禁',   action: '红线: 立即停号, 人工复核',  selfHeal: false, alert: true, stopAccount: true },
};
const ORDER = ['L0', 'L1', 'L2', 'L3', 'L4'];
function maxLevel(a, b) { return ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b; }

// ===== 信号词典: 页面文案 / URL → 等级 =====
// where: 'text'(默认, 页面可见文案) | 'url'(地址栏)
// tag 用于服务端聚合统计（哪类信号在哪个平台、以什么频率出现）
const SIGNALS = [
  // ---- L4 红线（宁可判高, 不可漏; 一旦命中必须停号人工复核）----
  // 正则刻意宽松: "限制/封禁/冻结/禁用" 只要和"账号"出现在同一句里就算命中
  // （2026-10-05 测试连续抓出两个漏洞: "您的账号已被限制登录"、"您的账号存在异常，已被限制"
  //   原先都漏判成 L0。影子模式下误报代价低、漏报代价高, 所以一律放宽。）
  { level: 'L4', tag: 'account_restricted',
    re: /(您的|该|本|此|当前)?(账|帐)号[^\n。;；]{0,12}(限制|封禁|冻结|禁用|禁止|锁定|封停|异常)|(限制|封禁|冻结|禁用|禁止|锁定|封停)[^\n。;；]{0,8}(账|帐)号|异常(访问|行为|操作|登录|使用|请求)|涉嫌违规|因违反[^\n。;；]{0,12}(规定|协议|规则)|永久(限制|封禁|冻结|禁止)|封号|(限制|封禁|冻结|禁用|禁止|锁定)[^\n。;；，,]{0,6}登录/i },
  // 临时锁（有倒计时, 可等待自愈）—— 2026-10-09 实测猎聘命中页:
  //   URL safe.liepin.com/v/intercept/blankpage?euuid=…
  //   文案「账号行为异常 / 您的账号存在异常访问行为，…已暂时禁止访问！/ 解锁剩余时间 01:52:57」
  //   原词典「限制|封禁|冻结|禁用」一个词都没撞上 → 漏报成 L0。
  { level: 'L4', tag: 'temp_lock',
    re: /解锁剩余时间|(暂时|临时)(禁止|限制|锁定|封停)/i },
  { level: 'L4', tag: 'account_restricted_url',
    where: 'url', re: /(account|user)?(blocked|banned|frozen|restricted|punish)/i },
  { level: 'L4', tag: 'intercept_url',
    where: 'url', re: /(intercept|blankpage)[\/?_]/i },

  // ---- L3 会话作废 ----
  { level: 'L3', tag: 'session_invalid',
    re: /(登录|登陆)(状态|信息)?(已)?(失效|过期|超时)|请(重新)?(登录|登陆)|您(还)?未登录|登录后(可)?继续|重新登录后/i },

  // ---- L2 验证码 / 滑块（需人工介入）----
  { level: 'L2', tag: 'captcha',
    re: /(安全)?验证码|图形验证|滑动验证|拖动滑块|请完成验证|请先验证|滑块验证|行为验证|人机验证|安全验证|智能验证/i },
  { level: 'L2', tag: 'captcha_url',
    where: 'url', re: /captcha|verify|security[-_]?check|geetest|nc_1_n1z|slide|challenge/i },

  // ---- L1 频率提示 / 临时受限（通常自愈）----
  { level: 'L1', tag: 'rate_limit',
    re: /操作(过于)?频繁|访问(过于)?频繁|请求(过于)?频繁|请稍后(再试|重试)|慢一点|节奏(过快|太快)|今日(沟通|投递|查看|打招呼)(次数)?(已达|上限)|(次数|数量)已达上限|超出(今日)?上限/i },
  { level: 'L1', tag: 'transient_error',
    re: /系统繁忙|服务器繁忙|网络异常|加载失败,?请重试|服务(暂时)?不可用/i },
];

/**
 * 对一段页面文本 + URL 分级
 * @returns {{level:string, hits:string[]}} hits 为命中的 tag 列表（去重）
 */
function classify(text, url) {
  const t = String(text || '');
  const u = String(url || '');
  let level = 'L0';
  const hits = [];
  for (const s of SIGNALS) {
    let hit = false;
    try { hit = (s.where === 'url' ? s.re.test(u) : s.re.test(t)); } catch (e) { hit = false; }
    if (!hit) continue;
    if (hits.indexOf(s.tag) < 0) hits.push(s.tag);
    level = maxLevel(level, s.level);
  }
  return { level, hits };
}

module.exports = { LEVELS, ORDER, SIGNALS, classify, maxLevel };
