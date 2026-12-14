// 把几张 PNG 打包成一个 .ico（Windows Vista 起支持直接内嵌 PNG）。
// 用法：node png-to-ico.mjs 输出.ico 16.png 32.png 256.png …
import fs from "node:fs";

const [out, ...files] = process.argv.slice(2);
const pngs = files.map((f) => fs.readFileSync(f));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // 保留
header.writeUInt16LE(1, 2); // 类型：图标
header.writeUInt16LE(pngs.length, 4);
const dir = Buffer.alloc(16 * pngs.length);
let offset = 6 + dir.length;
pngs.forEach((png, i) => {
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  const e = i * 16;
  dir.writeUInt8(w >= 256 ? 0 : w, e);
  dir.writeUInt8(h >= 256 ? 0 : h, e + 1);
  dir.writeUInt8(0, e + 2); // 调色板
  dir.writeUInt8(0, e + 3);
  dir.writeUInt16LE(1, e + 4); // 色彩平面
  dir.writeUInt16LE(32, e + 6); // 位深
  dir.writeUInt32LE(png.length, e + 8);
  dir.writeUInt32LE(offset, e + 12);
  offset += png.length;
});
fs.writeFileSync(out, Buffer.concat([header, dir, ...pngs]));
console.log(`wrote ${out}（${pngs.length} 个尺寸）`);
