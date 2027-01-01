// Ashen Oath - retargeted Sekiro clip pose captures (real rendering through SwiftShader).
//
//   node scripts/pose-shots.mjs              every pose in the table below
//   node scripts/pose-shots.mjs K_Run K_Art  only the named clips
//
// Boots a dev server, enters training against the still Dummy, then stops the rAF loop and drives
// the player's voxel rig by hand: __pose.shot(clip, t) pins the clip to an exact time and renders
// it from an orbit camera placed around the fighter (az 0 = in front of the fighter, +az toward
// its left, 90 = its left side, 180 = behind). One cropped JPEG per pose lands in artifacts/poses/
// and a contact sheet per group is rendered by Chrome afterwards.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Browser, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ASHEN_POSE_PORT || 5198);
const BASE = `http://localhost:${PORT}`;
const OUT = path.join(ROOT, 'artifacts', 'poses');
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);
const log = (...a) => console.log(...a);

// [group, clip, azimuth, elevation, distance, times...]
const SHOTS = [
  ['move', 'K_Guard', 25, 8, 5.0, [0.5, 1.5, 2.5]],
  ['move', 'K_Guard', 90, 6, 5.0, [1.5]],
  ['move', 'K_Walk', 90, 6, 5.0, [0.15, 0.48, 0.82]],
  ['move', 'K_Walk', 25, 8, 5.0, [0.48]],
  ['move', 'K_Run', 90, 6, 5.0, [0.06, 0.17, 0.28]],
  ['move', 'K_Run', 25, 8, 5.0, [0.17]],
  ['move', 'K_Parry', 25, 8, 5.0, [0.06, 0.14, 0.24, 0.36]],
  ['light', 'K_Light1', 25, 8, 5.0, [0.08, 0.14, 0.22, 0.36]],
  ['light', 'K_Light2', 25, 8, 5.0, [0.08, 0.14, 0.24, 0.36]],
  ['light', 'K_Light3', 25, 8, 5.0, [0.10, 0.20, 0.30, 0.48]],
  ['light', 'K_Light4', 25, 8, 5.0, [0.10, 0.19, 0.30, 0.46]],
  ['light', 'K_Light5', 25, 8, 5.0, [0.14, 0.28, 0.42, 0.62]],
  ['heavy', 'K_Heavy', 25, 8, 5.0, [0.20, 0.37, 0.55, 0.74]],
  ['heavy', 'K_Thrust', 25, 8, 5.0, [0.12, 0.24, 0.36, 0.52]],
  ['heavy', 'K_Art', 25, 8, 5.0, [0.15, 0.30, 0.485, 0.66, 0.90, 1.20]], // 5.5 puts the orbit camera inside a prop on some spawns
  ['heavy', 'K_Aerial', 25, 8, 5.0, [0.06, 0.14, 0.26, 0.42]],
].filter((s) => only.length === 0 || only.includes(s[1]));

let serverProc = null;
function stopServer() {
  const pid = serverProc?.pid;
  if (!pid) return;
  try { serverProc.kill(); } catch { /* ignore */ }
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, detached: true }).unref(); } catch { /* ignore */ }
  }
  serverProc = null;
}
async function ensureServer() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('dev server did not start on ' + BASE);
}
const jsClick = (page, sel) => page.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);

const POSE_INIT = `(() => {
  const g = __ashen.game;
  if (window.__pose) return 'already';
  cancelAnimationFrame(g.raf); g.raf = 0; g.manual = true;
  const e = g.entities.get(g.selfId);
  const rig = e.rig, vox = rig.vox;
  if (!vox) return 'no vox';
  // g.step() drives the rig's own clip choice (vox.play) and spine twist every tick; mute both so
  // the tick can still ground the fighter and update the world without stealing the pinned pose.
  const origPlay = vox.play.bind(vox);
  vox.play = () => {};
  vox.setTwist = () => {};
  const P = {
    g, e, rig, vox,
    origPlay,
    names: new Set(),
    shot(name, t, az, el, dist) {
      const g = this.g, vox = this.vox, rig = this.rig;
      if (!vox.clips.has(name)) return { err: 'no clip ' + name, have: [...this.names].slice(0, 40) };
      this.names.add(name);
      for (const a of vox.actions.values()) a.stop();
      this.origPlay(name, { once: true, restart: true, fade: 0 });
      const act = vox.actions.get(name);
      act.stop(); act.reset(); act.play();
      act.paused = true; act.timeScale = 1; act.setEffectiveWeight(1); act.enabled = true;
      const dur = act.getClip().duration;
      act.time = Math.max(0, Math.min(dur - 0.001, t));
      vox.pivot.rotation.set(0, 0, 0); vox.pivot.position.y = vox.height;
      vox.mixer.update(0);
      // world tick without drawing: keeps the fighter grounded / camera bookkeeping sane
      g.skipRender = true; g.step(); g.skipRender = false;
      vox.pivot.rotation.set(0, 0, 0); vox.pivot.position.y = vox.height;
      vox.mixer.update(0);
      const p = rig.group.position, yaw = rig.group.rotation.y;
      const a = yaw + az * Math.PI / 180, ev = el * Math.PI / 180;
      const ty = 1.05;
      g.camera.position.set(p.x + Math.sin(a) * Math.cos(ev) * dist, p.y + ty + Math.sin(ev) * dist, p.z + Math.cos(a) * Math.cos(ev) * dist);
      g.camera.lookAt(p.x, p.y + ty, p.z);
      g.camera.fov = 36; g.camera.updateProjectionMatrix();
      g.render();
      return { dur, time: act.time, x: p.x, z: p.z, yaw };
    },
  };
  window.__pose = P;
  const hud = document.getElementById('hud'); if (hud) hud.style.display = 'none';
  const fo = document.getElementById('focus-overlay'); if (fo) fo.hidden = true;
  return 'ok';
})()`;

let browser = null;
const sheetPages = new Map();
try {
  serverProc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), '--dev'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true,
  });
  await ensureServer();
  browser = new Browser({ width: 1280, height: 720 });
  await browser.launch();
  const page = await browser.newPage('about:blank');
  await page.goto(`${BASE}/?lite=1`);
  await page.waitFor(`document.readyState === 'complete' && !!window.__ashen`, { timeout: 120000, label: 'app boot' });
  await sleep(3000);

  await jsClick(page, '.nav-item[data-panel="training"]');
  await sleep(300);
  await jsClick(page, '.train-opt[data-train="dummy"]');
  await sleep(300);
  await jsClick(page, '.nav-item[data-panel="lan"]');
  await sleep(400);
  await jsClick(page, '.mode-card[data-mode="training"]');
  await page.waitFor(`__ashen.game.mode === 'play' && !document.getElementById('hud').hidden && __ashen.game.entities.size >= 2 && __ashen.game.gameMode === 'training'`, { timeout: 180000, label: 'enter training' });
  await sleep(2500);
  const pre = await page.eval(`({ pause: !document.getElementById('focus-overlay').hidden })`);
  if (pre.pause) { await page.click('#btn-resume'); await sleep(500); }
  await page.eval(`(() => { const o = document.getElementById('focus-overlay'); if (o) o.hidden = true; document.body.classList.remove('paused'); __ashen.input.enabled = true; })()`);
  await sleep(1500);
  const init = await page.eval(POSE_INIT);
  log('pose init:', init);
  if (init !== 'ok') throw new Error('pose init failed: ' + init);
  await sleep(300);

  const manifest = [];
  for (const [group, clip, az, el, dist, times] of SHOTS) {
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      const r = await page.eval(`__pose.shot(${JSON.stringify(clip)}, ${t}, ${az}, ${el}, ${dist})`);
      if (!r || r.err) { log('ERR', clip, t, JSON.stringify(r)); continue; }
      const { data } = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 84, clip: { x: 320, y: 20, width: 640, height: 680, scale: 1 } });
      const file = `${clip}-t${t.toFixed(2)}-az${az}.jpg`;
      fs.writeFileSync(path.join(OUT, file), Buffer.from(data, 'base64'));
      manifest.push({ group, clip, t, az, dur: +r.dur.toFixed(3), file });
      log(`  shot ${file} dur=${r.dur.toFixed(3)} yaw=${r.yaw.toFixed(2)}`);
    }
  }
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 1));

  // Contact sheets: one HTML grid per group, rendered by Chrome and captured full-page.
  const groups = [...new Set(manifest.map((m) => m.group))];
  for (const grp of groups) {
    const items = manifest.filter((m) => m.group === grp);
    const html = `<!doctype html><meta charset="utf-8"><style>
      body{margin:0;background:#111;color:#ddd;font:13px sans-serif}
      .g{display:grid;grid-template-columns:repeat(4,320px);gap:2px;padding:2px}
      figure{margin:0;position:relative}
      img{width:320px;height:340px;object-fit:cover;display:block}
      figcaption{position:absolute;left:4px;top:4px;background:#000a;padding:1px 5px;border-radius:3px}
    </style><div class="g">` + items.map((m) => `<figure><img src="${encodeURIComponent(m.file)}"><figcaption>${m.clip} t=${m.t.toFixed(2)} az${m.az} (dur ${m.dur})</figcaption></figure>`).join('') + '</div>';
    const sheetFile = path.join(OUT, `sheet-${grp}.html`);
    fs.writeFileSync(sheetFile, html);
    const sp = await browser.newPage('about:blank');
    await sp.goto(pathToFileURL(sheetFile).href);
    await sleep(1200);
    const height = Math.ceil(items.length / 4) * 342 + 6;
    await sp.setViewport(1286, height);
    await sleep(400);
    const { data } = await sp.send('Page.captureScreenshot', { format: 'jpeg', quality: 82, clip: { x: 0, y: 0, width: 1286, height, scale: 1 }, captureBeyondViewport: true });
    fs.writeFileSync(path.join(OUT, `sheet-${grp}.jpg`), Buffer.from(data, 'base64'));
    log(`sheet ${grp}: ${items.length} poses → artifacts/poses/sheet-${grp}.jpg`);
    await sp.close?.();
  }
  log('done → artifacts/poses/');
} catch (err) {
  log('POSE SHOTS FAILED: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  stopServer();
  await sleep(300);
  process.exit(process.exitCode || 0);
}
