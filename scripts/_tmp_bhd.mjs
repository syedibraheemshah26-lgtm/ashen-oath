import fs from 'node:fs';
import crypto from 'node:crypto';
const DIR = 'E:\\\\Sekiro\\\\Sekiro-Shadows-Die-Twice-SteamRIP.com\\\\Sekiro';
const keys = JSON.parse(fs.readFileSync('E:\\\\tmp\\\\sekiro-tools\\\\ref\\\\sekiro-keys.json', 'utf8'));
function modPow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
function keyParts(b64) {
  const ko = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs1' });
  const jwk = ko.export({ format: 'jwk' });
  const dec = (s) => Buffer.from(s, 'base64url');
  return { n: BigInt('0x' + dec(jwk.n).toString('hex')), e: BigInt('0x' + dec(jwk.e).toString('hex')), size: dec(jwk.n).length };
}
function rsaDecrypt(data, k) {
  const size = k.size, outSize = size - 1;
  if (data.length % size) throw new Error('size ' + data.length + ' not multiple of ' + size);
  const blocks = data.length / size; const out = Buffer.alloc(blocks * outSize);
  for (let i = 0; i < blocks; i++) {
    const c = BigInt('0x' + data.subarray(i * size, (i + 1) * size).toString('hex'));
    const m = modPow(c, k.e, k.n);
    let hex = m.toString(16); if (hex.length > outSize * 2) throw new Error('overflow block ' + i); hex = hex.padStart(outSize * 2, '0');
    Buffer.from(hex, 'hex').copy(out, i * outSize);
  }
  return out;
}
for (const name of ['Data1', 'Data2', 'Data3', 'Data4', 'Data5']) {
  const k = keyParts(keys[name]);
  const enc = fs.readFileSync(DIR + '\\\\' + name + '.bhd');
  const dec = rsaDecrypt(enc, k);
  const magic = dec.subarray(0, 4).toString('latin1');
  const flag = dec.readInt8(4);
  const end = flag === 0 ? 'BE' : 'LE';
  const rd = (o, t) => t === 'i' ? (end === 'BE' ? dec.readInt32BE(o) : dec.readInt32LE(o)) : t === 'q' ? Number(end === 'BE' ? dec.readBigInt64BE(o) : dec.readBigInt64LE(o)) : (end === 'BE' ? dec.readUInt32BE(o) : dec.readUInt32LE(o));
  const version = rd(8, 'i'), size = rd(12, 'i'), bucketCount = rd(16, 'i'), bucketsOff = rd(20, 'i');
  const saltLen = rd(24, 'i'); const salt = dec.subarray(28, 28 + saltLen).toString('latin1');
  let entries = 0; let minOff = Infinity, maxEnd = 0; let aesCount = 0;
  const list = [];
  for (let b = 0; b < bucketCount; b++) {
    const cnt = rd(bucketsOff + 8 * b, 'i'), off = rd(bucketsOff + 8 * b + 4, 'i');
    for (let i = 0; i < cnt; i++) {
      const base = off + 40 * i;
      const h = rd(base, 'I'), sz = rd(base + 4, 'i'), fo = rd(base + 8, 'q'), aesOff = rd(base + 24, 'q'), unp = rd(base + 32, 'q');
      list.push({ h: h >>> 0, size: sz, off: fo, unpadded: unp, aesOff });
      entries++; minOff = Math.min(minOff, fo); maxEnd = Math.max(maxEnd, fo + sz); if (aesOff) aesCount++;
    }
  }
  console.log(name, 'magic', magic, 'flag', flag, end, 'ver', version, 'hdrSize', size, 'buckets', bucketCount, '@', bucketsOff, 'salt', JSON.stringify(salt), 'entries', entries, 'aes', aesCount, 'range', minOff, maxEnd);
  fs.writeFileSync('E:\\\\tmp\\\\sekiro-tools\\\\' + name + '-entries.json', JSON.stringify({ name, end, salt, entries: list }));
}
