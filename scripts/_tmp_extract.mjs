import fs from 'node:fs';
const T = 'E:\\tmp\\sekiro-tools\\';
const dict = fs.readFileSync(T + 'ref\\SekiroDictionary.txt', 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const hashPath = (p) => { let h = 0; for (let i = 0; i < p.length; i++) h = (Math.imul(h, 37) + p.charCodeAt(i)) >>> 0; return h; };
const byHash = new Map();
for (const p of dict) {
  let t = p.split('\\').join('/').toLowerCase();
  if (!t.startsWith('/')) t = '/' + t;
  byHash.set(hashPath(t), t);
}
const all = [];
for (const name of ['Data1', 'Data2', 'Data3', 'Data4', 'Data5']) {
  const j = JSON.parse(fs.readFileSync(T + name + '-entries.json', 'utf8'));
  let named = 0;
  for (const e of j.entries) { const p = byHash.get(e.h); if (p) named++; all.push({ arch: name, ...e, path: p || null }); }
  console.log(name, 'entries', j.entries.length, 'named', named);
}
const matched = all.filter((e) => e.path);
console.log('total named', matched.length, 'of', all.length);
fs.writeFileSync(T + 'catalog.json', JSON.stringify(all));
for (const e of matched.filter((e) => e.path.startsWith('/chr/c0000.'))) console.log(e.arch, e.path, 'size', e.size, 'unpadded', e.unpadded, 'off', e.off, 'aes', e.aesOff);
const sample = matched.filter((e) => e.path.includes('anibnd')).slice(0, 8);
console.log('anibnd samples:', sample.map((e) => e.arch + ':' + e.path).join('  '));
