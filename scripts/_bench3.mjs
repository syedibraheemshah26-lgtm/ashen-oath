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
  await page.eval('window.__force = setInterval(() => { const i = __ashen.input; if (!i.enabled) i.enabled = true; }, 50); window.__f = 0; const g = __ashen.game; const fr = g.frame.bind(g); g.frame = () => { __f++; fr(); }; void 0');
  await sleep(6000);
  console.log('STATE', JSON.stringify(await page.eval('(() => { const g = __ashen.game; return { potato: g.potato, pixel: g.pixelSize, degrade: g.degradeLevel, canvas: g.renderer.domElement.width + "x" + g.renderer.domElement.height, ent: g.entities.size, eff: g.effects.quality }; })()')));
  const configs = {
    FLOOR: '__ashen.game.scene.visible = false; __ashen.game.arena.group.visible = true; __ashen.game.entities.forEach((e) => { e.rig.group.visible = true; });',
    ARENA: '__ashen.game.scene.visible = true; __ashen.game.arena.group.visible = true; __ashen.game.entities.forEach((e) => { e.rig.group.visible = false; });',
    FIGHTERS: '__ashen.game.scene.visible = true; __ashen.game.arena.group.visible = false; __ashen.game.entities.forEach((e) => { e.rig.group.visible = true; });',
    FULL: '__ashen.game.scene.visible = true; __ashen.game.arena.group.visible = true; __ashen.game.entities.forEach((e) => { e.rig.group.visible = true; });',
    ONE_FIGHTER: '(() => { const g = __ashen.game; g.arena.group.visible = false; let i = 0; g.entities.forEach((e) => { e.rig.group.visible = i++ === 0; }); })()',
  };
  const results = {};
  for (let round = 0; round < 3; round++) {
    for (const [name, setup] of Object.entries(configs)) {
      await page.eval(setup);
      await sleep(150);
      await page.eval('(() => { window.__f = 0; window.__t0 = performance.now(); })()');
      await sleep(2000);
      const v = await page.eval('(() => { const dt = (performance.now() - __t0) / 1000; return +(__f / dt).toFixed(1); })()');
      (results[name] ||= []).push(v);
    }
  }
  for (const [name, arr] of Object.entries(results)) { const s = arr.slice().sort((a, b) => a - b); console.log(name, 'fps', JSON.stringify(arr), 'median', s[1]); }
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
