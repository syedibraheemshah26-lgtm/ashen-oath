import fs from 'node:fs';
import crypto from 'node:crypto';
const T = 'E:\\tmp\\sekiro-tools\\';
const DIR = 'E:\\Sekiro\\Sekiro-Shadows-Die-Twice-SteamRIP.com\\Sekiro\\';
const OUT = T + 'export\\';
fs.mkdirSync(OUT, { recursive: true });
const cat = JSON.parse(fs.readFileSync(T + 'catalog.json', 'utf8'));
const rsa = JSON.parse(fs.readFileSync(T + 'ref\\sekiro-keys.json', 'utf8'));
function modPow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
function keyParts(b64) { const ko = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs1' }); const jwk = ko.export({ format: 'jwk' }); const dec = (s) => Buffer.from(s, 'base64url'); return { n: BigInt('0x' + dec(jwk.n).toString('hex')), e: BigInt('0x' + dec(jwk.e).toString('hex')), size: dec(jwk.n).length }; }
function rsaDecrypt(data, k) { const size = k.size, outSize = size - 1; const blocks = data.length / size; const out = Buffer.alloc(blocks * outSize); for (let i = 0; i < blocks; i++) { const c = BigInt('0x' + data.subarray(i * size, (i + 1) * size).toString('hex')); const m = modPow(c, k.e, k.n); let hex = m.toString(16); hex = hex.padStart(outSize * 2, '0'); Buffer.from(hex, 'hex').copy(out, i * outSize); } return out; }
const hdrCache = {};
function header(arch) {
  if (hdrCache[arch]) return hdrCache[arch];
  const dec = rsaDecrypt(fs.readFileSync(DIR + arch + '.bhd'), keyParts(rsa[arch]));
  return (hdrCache[arch] = { dec, end: dec.readInt8(4) === 0 ? 'BE' : 'LE' });
}
const rd = (dec, end, o, t) => t === 'i' ? (end === 'BE' ? dec.readInt32BE(o) : dec.readInt32LE(o)) : t === 'q' ? Number(end === 'BE' ? dec.readBigInt64BE(o) : dec.readBigInt64LE(o)) : (end === 'BE' ? dec.readUInt32BE(o) : dec.readUInt32LE(o));
function extract(e) {
  const { dec, end } = header(e.arch);
  const fd = fs.openSync(DIR + e.arch + '.bdt', 'r');
  const buf = Buffer.alloc(e.size); fs.readSync(fd, buf, 0, e.size, e.off); fs.closeSync(fd);
  let ranges = [];
  if (e.aesOff) {
    const key = dec.subarray(e.aesOff, e.aesOff + 16);
    const count = rd(dec, end, e.aesOff + 16, 'i');
    for (let i = 0; i < count; i++) { const a = rd(dec, end, e.aesOff + 20 + 16 * i, 'q'), b = rd(dec, end, e.aesOff + 28 + 16 * i, 'q'); if (a !== -1 && b !== -1 && a !== b) ranges.push([a, b]); }
    for (const [a, b] of ranges) {
      const len = b - a; if (len <= 0 || a < 0 || b > buf.length) continue;
      const d = crypto.createDecipheriv('aes-128-ecb', key, null); d.setAutoPadding(false);
      const out = Buffer.concat([d.update(buf.subarray(a, b)), d.final()]); out.copy(buf, a);
    }
  }
  let fileSize = buf.length; if (e.unpadded > 0 && e.unpadded <= e.size) fileSize = e.unpadded;
  return { buf: buf.subarray(0, fileSize), ranges, key: e.aesOff ? dec.subarray(e.aesOff, e.aesOff + 16).toString('hex') : null };
}
const targets = process.argv.slice(2);
for (const p of targets) {
  const e = cat.find((x) => x.path === p); if (!e) { console.log('not found', p); continue; }
  const { buf, ranges, key } = extract(e);
  const name = p.split('/').pop();
  fs.writeFileSync(OUT + name, buf);
  console.log(p, e.arch, 'size', buf.length, 'aesKey', key, 'ranges', JSON.stringify(ranges), 'head', buf.subarray(0, 48).toString('hex').replace(/(..)/g, '$1 '), '|', JSON.stringify(buf.subarray(0, 32).toString('latin1')));
}
