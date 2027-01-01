import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  await page.goto('http://localhost:5173/?debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(1200);
  await page.eval('(() => { const inp = __ashen.input; inp.requestLock = () => {}; const c = document.querySelector(".mode-card[data-mode=" + JSON.stringify("training") + "]"); if (c) c.click(); return !!c; })()');
  await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
  await page.eval('window.__force = setInterval(() => { const i = __ashen.input; if (!i.enabled) i.enabled = true; }, 50); const g = __ashen.game; window.__m = { steps: 0, stepT: 0 }; const os = g.step.bind(g); g.step = () => { const t = performance.now(); os(); __m.steps++; __m.stepT += performance.now() - t; }; void 0');
  await sleep(5500);
  const st = await page.eval('(() => { const g = __ashen.game; return { potato: g.potato, pixel: g.pixelSize, degrade: g.degradeLevel, canvas: g.renderer.domElement.width + "x" + g.renderer.domElement.height, ent: g.entities.size }; })()');
  console.log('STATE', JSON.stringify(st));
  const bench = async (label, setup, ms = 2500) => {
    await page.eval(setup);
    await sleep(250);
    await page.eval('(() => { __m.steps = 0; __m.stepT = 0; window.__bm = performance.now(); })()');
    await sleep(ms);
    const r = await page.eval('(() => { const wall = performance.now() - __bm; return { label: ' + JSON.stringify(label) + ', fps: +(__m.steps / (wall / 1000)).toFixed(1), stepMs: +(__m.stepT / Math.max(1, __m.steps)).toFixed(1) }; })()');
    console.log(JSON.stringify(r));
  };
  await bench('full(scene+post)', 'void 0');
  await bench('scene->canvas no post', '__ashen.game.render = () => { const g = __ashen.game; const r = g.renderer; r.setRenderTarget(null); r.info.autoReset = false; r.info.reset(); r.render(g.scene, g.camera); window.__lastInfo = { calls: r.info.render.calls, tris: r.info.render.triangles }; };');
  console.log('sceneInfo', JSON.stringify(await page.eval('window.__lastInfo')));
  await bench('fighters->canvas', '__ashen.game.arena.group.visible = false;');
  await bench('arena->canvas', '__ashen.game.arena.group.visible = true; __ashen.game.entities.forEach((e) => { e.rig.group.visible = false; });');
  await bench('arena no-sky ->canvas', '(() => { const g = __ashen.game; g.arena.group.children.forEach((c) => { if (c.isMesh && c.geometry && c.geometry.type === "SphereGeometry") c.visible = false; }); })()');
  await bench('sky only ->canvas', '(() => { const g = __ashen.game; g.arena.group.children.forEach((c) => { c.visible = c.isMesh && c.geometry && c.geometry.type === "SphereGeometry"; }); })()');
  await bench('all hidden ->canvas', '(() => { const g = __ashen.game; g.arena.group.children.forEach((c) => { c.visible = false; }); })()');
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
