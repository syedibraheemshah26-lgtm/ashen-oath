import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  await page.goto('http://localhost:5173/?debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(1200);
  await page.eval("(() => { const inp = __ashen.input; inp.requestLock = () => {}; const c = document.querySelector('.mode-card[data-mode=\\\"training\\\"]'); if (c) c.click(); return !!c; })()");
  await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
  await sleep(1000);
  await page.eval("window.__force = setInterval(() => { const i = __ashen.input; if (!i.enabled) i.enabled = true; }, 50); window.__c = 0; const g = __ashen.game; const ofr = g.frame.bind(g); window.__fc = 0; g.frame = () => { __fc++; ofr(); }; void 0");
  for (let i = 0; i < 4; i++) {
    await sleep(2500);
    const r = await page.eval("(() => { const g = __ashen.game; const es = [...g.entities.values()]; const mats = es.map(e => { let t = 'none'; if (e.rig.vox) { let m = null; e.rig.vox.model.traverse(o => { if (!m && o.isMesh) m = o.material; }); t = m ? m.type : 'none'; } return t; }); const info = g.renderer.info; const n = __fc; __fc = 0; return { fps: +g.fps.toFixed(1), potato: g.potato, lite: g.lite, pixel: g.pixelSize, outDiv: g.outDiv, degrade: g.degradeLevel, rt: g.rt.width + 'x' + g.rt.height, canvas: g.renderer.domElement.width + 'x' + g.renderer.domElement.height, mats, calls: info.render.calls, tris: info.render.triangles, frames: n, tier: g.tierLabel }; })()");
    console.log(JSON.stringify(r));
  }
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
