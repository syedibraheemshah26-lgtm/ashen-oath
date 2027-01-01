// List the frames inside build/icon.ico and dump the largest PNG frame to artifacts/icon-256.png
import fs from 'node:fs';
const b = fs.readFileSync('build/icon.ico');
const n = b.readUInt16LE(4);
console.log('frames', n);
let best = null;
for (let i = 0; i < n; i++) {
  const o = 6 + i * 16;
  const w = b[o] || 256, h = b[o + 1] || 256;
  const bytes = b.readUInt32LE(o + 8);
  const off = b.readUInt32LE(o + 12);
  const sig = b.subarray(off, off + 4).toString('hex');
  console.log(w + 'x' + h, 'bytes', bytes, 'sig', sig);
  if (sig === '89504e47' && (!best || w > best.w)) best = { w, h, bytes, off };
}
if (best) { fs.writeFileSync('artifacts/icon-256.png', b.subarray(best.off, best.off + best.bytes)); console.log('dumped', best.w + 'x' + best.h, 'png'); }
