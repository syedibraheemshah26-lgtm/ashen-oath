
import fs from 'node:fs';
import crypto from 'node:crypto';
const keysPy = fs.readFileSync('E:\\tmp\\sekiro-tools\\ref\\bhd5_keys.py', 'utf8');
const secStart = keysPy.indexOf('"Sekiro"');
const secEnd = keysPy.indexOf('"Elden Ring"', secStart);
const sec = keysPy.slice(secStart, secEnd > 0 ? secEnd : undefined);
console.log('sekiro section length', sec.length, 'head:', sec.slice(0, 120).replace(/\n/g, ' | '));
// find "DataN": ( "..." "..." ) blocks
const re = /"(Data\d|DLC\w*)":\s*\(([^)]*)\)/g; let m; const keys = {};
while ((m = re.exec(sec))) { const b64 = m[2].match(/"[A-Za-z0-9+/=]+"/g).map((s) => s.slice(1, -1)).join(''); keys[m[1]] = b64; }
for (const k of Object.keys(keys)) {
  const der = Buffer.from(keys[k], 'base64');
  // parse PKCS#1 RSAPublicKey: SEQ { INT n, INT e }
  let p = 0; const rd = () => { const tag = der[p++]; let len = der[p++]; if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + der[p++]; } const v = der.subarray(p, p + len); p += len; return v; };
  rd(); const nb = rd(); const eb = rd();
  console.log(k, 'der', der.length, 'nBytes', nb.length, 'e', BigInt('0x' + (eb.length ? eb.toString('hex') : '0')).toString());
}
fs.writeFileSync('E:\\tmp\\sekiro-tools\\ref\\sekiro-keys.json', JSON.stringify(keys, null, 1));
