// Combo probe: boots a private dev server, enters training vs the still Dummy, mashes 'light'
// through the debug socket and records server 'swing' events + self snapshots.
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
  await page.goto(BASE + '/?debug=1&lite=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(3000);
  await page.eval("(() => { const inp = __ashen.input; inp.requestLock = () => {}; return true; })()");
  await jsClick(page, '.nav-item[data-panel="training"]');
  await sleep(300);
  await jsClick(page, '.train-opt[data-train="dummy"]');
  await sleep(300);
  await jsClick(page, '.nav-item[data-panel="lan"]');
  await sleep(400);
  await jsClick(page, '.mode-card[data-mode="training"]');
  await page.waitFor("__ashen.game.mode === 'play' && !document.getElementById('hud').hidden && __ashen.game.entities.size >= 2 && __ashen.game.gameMode === 'training'", { timeout: 180000 });
  await sleep(2500);
  const pre = await page.eval("({ pause: !document.getElementById('focus-overlay').hidden })");
  if (pre.pause) { try { await page.click('#btn-resume'); } catch {} await sleep(500); }
  await page.eval("(() => { const o = document.getElementById('focus-overlay'); if (o) o.hidden = true; document.body.classList.remove('paused'); __ashen.input.enabled = true; return true; })()");
  await sleep(1200);
  const info = await page.eval("({ gameMode: __ashen.game.gameMode, players: [...__ashen.game.entities.values()].filter(e => e.id !== __ashen.game.selfId).map(e => e.name || e.id) })");
  console.log('room:', JSON.stringify(info));

  await page.eval(`(() => {
    window.__swings = [];
    window.__snaps = [];
    const g = __ashen.game;
    const orig = g.handleEvents.bind(g);
    g.handleEvents = function (events, players) {
      for (const ev of (events || [])) if (ev.type === 'swing' || ev.type === 'sidearm' || ev.type === 'perilous') window.__swings.push({ at: Math.round(performance.now()), type: ev.type, kind: ev.kind, step: ev.step, wp: ev.wp, id: ev.id });
      return orig(events, players);
    };
    const ws = __ashen.net.ws;
    ws.addEventListener('message', (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m.type !== 'snap' || !m.players) return;
        const me = m.players.find((p) => p.id === __ashen.game.selfId);
        if (!me) return;
        window.__snaps.push({ at: Math.round(performance.now()), state: me.state, kind: me.kind, step: me.step, st: me.st, sd: me.sd, hp: me.hp });
      } catch {}
    });
    window.__mash = async (intervalMs, count) => {
      for (let i = 0; i < count; i++) { __ashen.net.act('light', __ashen.game.getAimYaw()); await new Promise((r) => setTimeout(r, intervalMs)); }
    };
    window.__bursts = async (gapMs, periodMs, count) => {
      for (let i = 0; i < count; i++) {
        __ashen.net.act('light', __ashen.game.getAimYaw());
        await new Promise((r) => setTimeout(r, gapMs));
        __ashen.net.act('light', __ashen.game.getAimYaw());
        await new Promise((r) => setTimeout(r, periodMs - gapMs));
      }
    };
    return true;
  })()`);

  const run = async (label, expr, waitMs) => {
    await sleep(900);
    await page.eval("window.__swings.length = 0; window.__snaps.length = 0; true");
    await page.eval(expr);
    await sleep(waitMs);
    const swings = await page.eval("window.__swings.filter((s) => s.type === 'swing' || s.type === 'perilous').map((s) => ({ at: s.at - (window.__swings[0] ? window.__swings[0].at : 0), kind: s.kind, step: s.step }))");
    const snaps = await page.eval("window.__snaps.map((s) => ({ at: s.at, state: s.state, kind: s.kind, step: s.step, st: s.st, hp: s.hp }))");
    const runs = [];
    let prev = null;
    for (const s of snaps) {
      const id = s.state === 'attack' ? s.kind + ':' + s.step : s.state;
      if (!prev || id !== prev.id || (s.state === 'attack' && s.st < prev.st - 0.005)) runs.push({ id, start: s.at, st: s.st });
      prev = { id, st: s.st };
    }
    const attackRuns = runs.filter((r) => r.id.includes(':'));
    console.log('=== ' + label + ' ===');
    console.log('swing events (' + swings.length + '): ' + swings.map((s) => (s.kind === 'light' ? 'L' + (s.step + 1) : s.kind)).join(' '));
    console.log('snapshot attack runs (' + attackRuns.length + '): ' + attackRuns.map((r) => r.id).join(' '));
    if (process.env.ASHEN_PROBE_FULL) {
      const t0 = snaps.length ? snaps[0].at : 0;
      console.log('timeline: ' + runs.map((r, i) => r.id + '@' + (r.start - t0) + (i + 1 < runs.length ? '[' + (runs[i + 1].start - r.start) + 'ms]' : '')).join(' '));
    }
    const bad = [];
    for (let i = 1; i < swings.length; i++) {
      const a = swings[i - 1], b = swings[i];
      if (a.kind === 'light' && b.kind === 'light' && b.step !== (a.step + 1) % 5) bad.push('L' + (a.step + 1) + '->L' + (b.step + 1));
    }
    console.log('non-sequential light transitions: ' + (bad.length ? bad.join(', ') : 'none'));
    const badRuns = [];
    for (let i = 1; i < attackRuns.length; i++) if (attackRuns[i].id === attackRuns[i - 1].id) badRuns.push(attackRuns[i].id + '@' + attackRuns[i].start);
    console.log('same attack run repeated back-to-back: ' + (badRuns.length ? badRuns.join(', ') : 'none'));
    const endHp = await page.eval("__ashen.game.entities.get(__ashen.game.selfId).hp");
    console.log('self hp after: ' + endHp);
  };
  const only = process.env.ASHEN_PROBE_ONLY || '';
  if (!only || only === '140') await run('mash 140ms x 30', 'window.__mash(140, 30)', 1800);
  if (!only || only === '90') await run('mash 90ms x 40', 'window.__mash(90, 40)', 1800);
  if (!only || only === '225') await run('mash 225ms x 24', 'window.__mash(225, 24)', 1800);
  if (!only || only === 'burst') await run('bursts 60ms gap / 520ms period x 8', 'window.__bursts(60, 520, 8)', 1800);
  if (!only || only === '330') await run('mash 330ms x 16', 'window.__mash(330, 16)', 1800);
  if (!only || only === '700') await run('single presses 700ms apart x 8 (combo reset check)', 'window.__mash(700, 8)', 600);
  const tail = await page.eval("window.__snaps.slice(-3)");
  console.log('tail snaps:', JSON.stringify(tail));
} finally {
  try { await page?.ws?.close(); } catch {}
  try { await browser.close(); } catch {}
  try { serverProc?.kill(); } catch {}
  if (process.platform === 'win32' && serverProc?.pid) { try { spawn('taskkill', ['/PID', String(serverProc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, detached: true }).unref(); } catch {} }
}
