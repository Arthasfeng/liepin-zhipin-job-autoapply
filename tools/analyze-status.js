const fs = require('fs');
const data = JSON.parse(fs.readFileSync('/volume2/web/job-board/data/events.json', 'utf8'));
const events = data.events || [];

// 按 UTC+8 日期统计: applied 数 + status 值分布 (看 status 空从哪天开始)
const byDay = {};
events.forEach(e => {
  const t = new Date(Date.parse(e.ts) + 8 * 3600 * 1000);
  const d = t.toISOString().slice(0, 10);
  if (d < '2026-09-10') return; // 只看最近
  if (!byDay[d]) byDay[d] = { applied: 0, scanned: 0, statusCount: {} };
  if (e.event_type === 'applied') byDay[d].applied++;
  else byDay[d].scanned++;
  const s = e.status || '(空)';
  byDay[d].statusCount[s] = (byDay[d].statusCount[s] || 0) + 1;
});

console.log('=== 最近每日: 投递数 + status 分布 ===');
Object.keys(byDay).sort().forEach(d => {
  const x = byDay[d];
  const sc = Object.keys(x.statusCount).map(k => `${k}:${x.statusCount[k]}`).join(' ');
  console.log(`${d}: 成${x.applied} 扫${x.scanned} | ${sc}`);
});

// 按平台分今天的
const todayStart = Date.parse('2026-09-21T16:00:00Z');
const today = events.filter(e => Date.parse(e.ts) >= todayStart);
const byPlat = {};
today.forEach(e => { byPlat[e.platform] = (byPlat[e.platform] || 0) + 1; });
console.log('\n今天按平台:', JSON.stringify(byPlat));
