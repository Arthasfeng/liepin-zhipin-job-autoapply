/**
 * 实验配置拉取 (2026-10-16)
 *
 * 服务端 `/api/experiment` 下发当前的"节奏实验"(id + params), 客户端启动时拉取:
 *   1) 覆盖 antiFraud 参数（= 服务端部署的"测试点"）
 *   2) 每次风控上报带 experiment_id（供服务端按实验分组对比效果）
 *
 * 容错: 拉取失败 → 用本地缓存 → 再用默认参数, 实验 id 记 'default'。
 *       （遵守"服务端不通也能跑、数据不丢"的既有保证）
 *
 * 用法:
 *   const experiment = require('./risk/experiment');
 *   await experiment.load();              // main() 启动时调用一次
 *   experiment.applyTo(APP_CONFIG.antiFraud);  // 覆盖节奏参数
 *   experiment.currentId();               // 上报打标签
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');

const SERVER_URL = process.env.JOB_BOARD_URL || 'https://data.organicomm.com';
const CACHE_FILE = path.join(os.homedir(), 'Library', 'Application Support', 'auto-apply', 'experiment.json');

// 允许纳入实验覆盖的参数键（白名单, 避免服务端误传字段污染其它配置）
const EXPERIMENT_KEYS = ['minCardGap', 'maxCardGap', 'longPauseChance', 'longPauseMin', 'longPauseMax',
  'slowedDelay', 'consecutiveSlowdown', 'pauseThreshold', 'pauseDuration', 'dailyApplyCap'];

let _cur = { id: 'default', params: {}, perAccount: {}, fetched_at: '', source: 'default' };

/** 读取本地缓存（上次成功拉取的实验） */
function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (c && c.id) _cur = { id: c.id, params: c.params || {}, perAccount: c.perAccount || {}, fetched_at: c.fetched_at || '', source: 'cache' };
    }
  } catch (e) {}
}

/** 从服务端拉取最新实验配置 */
function fetchLatest() {
  return new Promise((resolve) => {
    try {
      const url = new URL(SERVER_URL + '/api/experiment');
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request(url, { method: 'GET', family: 4, headers: { 'Accept': 'application/json' } }, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            if (j && j.id) {
              _cur = { id: String(j.id), params: j.params || {}, perAccount: j.perAccount || {}, fetched_at: new Date().toISOString(), source: 'server', desc: j.desc || '' };
              try {
                fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
                fs.writeFileSync(CACHE_FILE, JSON.stringify(_cur));
              } catch (e) {}
              console.log('[Experiment] 拉取到实验 ' + _cur.id + (j.desc ? ' (' + j.desc + ')' : '') + ' params=' + JSON.stringify(_cur.params));
            } else {
              console.log('[Experiment] 服务端未配置实验 → 用默认');
            }
          } catch (e) { console.log('[Experiment] 响应解析失败 → 用缓存/默认'); }
          resolve(_cur);
        });
      });
      req.on('error', (e) => { console.log('[Experiment] 拉取失败(' + e.message + ') → 用缓存/默认'); resolve(_cur); });
      req.setTimeout(8000, () => { try { req.destroy(new Error('experiment fetch timeout')); } catch (e) {} });
      req.end();
    } catch (e) { resolve(_cur); }
  });
}

/** 启动时调用: 先用缓存, 再异步拉最新 */
function load() {
  loadCache();
  return fetchLatest();
}

/** 把实验参数覆盖到目标配置对象（只覆盖白名单键）
 *  accountId 可选: 命中 perAccount[accountId] 时用该账号的专属参数覆盖全局值
 *  （数量梯度实验: liepin-a 投 4 个 / liepin-b 投 16 个, 同一天并行对照）
 */
function applyTo(target, accountId) {
  if (!target) return target;
  const p = _cur.params || {};
  Object.keys(p).forEach((k) => {
    if (EXPERIMENT_KEYS.indexOf(k) >= 0 && p[k] !== undefined && p[k] !== null) target[k] = p[k];
  });
  const pa = (_cur.perAccount || {})[accountId];
  if (pa && typeof pa === 'object') {
    Object.keys(pa).forEach((k) => {
      if (EXPERIMENT_KEYS.indexOf(k) >= 0 && pa[k] !== undefined && pa[k] !== null) target[k] = pa[k];
    });
  }
  return target;
}

function currentId() { return _cur.id || 'default'; }
function params() { return _cur.params || {}; }
function perAccount() { return _cur.perAccount || {}; }
function current() { return _cur; }

module.exports = { load, fetchLatest, applyTo, currentId, params, perAccount, current, EXPERIMENT_KEYS };
