// Ashen Oath — end-to-end smoke test.
//
// Boots a throwaway dev server with test hooks (`--test`), drives the real app in headless Chrome
// over CDP, and checks the menu, training, touch controls, trick weapons, chat + pause flow, FFA
// round end and the duel queue/champion cycle. Screenshots of each state land in artifacts/smoke/.
//
//   npm run smoke                         self-contained: starts its own server on port 5199
//   ASHEN_SMOKE_URL=http://… npm run smoke  reuse a running server started with `--test`
//   ASHEN_ONLY=duel,ffa npm run smoke       run only the named steps (development shortcut)
//
// Test hooks only fast-forward a match (score / vitality); everything after that — round end, duel
// end, results, requeueing — runs through the real simulation.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, sleep } from './cdp.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ASHEN_SMOKE_PORT || 5199);
const BASE = (process.env.ASHEN_SMOKE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws';
const ARTIFACTS = path.join(ROOT, 'artifacts', 'smoke');
fs.mkdirSync(ARTIFACTS, { recursive: true });

const STARTED = Date.now();
const stamp = () => `${((Date.now() - STARTED) / 1000).toFixed(1)}s`;
const log = (...a) => console.log(...a);

// ── Tiny assertion helpers ───────────────────────────────────────────────────

const results = [];
function check(name, cond, detail) {
  const ok = !!cond;
  results.push({ name, ok });
  if (ok) log(`  PASS  ${name}`);
  else log(`  FAIL  ${name}${detail !== undefined ? `\n          got: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  return ok;
}
function section(title) {
  log(`\n── ${title} ─────────────────────────────────────────`);
}
async function step(name, fn) {
  // A thrown error (timeout, missing element) fails the scenario without aborting the whole run.
  try {
    return await fn();
  } catch (err) {
    check(name, false, String(err && err.message ? err.message : err));
    return undefined;
  }
}

// ── Server under test ────────────────────────────────────────────────────────

let serverProc = null;
function stopServer() {
  const pid = serverProc?.pid;
  if (!pid) return;
  try { serverProc.kill(); } catch { /* ignore */ }
  if (process.platform === 'win32') {
    try {
      const t = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, detached: true });
      t.unref();
    } catch { /* ignore */ }
  }
  serverProc = null;
}

async function health(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* not listening yet */ }
    await sleep(250);
  }
  return null;
}

async function ensureServer() {
  if (process.env.ASHEN_SMOKE_URL) {
    const h = await health(4000);
    if (!h) throw new Error(`No server answering at ${BASE}`);
    if (!h.test) throw new Error(`Server at ${BASE} was started without --test; FFA/duel fast-forward scenarios need it.`);
    return h;
  }
  const logFile = path.join(ARTIFACTS, 'server.log');
  fs.writeFileSync(logFile, '');
  const out = fs.openSync(logFile, 'a');
  serverProc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs'), '--dev', '--test'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  const h = await health(45000);
  if (!h) throw new Error(`Smoke server did not come up on ${BASE} within 45s (see ${logFile})`);
  // Warm the dev pipeline (dependency optimizer + transforms) before Chrome arrives, so the first
  // page load is not racing Vite's cold start on a slow machine.
  for (const p of ['/', '/src/main.ts', '/src/ui.ts', '/src/game/Game.ts']) {
    try { const r = await fetch(BASE + p); await r.text(); } catch { /* the page load will surface real errors */ }
  }
  return h;
}

/** Open a fresh tab, navigate, and wait for the app bundle to expose its dev handle. */
async function openPage(browser, url, { timeout = 90000 } = {}) {
  const page = await browser.newPage('about:blank');
  const t0 = Date.now();
  await page.goto(url);
  const logs = [];
  try {
    await page.waitFor(`document.readyState === 'complete' && !!window.__ashen`, { timeout });
  } catch (err) {
    logs.push(...page.exceptions.slice(0, 4), ...page.failedRequests.slice(0, 4));
    throw new Error(`page did not boot ${url} in ${Math.round((Date.now() - t0) / 1000)}s${logs.length ? ` — ${logs.join(' | ')}` : ''}`);
  }
  await installHelpers(page);
  log(`  (page ready in ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  return page;
}

/** Close the tab (freeing its CPU) but keep the Page object so its logs stay readable. */
async function closePage(page) {
  if (!page) return;
  try { await fetch(`http://127.0.0.1:${page.browser.port}/json/close/${page.targetId}`); } catch { /* ignore */ }
  try { page.ws?.close(); } catch { /* ignore */ }
  await sleep(350);
}

// ── Raw WebSocket helper (plays the part of a second human on the LAN) ───────

class Helper {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.welcome = null;
    this.id = '';
    this.snap = null;
    this.events = [];
    this.trace = null; // optional array: one compact { t, p:[{id,state,sd,hp}] } record per snapshot
    this.onSnap = null; // optional (snap) => void hook, called synchronously per snapshot
  }
  connect(name, mode) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error(`helper ${name}: no welcome within 6s`)), 6000);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'join', name, mode })));
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.type === 'welcome') {
          this.welcome = m;
          this.id = m.id;
          clearTimeout(timer);
          resolve(m);
        } else if (m.type === 'snap') {
          this.snap = m;
          if (m.events) this.events.push(...m.events);
          if (this.trace && m.players) {
            this.trace.push({ t: m.t, p: m.players.map((q) => ({ id: q.id, state: q.state, sd: q.sd, hp: q.hp, post: q.post })) });
            if (this.trace.length > 300) this.trace.shift();
          }
          if (this.onSnap) this.onSnap(m);
        }
      });
      ws.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
  }
  send(obj) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }
  debug(op, extra = {}) { this.send({ type: 'debug', op, ...extra }); }
  me() { return this.snap ? this.snap.players.find((p) => p.id === this.id) ?? null : null; }
  close() { try { this.ws?.close(); } catch { /* ignore */ } }
}

// ── In-page helpers (window.__t) ─────────────────────────────────────────────

const HELPERS = `(() => {
  const $ = (id) => document.getElementById(id);
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  // Event + floating-text capture (used by the trick-weapon scenario): see the wrap() block below.
  window.__ev = { log: [], floats: [] };
  // Client-side projectile rendering log (trick weapons): every in-flight projectile snapshot the
  // client applied (k: 0 bullet / 1 rocket) and how many tracers / rockets the effects layer drew.
  window.__fx = { projs: [], tracers: 0, rockets: 0, tracerKs: [] };
  const T = {
    self() { const g = __ashen.game; const e = g.entities.get(g.selfId); return e ? e.last : null; },
    room() { const l = __ashen.hud.latest; return l ? l.room : null; },
    phase() { const l = __ashen.hud.latest; return l ? l.room.phase : null; },
    text(id) { const el = $(id); return el ? clean(el.textContent) : null; },
    shown(id) { const el = $(id); return !!el && !el.hidden; },
    css(id, prop) { const el = $(id); return el ? getComputedStyle(el)[prop] : null; },
    banner() {
      const b = $('banner');
      return { on: b.classList.contains('show'), cls: b.className, kicker: T.text('banner-kicker'), main: T.text('banner-main'), sub: T.text('banner-sub') };
    },
    pause() { return !$('focus-overlay').hidden; },
    results() { return !$('results-overlay').hidden; },
    rows(sel) { return [...document.querySelectorAll(sel)].map((e) => clean(e.textContent)); },
    log() { return T.rows('#chat-log .chat-line'); },
    feed() { return T.rows('#kill-feed .feed-item'); },
    toast() { return T.text('toast'); },
    dbg(op, extra) { __ashen.net.raw(Object.assign({ type: 'debug', op }, extra || {})); },
    // Which weapon the rig is actually holding right now (visual truth) + the last snapshot's weapon.
    rig(id) {
      const g = __ashen.game; const e = g.entities.get(id || g.selfId);
      if (!e || !e.rig) return null;
      const r = e.rig;
      const root = !!(r.trickRoot && r.trickRoot.visible);
      const sw = !!(r.swordPivot && r.swordPivot.visible);
      const mallet = root && !!(r.trickMallet && r.trickMallet.visible);
      const pistol = root && !!(r.trickPistol && r.trickPistol.visible);
      const bazooka = root && !!(r.trickBazooka && r.trickBazooka.visible);
      return { wp: e.last.wp, vis: mallet ? 'mallet' : pistol ? 'pistol' : bazooka ? 'bazooka' : sw ? 'sword' : 'none', root, sw, mallet, pistol, bazooka };
    },
    ev() { return __ev.log.slice(); },
    floats() { return __ev.floats.slice(); },
    evClear() { __ev.log.length = 0; __ev.floats.length = 0; __fx.projs.length = 0; __fx.tracers = 0; __fx.rockets = 0; __fx.tracerKs.length = 0; },
    fxLog() { return { projs: __fx.projs.slice(), tracers: __fx.tracers, rockets: __fx.rockets, tracerKs: __fx.tracerKs.slice() }; },
    projs() { const r = T.room(); return r ? r.projs : []; },
    overlap(a, b) {
      const ra = $(a).getBoundingClientRect(), rb = $(b).getBoundingClientRect();
      return ra.left < rb.right && ra.right > rb.left && ra.top < rb.bottom && ra.bottom > rb.top;
    },
    idle() { const p = T.self(); return !!p && p.dead === 0 && p.state === 'idle' && p.y < 0.05; },
    // In-page state recorder: samples the server snapshot + HUD every 20 ms while on, so short-lived
    // states (a 0.4 s attack, the DRINKING frame) are caught even when CDP round-trips are slow.
    rec() { __rec.on = true; __rec.last = ''; __rec.seen = []; },
    // Pure read: recording keeps running so waitSeen can poll without killing the series the callers inspect.
    seen() { return __rec.seen; },
    // Frame-synced scene log (used by the duel scenario): called from the wrapped hud.frame() so every
    // entry is taken after the DOM has caught up with the newest server snapshot. A new entry is
    // appended whenever the room phase, fighters, queue, champion, winner, results flag or our own
    // spectator/win state changes, and refreshed for a few frames so late text (e.g. the button
    // countdown) lands in it. Short phases (countdown, roundEnd before the results overlay) stay
    // readable long after they have ended, no matter how slow a CDP screenshot is.
    _sceneSnap() {
      const l = __ashen.hud.latest;
      const room = l ? l.room : null;
      const p = T.self();
      const resBtn = $('btn-results-continue');
      return {
        at: Date.now(), mode: __ashen.game.mode, phase: room ? room.phase : null,
        results: T.results(), enabled: __ashen.input.enabled, pause: T.pause(), hudShown: !$('hud').hidden,
        role: T.text('hud-role'), streak: T.text('hud-streak'), modeText: T.text('hud-mode'),
        boardTitle: T.text('board-title'), boardSub: T.text('board-sub'),
        objective: T.text('hud-objective'), timer: T.text('hud-timer'),
        cards: T.rows('#board-body .duel-now'), queue: T.rows('#board-body .q-row'),
        qEmpty: document.querySelectorAll('#board-body .q-empty').length,
        banner: T.banner(), feed: T.feed(), log: T.log(),
        spec: p ? p.spec : null, wins: p ? p.wins : null,
        specBar: T.shown('spectator-bar'), specPos: T.text('spec-pos'), specSub: T.text('spec-sub'),
        res: {
          kicker: T.text('results-kicker'), title: T.text('results-title'),
          cls: $('results-title') ? $('results-title').className : null,
          sub: T.text('results-sub'), rows: T.rows('#results-table .res-row'), me: T.rows('#results-table .res-row.me'),
          btn: T.text('btn-results-continue'), disabled: !!resBtn && resBtn.disabled, leave: T.text('btn-results-leave'),
        },
        fighterIds: room ? room.fighterIds.slice() : null, championId: room ? room.championId : null,
        winnerId: room ? room.winnerId : null,
        queueInfo: room ? room.queueInfo.map(function (q) { return { id: q.id, name: q.name, pos: q.pos }; }) : null,
      };
    },
    _logTick() {
      if (!__t._scenes) return;
      const l = __ashen.hud.latest, g = __ashen.game;
      if (!l) { __t._sceneLast = ''; __t._sceneCur = null; return; }
      const room = l.room, p = T.self();
      const sig = [
        g.mode, room.phase, room.fighterIds.join('+'), room.championId || '', room.winnerId || '',
        room.queueInfo.map(function (q) { return q.id + ':' + q.pos; }).join(','),
        T.results() ? 'R' : '-', p ? p.spec : '-', p ? p.wins : '-',
      ].join('|');
      if (sig !== __t._sceneLast) {
        __t._sceneLast = sig;
        __t._sceneCur = { fresh: 4 };
        __t._scenes.push(__t._sceneCur);
        if (__t._scenes.length > __t._sceneCap) __t._scenes.shift();
      }
      const cur = __t._sceneCur;
      if (!cur || cur.fresh <= 0) return;
      cur.fresh--;
      Object.assign(cur, T._sceneSnap());
    },
  };
  window.__t = T;
  // Wrap the game's event handler and the effects' floating-text spawner once (own properties shadow
  // the prototypes), so the trick-weapon scenario can assert on what the client really received/played.
  (function wrap() {
    const g = window.__ashen && __ashen.game;
    if (!g || g._evWrapped) return;
    const origH = g.handleEvents.bind(g);
    g.handleEvents = function (events, players) {
      const sp = T.self();
      for (const ev of events) {
        __ev.log.push(Object.assign({ at: Date.now(), _sx: sp ? sp.x : null, _sz: sp ? sp.z : null }, ev));
        if (__ev.log.length > 600) __ev.log.shift();
      }
      return origH(events, players);
    };
    const fx = g.effects;
    if (fx && !fx._ftWrapped) {
      const origF = fx.floatText.bind(fx);
      fx.floatText = function (pos, text, color, big) {
        __ev.floats.push({ at: Date.now(), text: text, color: color, big: !!big });
        if (__ev.floats.length > 240) __ev.floats.shift();
        return origF(pos, text, color, big);
      };
      fx._ftWrapped = true;
    }
    if (fx && !fx._fxWrapped) {
      const origSP = fx.setProjectiles.bind(fx);
      fx.setProjectiles = function (projs) {
        if (projs && projs.length) __fx.projs.push(projs.map(function (p) { return String(p.k); }).join(''));
        return origSP(projs);
      };
      const origAT = fx.acquireTracer.bind(fx);
      fx.acquireTracer = function (pr) { __fx.tracers++; __fx.tracerKs.push(String(pr.k)); return origAT(pr); };
      const origAR = fx.acquireRocket.bind(fx);
      fx.acquireRocket = function (pr) { __fx.rockets++; return origAR(pr); };
      fx._fxWrapped = true;
    }
    g._evWrapped = true;
  })();
  // Wrap hud.frame() once: after the HUD has drawn each frame, run the scene log and then any
  // armed frame hook (T._afterFrame). Hooks run in the same task as the DOM update, so they are
  // not starved by slow software-rendered frames the way setInterval polling can be.
  if (!T._frameWrapped) {
    const orig = __ashen.hud.frame.bind(__ashen.hud);
    __ashen.hud.frame = function () { orig(); T._logTick(); if (T._afterFrame) T._afterFrame(); };
    T._frameWrapped = true;
  }
  window.__rec = { on: false, last: '', seen: [] };
  const ab = (n) => document.querySelector('.ability[data-ab="' + n + '"]');
  setInterval(() => {
    if (!__rec.on) return;
    const p = T.self();
    if (!p) return;
    const fx = __ashen.game.effects;
    const room = T.room();
    const rg = T.rig();
    const s = {
      state: p.state, kind: p.kind, step: p.step, guard: p.guard, dead: p.dead, hp: p.hp, post: Math.round(p.post * 10) / 10, heal: p.heal, cd: p.cd, y: Math.round(p.y * 100) / 100, spec: p.spec,
      wp: p.wp, sd: p.sd, rig: rg ? rg.vis : null,
      projs: (room && room.projs ? room.projs : []).map(function (x) { return String(x.k); }).join(''),
      rockets: fx && fx.rockets ? fx.rockets.size : 0, tracers: fx && fx.tracers ? fx.tracers.size : 0,
      hudState: T.text('vitals-state'), healCount: T.text('heal-count'),
      lightActive: !!ab('light') && ab('light').classList.contains('active'),
      guardActive: !!ab('guard') && ab('guard').classList.contains('active'),
      healActive: !!ab('heal') && ab('heal').classList.contains('active'),
      spent: document.querySelectorAll('#gourds .gourd.spent').length,
      guardDown: !!document.querySelector('.tbtn.tb-defend') && document.querySelector('.tbtn.tb-defend').classList.contains('down'),
    };
    const key = [s.state, s.kind, s.guard, s.dead, s.hudState, s.lightActive, s.guardActive, s.healActive, s.heal, s.spent, s.guardDown, s.hp, s.post, s.y, s.wp, s.sd, s.rig, s.projs, s.rockets, s.tracers].join('|');
    if (key === __rec.last) return;
    __rec.last = key;
    __rec.seen.push(s);
    if (__rec.seen.length > 500) __rec.seen.shift();
  }, 20);
  return 'ok';
})()`;

async function installHelpers(page) {
  await page.eval(HELPERS);
}

/** Wait until our fighter is idle on the ground (and respawned if dead). */
async function waitIdle(page, timeout = 6000) {
  await page.waitFor(`__t.idle()`, { timeout, label: 'self idle' });
}

/** Wait until the menu teardown has dropped the old room's entities (it runs a frame after the menu returns). */
async function waitMenuClear(page, timeout = 2500) {
  await page.waitFor(`__ashen.game.mode === 'menu' && __ashen.game.entities.size === 0`, { timeout }).catch(() => {});
}

/** Wait until the rig's held weapon (visual truth: sword / mallet / pistol / bazooka) reads `vis`.
 *  The rig pose is applied on the next animation frame after the snapshot, so poll instead of reading once. */
async function waitRig(page, vis, timeout = 1500) {
  const t0 = Date.now();
  let rig = null;
  while (Date.now() - t0 < timeout) {
    rig = await page.eval(`__t.rig()`);
    if (rig && rig.vis === vis) return { ok: true, rig };
    await sleep(25);
  }
  return { ok: false, rig };
}

/** Wait until the latest snapshot reports the given room phase. */
async function waitPhase(page, phase, timeout = 15000) {
  await page.waitFor(`__t.phase() === ${JSON.stringify(phase)}`, { timeout, label: `phase ${phase}` });
}

/** Wait until a recorded sample (see __t.rec) matches `pred`. The recorder runs inside the page,
 *  so a fast attack that starts and ends between two CDP round-trips is still caught. */
async function waitSeen(page, pred, timeout = 1800) {
  return page
    .waitFor(`__t.seen().some(${pred})`, { timeout, label: `recorded sample ${pred}` })
    .then(() => true)
    .catch(() => false);
}

/**
 * Arm a per-HUD-frame log (window.__hudLog). T._afterFrame runs inside the HUD frame task, right after
 * hud.frame() has refreshed the DOM, so each entry pairs the snapshot that frame drew (__t.self()) with
 * the text and classes it produced. The 20 ms recorder can instead sample a snapshot before the next HUD
 * frame, or the HUD frame can land after a short state (a 0.43 s slash) already ended. Disarm with
 * `__t._afterFrame = null` when done.
 */
async function armHudLog(page) {
  await page.eval(`(() => {
    window.__hudLog = [];
    __t._afterFrame = () => {
      const s = __t.self(); if (!s) return;
      const ab = (n) => document.querySelector('.ability[data-ab="' + n + '"]');
      __hudLog.push({
        state: s.state, kind: s.kind, sd: s.sd, wp: s.wp, hudState: __t.text('vitals-state'), healCount: __t.text('heal-count'),
        lightActive: !!ab('light') && ab('light').classList.contains('active'),
        healActive: !!ab('heal') && ab('heal').classList.contains('active'),
        spent: document.querySelectorAll('#gourds .gourd.spent').length,
      });
      if (__hudLog.length > 400) __hudLog.shift();
    };
    return 'ok';
  })()`);
}

/**
 * Press a key when the fighter can act and check that the server put us into the expected state.
 * Retries because sparring bots may land a hit at any moment.
 */
async function tryAction(page, key, pred, { attempts = 6, holdMs = 45 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try { await waitIdle(page, 3000); } catch { continue; }
    await page.eval(`__t.rec()`);
    await page.press(key, { holdMs });
    if (await waitSeen(page, pred, 2600)) return true;
  }
  await page.eval(`__t.seen()`);
  return false;
}

/** Click a touch control once the fighter can act and check the resulting server state. */
async function tryTouch(page, selector, pred, { attempts = 5 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try { await waitIdle(page, 3000); } catch { continue; }
    const c = await page.centerOn(selector);
    if (!c) return false;
    await page.eval(`__t.rec()`);
    await page.clickAt(c.x, c.y);
    if (await waitSeen(page, pred, 1200)) return true;
  }
  await page.eval(`__t.seen()`);
  return false;
}

/** Press and HOLD a touch control (tap-vs-hold tests) until the recorder sees `pred`, then release. */
async function tryTouchHold(page, selector, pred, { attempts = 5, holdMs = 420 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try { await waitIdle(page, 3000); } catch { continue; }
    const c = await page.centerOn(selector);
    if (!c) return false;
    await page.eval(`__t.rec()`);
    await page.mouseDown(c.x, c.y);
    const ok = await waitSeen(page, pred, holdMs + 700);
    await sleep(holdMs);
    await page.mouseUp(c.x, c.y);
    if (ok) return true;
  }
  await page.eval(`__t.seen()`);
  return false;
}

// ── Scenario 1: menu (page A, touch + manual driver) ─────────────────────────

async function scenarioMenu(page) {
  section('Menu');
  const m = await page.eval(`(() => ({
    title: document.title,
    menuShown: !document.getElementById('menu').classList.contains('is-hidden'),
    hudHidden: document.getElementById('hud').hidden,
    modes: [...document.querySelectorAll('.mode-card')].map((c) => c.dataset.mode),
    lanUrl: __t.text('lan-url'),
    pill: __t.text('server-pill'),
    pillOffline: document.getElementById('server-pill').classList.contains('offline'),
    name: document.getElementById('name-input').value,
    touchClass: document.body.classList.contains('touch'),
    touchUi: __t.css('touch-ui', 'display'),
    lite: __ashen.game.lite,
    manual: __ashen.game.manual,
    version: __t.text('server-pill') && __ashen.net.constructor.name,
  }))()`);
  check('page title is Ashen Oath', m.title.includes('Ashen Oath'), m.title);
  check('menu visible, HUD hidden', m.menuShown && m.hudHidden);
  check('three mode cards: ffa, duel, training', JSON.stringify(m.modes) === JSON.stringify(['ffa', 'duel', 'training']), m.modes);
  check('LAN address shown and is a URL', /^http:\/\/(\d{1,3}(\.\d{1,3}){3}|localhost):\d+$/.test(m.lanUrl || ''), m.lanUrl);
  check('server pill reads LOCAL SERVER (online)', m.pill === 'LOCAL SERVER' && !m.pillOffline, m.pill);
  check('fresh profile starts with default name Ronin', m.name === 'Ronin', m.name);
  check('test URL flags: touch + lite + manual active', m.touchClass && m.lite && m.manual, `${m.touchClass}/${m.lite}/${m.manual}`);
  check('touch overlay hidden on the menu', m.touchUi === 'none', m.touchUi);
  await page.screenshot('01-menu');

  // Name field: whitespace is collapsed, length capped at 14, stored locally, empty falls back to Ronin.
  const names = await page.eval(`(() => {
    const input = document.getElementById('name-input');
    const set = (v) => { input.value = v; input.dispatchEvent(new Event('change', { bubbles: true })); return { value: input.value, stored: localStorage.getItem('ashen-oath-name') }; };
    const a = set('  Kenshin   of  Ash  ');
    const b = set('  ');
    const c = set('Ronin');
    return { a, b, c };
  })()`);
  check('name is whitespace-collapsed and saved', names.a.value === 'Kenshin of Ash' && names.a.stored === 'Kenshin of Ash', names.a);
  check('blank name falls back to Ronin', names.b.value === 'Ronin' && names.b.stored === 'Ronin', names.b);
  check('name reset for the remaining scenarios', names.c.value === 'Ronin', names.c);

  // Sound toggle hotkey.
  await page.press('KeyM');
  const mutedOn = await page.eval(`document.getElementById('btn-sound').classList.contains('muted') && __t.text('toast') === 'Sound muted.'`);
  await page.press('KeyM');
  const mutedOff = await page.eval(`!document.getElementById('btn-sound').classList.contains('muted') && __t.text('toast') === 'Sound on.'`);
  check('M toggles mute on and off', mutedOn && mutedOff, `${mutedOn}/${mutedOff}`);
}

// ── Scenario 2: training (page A) ────────────────────────────────────────────

async function scenarioTraining(page) {
  section('Training: enter, HUD, controls, heal, leave');
  // Test hook: hold the sparring brothers back for the controls pass. A brother's swing landing in
  // the middle of a measured action (or three bots whittling down a passive trainee during a slow
  // screenshot) is what made these checks flaky; they are released again for the "lands a hit" check.
  // The hold is also sent on a fast page-side timer from before the room even exists (the server
  // ignores debug ops with no room), so it is in place the moment the training room is joined —
  // waiting for the HUD first lost the race on a slow machine and a brother's first cut landed.
  await page.eval(`window.__sparHoldTimer = setInterval(() => __t.dbg('sparHold', { hold: true }), 50)`);
  await page.click('.mode-card[data-mode="training"]');
  await page.waitFor(`__t.shown('hud') && __ashen.game.entities.size === 4 && !!__t.self()`, { timeout: 20000 });
  await page.eval(`clearInterval(window.__sparHoldTimer); __t.dbg('sparHold', { hold: true })`);
  await sleep(350); // let the manual HUD frame run a few times

  const s = await page.eval(`(() => ({
    menuHidden: document.getElementById('menu').classList.contains('is-hidden'),
    hudShown: __t.shown('hud'),
    connecting: __t.shown('connecting'),
    inGame: document.body.classList.contains('in-game'),
    touchUi: __t.css('touch-ui', 'display'),
    chatCss: __t.css('chat', 'display'),
    abilityCss: __t.css('ability-bar', 'display'),
    hudMode: __t.text('hud-mode'),
    hudName: __t.text('hud-name'),
    role: __t.text('hud-role'),
    objective: __t.text('hud-objective'),
    timer: __t.text('hud-timer'),
    kd: __t.text('hud-kd'),
    hp: __t.text('hp-num'),
    post: __t.text('post-num'),
    postBarShown: (() => { const el = document.getElementById('posture-center'); return !el.hidden && getComputedStyle(el).display !== 'none'; })(),
    hasPosture: document.getElementById('hud').classList.contains('has-posture'),
    heal: __t.text('heal-count'),
    boardTitle: __t.text('board-title'),
    boardSub: __t.text('board-sub'),
    boardRows: __t.rows('#board-body .b-row'),
    meRow: __t.rows('#board-body .b-row.me'),
    markers: document.querySelectorAll('#world-markers .nameplate').length,
    markerNames: __t.rows('#world-markers .np-name'),
    pause: __t.pause(), results: __t.results(),
    enabled: __ashen.input.enabled,
    isTouch: __ashen.input.isTouch,
    spec: __ashen.hud.latest.players.find((p) => p.id === __ashen.game.selfId).spec,
    leaveBoardOverlap: __t.overlap('hud-leave', 'board'),
    leaveBox: (() => { const r = document.getElementById('hud-leave').getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; })(),
  }))()`);
  check('HUD shown, menu hidden, not stuck connecting', s.hudShown && s.menuHidden && !s.connecting && s.inGame, s);
  check('mode label is QUIET COURTYARD', s.hudMode === 'QUIET COURTYARD', s.hudMode);
  check('role label is SPARRING · YOU', s.role === 'SPARRING · YOU', s.role);
  check('objective + endless timer', s.objective === 'ENDLESS SPARRING · 3 BROTHERS' && s.timer === '∞', `${s.objective} | ${s.timer}`);
  check('vitals start full (100 hp, 0 posture, 3 gourds)', s.hp === '100' && s.post === '0' && s.heal === '3' && s.kd.startsWith('0 KILLS'), `${s.hp}/${s.post}/${s.heal}/${s.kd}`);
  check('posture bar: hidden while posture is zero (no top-centre bar, no has-posture on the HUD)', !s.postBarShown && !s.hasPosture, { shown: s.postBarShown, has: s.hasPosture });
  check('board: STANDINGS / SPARRING, 4 rows, one YOU row', s.boardTitle === 'STANDINGS' && s.boardSub === 'SPARRING' && s.boardRows.length === 4 && s.meRow.length === 1 && s.meRow[0].includes('Ronin') && s.meRow[0].includes('YOU'), s.boardRows);
  check('3 BOT nameplates around the arena', s.markers === 3 && s.markerNames.every((n) => n.includes('BOT')), s.markerNames);
  check('touch controls shown; chat + ability bar hidden', s.touchUi === 'block' && s.chatCss === 'none' && s.abilityCss === 'none', `${s.touchUi}/${s.chatCss}/${s.abilityCss}`);
  check('no overlays in touch mode, input enabled, fighting (spec 0)', !s.pause && !s.results && s.enabled && s.isTouch && s.spec === 0, s);
  check('MENU button does not overlap the board', !s.leaveBoardOverlap, s.leaveBox);
  await page.screenshot('02-training-hud');

  // ── Movement (keyboard still works in touch mode)
  const p0 = await page.eval(`(() => { const p = __t.self(); return { x: p.x, z: p.z }; })()`);
  await page.keyDown('KeyW');
  // Hold W until the server has actually walked the fighter (a fixed hold sampled a starved page
  // that had barely stepped and read as "no movement" on a slow machine).
  let p1 = p0, moved = 0;
  for (let i = 0; i < 40 && moved <= 0.8; i++) {
    await sleep(100);
    p1 = await page.eval(`(() => { const p = __t.self(); return { x: p.x, z: p.z }; })()`);
    moved = Math.hypot(p1.x - p0.x, p1.z - p0.z);
  }
  await page.keyUp('KeyW');
  await sleep(150);
  check('W moves the fighter on the server', moved > 0.8, `moved ${moved.toFixed(2)} from ${JSON.stringify(p0)} to ${JSON.stringify(p1)}`);

  // ── Keyboard actions
  check('J = light slash', await tryAction(page, 'KeyJ', `(s) => s.state === 'attack' && s.kind === 'light'`));
  const lightSeen = await page.eval(`__t.seen()`);
  // The HUD is refreshed by hud.frame() (33 ms driver tick), while the recorder polls every 20 ms. On a
  // starved main thread the recorder can sample a slash snapshot after onSnap but before the next HUD
  // frame, or the HUD frame can land after the 0.43 s slash already ended. Capture the HUD state from
  // inside the HUD frame task itself (T._afterFrame runs right after the DOM update) so the reading
  // always matches what the HUD drew from that frame's snapshot. Retried in case the driver stalls
  // through a whole slash.
  await armHudLog(page);
  let lightHud = null;
  const lightHudLog = [];
  try {
    for (let i = 0; i < 3 && !lightHud; i++) {
      try { await waitIdle(page, 3000); } catch { continue; }
      await page.eval(`window.__hudLog.length = 0; void 0`);
      await page.press('KeyJ', { holdMs: 45 });
      const t0 = Date.now();
      while (Date.now() - t0 < 2500 && !lightHud) {
        const log = await page.eval(`window.__hudLog`).catch(() => []);
        for (const x of log) lightHudLog.push(x);
        lightHud = log.find((x) => x.state === 'attack' && x.kind === 'light' && x.hudState === 'ATTACKING' && x.lightActive) || null;
        // stop early once the slash is over: a HUD frame drew an idle state after an attack state
        const last = log[log.length - 1];
        if (!lightHud && last && last.state === 'idle' && log.some((x) => x.state === 'attack')) break;
        await sleep(60);
      }
    }
  } finally {
    await page.eval(`__t._afterFrame = null; void 0`).catch(() => {});
  }
  if (!lightHud) lightHud = lightSeen.find((x) => x.state === 'attack' && x.kind === 'light' && x.hudState === 'ATTACKING' && x.lightActive) || null;
  check('HUD shows ATTACKING + light ability active', !!lightHud, lightHudLog.filter((x) => x.state === 'attack' && x.kind === 'light').slice(0, 4).concat(lightSeen.filter((x) => x.state === 'attack').slice(0, 2)));

  check('Q = thrust (the heavy slot is the Sekiro thrust)', await tryAction(page, 'KeyQ', `(s) => s.state === 'attack' && s.kind === 'thrust'`));

  // Guard: hold, check, release.
  let guarded = false;
  for (let i = 0; i < 5 && !guarded; i++) {
    await page.keyUp('KeyK').catch(() => {});
    try { await waitIdle(page, 3000); } catch { continue; }
    await page.eval(`__t.rec()`);
    await page.keyDown('KeyK');
    guarded = await waitSeen(page, `(s) => s.state === 'idle' && s.guard === 1 && s.hudState === 'GUARDING' && s.guardActive`, 1000);
    await page.keyUp('KeyK');
    if (!guarded) await sleep(120);
  }
  if (guarded) {
    check('K held = guard up (GUARDING, guard ability active)', true);
    const released = await page.waitFor(`(() => { const p = __t.self(); return p.guard === 0; })()`, { timeout: 1000 }).then(() => true).catch(() => false);
    check('K released = guard down', released);
  } else {
    check('K held = guard up (GUARDING, guard ability active)', false, 'guard never engaged');
    check('K released = guard down', false, 'skipped');
  }

  // Step (dodge) — wait out its 0.5s cooldown first.
  await page.waitFor(`(() => { const p = __t.self(); return p.cd <= 0.02; })()`, { timeout: 3000 }).catch(() => {});
  check('Ctrl = step/dodge', await tryAction(page, 'ControlLeft', `(s) => s.state === 'dodge'`));
  check('Space = leap', await tryAction(page, 'Space', `(s) => s.y > 0.1`));
  try { await waitIdle(page, 3000); } catch { /* fine */ }

  // ── Touch controls (trusted clicks on the virtual controls)
  // ATTACK is ONE control: tap = slash chain, hold = charged thrust, and the tap only becomes EXECUTE when
  // the HUD arms it (body.exec-ready). GOURD lives in the top strip; LOCK is a round button directly
  // above LEAP inside the movable/scalable combat cluster.
  const attackUi = await page.eval(`(() => {
    const b = document.querySelector('.tbtn.tb-slash');
    const top = document.getElementById('touch-top');
    return {
      exists: !!b, oldButtons: document.querySelectorAll('.tbtn.tb-heavy, .tbtn.tb-exec').length,
      chips: top ? [...top.querySelectorAll('.tchip')].filter((c) => !c.hidden).map((c) => c.dataset.touch) : [],
      label: b ? b.querySelector('.tb-l-slash').textContent : null,
      execLabel: b ? b.querySelector('.tb-l-exec').textContent : null,
      execReady: document.body.classList.contains('exec-ready'), hudExec: __ashen.hud.execValid,
      healN: __t.text('tb-heal-n'), touchBtns: [...document.querySelectorAll('#touch-buttons .tbtn')].map((e) => e.dataset.touch),
    };
  })()`);
  check('one ATTACK control (tap/hold/execute); no separate HEAVY or EXECUTE buttons', attackUi.exists && attackUi.oldButtons === 0 && attackUi.label === 'SLASH' && attackUi.execLabel === 'EXECUTE' && JSON.stringify(attackUi.touchBtns) === JSON.stringify(['lock', 'dodge', 'jump', 'guard', 'attack']), attackUi);
  check('gourd sits in the top strip (shows charges); LOCK moved into the combat cluster above LEAP', JSON.stringify(attackUi.chips) === JSON.stringify(['heal']) && attackUi.healN === '3', attackUi);
  check('EXECUTE stays disarmed with no broken foe in reach', !attackUi.execReady && !attackUi.hudExec && attackUi.execLabel === 'EXECUTE', attackUi);
  check('tap on ATTACK = light slash', await tryTouch(page, '.tbtn.tb-slash', `(s) => s.state === 'attack' && s.kind === 'light'`));
  check('hold on ATTACK = charged thrust', await tryTouchHold(page, '.tbtn.tb-slash', `(s) => s.state === 'attack' && s.kind === 'thrust'`));

  // Touch GUARD: hold pointer down, check, release.
  let tGuard = false;
  for (let i = 0; i < 5 && !tGuard; i++) {
    try { await waitIdle(page, 3000); } catch { continue; }
    const gpos = await page.centerOn('.tbtn.tb-defend');
    await page.eval(`__t.rec()`);
    await page.mouseDown(gpos.x, gpos.y);
    tGuard = await waitSeen(page, `(s) => s.state === 'idle' && s.guard === 1 && s.guardDown && s.guardActive && s.hudState === 'GUARDING'`, 1000);
    await page.mouseUp(gpos.x, gpos.y);
    if (!tGuard) await sleep(150);
  }
  const tGuardOff = await page.waitFor(`(() => { const p = __t.self(); return p.guard === 0; })()`, { timeout: 1200 }).then(() => true).catch(() => false);
  check('touch GUARD button holds and releases guard (pressed state shown)', tGuard && tGuardOff, `${tGuard}/${tGuardOff}`);

  // ── Damage + heal: the sparring brothers focus on the trainee; once struck, drink from the gourd.
  await waitIdle(page, 6000).catch(() => {});
  await page.eval(`__t.dbg('sparHold', { hold: false })`); // release the brothers: they close in and swing
  const gotHit = await page
    .waitFor(`(() => { const p = __t.self(); return p && p.dead === 0 && p.hp < 100 && p.hp > 0; })()`, { timeout: 40000, label: 'first hit from a sparring brother' })
    .then(() => true)
    .catch(() => false);
  check('sparring bots close in and land a hit (hp drops below 100)', gotHit);
  if (gotHit) {
    // The DOM trails the server snapshot by up to one HUD frame, so wait until both agree on damage.
    const hpOk = await page
      .waitFor(`(() => { const p = __t.self(); return !!p && p.dead === 0 && p.hp > 0 && p.hp < 100 && parseInt(__t.text('hp-num'), 10) < 100 && parseFloat(document.getElementById('hp-fill').style.width) < 100; })()`, { timeout: 6000, label: 'HUD vitality reflects damage' })
      .then(() => true)
      .catch(() => false);
    const hpUi = await page.eval(`({ hp: __t.text('hp-num'), fill: document.getElementById('hp-fill').style.width, real: __t.self() ? Math.round(__t.self().hp) : null })`);
    check('HUD vitality reflects damage', hpOk, hpUi);

    // Hold the brothers again so the drink plays out without a blade landing mid-gulp. A swing that
    // was already in flight still finishes, so give it a moment before offering the gourd.
    await page.eval(`__t.dbg('sparHold', { hold: true })`);
    await sleep(800);
    // Read the DRINKING HUD from the HUD frame task itself (see armHudLog): the DOM then always
    // matches the frame's snapshot. Disarmed after the loop.
    await armHudLog(page);
    let healed = false;
    let rehurt = 0;
    let vitality = false;
    const attempts = [];
    for (let i = 0; i < 40 && !healed; i++) {
      // A trainee who fell to the brothers — or was already put back on their feet at full health by the
      // 3.4 s respawn — cannot drink (the gourd needs hp < max). On a slow box the HUD check above can
      // take seconds, and that is long enough for another blade to land. Release the brothers for one
      // swing, then hold them again before offering the gourd.
      const st = await page.eval(`(() => { const p = __t.self(); return p ? { dead: p.dead, hp: p.hp, state: p.state, heal: p.heal, y: p.y } : null; })()`).catch(() => null);
      if (!st) { await sleep(60); continue; }
      if (st.dead === 1 || st.hp >= 100) {
        if (++rehurt > 6) break;
        await page.eval(`__t.dbg('sparHold', { hold: false })`);
        await page.waitFor(`(() => { const p = __t.self(); return !!p && p.dead === 0 && p.hp < 100 && p.hp > 0; })()`, { timeout: 30000, label: 'a brother lands one hit' }).catch(() => {});
        await page.eval(`__t.dbg('sparHold', { hold: true })`);
        await sleep(800);
        continue;
      }
      const ready = st.state === 'idle' && st.hp > 0 && st.heal >= 1 && st.y < 0.05;
      if (!ready) { await sleep(60); continue; }
      const before = await page.eval(`(() => { const p = __t.self(); return { hp: p.hp, heal: p.heal }; })()`);
      await page.eval(`__t.rec(); window.__hudLog.length = 0; void 0`);
      await page.press('KeyR');
      let started = await waitSeen(page, `(s) => s.heal < ${before.heal} || s.state === 'heal'`, 1500);
      if (!started) {
        // The key press only reaches the server on the next client frame. On a machine rendering at
        // 1-2 FPS that can take longer than the wait above, so check the snapshot before pressing
        // again: a second R would spend a second gourd and make the 3 → 2 check meaningless.
        started = await page
          .eval(`(() => { const p = __t.self(); return !!p && (p.state === 'heal' || p.heal < ${before.heal}); })()`)
          .catch(() => false);
        if (!started) continue;
      }
      // Let the drink play out (the gulp lands 0.72 s in; the whole animation is 1.15 s), then wait
      // for the server to put the fighter back on their feet before reading the result.
      await page
        .waitFor(`(() => { const p = __t.self(); return !!p && p.state !== 'heal' && p.heal < ${before.heal}; })()`, { timeout: 8000, label: 'gourd drink completes' })
        .catch(() => {});
      const series = await page.eval(`__t.seen()`);
      const frames = await page.eval(`window.__hudLog`).catch(() => []);
      const after = await page.eval(`(() => { const p = __t.self(); return { hp: p.hp, heal: p.heal, state: p.state, dead: p.dead }; })()`);
      const drank = after.heal === before.heal - 1;
      const left = before.heal - 1;
      // A HUD frame drawn from a "heal" snapshot, showing the spent gourd, the lowered count, the active
      // ability chip and DRINKING in the vitals line. Recorder samples are accepted as a fallback.
      const match = (x) => x.state === 'heal' && x.healCount === String(left) && x.healActive && x.spent === 3 - left && x.hudState === 'DRINKING';
      const drink = frames.find(match) ?? series.find(match) ?? null;
      const healedHp = series.filter((x) => x.state === 'heal').map((x) => x.hp);
      attempts.push({ before, after, drink, frames: frames.filter((x) => x.state === 'heal').slice(0, 2), samples: series.filter((x) => x.state === 'heal').slice(0, 2) });
      // A drink only counts once the HUD has been seen showing it. If the whole 1.15 s animation passed
      // while the page's timers were starved (no HUD frame, no recorder sample), spend another gourd and
      // watch again (the brothers land one more hit first, since the gourd needs hp < max) instead of
      // failing a HUD check the player never got a chance to see.
      healed = drank && !!drink;
      if (healed) check('R drinks from the gourd (charge 3 → 2, DRINKING shown)', true, attempts[attempts.length - 1]);
      if (!vitality && after.hp > before.hp) {
        vitality = true;
        check('gourd restores vitality', true, `${before.hp} → ${after.hp} (during drink: ${healedHp.join(',')})`);
      }
    }
    await page.eval(`__t._afterFrame = null; void 0`).catch(() => {});
    if (!healed) {
      const startedDrink = attempts.some((a) => a.after.heal === a.before.heal - 1);
      check('R drinks from the gourd (charge 3 → 2, DRINKING shown)', false, startedDrink ? attempts.slice(-2) : 'never managed to start a heal');
    }
  } else {
    check('HUD vitality reflects damage', false, 'skipped: no hit landed');
    check('R drinks from the gourd (charge 3 → 2, DRINKING shown)', false, 'skipped: no hit landed');
  }

  // ── Leave: HUD MENU button → pause card (STEP BACK) → Leave to menu
  await page.click('#hud-leave');
  await page.waitFor(`__t.pause()`, { timeout: 3000 });
  const pz = await page.eval(`({ kicker: __t.text('focus-kicker'), title: __t.text('focus-title'), text: __t.text('focus-text'), resume: __t.text('btn-resume'), leave: __t.text('btn-leave'), enabled: __ashen.input.enabled })`);
  check('MENU opens the pause card with STEP BACK copy and releases input', pz.kicker === 'STEP BACK' && pz.title === 'The blade waits.' && pz.text.includes('leave to the menu') && pz.resume === 'Return to the fight' && pz.leave === 'Leave to menu' && pz.enabled === false, pz);
  await page.screenshot('03-pause-step-back');
  await page.click('#btn-resume');
  await sleep(200);
  check('Return to the fight closes the pause card and re-enables input', await page.eval(`!__t.pause() && __ashen.input.enabled === true`));
  await page.click('#hud-leave');
  await page.waitFor(`__t.pause()`, { timeout: 3000 });
  await page.click('#btn-leave');
  await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 5000 });
  await waitMenuClear(page);
  const left = await page.eval(`({ pause: __t.pause(), results: __t.results(), room: __ashen.game.room, mode: __ashen.game.mode, entities: __ashen.game.entities.size, enabled: __ashen.input.enabled, inGame: document.body.classList.contains('in-game'), joined: __ashen.net.joined })`);
  check('Leave to menu restores the menu and clears the session', !left.pause && !left.results && left.room === null && left.mode === 'menu' && left.entities === 0 && left.enabled === false && !left.inGame && !left.joined, left);
}

/**
 * Click a mode card until the launch is accepted. The menu fades back in after a session ends and
 * silently swallows a click that lands before its transition has finished, so retry a few times.
 */
async function enterModeCard(page, mode, readyExpr, timeout = 25000) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let accepted = false;
    for (let i = 0; i < 5 && !accepted; i++) {
      await page.click(`.mode-card[data-mode="${mode}"]`).catch(() => {});
      accepted = await page
        .waitFor(`__t.shown('connecting') || __t.shown('hud')`, { timeout: 1500, label: `${mode} launch accepted` })
        .then(() => true)
        .catch(() => false);
    }
    if (!accepted) throw new Error(`mode card ${mode} was not accepted after 5 clicks`);
    // An accepted click can still die before the session comes up (e.g. the connection timed out and
    // the connecting card went away again); in that case click once more instead of waiting in vain.
    const ready = await page.waitFor(readyExpr, { timeout, label: `${mode} session ready` }).then(() => true).catch(() => false);
    if (ready) return;
  }
  throw new Error(`mode card ${mode}: session never became ready after 3 launches`);
}

// ── Scenario 3: desktop session — pointer lock, pause card, chat (page B) ─────
//
// Headless Chrome refuses pointer lock when it is requested without a fresh mouse gesture (the
// 90 ms delayed request after entering), which lands on the FOCUS RELEASED pause card; clicking
// "Return to the fight" is a real click, so there the lock is granted. Both halves are checked.

/** Enter a mode as a desktop player and make sure the mouse ends up captured. Returns whether the pause fallback appeared first. */
async function enterDesktop(page, mode) {
  // The menu fades/slides in when a session ends, so a click that lands too early can be swallowed
  // (or hit the leaving screen). Retry the card click until the connecting overlay or HUD appears.
  for (let attempt = 0; attempt < 3; attempt++) {
    let accepted = false;
    for (let i = 0; i < 4 && !accepted; i++) {
      await page.click(`.mode-card[data-mode="${mode}"]`).catch(() => {});
      accepted = await page
        .waitFor(`__t.shown('connecting') || __t.shown('hud')`, { timeout: 1500, label: 'session launch accepted' })
        .then(() => true)
        .catch(() => false);
    }
    if (!accepted) throw new Error(`mode card ${mode} was not accepted after 4 clicks`);
    // Accepted is not the same as arrived: the connection can still time out, hiding the connecting
    // card again with an error toast. Wait for the session to be really up, bailing out early if the
    // launch visibly died, and click the card once more in that case.
    const up = await page
      .waitFor(`__t.shown('hud') && !!__t.self()`, {
        timeout: 20000, label: 'desktop session up',
        failOn: `!__t.shown('connecting') && !__t.shown('hud') && __t.text('toast') !== ''`,
      })
      .then(() => true)
      .catch(() => false);
    if (up) break;
    if (attempt === 2) {
      const dbg = await page.eval(`({ menuHidden: document.getElementById('menu').classList.contains('is-hidden'), hud: !document.getElementById('hud').hidden, conn: !document.getElementById('connecting').hidden, toast: __t.text('toast'), joined: __ashen.net.joined, mode: __ashen.game.mode, ents: __ashen.game.entities.size, selfId: __ashen.game.selfId, enabled: __ashen.input.enabled })`).catch((e) => ({ evalError: String(e) }));
      const logs = page.logs.slice(-8).map((l) => l.type + ': ' + l.text);
      throw new Error(`desktop session (${mode}) never came up: ${JSON.stringify(dbg)}\n          recent logs: ${JSON.stringify(logs)}`);
    }
    await sleep(300);
  }
  await page.waitFor(`__t.pause() || __ashen.input.locked`, { timeout: 15000, label: 'pointer lock granted or pause fallback' });
  const st = await page.eval(`({ pause: __t.pause(), locked: __ashen.input.locked })`);
  if (st.pause) {
    await page.click('#btn-resume');
    await page.waitFor(`!__t.pause() && __ashen.input.enabled && __ashen.input.locked`, { timeout: 6000, label: 'pointer lock after Resume' });
  }
  return st.pause;
}

/** Open the pause card the way Esc does and leave to the menu. */
async function leaveToMenu(page) {
  const st = await page.eval(`({ pause: __t.pause(), locked: __ashen.input.locked, menuHidden: document.getElementById('menu').classList.contains('is-hidden') })`);
  if (st.menuHidden) {
    if (!st.pause) {
      if (st.locked) await page.eval(`document.exitPointerLock()`);
      else await page.click('#hud-leave');
      await page.waitFor(`__t.pause()`, { timeout: 4000, label: 'pause card' });
    }
    await page.click('#btn-leave');
    await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 6000, label: 'menu after leave' });
  }
}

async function scenarioDesktopAndChat(page) {
  section('Desktop session: pointer lock, pause card, chat');
  const fellBack = await enterDesktop(page, 'training');
  const st = await page.eval(`({ pause: __t.pause(), locked: __ashen.input.locked, el: !!document.pointerLockElement, enabled: __ashen.input.enabled, hudShown: __t.shown('hud'), isTouch: __ashen.input.isTouch })`);
  check('desktop session captures the mouse (pointer lock held, HUD up, input enabled)', st.locked && st.el && !st.pause && st.enabled && st.hudShown && !st.isTouch, { fellBackToPauseCard: fellBack, ...st });

  // Releasing the lock (Esc in a real browser) opens the pause card.
  await page.eval(`document.exitPointerLock()`);
  await page.waitFor(`__t.pause()`, { timeout: 4000 });
  const pz = await page.eval(`({ kicker: __t.text('focus-kicker'), title: __t.text('focus-title'), text: __t.text('focus-text'), resume: __t.text('btn-resume'), leave: __t.text('btn-leave'), enabled: __ashen.input.enabled, locked: __ashen.input.locked })`);
  check('releasing the mouse opens the FOCUS RELEASED pause card and frees the cursor', pz.kicker === 'FOCUS RELEASED' && pz.title === 'The blade waits.' && pz.text.includes('capture the mouse') && pz.resume === 'Return to the fight' && pz.leave === 'Leave to menu' && pz.enabled === false && pz.locked === false, pz);
  await page.screenshot('04-pause-desktop');
  await page.click('#btn-resume');
  await page.waitFor(`!__t.pause() && __ashen.input.enabled && __ashen.input.locked`, { timeout: 6000 });
  check('Return to the fight re-captures the mouse', await page.eval(`!__t.pause() && __ashen.input.locked && !!document.pointerLockElement && __ashen.input.enabled`));
  await leaveToMenu(page);
  check('Leave to menu from the pause card works', await page.eval(`document.getElementById('hud').hidden && !__t.pause() && !__ashen.input.enabled && __ashen.game.mode === 'menu'`));

  // Chat: Enter opens the chat line (releasing the mouse), submit sends through the server echo.
  await enterDesktop(page, 'training');
  await page.press('Enter');
  await page.waitFor(`document.getElementById('chat-form').classList.contains('active') && document.activeElement === document.getElementById('chat-input')`, { timeout: 2500 });
  const open = await page.eval(`({ active: document.getElementById('chat-form').classList.contains('active'), value: document.getElementById('chat-input').value, enabled: __ashen.input.enabled, pause: __t.pause(), locked: __ashen.input.locked })`);
  check('Enter opens the chat line, focuses it and frees the mouse without pausing the fight', open.active && open.value === '' && open.enabled === false && !open.pause && !open.locked, open);

  await page.typeText('well met, courtyard');
  const typed = await page.eval(`document.getElementById('chat-input').value`);
  check('typing goes into the chat input', typed === 'well met, courtyard', typed);
  await page.screenshot('05-chat');
  await page.press('Enter');
  await page.waitFor(`__t.log().some((l) => l.includes('Ronin (you) well met, courtyard'))`, { timeout: 5000 });
  const chat = await page.eval(`({ log: __t.log(), active: document.getElementById('chat-form').classList.contains('active'), value: document.getElementById('chat-input').value })`);
  check('submitted chat appears once as "Ronin (you) …" from the server echo', chat.log.filter((l) => l.includes('well met, courtyard')).length === 1 && chat.log.some((l) => l.includes('Ronin (you) well met, courtyard')), chat.log);
  check('chat line closes and clears after submit', !chat.active && chat.value === '', chat);
  await sleep(1300);
  const after = await page.eval(`({ pause: __t.pause(), kicker: __t.text('focus-kicker'), locked: __ashen.input.locked, enabled: __ashen.input.enabled })`);
  check('after chat, control returns to the fight (mouse re-captured, or the FOCUS RELEASED card if the browser refused)', after.locked && !after.pause && after.enabled || after.pause && after.kicker === 'FOCUS RELEASED' && after.enabled === false, after);
  await leaveToMenu(page);
  check('leaving after chat returns to the menu', await page.eval(`__ashen.game.mode === 'menu' && !__t.pause() && document.getElementById('hud').hidden`));

  // Escape closes the chat line without sending.
  await enterDesktop(page, 'training');
  await page.press('Enter');
  await page.waitFor(`document.getElementById('chat-form').classList.contains('active')`, { timeout: 2500 });
  await page.typeText('never sent');
  const typedEsc = await page.eval(`document.getElementById('chat-input').value`);
  await page.press('Escape');
  await page.waitFor(`!document.getElementById('chat-form').classList.contains('active')`, { timeout: 3000 });
  await sleep(1000);
  const esc = await page.eval(`({ active: document.getElementById('chat-form').classList.contains('active'), typed: __t.log().some((l) => l.includes('never sent')), pause: __t.pause(), locked: __ashen.input.locked, enabled: __ashen.input.enabled })`);
  check('Escape closes chat without sending and the fight resumes (mouse re-captured or pause fallback)', typedEsc === 'never sent' && !esc.active && !esc.typed && ((esc.locked && esc.enabled) || (esc.pause && esc.enabled === false)), esc);
  await leaveToMenu(page);
  check('leaving after Escape-chat returns to the menu', await page.eval(`__ashen.game.mode === 'menu' && !__t.pause() && document.getElementById('hud').hidden`));
}

// ── Scenario 3b: controls (rebindable keys + Options from the pause card) ────

async function scenarioControls(page) {
  section('Controls: rebindable keys on the menu and Options from the pause card');

  // ── Options → Controls on the menu
  await page.click('.nav-item[data-panel="options"]');
  await page.waitFor(`(() => { const p = document.querySelector('#menu .menu-panel[data-panel="options"]'); return !!p && !p.hidden; })()`, { timeout: 3000, label: 'options panel' });
  const tiles = await page.eval(`[...document.querySelectorAll('.bind-btn')].map((b) => b.dataset.bind + '=' + b.querySelector('kbd').textContent)`);
  const wantTiles = ['forward=W', 'back=S', 'left=A', 'right=D', 'sprint=Shift', 'attack=J', 'guard=K', 'thrust=Q', 'dodge=Ctrl', 'jump=Space', 'heal=R', 'deathblow=F', 'lock=Tab', 'mallet=1', 'pistol=2', 'bazooka=3'];
  check('Controls lists every rebindable action as a key tile with its default key', wantTiles.every((x) => tiles.includes(x)), tiles);

  // Click a tile → it waits for the next key; pressing U rebinds attack, updates the tile and saves it.
  await page.click('.bind-btn[data-bind="attack"]');
  const armed = await page.eval(`({ cap: document.querySelector('.bind-btn[data-bind="attack"]').classList.contains('capturing'), text: document.querySelector('.bind-btn[data-bind="attack"] kbd').textContent, bind: __ashen.input.binds.attack })`);
  check('clicking a key tile arms it to capture the next key', armed.cap && armed.text === '…' && armed.bind === 'KeyJ', armed);
  await page.press('KeyU');
  const rebound = await page.eval(`({ binds: __ashen.input.binds, label: document.querySelector('.bind-btn[data-bind="attack"] kbd').textContent, saved: localStorage.getItem('ashen.binds.v1'), cap: document.querySelectorAll('.bind-btn.capturing').length })`);
  const saved = rebound.saved ? JSON.parse(rebound.saved) : {};
  check('pressing U binds attack to U, shows U and saves the layout on this device', rebound.binds.attack === 'KeyU' && rebound.label === 'U' && saved.attack === 'KeyU' && rebound.cap === 0, rebound);

  // A key another action already uses swaps the two actions instead of leaving one key unbound.
  await page.click('.bind-btn[data-bind="guard"]');
  await page.press('KeyU');
  const swapped = await page.eval(`({ binds: __ashen.input.binds, attack: document.querySelector('.bind-btn[data-bind="attack"] kbd').textContent, guard: document.querySelector('.bind-btn[data-bind="guard"] kbd').textContent })`);
  check('binding a key already in use swaps the two actions (guard ← U, attack ← old guard key K)', swapped.binds.guard === 'KeyU' && swapped.binds.attack === 'KeyK' && swapped.guard === 'U' && swapped.attack === 'K', swapped);

  // Esc cancels a capture: the key and the panel stay as they were.
  await page.click('.bind-btn[data-bind="heal"]');
  await page.press('Escape');
  const cancelled = await page.eval(`({ key: __ashen.input.binds.heal, label: document.querySelector('.bind-btn[data-bind="heal"] kbd').textContent, cap: document.querySelectorAll('.bind-btn.capturing').length, panel: (() => { const p = document.querySelector('#menu .menu-panel[data-panel="options"]'); return !!p && !p.hidden; })(), menuShown: !document.getElementById('menu').classList.contains('is-hidden') })`);
  check('Esc cancels capture without changing the key or leaving Options', cancelled.key === 'KeyR' && cancelled.label === 'R' && cancelled.cap === 0 && cancelled.panel && cancelled.menuShown, cancelled);

  // Reset keys restores every default and clears the saved layout.
  await page.click('#opt-binds-reset');
  const reset = await page.eval(`({ binds: __ashen.input.binds, saved: localStorage.getItem('ashen.binds.v1'), attack: document.querySelector('.bind-btn[data-bind="attack"] kbd').textContent, guard: document.querySelector('.bind-btn[data-bind="guard"] kbd').textContent })`);
  check('Reset keys restores the defaults and clears the saved layout', reset.binds.attack === 'KeyJ' && reset.binds.guard === 'KeyK' && reset.saved === null && reset.attack === 'J' && reset.guard === 'K', reset);

  // The layout is stored on this device: a reload reads it back (rebind heal, then reload).
  await page.click('.bind-btn[data-bind="heal"]');
  await page.press('KeyG');
  await page.goto(`${BASE}/?manual=1&lite=1`);
  await page.waitFor(`document.readyState === 'complete' && !!window.__ashen`, { timeout: 90000, label: 'app boot after rebind' });
  await installHelpers(page);
  const reloaded = await page.eval(`({ heal: __ashen.input.binds.heal, label: document.querySelector('.bind-btn[data-bind="heal"] kbd').textContent })`);
  check('a rebind survives a page reload', reloaded.heal === 'KeyG' && reloaded.label === 'G', reloaded);
  // Put the defaults back for the session checks below.
  await page.eval(`__ashen.input.resetBinds(); void 0`);

  // ── In a match: the pause card offers Options, and the sheet comes back to the match
  await page.click('.nav-item[data-panel="lan"]');
  await sleep(150);
  // Hold the sparring brothers back while we rebind keys and test Block: a brother's swing landing
  // mid-action (or whittling down the passive trainee while the pause sheet is open) made these
  // checks flaky. Same page-side timer as the training scenario so the hold exists the moment we join.
  await page.eval(`window.__sparHoldTimer = setInterval(() => __t.dbg('sparHold', { hold: true }), 50)`);
  await enterDesktop(page, 'training');
  await page.eval(`clearInterval(window.__sparHoldTimer); __t.dbg('sparHold', { hold: true })`);
  const hudLabel = await page.eval(`({ block: document.querySelector('.ability[data-ab="guard"] span')?.textContent, blockKbd: document.querySelector('.ability[data-ab="guard"] kbd')?.textContent })`);
  check('the guard ability is labelled Block', hudLabel.block === 'Block', hudLabel);

  await page.eval(`document.exitPointerLock()`);
  await page.waitFor(`__t.pause()`, { timeout: 4000, label: 'pause card' });
  const card = await page.eval(`(() => { const b = document.getElementById('btn-pause-options'); const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), shown: !b.hidden && r.width > 0 && r.height > 0, resume: document.getElementById('btn-resume').textContent.trim(), leave: document.getElementById('btn-leave').textContent.trim() }; })()`);
  check('the pause card offers Options next to Return to the fight / Leave to menu', card.text === 'Options' && card.shown && card.resume === 'Return to the fight' && card.leave === 'Leave to menu', card);
  await page.screenshot('06-pause-options-card');
  await page.click('#btn-pause-options');
  await sleep(200);
  const sheet = await page.eval(`(() => {
    const menu = document.getElementById('menu'); const opt = document.querySelector('#menu .menu-panel[data-panel="options"]');
    const back = document.getElementById('opt-back-to-match');
    const cs = (el, p) => getComputedStyle(el)[p];
    return {
      menuShown: !menu.classList.contains('is-hidden'), inMatch: menu.classList.contains('in-match'),
      panel: opt.classList.contains('is-active') && !opt.hidden,
      backShown: cs(back, 'display') !== 'none' && back.getBoundingClientRect().height > 0,
      rail: cs(menu.querySelector('.menu-rail'), 'display'),
      card: !document.getElementById('focus-overlay').hidden,
      results: !document.getElementById('results-overlay').hidden,
      mode: __ashen.game.mode, ents: __ashen.game.entities.size, enabled: __ashen.input.enabled,
      hud: document.getElementById('hud').hidden,
    };
  })()`);
  check('Options from the pause card opens the Options sheet over the running match with a way back', sheet.menuShown && sheet.inMatch && sheet.panel && sheet.backShown && sheet.rail === 'none' && !sheet.card && !sheet.results && sheet.mode !== 'menu' && sheet.ents > 0 && sheet.enabled === false && sheet.hud === true, sheet);
  await page.screenshot('07-pause-options-sheet');

  // Enter must not resume the fight while the sheet is up; Esc goes back to the pause card.
  await page.press('Enter');
  await sleep(250);
  const afterEnter = await page.eval(`({ card: !document.getElementById('focus-overlay').hidden, menuShown: !document.getElementById('menu').classList.contains('is-hidden'), enabled: __ashen.input.enabled })`);
  check('Enter does not resume the fight while the Options sheet is open', !afterEnter.card && afterEnter.menuShown && afterEnter.enabled === false, afterEnter);
  await page.press('Escape');
  await sleep(250);
  const afterEsc = await page.eval(`({ card: !document.getElementById('focus-overlay').hidden, menuShown: !document.getElementById('menu').classList.contains('is-hidden'), inMatch: document.getElementById('menu').classList.contains('in-match'), enabled: __ashen.input.enabled, mode: __ashen.game.mode, hud: document.getElementById('hud').hidden })`);
  check('Esc on the Options sheet returns to the pause card without leaving the match', afterEsc.card && !afterEsc.menuShown && !afterEsc.inMatch && afterEsc.enabled === false && afterEsc.mode !== 'menu' && afterEsc.hud === false, afterEsc);

  // The Back to the match button does the same.
  await page.click('#btn-pause-options');
  await sleep(200);
  await page.click('#opt-back-to-match');
  await sleep(200);
  const afterBack = await page.eval(`({ card: !document.getElementById('focus-overlay').hidden, menuShown: !document.getElementById('menu').classList.contains('is-hidden'), inMatch: document.getElementById('menu').classList.contains('in-match') })`);
  check('"Back to the match" on the Options sheet returns to the pause card', afterBack.card && !afterBack.menuShown && !afterBack.inMatch, afterBack);

  // The key can be rebound from inside the match: Options → click attack tile → U, then play with U.
  await page.click('#btn-pause-options');
  await sleep(200);
  await page.click('.bind-btn[data-bind="attack"]');
  await page.press('KeyU');
  const inMatchBind = await page.eval(`({ attack: __ashen.input.binds.attack, label: document.querySelector('.bind-btn[data-bind="attack"] kbd').textContent, saved: localStorage.getItem('ashen.binds.v1') })`);
  check('a key can be rebound from Options inside a match and is saved', inMatchBind.attack === 'KeyU' && inMatchBind.label === 'U' && !!inMatchBind.saved && JSON.parse(inMatchBind.saved).attack === 'KeyU', inMatchBind);
  await page.click('#opt-back-to-match');
  await sleep(150);
  await page.click('#btn-resume');
  await page.waitFor(`!__t.pause() && __ashen.input.enabled && __ashen.input.locked`, { timeout: 6000, label: 'back in the fight after pause Options' });
  check('Return to the fight after Options re-captures the mouse', await page.eval(`!__t.pause() && __ashen.input.locked && !!document.pointerLockElement && __ashen.input.enabled`));

  // U now slashes; the old J no longer does.
  check('the rebound key U performs the light slash', await tryAction(page, 'KeyU', `(s) => s.state === 'attack' && s.kind === 'light'`));
  let oldKey = false;
  for (let i = 0; i < 3 && !oldKey; i++) {
    try { await waitIdle(page, 3000); } catch { continue; }
    await page.eval(`__t.rec()`);
    await page.press('KeyJ', { holdMs: 45 });
    oldKey = await waitSeen(page, `(s) => s.state === 'attack'`, 600);
  }
  check('the old attack key J no longer attacks', !oldKey);

  // ── Anti-spam Block: a tapped guard stays up for its minimum hold instead of snapping down
  let tap = { skip: true };
  for (let i = 0; i < 4 && tap.skip; i++) {
    tap = await page.eval(`(async () => {
      const fire = (type, code) => document.body.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, cancelable: true }));
      const self = () => { const e = __ashen.game.entities.get(__ashen.game.selfId); return e ? e.last : null; };
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 60; i++) { const p = self(); if (p && p.state === 'idle' && p.guard === 0) break; await wait(50); }
      const p0 = self(); if (!p0 || p0.state !== 'idle') return { skip: true };
      fire('keydown', 'KeyK');
      await wait(45);
      fire('keyup', 'KeyK');
      const t0 = performance.now();
      let upAt = -1, downAt = -1;
      for (let i = 0; i < 90; i++) {
        const p = self(); const t = performance.now() - t0;
        if (p && p.guard === 1 && upAt < 0) upAt = t;
        if (upAt >= 0 && p && p.guard === 0) { downAt = t; break; }
        await wait(15);
      }
      return { upAt: Math.round(upAt), downAt: Math.round(downAt) };
    })()`);
  }
  check('a tapped Block stays up for the minimum hold before lowering (no instant snap down)', !tap.skip && tap.upAt >= 0 && tap.downAt > 0 && tap.downAt - tap.upAt >= 170, tap);

  await leaveToMenu(page);
  check('leaving from the pause card after Options returns to the menu', await page.eval(`__ashen.game.mode === 'menu' && !__t.pause() && document.getElementById('hud').hidden && !document.getElementById('menu').classList.contains('in-match')`));
}

// ── Scenario 4: FFA (page A) ─────────────────────────────────────────────────

async function scenarioFfa(page) {
  section('Moonlit Melee (FFA): countdown, live timer, round end, results, next round');
  // Capture the countdown frame from inside the page (frame hook, see HELPERS): the 3-2-1 banner is
  // only up for ~3 s and a CDP poll can miss it when a software-rendered frame stalls the main thread.
  await page.eval(`(() => {
    const T = window.__t;
    T._ffaCd = null;
    T._afterFrame = function () {
      const b = T.banner();
      if (!(b.on && b.kicker === 'FIRST TO 12 KILLS' && ['1', '2', '3'].includes(b.main) && b.sub === 'Steel yourselves.')) return;
      T._ffaCd = {
        banner: b, phase: T.phase(),
        mode: T.text('hud-mode'), objective: T.text('hud-objective'), boardTitle: T.text('board-title'), boardSub: T.text('board-sub'),
        rows: T.rows('#board-body .b-row').length, me: T.rows('#board-body .b-row.me').length,
        markers: document.querySelectorAll('#world-markers .nameplate').length,
      };
      T._afterFrame = null;
    };
  })()`);
  await enterModeCard(page, 'ffa', `__t.shown('hud') && __ashen.game.entities.size === 4 && !!__t.self()`);
  const cdBanner = await page.waitFor(`!!__t._ffaCd`, { timeout: 6000, label: 'countdown banner' }).then(() => true).catch(() => false);
  const cd = await page.eval(`__t._ffaCd || { banner: __t.banner(), phase: __t.phase(), mode: __t.text('hud-mode'), objective: __t.text('hud-objective'), boardTitle: __t.text('board-title'), boardSub: __t.text('board-sub'), rows: __t.rows('#board-body .b-row').length, me: __t.rows('#board-body .b-row.me').length, markers: document.querySelectorAll('#world-markers .nameplate').length, missed: true }`);
  check('entering FFA starts in countdown', cdBanner && cd.phase === 'countdown', cd);
  check('countdown banner counts 3-2-1 with "FIRST TO 12 KILLS" kicker', cdBanner, cd.banner);
  check('FFA HUD: MOONLIT MELEE, FIRST TO 12 KILLS, STANDINGS board of 4, 3 nameplates', cd.mode === 'MOONLIT MELEE' && cd.objective === 'FIRST TO 12 KILLS' && cd.boardTitle === 'STANDINGS' && cd.boardSub === 'FIRST TO 12' && cd.rows === 4 && cd.me === 1 && cd.markers === 3, cd);
  await page.screenshot('06-ffa-countdown');

  await waitPhase(page, 'live', 12000);
  const t1 = await page.eval(`({ timer: __t.text('hud-timer'), kd: __t.text('hud-kd'), banner: __t.banner() })`);
  // Collect a few consecutive readings in-page: CDP round-trips can be slow on loaded machines.
  const timers = await page.eval(`(async () => { const out = []; for (let i = 0; i < 12; i++) { out.push(__t.text('hud-timer')); await new Promise((r) => setTimeout(r, 250)); } return out; })()`);
  const secs = (t) => { const [m, s] = (t || '0:00').split(':').map(Number); return m * 60 + s; };
  const tMin = Math.min(...timers.map(secs));
  // The countdown screenshot above can stall for many seconds under software rendering, so the first
  // reading may already be well past 6:00; assert it is still inside the 6-minute round and falling.
  check('live timer runs down from 6:00 (6-minute round)', /^\d:\d\d$/.test(t1.timer || '') && secs(t1.timer) <= 360 && secs(t1.timer) >= 300 && tMin < secs(timers[0]), `${t1.timer} → ${timers.join(' → ')}`);

  // Fast-forward the scoreboard to the brink, then over it.
  await page.eval(`__t.dbg('ffaKills', { kills: 11 })`);
  await page.waitFor(`__t.rows('#board-body .b-row.me .sc')[0] === '11'`, { timeout: 3000 });
  const at11 = await page.eval(`({ kd: __t.text('hud-kd'), phase: __t.phase(), lead: __t.rows('#board-body .b-row.lead')[0], feed: __t.feed().length })`);
  check('board + vitals track kills (11 KILLS, still live)', at11.kd.startsWith('11 KILLS') && at11.phase === 'live' && at11.lead.includes('Ronin'), at11);

  // Capture the round-end moment from inside the page: the VICTORY banner is up for a short time and
  // the "ended" phase lasts 8 s, either of which a CDP poll can miss if a rendered frame stalls the
  // main thread. The frame hook records the first frame the banner is on, right after the HUD drew it.
  await page.eval(`(() => {
    const T = window.__t;
    T._ffaEnd = null;
    T._afterFrame = function () {
      const b = T.banner();
      // The banner event and the "ended" snapshot are separate messages: capture the first frame
      // that has both, which is still well before the results overlay opens (~1.7 s later).
      if (!(b.on && b.kicker === 'ROUND COMPLETE' && T.phase() === 'ended')) return;
      T._ffaEnd = { banner: b, phase: T.phase(), results: T.results(), at: Date.now() };
      T._afterFrame = null;
    };
  })()`);
  await page.eval(`__t.dbg('ffaKills', { kills: 12 })`);
  const endBanner = await page.waitFor(`!!__t._ffaEnd`, { timeout: 6000, label: 'victory banner' }).then(() => true).catch(() => false);
  const endState = await page.eval(`__t._ffaEnd || { banner: __t.banner(), phase: __t.phase(), results: __t.results(), missed: true }`);
  check('12th kill ends the round: VICTORY banner, round over, results not open yet', endBanner && endState.banner.on && endState.banner.cls.includes('win') && endState.banner.kicker === 'ROUND COMPLETE' && endState.banner.main === 'VICTORY' && endState.banner.sub === 'Ronin takes the night with 12 kills' && endState.phase === 'ended' && !endState.results, endState);

  // Read the results the instant they open and press Enter straight away: no screenshot in between,
  // because a software-rendered capture can outlast the 14 s "ended" window the overlay lives in.
  await page.waitFor(`__t.results() && __t.text('btn-results-continue') === 'Play again'`, { timeout: 4000 });
  const res = await page.eval(`(() => ({
    kicker: __t.text('results-kicker'), title: __t.text('results-title'), titleCls: document.getElementById('results-title').className,
    sub: __t.text('results-sub'), rows: __t.rows('#results-table .res-row'), meRows: __t.rows('#results-table .res-row.me'),
    btn: __t.text('btn-results-continue'), btnDisabled: document.getElementById('btn-results-continue').disabled,
    voteHidden: document.getElementById('vote-panel').hidden,
    leave: __t.text('btn-results-leave'), enabled: __ashen.input.enabled, bannerStill: __t.banner().on, phase: __t.phase(),
  }))()`);
  check('results overlay: MOONLIT MELEE · COMPLETE / Victory', res.kicker === 'MOONLIT MELEE · COMPLETE' && res.title === 'Victory' && res.titleCls === 'win', res);
  check('results subtitle names the winner and score', res.sub === 'Ronin claims the courtyard with 12 kills.', res.sub);
  check('results table lists 4 fighters with YOU first at 12 kills', res.rows.length === 4 && res.meRows.length === 1 && /^1\s*Ronin/.test(res.meRows[0]) && res.meRows[0].includes('12 kills') && res.meRows[0].includes('12 K'), res.rows);
  check('results offer a Play again button; the map vote stays hidden until it is pressed', res.btn === 'Play again' && res.btnDisabled === false && res.voteHidden === true && res.enabled === false, `${res.btn} / voteHidden=${res.voteHidden} / enabled=${res.enabled}`);

  // Enter on the results = Play again: only now does the after-match map vote open for this player.
  await page.press('Enter');
  const voteOk = await page.waitFor(`!document.getElementById('vote-panel').hidden && /^Map vote · \\d+s$/.test(__t.text('btn-results-continue'))`, { timeout: 4000, label: 'map vote panel' }).then(() => true).catch(() => false);
  const vote = await page.eval(`(() => ({
    btn: __t.text('btn-results-continue'), disabled: document.getElementById('btn-results-continue').disabled,
    chips: [...document.querySelectorAll('#vote-maps .vote-map')].map((b) => b.dataset.map),
    timer: __t.text('vote-timer'), foot: __t.text('vote-foot'), results: __t.results(),
  }))()`);
  check('Play again opens the map vote with five arenas and a 10 s timer', voteOk && vote.results && vote.disabled === true && JSON.stringify(vote.chips) === JSON.stringify(['courtyard', 'shrine', 'sunset', 'blossom', 'dojo']) && /^(10|9|8|7)s$/.test(vote.timer), vote);

  // Cast the vote for the shrine; the chip locks in with one vote.
  await page.click('#vote-maps .vote-map[data-map="shrine"]');
  const voted = await page.waitFor(`document.querySelector('#vote-maps .vote-map[data-map="shrine"]').classList.contains('is-on')`, { timeout: 3000, label: 'vote locked in' }).then(() => true).catch(() => false);
  const voteAfter = await page.eval(`(() => { const b = document.querySelector('#vote-maps .vote-map[data-map="shrine"]'); return { on: b.classList.contains('is-on'), count: b.querySelector('.vm-count').textContent, foot: __t.text('vote-foot') }; })()`);
  check('picking an arena locks the vote in (shrine, 1 vote)', voted && voteAfter.on && voteAfter.count === '1' && /locked in/.test(voteAfter.foot), voteAfter);

  // When the vote window closes: the winning arena is applied, bots refill the room and a fresh
  // countdown begins. \`phase\` comes from the newest snapshot while the HUD text is drawn on the next
  // frame, so both are read together from inside a frame hook: the first frame that has drawn the
  // countdown AND the countdown banner, and then the first frame drawn live in the second round.
  await page.eval(`(() => {
    const T = window.__t;
    T._ffaReset = null; T._ffaLive2 = null;
    T._afterFrame = function () {
      const b = T.banner();
      if (!T._ffaReset) {
        if (T.phase() !== 'countdown' || !(b.on && b.kicker === 'FIRST TO 12 KILLS')) return;
        T._ffaReset = { phase: T.phase(), kd: T.text('hud-kd'), sc: T.rows('#board-body .b-row .sc'), rows: T.rows('#board-body .b-row').length, banner: b, results: T.results() };
        return;
      }
      if (T.phase() !== 'live') return;
      T._ffaLive2 = { phase: T.phase(), timer: T.text('hud-timer'), kd: T.text('hud-kd'), map: __ashen.game.mapId };
      T._afterFrame = null;
    };
  })()`);
  const gotReset = await page.waitFor(`!!__t._ffaReset`, { timeout: 20000, label: 'round 2 countdown' }).then(() => true).catch(() => false);
  const reset = await page.eval(`__t._ffaReset || { kd: __t.text('hud-kd'), sc: __t.rows('#board-body .b-row .sc'), rows: __t.rows('#board-body .b-row').length, banner: __t.banner(), results: __t.results(), phase: __t.phase(), missed: true }`);
  check('vote ends → next round: scores reset to 0 for everyone, countdown banner returns', gotReset && reset.phase === 'countdown' && reset.kd.startsWith('0 KILLS') && reset.sc.every((v) => v === '0') && reset.rows === 4 && reset.banner.on && reset.banner.kicker === 'FIRST TO 12 KILLS' && !reset.results, reset);
  const gotLive2 = await page.waitFor(`!!__t._ffaLive2`, { timeout: 8000, label: 'round 2 live' }).then(() => true).catch(() => false);
  const live2 = await page.eval(`__t._ffaLive2 || { timer: __t.text('hud-timer'), kd: __t.text('hud-kd'), phase: __t.phase(), map: __ashen.game.mapId, missed: true }`);
  check('second round goes live on the voted arena with a fresh timer near 6:00', gotLive2 && live2.phase === 'live' && secs(live2.timer) >= 330 && secs(live2.timer) <= 360 && live2.kd.startsWith('0 KILLS') && live2.map === 'shrine', live2);

  // Second round: run the score to 12 again and capture the results overlay for visual review. Nobody
  // presses Play again; once the 14 s window is over the room parks (phase idle) and the overlay
  // stays up with an enabled Play again button.
  await page.eval(`__t.dbg('ffaKills', { kills: 12 })`);
  await page.waitFor(`__t.results() && __t.text('btn-results-continue') === 'Play again'`, { timeout: 6000 });
  await page.screenshot('07-ffa-results');
  const parked = await page.waitFor(`__t.phase() === 'idle' && __t.results() && __t.text('btn-results-continue') === 'Play again' && !document.getElementById('btn-results-continue').disabled`, { timeout: 30000, label: 'parked idle after the vote window' }).then(() => true).catch(() => false);
  const idle = await page.eval(`({ results: __t.results(), btn: __t.text('btn-results-continue'), disabled: document.getElementById('btn-results-continue').disabled, voteHidden: document.getElementById('vote-panel').hidden, phase: __t.phase() })`);
  check('nobody pressed Play again: the room parks idle and the results offer Play again again', parked && idle.phase === 'idle' && idle.results && idle.btn === 'Play again' && idle.disabled === false && idle.voteHidden, idle);

  // Pressing Play again from the parked room fills the bots back in and starts a fresh round.
  await page.click('#btn-results-continue');
  await page.waitFor(`!__t.results() && __ashen.input.enabled === true && !__t.pause() && __t.phase() === 'live'`, { timeout: 20000, label: 'round 3 live, overlay closed' });
  const auto = await page.eval(`({ results: __t.results(), enabled: __ashen.input.enabled, pause: __t.pause(), phase: __t.phase() })`);
  check('Play again from the parked room closes the overlay and goes live', !auto.results && auto.enabled === true && auto.phase === 'live', auto);

  // Leave FFA through the MENU button.
  await page.click('#hud-leave');
  await page.waitFor(`__t.pause()`, { timeout: 3000 });
  await page.click('#btn-leave');
  await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 5000 });
  await waitMenuClear(page);
  check('leaving FFA returns to the menu', await page.eval(`__ashen.game.mode === 'menu' && __ashen.game.entities.size === 0 && !__t.pause()`));
}

// ── Scenario 5: duel queue + champion cycle (page A + two raw WS helpers) ────

/**
 * Frame-synced duel timeline. startSceneLog() clears __t._scenes and wraps hud.frame() once (see
 * __t._logTick in HELPERS): every entry is a snapshot of the HUD taken right after the DOM has drawn
 * a new room state. That makes short phases (the 3 s countdown, roundEnd before the results overlay)
 * and auto-closing overlays readable long after they have ended, even when a CDP screenshot stalls
 * the test for seconds. armDuelKo() registers a page-side trigger that sends the test KO as soon as
 * a recorded live scene matches the given matchup, so no CDP round-trip can miss the live window.
 */
async function startSceneLog(page) {
  await page.eval(`(() => {
    const T = window.__t;
    T._scenes = []; T._sceneLast = ''; T._sceneCur = null; T._sceneCap = 160;
    T._afterFrame = null;
    if (T._koTimer) { clearInterval(T._koTimer); T._koTimer = null; }
    T._koRules = [];
    return 'ok';
  })()`);
}

/** Send the debug KO once a recorded live scene has the exact objective text (e.g. "RONIN VS KAGEMUSHA"). */
async function armDuelKo(page, target, objective) {
  await page.eval(`(() => {
    const T = window.__t;
    if (!T._koRules) T._koRules = [];
    T._koRules = T._koRules.filter(function (r) { return r.objective !== ${JSON.stringify(objective)}; });
    T._koRules.push({ objective: ${JSON.stringify(objective)}, target: ${JSON.stringify(target)}, sent: false });
    const pump = function () {
      for (const r of T._koRules) {
        if (r.sent) continue;
        const live = (T._scenes || []).find(function (s) {
          return s.phase === 'live' && s.spec === 0 && s.modeText === 'DUEL OF BLADES' && s.objective === r.objective;
        });
        if (!live) continue;
        r.sent = true; r.liveObjective = live.objective; r.sentAt = Date.now();
        T.dbg('duelKo', { target: r.target });
      }
      if (T._koRules.every(function (r) { return r.sent; })) { clearInterval(T._koTimer); T._koTimer = null; }
    };
    if (!T._koTimer) T._koTimer = setInterval(pump, 20);
    pump();
    return T._koRules.length;
  })()`);
}

/** Wait until a recorded scene matches the page-side predicate (string using `s`), then return all matches. */
async function waitScene(page, pred, timeout = 30000, label = pred) {
  try {
    await page.waitFor(`__t._scenes.some((s) => (${pred}))`, { timeout, label: `scene ${label}` });
  } catch (err) {
    // Attach what the log actually saw so a predicate mismatch is diagnosable from the run log alone.
    const dbg = await page.eval(`(() => {
      const sc = __t._scenes || [];
      const slim = (s) => s && ({ mode: s.mode, modeText: s.modeText, phase: s.phase, spec: s.spec, wins: s.wins, results: s.results, cards: s.cards, banner: s.banner, objective: s.objective, role: s.role, queue: s.queue, resTitle: s.res && s.res.title, btn: s.res && s.res.btn, log: s.log && s.log.slice(-4), feed: s.feed });
      return { wrapped: !!__t._logWrapped, n: sc.length, seen: sc.map(slim).slice(-14), ko: (__t._koRules || []).map((r) => ({ objective: r.objective, target: r.target, sent: r.sent, liveObjective: r.liveObjective, sentAt: r.sentAt })), koTimer: !!__t._koTimer, now: slim(__t._sceneSnap()), latest: !!__ashen.hud.latest, phase: __t.phase(), modeText: __t.text('hud-mode'), cards: __t.rows('#board-body .duel-now'), banner: __t.banner(), results: __t.results() };
    })()`).catch((e) => ({ evalError: String(e) }));
    throw new Error(`${err.message}\n          scene log: ${JSON.stringify(dbg)}`);
  }
  return page.eval(`__t._scenes.filter((s) => (${pred}))`);
}

async function scenarioDuel(page) {
  section('Duel of Blades: champion holds the floor, queue, results, requeue');
  const kage = new Helper(WS_URL);
  const shiba = new Helper(WS_URL);
  try {
    // Record the whole duel timeline from inside the page (see startSceneLog / __t._logTick).
    await startSceneLog(page);
    await enterModeCard(page, 'duel', `__t.shown('hud') && __ashen.game.entities.size >= 2 && !!__t.self()`);

    const [start] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.phase === 'countdown' && s.cards.length === 2 && s.banner.on && ['DUEL IN 1', 'DUEL IN 2', 'DUEL IN 3'].indexOf(s.banner.kicker || '') !== -1 && (s.banner.sub || '').startsWith('Ronin')",
      15000, 'duel 1 countdown');
    check('first fighter in the duel hall is CHAMPION · YOU against a sparring challenger', start.modeText === 'DUEL OF BLADES' && start.role === 'CHAMPION · YOU' && start.boardTitle === 'DUEL OF BLADES' && start.cards.length === 2 && start.cards[0].includes('CHAMPION') && start.cards[0].includes('Ronin') && start.cards[0].includes('YOU') && start.cards[1].includes('CHALLENGER') && !start.cards[1].includes('Awaiting'), start);
    check('duel countdown banner names both fighters', start.banner.on && /^DUEL IN [123]$/.test(start.banner.kicker) && ['1', '2', '3'].includes(start.banner.main) && /^Ronin\s+vs\s+\S+/i.test(start.banner.sub) && start.phase === 'countdown', start.banner);
    check('no spectator strip while fighting', start.spec === 0 && !start.specBar, start);
    const foeName = (start.banner.sub || '').split(/\s+vs\s+/i)[1]?.trim() || '';
    const d1Objective = ('RONIN VS ' + foeName).trim().toUpperCase();

    // Arm every KO the duel cycle needs. Each rule fires once the page itself has recorded a live scene
    // for that exact matchup, so no CDP call (or slow screenshot) can let the live window slip by.
    await armDuelKo(page, 'foe', d1Objective);           // duel 1: Ronin (champion) beats the sparring challenger
    await armDuelKo(page, 'self', 'RONIN VS KAGEMUSHA'); // duel 2: champion Ronin throws the fight to Kagemusha
    await armDuelKo(page, 'foe', 'KAGEMUSHA VS RONIN');  // duel 4: challenger Ronin takes the floor back

    // ── Two humans arrive while the first duel is forming: they queue behind.
    await kage.connect('Kagemusha', 'duel');
    await shiba.connect('Shiba', 'duel');
    // Duel 3 is Kagemusha vs Shiba, so Shiba can throw that fight as soon as he is a fighter in a live
    // duel. This watcher runs off the raw helper socket for the whole scenario — no timing race.
    const shDuelPromise = (async () => {
      let threw = false, wasFighter = false;
      for (let i = 0; i < 1600; i++) {
        const s = shiba.snap, me = shiba.me();
        if (s) {
          const fighting = !!me && me.spec === 0 && s.room.fighterIds.includes(shiba.id);
          if (fighting) wasFighter = true;
          if (!threw && fighting && s.room.phase === 'live') { shiba.debug('duelKo', { target: 'self' }); threw = true; }
          if (threw && s.room.phase === 'roundEnd' && s.room.winnerId === kage.id) return { wasFighter, threw, winner: 'Kagemusha' };
        }
        await sleep(50);
      }
      return { wasFighter, threw, winner: null };
    })();
    const kWelcome = kage.welcome;
    check('second human is seated as a spectator in the queue', kWelcome.you.spec === 1 && kWelcome.room.phase !== 'idle' && kWelcome.room.queueInfo.some((q) => q.id === kage.id && q.pos === 1), { spec: kWelcome.you.spec, queue: kWelcome.room.queueInfo });
    const kQueued = await (async () => {
      for (let i = 0; i < 40; i++) {
        const ev = kage.events.find((e) => e.type === 'queued' && e.id === kage.id);
        if (ev) return ev;
        await sleep(50);
      }
      return null;
    })();
    check('queued event carries the queue position', kQueued && kQueued.position === 1 && kQueued.name === 'Kagemusha', kQueued);

    const [q] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.queue.length === 2 && (s.queue[0] || '').startsWith('#1') && s.queue[0].includes('Kagemusha') && s.queue[0].includes('NEXT') && !s.queue[0].includes('YOU') && (s.queue[1] || '').startsWith('#2') && s.queue[1].includes('Shiba')",
      8000, 'queue rows on board');
    check('champion sees challengers in line (#1 Kagemusha NEXT, #2 Shiba)', q.queue[0] && q.queue[0].startsWith('#1') && q.queue[0].includes('Kagemusha') && q.queue[0].includes('NEXT') && q.queue[1].startsWith('#2') && q.queue[1].includes('Shiba'), { queue: q.queue, cards: q.cards });
    check('join messages report queue positions', q.log.some((l) => l.includes('Kagemusha joins the queue (#1)')) && q.log.some((l) => l.includes('Shiba joins the queue (#2)')), q.log);
    await page.screenshot('08-duel-queue');

    // ── Duel 1: champion (Ronin) beats the bot; the page-side trigger sent the KO as soon as it was live.
    const [live] = await waitScene(page,
      `s.modeText === 'DUEL OF BLADES' && s.phase === 'live' && s.spec === 0 && s.wins === 0 && s.objective === ${JSON.stringify(d1Objective)}`,
      30000, 'duel 1 live');
    check('duel goes live: timer 1:3x, WINNER STAYS, round message', /^1:[23]\d$/.test(live.timer || '') && live.objective.includes('RONIN VS') && live.boardSub === 'WINNER STAYS', live);

    const [win1] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.phase === 'roundEnd' && s.spec === 0 && s.wins === 1 && s.banner.on && s.banner.main === 'VICTORY'",
      30000, 'duel 1 victory');
    check('duel won: VICTORY banner + DUEL COMPLETE kicker', win1.banner.on && win1.banner.cls.includes('win') && win1.banner.kicker === 'DUEL COMPLETE' && win1.banner.main === 'VICTORY' && /falls · 1 win on the floor$/.test(win1.banner.sub), win1.banner);
    check('kill feed reports the kill; HUD shows 1 WIN; champion keeps the floor', win1.feed.some((f) => f.includes('Ronin') && f.includes('SLASH')) && win1.wins === 1 && win1.streak === '1 WIN' && win1.role === 'CHAMPION · YOU' && win1.boardSub === 'DUEL COMPLETE' && win1.cards.length === 1 && win1.cards[0].includes('VICTOR') && win1.cards[0].includes('Ronin'), win1);
    check('winner stays on the floor (not queued, no spectator strip)', win1.spec === 0 && !win1.specBar, win1);

    const [res1Scene] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.results && s.res.title === 'Victory' && s.res.rows.length === 2 && (s.res.btn || '').indexOf('Next duel forms in ') === 0",
      9000, 'duel 1 results');
    const dres = res1Scene.res;
    check('duel results: DUEL OF BLADES · COMPLETE / Victory / holds the floor with 1 win', dres.kicker === 'DUEL OF BLADES · COMPLETE' && dres.title === 'Victory' && dres.cls === 'win' && dres.sub === 'You hold the floor with 1 win. The queue is waiting.', dres);
    check('duel results table: winner +1 WIN CHAMPION (YOU), bot loser — FALLEN', dres.rows && dres.rows.length === 2 && dres.me.length === 1 && dres.me[0].includes('Ronin') && dres.me[0].includes('+1 WIN') && dres.me[0].includes('CHAMPION') && /^2\s*\S/.test(dres.rows[1]) && (!foeName || dres.rows[1].includes(foeName)) && dres.rows[1].includes('FALLEN') && !dres.rows[1].includes('REQUEUED'), dres.rows);
    check('duel continue button counts down "Next duel forms in Ns"; input released', dres.disabled === true && /^Next duel forms in \d+s$/.test(dres.btn || '') && res1Scene.enabled === false, `${dres.btn} enabled=${res1Scene.enabled}`);
    await page.screenshot('09-duel-results-win');

    // ── Duel 2: champion (Ronin) vs #1 Kagemusha; the champion throws the fight (trigger armed above).
    const [nextCd] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.phase === 'countdown' && s.objective === 'RONIN VS KAGEMUSHA' && s.cards.length === 2 && s.results === false",
      25000, 'duel 2 countdown');
    check('next duel forms: CHAMPION Ronin (YOU) vs CHALLENGER Kagemusha', nextCd.cards.length === 2 && nextCd.cards[0].includes('CHAMPION') && nextCd.cards[0].includes('Ronin') && nextCd.cards[0].includes('YOU') && nextCd.cards[1].includes('CHALLENGER') && nextCd.cards[1].includes('Kagemusha') && nextCd.role === 'CHAMPION · YOU' && nextCd.streak === '1 WIN', nextCd);
    check('countdown banner + objective: "Ronin VS Kagemusha"; previous results auto-closed', nextCd.banner.on && /^DUEL IN [123]$/.test(nextCd.banner.kicker) && nextCd.banner.sub === 'Ronin vs Kagemusha' && nextCd.objective === 'RONIN VS KAGEMUSHA' && !nextCd.results, nextCd);
    const kFighter = await (async () => {
      for (let i = 0; i < 120; i++) {
        const ev = kage.events.find((e) => e.type === 'duelCountdown' && e.b === kage.id && e.a !== kage.id);
        if (ev) return { calledUpAs: 'challenger', championId: ev.a, challengerId: ev.b, seconds: ev.seconds };
        await sleep(50);
      }
      return null;
    })();
    check('Kagemusha is called up from the queue as the challenger', !!kFighter && kFighter.challengerId === kage.id && kFighter.championId !== kage.id, kFighter);

    const [lose] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.phase === 'roundEnd' && s.spec === 1 && s.wins === 1 && s.banner.on && s.banner.main === 'DEFEATED'",
      30000, 'duel 2 defeat');
    check('duel lost: DEFEATED banner, loser rejoins the queue', lose.banner.on && lose.banner.cls.includes('lose') && lose.banner.kicker === 'DUEL COMPLETE' && lose.banner.main === 'DEFEATED' && lose.banner.sub === 'Kagemusha holds the floor · you rejoin the queue', lose.banner);
    check('loser is spectating: SPECTATOR role, no win streak, spec=1', lose.spec === 1 && lose.role === 'SPECTATOR' && lose.streak === '' && lose.wins === 1, lose);
    // The loser rejoins the BACK of the line: Shiba was already waiting at #1 and is called up next.
    check('spectator strip: QUEUE #2 / "You are #2 in line"', lose.specBar && lose.specPos === 'QUEUE #2' && lose.specSub === 'You are #2 in line — the victor holds the floor.', `${lose.specPos} / ${lose.specSub}`);
    check('board: VICTOR Kagemusha; queue rows #1 Shiba (NEXT), #2 Ronin (YOU)', lose.cards.some((c) => c.includes('VICTOR') && c.includes('Kagemusha')) && lose.queue.length === 2 && lose.queue[0].startsWith('#1') && lose.queue[0].includes('Shiba') && lose.queue[0].includes('NEXT') && !lose.queue[0].includes('YOU') && lose.queue[1].startsWith('#2') && lose.queue[1].includes('Ronin') && lose.queue[1].includes('YOU'), lose.queue);
    check('lose feed reports the fall of Ronin', lose.feed.some((f) => f.includes('Kagemusha') && f.includes('Ronin')), lose.feed);

    const [res2Scene] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.results && s.res.title === 'Defeat' && s.res.rows.length === 2 && (s.res.sub || '').includes('rejoin the back of the queue')",
      9000, 'duel 2 results');
    const lres = res2Scene.res;
    check('duel results: Defeat / "rejoin the back of the queue" / row 2 REQUEUED', lres.title === 'Defeat' && lres.cls === 'lose' && lres.sub === 'Kagemusha holds the floor (vitality depleted). You rejoin the back of the queue.' && lres.me && lres.me.length === 1 && lres.me[0].includes('Ronin') && lres.me[0].includes('REQUEUED') && lres.rows[0].includes('Kagemusha') && lres.rows[0].includes('+1 WIN'), lres);
    check('spectator strip stays visible behind the defeat results', res2Scene.specBar === true, res2Scene);
    await page.screenshot('10-duel-results-defeat');

    // Leave the defeat results open: the next duel's countdown must clear them automatically. Kagemusha
    // (champion) now faces Shiba, who was #1 in line; Ronin watches from the queue as #1.
    const [auto] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.phase === 'countdown' && s.objective === 'KAGEMUSHA VS SHIBA' && s.cards.length === 2 && s.results === false",
      25000, 'duel 3 countdown');
    check('results auto-close when the next duel forms (still spectating, now QUEUE #1)', auto.results === false && auto.spec === 1 && auto.specBar && auto.specPos === 'QUEUE #1' && auto.specSub === 'You are #1 in line — the victor holds the floor.', auto);
    // The queue row tags the viewer as YOU (the NEXT tag is only shown on someone else's #1 row), so assert YOU here.
    check('Kagemusha (champion) vs Shiba (called up from #1); Ronin waits at #1 in line', auto.cards.length === 2 && auto.cards[0].includes('CHAMPION') && auto.cards[0].includes('Kagemusha') && !auto.cards[0].includes('YOU') && auto.cards[1].includes('CHALLENGER') && auto.cards[1].includes('Shiba') && auto.role === 'SPECTATOR' && auto.objective === 'KAGEMUSHA VS SHIBA' && auto.banner.on && /^DUEL IN [123]$/.test(auto.banner.kicker) && auto.banner.sub === 'Kagemusha vs Shiba' && auto.queue.length === 1 && auto.queue[0].startsWith('#1') && auto.queue[0].includes('Ronin') && auto.queue[0].includes('YOU') && !auto.queue[0].includes('NEXT'), auto);

    // ── Duel 4: champion Kagemusha vs challenger Ronin (back from the queue); Ronin takes the floor.
    const shDuel = await shDuelPromise;
    check('Shiba is called up from #1 and falls to Kagemusha; next in line is Ronin', shDuel.wasFighter && shDuel.threw && shDuel.winner === 'Kagemusha', shDuel);

    // Arm a page-side trigger that clicks the results "Leave to menu" button the moment the D4
    // results are on screen: they only stay up until the next countdown forms (~3.3 s), which a CDP
    // click can miss when round-trips are slow — and a 15 ms interval can be starved past the whole
    // window by a slow software-rendered frame. So the trigger is a frame hook: it runs in the same
    // task as the HUD frame that drew the overlay, right after the scene log has recorded the full
    // results (so the assertions below still read them), and goes through the button's own click
    // handler (the same one a mouse click reaches).
    await page.eval(`(() => {
      const T = window.__t;
      T._leaveDone = false;
      T._afterFrame = function () {
        if (T._leaveDone) return;
        const sc = T._scenes || [];
        const hit = sc.some((s) => s.results && (s.res.sub || '').includes('with 2 wins') && s.res.rows.length === 2);
        if (!hit || !T.results()) return;
        T._leaveDone = true;
        T._afterFrame = null;
        document.getElementById('btn-results-leave').click();
      };
    })()`);

    const [win3] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.phase === 'roundEnd' && s.spec === 0 && s.wins === 2 && s.role === 'CHAMPION · YOU' && s.banner.on && s.banner.main === 'VICTORY'",
      50000, 'duel 4 victory');
    check('challenger wins: VICTORY, 2 wins on the floor, CHAMPION · YOU', win3.banner.on && win3.banner.cls.includes('win') && win3.banner.kicker === 'DUEL COMPLETE' && win3.banner.main === 'VICTORY' && win3.banner.sub === 'Kagemusha falls · 2 wins on the floor' && win3.wins === 2 && win3.role === 'CHAMPION · YOU' && win3.streak === '2 WINS', win3);
    check('beaten Kagemusha goes to the back of the line (queue #1 Shiba NEXT)', win3.queue.length === 2 && win3.queue[0].startsWith('#1') && win3.queue[0].includes('Shiba') && win3.queue[0].includes('NEXT') && win3.queue[1].startsWith('#2') && win3.queue[1].includes('Kagemusha'), win3.queue);

    const [res4Scene] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.results && s.res.title === 'Victory' && s.res.rows.length === 2 && (s.res.sub || '').includes('with 2 wins')",
      9000, 'duel 4 results');
    const w3 = res4Scene.res;
    check('fourth duel results: holds the floor with 2 wins; Kagemusha is fallen', w3.sub === 'You hold the floor with 2 wins. The queue is waiting.' && !!w3.rows && w3.rows.length === 2 && w3.rows[0].includes('Ronin') && w3.rows[0].includes('+2 WINS') && w3.rows[0].includes('CHAMPION') && w3.rows[1].includes('Kagemusha') && w3.rows[1].includes('FALLEN'), w3);
    // The page-side trigger has already clicked Leave to menu from the results overlay; the menu
    // should be back and the session gone.
    await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 8000 }).catch(async (err) => {
      const dbg = await page.eval(`({ clicked: !!__t._leaveDone, hook: !!__t._afterFrame, wrapped: !!__t._frameWrapped, results: __t.results(), pause: __t.pause(), mode: __ashen.game.mode, menuHidden: document.getElementById('menu').classList.contains('is-hidden'), hudHidden: document.getElementById('hud').hidden, toast: __t.text('toast'), leaveBtn: (() => { const b = document.getElementById('btn-results-leave'); return b ? { disabled: b.disabled, hidden: (() => { let e = b; while (e && e !== document.body) { if (e.hidden || getComputedStyle(e).display === 'none') return true; e = e.parentElement; } return false; })() } : null; })(), scenes: (__t._scenes || []).slice(-4).map((s) => ({ phase: s.phase, results: s.results, sub: s.res && s.res.sub, at: s.at })) })`).catch((e) => ({ evalError: String(e) }));
      throw new Error(`${err.message}\n          leave debug: ${JSON.stringify(dbg)}`);
    });
    await waitMenuClear(page);
    const gone = await page.eval(`({ mode: __ashen.game.mode, results: __t.results(), pause: __t.pause(), entities: __ashen.game.entities.size, enabled: __ashen.input.enabled, clicked: !!__t._leaveDone })`);
    check('Leave to menu from the duel results ends the session', gone.clicked && gone.mode === 'menu' && !gone.results && !gone.pause && gone.entities === 0 && gone.enabled === false, gone);
    // The room survives without us: the remaining humans form the next duel among themselves.
    const kNext = await (async () => {
      for (let i = 0; i < 120; i++) {
        const s = kage.snap;
        if (s && s.room.phase === 'countdown' && s.room.fighterIds.length === 2 && s.room.fighterIds.includes(kage.id)) {
          return { fighters: s.room.fighterIds.length, kageIsChampion: s.room.championId === kage.id, championIsShiba: s.room.championId === shiba.id, fightersAreKageAndShiba: s.room.fighterIds.includes(shiba.id) };
        }
        await sleep(100);
      }
      return null;
    })();
    check('duel hall keeps going after the champion leaves (Shiba vs Kagemusha forms)', !!kNext && kNext.fighters === 2 && kNext.kageIsChampion === false && kNext.championIsShiba === true && kNext.fightersAreKageAndShiba === true, kNext);
  } finally {
    kage.close();
    shiba.close();
    await sleep(200);
  }
}

// ── Scenario 6: narrow / phone layout (page C) ───────────────────────────────

// ── Scenario 6: trick weapons (page A: training draws, then page A + one raw WS helper) ─────

/** Poll the page-side event capture (__t.ev) until an event matches the predicate (string using e). */
async function waitEv(page, pred, timeout = 4000) {
  const t0 = Date.now();
  const fn = new Function('e', `return (${pred})(e);`);
  let ev = [];
  while (Date.now() - t0 < timeout) {
    ev = await page.eval(`__t.ev()`);
    if (ev.some(fn)) return { ok: true, ev };
    await sleep(25);
  }
  return { ok: false, ev };
}

/** Poll the page-side floating-text capture (__t.floats) until a text matches the regex source. */
async function waitFloat(page, re, timeout = 3000) {
  const t0 = Date.now();
  const rx = new RegExp(re);
  let fl = [];
  while (Date.now() - t0 < timeout) {
    fl = await page.eval(`__t.floats().map((f) => f.text)`);
    if (fl.some((t) => rx.test(t))) return { ok: true, fl };
    await sleep(25);
  }
  return { ok: false, fl };
}

/** Wait for a helper-side event (raw WS snapshots) matching the predicate, searching events since index since. */
async function waitHelperEv(h, pred, timeout = 4000, since = 0) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const slice = h.events.slice(since);
    const i = slice.findIndex(pred);
    if (i !== -1) return slice[i];
    await sleep(12);
  }
  return null;
}

/** Smallest absolute angle between two yaws, in radians. */
const angDiff = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

/**
 * Scenario 6 — the trick weapons (the "mask" gag). Part A forces each draw in training and checks the
 * client half (trick event, float, rig weapon, projectile fx, boom). Part B duels Kagemusha over a raw
 * WebSocket: he reads his own snapshot stream and raises guard / rolls on the trick event or on the
 * in-flight projectile, so every defensive outcome (deflect, block, unblockable blast, i-frame dodge)
 * is exercised against the real server rules.
 */
async function scenarioTricks(page) {
  // ══ Part A — lobby Armory on the menu: Katana only by default, toggles shared by the whole lobby ══
  section('Armory on the menu: Katana only by default; toggles are server-side and shared by the lobby');
  const armoryState = () => page.eval(`(() => ({
    text: __t.text('armory-state'),
    offline: document.getElementById('armory').classList.contains('offline'),
    items: [...document.querySelectorAll('.armory-item')].map((b) => ({ wp: b.dataset.wp, on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed'), disabled: b.disabled })),
    presets: [...document.querySelectorAll('.armory-preset')].map((b) => ({ preset: b.dataset.preset, disabled: b.disabled })),
  }))()`);
  const ALL3 = ['mallet', 'pistol', 'bazooka'];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const raw = new WebSocket(WS_URL);
  const rawList = [];
  const rawRes = [];
  raw.on('message', (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.type === 'arsenal' && Array.isArray(m.list)) rawList.push(m.list);
    if (m.type === 'res' && Number.isFinite(m.n)) rawRes.push(m.n);
  });
  await new Promise((resolve, reject) => { raw.once('open', resolve); raw.once('error', reject); });
  const rawSend = (obj) => raw.send(JSON.stringify(obj));
  const waitRaw = async (n0, pred, timeout = 2500) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (rawList.length > n0 && pred(rawList[rawList.length - 1])) return true;
      await sleep(15);
    }
    return false;
  };
  const waitRawRes = async (n0, pred, timeout = 2500) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (rawRes.length > n0 && pred(rawRes[rawRes.length - 1])) return true;
      await sleep(15);
    }
    return false;
  };
  try {
    // The page keeps a lobby socket open from load, so the Armory knows the server state before any join.
    await page.waitFor(`__t.text('armory-state') === 'Katana only' && !document.getElementById('armory').classList.contains('offline')`, { timeout: 8000, label: 'armory online at menu' }).catch(() => {});
    await waitRaw(0, (l) => same(l, []), 2000);
    const a0 = await armoryState();
    check('armory: online at the menu, default state is Katana only', !a0.offline && a0.text === 'Katana only', a0);
    check('armory: three sidearm toggles (mallet, pistol, bazooka) off + two presets, all enabled', same(a0.items.map((i) => i.wp), ALL3) && a0.items.every((i) => !i.on && i.pressed === 'false' && !i.disabled) && same(a0.presets.map((p) => p.preset), ['none', 'all']) && a0.presets.every((p) => !p.disabled), a0);
    check('armory: a fresh connection is told the armory is empty (katana only by default)', same(rawList[0], []), rawList);

    // (1) Another machine on the LAN flips a toggle over a raw socket: the menu updates live.
    let n0 = rawList.length;
    rawSend({ type: 'arsenal', wp: 'pistol', on: true });
    const r1 = await waitRaw(n0, (l) => same(l, ['pistol']));
    await page.waitFor(`__t.text('armory-state') === 'Katana + Flintlock'`, { timeout: 3000, label: 'armory shows Flintlock' }).catch(() => {});
    const a1 = await armoryState();
    const p1 = a1.items.find((i) => i.wp === 'pistol');
    check('armory: a raw socket arming the Flintlock updates the menu live', r1 && a1.text === 'Katana + Flintlock' && a1.items.filter((i) => i.on).length === 1 && p1.on && p1.pressed === 'true', { raw: rawList, ui: a1 });

    // (2) The "none" preset from the raw socket clears it again.
    n0 = rawList.length;
    rawSend({ type: 'arsenal', preset: 'none' });
    const r2 = await waitRaw(n0, (l) => same(l, []));
    await page.waitFor(`__t.text('armory-state') === 'Katana only'`, { timeout: 3000, label: 'armory back to katana only' }).catch(() => {});
    const a2 = await armoryState();
    check('armory: the raw "none" preset clears every sidearm', r2 && a2.text === 'Katana only' && a2.items.every((i) => !i.on && i.pressed === 'false'), { raw: rawList, ui: a2 });

    // (3) The page's own controls drive the same server-side state.
    n0 = rawList.length;
    await page.click('.armory-preset[data-preset="all"]');
    const r3 = await waitRaw(n0, (l) => same(l, ALL3));
    await page.waitFor(`__t.text('armory-state') === 'Katana + all sidearms'`, { timeout: 3000, label: 'armory all sidearms' }).catch(() => {});
    const a3 = await armoryState();
    check('armory: clicking "All sidearms" enables all three for the lobby', r3 && a3.text === 'Katana + all sidearms' && a3.items.every((i) => i.on && i.pressed === 'true'), { raw: rawList, ui: a3 });

    n0 = rawList.length;
    await page.click('.armory-preset[data-preset="none"]');
    const r4 = await waitRaw(n0, (l) => same(l, []));
    await page.waitFor(`__t.text('armory-state') === 'Katana only'`, { timeout: 3000, label: 'armory preset none' }).catch(() => {});
    const a4 = await armoryState();
    check('armory: clicking "Katana only" turns all three back off', r4 && a4.text === 'Katana only' && a4.items.every((i) => !i.on && i.pressed === 'false'), { raw: rawList, ui: a4 });

    n0 = rawList.length;
    await page.click('.armory-item[data-wp="mallet"]');
    const r5 = await waitRaw(n0, (l) => same(l, ['mallet']));
    await page.waitFor(`__t.text('armory-state') === 'Katana + Mallet'`, { timeout: 3000, label: 'armory mallet on' }).catch(() => {});
    const a5 = await armoryState();
    check('armory: clicking the Mallet arms just the mallet', r5 && a5.text === 'Katana + Mallet' && a5.items.find((i) => i.wp === 'mallet').on && a5.items.filter((i) => i.on).length === 1, { raw: rawList, ui: a5 });

    n0 = rawList.length;
    await page.click('.armory-item[data-wp="mallet"]');
    const r6 = await waitRaw(n0, (l) => same(l, []));
    await page.waitFor(`__t.text('armory-state') === 'Katana only'`, { timeout: 3000, label: 'armory mallet off' }).catch(() => {});
    const a6 = await armoryState();
    check('armory: clicking the Mallet again disarms it', r5 && r6 && a6.text === 'Katana only' && !a6.items.find((i) => i.wp === 'mallet').on, { raw: rawList, ui: a6 });

    // (4) Resurrections — the same lobby-wide broadcast: a raw socket sets 2 charges, the RESURRECTIONS
    //     selector follows live, /api/lobby reports it so other machines sync, and 0 is the default again.
    const resState = () => page.eval(`(() => ({
      text: __t.text('res-state'),
      btns: [...document.querySelectorAll('#res-row .res-btn[data-res]')].map((b) => ({ n: Number(b.dataset.res), on: b.classList.contains('is-on'), pressed: b.getAttribute('aria-pressed'), disabled: b.disabled })),
      proxy: __ashen.net.res,
    }))()`);
    const rs0 = await resState();
    check('resurrections: default is off — the selector offers None / 1 / 2 / 3 with None selected', rs0.proxy === 0 && rs0.btns.length === 4 && same(rs0.btns.map((b) => b.n), [0, 1, 2, 3]) && rs0.btns.every((b) => b.on === (b.n === 0) && b.pressed === String(b.n === 0) && !b.disabled) && rs0.text.indexOf('Off') === 0, rs0);
    let resN = rawRes.length;
    rawSend({ type: 'res', n: 2 });
    const rr1 = await waitRawRes(resN, (n) => n === 2);
    await page.waitFor(`__ashen.net.res === 2 && __t.text('res-state').includes('2 charges')`, { timeout: 3000, label: 'res selector follows 2 charges' }).catch(() => {});
    const rs1 = await resState();
    check('resurrections: a raw socket setting 2 charges broadcasts {type:"res", n:2} to every client', rr1 && rs1.proxy === 2 && rs1.btns.filter((b) => b.on).length === 1 && rs1.btns.find((b) => b.n === 2).on && rs1.btns.find((b) => b.n === 2).pressed === 'true' && rs1.text.includes('2 charges'), { raw: rawRes, ui: rs1 });
    const lobbyRes = await page.eval(`fetch('/api/lobby', { cache: 'no-store' }).then((r) => r.json()).then((d) => d.res)`);
    check('resurrections: /api/lobby reports res 2 so other machines can sync', lobbyRes === 2, lobbyRes);
    // The page's own buttons drive the same server state: pick 1 charge, then 3, then back to None.
    resN = rawRes.length;
    await page.click('#res-row .res-btn[data-res="1"]');
    const rr2 = await waitRawRes(resN, (n) => n === 1);
    await page.waitFor(`__ashen.net.res === 1 && __t.text('res-state').includes('1 charge')`, { timeout: 3000, label: 'res selector 1 charge' }).catch(() => {});
    const rs2 = await resState();
    check('resurrections: clicking "1 charge" sends res 1, the raw socket hears it and the note reads 1 charge', rr2 && rs2.proxy === 1 && rs2.btns.filter((b) => b.on).length === 1 && rs2.btns.find((b) => b.n === 1).on && rs2.btns.find((b) => b.n === 1).pressed === 'true' && rs2.text.includes('1 charge'), { raw: rawRes, ui: rs2 });
    resN = rawRes.length;
    await page.click('#res-row .res-btn[data-res="3"]');
    const rr3 = await waitRawRes(resN, (n) => n === 3);
    await page.waitFor(`__ashen.net.res === 3 && __t.text('res-state').includes('3 charges')`, { timeout: 3000, label: 'res selector 3 charges' }).catch(() => {});
    check('resurrections: 3 charges is selectable (the cap is three)', rr3 && (await page.eval(`__ashen.net.res`)) === 3 && rawRes[rawRes.length - 1] === 3, rawRes);
    resN = rawRes.length;
    rawSend({ type: 'res', n: 0 });
    // Wait for the page's selector first, then for the raw socket's own copy of the broadcast: on a
    // starved server the two sockets can be served a few seconds apart.
    await page.waitFor(`__ashen.net.res === 0 && __t.text('res-state').indexOf('Off') === 0`, { timeout: 3000, label: 'res selector back to none' }).catch(() => {});
    const rr4 = await waitRawRes(resN, (n) => n === 0, 8000);
    const rs4 = await resState();
    check('resurrections: back to None (0) — every later fight in this run starts with no charges', rr4 && rs4.proxy === 0 && rs4.btns.filter((b) => b.on).length === 1 && rs4.btns.find((b) => b.n === 0).on && rs4.text.indexOf('Off') === 0, { raw: rawRes, ui: rs4 });
  } finally {
    try { raw.close(); } catch { /* ignore */ }
  }

  // ══ Part B — training with an empty armory: katana only until the armory enables sidearms ══
  section('Sidearms in training: digit keys do nothing until armed, then each draws from its own magazine');
  await enterModeCard(page, 'training', `__t.shown('hud') && __ashen.game.entities.size === 4 && !!__t.self()`);
  await page.eval(`__t.dbg('sparHold', { hold: true })`);
  await sleep(350);
  const selfIdA = await page.eval(`__ashen.game.selfId`);
  const SELF = JSON.stringify(selfIdA);
  const KEY = { mallet: 'Digit1', pistol: 'Digit2', bazooka: 'Digit3' };
  const sideUi = () => page.eval(`(() => {
    const out = {};
    for (const id of ['mallet', 'pistol', 'bazooka']) {
      const a = document.querySelector('.ability.sidearm[data-ab="' + id + '"]');
      const c = document.querySelector('.tchip.tb-side[data-wp="' + id + '"]');
      out[id] = {
        abHidden: a ? a.hidden : null, abCool: a ? a.classList.contains('cooling') : null, abActive: a ? a.classList.contains('active') : null,
        abEmpty: a ? a.classList.contains('empty') : null, abDisabled: a ? a.classList.contains('disabled') : null,
        cool: __t.text('cool-' + id),
        chipHidden: c ? c.hidden : null, chipCool: c ? c.classList.contains('cooling') : null, chipActive: c ? c.classList.contains('active') : null,
        chipText: c && c.querySelector('b') ? c.querySelector('b').textContent : null,
      };
    }
    return out;
  })()`);
  const arsenalNow = () => page.eval(`(() => { const r = __t.room(); return r ? r.arsenal : null; })()`);
  await page.waitFor(`(() => { const r = __t.room(); return !!r && __t.phase() === 'live' && Array.isArray(r.arsenal) && r.arsenal.length === 0; })()`, { timeout: 12000, label: 'training live with empty armory' }).catch(() => {});
  const tr0 = await arsenalNow();
  const ui0 = await sideUi();
  check('training: room arsenal is empty and every sidearm ability/chip is hidden', same(tr0, []) && ALL3.every((id) => ui0[id].abHidden === true && ui0[id].chipHidden === true), { arsenal: tr0, ui: ui0 });

  // Digit keys do nothing while the armory is empty; the katana thrust (Q) still works and is always the sword.
  await waitIdle(page, 6000);
  await page.eval(`(() => { __t.evClear(); __t.rec(); })()`);
  await page.press('Digit2', { holdMs: 45 });
  await sleep(320);
  const offEv = await page.eval(`__t.ev()`);
  const offSeen = await page.eval(`__t.seen()`);
  const offSelf = await page.eval(`(() => { const p = __t.self(); return { state: p.state, kind: p.kind, wp: p.wp, c: p.c || null }; })()`);
  check('training (armory empty): Digit2 is ignored — no sidearm/shoot event, never a side attack, still idle', !offEv.some((e) => e.type === 'sidearm' || e.type === 'shoot') && !offSeen.some((s) => s.kind === 'side') && offSelf.state === 'idle' && offSelf.c === null, { ev: offEv.map((e) => e.type), self: offSelf });

  let heavySeen = false;
  for (let i = 0; i < 3 && !heavySeen; i++) {
    try { await waitIdle(page, 5000); } catch { continue; }
    await page.eval(`(() => { __t.evClear(); __t.rec(); })()`);
    await page.press('KeyQ', { holdMs: 45 });
    heavySeen = await waitSeen(page, `(s) => s.state === 'attack' && s.kind === 'thrust' && s.wp === 'sword' && s.rig === 'sword'`, 2500);
  }
  await waitIdle(page, 4000);
  const heavyEv = await page.eval(`__t.ev()`);
  check('training (armory empty): Q is the katana thrust (sword rig, no sidearm event)', heavySeen && !heavyEv.some((e) => e.type === 'sidearm' || e.type === 'shoot'), { heavySeen, ev: heavyEv.map((e) => e.type) });

  // Sidearms carry a fixed magazine per spawn (mallet 2, flintlock 3, bazooka 1): the badge shows the
  // rounds left and an emptied tool greys out ('empty' on the slot, 'cooling' on the touch chip).
  const FULL_AMMO = { mallet: 2, pistol: 3, bazooka: 1 };
  const selfAmmo = () => page.eval(`__t.self().ammo || {}`);
  /** Poll the sidearm's HUD state until pred holds (the snapshot that carries the swing lands a beat after the event). */
  const waitSide = async (id, pred, timeout = 1200) => {
    const t0 = Date.now();
    let ui = (await sideUi())[id];
    while (Date.now() - t0 < timeout && !pred(ui)) { await sleep(25); ui = (await sideUi())[id]; }
    return ui;
  };
  // Arm every sidearm from inside the page (the same message the menu Armory sends).
  await page.eval(`__ashen.net.setArsenal('all')`);
  await page.waitFor(`(() => { const r = __t.room(); return !!r && Array.isArray(r.arsenal) && r.arsenal.length === 3; })()`, { timeout: 3000, label: 'armory all in training' }).catch(() => {});
  await sleep(150);
  const trAll = await arsenalNow();
  const uiAll = await sideUi();
  check('training: once the armory enables all three, the ability slots and touch chips appear with full magazines (2 / 3 / 1)', same(trAll, ALL3) && ALL3.every((id) => uiAll[id].abHidden === false && uiAll[id].chipHidden === false && uiAll[id].abCool === false && uiAll[id].chipCool === false && uiAll[id].abEmpty === false && uiAll[id].abDisabled === false && uiAll[id].cool === String(FULL_AMMO[id]) && uiAll[id].chipText === String(FULL_AMMO[id])), { arsenal: trAll, ui: uiAll });

  // TPS select-to-equip: press the tool's key only when it is not already the one in hand (a
  // different drawn tool swaps straight across; the same key again would holster it).
  // The page applies the toggle optimistically and the next snapshot overwrites it, so a value
  // that is still there 150 ms later is the server's confirmed answer (a slow software frame can
  // hold the key press for a while before the toggle is even sent — poll instead of a fixed wait).
  const eqNow = () => page.eval(`(__t.self() && __t.self().eq) || ''`);
  const confirmEq = async (want, timeout = 8000) => {
    const t0 = Date.now();
    let streak = 0;
    while (Date.now() - t0 < timeout) {
      if ((await eqNow()) === want) {
        if (++streak >= 2) return true;
        await sleep(150);
      } else {
        streak = 0;
        await sleep(40);
      }
    }
    return false;
  };
  const pressSide = async (wp) => {
    if ((await eqNow()) === wp) return true; // already drawn
    await page.press(KEY[wp], { holdMs: 45 });
    return confirmEq(wp, 8000);
  };
  // Refill just this sidearm's magazine with the test hook, draw it, then pull the trigger (J) once
  // the fighter can act.
  const use = async (wp) => {
    await waitIdle(page, 5000);
    await page.eval(`(() => { __t.evClear(); __t.rec(); })()`);
    await page.eval(`__t.dbg('cool', { wp: ${JSON.stringify(wp)} })`);
    await sleep(90);
    await pressSide(wp);
    await page.press('KeyJ', { holdMs: 45 });
  };

  // (1) Squeaky mallet: melee sidearm on key 1 — telegraphed side attack, two uses per spawn, no projectile of any kind.
  await use('mallet');
  const mEv = await waitEv(page, `(e) => e.type === 'sidearm' && e.id === ${SELF} && e.wp === 'mallet'`, 8000);
  const mSide = mEv.ev.find((e) => e.type === 'sidearm' && e.id === selfIdA && e.wp === 'mallet');
  // One use is spent at the draw: the magazine drops 2 → 1 and the badge shows the round left.
  const mAmmo1 = (await selfAmmo()).mallet;
  check('mallet: Digit1 emits sidearm {id, wp:"mallet"} and spends one use (ammo.mallet 2 → 1)', mEv.ok && !!mSide && mSide.wp === 'mallet' && mSide.id === selfIdA && mAmmo1 === 1, { ev: mEv.ev, ammo: mAmmo1 });
  // The lit-up classes are DOM truth from a HUD frame; on a starved renderer the poll can arrive after
  // the swing already ended, so the per-sample recorder (which reads the same classes every 20 ms) is
  // the fallback witness that the light slot was lit during a side swing.
  const mUi1 = await waitSide('mallet', (u) => u.abActive === true && u.chipActive === true, 1500);
  const mLit = mUi1.abActive === true || (await waitSeen(page, `(s) => s.state === 'attack' && s.kind === 'side' && s.lightActive === true`, 600));
  check('mallet: ability slot + touch chip show the active swing (lit during the swing) and the remaining rounds (1)', mUi1.cool === '1' && mUi1.cool === mUi1.chipText && mLit && mUi1.abCool === false && mUi1.chipCool === false && mUi1.abHidden === false && mUi1.chipHidden === false, { ui: mUi1, lit: mLit });
  const mRigSeen = await waitSeen(page, `(s) => s.state === 'attack' && s.kind === 'side' && s.wp === 'mallet' && s.rig === 'mallet'`, 1500);
  check('mallet: the rig holds the mallet during the swing (sword hidden)', mRigSeen);
  await waitIdle(page, 4000);
  const mSeen = await page.eval(`__t.seen()`);
  const mEvA = await page.eval(`__t.ev()`);
  check('mallet: pure melee — no shoot event, no projectile in flight, no rocket/tracer fx', !mEvA.some((e) => e.type === 'shoot') && !mSeen.some((s) => s.projs || s.rockets || s.tracers), { shots: mEvA.filter((e) => e.type === 'shoot').length, fx: mSeen.filter((s) => s.projs || s.rockets || s.tracers).length });
  // A second trigger pull spends the last use from the same magazine; the badge reads 0, the empty
  // tool greys out and is holstered on its own when the swing ends.
  await page.eval(`(() => { __t.evClear(); __t.rec(); })()`);
  await page.press('KeyJ', { holdMs: 45 });
  const mAgain = await waitEv(page, `(e) => e.type === 'sidearm' && e.id === ${SELF} && e.wp === 'mallet'`, 8000);
  await sleep(120);
  const mAmmo2 = (await selfAmmo()).mallet;
  check('mallet: a second trigger pull (J) swings it again from the same magazine (ammo.mallet 1 → 0)', mAgain.ok && mAmmo2 === 0, { ev: mAgain.ev.map((e) => e.type), ammo: mAmmo2 });
  await waitIdle(page, 4000);
  // The HUD updates on its own frame, which can trail the snapshot the page last applied (waitIdle)
  // on a slow renderer: wait until the whole state is on screen, not just the 0 badge.
  const mUi2 = await waitSide('mallet', (u) => u.chipCool === true && u.abEmpty === true && u.abActive === false && u.chipActive === false, 3000);
  check('mallet: an empty magazine shows 0 on slot + chip and greys both out', mUi2.cool === '0' && mUi2.chipText === '0' && mUi2.chipCool === true && mUi2.abEmpty === true && mUi2.abActive === false && mUi2.chipActive === false, mUi2);
  // Pressing 1 again while the magazine is empty must be ignored.
  await page.eval(`__t.evClear()`);
  await page.press('Digit1', { holdMs: 45 });
  await sleep(350);
  const againEv = await page.eval(`__t.ev()`);
  check('mallet: pressing 1 with an empty magazine does not draw it; it was auto-holstered (eq empty)', !againEv.some((e) => e.type === 'sidearm' || e.type === 'shoot') && (await selfAmmo()).mallet === 0 && ((await page.eval(`(__t.self() && __t.self().eq) || ''`)) === ''), { ev: againEv.map((e) => e.type), eq: await page.eval(`(__t.self() && __t.self().eq) || ''`) });
  // The test hook refills the mallet's magazine → key 1 works again.
  await page.eval(`__t.dbg('cool', { wp: 'mallet' })`);
  await page.waitFor(`(() => { const p = __t.self(); return p.state === 'idle' && !!p.ammo && p.ammo.mallet === 2; })()`, { timeout: 5000, label: 'mallet magazine refilled' }).catch(() => {});
  const mUi3 = await waitSide('mallet', (u) => u.cool === '2' && u.chipCool === false && u.abEmpty === false, 5000);
  const mRig = await waitRig(page, 'sword');
  check('mallet: magazine refills to 2 (slot + chip clear), sword is back in hand after the swing', mUi3.cool === '2' && mUi3.chipText === '2' && mUi3.chipCool === false && mUi3.abEmpty === false && mRig.ok && mRig.rig.sw === true && mRig.rig.root === false, { ui: mUi3, rig: mRig.rig });

  // (2) Flintlock: a bullet at chest height — shoot event, tracer in flight while the snapshot carries proj k=0.
  await use('pistol');
  const pEv = await waitEv(page, `(e) => e.type === 'sidearm' && e.id === ${SELF} && e.wp === 'pistol'`, 8000);
  const pSide = pEv.ev.find((e) => e.type === 'sidearm' && e.id === selfIdA && e.wp === 'pistol');
  // One round is spent at the draw: 3 → 2 on the badge.
  const pAmmo1 = (await selfAmmo()).pistol;
  check('pistol: Digit2 emits sidearm {id, wp:"pistol"} and spends one round (ammo.pistol 3 → 2)', pEv.ok && !!pSide && pSide.wp === 'pistol' && pSide.id === selfIdA && pAmmo1 === 2, { ev: pEv.ev, ammo: pAmmo1 });
  const pUi1 = await waitSide('pistol', (u) => u.abActive === true && u.chipActive === true, 1500);
  // Same slow-renderer fallback as the mallet: the per-sample recorder is the witness that the
  // light slot was lit during a flintlock shot when the HUD poll arrives after the swing ended.
  const pLit = pUi1.abActive === true || (await waitSeen(page, `(s) => s.state === 'attack' && s.kind === 'side' && s.wp === 'pistol' && s.lightActive === true`, 600));
  check('pistol: the slot + chip show the active shot (lit during the swing) and the rounds left (2)', pUi1.cool === '2' && pUi1.cool === pUi1.chipText && pLit && pUi1.abCool === false && pUi1.chipCool === false && pUi1.abEmpty === false, { ui: pUi1, lit: pLit });
  const pSh = await waitEv(page, `(e) => e.type === 'shoot' && e.owner === ${SELF} && e.kind === 'bullet'`, 8000);
  const pShEv = pSh.ev.find((e) => e.type === 'shoot' && e.owner === selfIdA && e.kind === 'bullet');
  // The muzzle is the shooter's position on the tick the shot left + 0.55 m along the shot yaw. Compare it
  // with the shooter position from the very snapshot that carried the shoot event (stamped by the wrap
  // above), not with the live entity, which lags by whatever the software renderer is behind.
  const pShotDist = pShEv ? Math.hypot(pShEv.x - pShEv._sx, pShEv.z - pShEv._sz) : -1;
  const pShotLat = pShEv ? Math.abs((pShEv.x - pShEv._sx) * Math.cos(pShEv.yaw) - (pShEv.z - pShEv._sz) * Math.sin(pShEv.yaw)) : -1;
  // The server rounds the muzzle and player positions to 0.01 m and the yaw to 0.01 rad (~0.006 m at 0.55 m); 3 cm lateral slack still proves the muzzle sits on the aim line.
  check('pistol: shoot event is a "bullet" {wp:"pistol"} at chest height 1.15, 0.55 m ahead of the shooter on the shot yaw', pSh.ok && !!pShEv && pShEv.wp === 'pistol' && pShEv.kind === 'bullet' && Number.isFinite(pShEv._sx) && Math.abs(pShEv.y - 1.15) < 0.02 && Math.abs(pShotDist - 0.55) < 0.025 && pShotLat < 0.03, { shoot: pShEv && { x: pShEv.x, y: pShEv.y, z: pShEv.z, yaw: pShEv.yaw, sx: pShEv._sx, sz: pShEv._sz }, dist: pShotDist, lateral: pShotLat });
  const pAtkSeen = await waitSeen(page, `(s) => s.state === 'attack' && s.kind === 'side' && s.wp === 'pistol' && s.rig === 'pistol'`, 1500);
  check('pistol: the rig holds the pistol during the swing', pAtkSeen);
  // A sparring brother standing in the muzzle lane can eat the bullet on the very tick it is fired:
  // the client then gets shoot + hit in one snapshot and never sees a proj entry. A starved server
  // tick advances up to 0.1 s of simulation (4 m of bullet travel), so a shot can also cover a good
  // part of its range in the first step. Accept either the bullet in flight in a snapshot (proj k=0) or
  // the shooter's bullet resolved right away (hit / shotEnd for wp pistol); the in-flight tracer draw
  // itself is asserted in the duel below. Never a rocket fx either way.
  const pProjSeen = await waitSeen(page, `(s) => s.projs === '0' && s.rockets === 0`, 1500);
  const pEvAll = await page.eval(`__t.ev()`);
  const pBulletDone = pEvAll.some((e) => e.wp === 'pistol' && ((e.type === 'hit' && e.attacker === selfIdA) || (e.type === 'shotEnd' && e.owner === selfIdA)));
  const pSeenAll = await page.eval(`__t.seen()`);
  check('pistol: the k=0 bullet is seen in flight in a snapshot or resolves straight off the muzzle on its firing tick; no rocket fx', (pProjSeen || pBulletDone) && !pSeenAll.some((s) => s.rockets > 0), { projSeen: pProjSeen, bulletDone: pBulletDone, ev: pEvAll.map((e) => e.type) });
  await waitIdle(page, 4000);
  const pSeen = await page.eval(`__t.seen()`);
  // TPS: the flintlock stays drawn while it still has rounds — the rig keeps holding it, not the sword.
  const pRig = await waitRig(page, 'pistol');
  const pEq = await page.eval(`(__t.self() && __t.self().eq) || ''`);
  check('pistol: only the bullet flew (never a rocket fx), the flintlock stays in hand with rounds left (2 of 3)', !pSeen.some((s) => s.rockets > 0) && pRig.ok && pEq === 'pistol', { rockets: pSeen.filter((s) => s.rockets > 0).length, rig: pRig.rig, eq: pEq });
  // Select-to-equip: pressing another tool's key (3) swaps straight across to it without firing.
  await page.eval(`(() => { __t.evClear(); __t.rec(); })()`);
  await page.press('Digit3', { holdMs: 45 });
  const bSwEq = await confirmEq('bazooka');
  const bSwRig = await waitRig(page, 'bazooka', 4000);
  const bSwEv = await page.eval(`__t.ev()`);
  const bSwAmmo = (await selfAmmo()).bazooka;
  check('sidearm swap: Digit3 while the flintlock is out draws the bazooka instead (eq bazooka, rig holds it, no shot, rocket still 1)', bSwEq && bSwRig.ok && bSwRig.rig.root === true && bSwAmmo === 1 && !bSwEv.some((e) => e.type === 'sidearm' || e.type === 'shoot'), { rig: bSwRig.rig, ammo: bSwAmmo, ev: bSwEv.map((e) => e.type) });
  // Pressing the drawn tool's key again holsters it: back to the katana, still without firing.
  await page.eval(`(() => { __t.evClear(); __t.rec(); })()`);
  await page.press('Digit3', { holdMs: 45 });
  const bHolEq = await confirmEq('');
  const bHolRig = await waitRig(page, 'sword', 4000);
  const bHolEv = await page.eval(`__t.ev()`);
  check('holster toggle: Digit3 again puts the bazooka away — sword back in hand (swordPivot visible), no shot, rocket still 1', bHolEq && bHolRig.ok && bHolRig.rig.sw === true && bHolRig.rig.root === false && (await selfAmmo()).bazooka === 1 && !bHolEv.some((e) => e.type === 'sidearm' || e.type === 'shoot'), { rig: bHolRig.rig, ev: bHolEv.map((e) => e.type) });

  // (3) Bazooka: slow rocket — proj k=1 + rocket fx in flight, a boom at the end of its run, one rocket per spawn.
  await use('bazooka');
  const bEv = await waitEv(page, `(e) => e.type === 'sidearm' && e.id === ${SELF} && e.wp === 'bazooka'`, 8000);
  const bSide = bEv.ev.find((e) => e.type === 'sidearm' && e.id === selfIdA && e.wp === 'bazooka');
  const bAmmo1 = (await selfAmmo()).bazooka;
  check('bazooka: Digit3 emits sidearm {id, wp:"bazooka"} and spends its only rocket (ammo.bazooka 1 → 0)', bEv.ok && !!bSide && bSide.wp === 'bazooka' && bSide.id === selfIdA && bAmmo1 === 0, { ev: bEv.ev, ammo: bAmmo1 });
  const bSh = await waitEv(page, `(e) => e.type === 'shoot' && e.owner === ${SELF} && e.kind === 'rocket'`, 8000);
  const bShEv = bSh.ev.find((e) => e.type === 'shoot' && e.owner === selfIdA && e.kind === 'rocket');
  check('bazooka: shoot event is a "rocket" {wp:"bazooka"} owned by the shooter', bSh.ok && !!bShEv && bShEv.wp === 'bazooka' && bShEv.kind === 'rocket' && bShEv.owner === selfIdA, bSh.ev);
  const bAtkSeen = await waitSeen(page, `(s) => s.state === 'attack' && s.kind === 'side' && s.wp === 'bazooka' && s.rig === 'bazooka'`, 2500);
  check('bazooka: the rig holds the bazooka during the swing', bAtkSeen);
  const bProjSeen = await waitSeen(page, `(s) => s.projs === '1' && s.rockets > 0 && s.tracers === 0`, 2500);
  // The page can trail this node helper on a slow renderer: also accept the client-side fx log (every
  // non-empty projectile snapshot the page applied, plus how many rockets / tracers the effects layer drew).
  // A starved server tick advances the simulation by up to 0.1 s (1.5 m of rocket) while wall time is
  // not clamped, so a rocket can also burst on the tick it is fired (something standing at the muzzle)
  // and never appear in flight: accept the shooter's boom (radius 3.1) as well. The in-flight rocket fx
  // itself is asserted in the duel below.
  let bFx = await page.eval(`__t.fxLog()`);
  let bBoomEarly = false;
  for (let i = 0; i < 14 && !(bFx.projs.some((s) => s === '1') && bFx.rockets > 0); i++) {
    const ev = await page.eval(`__t.ev()`);
    bBoomEarly = ev.some((e) => e.type === 'boom' && e.owner === selfIdA && e.r === 3.1);
    if (bBoomEarly) break;
    await sleep(75);
    bFx = await page.eval(`__t.fxLog()`);
  }
  // A flintlock bullet fired just before can still be in flight while the tube comes out, so a
  // k=0 snapshot in this window is not the bazooka's doing: what matters is that the k=1 rocket
  // was drawn as a rocket (acquireRocket) and that no tracer was ever acquired for a k=1 projectile.
  check('bazooka: snapshot carries proj k=1; a rocket fx is drawn, no tracer', (bProjSeen || (bFx.projs.some((s) => s === '1') && bFx.rockets > 0) || bBoomEarly) && !bFx.tracerKs.includes('1'), { projSeen: bProjSeen, fx: bFx, boomEarly: bBoomEarly });
  const bBoom = await waitEv(page, `(e) => e.type === 'boom' && e.owner === ${SELF}`, 5000);
  const bBoomEv = bBoom.ev.find((e) => e.type === 'boom' && e.owner === selfIdA);
  check('bazooka: the rocket ends in a boom of radius 3.1 owned by the shooter', bBoom.ok && !!bBoomEv && bBoomEv.r === 3.1 && bBoomEv.owner === selfIdA, bBoom.ev);
  await waitIdle(page, 4000);
  const bUi = await waitSide('bazooka', (u) => u.chipCool === true && u.abEmpty === true && u.abActive === false && u.chipActive === false, 3000);
  check('bazooka: the spent tube shows 0 on slot + chip and greys both out', bUi.cool === '0' && bUi.chipText === '0' && bUi.chipCool === true && bUi.abEmpty === true && bUi.abActive === false && bUi.chipActive === false, bUi);
  const bRig = await waitRig(page, 'sword');
  check('bazooka: sword is back in hand once the smoke clears', bRig.ok, bRig.rig);
  // No floating combat text anywhere in training so far: the HUD carries every cue.
  const flTraining = await page.eval(`__t.floats().map((f) => f.text)`);
  check('sidearms in training: no floating combat text for any draw, shot or blast', flTraining.length === 0, flTraining);
  await page.screenshot('13-trick-training');

  // Leave training: HUD MENU -> pause card -> Leave to menu. The lobby feed survives leaving the room.
  await page.click('#hud-leave');
  await page.waitFor(`__t.pause()`, { timeout: 3000 });
  await page.click('#btn-leave');
  await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`, { timeout: 5000 });
  await waitMenuClear(page);
  const back0 = await page.eval(`({ mode: __ashen.game.mode, entities: __ashen.game.entities.size, armory: __t.text('armory-state'), offline: document.getElementById('armory').classList.contains('offline') })`);
  check('training left cleanly; menu restored with the Armory still live (Katana + all sidearms)', back0.mode === 'menu' && back0.entities === 0 && back0.armory === 'Katana + all sidearms' && !back0.offline, back0);

  // ══ Part C — duel vs one raw WS helper (Kagemusha), who guards/deflects/dodges off his snapshots ══
  section('Sidearms in a duel: flintlock deflect/block/hit, mallet deflect/block, bazooka block/deflect/dodged');
  // Kagemusha times his guards inside a 0.19 s deflect window off his snapshots. On a machine without a
  // GPU the software renderer pegs every core at ~1.5 FPS, which can starve the helper or the server
  // tick for longer than that window and turn a deflect into a clean hit. Pause WebGL drawing for this
  // part (the sim, HUD, effects and snapshots keep stepping); the two screenshots draw a real frame.
  await page.eval(`__ashen.game.skipRender = true; void 0`);
  const renderShot = async (name) => {
    const before = await page.eval(`(() => { const r = __ashen.game.renderer; if (!r.__smokeFrames) { r.__smokeFrames = 0; const orig = r.render.bind(r); r.render = (...a) => { r.__smokeFrames++; return orig(...a); }; } return r.__smokeFrames; })()`);
    await page.eval(`__ashen.game.skipRender = false; void 0`);
    await page.waitFor(`__ashen.game.renderer.__smokeFrames > ${before}`, { timeout: 30000, label: `frame drawn for ${name}` }).catch(() => {});
    await sleep(120);
    await page.screenshot(name);
    await page.eval(`__ashen.game.skipRender = true; void 0`);
  };
  const kage = new Helper(WS_URL);
  try {
    await startSceneLog(page);
    await enterModeCard(page, 'duel', `__t.shown('hud') && __ashen.game.entities.size >= 2 && !!__t.self()`);
    const [cd1] = await waitScene(page,
      "s.modeText === 'DUEL OF BLADES' && s.phase === 'countdown' && s.cards.length === 2 && s.banner.on && ['DUEL IN 1', 'DUEL IN 2', 'DUEL IN 3'].indexOf(s.banner.kicker || '') !== -1 && (s.banner.sub || '').startsWith('Ronin')",
      15000, 'tricks duel 1 countdown');
    const foeName = (cd1.banner.sub || '').split(/\s+vs\s+/i)[1]?.trim() || '';
    const d1Objective = ('RONIN VS ' + foeName).trim().toUpperCase();
    await armDuelKo(page, 'foe', d1Objective); // the page throws the bot as soon as the duel is live

    await kage.connect('Kagemusha', 'duel');
    await waitScene(page, `s.modeText === 'DUEL OF BLADES' && s.phase === 'live' && s.spec === 0 && s.objective === ${JSON.stringify(d1Objective)}`, 30000, 'tricks duel 1 live');
    await waitScene(page, "s.modeText === 'DUEL OF BLADES' && s.phase === 'countdown' && s.spec === 0 && s.objective === 'RONIN VS KAGEMUSHA' && s.cards.length === 2 && s.cards[1].includes('Kagemusha')", 30000, 'tricks duel 2 countdown');
    await waitScene(page, "s.modeText === 'DUEL OF BLADES' && s.phase === 'live' && s.spec === 0 && s.objective === 'RONIN VS KAGEMUSHA' && s.wins === 1", 15000, 'tricks duel 2 live');
    const pageId = await page.eval(`__ashen.game.selfId`);
    const foeId = kage.id;
    check('duel set up: Ronin (champion, 1 win) vs Kagemusha (helper) is live', !!pageId && !!foeId && foeId !== pageId && (await page.eval(`__t.self().spec === 0 && __t.self().wins === 1 && __t.phase() === 'live'`)), { pageId, foeId });
    const pageArs = await page.eval(`(() => { const r = __t.room(); return r ? r.arsenal : null; })()`);
    const foeArs = kage.snap && kage.snap.room ? kage.snap.room.arsenal : null;
    check('duel: both fighters see the same lobby armory (all three sidearms)', same(pageArs, ALL3) && same(foeArs, ALL3), { page: pageArs, foe: foeArs });

    const hme = () => kage.me();
    const hP = (id) => (kage.snap ? kage.snap.players.find((p) => p.id === id) : null);
    const gap = () => { const a = hP(pageId), b = hme(); return a && b ? Math.hypot(a.x - b.x, a.z - b.z) : -1; };
    const pagePos = async () => {
      for (let i = 0; i < 20; i++) {
        const r = await page.eval(`(() => { const p = __t.self(); return p ? { x: p.x, z: p.z, hp: p.hp, post: p.post, state: p.state, sd: p.sd, yaw: p.yaw, c: p.c || {}, ammo: p.ammo || {} } : null; })()`);
        if (r) return r;
        await sleep(60);
      }
      return null;
    };
    // The helper often sees an event a beat before the page has processed that snapshot (the browser
    // is the slow side on a software renderer). Wait for the rebound posture to reach the page
    // instead of reading it after a fixed sleep, which can catch the previous snapshot (posture 0).
    const pageWhen = async (pred, timeout = 2500) => {
      const t0 = Date.now();
      let p = null;
      while (Date.now() - t0 < timeout) {
        p = await pagePos();
        if (p && pred(p)) return p;
        await sleep(60);
      }
      return p;
    };
    // The page trails the helper when the software renderer is busy (it can fall seconds behind its
    // own snapshot stream while the helper's node socket keeps up), so page-side assertions poll for
    // the event / state instead of reading it at a fixed instant.
    const pageEvWhen = async (pred, timeout = 9000) => {
      const t0 = Date.now();
      let ev = [];
      while (Date.now() - t0 < timeout) {
        ev = await page.eval(`__t.ev()`);
        if (pred(ev)) return ev;
        await sleep(50);
      }
      return ev;
    };
    // The page's own fighter is in a 'hit' state with the given stagger duration (0.6 s deflect recoil) and
    // full vitality, seen either in its 20 ms recorder, in the snapshot it last applied, or in the
    // helper's trace of the very same snapshot stream (the page's recorder can miss a short window
    // while the browser main thread is busy; the helper's node socket keeps up). Reset kage.trace = []
    // before the action under test so only that action's snapshots count.
    const pageHitWhen = async (sd, timeout = 9000) => {
      const t0 = Date.now();
      let r = null;
      while (Date.now() - t0 < timeout) {
        const tr = (kage.trace || []).some((s) => s.p.some((q) => q.id === pageId && q.state === 'hit' && Math.abs(q.sd - sd) < 0.006 && q.hp === 100));
        r = await page.eval(`(() => { const p = __t.self(); const seen = __t.seen(); return { seen: seen.some((s) => s.state === 'hit' && s.sd === ${sd} && s.hp === 100), now: p.state === 'hit' && p.sd === ${sd} && p.hp === 100, state: p.state, sd: p.sd, hp: p.hp, rec: seen.map((s) => s.state + ':' + s.sd + ':' + s.hp).filter((v, i, a) => a.indexOf(v) === i).slice(0, 24) }; })()`);
        if (r.seen || r.now || tr) return Object.assign({}, r, { trace: tr });
        await sleep(40);
      }
      return Object.assign({}, r || {}, { trace: false });
    };
    // Peak posture (and the vitality at that instant) the page's fighter is reported with after the
    // current action: the highest value in the helper's trace of the snapshot stream or in the page's
    // own 20 ms recorder, whichever sees the rebound first. The page's client can stall for seconds on
    // a software renderer (posture decays 13/s once it has sat for 1.35 s), so polling the live entity
    // alone can miss the peak; the trace starts at the action (kage.trace = [] / use() resets __rec).
    const pagePostPeak = async (minPost, timeout = 9000) => {
      const t0 = Date.now();
      let peak = 0, hp = null, src = '';
      while (Date.now() - t0 < timeout) {
        for (const s of kage.trace || []) {
          const q = s.p.find((x) => x.id === pageId);
          if (q && q.post > peak) { peak = q.post; hp = q.hp; src = 'trace'; }
        }
        const rec = await page.eval(`(() => { const seen = __t.seen(); const p = __t.self(); let pk = p ? p.post : 0; for (const s of seen) if (s.post > pk) pk = s.post; return { peak: pk, hp: p ? p.hp : null }; })()`).catch(() => null);
        if (rec && rec.peak > peak) { peak = rec.peak; hp = rec.hp; src = 'page'; }
        if (peak >= minPost) break;
        await sleep(60);
      }
      return { peak: Math.round(peak * 100) / 100, hp, src };
    };
    const hInput = (x, z, sprint) => kage.send({ type: 'input', x, z, sprint: !!sprint, aimYaw: 0 });
    const hStop = () => hInput(0, 0, false);
    const hWait = async (pred, timeout = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) { const me = hme(), pa = hP(pageId); if (me && pa && pred(me, pa)) return true; await sleep(20); }
      return false;
    };
    // Calm gate: live round, both fighters idle on the ground, no guard, no spawn protection, empty air,
    // and both postures settled near zero — the cases read absolute +posture deltas, and posture decays
    // 13/s once it has been left alone for 1.35 s, so a leftover bar would be eaten during the wind-up.
    // The 25 s cap is slack for a starved server tick (posture regen 12/s can run at half rate while
    // something else hogs the CPU); on a healthy tick the gate returns in a couple of seconds.
    const calm = async ({ face = false, timeout = 25000 } = {}) => {
      const t0 = Date.now();
      let last = null;
      while (Date.now() - t0 < timeout) {
        const ps = await page.eval(`(() => { const p = __t.self(); const r = __t.room(); return p && r ? { state: p.state, y: p.y, inv: p.inv, post: p.post, hp: p.hp, dead: p.dead, projs: r.projs.length, phase: r.phase } : null; })()`);
        const me = hme();
        last = { page: ps && { state: ps.state, inv: ps.inv, post: ps.post, hp: ps.hp, phase: ps.phase }, foe: me && { state: me.state, guard: me.guard, inv: me.inv, post: me.post, hp: me.hp, yaw: me.yaw, dead: me.dead } };
        if (ps && me && ps.phase === 'live' && ps.state === 'idle' && me.state === 'idle' && me.guard === 0 && ps.inv === 0 && me.inv === 0 && ps.dead === 0 && me.dead === 0 && ps.y < 0.05 && ps.projs === 0 && me.post < 0.15 && ps.post < 0.15 && (!face || angDiff(me.yaw, 0) < 0.2)) return { ok: true, ...last };
        await sleep(40);
      }
      return { ok: false, ...last };
    };

    // ── Round 1: both at their spawns 9.2 m apart; Kagemusha stands still and reacts off his snapshots.
    // 1) Flintlock vs a timed guard: the helper watches the bullet in flight (proj k=0) and raises guard
    //    when it is ~0.1 s out — inside the 0.19 s deflect window, so the shot is deflected. A starved
    //    server tick (simulation clamped to 0.1 s, deflect windows on the wall clock) can let the guard
    //    age out before the bullet's tick lands, turning the deflect into a clean hit or an ordinary
    //    block. Timing is the only thing under test, so a missed attempt is retried (max 3: each missed
    //    shot costs Kagemusha at most 20 of 100 vitality, so he is still at 40+ for the clean-hit kill
    //    below, which then needs one shot fewer — the kill check only asks for the pistol kill event).
    let g1 = null, pre1 = null, guard1 = null, guardEvT = 0, hitAtT = 0, projSeen = 0, def1 = null, foeAfter1 = null, pg1 = null;
    for (let attempt = 0; attempt < 3 && !def1; attempt++) {
      if (attempt > 0) await waitIdle(page, 4000);
      g1 = await calm({ face: true });
      pre1 = { hp: hme().hp, post: hme().post, pagePost: (await pagePos()).post };
      kage.events.length = 0;
      kage.trace = [];
      guard1 = null; guardEvT = 0; hitAtT = 0; projSeen = 0;
      kage.onSnap = (m) => {
        if (m.events) {
          for (const e of m.events) {
            if (!guardEvT && e.type === 'guard' && e.id === foeId) guardEvT = m.t;
            if (!hitAtT && e.attacker === pageId && e.defender === foeId && (e.type === 'deflect' || e.type === 'block')) hitAtT = m.t;
          }
        }
        if (guard1 !== null) return;
        const me = m.players && m.players.find((p) => p.id === foeId);
        if (!me) return;
        const pr = ((m.room && m.room.projs) || []).find((x) => x.o === pageId && x.k === 0);
        if (!pr) return;
        projSeen++;
        const along = (me.x - pr.x) * Math.sin(pr.yaw) + (me.z - pr.z) * Math.cos(pr.yaw);
        if ((along - 0.7) / 90 <= 0.13) { guard1 = along; kage.send({ type: 'act', act: 'guard', aimYaw: 0 }); }
      };
      await use('pistol');
      def1 = await waitHelperEv(kage, (e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId, 3500);
      await sleep(110);
      foeAfter1 = hme();
      if (def1) pg1 = await pagePostPeak(15);
      kage.send({ type: 'act', act: 'unguard' });
      kage.onSnap = null; // a stale trigger must not raise guard after the shot is over
    }
    check('flintlock deflect: deflect event {attacker page, defender Kagemusha, wp:"pistol", heavy:false} off a timed guard', g1.ok && !!def1 && def1.wp === 'pistol' && def1.heavy === false && guard1 !== null, { gate: g1, def: def1, guardAtAlong: guard1, projSeen, guardToHit: guardEvT && hitAtT ? +(hitAtT - guardEvT).toFixed(3) : null, guardEvT, hitAtT });
    check('flintlock deflect: a perfect deflect costs the defender no posture (Kagemusha stays at his pre-deflect posture), hp untouched, still idle with guard up', !!foeAfter1 && foeAfter1.hp === pre1.hp && foeAfter1.post <= pre1.post + 0.05 && Math.abs(foeAfter1.post - pre1.post) < 0.35 && foeAfter1.state === 'idle', { before: pre1, after: foeAfter1 && { hp: foeAfter1.hp, post: foeAfter1.post, state: foeAfter1.state } });
    check('flintlock deflect: 72% of 30 posture (21.6) rebounds onto the shooter; page hp 100', !!pg1 && Math.abs((pg1.peak - pre1.pagePost) - 21.6) < 0.8 && pg1.hp === 100, { before: pre1.pagePost, seen: pg1 });
    const stag1 = await pageHitWhen(0.6);
    check('flintlock deflect: the shooter is staggered (0.6 s hit state), unhurt', !!stag1 && (stag1.seen || stag1.now || stag1.trace), stag1);
    const ev1 = await pageEvWhen((ev) => ev.some((e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId));
    const fl1 = await page.eval(`__t.floats().map((f) => f.text)`);
    check('flintlock deflect: the deflect {wp:"pistol"} reaches the client, no block/hit on Kagemusha, no floating text', ev1.some((e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId && e.wp === 'pistol') && !ev1.some((e) => (e.type === 'block' || e.type === 'hit') && (e.defender === foeId || e.victim === foeId)) && fl1.length === 0, { floats: fl1, ev: ev1.map((e) => e.type) });
    const fx1 = await page.eval(`__t.fxLog()`);
    check('flintlock deflect: the bullet flies 9 m as a k=0 tracer (bullet snapshots applied, never a rocket)', fx1.projs.some((s) => s === '0') && !fx1.projs.some((s) => s === '1') && fx1.rockets === 0, { fx: fx1 });

    // 2) Flintlock vs an instant guard: the helper guards as soon as the flintlock comes out (0.6 s
    //    before the shot lands), so the guard is ordinary — CLANG!, no chip damage, 82% posture.
    const g2 = await calm({ face: true });
    const pre2 = { hp: hme().hp, post: hme().post };
    kage.events.length = 0;
    kage.onSnap = (m) => {
      if (!m.events) return;
      if (m.events.some((e) => e.type === 'sidearm' && e.id === pageId && e.wp === 'pistol')) { kage.onSnap = null; kage.send({ type: 'act', act: 'guard', aimYaw: 0 }); }
    };
    await use('pistol');
    const blk2 = await waitHelperEv(kage, (e) => e.type === 'block' && e.attacker === pageId && e.defender === foeId, 3500);
    await sleep(110);
    const foeAfter2 = hme();
    kage.send({ type: 'act', act: 'unguard' });
    const ev2 = await pageEvWhen((ev) => ev.some((e) => e.type === 'block' && e.attacker === pageId && e.defender === foeId));
    const fl2 = await page.eval(`__t.floats().map((f) => f.text)`);
    check('flintlock block: block event {wp:"pistol", heavy:false} and no deflect', g2.ok && !!blk2 && blk2.wp === 'pistol' && blk2.heavy === false && !ev2.some((e) => e.type === 'deflect' && e.attacker === pageId), { gate: g2, block: blk2, ev: ev2.map((e) => e.type) });
    check('flintlock block: a blocked bullet does no chip (hp unchanged), 82% posture (+24.6), not broken', !!foeAfter2 && foeAfter2.hp === pre2.hp && Math.abs((foeAfter2.post - pre2.post) - 24.6) < 0.35 && foeAfter2.state === 'idle', { before: pre2, after: foeAfter2 && { hp: foeAfter2.hp, post: foeAfter2.post, state: foeAfter2.state } });
    check('flintlock block: an ordinary block event reaches the client, no deflect, no floating text', ev2.some((e) => e.type === 'block' && e.defender === foeId) && fl2.length === 0, { floats: fl2, ev: ev2.map((e) => e.type) });

    // 3) Flintlock vs no guard: a clean shot takes 20 vitality (a fifth of the full 100 bar) — five clean
    //    shots drop Kagemusha, the last one is reported as a pistol kill on the feed. No floating text.
    const g3 = await calm({ face: true });
    const pre3 = { hp: hme().hp, post: hme().post };
    kage.events.length = 0;
    kage.onSnap = null;
    await use('pistol');
    const sh3 = await waitHelperEv(kage, (e) => e.type === 'shoot' && e.owner === pageId && e.kind === 'bullet', 3000);
    const hit3 = await waitHelperEv(kage, (e) => e.type === 'hit' && e.attacker === pageId && e.victim === foeId, 2000);
    const ev3 = await page.eval(`__t.ev()`);
    const fl3 = await page.eval(`__t.floats().map((f) => f.text)`);
    check('flintlock clean hit: guard down, calm gate holds; shoot and hit arrive on the unguarded foe, no kill yet', g3.ok && !!pre3 && !!sh3 && !!hit3 && !kage.events.some((e) => e.type === 'kill' && e.victimId === foeId), { gate: g3, shoot: !!sh3, hit: hit3 });
    check('flintlock clean hit: hit {wp:"pistol", heavy:false, amount:20} — a fifth of a full vitality bar', !!hit3 && hit3.wp === 'pistol' && hit3.heavy === false && Math.abs(hit3.amount - 20) < 0.01, hit3);
    check('flintlock clean hit: no block/deflect/boom and no floating combat text', fl3.length === 0 && !ev3.some((e) => ['block', 'deflect', 'boom'].includes(e.type)), { floats: fl3, ev: ev3.map((e) => e.type) });
    // Four more clean shots (the test hook refills the flintlock before each draw): 20 × 5 = 100.
    for (let i = 0; i < 4 && !kage.events.some((e) => e.type === 'kill' && e.victimId === foeId); i++) {
      const since = kage.events.length;
      await use('pistol');
      const hi = await waitHelperEv(kage, (e) => e.type === 'hit' && e.attacker === pageId && e.victim === foeId, 3000, since);
      if (!hi) break;
    }
    const kill3 = await waitHelperEv(kage, (e) => e.type === 'kill' && e.killerId === pageId && e.victimId === foeId, 2500);
    const ev3b = await page.eval(`__t.ev()`);
    const fl3b = await page.eval(`__t.floats().map((f) => f.text)`);
    check('flintlock clean hit: the fifth clean shot (5 × 20) drops Kagemusha — kill cause "pistol"', !!kill3 && kill3.cause === 'pistol' && kill3.killerId === pageId && kill3.victimId === foeId, kill3);
    check('flintlock kill: no floating combat text anywhere in the exchange', fl3b.length === 0, { floats: fl3b, ev: ev3b.map((e) => e.type) });
    const feed3 = await page.eval(`__t.feed()`);
    check('flintlock kill: feed reads Ronin · FLINTLOCK · Kagemusha', feed3.some((l) => l.includes('FLINTLOCK') && l.includes('Ronin') && l.includes('Kagemusha')), feed3);
    // Anchor the next-round wait on the clock BEFORE the screenshot: drawing one frame on a software
    // renderer can take longer than the 5 s round end + 3 s countdown, so a timestamp taken after the
    // screenshot would be newer than the round-2 live scene it is meant to find.
    const afterKillAt = Date.now();
    await renderShot('14-trick-duel-pistol');

    // Wait out the round end (5 s) + countdown (3 s) into round 2: the winner stays, spawns reset.
    await waitScene(page, `s.modeText === 'DUEL OF BLADES' && s.phase === 'live' && s.spec === 0 && s.objective === 'RONIN VS KAGEMUSHA' && s.wins === 2 && s.at >= ${afterKillAt}`, 30000, 'tricks duel 2 live (after flintlock kill)');

    // ── Round 2: spawns reset (page 0,4.6 champion / Kagemusha 0,-4.6 challenger), magazines refilled and
    //    posture cleared. The mallet needs melee range, so Kagemusha runs in first.
    kage.onSnap = null;
    kage.events.length = 0;
    // The server clamps each tick to 0.1 s of simulation, so a starved tick runs in slow motion: the
    // helper can need well over 6 s of wall time to cross the 6 m to mallet reach. hWait returns as
    // soon as the gap closes, so a generous cap costs nothing on a healthy tick.
    hInput(0, 1, true);
    const closed = await hWait((me, pa) => Math.hypot(pa.x - me.x, pa.z - me.z) <= 3.1, 15000);
    hStop();
    await sleep(150);
    const g4 = await calm({ face: true });
    const round2 = await pagePos();
    check('duel round 2: Kagemusha walks into mallet range (<= 3.1 m), both calm and facing; magazines refilled (2 / 3 / 1)', closed && g4.ok && gap() <= 3.4 && same(round2.ammo, FULL_AMMO), { gate: g4, closed, gap: gap(), ammo: round2.ammo });

    // 4) Mallet vs a late guard: perfect deflect. The helper reads the attacker's action clock (st)
    //    from its snapshots and raises guard once st >= 0.44 — inside the 0.19 s window before the
    //    0.55 s hit. A 0.2 s server tick hitch can swallow that whole window (snapshots jump from
    //    ~0.39 to ~0.65, already past the hit), or let the guard age out before the hit tick lands.
    //    Timing is the only thing under test here, so a clean hit / ordinary block is retried: walk
    //    back into range, let posture settle, clear the mallet cooldown and swing again (max 2 — a
    //    third landed hit would kill Kagemusha at 100 hp and roll the round over, invalidating the
    //    ordinary-block case below). The guard trigger sits at st >= 0.37: snapshot st lags the
    //    server clock, so the act lands shortly before the 0.35 s window edge (hit at 0.55 - 0.2).
    let def4 = null, guard4 = null, pre4 = null, foeAfter4 = null, pg4 = null;
    for (let attempt = 0; attempt < 2 && !def4; attempt++) {
      if (attempt > 0) {
        // A missed attempt still spent the swing: clear the mallet cooldown so the retry can swing
        // again, and let the page's swing recover before pressing.
        await waitIdle(page, 4000);
        await page.eval(`__t.dbg('cool', { wp: 'mallet' })`);
        hInput(0, 1, true);
        await hWait((me, pa) => Math.hypot(pa.x - me.x, pa.z - me.z) <= 3.0, 12000);
        hStop();
        await sleep(150);
        await calm({ face: true });
      }
      pre4 = { foeHp: hme().hp, foePost: hme().post, pagePost: round2.post };
      kage.events.length = 0;
      kage.trace = [];
      guard4 = null;
      kage.onSnap = (m) => {
        const pa = m.players && m.players.find((p) => p.id === pageId);
        if (!pa || pa.state !== 'attack' || pa.kind !== 'side' || pa.wp !== 'mallet') return;
        // guard lands inside the 0.2 s deflect window before the 0.55 s hit (0.35..0.55 s server clock)
        if (pa.st >= 0.37) { guard4 = pa.st; kage.onSnap = null; kage.send({ type: 'act', act: 'guard', aimYaw: 0 }); }
      };
      await use('mallet');
      def4 = await waitHelperEv(kage, (e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId, 3500);
      await sleep(120);
      foeAfter4 = hme();
      if (def4) pg4 = await pagePostPeak(45);
      kage.send({ type: 'act', act: 'unguard' });
      kage.onSnap = null; // a stale trigger must not raise guard after the swing is over
    }
    check('mallet deflect: deflect event {attacker page, defender Kagemusha, heavy:true, wp:"mallet"}', !!def4 && def4.heavy === true && def4.wp === 'mallet' && guard4 !== null, { def: def4, guardAtSt: guard4 });
    check('mallet deflect: a perfect deflect costs the defender no posture (Kagemusha stays at his pre-deflect posture), unhurt, guard still up', !!foeAfter4 && foeAfter4.hp === pre4.foeHp && foeAfter4.post <= pre4.foePost + 0.05 && Math.abs(foeAfter4.post - pre4.foePost) < 0.35 && foeAfter4.state === 'idle', { before: pre4, after: foeAfter4 && { hp: foeAfter4.hp, post: foeAfter4.post, state: foeAfter4.state } });
    check('mallet deflect: 105% posture (63) rebounds onto the page', !!pg4 && pg4.peak >= 59 && pg4.peak <= 67 && pg4.hp === 100, pg4);
    const stag4 = await pageHitWhen(0.6);
    check('mallet deflect: the heavy swing staggers the attacker (0.6 s hit state, page unhurt)', !!stag4 && (stag4.seen || stag4.now || stag4.trace), stag4);
    // On a starved browser the page can trail the helper by many seconds, so the verdict leans on the
    // helper's own ordered event stream (the authoritative snapshot the server sent) for "nothing
    // landed on Kagemusha"; the page's copy is polled for the client-side half (received + no floats).
    const ev4 = await pageEvWhen((ev) => ev.some((e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId), 16000);
    const fl4 = await page.eval(`__t.floats().map((f) => f.text)`);
    const hEv4 = kage.events.slice();
    const hDef4 = hEv4.some((e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId && e.wp === 'mallet');
    const hLanded4 = hEv4.some((e) => (e.type === 'block' || e.type === 'hit') && (e.defender === foeId || e.victim === foeId));
    // A superseded attempt can deliver its own hit events to the page late (the page trails the helper on
    // a slow renderer), after the retry's evClear — so only the events from the deflected swing onwards
    // (the last mallet sidearm) count for the "nothing landed on Kagemusha" rule.
    const last4 = ev4.map((e) => e.type === 'sidearm' && e.wp === 'mallet').lastIndexOf(true);
    const since4 = last4 >= 0 ? ev4.slice(last4) : ev4;
    const pDef4 = since4.some((e) => e.type === 'deflect' && e.defender === foeId && e.wp === 'mallet');
    check('mallet deflect: the deflect event reaches the client, no block/hit on Kagemusha, no floating text', (pDef4 || hDef4) && !hLanded4 && fl4.length === 0, { floats: fl4, ev: ev4.map((e) => e.type), since: since4.map((e) => e.type), helperDef: hDef4, pageDef: pDef4, helperLanded: hLanded4, lastMalletSidearm: last4 });

    // ── Your own posture bar: top centre, visible only while posture is above zero. The deflect above
    //    just rebounded 63 posture onto the page (it holds ~1.35 s before draining), so the bar must be
    //    on screen right now: centred horizontally, in the top band, bar-width sane, no kill-feed overlap.
    const readPostBar = () => page.eval(`(() => {
      const p = __t.self(); const el = document.getElementById('posture-center'); const r = el.getBoundingClientRect();
      const hud = document.getElementById('hud'); const cs = getComputedStyle(el);
      const feed = document.getElementById('kill-feed').getBoundingClientRect();
      return { post: p ? p.post : 0, hidden: el.hidden, has: hud.classList.contains('has-posture'), display: cs.display,
        shown: !el.hidden && cs.display !== 'none' && !hud.hidden,
        cx: Math.round(r.left + r.width / 2), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width),
        vw: window.innerWidth, vh: window.innerHeight, num: __t.text('post-num'), fill: document.getElementById('post-fill').style.width,
        high: el.classList.contains('high'), label: el.querySelector('.bar-label') ? getComputedStyle(el.querySelector('.bar-label')).width : null,
        feedClear: feed.top >= r.bottom - 1 || feed.height === 0 };
    })()`);
    let postBar = null;
    for (const t0 = Date.now(); Date.now() - t0 < 1500; ) { postBar = await readPostBar(); if (postBar.post > 5 && postBar.shown) break; await sleep(40); }
    check('posture bar: appears at the top centre while your posture is above zero (centred, top band, label shown, value matches)',
      !!postBar && postBar.post > 5 && postBar.shown && postBar.has && Math.abs(postBar.cx - postBar.vw / 2) <= 2 && postBar.top >= 0 && postBar.top < postBar.vh * 0.22 && postBar.w >= 180 && postBar.w <= 360 && parseFloat(postBar.label) > 10 && Number(postBar.num) >= 1 && Number(postBar.num) <= 100 && postBar.fill.endsWith('%') && Math.abs(parseFloat(postBar.fill) - Math.min(100, postBar.post)) < 12 && postBar.feedClear, postBar);
    // Once it has drained back to zero the bar disappears again and the HUD drops has-posture.
    const drained = await page.waitFor(`(() => { const p = __t.self(); return !p || p.post <= 0.5; })()`, { timeout: 12000, label: 'posture drains back to zero' }).then(() => true).catch(() => false);
    const hidAgain = await page.waitFor(`(() => { const el = document.getElementById('posture-center'); return el.hidden && getComputedStyle(el).display === 'none' && !document.getElementById('hud').classList.contains('has-posture'); })()`, { timeout: 2000, label: 'posture bar hides at zero' }).then(() => true).catch(() => false);
    const postEnd = await readPostBar();
    check('posture bar: hides again once posture has drained back to zero', drained && hidAgain && !postEnd.shown && !postEnd.has, { drained, hidAgain, post: postEnd.post, postBar: postEnd });

    // 5) Mallet vs an instant guard: ordinary block — no chip (the guard soaks the whole blow), 82% posture (60 * 0.82 = 49.2).
    //    The blocked heavy blow drives the guard into a 0.30 s stagger (state hit, hk 'guard', guard flag still up);
    //    the held guard resumes once that stagger ends.
    const g5 = await calm({ face: true });
    const pre5 = { hp: hme().hp, post: hme().post };
    kage.events.length = 0;
    kage.onSnap = (m) => {
      if (!m.events) return;
      if (m.events.some((e) => e.type === 'sidearm' && e.id === pageId && e.wp === 'mallet')) { kage.onSnap = null; kage.send({ type: 'act', act: 'guard', aimYaw: 0 }); }
    };
    await use('mallet');
    const blk5 = await waitHelperEv(kage, (e) => e.type === 'block' && e.attacker === pageId && e.defender === foeId, 3500);
    await sleep(110);
    const foeAfter5 = hme();
    // wait out the guard stagger: the held guard resumes (idle again, guard still up, never broken)
    const resumed5 = await hWait((me) => me.state === 'idle' && me.guard === 1, 2500);
    kage.send({ type: 'act', act: 'unguard' });
    const ev5 = await pageEvWhen((ev) => ev.some((e) => e.type === 'block' && e.attacker === pageId && e.defender === foeId), 16000);
    const fl5 = await page.eval(`__t.floats().map((f) => f.text)`);
    // kage.events was cleared right before this swing, so any deflect in it belongs to this block test;
    // the page's own copy may still be delivering the previous step's deflect, so it is not used here.
    const hDef5 = kage.events.some((e) => e.type === 'deflect' && e.attacker === pageId);
    check('mallet block: calm gate, then block event {attacker page, defender Kagemusha, heavy:true, wp:"mallet"}', g5.ok && !!blk5 && blk5.wp === 'mallet' && blk5.heavy === true && blk5.attacker === pageId && blk5.defender === foeId, { gate: g5, block: blk5 });
    check('mallet block: no deflect; no chip (hp unchanged) and 82% posture (+49.2); the blocked heavy blow puts the guard into its stagger (hk "guard", guard still up) and the held guard resumes', !hDef5 && !!foeAfter5 && foeAfter5.hp === pre5.hp && Math.abs((foeAfter5.post - pre5.post) - 49.2) < 0.35 && (foeAfter5.state === 'idle' || (foeAfter5.state === 'hit' && foeAfter5.hk === 'guard')) && foeAfter5.guard === 1 && foeAfter5.post < 100 && resumed5, { before: pre5, after: foeAfter5 && { hp: foeAfter5.hp, post: foeAfter5.post, state: foeAfter5.state, hk: foeAfter5.hk, guard: foeAfter5.guard }, resumed5, helperEv: kage.events.map((e) => e.type), ev: ev5.map((e) => e.type) });
    check('mallet block: the block event reaches the client, no floating text', ev5.some((e) => e.type === 'block' && e.defender === foeId) && fl5.length === 0, { floats: fl5, ev: ev5.map((e) => e.type) });

    // Make room: Kagemusha backs off to rocket range, then turns to face the page again (movement sets yaw).
    hInput(0, -1, true);
    const backed = await hWait((me, pa) => Math.hypot(pa.x - me.x, pa.z - me.z) >= 9.2, 15000);
    hInput(0, 1, true);
    const faced = await hWait((me, pa) => Math.hypot(pa.x - me.x, pa.z - me.z) <= 8.7 && angDiff(me.yaw, 0) < 0.15, 8000);
    hStop();
    await sleep(120);
    check('duel: Kagemusha backs off to rocket range (>= 9.2 m) and turns to face the page', backed && faced && gap() <= 9.0, { backed, faced, gap: gap(), yaw: hme() && hme().yaw });


    // 6) Bazooka vs a steady guard (not a perfect deflect): the rocket is BLOCKED but not soaked —
    //    25 vitality burns through (block event chip 25), 75% posture (100 * 0.75 = 75), CLANG!, the
    //    guard rocks for GUARD_STAGGER and the blast shoves the guard back 0.45 m along the rocket line.
    const g6 = await calm({ face: true });
    const pre6 = { hp: hme().hp, post: hme().post, x: hme().x, z: hme().z };
    kage.events.length = 0;
    kage.onSnap = (m) => {
      if (!m.events) return;
      if (m.events.some((e) => e.type === 'sidearm' && e.id === pageId && e.wp === 'bazooka')) { kage.onSnap = null; kage.send({ type: 'act', act: 'guard', aimYaw: 0 }); }
    };
    await use('bazooka');
    const boom6 = await waitHelperEv(kage, (e) => e.type === 'boom' && e.owner === pageId, 5000);
    const blk6 = await waitHelperEv(kage, (e) => e.type === 'block' && e.attacker === pageId && e.defender === foeId, 1500);
    await sleep(110);
    const foeAfter6 = hme();
    // the blocked rocket also drives the guard into its 0.30 s stagger; the held guard resumes after
    const resumed6 = await hWait((me) => me.state === 'idle' && me.guard === 1, 2500);
    kage.send({ type: 'act', act: 'unguard' });
    const ev6 = await pageEvWhen((ev) => ev.some((e) => e.type === 'block' && e.attacker === pageId && e.defender === foeId));
    const fl6 = await page.eval("__t.floats().map((f) => f.text)");
    const seen6 = await page.eval("__t.seen()");
    const fx6 = await page.eval("__t.fxLog()");
    check('bazooka vs guarded: rocket fires and bursts on Kagemusha with radius 3.1, absorbed by the block', g6.ok && !!boom6 && boom6.r === 3.1 && !!blk6, { gate: g6, boom: boom6, block: blk6, shoot: ev6.find((e) => e.type === 'shoot' && e.wp === 'bazooka'), foeAt: pre6, pageAt: await pagePos() });
    check('bazooka vs guarded: block {wp:"bazooka", heavy:true}; no deflect/hit for Kagemusha', !!blk6 && blk6.wp === 'bazooka' && blk6.heavy === true && !ev6.some((e) => (e.type === 'deflect' && e.defender === foeId) || (e.type === 'hit' && e.victim === foeId)), { block: blk6, ev: ev6.map((e) => e.type) });
    check('bazooka vs guarded: 25 vitality burns through the guard (hp -25, block chip 25) and 75% posture (+75) goes to the posture bar, not broken, still on his feet; guard stagger (hk "guard", guard up) then the held guard resumes', !!foeAfter6 && Math.abs(foeAfter6.hp - (pre6.hp - 25)) < 0.01 && !!blk6 && blk6.chip === 25 && Math.abs((foeAfter6.post - pre6.post) - 75) < 0.35 && (foeAfter6.state === 'idle' || (foeAfter6.state === 'hit' && foeAfter6.hk === 'guard')) && foeAfter6.guard === 1 && foeAfter6.post < 100 && resumed6, { before: pre6, after: foeAfter6 && { hp: foeAfter6.hp, post: foeAfter6.post, state: foeAfter6.state, hk: foeAfter6.hk, guard: foeAfter6.guard }, resumed6 });
    check('bazooka vs guarded: the blast shoves the guard back ~0.45 m along the rocket line', !!foeAfter6 && Math.abs((pre6.z - foeAfter6.z) - 0.45) < 0.12 && Math.abs(foeAfter6.x - pre6.x) < 0.05, { xBefore: pre6.x, zBefore: pre6.z, xAfter: foeAfter6 && foeAfter6.x, zAfter: foeAfter6 && foeAfter6.z });
    check('bazooka vs guarded: no floating text; rocket k=1 in flight and drawn as a rocket, never a tracer', fl6.length === 0 && seen6.some((s) => s.wp === 'bazooka' && s.rig === 'bazooka' && s.projs === '1' && s.rockets > 0 && s.tracers === 0) && fx6.projs.some((s) => s === '1') && !fx6.projs.some((s) => s === '0') && fx6.tracers === 0, { floats: fl6, fx: fx6, seen: seen6.filter((s) => s.projs).slice(0, 2) });

    // 6b) Bazooka vs a late guard: a fresh guard inside the 0.19 s window deflects the rocket. The
    //     helper watches the rocket in flight (proj k=1) and raises guard when it is ~0.07-0.09 s out.
    //     A perfect deflect costs Kagemusha no posture (he stays unhurt); 105% posture (50.4) and a
    //     0.6 s recoil stagger rebound onto the shooter.
    const g6b = await calm({ face: true, timeout: 15000 });
    const pre6b = { hp: hme().hp, post: hme().post, pagePost: (await pagePos()).post };
    kage.events.length = 0;
    kage.trace = [];
    let guard6b = null;
    kage.onSnap = (m) => {
      if (guard6b !== null) return;
      const me = m.players && m.players.find((p) => p.id === foeId);
      if (!me) return;
      const pr = ((m.room && m.room.projs) || []).find((x) => x.o === pageId && x.k === 1);
      if (!pr) return;
      const along = (me.x - pr.x) * Math.sin(pr.yaw) + (me.z - pr.z) * Math.cos(pr.yaw);
      if ((along - 0.7) / 15 <= 0.09) { guard6b = along; kage.onSnap = null; kage.send({ type: 'act', act: 'guard', aimYaw: 0 }); }
    };
    await use('bazooka');
    const def6b = await waitHelperEv(kage, (e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId, 5000);
    const boom6b = await waitHelperEv(kage, (e) => e.type === 'boom' && e.owner === pageId, 2000);
    await sleep(110);
    const foeAfter6b = hme();
    const pg6b = await pagePostPeak(40);
    kage.send({ type: 'act', act: 'unguard' });
    const ev6b = await pageEvWhen((ev) => ev.some((e) => e.type === 'deflect' && e.attacker === pageId && e.defender === foeId));
    const fl6b = await page.eval("__t.floats().map((f) => f.text)");
    const seen6b = await page.eval("__t.seen()");
    const fx6b = await page.eval("__t.fxLog()");
    check('bazooka deflect: calm gate, rocket bursts (r 3.1) and a timed guard deflects it {attacker page, defender Kagemusha, heavy:true, wp:"bazooka"}', g6b.ok && !!boom6b && boom6b.r === 3.1 && !!def6b && def6b.wp === 'bazooka' && def6b.heavy === true && guard6b !== null, { gate: g6b, boom: boom6b, def: def6b, guardAtAlong: guard6b });
    check('bazooka deflect: a perfect deflect costs the defender no posture (Kagemusha stays at his pre-deflect posture), hp untouched, still idle with guard up', !!foeAfter6b && foeAfter6b.hp === pre6b.hp && foeAfter6b.post <= pre6b.post + 0.05 && Math.abs(foeAfter6b.post - pre6b.post) < 0.35 && foeAfter6b.state === 'idle', { before: pre6b, after: foeAfter6b && { hp: foeAfter6b.hp, post: foeAfter6b.post, state: foeAfter6b.state } });
    check('bazooka deflect: 60% of 100 posture (60) rebounds onto the shooter; page hp 100', Math.abs((pg6b.peak - pre6b.pagePost) - 60) < 1.0 && pg6b.hp === 100, { before: pre6b.pagePost, seen: pg6b });
    const stag6b = await pageHitWhen(0.6);
    check('bazooka deflect: the recoil staggers the shooter (0.6 s hit state), unhurt', !!stag6b && (stag6b.seen || stag6b.now || stag6b.trace), stag6b);
    check('bazooka deflect: the deflect event reaches the client, no block/hit on Kagemusha, no floating text', ev6b.some((e) => e.type === 'deflect' && e.defender === foeId) && fl6b.length === 0 && !ev6b.some((e) => (e.type === 'block' || e.type === 'hit') && (e.defender === foeId || e.victim === foeId)), { floats: fl6b, ev: ev6b.map((e) => e.type) });
    check('bazooka deflect: rocket fx flew (k=1 applied, no tracer)', seen6b.some((s) => s.wp === 'bazooka' && s.rig === 'bazooka' && s.projs === '1' && s.rockets > 0 && s.tracers === 0) || (fx6b.projs.some((s) => s === '1') && fx6b.rockets > 0), { seen: seen6b.filter((s) => s.projs).slice(0, 2), fx: fx6b });

    // 7) Bazooka vs a dodge roll: i-frames beat the blast (the helper rolls sideways as the rocket arrives).
    const g7 = await calm({ face: false, timeout: 15000 });
    const pre7 = { hp: hme().hp, post: hme().post, x: hme().x, z: hme().z };
    kage.events.length = 0;
    let dodge7 = 0;
    kage.onSnap = (m) => {
      if (dodge7) return;
      const me = m.players && m.players.find((p) => p.id === foeId);
      if (!me) return;
      const pr = ((m.room && m.room.projs) || []).find((x) => x.o === pageId && x.k === 1);
      if (!pr) return;
      const along = (me.x - pr.x) * Math.sin(pr.yaw) + (me.z - pr.z) * Math.cos(pr.yaw);
      if ((along - 0.7) / 15 <= 0.12) {
        dodge7 = Date.now();
        kage.onSnap = null;
        kage.send({ type: 'input', x: 1, z: 0, sprint: false, aimYaw: 0 });
        kage.send({ type: 'act', act: 'dodge' });
        setTimeout(() => kage.send({ type: 'input', x: 0, z: 0, sprint: false, aimYaw: 0 }), 90);
      }
    };
    await use('bazooka');
    const dge7 = await waitHelperEv(kage, (e) => e.type === 'dodge' && e.id === foeId, 4500);
    const boom7 = await waitHelperEv(kage, (e) => e.type === 'boom' && e.owner === pageId, 5000);
    await hWait((me) => me.state === 'idle' && me.guard === 0, 3000);
    await sleep(80);
    const foeAfter7 = hme();
    const ev7 = await page.eval(`__t.ev()`);
    const fl7 = await page.eval(`__t.floats().map((f) => f.text)`);
    const seen7 = await page.eval(`__t.seen()`);
    const boomGap = boom7 && foeAfter7 ? Math.hypot(foeAfter7.x - boom7.x, foeAfter7.z - boom7.z) : -1;
    check('bazooka dodge: the helper snapshot triggers a dodge roll as the rocket closes in', g7.ok && !!dge7 && dodge7 > 0, { gate: g7, dodge: dge7, dodge7 });
    check('bazooka dodge: blast bursts (r 3.1) beyond the roller (> 3.58 m), roller unhurt and calm', !!boom7 && boom7.r === 3.1 && !!foeAfter7 && foeAfter7.hp === pre7.hp && foeAfter7.post <= pre7.post + 0.01 && foeAfter7.state === 'idle' && boomGap > 3.6, { boom: boom7, gapAfter: boomGap, before: pre7, after: foeAfter7 && { hp: foeAfter7.hp, post: foeAfter7.post, x: foeAfter7.x, z: foeAfter7.z, state: foeAfter7.state } });
    check('bazooka dodge: no hit/block/deflect for the roller, no floating text; rocket fx flew', !ev7.some((e) => ['hit', 'block', 'deflect'].includes(e.type) && (e.victim === foeId || e.defender === foeId)) && fl7.length === 0 && seen7.some((s) => s.wp === 'bazooka' && s.rig === 'bazooka' && s.projs === '1' && s.rockets > 0 && s.tracers === 0), { floats: fl7, ev: ev7.map((e) => e.type) });
    await renderShot('15-trick-duel-bazooka');

    // Leave the duel through the pause card so the room resets cleanly once both humans are gone.
    // #hud-leave calls openPause('menu'), which does nothing while another overlay is up: the duel's
    // results card shows between rounds, and on a slow run the 95 s round clock can run out mid-test.
    // So keep clicking until the pause card really opens instead of clicking once and hoping.
    kage.onSnap = null;
    let paused = false;
    for (let i = 0; i < 16 && !paused; i++) {
      paused = await page.eval(`__t.pause()`).catch(() => false);
      if (paused) break;
      await page.click('#hud-leave').catch(() => {});
      paused = await page.waitFor(`__t.pause()`, { timeout: 1200 }).then(() => true).catch(() => false);
    }
    // #btn-leave can be swallowed by a results card or a fresh countdown on a slow run, and the pause
    // card itself closes if a new round's countdown takes over: keep working it until the menu is up
    // (re-open the pause card with #hud-leave whenever it is closed, then press LEAVE).
    const menuUp = `!document.getElementById('menu').classList.contains('is-hidden') && document.getElementById('hud').hidden`;
    let back = await page.eval(menuUp).catch(() => false);
    for (let i = 0; i < 10 && !back; i++) {
      const st = await page.eval(`({ pause: __t.pause(), menu: ${menuUp} })`).catch(() => null);
      if (st && st.menu) { back = true; break; }
      if (st && st.pause) await page.click('#btn-leave').catch(() => {});
      else await page.click('#hud-leave').catch(() => {});
      back = await page.waitFor(menuUp, { timeout: 1800 }).then(() => true).catch(() => false);
    }
    if (back) await waitMenuClear(page);
    const backUi = await page.eval(`({ mode: __ashen.game.mode, entities: __ashen.game.entities.size, armory: __t.text('armory-state'), offline: document.getElementById('armory').classList.contains('offline') })`);
    check('sidearm duel left via pause card; menu restored with the Armory still live', paused && back && backUi.mode === 'menu' && backUi.entities === 0 && backUi.armory === 'Katana + all sidearms' && !backUi.offline, { paused, back, ui: backUi });
  } finally {
    await page.eval(`__ashen.game.skipRender = false; void 0`).catch(() => {});
    kage.onSnap = null;
    kage.close();
    // Always return the shared lobby armory to its default (katana only) so later steps see a clean slate.
    await page.eval(`__ashen.net.setArsenal('none')`).catch(() => {});
    await page.waitFor(`__t.text('armory-state') === 'Katana only'`, { timeout: 3000 }).catch(() => {});
    await sleep(200);
  }
}async function scenarioNarrow(browser) {
  section('Landscape phone viewport (844×390)');
  const page = await browser.newPage('about:blank');
  try {
    await page.setViewport(844, 390, { mobile: true });
    await page.goto(`${BASE}/?manual=1&touch=1&lite=1`);
    await page.waitFor(`document.readyState === 'complete' && !!window.__ashen`, { timeout: 90000 });
    await installHelpers(page);
    await sleep(350);
    // The Vite dev server injects the stylesheet from JS while the menu is still fading in, so for a
    // few hundred milliseconds after boot the document can report the pre-style width. Assert the
    // settled layout: wait for it to fit (if it has not yet), then read it repeatedly for a moment.
    await page.waitFor(`document.documentElement.scrollWidth <= window.innerWidth + 1`, { timeout: 3000, label: 'phone menu layout settles' }).catch(() => {});
    const widths = await page.eval(`(async () => { const out = []; for (let i = 0; i < 8; i++) { out.push(document.documentElement.scrollWidth); await new Promise((r) => setTimeout(r, 100)); } return out; })()`);
    const menu = await page.eval(`(() => {
      const card = document.querySelector('.mode-card[data-mode="training"]').getBoundingClientRect();
      const grid = document.querySelector('.mode-grid');
      const cs = getComputedStyle(grid);
      const title = document.querySelector('.title');
      return {
        menuShown: !document.getElementById('menu').classList.contains('is-hidden'),
        scrollW: document.getElementById('menu').scrollWidth, clientW: document.getElementById('menu').clientWidth,
        docScrollW: document.documentElement.scrollWidth, winW: window.innerWidth, winH: window.innerHeight,
        cards: [...document.querySelectorAll('.mode-card')].length,
        sideHidden: getComputedStyle(document.querySelector('.menu-side')).display,
        overflowX: cs.overflowX, display: cs.display, gridCols: cs.gridTemplateColumns.trim().split(/\\s+/).length,
        titleDir: getComputedStyle(title).flexDirection,
        cardOnScreen: card.left >= 0 && card.right <= window.innerWidth && card.top >= 0 && card.bottom <= window.innerHeight,
        cardBox: { l: Math.round(card.left), t: Math.round(card.top), r: Math.round(card.right), b: Math.round(card.bottom) },
        gridOverflow: grid.scrollWidth - grid.clientWidth,
        gridBottom: Math.round(grid.getBoundingClientRect().bottom),
        armoryDisplay: getComputedStyle(document.getElementById('armory')).display,
        armoryTop: Math.round(document.getElementById('armory').getBoundingClientRect().top),
        armoryH: Math.round(document.getElementById('armory').getBoundingClientRect().height),
        armoryItems: [...document.querySelectorAll('.armory-item')].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height >= 30 && getComputedStyle(b).display !== 'none'; }).length,
        armoryPresets: [...document.querySelectorAll('.armory-preset')].map((b) => { const r = b.getBoundingClientRect(); return { preset: b.dataset.preset, w: Math.round(r.width), h: Math.round(r.height) }; }),
      };
    })()`);
    check('landscape menu: side primer hidden, three mode cards in one row, no horizontal scroll track', menu.menuShown && menu.sideHidden === 'none' && menu.display === 'grid' && menu.gridCols === 3 && menu.overflowX !== 'auto' && menu.cards === 3, menu);
    check('landscape menu: title row + the third card sit on screen without scrolling', menu.titleDir === 'row' && menu.cardOnScreen && menu.gridOverflow <= 1, menu);
    check('no horizontal page overflow on a phone', menu.docScrollW <= menu.winW + 1 && menu.scrollW <= menu.clientW + 1 && widths.every((w) => w <= menu.winW + 1), { ...menu, widths });
    check('landscape menu: the Armory sits under the mode cards with three tappable sidearm toggles and both presets', menu.armoryDisplay !== 'none' && menu.armoryH >= 60 && menu.armoryItems === 3 && menu.armoryTop >= menu.gridBottom - 1 && menu.armoryPresets.length === 2 && menu.armoryPresets.every((pr) => pr.w >= 60 && pr.h >= 28), { display: menu.armoryDisplay, top: menu.armoryTop, gridBottom: menu.gridBottom, h: menu.armoryH, items: menu.armoryItems, presets: menu.armoryPresets });
    await page.screenshot('11-menu-phone');

    // A touch-only player arms sidearms straight from the phone menu (the same server-wide Armory).
    await page.click('.armory-preset[data-preset="all"]');
    await page.waitFor("__t.text('armory-state') === 'Katana + all sidearms'", { timeout: 3000, label: 'phone armory all sidearms' }).catch(() => {});
    const phoneArm = await page.eval("({ state: __t.text('armory-state'), on: [...document.querySelectorAll('.armory-item.on')].map((b) => b.dataset.wp) })");
    const ALL3 = ['mallet', 'pistol', 'bazooka'];
    check('phone Armory: tapping "All sidearms" arms mallet, flintlock and bazooka for the lobby', phoneArm.state === 'Katana + all sidearms' && JSON.stringify(phoneArm.on) === JSON.stringify(ALL3), phoneArm);

    // Enter training on the landscape phone layout.
    await page.click('.mode-card[data-mode="training"]');
    await page.waitFor(`__t.shown('hud') && __ashen.game.entities.size === 4 && !!__t.self()`, { timeout: 25000 });
    await page.eval(`__t.dbg('sparHold', { hold: true })`);
    await sleep(400);
    const hud = await page.eval(`(() => {
      const box = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) }; };
      const onScreen = (b) => b.l >= 0 && b.t >= 0 && b.r <= window.innerWidth && b.b <= window.innerHeight;
      const slash = box('.tb-slash'), joy = box('#joy'), heal = box('.tchip.tb-heal'), lock = box('.tbtn.tb-lock'), jump = box('.tb-jump'), top = box('#touch-top'), btns = box('#touch-buttons'), board = box('#board'), vit = box('#vitals'), leave = box('#hud-leave');
      return {
        touchUi: __t.css('touch-ui', 'display'), docScrollW: document.documentElement.scrollWidth, winW: window.innerWidth, winH: window.innerHeight,
        slash, joy, top, btns, board, vit, leave, heal, lock, jump,
        lockInCluster: !!document.querySelector('#touch-buttons .tbtn.tb-lock'),
        lockAboveJump: (lock.b <= jump.t + 1) && Math.abs((lock.l + lock.r) / 2 - (jump.l + jump.r) / 2) <= 4 && jump.t - lock.b <= 16,
        slashOn: onScreen(slash), joyOn: onScreen(joy), topOn: onScreen(top), leaveOn: onScreen(leave), btnsOn: onScreen(btns), lockOn: onScreen(lock), jumpOn: onScreen(jump),
        boardCollapsed: document.getElementById('board').classList.contains('collapsed'),
        boardBodyDisplay: getComputedStyle(document.getElementById('board-body')).display,
        overlapBoardJoy: __t.overlap('board', 'joy'),
        topOverlapBoard: __t.overlap('touch-top', 'board'),
        topOverlapBtns: __t.overlap('touch-top', 'touch-buttons'),
        leaveOverlapBoard: __t.overlap('hud-leave', 'board'),
        leaveOverlapJoy: __t.overlap('hud-leave', 'joy'),
        leaveOverlapBtns: __t.overlap('hud-leave', 'touch-buttons'),
        leaveOverlapTop: __t.overlap('hud-leave', 'touch-top'),
        vitalsOverlapBoard: __t.overlap('vitals', 'board'),
        vitalsOverlapTop: __t.overlap('vitals', 'touch-top'),
        chipHealSlashDist: Math.round(Math.hypot((heal.l + heal.r) / 2 - (slash.l + slash.r) / 2, (heal.t + heal.b) / 2 - (slash.t + slash.b) / 2)),
        markers: document.querySelectorAll('#world-markers .nameplate').length,
        rows: __t.rows('#board-body .b-row').length,
        chatCss: __t.css('chat', 'display'),
        corners: (() => { const el = document.querySelector('.hud-corners'); return el ? getComputedStyle(el).display : null; })(),
        abilityCss: __t.css('ability-bar', 'display'),
        sideChips: [...document.querySelectorAll('.tchip.tb-side')].filter((c) => !c.hidden && getComputedStyle(c).display !== 'none').map((c) => { const r = c.getBoundingClientRect(); return { wp: c.dataset.wp, label: c.getAttribute('aria-label'), count: c.querySelector('b').textContent, l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), on: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight }; }),
        scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY),
        bodyScrollW: document.body.scrollWidth, htmlClientW: document.documentElement.clientWidth,
        vv: window.visualViewport ? { ox: Math.round(window.visualViewport.offsetLeft), oy: Math.round(window.visualViewport.offsetTop), scale: window.visualViewport.scale, w: Math.round(window.visualViewport.width) } : null,
        widest: (() => { const out = []; for (const el of document.querySelectorAll('body *')) { const r = el.getBoundingClientRect(); if (r.width && r.height && (r.right > window.innerWidth + 1 || r.left < -1)) { const cs = getComputedStyle(el); if (cs.visibility !== 'hidden' && cs.display !== 'none') out.push({ id: el.id || el.className || el.tagName, l: Math.round(r.left), r: Math.round(r.right) }); } } return out.slice(0, 12); })(),
      };
    })()`);
    check('landscape HUD: touch controls fill the viewport, joystick + ATTACK inside it, no page overflow', hud.touchUi === 'block' && hud.slashOn && hud.joyOn && hud.btnsOn && hud.docScrollW <= hud.winW + 1, hud);
    check('landscape HUD: joystick and attack cluster sit in opposite bottom corners', hud.joy.b > hud.winH * 0.6 && hud.joy.l < hud.winW * 0.2 && hud.slash.b > hud.winH * 0.75 && hud.slash.r > hud.winW * 0.85 && !hud.overlapBoardJoy, { joy: hud.joy, slash: hud.slash });
    check('landscape HUD: gourd strip is on screen, clear of the board and the combat buttons', hud.topOn && !hud.topOverlapBoard && !hud.topOverlapBtns && hud.heal.b <= hud.slash.t, { top: hud.top, heal: hud.heal, slash: hud.slash });
    check('phone LOCK is a round button inside the combat cluster, directly above LEAP and on screen', hud.lockInCluster && hud.lockOn && hud.jumpOn && hud.lockAboveJump && Math.abs(hud.lock.w - hud.lock.h) <= 1, { lock: hud.lock, jump: hud.jump, above: hud.lockAboveJump });
    check('phone HUD: armed sidearms get MALLET / FLINTLOCK / BAZOOKA item buttons in the top strip (full magazines 2/3/1)',
      hud.sideChips.length === 3 && JSON.stringify(hud.sideChips.map((c) => c.wp)) === JSON.stringify(['mallet', 'pistol', 'bazooka'])
      && JSON.stringify(hud.sideChips.map((c) => c.count)) === JSON.stringify(['2', '3', '1'])
      && JSON.stringify(hud.sideChips.map((c) => c.label)) === JSON.stringify(['Squeaky Mallet', 'Flintlock', 'Bazooka'])
      && hud.sideChips.every((c) => c.on && c.b <= hud.slash.t && c.b < hud.btns.t && !(c.l < hud.board.r && c.r > hud.board.l && c.t < hud.board.b && c.b > hud.board.t)),
      { chips: hud.sideChips, board: hud.board, btnsTop: hud.btns.t });
    check('items are parked far from the attack button (gourd ≥ 140px away)', hud.chipHealSlashDist >= 140, `${hud.chipHealSlashDist}px`);
    check('MENU button on screen and clear of board, joystick, buttons and item strip', hud.leaveOn && !hud.leaveOverlapBoard && !hud.leaveOverlapJoy && !hud.leaveOverlapBtns && !hud.leaveOverlapTop, hud.leave);
    check('vitals and board do not collide on the landscape screen', !hud.vitalsOverlapBoard && !hud.vitalsOverlapTop, { vit: hud.vit, board: hud.board, top: hud.top });
    check('board starts collapsed (header pill only) and keeps its rows in the DOM', hud.boardCollapsed && hud.boardBodyDisplay === 'none' && hud.rows === 4, { collapsed: hud.boardCollapsed, display: hud.boardBodyDisplay, rows: hud.rows });
    check('touch declutter: chat, ability bar and screen corners hidden', hud.chatCss === 'none' && hud.abilityCss === 'none' && hud.corners === 'none', { chat: hud.chatCss, ability: hud.abilityCss, corners: hud.corners });
    await page.screenshot('12-training-phone');

    // Board toggle: expands on tap (aria-expanded true, rows visible), collapses on the second tap.
    await page.click('#board-toggle');
    await sleep(350); // let the gourd/lock strip finish sliding clear of the panel
    const opened = await page.eval(`(() => ({ collapsed: document.getElementById('board').classList.contains('collapsed'), expanded: document.getElementById('board-toggle').getAttribute('aria-expanded'), bodyDisplay: getComputedStyle(document.getElementById('board-body')).display, rows: __t.rows('#board-body .b-row').length, onScreen: (() => { const r = document.getElementById('board').getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight; })(), stripClear: !__t.overlap('touch-top', 'board'), stripOn: (() => { const r = document.getElementById('touch-top').getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0; })() }))()`);
    await page.click('#board-toggle');
    await sleep(300);
    const closed = await page.eval(`(() => ({ collapsed: document.getElementById('board').classList.contains('collapsed'), expanded: document.getElementById('board-toggle').getAttribute('aria-expanded'), bodyDisplay: getComputedStyle(document.getElementById('board-body')).display }))()`);
    check('board header toggles the standings open and closed', !opened.collapsed && opened.expanded === 'true' && opened.bodyDisplay !== 'none' && opened.rows === 4 && closed.collapsed && closed.expanded === 'false' && closed.bodyDisplay === 'none', { opened, closed });
    check('expanded board fits the landscape screen and the gourd/lock strip slides clear of it', opened.onScreen && opened.stripClear && opened.stripOn, opened);

    // Touch controls work on the phone layout too (retried once the trainee is idle: a sparring brother
    // may have knocked him out of a neutral state right as the click lands).
    const slashed = await tryTouch(page, '.tbtn.tb-slash', `(s) => s.state === 'attack' && s.kind === 'light'`);
    check('phone ATTACK button (tap) slashes', slashed);
    const heavied = await tryTouchHold(page, '.tbtn.tb-slash', `(s) => s.state === 'attack' && s.kind === 'thrust'`);
    check('phone ATTACK button (hold) starts a charged thrust', heavied);

    // The phone's own FLINTLOCK item button draws the flintlock (same 'use' action as key 2); the
    // ATTACK button then fires it like a trigger (TPS). The chip is highlighted while the tool is
    // drawn (not merely during the shot), and the second tap on the item button holsters it again.
    let phoneFired = false;
    for (let i = 0; i < 4 && !phoneFired; i++) {
      try { await waitIdle(page, 4000); } catch { continue; }
      await page.eval(`__t.evClear()`);
      const phoneEq = await page.eval(`(__t.self() && __t.self().eq) || ''`);
      if (phoneEq !== 'pistol') {
        const cc = await page.centerOn('.tchip.tb-side[data-wp="pistol"]');
        if (!cc) break;
        await page.clickAt(cc.x, cc.y);
        await page.waitFor(`((__t.self() && __t.self().eq) || '') === 'pistol'`, { timeout: 1500 }).catch(() => {});
        await sleep(70);
        await page.eval(`__t.evClear()`);
      }
      const chipOn = await page.eval(`(() => { const c = document.querySelector('.tchip.tb-side[data-wp="pistol"]'); return !!c && c.classList.contains('equipped') && !c.classList.contains('active'); })()`);
      const ac = await page.centerOn('.tbtn.tb-slash');
      if (!ac) break;
      await page.clickAt(ac.x, ac.y);
      const shot = await page.waitFor(`__t.ev().some((e) => e.type === 'sidearm' && e.wp === 'pistol')`, { timeout: 1500 }).then(() => true).catch(() => false);
      phoneFired = shot && chipOn;
    }
    check('phone FLINTLOCK item button draws the flintlock (chip highlighted while drawn) and ATTACK fires it (sidearm event wp:"pistol")', phoneFired);
    await sleep(600);
    await page.click('#hud-leave');
    await page.waitFor(`__t.pause()`, { timeout: 3000 });
    const pz = await page.eval(`(() => { const card = document.querySelector('#focus-overlay .overlay-card').getBoundingClientRect(); const resume = document.getElementById('btn-resume').getBoundingClientRect(); const leave = document.getElementById('btn-leave').getBoundingClientRect(); return { kicker: __t.text('focus-kicker'), cardOnScreen: card.left >= 0 && card.right <= window.innerWidth && card.top >= 0 && card.bottom <= window.innerHeight, btnsOnScreen: resume.left >= 0 && resume.right <= window.innerWidth && leave.top >= 0 && leave.bottom <= window.innerHeight, resume: __t.text('btn-resume'), leave: __t.text('btn-leave'), box: { t: Math.round(card.top), b: Math.round(card.bottom) }, winH: window.innerHeight }; })()`);
    check('landscape pause card fits on screen with both buttons reachable', pz.kicker === 'STEP BACK' && pz.cardOnScreen && pz.btnsOnScreen && pz.resume === 'Return to the fight' && pz.leave === 'Leave to menu', pz);
    await page.screenshot('13-pause-phone');
    await page.click('#btn-leave');
    await page.waitFor(`!document.getElementById('menu').classList.contains('is-hidden')`, { timeout: 5000 });
    check('phone: leaving returns to the menu', await page.eval(`__ashen.game.mode === 'menu' && document.getElementById('hud').hidden`));
    // Put the shared lobby Armory back to its default (katana only) from the phone menu.
    await page.click('.armory-preset[data-preset="none"]');
    await page.waitFor("__t.text('armory-state') === 'Katana only'", { timeout: 3000 }).catch(() => {});
    check('phone Armory: "Katana only" turns the sidearms back off for the lobby', await page.eval("__t.text('armory-state') === 'Katana only' && document.querySelectorAll('.armory-item.on').length === 0"));

    // Portrait phone: the game is landscape-only, so it overlays a rotate hint (CSS check: flip the body class).
    await page.setViewport(390, 844, { mobile: true });
    await sleep(200);
    const rot = await page.eval(`(() => { const b = document.body; b.classList.add('in-game'); const h = document.getElementById('rotate-hint'); const cs = getComputedStyle(h); const r = h.getBoundingClientRect(); const out = { display: cs.display, zIndex: cs.zIndex, covers: r.left <= 0 && r.top <= 0 && r.right >= window.innerWidth && r.bottom >= window.innerHeight, text: h.textContent.replace(/\\s+/g, ' ').trim() }; b.classList.remove('in-game'); return out; })()`);
    check('portrait phone shows the rotate-to-landscape hint over the game', rot.display === 'flex' && rot.covers && /sideways/i.test(rot.text), rot);
  } finally {
    try { await page.ws?.close(); } catch { /* ignore */ }
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

let browser = null;
let exiting = false;
async function finish(code) {
  if (exiting) return;
  exiting = true;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  log(`\n══════════════════════════════════════════════════════`);
  log(`  ${failed.length ? 'FAILED' : 'ALL PASSED'} — ${passed}/${results.length} checks in ${stamp()}`);
  if (failed.length) for (const f of failed) log(`   ✗ ${f.name}`);
  log(`  screenshots: artifacts/smoke/   server log: artifacts/smoke/server.log`);
  log(`══════════════════════════════════════════════════════`);
  try { await browser?.close(); } catch { /* ignore */ }
  browser = null;
  stopServer();
  process.exit(code ?? (failed.length ? 1 : 0));
}

// A machine with a GPU runs the whole suite in ~2 minutes; a CPU-only box on software WebGL (SwiftShader)
// needs 400–500 s because every software-rendered frame and every wrestled timer stretches the run.
// The cap is a hung-run backstop, not a performance target, so it sits at 12 minutes.
const HARD_TIMEOUT_MIN = 12;
const hardTimer = setTimeout(() => {
  log('\nHARD TIMEOUT — the smoke run took too long.');
  check(`smoke run finished within ${HARD_TIMEOUT_MIN} minutes`, false, 'hard timeout');
  void finish(2);
}, HARD_TIMEOUT_MIN * 60 * 1000);

try {
  const tServer = Date.now();
  const health = await ensureServer();
  log(`Ashen Oath smoke — ${BASE} (dev=${health.dev}, test hooks=${health.test}) — server ready in ${((Date.now() - tServer) / 1000).toFixed(1)}s`);
  browser = new Browser({ width: 1440, height: 900 });
  await browser.launch();

  // Only one tab is ever active: a second hidden game loop starves the foreground tab's main thread.
  // Closed pages keep their logs/exceptions arrays for the runtime-hygiene check below.
  // ASHEN_ONLY=duel,ffa (a development convenience) runs just the named steps; unset runs everything.
  const only = new Set((process.env.ASHEN_ONLY || '').split(',').map((x) => x.trim()).filter(Boolean));
  const want = (name) => only.size === 0 || only.has(name);
  let pageA = null, pageB = null, pageC = null, pageD = null;

  // Page A drives the menu, training and FFA flows (touch + manual frame driver, no WebGL draws).
  if (want('menu') || want('training') || want('ffa') || want('tricks')) {
    pageA = await openPage(browser, `${BASE}/?manual=1&touch=1&lite=1`);
    try {
      if (want('menu')) await step('menu scenario', () => scenarioMenu(pageA));
      if (want('training')) await step('training scenario', () => scenarioTraining(pageA));
      if (want('ffa')) await step('FFA scenario', () => scenarioFfa(pageA));
      if (want('tricks')) await step('trick weapons scenario', () => scenarioTricks(pageA));
    } finally {
      await closePage(pageA);
    }
  }

  // Page B is a desktop session: pointer lock, pause card + the chat line.
  if (want('desktop')) {
    pageB = await openPage(browser, `${BASE}/?manual=1&lite=1`);
    try {
      await step('desktop + chat scenario', () => scenarioDesktopAndChat(pageB));
    } finally {
      await closePage(pageB);
    }
  }

  // Page C is a desktop session for the rebindable controls and the pause-card Options sheet.
  if (want('controls')) {
    pageC = await openPage(browser, `${BASE}/?manual=1&lite=1`);
    try {
      await step('controls scenario', () => scenarioControls(pageC));
    } finally {
      await closePage(pageC);
    }
  }

  // Fresh page for the duel so no state leaks in from the FFA/chat sessions.
  if (want('duel')) {
    pageD = await openPage(browser, `${BASE}/?manual=1&touch=1&lite=1`);
    try {
      await step('duel scenario', () => scenarioDuel(pageD));
    } finally {
      await closePage(pageD);
    }
  }

  if (want('narrow')) await step('narrow viewport scenario', () => scenarioNarrow(browser));

  // ── Console hygiene: no uncaught exceptions on any page.
  section('Runtime hygiene');
  const problems = [];
  for (const [label, pg] of [['page A', pageA], ['page B', pageB], ['page C', pageC], ['page D', pageD]]) {
    if (!pg) continue;
    const errs = [...pg.exceptions].filter((e) => !/GL Driver Message|WebGL|SwiftShader/i.test(e));
    if (errs.length) problems.push(`${label}: ${errs.slice(0, 3).join(' | ')}`);
    // Headless Chrome has no audio device; its WebAudio renderer reports that once per page. The game
    // treats it as "no sound available" (see AudioEngine), so it is environment noise, not an app error.
    const errLogs = pg.logs.filter((l) => (l.type === 'error' || l.type === 'log:error') && !/GL Driver|WebGL|SwiftShader|favicon|AudioContext encountered an error/i.test(l.text));
    if (errLogs.length) problems.push(`${label} console: ${errLogs.slice(0, 3).map((l) => l.text).join(' | ')}`);
  }
  check('no uncaught exceptions or console errors in any page', problems.length === 0, problems.join('\n          '));

  clearTimeout(hardTimer);
  await finish();
} catch (err) {
  clearTimeout(hardTimer);
  log('\nFATAL: ' + (err && err.stack ? err.stack : err));
  results.push({ name: 'smoke harness completed', ok: false });
  await finish(1);
}
