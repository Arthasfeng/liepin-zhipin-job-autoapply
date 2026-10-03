const fs = require('fs');
const data = JSON.parse(fs.readFileSync('/volume2/web/job-board/data/events.json', 'utf8'));
const events = data.events || [];

// 今天 UTC+8 (2026-09-22 00:00) = UTC 2026-09-21T16:00:00Z
const todayStart = Date.parse('2026-09-21T16:00:00Z');
const today = events.filter(e => Date.parse(e.ts) >= todayStart);

console.log('今天事件总数:', today.length);

// 按账号分组
const byAcct = {};
today.forEach(e => {
  const a = e.account || 'unknown';
  if (!byAcct[a]) byAcct[a] = { scanned: 0, applied: 0, statuses: {}, jobs: new Set() };
  if (e.event_type === 'applied') byAcct[a].applied++;
  else byAcct[a].scanned++;
  const s = e.status || '(空)';
  byAcct[a].statuses[s] = (byAcct[a].statuses[s] || 0) + 1;
  if (e.job_title) byAcct[a].jobs.add(e.job_title.slice(0, 20));
});

console.log('\n=== 按账号 (扫=scanned 成=applied) ===');
Object.keys(byAcct).forEach(a => {
  const d = byAcct[a];
  const tot = d.scanned + d.applied;
  const rate = tot ? Math.round(d.applied / tot * 100) : 0;
  console.log(`${a}: 扫${d.scanned} 成${d.applied} 率${rate}% 唯一职位${d.jobs.size}`);
  console.log(`   status分布: ${JSON.stringify(d.statuses)}`);
});

// 按小时分布 (UTC+8)
const byHour = {};
today.forEach(e => {
  const h = (new Date(e.ts).getUTCHours() + 8) % 24;
  const k = String(h).padStart(2, '0');
  byHour[k] = (byHour[k] || 0) + 1;
});
console.log('\n=== 按小时 (UTC+8) ===');
Object.keys(byHour).sort().forEach(h => console.log(`  ${h}:00  ${byHour[h]}`));

// 时间范围
if (today.length) {
  const ts = today.map(e => Date.parse(e.ts)).sort((a, b) => a - b);
  console.log('\n时间范围:', new Date(ts[0]).toISOString(), '→', new Date(ts[ts.length - 1]).toISOString());
}

// 全局 status 值枚举 (今天)
const allStatus = {};
today.forEach(e => { const s = e.status || '(空)'; allStatus[s] = (allStatus[s] || 0) + 1; });
console.log('\n今天全部 status 枚举:', JSON.stringify(allStatus, null, 0));
