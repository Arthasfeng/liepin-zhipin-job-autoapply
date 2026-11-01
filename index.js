const ChromeEngine = require('./engine/chrome');
const LiepinFlow = require('./platforms/liepin');
const BossFlow = require('./platforms/boss');
const { CHROME_CONFIG, loadAccounts } = require('./config/accounts');
const jobBoard = require('./jobboard-collector');
const notifier = require('./notifier');
const APP_CONFIG = require('./config/defaults');
const fs = require('fs');
const experiment = require('./risk/experiment');
const INSTANCE = require('./config/instance');

// 风控策略 RULE-1: 当日停投（日预算 + 平台拦截）—— 只做"降低风险"的动作
var daystop = require('./risk/daystop');
var cycle = require('./risk/cycle');

// 看板采集安全包装: 采集失败绝不阻断投递主流程 (旁路设计)
// ★固定端口映射(2026-10-21 修复端口串号): 端口必须绑定账号, 不能用数组下标 9222+i。
//   原因: 账号子集变化(BossA满150被剔除)时下标漂移 → 复用模式连到别的账号的窗口(错站)
//   → 假"登录态失效"、企微误告警、看起来像被平台登出。
var _FIXED_PORT_MAP = INSTANCE.PORT_MAP;
function accountPort(a, i) { return INSTANCE.accountPort(a.id, i); }

function safeRecord(evt) {
  try { jobBoard.record(evt); } catch (e) { /* 静默忽略采集错误 */ }
  // 投递成功额外记一次进度（每张卡的"处理完"由调用方 bumpProgress, 见 _runPages/_runBossPages）
  try { if (evt && evt.event_type === 'applied') bumpProgress('投递成功 ' + (evt.account || '')); } catch (e) {}
}

// ===== 日志与卡死取证（2026-10-03 事故加固）=====
// 背景: 子进程 stdout 被托盘吞进内存管道, 卡死后没有任何现场可查（10/2 那次彻底无法回溯）。
// 现在: log() 同时落盘 + 保留最近 60 行环形缓冲, 崩溃/卡死时倾倒缓冲。
var LOG_DIR = require('path').join(__dirname, 'logs');
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) {}
// 日期一律用本地时区: toISOString() 是 UTC, 凌晨会错位到前一天（2026-10-03 修正）
function ymdLocal(d) { var p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
var LOG_FILE = require('path').join(LOG_DIR, 'run-' + ymdLocal(new Date()) + '.log');
var _ring = [];
function _write(m) {
  var line = '[' + new Date().toISOString() + '] ' + m;
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
  if (_ring.length >= 60) _ring.shift();
  _ring.push(line);
}
function log(m) { console.log('[' + new Date().toLocaleTimeString() + '] ' + m); _write(m); }
function trace(m) { _write(m); }
function dumpRing(reason) {
  // 2026-10-05 修复: 原来用 _write 逐行倾倒, 而 _write 又会往 _ring 里 push,
  // 于是"倾倒的内容"被再次倾倒 → 自我嵌套、日志爆炸(实测涨到 72KB 且层层嵌套)。
  // 现在先快照, 并直接写文件, 绕开环形缓冲。
  var snap = _ring.slice();
  try { fs.appendFileSync(LOG_FILE, '[' + new Date().toISOString() + '] ===== ' + reason + ' — 最近动作回放 (' + snap.length + ' 条) =====\n'); } catch (e) {}
  for (var _i = 0; _i < snap.length; _i++) {
    try { fs.appendFileSync(LOG_FILE, '  | ' + snap[_i] + '\n'); } catch (e) {}
  }
}

// 进度心跳（供卡死自检 + 外部看门狗使用）
// 2026-10-05 修正语义: 进度 = "处理完一张卡"(含跳过/失败), 或"投递成功/切换模式"。
// 真卡死 = 卡片指针不再前进; 而不是"没有成功投递"(整页已处理过是正常现象)。
var HEARTBEAT_FILE = INSTANCE.HEARTBEAT_FILE;
var _lastProgressAt = Date.now();
var _lastProgressWhat = '启动';
function bumpProgress(what) {
  _lastProgressAt = Date.now();
  _lastProgressWhat = what || '';
  try {
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({
      updated: _lastProgressAt, pid: process.pid, what: _lastProgressWhat,
    }));
  } catch (e) {}
}

// ===== 风控层（影子模式, 2026-10-05）=====
// 只识别 + 只记录, 不改变任何投递行为; 数据走同一采集通道（继承"服务端不通也不丢"的保证）。
// 分级/信号词典见 risk/levels.js, 识别器见 risk/detector.js, 观测记录见 risk/recorder.js。
var risk = require('./risk/recorder');

// 启动前扫清残留: 上一轮被强杀后留下的 Chrome 孤儿进程 + profile 陈旧锁,
// 会让本轮继续异常(端口被占/profile 被锁/接到僵尸页)。2026-10-03 加固。
function sweepStaleChrome(profileDir, port) {
  var execSync = require('child_process').execSync;
  var path = require('path');
  var killed = [];
  function killPid(p) {
    if (!p || p === process.pid || p === process.ppid) return;
    try { process.kill(p, 'SIGKILL'); killed.push(p); } catch (e) {}
  }
  try {
    var pids = execSync('lsof -ti :' + port + ' 2>/dev/null', { timeout: 3000 }).toString().trim();
    if (pids) pids.split('\n').forEach(function (x) { killPid(parseInt(x, 10)); });
  } catch (e) {}
  try {
    var base = path.basename(String(profileDir || ''));
    if (base) {
      var out = execSync("ps -eo pid=,command= | grep -- '--user-data-dir=' | grep -- '" + base + "' | grep -v grep 2>/dev/null || true", { timeout: 3000 }).toString().trim();
      if (out) out.split('\n').forEach(function (line) { killPid(parseInt(String(line).trim().split(/\s+/)[0], 10)); });
    }
  } catch (e) {}
  try {
    ['SingletonLock', 'SingletonSocket', 'SingletonCookie'].forEach(function (f) {
      try { fs.unlinkSync(path.join(profileDir, f)); } catch (e) {}
    });
  } catch (e) {}
  return killed;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 拟人化卡间间隔: 随机 min~max, 小概率追加长停顿
// 目的: 打乱"固定节奏"机器特征 (猎聘风控识别 ~2.6s 规律间隔 → 验证码)
// 参数可由服务端实验下发覆盖 (minCardGap/maxCardGap/longPauseChance/...)
function cardGap(af) {
  af = af || {};
  var lo = af.minCardGap || 2000;
  var hi = af.maxCardGap || lo * 3;
  if (hi < lo) hi = lo;
  var g = lo + Math.random() * (hi - lo);
  if (Math.random() < (af.longPauseChance || 0)) {
    var lp = af.longPauseMin || 8000, lpm = af.longPauseMax || 20000;
    g += lp + Math.random() * (lpm - lp);
  }
  return Math.round(g);
}

// 状态报告 — 每个 Runner 定期写入
var STATUS_FILE = INSTANCE.STATUS_FILE;
function reportStatus(acct, data) {
  try {
    var all = {};
    try { all = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch(e) {}
    all[acct.id] = Object.assign({ name: acct.name, platform: acct.platform, time: Date.now() }, data);
    fs.writeFileSync(STATUS_FILE, JSON.stringify(all, null, 2));
  } catch(e) {}
}

// 断点续传 — 保存/恢复进度
var STATE_DIR = INSTANCE.STATE_DIR;
try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch(e) {}

function statePath(acctId) { return STATE_DIR + '/' + acctId + '.json'; }

function saveRunState(acct, data) {
  try {
    fs.writeFileSync(statePath(acct.id), JSON.stringify(Object.assign({ updated: Date.now() }, data)));
  } catch(e) {}
}

function loadRunState(acctId) {
  try {
    var raw = fs.readFileSync(statePath(acctId), 'utf8');
    var data = JSON.parse(raw);
    // 状态超过24小时就过期，从头开始
    if (Date.now() - (data.updated || 0) > 24 * 60 * 60 * 1000) return null;
    return data;
  } catch(e) { return null; }
}

function clearRunState(acctId) {
  try { fs.unlinkSync(statePath(acctId)); } catch(e) {}
}

// 账号运行锁 — 防止同一账号同时跑多个实例
var LOCK_DIR = INSTANCE.LOCK_DIR;
try { fs.mkdirSync(LOCK_DIR, { recursive: true }); } catch(e) {}

function tryLock(acctId) {
  try {
    var lockFile = LOCK_DIR + '/' + acctId + '.lock';
    if (fs.existsSync(lockFile)) {
      var pid = parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
      try { process.kill(pid, 0); return false; } catch(e) { /* 旧进程已死，可覆盖 */ }
    }
    fs.writeFileSync(lockFile, String(process.pid));
    return true;
  } catch(e) { return true; }
}

function releaseLock(acctId) {
  try { fs.unlinkSync(LOCK_DIR + '/' + acctId + '.lock'); } catch(e) {}
}

// 每日汇总统计
var DAILY_STATS_FILE = INSTANCE.DAILY_STATS_FILE;

function loadDailyStats() {
  try { return JSON.parse(fs.readFileSync(DAILY_STATS_FILE, 'utf8')); } catch(e) { return {}; }
}

function saveDailyStats(acct, scanned, success, fail, skip, skipBreakdown) {
  try {
    var all = loadDailyStats();
    var today = ymdLocal(new Date());
    if (!all[today]) all[today] = {};
    var d = all[today];
    if (!d[acct.id]) d[acct.id] = { name: acct.name, platform: acct.platform, scanned: 0, success: 0, fail: 0, skip: 0, skip_title: 0, skip_chatted: 0, skip_processed: 0 };
    d[acct.id].scanned += scanned || 0;
    d[acct.id].success += success || 0;
    d[acct.id].fail += fail || 0;
    d[acct.id].skip += skip || 0;
    if (skipBreakdown) {
      d[acct.id].skip_title += skipBreakdown.title || 0;
      d[acct.id].skip_chatted += skipBreakdown.chatted || 0;
      d[acct.id].skip_processed += skipBreakdown.processed || 0;
    }
    var keys = Object.keys(all).sort();
    while (keys.length > 7) { delete all[keys.shift()]; }
    fs.writeFileSync(DAILY_STATS_FILE, JSON.stringify(all, null, 2));
  } catch(e) {}
}

class Runner {
  constructor(acct, engine, riskRecorder) {
    this.acct = acct;
    this.engine = engine;
    // 风控观测实例（每账号一个, 并发隔离 —— 见 risk/recorder.js 顶部注释）
    this.risk = riskRecorder || risk.create({ record: safeRecord, trace: trace });
    this.config = Object.assign({}, require('./config/defaults'));
    // 2026-10-20: 每 Runner 独立 antiFraud 副本 —— 服务端可按账号下发不同实验参数
    // （数量梯度实验: liepin-a / liepin-b 同一天跑不同"每日投递上限")
    this.config.antiFraud = Object.assign({}, this.config.antiFraud);
    try { require('./risk/experiment').applyTo(this.config.antiFraud, acct.id); } catch (e) {}
    this.flow = null;
    this.running = true;
    this._kw = '';
    // 健康时钟
    this._resultClock = 0;
    this._pageClock = 0;
    this._programClock = 0;
    this._lastProgress = Date.now();
    this._lastModeSwitch = Date.now();
    this._modeIndex = 0;
    this._frozen = false;
    this._scrollFailCount = 0;
    // 2026-10-11: 撞验证码/被拦截 → 立即停止本轮撞墙, 保留窗口等人工
    this._riskBlocked = false;
    this._riskLevel = '';

    // 断点续传
    var saved = loadRunState(acct.id);
    if (saved) {
      if (saved.paused) {
        console.log('['+acct.name+'] 上次因"'+saved.reason+'"已暂停，跳过本次执行');
        this._frozen = true;
        this._processedIds = new Set(saved.processedIds || []);
      } else {
        this._kw = saved.kw || '';
        this._modeIndex = saved.modeIndex || 0;
        this._resumeKw = saved.kw || '';
        this._resumeModeIndex = saved.modeIndex || 0;
        this._resumeCardIndex = saved.cardIndex || 0;
        this._resumePage = saved.page || 1;
        this._processedIds = new Set(saved.processedIds || []);
        console.log('['+acct.name+'] 发现上次运行状态，从中断处恢复 (关键词:'+this._resumeKw+')');
      }
    } else {
      this._resumeKw = null;
      this._processedIds = new Set();
    }

    reportStatus(this.acct, { status: 'idle', stats: this.flow ? this.flow.stats : {} });
  }

  /** 采集一个投递结果（旁路计数进本轮风控观测） */
  record(evt) {
    safeRecord(evt);
    try { if (this.risk) this.risk.tally(evt); } catch (e) {}
  }

  /** 保存当前运行状态（断点续传）*/
  _saveState(extra) {
    saveRunState(this.acct, Object.assign({
      kw: this._kw,
      modeIndex: this._modeIndex,
      cardIndex: this._cardIndex || 0,
      page: this._page || 1,
      processedIds: Array.from(this._processedIds || []),
    }, extra || {}));
  }

  /** 搜索 URL 生成 */
  _searchUrl(keyword) {
    var b = this.acct.platform !== 'liepin'
      ? 'https://www.zhipin.com/web/geek/job?query='
      : 'https://www.liepin.com/zhaopin/?key='
    return b + encodeURIComponent(keyword);
  }

  /**
   * 登录态诊断 v2 (2026-09-22 基于实测重写)
   *
   * 方法: 实地抓取"已登录列表页"与"未登录列表页"的真实特征做比对, 只用
   *       双侧差异明确的特征判定。猎聘与 Boss 的特征不同, 分开处理。
   *
   * 实测结论 (2026-09-22, 两个平台各抓一组对照):
   *   猎聘  已登录: cookie liepin_login_valid/user_name/user_photo + 头部"你好， 冯先生"
   *         未登录: 头部"我是猎头 我是招聘方 登录/注册" + 按钮"登 录"
   *   Boss  已登录: "退出登录"元素 + 头部"消息/简历/Bruce"
   *         未登录: 头部"我要招聘 我要找工作 登录/注册"
   *   ⚠️ 关键: 职位卡片数在两个状态下都为 42 (猎聘) — 零区分度!
   *      所以绝不能用"卡片数=0"当登录判断依据 (v1 的误报根源)。
   *
   * 返回: { state: 'logged_in'|'logged_out'|'uncertain'|'unknown', why, strong }
   *       uncertain / unknown 一律不触发告警 (宁可漏报, 不可误报)
   */
  async _diagnoseLogin() {
    try {
      var d = await this.engine.evaluate(`(function(){
        var u = location.href || '';
        var body = (document.body && document.body.innerText) || '';
        var head = body.slice(0, 4000);          // 头部导航 + 首屏文案
        var cookies = document.cookie || '';

        // 1) 明确跳转到登录页 — 最强信号
        if (/\\/login|\\/passport|signin|sign-in/i.test(u)) {
          return { state: 'logged_out', why: 'URL 跳转到登录页: ' + u.slice(0, 90), strong: true };
        }

        // 2) 已登录的正向特征
        var inSig = [];
        if (/liepin_login_valid|(^|;)\\s*user_name=|user_photo=/.test(cookies)) inSig.push('cookie(liepin_login_valid/user_name)');
        if (/退出登录|退出帐号|注销登录/.test(head)) inSig.push('文案(退出登录)');
        if (/你好[，,]\\s*\\S{1,12}/.test(head)) inSig.push('文案(你好，XX)');
        // Boss 的"退出登录"藏在 DOM 元素里 (innerText 抓不到, 实测 count=1 已登录 / 0 未登录)
        var hasLogoutEl = false;
        try { hasLogoutEl = document.querySelectorAll('[class*="logout"], a[href*="logout"], [class*="log-out"]').length > 0; } catch(e) {}
        if (hasLogoutEl) inSig.push('元素(退出登录)');
        // Boss 已登录头部有"消息/简历"入口 (未登录时是"添加求职期望"), 仅作辅助不单独定案
        var hasMsgNav = /消息/.test(head) && /简历/.test(head) && !/添加求职期望/.test(head);

        // 3) 未登录的正向特征
        var outSig = [];
        if (/登录\\/注册|立即登录|扫码登录|密码登录|手机号登录|验证码登录/.test(head)) outSig.push('文案(登录/注册)');

        if (inSig.length && !outSig.length) {
          return { state: 'logged_in', why: inSig.join(' + '), strong: true };
        }
        if (outSig.length && !inSig.length) {
          return { state: 'logged_out', why: outSig.join(' + '), strong: true };
        }
        if (inSig.length && outSig.length) {
          return { state: 'uncertain', why: '特征冲突: 已登录[' + inSig.join(',') + '] vs 未登录[' + outSig.join(',') + ']', strong: false };
        }
        return { state: 'unknown', why: '页面无明确登录态特征(可能未加载完成)', strong: false };
      })()`);
      return d || { state: 'unknown', why: 'no result', strong: false };
    } catch (e) {
      return { state: 'unknown', why: 'err: ' + e.message, strong: false };
    }
  }

  /**
   * 登录态确认 (连测两次, 间隔 5s) — 防瞬时抖动导致的误报
   * 返回 true 表示"确认未登录"
   */
  async _confirmLoggedOut() {
    var d1 = await this._diagnoseLogin();
    var d2 = null;
    if (d1.state === 'logged_out' && d1.strong) {
      await sleep(5000);
      d2 = await this._diagnoseLogin();
    }
    // 2026-10-05: 两次判定都落盘, 事后能看清"为什么判失效"(命中了哪个特征)
    try { trace('登录态诊断: d1=' + d1.state + '[' + d1.why + ']' + (d2 ? (' d2=' + d2.state + '[' + d2.why + ']') : '')); } catch (e) {}
    if (!d2 || d2.state !== 'logged_out' || !d2.strong) return false;
    this._loginDiagWhy = d2.why;
    return true;
  }

  /** 发送异常告警 (旁路, 失败不影响主流程) */
  _alert(type, text, force) {
    try {
      if (!(APP_CONFIG.notify)) return;
      notifier.alert(type, text, force);
    } catch (e) { /* 静默 */ }
  }

  /** 缓存清理 — 导航到当前页 URL（不 location.reload，避免结果重排） */
  async _restartChrome(keepPage) {
    log('['+this.acct.name+'] 刷新缓存...');
    // 导航到当前搜索页（带 page 参数），不刷新，避免结果重排
    var url = this._searchUrl(this._kw) + '&curPage=' + keepPage;
    await this.engine.evaluate('location.href="' + url + '"');
    await sleep(4000);
    // 等卡片加载
    for (var w = 0; w < 10; w++) {
      var n = await this.flow.getCards();
      if (n > 0) break;
      await sleep(1000);
    }
    log('['+this.acct.name+'] 刷新完毕');
  }

  async run() {
    const a = this.acct;
    const kw = (a.keywords?.search || [])[0];
    if (!kw) { log('['+a.name+'] 无关键词'); return; }

    log('['+a.name+'] 导航到搜索页...');
    await this.engine.navigate(this._searchUrl(kw));
    // 设置窗口标题用于识别
    await this.engine.evaluate('document.title="['+a.name+'] 自动投递 - '+a.platform+'"').catch(function(){});

    // 等登录 + 等页面加载
    const deadline = Date.now() + 480000;
    let notified = false;
    while (Date.now() < deadline) {
      bumpProgress('等待登录/加载 ' + a.name);   // 等待期属正常活动, 不计入卡死(2026-10-03)
      await this.engine.evaluate(
        'document.querySelectorAll(\'[class*="popup"],[class*="modal"],[class*="mask"]\')'+
        '.forEach(function(e){if(!e.offsetWidth)return;'+
        'var c=e.querySelector(\'[class*="close"],[aria-label*="关闭"],button\');'+
        'if(c&&c.offsetWidth)c.click();})'
      ).catch(()=>{});
      await this.engine.cmd('Input.dispatchKeyEvent',
        {type:'keyDown',key:'Escape',windowsVirtualKeyCode:27}).catch(()=>{});

      // 平台特定的卡片选择器
      var cardSel = this.acct.platform === 'boss'
        ? 'div.job-card-wrap'
        : 'a[data-nick=\\"job-detail-job-info\\"]';

      const info = await this.engine.evaluate(
        '({u:location.href.slice(0,150),l:/login|passport|auth/.test(location.href),'+
        'c:document.querySelectorAll("'+cardSel+'").length,'+
        't:document.title,b:((document.body&&document.body.innerHTML)||"").length})'
      ).catch(()=>({}));

      if (info && info.c > 0) {
        // 2026-10-05: 原来这里写"已登录"是误导 —— 它只证明"卡片加载出来了"。
        // 真实登录态由下面的 _confirmLoggedOut() 单独判定(两平台未登录也能看到卡片)。
        log('['+a.name+'] 卡片已加载 '+info.c+' 张'); break;
      }
      if (info && info.b > 5000 && (info.u.indexOf('zhaopin') > 0 || info.u.indexOf('zhipin') > 0)) {
        for (var w = 0; w < 30; w++) {
          await sleep(1000);
          var ck = await this.engine.evaluate('document.querySelectorAll("'+cardSel+'").length');
          if (ck > 0) { log('['+a.name+'] 卡片已加载 '+ck+' 张'); break; }
        }
        break;
      }
      if (info && info.u.indexOf('wow') >= 0 && !notified) {
        log('['+a.name+'] 正在加载猎聘... (当前: '+info.u.slice(0,60)+')');
        notified = true;
      }
      if (info && info.l && !notified) {
        log('['+a.name+'] 请扫码登录');
        notified = true;
      }
      await sleep(1500);
    }

    var finalCards = await this.engine.evaluate(
      'document.querySelectorAll("'+cardSel+'").length'
    ).catch(()=>0);
    // 2026-09-22 v2: 登录态检测独立于卡片数!
    // 实测证明未登录也能看到 42 张卡片 (猎聘) / 15 张 (Boss), 卡片数零区分度。
    // 连测两次 (间隔 5s) 确认, 避免页面加载中的瞬时抖动造成误报。
    if (await this._confirmLoggedOut()) {
      this._loginFailed = true;
      log('['+a.name+'] ❌ 确认登录态失效: ' + (this._loginDiagWhy || ''));
      // 2026-10-05: 告警必须带"怎么修"——否则收到告警也不知道从哪下手(实测就是这个坑)
      this._alert('login-fail-' + a.id,
        '❌ 登录态失效 — ' + a.name + ' (' + a.id + ')\n' +
        '平台: ' + a.platform + ' | 调试端口: ' + ((this.engine && this.engine.port) || '?') + '\n' +
        '依据: ' + (this._loginDiagWhy || '') + '\n' +
        '时间: ' + new Date().toLocaleString('zh-CN') + '\n' +
        '怎么修: 在 Mac Mini 上用该 profile 打开 Chrome, 手工登录(扫码/过验证):\n' +
        '  ' + ((this.acct.profileDir || (this.engine && this.engine.dataDir)) || '?') + '\n' +
        '(登录态会被本程序复用, 下个周期自动恢复该账号投递)', true);
      return;   // 已确认未登录 → 跳过该账号, 不空跑浪费调度时间
    }

    if (!finalCards) {
      log('['+a.name+'] 仍未加载卡片，尝试导航到搜索页...');
      var id = ++this.engine._mid;
      this.engine.ws.send(JSON.stringify({ id: id, method: 'Page.navigate', params: { url: this._searchUrl(a.keywords.search[0]) } }));
      for (var w = 0; w < 30; w++) {
        await sleep(2000);
        if (await this._liepinCaptchaStuck()) { log('['+a.name+'] ⛔ 初始导航后已在拦截/验证码页 → 放弃等待'); break; }
        var ck = await this.engine.evaluate('document.querySelectorAll("'+cardSel+'").length').catch(()=>0);
        if (ck > 0) break;
      }
    }

    this.flow = new (a.platform === 'liepin' ? LiepinFlow : BossFlow)(this.engine, this.acct);

    if (this.acct.platform === 'boss') {
      // Boss直聘：_runBossPages 内完整管理所有模式循环
      this._kw = a.keywords.search[0] || '';
      if (this._resumeKw) {
        this._kw = this._resumeKw;
        this._modeIndex = this._resumeModeIndex || 0;
      }
      await this._runBossPages(a.greeting);
    } else {
      // 猎聘：遍历所有关键词（如有断点，跳过已完成的）
      var resumeFound = !this._resumeKw;
      // 猎聘不往看板报事件 → 用 stats.success 增长作为"进度"信号（2026-10-03 加固）
      var _lastSucc = (this.flow.stats && this.flow.stats.success) || 0;
      var _lpTimer = setInterval(function() {
        var s = (this.flow.stats && this.flow.stats.success) || 0;
        if (s > _lastSucc) { _lastSucc = s; bumpProgress('猎聘投递成功 ' + a.name); }
      }.bind(this), 20000);
      _lpTimer.unref();
      try {
      for (const k of a.keywords.search) {
        if (!this.running) break;
        if (!resumeFound) {
          if (k === this._resumeKw) resumeFound = true;
          else { log('['+a.name+'] 跳过已处理的关键词: '+k); continue; }
        }
        log('['+a.name+'] 关键词: '+k);
        this._kw = k;
        if (k !== a.keywords.search[0]) {
          await this.engine.navigate(this._searchUrl(k));
          await this.engine.sleep(1200);
          await this.engine.evaluate('document.title="['+a.name+'] 自动投递 - '+k+'"').catch(function(){});
        }
        await this._runPages(a.greeting);
        // 2026-10-21 用户要求: 不切词, 切首页瀑布流。
        // 猎聘B搜索页多为"标题不符/已聊", 且 consecutiveSkip 每关键词重置不会累积投穿
        // → 改为: 跑完当前(首个)关键词搜索后, 只要没被冻结就直接切首页瀑布流并结束本轮(不切词)。
        if (this.running && !this._frozen) {
          log('['+a.name+'] 搜索完成 -> 切首页瀑布流投递 (不切词)');
          await this._runLiepinHome(a.greeting);
        }
        break;   // 不切词: 首页投完即结束本轮
      }
      } finally { clearInterval(_lpTimer); }
    }
    clearRunState(this.acct.id); // 全部完成，清除断点
    // 保存最终统计（兼容 Boss 和 猎聘）
    var flowStats = this.flow ? this.flow.stats : {};
    saveDailyStats(this.acct,
      (flowStats.success||0) + (flowStats.fail_chat||0) + (flowStats.skip_chatted||0) + (flowStats.skip_processed||0),
      flowStats.success || 0,
      (flowStats.fail_chat||0) + (flowStats.fail_resume||0) + (flowStats.fail_confirm||0) + (flowStats.fail_dialog||0),
      (flowStats.skip_chatted||0) + (flowStats.skip_processed||0)
    );

    // 2026-09-22: 行为异常告警 — 整轮 0 投递 (疑似登录态失效/职位池耗尽/去重污染)
    // 猎聘未登录时仍能看到职位列表 (不会走到"无卡片"分支), 靠这条兜底发现
    try {
      var appliedN = flowStats.success || 0;
      var skippedN = (flowStats.skip_chatted||0) + (flowStats.skip_processed||0);
      var failedN = (flowStats.fail_chat||0) + (flowStats.fail_resume||0) + (flowStats.fail_confirm||0) + (flowStats.fail_dialog||0);
      var scannedN = skippedN + appliedN + failedN;
      log('['+a.name+'] 本轮统计: 投递 '+appliedN+' | 跳过 '+skippedN+' | 失败 '+failedN);
      if (!appliedN && !this._loginFailed && scannedN > 0 &&
          APP_CONFIG.notify && APP_CONFIG.notify.alertOnZeroApply) {
        this._alert('zero-apply-' + a.id,
          '⚠️ 本轮 0 投递 — ' + a.name + ' (' + a.id + ')\n' +
          '跳过 ' + skippedN + ' | 失败 ' + failedN + '\n' +
          '疑似: 登录态失效 / 职位池耗尽 / 去重集合污染\n' +
          '时间: ' + new Date().toLocaleString('zh-CN'));
      }
    } catch (e) { /* 静默 */ }

    log('['+a.name+'] 完成');
  }

  /** Boss直聘 — 无限滚动投递 + 健康值守 */
  async _runBossPages(greeting) {
    var kwStats = { success:0, fail:0, skip:0 };
    var kwStartTime = Date.now();
    var af = this.config.antiFraud;

    // 模式列表：所有关键词 + 求职期望 + 推荐（可循环）
    var modes = [];
    (this.acct.keywords.search || []).forEach(function(k){ modes.push({type:'keyword', value:k}); });
    var expectTags = await this.flow.getExpectTags();
    expectTags.forEach(function(t){ modes.push({type:'expect', value:t}); });
    modes.push({type:'recommend', value:''});

    this._resetClocks();
    var consecutiveChatted = 0;   // 连续"已沟通过"计数 (投穿检测, 跨批次累计)
    var switchedToRecommend = false;  // 是否已切过推荐流 (防死循环: 推荐流也投穿则结束本轮)

    while (this.running && !this._frozen) {
      // ===== 健康检查 =====
      var now = Date.now();
      var resultIdle = now - this._lastProgress;
      var pageIdle = now - this._lastModeSwitch;
      var programIdle = now - this._lastProgress;

      if (resultIdle > 3 * 60 * 1000) {
        // 结果健康超时（3分钟没成功打过招呼）→ 切到下一模式循环
        log('['+this.acct.name+'] 结果健康超时，切换搜索模式');
        this._modeIndex = (this._modeIndex + 1) % modes.length;
        await this._switchBossMode(modes[this._modeIndex]);
        this._lastProgress = Date.now();
        this._lastModeSwitch = Date.now();
        this._resultClock = 0;
        this._pageClock = 0;
        reportStatus(this.acct, { status: 'switching', mode: this._modeIndex, stats: this.flow ? this.flow.stats : {} });
        continue;
      }

      if (pageIdle > 5 * 60 * 1000) {
        // 页面健康超时（5分钟页面无操作）
        log('['+this.acct.name+'] 5分钟页面无操作');
        this._modeIndex = (this._modeIndex + 1) % modes.length;
        await this._switchBossMode(modes[this._modeIndex]);
        this._lastModeSwitch = Date.now();
        this._resultClock = 0;
        this._pageClock = 0;
        continue;
      }

      if (programIdle > 15 * 60 * 1000) {
        // 程序健康超时（15分钟完全无进度）
        log('['+this.acct.name+'] 15分钟无任何进度，冻结，等下周期');
        this._frozen = true;
        reportStatus(this.acct, { status: 'frozen', stats: this.flow ? this.flow.stats : {}, kwStats: kwStats });
        break;
      }

      // ===== 正常投递流程 =====
      // 先关闭可能存在的弹窗
      await this.flow.closePopups();

      // 检测当前可见卡片（不滚动）
      var statuses = await this.flow.getCardStatuses();
      var totalCards = statuses.length;
      // 风控识别: 撞验证码/被拦截 → 立即停止本轮撞墙
      var _sig = await this._riskProbe();
      if (this._stopForRisk(_sig)) { break; }
      var hasWork = false;

      // 处理可见的卡片
      for (var i = 0; i < totalCards && this.running; i++) {
        // 2026-10-05: 进度 = "卡片指针在前进"(含跳过/失败/快速跳过), 而不是"只有投递成功"。
        // 旧语义会把"整页都是已处理过"的正常轮次误判成卡死 —— 实测每轮都被自己的
        // 卡死自检在 4 分钟处中止, 导致"看着像没跑、其实是跑了一半被杀"。
        bumpProgress('Boss 处理卡片 ' + (i+1) + '/' + totalCards);
        if (statuses[i] === 'skip_title') { process.stdout.write('\u23ed'); kwStats.skip++; this.risk.skip(); continue; }
        if (statuses[i] === 'skip_blacklist') { process.stdout.write('\u23ed'); kwStats.skip++; this.risk.skip(); continue; }
        if (statuses[i] === 'skip') continue;
        if (statuses[i] !== 'chat' && statuses[i] !== 'new') continue;

        hasWork = true;
        process.stdout.write('['+(i+1)+'/'+totalCards+'] ');
        trace('card #'+(i+1)+'/'+totalCards+' 开始 (状态='+statuses[i]+')');
        var r = await this.flow.applyOne(i, greeting);

        // 影子评分（旁路：只记录分数与结论，不改变任何投递行为）2026-11-01
        try {
          require('./fit/shadow').observe({
            platform: (this.acct && this.acct.platform) || '',
            account: (this.acct && (this.acct.name || this.acct.id)) || '',
            keyword: this._kw || (typeof k !== 'undefined' ? k : ''),
            status: r && r.status, reason: r && r.reason,
            info: (r && r.info) || null,
            jd: (this.flow && this.flow.lastJD) || null,
          });
        } catch (e) { /* 影子模式永不阻断投递 */ }
        trace('card #'+(i+1)+' 结果='+((r&&r.status)||'?')+' 原因='+((r&&r.reason)||'')+' 职位='+(((r&&r.info)&&r.info.title)||''));

        // 看板采集: 上报每张卡片的处理结果 (2026-09-22 新增 status/reason, 让"跳过原因"可见)
        if (r) {
          this.record({
            account: this.acct.name || '', platform: 'boss', keyword: this._kw || '',
            event_type: r.status === 'success' ? 'applied' : 'scanned',
            job_title: (r.info && r.info.title) || '', company: (r.info && r.info.company) || '',
            city: (r.info && r.info.area) || '', salary: (r.info && r.info.salary) || '',
            status: r.status || '', reason: r.reason || '',
          });
        }

        if (r.status === 'success') {
          process.stdout.write('\u2705'); kwStats.success++;
          cycle.applied(this.acct.id);
          this._resetClocks();
          this._saveState({ stats: kwStats });
          saveDailyStats(this.acct, kwStats.success + kwStats.fail + kwStats.skip, kwStats.success, kwStats.fail, kwStats.skip);
          // 2026-10-20 数量梯度实验: 今日投满上限 → 当天停投(等明日)
          var _cap = Number(af.dailyApplyCap) || 0;
          var _n = daystop.addApplied(this.acct.id, this.acct);
          if (_cap > 0 && _n >= _cap) {
            log(''); log('[' + this.acct.name + '] ✅ 今日投满 ' + _n + '/' + _cap + ' → 当天停投（数量实验）');
            daystop.stop(this.acct.id, 'daily_cap: ' + _cap, this.acct);
            this.running = false;
            break;
          }
        } else if (r.status === 'skip') {
          process.stdout.write('\u23ed'); kwStats.skip++; this.risk.skip();
        } else if (r.status === 'paused') {
          process.stdout.write('\u274c'); kwStats.fail++;
          // 2026-10-20: 打招呼弹验证码 ≠ 150上限 → 走 L2 风控(停本轮 + 告警"验证码")
          if (r.captcha) {
            var _csig = { level: 'L2', hits: ['captcha', 'captcha_dialog'], url: '', title: 'boss_dialog_captcha', ts: new Date().toISOString() };
            if (this.risk) { try { this.risk.page(); this.risk.signal(_csig, { source: 'boss_dialog' }); } catch (e) {} }
            log(''); log('[' + this.acct.name + '] ⛔ 打招呼弹【验证码】(不是150上限) → 停本轮等人工');
            this._stopForRisk(_csig);
            break;
          }
          cycle.blocked(this.acct.id);
          log(''); log('['+this.acct.name+'] ⏸ '+r.reason+'，冻结此账号');
          this._frozen = true;
          // ── RULE-1 触发 B: 平台侧拦截 → 当天停投（不等预算）──────────────
          var _cdmP = (this.config && this.config.antiFraud && Number(this.config.antiFraud.riskCooldownMin)) || 60;
          var _dsP = daystop.stop(this.acct.id, 'platform_pause: ' + r.reason, this.acct, null, { cooldownMin: _cdmP });
          if (_dsP && _dsP.justStopped) {
            log('[' + this.acct.name + '] ⛔ 平台侧拦截 → 当天停投（避免累计风控分）');
          }
          if (APP_CONFIG.notify && APP_CONFIG.notify.alertOnFreeze) {
            this._alert('freeze-' + this.acct.id,
              this.acct.name + ' 当日已达 150 次沟通上限，按平台规则处理定时任务跳过，明日继续\n'
              + '（' + this.acct.id + ' | ' + new Date().toLocaleString('zh-CN') + '）');
          }
          this._saveState({ stats: kwStats, paused: true, reason: r.reason });
          break;
        } else {
          process.stdout.write('\u274c'); kwStats.fail++;
          if (++this.flow._consecutiveFail >= af.pauseThreshold) {
            log(''); log('⚠ 连续失败，暂停'+af.pauseDuration/1000+'秒');
            await sleep(af.pauseDuration);
            this.flow._consecutiveFail = 0;
          }
        }
        if (r.reason) process.stdout.write('['+r.reason+']');

        // 投穿检测计数: 连续"已沟通过"累计, 成功投递则清零
        if (r.reason === '已沟通过') { consecutiveChatted++; }
        else if (r.status === 'success') { consecutiveChatted = 0; }

        await sleep(cardGap(af));
      }

      // 投穿检测: 连续 N 张"已沟通过" → 切推荐流 (2026-09-22 新增)
      var exhaustThreshold = (this.config.limits && this.config.limits.exhaustThreshold) ? this.config.limits.exhaustThreshold : 50;
      if (consecutiveChatted >= exhaustThreshold) {
        if (switchedToRecommend) {
          // 推荐流也投穿 → 本轮结束, 等下周期 (防死循环)
          log('['+this.acct.name+'] 推荐流也投穿 → 本轮结束, 等下周期');
          this._alert('exhaust-all-' + this.acct.id,
            '🔄 职位池彻底投穿 — ' + this.acct.name + ' (' + this.acct.id + ')\n' +
            '搜索词 + 推荐流均已投穿\n本轮结束, 等下周期恢复\n' +
            '时间: ' + new Date().toLocaleString('zh-CN'));
          break;
        }
        log('['+this.acct.name+'] 连续 '+consecutiveChatted+' 张已沟通过 → 判定投穿, 切推荐流');
        this._alert('exhaust-' + this.acct.id,
          '🔄 职位池投穿 — ' + this.acct.name + ' (' + this.acct.id + ')\n' +
          '连续 ' + consecutiveChatted + ' 张已沟通过\n已切换到推荐流\n' +
          '时间: ' + new Date().toLocaleString('zh-CN'));
        switchedToRecommend = true;
        await this._switchBossMode({ type: 'recommend', value: '' });
        consecutiveChatted = 0;
        continue;   // 不 reset clocks, 让 3 分钟健康超时兜底
      }

      if (!hasWork) {
        // 当前无可打招呼卡片 → 滚动加载更多
        var n = await this.flow.scrollToLoad();
        if (n === 0) {
          this._scrollFailCount++;
          if (this._scrollFailCount >= 10) {
            // 连续10次滚动无新卡 → 到底了，直接切模式
            log('['+this.acct.name+'] 滚动10次无新卡片，切换搜索模式');
            this._modeIndex = (this._modeIndex + 1) % modes.length;
            await this._switchBossMode(modes[this._modeIndex]);
            this._scrollFailCount = 0;
          } else {
            process.stdout.write('·');
            await sleep(3000);
          }
        } else {
          this._scrollFailCount = 0;
        }
      } else {
        // 有处理过的卡片但当前页已处理完 → 滚动加载更多
        await this.flow.scrollToLoad();
        this._scrollFailCount = 0;
      }
      // 定期状态报告
      reportStatus(this.acct, { status: 'running', kw: this._kw, mode: this._modeIndex,
        stats: this.flow ? this.flow.stats : {}, kwStats: kwStats, frozen: this._frozen });
    }

    // 保存每日统计（含跳过原因细分）
    var totalCards = kwStats.success + kwStats.fail + kwStats.skip;
    var flowSt = this.flow ? this.flow.stats : {};
    saveDailyStats(this.acct, totalCards, kwStats.success, kwStats.fail, kwStats.skip, {
      title: kwStats.skip_title || 0,
      chatted: (flowSt.skip_chatted || 0),
      processed: (flowSt.skip_processed || 0),
    });

    var elapsed = Math.round((Date.now()-kwStartTime)/1000);
    log(''); log('\u2550\u2550\u2550'+this._kw+'\u2550\u2550\u2550');
    log('  \u2705成功:'+kwStats.success+' | \u274c失败:'+kwStats.fail+' | \u23ed跳过:'+kwStats.skip);
    log('  \u23f1耗时: '+elapsed+'秒');
    if (this._frozen) log('  \u274c已冻结，等待下个周期恢复');
    log('\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550');
  }

  /** 健康时钟重置 */
  _resetClocks() {
    bumpProgress('投递成功 ' + this.acct.name);
    this._lastProgress = Date.now();
    this._lastModeSwitch = Date.now();
    this._resultClock = 0;
    this._pageClock = 0;
    this._programClock = 0;
    this._scrollFailCount = 0;
  }

  /** 切换 Boss 搜索模式 */
  async _switchBossMode(mode) {
    bumpProgress('切换模式 ' + ((mode && mode.type) || '') + ' ' + ((mode && mode.value) || ''));
    if (mode.type === 'keyword') {
      var url = this._searchUrl(mode.value);
      await this.engine.evaluate('location.href="'+url+'"');
      await sleep(3000);
      await this.engine.evaluate('document.title="['+this.acct.name+'] 自动投递 - '+mode.value+'"').catch(function(){});
      log('['+this.acct.name+'] 切换到关键词: '+mode.value);
    } else if (mode.type === 'expect') {
      await this.flow.switchExpectTag(mode.value);
      await this.engine.evaluate('document.title="['+this.acct.name+'] 自动投递 - 期望:'+mode.value+'"').catch(function(){});
      log('['+this.acct.name+'] 切换到求职期望: '+mode.value);
    } else if (mode.type === 'recommend') {
      // 2026-09-22: 切推荐流改用 CDP 真实点击 .synthesis (验证发现 el.click() 对 React tab 无效)
      var rc = await this.engine.rect('.synthesis');
      if (rc) {
        await this.engine.mouseMove(rc.x, rc.y);
        await sleep(200);
        await this.engine.mouseClick(rc.x, rc.y);
        await sleep(3000);
      } else {
        // 兜底: 找不到 .synthesis (可能已在推荐页或页面未加载) → 直接导航
        await this.engine.evaluate('location.href="https://www.zhipin.com/web/geek/job"');
        await sleep(3000);
      }
      await this.engine.evaluate('document.title="['+this.acct.name+'] 自动投递 - 推荐"').catch(function(){});
      log('['+this.acct.name+'] 切换到推荐');
    }
    this._lastModeSwitch = Date.now();
  }

  /** _runPages — 翻页投递逻辑（猎聘用）
   * 功能：
   *  - 逐卡投递，每卡前做"继续聊"去重检测
   *  - 每处理15张卡重启 Chrome 释放缓存
   *  - 翻页用 goToPage（SPA 不刷新）
   *  - 最后一页检测 → 跳出循环换关键词
   *  - 弹窗广告自动关闭
   */
  /** 风控识别（影子模式）: 只读当前页面并记录, 绝不点击/修改/打断投递 */
  async _riskProbe(extra) {
    try {
      // 影子模式绝不能拖慢投递: 识别加 5 秒超时, 卡住就放弃这一次观测
      var sig = await Promise.race([
        require('./risk/detector').detect(this.engine),
        new Promise(function (_, rej) { setTimeout(function () { rej(new Error('risk probe timeout')); }, 5000); }),
      ]);
      if (this.risk) { this.risk.page(); this.risk.signal(sig, extra || {}); }
      return sig;
    } catch (e) { return null; }
  }

  /** 撞验证码/被拦截 → 立即停止本轮撞墙(不继续翻页/点击), 保留窗口等人工, 当天停投 */
  _stopForRisk(sig) {
    if (this._riskBlocked) return false;
    var lv = sig && sig.level;
    if (!lv || lv === 'L0' || lv === 'L1') return false;
    this._riskBlocked = true;
    this._riskLevel = lv;
    var tag = (sig.hits && sig.hits.join(',')) || lv;
    var _cyc = cycle.blocked(this.acct.id);
    var _cycN = (_cyc && _cyc.cycle_applied) || 0;
    this.running = false;
    log('');
    log('[' + this.acct.name + '] ⛔ 检测到 ' + lv + '（' + tag + '）→ 停止本轮撞墙，等待人工 | 本解锁周期累计投递 ' + _cycN + ' 个');
    this._alert('risk-block-' + this.acct.id,
      '⛔ 需人工处理 — ' + this.acct.name + ' (' + this.acct.id + ')\n'
      + '风控等级: ' + lv + '（' + tag + '）\n'
      + '时间: ' + new Date().toLocaleString('zh-CN') + '\n'
      + '处理: 在保留的 Chrome 窗口里人工输入验证码解锁, 冷却到期会自动重试');
    var _cdm = (this.config && this.config.antiFraud && Number(this.config.antiFraud.riskCooldownMin)) || 60;
    var _ds = daystop.stop(this.acct.id, 'risk_block_' + lv + ':' + tag, this.acct, null, { cooldownMin: _cdm });
    if (_ds && _ds.justStopped) log('[' + this.acct.name + '] ⏳ 冷却 ' + _cdm + ' 分钟（' + (_ds.stopUntil || '') + ' 到期自动重试）');
    return true;
  }

  /** _liepinCaptchaStuck — 检测是否被踢到 safe.liepin.com 验证码/拦截页 */
  async _liepinCaptchaStuck() {
    try {
      var u = await this.engine.evaluate('location.href');
      return /safe\.liepin\.com|captchaPage|\/v\/intercept\//i.test(String(u));
    } catch (e) { return false; }
  }

  /** _runLiepinHome — 首页瀑布流投递（搜索投穿后切 c.liepin.com 推荐流）
   *  复用 applyOne（hover→聊一聊→发简历→确认→关抽屉）；滚动加载更多卡片。
   *  连续 N 张已处理/继续聊 → 判定首页也投穿 → 结束本轮。
   */
  async _runLiepinHome(greeting) {
    log('['+this.acct.name+'] 切换到首页瀑布流 (c.liepin.com)');
    await this.engine.navigate('https://c.liepin.com/');
    await this.engine.sleep(3000);
    // 等首页卡片加载齐全: 瀑布流首屏慢, 3s 时 getCards 可能只有几张, 会投2个就滚不动
    for (var _w = 0; _w < 12; _w++) {
      var _cc = await this.flow.getCards();
      if (_cc >= 20) break;
      await sleep(1500);
    }
    await this.engine.evaluate('document.title="['+this.acct.name+'] 自动投递 - 首页瀑布流"').catch(function(){});
    var af = this.config.antiFraud;
    var consecutiveSkip = 0;
    var cursor = 0;   // 单调游标: 只处理新滚动加载的卡, 不重复 hover 已投卡
    var exhaustThreshold = (this.config.limits && this.config.limits.exhaustThreshold) || 50;
    var scrollFail = 0;
    var hs = { success: 0, skip: 0, fail: 0 };
    while (this.running && !this._frozen) {
      var _sig = await this._riskProbe();
      if (this._stopForRisk(_sig)) break;
      if (await this._liepinCaptchaStuck()) { log('['+this.acct.name+'] ⛔ 已在拦截/验证码页(URL) → 立即停止撞墙'); this._stopForRisk({level:'L4', hits:['intercept_url']}); break; }
      await this.flow.closePopups();
      var n = await this.flow.getCards();
      if (n === 0) {
        scrollFail++;
        if (scrollFail >= 5) { log('['+this.acct.name+'] 首页无卡片, 结束'); break; }
        await this.flow.scrollToLoad(); await sleep(3000); continue;
      }
      for (var i = cursor; i < n && this.running; i++) {
        bumpProgress('首页处理卡片 ' + (i+1) + '/' + n);
        var r = await this.flow.applyOne(i, greeting);

        // 影子评分（旁路：只记录分数与结论，不改变任何投递行为）2026-11-01
        try {
          require('./fit/shadow').observe({
            platform: (this.acct && this.acct.platform) || '',
            account: (this.acct && (this.acct.name || this.acct.id)) || '',
            keyword: this._kw || (typeof k !== 'undefined' ? k : ''),
            status: r && r.status, reason: r && r.reason,
            info: (r && r.info) || null,
            jd: (this.flow && this.flow.lastJD) || null,
          });
        } catch (e) { /* 影子模式永不阻断投递 */ }
        if (r) {
          this.record({
            account: this.acct.name || '', platform: 'liepin', keyword: '首页推荐',
            event_type: r.status === 'success' ? 'applied' : 'scanned',
            job_title: (r.info && r.info.title) || '', company: (r.info && r.info.company) || '',
            city: (r.info && r.info.area) || '', salary: (r.info && r.info.salary) || '',
            status: r.status || '', reason: r.reason || '',
          });
        }
        if (r.status === 'success') {
          process.stdout.write('[ok]'); hs.success++; consecutiveSkip = 0;
          cycle.applied(this.acct.id);
          this._saveState({ stats: hs });
          var _cap = Number(af.dailyApplyCap) || 0;
          var _n = daystop.addApplied(this.acct.id, this.acct);
          if (_cap > 0 && _n >= _cap) {
            log(''); log('['+this.acct.name+'] 今日投满 '+_n+'/'+_cap+' -> 当天停投');
            daystop.stop(this.acct.id, 'daily_cap: '+_cap, this.acct);
            this.running = false; break;
          }
        } else if (r.status === 'skip') {
          process.stdout.write('[-]'); hs.skip++;
          if (r.reason === '继续聊' || r.reason === '已处理过') consecutiveSkip++;
        } else {
          process.stdout.write('[x]'); hs.fail++;
        }
        // 验证码/拦截页即时检测: 被踢到 safe.liepin.com -> 立刻停, 不撞墙
        if (r.status !== 'success' && await this._liepinCaptchaStuck()) {
          log('');
          log('['+this.acct.name+'] 触发验证码/拦截页 -> 停本轮等人工解锁');
          this._alert('captcha-' + this.acct.id,
            this.acct.name + ' 触发验证码 -> 请到 bot 的 Chrome 窗口手动解锁（' + this.acct.id + '）');
          var _cdH = (this.config && this.config.antiFraud && Number(this.config.antiFraud.riskCooldownMin)) || 60;
          try { daystop.stop(this.acct.id, 'captcha', this.acct, null, { cooldownMin: _cdH }); } catch (e) {}
          this._riskBlocked = true;   // 标记风控拦截 → 收尾时保留窗口待人工解锁(否则走 eng.kill 杀窗)
          this.running = false; break;
        }
        if (r.reason) process.stdout.write('['+r.reason+']');
        await sleep(cardGap(af));
        if (consecutiveSkip >= exhaustThreshold) {
          log('');
          log('['+this.acct.name+'] 首页连续 '+consecutiveSkip+' 张已处理 -> 首页也投穿, 本轮结束');
          this._alert('exhaust-all-' + this.acct.id,
            '职位池彻底投穿 - ' + this.acct.name + ' (' + this.acct.id + ')\n搜索 + 首页瀑布流均已投穿\n本轮结束, 等下周期');
          this.running = false; break;
        }
      }
      if (cursor < n) cursor = n;   // 已处理到当前末尾, 下次只处理滚动新增
      console.log('');
      if (!this.running) break;
      var before = n;
      await this.flow.scrollToLoad();
      var after = await this.flow.getCards();
      if (after <= before) {
        scrollFail++;
        if (scrollFail >= 10) { log('['+this.acct.name+'] 首页滚动10次无新卡, 到底结束'); break; }
        await sleep(3000);
      } else { scrollFail = 0; }
    }
    log('['+this.acct.name+'] 首页瀑布流结束: 投 '+hs.success+' | 跳过 '+hs.skip+' | 失败 '+hs.fail);
  }

  async _runPages(greeting) {
    var page = 1;
    var lastPageReached = false;
    var pageStartTime = Date.now();
    var kwStartTime = Date.now();
    var kwStats = { success:0, fail:0, skip:0, partial:0 };
    var self = this;
    var af = this.config.antiFraud;
    var consecutiveSkip = 0;              // 连续"已处理过/继续聊"计数 → 投穿检测
    var pageFail = 0;                     // 连续翻页无进展计数 → 防无限撞墙(实测曾撞到99页)
    var exhaustThreshold = (this.config.limits && this.config.limits.exhaustThreshold) || 15;
    this._liepinExhausted = false;

    while (this.running && !lastPageReached) {
      log('['+this.acct.name+'] 第'+page+'页 | '+this._kw);
      
      await this.flow.scrollToLoad();
      var statuses = await this.flow.getCardStatuses();
      var n = statuses.length;
      // 风控识别: 撞验证码/被拦截 → 立即停止本轮撞墙
      var _sig = await this._riskProbe();
      if (this._stopForRisk(_sig)) { break; }
      if (await this._liepinCaptchaStuck()) { log('['+this.acct.name+'] ⛔ 已在拦截/验证码页(URL) → 立即停止撞墙'); this._stopForRisk({level:'L4', hits:['intercept_url']}); break; }
      if (n === 0) {
        log('['+this.acct.name+'] 无卡片，切换关键词');
        lastPageReached = true; break;
      }
      log('['+this.acct.name+'] 卡片: '+n+' 张');

      for (var i = 0; i < n && this.running; i++) {
        // 2026-10-05: 进度 = "卡片指针在前进"(含跳过/失败), 见 Boss 侧同款注释
        bumpProgress('猎聘处理卡片 ' + (i+1) + '/' + n);
        // 快速跳过
        if (statuses[i] === 'skip' || statuses[i] === 'skip_title') {
          if (statuses[i] === 'skip') consecutiveSkip++;
          process.stdout.write('\u23ed');
          kwStats.skip++; this.risk.skip();
          continue;
        }

        // 实时状态输出
        process.stdout.write('['+(i+1)+'/'+n+'] ');

        // 投递
        var r = await this.flow.applyOne(i, greeting);

        // 影子评分（旁路：只记录分数与结论，不改变任何投递行为）2026-11-01
        try {
          require('./fit/shadow').observe({
            platform: (this.acct && this.acct.platform) || '',
            account: (this.acct && (this.acct.name || this.acct.id)) || '',
            keyword: this._kw || (typeof k !== 'undefined' ? k : ''),
            status: r && r.status, reason: r && r.reason,
            info: (r && r.info) || null,
            jd: (this.flow && this.flow.lastJD) || null,
          });
        } catch (e) { /* 影子模式永不阻断投递 */ }

        // 看板采集: 猎聘每张卡片的处理结果 (2026-09-22 新增 status/reason)
        if (r) {
          this.record({
            account: this.acct.name || '', platform: 'liepin', keyword: typeof k !== 'undefined' ? k : '',
            event_type: r.status === 'success' ? 'applied' : 'scanned',
            job_title: (r.info && r.info.title) || '', company: (r.info && r.info.company) || '',
            city: (r.info && r.info.area) || '', salary: (r.info && r.info.salary) || '',
            status: r.status || '', reason: r.reason || '',
          });
        }
        
        if (r.status === 'success') {
          process.stdout.write('\u2705');
          kwStats.success++;
          consecutiveSkip = 0;
          cycle.applied(this.acct.id);
          this._saveState({ stats: kwStats, page: page });
          // 2026-10-20 数量梯度实验: 今日投满上限 → 当天停投(等明日)
          var _cap = Number(af.dailyApplyCap) || 0;
          var _n = daystop.addApplied(this.acct.id, this.acct);
          if (_cap > 0 && _n >= _cap) {
            log(''); log('[' + this.acct.name + '] ✅ 今日投满 ' + _n + '/' + _cap + ' → 当天停投（数量实验）');
            daystop.stop(this.acct.id, 'daily_cap: ' + _cap, this.acct);
            this.running = false;
            break;
          }
        } else if (r.status === 'partial') {
          process.stdout.write('\u26a0\ufe0f');
          kwStats.partial++;
        } else if (r.status === 'skip') {
          if (r.reason === '继续聊' || r.reason === '已处理过') consecutiveSkip++;
          process.stdout.write('\u23ed');
          kwStats.skip++; this.risk.skip();
        } else {
          process.stdout.write('\u274c');
          kwStats.fail++;
          // 连续失败 → 渐进降速
          if (++this.flow._consecutiveFail >= af.pauseThreshold) {
            console.log('');
            log('⚠ 连续'+this.flow._consecutiveFail+'次失败，暂停'+af.pauseDuration/1000+'秒');
            await sleep(af.pauseDuration);
            this.flow._consecutiveFail = 0;
          } else if (this.flow._consecutiveFail >= af.consecutiveSlowdown) {
            console.log('');
            log('⚠ 连续'+this.flow._consecutiveFail+'次失败，降速至'+af.slowedDelay+'ms');
            await sleep(af.slowedDelay);
          }
        }
        if (r.reason) process.stdout.write('['+r.reason+']');

        // 验证码/拦截页即时检测: 被踢到 safe.liepin.com -> 立刻停, 不撞墙
        if (r.status !== 'success' && await this._liepinCaptchaStuck()) {
          log('');
          log('['+this.acct.name+'] 触发验证码/拦截页 -> 停本轮等人工解锁');
          this._alert('captcha-' + this.acct.id,
            this.acct.name + ' 触发验证码 -> 请到 bot 的 Chrome 窗口手动解锁（' + this.acct.id + '）');
          var _cdLp = (this.config && this.config.antiFraud && Number(this.config.antiFraud.riskCooldownMin)) || 60;
          try { daystop.stop(this.acct.id, 'captcha', this.acct, null, { cooldownMin: _cdLp }); } catch (e) {}
          this._riskBlocked = true;   // 标记风控拦截 → 收尾时保留窗口待人工解锁(否则走 eng.kill 杀窗)
          this.running = false; break;
        }

        // 卡间最小间隔
        await sleep(cardGap(af));
      }
      // 2026-10-21: 第1页就 0 投递且全是跳过(继续聊/已处理/标题不符) -> 搜索无产出, 立即切首页(不切词)
      if (page === 1 && kwStats.success === 0 && kwStats.skip >= 5) {
        log('['+this.acct.name+'] 搜索第1页 0 投/'+kwStats.skip+' 跳过 -> 判定无产出, 切首页瀑布流');
        this._liepinExhausted = true; lastPageReached = true; break;
      }
      // 投穿检测: 连续已处理/继续聊 -> 切首页瀑布流 (不切词)
      if (consecutiveSkip >= exhaustThreshold) {
        log('['+this.acct.name+'] 连续 '+consecutiveSkip+' 张已处理/继续聊 -> 判定投穿, 切首页瀑布流');
        this._liepinExhausted = true;
        lastPageReached = true;
        break;
      }
      console.log('');
      log('⏱ 本页耗时 '+(Math.round((Date.now()-pageStartTime)/1000))+'秒');

      // 翻页检测 — 先滚到底确保分页组件已加载
      await this.flow.scrollToLoad();
      var pg = await this.flow.getPageInfo();
      log('['+this.acct.name+'] 分页: '+pg.curPage+'/'+pg.totalPages);

      // ★ 绝对页码上限(猎聘搜索一般≤数页; 实测曾无限硬撞到99页)
      if (page >= 10) { log('['+this.acct.name+'] 已翻到第'+page+'页(达上限) → 停止翻页'); lastPageReached = true; break; }
      // ★ 只有1页/已到末页 → 结束, 绝不硬撞不存在的下一页
      if (!pg || Number(pg.totalPages) <= 1 || Number(pg.curPage) >= Number(pg.totalPages)) {
        log('['+this.acct.name+'] 已到最后一页(共'+((pg && pg.totalPages) || 1)+'页) → 停止翻页');
        lastPageReached = true; break;
      }

      var next = page + 1;
      log('['+this.acct.name+'] 翻到第'+next+'页');
      var okNext = await this.flow.goToPage(next);
      if (!okNext) {
        log('['+this.acct.name+'] 翻页失败，尝试URL导航(仅一次)');
        await this.engine.navigate(this._searchUrl(this._kw) + '&curPage=' + next);
        await this.engine.evaluate('document.title="['+this.acct.name+'] 自动投递 - '+this._kw+' 第'+next+'页"').catch(function(){});
        await sleep(2000);
      }
      // ★ 验证真的翻页成功: 页码必须前进到 next; 连续2次无进展 → 停止(防撞墙)
      var pg2 = await this.flow.getPageInfo();
      if (!pg2 || Number(pg2.curPage) !== next) {
        pageFail++;
        log('['+this.acct.name+'] 翻页无进展(仍在第'+((pg2 && pg2.curPage) || '?')+'页/目标'+next+') 第'+pageFail+'/2 次');
        if (pageFail >= 2) { log('['+this.acct.name+'] 连续2次翻页无进展 → 停止翻页(避免撞墙)'); lastPageReached = true; break; }
        await sleep(1500);
      } else {
        pageFail = 0;
      }
      page = next;
      pageStartTime = Date.now();
    }

    // 关键词完成报告
    var elapsed = Math.round((Date.now()-kwStartTime)/1000);
    log('');
    log('\u2550\u2550\u2550'+this._kw+'\u2550\u2550\u2550');
    log('  \u2705成功:'+kwStats.success+' | \u274c失败:'+kwStats.fail+' | \u23ed跳过:'+kwStats.skip+' | \u26a0\ufe0f部分:'+kwStats.partial);
    log('  \u23f1耗时: '+elapsed+'秒');
    log('\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550');
  }
}

// 2026-10-05: profile 原来放在 /tmp/auto-apply/ —— macOS 会清理几天未访问的 /tmp 文件,
// 这正是"Boss 会话修好又坏"的根因: 整份 profile 目录被系统删掉(boss-a 已消失),
// 而每天在用的 liepin-a/b 因为持续被访问才活下来。
// 统一映射到持久目录; 只在代码层重写路径, 不动 config/accounts.js(含凭据)。
var PROFILE_BASE = require('path').join(process.env.HOME || '/Users/danzaipaidui', 'Library', 'Application Support', 'auto-apply', 'profiles');
function persistentProfileDir(dir, accountId) {
  var s = String(dir || '');
  var m = /^\/tmp\/auto-apply\/(.+)$/.exec(s);
  if (m) return require('path').join(PROFILE_BASE, m[1]);
  if (/^\/tmp\/auto-apply-chrome/.test(s)) return require('path').join(PROFILE_BASE, accountId || 'chrome-default');
  if (!s) return require('path').join(PROFILE_BASE, accountId || 'default');
  return s;
}

async function main() {
  log('=== 本轮启动 pid=' + process.pid + ' argv=' + JSON.stringify(process.argv.slice(2)) + ' ===');
  log('=== node=' + process.version + ' cwd=' + process.cwd() + ' ===');
  log('=== 日志文件: ' + LOG_FILE + ' ===');
  jobBoard.init('job-auto-apply');
  // 2026-10-16: 拉取服务端下发的"节奏实验"参数 → 覆盖 antiFraud
  // 闭环自学习: 每晚服务端分析规律 → 部署新测试点 → 客户端次日生效
  try {
    await experiment.load();
    experiment.applyTo(APP_CONFIG.antiFraud);
    log('[Experiment] 当前实验=' + experiment.currentId() + ' | antiFraud=' + JSON.stringify(APP_CONFIG.antiFraud));
  } catch (e) { log('[Experiment] 初始化失败(用默认参数): ' + e.message); }
  // 2026-09-22: 企业微信通知初始化 (webhook 留空则静默关闭, 不影响主流程)
  // 凭据优先级: 环境变量 WECOM_WEBHOOK > config/notify.local.json (不提交) > defaults.js
  // 注意: 本项目发布在公开 GitHub 仓库, webhook URL 属凭据, 不要写进 defaults.js
  try {
    var notifyCfg = APP_CONFIG.notify || {};
    var localWebhook = '';
    try {
      var localFile = require('path').join(__dirname, 'config', 'notify.local.json');
      if (fs.existsSync(localFile)) {
        localWebhook = (JSON.parse(fs.readFileSync(localFile, 'utf8')) || {}).wecomWebhook || '';
      }
    } catch (e) { log('读取 notify.local.json 失败(已忽略): ' + e.message); }
    notifier.init(
      process.env.WECOM_WEBHOOK || localWebhook || notifyCfg.wecomWebhook || '',
      notifyCfg.alertCooldownMs || 0
    );
  } catch (e) { log('通知模块初始化失败(已忽略): ' + e.message); }
  // 硬超时兜底(2026-09-10 事故加固): 防止任何卡死让 launchd 永久认为 job 在运行
  var _watchdog = setTimeout(function() {
    log('WATCHDOG: 运行超过8小时，强制退出');
    process.exit(1);
  }, 8 * 3600 * 1000);
  _watchdog.unref();
  // 支持 --account 参数单独运行指定账号
  var accountFilter = process.argv.indexOf('--account');
  var targetId = accountFilter >= 0 && process.argv[accountFilter + 1] ? process.argv[accountFilter + 1] : null;

  const accounts = loadAccounts().filter(function(a) {
    if (!(a.enabled && (!targetId || a.id === targetId))) return false;
    // ── RULE-1: 当天已停投的账号, 连浏览器都不开 ─────────────────────
    if (daystop.isStopped(a.id)) {
      var _st = daystop.getState(a.id);
      var _rm = daystop.remainingMin(a.id);
      log('[' + a.name + '] ⏳ 冷却中（' + ((_st && _st.stopReason) || '?') + (_rm !== null ? ', 剩 ' + _rm + ' 分钟' : '') + '），本轮跳过');
      return false;
    }
    return true;
  });
  if (!accounts.length) { log(targetId ? '未找到账号: '+targetId : '无可用账号'); return; }

  log('启动 '+accounts.length+' 个账号...');

  // 并行启动所有账号，每个账号独立 Chrome 实例
  var runners = accounts.map(function(a, i) {
    return (async function() {
      var keywords = a.keywords?.search || [];
      if (keywords.length === 0 || !keywords[0]) {
        log('['+a.name+'] 无搜索关键词，跳过');
        return;
      }
      // 账号运行锁：防止同一账号被多次启动
      if (!tryLock(a.id)) {
        log('['+a.name+'] 已有运行实例，跳过');
        return;
      }
      var port = accountPort(a, i);
      // profile 统一走持久目录（不再放 /tmp，见 persistentProfileDir 注释）
      a.profileDir = persistentProfileDir(a.profileDir || CHROME_CONFIG.userDataDir, a.id);
      var eng = new ChromeEngine({remoteDebugPort: port, chromePath: CHROME_CONFIG.path, logger: trace});
      _allEngines.push(eng);
      // ★复用活窗口(2026-10-20 默认行为): 端口已有活 Chrome → 直接 connect, 不杀不spawn。
      //   解决"托盘/重跑→sweep杀窗→登录态丢失"死循环。用户手动登录/解锁的窗口不再被误杀。
      //   控制: AUTO_APPLY_REUSE_CHROME = auto(默认,活窗口就复用) | 1(强制复用,等同auto) | 0(强制杀窗重开)
      var REUSE_MODE = String(process.env.AUTO_APPLY_REUSE_CHROME || 'auto').toLowerCase();
      var _probeOk = false;
      if (REUSE_MODE !== '0') {
        try {
          var _ab = new AbortController(); var _tm = setTimeout(function(){_ab.abort();}, 3000);
          var _rf = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: _ab.signal });
          clearTimeout(_tm); _probeOk = _rf.ok;
        } catch (e) { _probeOk = false; }
        if (_probeOk) {
          // 复用前校验站点: 该端口窗口必须是本账号平台的站, 否则视为端口串号残留 → 不复用(将按本账号profile重开)
          var _siteOk = true;
          try {
            var _listAb = new AbortController(); var _ltm = setTimeout(function(){_listAb.abort();}, 3000);
            var _list = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: _listAb.signal }).then(function(r){return r.json();});
            clearTimeout(_ltm);
            var _urls = (_list || []).map(function(x){return String(x.url || '');}).join(' ');
            if (_urls.trim()) {
              var _want = (a.platform === 'boss' ? 'zhipin.com' : 'liepin.com');
              var _hasLiepin = _urls.indexOf('liepin.com') >= 0;
              var _hasBoss = _urls.indexOf('zhipin.com') >= 0;
              var _hasWant = (_urls.indexOf(_want) >= 0);
              if ((_hasLiepin || _hasBoss) && !_hasWant) _siteOk = false;
            }
          } catch (e) { _siteOk = true; }
          if (_siteOk) {
            eng._reused = true;
            log('['+a.name+'] ♻ 复用活窗口: 连接已开 Chrome port ' + port + ' (不杀窗/不spawn)');
          } else {
            log('['+a.name+'] ⚠ 端口'+port+'上是别的站点窗口(端口串号残留), 不复用 → 按本账号profile重开');
          }
        }
      }
      if (!eng._reused) {
        // 启动前扫清残留: 端口占用 + profile 陈旧锁（2026-10-03 加固）
        try {
          var swept = sweepStaleChrome(a.profileDir || CHROME_CONFIG.userDataDir, port);
          if (swept.length) log('['+a.name+'] 清理残留 Chrome (port:' + port + '): ' + swept.join(','));
        } catch(e) {}
      }
      var runner = null;
      // 风控观测: 每账号一个实例（并发隔离）+ 这一轮的节奏/并发现场（同 IP 多账号并发 = 高危变量）
      var rk = risk.create({ record: safeRecord, trace: trace });
      rk.roundStart({
        account: a.id, platform: a.platform,
        gapMs: (a.antiFraud && a.antiFraud.minCardGap) || (APP_CONFIG.antiFraud && APP_CONFIG.antiFraud.minCardGap) || 0,
        concurrency: accounts.length,
        modes: keywords,
      });
      try {
        if (!eng._reused) await eng.start(a.profileDir);
        await eng.connect();
        log('['+a.name+'] Chrome 就绪 (port:'+port+')');
        runner = new Runner(a, eng, rk);
        await runner.run().catch(function(e) {
          log('['+a.name+'] 错误: '+e.message);
        });
        log('['+a.name+'] 完成');
      } catch(e) {
        log('['+a.name+'] 启动失败: '+e.message);
      } finally {
        try {
          var _rr = rk.roundEnd({});
          if (_rr) log('['+a.name+'] 风控观测: 最高 ' + _rr.maxLevel + ' | 扫描 ' + _rr.scanned + ' 投递 ' + _rr.applied + ' | 时长 ' + _rr.duration_sec + 's');
        } catch (e) {}
        if (runner && (runner._loginFailed || runner._riskBlocked)) {
          // 登录失效 / 撞风控拦截 时保留浏览器窗口 —— 否则窗口一关, 人无从下手扫码/过验证码/解锁
          _keepOpenPorts.push(port);
          if (runner._riskBlocked) {
            log('['+a.name+'] ⏸ 保留浏览器窗口待人工处理风控 (端口 '+port+' | profile: '+a.profileDir+')');
            log('['+a.name+']   操作指引: 在该窗口输入验证码/解锁, 明日自动恢复投递');
          } else {
            log('['+a.name+'] ⏸ 保留浏览器窗口待人工登录 (端口 '+port+' | profile: '+a.profileDir+')');
            log('['+a.name+']   操作指引: 在该窗口完成扫码/验证码登录, 下个周期自动恢复投递');
          }
        } else if (eng._reused) {
          // 复用模式: 窗口是用户手动开的/登录的, 无论正常与否都保留
          _keepOpenPorts.push(port);
          log('['+a.name+'] ♻ 复用模式: 保留已开窗口 (端口 '+port+')');
        } else {
          eng.kill();   // 关闭 Chrome 窗口，避免泄漏
        }
        releaseLock(a.id);
      }
    })();
  });

  // ===== 卡死自检 + 心跳（2026-10-03 加固）=====
  // 旧的 120 分钟看门狗只按墙钟杀进程, 粒度粗且不落现场;
  // 这里按"真进度"判定: 7 分钟卡片指针不前进 → 判定卡死, 杀浏览器并中止本轮。
  // (2026-10-05: 阈值由 4 分钟放宽到 7 分钟 —— 实测单个关键词正常耗时就有 237 秒,
  //  且这条链路网络/平台抖动是常态, 宁可晚几分钟发现, 也不要误杀正常轮次)
  bumpProgress('本轮启动');
  var _hbTimer = setInterval(function() {
    try {
      fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({
        updated: _lastProgressAt, pid: process.pid, what: _lastProgressWhat, written: Date.now(),
      }));
    } catch (e) {}
  }, 60000);
  _hbTimer.unref();
  var _stallTimer = setInterval(function() {
    var idle = Date.now() - _lastProgressAt;
    if (idle < 7 * 60 * 1000) return;   // 2026-10-05: 4 分钟 → 7 分钟, 给抖动留余量
    dumpRing('STALL 检测: ' + Math.round(idle / 1000) + ' 秒无进度');
    log('STALL: ' + Math.round(idle / 1000) + ' 秒无任何进度 → 强制中止本轮 (杀掉浏览器, 等下周期重跑)');
    try {
      notifier.notify('🛑 自动投递卡死中止 — ' + Math.round(idle / 1000) + ' 秒无进度\n已强制结束本轮, 下个周期自动重跑\n时间: ' + new Date().toLocaleString('zh-CN'));
    } catch (e) {}
    try { _allEngines.forEach(function(e) { if (e) e.kill(); }); } catch (e) {}
    setTimeout(function() { process.exit(2); }, 3000);
  }, 30000);
  _stallTimer.unref();

  await Promise.all(runners);
  clearInterval(_stallTimer);

  log('全部完成');
  // 2026-09-10 加固: 无账号启动(全部被锁跳过)时立即退出, 不给僵死留机会
  if (_allEngines.length === 0) {
    log('本轮无账号启动(实例被跳过)，直接退出');
    process.exit(0);
  }
  if (_keepOpenPorts.length) {
    log('有 ' + _keepOpenPorts.length + ' 个账号等待人工登录, 窗口保留 → 跳过收尾等待与清理');
  } else {
    log('60秒后自动关闭 Chrome...');
    await new Promise(function(r) { setTimeout(r, 60000); });
  }

  // 清理所有账号的 Chrome（固定端口, 见 accountPort）
  for (var i = 0; i < accounts.length; i++) {
    var port = accountPort(accounts[i], i);
    if (_keepOpenPorts.indexOf(port) >= 0) {
      log('保留端口 ' + port + ' 的浏览器窗口（待人工登录）, 本轮不清理');
      continue;
    }
    try {
      var pids = require('child_process').execSync('lsof -ti :' + port + ' 2>/dev/null', { timeout: 3000 }).toString().trim();
      if (pids) pids.split('\n').forEach(function(pid) { var p = parseInt(pid, 10); if (p && p !== process.pid && p !== process.ppid) { try { process.kill(p, 'SIGKILL'); } catch(e) {} } });
    } catch(e) {}
  }

  // 2026-09-16: 退出前等待上报完成, 避免数据卡在 buffer 丢失
  log('本轮结束，正在上报剩余数据...');
  try { await jobBoard.flush(); } catch(e) {}
  log('进程退出');
  // 2026-09-10 事故根因修复: 必须显式退出。否则残留句柄(CDP连接/定时器)让事件循环
  // 不空, 进程僵死, launchd 永远认为 job 运行中 → 阻塞后续所有调度(数据断流)
  process.exit(0);
}

// 全局未捕获异常取证（2026-10-03）: 崩溃前把最近动作落盘 + 告警, 不留黑洞
process.on('uncaughtException', function(e) {
  try { dumpRing('未捕获异常'); } catch (x) {}
  try { log('FATAL 未捕获异常: ' + ((e && e.stack) || e)); } catch (x) {}
  try { notifier.notify('💀 自动投递崩溃 — ' + String((e && e.message) || e).slice(0, 200) + '\n时间: ' + new Date().toLocaleString('zh-CN')); } catch (x) {}
  process.exit(1);
});
process.on('unhandledRejection', function(e) {
  try { trace('未处理的 Promise 拒绝: ' + ((e && e.stack) || e)); } catch (x) {}
});

// 全局信号处理：确保 Chrome 被清理
var _allEngines = [];
// 2026-10-05: 登录失效时保留的浏览器窗口端口（供人工登录, 收尾时跳过清理）
var _keepOpenPorts = [];
process.on('SIGTERM', function() { _allEngines.forEach(function(e) { if (e) e.kill(); }); process.exit(0); });
process.on('SIGINT', function() { _allEngines.forEach(function(e) { if (e) e.kill(); }); process.exit(0); });

main().catch(e => { log('FATAL: '+e.message); process.exit(1); });
