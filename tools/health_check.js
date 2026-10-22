#!/usr/bin/env node
// tools/health_check.js — 今日运行健康度快照 (供"是否回滚"数据化判定)
// 用法: node tools/health_check.js [YYYY-MM-DD]   缺省=今天
// 基线(2026-10-21, 修复前): 验证码38 / 退出登录12 / 投递14
const fs = require('fs');
const path = require('path');
const os = require('os');

function fmtDate(d) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}
const day = process.argv[2] || fmtDate(new Date());
const ROOT = path.join(__dirname, '..');
const logFile = path.join(ROOT, 'logs', `run-${day}.log`);
const riskFile = path.join(os.homedir(), '.yuanquan', 'risk-day-state.json');

function count(re) {
  if (!fs.existsSync(logFile)) return 0;
  const t = fs.readFileSync(logFile, 'utf8');
  const m = t.match(re);
  return m ? m.length : 0;
}
const caps = count(/captcha|验证码|拦截|415/g);
const outs = count(/退出登录|登录态丢失|重新登录|掉登录/g);
const dels = count(/已沟通|发简历|投递成功|已投递/g);

console.log(`\n===== ${day} 运行健康度 =====`);
console.log(`投递(已沟通等) : ${dels}`);
console.log(`验证码(captcha等): ${caps}`);
console.log(`退出登录       : ${outs}`);

if (fs.existsSync(riskFile)) {
  try {
    const r = JSON.parse(fs.readFileSync(riskFile, 'utf8'));
    const entries = r[day] || {};
    const accts = Object.keys(entries);
    if (accts.length) {
      console.log(`\n--- 风控停投(今日) ---`);
      for (const a of accts) console.log(`${a}: ${JSON.stringify(entries[a]).slice(0, 120)}`);
    }
  } catch (e) { console.log('风险状态读取失败:', e.message); }
}

console.log(`\n--- 判定(基线 10-21: 验证码38/退出12/投递14) ---`);
const bad = caps >= 30 || outs >= 10;
if (bad) console.log(`⚠ 验证码/退出接近或超过昨天基线 → 建议评估回滚`);
else console.log(`✓ 验证码/退出低于昨天基线 → 修复有效, 暂不回滚`);
