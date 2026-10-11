/**
 * 当日停投（Day-Stop）—— 风控策略 RULE-1（2026-10-09 用户指定）
 *
 * 规则:
 *   A) 该账号当日成功投递 >= 日预算  → 当天停投
 *   B) 平台侧出现拦截（每日上限/冻结/账号行为异常…）→ 立即停投（不等预算）
 *   生效: 当天 23:59 前不再启动该账号（新一轮启动时就跳过, 连浏览器都不开）
 *
 * 为什么必须落盘: 托盘每轮 spawn 新 node 进程, 内存态必丢;
 *   且历史日统计写在 /tmp（重启即丢）—— 本模块状态落 ~/.yuanquan/。
 *
 * 设计约束（与风控层一致）:
 *   · 只做"降低风险"的动作（停号是单向安全的, 不可能让风险变差）
 *   · 任何异常都不抛出（旁路设计, 绝不能影响投递主流程）
 *   · 模式可切: RISK_POLICY_MODE = off | shadow | enforce（默认 enforce）
 *
 * 用法:
 *   const daystop = require('./risk/daystop');
 *   if (daystop.isStopped(acct.id)) return;                    // 启动时跳过
 *   daystop.bumpApplied(acct.id, 1, acct);                      // 成功投递时计量
 *   daystop.stop(acct.id, 'platform_pause: 每日沟通上限', acct); // 平台拦截时停投
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_DIR = path.join(os.homedir(), '.yuanquan');
// 测试可用 DAYSTOP_STATE_FILE 覆盖, 避免污染真实状态
const STATE_FILE = process.env.DAYSTOP_STATE_FILE || path.join(STATE_DIR, 'risk-day-state.json');
const KEEP_DAYS = 7;

// 平台日预算（RULE-5）：Boss = 150（用户指定）；liepin = 60（保守起步, 待数据校准）
const DAILY_BUDGET = { boss: 150, liepin: 60, default: 60 };

function budgetFor(acct) {
  if (acct && typeof acct.dailyBudget === 'number' && acct.dailyBudget > 0) return acct.dailyBudget;
  const p = String((acct && acct.platform) || '').toLowerCase();
  if (p === 'boss' || p === 'zhipin') return DAILY_BUDGET.boss;
  if (p === 'liepin') return DAILY_BUDGET.liepin;
  return DAILY_BUDGET.default;
}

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
    // 读坏不抛, 但必须吵——静默会让"预算失控"无法察觉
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
      applied: 0, scanned: 0, budget: budgetFor(acct || {}),
      stopped: false, stopReason: '', stopTs: '',
    };
  }
  const e = all[day][accountId];
  // 账号/平台信息可能事后补全（先回填, 避免空字段）
  if (acct && !e.name && acct.name) e.name = acct.name;
  if (acct && !e.platform && acct.platform) e.platform = acct.platform;
  if (acct && acct.dailyBudget) e.budget = budgetFor(acct);
  return e;
}

/** 当天该账号是否已停投（启动时用它跳过, 连浏览器都不开） */
function isStopped(accountId, now) {
  if (!active() || !enforcing()) return false;
  try {
    const all = load();
    const e = (all[ymd(now)] || {})[accountId];
    return !!(e && e.stopped);
  } catch (e) { return false; }
}

/** 查询状态（日志/UI 用, 不参与判断） */
function getState(accountId, now) {
  try {
    const all = load();
    return (all[ymd(now)] || {})[accountId] || null;
  } catch (e) { return null; }
}

/** 平台拦截 → 立即停投（触发 B） */
function stop(accountId, reason, acct, now) {
  if (!active()) return { stopped: false, reason: 'mode_off' };
  try {
    const all = load();
    const e = entry(all, ymd(now), accountId, acct);
    if (e.stopped) return { stopped: true, alreadyStopped: true, reason: e.stopReason };
    e.stopped = true;
    e.stopReason = String(reason || 'unspecified');
    e.stopTs = new Date().toISOString();
    save(all);
    return { stopped: true, justStopped: true, reason: e.stopReason, applied: e.applied, budget: e.budget };
  } catch (err) {
    return { stopped: false, error: String((err && err.message) || err) };
  }
}

/** 成功投递计量（触发 A：达预算即停投） */
function bumpApplied(accountId, n, acct, now) {
  if (!active()) return { stopped: false, applied: 0, budget: 0, mode: mode() };
  try {
    const all = load();
    const e = entry(all, ymd(now), accountId, acct);
    e.applied += (n || 1);
    let justStopped = false;
    if (!e.stopped && e.budget > 0 && e.applied >= e.budget) {
      if (enforcing()) {
        e.stopped = true;
        e.stopReason = 'daily_budget_reached(' + e.applied + '/' + e.budget + ')';
        e.stopTs = new Date().toISOString();
        justStopped = true;
      } else {
        justStopped = true;   // shadow 模式: 仍然上报"本应停投", 由调用方记录/告警
      }
    }
    save(all);
    return { applied: e.applied, budget: e.budget, stopped: e.stopped, justStopped: justStopped, shadow: !enforcing() };
  } catch (err) {
    return { stopped: false, applied: 0, budget: 0, error: String((err && err.message) || err) };
  }
}

/** 同日/跨日边界: 清理非今天的旧状态（启动时调用, 保持文件干净） */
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
      all[day][accountId].applied = 0;
    }
    save(all);
    return true;
  } catch (e) { return false; }
}

module.exports = {
  DAILY_BUDGET, budgetFor, mode, active, enforcing,
  todayKey: ymd,
  isStopped, getState, stop, bumpApplied, prune, reset,
  STATE_FILE,
};
