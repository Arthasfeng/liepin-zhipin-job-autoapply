/**
 * 告警策略模块（2026-10-28 重构）
 *
 * 背景: 旧 watchdog 每 15 分钟巡检, 同类告警冷却仅 30 分钟, 且把"托盘已关闭"这种
 * 持续状态当成瞬时事件反复推送 → 一天最多 48~96 条"托盘已关闭", 零信息增量。
 *
 * 本模块提供:
 *   1) 状态机   — tray: unknown / running / stopped_intentional / stopped_unexpected
 *   2) 主动停止 — intentional-stop.json 标记, 用户主动退出不告警
 *   3) 静默时段 — 默认 22:00-08:00, 仅 P0 可穿透
 *   4) 指纹去重 — 相同内容 24h 内只发一次
 *   5) 日报队列 — P1 异常合并到每天 09:00 一条
 *   6) 一键静音 — muteUntil 写入 alert-state.json, 托盘与 watchdog 共享
 *
 * 存储：logs/alert-state.json（托盘与 watchdog 共用同一份）
 */
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var ROOT = path.join(__dirname, '..');
var LOG_DIR = process.env.AUTO_APPLY_LOG_DIR || path.join(ROOT, 'logs');
// 告警状态/标记要放在**可写目录**：打包成 .app 后 asar 是只读的，
// 写进 ROOT/logs 会静默失败（静音按钮、指纹、状态机全部失效）。
// 优先级：显式 AUTO_APPLY_ALERT_DIR > 测试注入的 LOG_DIR > ~/.yuanquan（托盘与 watchdog 共享）
var ALERT_DIR = process.env.AUTO_APPLY_ALERT_DIR ||
  (process.env.AUTO_APPLY_LOG_DIR || null) ||
  path.join(require('os').homedir(), '.yuanquan');
var STATE = path.join(ALERT_DIR, 'alert-state.json');
var MARKER = path.join(ALERT_DIR, 'intentional-stop.json');
var CONFIG_FILE = path.join(ROOT, 'config', 'notify.local.json');
var CONFIG_FILE_USER = path.join(ALERT_DIR, 'notify.local.json');

function readJSON(f, dflt) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; }
}
function writeJSON(f, o) {
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); } catch (e) {}
}

/** 读取通知配置（缺省值即推荐的降噪配置） */
function config() {
  // 仓库内配置 + 用户目录配置（后者优先：打包后 asar 只读，用户配置放 ~/.yuanquan）
  var c = readJSON(CONFIG_FILE, {}) || {};
  var u = readJSON(CONFIG_FILE_USER, {}) || {};
  var m = Object.assign({}, c, u);
  return {
    wecomWebhook: m.wecomWebhook || process.env.WECOM_WEBHOOK || '',
    quietStart: m.quietStart == null ? 22 : Number(m.quietStart),   // 含
    quietEnd: m.quietEnd == null ? 8 : Number(m.quietEnd),          // 不含
    digestTime: m.digestTime || '09:00',
  };
}

function readState() { return readJSON(STATE, {}) || {}; }
function writeState(s) { writeJSON(STATE, s); }
function updateState(fn) { var s = readState(); fn(s); writeState(s); return s; }

/* ===== 主动停止标记 ===== */
function markIntentionalStop(by) { writeJSON(MARKER, { at: Date.now(), by: by || 'tray' }); }
function clearIntentionalStop() { try { fs.unlinkSync(MARKER); } catch (e) {} }
function readIntentionalStop() { return readJSON(MARKER, null); }

/* ===== 静默时段（支持跨午夜） ===== */
function inQuietHours(cfg) {
  cfg = cfg || config();
  var h = new Date().getHours();
  var s = cfg.quietStart, e = cfg.quietEnd;
  if (s === e) return false;
  if (s < e) return h >= s && h < e;
  return h >= s || h < e;
}

/* ===== 一键静音 ===== */
function isMuted() { var s = readState(); return Date.now() < (s.muteUntil || 0); }
function setMute(hours) {
  var until = hours > 0 ? Date.now() + hours * 3600 * 1000 : 0;
  updateState(function (s) { s.muteUntil = until; });
  return until;
}
function muteUntil() { return readState().muteUntil || 0; }

function fp(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);
}

/**
 * 是否允许发送
 * opts: { key, text, level: 'P0'|'P1'|'P2', cooldownMs }
 * 返回 { ok, reason?, cfg? }
 */
function shouldSend(opts) {
  var cfg = config();
  var now = Date.now();
  if (opts.level === 'P2') return { ok: false, reason: 'P2 只落日志' };
  if (isMuted()) {
    return { ok: false, reason: '已静音到 ' + new Date(muteUntil()).toLocaleString('zh-CN'), cfg: cfg };
  }
  // 静默时段：只有 P0 可穿透
  if (opts.level !== 'P0' && inQuietHours(cfg)) return { ok: false, reason: '静默时段(排队进日报)', cfg: cfg };

  var st = readState();
  var f = fp(opts.text);
  var sent = st.fingerprints || {};
  if (sent[f] && now - sent[f] < 24 * 3600 * 1000) {
    return { ok: false, reason: '24h 内相同内容已发', cfg: cfg };
  }
  var cd = opts.cooldownMs != null ? opts.cooldownMs : 6 * 3600 * 1000;
  var last = (st.cooldowns || {})[opts.key] || 0;
  if (now - last < cd) {
    return { ok: false, reason: '冷却中 还剩 ' + Math.ceil((cd - (now - last)) / 60000) + ' 分钟', cfg: cfg };
  }
  return { ok: true, cfg: cfg };
}

function markSent(opts) {
  updateState(function (s) {
    s.fingerprints = s.fingerprints || {};
    s.fingerprints[fp(opts.text)] = Date.now();
    var cut = Date.now() - 7 * 24 * 3600 * 1000;
    Object.keys(s.fingerprints).forEach(function (k) { if (s.fingerprints[k] < cut) delete s.fingerprints[k]; });
    s.cooldowns = s.cooldowns || {};
    s.cooldowns[opts.key] = Date.now();
  });
}

module.exports = {
  ROOT: ROOT, LOG_DIR: LOG_DIR, ALERT_DIR: ALERT_DIR,
  config: config, readState: readState, writeState: writeState, updateState: updateState,
  markIntentionalStop: markIntentionalStop, clearIntentionalStop: clearIntentionalStop,
  readIntentionalStop: readIntentionalStop,
  inQuietHours: inQuietHours, isMuted: isMuted, setMute: setMute, muteUntil: muteUntil,
  fp: fp, shouldSend: shouldSend, markSent: markSent,
};
