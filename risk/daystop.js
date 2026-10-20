/**
 * 当日停投（Day-Stop）—— 风控策略（2026-10-09 用户指定，2026-10-11 修订）
 *
 * 规则（修订后）:
 *   · 唯一触发 = 平台侧「拦截」被检测到（不是自设数量预算）
 *       - zhipin(Boss直聘): 「每日沟通上限」冻结提示
 *       - liepin(猎聘): 「账号行为异常/暂时禁止访问/锁号」等（待接信号路径）
 *   · 触发后: 当天 23:59 前不再启动该账号（下一轮启动直接跳过, 连浏览器都不开）
 *
 * 为什么必须落盘: 托盘每轮 spawn 新 node 进程, 内存态必丢。
 *
 * 设计约束（与风控层一致）:
 *   · 只做"降低风险"的动作（停号是单向安全的, 不可能让风险变差）
 *   · 任何异常都不抛出（旁路设计, 绝不能影响投递主流程）
 *   · 模式可切: RISK_POLICY_MODE = off | shadow | enforce（默认 enforce）
 *
 * 用法:
 *   const daystop = require('./risk/daystop');
 *   if (daystop.isStopped(acct.id)) return;             // 启动时跳过
 *   daystop.stop(acct.id, '平台拦截原因', acct);          // 检测到拦截时停投
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_DIR = path.join(os.homedir(), '.yuanquan');
// 测试可用 DAYSTOP_STATE_FILE 覆盖, 避免污染真实状态
const STATE_FILE = process.env.DAYSTOP_STATE_FILE || path.join(STATE_DIR, 'risk-day-state.json');
const KEEP_DAYS = 7;

function mode() { return String(process.env.RISK_POLICY_MODE || 'enforce').toLowerCase(); }
function active() { return mode() !== 'off'; }        // off = 完全不动作
function enforcing() { return mode() === 'enforce'; } // shadow = 只记录不动手

function ymd(d) {
  const x = d || new Date();
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
}

function load() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return (j && typeof j === 'object') ? j : {};
  } catch (e) {
    // 读坏不抛, 但必须吵——静默会让"停投失效"无法察觉
    try { console.error('[daystop] 状态文件读取失败(按空处理): ' + e.message); } catch (e2) {}
    return {};
  }
}

function save(all) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const keys = Object.keys(all).sort();
    while (keys.length > KEEP_DAYS) { delete all[keys.shift()]; }   // 只留最近 7 天
    const tmp = STATE_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
    fs.renameSync(tmp, STATE_FILE);                                  // 原子写
    return true;
  } catch (e) {
    try { console.error('[daystop] 状态写入失败: ' + e.message); } catch (e2) {}
    return false;
  }
}

function entry(all, day, accountId, acct) {
  if (!all[day]) all[day] = {};
  if (!all[day][accountId]) {
    all[day][accountId] = {
      name: (acct && acct.name) || '', platform: (acct && acct.platform) || '',
      stopped: false, stopReason: '', stopTs: '', stopUntil: '', applied: 0,
    };
  }
  const e = all[day][accountId];
  // 账号/平台信息可能事后补全（先回填, 避免空字段）
  if (acct && !e.name && acct.name) e.name = acct.name;
  if (acct && !e.platform && acct.platform) e.platform = acct.platform;
  return e;
}

/** 该账号当前是否在停投期（启动时用它跳过, 连浏览器都不开） */
function isStopped(accountId, now) {
  if (!active() || !enforcing()) return false;
  try {
    const all = load();
    const e = (all[ymd(now)] || {})[accountId];
    if (!e || !e.stopped) return false;
    // 冷却制（2026-10-20）: stopUntil 到期即自动放行
    //   —— 原先是"当天封停", 导致用户上午手动解锁后 11:00/13:30/17:00 三个窗口全被跳过,
    //      解锁白费, 次日又撞墙, 天天循环 L4。
    if (e.stopUntil) {
      const t = Date.parse(e.stopUntil);
      if (!isNaN(t)) {
        const cur = (now instanceof Date) ? now.getTime() : (typeof now === 'number' ? now : Date.now());
        return cur < t;
      }
    }
    return true;   // 无 stopUntil = 老式"当天封停"（如 daily_cap 投满, 应当天为止）
  } catch (e) { return false; }
}

/** 停投剩余分钟（日志/告警用, 不参与判断） */
function remainingMin(accountId, now) {
  try {
    const all = load();
    const e = (all[ymd(now)] || {})[accountId];
    if (!e || !e.stopped || !e.stopUntil) return null;
    const t = Date.parse(e.stopUntil);
    if (isNaN(t)) return null;
    const ms = t - Date.now();
    return ms > 0 ? Math.ceil(ms / 60000) : 0;
  } catch (e) { return null; }
}

/** 查询状态（日志/UI 用, 不参与判断） */
function getState(accountId, now) {
  try {
    const all = load();
    return (all[ymd(now)] || {})[accountId] || null;
  } catch (e) { return null; }
}

/**
 * 平台拦截 → 停投
 * opts.cooldownMin > 0 → 只停 N 分钟（到期自动重试, 用来吃掉用户的人工解锁）
 * opts.cooldownMin = 0 → 停到当天结束（daily_cap 投满用这个）
 */
function stop(accountId, reason, acct, now, opts) {
  if (!active()) return { stopped: false, reason: 'mode_off' };
  try {
    const all = load();
    const e = entry(all, ymd(now), accountId, acct);
    const cd = (opts && opts.cooldownMin !== undefined) ? Number(opts.cooldownMin) : Number(process.env.DAYSTOP_COOLDOWN_MIN || 0);
    const wasStopped = !!e.stopped;
    e.stopped = true;
    e.stopReason = String(reason || 'unspecified');
    e.stopTs = new Date().toISOString();
    if (cd > 0) {
      const base = (now instanceof Date ? now.getTime() : Date.now());
      e.stopUntil = new Date(base + cd * 60000).toISOString();
    } else {
      e.stopUntil = '';
    }
    save(all);
    return { stopped: true, justStopped: !wasStopped, alreadyStopped: wasStopped, reason: e.stopReason, stopUntil: e.stopUntil, cooldownMin: cd };
  } catch (err) {
    return { stopped: false, error: String((err && err.message) || err) };
  }
}

/** 清理非今天的旧状态（启动时调用, 保持文件干净） */
function prune(now) {
  try {
    const all = load();
    const today = ymd(now);
    if (!all[today]) all[today] = {};
    Object.keys(all).forEach(function (k) { if (k > today) delete all[k]; });   // 未来时间戳: 时钟异常防呆
    save(all);
    return true;
  } catch (e) { return false; }
}

/** 人工解锁（用户明确要把某账号放回来时用） */
function reset(accountId, now) {
  try {
    const all = load();
    const day = ymd(now);
    if (all[day] && all[day][accountId]) {
      all[day][accountId].stopped = false;
      all[day][accountId].stopReason = 'manual_reset';
      all[day][accountId].stopUntil = '';
    }
    save(all);
    return true;
  } catch (e) { return false; }
}

/** 今日成功投递 +1（用于「每日投递上限」数量梯度实验） */
function addApplied(accountId, acct, now) {
  try {
    const all = load();
    const e = entry(all, ymd(now), accountId, acct);
    e.applied = (Number(e.applied) || 0) + 1;
    save(all);
    return e.applied;
  } catch (err) { return null; }
}

/** 今日已成功投递数 */
function getApplied(accountId, now) {
  try {
    const all = load();
    const e = (all[ymd(now)] || {})[accountId];
    return (e && Number(e.applied)) || 0;
  } catch (e) { return 0; }
}

module.exports = {
  mode, active, enforcing, todayKey: ymd,
  isStopped, remainingMin, getState, stop, prune, reset, addApplied, getApplied,
  STATE_FILE,
};
