/**
 * 页面级风控识别器 —— 影子模式（2026-10-05）
 *
 * 只做一件事: 把当前页面的"风控痕迹"读出来并分级。不做任何动作、不点击、不修改页面。
 * 影子模式的意义（用户要求）: 先量准误报/漏报, 再谈干预 —— 否则容易"做太过"或"完全没做到"。
 *
 * 用法: const sig = await detect(engine);
 *       sig = { level:'L0'|'L1'|...|'L4', hits:[tag...], url, title, ts, ok:true|false }
 */
const { classify } = require('./levels');

// 在页面里执行的探针: 只读取, 不修改（保证影子模式无副作用）
const PROBE = `(function () {
  try {
    var t = '';
    try { t = (document.body && document.body.innerText) || ''; } catch (e) {}
    if (t.length > 6000) t = t.slice(0, 6000);
    var overlays = 0, iframes = 0;
    try { overlays = document.querySelectorAll('[class*="captcha" i],[class*="verify" i],[class*="slider" i],[class*="dialog" i],[class*="modal" i]').length; } catch (e) {}
    try { iframes = document.querySelectorAll('iframe').length; } catch (e) {}
    // 2026-10-20: 验证码浮层/iframe 专项探测
    // 背景: Boss 极验滑块常在不含"验证码"文字的 iframe 里; 原先只扫 innerText → 漏报。
    var capSel = '[class*="captcha" i],[id*="captcha" i],[class*="geetest" i],[id*="geetest" i],[class*="yidun" i],[class*="nc_1" i],[class*="verify" i],[class*="slider" i],iframe[src*="captcha" i],iframe[src*="geetest" i],iframe[src*="verify" i],iframe[src*="yidun" i],iframe[src*="challenge" i]';
    var capVisible = false, capCount = 0, capRect = '';
    try {
      var nodes = document.querySelectorAll(capSel);
      capCount = nodes.length;
      for (var ci = 0; ci < nodes.length; ci++) {
        var el = nodes[ci];
        var rc = el.getBoundingClientRect();
        var vis = rc.width > 20 && rc.height > 20;
        if (el.tagName !== 'IFRAME' && el.offsetParent === null) vis = false;
        if (vis) { capVisible = true; capRect = Math.round(rc.width) + 'x' + Math.round(rc.height); break; }
      }
    } catch (e) {}
    return JSON.stringify({
      url: String(location.href || ''),
      title: String(document.title || ''),
      length: t.length,
      overlays: overlays,
      iframes: iframes,
      capVisible: capVisible,
      capCount: capCount,
      capRect: capRect,
      text: t
    });
  } catch (e) { return JSON.stringify({ error: String(e && e.message || e) }); }
})()`;

/**
 * 识别当前页面。任何异常都不抛出（旁路设计: 识别器绝不能影响投递主流程）
 */
async function detect(engine) {
  const ts = new Date().toISOString();
  try {
    const raw = await engine.evaluate(PROBE);
    let d = null;
    if (typeof raw === 'string') { try { d = JSON.parse(raw); } catch (e) { d = null; } }
    else if (raw && typeof raw === 'object') { d = raw; }
    if (!d || d.error) return { level: 'L0', hits: [], ok: false, error: (d && d.error) || 'probe_failed', ts };
    const r = classify(d.text || '', d.url || '');
    let level = r.level, hits = (r.hits || []).slice();
    // 2026-10-20: 可见验证码浮层/iframe → 至少 L2 (Boss 极验常无文字, 仅靠文本会漏报)
    if (d.capVisible && level === 'L0') { level = 'L2'; hits.push('captcha_visible'); }
    return {
      level: level, hits: hits, ok: true,
      url: d.url || '', title: d.title || '', textLength: d.length || 0,
      overlays: d.overlays || 0, iframes: d.iframes || 0,
      capVisible: !!d.capVisible, capCount: d.capCount || 0, capRect: d.capRect || '', ts,
    };
  } catch (e) {
    return { level: 'L0', hits: [], ok: false, error: String((e && e.message) || e), ts };
  }
}

module.exports = { detect, PROBE };
