const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const HumanMouse = require('./human-mouse');

// 单次 CDP 调用超时（毫秒）。超过即 reject，让上层循环重新拿回控制权。
// 2026-10-03 事故加固：原实现 cmd() 永不超时，一次 WS 回复丢失 = 整个账号永久挂起，
// 且 index.js 的健康时钟（3/5/15分钟）只在循环里检查，卡在 await 上根本轮不到。
var DEFAULT_OP_TIMEOUT = 20000;
// /json 探测超时
var CONNECT_FETCH_TIMEOUT = 3000;
var INSTANCE = require('../config/instance');
// WS 建连超时
var CONNECT_WS_TIMEOUT = 5000;

class ChromeEngine {
  constructor(opts) {
    this.port = (opts && opts.remoteDebugPort) || INSTANCE.PORT_BASE;
    this.path = (opts && opts.chromePath) || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    this.dataDir = (opts && opts.userDataDir) || INSTANCE.CHROME_DATA_DIR;
    this.opTimeout = (opts && opts.opTimeout) || DEFAULT_OP_TIMEOUT;
    this.proc = null;
    this.ws = null;
    this._mid = 0;
    this._pend = {};
    this._logger = (opts && opts.logger) || null;
    this.timeoutCount = 0;
    this.dead = false;
  }

  _log(m) {
    if (!this._logger) return;
    try { this._logger('[engine:' + this.port + '] ' + m); } catch (e) {}
  }

  async start(userDataDir) {
    var me = this;
    if (userDataDir) this.dataDir = userDataDir;
    return new Promise(function (resolve) {
      var args = [
        '--user-data-dir=' + me.dataDir,
        '--remote-debugging-port=' + me.port,
        '--remote-allow-origins=http://127.0.0.1:' + me.port,
        '--no-first-run', '--no-default-browser-check',
        '--disable-session-crashed-bubble',
        '--disable-features=SessionRestore,CalculateNativeWinOcclusion',
        // 关键: 窗口被遮挡/最小化/显示器休眠时, 页面 document.hidden=true,
        // 合成鼠标事件不做命中测试 -> 点击"报成功"但页面无反应。这三个 flag 关掉遮挡后台化。
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--window-size=1280,800',
      ];
      // ===== NetLog 落盘 (2026-10-22): 记录每次 HTTP 交互(URL/状态码/时序) 供风控反编译 =====
      // 默认开启; AUTO_APPLY_NETLOG=0 关闭; AUTO_APPLY_NETLOG_MODE=Default|IncludeSensitive|Everything
      try {
        if ((process.env.AUTO_APPLY_NETLOG || '1') !== '0') {
          var nlDir = path.join(__dirname, '..', 'logs', 'netlog');
          fs.mkdirSync(nlDir, { recursive: true });
          try {
            var olds = fs.readdirSync(nlDir).filter(function (f) { return /\.netlog$/.test(f); })
              .map(function (f) { return { f: f, t: fs.statSync(path.join(nlDir, f)).mtimeMs }; })
              .sort(function (a, b) { return b.t - a.t; });
            olds.slice(12).forEach(function (o) { try { fs.unlinkSync(path.join(nlDir, o.f)); } catch (e) {} });
          } catch (e) {}
          var label = String(me.dataDir).split('/').filter(Boolean).pop().replace(/[^a-zA-Z0-9_.-]/g, '') || ('port' + me.port);
          var nlTs = new Date().toISOString().replace(/[:.]/g, '-');
          var nlPath = path.join(nlDir, 'netlog-' + label + '-' + nlTs + '.netlog');
          var nlMode = process.env.AUTO_APPLY_NETLOG_MODE || 'Default';
          args.push('--log-net-log=' + nlPath);
          args.push('--net-log-capture-mode=' + nlMode);
          me._log('NetLog 已启用: ' + nlPath + ' (mode=' + nlMode + ')');
        }
      } catch (e) { me._log('NetLog 启用失败(忽略): ' + (e && e.message)); }
      me.proc = spawn(me.path, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      var ok = false;
      var h = function (d) { if (!ok && d.toString().indexOf('DevTools') >= 0) { ok = true; resolve(); } };
      me.proc.stdout.on('data', h);
      me.proc.stderr.on('data', h);
      me.proc.on('exit', function (code, sig) { me._log('Chrome 进程退出 code=' + code + ' signal=' + sig); });
      setTimeout(function () { if (!ok) { ok = true; resolve(); } }, 8000);
    });
  }

  async connect() {
    // 拿到第一个 page 的 WS URL，直接连（每次 fetch 都带超时，避免探测阶段挂死）
    for (var i = 0; i < 20; i++) {
      var ctl = new AbortController();
      var t = setTimeout(function () { ctl.abort(); }, CONNECT_FETCH_TIMEOUT);
      try {
        var r = await fetch('http://127.0.0.1:' + this.port + '/json', { signal: ctl.signal });
        var ts = await r.json();
        var p = ts.find(function (t2) { return t2.type === 'page'; });
        if (p && p.webSocketDebuggerUrl) { clearTimeout(t); var eng = await this._connectWS(p.webSocketDebuggerUrl); await this._installStealth(); await this._ensureVisible(); await this.restoreCookies(); this._startCookieSnap(); return eng; }
      } catch (e) {
        if (i === 0 || i % 5 === 4) this._log('connect 第' + (i + 1) + '次未就绪: ' + (e && e.message));
      } finally {
        clearTimeout(t);
      }
      await this.sleep(500);
    }
    throw new Error('cannot find page on port ' + this.port);
  }

  /** 强制页面可见/前台 (2026-10-21): 后台(hidden)窗口的输入注入被限流到 ~5s/次, 且点击不命中。
   *  连接后调用 → document.visibilityState=visible, 取消最小化, 聚焦。实测 mouseMoved 5009ms→1ms。 */
  async _ensureVisible() {
    try { await this.cmd('Page.enable', {}, 5000); } catch (e) {}
    try { await this.cmd('Page.bringToFront', {}, 5000); } catch (e) {}
    try { await this.cmd('Page.setWebLifecycleState', { state: 'active' }, 5000); } catch (e) {}
    try { await this.cmd('Emulation.setFocusEmulationEnabled', { enabled: true }, 5000); } catch (e) {}
    try {
      var w = await this.cmd('Browser.getWindowForTarget', {}, 5000);
      var wid = w && w.result && w.result.windowId;
      if (wid) await this.cmd('Browser.setWindowBounds', { windowId: wid, bounds: { windowState: 'normal' } }, 5000);
    } catch (e) {}
  }

  /** 隐藏自动化指纹: 覆盖 navigator.webdriver (替代已失效的 --disable-blink-features=AutomationControlled) */
  async _installStealth() {
    try {
      var src = "Object.defineProperty(navigator,'webdriver',{get:function(){return undefined;}});";
      await this.cmd('Page.enable', {}, 5000);
      await this.cmd('Page.addScriptToEvaluateOnNewDocument', { source: src }, 5000);
    } catch (e) { this._log('installStealth 失败(忽略): ' + (e && e.message)); }
  }

  _connectWS(url) {
    var me = this;
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return; settled = true;
        try { if (me.ws) me.ws.close(); } catch (e) {}
        me.ws = null;
        reject(new Error('CDP_WS_TIMEOUT ' + CONNECT_WS_TIMEOUT + 'ms'));
      }, CONNECT_WS_TIMEOUT);
      me.ws = new WebSocket(url);
      me._mid = 0;
      me._pend = {};
      me.ws.addEventListener('message', function (e) {
        var m = JSON.parse(e.data);
        if (m.id && me._pend[m.id]) { var cb = me._pend[m.id]; delete me._pend[m.id]; cb(m); }
      });
      me.ws.addEventListener('open', function () { if (settled) return; settled = true; clearTimeout(timer); resolve(me); });
      me.ws.addEventListener('error', function (e) {
        if (settled) return; settled = true; clearTimeout(timer);
        reject(new Error('CDP_WS_ERROR'));
      });
      me.ws.addEventListener('close', function () {
        // 连接断开：所有挂起调用立即失败，避免无限等待
        var keys = Object.keys(me._pend);
        keys.forEach(function (k) { var cb = me._pend[k]; delete me._pend[k]; cb({ __closed: true }); });
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error('CDP_WS_CLOSED')); }
      });
    });
  }

  /** 核心：所有页面操作都经过这里，带超时，永不无限等待 */
  cmd(method, params, timeoutMs) {
    var me = this;
    var to = timeoutMs || this.opTimeout;
    return new Promise(function (resolve, reject) {
      if (!me.ws) return reject(new Error('CDP_NO_WS'));
      if (me.dead) return reject(new Error('CDP_ENGINE_DEAD'));
      var id = ++me._mid;
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        delete me._pend[id];
        me.timeoutCount++;
        me._log('CDP 超时 ' + to + 'ms: ' + method + ' (累计超时 ' + me.timeoutCount + ' 次)');
        reject(new Error('CDP_TIMEOUT ' + method + ' after ' + to + 'ms'));
      }, to);
      me._pend[id] = function (m) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (m && m.__closed) {
          return reject(new Error('CDP_CONN_CLOSED ' + method));
        }
        resolve(m);
      };
      try {
        me.ws.send(JSON.stringify({ id: id, method: method, params: params || {} }));
      } catch (e) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        delete me._pend[id];
        reject(new Error('CDP_SEND_FAIL ' + method + ': ' + (e && e.message)));
      }
    });
  }

  async navigate(url) {
    // fire-and-forget: 不等待 Page.navigate 返回
    var id = ++this._mid;
    this.ws.send(JSON.stringify({ id: id, method: 'Page.enable' }));
    id = ++this._mid;
    this.ws.send(JSON.stringify({ id: id, method: 'Page.navigate', params: { url: url } }));
    // 不等待响应，直接等固定时间让页面加载
    await this.sleep(8000);
  }

  async evaluate(expr) {
    var r = await this.cmd('Runtime.evaluate', { expression: expr, returnByValue: true });
    var v = r.result;
    return v && v.result && v.result.value;
  }

  async mouseMove(x, y) {
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x, y: y, button: 'none', pointerType: 'mouse' });
  }

  async mouseClick(x, y) {
    await this.cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: x, y: y, button: 'left', clickCount: 1 });
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x, y: y, button: 'left', clickCount: 1 });
  }

  // ===== 拟人鼠标 (2026-10-21): 从当前光标位置走贝塞尔路径, 真 mousePressed/Released (isTrusted=true) =====
  /** 平滑移动到 (x,y), 触发真实 mouseover/mouseenter/mousemove (isTrusted=true) */
  async humanMoveTo(x, y, opts) {
    if (!this._mouse) this._mouse = { x: 300 + Math.random() * 400, y: 250 + Math.random() * 300 };
    await HumanMouse.humanMove(this.cmd.bind(this), this._mouse, { x: x, y: y }, opts || { width: 60 });
    this._mouse = { x: x, y: y };
  }

  /** 拟人悬停: 移动过去 + 短暂停顿等待 hover 动效 */
  async humanHover(x, y) {
    await this.humanMoveTo(x, y, { width: 80 });
    await this.sleep(120 + Math.random() * 160);
  }

  /** 拟人点击: 先贝塞尔移动到 (x,y), 停顿, 再真实按下/抬起 (事件 isTrusted=true, 不是 element.click()) */
  async humanClickAt(x, y) {
    await this.humanMoveTo(x, y, { width: 60 });
    await this.sleep(70 + Math.random() * 90);
    await this.cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: x, y: y, button: 'left', clickCount: 1 });
    await this.sleep(50 + Math.random() * 60);
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x, y: y, button: 'left', clickCount: 1 });
  }

  async rect(sel) {
    return this.evaluate('(function(){var e=document.querySelector("' + sel + '");if(!e)return null;var r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}})()');
  }

  sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ===== 登录 cookie 跨重启持久化 (2026-10-22) =====
  // 根因: 猎聘登录态由一组"会话级(session=true)" cookie 维持(__sessionId/__session_seq/fe_se/fe_nest/user_name/XSRF-TOKEN...),
  //       主鉴权 lt_auth 虽是持久 cookie, 但缺了会话 cookie 服务端仍判未登录 → Chrome 一重启就"掉登录"。
  // 修复: 定期快照 liepin cookie 落盘; 每次 connect() 若发现会话 cookie 缺失则从备份恢复(把 session cookie 重设成持久)。
  _cookieBackupPath() {
    return path.join(this.dataDir, 'cookies-backup.json');
  }
  async snapshotCookies() {
    try {
      var r = await this.cmd('Network.getAllCookies', {}, 8000);
      var cs = (r && r.result && r.result.cookies) || [];
      var keep = cs.filter(function (c) { return /liepin|lietou/i.test(c.domain || ''); });
      // 仅当存在主鉴权 cookie(lt_auth) 时才备份, 避免用"已登出"状态覆盖好备份
      if (!keep.some(function (c) { return c.name === 'lt_auth'; })) { this._log('snapshotCookies: 无 lt_auth(未登录), 不写备份'); return; }
      fs.writeFileSync(this._cookieBackupPath(), JSON.stringify({ ts: Date.now(), cookies: keep }));
      this._log('snapshotCookies: 已备份 ' + keep.length + ' 个 liepin cookie');
    } catch (e) { this._log('snapshotCookies 失败(忽略): ' + (e && e.message)); }
  }
  async restoreCookies() {
    var data;
    try { data = JSON.parse(fs.readFileSync(this._cookieBackupPath(), 'utf8')); } catch (e) { return; }
    var cs = (data && data.cookies) || [];
    if (!cs.length) return;
    if (Date.now() - (data.ts || 0) > 3 * 24 * 3600 * 1000) { this._log('restoreCookies: 备份超过3天, 跳过'); return; }
    // 已登录(lt_auth 且 __sessionId 都在)则无需恢复
    try {
      var cur = await this.cmd('Network.getAllCookies', {}, 8000);
      var curc = (cur && cur.result && cur.result.cookies) || [];
      var hasAuth = curc.some(function (c) { return c.name === 'lt_auth'; });
      var hasSid = curc.some(function (c) { return c.name === '__sessionId'; });
      if (hasAuth && hasSid) { this._log('restoreCookies: 会话 cookie 齐全, 无需恢复'); return; }
    } catch (e) {}
    var exp = Math.floor(Date.now() / 1000) + 180 * 24 * 3600;
    var ok = 0, fail = 0;
    for (var i = 0; i < cs.length; i++) {
      var c = cs[i];
      try {
        var params = { name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly, expires: exp, session: false };
        if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') params.sameSite = c.sameSite;
        await this.cmd('Network.setCookie', params, 5000);
        ok++;
      } catch (e) { fail++; }
    }
    this._log('restoreCookies: 恢复 ' + ok + '/' + cs.length + ' 个 (失败 ' + fail + ')');
  }
  _startCookieSnap() {
    var me = this;
    if (this._snapTimer) return;
    this._snapTimer = setInterval(function () { me.snapshotCookies(); }, 3 * 60 * 1000);
    if (this._snapTimer.unref) this._snapTimer.unref();
    this.snapshotCookies(); // 连接后立即快照一次, 保证备份最新
  }

  kill() {
    this.dead = true;
    // 复用模式（AUTO_APPLY_REUSE_CHROME=1）: 窗口是用户手动登录/解锁的, 绝不许杀
    // —— 只断开 WS, 按端口杀 Chrome 的步骤全部跳过
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch (e) {} this.proc = null; }
    if (this._reused) {
      if (this.ws) { try { this.ws.close(); } catch (e) {} this.ws = null; }
      this._log('复用模式: 保留窗口, 不按端口杀 Chrome (port=' + this.port + ')');
      return;
    }
    // 1. 先关闭 WebSocket（会让挂起调用立即失败）
    if (this.ws) { try { this.ws.close(); } catch (e) {} this.ws = null; }
    // 2. 尝试通过 Node child_process kill
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch (e) {} this.proc = null; }
    // 3. 关键：按端口杀 Chrome（防止进程残留）
    try {
      var port = this.port;
      var execSync = require('child_process').execSync;
      // 找到占用端口的 Chrome PID 并杀掉（排除自身，2026-09-12 事故加固）
      var out = execSync('lsof -ti :' + port + ' 2>/dev/null', { timeout: 3000 }).toString().trim();
      if (out) {
        out.split('\n').forEach(function (pid) {
          var p = parseInt(pid, 10);
          if (!p || p === process.pid || p === process.ppid) return;
          try { process.kill(p, 'SIGKILL'); } catch (e) {}
        });
      }
    } catch (e) {}
  }
}

module.exports = ChromeEngine;
