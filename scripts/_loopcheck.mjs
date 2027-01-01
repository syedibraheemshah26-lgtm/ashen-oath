import { SEKIRO_CLIPS } from '../src/game/sekiroClips.ts';
const norm = (a) => { a = (a + Math.PI) % (2 * Math.PI); if (a < 0) a += 2 * Math.PI; return a - Math.PI; };
const D = 180 / Math.PI;
for (const c of SEKIRO_CLIPS) {
  const k = c.keys; const n = k.length;
  const a = k[0], b = k[n - 1];
  let gapRot = 0, gapBone = '';
  for (const bone of Object.keys(a.p)) {
    const ea = a.p[bone], eb = b.p[bone];
    if (!ea || !eb) continue;
    const d = Math.max(Math.abs(norm(eb[0] - ea[0])), Math.abs(norm(eb[1] - ea[1])), Math.abs(norm(eb[2] - ea[2]))) * D;
    if (d > gapRot) { gapRot = d; gapBone = bone; }
  }
  let gapPos = Math.hypot(b.fwd - a.fwd, b.dx - a.dx, b.drop - a.drop);
  // max per-frame angular change (top 3)
  const jumps = [];
  for (let i = 1; i < n; i++) {
    let m = 0, mb = '';
    for (const bone of Object.keys(k[i].p)) {
      const ea = k[i - 1].p[bone], eb = k[i].p[bone];
      if (!ea || !eb) continue;
      const d = Math.max(Math.abs(norm(eb[0] - ea[0])), Math.abs(norm(eb[1] - ea[1])), Math.abs(norm(eb[2] - ea[2]))) * D;
      if (d > m) { m = d; mb = bone; }
    }
    jumps.push({ t: k[i].t, d: m, b: mb });
  }
  jumps.sort((x, y) => y.d - x.d);
  const top = jumps.slice(0, 3).map(j => j.d.toFixed(0) + '@' + j.b + ':' + j.t.toFixed(2)).join(' ');
  let fw = [1e9, -1e9], dr = [1e9, -1e9];
  for (const q of k) { fw[0] = Math.min(fw[0], q.fwd); fw[1] = Math.max(fw[1], q.fwd); dr[0] = Math.min(dr[0], q.drop); dr[1] = Math.max(dr[1], q.drop); }
  console.log(c.name.padEnd(10), 'dur', c.dur.toFixed(2), 'keys', String(n).padStart(3), '| loop gap rot', gapRot.toFixed(1).padStart(5) + 'deg@' + gapBone.padEnd(10), 'root', gapPos.toFixed(1).padStart(5), '| fwd', fw.map(x => x.toFixed(1)).join('..'), 'drop', dr.map(x => x.toFixed(1)).join('..'), '| top steps', top);
}