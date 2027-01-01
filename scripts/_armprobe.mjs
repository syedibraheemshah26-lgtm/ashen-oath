// Raw-WebSocket probe: verifies sidearm ammo/damage/speed rules against the live dev server,
// then drives two clients through a duel to check blocking and deflecting shots.
// Training checks use the stationary `dummy` variant so aim math is deterministic.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let FAILS = 0;
const check = (name, ok, detail) => { if (!ok) FAILS++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  [' + detail + ']' : '')); };
const yawTo = (me, q) => Math.atan2(q.x - me.x, q.z - me.z);

class Cli {
  constructor(name) { this.name = name; this.snap = null; this.events = []; this.projHist = new Map(); this.ws = null; this.at = 0; this.sid = null; }
  connect() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket('ws://localhost:5173/ws');
      this.ws.on('open', res); this.ws.on('error', rej);
      this.ws.on('message', (raw) => this.onMsg(raw));
    });
  }
  onMsg(raw) {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type !== 'snap') return;
    const at = performance.now();
    this.snap = m; this.at = at;
    if (!this.sid) { const p = m.players.find((q) => q.name === this.name && !q.bot); if (p) this.sid = p.id; }
    for (const pr of (m.room.projs || [])) { const a = this.projHist.get(pr.id) || []; a.push({ t: at, st: m.t * 1000, x: pr.x, y: pr.y, z: pr.z, k: pr.k }); this.projHist.set(pr.id, a); }
    if (m.events) for (const ev of m.events) this.events.push({ ...ev, at });
  }
  send(o) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }
  me() { return this.snap ? this.snap.players.find((p) => p.id === this.sid) : null; }
  other() { return this.snap ? this.snap.players.find((p) => p.id !== this.sid) : null; }
  byId(id) { return this.snap ? this.snap.players.find((p) => p.id === id) : null; }
  bots() { return this.snap ? this.snap.players.filter((p) => p.bot) : []; }
  projs() { return (this.snap && this.snap.room.projs) || []; }
  inp(x, z, aimYaw, pitch = 0, shotYaw = aimYaw, sprint = false) { this.send({ type: 'input', x, z, sprint, aimYaw, lock: false, pitch, shotYaw }); }
  act(act, aimYaw, wp) { const o = { type: 'act', act }; if (aimYaw !== undefined) o.aimYaw = aimYaw; if (wp) o.wp = wp; this.send(o); }
  mark() { return this.events.length; }
  since(i) { return this.events.slice(i); }
  close() { try { this.ws.close(); } catch {} }
}

/** Average projectile speed from snapshot deltas (30 Hz snapshots, receipt-time stamped). */
function projSpeeds(cli) {
  const out = {};
  for (const [id, arr] of cli.projHist) {
    let dist = 0, dt = 0, k = arr[0].k, n = 0;
    // server sample times (st): snapshot arrivals come in bursts after tick catch-up, so the local
    // arrival clock overstates gaps; the server timestamp is the simulation clock.
    for (let i = 1; i < arr.length; i++) {
      const d = arr[i].st - arr[i - 1].st; if (d <= 12 || d > 200) continue;
      dist += Math.hypot(arr[i].x - arr[i - 1].x, arr[i].y - arr[i - 1].y, arr[i].z - arr[i - 1].z); dt += d / 1000; n++;
    }
    if (dt > 0.05) out[id] = { k, v: +(dist / dt).toFixed(1), samples: n, span: +(arr[arr.length - 1].st - arr[0].st).toFixed(0) };
  }
  return out;
}

async function waitFor(fn, ms = 3000, poll = 20) { const t0 = performance.now(); while (performance.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(poll); } return null; }

/** Aim a shot at q's chest (local height ty) and leave the aim latched on the server. */
async function aimAt(cli, q, ty = 1.05, send = true) {
  const me = cli.me();
  const yaw = yawTo(me, q);
  const mx = me.x + Math.sin(yaw) * 0.55, mz = me.z + Math.cos(yaw) * 0.55;
  const d = Math.hypot(q.x - mx, q.z - mz);
  const pitch = Math.atan2((me.y + 1.15) - (q.y + ty), d);
  if (send) cli.inp(0, 0, yaw, pitch, yaw);
  return { yaw, pitch, d };
}

/** Walk in a straight world-space line toward q until within stopD (world-space moveX/moveZ). */
async function walkTo(cli, qid, stopD) {
  for (let i = 0; i < 60; i++) {
    const me = cli.me(), q = cli.byId(qid);
    if (!me || !q) return;
    const dx = q.x - me.x, dz = q.z - me.z, d = Math.hypot(dx, dz);
    if (d <= stopD || q.state === 'dead') break;
    const yaw = Math.atan2(dx, dz);
    cli.inp(dx / d, dz / d, yaw, 0, yaw);
    await sleep(50);
  }
  const me = cli.me(), q = cli.byId(qid);
  const yaw = yawTo(me, q);
  cli.inp(0, 0, yaw, 0, yaw);
  await sleep(150);
}

/** Join a fresh training room and wait out spawn invulnerability. */
async function joinDummy(cli, name) {
  cli.send({ type: 'arsenal', wp: 'all' }); await sleep(80);
  cli.send({ type: 'join', mode: 'training', name, train: 'dummy' });
  await waitFor(() => cli.me() && cli.bots().length > 0, 5000);
  await sleep(2600);
  return cli.bots()[0];
}

/** Fire a sidearm at a stationary target; returns hit event, events and snapshots after. */
async function useAt(cli, wp, qid, ty = 1.05, waitMs = 1800) {
  const q = cli.byId(qid);
  await aimAt(cli, q, ty);
  await sleep(150);
  const m0 = cli.mark();
  cli.act('use', cli.me().aimYaw, wp);
  const t0 = performance.now();
  while (performance.now() - t0 < waitMs) {
    await sleep(25);
    if (cli.since(m0).some((e) => ['hit', 'block', 'deflect', 'boom', 'shotEnd'].includes(e.type))) { await sleep(120); break; }
  }
  const evs = cli.since(m0);
  return { evs, hit: evs.find((e) => e.type === 'hit' && e.victim === qid) || null, after: cli.byId(qid), me: cli.me() };
}
const fmt = (evs) => evs.map((e) => e.type + (e.wp ? ':' + e.wp : '') + (typeof e.amount === 'number' ? '(' + Math.round(e.amount) + ')' : '')).join(',');

// ══════════════════════ PART 1a — training dummy: flintlock + mallet ══════════════════════
console.log('=== PART 1a: training dummy — flintlock + mallet ===');
const t = new Cli('Probe');
await t.connect();
let Dm = await joinDummy(t, 'Probe');
let me = t.me();
check('initial ammo 2/3/1', me.ammo && me.ammo.mallet === 2 && me.ammo.pistol === 3 && me.ammo.bazooka === 1, JSON.stringify(me.ammo));
console.log('dummy', Dm.id, 'at', Dm.x.toFixed(2), Dm.z.toFixed(2), 'me', me.x.toFixed(2), me.z.toFixed(2), 'd', Math.hypot(Dm.x - me.x, Dm.z - me.z).toFixed(2));

let r;
// — mallet on full-vitality dummy: posture only —
await sleep(400);
await walkTo(t, Dm.id, 2.2);
{
  const q = t.byId(Dm.id), d0 = Math.hypot(q.x - t.me().x, q.z - t.me().z), post0 = q.post;
  // read posture right when the hit lands (posture starts draining 1.35 s after damage)
  const m0 = t.mark();
  await aimAt(t, q, 1.1); await sleep(150);
  t.act('use', t.me().aimYaw, 'mallet');
  await waitFor(() => t.since(m0).some((e) => e.type === 'hit' || e.type === 'block'), 1500, 10);
  const evs = t.since(m0); const qa = t.byId(Dm.id);
  // recompute the posture right after the hit from the next snapshot
  await sleep(60);
  const qa2 = t.byId(Dm.id);
  console.log('  mallet(full hp) d=' + d0.toFixed(2), fmt(evs), 'hp', qa.hp, 'post', post0, '->', qa2.post, 'st', qa2.state, 'ammo', JSON.stringify(t.me().ammo));
  check('mallet on full-vitality dummy: 0 vitality damage', qa.hp === 100, 'hp ' + qa.hp);
  check('mallet on full-vitality dummy: +60 posture', Math.abs((qa2.post - post0) - 60) < 1.5 || qa2.state === 'broken', 'post ' + post0 + ' -> ' + qa2.post + ' st ' + qa2.state);
  check('mallet ammo 2 -> 1', t.me().ammo.mallet === 1, JSON.stringify(t.me().ammo));
}
// wait for posture to drain, then flintlock: 3 bullets, 20 each —
await waitFor(() => t.byId(Dm.id).post < 5 && t.byId(Dm.id).state === 'idle', 12000);
console.log('  posture drained to', t.byId(Dm.id).post, 'st', t.byId(Dm.id).state, 'hp', t.byId(Dm.id).hp);
r = await useAt(t, 'pistol', Dm.id);
console.log('  shot 1:', fmt(r.evs), 'hp', r.after.hp, 'ammo', JSON.stringify(r.me.ammo));
check('flintlock hit deals 20 (100 -> 80)', r.after.hp === 80 && Math.round(r.hit ? r.hit.amount : -1) === 20, 'hp ' + r.after.hp + ' hit ' + (r.hit && r.hit.amount));
check('ammo after 1 shot: pistol 2', r.me.ammo.pistol === 2);
await sleep(750);
r = await useAt(t, 'pistol', Dm.id);
check('shot 2 -> hp 60, ammo 1', r.after.hp === 60 && r.me.ammo.pistol === 1, 'hp ' + r.after.hp + ' ammo ' + r.me.ammo.pistol + ' ' + fmt(r.evs));
await sleep(750);
r = await useAt(t, 'pistol', Dm.id);
check('shot 3 -> hp 40, ammo 0', r.after.hp === 40 && r.me.ammo.pistol === 0, 'hp ' + r.after.hp + ' ammo ' + r.me.ammo.pistol + ' ' + fmt(r.evs));
await sleep(800);
// — empty press is refused —
{
  const m0 = t.mark();
  await aimAt(t, t.byId(Dm.id)); await sleep(120);
  t.act('use', t.me().aimYaw, 'pistol');
  await sleep(700);
  const evs = t.since(m0);
  check('4th press with empty flintlock is refused', !evs.some((e) => e.type === 'sidearm' || e.type === 'shoot') && t.me().ammo.pistol === 0 && t.byId(Dm.id).hp === 40, fmt(evs) || 'no events');
}
// refill and bring the dummy to 20 hp (below the 25% finisher line)
await waitFor(() => t.byId(Dm.id).post < 5 && t.byId(Dm.id).state === 'idle', 9000);
console.log('  posture drained to', t.byId(Dm.id).post, 'st', t.byId(Dm.id).state);
t.send({ type: 'debug', op: 'cool' }); await sleep(300);
check('debug refill restores 2/3/1', t.me().ammo.pistol === 3 && t.me().ammo.mallet === 2 && t.me().ammo.bazooka === 1, JSON.stringify(t.me().ammo));
await sleep(400);
r = await useAt(t, 'pistol', Dm.id); check('refilled bullet 1 -> hp 20', r.after.hp === 20 && r.me.ammo.pistol === 2, 'hp ' + r.after.hp + ' ammo ' + r.me.ammo.pistol + ' ' + fmt(r.evs));
// — mallet finisher at 20 hp (20% < 25%) —
await sleep(900);
{
  const q = t.byId(Dm.id), d0 = Math.hypot(q.x - t.me().x, q.z - t.me().z);
  const m0 = t.mark();
  await aimAt(t, q, 1.1); await sleep(150);
  t.act('use', t.me().aimYaw, 'mallet');
  await sleep(1200);
  const evs = t.since(m0); const qa = t.byId(Dm.id);
  console.log('  mallet(20 hp) d=' + d0.toFixed(2), fmt(evs), 'hp', qa.hp, 'post', qa.post, 'st', qa.state, 'ammo', JSON.stringify(t.me().ammo));
  check('mallet finisher on 20 hp dummy: 20 -> 10', qa.hp === 10, 'hp ' + qa.hp);
  check('mallet ammo 2 -> 1 after finisher', t.me().ammo.mallet === 1, JSON.stringify(t.me().ammo));
}
// — second mallet -> ammo 0; third refused —
await sleep(900);
{
  const q = t.byId(Dm.id);
  await aimAt(t, q, 1.1); await sleep(150);
  t.act('use', t.me().aimYaw, 'mallet');
  await sleep(1100);
  console.log('  mallet #2 on 10 hp dummy: hp', t.byId(Dm.id).hp, 'st', t.byId(Dm.id).state, 'ammo', JSON.stringify(t.me().ammo));
  check('mallet ammo now 0', t.me().ammo.mallet === 0, JSON.stringify(t.me().ammo));
  const m1 = t.mark();
  await aimAt(t, t.byId(Dm.id), 1.1); await sleep(120);
  t.act('use', t.me().aimYaw, 'mallet');
  await sleep(700);
  check('empty mallet press is refused', !t.since(m1).some((e) => e.type === 'sidearm'), fmt(t.since(m1)) || 'no events');
}
t.close();

// ══════════════════════ PART 1b — training dummy: bazooka ══════════════════════
console.log('=== PART 1b: training dummy — bazooka ===');
const t2 = new Cli('Rocket');
await t2.connect();
let Dm2 = await joinDummy(t2, 'Rocket');
{
  r = await useAt(t2, 'bazooka', Dm2.id, 1.0, 2600);
  await sleep(250);
  const evs = t2.since(0).filter((e) => e.attacker === t2.sid || e.owner === t2.sid);
  console.log('  rocket:', fmt(r.evs), 'dummy hp', Dm2.hp, '->', r.after.hp, 'st', r.after.state, 'ammo', JSON.stringify(r.me.ammo));
  check('rocket ammo 1 -> 0', r.me.ammo.bazooka === 0, JSON.stringify(r.me.ammo));
  const sp = projSpeeds(t2);
  const rk = Object.values(sp).filter((x) => x.k === 1).map((x) => x.v);
  check('rocket speed ~15 m/s (slower than the 40 m/s bullet)', rk.length > 0 && rk.every((v) => v > 11 && v < 19), JSON.stringify(rk) + ' ' + JSON.stringify(sp));
  check('rocket direct hit on fresh dummy deals 75 (100 -> 25)', r.after.hp === 25 && r.hit && Math.round(r.hit.amount) === 75, 'hp ' + r.after.hp + ' hit ' + (r.hit && r.hit.amount));
  const m1 = t2.mark();
  await aimAt(t2, t2.byId(Dm2.id), 1.0); await sleep(120);
  t2.act('use', t2.me().aimYaw, 'bazooka');
  await sleep(800);
  check('empty bazooka press is refused', !t2.since(m1).some((e) => e.type === 'sidearm'), fmt(t2.since(m1)) || 'no events');
  // the dummy takes knockback from the blast: current distance to it for the record
  const q = t2.byId(Dm2.id);
  console.log('  dummy after blast at', q.x.toFixed(2), q.z.toFixed(2), 'me', t2.me().x.toFixed(2), t2.me().z.toFixed(2));
}
t2.close();

// ══════════════════════ PART 2 — duel: block / deflect rules ══════════════════════
console.log('=== PART 2: duel (block / deflect) ===');
const S = new Cli('Shooter'); const D = new Cli('Defender');
await S.connect(); await D.connect();
S.send({ type: 'arsenal', wp: 'all' }); D.send({ type: 'arsenal', wp: 'all' });
S.send({ type: 'join', mode: 'duel', fill: 'wait', name: 'Shooter' });
D.send({ type: 'join', mode: 'duel', fill: 'wait', name: 'Defender' });
const live = await waitFor(() => S.snap && D.snap && S.other() && D.other() && S.snap.room.phase === 'live', 25000);
if (!live) {
  console.log('FAIL duel never went live; phases', S.snap && S.snap.room.phase, D.snap && D.snap.room.phase, 'players', S.snap && S.snap.players.length);
  FAILS++;
} else {
  await sleep(700);
  const S0 = S.me(), D0 = D.me();
  console.log('duel live: S at', S0.x.toFixed(2), S0.z.toFixed(2), 'D at', D0.x.toFixed(2), D0.z.toFixed(2), 'dist', Math.hypot(S0.x - D0.x, S0.z - D0.z).toFixed(2));
  const faceD = async (pitch = 0) => { const y = yawTo(D.me(), S.me()); D.inp(0, 0, y, pitch, y); return y; };
  const done = (e) => ['block', 'deflect', 'hit', 'boom'].includes(e.type) && (e.defender === D.sid || e.victim === D.sid);

  /** Defender holds guard (past the 0.2 s deflect window), shooter fires. */
  async function holdGuardShot(wp, ty, waitMs) {
    D.act('unguard', undefined); await sleep(150);
    const y = await faceD(); await sleep(100);
    D.act('guard', y); await sleep(450);
    await aimAt(S, D.me(), ty); await sleep(150);
    const S0 = S.me().post;
    const ms = S.mark(), md = D.mark();
    S.act('use', S.me().aimYaw, wp);
    const t0 = performance.now();
    while (performance.now() - t0 < waitMs) { await sleep(30); if (S.since(ms).some(done)) break; }
    await sleep(250);
    D.act('unguard', undefined);
    return { se: S.since(ms), de: D.since(md), S0, S: S.me(), D: D.me() };
  }

  /** Defender waits out the anti-spam reset, then presses guard when the live projectile is ~0.13 s from impact. */
  async function deflectShot(wp, ty, lead, waitMs) {
    D.act('unguard', undefined); await sleep(150);
    const post0 = D.me().post;
    const spost0 = S.me().post;
    const y = await faceD(); await sleep(100);
    await aimAt(S, D.me(), ty); await sleep(150);
    const ms = S.mark(), md = D.mark();
    S.act('use', S.me().aimYaw, wp);
    const t0 = performance.now();
    let pressed = false, pressedAt = 0, pressDist = 0;
    while (performance.now() - t0 < waitMs) {
      await sleep(6);
      if (!pressed) {
        const dm = D.me();
        // live projectile position from D's latest snapshot (nearest to D)
        let pr = null, best = Infinity;
        for (const x of D.projs()) { const d = Math.hypot(x.x - dm.x, x.z - dm.z); if (d < best) { best = d; pr = x; } }
        if (pr) {
          const eta = best / (pr.k === 1 ? 15 : 40);
          if (eta <= lead) {
            const yy = yawTo(D.me(), S.me());
            D.inp(0, 0, yy, 0, yy);
            D.act('guard', yy);
            pressed = true; pressedAt = performance.now(); pressDist = best;
          }
        }
      }
      if (S.since(ms).some(done)) break;
    }
    const hitAt = performance.now();
    await sleep(300);
    D.act('unguard', undefined);
    return { se: S.since(ms), de: D.since(md), pressed, pressDist, post0, S: S.me(), D: D.me(), spost0 };
  }

  // 0) bullet speed: fire across the arena (perpendicular to D, nothing in the way)
  {
    const yAir = Math.PI / 2;
    S.inp(0, 0, yAir, 0, yAir); await sleep(150);
    S.act('use', S.me().aimYaw, 'pistol');
    await sleep(1400);
    const sp = projSpeeds(S);
    const vals = Object.values(sp).filter((x) => x.k === 0 && x.samples >= 3).map((x) => x.v);
    check('bullet speed ~40 m/s', vals.length > 0 && vals.every((v) => v > 34 && v < 46), JSON.stringify(sp));
    S.send({ type: 'debug', op: 'cool' }); await sleep(350);
  }

  // 1) bullet vs held guard -> block: posture only
  await sleep(500);
  let b = await holdGuardShot('pistol', 1.05, 2200);
  console.log('  [bullet vs HELD guard]', fmt(b.se), '| D hp', b.D.hp, 'post', b.D.post, 'st', b.D.state, '| S post', b.S.post, '| ammo', JSON.stringify(b.S.ammo));
  check('bullet vs held guard = block event, no deflect', b.se.some((e) => e.type === 'block' && e.defender === D.sid) && !b.se.some((e) => e.type === 'deflect'));
  check('blocked bullet: D takes no vitality damage (hp 100)', b.D.hp === 100, 'hp ' + b.D.hp);
  check('blocked bullet: D posture +24.6 (30 x 0.82)', b.D.post > 18 && b.D.post <= 25, 'post ' + b.D.post);
  check('blocked bullet: shooter takes no posture', b.S.post <= 1, 'S post ' + b.S.post);

  // 2) bullet vs timed guard -> deflect: free for D, shooter punished
  await sleep(3200);
  let d = await deflectShot('pistol', 1.05, 0.13, 2400);
  console.log('  [bullet vs TIMED guard] pressed=' + d.pressed + ' pressDist=' + d.pressDist.toFixed(2) + ' dtToImpact~' + Math.round(d.lead) + 'ms', fmt(d.se), '| D hp', d.D.hp, 'post', d.D.post, 'st', d.D.state, '| S hp', d.S.hp, 'post', d.S.post, 'st', d.S.state);
  check('timed guard deflects the bullet (deflect event)', d.se.some((e) => e.type === 'deflect' && e.defender === D.sid && e.wp === 'pistol'), d.pressed ? fmt(d.se) : 'guard never pressed');
  check('deflected bullet: D loses no hp and no posture', d.D.hp === 100 && d.D.post <= d.post0 + 0.5, 'hp ' + d.D.hp + ' post ' + d.post0 + ' -> ' + d.D.post);
  check('deflected bullet: shooter takes rebound posture (30 x 0.72 = 21.6) and recoil stun', d.S.post >= 19 && d.S.post <= 24 && (d.S.state === 'hit' || d.S.state === 'idle'), 'S post ' + d.S.post + ' st ' + d.S.state);

  // 3) rocket vs held guard -> block: 75 posture, no vitality
  await waitFor(() => D.me().post <= 0.5, 20000);
  let rb = await holdGuardShot('bazooka', 1.0, 3200);
  console.log('  [rocket vs HELD guard]', fmt(rb.se), '| D hp', rb.D.hp, 'post', rb.D.post, 'st', rb.D.state, '| S post', rb.S0, '->', rb.S.post, '| ammo', JSON.stringify(rb.S.ammo));
  check('rocket vs held guard = block event (no deflect)', rb.se.some((e) => e.type === 'block' && e.defender === D.sid && e.wp === 'bazooka') && !rb.se.some((e) => e.type === 'deflect'));
  check('blocked rocket: D takes no vitality damage (hp 100)', rb.D.hp === 100, 'hp ' + rb.D.hp);
  check('blocked rocket: D posture +75 (100 x 0.75)', rb.D.post >= 68 && rb.D.post <= 76, 'post ' + rb.D.post + ' st ' + rb.D.state);
  check('blocked rocket: shooter gains no posture', rb.S.post <= rb.S0 + 0.2, 'S post ' + rb.S0 + ' -> ' + rb.S.post);

  // 4) rocket vs timed guard -> deflect: nothing for D, heavy rebound for S
  await waitFor(() => D.me().post <= 0.5, 20000);
  S.send({ type: 'debug', op: 'cool', wp: 'bazooka' }); await sleep(400);
  let rd = await deflectShot('bazooka', 1.0, 0.13, 3600);
  console.log('  [rocket vs TIMED guard] pressed=' + rd.pressed + ' pressDist=' + rd.pressDist.toFixed(2), fmt(rd.se), '| D hp', rd.D.hp, 'post', rd.D.post, 'st', rd.D.state, '| S hp', rd.S.hp, 'post', rd.spost0, '->', rd.S.post, 'st', rd.S.state);
  check('timed guard deflects the rocket (deflect event, heavy)', rd.se.some((e) => e.type === 'deflect' && e.defender === D.sid && e.wp === 'bazooka' && e.heavy), rd.pressed ? fmt(rd.se) : 'guard never pressed');
  check('deflected rocket: D loses no hp and no posture', rd.D.hp === 100 && rd.D.post <= rd.post0 + 0.5, 'hp ' + rd.D.hp + ' post ' + rd.post0 + ' -> ' + rd.D.post);
  check('deflected rocket: shooter takes rebound posture (100 x 0.6 = 60) and recoil', rd.S.post >= 55 && rd.S.post <= 64 && (rd.S.state === 'hit' || rd.S.state === 'idle'), 'S post ' + rd.S.post + ' st ' + rd.S.state);

  // 5) clean rocket hit on an unguarded defender: full 75 vitality
  await sleep(1200);
  S.send({ type: 'debug', op: 'cool', wp: 'bazooka' }); await sleep(400);
  {
    await aimAt(S, D.me(), 1.0); await sleep(150);
    const ms = S.mark();
    S.act('use', S.me().aimYaw, 'bazooka');
    const t0 = performance.now();
    while (performance.now() - t0 < 3600) { await sleep(30); if (S.since(ms).some(done)) break; }
    await sleep(250);
    const evs = S.since(ms); const dd = D.me();
    console.log('  [rocket vs NO guard]', fmt(evs), '| D hp', dd.hp, 'post', dd.post, 'st', dd.state, '| S post', S.me().post);
    const hit = evs.find((e) => e.type === 'hit' && e.victim === D.sid);
    check('unguarded rocket hit deals 75 vitality (100 -> 25)', hit && Math.round(hit.amount) === 75 && dd.hp === 25, 'hp ' + dd.hp + ' hit ' + (hit && hit.amount));
    check('unguarded rocket hit is not reported as block/deflect', !evs.some((e) => e.type === 'block' || e.type === 'deflect'), fmt(evs));
  }
}
S.close(); D.close();
console.log('DONE fails=' + FAILS);
process.exit(FAILS ? 1 : 0);
