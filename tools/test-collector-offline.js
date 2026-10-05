/**
 * 采集器"离线不丢数据"保证测试（2026-10-05）
 * 用户明确要求: 服务端不可达/被断开期间, 未上报的数据必须全部留在本地, 等通了再一起上报。
 *
 * 做法: 起一个本地临时 HTTP 服务端（可随时开/关), 真实走一遍
 *   服务端挂掉 → 持续采集 → 服务端恢复 → 全部补报 的完整流程。
 * 全程与真实服务端、真实缓冲文件隔离（HOME/TMPDIR/JOB_BOARD_URL 全部指向临时目录）。
 *
 * 运行: node tools/test-collector-offline.js
 */
var fs = require('fs');
var os = require('os');
var path = require('path');
var http = require('http');
var assert = require('assert');

// —— 隔离: 必须在 require 采集器之前设置（模块在加载时读取这些路径）——
var T = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-test-'));
process.env.HOME = T;
process.env.TMPDIR = T;
var PORT = 18999;
process.env.JOB_BOARD_URL = 'http://127.0.0.1:' + PORT;

var jb = require('../jobboard-collector');
var BUFFER = path.join(T, 'Library', 'Application Support', 'auto-apply', 'job-board-buffer.json');

var received = [];          // 服务端"收到"的事件（模拟真实服务端）
var server = null;

function startServer() {
  return new Promise(function (res) {
    server = http.createServer(function (req, r) {
      var body = '';
      req.on('data', function (d) { body += d; });
      req.on('end', function () {
        try {
          var payload = JSON.parse(body || '{}');
          var evts = payload.events || [];
          evts.forEach(function (e) { received.push(e); });
          r.writeHead(200, { 'Content-Type': 'application/json' });
          r.end(JSON.stringify({ ok: true, received: evts.length }));   // 与真实服务端一致的回执
        } catch (e) {
          r.writeHead(500); r.end('{"error":"bad json"}');
        }
      });
    });
    server.listen(PORT, '127.0.0.1', res);
  });
}
function stopServer() {
  return new Promise(function (res) { if (!server) return res(); try { server.close(res); } catch (e) { res(); } server = null; });
}
function bufferCount() {
  try { return JSON.parse(fs.readFileSync(BUFFER, 'utf8')).length; } catch (e) { return 0; }
}
function bufferEvents() { try { return JSON.parse(fs.readFileSync(BUFFER, 'utf8')); } catch (e) { return []; } }
var pass = 0;
function ok(msg) { console.log('  ✅ ' + msg); pass++; }

(async function () {
  jb.init('offline-test');

  // ---------- 阶段 1: 服务端不可达, 数据必须留在本地 ----------
  console.log('阶段 1: 服务端不可达（未监听端口）');
  for (var i = 1; i <= 5; i++) jb.record({ platform: 'liepin', event_type: 'applied', job_title: '职位' + i });
  await jb.flush();
  var c1 = bufferCount();
  assert(c1 >= 5, '离线期间采集的数据必须留在本地缓冲（实际 ' + c1 + '）');
  ok('离线采集 5 条 → 本地缓冲 ' + c1 + ' 条（含 upload_failure 标记）');
  assert(received.length === 0, '服务端挂掉时不应有数据到达');
  ok('确认服务端确实没收到任何数据');

  // ---------- 阶段 2: 继续离线累积（模拟持续断流数小时）----------
  console.log('阶段 2: 持续断流, 继续采集');
  for (var j = 1; j <= 20; j++) jb.record({ platform: 'boss', event_type: 'scanned', job_title: '积压职位' + j });
  await jb.flush();
  var c2 = bufferCount();
  assert(c2 >= c1 + 20, '断流期间的数据必须全部累积（实际 ' + c2 + '）');
  ok('再采集 20 条 → 本地缓冲累计 ' + c2 + ' 条, 一条没丢');

  // ---------- 阶段 3: 服务端恢复, 必须一起补报 ----------
  console.log('阶段 3: 服务端恢复');
  await startServer();
  await jb.flush();
  // 触发一次恢复标记的补报
  await jb.flush();
  var miss = [];
  for (var k = 1; k <= 5; k++) if (!received.some(function (e) { return e.job_title === '职位' + k; })) miss.push('职位' + k);
  for (var m = 1; m <= 20; m++) if (!received.some(function (e) { return e.job_title === '积压职位' + m; })) miss.push('积压职位' + m);
  assert(miss.length === 0, '恢复后必须全部补报, 缺失: ' + miss.join(','));
  ok('恢复后共补报 ' + received.length + ' 条, 断流期间的 25 条全部到达');
  assert(received.some(function (e) { return e.event_type === 'upload_failure'; }), '应采集到一次 upload_failure（真实问题）');
  assert(received.some(function (e) { return e.event_type === 'upload_recovered'; }), '应采集到一次 upload_recovered');
  ok('断流/恢复本身也作为真实问题被采集上报');
  var left = bufferCount();
  assert(left <= 2, '确认送达后本地队列应清空（残留 ' + left + '）');
  ok('确认送达的数据已从本地队列移除, 残留 ' + left + ' 条');

  // ---------- 阶段 4: 缓冲文件被写坏 → 只备份不丢弃 ----------
  console.log('阶段 4: 缓冲文件损坏');
  fs.writeFileSync(BUFFER, '{"half written json...');      // 模拟写入中途被杀
  jb.init('offline-test');                                  // 重新加载
  var corrupt = fs.readdirSync(path.dirname(BUFFER)).filter(function (f) { return f.indexOf('.corrupt-') >= 0; });
  assert(corrupt.length >= 1, '损坏文件必须备份而不是删除');
  ok('损坏文件已备份为 ' + corrupt[0]);
  jb.record({ platform: 'liepin', event_type: 'scanned', job_title: '损坏后新数据' });
  assert(bufferCount() >= 1, '损坏后仍能继续正常采集');
  ok('损坏后继续采集正常');

  // ---------- 阶段 5: 原子写（不留半截文件）----------
  console.log('阶段 5: 写入原子性');
  var tmps = fs.readdirSync(path.dirname(BUFFER)).filter(function (f) { return f.slice(-4) === '.tmp'; });
  assert(tmps.length === 0, '正常写入后不应残留 .tmp 文件');
  ok('原子写入正常（无 .tmp 残留）');

  // ---------- 阶段 6: 巨额积压分批补齐（不因单次体积上限卡死）----------
  console.log('阶段 6: 分批补齐');
  process.env.JOB_BOARD_MAX_BATCH = '5';                    // 强制每批 5 条, 便于验证分批
  delete require.cache[require.resolve('../jobboard-collector')];
  var jb2 = require('../jobboard-collector');
  jb2.init('batch-test');
  received.length = 0;
  for (var b = 1; b <= 12; b++) jb2.record({ platform: 'liepin', event_type: 'scanned', job_title: '分批' + b });
  for (var r = 0; r < 4; r++) await jb2.flush();             // 12 条 / 每批 5 → 需要 4 次（含 1 次空转）
  var got = received.filter(function (e) { return String(e.job_title || '').indexOf('分批') === 0; }).length;
  assert(got === 12, '分批上报必须补齐全部 12 条（实际 ' + got + '）');
  ok('积压 12 条 / 每批上限 5 条 → 分次全部补齐');

  await stopServer();
  console.log('\n全部通过（' + pass + ' 项断言 / 6 个阶段）   临时目录: ' + T);
  process.exit(0);
})().catch(function (e) {
  console.error('测试失败: ' + e.message);
  try { stopServer(); } catch (x) {}
  process.exit(1);
});
