import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  page.onConsole = (m) => { if (String(m).includes('LOD') || String(m).includes('ERROR') || String(m).includes('error')) console.log('CONSOLE', String(m).slice(0, 200)); };
  await page.goto('http://localhost:5173/?debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(1200);
  await page.eval('(() => { const inp = __ashen.input; inp.requestLock = () => {}; const c = document.querySelector(".mode-card[data-mode=" + JSON.stringify("training") + "]"); if (c) c.click(); return !!c; })()');
  await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
  await sleep(6000);
  const lod = await page.eval('(() => { const g = __ashen.game; const out = { potato: g.potato, pixel: g.pixelSize, mats: [], info: null }; g.entities.forEach((e) => { const v = e.rig.vox; if (!v) return; v.model.traverse((o) => { if (o.isSkinnedMesh) out.mats.push((o.geometry.getIndex().count / 3) + " tris / " + o.geometry.getAttribute("position").count + " verts / " + o.material.type); }); }); const r = g.renderer; r.info.autoReset = false; r.info.reset(); r.setRenderTarget(null); r.render(g.scene, g.camera); out.info = { calls: r.info.render.calls, tris: r.info.render.triangles }; r.info.autoReset = true; return out; })()');
  console.log('LOD', JSON.stringify(lod));
  await page.screenshot('potato-check', 'png');
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
