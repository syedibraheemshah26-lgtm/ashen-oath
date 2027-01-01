// Real-input combo probe: trusted key / mouse events through input.ts -> net.act, logging server
// 'swing' events and the clips the local rig actually starts.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ASHEN_PROBE_PORT || 5197);
const BASE = 'http://localhost:' + PORT;
let serverProc = null;
async function ensureServer() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return await r.json(); } catch {}
    await sleep(250);
  }
  throw new Error('dev server did not start on ' + BASE);
}
const jsClick = (page, sel) => page.eval("(() => { const el = document.querySelector(" + JSON.stringify(sel) + "); if (!el) return false; el.click(); return true; })()");

serverProc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), '--dev'], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore', windowsHide: true,
});
const browser = new Browser({ width: 640, height: 360 });
let page;
try {
  await ensureServer();
  await browser.launch();
  page = await browser.newPage('about:blank');
  await page.goto(BASE + '/?debug=1&norender=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(3000);
  await page.eval("(() => { const inp = __ashen.input; inp.requestLock = () => {}; return true; })()");
  await jsClick(page, '.nav-item[data-panel="training"]');
  await sleep(300);
  await jsClick(page, '.train-opt[data-train="dummy"]');
  await sleep(300);
  await jsClick(page, '.nav-item[data-panel="lan"]');
  await sleep(400);
  // arm every sidearm so the flintlock can be drawn in training
  await jsClick(page, '.armory-preset[data-preset="all"]');
  await sleep(500);
  await jsClick(page, '.mode-card[data-mode="training"]');
  await page.waitFor("__ashen.game.mode === 'play' && !document.getElementById('hud').hidden && __ashen.game.entities.size >= 2 && __ashen.game.gameMode === 'training'", { timeout: 180000 });
  await sleep(2500);
  const pre = await page.eval("({ pause: !document.getElementById('focus-overlay').hidden })");
  if (pre.pause) { try { await page.click('#btn-resume'); } catch {} await sleep(500); }
  await page.eval("(() => { const o = document.getElementById('focus-overlay'); if (o) o.hidden = true; document.body.classList.remove('paused'); __ashen.input.enabled = true; __ashen.input.locked = true; return __ashen.input.locked; })()");
  await sleep(1200);

  await page.eval(`(() => {
    window.__swings = [];
    window.__plays = [];
    window.__acted = [];
    window.__evs = [];
    window.__mlog = [];
    window.addEventListener('mousedown', (e) => { if (e.button === 0) window.__mlog.push('dn:' + Math.round(performance.now())); }, true);
    window.addEventListener('mouseup', (e) => { if (e.button === 0) window.__mlog.push('up:' + Math.round(performance.now())); }, true);
    const g = __ashen.game;
    const orig = g.handleEvents.bind(g);
    g.handleEvents = function (events, players) {
      for (const ev of (events || [])) {
        if (ev.type === 'swing' || ev.type === 'sidearm' || ev.type === 'perilous') window.__swings.push({ at: Math.round(performance.now()), type: ev.type, kind: ev.kind, step: ev.step, id: ev.id });
        if (ev.type === 'shoot' || ev.type === 'hit' || ev.type === 'block' || ev.type === 'deflect' || ev.type === 'shotEnd') window.__evs.push({ type: ev.type, wp: ev.wp, amount: ev.amount, attacker: ev.attacker, victim: ev.victim, defender: ev.defender, owner: ev.owner });
      }
      return orig(events, players);
    };
    const inp = __ashen.input;
    const origPush = inp.push.bind(inp);
    inp.push = function (a) { if (a === 'thrust' || a === 'art') window.__mlog.push('PUSH:' + a + ':' + Math.round(performance.now())); return origPush(a); };
    const origAct = __ashen.net.act.bind(__ashen.net);
    __ashen.net.act = function (act, ...rest) { window.__acted.push({ at: Math.round(performance.now()), act }); return origAct(act, ...rest); };
    const rig = g.entities.get(g.selfId).rig;
    const vox = rig.vox;
    const origPlay = vox.play.bind(vox);
    let lastName = '';
    vox.play = function (name, opts) {
      const restart = !!(opts && opts.restart);
      if (name !== lastName || restart) { window.__plays.push({ at: Math.round(performance.now()), name, restart }); lastName = name; }
      return origPlay(name, opts);
    };
    return { rig: !!rig, vox: !!vox, lockedDesc: Object.getOwnPropertyDescriptor(inp, 'locked') ? 'own' : 'proto' };
  })()`);

  const report = async (label) => {
    const swings = await page.eval("window.__swings.filter((s) => s.type !== 'sidearm').map((s) => ({ at: s.at, kind: s.kind, step: s.step }))");
    const plays = await page.eval("window.__plays");
    const acted = await page.eval("window.__acted");
    const t0 = acted.length ? acted[0].at : 0;
    console.log('=== ' + label + ' ===');
    console.log('acted (' + acted.length + '): ' + acted.map((a) => a.act + '@' + (a.at - t0)).join(' '));
    console.log('swing events (' + swings.length + '): ' + swings.map((s) => (s.kind === 'light' ? 'L' + (s.step + 1) : s.kind) + '@' + (s.at - t0)).join(' '));
    const mlog = await page.eval("window.__mlog");
    const ma = acted.length ? acted[0].at : 0;
    console.log('mlog: ' + mlog.map((s) => { const p = s.split(':'); return s.startsWith('PUSH') ? 'PUSH ' + p[1] + '@' + (Number(p[2]) - ma) : p[0] + '@' + (Number(p[1]) - ma); }).join(' '));
    console.log('rig clips (' + plays.length + '): ' + plays.filter((p) => p.name.startsWith('K_Light') || p.name === 'K_Heavy' || p.name === 'K_Thrust' || p.name === 'K_Art' || p.name === 'K_Guar' || p.name === 'K_Idle').map((p) => p.name + (p.restart ? '*' : '') + '@' + (p.at - t0)).join(' '));
  };
  const reset = () => page.eval("window.__swings.length = 0; window.__plays.length = 0; window.__acted.length = 0; window.__evs.length = 0; window.__mlog.length = 0; true");

  // deterministic-ish cadence loop in Node
  const loop = async (periodMs, count, fire) => {
    const t0 = Date.now();
    for (let i = 0; i < count; i++) {
      await fire();
      const wait = periodMs - (Date.now() - t0 - i * periodMs);
      if (wait > 0) await sleep(wait);
    }
  };
  const tapKey = (code, holdMs) => async () => { await page.keyDown(code); await sleep(holdMs); await page.keyUp(code); };
  // A CDP mouse ack can wait for the renderer's next commit, so awaiting mouseDown before sleeping
  // stretched a "60 ms tap" into a 300-450 ms hold in the page. Send the release on a Node-side timer
  // from the press send instead; the WS keeps them in order.
  const tapMouse = (holdMs) => async () => {
    const down = page.mouseDown(320, 180, 'left');
    await sleep(holdMs);
    const up = page.mouseUp(320, 180, 'left');
    await Promise.all([down, up]);
  };

  const only = process.env.ASHEN_PROBE_ONLY || '';
  const runTest = async (name, label, fn, after) => {
    if (only && only !== name) return;
    await sleep(1200); await reset(); await sleep(150);
    await fn();
    await sleep(after);
    await report(label);
  };
  await runTest('key140', 'KeyJ taps every 140ms x 30 (hold 35ms)', () => loop(140, 30, tapKey('KeyJ', 35)), 1600);
  await runTest('mouse140', 'LMB taps every 140ms x 30 (hold 45ms)', () => loop(140, 30, tapMouse(45)), 1600);
  await runTest('mouse200', 'LMB taps every 200ms x 24 (hold 60ms)', () => loop(200, 24, tapMouse(60)), 1600);
  await runTest('mouseLong', 'LMB every 320ms x 16 (hold 305ms = over HOLD_MS)', () => loop(320, 16, tapMouse(305)), 1600);
  await runTest('mouseMid', 'LMB every 200ms x 24 (hold 120ms)', () => loop(200, 24, tapMouse(120)), 1600);
  await runTest('key330', 'KeyJ taps every 330ms x 16', () => loop(330, 16, tapKey('KeyJ', 40)), 1600);

  if (!only || only === 'pace') {
    const pace = await page.eval(`new Promise((resolve) => {
      const gaps = []; let last = performance.now(); const t0 = last;
      const tick = () => { const n = performance.now(); gaps.push(n - last); last = n; if (n - t0 < 4000) requestAnimationFrame(tick); else { gaps.shift(); gaps.sort((a, b) => a - b); resolve({ n: gaps.length, p50: +gaps[Math.floor(gaps.length * 0.5)].toFixed(1), p90: +gaps[Math.floor(gaps.length * 0.9)].toFixed(1), max: +gaps[gaps.length - 1].toFixed(1) }); } };
      requestAnimationFrame(tick);
    })`);
    console.log('=== rAF pacing (4 s, norender) === ' + JSON.stringify(pace));
  }

  // Lock-on auto-aim: pitch the camera up at the sky, lock on with Tab, fire the flintlock — the shot
  // must still land on the locked target (hit event, 20 vitality).
  if (!only || only === 'lockpistol') {
    await sleep(1000); await reset(); await sleep(150);
    const snapT = () => page.eval("(() => { const g = __ashen.game; const e = g.entities.get(g.lockId); return { lid: g.lockId, self: g.selfId, pitch: +g.pitch.toFixed(2), viewYaw: +g.viewYaw.toFixed(2), target: e ? { x: +e.last.x.toFixed(2), z: +e.last.z.toFixed(2), hp: +e.last.hp.toFixed(1), state: e.last.state } : null }; })()");
    await page.eval("(() => { __ashen.game.pitch = -0.85; return true; })()");
    await page.keyDown('Tab'); await sleep(40); await page.keyUp('Tab');
    let st = null;
    for (let i = 0; i < 60; i++) { st = await snapT(); if (st.lid) break; await sleep(50); }
    await sleep(400);
    const before = await snapT();
    await page.keyDown('Digit2'); await sleep(40); await page.keyUp('Digit2');
    await sleep(3200);
    const after = await snapT();
    const evs = await page.eval("window.__evs");
    console.log('=== lockpistol: locked flintlock with the camera pitched away ===');
    console.log('before ' + JSON.stringify(before));
    console.log('after  ' + JSON.stringify(after));
    console.log('events ' + JSON.stringify(evs));
  }
} finally {
  try { await page?.ws?.close(); } catch {}
  try { await browser.close(); } catch {}
  try { serverProc?.kill(); } catch {}
  if (process.platform === 'win32' && serverProc?.pid) { try { spawn('taskkill', ['/PID', String(serverProc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, detached: true }).unref(); } catch {} }
}
