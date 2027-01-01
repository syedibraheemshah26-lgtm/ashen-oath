import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  await page.goto('http://localhost:5173/?manual=1&debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 90000 });
  await sleep(1500);
  await page.eval('(() => { const c = document.querySelector(".mode-card[data-mode=\'training\']"); if (c) c.click(); return !!c; })()');
  await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
  await sleep(2500);
  const out = await page.eval(`(() => {
    const g = __ashen.game; g.skipRender = true;
    const res = {};
    const rigs = [];
    g.entities.forEach((e) => {
      const r = e.rig; const v = r.vox;
      const o = { id: e.id.slice(0, 6), self: e.id === g.selfId, state: e.last.state, kind: e.last.kind, cost: {}, total: 0, voxTotal: 0 };
      const wrap = (obj, key, label, slot) => { if (!obj || typeof obj[key] !== 'function') return; const orig = obj[key].bind(obj); obj[key] = (...a) => { const t = performance.now(); const ret = orig(...a); slot[label] = (slot[label] || 0) + (performance.now() - t); return ret; }; };
      wrap(r, 'update', 'rig.update', o.cost);
      wrap(r, 'computeStatePose', 'computeStatePose', o.cost);
      wrap(r, 'updateVoxel', 'updateVoxel', o.cost);
      if (v) {
        wrap(v, 'play', 'vox.play', o.cost);
        wrap(v, 'update', 'vox.update', o.cost);
        wrap(v.mixer, 'update', 'mixer.update', o.cost);
      }
      rigs.push({ e, o });
    });
    const N = 90;
    for (let i = 0; i < N; i++) { g.lastFrame = performance.now() / 1000 - 1 / 60; g.step(); }
    for (const { e, o } of rigs) {
      for (const k of Object.keys(o.cost)) o.cost[k] = +(o.cost[k] / N).toFixed(3);
      res[o.id] = o;
    }
    return res;
  })()`);
  console.log(JSON.stringify(out, null, 1));
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
