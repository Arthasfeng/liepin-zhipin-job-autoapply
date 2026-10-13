// 验证 cycle 的"解锁→被定性"周期累计投递计数 + 历史归档
process.env.CYCLE_STATE_FILE = '/tmp/test-cycle-state-' + process.pid + '.json';
const fs = require('fs');
try { fs.unlinkSync(process.env.CYCLE_STATE_FILE); } catch (e) {}

const cycle = require('../risk/cycle');

// 周期1: 投递 3 次 → 被定性
cycle.applied('liepin-a');
cycle.applied('liepin-a');
cycle.applied('liepin-a');
var b1 = cycle.blocked('liepin-a');
console.log('周期1 blocked:', JSON.stringify(b1), '(cycle_applied 应为 3)');

// 周期2: 解锁后投 5 次 → 被定性 (第一次 applied 应触发归档周期1 + 新周期)
cycle.applied('liepin-a');
cycle.applied('liepin-a');
cycle.applied('liepin-a');
cycle.applied('liepin-a');
cycle.applied('liepin-a');
var b2 = cycle.blocked('liepin-a');
console.log('周期2 blocked:', JSON.stringify(b2), '(cycle_applied 应为 5)');

var st = cycle.get('liepin-a');
console.log('history:', JSON.stringify(st.history));

var pass = true;
function chk(n, c) { console.log((c ? '✅' : '❌') + ' ' + n); if (!c) pass = false; }
chk('周期1 累计投递 = 3', b1 && b1.cycle_applied === 3);
chk('周期2 累计投递 = 5', b2 && b2.cycle_applied === 5);
chk('history 有 2 个周期', st && st.history && st.history.length === 2);
chk('history[0].applied = 3', st && st.history && st.history[0].applied === 3);
chk('history[1].applied = 5', st && st.history && st.history[1].applied === 5);

// 边界: 被定性后没投递就再 blocked, 不应产生空周期
cycle.blocked('liepin-a');
cycle.blocked('liepin-a');
var st2 = cycle.get('liepin-a');
chk('连续 blocked 不产生空周期', st2.history.length === 2);

console.log(pass ? '\n全部通过' : '\n有失败');
process.exit(pass ? 0 : 1);
