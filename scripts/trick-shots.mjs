// Ashen Oath - weapon animation frames (real rendering through SwiftShader).
//
//   node scripts/trick-shots.mjs            all three sidearms
//   node scripts/trick-shots.mjs pistol     just one
//
// Arms the sidearms from the menu, enters training on the blossom field, presses the weapon key and
// captures a rapid burst of frames while the swing / shot plays, logging the fighter's attack clock
// next to every frame so each shot can be matched to a pose.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ASHEN_TRICK_PORT || 5197);
const BASE = `http://localhost:${PORT}`;
const OUT = path.join(ROOT, 'artifacts', 'tricks');
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);
const log = (...a) => console.log(...a);

const WEAPONS = [
  { wp: 'mallet', key: 'Digit1', frames: 16 },
  { wp: 'pistol', key: 'Digit2', frames: 16 },
  { wp: 'bazooka', key: 'Digit3', frames: 22 },
].filter((w) => only.length === 0 || only.includes(w.wp));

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

let browser = null;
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

  // Training opponent: the Dummy. The default "Three brothers" sparring kills the player between
  // slow software-rendered frames, which ruined the weapon captures.
  await jsClick(page, '.nav-item[data-panel="training"]');
  await sleep(300);
  await jsClick(page, '.train-opt[data-train="dummy"]');
  await sleep(300);
  await jsClick(page, '.nav-item[data-panel="lan"]');
  await sleep(400);

  // Arm every sidearm and pick the blossom training field from the LAN panel.
  await jsClick(page, '.armory-preset[data-preset="all"]');
  await page.waitFor(`document.getElementById('armory-state').textContent.trim() === 'Katana + all sidearms'`, { timeout: 8000, label: 'armory all' });
  const mapBtn = await page.eval(`(() => { const b = document.querySelector('.map-btn[data-map="blossom"]'); if (!b) return null; b.click(); return b.textContent.trim(); })()`);
  log('map clicked:', mapBtn);
  await sleep(400);

  await jsClick(page, '.mode-card[data-mode="training"]');
  await page.waitFor(`__ashen.game.mode === 'play' && !document.getElementById('hud').hidden && __ashen.game.entities.size >= 2 && !!__ashen.game.room && __ashen.game.gameMode === 'training'`, { timeout: 180000, label: 'enter training' });
  await sleep(2500);
  // Headless Chrome refuses pointer lock; dismiss the pause card and force input on so the keys reach the game.
  const pre = await page.eval(`({ pause: !document.getElementById('focus-overlay').hidden, enabled: __ashen.input.enabled, locked: __ashen.input.locked, map: __ashen.game.mapId, arsenal: (__ashen.hud.latest && __ashen.hud.latest.room.arsenal) || null })`);
  log('training pre', JSON.stringify(pre));
  if (pre.pause) { await page.click('#btn-resume'); await sleep(500); }
  const forced = await page.eval(`(() => { const o = document.getElementById('focus-overlay'); const p = !o.hidden; if (p) { o.hidden = true; document.body.classList.remove('paused'); } __ashen.input.enabled = true; return { pause: p, enabled: __ashen.input.enabled, locked: __ashen.input.locked }; })()`);
  log('input forced', JSON.stringify(forced));
  await sleep(4000);

  const state = () => page.eval(`(() => { const g = __ashen.game; const e = g.entities.get(g.selfId); if (!e) return null; const p = e.last; return { state: p.state, kind: p.kind || null, wp: p.wp || null, st: p.st == null ? null : Math.round(p.st * 1000) / 1000, x: Math.round(p.x * 100) / 100, z: Math.round(p.z * 100) / 100 }; })()`);

  for (const w of WEAPONS) {
    // Wait until idle.
    for (let i = 0; i < 60; i++) { const s = await state(); if (s && s.state === 'idle') break; await sleep(250); }
    const s0 = await state();
    log(`→ ${w.wp}: pressing ${w.key} from`, JSON.stringify(s0));
    await page.press(w.key, { holdMs: 45 });
    const frames = [];
    for (let i = 1; i <= w.frames; i++) {
      const t = Date.now();
      const before = await state();
      const { data } = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 });
      const file = path.join(OUT, `${w.wp}-${String(i).padStart(2, '0')}.jpg`);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      frames.push({ i, at: t, ms: Date.now() - t, before });
      log(`   ${w.wp} ${String(i).padStart(2, '0')} st=${before && before.st} state=${before && before.state} kind=${before && before.kind} wp=${before && before.wp} (${Date.now() - t}ms)`);
      const after = await state();
      if (after && after.state === 'idle' && i > 3) { log('   back to idle'); break; }
    }
    fs.writeFileSync(path.join(OUT, `${w.wp}.json`), JSON.stringify(frames, null, 1));
    await sleep(1200);
  }
  log('done → artifacts/tricks/');
} catch (err) {
  log('TRICK SHOTS FAILED: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  stopServer();
  await sleep(300);
  process.exit(process.exitCode || 0);
}
