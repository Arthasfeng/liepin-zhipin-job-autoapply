/**
 * 风控观测记录器 —— 影子模式（2026-10-05）
 *
 * 记录三类数据, 交给现有采集通道上传（因而自动继承"服务端不通也不丢数据"的保证）:
 *   1) risk_round_start —— 每轮开始: 节奏参数/并发数/平台/账号（本轮"怎么跑"的现场）
 *   2) risk_signal      —— 每次识别到信号: 级别/命中 tag/现场（何时、什么现象）
 *   3) risk_round_end   —— 每轮结束: 结果统计 + 速率 + 信号汇总（这一轮"跑出什么结果"）
 *
 * 服务端据此做相关性分析: 什么节奏/什么并发/什么速率 与 什么级别的风控 同时出现。
 * 这是"从经验推导最佳策略"的数据基础 —— 不是靠人拍脑袋。
 *
 * 注意: 本轮影子模式下 recorder **不改变任何行为**, 只记录。
 *       后续 policy 阶段才由服务端下发的策略决定"要不要降速/停手"。
 *
 * ── 2026-10-13 新增: 操作时间戳环形缓冲（反编译"像不像真人"阈值）──
 *   反编译目标 = 猎聘行为风控的"单位时间操作量/节奏"阈值（何时正常→验证码）。
 *   单靠轮次粒度的 scanned/applied 总数算不出"弹验证码前几分钟到底多快"。
 *   所以: tally(每张卡处理)/page(每次翻页) 各记一个精确时间戳进环形缓冲,
 *         弹信号时把"信号前 1min/5min 的操作密度 + 最近 20 个操作间隔"快照进该条 signal。
 *   这样"从正常到弹验证码"的转变点就有了现场 —— 频率 + 节奏(固定=机器人/随机=真人)。
 */
const { LEVELS, ORDER, maxLevel } = require('./levels');
const cycle = require('./cycle');
const experiment = require('./experiment');

// 并发安全（2026-10-05 review 修复）: 每账号一个实例（create 工厂）。
// index.js 用 Promise.all 并行跑多账号, 旧实现的模块级单例 _cur 会被并发覆盖——
// A 的 roundStart 被 B 顶掉, A 的 tally/signal/roundEnd 全记到 B 头上, 甚至读到 null。
function create(dep) {
  dep = dep || {};
  const record = (typeof dep.record === 'function') ? dep.record : function () {};
  const trace = (typeof dep.trace === 'function') ? dep.trace : function () {};
  let _cur = null;
  let _ops = [];   // 操作时间戳环形缓冲: [{t:ms, type}], 每轮清空, 上限 200 条

function emit(evt) {
  // 统一走采集通道（platform:'risk' 让服务端能把风控数据与投递数据分开存放/统计，
  // 避免污染"职场经济"的职位与行业口径）
  try {
    record(Object.assign({
      platform: 'risk',
      account: (_cur && _cur.account) || '',
      keyword: (_cur && _cur.keyword) || '',
      experiment_id: experiment.currentId(),   // 服务端按实验分组, 对比不同"节奏"的效果
      ts: new Date().toISOString(),
    }, evt));
  } catch (e) { /* 旁路: 记录失败绝不影响投递 */ }
}

/** 记一个操作时间戳（卡片处理 / 翻页），供反编译节奏阈值用 */
function _pushOp(type) {
  _ops.push({ t: Date.now(), type: type });
  if (_ops.length > 200) _ops.splice(0, _ops.length - 200);
}

/** 快照"当前时刻前 1min/5min 的操作密度 + 最近 20 个操作间隔" */
function _snapshotOps() {
  var now = Date.now();
  var w1 = now - 60 * 1000, w5 = now - 300 * 1000;
  var o1 = 0, o5 = 0, ap5 = 0;
  for (var i = 0; i < _ops.length; i++) {
    var o = _ops[i];
    if (o.t >= w1) o1++;
    if (o.t >= w5) { o5++; if (o.type === 'card:applied') ap5++; }
  }
  var iv = [];
  for (var j = 1; j < _ops.length && j <= 20; j++) iv.push(_ops[j].t - _ops[j - 1].t);
  return { ops_60s: o1, ops_300s: o5, apply_300s: ap5, intervals_ms: iv };
}

/** 每轮开始 */
function roundStart(ctx) {
  ctx = ctx || {};
  _cur = {
    account: ctx.account || '', platform: ctx.platform || '', startedAt: Date.now(),
    gapMs: ctx.gapMs || 0, concurrency: ctx.concurrency || 1, modes: ctx.modes || [],
    signals: {}, maxLevel: 'L0', counts: { scanned: 0, applied: 0, skipped: 0, failed: 0, replied: 0, pages: 0 },
  };
  _ops = [];   // 每轮独立操作流
  emit({
    event_type: 'risk_round_start',
    reason: '轮次开始', account: _cur.account, keyword: (_cur.modes || []).join('/'),
    status: 'start', plat: _cur.platform,
    // 节奏与并发是风控分析的核心变量（同 IP 多账号并发 = 高危, 见用户 2026-10-05 分析）
    gap_ms: _cur.gapMs, concurrency: _cur.concurrency,
  });
  return _cur;
}

/** 记录一个投递结果（由 index.js 的 record 旁路调用, 只做计数） */
function tally(evt) {
  if (!_cur || !evt) return;
  _pushOp('card:' + evt.event_type);   // 每次卡片处理记精确时间戳（反编译节奏阈值）
  const t = evt.event_type;
  if (t === 'applied') _cur.counts.applied++;
  else if (t === 'failed') _cur.counts.failed++;
  else if (t === 'replied') _cur.counts.replied++;
  else if (t === 'scanned') _cur.counts.scanned++;
}

/** 翻页计数 */
function page() { if (_cur) { _cur.counts.pages++; _pushOp('page'); } }

/** 跳过计数（"跳过"也是本轮节奏的一部分, 不能让它显示成 0 —— 会误导相关性分析） */
function skip() { if (_cur) _cur.counts.skipped++; }

/** 记录一次识别结果。影子模式: 只记录 + （L2 以上时才）告警, 不做任何干预 */
function signal(sig, extra) {
  if (!_cur || !sig || !sig.level) return;
  _cur.maxLevel = maxLevel(_cur.maxLevel, sig.level);
  (sig.hits || []).forEach(function (h) { _cur.signals[h] = (_cur.signals[h] || 0) + 1; });
  if (sig.level === 'L0') return;                       // 正常页不产生事件, 避免噪声
  _cur.signals['level:' + sig.level] = (_cur.signals['level:' + sig.level] || 0) + 1;
  var snap = _snapshotOps();                            // 弹信号前的操作节奏快照
  var _cyc = cycle.get(_cur.account);                   // 解锁周期累计投递数
  emit({
    event_type: 'risk_signal',
    status: sig.level,
    plat: _cur.platform,
    reason: (sig.hits || []).join(',') || 'signal',
    risk_level: sig.level, risk_hits: (sig.hits || []).join(','),
    risk_url: String(sig.url || '').slice(0, 200),
    risk_overlays: sig.overlays || 0, risk_iframes: sig.iframes || 0,
    need_manual: LEVELS[sig.level] && LEVELS[sig.level].selfHeal === false,
    detected_at: sig.ts || new Date().toISOString(),
    card_index: (extra && extra.cardIndex) || 0,
    page: (_cur.counts && _cur.counts.pages) || 0,
    // 反编译阈值核心字段: 弹信号前 1min/5min 的操作密度 + 最近 20 个操作间隔(ms)
    ops_60s: snap.ops_60s, ops_300s: snap.ops_300s, apply_300s: snap.apply_300s,
    intervals_ms: JSON.stringify(snap.intervals_ms),
    cycle_applied: (_cyc && _cyc.cycle_applied) || 0,
    cycle_started_at: (_cyc && _cyc.cycle_started_at) || '',
  });
  try { trace('[risk] 识别到 ' + sig.level + ' (' + (sig.hits || []).join(',') + ') ' + (sig.url || '')); } catch (e) {}
}

/** 每轮结束: 输出一条观测（这一轮"怎么跑的 + 跑出什么结果 + 遇到什么风控"）*/
function roundEnd(extra) {
  if (!_cur) return null;
  extra = extra || {};
  const durSec = Math.max(1, Math.round((Date.now() - _cur.startedAt) / 1000));
  const c = _cur.counts;
  const obs = {
    event_type: 'risk_round_end',
    status: _cur.maxLevel,
    plat: _cur.platform,
    reason: '轮次结束',
    account: _cur.account,
    keyword: (_cur.modes || []).join('/'),
    duration_sec: durSec,
    gap_ms: _cur.gapMs,
    concurrency: _cur.concurrency,
    pages: c.pages,
    scanned: c.scanned, applied: c.applied, skipped: c.skipped, failed: c.failed, replied: c.replied,
    scanned_per_min: Math.round(c.scanned / (durSec / 60)),
    applied_per_min: Math.round((c.applied / (durSec / 60)) * 100) / 100,
    risk_max_level: _cur.maxLevel,
    risk_signals: JSON.stringify(_cur.signals),
    risk_signal_total: Object.keys(_cur.signals).filter(function (k) { return k.indexOf('level:') !== 0; }).reduce(function (s, k) { return s + _cur.signals[k]; }, 0),
    // 整轮操作流摘要: 操作总数(卡片处理+翻页) + 本轮到结束时的节奏快照
    total_ops: _ops.length,
    err: extra.error || '',
  };
  emit(obs);
  const done = _cur;
  _cur = null;
  _ops = [];
  return { ...obs, maxLevel: done.maxLevel, signals: done.signals };
}

  return { roundStart, roundEnd, tally, page, skip, signal };
}

module.exports = { create, LEVELS, ORDER, maxLevel };
