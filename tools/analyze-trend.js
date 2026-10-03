const fs = require('fs');
const data = JSON.parse(fs.readFileSync('/volume2/web/job-board/data/events.json', 'utf8'));
const events = data.events || [];

// 按 UTC+8 日期分组统计最近 8 天
const byDay = {};
events.forEach(e => {
  const t = new Date(Date.parse(e.ts) + 8 * 3600 * 1000); // UTC+8
  const d = t.toISOString().slice(0, 10);
  if (!byDay[d]) byDay[d] = { scanned: 0, applied: 0 };
  if (e.event_type === 'applied') byDay[d].applied++;
  else byDay[d].scanned++;
});

console.log('=== 最近8天 (UTC+8) 投递趋势 ===');
Object.keys(byDay).sort().forEach(d => {
  const x = byDay[d];
  const tot = x.scanned + x.applied;
  console.log(`${d}: 扫${x.scanned} 成${x.applied} 率${tot ? Math.round(x.applied / tot * 100) : 0}%`);
});

// 最后一次 applied (成功投递) 时间
const applied = events.filter(e => e.event_type === 'applied');
if (applied.length) {
  const last = applied.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0];
  console.log('\n最后一次成功投递:', last.ts, '|', last.account, '|', last.job_title);
} else {
  console.log('\n全库无任何 applied 事件');
}

// 今天 scanned 的 job_title 样本 (看是否全是"继续聊"职位)
const todayStart = Date.parse('2026-09-21T16:00:00Z');
const todayScanned = events.filter(e => Date.parse(e.ts) >= todayStart && e.event_type === 'scanned');
console.log('\n今天 scanned 职位样本 (前15):');
todayScanned.slice(0, 15).forEach(e => console.log('  -', (e.job_title || '(空)').slice(0, 40), '|', e.account));

// 今天的 status 值 (用真实值, 不合并空)
const statusRaw = {};
todayScanned.forEach(e => { const s = JSON.stringify(e.status); statusRaw[s] = (statusRaw[s] || 0) + 1; });
console.log('\n今天 scanned 的 status 原始值枚举:', JSON.stringify(statusRaw));
