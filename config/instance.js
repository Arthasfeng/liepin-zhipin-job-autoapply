/**
 * 实例隔离配置（2026-10-28 新增，v2 开发专用）
 *
 * 目的：同一台机器上可以同时存在「生产版」与「开发版」两套运行时，
 * 互不抢占 Chrome 端口、账号锁、状态文件、数据目录。
 *
 * 判定规则（确定性，不依赖记得设环境变量）：
 *   1. 显式 process.env.YUANQUAN_INSTANCE === 'v2'
 *   2. 或代码根目录路径包含 'auto-apply-v2'
 *
 * 隔离清单：
 *   main            v2
 *   ~/.yuanquan     ~/.yuanquan-v2
 *   /tmp/auto-apply-*   /tmp/auto-apply-v2-*
 *   logs/           logs-v2/
 *   9222+           9322+
 */
var path = require('path');
var os = require('os');

var ROOT = path.join(__dirname, '..');
var IS_V2 = process.env.YUANQUAN_INSTANCE === 'v2' || /auto-apply-v2/.test(ROOT);
var SFX = IS_V2 ? '-v2' : '';

function tmp(name) { return '/tmp/auto-apply' + (SFX ? '-v2' : '') + (name || ''); }

var PORT_MAP = IS_V2
  ? { 'liepin-a': 9322, 'boss-a': 9323, 'liepin-b': 9324, 'boss-b': 9325 }
  : { 'liepin-a': 9222, 'boss-a': 9223, 'liepin-b': 9224, 'boss-b': 9225 };

module.exports = {
  IS_V2: IS_V2,
  SUFFIX: SFX,
  ROOT: ROOT,

  /** 数据目录：账号、定时、统计等持久数据 */
  DATA_DIR: process.env.YUANQUAN_HOME || path.join(os.homedir(), '.yuanquan' + SFX),
  /** 运行日志目录 */
  LOG_DIR: path.join(ROOT, 'logs' + SFX),
  /** /tmp 下的一次性文件前缀 */
  tmp: tmp,
  HEARTBEAT_FILE: tmp('-heartbeat.json'),
  STATUS_FILE: tmp('-status.json'),
  STATE_DIR: tmp('-state'),
  LOCK_DIR: tmp('-locks'),
  DAILY_STATS_FILE: tmp('-daily-stats.json'),
  CHROME_DATA_DIR: tmp('-chrome'),

  PORT_MAP: PORT_MAP,
  PORT_BASE: IS_V2 ? 9322 : 9222,
  /** 账号 → 端口。v2 用独立段，main 保持原逻辑（固定映射优先） */
  accountPort: function (acctId, index) {
    if (PORT_MAP && PORT_MAP[acctId]) return PORT_MAP[acctId];
    return (IS_V2 ? 9322 : 9222) + index;
  },
};
