// Packs the rendered PNGs from artifacts/icon into one Windows icon (build/icon.ico).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'artifacts', 'icon');
const OUT = path.join(ROOT, 'build', 'icon.ico');
const sizes = [256, 128, 64, 48, 32, 16];
const images = sizes.map((s) => ({ s, data: fs.readFileSync(path.join(SRC, `icon-${s}.png`)) }));

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
const dir = Buffer.alloc(16 * images.length);
let offset = 6 + dir.length;
images.forEach((img, i) => {
  const o = i * 16;
  dir.writeUInt8(img.s >= 256 ? 0 : img.s, o);
  dir.writeUInt8(img.s >= 256 ? 0 : img.s, o + 1);
  dir.writeUInt8(0, o + 2);
  dir.writeUInt8(0, o + 3);
  dir.writeUInt16LE(1, o + 4);
  dir.writeUInt16LE(32, o + 6);
  dir.writeUInt32LE(img.data.length, o + 8);
  dir.writeUInt32LE(offset, o + 12);
  offset += img.data.length;
});
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, Buffer.concat([header, dir, ...images.map((i) => i.data)]));
console.log('wrote', OUT, fs.statSync(OUT).size, 'bytes');
