// 验证 recorder 的操作时间戳快照字段（反编译阈值用）
const risk = require('../risk/recorder');
const events = [];
const rec = risk.create({
  record: function (e) { events.push(e); },
  trace: function () {},
});

rec.roundStart({ account: 'liepin-a', platform: 'liepin', gapMs: 11000, concurrency: 2, modes: ['java'] });

// 模拟: 20 次卡片处理(投递), 每次间隔 ~11s(机器人固定节奏)
for (var i = 0; i < 20; i++) {
  rec.tally({ event_type: 'applied' });
  // 手动回拨时间戳(模拟 11s 间隔) —— 直接操作 _ops 不可行, 用真实短间隔代替
}
rec.page();
rec.page();

// 弹一个 L2 信号, 检查快照字段
rec.signal({ level: 'L2', hits: ['captcha'], url: 'https://safe.liepin.com/...?euuid=test' }, {});

const sig = events.filter(function (e) { return e.event_type === 'risk_signal'; })[0];
console.log('=== risk_signal 关键字段 ===');
console.log('level          :', sig.status);
console.log('ops_60s        :', sig.ops_60s, '(应为 22 = 20 card + 2 page)');
console.log('ops_300s       :', sig.ops_300s);
console.log('apply_300s     :', sig.apply_300s, '(应为 20)');
console.log('intervals_ms   :', sig.intervals_ms, '(JSON 数组, 长度应=19 或 20)');
console.log('page           :', sig.page, '(应为 2)');

var iv = JSON.parse(sig.intervals_ms);
console.log('');
console.log('间隔数组长度    :', iv.length, '(相邻操作间隔)');

// 验证 roundEnd 也有 total_ops
var end = rec.roundEnd({});
console.log('=== round_end 关键字段 ===');
console.log('total_ops      :', end.total_ops, '(应为 22)');
console.log('applied        :', end.applied, '(应为 20)');
console.log('applied_per_min:', end.applied_per_min);

// 断言
var pass = true;
function chk(name, cond) { console.log((cond ? '✅' : '❌') + ' ' + name); if (!cond) pass = false; }
chk('signal 带 ops_60s', typeof sig.ops_60s === 'number');
chk('signal 带 ops_300s', typeof sig.ops_300s === 'number');
chk('signal 带 intervals_ms 且可 JSON 解析', Array.isArray(iv) && iv.length > 0);
chk('apply_300s = 20', sig.apply_300s === 20);
chk('round_end 带 total_ops = 22', end.total_ops === 22);
console.log(pass ? '\n全部通过' : '\n有失败');
process.exit(pass ? 0 : 1);
