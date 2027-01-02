import { WebSocket } from 'ws';

// ─────────────────────────────────────────────────────────────────────────────
//  Ashen Oath — authoritative game simulation
//  One Node process hosts every room and ticks at 30 Hz.
// ─────────────────────────────────────────────────────────────────────────────

export const TICK_RATE = 30;
const TICK_MS = 1000 / TICK_RATE;
/** Max grid slots a single timer wake-up may replay when the host stalled. */
const MAX_CATCHUP_TICKS = 3;
const ARENA_RADIUS = 21.5;
const PLAYER_RADIUS = 0.48;
const GRAVITY = 26;
// Deflect window: 18 frames at 60 FPS (was 12 — too tight to read a swing on a slow client).
// Releasing guard without a successful deflect shrinks the next window to 7 frames, then to 0
// (rapid tapping); it resets after 0.55 s or on a deflect.
const DEFLECT_WINDOW = 0.3;
const DEFLECT_WINDOW_SHRUNK = 0.11;
const DEFLECT_SPAM_RESET = 0.55;
// Minimum time the guard stays physically up after every press, even if the button is let go at
// once (Sekiro-like). A tapped block can no longer snap the stance up-down-up to spam deflects:
// every raise lasts at least this long, and holding the button keeps it up as long as it is held.
const GUARD_MIN_HOLD = 0.3;
const BROKEN_DURATION = 3.0;
// The first seconds of a posture break are a hard stun that nothing can cut short: dodge presses
// inside this window are queued and come out the instant it closes, cancelling the rest of the
// break with a normal full step. Broken fighters are deathblow-open until the break ends.
const BROKEN_MIN = 2.0;
// Deathblow is only offered against a posture-broken foe inside this close radius AND forward
// sector, so a bystander facing elsewhere never steals a kill by accident. The HUD uses the
// same three numbers to decide whether to show the red prompt / arm the attack button.
const EXEC_RANGE = 3.4;
const EXEC_DOT = 0.5; // cos(60°): aim must be within ±60° of the broken foe
const EXEC_DY = 1.6;
const FFA_SCORE_LIMIT = 12;
const FFA_TIME_LIMIT = 360;
const DUEL_TIME_LIMIT = 95;

// Arenas (must match src/game/maps.ts) — lobby-wide selection, broadcast with every welcome.
export const MAP_IDS = ['courtyard', 'shrine', 'sunset', 'blossom', 'dojo'];
const TRAIN_VARIANTS = ['spar', 'solo', 'dummy', 'bot', 'deflect'];
const DIFFICULTIES = ['easy', 'normal', 'hard', 'master'];
// Training bots draw their stats from the chosen difficulty (normal ≈ the old default sparring brother).
const DIFFICULTY_STATS = {
  easy: { skill: 0.18, aggression: 0.45, reaction: 0.3 },
  normal: { skill: 0.42, aggression: 0.72, reaction: 0.21 },
  hard: { skill: 0.68, aggression: 0.9, reaction: 0.145 },
  master: { skill: 0.9, aggression: 1.0, reaction: 0.09 },
};
const TRAIN_BOTS = { spar: 3, solo: 0, dummy: 1, bot: 1, deflect: 1 };

const OBSTACLES = [
  { x: -8.5, z: -8.5, r: 1.05 },
  { x: 8.5, z: -8.5, r: 1.05 },
  { x: -8.5, z: 8.5, r: 1.05 },
  { x: 8.5, z: 8.5, r: 1.05 },
];

// Spawns stay off the diagonals through the corner braziers (±8.5, ±8.5): a player facing the
// centre with the camera behind them would otherwise have a brazier fill the screen.
const FFA_SPAWNS = [
  [0, 15], [15, 0], [0, -15], [-15, 0],
  [13, 9], [9, 13], [-9, 13], [-13, 9],
  [-13, -9], [-9, -13], [9, -13], [13, -9],
  [0, 7.5], [7.5, 0], [0, -7.5], [-7.5, 0],
];

const DUEL_SPAWNS = [
  { x: 0, z: 4.6, yaw: Math.PI },
  { x: 0, z: -4.6, yaw: 0 },
];

const SPECTATOR_SPOTS = [
  [-6, 19.3], [0, 20], [6, 19.3], [-11, 18.3], [11, 18.3],
];

// Katana moveset. Timings mirror the authored clips in src/game/voxelClips.ts (hit = contact
// frame, dur = whole clip). The light string is five hits: four cuts ending in a spinning finisher.
// Sword tempo: the whole katana moveset runs on a 1.35× slower clock than the raw clip lengths
// (dur, hit, lungeTime, lunge distance and hitStun all scale together, so every hit/dur fraction the
// client warps its clips against stays valid). Closer to Sekiro's deliberate cuts; sidearms untouched.
const ATTACKS = {
  light: [
    // Blocked cuts now chip a little vitality through the guard (chip = fraction of dmg) — a held
    // block is not free, so letting the guard soak slash after slash loses health slowly.
    { dur: 0.62, hit: 0.189, dmg: 11, posture: 9, range: 2.8, arc: 120, lunge: 0.7425, lungeTime: 0.216, hitStun: 0.486, chip: 0.12, track: 12 },
    { dur: 0.594, hit: 0.189, dmg: 12, posture: 10, range: 2.9, arc: 120, lunge: 0.81, lungeTime: 0.216, hitStun: 0.513, chip: 0.12, track: 12 },
    { dur: 0.756, hit: 0.27, dmg: 15, posture: 14, range: 3.05, arc: 100, lunge: 1.1475, lungeTime: 0.27, hitStun: 0.621, chip: 0.14, track: 11 },
    { dur: 0.729, hit: 0.2565, dmg: 16, posture: 15, range: 3.05, arc: 100, lunge: 1.1475, lungeTime: 0.27, hitStun: 0.648, chip: 0.14, track: 11 },
    { dur: 0.999, hit: 0.378, dmg: 22, posture: 24, range: 3.2, arc: 150, lunge: 1.6875, lungeTime: 0.351, hitStun: 0.837, chip: 0.15, track: 10 },
  ],
  // Q / Heavy slot: the Sekiro thrust — a committed lunging pierce with long reach and heavy
  // posture damage. A plain block does not stop it: deflect it, sidestep it, or forward-dodge
  // through it for a Mikiri Counter. (Older clients still send 'heavy'; tryAttack aliases it.)
  thrust: { dur: 0.837, hit: 0.324, dmg: 20, posture: 26, range: 4.4, arc: 44, lunge: 2.97, lungeTime: 0.324, hitStun: 0.675, chip: 0.25, thrust: true },
  // Combat Art (Guard + Attack): a wide spinning cut that is easy to weave into a string.
  art: { dur: 0.918, hit: 0.297, dmg: 24, posture: 32, range: 3.35, arc: 210, lunge: 2.025, lungeTime: 0.297, hitStun: 0.81, chip: 0.25 },
  // Jump attack (Plunging/Leaping Slash): any sword press while airborne becomes a downward
  // diving cut. Short wind-up, generous arc, and the body is driven forward then slammed into the
  // ground — the counter to a whiffed sweep or a turtling foe, and the follow-up to a Head Stomp.
  aerial: { dur: 0.756, hit: 0.189, dmg: 21, posture: 20, range: 3.3, arc: 150, lunge: 0, lungeTime: 0.001, hitStun: 0.7425, chip: 0.25, track: 10 },
};

// Perilous attacks — announced with a red warning and an audio cue the moment they start:
//   thrust — a lunging pierce: never blockable; deflect it or answer with a forward-dodge Mikiri Counter.
//   sweep  — a low circular sweep: never blockable or deflectable; jump over it. Jump again in the
//            air above the attacker for a Head Stomp (heavy posture damage).
//   grab   — a lunging seize: cannot be blocked, deflected or countered; evade it (dodge, sprint, jump).
const PERILOUS = {
  thrust: { dur: 0.972, hit: 0.567, dmg: 26, posture: 34, range: 4.6, arc: 50, lunge: 3.51, lungeTime: 0.54, hitStun: 0.675, chip: 0, peril: 'thrust', track: 6 },
  sweep: { dur: 1.053, hit: 0.486, dmg: 24, posture: 30, range: 3.5, arc: 220, lunge: 1.35, lungeTime: 0.405, hitStun: 0.702, chip: 0, peril: 'sweep', track: 7 },
  grab: { dur: 1.161, hit: 0.54, dmg: 26, posture: 20, range: 2.9, arc: 70, lunge: 2.7, lungeTime: 0.459, hitStun: 0.864, chip: 0, peril: 'grab', track: 5 },
};
// Stagger lengths (seconds). A perfect deflect throws the attacker off balance: a light cut recoils
// briefly, a heavy blow much longer (the defender's counter window). A heavy blow that is merely
// BLOCKED drives the guard into their own weapon for GUARD_STAGGER, then the held guard resumes.
// Parried attacker: recoil stagger (long enough that the next mash lands late), pushed back
// DEFLECT_RECOIL_* metres, string and buffered follow-ups wiped.
const DEFLECT_STUN_LIGHT = 0.62;
const DEFLECT_STUN_HEAVY = 0.88;
const DEFLECT_RECOIL_LIGHT = 0.55;
const DEFLECT_RECOIL_HEAVY = 0.95;
const GUARD_STAGGER = 0.30;
const MIKIRI_POSTURE = 42; // posture dealt to a thrusting attacker by a Mikiri Counter
const MIKIRI_DURATION = 1.3; // defender's counter animation window (K_Mikiri is cut to hit at 0.22 s)
const MIKIRI_HIT = 0.22; // stomp contact
const MIKIRI_STUN = 1.1; // "penalty time": the attacker is pinned underfoot and helpless
const MIKIRI_BROKEN_PENALTY = 0.7; // extra broken seconds when a Mikiri breaks the attacker's posture
const MIKIRI_RADIUS = 3.6; // close radius in which a dodge press catches an in-flight thrust
const MIKIRI_EARLY = 0.42; // the counter may be pressed this long before the thrust lands ...
const MIKIRI_LATE = 0.1; // ... and up to this long after
const STOMP_POSTURE = 38; // posture dealt by a Head Stomp
// Posture dealt to the ATTACKER whose blow is deflected (percent of a full posture bar):
// ~22 for a light cut, ~35 for a heavy / thrust / Combat Art. A parried fighter always pays.
const DEFLECT_POSTURE_LIGHT = 22;
const DEFLECT_POSTURE_HEAVY = 35;
const HIT_POSTURE = 1.0; // a clean hit also shakes the victim's posture by this share of spec.posture
// Pressing attack again shortly after a light swing ends continues the string (0→1→2→3→4) instead
// of restarting at the first cut — so mashing never snaps back to step 0 just because the next
// press arrived a beat late. Any hit taken, dodge or guard press clears the grace.
const COMBO_GRACE = 0.38;
// Sekiro-style resurrection (lobby setting 0..3): when a lethal blow lands and the fighter still
// carries a charge, they stay in the fight — back on their feet at half vitality after a short
// get-up, briefly invulnerable. Only when the last charge is spent does the kill count.
const RES_MAX = 3;
const RES_HP = 0.5;
const RESURRECT_DURATION = 1.3;
const RESURRECT_INVULN = 0.8;

// ── Sidearms (the lobby armory) ──────────────────────────────────────────────
// Optional weapons for the heavy slot. The katana is always there (light + heavy); sidearms
// never roll at random — each one is switched on for the whole lobby from the Armory on the
// menu, used with its own key (1/2/3), and has its own cooldown. All are telegraphed by their
// wind-up (`hit`) and announced with a `sidearm` event when triggered:
//   mallet  — squeaky toy mallet: a slow bonk with huge posture damage, blockable & deflectable.
//   pistol  — a flintlock: a clean hit drops a fighter, blockable & deflectable from the front.
//   bazooka — slow rocket, AoE blast. A guard facing it can block the direct hit (chip + posture,
//             shoved back) or deflect it on a fresh press; the splash still catches bystanders — dodge or run.
const SIDEARM_ORDER = ['mallet', 'pistol', 'bazooka'];
// Sidearms are drawn with a fixed magazine instead of a cooldown: `ammo` is what you carry for the
// round (refilled on every spawn / respawn). No timers, no waiting — just a finite number of uses.
//   mallet  — posture pressure only (clean bonk = 0 vitality, big posture + stagger). Once the
//             target is under 25% vitality the bonk turns into a finisher: 10% vitality.
//   pistol  — 20% of a full vitality bar per bullet. Blocked: posture only. Deflected: nothing.
//   bazooka — one rocket. 75% vitality on a clean hit; 75% posture when blocked; nothing when
//             deflected (the shooter eats the recoil posture instead). Splash falls off with distance.
const SIDEARMS = {
  mallet:  { name: 'Squeaky Mallet', ammo: 2, dur: 1.0, hit: 0.55, dmg: 0, posture: 60, range: 3.2, arc: 100, lunge: 0.95, lungeTime: 0.3, hitStun: 0.55, chip: 0, track: 7, finishHpFrac: 0.25, finishDmg: 10 },
  // Shots travel the whole arena (range 80 > the 43 m diameter) and along the shooter's aim pitch.
  // The bullet is fast (90 m/s: a near-instant line to the target, still sub-stepped so it cannot
  // tunnel), the rocket slow (15 m/s) so it can be read, sidestepped or deflected on reaction.
  pistol:  { name: 'Flintlock', ammo: 3, dur: 0.95, hit: 0.6, dmg: 20, posture: 30, projectile: 'bullet', speed: 90, range: 80, lunge: 0, lungeTime: 0.001, hitStun: 0.55, chip: 0, track: 6, reflect: 0.72 },
  bazooka: { name: 'Bazooka', ammo: 1, dur: 1.65, hit: 1.0, dmg: 75, posture: 100, blockPosture: 0.75, projectile: 'rocket', speed: 15, range: 80, aoe: 3.1, lunge: 0, lungeTime: 0.001, hitStun: 0.7, chip: 0, track: 4, reflect: 0.6 },
};
const freshAmmo = () => Object.fromEntries(SIDEARM_ORDER.map((wp) => [wp, SIDEARMS[wp].ammo]));
// A deflected sidearm blow staggers its shooter for this long — sidearms keep their own tuned recoil
// and are NOT part of the katana parry rework (DEFLECT_STUN_* above apply to sword blows only).
const SIDEARM_DEFLECT_STUN = 0.6;
// ... and the mallet's bonk rebounds its full listed posture × 1.05 onto the swinger (60 → 63), as before.
const SIDEARM_DEFLECT_REFLECT = 1.05;
// A rocket stopped by a held guard (not a perfect deflect): the rider takes a quarter of the blast
// in vitality (may kill), 75% of their posture bar, and the guard rocks for GUARD_STAGGER.
const ROCKET_BLOCK_DMG = 25;
// Lobby settings (FFA match rules + per-spawn loadout). Defaults match the classic values, so a
// fresh server plays exactly like before until a host changes something.
const FFA_RULES_DEFAULT = { kills: FFA_SCORE_LIMIT, time: FFA_TIME_LIMIT }; // time 0 = no clock
const FFA_TIME_CHOICES = [0, 180, 360, 600, 900];
const GOURDS_DEFAULT = 3;
const GOURDS_MAX = 5;
const AMMO_LIMITS = { mallet: [1, 6], pistol: [1, 8], bazooka: [1, 4] };
const DUEL_ROUND_CHOICES = [1, 3, 5]; // single duel, best of 3, best of 5
const REMATCH_RESULTS_SECONDS = 14; // how long the FFA results screen waits for someone to press Play again
const VOTE_SECONDS = 10; // map vote window once the first player is ready

const BOT_NAMES = [
  'Kurogane', 'Yoru', 'Shiba', 'Onibi', 'Kagerō', 'Tsubaki', 'Gin', 'Rin',
  'Akane', 'Karasu', 'Hotaru', 'Sora', 'Murasame', 'Yuki', 'Riku', 'Hibiki',
];
const COLORS = ['#e7b25a', '#5fb8ff', '#ff6b6b', '#8de08a', '#c99bff', '#ff9f5a', '#55d6c2', '#f07ab8', '#d8d2c0', '#9db4ff'];

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[(Math.random() * arr.length) | 0];
const dist2 = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const normAngle = (a) => {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
};
const lerpAngle = (a, b, t) => a + normAngle(b - a) * clamp(t, 0, 1);

function sanitizeName(raw) {
  const s = String(raw ?? '').replace(/[^\p{L}\p{N} _\-'.]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  return s || 'Ronin';
}

let nextId = 1;
function makeId(prefix = 'p') {
  return `${prefix}${(nextId++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

function attackSpec(p) {
  if (p.attackKind === 'side') return (p.attackWeapon && SIDEARMS[p.attackWeapon]) || ATTACKS.thrust;
  if (p.attackKind === 'thrust' || p.attackKind === 'heavy') return ATTACKS.thrust;
  if (p.attackKind === 'art') return ATTACKS.art;
  if (p.attackKind === 'aerial') return ATTACKS.aerial;
  if (p.attackKind === 'perilous') return PERILOUS[p.perilKind] || PERILOUS.thrust;
  return ATTACKS.light[p.attackStep] ?? ATTACKS.light[0];
}

/** Is this swing a thrust (charged thrust or perilous thrust)? Thrusts beat a plain block. */
function isThrustSpec(spec) {
  return spec.thrust === true || spec.peril === 'thrust';
}

/** Is the defender's guard still inside a live deflect window? A tap that already got spent
 *  (guardUsed) or a shrunk-to-zero window after guard spam cannot deflect. */
function deflectOpen(q, now) {
  return q.deflectArmed && !q.guardUsed && q.deflectWindow > 0 && now - q.guardStart <= q.deflectWindow + 0.0001;
}

/** A successful deflect consumes the window and clears any accumulated guard-spam penalty. The
 *  guard itself stays up: a deflect never drops a held guard, it only disarms the deflect window. */
function useDeflect(q) {
  q.deflectArmed = false;
  q.guardUsed = true;
  q.guardTap = 0;
}

/** Is a held guard physically up? Standing guard, or the brief recoil after blocking a heavy blow —
 *  the recoil never cancels the block, so a held guard keeps soaking hits until posture breaks. */
function guardUp(q) {
  return q.guard && (q.state === 'idle' || (q.state === 'hit' && q.hitKind === 'guard' && q.actionDur > 0));
}

export function createPlayer({ id, name, isBot = false, ws = null, slot = 0 }) {
  return {
    id, name, isBot, ws, room: null,
    color: COLORS[slot % COLORS.length],
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
    yaw: 0, aimYaw: 0, aimPitch: 0, aimShotYaw: null, lock: false,
    moveX: 0, moveZ: 0, sprint: false,
    hp: 100, maxHp: 100, posture: 0, maxPosture: 100,
    guard: false, guardHeld: false, guardStart: -10, guardMinUntil: 0, deflectArmed: false, guardUsed: false,
    guardTap: 0, guardResetAt: 0, deflectWindow: DEFLECT_WINDOW,
    perilKind: '',
    state: 'idle', actionStart: 0, actionDur: 0, attackKind: 'light', attackStep: 0,
    attackWeapon: 'sword', ammo: freshAmmo(),
    hitAt: 0, hitDone: false, queuedNext: '', healBuf: null, attackBuf: null, hitKind: '',
    comboStep: -1, comboUntil: 0, comboNext: 0, equipped: '',
    res: 0,
    deathblowTarget: null, healAt: 0, healDone: false,
    dodgeX: 0, dodgeZ: 0, dodgeCdUntil: 0, invulnUntil: 0, airJumped: false,
    brokenDodge: false, brokenQueue: null,
    healCharges: 3,
    kills: 0, deaths: 0, score: 0, matchWins: 0, streak: 0,
    respawnAt: 0, lastHitBy: null, lastDamagedAt: -10, lastPostureDamageAt: -10,
    lastInputAt: 0, lastSeq: -1, spectating: false,
    bot: isBot ? makeBot() : null,
  };
}

function makeBot() {
  const skill = rand(0.28, 0.62);
  return {
    // training roles: 'spar' (3 rotating brothers), 'dummy' (regenerating target), 'bot' (free fighter), 'deflect' (parry partner)
    role: 'spar',
    skill,
    aggression: rand(0.55, 0.95),
    reaction: rand(0.16, 0.28),
    thinkAt: 0,
    targetId: null,
    strafe: Math.random() < 0.5 ? -1 : 1,
    strafeUntil: 0,
    guardUntil: 0,
    guardPlannedFor: -1,
    guardRolled: false,
    comboLeft: 0,
    nextAttackAt: 0,
    dodgeRolled: false,
    dodgeAt: -1,
    brokenDodgeAt: 0, // timestamp for a broken bot's escape dash (0 = not yet planned)
    nextDodgeAt: 0,
    heavyBias: Math.random(),
    retreatUntil: 0,
    restUntil: 0,
    sparAttacked: false,
    chainPaused: false,
  };
}

export class GameServer {
  constructor() {
    this.rooms = new Map();
    this.clients = new Map();
    // Every open socket (in a room or not) hears armory changes; the armory is lobby-wide.
    this.sockets = new Set();
    this.arsenal = new Set(); // enabled sidearms; empty = katana only
    this.resurrections = 0; // lobby-wide Sekiro-style resurrections per fighter (0..3)
    this.map = 'courtyard'; // lobby-wide arena
    this.ffaRules = { ...FFA_RULES_DEFAULT }; // FFA: kills to win + optional clock (time 0 = none)
    this.gourds = GOURDS_DEFAULT; // heal charges per spawn (lobby-wide)
    this.ammo = freshAmmo(); // sidearm rounds per spawn (lobby-wide)
    this.duelRounds = 1; // duel series length: 1 = single duel, 3 = best of 3, 5 = best of 5
    // Test hooks (scripts/smoke.mjs): only active when the server is started with `--test`
    // or ASHEN_TEST=1. They fast-forward a match (score / vitality) — never touch the UI.
    // The same simulation also runs inside the phone app's host worker (a browser Worker), where
    // Node's `process` does not exist — test hooks simply stay off there.
    this.testMode = typeof process !== 'undefined' && (process.argv.includes('--test') || process.env.ASHEN_TEST === '1');
    this.rooms.set('ffa', new Room(this, 'ffa', 'ffa'));
    this.rooms.set('duel', new Room(this, 'duel', 'duel'));
    // LAN wait-rooms: no bots and no match until at least two humans have joined. They are kept
    // separate from the default bot-filled rooms so a solo player still gets an instant match.
    this.rooms.set('ffa-wait', new Room(this, 'ffa-wait', 'ffa', { wait: true }));
    this.rooms.set('duel-wait', new Room(this, 'duel-wait', 'duel', { wait: true }));
    // 30 Hz fixed-grid scheduler with bounded catch-up. On Windows a plain setInterval(33.3) is
    // quantised by the ~15.6 ms timer tick and stretched by CPU contention, so ticks actually landed
    // every 30-50 ms with stalls of 150+ ms — LAN clients rendered that as remote bodies freezing
    // and then popping. Ticks are scheduled against a fixed grid; when a timer fires late, the
    // missed grid slots run back-to-back so the long-run rate stays 30 Hz.
    this.lastTick = performance.now() / 1000;
    this.gridAt = performance.now() + TICK_MS;
    this.timer = null;
    this.armTimer();
  }

  armTimer() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.onTimer(), Math.max(0, this.gridAt - performance.now()));
  }

  onTimer() {
    let ran = 0;
    // Run every grid slot that is due (at most 3 back-to-back). The tick uses wall-clock dt, so
    // burst ticks advance only a little and simulation speed stays tied to real time.
    while (performance.now() >= this.gridAt - 0.5 && ran < MAX_CATCHUP_TICKS) {
      this.tick();
      this.gridAt += TICK_MS;
      ran++;
    }
    // Far behind (the host was suspended or starved for a long stretch): jump the grid forward
    // instead of trying to replay the missed slots.
    if (performance.now() - this.gridAt > 250) this.gridAt = performance.now() + TICK_MS;
    this.armTimer();
  }

  stop() {
    clearTimeout(this.timer);
  }

  tick() {
    const now = performance.now() / 1000;
    const dt = clamp(now - this.lastTick, 0.001, 0.1);
    this.lastTick = now;
    for (const room of this.rooms.values()) {
      try {
        room.tick(now, dt);
      } catch (err) {
        console.error('[room]', room.id, err);
      }
    }
  }

  attach(wss) {
    wss.on('connection', (ws) => {
      ws.isAlive = true;
      this.sockets.add(ws);
      this.send(ws, { type: 'arsenal', list: this.arsenalList() });
      this.send(ws, { type: 'res', n: this.resurrections });
      this.send(ws, { type: 'map', map: this.map });
      this.send(ws, { type: 'ffaRules', ...this.ffaRules });
      this.send(ws, { type: 'duelRounds', n: this.duelRounds });
      this.send(ws, { type: 'loadout', gourds: this.gourds, ammo: { ...this.ammo } });
      ws.missedPongs = 0;
      ws.on('pong', () => { ws.isAlive = true; ws.missedPongs = 0; });
      ws.on('message', (raw) => this.onMessage(ws, raw));
      ws.on('close', () => this.onClose(ws));
      ws.on('error', () => {});
    });
    this.wss = wss;
    this.heartbeat = setInterval(() => {
      for (const ws of wss.clients) {
        // A slow device (or a busy background tab) can stall long enough to miss one ping round;
        // only drop a socket that has stayed silent for two full rounds.
        if (ws.isAlive === false) {
          ws.missedPongs = (ws.missedPongs || 0) + 1;
          if (ws.missedPongs >= 2) { ws.terminate(); continue; }
        }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
      }
    }, 15000);
  }

  send(ws, msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  /** Sidearms enabled for every room in this lobby, in canonical key order. */
  arsenalList() {
    return SIDEARM_ORDER.filter((wp) => this.arsenal.has(wp));
  }

  /** Armory toggle. `wp` is a sidearm id, or the preset 'all' / 'none'; broadcast to every socket. */
  setArsenal(wp, on = true) {
    if (wp === 'all' || wp === 'none') {
      this.arsenal.clear();
      if (wp === 'all') for (const id of SIDEARM_ORDER) this.arsenal.add(id);
    } else if (SIDEARMS[wp]) {
      if (on) this.arsenal.add(wp);
      else this.arsenal.delete(wp);
    } else {
      return;
    }
    const list = this.arsenalList();
    for (const ws of this.sockets) this.send(ws, { type: 'arsenal', list });
  }

  /** Sekiro-style resurrections per fighter for the whole lobby (0..3); broadcast to every socket. */
  setRes(n) {
    const v = Math.max(0, Math.min(RES_MAX, Math.floor(Number(n) || 0)));
    if (v === this.resurrections) return;
    this.resurrections = v;
    for (const ws of this.sockets) this.send(ws, { type: 'res', n: v });
  }

  /** Arena selection. Validated against MAP_IDS; broadcast to every socket (lobby-wide). */
  setMap(map) {
    if (!MAP_IDS.includes(map)) return;
    this.map = map;
    for (const ws of this.sockets) this.send(ws, { type: 'map', map });
  }

  /** FFA match rules: kills to win (3..50) and an optional clock in seconds (0 = none). */
  setFfaRules(partial = {}) {
    const next = { ...this.ffaRules };
    if (partial.kills !== undefined) {
      const k = Math.floor(Number(partial.kills));
      if (Number.isFinite(k)) next.kills = Math.max(3, Math.min(50, k));
    }
    if (partial.time !== undefined) {
      const t = Math.floor(Number(partial.time));
      if (FFA_TIME_CHOICES.includes(t)) next.time = t;
    }
    if (next.kills === this.ffaRules.kills && next.time === this.ffaRules.time) return;
    this.ffaRules = next;
    for (const ws of this.sockets) this.send(ws, { type: 'ffaRules', ...next });
  }

  /** Duel series length: 1 (single), 3 (best of 3) or 5 (best of 5). Applies from the next match. */
  setDuelRounds(n) {
    const v = Math.floor(Number(n));
    if (!DUEL_ROUND_CHOICES.includes(v) || v === this.duelRounds) return;
    this.duelRounds = v;
    for (const ws of this.sockets) this.send(ws, { type: 'duelRounds', n: v });
  }

  /** A fresh per-spawn ammo pouch using the lobby's sidearm counts. */
  ammoFor() { return { ...this.ammo }; }

  /** Gourds (heal charges) per spawn, 0..5 — lobby-wide. */
  setGourds(n) {
    const v = Math.max(0, Math.min(GOURDS_MAX, Math.floor(Number(n))));
    if (!Number.isFinite(v) || v === this.gourds) return;
    this.gourds = v;
    for (const ws of this.sockets) this.send(ws, { type: 'loadout', gourds: this.gourds, ammo: { ...this.ammo } });
  }

  /** Rounds per spawn for one sidearm (lobby-wide). */
  setAmmo(wp, count) {
    const lim = AMMO_LIMITS[wp];
    if (!lim) return;
    const v = Math.max(lim[0], Math.min(lim[1], Math.floor(Number(count))));
    if (!Number.isFinite(v) || v === this.ammo[wp]) return;
    this.ammo[wp] = v;
    for (const ws of this.sockets) this.send(ws, { type: 'loadout', gourds: this.gourds, ammo: { ...this.ammo } });
  }

  /** Read-only roster for the LAN lobby panel (GET /api/lobby). */
  lobbyInfo() {
    const out = [];
    for (const room of this.rooms.values()) {
      const players = [...room.players.values()];
      const humans = players.filter((p) => !p.isBot);
      const bots = players.length - humans.length;
      if ((room.private || room.wait) && humans.length === 0) continue;
      out.push({
        id: room.id,
        mode: room.type,
        map: this.map,
        phase: room.phase,
        wait: !!room.wait,
        train: room.type === 'training' ? room.train : undefined,
        difficulty: room.type === 'training' ? room.difficulty : undefined,
        private: !!room.private,
        arsenal: this.arsenalList(),
        res: this.resurrections,
        humans: humans.map((p) => ({ name: p.name })),
        bots,
      });
    }
    return { ok: true, map: this.map, arsenal: this.arsenalList(), res: this.resurrections, ffa: { ...this.ffaRules }, gourds: this.gourds, ammo: { ...this.ammo }, duelRounds: this.duelRounds, rooms: out };
  }

  onMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    try {
      if (msg.type === 'arsenal') return this.setArsenal(msg.wp ?? msg.preset, msg.on !== false);
      if (msg.type === 'res') return this.setRes(msg.n);
      if (msg.type === 'setMap') return this.setMap(msg.map);
      if (msg.type === 'ffaRules') return this.setFfaRules(msg);
      if (msg.type === 'gourds') return this.setGourds(msg.n);
      if (msg.type === 'ammo') return this.setAmmo(msg.wp, msg.n);
      if (msg.type === 'duelRounds') return this.setDuelRounds(msg.n);
      if (msg.type === 'join') return this.onJoin(ws, msg);
      const client = this.clients.get(ws);
      if (!client) return;
      const p = client.player;
      if (!p || !p.room) return;

      switch (msg.type) {
        case 'input':
          if (p.spectating) return;
          p.moveX = clamp(Number(msg.x) || 0, -1, 1);
          p.moveZ = clamp(Number(msg.z) || 0, -1, 1);
          p.sprint = !!msg.sprint;
          p.lock = !!msg.lock;
          if (Number.isFinite(msg.aimYaw)) p.aimYaw = msg.aimYaw;
          // Vertical aim (client convention: positive pitch looks down). Firearms shoot along it.
          if (Number.isFinite(msg.pitch)) p.aimPitch = clamp(msg.pitch, -1.1, 1.2);
          // Converged shot heading (muzzle → crosshair target); null falls back to the body yaw.
          if (Number.isFinite(msg.shotYaw)) p.aimShotYaw = msg.shotYaw;
          p.lastInputAt = performance.now() / 1000;
          break;
        case 'act':
          if (p.spectating) return;
          if (Number.isFinite(msg.aimYaw)) p.aimYaw = msg.aimYaw;
          p.room.onAct(p, msg.act, msg, performance.now() / 1000);
          break;
        case 'ping':
          this.send(ws, { type: 'pong', t: msg.t, c: performance.now() / 1000 });
          break;
        case 'leave':
          this.leaveRoom(p, 'left');
          this.send(ws, { type: 'left' });
          break;
        case 'chat':
          if (p.room) {
            const text = String(msg.text ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 90);
            if (text) p.room.emit({ type: 'chat', from: p.id, name: p.name, text });
          }
          break;
        case 'ready':
          p.room.markReady(p);
          break;
        case 'vote':
          p.room.castVote(p, msg.map);
          break;
        case 'debug':
          if (this.testMode) this.onDebug(p, msg);
          break;
      }
    } catch (err) {
      console.error('[message]', err);
    }
  }

  // Test-only fast-forward hooks (see `testMode`). Everything downstream — round end, duel end,
  // results, requeueing — still runs through the normal simulation and event pipeline.
  onDebug(p, msg) {
    const room = p.room;
    if (!room) return;
    const now = performance.now() / 1000;
    switch (msg.op) {
      case 'ffaKills': {
        if (room.type === 'duel' || p.spectating) return;
        const kills = clamp(Math.floor(Number(msg.kills) || 0), 0, 999);
        p.kills = kills;
        p.score = kills;
        break;
      }
      case 'duelKo': {
        // Drop a fighter's vitality to zero mid-duel: `target: 'self'` throws the fight.
        if (room.type !== 'duel' || room.phase !== 'live') return;
        if (!room.fighterIds.includes(p.id)) return;
        const foeId = room.fighterIds.find((id) => id !== p.id);
        const foe = foeId ? room.players.get(foeId) : null;
        const target = msg.target === 'self' ? p : foe;
        if (!target || target.state === 'dead') return;
        room.killPlayer(target, target === p ? foe : p, now, 'ko');
        break;
      }
      case 'sparHold': {
        // Hold the sparring brothers back (or release them) so the smoke test can check controls,
        // damage and drinking without a brother's swing landing in the middle of a measured action.
        if (room.type !== 'training') return;
        room.sparHold = !!msg.hold;
        if (room.sparHold) { room.sparTurnId = null; room.sparTurnUntil = 0; }
        break;
      }
      case 'cool': {
        // Refill the requester's sidearm ammo (one weapon when `wp` is given, else all).
        if (msg.wp && SIDEARMS[msg.wp]) p.ammo[msg.wp] = this.ammoFor()[msg.wp];
        else p.ammo = this.ammoFor();
        break;
      }
      default:
        break;
    }
  }

  onJoin(ws, msg) {
    // A socket can only hold one seat at a time.
    const prev = this.clients.get(ws);
    if (prev?.player) this.leaveRoom(prev.player, 'switched');

    const mode = msg.mode === 'training' ? 'training' : msg.mode === 'duel' ? 'duel' : 'ffa';
    const name = sanitizeName(msg.name);

    if (mode === 'training') {
      const train = TRAIN_VARIANTS.includes(msg.train) ? msg.train : 'spar';
      const difficulty = DIFFICULTIES.includes(msg.difficulty) ? msg.difficulty : 'normal';
      const id = makeId('tr');
      const room = new Room(this, id, 'training', { private: true, train, difficulty });
      this.rooms.set(id, room);
      const p = createPlayer({ id: makeId('p'), name, ws, slot: 0 });
      this.clients.set(ws, { player: p, roomId: id });
      room.addHuman(p, true);
      return;
    }

    // LAN: `fill: 'wait'` puts the player in the no-bots waiting room for that mode so friends can
    // join the same room; omitted / 'bots' keeps the instant bot-filled room (the default).
    const wait = msg.fill === 'wait';
    const room = this.rooms.get(wait ? `${mode}-wait` : mode);
    if (!room || room.isFull(mode)) {
      this.send(ws, { type: 'error', message: mode === 'ffa' ? 'The FFA arena is full (8 fighters).' : 'The duel hall is full.' });
      return;
    }
    const slot = room.nextColorSlot++;
    const p = createPlayer({ id: makeId('p'), name, ws, slot });
    this.clients.set(ws, { player: p, roomId: room.id });
    room.addHuman(p, false);
  }

  onClose(ws) {
    this.sockets.delete(ws);
    const client = this.clients.get(ws);
    if (!client) return;
    this.clients.delete(ws);
    this.leaveRoom(client.player, 'disconnected');
    ws.isAlive = true;
  }

  leaveRoom(p, reason) {
    if (p.room) {
      const room = p.room;
      room.removePlayer(p, reason);
      if (room.private) {
        for (const other of [...room.players.values()]) {
          if (other.ws && other.ws !== p.ws) this.clients.delete(other.ws);
        }
        this.rooms.delete(room.id);
      }
    }
    p.room = null;
    if (p.ws) this.clients.delete(p.ws);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Room
// ─────────────────────────────────────────────────────────────────────────────

class Room {
  constructor(game, id, type, { private: isPrivate = false, train = 'spar', difficulty = 'normal', wait = false } = {}) {
    this.game = game;
    this.id = id;
    this.type = type; // 'ffa' | 'duel' | 'training'
    this.private = isPrivate;
    /** LAN wait-room: humans gather and can walk around; no bots, the match starts at 2 humans. */
    this.wait = wait;
    this.train = TRAIN_VARIANTS.includes(train) ? train : 'spar';
    this.difficulty = DIFFICULTIES.includes(difficulty) ? difficulty : 'normal';
    this.players = new Map();
    this.events = [];
    this.humans = 0;
    this.nextColorSlot = 1;
    this.displayId = 0;

    // match state
    this.phase = wait ? 'lobby' : 'idle'; // idle | lobby | countdown | live | roundEnd | ended
    this.phaseEnd = 0;
    this.roundStart = 0;
    this.roundEndsAt = 0;
    this.winnerId = null;
    this.loserId = null;
    this.roundMessage = '';
    // duel series (best of N): round wins for the two fighters in the current match
    this.duelRoundWins = new Map();
    this.duelBestOf = 1;
    this.duelNextRound = false;
    // after-match map vote (FFA): who pressed Play again, and which arena each of them picked
    this.ready = new Set();
    this.votes = new Map();
    this.voteOpen = false;
    this.voteEndsAt = 0;
    this.voteWinner = null;
    this.lobbyNeedsReady = false;
    this.lastSnapshotKey = '';

    // duel bookkeeping
    this.fighterIds = [];
    this.queue = [];
    this.championId = null;
    this.botCounter = 1;
    this.roundSerial = 0;
    this.killFeed = [];

    // training: the sparring brothers take turns — only the turn holder attacks the trainee
    this.sparTurnId = null;
    this.sparLastId = null;
    this.sparTurnUntil = 0;
    // test-only (debug op `sparHold`): no brother takes a turn, so they circle without swinging
    this.sparHold = false;

    // live trick-weapon shots (pistol bullets / bazooka rockets), stepped every tick
    this.projectiles = [];
    // simulation time of the last tick — guards raised after it start on the next tick
    this.simAt = -10;
  }

  /** Training: the next sparring brother in line for a turn (round-robin, skipping the fallen). */
  nextSparBot() {
    const bots = [...this.players.values()].filter((q) => q.isBot && q.state !== 'dead');
    if (!bots.length) return null;
    const idx = bots.findIndex((q) => q.id === this.sparLastId);
    return bots[(idx + 1) % bots.length];
  }

  emit(event) {
    this.events.push(event);
  }

  isFull(mode) {
    if (mode === 'ffa') return this.humans >= 8;
    return this.humans >= 24;
  }

  humanPlayers() {
    return [...this.players.values()].filter((p) => !p.isBot);
  }

  sortedPlayers() {
    if (this.type === 'duel') {
      return [...this.players.values()];
    }
    return [...this.players.values()].sort((a, b) => b.score - a.score || a.deaths - b.deaths);
  }

  addHuman(p, first) {
    p.room = this;
    if (this.type === 'ffa') {
      if (this.humans >= 8) {
        this.game.send(p.ws, { type: 'error', message: 'The FFA arena is full (8 fighters).' });
        return;
      }
      this.players.set(p.id, p);
      this.humans++;
      if (this.wait) {
        const now = performance.now() / 1000;
        if (this.phase === 'lobby') {
          // waiting room: spawn in the ring, invulnerable, and start only once a second human is here
          this.spawnFfaPlayer(p);
          p.invulnUntil = 0;
          this.welcome(p);
          this.emit({ type: 'join', id: p.id, name: p.name });
          this.lobbyNeedsReady = false;
          this.resetVote();
          if (this.humans >= 2) this.startFfaCountdown(p);
          return;
        }
        if (this.phase === 'idle') {
          this.phase = 'lobby';
          this.spawnFfaPlayer(p);
          p.invulnUntil = 0;
          this.welcome(p);
          this.emit({ type: 'join', id: p.id, name: p.name });
          return;
        }
        if (this.phase === 'countdown') {
          this.spawnFfaPlayer(p);
          p.invulnUntil = Number.MAX_SAFE_INTEGER;
        } else {
          this.spawnFfaPlayer(p);
          p.invulnUntil = now + 2.2;
        }
        this.welcome(p);
        this.emit({ type: 'join', id: p.id, name: p.name });
        return;
      }
      // Bots make way for real fighters — never exceed 8 total in the arena.
      while (this.players.size > 8) {
        const bot = [...this.players.values()].find((q) => q.isBot);
        if (!bot) break;
        this.players.delete(bot.id);
      }
      if (this.phase === 'idle') {
        this.fillFfaBots();
        this.startFfaCountdown(p);
      } else if (this.phase === 'countdown' || this.phase === 'ended') {
        this.spawnFfaPlayer(p);
        p.invulnUntil = Number.MAX_SAFE_INTEGER;
      } else {
        this.spawnFfaPlayer(p);
        p.invulnUntil = performance.now() / 1000 + 2.2;
      }
      this.welcome(p);
      this.emit({ type: 'join', id: p.id, name: p.name });
    } else if (this.type === 'training') {
      this.players.set(p.id, p);
      this.humans++;
      this.fillFfaBots(true);
      for (const q of this.players.values()) this.spawnFfaPlayer(q);
      if (this.train !== 'spar' && this.train !== 'solo') {
        // Line the dummy / partner up a few paces ahead so it is in view the moment you arrive.
        const px = Math.sin(p.yaw), pz = Math.cos(p.yaw);
        for (const q of this.players.values()) {
          if (!q.isBot) continue;
          let x = p.x + px * 3.4, z = p.z + pz * 3.4;
          const rr = Math.hypot(x, z);
          if (rr > 19) { x *= 19 / rr; z *= 19 / rr; }
          for (const o of OBSTACLES) {
            const ox = x - o.x, oz = z - o.z;
            const od = Math.hypot(ox, oz);
            if (od < o.r + 0.9) {
              const push = (o.r + 0.9 - od) / Math.max(0.001, od);
              x += ox * push; z += oz * push;
            }
          }
          q.x = x; q.z = z; q.y = 0; q.vx = 0; q.vy = 0; q.vz = 0;
          q.yaw = Math.atan2(p.x - x, p.z - z); q.aimYaw = q.yaw;
        }
      }
      this.phase = 'live';
      this.roundStart = performance.now() / 1000;
      this.roundEndsAt = 0; // endless
      // A breath before the first brother takes a turn: the trainee just landed and needs a beat
      // to orient before the first cut comes in (the brothers circle while they wait).
      this.sparTurnUntil = this.roundStart + 2.0;
      this.welcome(p);
      this.emit({ type: 'room', message: 'Training grounds — sharpen your deflect.' });
    } else {
      this.addDuelHuman(p);
    }
  }

  welcome(p) {
    this.game.send(p.ws, {
      type: 'welcome',
      id: p.id,
      roomId: this.id,
      mode: this.type,
      tickRate: TICK_RATE,
      arenaRadius: ARENA_RADIUS,
      deflectWindow: DEFLECT_WINDOW,
      exec: { range: EXEC_RANGE, dot: EXEC_DOT, dy: EXEC_DY },
      scoreLimit: this.type === 'ffa' ? this.game.ffaRules.kills : 0,
      you: this.serializePlayer(p, performance.now() / 1000, true),
      room: this.roomState(performance.now() / 1000),
      map: this.game.map,
      train: this.type === 'training' ? this.train : undefined,
      difficulty: this.type === 'training' ? this.difficulty : undefined,
    });
  }

  removePlayer(p, reason) {
    if (!this.players.has(p.id)) return;
    if (!p.isBot) this.humans = Math.max(0, this.humans - 1);

    const other = [...this.players.values()].find((q) => q.id !== p.id && !q.isBot);

    if (this.type === 'duel') {
      this.removeFromDuel(p, reason);
    } else {
      this.players.delete(p.id);
      if (this.type === 'training' && p.isBot) {
        // keep training bots until the room is disposed
      }
    }

    this.emit({ type: 'leave', id: p.id, name: p.name, reason });

    if (this.type !== 'duel') {
      const humansLeft = this.humanPlayers().length;
      if (humansLeft === 0) {
        if (this.private) return;
        this.phase = this.wait ? 'lobby' : 'idle';
        this.phaseEnd = 0;
        this.roundEndsAt = 0;
        this.botCounter = 1;
        for (const q of [...this.players.values()]) {
          if (q.isBot) this.players.delete(q.id);
        }
        this.winnerId = null;
        this.projectiles.length = 0;
      }
    } else if (this.humans === 0) {
      this.resetDuelRoom();
    }
    p.room = null;
  }

  // ── Tick ──────────────────────────────────────────────────────────────────

  tick(now, dt) {
    // A guard raised since the last tick takes effect at this tick. Stamp its start in simulation
    // time here: if the event loop stalled between the input and this tick, wall-clock age would
    // otherwise fall outside DEFLECT_WINDOW even though the fighter only just raised their blade.
    for (const q of this.players.values()) {
      if (q.deflectArmed && q.guardStart > this.simAt) q.guardStart = now;
    }
    this.simAt = now;
    if (this.type === 'duel') {
      this.tickDuel(now, dt);
    } else {
      this.tickFfa(now, dt);
    }
    this.stepProjectiles(now, dt);
    this.broadcastSnapshot(now);
    this.events.length = 0;
  }

  tickFfa(now, dt) {
    if (this.humans === 0 && !this.private) return;

    if (this.phase === 'lobby') {
      if (this.wait) {
        // LAN waiting room: everyone can walk, jump, guard and dodge around while friends join.
        for (const p of this.players.values()) this.simulatePlayer(p, now, dt, false);
        this.separatePlayers();
        if (this.humans >= 2 && !this.lobbyNeedsReady) this.startFfaCountdown(null);
      }
      return;
    }

    if (this.phase === 'countdown') {
      if (this.wait && this.humans < 2) { this.enterFfaLobby(); return; }
      if (now >= this.phaseEnd) {
        this.phase = 'live';
        this.roundStart = now;
        this.roundEndsAt = this.type === 'ffa' && this.game.ffaRules.time > 0 ? now + this.game.ffaRules.time : 0;
        for (const p of this.players.values()) {
          p.invulnUntil = now + 1.6;
          p.respawnAt = 0;
        }
        this.emit({ type: 'roundStart', message: 'Begin.' });
        this.emit({ type: 'room', message: this.type === 'training' ? 'Training grounds' : `First to ${this.game.ffaRules.kills} kills` });
      }
      // Let players look/move around? No — hold spawns in place during countdown.
      for (const p of this.players.values()) {
        p.moveX = 0; p.moveZ = 0;
        this.simulatePlayer(p, now, dt, true);
      }
      return;
    }

    if (this.phase === 'ended') {
      for (const p of this.players.values()) this.simulateDeadOrIdle(p, now, dt);
      if (now >= this.phaseEnd) this.resolveFfaVote();
      return;
    }

    if (this.phase !== 'live') return;
    // a LAN wait-room round cannot continue once everybody else has left
    if (this.wait && this.humans < 2) { this.enterFfaLobby(); return; }

    for (const p of this.players.values()) {
      if (p.isBot) this.updateBot(p, now, dt);
    }
    for (const p of this.players.values()) {
      this.simulatePlayer(p, now, dt, false);
    }
    this.separatePlayers();

    // respawns (FFA + training)
    for (const p of this.players.values()) {
      if (p.state === 'dead' && now >= p.respawnAt) {
        this.spawnFfaPlayer(p);
        p.invulnUntil = now + 1.8;
        this.emit({ type: 'spawn', id: p.id });
      }
    }

    // end conditions
    if (this.type === 'ffa') {
      const leader = this.sortedPlayers()[0];
      const timedOut = this.roundEndsAt > 0 && now >= this.roundEndsAt;
      if (leader && (leader.score >= this.game.ffaRules.kills || timedOut)) {
        this.phase = 'ended';
        this.phaseEnd = now + REMATCH_RESULTS_SECONDS;
        this.winnerId = leader.id;
        this.resetVote();
        this.emit({ type: 'roundEnd', winnerId: leader.id, winnerName: leader.name, score: leader.score, reason: timedOut ? 'time' : 'score' });
      }
    } else if (this.type === 'training') {
      // endless: keep at least 3 sparring bots alive when the player is alone
      const bots = [...this.players.values()].filter((p) => p.isBot);
      const aliveBots = bots.filter((p) => p.state !== 'dead').length;
      if (aliveBots === 0 && bots.length > 0) {
        for (const b of bots) {
          if (b.state === 'dead' && now >= b.respawnAt) this.spawnFfaPlayer(b);
        }
      }
    }
  }

  simulateDeadOrIdle(p, now, dt) {
    p.moveX = 0; p.moveZ = 0;
    if (p.state !== 'dead') {
      p.guard = false;
      p.guardHeld = false;
      p.attackKind = 'light';
      p.state = 'idle';
    }
    this.applyGravity(p, dt);
  }

  /** LAN wait-room FFA: park everyone back in the walking lobby, fully healed, waiting for a 2nd human. */
  enterFfaLobby() {
    for (const p of [...this.players.values()]) {
      if (p.isBot) { this.players.delete(p.id); continue; }
      Object.assign(p, {
        hp: p.maxHp, posture: 0, guard: false, guardHeld: false, brokenDodge: false, brokenQueue: null, deflectArmed: false, guardUsed: false, guardTap: 0, guardResetAt: 0, deflectWindow: DEFLECT_WINDOW, perilKind: '', state: 'idle', actionStart: 0, actionDur: 0,
        queuedNext: '', hitDone: true, deathblowTarget: null, respawnAt: 0, invulnUntil: 0, attackBuf: null, comboStep: -1, comboUntil: 0, comboNext: 0, equipped: '',
        lastDamagedAt: -10, lastPostureDamageAt: -10, streak: 0, moveX: 0, moveZ: 0, healCharges: this.game.gourds, ammo: this.game.ammoFor(), vy: 0, y: p.y,
        res: this.game.resurrections,
      });
    }
    this.phase = 'lobby';
    this.phaseEnd = 0;
    this.roundStart = 0;
    this.roundEndsAt = 0;
    this.winnerId = null;
    this.fighterIds = [];
    this.killFeed = [];
    this.projectiles.length = 0;
  }

  // ── After-match map vote (FFA) ─────────────────────────────────────────────

  readyHumans() {
    return [...this.players.values()].filter((p) => !p.isBot && this.ready.has(p.id));
  }

  resetVote() {
    this.ready = new Set();
    this.votes = new Map();
    this.voteOpen = false;
    this.voteEndsAt = 0;
    this.voteWinner = null;
  }

  voteTally() {
    const tally = {};
    for (const p of this.readyHumans()) {
      const m = this.votes.get(p.id);
      if (m) tally[m] = (tally[m] ?? 0) + 1;
    }
    return tally;
  }

  emitVoteState(now) {
    this.emit({
      type: 'voteState',
      open: this.voteOpen,
      endsIn: r2(Math.max(0, this.voteEndsAt - now)),
      ready: [...this.ready],
      votes: [...this.votes.entries()].filter(([id]) => this.ready.has(id)).map(([id, map]) => ({ id, map })),
      tally: this.voteTally(),
      wait: !!this.wait,
    });
  }

  /**
   * "Play again": the only way to take part in the after-match map vote. Bots never press it.
   * Opens a short vote window the first time a human is ready; the results stay up until it ends.
   */
  markReady(p) {
    if (this.type !== 'ffa') return;
    const now = performance.now() / 1000;
    if (this.phase === 'ended') {
      if (this.ready.has(p.id)) return;
      this.ready.add(p.id);
      if (!this.voteOpen) {
        this.voteOpen = true;
        this.voteEndsAt = now + VOTE_SECONDS;
        this.phaseEnd = this.voteEndsAt;
      }
      this.emitVoteState(now);
      return;
    }
    if (this.phase === 'idle' && !this.wait) {
      // parked after nobody asked for a rematch: a human pressing Play again gets a bot-filled round
      this.fillFfaBots();
      this.resetVote();
      this.startFfaCountdown(null);
      return;
    }
    if (this.phase === 'lobby' && this.wait) {
      // waiting room after a match nobody wanted to continue: two ready humans start the next round
      if (this.ready.has(p.id)) return;
      this.ready.add(p.id);
      this.voteOpen = true;
      this.emitVoteState(now);
      if (this.readyHumans().length >= 2) {
        this.lobbyNeedsReady = false;
        this.resetVote();
        this.startFfaCountdown(null);
      }
    }
  }

  /** Map ballot: only ready players count. */
  castVote(p, map) {
    if (this.type !== 'ffa' || this.phase !== 'ended') return;
    if (!this.ready.has(p.id) || !MAP_IDS.includes(map)) return;
    this.votes.set(p.id, map);
    this.emitVoteState(performance.now() / 1000);
  }

  /** Vote window over: apply the winning arena, then start — or don't play alone. */
  resolveFfaVote() {
    const now = performance.now() / 1000;
    const ready = this.readyHumans();
    const tally = this.voteTally();
    let winner = null;
    let best = 0;
    for (const [m, c] of Object.entries(tally)) {
      if (c > best) { best = c; winner = m; }
    }
    this.voteOpen = false;
    this.voteWinner = winner;
    if (winner && winner !== this.game.map) this.game.setMap(winner);
    this.emitVoteState(now);

    if (this.wait) {
      // LAN room without bots: never start a lonely round
      if (ready.length >= 2) {
        this.resetVote();
        this.startFfaCountdown(null);
        return;
      }
      const msg = ready.length === 1
        ? 'No other players pressed play again — waiting in the lobby.'
        : 'Nobody pressed play again — waiting in the lobby.';
      this.resetVote();
      this.enterFfaLobby();
      this.lobbyNeedsReady = true;
      this.emit({ type: 'notice', message: msg });
      this.emit({ type: 'room', message: msg });
      return;
    }

    if (ready.length >= 1) {
      // bots were enabled: a ready player always gets a rematch against the brothers
      this.fillFfaBots();
      this.resetVote();
      this.startFfaCountdown(null);
      return;
    }
    // nobody pressed Play again: park the room until someone does
    this.resetVote();
    this.phase = 'idle';
    this.phaseEnd = 0;
    this.roundEndsAt = 0;
    this.winnerId = null;
  }

  startFfaCountdown(joiner) {
    const now = performance.now() / 1000;
    this.phase = 'countdown';
    this.phaseEnd = now + 3.4;
    this.roundStart = 0;
    this.roundEndsAt = 0;
    this.winnerId = null;
    this.killFeed = [];
    for (const p of this.players.values()) {
      p.kills = 0; p.deaths = 0; p.score = 0; p.streak = 0; p.matchWins = 0;
      this.spawnFfaPlayer(p);
      p.invulnUntil = Number.MAX_SAFE_INTEGER;
    }
    this.emit({ type: 'countdown', seconds: 3.4 });
    this.emit({ type: 'room', message: 'Steel yourselves.' });
  }

  fillFfaBots(training = false) {
    if (this.wait) return; // LAN waiting rooms are humans-only
    // FFA = 4 combatants total. Training = you + the chosen variant's bots (3 sparring brothers, none, a dummy, a fighter or a parry partner).
    const want = training ? 1 + (TRAIN_BOTS[this.train] ?? 3) : 4;
    const bots = [...this.players.values()].filter((p) => p.isBot);
    const need = Math.max(0, want - bots.length - (this.humanPlayers().length));
    const stats = DIFFICULTY_STATS[this.difficulty] ?? DIFFICULTY_STATS.normal;
    for (let i = 0; i < need; i++) {
      const b = createPlayer({
        id: makeId('b'), name: training && this.train === 'dummy' ? 'Training Dummy' : this.takeBotName(), isBot: true,
        slot: (this.nextColorSlot++) % COLORS.length,
      });
      b.room = this;
      if (training) {
        const role = this.train === 'spar' ? 'spar' : this.train;
        b.bot.role = role;
        if (role === 'spar' || role === 'bot') {
          b.bot.skill = clamp(stats.skill + rand(-0.05, 0.05), 0.05, 0.98);
          b.bot.aggression = clamp(stats.aggression + rand(-0.05, 0.05), 0.2, 1);
          b.bot.reaction = Math.max(0.06, stats.reaction + rand(-0.02, 0.02));
        } else if (role === 'deflect') {
          b.bot.reaction = Math.max(0.05, stats.reaction + rand(-0.015, 0.015));
          b.bot.skill = 1;
          b.bot.aggression = 0;
        }
      }
      // Bots carry the lobby's resurrection charges too (except the dummy and the parry-only partner,
      // which are training fixtures rather than duellists).
      if (!(training && (this.train === 'dummy' || this.train === 'deflect'))) b.res = this.game.resurrections;
      this.players.set(b.id, b);
    }
  }

  takeBotName() {
    const used = new Set([...this.players.values()].map((p) => p.name));
    const free = BOT_NAMES.filter((n) => !used.has(n));
    const base = free.length ? pick(free) : pick(BOT_NAMES);
    if (used.has(base)) return `${base} ${this.botCounter++}`;
    return base;
  }

  spawnFfaPlayer(p) {
    // choose a spawn point farthest from living enemies, with a little randomness
    let best = null, bestScore = -Infinity;
    for (const [x, z] of FFA_SPAWNS) {
      let nearest = 99;
      for (const q of this.players.values()) {
        if (q.id === p.id || q.state === 'dead') continue;
        nearest = Math.min(nearest, Math.hypot(q.x - x, q.z - z));
      }
      const score = nearest + Math.random() * 2.5;
      if (score > bestScore) { bestScore = score; best = { x, z }; }
    }
    const yaw = Math.atan2(-best.x, -best.z);
    Object.assign(p, {
      x: best.x, z: best.z, y: 0, vx: 0, vy: 0, vz: 0, yaw, aimYaw: yaw,
      hp: p.maxHp, posture: 0, guard: false, guardHeld: false, brokenDodge: false, brokenQueue: null, deflectArmed: false, guardUsed: false, guardTap: 0, guardResetAt: 0, deflectWindow: DEFLECT_WINDOW, perilKind: '',
      state: 'idle', actionStart: 0, actionDur: 0, actionKind: '', queuedNext: '',
      hitDone: true, healCharges: this.game.gourds, deathblowTarget: null, respawnAt: 0,
      invulnUntil: 0, lastDamagedAt: -10, lastPostureDamageAt: -10, streak: 0,
      moveX: 0, moveZ: 0, ammo: this.game.ammoFor(), attackBuf: null, comboStep: -1, comboUntil: 0, comboNext: 0, equipped: '',
      res: this.game.resurrections,
    });
    if (p.bot) { p.bot.guardUntil = 0; p.bot.comboLeft = 0; p.bot.nextAttackAt = 0; p.bot.sparAttacked = false; }
  }

  // ── Duel ──────────────────────────────────────────────────────────────────

  addDuelHuman(p) {
    const now = performance.now() / 1000;
    if (this.humans >= 24) {
      this.game.send(p.ws, { type: 'error', message: 'The duel hall is full.' });
      return;
    }
    p.room = this;
    this.players.set(p.id, p);
    this.humans++;
    if (this.wait && (this.phase === 'lobby' || this.phase === 'idle')) {
      // LAN wait-room: everyone walks around until a second human arrives, then the first duel starts.
      this.phase = 'lobby';
      if (!this.championId) this.championId = p.id;
      else this.queue.push(p.id);
      this.placeLobby(p, this.players.size - 1);
      this.welcome(p);
      this.emit({ type: 'join', id: p.id, name: p.name });
      if (this.humans >= 2) this.startNextDuel(now, 3.2);
      return;
    }
    p.spectating = true;

    if (this.phase === 'idle') {
      this.championId = p.id;
      this.queue = [];
      this.startNextDuel(now, 3.2);
      this.welcome(p);
    } else {
      // Everyone arriving mid-duel is a spectator until their turn.
      this.queue.push(p.id);
      this.placeSpectator(p, Math.max(0, this.queue.length - 1));
      this.welcome(p);
      this.emit({ type: 'queued', id: p.id, name: p.name, position: this.queue.indexOf(p.id) + 1 });
    }
  }

  startNextDuel(now, countdown = 3.0) {
    // Retire every bot that is not the reigning champion.
    for (const p of [...this.players.values()]) {
      if (p.isBot && p.id !== this.championId) this.players.delete(p.id);
    }
    // ensure valid champion
    let champion = this.players.get(this.championId);
    if (!champion) {
      champion = this.takeNextChallenger();
      this.championId = champion?.id ?? null;
    }
    if (!champion) return this.resetDuelRoom();

    let challenger = this.takeNextChallenger(champion.id);
    if (!challenger && this.wait) {
      // nobody left to fight: drop back into the walking lobby
      return this.resetDuelRoom();
    }
    if (!challenger) {
      // keep the hall alive with a sparring bot
      challenger = this.spawnDuelBot();
    }
    if (!challenger || challenger.id === champion.id) {
      return this.resetDuelRoom();
    }

    // a new match: reset the series score and snapshot the series length
    this.duelRoundWins = new Map();
    this.duelBestOf = this.game.duelRounds;
    this.duelNextRound = false;
    this.beginDuelRound(now, countdown, [champion, challenger]);
  }

  /** Start one round of the current duel match: fresh spawns, full vitality, gourds and resurrections. */
  beginDuelRound(now, countdown, pair) {
    const [a, b] = pair;
    this.fighterIds = [a.id, b.id];
    this.roundSerial++;
    this.winnerId = null;
    this.loserId = null;
    this.phase = 'countdown';
    this.phaseEnd = now + countdown;
    this.roundEndsAt = 0;

    pair.forEach((p, i) => {
      p.spectating = false;
      const sp = DUEL_SPAWNS[i];
      Object.assign(p, {
        x: sp.x, z: sp.z, y: 0, vx: 0, vy: 0, vz: 0, yaw: sp.yaw, aimYaw: sp.yaw,
        hp: p.maxHp, posture: 0, guard: false, guardHeld: false, brokenDodge: false, brokenQueue: null, deflectArmed: false, guardUsed: false, guardTap: 0, guardResetAt: 0, deflectWindow: DEFLECT_WINDOW, perilKind: '', state: 'idle',
        actionStart: 0, actionDur: 0, queuedNext: '', hitDone: true,
        healCharges: this.game.gourds, deathblowTarget: null, respawnAt: 0,
        invulnUntil: Number.MAX_SAFE_INTEGER, moveX: 0, moveZ: 0,
        lastDamagedAt: -10, lastPostureDamageAt: -10, streak: 0, ammo: this.game.ammoFor(),
        attackBuf: null, comboStep: -1, comboUntil: 0, comboNext: 0, equipped: '', res: this.game.resurrections,
      });
      if (p.bot) { p.bot.guardUntil = 0; p.bot.comboLeft = 0; p.bot.nextAttackAt = now + 0.6; p.bot.chainPaused = false; }
    });

    // spectators line the edge
    let spot = 0;
    for (const p of this.players.values()) {
      if (this.fighterIds.includes(p.id) || p.isBot) continue;
      p.spectating = true;
      this.placeSpectator(p, spot++);
    }

    const bestOf = this.duelBestOf || 1;
    if (bestOf > 1) {
      const roundNo = (this.duelRoundWins.get(a.id) ?? 0) + (this.duelRoundWins.get(b.id) ?? 0) + 1;
      this.roundMessage = `Round ${roundNo} · ${a.name} vs ${b.name}`;
    } else {
      this.roundMessage = `${a.name}  vs  ${b.name}`;
    }
    this.emit({ type: 'duelCountdown', a: a.id, b: b.id, seconds: countdown });
    this.emit({ type: 'room', message: this.roundMessage });
  }

  takeNextChallenger(excludeId = null) {
    const tries = this.queue.length;
    for (let i = 0; i < tries; i++) {
      const id = this.queue.shift();
      if (!id) break;
      if (id === excludeId) { this.queue.push(id); continue; }
      const p = this.players.get(id);
      if (p) return p;
    }
    return null;
  }

  spawnDuelBot() {
    const b = createPlayer({
      id: makeId('b'), name: this.takeBotName(), isBot: true,
      slot: (this.nextColorSlot++) % COLORS.length,
    });
    b.room = this;
    b.spectating = false;
    b.res = this.game.resurrections;
    this.players.set(b.id, b);
    return b;
  }

  placeSpectator(p, index) {
    const spot = SPECTATOR_SPOTS[index % SPECTATOR_SPOTS.length];
    const ring = Math.floor(index / SPECTATOR_SPOTS.length);
    Object.assign(p, {
      x: spot[0] + (ring % 2 ? 0.8 : 0), z: spot[1] + ring * 0.8, y: 0,
      vx: 0, vy: 0, vz: 0, yaw: Math.PI, aimYaw: Math.PI,
      hp: p.maxHp, posture: 0, guard: false, guardHeld: false, brokenDodge: false, brokenQueue: null, state: 'idle', actionDur: 0,
      moveX: 0, moveZ: 0, invulnUntil: Number.MAX_SAFE_INTEGER,
    });
  }

  /** LAN wait-room lobby position: ring spawn facing the centre, fully reset, free to walk. */
  placeLobby(p, index) {
    const spot = FFA_SPAWNS[(index * 3) % FFA_SPAWNS.length];
    const yaw = Math.atan2(-spot[0], -spot[1]);
    Object.assign(p, {
      x: spot[0], z: spot[1], y: 0, vx: 0, vy: 0, vz: 0, yaw, aimYaw: yaw,
      hp: p.maxHp, posture: 0, guard: false, guardHeld: false, brokenDodge: false, brokenQueue: null, deflectArmed: false, guardUsed: false, guardTap: 0, guardResetAt: 0, deflectWindow: DEFLECT_WINDOW, perilKind: '', state: 'idle',
      actionStart: 0, actionDur: 0, queuedNext: '', hitDone: true, healCharges: this.game.gourds,
      deathblowTarget: null, respawnAt: 0, invulnUntil: 0, moveX: 0, moveZ: 0,
      ammo: this.game.ammoFor(), spectating: false, lastDamagedAt: -10, lastPostureDamageAt: -10, streak: 0,
      attackBuf: null, comboStep: -1, comboUntil: 0, comboNext: 0, equipped: '', res: this.game.resurrections,
    });
  }

  resetDuelRoom() {
    if (this.wait) {
      for (const p of [...this.players.values()]) {
        if (p.isBot) this.players.delete(p.id);
      }
      this.queue = [];
      this.fighterIds = [];
      this.championId = null;
      this.phase = 'lobby';
      this.phaseEnd = 0;
      this.roundEndsAt = 0;
      this.winnerId = null;
      this.loserId = null;
      this.roundMessage = '';
      this.duelRoundWins = new Map();
      this.duelNextRound = false;
      this.projectiles.length = 0;
      let i = 0;
      for (const p of this.players.values()) {
        if (p.isBot) continue;
        this.queue.push(p.id);
        this.placeLobby(p, i++);
      }
      return;
    }
    for (const p of [...this.players.values()]) {
      if (p.isBot) this.players.delete(p.id);
      else {
        p.spectating = true;
        this.placeSpectator(p, 0);
      }
    }
    this.queue = [];
    this.fighterIds = [];
    this.championId = null;
    this.phase = 'idle';
    this.phaseEnd = 0;
    this.winnerId = null;
    this.loserId = null;
    this.roundMessage = '';
    this.duelRoundWins = new Map();
    this.duelNextRound = false;
  }

  removeFromDuel(p, reason) {
    const now = performance.now() / 1000;
    const wasFighting = this.fighterIds.includes(p.id);
    const wasChampion = this.championId === p.id;
    this.queue = this.queue.filter((id) => id !== p.id);
    this.players.delete(p.id);

    if (wasChampion) this.championId = null;

    if (wasFighting) {
      const otherId = this.fighterIds.find((id) => id !== p.id);
      const other = otherId ? this.players.get(otherId) : null;
      this.fighterIds = this.fighterIds.filter((id) => id !== p.id);
      this.duelNextRound = false;
      if (this.phase === 'live' && other) {
        this.finishDuel(other.id, p.id, now, 'forfeit');
        return;
      }
      if (this.phase === 'countdown') {
        if (other && !other.isBot) {
          this.championId = other.id;
        }
        if (this.humans > 0) {
          // short re-shuffle
          this.startNextDuel(now, 2.2);
        } else {
          this.resetDuelRoom();
        }
        return;
      }
    }

    if (this.humans === 0) this.resetDuelRoom();
  }

  finishDuel(winnerId, loserId, now, reason = 'ko') {
    if (this.phase === 'roundEnd' || this.phase === 'idle') return;
    const winner = this.players.get(winnerId);
    const loser = this.players.get(loserId);
    if (!winner) {
      this.phase = 'idle';
      this.startNextDuel(now, 2.5);
      return;
    }
    const bestOf = this.duelBestOf || 1;
    const need = Math.ceil(bestOf / 2);
    const before = this.duelRoundWins.get(winnerId) ?? 0;
    const loserWins = this.duelRoundWins.get(loserId) ?? 0;
    const winnerWins = before + 1;
    this.duelRoundWins.set(winnerId, winnerWins);
    const roundNo = winnerWins + loserWins;
    const loserHere = !!(loser && loser.room === this);
    // Best-of-N: the same two fighters keep going until somebody reaches `need` round wins.
    // A forfeit (fighter left) always ends the whole match.
    const seriesGoesOn = bestOf > 1 && reason !== 'forfeit' && loserHere && winnerWins < need;

    this.phase = 'roundEnd';
    this.phaseEnd = now + (seriesGoesOn ? 3.4 : 5.0);
    this.winnerId = winnerId;
    this.loserId = loserId;
    winner.posture = 0;
    if (winner.state !== 'idle') { winner.state = 'idle'; winner.guard = false; }
    winner.attackKind = 'light';
    winner.perilKind = '';

    if (loser) {
      loser.guard = false;
      if (!seriesGoesOn) loser.spectating = true;
      if (loser.state !== 'dead') { loser.state = 'idle'; loser.posture = 0; }
    }

    if (seriesGoesOn) {
      this.duelNextRound = true;
      this.roundMessage = `${winner.name} takes round ${roundNo} · ${winnerWins}–${loserWins}`;
      this.emit({
        type: 'duelRound', winnerId, loserId, winnerName: winner.name,
        loserName: loser?.name ?? 'Unknown', reason, round: roundNo,
        wins: winnerWins, losses: loserWins, need, bestOf,
      });
      this.emit({ type: 'room', message: this.roundMessage });
      return;
    }

    this.duelNextRound = false;
    winner.matchWins++;
    // winner stays; human loser requeues at the back
    this.championId = winnerId;
    this.fighterIds = [winnerId];
    const loserIsHuman = loser && !loser.isBot;
    if (loserIsHuman) this.queue.push(loserId);

    this.emit({
      type: 'duelEnd', winnerId, loserId, winnerName: winner.name,
      loserName: loser?.name ?? 'Unknown', reason, wins: winner.matchWins,
      rounds: winnerWins, roundsLost: loserWins, bestOf,
    });
    this.emit({
      type: 'room',
      message: bestOf > 1 ? `${winner.name} wins the series ${winnerWins}–${loserWins}` : `${winner.name} claims the duel`,
    });
  }

  tickDuel(now, dt) {
    if (this.phase === 'lobby') {
      // LAN wait-room: everyone walks around in the ring; the first duel starts at two humans.
      if (this.wait) {
        for (const p of this.players.values()) {
          if (!p.isBot) this.simulatePlayer(p, now, dt, false);
        }
        this.separatePlayers();
        if (this.humans >= 2) {
          if (!this.championId) this.championId = this.takeNextChallenger();
          if (this.championId) this.startNextDuel(now, 3.2);
        }
      }
      return;
    }
    if (this.phase === 'idle') {
      if (this.humans > 0) this.startNextDuel(now, 3.0);
      return;
    }

    if (this.phase === 'roundEnd') {
      for (const p of this.players.values()) {
        if (p.spectating) { this.placeSpectator(p, 0); continue; }
        if (p.state !== 'idle') { p.state = 'idle'; p.guard = false; }
        p.moveX = 0; p.moveZ = 0;
        this.applyGravity(p, dt);
      }
      if (now >= this.phaseEnd) {
        if (this.duelNextRound) {
          const pair = this.fighterIds.map((id) => this.players.get(id)).filter(Boolean);
          this.duelNextRound = false;
          if (pair.length === 2) this.beginDuelRound(now, 2.6, pair);
          else this.startNextDuel(now, 3.0);
        } else {
          this.startNextDuel(now, 3.0);
        }
      }
      return;
    }

    const fighters = this.fighterIds.map((id) => this.players.get(id)).filter(Boolean);

    if (this.phase === 'countdown') {
      for (const p of fighters) {
        p.invulnUntil = Number.MAX_SAFE_INTEGER;
        p.moveX = 0; p.moveZ = 0;
        this.simulatePlayer(p, now, dt, true);
      }
      for (const p of this.players.values()) {
        if (!p.spectating) continue;
        this.applyGravity(p, dt);
      }
      if (now >= this.phaseEnd && fighters.length === 2) {
        this.phase = 'live';
        this.roundStart = now;
        this.roundEndsAt = now + DUEL_TIME_LIMIT;
        for (const p of fighters) p.invulnUntil = now + 0.5;
        this.emit({ type: 'roundStart', message: 'Duel.' });
      }
      return;
    }

    if (this.phase !== 'live') return;

    for (const p of fighters) {
      if (p.isBot) this.updateBot(p, now, dt, true);
    }
    for (const p of fighters) {
      if (p.room === this) this.simulatePlayer(p, now, dt, false);
    }
    // gentle fighter separation
    if (fighters.length === 2) {
      const [a, b] = fighters;
      const dx = b.x - a.x, dz = b.z - a.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.0001 && d < 0.92 && Math.abs(a.y - b.y) < 1.4) {
        const push = (0.92 - d) / 2;
        const nx = dx / d, nz = dz / d;
        a.x -= nx * push; a.z -= nz * push;
        b.x += nx * push; b.z += nz * push;
      }
    }

    // a fighter was removed / vanished
    if (fighters.length < 2) {
      const survivor = fighters[0];
      const ghost = this.fighterIds.find((id) => !this.players.has(id));
      if (survivor && ghost) this.finishDuel(survivor.id, ghost, now, 'forfeit');
      return;
    }

    const [a, b] = fighters;
    if (a.state === 'dead' || b.state === 'dead' || a.hp <= 0 || b.hp <= 0) {
      const winner = a.hp > 0 ? a : b;
      const loser = winner === a ? b : a;
      this.finishDuel(winner.id, loser.id, now, 'ko');
      return;
    }
    if (this.roundEndsAt > 0 && now >= this.roundEndsAt) {
      const ratioA = a.hp / a.maxHp;
      const ratioB = b.hp / b.maxHp;
      const winner = ratioA >= ratioB ? a : b;
      const loser = winner === a ? b : a;
      this.finishDuel(winner.id, loser.id, now, 'time');
    }
  }

  // ── Player simulation ─────────────────────────────────────────────────────

  inputMove(p, now, dt) {
    const mx = p.moveX, mz = p.moveZ;
    const mag = Math.hypot(mx, mz);
    if (mag > 0.02) {
      const nx = mag > 1 ? mx / mag : mx;
      const nz = mag > 1 ? mz / mag : mz;
      // Ground speeds tuned down from the old 5.2 / 7.0 m/s (with 30 Hz snapshots the old values read as
      // frantic on a close third-person camera). Dodge, lunge and leap distances are unchanged.
      // Sprint is fast like Sekiro's dash-run: it closes ground and is the answer to perilous sweeps
      // and grabs, but costs the guard — you cannot block while sprinting.
      let speed = p.sprint ? 9.4 : 5.2;
      if (p.guard) speed = 2.8;
      if (p.state === 'heal') speed = 1.6;
      if (p.y > 0.02) speed *= 0.86;
      p.x += nx * speed * dt;
      p.z += nz * speed * dt;
      if (!p.guard && p.state === 'idle') {
        const targetYaw = Math.atan2(nx, nz);
        p.yaw = lerpAngle(p.yaw, targetYaw, 1 - Math.exp(-16 * dt));
      }
    }
    // Guarding squares the fighter up on the aim. Lock-on no longer turns the body: the camera
    // stays locked on the target (client-side) while the fighter turns into the move direction —
    // walking or sprinting away keeps your back to the foe. Swings and shots still aim at the
    // locked target (their aim yaw is the target direction) and a held guard still faces it.
    if (p.guard) {
      p.yaw = lerpAngle(p.yaw, p.aimYaw, 1 - Math.exp(-22 * dt));
    }
  }

  applyGravity(p, dt) {
    if (p.y > 0 || p.vy > 0) {
      p.vy -= GRAVITY * dt;
      p.y += p.vy * dt;
      if (p.y <= 0) { p.y = 0; p.vy = 0; p.airJumped = false; }
    } else {
      p.y = 0; p.vy = 0;
    }
  }

  resolveArena(p) {
    const d = Math.hypot(p.x, p.z);
    const limit = ARENA_RADIUS - PLAYER_RADIUS;
    if (d > limit) {
      const s = limit / d;
      p.x *= s; p.z *= s;
    }
    for (const o of OBSTACLES) {
      const dx = p.x - o.x, dz = p.z - o.z;
      const dd = Math.hypot(dx, dz);
      const min = o.r + PLAYER_RADIUS;
      if (dd < min && dd > 0.0001) {
        const s = min / dd;
        p.x = o.x + dx * s;
        p.z = o.z + dz * s;
      }
    }
  }

  simulatePlayer(p, now, dt, frozen) {
    if (p.state === 'dead') {
      this.applyGravity(p, dt);
      return;
    }

    // State machine timers / hit windows
    if (p.state === 'attack') {
      const spec = attackSpec(p);
      if (!p.hitDone && now >= p.hitAt) {
        p.hitDone = true;
        // A sidearm with a projectile fires instead of sweeping; melee (sword/mallet) sweeps.
        if (spec.projectile) this.fireSidearmShot(p, spec, now);
        else this.resolveAttack(p, spec, now);
      }
      if (p.state === 'attack') {
        const elapsed = now - p.actionStart;
        if (spec.lunge > 0 && elapsed < spec.lungeTime) {
          const lungeSpeed = spec.lunge / spec.lungeTime;
          p.x += Math.sin(p.yaw) * lungeSpeed * dt;
          p.z += Math.cos(p.yaw) * lungeSpeed * dt;
        }
        if (p.attackKind === 'aerial') {
          // jump attack: carry the leap forward, then dive into the ground on the cut
          if (elapsed < 0.3) {
            p.x += Math.sin(p.yaw) * 6.0 * dt;
            p.z += Math.cos(p.yaw) * 6.0 * dt;
          }
          if (elapsed >= 0.1 && p.y > 0.05) p.vy = Math.min(p.vy, -7.5);
        }
        if (now - p.actionStart < p.hitAt - 0.01) {
          const track = spec.track ?? (p.attackKind === 'light' ? 12 : 7);
          p.yaw = lerpAngle(p.yaw, p.aimYaw, 1 - Math.exp(-track * dt));
        }
        if (now >= p.actionStart + p.actionDur) {
          // Buffered follow-up: the current swing always plays out in full (animation-locked pacing),
          // then the queued strike starts from its last frame. Light chains 0→1→2→3→4→0, so mashing
          // is the full five-hit string; the thrust / art / a sidearm can be woven in anywhere.
          const q = p.queuedNext;
          p.queuedNext = '';
          if (q === 'light') {
            const next = p.attackKind === 'light' ? (p.comboNext < ATTACKS.light.length ? p.comboNext : 0) : 0;
            this.startAttack(p, 'light', next, now);
          } else if (q === 'heavy' || q === 'thrust' || q === 'art' || q === 'aerial') {
            this.startAttack(p, q, 0, now);
          } else if (q.startsWith('side:')) {
            const wp = q.slice(5);
            const spec2 = SIDEARMS[wp];
            if (spec2 && this.game.arsenal.has(wp) && wp === p.equipped && (p.ammo?.[wp] ?? 0) > 0) {
              this.startAttack(p, 'side', 0, now, wp);
            } else {
              p.state = 'idle';
              p.actionDur = 0;
            }
          } else {
            p.state = 'idle';
            p.actionDur = 0;
          }
          // Nothing queued: the swing settled. A finished light cut leaves a short combo grace so
          // the next press continues the string (1→2→3→4→0) instead of snapping back to cut one.
          if (p.state === 'idle') {
            // TPS sidearm: the moment the magazine is empty, the tool holsters itself back to the katana.
            if (p.attackKind === 'side' && p.attackWeapon && (p.ammo?.[p.attackWeapon] ?? 0) <= 0 && p.equipped === p.attackWeapon) p.equipped = '';
            if (p.attackKind === 'light') {
              p.comboStep = p.attackStep;
              p.comboUntil = now + COMBO_GRACE;
            } else {
              p.comboStep = -1;
              p.comboUntil = 0;
            }
          }
        }
      }
      if (p.state === 'attack') {
        this.applyGravity(p, dt);
        this.resolveArena(p);
        return;
      }
    } else if (p.state === 'dodge') {
      const elapsed = now - p.actionStart;
      const t = clamp(elapsed / p.actionDur, 0, 1);
      // dodgeSpeed is 1 for every step — including the posture-break escape, which is a normal
      // full-strength dash (a dodge pressed during the mandatory stun is queued and released whole).
      const speed = 17.5 * (p.dodgeSpeed ?? 1) * (1 - t * 0.62);
      p.x += p.dodgeX * speed * dt;
      p.z += p.dodgeZ * speed * dt;
      if (now >= p.actionStart + p.actionDur) {
        p.state = 'idle';
        p.actionDur = 0;
        p.dodgeSpeed = 1;
        if (p.brokenDodge) {
          // The dash out of a posture break is the quick way out: posture settles low (40) and the
          // grace timer restarts so a follow-up cannot chain.
          p.brokenDodge = false;
          p.posture = Math.min(p.posture, 40);
          p.lastPostureDamageAt = now;
        }
        this.flushAttackBuf(p, now);
      }
    } else if (p.state === 'mikiri') {
      // Mikiri Counter: the defender is committed to the stomp ("K_Mikiri" from a200_511800, stomp at
      // 0.22 s = hitAt). Momentarily invulnerable while planting the foot; on expiry they return to
      // idle with their buffered next action flushed, so a follow-up cut flows straight out.
      p.invulnUntil = Math.max(p.invulnUntil, p.actionStart + MIKIRI_HIT + 0.12);
      if (now >= p.actionStart + p.actionDur) {
        p.state = 'idle';
        p.actionDur = 0;
        this.flushAttackBuf(p, now);
      }
      this.resolveArena(p);
      return;
    } else if (p.state === 'heal') {
      if (!p.healDone && now >= p.healAt) {
        p.healDone = true;
        const before = p.hp;
        p.hp = Math.min(p.maxHp, p.hp + 38);
        this.emit({ type: 'heal', id: p.id, x: p.x, z: p.z, amount: p.hp - before });
      }
      if (now >= p.actionStart + p.actionDur) {
        p.state = 'idle';
        p.actionDur = 0;
      }
    } else if (p.state === 'deathblow') {
      if (!p.hitDone && now >= p.hitAt) {
        p.hitDone = true;
        this.resolveDeathblow(p, now);
      }
      if (now >= p.actionStart + p.actionDur) {
        p.state = 'idle';
        p.actionDur = 0;
        p.deathblowTarget = null;
      }
      this.applyGravity(p, dt);
      this.resolveArena(p);
      return;
    } else if (p.state === 'hit') {
      if (now >= p.actionStart + p.actionDur) {
        p.state = 'idle';
        p.actionDur = 0;
        this.flushAttackBuf(p, now);
      }
    } else if (p.state === 'broken') {
      // A dodge pressed during the mandatory stun is released the instant that window closes,
      // cutting the rest of the break with a normal full step.
      if (p.brokenQueue && now - p.actionStart >= BROKEN_MIN - 0.0001) this.releaseBrokenQueue(p, now);
      if (p.state === 'broken' && now >= p.actionStart + p.actionDur) {
        p.state = 'idle';
        p.actionDur = 0;
        p.brokenQueue = null;
        p.posture = 48;
      }
    } else if (p.state === 'resurrect') {
      // coming back to life: rooted while standing up, invulnerable for a beat afterwards
      if (now >= p.actionStart + p.actionDur) {
        p.state = 'idle';
        p.actionDur = 0;
        p.invulnUntil = Math.max(p.invulnUntil, now + RESURRECT_INVULN);
      }
    }

    // A guard key that is still held comes back up the moment the fighter can act again, even if
    // the stance was forced down (hit-stun, a clean hit through a gap, a posture break or a dodge).
    // It resumes as a plain block, not a deflect — only a fresh press arms a deflect window.
    if (!frozen && p.state === 'idle' && p.guardHeld && !p.guard) this.raiseHeldGuard(p, now);
    // A guard whose button was released inside its minimum hold drops the moment that hold ends.
    if (!frozen && p.guard && !p.guardHeld && now >= p.guardMinUntil) this.dropGuard(p, now);

    if (!frozen && (p.state === 'idle' || p.state === 'heal')) {
      this.inputMove(p, now, dt);
    }

    // Buffered gourd press: drink as soon as the fighter is idle, grounded and not guarding.
    if (!frozen && p.healBuf && p.state === 'idle' && p.y <= 0.1 && !p.guard) {
      if (now - p.healBuf <= 0.65) this.startHeal(p, now);
      p.healBuf = 0;
    }

    this.applyGravity(p, dt);
    this.resolveArena(p);

    // posture recovery — delayed after posture damage; faster while guarding, and it scales with
    // vitality: 75–100% HP recovers at full speed, 50–74% slower, under 50% barely at all.
    if (p.state !== 'broken' && p.state !== 'dead' && now - p.lastPostureDamageAt > 1.35) {
      const frac = p.hp / p.maxHp;
      const hpScale = frac >= 0.75 ? 1 : frac >= 0.5 ? 0.55 : 0.12;
      const base = p.guard ? 17 : p.state === 'attack' ? 3 : 12;
      p.posture = Math.max(0, p.posture - base * hpScale * dt);
    }
  }

  separatePlayers() {
    const list = [...this.players.values()].filter((p) => p.state !== 'dead');
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (Math.abs(a.y - b.y) > 1.4) continue;
        const dx = b.x - a.x, dz = b.z - a.z;
        const d = Math.hypot(dx, dz);
        const min = 0.94;
        if (d > 0.0001 && d < min) {
          const push = (min - d) / 2;
          const nx = dx / d, nz = dz / d;
          a.x -= nx * push; a.z -= nz * push;
          b.x += nx * push; b.z += nz * push;
        }
      }
    }
  }

  // ── Actions (shared by humans and bots) ───────────────────────────────────

  onAct(p, act, msg, now) {
    // Posture-broken fighters are stunned, but may still dash away (tryDodge queues the escape);
    // a Mikiri Counter is a committed animation and ignores everything until it finishes.
    if (!p || p.state === 'dead' || p.state === 'mikiri') return;
    if (p.state === 'broken') {
      // while broken only the held-guard key state is tracked (the stance cannot rise yet) and a
      // dodge is queued; every other act is ignored.
      if (act === 'guard') { p.guardHeld = true; return; }
      if (act === 'unguard') { p.guardHeld = false; return; }
      if (act !== 'dodge') return;
    }

    // actions are ignored during pre-round freeze (invulnerable spawn countdown)
    if (this.phase === 'countdown' || this.phase === 'ended' || this.phase === 'roundEnd') return;
    // LAN waiting room: walk, jump, guard and dodge, but no swings or shots until the round starts
    if (this.phase === 'lobby' && (act === 'light' || act === 'heavy' || act === 'thrust' || act === 'art' || act === 'use' || act === 'shoot' || act === 'deathblow' || act === 'heal')) return;

    switch (act) {
      case 'light': return this.tryAttack(p, 'light', now);
      case 'heavy': // legacy alias: the heavy slot IS the thrust now
      case 'thrust': return this.tryAttack(p, 'thrust', now);
      case 'art': return this.tryAttack(p, 'art', now);
      case 'guard': return this.setGuard(p, true, now);
      case 'unguard': return this.setGuard(p, false, now);
      case 'jump': return this.tryJump(p, now);
      case 'dodge': return this.tryDodge(p, now, msg);
      case 'heal': return this.tryHeal(p, now);
      case 'deathblow': return this.tryDeathblow(p, now);
      case 'use': return this.toggleSidearm(p, msg.wp);
      case 'shoot': return this.trySidearm(p, p.equipped, now);
    }
  }

  isBusy(p, now) {
    return p.state !== 'idle' && now < p.actionStart + p.actionDur && p.state !== 'heal';
  }

  /**
   * Cancel permission during a swing. Before the active hitbox spawns (startup) a swing can be
   * abandoned for guard / dodge / jump; once the hitbox is live the fighter is committed until the
   * clip reaches its recovery tail (or a buffered follow-up is already queued, which locks them in).
   */
  canCancelAttack(p, now) {
    if (p.state !== 'attack') return true;
    if (now < p.hitAt) return true;
    return !p.queuedNext && now >= p.actionStart + p.actionDur - 0.09;
  }

  tryAttack(p, kind, now) {
    if (kind === 'heavy') kind = 'thrust'; // legacy alias: the heavy slot is the thrust
    if (p.state === 'hit' || p.state === 'dodge') {
      // Buffer the press: a strike mashed during hit-stun or a dodge recovery arrives before the
      // fighter is free again (especially on a slow client). It fires from simulatePlayer() the
      // moment the state ends; short expiry so a stale press never fires much later.
      p.attackBuf = { kind, wp: '', at: now };
      return;
    }
    if (p.state === 'deathblow') return;
    // Airborne sword press: becomes a jump attack regardless of which button was used.
    if (p.y > 0.25) kind = 'aerial';
    if (p.state === 'heal') {
      if (now < p.healAt) return; // can't cancel before the gulp lands
      p.state = 'idle';
    }
    p.invulnUntil = Math.min(p.invulnUntil, now);
    if (p.state === 'attack') {
      // One-slot input buffer: a press at ANY point of the swing is remembered and fires the moment
      // the current swing finishes (no cancelling mid-swing, animation-locked pacing). Light chains
      // 0→1→2→3→4→0; the thrust / Combat Art / a sidearm can be woven in anywhere.
      if (p.queuedNext) return;
      p.queuedNext = p.y > 0.25 ? 'aerial' : kind;
      return;
    }
    if (p.state !== 'idle') return;
    p.guard = false;
    p.deflectArmed = false;
    // Continue the string if the last light cut landed within the combo grace window.
    // comboNext is the single source of the next cut: only startAttack advances it, so a cut
    // (other than the opening cut 0) can never be played twice in a row.
    let step = 0;
    if (kind === 'light' && p.comboUntil > 0 && now <= p.comboUntil && p.comboStep >= 0) {
      step = p.comboNext < ATTACKS.light.length ? p.comboNext : 0;
    }
    p.comboStep = -1;
    p.comboUntil = 0;
    p.comboNext = 0;
    this.startAttack(p, kind, step, now);
  }

  /** Fire a strike buffered during hit-stun / dodge recovery once the fighter is idle again. */
  flushAttackBuf(p, now) {
    const b = p.attackBuf;
    if (!b) return;
    p.attackBuf = null;
    if (p.state !== 'idle' || now - b.at > 0.5) return;
    if (b.kind === 'side') this.trySidearm(p, b.wp, now);
    else if (b.kind === 'light' || b.kind === 'heavy' || b.kind === 'thrust' || b.kind === 'art' || b.kind === 'aerial') this.tryAttack(p, b.kind, now);
  }

  /** Bot-only entry point for the three perilous attacks (thrust / sweep / grab). */
  tryPerilous(p, peril, now) {
    if (!PERILOUS[peril] || p.state !== 'idle' || p.guard) return;
    p.guard = false;
    p.deflectArmed = false;
    this.startAttack(p, 'perilous', 0, now, peril);
  }

  /**
   * TPS sidearm equip: pressing a tool's key draws it, pressing the same key again holsters it
   * (back to the katana). Another tool's key swaps straight across. A tool with no ammo left cannot
   * be drawn — it stays holstered until the next respawn refills it.
   */
  toggleSidearm(p, wp) {
    const spec = SIDEARMS[wp];
    if (!spec || !this.game.arsenal.has(wp)) return;
    if (p.state === 'dead' || p.state === 'resurrect' || p.state === 'deathblow') return;
    if (p.equipped === wp) {
      p.equipped = '';
      if (p.queuedNext === 'side:' + wp) p.queuedNext = '';
      if (p.attackBuf && p.attackBuf.kind === 'side' && p.attackBuf.wp === wp) p.attackBuf = null;
      return;
    }
    if ((p.ammo?.[wp] ?? 0) <= 0) return; // empty: nothing to draw until the next spawn refills it
    p.equipped = wp;
    // a buffered strike from the tool that was out before does not survive the swap
    if (p.attackBuf && p.attackBuf.kind === 'side' && p.attackBuf.wp !== wp) p.attackBuf = null;
    if (p.queuedNext && p.queuedNext.startsWith('side:') && p.queuedNext !== 'side:' + wp) p.queuedNext = '';
  }

  /** Sidearm trigger: only the currently drawn tool fires. The katana is never taken away. */
  trySidearm(p, wp, now) {
    const spec = SIDEARMS[wp];
    if (!spec || !this.game.arsenal.has(wp) || wp !== p.equipped) return;
    if ((p.ammo?.[wp] ?? 0) <= 0) {
      // Empty: holster automatically (a swing already in progress plays out and holsters on its end).
      if (p.state !== 'attack') p.equipped = '';
      return;
    }
    if (p.state === 'hit' || p.state === 'dodge') {
      // Only hold the press if there will still be a use left when the buffer fires.
      p.attackBuf = { kind: 'side', wp, at: now };
      return;
    }
    if (p.state === 'deathblow' || p.state === 'dead' || p.state === 'resurrect') return;
    if (p.state === 'attack') {
      // Woven into a string like any other follow-up: buffered once, fires when the swing ends.
      if (p.queuedNext) return;
      p.queuedNext = 'side:' + wp;
      return;
    }
    if (p.state === 'heal') {
      if (now < p.healAt) return; // can't cancel before the gulp lands
      p.state = 'idle';
    }
    if (p.state !== 'idle') return;
    p.invulnUntil = Math.min(p.invulnUntil, now);
    p.guard = false;
    p.deflectArmed = false;
    this.startAttack(p, 'side', 0, now, wp);
  }

  startAttack(p, kind, step, now, weapon = 'sword') {
    let spec;
    let peril = '';
    if (kind === 'side') {
      spec = SIDEARMS[weapon];
    } else if (kind === 'perilous') {
      peril = weapon; // for perilous swings the weapon argument carries the peril type
      weapon = 'sword';
      spec = PERILOUS[peril] || PERILOUS.thrust;
    } else if (kind === 'aerial') {
      weapon = 'sword';
      spec = ATTACKS.aerial;
    } else if (kind === 'heavy' || kind === 'thrust' || kind === 'art') {
      weapon = 'sword';
      spec = ATTACKS[kind === 'heavy' ? 'thrust' : kind];
    } else {
      weapon = 'sword';
      spec = ATTACKS.light[step];
    }
    p.state = 'attack';
    p.attackKind = kind;
    p.attackWeapon = weapon;
    p.attackStep = step;
    p.perilKind = peril;
    p.actionStart = now;
    p.actionDur = spec.dur;
    p.hitAt = now + spec.hit;
    p.hitDone = false;
    p.queuedNext = '';
    p.guard = false;
    p.deflectArmed = false;
    p.yaw = p.aimYaw;
    if (kind !== 'light') { p.comboStep = -1; p.comboUntil = 0; p.comboNext = 0; }
    else p.comboNext = (step + 1) % ATTACKS.light.length;
    if (p.isBot && p.bot) p.bot.sparAttacked = true; // marks a sparring turn as spent
    // Swing cue: the client plays the blade "whoosh" from this event, timed to the wind-up
    // (not on the button press), so the sound lands with the arc and every watcher hears it.
    if (kind !== 'side') {
      this.emit({ type: 'swing', id: p.id, kind: p.attackKind, step: p.attackStep, weapon: p.attackWeapon, x: r2(p.x), z: r2(p.z) });
    }
    // Announce a sidearm the moment it comes out, so the table hears the wind-up coming.
    if (kind === 'side') {
      if (p.ammo) p.ammo[weapon] = Math.max(0, (p.ammo[weapon] ?? 0) - 1); // one use spent per draw
      this.emit({ type: 'sidearm', id: p.id, wp: p.attackWeapon, x: r2(p.x), y: r2(p.y), z: r2(p.z) });
    } else if (kind === 'perilous' || kind === 'thrust') {
      // Red perilous warning + audio cue: every unblockable pierce is telegraphed the instant it starts.
      this.emit({ type: 'perilous', id: p.id, kind: peril || 'thrust', x: r2(p.x), y: r2(p.y), z: r2(p.z) });
    }
  }

  setGuard(p, down, now) {
    // The key state is remembered even when the stance cannot rise right now (hit-stun, a dodge,
    // a swing in progress, a posture break), so a still-held guard comes back up by itself the
    // moment the fighter is free again (raiseHeldGuard).
    p.guardHeld = !!down;
    if (down) {
      if (p.state === 'hit' || p.state === 'dodge' || p.state === 'deathblow') return;
      if (p.state === 'attack') {
        // Guard-cancel: raising guard always abandons the swing — including a buffered follow-up —
        // so answering an incoming blow with deflect never gets eaten by a queued attack. The
        // cancelled swing is simply dropped (blade raised instead of striking).
        p.state = 'idle';
        p.actionDur = 0;
        p.queuedNext = '';
        p.attackBuf = null;
        p.comboStep = -1;
        p.comboUntil = 0;
        p.hitDone = true;
      } else if (p.state === 'resurrect') {
        return;
      } else if (p.state === 'heal') {
        if (now < p.healAt) return;
        p.state = 'idle';
      }
      if (p.state !== 'idle') return;
      p.comboStep = -1;
      p.comboUntil = 0;
      if (!p.guard) {
        // Anti-spam: each guard released WITHOUT a successful deflect shrinks the next deflect
        // window (0.2 s → 0.067 s → 0). It resets after 0.5 s or on a successful deflect.
        if (now >= p.guardResetAt) p.guardTap = 0;
        p.guard = true;
        p.guardStart = now;
        p.guardMinUntil = now + GUARD_MIN_HOLD;
        p.guardUsed = false;
        p.deflectWindow = p.guardTap <= 0 ? DEFLECT_WINDOW : p.guardTap === 1 ? DEFLECT_WINDOW_SHRUNK : 0;
        p.deflectArmed = p.deflectWindow > 0;
        p.invulnUntil = Math.min(p.invulnUntil, now);
        this.emit({ type: 'guard', id: p.id });
      }
    } else {
      // The block never snaps down the instant the button is let go: it stays up for at least
      // GUARD_MIN_HOLD, then the tick drops it (see the guard check in tickPlayerStep).
      if (p.guard && now < p.guardMinUntil) return;
      this.dropGuard(p, now);
    }
  }

  /** Lower the guard. A raise that is let go without a successful deflect banks the tap penalty
   *  for the next guard press (shrinking its deflect window). */
  dropGuard(p, now) {
    if (p.guard && !p.guardUsed && p.deflectArmed) {
      // released with no deflect: bank the tap penalty for the next guard press
      p.guardTap = Math.min(2, p.guardTap + 1);
      p.guardResetAt = now + DEFLECT_SPAM_RESET;
    }
    p.guard = false;
    p.deflectArmed = false;
  }

  /** Bring a still-held guard back up as a plain block (no deflect window) once the fighter is free. */
  raiseHeldGuard(p, now) {
    if (this.phase === 'countdown' || this.phase === 'ended' || this.phase === 'roundEnd') return;
    p.guard = true;
    p.guardStart = now;
    p.guardUsed = true; // block only — a fresh press is needed to deflect
    p.deflectArmed = false;
    p.guardTap = 0;
    this.emit({ type: 'guard', id: p.id });
  }

  tryJump(p, now) {
    if (p.state === 'hit' || p.state === 'broken' || p.state === 'deathblow' || p.state === 'dodge' || p.state === 'resurrect') return;
    if (p.y > 0.05) {
      // Air jump: only possible as a Head Stomp onto an enemy beneath the jumper (at most once per
      // leap). It breaks posture hard — the reward for leaping a sweep and stomping the sweeper.
      if (p.airJumped) return;
      let best = null, bestD = Infinity;
      for (const q of this.players.values()) {
        if (q.id === p.id || q.state === 'dead' || q.spectating || q.room !== this) continue;
        const d = dist2(p, q);
        const drop = p.y - q.y;
        if (d > 3.0 || drop < 0.45 || drop > 3.2) continue;
        if (d < bestD) { bestD = d; best = q; }
      }
      if (!best) return;
      p.airJumped = true;
      p.vy = Math.max(p.vy, 6.8);
      p.yaw = Math.atan2(best.x - p.x, best.z - p.z);
      this.emit({
        type: 'stomp', attacker: p.id, target: best.id,
        x: best.x - Math.sin(p.yaw) * 0.2, y: best.y + 1.3, z: best.z - Math.cos(p.yaw) * 0.2,
      });
      this.addPosture(best, STOMP_POSTURE, now, p.id);
      return;
    }
    if (p.state === 'heal' && now < p.healAt) return;
    if (p.state === 'heal') p.state = 'idle';
    if (p.state === 'attack') {
      if (!this.canCancelAttack(p, now)) return;
      p.state = 'idle';
      p.actionDur = 0;
      p.queuedNext = '';
      p.hitDone = true;
    }
    p.vy = 9.2;
    p.y = 0.02;
    p.airJumped = false;
    p.guard = false;
    p.deflectArmed = false;
    this.emit({ type: 'jump', id: p.id });
  }

  tryDodge(p, now, msg) {
    if (this.phase === 'countdown' || this.phase === 'roundEnd') return;
    if (p.y > 0.12) return;
    // ── Posture break ── The first BROKEN_MIN seconds are a hard stun. A dodge pressed inside
    // that window is queued (direction + facing) and comes out the instant it closes — see
    // releaseBrokenQueue — cancelling the rest of the break with a normal full step. Pressed
    // after the window, it is an ordinary escape step straight away.
    if (p.state === 'broken') {
      const d = this.dodgeDir(p, msg);
      if (now - p.actionStart < BROKEN_MIN - 0.0001) {
        p.brokenQueue = { x: d.x, z: d.z, aimYaw: d.face, at: now };
        return;
      }
      this.startDodge(p, now, d.x, d.z, d.face, true);
      return;
    }
    if (now < p.dodgeCdUntil) return;
    if (p.state === 'hit' || p.state === 'deathblow' || p.state === 'dodge' || p.state === 'resurrect' || p.state === 'mikiri') return;
    if (p.state === 'heal' && now < p.healAt) return;
    if (p.state === 'attack' && !this.canCancelAttack(p, now)) return; // no cancelling the active swing

    // ── Mikiri Counter ── A dash pressed while a thrust (held heavy or perilous red thrust) is
    // already in flight inside the close radius becomes the stomp counter instead of a step.
    if (this.tryMikiriPress(p, now)) return;

    const d = this.dodgeDir(p, msg);
    this.startDodge(p, now, d.x, d.z, d.face, false);
  }

  /** Step direction for a dodge: the move vector that travelled with the message (the last 30 Hz
   *  input can be a tick stale), falling back to the held movement keys, then to a backstep away
   *  from the aim. */
  dodgeDir(p, msg) {
    let dx = Number.isFinite(msg?.x) ? clamp(Number(msg.x), -1, 1) : p.moveX;
    let dz = Number.isFinite(msg?.z) ? clamp(Number(msg.z), -1, 1) : p.moveZ;
    const mag = Math.hypot(dx, dz);
    const face = Number.isFinite(msg?.aimYaw) ? p.aimYaw : p.yaw;
    if (mag < 0.15) {
      dx = -Math.sin(face) * 0.85;
      dz = -Math.cos(face) * 0.85;
    } else {
      dx /= mag; dz /= mag;
    }
    return { x: dx, z: dz, face };
  }

  /** Begin a step. `fromBroken` marks the escape dash out of a posture break (posture settles low
   *  when it ends, and the break event is announced). */
  startDodge(p, now, dx, dz, face, fromBroken) {
    p.state = 'dodge';
    p.actionStart = now;
    p.actionDur = 0.29;
    p.dodgeX = dx; p.dodgeZ = dz;
    p.dodgeSpeed = 1;
    p.invulnUntil = now + 0.21; // clears any spawn-protection too: dodging is a real commitment
    p.dodgeCdUntil = now + 0.46;
    p.guard = false;
    p.deflectArmed = false;
    p.queuedNext = '';
    p.comboStep = -1;
    p.comboUntil = 0;
    p.brokenDodge = fromBroken;
    p.brokenQueue = null;
    // A step keeps the fighter squared up on the aim (lock target / camera), so a side-step reads
    // as a lateral slide past the foe rather than turning your back and running.
    p.yaw = face;
    if (fromBroken) this.emit({ type: 'postureEscape', id: p.id });
    this.emit({ type: 'dodge', id: p.id });
  }

  /** Release a dodge queued during a posture break the moment its mandatory stun window closes. */
  releaseBrokenQueue(p, now) {
    const q = p.brokenQueue;
    if (!q) return false;
    p.brokenQueue = null;
    if (p.state !== 'broken' || now - p.actionStart < BROKEN_MIN - 0.0001) return false;
    this.startDodge(p, now, q.x, q.z, q.aimYaw, true);
    return true;
  }

  /**
   * Mikiri press: is the defender (q) dashing right now at an in-flight thrust? Scans for the
   * nearest attacker whose thrust is within MIKIRI_EARLY before / MIKIRI_LATE after its contact
   * moment, inside MIKIRI_RADIUS, roughly level, and actually aimed at the defender. If found the
   * counter begins and the dash never happens. Returns true when the counter started.
   */
  tryMikiriPress(q, now) {
    let best = null, bestD = Infinity;
    for (const p of this.players.values()) {
      if (p.id === q.id || p.state !== 'attack' || p.spectating || p.room !== this) continue;
      const perilous = p.attackKind === 'perilous' && p.perilKind === 'thrust';
      const charged = p.attackKind === 'thrust' || p.attackKind === 'heavy';
      if (!charged && !perilous) continue;
      const spec = attackSpec(p);
      if (!isThrustSpec(spec)) continue;
      if (now < p.hitAt - MIKIRI_EARLY || now > p.hitAt + MIKIRI_LATE) continue;
      if (Math.abs(p.y - q.y) > 1.3) continue;
      const dx = q.x - p.x, dz = q.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d < 0.05 || d > MIKIRI_RADIUS + (perilous ? 0.4 : 0)) continue;
      const facing = (dx * Math.sin(p.yaw) + dz * Math.cos(p.yaw)) / d;
      if (facing < 0.3) continue; // the point has to be coming at the defender, not past them
      if (d < bestD) { bestD = d; best = p; }
    }
    if (!best) return false;
    this.startMikiri(q, best, now);
    return true;
  }

  /**
   * Begin the Mikiri Counter: the defender stomps down on the thrusting blade (anim K_Mikiri,
   * contact at MIKIRI_HIT). The attacker is pinned in a long "penalty" stagger and takes heavy
   * posture; if that breaks their posture the broken time is extended by MIKIRI_BROKEN_PENALTY.
   */
  startMikiri(q, p, now) {
    const dx = p.x - q.x, dz = p.z - q.z;
    const d = Math.max(0.05, Math.hypot(dx, dz));
    const nx = dx / d, nz = dz / d;
    q.state = 'mikiri';
    q.actionStart = now;
    q.actionDur = MIKIRI_DURATION;
    q.hitAt = now + MIKIRI_HIT;
    q.hitDone = false;
    q.hitKind = '';
    q.guard = false;
    q.deflectArmed = false;
    q.queuedNext = '';
    q.attackBuf = null;
    q.comboStep = -1;
    q.comboUntil = 0;
    q.comboNext = 0;
    q.dodgeSpeed = 1;
    q.brokenDodge = false;
    q.brokenQueue = null;
    q.yaw = Math.atan2(nx, nz);
    q.invulnUntil = Math.max(q.invulnUntil, now + MIKIRI_HIT + 0.12);
    q.dodgeCdUntil = now + 0.2;
    // drive forward into the point, stopping just short so the two bodies do not interpenetrate
    const step = Math.min(Math.max(0, d - 1.05), 0.85);
    q.x += nx * step;
    q.z += nz * step;
    this.resolveArena(q);
    const cx = q.x + nx * 0.9, cz = q.z + nz * 0.9;
    this.emit({
      type: 'mikiri', attacker: p.id, defender: q.id,
      x: cx, z: cz, y: Math.max(p.y, q.y) + 1.1, wp: p.attackWeapon,
    });
    if (p.state === 'attack') {
      p.queuedNext = '';
      p.attackBuf = null;
      p.guard = false;
      p.deflectArmed = false;
      p.hitDone = true; // the point never lands
      p.comboStep = -1;
      p.comboUntil = 0;
      p.comboNext = 0;
      p.state = 'hit';
      p.actionStart = now;
      p.actionDur = MIKIRI_STUN;
      p.hitKind = 'deflect';
    }
    this.addPosture(p, MIKIRI_POSTURE, now, q.id);
    if (p.state === 'broken') p.actionDur += MIKIRI_BROKEN_PENALTY;
  }

  /**
   * Legacy Mikiri path: a forward dodge whose i-frames pass through a thrust that was NOT caught
   * by the early press window. Same counter as startMikiri.
   */
  tryMikiri(p, q, dx, dz, d, now) {
    if (q.state !== 'dodge' || q.invulnUntil <= now) return false;
    const toward = d > 0.05 ? (q.dodgeX * -dx + q.dodgeZ * -dz) / d : 0;
    if (toward < 0.45) return false;
    this.startMikiri(q, p, now);
    return true;
  }

  tryHeal(p, now) {
    if (p.healCharges <= 0 || p.hp >= p.maxHp) return;
    // Like an attack press, a gourd press landing mid-recovery (hit-stun, swing, dodge, landing)
    // is buffered briefly and drunk the moment the fighter is free again, instead of silently
    // doing nothing and leaving the player mashing Heal while they get cut down.
    if (!this.startHeal(p, now)) p.healBuf = now;
  }

  startHeal(p, now) {
    if (p.healCharges <= 0 || p.hp >= p.maxHp) return false;
    if (p.state !== 'idle' || p.y > 0.1) return false;
    if (p.guard) return false;
    p.healBuf = 0;
    p.healCharges--;
    p.state = 'heal';
    p.actionStart = now;
    p.actionDur = 1.15;
    p.healAt = now + 0.72;
    p.healDone = false;
    p.queuedNext = '';
    this.emit({ type: 'healStart', id: p.id });
    return true;
  }

  tryDeathblow(p, now) {
    if (p.state !== 'idle') return;
    if (now < p.invulnUntil - 0.001 && p.invulnUntil > 1e9) return;
    p.yaw = p.aimYaw;
    const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
    let best = null, bestScore = Infinity;
    for (const q of this.players.values()) {
      if (q.id === p.id || q.state !== 'broken' || q.room !== this) continue;
      if (q.spectating) continue;
      const dx = q.x - p.x, dz = q.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d > EXEC_RANGE || Math.abs(q.y - p.y) > EXEC_DY) continue;
      const dot = d > 0.001 ? (dx * fx + dz * fz) / d : 1;
      if (dot < EXEC_DOT) continue;
      const score = d - dot;
      if (score < bestScore) { bestScore = score; best = q; }
    }
    if (!best) return;
    p.state = 'deathblow';
    p.actionStart = now;
    p.actionDur = 1.3;
    p.hitAt = now + 0.34;
    p.hitDone = false;
    p.deathblowTarget = best.id;
    p.guard = false;
    p.deflectArmed = false;
    p.invulnUntil = now + 1.32;
    p.yaw = Math.atan2(best.x - p.x, best.z - p.z);
    p.x = best.x - Math.sin(p.yaw) * Math.min(1.25, dist2(p, best) * 0.72);
    p.z = best.z - Math.cos(p.yaw) * Math.min(1.25, dist2(p, best) * 0.72);
    this.resolveArena(p);
    this.emit({ type: 'deathblowStart', attacker: p.id, target: best.id });
  }

  resolveDeathblow(p, now) {
    const q = this.players.get(p.deathblowTarget);
    if (!q || q.state === 'dead') return;
    const dx = q.x - p.x, dz = q.z - p.z;
    const d = Math.hypot(dx, dz);
    if (d > 4.2 || q.state !== 'broken') return; // target recovered at the last instant

    const dmg = 50; // deathblow: half a vitality bar
    q.hp = Math.max(0, q.hp - dmg);
    q.posture = 50;
    q.lastDamagedAt = now;
    q.lastHitBy = p.id;
    q.lastPostureDamageAt = now;
    q.actionStart = now;
    q.actionDur = 0.7;
    q.state = q.hp <= 0 ? 'dead' : 'hit';
    q.hitKind = 'heavy';
    q.queuedNext = '';
    q.comboStep = -1;
    q.comboUntil = 0;
    q.guard = false;
    q.deflectArmed = false;
    q.invulnUntil = now + 0.35;

    p.hp = Math.min(p.maxHp, p.hp + 10);
    p.posture = 0;
    p.streak++;
    this.emit({ type: 'deathblowHit', attacker: p.id, target: q.id, x: q.x, y: q.y, z: q.z, amount: dmg });
    if (q.hp <= 0) this.killPlayer(q, p, now, 'deathblow');
    else this.emit({ type: 'postureBreakEnd', id: q.id });
  }

  // ── Damage resolution ─────────────────────────────────────────────────────

  resolveAttack(p, spec, now) {
    if (p.state !== 'attack') return;
    const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
    const halfArc = (spec.arc * Math.PI) / 360;
    const cosArc = Math.cos(halfArc);
    const peril = spec.peril || '';
    const thrust = isThrustSpec(spec);
    const isLight = p.attackKind === 'light';
    const heavyEvent = !isLight;

    for (const q of [...this.players.values()]) {
      if (q.id === p.id || q.state === 'dead' || q.spectating || q.room !== this) continue;
      if (q.invulnUntil > now) {
        const dx = q.x - p.x, dz = q.z - p.z;
        const d = Math.hypot(dx, dz);
        if (d <= spec.range + 0.4) {
          // A forward dodge through a thrust is a Mikiri Counter: it beats the swing outright.
          if (thrust && this.tryMikiri(p, q, dx, dz, d, now)) return;
          this.emit({ type: 'evade', id: q.id, x: q.x, z: q.z });
        }
        continue;
      }
      const dx = q.x - p.x, dz = q.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d > spec.range + 0.3) continue;
      // a grounded swing whiffs a target that has leapt clear; sweeps and grabs are low, so a
      // much smaller hop clears them (which is what makes jump → Head Stomp possible)
      const air = q.y - p.y;
      const clear = peril === 'sweep' ? 0.65 : peril === 'grab' ? 0.5 : 1.35;
      if (air > clear) {
        if (d <= spec.range + 0.4) this.emit({ type: 'evade', id: q.id, x: q.x, z: q.z });
        continue;
      }
      if (p.y - q.y > 2.4) continue;
      const dot = d > 0.05 ? (dx * fx + dz * fz) / d : 1;
      if (dot < cosArc) continue;

      // ── Defensive stance ── (a held guard stays up through the recoil of a blocked heavy blow)
      if (guardUp(q)) {
        const qfx = Math.sin(q.yaw), qfz = Math.cos(q.yaw);
        const facing = d > 0.05 ? (-dx * qfx - dz * qfz) / d : 1;
        if (facing > Math.cos((78 * Math.PI) / 180)) {
          // Sweeps and grabs beat guard entirely; thrusts can only be deflected, never plain-blocked.
          const canDeflect = peril !== 'sweep' && peril !== 'grab';
          const canBlock = canDeflect && !thrust;
          if (canDeflect && deflectOpen(q, now)) {
            useDeflect(q);
            // a perfect deflect is free for the defender: no HP loss, no posture
            this.emit({
              type: 'deflect', attacker: p.id, defender: q.id,
              x: p.x + Math.sin(p.yaw) * Math.min(d * 0.72, 1.7) - Math.sin(p.yaw) * 0.1,
              z: p.z + Math.cos(p.yaw) * Math.min(d * 0.72, 1.7) - Math.cos(p.yaw) * 0.1,
              y: Math.max(p.y, q.y) + 1.25, heavy: heavyEvent, wp: p.attackWeapon,
              kind: p.attackKind, step: p.attackStep,
            });
            // Posture pressure reflects onto the attacker: ~22% of the bar per deflected light cut,
            // ~35% for a heavy blow / thrust / Combat Art. The attacker ALWAYS pays posture, even if
            // the parry lands on a swing that was already partly through.
            this.addPosture(p, p.attackKind === 'side' ? spec.posture * SIDEARM_DEFLECT_REFLECT : isLight ? DEFLECT_POSTURE_LIGHT : DEFLECT_POSTURE_HEAVY, now, q.id);
            if (p.state === 'attack') {
              // The parried swing recoils: the string is wiped (no buffered follow-up, combo resets
              // to cut one), the attacker staggers for a beat and is shoved back — so mashing attack
              // into a guarding foe is never a free trade.
              p.queuedNext = '';
              p.attackBuf = null;
              p.comboNext = 0;
              p.guard = false;
              p.hitDone = true;
              p.comboStep = -1;
              p.comboUntil = 0;
              p.state = 'hit';
              p.actionStart = now;
              p.actionDur = p.attackKind === 'side' ? SIDEARM_DEFLECT_STUN : isLight ? DEFLECT_STUN_LIGHT : DEFLECT_STUN_HEAVY;
              p.hitKind = 'deflect';
              const push = isLight ? DEFLECT_RECOIL_LIGHT : DEFLECT_RECOIL_HEAVY;
              const inv = d > 0.05 ? 1 / d : 0;
              p.x -= dx * inv * push;
              p.z -= dz * inv * push;
              this.resolveArena(p);
            }
            // one perfect deflect stops this swing from hitting anyone else
            return;
          }
          if (canBlock) {
            // ordinary block: the held guard redirects the WHOLE blow into posture — no vitality
            // loss at all — and the block stays up until posture breaks (no chip, no guard cancel).
            // Attacker keeps priority. A blocked LIGHT cut only rocks the guard (client-side K_Block
            // recoil); a blocked HEAVY blow rocks it for GUARD_STAGGER, but guardUp() keeps the
            // stance blocking through that recoil, so a follow-up cannot slip in behind it.
            q.lastPostureDamageAt = now;
            this.emit({
              type: 'block', attacker: p.id, defender: q.id,
              x: q.x + Math.sin(q.yaw) * 0.6, z: q.z + Math.cos(q.yaw) * 0.6, y: q.y + 1.25,
              heavy: heavyEvent, wp: p.attackWeapon, kind: p.attackKind, step: p.attackStep, chip: 0,
            });
            this.addPosture(q, spec.posture * 0.82, now, p.id);
            // heavy blow merely blocked: the guard is driven into its recoil for a beat. Posture
            // break above already handled (state becomes 'broken' and the guard drops with it).
            if (!isLight && q.state !== 'broken' && q.state !== 'dead') {
              q.state = 'hit';
              q.actionStart = now;
              q.actionDur = GUARD_STAGGER;
              q.hitKind = 'guard';
            }
            // Mashing into a raised guard is a losing trade: the blocked swing kicks real posture
            // back into the attacker (and the guard absorbs far less than a deflect would), so the
            // spammer breaks their own posture first while a calm defender waits for the deflect.
            this.addPosture(p, spec.posture * (isLight ? 0.3 : 0.5), now, q.id);
            continue;
          }
          // otherwise: an unblocked thrust / perilous sweep / grab breaks straight through guard
        }
      }

      // ── Clean hit ──
      const wasBroken = q.state === 'broken';
      let dmg = spec.dmg * (wasBroken ? 1.25 : 1);
      // Squeaky Mallet: posture damage only — until the target drops under a quarter vitality,
      // where the bonk becomes a finishing blow for 10% of a full bar.
      if (spec.finishDmg && q.hp > 0 && q.hp < q.maxHp * spec.finishHpFrac) dmg += spec.finishDmg;
      q.hp = Math.max(0, q.hp - dmg);
      q.lastDamagedAt = now;
      q.lastHitBy = p.id;
      q.queuedNext = '';
      q.comboStep = -1;
      q.comboUntil = 0;
      q.guard = false;
      q.deflectArmed = false;
      p.streak++;
      this.emit({
        type: 'hit', attacker: p.id, victim: q.id, heavy: heavyEvent, wp: p.attackWeapon,
        x: q.x, y: q.y + 1.15, z: q.z, amount: dmg, killerStreak: p.streak,
      });
      if (q.hp <= 0) {
        const cause = isLight ? 'slash' : p.attackWeapon === 'mallet' ? 'mallet' : 'heavy';
        this.killPlayer(q, p, now, cause);
        continue;
      }
      if (q.state !== 'broken') {
        q.state = 'hit';
        q.actionStart = now;
        q.actionDur = spec.hitStun;
        q.hitKind = isLight ? 'light' : 'heavy';
      }
      // a clean hit also shakes the victim's posture; at 100% posture it breaks (unlike a deflect).
      // The mallet exists only for posture, so its clean hit applies the full listed value.
      this.addPosture(q, spec.posture * (p.attackWeapon === 'mallet' ? 1 : HIT_POSTURE), now, p.id);
    }
  }

  // ── Sidearm projectiles (flintlock bullets, bazooka rockets) ──────────────

  /**
   * Fired at the attack's hit frame from the muzzle (0.55 m ahead on the body yaw line at chest
   * height 1.15). The direction is the client's converged shot aim: yaw from aimShotYaw (the
   * crosshair sits over a shoulder camera, so the shot converges from the muzzle onto the target)
   * and the aim pitch. Both are client data like aimYaw; the pitch is clamped, a missing shot yaw
   * falls back to the body yaw.
   */
  fireSidearmShot(p, spec, now) {
    // Client pitch convention: positive = looking down.
    const pitch = Number.isFinite(p.aimPitch) ? clamp(p.aimPitch, -1.1, 1.2) : 0;
    const yaw = Number.isFinite(p.aimShotYaw) ? p.aimShotYaw : p.yaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const dx = fx * cp, dy = -sp, dz = fz * cp;
    // Muzzle sits 0.55 m ahead on the SHOT heading (the same point the client converges from),
    // so a target crossing in front of the body can never pull the origin off the aim line.
    const sx = p.x + fx * 0.55, sy = p.y + 1.15, sz = p.z + fz * 0.55;
    const pr = {
      id: makeId('x'), owner: p.id, wp: p.attackWeapon, kind: spec.projectile,
      x: sx, y: sy, z: sz, vx: dx * spec.speed, vy: dy * spec.speed, vz: dz * spec.speed, speed: spec.speed,
      dmg: spec.dmg, posture: spec.posture, chip: spec.chip ?? 0, range: spec.range, aoe: spec.aoe ?? 0, flew: 0, born: now,
      blockPosture: spec.blockPosture ?? 0.82, reflect: spec.reflect ?? 0.72,
    };
    this.projectiles.push(pr);
    this.emit({ type: 'shoot', id: pr.id, owner: p.id, wp: pr.wp, kind: pr.kind, x: r2(sx), y: r2(sy), z: r2(sz), yaw: r2(yaw), pitch: r2(pitch) });
  }

  stepProjectiles(now, dt) {
    if (!this.projectiles.length) return;
    // Shots only fly while a round is live; a round end / duel finish / freeze wipes the air.
    if (this.phase !== 'live') { this.projectiles.length = 0; return; }
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const pr = this.projectiles[i];
      const owner = this.players.get(pr.owner);
      if (!owner || owner.room !== this) { this.projectiles.splice(i, 1); continue; }
      const ux = pr.vx / pr.speed, uy = (pr.vy ?? 0) / pr.speed, uz = pr.vz / pr.speed;
      let remain = pr.speed * dt;
      let alive = true;
      // Sub-stepped so a fast bullet cannot tunnel through a fighter between two ticks.
      while (remain > 0 && alive) {
        const stepLen = Math.min(0.45, remain);
        remain -= stepLen;
        pr.x += ux * stepLen; pr.y += uy * stepLen; pr.z += uz * stepLen; pr.flew += stepLen;
        // Ground / ceiling: a shot aimed into the floor or straight up stops on the scenery.
        let hitWorld = pr.flew >= pr.range || pr.y < 0.1 || pr.y > 14 || Math.hypot(pr.x, pr.z) > ARENA_RADIUS - 0.2;
        if (!hitWorld) {
          for (const o of OBSTACLES) {
            if (Math.hypot(pr.x - o.x, pr.z - o.z) < o.r + 0.2) { hitWorld = true; break; }
          }
        }
        if (hitWorld) {
          if (pr.kind === 'rocket') this.explodeRocket(pr, owner, null, now, pr.x, pr.y, pr.z);
          // Bullets that run out of range, hit the wall or an obstacle report their impact point so
          // the client can puff dust there instead of silently dropping the streak.
          else this.emit({ type: 'shotEnd', id: pr.id, owner: pr.owner, wp: pr.wp, kind: pr.kind, x: r2(pr.x), y: r2(pr.y), z: r2(pr.z) });
          alive = false;
          break;
        }
        for (const q of this.players.values()) {
          if (q.id === pr.owner || q.state === 'dead' || q.spectating || q.room !== this) continue;
          const dx = q.x - pr.x, dz = q.z - pr.z;
          if (Math.hypot(dx, dz) > PLAYER_RADIUS + 0.22) continue;
          if (pr.y > q.y + 1.85 || pr.y < q.y - 0.1) continue; // leapt clean over the shot, or flew over their head
          if (this.hitPlayerProjectile(pr, owner, q, now, ux, uz)) { alive = false; break; }
        }
      }
      if (!alive) this.projectiles.splice(i, 1);
    }
  }

  /** Returns true when the shot is consumed (hit/blocked/exploded), false when it passes through. */
  hitPlayerProjectile(pr, owner, q, now, ux, uz) {
    if (q.invulnUntil > now) {
      // Dodge i-frames: the shot passes straight through (roll through the rocket, Neo).
      this.emit({ type: 'evade', id: q.id, x: q.x, z: q.z });
      return false;
    }
    if (pr.kind === 'rocket') {
      // Blast just in front of the target so the fireball reads on their guard/blade, not inside them.
      const hx = q.x - ux * 0.35, hz = q.z - uz * 0.35;
      this.explodeRocket(pr, owner, q, now, hx, q.y + 1.1, hz, ux, uz);
      return true;
    }
    // Bullet: blockable & deflectable from the front with the same timing as a sword swing.
    // Anything not guarded/deflected is a clean hit for full damage.
    if (guardUp(q)) {
      const qfx = Math.sin(q.yaw), qfz = Math.cos(q.yaw);
      const facing = -(ux * qfx + uz * qfz);
      if (facing > Math.cos((78 * Math.PI) / 180)) {
        const perfect = deflectOpen(q, now);
        const px = q.x + qfx * 0.6 - ux * 0.3, pz = q.z + qfz * 0.6 - uz * 0.3;
        if (perfect) {
          useDeflect(q);
          this.emit({ type: 'deflect', attacker: pr.owner, defender: q.id, x: px, z: pz, y: q.y + 1.25, heavy: false, wp: pr.wp });
          // deflecting a shot rebounds posture onto the shooter and staggers them, same as parrying steel
          this.addPosture(owner, pr.posture * pr.reflect, now, q.id);
          this.recoilShooter(owner, now, SIDEARM_DEFLECT_STUN);
          return true;
        }
        q.lastPostureDamageAt = now;
        this.emit({ type: 'block', attacker: pr.owner, defender: q.id, x: px, z: pz, y: q.y + 1.25, heavy: false, wp: pr.wp, chip: 0 });
        // blocking a shot costs posture and nothing else (no vitality chip)
        this.addPosture(q, pr.posture * pr.blockPosture, now, pr.owner);
        return true;
      }
    }
    this.hurtByProjectile(owner, q, now, pr.dmg, pr.posture * 0.78, 0.45, 0.35, ux, uz, false, pr.wp, 'pistol');
    return true;
  }

  /** Bazooka blast: direct hit full damage, splash falling off with distance. A guard facing the rocket
   *  can block the direct hit (chip + posture + shove) or deflect it on a fresh press; bystanders in
   *  the radius still take splash, and a deflected/blocks direct target is skipped by the AoE pass. */
  explodeRocket(pr, owner, direct, now, x, y, z, ux = 0, uz = 0) {
    const R = pr.aoe;
    this.emit({ type: 'boom', id: pr.id, owner: pr.owner, x: r2(x), y: r2(clamp(y, 0.1, 2.4)), z: r2(z), r: R });
    let handled = false;
    if (direct && guardUp(direct) && direct.invulnUntil <= now) {
      const q = direct;
      const qfx = Math.sin(q.yaw), qfz = Math.cos(q.yaw);
      const facing = -(ux * qfx + uz * qfz);
      if (facing > Math.cos((78 * Math.PI) / 180)) {
        handled = true;
        const perfect = deflectOpen(q, now);
        const px = q.x + qfx * 0.6 - ux * 0.3, pz = q.z + qfz * 0.6 - uz * 0.3;
        if (perfect) {
          useDeflect(q);
          this.emit({ type: 'deflect', attacker: pr.owner, defender: q.id, x: px, z: pz, y: q.y + 1.25, heavy: true, wp: pr.wp });
          // a deflected rocket kicks back into the shooter: heavy posture and a long recoil stagger.
          // The defender takes nothing at all (no vitality, no posture) from a perfect deflect.
          this.addPosture(owner, pr.posture * pr.reflect, now, q.id);
          this.recoilShooter(owner, now, SIDEARM_DEFLECT_STUN);
        } else {
          // A rocket merely guarded is NOT fully soaked: a quarter of the blast (25) burns through
          // in vitality — it can kill — and the held guard takes 75% of the posture bar. The block
          // still lands (event emitted) and the guard rocks but stays held until posture breaks.
          this.emit({ type: 'block', attacker: pr.owner, defender: q.id, x: px, z: pz, y: q.y + 1.25, heavy: true, wp: pr.wp, chip: ROCKET_BLOCK_DMG });
          q.hp = Math.max(0, q.hp - ROCKET_BLOCK_DMG);
          q.lastDamagedAt = now;
          q.lastHitBy = pr.owner;
          this.addPosture(q, pr.posture * pr.blockPosture, now, pr.owner);
          if (q.hp <= 0) {
            this.killPlayer(q, owner, now, 'bazooka');
          } else {
            // a blocked rocket drives the guard off balance for a beat (guard flag stays, so the
            // held guard keeps blocking through the rock via guardUp); posture break above wins.
            if (q.state === 'idle') {
              q.state = 'hit';
              q.actionStart = now;
              q.actionDur = GUARD_STAGGER;
              q.hitKind = 'guard';
            }
            // the blast shoves the guarding fighter back along the rocket's line of travel
            q.x += ux * 0.45; q.z += uz * 0.45;
            this.resolveArena(q);
          }
        }
      }
    }
    const reach = R + PLAYER_RADIUS;
    for (const q of [...this.players.values()]) {
      if (q.id === pr.owner || q.state === 'dead' || q.spectating || q.room !== this) continue;
      if (handled && q === direct) continue; // the direct target already blocked/deflected it
      if (q.invulnUntil > now) continue; // rolled clear: i-frames beat the whole blast
      const d = Math.hypot(q.x - x, q.z - z);
      if (d > reach || Math.abs((q.y + 0.9) - y) > 2.6) continue;
      const near = clamp(1 - d / reach, 0, 1);
      const falloff = q === direct ? 1 : 0.5 + 0.5 * near;
      const nx = d > 0.01 ? (q.x - x) / d : Math.sin(owner.yaw);
      const nz = d > 0.01 ? (q.z - z) / d : Math.cos(owner.yaw);
      this.hurtByProjectile(owner, q, now, pr.dmg * falloff, pr.posture * (0.55 + 0.45 * falloff), 0.62, 0.25 + 1.25 * falloff, nx, nz, true, pr.wp, 'bazooka');
    }
  }

  /** A deflected sidearm recoils into the shooter: interrupts their shot recovery with a stagger. */
  recoilShooter(owner, now, dur) {
    if (!owner || owner.state !== 'attack') return;
    owner.state = 'hit';
    owner.actionStart = now;
    owner.actionDur = dur;
    owner.hitKind = 'deflect';
    owner.hitDone = true;
    owner.queuedNext = '';
    owner.guard = false;
  }

  hurtByProjectile(owner, q, now, dmg, posture, stun, knock, nx, nz, blast, wp, cause) {
    if (q.state === 'dead') return;
    const wasBroken = q.state === 'broken';
    q.hp = Math.max(0, q.hp - dmg);
    q.lastDamagedAt = now;
    q.lastHitBy = owner.id;
    q.queuedNext = '';
    q.comboStep = -1;
    q.comboUntil = 0;
    q.guard = false;
    q.deflectArmed = false;
    q.x += nx * knock; q.z += nz * knock;
    this.resolveArena(q);
    owner.streak++;
    this.emit({
      type: 'hit', attacker: owner.id, victim: q.id, heavy: blast, wp,
      x: q.x, y: q.y + 1.15, z: q.z, amount: dmg, killerStreak: owner.streak,
    });
    // clean projectile hits deal health damage only — posture is a defensive resource
    if (q.hp <= 0) { this.killPlayer(q, owner, now, cause); return; }
    if (q.state !== 'broken') {
      q.state = 'hit';
      q.actionStart = now;
      q.actionDur = stun;
      q.hitKind = blast ? 'heavy' : 'light';
    }
  }

  addPosture(q, amount, now, byId) {
    if (q.state === 'dead' || amount <= 0) return;
    if (q.state === 'broken') return;
    q.posture = Math.min(q.maxPosture, q.posture + amount);
    // Guard-chip posture (a blocked blow) is posture damage too: it gets the same 1.35 s grace
    // before recovery starts, so a block's 82% reads the same no matter how slow the frame is.
    q.lastPostureDamageAt = now;
    if (q.posture >= q.maxPosture) this.breakPosture(q, now, byId);
  }

  breakPosture(q, now, byId) {
    if (q.state === 'dead' || q.state === 'broken') return;
    q.state = 'broken';
    q.actionStart = now;
    q.actionDur = BROKEN_DURATION;
    q.posture = q.maxPosture;
    q.guard = false;
    q.deflectArmed = false;
    q.brokenQueue = null;
    q.brokenDodge = false;
    q.queuedNext = '';
    q.deathblowTarget = null;
    q.lastPostureDamageAt = now;
    if (q.isBot && q.bot) q.bot.brokenDodgeAt = 0; // let the bot plan its escape dash in updateBot
    q.x += Math.sin(q.yaw) * -0.25;
    q.z += Math.cos(q.yaw) * -0.25;
    this.resolveArena(q);
    this.emit({ type: 'postureBreak', id: q.id, by: byId, x: q.x, y: q.y + 1.4, z: q.z });
  }

  /**
   * Sekiro-style resurrection: a lethal blow against a fighter who still carries a charge is
   * survived — they drop, stand back up at half vitality after RESURRECT_DURATION and are briefly
   * invulnerable. Returns true when the kill was consumed by a resurrection.
   */
  tryResurrect(victim, killer, now, cause) {
    if (!victim || victim.state === 'dead' || !victim.res || victim.res <= 0) return false;
    victim.res--;
    victim.state = 'resurrect';
    victim.actionStart = now;
    victim.actionDur = RESURRECT_DURATION;
    victim.hp = Math.max(1, Math.round(victim.maxHp * RES_HP));
    victim.posture = 0;
    victim.guard = false;
    victim.deflectArmed = false;
    victim.guardUsed = false;
    victim.queuedNext = '';
    victim.attackBuf = null;
    victim.comboStep = -1;
    victim.comboUntil = 0;
    victim.deathblowTarget = null;
    victim.healBuf = null;
    victim.respawnAt = 0;
    victim.vy = 0;
    victim.attackKind = 'light';
    victim.perilKind = '';
    victim.lastDamagedAt = now;
    victim.lastPostureDamageAt = now;
    victim.invulnUntil = now + RESURRECT_DURATION + RESURRECT_INVULN;
    this.emit({
      type: 'resurrect', id: victim.id, x: r2(victim.x), y: r2(victim.y), z: r2(victim.z),
      left: victim.res, by: killer?.id ?? null, cause: cause || 'ko',
    });
    return true;
  }

  killPlayer(victim, killer, now, cause) {
    if (victim.state === 'dead') return;
    // A resurrection charge turns the lethal blow into a knockdown instead of a kill.
    if (killer && this.tryResurrect(victim, killer, now, cause)) return;
    victim.state = 'dead';
    victim.hp = 0;
    victim.posture = 0;
    victim.guard = false;
    victim.guardHeld = false;
    victim.brokenQueue = null;
    victim.brokenDodge = false;
    victim.deflectArmed = false;
    victim.actionDur = 0;
    victim.deaths++;
    victim.streak = 0;
    victim.deathblowTarget = null;
    killer.kills++;
    killer.score = killer.kills;
    killer.posture = Math.max(0, killer.posture - 25);
    killer.lastPostureDamageAt = now;

    if (this.type === 'duel') {
      victim.respawnAt = 0;
      this.emit({ type: 'kill', killerId: killer.id, killerName: killer.name, victimId: victim.id, victimName: victim.name, cause, x: victim.x, z: victim.z });
      this.finishDuel(killer.id, victim.id, now, cause);
    } else {
      victim.respawnAt = now + (this.type === 'training' ? 3.4 : 3.1);
      this.emit({ type: 'kill', killerId: killer.id, killerName: killer.name, victimId: victim.id, victimName: victim.name, cause, x: victim.x, z: victim.z });
    }
  }

  // ── Bots ──────────────────────────────────────────────────────────────────

  updateBot(b, now, dt, duel = false) {
    const bot = b.bot;
    if (!bot) return;
    // Posture-broken bots scramble: a dash pressed inside the clean-escape window (a beat scaled
    // by skill) turns the broken stun into a step away from the nearest foe — bots get the same
    // Sekiro-style escape a human does, via the same tryDodge path.
    if (b.state === 'broken' && bot.role !== 'dummy') {
      if (!bot.brokenDodgeAt) bot.brokenDodgeAt = now + 0.2 + (1 - bot.skill) * 0.55;
      if (now >= bot.brokenDodgeAt) {
        bot.brokenDodgeAt = 1e9;
        let foe = null, fd = Infinity;
        for (const o of this.players.values()) {
          if (o.id === b.id || o.state === 'dead' || o.spectating || o.room !== this) continue;
          if (duel && !this.fighterIds.includes(o.id)) continue;
          const od = Math.hypot(o.x - b.x, o.z - b.z);
          if (od < fd) { fd = od; foe = o; }
        }
        if (foe) {
          const ax = b.x - foe.x, az = b.z - foe.z;
          const al = Math.hypot(ax, az) || 1;
          b.aimYaw = Math.atan2(-ax / al, -az / al);
          // dodge direction is passed as a normalized vector with a small tangential bias so the
          // bot does not simply back into the arena wall
          const tx = -az / al, tz = ax / al;
          this.tryDodge(b, now, { x: -ax / al + tx * 0.45 * bot.strafe, z: -az / al + tz * 0.45 * bot.strafe, aimYaw: b.aimYaw });
          // pressed inside the mandatory stun window the dodge is queued and fires when it closes;
          // otherwise (cooldown still running) try again shortly
          if (b.state === 'broken') bot.brokenDodgeAt = b.brokenQueue ? 1e9 : now + 0.12;
        }
      }
    }
    if (b.state === 'dead' || b.state === 'broken' || b.state === 'hit' || b.state === 'deathblow' || b.state === 'mikiri') {
      b.moveX = 0; b.moveZ = 0; b.guard = false;
      bot.guardRolled = false; bot.dodgeRolled = false;
      if (b.state === 'hit') {
        // Staggered (hit or deflected): drop the rest of the string and take a beat to reset.
        bot.comboLeft = 0;
        bot.nextAttackAt = Math.max(bot.nextAttackAt, now + 0.55 + Math.random() * 0.3);
      }
      return;
    }

    // pick nearest living target (in training the bots focus on the trainee, not each other)
    const role = this.type === 'training' ? bot.role || 'spar' : 'spar';
    const sparring = this.type === 'training' && role === 'spar';
    let target = null, bestD = Infinity;
    for (const q of this.players.values()) {
      if (q.id === b.id || q.state === 'dead' || q.spectating || q.room !== this) continue;
      if (duel && !this.fighterIds.includes(q.id)) continue;
      if (sparring && q.isBot) continue;
      const d = Math.hypot(q.x - b.x, q.z - b.z);
      if (d < bestD) { bestD = d; target = q; }
    }
    if (!target) { b.moveX = 0; b.moveZ = 0; b.guard = false; return; }
    if (bot.targetId !== target.id) {
      bot.targetId = target.id;
      bot.guardRolled = false;
      bot.dodgeRolled = false;
      bot.comboLeft = 0;
    }

    const dx = target.x - b.x, dz = target.z - b.z;
    const d = Math.hypot(dx, dz) || 0.001;
    const dirX = dx / d, dirZ = dz / d;
    b.aimYaw = Math.atan2(dx, dz);

    // Training dummy: stands its ground, faces the trainee and never guards.
    if (role === 'dummy') {
      b.moveX = 0; b.moveZ = 0;
      b.guard = false; b.deflectArmed = false;
      return;
    }

    // Deflect-only partner: stands its ground and only ever raises guard to parry incoming swings.
    if (role === 'deflect') {
      if (b.guard && now >= bot.guardUntil) { b.guard = false; b.guardHeld = false; b.deflectArmed = false; }
      const timeToHit = target.state === 'attack' ? target.hitAt - now : Infinity;
      const threat = target.state === 'attack' && timeToHit > -0.02 && timeToHit < 0.5 && d < 4.6;
      if (!threat) {
        bot.guardRolled = false;
      } else if (b.state === 'idle' && !bot.guardRolled) {
        const delay = timeToHit - bot.reaction * 0.55;
        if (delay <= dt * 1.35) {
          bot.guardRolled = true;
          bot.guardUntil = target.hitAt + 0.16;
          this.setGuard(b, true, now);
          b.deflectArmed = true;
        }
      }
      b.moveX = 0; b.moveZ = 0;
      return;
    }

    // Training: the sparring brothers take turns so the trainee faces one blade at a time.
    // Only the holder of the turn attacks; the others circle at a respectful distance. The holder
    // yields the floor once its swing/chain is done, and everyone rests a moment before the next turn.
    let sparWaiting = false;
    if (sparring && this.sparHold) {
      // test-only: everyone waits their turn indefinitely (see onDebug `sparHold`)
      this.sparTurnId = null;
      sparWaiting = true;
    } else if (sparring) {
      const holder = this.sparTurnId ? this.players.get(this.sparTurnId) : null;
      if (this.sparTurnId && !holder) { this.sparTurnId = null; this.sparTurnUntil = 0; }
      else if (holder && holder.state === 'dead') { this.sparTurnId = null; this.sparTurnUntil = now + 0.6; }
      if (this.sparTurnId !== b.id) {
        if (now >= this.sparTurnUntil && this.nextSparBot() === b) {
          this.sparTurnId = b.id;
          this.sparLastId = b.id;
          this.sparTurnUntil = now + 4.0; // safety cap in case the trainee keeps running
          bot.sparAttacked = false;
          bot.comboLeft = 0;
          bot.guardUntil = 0;
          bot.nextAttackAt = now + rand(0.35, 0.85);
        } else {
          sparWaiting = true;
        }
      }
      if (!sparWaiting && b.state === 'idle' && bot.comboLeft === 0 && (bot.sparAttacked || now >= this.sparTurnUntil)) {
        this.sparTurnId = null;
        this.sparTurnUntil = now + rand(1.15, 1.9);
        bot.sparAttacked = false;
        bot.retreatUntil = now + 0.8;
        bot.nextAttackAt = now + 1.4;
        sparWaiting = true;
      }
    }

    // managing held guard from an earlier decision (guardHeld too, so the bot's key state does
    // not keep the guard pinned up through raiseHeldGuard after it lets go)
    if (b.guard && now >= bot.guardUntil) {
      b.guard = false;
      b.guardHeld = false;
      b.deflectArmed = false;
    }

    // release guard to attack
    if (b.state === 'attack' || b.state === 'dodge' || b.state === 'heal') {
      // no guard while committed
    }

    const timeToEnemyHit = target.state === 'attack' ? target.hitAt - now : Infinity;
    const enemyThreat = target.state === 'attack' && timeToEnemyHit > -0.02 && timeToEnemyHit < 0.5 && (duel || d < 4.6);
    const peril = target.state === 'attack' && target.attackKind === 'perilous' ? target.perilKind || '' : '';

    // Air jump for a Head Stomp: after leaping a sweep (or any jump over a foe), stomp down on them.
    if (b.y > 0.45 && !b.airJumped && b.state === 'idle' && d <= 3.0) {
      const drop = b.y - target.y;
      if (drop > 0.45 && drop < 3.2 && Math.random() < bot.skill * 0.9 + 0.22) {
        this.tryJump(b, now);
        return;
      }
    }

    // 1) Deathblow a broken opponent as soon as reaction allows.
    if (target.state === 'broken' && d <= 3.25 && b.state === 'idle') {
      b.aimYaw = Math.atan2(target.x - b.x, target.z - b.z);
      this.tryDeathblow(b, now);
      b.moveX = 0; b.moveZ = 0;
      return;
    }

    // 2) Defend. Roll once per incoming swing: deflect, block, leap a sweep, evade a grab, or eat it.
    if (enemyThreat && !bot.guardRolled) {
      bot.dodgeRolled = false;
      const facing = (dx * Math.sin(target.yaw) + dz * Math.cos(target.yaw)) / d;
      const canDefend = b.state === 'idle';
      if (facing > 0.25 && d < (peril === 'thrust' ? 5.0 : 4.4) && canDefend) {
        if (peril === 'sweep') {
          // leap the sweep; the air-jump check above turns the leap into a Head Stomp
          if (timeToEnemyHit <= 0.24) {
            bot.guardRolled = true;
            b.moveX = 0; b.moveZ = 0;
            this.tryJump(b, now);
            return;
          }
        } else if (peril === 'grab') {
          if (timeToEnemyHit <= 0.2) {
            bot.guardRolled = true;
            const roll = Math.random();
            if (roll < 0.55) {
              const side = Math.random() < 0.5 ? -1 : 1;
              b.moveX = -dirZ * side; b.moveZ = dirX * side;
            } else {
              b.moveX = -dirX; b.moveZ = -dirZ;
            }
            this.tryDodge(b, now);
            return;
          }
        } else if (peril === 'thrust' && Math.random() < 0.55) {
          // Mikiri Counter: dodge forward INTO the thrust so the i-frames pass through it
          if (timeToEnemyHit <= 0.5 && timeToEnemyHit > 0.1) {
            bot.guardRolled = true;
            b.moveX = dirX; b.moveZ = dirZ;
            this.tryDodge(b, now);
            return;
          }
        } else if (target.attackKind === 'thrust') {
          // charged thrust beats a plain guard: deflect it on time, or sidestep right through it
          if (Math.random() < 0.6) {
            const delay = timeToEnemyHit - bot.reaction * 0.5;
            if (delay <= dt * 1.35) {
              bot.guardRolled = true;
              bot.guardUntil = target.hitAt + 0.16;
              this.setGuard(b, true, now);
            }
          } else if (timeToEnemyHit <= 0.22) {
            bot.guardRolled = true;
            b.moveX = dirX; b.moveZ = dirZ;
            this.tryDodge(b, now);
            return;
          }
        } else {
          const r = Math.random();
          if (r < bot.skill) {
            // Wait until the last reaction window, then press guard so the deflect is timed.
            const delay = timeToEnemyHit - bot.reaction * 0.55;
            if (delay <= dt * 1.35) {
              bot.guardRolled = true;
              bot.guardUntil = target.hitAt + 0.16;
              this.setGuard(b, true, now);
            }
          } else if (r < Math.min(0.95, bot.skill + 0.42)) {
            // hold block before impact; deliberately not a deflect
            if (timeToEnemyHit <= 0.3) {
              bot.guardRolled = true;
              bot.guardUntil = target.hitAt + 0.12;
              this.setGuard(b, true, now);
              b.deflectArmed = false;
            }
          } else if (timeToEnemyHit <= 0.24) {
            // dodge sideways through the swing
            bot.guardRolled = true;
            const side = Math.random() < 0.5 ? -1 : 1;
            b.moveX = -dirZ * side; b.moveZ = dirX * side;
            this.tryDodge(b, now);
            return;
          }
        }
      } else {
        bot.guardRolled = true; // cannot defend this swing (facing away / busy)
      }
    }
    if (!enemyThreat && target.state !== 'attack') {
      bot.guardRolled = false;
      bot.dodgeRolled = false;
    }

    // 3) Emergency healing.
    if (b.hp / b.maxHp < 0.36 && b.healCharges > 0 && b.state === 'idle' && d > 3.6 && now > bot.retreatUntil) {
      if (Math.random() < 0.07) {
        this.tryHeal(b, now);
        bot.retreatUntil = now + 2.2;
        return;
      }
    }
    if (b.state === 'heal') {
      // step away from the threat a little
      b.moveX = -dirX * 0.8 - dirZ * 0.5 * bot.strafe;
      b.moveZ = -dirZ * 0.8 + dirX * 0.5 * bot.strafe;
      return;
    }

    // 4) Attack decision.
    const atk = target.state === 'attack' ? 3.4 : 2.95;
    if (b.state === 'idle' && !b.guard && !sparWaiting) {
      if (d < atk && now >= bot.nextAttackAt) {
        if (Math.random() < bot.aggression) {
          // occasional perilous attack (thrust / sweep / grab), scaled by skill and telegraphed
          // with the same red warning as any other perilous swing
          const perilChance = (0.08 + bot.skill * 0.16) * (sparring ? 0.35 : 1);
          const facingNow = (dx * Math.sin(b.yaw) + dz * Math.cos(b.yaw)) / d;
          if (facingNow > 0.3 && Math.random() < perilChance) {
            const peril = pick(['thrust', 'sweep', 'grab']);
            this.tryPerilous(b, peril, now);
            bot.nextAttackAt = now + 1.45;
            bot.comboLeft = 0;
          } else if (target.guard && Math.random() < (bot.heavyBias > 0.78 ? 0.5 : 0.28)) {
            // guard-breaking thrust when the opponent turtles up (aggressive bots lean on it)
            this.tryAttack(b, 'thrust', now);
            bot.nextAttackAt = now + 0.95;
            bot.comboLeft = 0;
          } else {
            this.tryAttack(b, 'light', now);
            const rr = Math.random();
            bot.comboLeft = rr < 0.4 ? 3 : rr < 0.65 ? 2 : rr < 0.88 ? 1 : 0; // 1–4 cut patterns
            bot.nextAttackAt = now + 0.16 + Math.random() * 0.3;
          }
          return;
        }
      }
      // continue a buffered chain
      if (b.state !== 'attack' && bot.comboLeft > 0 && now >= bot.nextAttackAt - 0.02 && d < 3.25) {
        // handled below when the swing finishes; no-op here
      }
    }

    // Continue combos: buffer the next light while the pattern still has cuts left. When the
    // pattern is spent, take a Sekiro-style recovery pause before the next string starts, so bots
    // do not machine-gun attacks the instant a chain ends.
    if (b.state === 'attack' && b.attackKind === 'light') {
      const spec = attackSpec(b);
      if (bot.comboLeft > 0) {
        if (now - b.actionStart >= spec.hit * 0.6 && b.attackStep < ATTACKS.light.length - 1 && !b.queuedNext) {
          b.queuedNext = 'light';
          bot.comboLeft--;
        }
      } else if (!bot.chainPaused) {
        bot.chainPaused = true;
        bot.nextAttackAt = Math.max(bot.nextAttackAt, b.actionStart + b.actionDur + 0.55 + Math.random() * 0.55);
      }
    } else if (b.state !== 'attack') {
      bot.chainPaused = false;
    }

    // 5) Movement: orbit at preferred spacing, close in to strike, back off after swinging.
    let mx = 0, mz = 0;
    if (now < bot.strafeUntil) {
      mx = -dirZ * bot.strafe + dirX * 0.25;
      mz = dirX * bot.strafe + dirZ * 0.25;
    } else {
      bot.strafeUntil = now + rand(0.7, 1.8);
      bot.strafe = Math.random() < 0.5 ? -1 : 1;
    }

    const ideal = sparWaiting ? 5.6 : 2.15 + (1 - bot.aggression) * 0.9;
    if (now < bot.retreatUntil) {
      mx = -dirX; mz = -dirZ;
    } else if (d > ideal + 0.3) {
      mx += dirX * 1.2; mz += dirZ * 1.2;
    } else if (d < 1.55 && !sparWaiting) {
      mx -= dirX * 1.25; mz -= dirZ * 1.25;
      if (!b.guard && b.state === 'idle' && now >= bot.nextAttackAt && Math.random() < 0.35) {
        this.tryAttack(b, 'light', now);
        bot.nextAttackAt = now + 0.95 + Math.random() * 0.35;
        bot.comboLeft = Math.random() < 0.5 ? 1 : 0;
        bot.chainPaused = false;
      }
    } else {
      // orbit more aggressively when the opponent is broken or recovering
      const orbit = sparWaiting ? 0.9 : target.state === 'broken' ? 0.15 : 0.85;
      mx += -dirZ * bot.strafe * orbit;
      mz += dirX * bot.strafe * orbit;
    }

    // stay inside the arena and away from obstacles (steer toward centre when near the rim)
    const rim = Math.hypot(b.x, b.z);
    if (rim > ARENA_RADIUS - 2.2) {
      mx += (-b.x / rim) * 1.1;
      mz += (-b.z / rim) * 1.1;
    }
    for (const o of OBSTACLES) {
      const ox = b.x - o.x, oz = b.z - o.z;
      const od = Math.hypot(ox, oz);
      if (od < o.r + 1.5 && od > 0.001) {
        mx += (ox / od) * 1.3;
        mz += (oz / od) * 1.3;
      }
    }

    // occasional hard retreat when low
    if (b.hp / b.maxHp < 0.28 && d < 4 && now > bot.retreatUntil && Math.random() < 0.025) {
      bot.retreatUntil = now + rand(0.8, 1.5);
    }

    const mm = Math.hypot(mx, mz);
    if (mm > 0.01) {
      b.moveX = mx / Math.max(1, mm);
      b.moveZ = mz / Math.max(1, mm);
    } else {
      b.moveX = 0; b.moveZ = 0;
    }
    b.sprint = d > 5.5;
  }

  // ── Network ───────────────────────────────────────────────────────────────

  serializePlayer(p, now, full = false) {
    const o = {
      id: p.id, name: p.name, bot: p.isBot, color: p.color,
      x: r2(p.x), y: r2(p.y), z: r2(p.z), yaw: r2(p.yaw),
      hp: r1(p.hp), post: r1(p.posture), guard: p.guard ? 1 : 0,
      state: p.state, st: r2(Math.max(0, now - p.actionStart)), sd: r2(p.actionDur),
      kind: p.attackKind, wp: p.attackWeapon, step: p.attackStep, heal: p.healCharges,
      hk: p.state === 'hit' ? p.hitKind : undefined,
      peril: p.state === 'attack' && p.perilKind ? p.perilKind : undefined,
      kills: p.kills, deaths: p.deaths, score: p.score, wins: p.matchWins,
      inv: p.invulnUntil > now ? 1 : 0, spec: p.spectating ? 1 : 0,
      sprint: p.sprint ? 1 : 0,
      cd: r2(Math.max(0, p.dodgeCdUntil - now)),
      dead: p.state === 'dead' ? 1 : 0,
      res: p.res ?? 0,
      eq: p.equipped || '',
    };
    // Ammo left per sidearm, so the HUD can show real shot counts (and grey out empty tools).
    o.ammo = {};
    for (const wp of SIDEARM_ORDER) o.ammo[wp] = p.ammo?.[wp] ?? 0;
    if (full) {
      o.aimYaw = r2(p.aimYaw);
      o.spectating = p.spectating;
    }
    return o;
  }

  roomState(now) {
    const players = [...this.players.values()];
    const humans = players.filter((p) => !p.isBot);
    let top = null;
    if (this.type !== 'duel') {
      top = players.slice().sort((a, b) => b.score - a.score || a.deaths - b.deaths).slice(0, 8);
    }
    return {
      phase: this.phase,
      wait: !!this.wait,
      startIn: r2(Math.max(0, this.phaseEnd - now)),
      timeLeft: this.roundEndsAt > 0 ? Math.max(0, r2(this.roundEndsAt - now)) : null,
      winnerId: this.winnerId,
      winnerName: this.winnerId ? this.players.get(this.winnerId)?.name ?? null : null,
      roundMessage: this.roundMessage,
      fighterIds: this.fighterIds,
      championId: this.championId,
      duelRounds: this.type === 'duel' ? (this.duelBestOf || 1) : 0,
      roundWins: this.type === 'duel' ? this.fighterIds.map((id) => this.duelRoundWins.get(id) ?? 0) : [],
      queue: this.queue.map((id, i) => ({ id, name: this.players.get(id)?.name ?? '—', pos: i + 1 })),
      humans: this.humans,
      queueInfo: this.type === 'duel' ? this.queue.map((id) => this.players.get(id)).filter(Boolean).map((p, i) => ({ id: p.id, name: p.name, pos: i + 1 })) : [],
      top: top ? top.map((p) => ({ id: p.id, name: p.name, score: p.score, kills: p.kills, deaths: p.deaths, bot: p.isBot })) : [],
      scoreLimit: this.type === 'ffa' ? this.game.ffaRules.kills : 0,
      arsenal: this.game.arsenalList(),
      map: this.game.map,
      // in-flight sidearm shots: k 0 = bullet, 1 = rocket
      projs: this.projectiles.map((x) => ({
        id: x.id, o: x.owner, k: x.kind === 'rocket' ? 1 : 0, wp: x.wp,
        x: r2(x.x), y: r2(x.y), z: r2(x.z), yaw: r2(Math.atan2(x.vx, x.vz)),
        pitch: r2(Math.atan2(-(x.vy ?? 0), Math.hypot(x.vx, x.vz))),
      })),
    };
  }

  broadcastSnapshot(now) {
    const players = [...this.players.values()].map((p) => this.serializePlayer(p, now));
    const events = this.events.length ? this.events.slice() : undefined;
    const room = this.roomState(now);
    // millisecond precision: the client interpolates on this timeline, and 10 ms rounding made
    // consecutive snapshot gaps jitter (30/40/50 ms) even when the tick itself was regular
    const base = { type: 'snap', t: Math.round(now * 1000) / 1000, players, room };
    const baseStr = JSON.stringify(base);
    const withEvents = events ? JSON.stringify({ ...base, events }) : baseStr;

    // `withEvents` is already a JSON string (serialised once for every recipient) — send it as-is.
    // Passing it through game.send() would JSON.stringify it a second time and double-encode it.
    for (const p of this.players.values()) {
      if (p.isBot || !p.ws) continue;
      if (p.ws.readyState === WebSocket.OPEN) p.ws.send(withEvents);
    }
  }
}
