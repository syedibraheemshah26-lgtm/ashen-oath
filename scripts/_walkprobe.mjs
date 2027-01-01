import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  await page.goto('http://localhost:5173/?debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(1500);
  await page.eval("(() => { const inp = __ashen.input; inp.requestLock = () => {}; const c = document.querySelector('.mode-card[data-mode=\\\"training\\\"]'); if (c) c.click(); return !!c; })()");
  await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
  await sleep(1000);
  await page.eval("window.__force = setInterval(() => { const i = __ashen.input; if (!i.enabled) i.enabled = true; }, 30); window.__wlog = []; window.__sends = []; const ni = __ashen.net; const orig = ni.input.bind(ni); ni.input = (x, z, s, a, l, p, sy) => { __sends.push({ t: +(performance.now()/1000).toFixed(2), x: +x.toFixed(2), z: +z.toFixed(2) }); return orig(x, z, s, a, l, p, sy); }; window.__wsample = setInterval(() => { const g = __ashen.game; const e = g.entities.get(g.selfId); if (!e) return; const r = e.rig; const v = r.vox; const cur = v && v.current; const clip = cur && cur.getClip ? cur.getClip().name : null; const rs = e.renderSnap; __wlog.push({ t: +(performance.now()/1000).toFixed(2), clip, st: e.last.state, ms: +(r.moveSpeed||0).toFixed(2), rx: +rs.x.toFixed(2), rz: +rs.z.toFixed(2), px: +(g.predX||0).toFixed(2), pz: +(g.predZ||0).toFixed(2), ex: +(g.predErrX||0).toFixed(2), ez: +(g.predErrZ||0).toFixed(2), lx: +e.last.x.toFixed(2), lz: +e.last.z.toFixed(2), camx: +g.camera.position.x.toFixed(2), camz: +g.camera.position.z.toFixed(2) }); }, 100); void 0");
  await sleep(400);
  const t0 = await page.eval("(() => { __ashen.input.keys.add('KeyW'); return +(performance.now()/1000).toFixed(2); })()");
  console.log('key added at', t0);
  await sleep(2600);
  const t1 = await page.eval("(() => { __ashen.input.keys.delete('KeyW'); return +(performance.now()/1000).toFixed(2); })()");
  console.log('key removed at', t1);
  await sleep(2500);
  const sends = await page.eval('__sends');
  let prev = '';
  for (const s of sends) { const k = s.x + ',' + s.z; if (k !== prev) { console.log('SEND', JSON.stringify(s)); prev = k; } }
  const log = await page.eval('__wlog');
  for (const s of log) console.log('S', JSON.stringify(s));
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
