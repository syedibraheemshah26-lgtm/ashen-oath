
import fs from 'node:fs';
const d = 'E:\\Sekiro\\Sekiro-Shadows-Die-Twice-SteamRIP.com\\Sekiro';
const files = ['sekiro.exe', 'sekiro.cdx', '_OptimizationBackup\\sekiro_native10.exe.stock', '_OptimizationBackup\\sekiro_FL10_patched.exe.stock', '_OptimizationBackup\\sekiro_native10.exe', 'pack.dat', 'steam_api64.dll', 'steam_api64.cdx'];
for (const f of files) {
  let p = d + '\\' + f; if (!fs.existsSync(p)) { console.log(f, 'missing'); continue; }
  const sz = fs.statSync(p).size; const fd = fs.openSync(p, 'r'); const CH = 8 * 1024 * 1024; const buf = Buffer.alloc(CH); let off = 0; const found = [];
  while (off < sz) { const n = fs.readSync(fd, buf, 0, CH, off); if (!n) break; const s = buf.toString('latin1', 0, n);
    let i = 0; while ((i = s.indexOf('BEGIN RSA PUBLIC KEY', i)) >= 0) { const start = s.lastIndexOf('-----', i); found.push(start + off); i += 10; }
    const j0 = s.indexOf('BHD5'); if (j0 >= 0) found.push('BHD5@' + (off + j0));
    off += n - 64; if (off < 0) off = 0; if (n < CH) break;
  }
  fs.closeSync(fd);
  console.log(f, 'size', sz, 'found', JSON.stringify(found.slice(0, 12)));
}
