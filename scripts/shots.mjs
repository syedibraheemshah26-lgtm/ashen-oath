// Ashen Oath — visual screenshot session (real rendering, low-spec path).
//
// Boots a normal dev server (no test hooks), opens the game in headless Chrome with WebGL via
// SwiftShader and captures the menu, training, FFA, duel and phone layouts into artifacts/shots/.
// Rendering in software is slow (seconds per frame), so this script is patient: it waits wall-clock
// time after each transition rather than a fixed number of frames.
//
//   node scripts/shots.mjs                 all shots
//   node scripts/shots.mjs menu training   only the named shots
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ASHEN_SHOTS_PORT || 5196);
const BASE = `http://localhost:${PORT}`;
const OUT = path.join(ROOT, 'artifacts', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);
const want = (name) => only.length === 0 || only.includes(name);
const log = (...a) => console.log(...a);

let serverProc = null;
function stopServer() {
  const pid = serverProc?.pid;
  if (!pid) return;
  try { serverProc.kill(); } catch { /* ignore */ }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, detached: true }).unref();
    } catch { /* ignore */ }
  }
  serverProc = null;
}

async function ensureServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return await r.json(); } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error(`dev server did not start on ${BASE}`);
}

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
  const file = path.join(OUT, `${name}.jpg`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  log(`  shot ${name}.jpg`);
}

/** Wait for the dev handle, then let a few real frames render. */
async function boot(page, url) {
  await page.goto(url);
  await page.waitFor(`document.readyState === 'complete' && !!window.__ashen`, { timeout: 120000, label: 'app boot' });
  await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') || !document.getElementById('hud').hidden`, { timeout: 60000 });
}

/**
 * Click through the element's own click() method. A trusted coordinate click is press + release at
 * one spot; when the press swaps the UI, the release can land on whatever appeared underneath —
 * the pause card's Leave button sits right above the third mode card, so a trusted click there
 * ended the session and immediately restarted training from the card under the cursor. Buttons
 * that swap the whole screen are therefore activated programmatically here (input trust is the
 * smoke test's job, not the screenshot session's).
 */
async function jsClick(page, selector) {
  const ok = await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
  if (!ok) throw new Error(`jsClick: no element for ${selector}`);
}

const MODE_TITLE = { training: 'QUIET COURTYARD', ffa: 'MOONLIT MELEE', duel: 'DUEL OF BLADES' };

/** Click a mode card and wait until the HUD is up (showing that mode) and the scene has rendered. */
async function enterMode(page, mode, settleMs = 9000) {
  const pre = await page.eval(`({ menuHidden: document.getElementById('menu').classList.contains('is-hidden'), hudShown: !document.getElementById('hud').hidden, gameMode: __ashen.game.mode, hudTitle: document.getElementById('hud-mode').textContent, connecting: !document.getElementById('connecting').hidden, toast: document.getElementById('toast').textContent })`);
  log(`  enterMode(${mode}) pre ${JSON.stringify(pre)}`);
  if (pre.menuHidden) throw new Error(`enterMode(${mode}): the menu is hidden before the card click — the previous session never ended`);
  await jsClick(page, `.mode-card[data-mode="${mode}"]`);
  await page.waitFor(`!document.getElementById('hud').hidden && __ashen.game.entities.size >= 2 && document.getElementById('hud-mode').textContent.trim() === ${JSON.stringify(MODE_TITLE[mode])}`, { timeout: 60000, label: `enter ${mode}` });
  await sleep(1200);
  // Desktop sessions pause with the FOCUS RELEASED card when the browser refuses pointer lock.
  if (await page.eval(`(() => { const p = document.getElementById('focus-overlay'); return p && !p.hidden; })()`)) {
    await page.click('#btn-resume');
    await sleep(400);
  }
  await sleep(settleMs);
  const post = await page.eval(`({ gameMode: __ashen.game.mode, title: document.getElementById('hud-mode').textContent.trim(), entities: __ashen.game.entities.size })`);
  if (post.title !== MODE_TITLE[mode]) throw new Error(`enterMode(${mode}): HUD shows ${JSON.stringify(post.title)} after entering: ${JSON.stringify(post)}`);
  log(`  enterMode(${mode}) ok ${JSON.stringify(post)}`);
}

/** Return to the menu (works whether the mouse is locked or the pause card is already open). */
async function toMenu(page, touch = false) {
  // A results card closes itself when the next countdown starts; let that happen before clicking,
  // otherwise the overlay swallows the MENU click.
  await page.waitFor(`document.getElementById('results-overlay').hidden`, { timeout: 9000 }).catch(() => {});
  const st = await page.eval(`({ menuHidden: document.getElementById('menu').classList.contains('is-hidden'), pause: !document.getElementById('focus-overlay').hidden, locked: !!document.pointerLockElement, hudShown: !document.getElementById('hud').hidden, gameMode: __ashen.game.mode, menuClass: document.getElementById('menu').className })`);
  log(`  toMenu pre ${JSON.stringify(st)}`);
  // menuHidden === true means a session is live (the HUD is up): open the pause card, then leave.
  // At the menu already (menuHidden === false, nothing paused) there is nothing to do.
  if (st.menuHidden) {
    if (!st.pause) {
      if (st.locked && !touch) await page.eval(`document.exitPointerLock()`);
      else await jsClick(page, '#hud-leave');
      await page.waitFor(`!document.getElementById('focus-overlay').hidden`, { timeout: 15000, label: 'pause card' });
    }
    await jsClick(page, '#btn-leave');
    await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 30000, label: 'menu' });
    await sleep(800);
  }
  const after = await page.eval(`({ gameMode: __ashen.game.mode, menuHidden: document.getElementById('menu').classList.contains('is-hidden'), hudShown: !document.getElementById('hud').hidden, entities: __ashen.game.entities.size, focusHidden: document.getElementById('focus-overlay').hidden, toast: document.getElementById('toast').textContent })`);
  log(`  toMenu ${JSON.stringify(after)}`);
  if (after.gameMode !== 'menu' || after.menuHidden || after.hudShown || !after.focusHidden) throw new Error(`toMenu: session not fully back at the menu: ${JSON.stringify(after)}`);
}

async function desktopShots(browser) {
  const page = await browser.newPage('about:blank');
  try {
    await boot(page, `${BASE}/?lite=1`);
    await sleep(7000);
    if (want('menu')) await shot(page, 'menu-desktop');

    if (want('training')) {
      log('  → training');
      await enterMode(page, 'training', 14000);
      // Hold the frame until posture is above zero so the top-centre posture bar is in the shot.
      await page
        .waitFor(`(() => { const el = document.getElementById('posture-center'); return !!el && !el.hidden && !document.getElementById('hud').hidden; })()`, { timeout: 25000, label: 'posture bar visible' })
        .catch(() => {});
      await shot(page, 'training-desktop');
      await toMenu(page);
    }
    if (want('ffa')) {
      log('  → ffa');
      await enterMode(page, 'ffa', 16000);
      await shot(page, 'ffa-desktop');
      // Let the round play out a little longer for an action frame.
      await sleep(8000);
      await shot(page, 'ffa-desktop-later');
      await toMenu(page);
    }
    if (want('duel')) {
      log('  → duel');
      await enterMode(page, 'duel', 6000);
      await shot(page, 'duel-desktop');
      // The idle fighter falls to the sparring challenger; grab the results card if it opens in time.
      const gotResults = await page
        .waitFor(`!document.getElementById('results-overlay').hidden`, { timeout: 30000, label: 'duel results' })
        .then(() => true)
        .catch(() => false);
      if (gotResults) await shot(page, 'duel-results-desktop');
      await toMenu(page);
    }
    if (want('pause')) {
      log('  → pause card');
      await enterMode(page, 'training', 5000);
      const locked = await page.eval(`!!document.pointerLockElement`);
      if (locked) await page.eval(`document.exitPointerLock()`);
      else await jsClick(page, '#hud-leave');
      await page.waitFor(`!document.getElementById('focus-overlay').hidden`, { timeout: 15000, label: 'pause card' });
      await sleep(1500);
      await shot(page, 'pause-desktop');
      await jsClick(page, '#btn-leave');
      await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 15000, label: 'menu after pause' });
      await sleep(800);
    }
  } finally {
    try { page.ws?.close(); } catch { /* ignore */ }
  }
}

async function phoneShots(browser) {
  const page = await browser.newPage('about:blank');
  try {
    // Phones play in landscape: 844×390 matches a typical phone held sideways.
    await page.setViewport(844, 390, { mobile: true });
    await boot(page, `${BASE}/?lite=1&touch=1`);
    await sleep(7000);
    if (want('menu')) await shot(page, 'menu-phone');
    if (want('training')) {
      // Arm every sidearm from the phone's Armory so the item strip shows MALLET / FLINTLOCK / BAZOOKA.
      await page.click('.armory-preset[data-preset="all"]');
      await page.waitFor(`document.getElementById('armory-state').textContent === 'Katana + all sidearms'`, { timeout: 3000, label: 'armory armed' }).catch(() => {});
      await sleep(300);
      log('  → phone training');
      await enterMode(page, 'training', 14000);
      // Hold the frame until posture is above zero so the top-centre posture bar is in the shot.
      await page
        .waitFor(`(() => { const el = document.getElementById('posture-center'); return !!el && !el.hidden && !document.getElementById('hud').hidden; })()`, { timeout: 25000, label: 'posture bar visible' })
        .catch(() => {});
      await shot(page, 'training-phone');
      await jsClick(page, '#hud-leave');
      await page.waitFor(`!document.getElementById('focus-overlay').hidden`, { timeout: 15000, label: 'pause card' });
      await sleep(1500);
      await shot(page, 'pause-phone');
      await jsClick(page, '#btn-leave');
      await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 15000, label: 'menu after pause' });
      await sleep(800);
      // Leave the shared lobby Armory as it was (katana only).
      await page.click('.armory-preset[data-preset="none"]');
      await page.waitFor(`document.getElementById('armory-state').textContent === 'Katana only'`, { timeout: 3000 }).catch(() => {});
      await sleep(300);
    }
  } finally {
    try { page.ws?.close(); } catch { /* ignore */ }
  }
}

let browser = null;
try {
  serverProc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), '--dev'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true,
  });
  const health = await ensureServer();
  log(`shots server ready on ${BASE} (dev=${health.dev}, test=${health.test})`);
  browser = new Browser({ width: 1280, height: 720 });
  await browser.launch();
  await desktopShots(browser);
  if (want('menu') || want('training')) await phoneShots(browser);
  log('done → artifacts/shots/');
} catch (err) {
  log('SHOTS FAILED: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  stopServer();
  await sleep(300);
  process.exit(process.exitCode || 0);
}
