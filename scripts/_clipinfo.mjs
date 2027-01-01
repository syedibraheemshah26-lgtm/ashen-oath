import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  await page.goto('http://localhost:5173/?manual=1&debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 90000 });
  await sleep(1500);
  await page.eval("(() => { const c = document.querySelector('.mode-card[data-mode=\"training\"]'); if (c) c.click(); return !!c; })()");
  await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
  await sleep(2000);
  const state = await page.eval("(() => { const g = __ashen.game, inp = __ashen.input; return { enabled: inp.enabled, locked: inp.locked, hidden: document.hidden, hasFocus: document.hasFocus(), overlays: [...document.querySelectorAll('.overlay.on, .panel.on, [data-open]')].map(el => el.id || el.className), manual: g.manual, skipRender: g.skipRender, active: document.activeElement && (document.activeElement.id || document.activeElement.tagName), bodyClass: document.body.className }; })()");
  console.log('STATE', JSON.stringify(state));
  const clips = await page.eval("(() => { const g = __ashen.game; const e = g.entities.get(g.selfId); const v = e.rig.vox; const out = {}; v.clips.forEach((clip, name) => { const pos = clip.tracks.filter(t => t.name.endsWith('.position')); const info = { dur: +clip.duration.toFixed(3), tracks: clip.tracks.length, pos: {} }; for (const t of pos) { const vals = t.values; const n = vals.length / 3; const mn = [1e9,1e9,1e9], mx = [-1e9,-1e9,-1e9]; for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { const x = vals[i*3+k]; if (x < mn[k]) mn[k] = x; if (x > mx[k]) mx[k] = x; } info.pos[t.name.split('.')[0]] = { min: mn.map(x => +x.toFixed(1)), max: mx.map(x => +x.toFixed(1)), first: [vals[0], vals[1], vals[2]].map(x => +x.toFixed(1)), last: [vals[(n-1)*3], vals[(n-1)*3+1], vals[(n-1)*3+2]].map(x => +x.toFixed(1)) }; } out[name] = info; }); return out; })()");
  for (const k of Object.keys(clips)) console.log(k, JSON.stringify(clips[k]));
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
