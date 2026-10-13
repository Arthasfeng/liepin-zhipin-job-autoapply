/**
 * 解锁周期采集（2026-10-13）—— 反编译"行为风控阈值"的核心特征
 *
 * 用户指出: 单看"弹验证码前 5 分钟频率"不够, 还要看——
 *   "上一次输入验证码(解锁) 到 此次再次弹验证码 之间, 累计投递了多少个"。
 * 这个"解锁→被定性"周期的累计投递数, 就是行为风控阈值的直接线索:
 *   投 3 个就被盯 = 阈值极低(账号已高度怀疑) ; 投 50 个才被盯 = 阈值 50。
 *
 * 为什么独立于 daystop: daystop 是"当天停投"开关; 这是"跨轮累计投递"计数器。
 * 为什么落盘: 托盘每轮 spawn 新 node 进程, 内存态必丢。
 * 设计约束(与风控层一致): 只记录不干预; 任何异常不抛出(旁路, 绝不影响投递)。
 *
 * 用法:
 *   const cycle = require('./risk/cycle');
 *   cycle.applied(acct.id);        // 每次投递成功调用
 *   cycle.blocked(acct.id);        // 被定性(验证码/锁号)时调用, 返回本周期累计投递数
 *   cycle.get(acct.id);            // 查询当前周期 { cycle_applied, cycle_started_at, history }
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_FILE = process.env.CYCLE_STATE_FILE || path.join(os.homedir(), '.yuanquan', 'risk-cycle-state.json');
const MAX_HISTORY = 20;   // 只保留最近 20 个"解锁→被定性"周期

function load() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return (j && typeof j === 'object') ? j : {};
  } catch (e) {
    try { console.error('[cycle] 状态读取失败(按空处理): ' + e.message); } catch (e2) {}
    return {};
  }
}

function save(all) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
    fs.renameSync(tmp, STATE_FILE);   // 原子写
    return true;
  } catch (e) {
    try { console.error('[cycle] 状态写入失败: ' + e.message); } catch (e2) {}
    return false;
  }
}

function newEntry() {
  return { cycle_started_at: '', cycle_applied: 0, was_blocked: false, blocked_at: '', history: [] };
}

function entry(all, accountId) {
  if (!all[accountId]) all[accountId] = newEntry();
  return all[accountId];
}

/**
 * 投递成功: 累计 +1。
 * 若上一周期被定性后首次投递成功 = 解锁恢复, 先把上一周期归档进 history, 再开启新周期。
 */
function applied(accountId) {
  try {
    const all = load();
    const e = entry(all, accountId);
    if (e.was_blocked) {
      // 解锁恢复: 开启新周期(上一周期已在 blocked 时归档)
      e.cycle_started_at = new Date().toISOString();
      e.cycle_applied = 0;
      e.was_blocked = false;
      e.blocked_at = '';
    }
    if (!e.cycle_started_at) e.cycle_started_at = new Date().toISOString();
    e.cycle_applied++;
    save(all);
    return e;
  } catch (err) { return null; }
}

/** 被定性: 归档本周期到 history, 标记 was_blocked, 返回本周期累计投递数(供快照进 risk_signal) */
function blocked(accountId) {
  try {
    const all = load();
    const e = entry(all, accountId);
    if (!e.was_blocked && e.cycle_applied > 0) {
      // 第一次被定性: 归档本周期(解锁→被定性 投了多少个)
      e.history.push({ started_at: e.cycle_started_at, applied: e.cycle_applied, blocked_at: new Date().toISOString() });
      if (e.history.length > MAX_HISTORY) e.history.shift();
    }
    e.was_blocked = true;
    e.blocked_at = new Date().toISOString();
    save(all);
    return { cycle_applied: e.cycle_applied, cycle_started_at: e.cycle_started_at };
  } catch (err) { return null; }
}

/** 查询当前周期状态 */
function get(accountId) {
  try { return (load())[accountId] || null; } catch (e) { return null; }
}

module.exports = { applied, blocked, get, STATE_FILE };
