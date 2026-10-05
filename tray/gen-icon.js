// 生成简约太阳图标（48x48 高质量 → 缩放到 18x18）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function createSunPNG() {
  var s = 48;
  var raw = Buffer.alloc(s * s * 4 + s);
  
  for (var y = 0; y < s; y++) {
    raw[y * (s * 4 + 1)] = 0;
    for (var x = 0; x < s; x++) {
      var i = y * (s * 4 + 1) + 1 + x * 4;
      var cx = x - s/2 + 0.5, cy = y - s/2 + 0.5;
      var dist = Math.sqrt(cx*cx + cy*cy);
      var angle = Math.atan2(cy, cx);
      
      // 太阳中心圆 (r=11)
      if (dist < 11) {
        var fade = Math.max(0.3, 1 - dist/14);
        raw[i] = 255; raw[i+1] = Math.round(180 * fade); raw[i+2] = Math.round(50 * fade); raw[i+3] = 255;
      }
      // 光线: 8条
      else if (dist > 12 && dist < 20) {
        var closest = Math.round(angle / (Math.PI/4)) * (Math.PI/4);
        var diff = Math.abs(angle - closest);
        if (diff < 0.22) {
          var bright = Math.max(0, 1 - (dist - 12) / 8);
          var alpha = Math.round(200 * bright * bright);
          if (alpha > 5) {
            raw[i] = 255; raw[i+1] = 200; raw[i+2] = 60; raw[i+3] = alpha;
          }
        }
      }
    }
  }
  
  function crc32(buf) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < buf.length; i++) { c ^= buf[i]; for (var j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xEDB88320 : 0); }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  
  function chunk(type, data) {
    var len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    var typeB = Buffer.from(type);
    var crcData = Buffer.concat([typeB, data]);
    var crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(crcData), 0);
    return Buffer.concat([len, typeB, data, crc]);
  }
  
  var ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(s, 0); ihdr.writeUInt32BE(s, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  
  var compressed = zlib.deflateSync(raw);
  var sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
}

var png = createSunPNG();
fs.writeFileSync(path.join(__dirname, 'tray-icon.png'), png);
console.log('Sun icon created: ' + png.length + ' bytes');
