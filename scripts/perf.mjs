// Ashen Oath - quick performance probe (SwiftShader software WebGL).
//   node scripts/perf.mjs [--url=http://localhost:5198] [--query=lite=1] [--keep=1]
// Starts its own dev server on port 5198 unless a server already answers there, opens the game
// in headless Chrome with software WebGL, enters training and reports rAF FPS, render cost and
// scene statistics.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ASHEN_PERF_PORT || 5198);
const BASE = (process.env.ASHEN_PERF_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const argUrl = process.argv.find((a) => a.startsWith('--url='));
const argQuery = process.argv.find((a) => a.startsWith('--query='));
const url = argUrl ? argUrl.slice(6) : BASE;
const query = argQuery ? argQuery.slice(8) : (process.env.ASHEN_PERF_QUERY || '');

let serverProc = null;
async function health() {
  try { const r = await fetch(url + '/api/health'); return r.ok ? r.json() : null; } catch { return null; }
}
async function ensureServer() {
  if (await health()) return false;
  serverProc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), '--dev', '--test'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true,
  });
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    if (await health()) break;
    await sleep(200);
  }
  if (!(await health())) throw new Error('server did not start');
  for (const p of ['/', '/src/main.ts', '/src/game/Game.ts']) {
    try { const r = await fetch(url + p); await r.text(); } catch {}
  }
  return true;
}

async function run() {
  const started = await ensureServer();
  const browser = new Browser({ width: 1440, height: 900 });
  await browser.launch();
  let page;
  try {
    page = await browser.newPage('about:blank');
    const full = url + '/' + (query ? '?lite=' + query : '');
    await page.goto(full);
    await page.waitFor('document.readyState === "complete" && !!window.__ashen', { timeout: 90000 });
    await page.waitFor('!document.getElementById("menu").classList.contains("is-hidden")', { timeout: 10000 }).catch(() => {});
    await page.eval('(() => { const c = document.querySelector(".mode-card[data-mode=\'training\']"); if (c) c.click(); return !!c; })()');
    await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
    await sleep(3000);
    const info = await page.eval(`(() => {
      const g = __ashen.game; const gl = g.renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const counts = { mesh: 0, skinned: 0, points: 0, lines: 0, tris: 0, skinnedTris: 0, bones: 0 };
      g.scene.traverse((o) => {
        if (o.isSkinnedMesh) { counts.skinned++; const idx = o.geometry.index; const n = idx ? idx.count / 3 : (o.geometry.getAttribute('position')?.count || 0) / 3; counts.skinnedTris += n; }
        else if (o.isMesh) { counts.mesh++; const idx = o.geometry.index; counts.tris += idx ? idx.count / 3 : 0; }
        else if (o.isPoints) counts.points++;
      });
      g.entities.forEach((e) => { const v = e.rig.vox; if (v) { let n = 0; v.model.traverse((o) => { if (o.isSkinnedMesh) n++; }); counts.bones = Math.max(counts.bones, n); } });
      return { lite: g.lite, autoLite: g.autoLite, pixel: g.pixelSize, quality: g.quality, ents: g.entities.size,
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'n/a',
        canvas: [g.renderer.domElement.width, g.renderer.domElement.height], rt: [g.rt.width, g.rt.height], counts };
    })()`);
    const renderMs = await page.eval(`(() => {
      const g = __ashen.game; const gl = g.renderer.getContext(); const r = g.renderer;
      const time = (fn) => { const t = performance.now(); fn(); gl.finish(); return performance.now() - t; };
      const out = {};
      out.full = [0,1,2].map(() => time(() => { r.setRenderTarget(g.rt); r.render(g.scene, g.camera); r.setRenderTarget(null); r.render(g.postScene, g.postCam); }));
      out.sceneOnly = [0,1].map(() => time(() => { r.setRenderTarget(g.rt); r.render(g.scene, g.camera); r.setRenderTarget(null); }));
      out.calls = r.info.render.calls; out.tris = r.info.render.triangles; out.programs = r.info.programs ? r.info.programs.length : 0;
      const mats = new Set(); g.arena.group.traverse((o) => { if (o.isMesh) mats.add(o.material); }); out.arenaMats = mats.size;
      let am = 0; g.arena.group.traverse((o) => { if (o.isMesh) am++; }); out.arenaMeshes = am;
      out.postOnly = [0,1].map(() => time(() => { r.setRenderTarget(null); r.render(g.postScene, g.postCam); }));
      const vis = []; g.entities.forEach((e) => { vis.push(e.rig.group.visible); e.rig.group.visible = false; });
      out.noEntities = [0,1].map(() => time(() => { r.setRenderTarget(g.rt); r.render(g.scene, g.camera); r.setRenderTarget(null); }));
      let vi = 0; g.entities.forEach((e) => { e.rig.group.visible = vis[vi++]; });
      return out;
    })()`);
    const fps = await page.eval(`new Promise((res) => {
      let n = 0; const t0 = performance.now(); const gaps = []; let last = t0;
      function f(t) { n++; gaps.push(t - last); last = t; if (t - t0 < 5000) requestAnimationFrame(f); else {
        gaps.sort((a,b)=>b-a); res({ frames: n, ms: Math.round(t - t0), fps: +(n / ((t - t0)/1000)).toFixed(1), p95: +gaps[Math.floor(gaps.length*0.05)].toFixed(1), max: +gaps[0].toFixed(1) }); } }
      requestAnimationFrame(f);
    })`);
    const parts = await page.eval(`(() => { const g = __ashen.game; g.skipRender = true; g.manual = true;
      const acc = {}; const wrap = (obj, key, label) => { const orig = obj[key].bind(obj); obj[key] = (...a) => { const t = performance.now(); const r = orig(...a); acc[label] = (acc[label] || 0) + performance.now() - t; return r; }; };
      wrap(g, 'updateRigs', 'updateRigs'); wrap(g, 'updateCamera', 'updateCamera'); wrap(g, 'handleInput', 'handleInput');
      wrap(g.arena, 'update', 'arena'); wrap(g.effects, 'update', 'effects'); wrap(g.effects, 'updateTrail', 'trail');
      const N = 60; for (let i = 0; i < N; i++) { g.lastFrame = performance.now() / 1000 - 0.016; g.step(); }
      const out = {}; for (const k of Object.keys(acc)) out[k] = +(acc[k] / N).toFixed(2);
      out.round = {};
      g.entities.forEach((e, id) => { const orig = e.rig.update.bind(e.rig); let t = 0; e.rig.update = (...a) => { const a0 = performance.now(); const r = orig(...a); t += performance.now() - a0; return r; }; out.round[id] = () => +(t / N).toFixed(2); });
      for (let i = 0; i < N; i++) { g.lastFrame = performance.now() / 1000 - 0.016; g.step(); }
      const per = {}; let tot = 0; for (const id of Object.keys(out.round)) { const v = out.round[id](); per[String(id).slice(0, 8)] = v; tot += v; } out.rigs = per; out.rigSum = +tot.toFixed(2); delete out.round;
      return out; })()`);
    const stepMs = await page.eval(`(() => { const g = __ashen.game; const sr = g.skipRender; const man = g.manual; g.manual = true; g.skipRender = true;
      const t0 = performance.now(); for (let i = 0; i < 120; i++) g.step(); const ms = (performance.now() - t0) / 120; g.skipRender = sr; g.manual = man; return ms; })()`);
    const round = (o) => JSON.parse(JSON.stringify(o, (k, v) => typeof v === 'number' ? +v.toFixed(1) : v));
    console.log(JSON.stringify(round({ url: full, info, renderMs, parts, fps, stepMs }), null, 2));
  } finally {
    try { await page?.ws?.close(); } catch {}
    await browser.close();
    if (serverProc && !process.argv.includes('--keep=1')) { try { spawn('taskkill', ['/PID', String(serverProc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
  }
}
run().catch((e) => { console.error(e); process.exit(1); });
