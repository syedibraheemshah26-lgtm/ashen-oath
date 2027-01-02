// Ashen Oath — client bootstrap: menus, session lifecycle, input focus, chat, UI loop.
import './styles.css';
import './menu.css';
import { Input, keyLabel, type BindAction } from './input';
import { Net, type JoinOpts } from './net';
import { AudioEngine } from './game/audio';
import { Game, type QualityId } from './game/Game';
import { loadVoxelSamurai } from './game/voxelModel';
import { Hud, toast } from './ui';
import { SIDEARMS } from './weapons';
import { mapName, normalizeMap } from './game/maps';
import { APP_VERSION, startUpdater } from './update';
import { isNativeShell, nativeHost, startNativeHost } from './host/nativeHost';
import type { Difficulty, LobbyRoom, Mode, SidearmId, SnapMsg, TrainVariant, WelcomeMsg } from './types';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

const canvas = $<HTMLCanvasElement>('game-canvas');
const input = new Input();
const net = new Net();
const audio = new AudioEngine();
const game = new Game(canvas, input, net, audio);
// Start fetching the voxel samurai immediately: by the time the player enters a match the rig is
// cached and every fighter mounts the voxel model synchronously (no procedural stand-in flash).
void loadVoxelSamurai();
const hud = new Hud(game);
// The attack control reads the HUD's per-frame execute gate: a tap becomes EXECUTE only when the
// red sigil is lit (broken foe, close, inside the forward sector); otherwise it stays a slash.
input.execReady = () => hud.execValid;
if (game.lite) console.info('[Ashen Oath] Lite renderer active — no GPU acceleration detected, or ?lite=1 was set.');

// Dev-only handle so automated smoke tests (scripts/smoke.mjs) can inspect state. A production
// build also exposes it when the page is opened with ?debug=1 (used to profile the real Electron app).
if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
  (window as unknown as Record<string, unknown>).__ashen = { game, hud, input, net, audio };
}

type Overlay = 'none' | 'pause' | 'chat' | 'results';
let inPlay = false;
let connecting = false;
let overlay: Overlay = 'none';

const CONNECT_TEXT: Record<Mode, { title: string; text: string }> = {
  ffa: { title: 'Entering Moonlit Melee…', text: 'First to 12 kills takes the night. Fallen blades return in three seconds.' },
  duel: { title: 'Entering the Duel of Blades…', text: 'The victor holds the floor. Challengers wait in line as the courtyard watches.' },
  training: { title: 'Entering the Quiet Courtyard…', text: 'No score, no clock. Learn the deflect at your own pace.' },
};

/** One-line connecting copy for the chosen training setup. */
function trainConnectText(train: TrainVariant, difficulty: Difficulty): string {
  const who = TRAIN_NAME[train];
  const diff = train === 'solo' || train === 'dummy' ? '' : ` · ${DIFF_NAME[difficulty]}`;
  return `${who}${diff} · ${mapName(net.map)}`;
}

// ── Name (persisted locally) ─────────────────────────────────────────────────

const nameInput = $<HTMLInputElement>('name-input');
const savedName = localStorage.getItem('ashen-oath-name');
if (savedName) nameInput.value = savedName;

function readName(): string {
  const cleaned = nameInput.value.replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 14);
  return cleaned || 'Ronin';
}

nameInput.addEventListener('change', () => {
  const name = readName();
  nameInput.value = name;
  localStorage.setItem('ashen-oath-name', name);
});

// ── Audio + fullscreen controls ──────────────────────────────────────────────

let muted = localStorage.getItem('ashen-oath-muted') === '1';

function applyMute() {
  audio.setMuted(muted);
  const btn = $('btn-sound');
  btn.classList.toggle('muted', muted);
  btn.setAttribute('aria-pressed', String(muted));
  btn.title = muted ? 'Unmute sound (M)' : 'Mute sound (M)';
  const optMute = document.getElementById('opt-mute') as HTMLInputElement | null;
  if (optMute) optMute.checked = muted;
  localStorage.setItem('ashen-oath-muted', muted ? '1' : '0');
}
applyMute();

function toggleMute() {
  audio.init();
  muted = !muted;
  applyMute();
  if (!muted) audio.sfx('ui', 0);
  toast(muted ? 'Sound muted.' : 'Sound on.', 1400);
}

$('btn-sound').addEventListener('click', toggleMute);
$('btn-fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else {
    document.documentElement.requestFullscreen?.().catch(() => {});
  }
});

// Web Audio can only start after a user gesture.
const unlockAudio = () => { audio.init(); };
window.addEventListener('pointerdown', unlockAudio, { once: true, passive: true });
window.addEventListener('keydown', unlockAudio, { once: true });

// ── Server info (LAN address + health pill) ──────────────────────────────────

const isLocalhost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
/** True inside the Capacitor app shell (phone APK): the game is bundled locally and the app hosts its own server. */
const isNativeApp = isNativeShell;

/** The address this device hosts on, for the "friends open this" line (phone: LAN IP + in-app port). */
function localOrigin(): string {
  if (isNativeApp) return nativeHost.lan[0] ?? (nativeHost.port ? `http://localhost:${nativeHost.port}` : location.origin);
  return location.origin;
}

/** Ask the local server for its LAN address and update the address line + pill. */
function refreshLocalUrl() {
  $('lan-url').textContent = localOrigin();
  fetch(net.http('/api/health'))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('offline'))))
    .then((data: { lan?: string[] }) => {
      if ((isLocalhost || isNativeApp) && Array.isArray(data.lan) && data.lan.length) {
        $('lan-url').textContent = data.lan[0];
        $('lan-url').title = 'Friends on the same Wi-Fi open this address';
      }
      // Back on the local server after visiting a remote host: restore the pill.
      const pill = $('server-pill');
      const label = pill.querySelector('span');
      if (!net.remoteHost && label && label.textContent !== 'LOCAL SERVER') {
        pill.classList.remove('offline');
        label.textContent = 'LOCAL SERVER';
      }
    })
    .catch(() => {
      if (net.remoteHost) return;
      const pill = $('server-pill');
      pill.classList.add('offline');
      const label = pill.querySelector('span');
      if (label) label.textContent = 'SERVER OFFLINE';
    });
}
refreshLocalUrl();

// ── Focus / pointer-lock helpers ─────────────────────────────────────────────

function requestLockSoon(delay = 70) {
  window.setTimeout(() => {
    if (inPlay && overlay === 'none' && !input.isTouch) input.requestLock();
  }, delay);
}

function openPause(kind: 'released' | 'menu') {
  if (!inPlay || overlay !== 'none') return;
  overlay = 'pause';
  input.setEnabled(false); // releases the mouse; onLockChange ignores this because overlay is already 'pause'
  const kicker = $('focus-kicker');
  const title = $('focus-title');
  const text = $('focus-text');
  title.textContent = 'The blade waits.';
  if (kind === 'menu') {
    kicker.textContent = 'STEP BACK';
    text.textContent = 'The courtyard keeps moving without you — standing idle here can get you struck. Return to the fight, or leave to the menu.';
  } else {
    kicker.textContent = 'FOCUS RELEASED';
    text.textContent = 'Click below to capture the mouse and return to the courtyard. The duel continues while this is open.';
  }
  $('btn-resume').textContent = 'Return to the fight';
  $('focus-overlay').hidden = false;
}

// Options from the pause card: the menu's Options sheet opens over the fight without leaving the
// match. The game keeps running behind it, exactly like the pause card itself.
function openPauseOptions() {
  if (!inPlay || overlay !== 'pause') return;
  cancelCapture();
  $('focus-overlay').hidden = true;
  // The HUD sits above the menu, so hide it while the sheet is up: otherwise the vitality bar,
  // ability strip and floating fighter tags show through and collide with the Options text.
  $('hud').hidden = true;
  $('menu').classList.remove('is-hidden');
  $('menu').classList.add('in-match');
  setPanel('options');
  $('menu').scrollTop = 0;
}

function closePauseOptions() {
  if (!inPlay) return;
  cancelCapture();
  $('menu').classList.add('is-hidden');
  $('menu').classList.remove('in-match');
  $('hud').hidden = false;
  $('focus-overlay').hidden = false;
}

function resumeGame() {
  if (!inPlay || overlay !== 'pause') return;
  cancelCapture();
  $('menu').classList.add('is-hidden');
  $('menu').classList.remove('in-match');
  overlay = 'none';
  $('focus-overlay').hidden = true;
  $('hud').hidden = false;
  input.setEnabled(true);
  audio.init();
  audio.sfx('ui', 0);
  if (!input.isTouch) input.requestLock();
}

input.onLockChange = (locked) => {
  if (!locked && inPlay && overlay === 'none' && !input.isTouch) openPause('released');
};

game.onPauseRequest = () => {
  if (inPlay && overlay === 'none') openPause('released');
};

// ── Chat ─────────────────────────────────────────────────────────────────────

const chatForm = $<HTMLFormElement>('chat-form');
const chatInput = $<HTMLInputElement>('chat-input');

function openChat() {
  if (!inPlay || overlay !== 'none' || input.isTouch) return;
  overlay = 'chat';
  (document.activeElement as HTMLElement | null)?.blur?.();
  input.setEnabled(false);
  chatForm.classList.add('active');
  chatInput.value = '';
  chatInput.focus();
}

function closeChat(refocus: boolean) {
  if (overlay === 'chat') overlay = 'none';
  chatForm.classList.remove('active');
  chatInput.value = '';
  if (document.activeElement === chatInput) chatInput.blur();
  if (refocus && inPlay && overlay === 'none') {
    input.setEnabled(true);
    if (!input.isTouch) requestLockSoon(40);
  }
}

chatInput.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.code === 'Escape') {
    e.preventDefault();
    closeChat(true);
  }
});
chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.replace(/\s+/g, ' ').trim().slice(0, 90);
  if (text) {
    net.chat(text);
    audio.sfx('chat', 0);
  }
  closeChat(true);
});
chatInput.addEventListener('blur', () => {
  if (overlay === 'chat') closeChat(true);
});

// ── Session lifecycle ────────────────────────────────────────────────────────

function startSession(msg: WelcomeMsg) {
  inPlay = true;
  connecting = false;
  overlay = 'none';
  audio.init();
  game.onWelcome(msg);
  hud.enter(msg);
  $('connecting').hidden = true;
  $('focus-overlay').hidden = true;
  $('results-overlay').hidden = true;
  $('menu').classList.add('is-hidden');
  input.setEnabled(true);
  if (!input.isTouch) requestLockSoon(90);
}

function endSession(message?: string) {
  inPlay = false;
  connecting = false;
  overlay = 'none';
  input.setEnabled(false);
  chatForm.classList.remove('active');
  if (document.activeElement === chatInput) chatInput.blur();
  $('focus-overlay').hidden = true;
  $('results-overlay').hidden = true;
  $('connecting').hidden = true;
  $('menu').classList.remove('in-match');
  cancelCapture();
  net.leaveRoom();
  game.leaveToMenu();
  hud.leave();
  $('menu').classList.remove('is-hidden');
  setPanel('lan');
  if (message) toast(message, 4200);
}

async function launch(mode: Mode, opts: JoinOpts = {}) {
  if (connecting || inPlay) return;
  connecting = true;
  audio.init();
  audio.sfx('uiBig', 0);
  const name = readName();
  nameInput.value = name;
  localStorage.setItem('ashen-oath-name', name);

  const labels = CONNECT_TEXT[mode];
  $('connecting-title').textContent = labels.title;
  $('connecting-text').textContent = mode === 'training'
    ? trainConnectText(opts.train ?? trainSel, opts.difficulty ?? diffSel)
    : labels.text;
  $('connecting').hidden = false;

  try {
    await net.connect(name, mode, opts);
  } catch (err) {
    connecting = false;
    $('connecting').hidden = true;
    toast(err instanceof Error ? err.message : 'Could not enter the courtyard. Is the server running?', 4200);
  }
}

net.onWelcome((msg) => startSession(msg));

net.onSnap((msg: SnapMsg) => {
  // Snapshots already in flight when we leave a room must not rebuild fighters on the menu.
  if (!inPlay) return;
  game.applySnapshot(msg);
  hud.onSnap(msg);
});

net.onError((msg) => {
  if (inPlay) toast(msg.message || 'The server refused that.', 3200);
});

net.onClose(() => {
  const wasConnecting = connecting;
  connecting = false;
  $('connecting').hidden = true;
  if (inPlay) {
    endSession('The connection to the courtyard was lost. Return when the server is back.');
  } else if (wasConnecting) {
    const host = net.remoteHost;
    toast(host
      ? `Could not reach ${host}. Is that PC hosting the game, and both on the same Wi-Fi?`
      : 'Could not reach the game server. Is it running?', 4600);
  }
});

// Results overlay releases the mouse so the table and buttons are usable.
hud.onResults = (visible) => {
  if (!inPlay) return;
  if (visible) {
    if (overlay === 'none') {
      overlay = 'results';
      input.setEnabled(false);
    }
  } else if (overlay === 'results') {
    overlay = 'none';
    input.setEnabled(true);
    if (!input.isTouch) requestLockSoon(70);
  }
};

game.onFeedback = (kind, data) => hud.feedback(kind, data);

// ── Armory (lobby-wide sidearms) ─────────────────────────────────────────────
// The toggle is server-side and shared: everyone in this lobby sees the same armory, and the
// katana is never taken away. State arrives over the lobby socket from page load.

const armoryEl = $('armory');
const armoryState = $('armory-state');
let lobbyOnline = false;

function renderArmory() {
  const list = net.arsenal;
  let stateText = 'Server offline';
  if (lobbyOnline) {
    if (!list.length) stateText = 'Katana only';
    else if (list.length === SIDEARMS.length) stateText = 'Katana + all sidearms';
    else stateText = 'Katana + ' + SIDEARMS.filter((s) => list.includes(s.id)).map((s) => s.short).join(', ');
  }
  armoryState.textContent = stateText;
  armoryEl.classList.toggle('offline', !lobbyOnline);
  armoryEl.querySelectorAll<HTMLButtonElement>('.armory-item').forEach((btn) => {
    const on = list.includes(btn.dataset.wp as SidearmId);
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.disabled = !lobbyOnline;
  });
  armoryEl.querySelectorAll<HTMLButtonElement>('.armory-preset').forEach((btn) => {
    btn.disabled = !lobbyOnline;
  });
}

armoryEl.querySelectorAll<HTMLButtonElement>('.armory-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const wp = btn.dataset.wp as SidearmId | undefined;
    if (!wp) return;
    audio.init();
    audio.sfx('ui', 0);
    net.setArsenal(wp, !net.arsenal.includes(wp));
  });
});
armoryEl.querySelectorAll<HTMLButtonElement>('.armory-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    audio.init();
    audio.sfx('ui', 0);
    net.setArsenal(btn.dataset.preset === 'all' ? 'all' : 'none');
  });
});

net.onOpen(() => { lobbyOnline = true; renderArmory(); renderRes(); renderMatchSettings(); if (panel === 'lan') void refreshLobby(); });
net.onClose(() => { lobbyOnline = false; renderArmory(); renderRes(); renderMatchSettings(); });
net.onArsenal(() => { lobbyOnline = true; renderArmory(); });
renderArmory();
// The phone app hosts its own server (native HTTP/WebSocket server + simulation worker), so
// Training works with no PC and friends on the same Wi-Fi can join this phone. The phone's own
// client dials the loopback address of that in-app server.
if (isNativeApp) {
  void startNativeHost().then((ok) => {
    if (!ok) { phoneJoinOnly(); return; }
    net.setLocalHost(nativeHost.host);
    setPill('LOCAL SERVER');
    net.openLobby();
    refreshLocalUrl();
    void refreshServerDetails();
  });
} else {
  net.openLobby();
}

// ── Resurrections (lobby-wide Sekiro-style charges, 0..3) ─────────────────────
// Shared like the arena and armory: whoever changes it changes it for the whole lobby, and
// every fighter who joins a room starts with that many charges. A lethal blow spends one and
// the fighter rises again at half vitality after a brief kneel (see server tryResurrect).

const resRow = $('res-row');
const resState = $('res-state');
const RES_NOTE = [
  'Off — lethal blows end the fight',
  '1 charge each — rise once at half vitality',
  '2 charges each — rise twice at half vitality',
  '3 charges each — rise three times at half vitality',
];

function renderRes() {
  const cur = lobbyOnline ? net.res : 0;
  resRow.classList.toggle('offline', !lobbyOnline);
  resRow.querySelectorAll<HTMLButtonElement>('.res-btn[data-res]').forEach((b) => {
    const on = Number(b.dataset.res) === cur;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
    b.disabled = !lobbyOnline;
  });
  if (resState) resState.textContent = lobbyOnline ? RES_NOTE[cur] ?? RES_NOTE[0] : 'Server offline';
}

resRow.querySelectorAll<HTMLButtonElement>('.res-btn[data-res]').forEach((b) => {
  b.addEventListener('click', () => {
    if (!lobbyOnline) return;
    const n = Number(b.dataset.res);
    if (!Number.isFinite(n)) return;
    audio.init();
    audio.sfx('ui', 0);
    net.setRes(n);
    renderRes();
  });
});

net.onRes(() => {
  lobbyOnline = true;
  renderRes();
});
renderRes();

// ── Match settings (FFA win rules + per-life loadout; lobby-wide like arena and resurrections) ──
const msEl = $('match-settings');
const msSummary = $('ms-summary');
const MS_TIME_LABEL: Record<number, string> = { 0: 'no clock', 180: '3 min', 360: '6 min', 600: '10 min', 900: '15 min' };
const MS_AMMO_WP: SidearmId[] = ['mallet', 'pistol', 'bazooka'];

function renderMatchSettings() {
  const r = net.ffa, lo = net.loadout;
  const setOut = (id: string, v: string | number) => { const el = document.getElementById(id); if (el && el.textContent !== String(v)) el.textContent = String(v); };
  setOut('ms-kills', r.kills);
  setOut('ms-gourds', lo.gourds);
  for (const wp of MS_AMMO_WP) setOut('ms-ammo-' + wp, lo.ammo[wp]);
  msEl.classList.toggle('offline', !lobbyOnline);
  msEl.querySelectorAll<HTMLButtonElement>('.ms-chips button').forEach((b) => {
    const on = b.dataset.duel !== undefined ? Number(b.dataset.duel) === net.duelRounds : Number(b.dataset.time) === r.time;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
    b.disabled = !lobbyOnline;
  });
  msEl.querySelectorAll<HTMLButtonElement>('.stepper button').forEach((b) => { b.disabled = !lobbyOnline; });
  const boTxt = net.duelRounds > 1 ? ` · duel best of ${net.duelRounds}` : '';
  msSummary.textContent = `First to ${r.kills} kills · ${MS_TIME_LABEL[r.time] ?? 'no clock'} · ${lo.gourds} gourd${lo.gourds === 1 ? '' : 's'}${boTxt}`;
}

msEl.querySelectorAll<HTMLButtonElement>('.stepper button').forEach((b) => {
  b.addEventListener('click', () => {
    if (!lobbyOnline) return;
    audio.init();
    audio.sfx('ui', 0);
    const kind = b.dataset.ms, d = Number(b.dataset.d) || 0;
    if (kind === 'kills') net.setFfaRules({ kills: Math.max(3, Math.min(50, net.ffa.kills + d)) });
    else if (kind === 'gourds') net.setGourds(Math.max(0, Math.min(5, net.loadout.gourds + d)));
    else if (kind === 'ammo' && b.dataset.wp) {
      const wp = b.dataset.wp as SidearmId;
      net.setAmmo(wp, net.loadout.ammo[wp] + d);
    }
    renderMatchSettings();
  });
});
msEl.querySelectorAll<HTMLButtonElement>('.ms-chips button').forEach((b) => {
  b.addEventListener('click', () => {
    if (!lobbyOnline) return;
    audio.init();
    audio.sfx('ui', 0);
    if (b.dataset.duel !== undefined) {
      net.setDuelRounds(Number(b.dataset.duel));
      renderMatchSettings();
      return;
    }
    const t = Number(b.dataset.time);
    if (!Number.isFinite(t)) return;
    net.setFfaRules({ time: t });
    renderMatchSettings();
  });
});
net.onDuelRounds(() => { lobbyOnline = true; renderMatchSettings(); });
net.onFfaRules(() => { lobbyOnline = true; renderMatchSettings(); });
net.onLoadout(() => { lobbyOnline = true; renderMatchSettings(); });
renderMatchSettings();

// ── Menu panels: Story / Training / LAN Arena / Options ─────────────────────

type PanelId = 'story' | 'training' | 'lan' | 'options';
let panel: PanelId = 'lan';

function setPanel(next: PanelId) {
  panel = next;
  document.querySelectorAll<HTMLButtonElement>('#menu .nav-item').forEach((b) => {
    const on = b.dataset.panel === next;
    b.classList.toggle('is-active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  document.querySelectorAll<HTMLElement>('#menu .menu-panel').forEach((p) => {
    const on = p.dataset.panel === next;
    p.classList.toggle('is-active', on);
    p.hidden = !on;
  });
  // The Armory (lobby-wide sidearms) is docked into both the LAN and the Training panel so sidearm
  // items are never buried in a different tab.
  if (armoryEl) {
    if (next === 'training') {
      const actions = document.querySelector<HTMLElement>('#menu .menu-panel[data-panel="training"] .panel-actions');
      actions?.parentElement?.insertBefore(armoryEl, actions);
    } else if (next === 'lan') {
      const strip = $('lobby-strip');
      strip.parentElement?.insertBefore(armoryEl, strip);
    }
  }
  const host = document.querySelector<HTMLElement>('#menu .menu-panels');
  if (host) host.scrollTop = 0;
  $('menu').scrollTop = 0;
  if (next === 'lan') {
    void refreshLobby();
    void refreshServerDetails();
    void refreshJoinLobbies();
  }
}

document.querySelectorAll<HTMLButtonElement>('#menu .nav-item').forEach((b) => {
  b.addEventListener('click', () => {
    const p = b.dataset.panel as PanelId | undefined;
    if (!p || p === panel) return;
    audio.init();
    audio.sfx('ui', 0);
    setPanel(p);
  });
});
document.querySelectorAll<HTMLButtonElement>('#menu [data-goto-panel]').forEach((b) => {
  b.addEventListener('click', () => {
    const p = b.dataset.gotoPanel as PanelId | undefined;
    if (!p) return;
    audio.init();
    audio.sfx('ui', 0);
    setPanel(p);
  });
});

// ── Training setup (opponent, difficulty) ────────────────────────────────────

let trainSel: TrainVariant = 'spar';
let diffSel: Difficulty = 'normal';

const TRAIN_NAME: Record<TrainVariant, string> = {
  spar: 'Three brothers',
  solo: 'Empty floor',
  dummy: 'Dummy',
  bot: 'Fighting bot',
  deflect: 'Deflect partner',
};

const TRAIN_COPY: Record<TrainVariant, string> = {
  spar: 'Three brothers, one blade at a time. No clock. No score.',
  solo: 'Empty floor. Learn the reach of your blade.',
  dummy: 'A silent dummy that never strikes back.',
  bot: 'A live duellist. Slash, guard, punish.',
  deflect: 'He only guards. Time your strikes to deflect.',
};

const DIFF_NAME: Record<Difficulty, string> = { easy: 'Easy', normal: 'Normal', hard: 'Hard', master: 'Master' };

const DIFF_COPY: Record<Difficulty, string> = {
  easy: 'Slow reads. Wide openings.',
  normal: 'Steady guard. Punishes sloppy spacing.',
  hard: 'Reads sooner. Presses harder.',
  master: 'Instant reads. Perfect deflects.',
};

function refreshTrainUi() {
  document.querySelectorAll<HTMLButtonElement>('#menu .opt-btn[data-train]').forEach((b) => {
    const on = b.dataset.train === trainSel;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll<HTMLButtonElement>('#menu .opt-btn[data-diff]').forEach((b) => {
    const on = b.dataset.diff === diffSel;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  $('train-note').textContent = TRAIN_COPY[trainSel];
  $('train-diff-note').textContent = trainSel === 'solo' || trainSel === 'dummy'
    ? `${TRAIN_NAME[trainSel]} ignores difficulty.`
    : DIFF_COPY[diffSel];
  $('train-summary').textContent = `${TRAIN_NAME[trainSel]} · ${DIFF_NAME[diffSel]} · ${mapName(net.map)}`;
}

document.querySelectorAll<HTMLButtonElement>('#menu .opt-btn[data-train]').forEach((b) => {
  b.addEventListener('click', () => {
    const v = b.dataset.train as TrainVariant | undefined;
    if (!v || v === trainSel) return;
    audio.init();
    audio.sfx('ui', 0);
    trainSel = v;
    refreshTrainUi();
  });
});
document.querySelectorAll<HTMLButtonElement>('#menu .opt-btn[data-diff]').forEach((b) => {
  b.addEventListener('click', () => {
    const v = b.dataset.diff as Difficulty | undefined;
    if (!v || v === diffSel) return;
    audio.init();
    audio.sfx('ui', 0);
    diffSel = v;
    refreshTrainUi();
  });
});
$('train-begin').addEventListener('click', () => {
  void launch('training', { train: trainSel, difficulty: diffSel });
});

// ── Arena map (shared by the whole lobby, previewed on the menu backdrop) ─────

function renderMaps() {
  const cur = net.map;
  document.querySelectorAll<HTMLButtonElement>('#menu .map-btn[data-map]').forEach((b) => {
    const on = b.dataset.map === cur;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  refreshTrainUi();
}

function chooseMap(id: string) {
  const m = normalizeMap(id);
  audio.init();
  audio.sfx('ui', 0);
  if (m !== net.map) net.setMap(m);
  if (game.mapId !== m) game.setMap(m);
  renderMaps();
}

document.querySelectorAll<HTMLButtonElement>('#menu .map-btn[data-map]').forEach((b) => {
  b.addEventListener('click', () => {
    const id = b.dataset.map;
    if (id) chooseMap(id);
  });
});

net.onMap((m) => {
  if (game.mapId !== m) game.setMap(m);
  renderMaps();
});

// ── Options (saved on this device) ───────────────────────────────────────────

const optPixel = $<HTMLInputElement>('opt-pixel');
const optShake = $<HTMLInputElement>('opt-shake');
const optSens = $<HTMLInputElement>('opt-sens');
const optInvert = $<HTMLInputElement>('opt-invert');
const optVol = $<HTMLInputElement>('opt-vol');
const optMute = $<HTMLInputElement>('opt-mute');
const optQuality = $<HTMLSelectElement>('opt-quality');
const optFov = $<HTMLInputElement>('opt-fov');
const optCamDist = $<HTMLInputElement>('opt-camdist');
const optParticles = $<HTMLInputElement>('opt-particles');
const optShadow = $<HTMLInputElement>('opt-shadow');
const optQualityVal = $('opt-quality-val');
const optPixelVal = $('opt-pixel-val');
const optFovVal = $('opt-fov-val');
const optCamDistVal = $('opt-camdist-val');
const optParticlesVal = $('opt-particles-val');
const optShakeVal = $('opt-shake-val');
const optSensVal = $('opt-sens-val');
const optVolVal = $('opt-vol-val');

function optNum(key: string, def: number, min: number, max: number): number {
  const raw = localStorage.getItem(key);
  const v = raw === null ? NaN : parseFloat(raw);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
}

const QUALITY_NAMES: Record<QualityId, string> = { auto: 'AUTO', low: 'LOW', medium: 'MED', high: 'HIGH' };

function syncOptionLabels() {
  optQualityVal.textContent = QUALITY_NAMES[game.quality] ?? 'AUTO';
  optPixelVal.textContent = `${game.pixelSize}×`;
  optFovVal.textContent = `${Math.round(game.baseFov)}°`;
  optCamDistVal.textContent = `${Math.round(game.camDistScale * 100)}%`;
  optParticlesVal.textContent = `${Math.round(game.effects.quality * 100)}%`;
  optShakeVal.textContent = `${Math.round(game.shakeScale * 100)}%`;
  optSensVal.textContent = input.lookSens.toFixed(2);
  optVolVal.textContent = `${Math.round(audio.volume * 100)}%`;
}

function applyOptions() {
  const q = (optQuality.value as QualityId) || 'auto';
  if (q !== game.quality) game.setQuality(q);
  game.setPixelSize(parseFloat(optPixel.value));
  game.baseFov = parseFloat(optFov.value);
  game.camDistScale = parseFloat(optCamDist.value);
  game.setShadows(optShadow.checked);
  game.setParticles(parseFloat(optParticles.value));
  game.shakeScale = parseFloat(optShake.value);
  input.lookSens = parseFloat(optSens.value);
  input.invertY = optInvert.checked;
  audio.volume = parseFloat(optVol.value);
  audio.setMuted(muted);
  // Persisted on this device only — one profile per PC, so a weak machine keeps its potato settings
  localStorage.setItem('ashen-oath-quality', game.quality);
  localStorage.setItem('ashen-oath-pixel', String(game.pixelSize));
  localStorage.setItem('ashen-oath-fov', String(game.baseFov));
  localStorage.setItem('ashen-oath-camdist', String(game.camDistScale));
  localStorage.setItem('ashen-oath-particles', String(game.particlesScale));
  localStorage.setItem('ashen-oath-shadows', game.shadows ? '1' : '0');
  localStorage.setItem('ashen-oath-shake', String(game.shakeScale));
  localStorage.setItem('ashen-oath-sens', String(input.lookSens));
  localStorage.setItem('ashen-oath-invert', optInvert.checked ? '1' : '0');
  localStorage.setItem('ashen-oath-volume', String(audio.volume));
  syncOptionLabels();
}

function loadOptions() {
  const savedQ = localStorage.getItem('ashen-oath-quality');
  optQuality.value = savedQ === 'low' || savedQ === 'medium' || savedQ === 'high' ? savedQ : 'auto';
  // First run on a software renderer starts chunkier (3×) than on a real GPU (2×).
  optPixel.value = String(Math.round(optNum('ashen-oath-pixel', game.lite ? 3 : 2, 1, 6)));
  optFov.value = String(optNum('ashen-oath-fov', 62, 50, 85));
  optCamDist.value = String(optNum('ashen-oath-camdist', 1, 0.7, 1.5));
  optParticles.value = String(optNum('ashen-oath-particles', 1, 0.2, 1));
  optShadow.checked = localStorage.getItem('ashen-oath-shadows') !== '0';
  optShake.value = String(optNum('ashen-oath-shake', 1, 0, 1));
  optSens.value = String(optNum('ashen-oath-sens', 1, 0.3, 2.5));
  optInvert.checked = localStorage.getItem('ashen-oath-invert') === '1';
  optVol.value = String(optNum('ashen-oath-volume', 0.8, 0, 1));
  applyOptions();
}

// Touch-control layout: phones only (Options → Touch controls is hidden on desktop).
type TouchKey = 'joySize' | 'joyX' | 'joyY' | 'btnScale' | 'btnX' | 'btnY';
const TOUCH_KEY = 'ashen-oath-touch';
const TOUCH_CSS: Record<TouchKey, string> = {
  joySize: '--joy-size', joyX: '--joy-x', joyY: '--joy-y', btnScale: '--tbtn-scale', btnX: '--tbtn-x', btnY: '--tbtn-y',
};
const TOUCH_LIMITS: Record<TouchKey, [number, number]> = {
  joySize: [90, 190], joyX: [4, 180], joyY: [4, 180], btnScale: [70, 140], btnX: [4, 180], btnY: [4, 200],
};
const touchKeys = Object.keys(TOUCH_CSS) as TouchKey[];
const touchInputs: Record<TouchKey, HTMLInputElement> = {
  joySize: $<HTMLInputElement>('opt-joy-size'),
  joyX: $<HTMLInputElement>('opt-joy-x'),
  joyY: $<HTMLInputElement>('opt-joy-y'),
  btnScale: $<HTMLInputElement>('opt-tbtn-scale'),
  btnX: $<HTMLInputElement>('opt-tbtn-x'),
  btnY: $<HTMLInputElement>('opt-tbtn-y'),
};
let touchLayout: Partial<Record<TouchKey, number>> = {};
try {
  const raw = JSON.parse(localStorage.getItem(TOUCH_KEY) || '{}') as Record<string, unknown>;
  for (const k of touchKeys) {
    const v = Number(raw?.[k]);
    if (Number.isFinite(v)) touchLayout[k] = Math.min(TOUCH_LIMITS[k][1], Math.max(TOUCH_LIMITS[k][0], v));
  }
} catch { touchLayout = {}; }

function writeTouchVars() {
  const st = document.documentElement.style;
  for (const k of touchKeys) {
    const v = touchLayout[k];
    if (v === undefined) st.removeProperty(TOUCH_CSS[k]);
    else st.setProperty(TOUCH_CSS[k], k === 'btnScale' ? (v / 100).toFixed(2) : `${v}px`);
  }
}

/** Sliders show the saved value, or whatever the CSS default is for this orientation. */
function syncTouchSliders() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of touchKeys) {
    let v = touchLayout[k];
    if (v === undefined) {
      const parsed = parseFloat(cs.getPropertyValue(TOUCH_CSS[k]));
      v = Number.isFinite(parsed) ? Math.round(k === 'btnScale' ? parsed * 100 : parsed) : TOUCH_LIMITS[k][0];
    }
    const inp = touchInputs[k];
    if (inp.value !== String(v)) inp.value = String(v);
    const out = document.getElementById(`${inp.id}-val`);
    if (out) out.textContent = k === 'btnScale' ? `${v}%` : `${v}px`;
  }
}

function saveTouchLayout() {
  if (Object.keys(touchLayout).length === 0) localStorage.removeItem(TOUCH_KEY);
  else localStorage.setItem(TOUCH_KEY, JSON.stringify(touchLayout));
  writeTouchVars();
  syncTouchSliders();
}

for (const k of touchKeys) {
  touchInputs[k].addEventListener('input', () => {
    const v = parseFloat(touchInputs[k].value);
    if (!Number.isFinite(v)) return;
    touchLayout[k] = v;
    saveTouchLayout();
  });
}
$('opt-touch-reset').addEventListener('click', () => {
  touchLayout = {};
  tpSaved = {};
  tpDraft = { ...TP_DEFAULT };
  drawTouchPreview();
  try { localStorage.removeItem(TP_KEY); } catch { /* ignore */ }
  saveTouchLayout();
  applyTouchPositions();
  toast('Touch layout reset.', 1400);
});
window.addEventListener('resize', () => { syncTouchSliders(); drawTouchPreview(); });
writeTouchVars();
syncTouchSliders();

// ── Touch layout editor: drag the preview controls on the arena, then Save ───
// Positions are fractions of the preview box (centre of each control), stored on the device
// and applied to the in-game touch layer as percentages of the screen.
type TpId = 'joy' | 'lock' | 'step' | 'leap' | 'block' | 'slash';
const TP_KEY = 'ashen-oath-touchpos.v1';
const TP_IDS: TpId[] = ['joy', 'lock', 'step', 'leap', 'block', 'slash'];
const TP_DEFAULT: Record<TpId, { x: number; y: number }> = {
  joy: { x: 0.14, y: 0.8 }, lock: { x: 0.86, y: 0.48 }, step: { x: 0.7, y: 0.66 },
  leap: { x: 0.86, y: 0.62 }, block: { x: 0.72, y: 0.84 }, slash: { x: 0.9, y: 0.82 },
};
const TP_REAL: Record<TpId, string> = {
  joy: '#joy', lock: '.tb-lock', step: '.tb-step', leap: '.tb-jump', block: '.tb-defend', slash: '.tb-slash',
};
let tpSaved: Partial<Record<TpId, { x: number; y: number }>> = {};
let tpDraft: Record<TpId, { x: number; y: number }> = { ...TP_DEFAULT };
try {
  const raw = JSON.parse(localStorage.getItem(TP_KEY) || '{}') as Record<string, unknown>;
  for (const id of TP_IDS) {
    const v = raw?.[id] as { x?: unknown; y?: unknown } | undefined;
    const x = Number(v?.x), y = Number(v?.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const c = { x: Math.min(0.97, Math.max(0.03, x)), y: Math.min(0.94, Math.max(0.06, y)) };
      tpSaved[id] = c;
      tpDraft[id] = c;
    }
  }
} catch { tpSaved = {}; }

const tpPreview = $('touch-preview');
const tpChips = new Map<TpId, HTMLElement>();
tpPreview.querySelectorAll<HTMLElement>('.tp-pad').forEach((el) => {
  const id = el.dataset.tp as TpId;
  if (TP_IDS.includes(id)) tpChips.set(id, el);
});

function drawTouchPreview() {
  for (const id of TP_IDS) {
    const el = tpChips.get(id);
    const p = tpDraft[id];
    if (el) { el.style.left = `${(p.x * 100).toFixed(2)}%`; el.style.top = `${(p.y * 100).toFixed(2)}%`; }
  }
}

function applyTouchPositions() {
  const cluster = document.querySelector<HTMLElement>('#touch-buttons');
  const pad = document.querySelector<HTMLElement>('#sprint-pad');
  const active = TP_IDS.some((id) => tpSaved[id]);
  if (!active) {
    // Back to the stylesheet layout: drop every inline override.
    for (const id of TP_IDS) {
      const el = document.querySelector<HTMLElement>(TP_REAL[id]);
      if (!el) continue;
      for (const prop of ['left', 'top', 'right', 'bottom', 'transform']) el.style.removeProperty(prop);
      el.style.removeProperty('--tb-tf');
    }
    if (cluster) for (const prop of ['left', 'top', 'right', 'bottom', 'width', 'height', 'transform']) cluster.style.removeProperty(prop);
    if (pad) for (const prop of ['left', 'top', 'right', 'bottom', 'transform']) pad.style.removeProperty(prop);
    return;
  }
  const pos = (id: TpId) => tpSaved[id] ?? TP_DEFAULT[id];
  if (cluster) {
    // Let the combat buttons sit anywhere: stretch their wrapper over the whole touch layer.
    cluster.style.setProperty('left', '0px', 'important');
    cluster.style.setProperty('top', '0px', 'important');
    cluster.style.setProperty('right', '0px', 'important');
    cluster.style.setProperty('bottom', '0px', 'important');
    cluster.style.setProperty('width', '100%', 'important');
    cluster.style.setProperty('height', '100%', 'important');
    cluster.style.setProperty('transform', 'none', 'important');
  }
  for (const id of TP_IDS) {
    const el = document.querySelector<HTMLElement>(TP_REAL[id]);
    if (!el) continue;
    const p = pos(id);
    el.style.setProperty('left', `${(p.x * 100).toFixed(2)}%`, 'important');
    el.style.setProperty('top', `${(p.y * 100).toFixed(2)}%`, 'important');
    el.style.setProperty('right', 'auto', 'important');
    el.style.setProperty('bottom', 'auto', 'important');
    if (id === 'joy') {
      el.style.setProperty('transform', 'translate(-50%, -50%)', 'important');
    } else {
      // Compose with the stylesheet: base centre + the action-button size slider.
      el.style.setProperty('--tb-tf', 'translate(-50%, -50%) scale(var(--tbtn-scale, 1))');
    }
  }
  if (pad) {
    const j = pos('joy');
    pad.style.setProperty('left', `${(j.x * 100).toFixed(2)}%`, 'important');
    pad.style.setProperty('top', `calc(${(j.y * 100).toFixed(2)}% - (var(--joy-size, 132px) / 2 + 22px))`, 'important');
    pad.style.setProperty('right', 'auto', 'important');
    pad.style.setProperty('bottom', 'auto', 'important');
    pad.style.setProperty('transform', 'translate(-50%, -50%)', 'important');
  }
}

let tpDrag: { id: TpId; el: HTMLElement; pid: number } | null = null;
for (const [id, el] of tpChips) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    audio.init();
    tpDrag = { id, el, pid: e.pointerId };
    el.classList.add('dragging');
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  el.addEventListener('pointermove', (e) => {
    if (!tpDrag || tpDrag.pid !== e.pointerId || tpDrag.id !== id) return;
    const r = tpPreview.getBoundingClientRect();
    if (!r.width || !r.height) return;
    tpDraft[id] = {
      x: Math.min(0.97, Math.max(0.03, (e.clientX - r.left) / r.width)),
      y: Math.min(0.94, Math.max(0.06, (e.clientY - r.top) / r.height)),
    };
    drawTouchPreview();
  });
  const endTpDrag = (e: PointerEvent) => {
    if (!tpDrag || tpDrag.pid !== e.pointerId) return;
    tpDrag.el.classList.remove('dragging');
    tpDrag = null;
  };
  el.addEventListener('pointerup', endTpDrag);
  el.addEventListener('pointercancel', endTpDrag);
}

$('opt-touch-save').addEventListener('click', () => {
  audio.init();
  audio.sfx('ui', 0);
  tpSaved = {};
  for (const id of TP_IDS) tpSaved[id] = { ...tpDraft[id] };
  try { localStorage.setItem(TP_KEY, JSON.stringify(tpSaved)); } catch { /* ignore */ }
  applyTouchPositions();
  toast('Touch layout saved.', 1400);
});

drawTouchPreview();
applyTouchPositions();

for (const el of [optPixel, optFov, optCamDist, optParticles, optShake, optSens, optVol]) el.addEventListener('input', applyOptions);
optQuality.addEventListener('change', () => {
  audio.init();
  audio.sfx('ui', 0);
  applyOptions();
  toast(`Graphics: ${QUALITY_NAMES[game.quality]}`, 1200);
});
optShadow.addEventListener('change', applyOptions);
optInvert.addEventListener('change', applyOptions);

// ── Rebinding (Options → Controls): click a key tile, press the new key ───────

let capturing: { action: BindAction; btn: HTMLButtonElement } | null = null;

function cancelCapture() {
  if (!capturing) return;
  const { btn } = capturing;
  capturing = null;
  btn.classList.remove('capturing');
  btn.removeAttribute('aria-pressed');
  refreshBinds();
}

function refreshBinds() {
  document.querySelectorAll<HTMLButtonElement>('.bind-btn').forEach((btn) => {
    const action = btn.dataset.bind as BindAction | undefined;
    if (!action) return;
    const kbd = btn.querySelector('kbd');
    const label = keyLabel(input.binds[action]);
    const on = capturing?.action === action;
    if (kbd) kbd.textContent = on ? '…' : label;
    btn.setAttribute('aria-label', `${action}: ${label}. Click to rebind`);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.classList.toggle('capturing', on);
  });
}

document.querySelectorAll<HTMLButtonElement>('.bind-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    const action = btn.dataset.bind as BindAction | undefined;
    if (!action) return;
    audio.init();
    audio.sfx('ui', 0);
    if (capturing?.btn === btn) { cancelCapture(); return; }
    cancelCapture();
    capturing = { action, btn };
    refreshBinds();
  });
});

// Capture phase so the key press that rebinds never also triggers a game hotkey.
window.addEventListener('keydown', (e) => {
  if (!capturing) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  if (e.code === 'Escape') { audio.sfx('ui', 0); cancelCapture(); return; }
  const { action } = capturing;
  capturing = null;
  input.setBind(action, e.code);
  refreshBinds();
  audio.sfx('ui', 0);
  toast(`${action} → ${keyLabel(e.code)}`, 1200);
}, true);

$('opt-binds-reset').addEventListener('click', () => {
  audio.init();
  audio.sfx('ui', 0);
  capturing = null;
  input.resetBinds();
  refreshBinds();
  toast('Keys reset to defaults.', 1400);
});

input.onBindsChange = () => refreshBinds();
refreshBinds();

// HUD Lock slot: clickable whenever the cursor is free (it is just an indicator while the mouse is captured).
$('ab-lock').addEventListener('click', () => {
  game.toggleLock();
  audio.sfx('ui', 0);
});
optMute.addEventListener('change', () => {
  audio.init();
  muted = optMute.checked;
  applyMute();
  if (!muted) audio.sfx('ui', 0);
  toast(muted ? 'Sound muted.' : 'Sound on.', 1400);
});

// ── LAN connection: create a server here, or join a friend's host ────────────
// Defaults are unchanged from before: this PC hosts, and modes start with bots filling the lobby
// so a solo player gets a match instantly. "Wait for friends" switches FFA / Duel to a humans-only
// waiting room (walk around, the round starts at two players); "Join a server" points the lobby
// socket at another PC's address instead.

type NetMode = 'create' | 'join';
// Phones host too (in-app server), so every device opens on Start New Server; the phone falls
// back to Join Server only if its in-app server could not start.
let netMode: NetMode = 'create';
let fillSel: 'bots' | 'wait' = 'bots';

const joinInput = $<HTMLInputElement>('join-host');
const netNote = $('net-note');
const lanNote = document.querySelector<HTMLElement>('#menu .lan-note');
const DEFAULT_NET_NOTE = 'This PC hosts the arena. Friends on the same Wi-Fi join with the address below.';
const JOIN_NET_NOTE = 'Type the host\'s address (shown on their LAN line). Rooms on that server appear below by themselves — tap one to join, or press Refresh.';
const PHONE_HOST_NOTE = 'This phone hosts the arena. Friends on the same Wi-Fi join with the address below.';
const PHONE_NET_NOTE = 'Type the host\'s address once (shown on their LAN line — a PC, or another phone running Ashen Oath). Rooms on that server appear below by themselves — tap one to join, or press Refresh.';

/** Parse 'host', 'host:port' or 'http://host:port/' into host:port (default port 5173). */
function parseHost(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, '');
  if (s.includes('@')) return null;
  let host = s;
  let port = 5173;
  const m = /^(\[[0-9a-f:.]+\]|[^:]+):(\d{1,5})$/.exec(s);
  if (m) { host = m[1]; port = Number(m[2]); }
  if (!host || !/^(\[[0-9a-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)$/.test(host)) return null;
  if (!(port >= 1 && port <= 65535)) return null;
  return `${host}:${port}`;
}

function setPill(text: string) {
  const pill = $('server-pill');
  pill.classList.remove('offline');
  const label = pill.querySelector('span');
  if (label) label.textContent = text;
}

function probeHost(host: string) {
  fetch(`http://${host}/api/health`, { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('bad'))))
    .then(() => { if (net.remoteHost === host) toast(`Connected to ${host}`, 2000); })
    .catch(() => {
      if (net.remoteHost === host) toast(`No answer from ${host}. Check the address and that the host has the game open.`, 4600);
    });
}

/**
 * Make the active connection real just before joining. In create mode this always succeeds.
 * In join mode an empty / malformed address stops the launch with a toast instead of joining nothing.
 */
function applyConnection(): boolean {
  if (netMode !== 'join') return true;
  const host = parseHost(joinInput.value);
  if (!host) {
    toast('Enter the host address, e.g. 192.168.1.20:5173', 3600);
    joinInput.focus();
    return false;
  }
  joinInput.value = host;
  localStorage.setItem('ashen-oath-host', host);
  if (net.remoteHost !== host) {
    net.setServer(host);
    setPill(`REMOTE · ${host}`);
    probeHost(host);
  }
  net.openLobby();
  void refreshJoinLobbies(true);
  return true;
}

const lanPanel = $('lan-panel');
const joinPane = $('join-pane');
const createPane = $('create-pane');

function renderNetUi() {
  document.querySelectorAll<HTMLButtonElement>('#net-tab-row .opt-btn').forEach((b) => {
    const on = b.dataset.net === netMode;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll<HTMLButtonElement>('#fill-row .opt-btn').forEach((b) => {
    const on = b.dataset.fill === fillSel;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  // Start New Server = this machine's card + fill choice + setup. Join Server = host box + live server browser.
  joinPane.hidden = netMode !== 'join';
  createPane.hidden = netMode !== 'create';
  lanPanel.dataset.netMode = netMode;
  if (lanNote) lanNote.hidden = netMode === 'join';
  netNote.textContent = netMode === 'join' ? (isNativeApp ? PHONE_NET_NOTE : JOIN_NET_NOTE) : (isNativeApp ? PHONE_HOST_NOTE : DEFAULT_NET_NOTE);
}

function setNetMode(next: NetMode) {
  if (next === netMode) return;
  netMode = next;
  if (netMode === 'create') {
    net.setServer(null);
    setPill('LOCAL SERVER');
    // The health line names this machine again once the local socket is back.
    refreshLocalUrl();
    void refreshServerDetails();
  } else {
    void refreshJoinLobbies();
  }
  renderNetUi();
}

function setFill(next: 'bots' | 'wait') {
  if (next === fillSel) return;
  fillSel = next;
  renderNetUi();
}

document.querySelectorAll<HTMLButtonElement>('#net-tab-row .opt-btn').forEach((b) => {
  b.addEventListener('click', () => {
    audio.init();
    audio.sfx('ui', 0);
    setNetMode(b.dataset.net === 'join' ? 'join' : 'create');
    if (netMode === 'join' && !joinInput.value) {
      const saved = localStorage.getItem('ashen-oath-host');
      if (saved) joinInput.value = saved;
      joinInput.focus();
    }
  });
});
document.querySelectorAll<HTMLButtonElement>('#fill-row .opt-btn').forEach((b) => {
  b.addEventListener('click', () => {
    audio.init();
    audio.sfx('ui', 0);
    setFill(b.dataset.fill === 'wait' ? 'wait' : 'bots');
  });
});
$('join-apply').addEventListener('click', () => {
  audio.init();
  audio.sfx('ui', 0);
  applyConnection();
});
joinInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    audio.init();
    applyConnection();
    joinInput.blur();
  }
});
renderNetUi();

// Phone fallback when the in-app server could not start: hide hosting and join another host.
// If a host was used last time, dial it straight away so the Armory feed and browser come alive.
function phoneJoinOnly() {
  const createEntry = document.querySelector<HTMLButtonElement>('#net-tab-row .net-entry[data-net="create"]');
  if (createEntry) createEntry.hidden = true;
  document.getElementById('net-tab-row')?.classList.add('is-solo');
  net.setLocalHost(null);
  setNetMode('join');
  const saved = localStorage.getItem('ashen-oath-host');
  if (saved) {
    joinInput.value = saved;
    net.setServer(saved);
    setPill(`REMOTE · ${saved}`);
    net.openLobby();
  }
}

// ── LAN lobby strip (who is in the rooms right now) ──────────────────────────

const lobbyStrip = $('lobby-strip');
let lobbyBusy = false;

function roomLabel(room: LobbyRoom): string {
  if (room.mode === 'training') return `Training · ${TRAIN_NAME[room.train ?? 'spar'] ?? 'Three brothers'}`;
  if (room.mode === 'duel') return 'Duel';
  return 'Free-for-all';
}

async function refreshLobby() {
  if (panel !== 'lan' || document.hidden || lobbyBusy) return;
  lobbyBusy = true;
  try {
    const res = await fetch(net.http('/api/lobby'), { cache: 'no-store' });
    if (!res.ok) return;
    const data = (await res.json()) as { rooms?: LobbyRoom[] };
    if (!data || !Array.isArray(data.rooms)) return;
    // Rooms still waiting for their first human are not "live" — skip them.
    const rooms = data.rooms.filter((r) => Array.isArray(r.humans) && r.humans.length > 0);
    // LAN wait-rooms come first so friends looking for a game see them before the bot-filled rooms.
    rooms.sort((a, b) => Number(!!b.wait) - Number(!!a.wait));
    const chips: HTMLElement[] = [];
    if (!rooms.length) {
      const chip = document.createElement('span');
      chip.className = 'lobby-chip is-quiet';
      chip.textContent = 'Lobby is quiet — be the first to step in';
      chips.push(chip);
    } else {
      for (const room of rooms) {
        const chip = document.createElement('span');
        chip.className = 'lobby-chip';
        const dot = document.createElement('i');
        dot.setAttribute('aria-hidden', 'true');
        const name = document.createElement('b');
        name.textContent = room.wait ? `${roomLabel(room)} · waiting room` : roomLabel(room);
        if (room.wait) chip.classList.add('is-wait');
        const humans = room.humans.length;
        const bots = room.bots > 0 ? ` (+${room.bots} bot${room.bots === 1 ? '' : 's'})` : '';
        const need = room.wait && room.phase === 'lobby' ? ` · needs ${Math.max(0, 2 - humans)} more` : '';
        chip.append(dot, name, document.createTextNode(` ${mapName(room.map)} · ${humans} ${humans === 1 ? 'fighter' : 'fighters'}${bots}${need}`));
        chips.push(chip);
      }
    }
    lobbyStrip.replaceChildren(...chips);
  } catch {
    /* server unreachable — leave the strip as it was */
  } finally {
    lobbyBusy = false;
  }
}

// ── Server card (Create mode): what this PC is serving right now ─────────────

const srvStatus = $('srv-status');
const srvDot = $('srv-dot');
const srvAddress = $('srv-address');
const srvPort = $('srv-port');
const srvArena = $('srv-arena');
const srvPlayers = $('srv-players');
const srvRooms = $('srv-rooms');
const srvArsenal = $('srv-arsenal');
const srvRes = $('srv-res');
const ARSENAL_NAMES: Record<string, string> = { mallet: 'Squeaky Mallet', pistol: 'Flintlock', bazooka: 'Bazooka' };

function fmtArsenal(list: string[]): string {
  if (!Array.isArray(list) || !list.length) return 'Katana only';
  return list.map((id) => ARSENAL_NAMES[id] ?? id).join(' + ');
}

let srvBusy = false;
async function refreshServerDetails() {
  if (netMode !== 'create' || panel !== 'lan' || document.hidden || srvBusy) return;
  srvBusy = true;
  try {
    const [hRes, lRes] = await Promise.all([
      fetch(net.http('/api/health'), { cache: 'no-store' }),
      fetch(net.http('/api/lobby'), { cache: 'no-store' }),
    ]);
    if (!hRes.ok || !lRes.ok) throw new Error('offline');
    const health = (await hRes.json()) as { lan?: string[] };
    const lobby = (await lRes.json()) as { rooms?: LobbyRoom[]; map?: string; arsenal?: string[]; res?: number };
    const rooms = Array.isArray(lobby.rooms) ? lobby.rooms : [];
    const live = rooms.filter((r) => Array.isArray(r.humans) && r.humans.length > 0);
    const humans = rooms.reduce((n, r) => n + (Array.isArray(r.humans) ? r.humans.length : 0), 0);
    const bots = rooms.reduce((n, r) => n + (r.bots ?? 0), 0);
    srvDot.classList.remove('offline');
    srvStatus.textContent = isNativeApp ? 'Online — hosting on this phone' : 'Online — hosting on this PC';
    srvAddress.textContent = (isLocalhost || isNativeApp) && health.lan && health.lan.length ? health.lan[0] : localOrigin();
    srvPort.textContent = isNativeApp
      ? (nativeHost.port ? String(nativeHost.port) : '—')
      : (location.port || (location.protocol === 'https:' ? '443' : '80'));
    srvArena.textContent = mapName(lobby.map ?? game.mapId);
    srvPlayers.textContent = humans === 0
      ? `Nobody yet${bots ? ` · ${bots} bot${bots === 1 ? '' : 's'} ready` : ''}`
      : `${humans} human${humans === 1 ? '' : 's'}${bots ? ` + ${bots} bot${bots === 1 ? '' : 's'}` : ''}`;
    srvRooms.textContent = live.length ? `${live.length} live · ${rooms.length} open` : `${rooms.length} open`;
    srvArsenal.textContent = fmtArsenal(lobby.arsenal ?? []);
    const resN = Math.max(0, Math.min(3, Math.floor(Number(lobby.res) || 0)));
    srvRes.textContent = resN === 0 ? 'Off (0 charges)' : `${resN} charge${resN === 1 ? '' : 's'} each`;
    // keep the selector honest if another player changed the setting from their own phone
    if (lobby.res !== undefined && Number(lobby.res) !== net.res) {
      net.res = resN;
      renderRes();
    }
  } catch {
    srvDot.classList.add('offline');
    srvStatus.textContent = 'Local server offline';
    srvAddress.textContent = '—';
    srvPort.textContent = '—';
    srvArena.textContent = '—';
    srvPlayers.textContent = '—';
    srvRooms.textContent = '—';
    srvArsenal.textContent = '—';
    srvRes.textContent = '—';
  } finally {
    srvBusy = false;
  }
}

$('srv-copy').addEventListener('click', async () => {
  audio.init();
  audio.sfx('ui', 0);
  const text = srvAddress.textContent && srvAddress.textContent !== '—' ? srvAddress.textContent : localOrigin();
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${text} — send it to a friend on the same Wi-Fi`, 2400);
  } catch {
    toast(`Friends on this Wi-Fi can open: ${text}`, 3200);
  }
});

// ── Live lobby browser (Join mode): every open room on the target server, click to join ──

const joinLobbies = $('join-lobbies');
const joinState = $('join-browser-state');
const joinRefreshBtn = $<HTMLButtonElement>('join-refresh');
let joinBusy = false;
let joinRooms: LobbyRoom[] = [];
let joinHostShown = '';
let joinError = '';

const PHASE_TEXT: Record<string, string> = {
  lobby: 'waiting for players', idle: 'warming up', countdown: 'starting soon',
  live: 'in combat', roundEnd: 'round over', ended: 'ended',
};

function joinTitle(room: LobbyRoom): string {
  if (room.mode === 'duel') return 'Duel of Blades';
  if (room.mode === 'training') return `Quiet Courtyard · ${TRAIN_NAME[room.train ?? 'spar'] ?? 'Three brothers'}`;
  return 'Moonlit Melee';
}

function joinMeta(room: LobbyRoom): string {
  const humans = room.humans.length;
  const names = room.humans.map((h) => h.name).filter(Boolean);
  const parts: string[] = [mapName(room.map)];
  parts.push(humans ? `${humans} ${humans === 1 ? 'fighter' : 'fighters'} (${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''})` : 'open · nobody in yet — tap to start it');
  if (room.bots > 0) parts.push(`${room.bots} bot${room.bots === 1 ? '' : 's'}`);
  parts.push(PHASE_TEXT[room.phase] ?? room.phase);
  return parts.join(' · ');
}

function renderJoinLobbies() {
  const rows: HTMLElement[] = [];
  if (!joinRooms.length) {
    const empty = document.createElement('div');
    empty.className = 'join-lobby is-empty';
    empty.textContent = joinError
      ? joinError
      : `${joinHostShown || 'This server'} answered, but has no rooms open right now — tap Refresh in a moment.`;
    rows.push(empty);
  } else {
    for (const room of joinRooms) {
      const vacant = !room.humans.length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `join-lobby${room.wait ? ' is-wait' : ''}${vacant ? ' is-vacant' : ''}`;
      btn.dataset.room = room.id;
      btn.dataset.mode = room.mode;
      const dot = document.createElement('i');
      dot.className = 'join-lobby-dot';
      dot.setAttribute('aria-hidden', 'true');
      const main = document.createElement('span');
      main.className = 'join-lobby-main';
      const title = document.createElement('strong');
      title.textContent = joinTitle(room) + (room.wait ? ' · waiting room' : '');
      const meta = document.createElement('small');
      meta.textContent = joinMeta(room);
      main.append(title, meta);
      const cta = document.createElement('span');
      cta.className = 'join-lobby-cta';
      cta.textContent = vacant ? 'Open →' : 'Join →';
      btn.append(dot, main, cta);
      btn.addEventListener('click', () => { void joinRoom(room, joinHostShown); });
      rows.push(btn);
    }
  }
  joinLobbies.replaceChildren(...rows);
}

async function joinRoom(room: LobbyRoom, host: string) {
  if (connecting || inPlay) return;
  audio.init();
  audio.sfx('uiBig', 0);
  netMode = 'join';
  if (host) joinInput.value = host;
  if (!applyConnection()) { renderNetUi(); return; }
  renderNetUi();
  const opts: JoinOpts = {};
  if (room.mode === 'training') {
    opts.train = room.train ?? 'spar';
    opts.difficulty = room.difficulty ?? 'normal';
  } else if (room.wait) {
    opts.fill = 'wait';
  }
  void launch(room.mode, opts);
}

async function refreshJoinLobbies(manual = false) {
  if (netMode !== 'join' || panel !== 'lan' || joinBusy) return;
  if (!manual && document.hidden) return;
  joinBusy = true;
  joinRefreshBtn.classList.add('busy');
  // Which server the browser looks at: the typed host, the host already connected, or — only when this page
  // was opened from a friend's address — that page's own host. Never our own localhost (those "rooms" are just
  // this PC's empty pre-made rooms, which is what showed up as ghost servers), and never from the phone app.
  const host = parseHost(joinInput.value) ?? net.remoteHost ?? (isLocalhost || isNativeApp ? null : location.host);
  if (!host) {
    joinBusy = false;
    joinRefreshBtn.classList.remove('busy');
    joinRooms = [];
    joinHostShown = '';
    joinError = isNativeApp
      ? 'Type the PC host\'s address above once (e.g. 192.168.1.20:5173). Rooms on that server then show up here by themselves.'
      : 'Type the host\'s address above to browse the rooms open on their server — or stay on Start New Server to host here.';
    joinState.textContent = 'waiting for a host address';
    joinState.classList.remove('offline');
    renderJoinLobbies();
    return;
  }
  if (manual) {
    joinState.textContent = `scanning ${host}…`;
    joinState.classList.remove('offline');
  }
  try {
    const res = await fetch(`http://${host}/api/lobby`, { cache: 'no-store' });
    if (!res.ok) throw new Error('bad');
    const data = (await res.json()) as { rooms?: LobbyRoom[] };
    // Every room the host is serving is listed — not only the occupied ones. An empty room is still a
    // real place to join (tapping it opens that mode on the host's server), so the server always shows
    // up once it answers.
    const rooms = (data.rooms ?? []).filter((r) => r && Array.isArray(r.humans));
    const humans = (r: LobbyRoom) => r.humans.length;
    // Waiting rooms with friends in them first, then busiest rooms, then waiting rooms, then empty ones.
    rooms.sort((a, b) =>
      Number(!!b.wait && humans(b) > 0) - Number(!!a.wait && humans(a) > 0)
      || humans(b) - humans(a)
      || Number(!!b.wait) - Number(!!a.wait)
      || a.id.localeCompare(b.id));
    joinRooms = rooms;
    joinHostShown = host;
    joinError = '';
    const live = rooms.filter((r) => humans(r) > 0).length;
    joinState.textContent = `${host} · ${rooms.length} ${rooms.length === 1 ? 'room' : 'rooms'} · ${live} live`;
    joinState.classList.remove('offline');
    // Remember a host that answered so the next app start shows its rooms without retyping the address.
    if (localStorage.getItem('ashen-oath-host') !== host) localStorage.setItem('ashen-oath-host', host);
  } catch {
    joinRooms = [];
    joinHostShown = host;
    joinError = `No answer from ${host}. Check the host's address and that the game is open there.`;
    joinState.textContent = `${host} unreachable`;
    joinState.classList.add('offline');
  } finally {
    joinBusy = false;
    joinRefreshBtn.classList.remove('busy');
  }
  renderJoinLobbies();
}

// Re-scan the lobby browser as soon as the host box is edited (debounced).
let joinTypingTimer = 0;
joinInput.addEventListener('input', () => {
  window.clearTimeout(joinTypingTimer);
  joinTypingTimer = window.setTimeout(() => { void refreshJoinLobbies(); }, 350);
});
// Manual Refresh: scan the host right now instead of waiting for the 3 s poll.
joinRefreshBtn.addEventListener('click', () => {
  audio.init();
  audio.sfx('ui', 0);
  void refreshJoinLobbies(true);
});

window.setInterval(() => {
  if (document.hidden) return;
  void refreshLobby();
  void refreshServerDetails();
  void refreshJoinLobbies();
}, 3000);
// Coming back to the app / tab should show the rooms without waiting for the next tick.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  void refreshLobby();
  void refreshServerDetails();
  void refreshJoinLobbies();
});
// First scan right away, so a remembered host fills the browser the moment the menu opens.
void refreshJoinLobbies();

// ── Menu + overlay buttons ───────────────────────────────────────────────────

document.querySelectorAll<HTMLButtonElement>('.mode-card').forEach((card) => {
  card.addEventListener('click', () => {
    const mode = card.dataset.mode;
    if (mode === 'ffa' || mode === 'duel') {
      if (!applyConnection()) return;
      // Default: instant bot-filled room. "Wait for friends" joins the humans-only waiting room.
      void launch(mode, fillSel === 'wait' ? { fill: 'wait' } : {});
    } else if (mode === 'training') {
      if (!applyConnection()) return;
      void launch('training', { train: trainSel, difficulty: diffSel });
    }
  });
});

$('btn-resume').addEventListener('click', resumeGame);
$('btn-pause-options').addEventListener('click', () => {
  audio.sfx('ui', 0);
  openPauseOptions();
});
$('opt-back-to-match').addEventListener('click', () => {
  audio.sfx('ui', 0);
  closePauseOptions();
});
$('btn-leave').addEventListener('click', () => {
  audio.sfx('ui', 0);
  endSession();
});
$('btn-results-continue').addEventListener('click', () => {
  if (hud.tryPlayAgain()) {
    audio.init();
    audio.sfx('ui', 0);
    net.sendReady();
  }
});
hud.onVote = (map) => net.castVote(map);
$('btn-results-leave').addEventListener('click', () => {
  audio.sfx('ui', 0);
  endSession();
});
$('hud-leave').addEventListener('click', () => {
  audio.sfx('ui', 0);
  openPause('menu');
});

// Scoreboard starts collapsed (less HUD clutter); the header pill expands it on demand.
const boardEl = $('board');
const boardToggle = $('board-toggle');
function setBoardOpen(open: boolean) {
  boardEl.classList.toggle('collapsed', !open);
  boardToggle.setAttribute('aria-expanded', String(open));
  // Lets the touch layout slide the gourd/lock strip clear of the expanded standings panel.
  document.body.classList.toggle('board-open', open);
}
boardToggle.addEventListener('click', () => {
  audio.sfx('ui', 0);
  setBoardOpen(boardEl.classList.contains('collapsed'));
});
// Clicking the header itself must not also request pointer lock: keep the click on the button.
boardToggle.addEventListener('mousedown', (e) => e.stopPropagation());

// ── Global hotkeys ───────────────────────────────────────────────────────────

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
}

window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  const typing = isTyping(e.target);

  if (e.code === 'KeyM' && !typing && overlay !== 'chat') {
    toggleMute();
    return;
  }
  if (!inPlay) return;
  if (overlay === 'chat') return;

  if (overlay === 'none' && e.code === 'Enter' && !typing && !input.isTouch) {
    e.preventDefault();
    openChat();
    return;
  }
  if (overlay === 'results' && (e.code === 'Enter' || e.code === 'Escape' || e.code === 'Space')) {
    e.preventDefault();
    if (hud.isFfaResults()) {
      // Enter / Space = Play again (opens the map vote); Esc does nothing — choose Play again or Leave.
      if (e.code !== 'Escape') $<HTMLButtonElement>('btn-results-continue').click();
      return;
    }
    hud.dismissResults();
    return;
  }
  // Options sheet opened from the pause card: Esc goes back to the pause card, and Enter must
  // not silently resume the fight while the sheet is up.
  if (overlay === 'pause' && !$('menu').classList.contains('is-hidden')) {
    if (e.code === 'Escape') {
      e.preventDefault();
      audio.sfx('ui', 0);
      closePauseOptions();
    }
    return;
  }
  if (overlay === 'pause' && e.code === 'Enter') {
    e.preventDefault();
    resumeGame();
  }
});

// If the page is hidden (tab switch, app switch) while playing, drop back to the pause card
// so the player is not fighting blind when they return.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && inPlay && overlay === 'none' && !input.isTouch) openPause('released');
});

// ── Boot: land on the LAN panel with saved options applied ───────────────────

loadOptions();
setPanel('lan');
renderMaps();

// ── Self-update banner ───────────────────────────────────────────────────────
// Desktop exe: the main process (electron/updater.js) downloads the new build and swaps it in on
// restart — or silently on a normal quit. Android app: the new APK is downloaded and handed to
// the system installer. Plain browser: the button opens the GitHub release page.
// The installed version is shown in the menu brand and footer so a player can always see which
// build they are on (and confirm an update landed).
for (const el of document.querySelectorAll<HTMLElement>('.js-app-version')) el.textContent = `v${APP_VERSION}`;

let updateDismissed: string | null = null;
const updateBanner = $('update-banner');
const updateText = $('update-text');
const updateBtn = $<HTMLButtonElement>('update-btn');
const updateBar = $('update-bar');
const updateBarFill = $('update-bar-fill');

// Start-up update gate: while a newer build is downloading (or staged and waiting for a restart)
// the opening screen shows the live download with a progress bar. "Later" closes the gate; the menu
// banner keeps showing the state and the download itself is never interrupted by closing it.
let bootDismissed: string | null = null;
const bootGate = $('boot-update');
const bootKicker = $('boot-update-kicker');
const bootTitle = $('boot-update-title');
const bootText = $('boot-update-text');
const bootBar = $('boot-update-bar');
const bootFill = $('boot-update-fill');
const bootPct = $('boot-update-pct');
const bootMain = $<HTMLButtonElement>('boot-update-main');
const bootLater = $<HTMLButtonElement>('boot-update-later');

function renderBootGate(s: ReturnType<typeof updater.state>) {
  // Phones start the download on their own; the desktop main process downloads in the background.
  // A "available + error" state is the phone's retry (e.g. the one-time "allow installs" switch).
  const retry = s.phase === 'available' && !!s.canInstall && !!s.error;
  const show = s.latest !== null && s.latest !== bootDismissed
    && (s.phase === 'downloading' || s.phase === 'ready' || s.phase === 'installing' || retry);
  bootGate.hidden = !show;
  if (!show) return;
  const pct = Math.round((s.phase === 'downloading' ? s.progress : 1) * 100);
  const barShown = s.phase !== 'available';
  bootBar.hidden = !barShown;
  bootPct.hidden = !barShown;
  bootFill.style.width = `${pct}%`;
  bootBar.setAttribute('aria-valuenow', String(pct));
  bootPct.textContent = `${pct}%`;
  let label = '';
  if (s.phase === 'downloading') {
    bootKicker.textContent = 'UPDATE FOUND';
    bootTitle.textContent = `Downloading v${s.latest}`;
    bootText.textContent = `You're on v${s.current}. The update installs itself — you can keep playing while it downloads.`;
    bootLater.hidden = false;
  } else if (s.phase === 'ready') {
    bootKicker.textContent = 'UPDATE READY';
    bootTitle.textContent = `v${s.latest} is ready`;
    bootText.textContent = `You're on v${s.current}. Restart now to finish, or simply quit — the next launch is already the new version.`;
    label = 'Restart & update';
    bootLater.hidden = false;
  } else if (s.phase === 'installing') {
    bootKicker.textContent = 'UPDATING';
    bootTitle.textContent = `Installing v${s.latest}…`;
    bootText.textContent = 'The game restarts in a moment.';
    bootLater.hidden = true;
  } else {
    bootKicker.textContent = 'UPDATE READY';
    bootTitle.textContent = `Install v${s.latest}`;
    bootText.textContent = s.error || `You're on v${s.current}.`;
    label = 'Try again';
    bootLater.hidden = false;
  }
  bootMain.hidden = !label;
  bootMain.textContent = label || 'Update';
}

const updater = startUpdater((s) => {
  renderBootGate(s);
  const show = s.latest !== null && s.latest !== updateDismissed
    && (s.phase === 'available' || s.phase === 'downloading' || s.phase === 'ready' || s.phase === 'installing');
  updateBanner.hidden = !show;
  if (!show) return;
  const downloading = s.phase === 'downloading';
  updateBar.hidden = !downloading;
  updateBarFill.style.width = `${Math.round((downloading ? s.progress : 0) * 100)}%`;
  let label = '';
  let line = '';
  if (s.phase === 'available') {
    line = s.error ? s.error : `Update v${s.latest} is out — you're on v${s.current}`;
    label = s.canInstall ? 'Download' : 'Open release page';
  } else if (downloading) {
    line = `Downloading v${s.latest}… ${Math.round(s.progress * 100)}%`;
  } else if (s.phase === 'ready') {
    line = `Update v${s.latest} is ready`;
    label = 'Restart & update';
  } else {
    line = `Installing v${s.latest}…`;
  }
  updateText.textContent = line;
  updateBtn.hidden = !label;
  updateBtn.textContent = label;
});

updateBtn.addEventListener('click', () => {
  updateBtn.disabled = true;
  void updater.install(true).finally(() => { updateBtn.disabled = false; });
});
$('update-x').addEventListener('click', () => {
  updateDismissed = updater.state().latest;
  updateBanner.hidden = true;
});
bootMain.addEventListener('click', () => {
  bootMain.disabled = true;
  void updater.install(true).finally(() => { bootMain.disabled = false; });
});
bootLater.addEventListener('click', () => {
  bootDismissed = updater.state().latest;
  bootGate.hidden = true;
});
// The desktop main process checks on its own; this covers the Android app and the browser. The
// check runs right after boot so a new release is on screen almost immediately on opening the game.
window.setTimeout(() => { void updater.check(); }, 500);

// ── HUD frame loop (runs alongside Game's own render loop) ───────────────────

// Small FPS / render-tier readout under the top-centre HUD (refreshed 4×/s while in a match).
const fpsEl = $('hud-fps');
let fpsShownAt = 0;
function updateFpsReadout() {
  const now = performance.now();
  if (!fpsEl || now - fpsShownAt < 250) return;
  fpsShownAt = now;
  const text = inPlay && overlay === 'none' ? `${Math.round(game.fps)} FPS · ${game.tierLabel}` : '';
  if (fpsEl.textContent !== text) fpsEl.textContent = text;
}

const MANUAL = new URLSearchParams(location.search).has('manual');
if (MANUAL) {
  // Test driver (scripts/smoke.mjs): some headless browsers never deliver rAF frames,
  // so a timer ticks the game and the HUD together. Not used in normal play.
  window.setInterval(() => {
    game.step();
    hud.frame();
    updateFpsReadout();
  }, 33);
} else {
  const uiLoop = () => {
    requestAnimationFrame(uiLoop);
    hud.frame();
    updateFpsReadout();
  };
  requestAnimationFrame(uiLoop);
}
