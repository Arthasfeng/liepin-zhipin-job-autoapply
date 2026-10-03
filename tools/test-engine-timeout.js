/**
 * 回归测试: ChromeEngine 的 CDP 调用必须"永不无限等待"（2026-10-03 卡死事故加固）
 *
 * 事故机理: 原 cmd() 只在这些 id 的回复到达时才 resolve, 没有任何超时。
 * 一次 WS 回复丢失/连接半死 → 整个账号永久挂起, 而 index.js 的健康时钟(3/5/15分钟)
 * 只在循环里检查, 卡在 await 上根本轮不到检查 → 挂到托盘 120 分钟看门狗强杀。
 *
 * 运行: node tools/test-engine-timeout.js
 */
var ChromeEngine = require('../engine/chrome');
var assert = require('assert');

(async function () {
  var logs = [];
  var eng = new ChromeEngine({ remoteDebugPort: 19999, opTimeout: 1200, logger: function (m) { logs.push(m); } });

  // ---- 1) 无响应场景（模拟卡死）: 应超时 reject, 不能挂起 ----
  eng.ws = { send: function () {}, close: function () {} };
  var t0 = Date.now();
  var err = null;
  try { await eng.cmd('Runtime.evaluate', { expression: '1' }); } catch (e) { err = e; }
  var dt = Date.now() - t0;
  console.log('1) 无响应: err=' + (err && err.message) + ' 耗时=' + dt + 'ms');
  assert(err && /CDP_TIMEOUT/.test(err.message), '应超时拒绝');
  assert(dt >= 1000 && dt < 3500, '应在 ~1.2s 超时, 实际 ' + dt);
  assert(logs.some(function (l) { return /CDP 超时/.test(l); }), '应记录超时日志');
  console.log('   OK 超时生效, 不再无限挂起');

  // ---- 2) 正常响应场景: 返回值不受影响 ----
  eng.ws = {
    send: function (payload) {
      var m = JSON.parse(payload);
      setTimeout(function () { if (eng._pend[m.id]) eng._pend[m.id]({ id: m.id, result: { result: { value: 42 } } }); }, 50);
    },
    close: function () {},
  };
  var v = await eng.evaluate('1+1');
  console.log('2) 正常响应: 返回值=' + v);
  assert.strictEqual(v, 42);
  console.log('   OK 正常路径未受影响');

  // ---- 3) 连接断开场景: 挂起调用应立即失败, 而不是干等超时 ----
  eng.ws = { send: function () {}, close: function () {} };
  var p = eng.cmd('Runtime.evaluate', {}, 30000);
  setTimeout(function () {
    Object.keys(eng._pend).forEach(function (k) { var cb = eng._pend[k]; delete eng._pend[k]; cb({ __closed: true }); });
  }, 100);
  var t3 = Date.now();
  var err2 = null;
  try { await p; } catch (e) { err2 = e; }
  console.log('3) 连接断开: err=' + (err2 && err2.message) + ' 耗时=' + (Date.now() - t3) + 'ms（远小于 30s 超时）');
  assert(err2 && /CDP_CONN_CLOSED/.test(err2.message), '应立即失败');
  console.log('   OK 断连立即失败');

  // ---- 4) 引擎已关闭场景 ----
  eng.dead = true;
  var err3 = null;
  try { await eng.cmd('X', {}, 5000); } catch (e) { err3 = e; }
  console.log('4) 引擎已关闭: err=' + (err3 && err3.message));
  assert(err3 && /CDP_ENGINE_DEAD/.test(err3.message));
  console.log('   OK 关闭后拒绝新调用');

  console.log('\n全部通过');
})().catch(function (e) { console.error('测试失败: ' + e.message); process.exit(1); });
