// tools/human_mouse_demo.js — 对比"现在(直线5步)" vs "拟人(贝塞尔)"轨迹, 直观看出差别
'use strict';
var HM = require('../engine/human-mouse.js');

function stats(name, pts) {
  var pathLen = 0, maxDev = 0;
  var x0 = pts[0].x, y0 = pts[0].y, x1 = pts[pts.length-1].x, y1 = pts[pts.length-1].y;
  var dx = x1-x0, dy = y1-y0, L = Math.sqrt(dx*dx+dy*dy) || 1;
  for (var i=1;i<pts.length;i++) pathLen += Math.hypot(pts[i].x-pts[i-1].x, pts[i].y-pts[i-1].y);
  for (var j=0;j<pts.length;j++){ // 到直线的垂直距离
    var dev = Math.abs(dy*pts[j].x - dx*pts[j].y + x1*y0 - y1*x0) / L;
    if (dev>maxDev) maxDev = dev;
  }
  console.log('【'+name+'】 点数='+pts.length+' | 路径长='+pathLen.toFixed(1)+' | 直线长='+L.toFixed(1)+
              ' | 弯曲比='+(pathLen/L).toFixed(2)+' | 最大偏离直线='+maxDev.toFixed(1)+'px');
  return { pts: pts };
}

function plot(pts, W, H) {
  var grid = []; for (var y=0;y<H;y++){ grid.push(new Array(W).fill(' ')); }
  var xs = pts.map(p=>p.x), ys = pts.map(p=>p.y);
  var minx=Math.min(...xs), maxx=Math.max(...xs)||1, miny=Math.min(...ys), maxy=Math.max(...ys)||1;
  pts.forEach(function(p){
    var gx = Math.round((p.x-minx)/((maxx-minx)||1)*(W-1));
    var gy = Math.round((p.y-miny)/((maxy-miny)||1)*(H-1));
    grid[H-1-gy][gx] = '*';
  });
  grid.forEach(r=>console.log('  |'+r.join('')));
}

var from = {x:100,y:100}, to = {x:600,y:400}, width=60;

// 1) 现在的"直线5步"
var straight = [];
for (var i=0;i<=5;i++) straight.push({x:Math.round(from.x+(to.x-from.x)*i/5), y:Math.round(from.y+(to.y-from.y)*i/5)});
stats('现在: 直线5步', straight);

// 2) 现在的"单点瞬移点击"(0 步移动, 直接按下) —— 无法画路径
console.log('【现在: 单点瞬移点击】 移动步数=0 (指针没走过去就按下) ← 最致命\n');

// 3) 拟人贝塞尔
var human = HM.overshootPath(from, to, {width:width});
var s = stats('拟人: 贝塞尔+过冲', human);
console.log('');
console.log('=== 拟人路径 ASCII 示意 (终点右上) ===');
plot(human, 60, 14);
console.log('');
console.log('=== 前8个点(带加速度感) ===');
human.slice(0,8).forEach((p,i)=>console.log('  step'+i+': ('+p.x+','+p.y+')'));

// 4) 速度分布: 相邻点距离(步长)反映加速度
var steps = [];
for (var k=1;k<human.length;k++) steps.push(Math.round(Math.hypot(human[k].x-human[k-1].x, human[k].y-human[k-1].y)));
console.log('');
console.log('=== 每步移动距离(前中后采样, 应呈 小→大→小) ===');
console.log('  前:'+steps.slice(0,5).join(',')+'  中:'+steps.slice(Math.floor(steps.length/2)-2,Math.floor(steps.length/2)+3).join(',')+'  后:'+steps.slice(-5).join(','));
