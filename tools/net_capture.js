#!/usr/bin/env node
// 独立 CDP 网络抓包观察器（只读，不改页面）：记录每个请求 方法/URL/状态码/请求体(method POST 的 postData)
// 用法: node net_capture.js [port] [seconds]   例: node net_capture.js 9224 30
// 输出: logs/net/net-<port>-<ts>.jsonl  (每条完成请求一行 JSON) + 控制台实时打印"关心的"请求(含请求体)
const fs = require('fs'), path = require('path'), http = require('http');
const port = +process.argv[2] || 9224;
const secs = +process.argv[3] || 30;
const outDir = path.join(__dirname, '..', 'logs', 'net');
fs.mkdirSync(outDir, { recursive: true });
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const outFile = path.join(outDir, 'net-' + port + '-' + ts + '.jsonl');
const out = fs.createWriteStream(outFile, { flags: 'a' });
const getJSON = (u) => new Promise((res, rej) => { http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); }).on('error', rej); });
const INT = /apmplus\.volces|lietou-static.*security|\/api\/|liepin\.com\/api|safe\.liepin|captcha|api-passport|api-security|risk|verify|track|collect|beacon|report/i;
(async () => {
  let list; try { list = await getJSON('http://127.0.0.1:' + port + '/json/list'); } catch (e) { console.log('无法连接端口 ' + port + ': ' + e.message); process.exit(1); }
  const page = list.find(t => t.type === 'page'); if (!page) { console.log('端口 ' + port + ' 无 page target'); process.exit(1); }
  console.log('attach 端口' + port + ' -> ' + String(page.url).slice(0, 80));
  const sock = new WebSocket(page.webSocketDebuggerUrl); let mid = 0; const pend = {}; const reqs = {};
  const send = (method, params) => new Promise(res => { const id = ++mid; pend[id] = res; sock.send(JSON.stringify({ id, method, params: params || {} })); });
  sock.addEventListener('open', async () => {
    await send('Network.enable', { maxPostDataSize: 65536 });
    await send('Network.setCacheDisabled', { cacheDisabled: false });
    const nav = process.argv[4];
    if (nav) { try { await send('Page.enable', {}); await send('Page.navigate', { url: nav }); console.log('navigate -> ' + nav); } catch (e) { console.log('navigate 失败: ' + e.message); } }
    console.log('Network.enable OK —— 抓包 ' + secs + ' 秒，落盘: ' + outFile);
    setTimeout(() => { console.log('抓包结束，文件: ' + outFile + ' (' + (fs.existsSync(outFile) ? fs.statSync(outFile).size : 0) + ' bytes)'); try { sock.close(); } catch (e) {} process.exit(0); }, secs * 1000);
  });
  sock.addEventListener('message', ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.id && pend[m.id]) { pend[m.id](m.result); delete pend[m.id]; return; }
    const p = m.params || {};
    if (m.method === 'Network.requestWillBeSent') {
      const r = p.request || {};
      reqs[p.requestId] = { url: r.url, method: r.method, postData: r.postData || '', type: p.type, t: p.wallTime || Date.now() / 1000, status: '', mime: '', err: '' };
    } else if (m.method === 'Network.responseReceived') {
      const R = reqs[p.requestId]; if (R) { const R2 = p.response || {}; R.status = R2.status; R.mime = R2.mimeType; }
    } else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
      const R = reqs[p.requestId]; if (!R) return;
      R.err = p.errorText || '';
      out.write(JSON.stringify({ t: new Date(R.t * 1000).toISOString(), status: R.status, method: R.method, url: R.url, type: R.type, mime: R.mime, post: (R.postData || '').slice(0, 8000), err: R.err }) + '\n');
      const interesting = INT.test(R.url) || (R.postData && R.postData.length > 0) || (R.status >= 300);
      if (interesting) {
        console.log((R.status || '---') + ' ' + R.method + ' ' + R.url.slice(0, 100) + (R.err ? '  [ERR ' + R.err + ']' : ''));
        if (R.postData) console.log('    body: ' + R.postData.slice(0, 500));
      }
      delete reqs[p.requestId];
    }
  });
  sock.addEventListener('error', e => console.log('ws error: ' + (e && e.message ? e.message : e)));
})();
