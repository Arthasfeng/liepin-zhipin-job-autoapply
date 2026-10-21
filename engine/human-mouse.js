// engine/human-mouse.js — 零依赖拟人鼠标轨迹 (移植 ghost-cursor / bezier-mouse-js 的数学)
// 三次贝塞尔曲线 + Fitts 定律定步数 + smoothstep 加减速 + 微抖动 + 过冲回补 + 随机延迟
'use strict';

function rand(a, b) { return a + Math.random() * (b - a); }
function hypot(dx, dy) { return Math.sqrt(dx * dx + dy * dy); }

// Fitts 定律: 目标越远、目标越小 → 步数越多 (动作更难)
function fittsSteps(dist, width) {
  var id = Math.log2(dist / Math.max(width, 1) + 1); // index of difficulty
  var n = Math.round(8 + id * 9);
  return Math.max(8, Math.min(90, n));
}

// 生成一条拟人贝塞尔路径 (点数组, 最后一点精确落在 to)
function bezierPath(from, to, opts) {
  opts = opts || {};
  var dist = hypot(to.x - from.x, to.y - from.y);
  var spread = dist * (opts.spreadFactor != null ? opts.spreadFactor : 0.35);
  var side = Math.random() < 0.5 ? 1 : -1; // 弧线只往一侧弯(人不会乱甩)

  // 两个控制点: 沿主轴随机位置 + 单侧随机偏移
  var c1 = {
    x: from.x + (to.x - from.x) * rand(0.15, 0.35) + side * rand(0, spread) * rand(0.25, 1),
    y: from.y + (to.y - from.y) * rand(0.10, 0.30) + rand(-spread * 0.4, spread * 0.4)
  };
  var c2 = {
    x: from.x + (to.x - from.x) * rand(0.65, 0.90) + side * rand(0, spread) * rand(0.25, 1),
    y: from.y + (to.y - from.y) * rand(0.70, 0.95) + rand(-spread * 0.3, spread * 0.3)
  };

  var n = fittsSteps(dist, opts.width || 40);
  var pts = [];
  for (var i = 1; i <= n; i++) {
    var t = i / n;
    var te = t * t * (3 - 2 * t); // smoothstep: 起步慢→中途快→临近减速
    var mt = 1 - te;
    var x = mt*mt*mt*from.x + 3*mt*mt*te*c1.x + 3*mt*te*te*c2.x + te*te*te*to.x;
    var y = mt*mt*mt*from.y + 3*mt*mt*te*c1.y + 3*mt*te*te*c2.y + te*te*te*to.y;
    // 微抖动: 越接近目标抖动越小(人瞄准时会收住)
    var j = (1 - te) * 1.4;
    x += rand(-j, j); y += rand(-j, j);
    pts.push({ x: Math.round(x), y: Math.round(y) });
  }
  pts[pts.length - 1] = { x: Math.round(to.x), y: Math.round(to.y) }; // 精确落点
  return pts;
}

// 过冲: 远距离时先越过目标一点再回补(真人常这样)
function overshootPath(from, to, opts) {
  opts = opts || {};
  var threshold = opts.overshootThreshold != null ? opts.overshootThreshold : 500;
  var dist = hypot(to.x - from.x, to.y - from.y);
  if (dist <= threshold) return bezierPath(from, to, opts);
  var ang = Math.atan2(to.y - from.y, to.x - from.x);
  var over = rand(30, 120);
  var mid = { x: to.x + Math.cos(ang) * over + rand(-20, 20), y: to.y + Math.sin(ang) * over + rand(-20, 20) };
  return bezierPath(from, mid, opts).concat(bezierPath(mid, to, opts));
}

// 沿路径逐步派发 CDP mouseMoved (cmdFn = engine.cmd), 步间随机延迟
async function humanMove(cmdFn, from, to, opts) {
  opts = opts || {};
  var pts = overshootPath(from, to, opts);
  for (var i = 0; i < pts.length; i++) {
    await cmdFn('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: pts[i].x, y: pts[i].y, button: 'none', pointerType: 'mouse'
    });
    var prog = i / pts.length;
    // 中段快(延迟小), 首尾慢(延迟大); 再加随机
    var delay = (prog < 0.15 || prog > 0.85 ? 22 : 8) + Math.random() * 12;
    await new Promise(function (r) { setTimeout(r, delay); });
  }
  return pts[pts.length - 1];
}

module.exports = { bezierPath: bezierPath, overshootPath: overshootPath, humanMove: humanMove, fittsSteps: fittsSteps };
