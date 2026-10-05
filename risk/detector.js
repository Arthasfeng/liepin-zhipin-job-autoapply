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
    return JSON.stringify({
      url: String(location.href || ''),
      title: String(document.title || ''),
      length: t.length,
      overlays: overlays,
      iframes: iframes,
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
    // 覆盖层/iframe 只作为"辅助线索"记录, 不单独升级等级（避免把普通弹窗误判成风控）
    return {
      level: r.level, hits: r.hits, ok: true,
      url: d.url || '', title: d.title || '', textLength: d.length || 0,
      overlays: d.overlays || 0, iframes: d.iframes || 0, ts,
    };
  } catch (e) {
    return { level: 'L0', hits: [], ok: false, error: String((e && e.message) || e), ts };
  }
}

module.exports = { detect, PROBE };
