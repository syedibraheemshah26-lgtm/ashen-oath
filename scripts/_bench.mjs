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
  await page.eval("(() => { const g = __ashen.game; window.__force = setInterval(() => { const i = __ashen.input; if (!i.enabled) i.enabled = true; }, 50); window.__m = { steps: 0, stepT: 0, rendT: 0, rends: 0 }; const os = g.step.bind(g); g.step = () => { const t = performance.now(); os(); __m.steps++; __m.stepT += performance.now() - t; }; const orr = g.render.bind(g); g.render = () => { const t = performance.now(); orr(); __m.rendT += performance.now() - t; __m.rends++; }; void 0; })()");
  await sleep(1500);
  const bench = async (label, setup, ms = 3000) => {
    await page.eval("(async () => { " + setup + " })()");
    await sleep(300);
    await page.eval("(() => { __m.steps = 0; __m.stepT = 0; __m.rendT = 0; __m.rends = 0; window.__bm = performance.now(); })()");
    await sleep(ms);
    const r = await page.eval("(() => { const wall = performance.now() - __bm; const g = __ashen.game; return { label: '" + label + "', fps: +(__m.steps / (wall / 1000)).toFixed(1), stepMs: +(__m.stepT / Math.max(1, __m.steps)).toFixed(1), renderMs: +(__m.rendT / Math.max(1, __m.rends)).toFixed(1), pixel: g.pixelSize, outDiv: g.outDiv, degrade: g.degradeLevel, lite: g.lite, rt: g.rt.width + 'x' + g.rt.height, canvas: g.renderer.domElement.width + 'x' + g.renderer.domElement.height }; })()");
    console.log(JSON.stringify(r));
  };
  await bench('baseline', '');
  await bench('POST_ONLY', '__ashen.game.scene.visible = false;');
  await bench('ARENA+POST (fighters hidden)', '__ashen.game.scene.visible = true; __ashen.game.entities.forEach((e) => { e.rig.group.visible = false; });');
  await bench('FIGHTERS+POST (arena hidden)', '__ashen.game.arena.group.visible = false; __ashen.game.entities.forEach((e) => { e.rig.group.visible = true; });');
  await bench('FIGHTERS ONLY (arena hidden, no post)', '__ashen.game.render = () => { const r = __ashen.game.renderer; r.setRenderTarget(__ashen.game.rt); r.render(__ashen.game.scene, __ashen.game.camera); r.setRenderTarget(null); };');
  await bench('ARENA ONLY (no post)', '__ashen.game.arena.group.visible = true; __ashen.game.entities.forEach((e) => { e.rig.group.visible = false; });');
  await bench('ALL OFF (no post)', '__ashen.game.scene.visible = false;');
  await page.eval("(() => { location.reload(); })()");
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
