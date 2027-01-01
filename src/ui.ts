// All DOM-side HUD logic: vitals, boards, feed, chat, banners, results, world markers.
import * as THREE from 'three';
import type { Game, Feedback } from './game/Game';
import { SIDEARMS } from './weapons';
import { MAP_IDS, MAP_INFO } from './game/maps';
import type {
  Mode, PlayerSnap, RoomState, ServerEvent, SnapMsg, WelcomeMsg,
} from './types';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};
export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!);
}

// Deathblow gate — keep in lockstep with EXEC_RANGE / EXEC_DOT / EXEC_DY in server/game.mjs.
const EXEC_RANGE = 3.4;
const EXEC_DOT = 0.5; // cos(60°)
const EXEC_DY = 1.6;

const MODE_TITLE: Record<Mode, string> = {
  ffa: 'MOONLIT MELEE',
  duel: 'DUEL OF BLADES',
  training: 'QUIET COURTYARD',
};

function fmtTime(seconds: number | null, endless = false): string {
  if (seconds === null) return endless ? '∞' : '—';
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function setText(id: string, value: string) {
  const el = document.getElementById(id);
  if (el && el.textContent !== value) el.textContent = value;
}

// ── Toast (shared with main.ts) ──────────────────────────────────────────────
let toastTimer = 0;
export function toast(text: string, ms = 3200) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), ms);
}

interface Plate {
  root: HTMLDivElement;
  nm: HTMLSpanElement;
  tag: HTMLElement;
  hp: HTMLDivElement;
  post: HTMLDivElement;
  nameKey: string;
  hpW: number;
  postW: number;
  lastCls: string;
  tf: string;
  shown: boolean;
}

type RoundEndEvent = Extract<ServerEvent, { type: 'roundEnd' }>;
type DuelEndEvent = Extract<ServerEvent, { type: 'duelEnd' }>;
type DuelRoundEvent = Extract<ServerEvent, { type: 'duelRound' }>;
type VoteStateEvent = Extract<ServerEvent, { type: 'voteState' }>;

export class Hud {
  private readonly game: Game;
  private selfId = '';
  private mode: Mode = 'ffa';
  private latest: SnapMsg | null = null;
  private plates = new Map<string, Plate>();
  /** Pulsing deathblow dots pinned to posture-broken foes. */
  private dots = new Map<string, HTMLDivElement>();
  private boardKey = '';
  private v = new THREE.Vector3();
  private bannerTimer = 0;
  private resultsTimer = 0;
  private flashTimers: Record<string, number> = {};
  private countdownShown = -1;
  private streak = 0;
  private resultsVisible = false;
  private resultsMode: 'ffa' | 'duel' | null = null;
  private abilities: Record<string, HTMLElement> = {};
  /**
   * True on frames where a deathblow would be accepted: self is idle, a foe is posture-broken,
   * close enough, and inside the forward sector. Drives the red prompt, the ability icon and
   * the touch attack button (input.execReady).
   */
  execValid = false;
  /** Fired when the results overlay opens or closes, so main.ts can release / recapture the mouse. */
  onResults: ((visible: boolean) => void) | null = null;
  /** Fired when a ready player clicks an arena in the after-match vote. */
  onVote: ((map: string) => void) | null = null;
  private vote: VoteStateEvent | null = null;
  private voteAt = 0;
  private voteKey = '';
  private readySent = false;

  constructor(game: Game) {
    this.game = game;
    $('vote-maps').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-map]');
      if (!b || b.disabled) return;
      this.game.audio.sfx('ui', 0);
      this.onVote?.(b.dataset.map!);
    });
  }

  /** Results overlay: "Play again" was clicked. Returns true when the request should be sent. */
  tryPlayAgain(): boolean {
    if (!this.resultsVisible || this.resultsMode !== 'ffa' || this.readySent) return false;
    this.readySent = true;
    return true;
  }

  /** True while the FFA results with the Play again / map vote are on screen. */
  isFfaResults(): boolean {
    return this.resultsVisible && this.resultsMode === 'ffa';
  }

  dismissResults() {
    if (!this.resultsVisible) return;
    // FFA results stay up until the player picks: Play again (map vote) or Leave to menu.
    if (this.resultsMode === 'ffa') return;
    this.hideResults();
  }

  // ── Session lifecycle ─────────────────────────────────────────────────────

  enter(msg: WelcomeMsg) {
    this.reset();
    this.selfId = msg.id;
    this.mode = msg.mode;
    this.latest = null;
    this.streak = 0;
    this.boardKey = '';
    $('hud-name').textContent = msg.you.name;
    $('hud-mode').textContent = MODE_TITLE[msg.mode];
    const hud = $('hud');
    hud.hidden = false;
    hud.classList.remove('is-locked');
    $('kill-feed').replaceChildren();
    $('chat-log').replaceChildren();
    $('board-body').replaceChildren();
    this.abilities = {};
    $('ability-bar').querySelectorAll<HTMLElement>('.ability').forEach((el) => {
      if (el.dataset.ab) this.abilities[el.dataset.ab] = el;
    });

    if (msg.mode === 'training') {
      this.setBanner('', 'QUIET COURTYARD', 'TRAIN', 'Three sparring brothers — sharpen your blade', 2400);
    } else if (msg.mode === 'ffa' && msg.room.phase === 'live') {
      this.setBanner('', 'MOONLIT MELEE', 'THE HUNT IS LIVE', `First to ${msg.room.scoreLimit} kills`, 2200);
    } else if (msg.room.phase === 'lobby') {
      // LAN waiting room: stretch your legs until a second fighter arrives.
      this.setBanner('', msg.mode === 'duel' ? 'DUEL OF BLADES' : 'MOONLIT MELEE', 'WAITING ROOM', 'The round starts when a second fighter joins. Walk around, test your guard.', 4200);
    } else if (msg.mode === 'duel' && msg.you.spec === 1) {
      toast('You are in the queue — the victor holds the floor.', 3200);
    }
  }

  leave() {
    this.reset();
    this.selfId = '';
    this.mode = 'ffa';
    this.latest = null;
    this.streak = 0;
    this.boardKey = '';
    $('hud').hidden = true;
  }

  private reset() {
    window.clearTimeout(this.bannerTimer);
    window.clearTimeout(this.resultsTimer);
    for (const t of Object.values(this.flashTimers)) window.clearTimeout(t);
    this.flashTimers = {};
    this.hideBanner();
    this.hideResults();
    for (const plate of this.plates.values()) plate.root.remove();
    this.plates.clear();
    for (const d of this.dots.values()) d.remove();
    this.dots.clear();
    this.countdownShown = -1;
    $('hitmarker').className = '';
    $('parry-flash').classList.remove('on');
    $('hurt-vignette').classList.remove('on');
    $('low-hp').classList.remove('on');
    $('execute-prompt').classList.remove('show');
    $('spectator-bar').hidden = true;
    $('hud').classList.remove('is-locked');
    this.execValid = false;
    document.body.classList.remove('exec-ready');
  }

  // ── Snapshot + event ingestion ────────────────────────────────────────────

  onSnap(msg: SnapMsg) {
    this.latest = msg;
    if (msg.events) {
      for (const ev of msg.events) this.onEvent(ev, msg);
    }
    if (this.resultsVisible) {
      const phase = msg.room.phase;
      const stale = this.resultsMode === 'ffa'
        ? phase !== 'ended' && phase !== 'roundEnd' && phase !== 'idle'
        : phase !== 'roundEnd';
      if (stale) this.hideResults();
    }
  }

  private onEvent(ev: ServerEvent, msg: SnapMsg) {
    const self = this.selfId;
    switch (ev.type) {
      case 'kill': {
        const kCls = ev.killerId === self ? ' class="f-gold"' : '';
        const vCls = ev.victimId === self ? ' class="f-crimson"' : '';
        const cause = ev.cause === 'deathblow' ? 'DEATHBLOW'
          : ev.cause === 'mallet' ? 'MALLET'
            : ev.cause === 'pistol' || ev.cause === 'shot' ? 'FLINTLOCK'
              : ev.cause === 'bazooka' ? 'BAZOOKA'
                : ev.cause === 'heavy' ? 'HEAVY BLOW' : 'SLASH';
        this.addFeed(
          `<b${kCls}>${esc(ev.killerName || 'The courtyard')}</b>` +
          `<span class="f-cause">${cause}</span>` +
          `<b${vCls}>${esc(ev.victimName || 'Unknown')}</b>`,
        );
        if (ev.killerId === self) this.streak++;
        if (ev.victimId === self) this.streak = 0;
        break;
      }
      case 'chat':
        this.addChat(ev.name, ev.text, ev.from === self);
        break;
      case 'room':
        this.addSystem(ev.message);
        break;
      case 'notice':
        toast(ev.message, 4200);
        break;
      case 'voteState':
        this.vote = ev;
        this.voteAt = performance.now();
        this.voteKey = '';
        break;
      case 'join':
        this.addSystem(`${ev.name} enters the courtyard`);
        break;
      case 'leave':
        if (ev.id !== self) this.addSystem(`${ev.name} leaves the courtyard`);
        break;
      case 'queued':
        if (ev.id === self) {
          this.game.audio.sfx('queue', 0);
          toast(`You joined the queue at #${ev.position}.`, 2400);
        } else {
          this.addSystem(`${ev.name} joins the queue (#${ev.position})`);
        }
        break;
      case 'roundStart':
        this.hideResults();
        this.setBanner(
          '',
          this.mode === 'duel' ? 'CROSS STEEL' : 'ROUND START',
          this.mode === 'duel' ? 'DUEL' : 'BEGIN',
          this.mode === 'duel'
            ? (msg.room.roundMessage || 'A duel begins').toUpperCase()
            : `First to ${msg.room.scoreLimit} kills`,
          1700,
        );
        break;
      case 'roundEnd':
        this.onRoundEnd(ev, msg);
        break;
      case 'duelEnd':
        this.onDuelEnd(ev, msg);
        break;
      case 'duelRound':
        this.onDuelRound(ev);
        break;
      default:
        break;
    }
  }

  private onRoundEnd(ev: RoundEndEvent, msg: SnapMsg) {
    const youWon = ev.winnerId === this.selfId;
    this.streak = 0;
    this.game.audio.sfx(youWon ? 'win' : 'lose', 0);
    this.setBanner(
      youWon ? 'win' : 'lose',
      ev.reason === 'time' ? 'TIME EXPIRED' : 'ROUND COMPLETE',
      youWon ? 'VICTORY' : 'DEFEATED',
      `${ev.winnerName} takes the night with ${ev.score} kill${ev.score === 1 ? '' : 's'}`,
      4400,
    );
    window.clearTimeout(this.resultsTimer);
    this.resultsTimer = window.setTimeout(() => {
      const phase = this.latest?.room.phase;
      if (this.selfId && (phase === 'ended' || phase === 'roundEnd')) this.showFfaResults(ev, msg);
    }, 1500);
  }

  private onDuelEnd(ev: DuelEndEvent, msg: SnapMsg) {
    this.hideResults();
    const isWinner = ev.winnerId === this.selfId;
    const isLoser = ev.loserId === this.selfId;
    const reason = ev.reason === 'forfeit' ? 'forfeit'
      : ev.reason === 'time' || ev.reason === 'hp' ? 'time — higher vitality wins'
      : ev.reason === 'ko' ? 'vitality depleted'
      : 'deathblow';

    if (isWinner) {
      this.game.audio.sfx('win', 0);
      this.setBanner('win', 'DUEL COMPLETE', 'VICTORY', `${ev.loserName} falls · ${ev.wins} win${ev.wins === 1 ? '' : 's'} on the floor`, 4200);
    } else if (isLoser) {
      this.game.audio.sfx('lose', 0);
      this.setBanner('lose', 'DUEL COMPLETE', 'DEFEATED', `${ev.winnerName} holds the floor · you rejoin the queue`, 4200);
    } else {
      this.setBanner('', 'DUEL COMPLETE', `${ev.winnerName.toUpperCase()} WINS`, `${ev.loserName} falls · ${reason}`, 3800);
    }

    if (isWinner || isLoser) {
      window.clearTimeout(this.resultsTimer);
      this.resultsTimer = window.setTimeout(() => {
        if (this.selfId && this.latest?.room.phase === 'roundEnd') this.showDuelResults(ev, msg, reason);
      }, 1700);
    }
  }

  /** Best-of-N duel: a round was taken but the match goes on between the same two fighters. */
  private onDuelRound(ev: DuelRoundEvent) {
    this.hideResults();
    const youWon = ev.winnerId === this.selfId;
    const youLost = ev.loserId === this.selfId;
    if (youWon || youLost) this.game.audio.sfx(youWon ? 'win' : 'lose', 0);
    this.setBanner(
      youWon ? 'win' : youLost ? 'lose' : '',
      `ROUND ${ev.round} · BEST OF ${ev.bestOf}`,
      youWon ? 'ROUND WON' : youLost ? 'ROUND LOST' : 'ROUND COMPLETE',
      `${ev.winnerName} leads ${ev.wins}–${ev.losses} · first to ${ev.need} takes the duel`,
      3000,
    );
  }

  // ── Feed, chat, banner, results ───────────────────────────────────────────

  private addFeed(html: string) {
    const feed = $('kill-feed');
    const item = document.createElement('div');
    item.className = 'feed-item';
    item.innerHTML = html;
    feed.prepend(item);
    while (feed.children.length > 5) feed.lastElementChild?.remove();
    window.setTimeout(() => {
      item.classList.add('out');
      window.setTimeout(() => item.remove(), 430);
    }, 4600);
  }

  private addChat(name: string, text: string, self = false) {
    const log = $('chat-log');
    const line = document.createElement('div');
    line.className = 'chat-line';
    const b = document.createElement('b');
    b.textContent = self ? `${name} (you)` : name;
    line.append(b, document.createTextNode(` ${text}`));
    log.appendChild(line);
    while (log.children.length > 7) log.firstElementChild?.remove();
    window.setTimeout(() => {
      line.classList.add('out');
      window.setTimeout(() => line.remove(), 520);
    }, 16000);
  }

  private addSystem(text: string) {
    if (!text) return;
    const log = $('chat-log');
    const line = document.createElement('div');
    line.className = 'chat-line';
    line.style.borderLeftColor = 'rgba(255, 255, 255, 0.16)';
    line.style.color = 'rgba(190, 192, 208, 0.72)';
    line.textContent = `◆ ${text}`;
    log.appendChild(line);
    while (log.children.length > 7) log.firstElementChild?.remove();
    window.setTimeout(() => {
      line.classList.add('out');
      window.setTimeout(() => line.remove(), 520);
    }, 12000);
  }

  private setBanner(style: string, kicker: string, main: string, sub: string, holdMs: number) {
    const b = $('banner');
    $('banner-kicker').textContent = kicker;
    $('banner-main').textContent = main;
    $('banner-sub').textContent = sub;
    b.className = style;
    void b.offsetWidth; // restart entrance animations
    b.className = `show ${style}`.trim();
    window.clearTimeout(this.bannerTimer);
    if (holdMs > 0) {
      this.bannerTimer = window.setTimeout(() => {
        const cur = this.latest?.room.phase;
        if (cur !== 'countdown') b.classList.remove('show');
      }, holdMs);
    }
  }

  private hideBanner() {
    window.clearTimeout(this.bannerTimer);
    const b = $('banner');
    if (b) b.classList.remove('show');
  }

  private hideResults() {
    window.clearTimeout(this.resultsTimer);
    const was = this.resultsVisible;
    this.vote = null;
    this.voteKey = '';
    this.readySent = false;
    $('vote-panel').hidden = true;
    $('results-overlay').hidden = true;
    this.resultsVisible = false;
    this.resultsMode = null;
    if (was) this.onResults?.(false);
  }

  private colorOf(snap: SnapMsg, id: string, fallback = '#e02a34'): string {
    return snap.players.find((p) => p.id === id)?.color ?? fallback;
  }

  private showFfaResults(ev: RoundEndEvent, msg: SnapMsg) {
    const youWon = ev.winnerId === this.selfId;
    $('results-kicker').textContent = 'MOONLIT MELEE · COMPLETE';
    const title = $('results-title');
    title.textContent = youWon ? 'Victory' : 'Defeated';
    title.className = youWon ? 'win' : 'lose';
    $('results-sub').textContent =
      `${ev.winnerName} claims the courtyard with ${ev.score} kill${ev.score === 1 ? '' : 's'}` +
      `${ev.reason === 'time' ? ' as time expires' : ''}.`;

    const rows = msg.room.top.map((t, i) => {
      const color = esc(this.colorOf(msg, t.id));
      return `<div class="res-row${t.id === this.selfId ? ' me' : ''}">` +
        `<span class="r-rank">${i + 1}</span>` +
        `<span class="r-name"><i style="--c:${color}"></i>${esc(t.name)}</span>` +
        `<span class="r-score">${t.score} kill${t.score === 1 ? '' : 's'}</span>` +
        `<span class="r-kd">${t.kills} K · ${t.deaths} D</span>` +
        `</div>`;
    }).join('');
    $('results-table').innerHTML = rows || '<div class="q-empty">No fighters recorded.</div>';

    const btn = $<HTMLButtonElement>('btn-results-continue');
    btn.disabled = false;
    btn.textContent = 'Play again';
    this.readySent = false;
    this.vote = null;
    this.voteKey = '';
    $('vote-panel').hidden = true;
    $('results-overlay').hidden = false;
    this.resultsVisible = true;
    this.resultsMode = 'ffa';
    this.onResults?.(true);
  }

  private showDuelResults(ev: DuelEndEvent, msg: SnapMsg, reason: string) {
    const isWinner = ev.winnerId === this.selfId;
    $('results-kicker').textContent = 'DUEL OF BLADES · COMPLETE';
    const title = $('results-title');
    title.textContent = isWinner ? 'Victory' : 'Defeat';
    title.className = isWinner ? 'win' : 'lose';
    $('results-sub').textContent = isWinner
      ? `You hold the floor with ${ev.wins} win${ev.wins === 1 ? '' : 's'}. The queue is waiting.`
      : `${ev.winnerName} holds the floor (${reason}). You rejoin the back of the queue.`;

    const wColor = esc(this.colorOf(msg, ev.winnerId));
    const lColor = esc(this.colorOf(msg, ev.loserId, '#8b8fa3'));
    const me = (id: string) => (id === this.selfId ? ' me' : '');
    const rows =
      `<div class="res-row${me(ev.winnerId)}">` +
        `<span class="r-rank">1</span>` +
        `<span class="r-name"><i style="--c:${wColor}"></i>${esc(ev.winnerName)}</span>` +
        `<span class="r-score">+${ev.wins} WIN${ev.wins === 1 ? '' : 'S'}</span>` +
        `<span class="r-kd">CHAMPION</span>` +
      `</div>` +
      `<div class="res-row${me(ev.loserId)}">` +
        `<span class="r-rank">2</span>` +
        `<span class="r-name"><i style="--c:${lColor}"></i>${esc(ev.loserName)}</span>` +
        `<span class="r-score" style="color:#8b8fa3">—</span>` +
        `<span class="r-kd">${ev.loserId === this.selfId ? 'REQUEUED' : 'FALLEN'}</span>` +
      `</div>`;
    $('results-table').innerHTML = rows;

    const btn = $<HTMLButtonElement>('btn-results-continue');
    btn.disabled = true;
    btn.textContent = 'Next duel forms shortly…';
    $('results-overlay').hidden = false;
    this.resultsVisible = true;
    this.resultsMode = 'duel';
    this.onResults?.(true);
  }

  // ── Combat feedback flashes ───────────────────────────────────────────────

  private flash(id: string, cls: string, ms: number) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    window.clearTimeout(this.flashTimers[id]);
    this.flashTimers[id] = window.setTimeout(() => el.classList.remove(cls), ms);
  }

  private hitmark(cls: string, ms: number) {
    const el = $('hitmarker');
    el.className = '';
    void el.offsetWidth;
    el.className = cls;
    window.clearTimeout(this.flashTimers.hitmarker);
    this.flashTimers.hitmarker = window.setTimeout(() => { el.className = ''; }, ms);
  }

  feedback(kind: Feedback, data = 0) {
    switch (kind) {
      case 'hit':
      case 'heavyHit':
        this.hitmark('show', 280);
        break;
      case 'parry': {
        // data = 1 for a heavy deflect (heavy blow / thrust / Mikiri): bigger gold rim, longer hold
        const heavy = data > 0;
        this.hitmark('show parry', heavy ? 330 : 260);
        this.flash('parry-flash', heavy ? 'on heavy' : 'on', heavy ? 270 : 190);
        break;
      }
      case 'hurt':
        this.hitmark('show hurt', 240);
        this.flash('hurt-vignette', 'on', 190);
        break;
      case 'hurtHeavy':
        this.hitmark('show hurt', 280);
        this.flash('hurt-vignette', 'on', 300);
        break;
      case 'stagger':
        this.hitmark('show hurt', 200);
        break;
      case 'deathblow':
        this.hitmark('show hurt', 300);
        this.flash('hurt-vignette', 'on', 240);
        break;
      case 'broken':
        // no toast: the posture bar hitting full, the red state label and the stagger carry it
        this.hitmark('show hurt', 220);
        break;
      case 'foeBroken':
        // the deathblow dot on the foe and the execute prompt replace the old text toast
        this.hitmark('show parry', 260);
        break;
      case 'perilous':
        // 危 attack warning: a sharp red pulse on the reticle; the audio sting names the flavour
        this.hitmark('show hurt', 260);
        break;
      case 'resurrect': {
        const left = Math.max(0, data | 0);
        toast(`RETURNED FROM THE DEAD — ${left} charge${left === 1 ? '' : 's'} left`, 2600);
        this.flash('parry-flash', 'on', 320);
        break;
      }
      case 'resurrectFoe': {
        const left = Math.max(0, data | 0);
        toast(`YOUR FOE RISES AGAIN — ${left} charge${left === 1 ? '' : 's'} left`, 2400);
        break;
      }
      case 'evade':
        this.hitmark('show', 200);
        break;
      case 'bazooka':
        toast('BAZOOKA!! — block won’t save you, dodge through the blast', 2600);
        break;
      default:
        break;
    }
  }

  // ── Per-frame HUD refresh ─────────────────────────────────────────────────

  frame() {
    if (!this.selfId) return;
    this.updateMarkers();
    const snap = this.latest;
    if (!snap) return;
    const room = snap.room;
    const self = snap.players.find((p) => p.id === this.selfId) ?? null;

    // countdown banner follows the authoritative phase timer
    if (room.phase === 'countdown') {
      const n = clamp(Math.ceil(room.startIn - 0.4), 1, 3);
      if (n !== this.countdownShown) {
        this.countdownShown = n;
        const kicker = this.mode === 'duel'
          ? `DUEL IN ${n}`
          : this.mode === 'ffa' ? `FIRST TO ${room.scoreLimit} KILLS` : 'TAKE YOUR STANCE';
        const sub = this.mode === 'duel' ? (room.roundMessage || 'A duel begins') : 'Steel yourselves.';
        this.setBanner('count', kicker, String(n), sub, 0);
        this.game.audio.sfx('count', 0);
      }
    } else if (this.countdownShown !== -1) {
      this.countdownShown = -1;
      if (room.phase !== 'live') this.hideBanner();
    }

    // results overlay controls: Play again + after-match map vote (FFA) or the duel countdown
    if (this.resultsVisible) this.syncResults(room);

    // header
    if (this.mode === 'duel') {
      setText('board-title', 'DUEL OF BLADES');
      const boSub = (Number(room.duelRounds) || 1) > 1;
      setText('board-sub', room.phase === 'live' ? (boSub ? `BEST OF ${room.duelRounds}` : 'WINNER STAYS')
        : room.phase === 'countdown' ? 'STEEL YOURSELF'
        : room.phase === 'roundEnd' ? (boSub && room.fighterIds.length === 2 ? 'ROUND COMPLETE' : 'DUEL COMPLETE')
        : room.phase === 'lobby' ? 'WAITING FOR CHALLENGERS' : 'WINNER STAYS');
    } else {
      setText('board-title', 'STANDINGS');
      setText('board-sub', this.mode === 'ffa' ? `FIRST TO ${room.scoreLimit}` : 'SPARRING');
    }

    // board (rebuild only when its content actually changes)
    const key = this.mode === 'duel'
      ? `d|${room.phase}|${room.fighterIds.join(',')}|${room.championId ?? ''}|${room.queueInfo.map((q) => `${q.id}:${q.pos}`).join(',')}|${room.winnerId ?? ''}|${room.duelRounds ?? 1}|${(room.roundWins ?? []).join('-')}|${snap.players.map((p) => `${p.id}:${p.name}`).join(',')}`
      : `f|${this.mode}|${room.top.map((t) => `${t.id}:${t.score}:${t.kills}:${t.deaths}:${t.name}`).join(',')}`;
    if (key !== this.boardKey) {
      this.boardKey = key;
      $('board-body').innerHTML = this.buildBoard(room, snap);
    }

    const isSpec = self ? self.spec === 1 : false;

    // objective + timer
    let objective: string;
    let timer: string;
    if (this.mode === 'ffa') {
      if (room.phase === 'lobby') {
        objective = 'WAITING ROOM · THE HUNT STARTS AT 2 FIGHTERS';
        timer = fmtTime(null);
      } else {
        objective = `FIRST TO ${room.scoreLimit} KILLS`;
        timer = fmtTime(room.timeLeft);
      }
    } else if (this.mode === 'training') {
      objective = 'ENDLESS SPARRING · 3 BROTHERS';
      timer = fmtTime(null, true);
    } else {
      timer = fmtTime(room.timeLeft);
      const bo = Number(room.duelRounds) || 1;
      const rw = Array.isArray(room.roundWins) ? room.roundWins : [];
      const series = bo > 1 && rw.length === 2 ? ` · ${rw[0]}–${rw[1]}` : '';
      if (room.phase === 'roundEnd') objective = (bo > 1 && room.roundMessage ? room.roundMessage : `${room.winnerName ?? 'The victor'} CLAIMS THE DUEL`).toUpperCase().replace(/\s+/g, ' ');
      else if (room.phase === 'lobby') objective = 'WAITING ROOM · THE DUEL STARTS AT 2 FIGHTERS';
      else if (room.phase === 'idle') objective = 'NEXT DUEL FORMING';
      else objective = ((room.roundMessage || 'WINNER STAYS') + series).toUpperCase().replace(/\s+/g, ' ');
    }
    setText('hud-objective', objective);
    setText('hud-timer', timer);

    // spectator strip
    const specBar = $('spectator-bar');
    const showSpec = isSpec && this.mode === 'duel';
    if (specBar.hidden === showSpec) specBar.hidden = !showSpec;
    if (showSpec) {
      const qi = room.queueInfo.find((q) => q.id === this.selfId);
      setText('spec-pos', qi ? `QUEUE #${qi.pos}` : 'WATCHING');
      setText('spec-sub', qi
        ? `You are #${qi.pos} in line — the victor holds the floor.`
        : 'Watching the duel — the victor holds the floor.');
    }

    const lockOn = !!this.game.lockId && !isSpec;
    $('hud').classList.toggle('is-locked', lockOn);
    document.querySelector<HTMLElement>('.tbtn.tb-lock')?.classList.toggle('on', lockOn);

    // Posture lives at the top centre and only shows while it is above zero (a spectator or a
    // fighter at rest sees no bar at all); #hud.has-posture also steps the kill feed down.
    const postShown = !!self && self.post > 0.5;
    const postEl = document.getElementById('posture-center');
    if (postEl) postEl.hidden = !postShown;
    $('hud').classList.toggle('has-posture', postShown);

    if (!self) return;

    // vitals
    const hpPct = clamp(self.hp, 0, 100);
    const hpFill = $('hp-fill');
    hpFill.style.width = `${hpPct}%`;
    $('hp-ghost').style.width = `${hpPct}%`;
    setText('hp-num', String(Math.max(0, Math.round(self.hp))));
    hpFill.parentElement?.classList.toggle('low', self.hp <= 30 && self.dead !== 1);
    const postPct = clamp(self.post, 0, 100);
    $('post-fill').style.width = `${postPct}%`;
    setText('post-num', String(Math.round(postPct)));
    postEl?.classList.toggle('high', self.post >= 75);
    const gourds = document.querySelectorAll<HTMLElement>('#gourds .gourd');
    gourds.forEach((g, i) => g.classList.toggle('spent', i >= self.heal));
    setText('hud-kd', `${self.kills} KILL${self.kills === 1 ? '' : 'S'} · ${self.deaths} DEATH${self.deaths === 1 ? '' : 'S'}`);

    let role = 'RONIN · YOU';
    if (this.mode === 'training') role = 'SPARRING · YOU';
    else if (this.mode === 'duel') {
      role = isSpec ? 'SPECTATOR' : room.championId === self.id ? 'CHAMPION · YOU' : 'CHALLENGER · YOU';
    }
    setText('hud-role', role);

    // A spectator is off the floor, so their earlier wins are not a live floor streak.
    const streakText = this.mode === 'duel'
      ? (!isSpec && self.wins > 0 ? `${self.wins} WIN${self.wins === 1 ? '' : 'S'}` : '')
      : (this.streak >= 2 ? `${this.streak} KILL STREAK` : '');
    setText('hud-streak', streakText);

    let state = 'STEADY';
    if (self.dead === 1) state = 'FALLEN';
    else if (self.state === 'broken') state = 'POSTURE BROKEN';
    else if (self.state === 'heal') state = 'DRINKING';
    else if (self.state === 'deathblow') state = 'DEATHBLOW';
    else if (self.state === 'resurrect') state = 'RETURNING';
    else if (self.state === 'dodge') state = 'STEPPING';
    else if (self.state === 'hit') state = 'STAGGERED';
    else if (self.state === 'attack') state = 'ATTACKING';
    else if (self.guard === 1) state = 'GUARDING';
    else if (self.inv === 1 && !isSpec) state = 'SHIELDED';
    setText('vitals-state', state);

    $('low-hp').classList.toggle('on', self.dead !== 1 && self.hp > 0 && self.hp <= 30);

    // abilities + deathblow prompt (only armed when the server would accept the deathblow)
    const execTarget = isSpec ? null : this.findExecTarget(self);
    const lockedOut = isSpec || self.dead === 1;
    this.execValid = !lockedOut && !!execTarget;
    $('execute-prompt').classList.toggle('show', this.execValid);
    if (document.body.classList.contains('exec-ready') !== this.execValid) {
      document.body.classList.toggle('exec-ready', this.execValid);
    }
    const ab = this.abilities;
    const toggle = (name: string, cls: string, on: boolean) => ab[name]?.classList.toggle(cls, on);
    if (ab.light) {
      toggle('light', 'disabled', lockedOut);
      toggle('light', 'active', !lockedOut && self.state === 'attack' && (self.kind === 'light' || self.kind === 'side'));
      toggle('guard', 'disabled', lockedOut || self.state === 'broken');
      toggle('guard', 'active', !lockedOut && self.guard === 1);
      toggle('heavy', 'disabled', lockedOut);
      toggle('heavy', 'active', !lockedOut && self.state === 'attack' && (self.kind === 'heavy' || self.kind === 'thrust' || self.kind === 'art' || self.kind === 'aerial' || self.kind === 'perilous'));
      toggle('dodge', 'disabled', lockedOut);
      toggle('dodge', 'cooling', self.cd > 0.02);
      toggle('dodge', 'active', !lockedOut && self.state === 'dodge');
      toggle('heal', 'disabled', lockedOut || self.heal <= 0 || self.state === 'broken' || self.state === 'heal');
      toggle('heal', 'active', !lockedOut && self.state === 'heal');
      toggle('deathblow', 'disabled', lockedOut || !execTarget);
      toggle('deathblow', 'ready', !lockedOut && !!execTarget);
      toggle('deathblow', 'active', !lockedOut && self.state === 'deathblow');
      toggle('lock', 'disabled', lockedOut);
      toggle('lock', 'active', lockOn);
    }
    const cd = $('cd-dodge');
    const cdH = `${Math.round(clamp(self.cd / 0.5, 0, 1) * 100)}%`;
    if (cd.style.height !== cdH) cd.style.height = cdH;
    setText('heal-count', String(self.heal));
    setText('tb-heal-n', String(self.heal));
    const tbHeal = document.querySelector<HTMLElement>('.tchip.tb-heal');
    if (tbHeal) {
      const empty = self.heal <= 0 || lockedOut || self.state === 'broken';
      tbHeal.classList.toggle('empty', empty);
      tbHeal.classList.toggle('active', self.state === 'heal');
    }
    const tbGuard = document.querySelector<HTMLElement>('.tbtn.tb-defend');
    if (tbGuard) tbGuard.classList.toggle('active', !lockedOut && self.guard === 1);

    // Sidearms: only the ones the lobby Armory has enabled are shown. Each carries a fixed magazine
    // for the round (refilled on spawn), so the badge is a shot counter and an empty tool greys out.
    const arsenal = room.arsenal ?? [];
    const ammo = self.ammo ?? {};
    for (const s of SIDEARMS) {
      const on = arsenal.includes(s.id);
      const left = on ? (ammo[s.id] ?? 0) : 0;
      const empty = on && left <= 0;
      const active = !lockedOut && self.state === 'attack' && self.kind === 'side' && self.wp === s.id;
      const equipped = !lockedOut && self.eq === s.id;
      const el = ab[s.id];
      if (el) {
        el.hidden = !on;
        el.classList.toggle('disabled', lockedOut || empty);
        el.classList.toggle('empty', empty);
        el.classList.toggle('active', active);
        el.classList.toggle('equipped', equipped);
        setText(`cool-${s.id}`, on ? String(left) : '');
      }
      const chip = document.querySelector<HTMLElement>(`.tchip.tb-side[data-wp="${s.id}"]`);
      if (chip) {
        chip.hidden = !on;
        chip.classList.toggle('cooling', empty);
        chip.classList.toggle('active', active);
        chip.classList.toggle('equipped', equipped);
        const b = chip.querySelector<HTMLElement>('b');
        if (b) b.textContent = on ? String(left) : '';
      }
    }
  }

  private voteLeft(): number {
    return this.vote ? Math.max(0, this.vote.endsIn - (performance.now() - this.voteAt) / 1000) : 0;
  }

  /** Keeps the results overlay controls in step with the vote state (Play again → map vote). */
  private syncResults(room: RoomState) {
    const btn = $<HTMLButtonElement>('btn-results-continue');
    if (this.resultsMode !== 'ffa') {
      const secs = Math.max(1, Math.ceil(room.startIn));
      const label = `Next duel forms in ${secs}s`;
      if (btn.textContent !== label) btn.textContent = label;
      return;
    }
    if (room.phase === 'idle') {
      // the vote ended with nobody ready: the room is parked, so Play again starts fresh
      if (this.readySent || this.vote) { this.readySent = false; this.vote = null; this.voteKey = ''; }
    }
    btn.disabled = this.readySent;
    const v = this.vote;
    let label: string;
    if (!this.readySent) label = 'Play again';
    else if (v && v.open) label = `Map vote · ${Math.max(0, Math.ceil(this.voteLeft()))}s`;
    else if (v && !v.open) label = 'Voting closed…';
    else label = 'Ready — waiting…';
    if (btn.textContent !== label) btn.textContent = label;

    const panel = $('vote-panel');
    const show = !!v && this.readySent;
    if (panel.hidden === show) panel.hidden = !show;
    if (!show || !v) return;
    const myVote = v.votes.find((x) => x.id === this.selfId)?.map ?? null;
    const counts = MAP_IDS.map((id) => v.tally[id] ?? 0);
    const best = Math.max(0, ...counts);
    const key = `${myVote}|${counts.join(',')}|${v.open}|${v.ready.length}|${v.wait}|${this.selfId}`;
    if (key !== this.voteKey) {
      this.voteKey = key;
      $('vote-maps').innerHTML = MAP_IDS.map((id, i) => {
        const on = myVote === id;
        const win = !v.open && best > 0 && counts[i] === best;
        return `<button type="button" class="vote-map${on ? ' is-on' : ''}${win ? ' is-win' : ''}" data-map="${id}"${v.open ? '' : ' disabled'} aria-pressed="${on}">` +
          `<span class="vm-name">${esc(MAP_INFO[id].name)}</span><span class="vm-count">${counts[i]}</span></button>`;
      }).join('');
    }
    setText('vote-timer', v.open ? `${Math.max(0, Math.ceil(this.voteLeft()))}s` : 'closed');
    const names = v.ready
      .map((id) => this.latest?.players.find((p) => p.id === id)?.name)
      .filter((n): n is string => !!n);
    const foot = !v.open
      ? (best > 0 ? 'Arena set — the next round begins shortly.' : 'No votes cast — the arena stays.')
      : myVote
        ? `${names.join(', ') || 'You'} in · your vote is locked in.`
        : `${names.join(', ') || 'You'} in · pick the next arena.`;
    setText('vote-foot', foot);
  }

  private buildBoard(room: RoomState, snap: SnapMsg): string {
    if (this.mode === 'duel') {
      const champ = room.championId ? snap.players.find((p) => p.id === room.championId) ?? null : null;
      const otherId = room.fighterIds.find((id) => id !== room.championId) ?? null;
      const other = otherId ? snap.players.find((p) => p.id === otherId) ?? null : null;
      const card = (p: PlayerSnap | null, role: string, right = false) => {
        const color = esc(p?.color ?? '#8b8fa3');
        const you = p && p.id === this.selfId ? ' <span class="champ-badge">YOU</span>' : '';
        return `<div class="duel-now${right ? ' right' : ''}" style="--c:${color}">` +
          `<div class="d-side"><span class="d-role">${role}</span>` +
          `<span class="d-name">${p ? esc(p.name) : 'Awaiting…'}${you}</span></div></div>`;
      };

      let matchup: string;
      if (room.phase === 'roundEnd' && room.winnerId) {
        const winner = snap.players.find((p) => p.id === room.winnerId) ?? champ;
        matchup = `<div class="duel-now" style="--c:${esc(winner?.color ?? '#e02a34')}">` +
          `<div class="d-side"><span class="d-role">VICTOR</span>` +
          `<span class="d-name">${esc(winner?.name ?? room.winnerName ?? 'The victor')}</span></div>` +
          `<span class="d-vs">⚔</span></div>`;
      } else if (champ || other) {
        matchup = card(champ, 'CHAMPION') + '<span class="d-vs">VS</span>' + card(other ?? champ, 'CHALLENGER', true);
      } else {
        matchup = '<div class="q-empty">The floor is empty — the next duel forms shortly.</div>';
      }

      const q = room.queueInfo;
      const shown = q.slice(0, 6);
      const rows = shown.length
        ? shown.map((e) => `<div class="q-row"><span class="q-pos">#${e.pos}</span>` +
            `<span class="q-name">${esc(e.name)}</span>` +
            `${e.id === this.selfId ? '<span class="q-tag">YOU</span>' : e.pos === 1 ? '<span class="q-tag">NEXT</span>' : ''}</div>`).join('') +
          (q.length > shown.length ? `<div class="q-empty">+${q.length - shown.length} more waiting</div>` : '')
        : room.wait
          ? '<div class="q-empty">Waiting room — the duel starts as soon as a second fighter joins.</div>'
          : '<div class="q-empty">Queue is empty — a sparring brother will step up.</div>';

      const bo = Number(room.duelRounds) || 1;
      const rw = room.roundWins ?? [];
      const series = bo > 1 && room.fighterIds.length === 2
        ? `<div class="duel-series"><span>BEST OF ${bo}</span>` +
          room.fighterIds.map((id, i) => `<span class="ds-side">${esc(snap.players.find((p) => p.id === id)?.name ?? '—')} <b>${rw[i] ?? 0}</b></span>`).join('<span class="ds-sep">·</span>') +
          '</div>'
        : '';
      return `<div class="duel-board">${matchup}${series}</div><div class="board-label">CHALLENGERS</div>${rows}`;
    }

    const rows = room.top.map((t, i) => {
      const color = esc(this.colorOf(snap, t.id));
      const tags =
        (t.id === this.selfId ? '<span class="tag you">YOU</span>' : '') +
        (t.bot ? '<span class="tag">BOT</span>' : '');
      return `<div class="b-row${t.id === this.selfId ? ' me' : ''}${i === 0 ? ' lead' : ''}">` +
        `<span class="rank">${i + 1}</span>` +
        `<span class="who"><i class="dot" style="--c:${color}"></i><span class="nm">${esc(t.name)}</span>${tags}</span>` +
        `<span class="sc">${t.score}</span>` +
        `<span class="kd">${t.kills}/${t.deaths}</span>` +
        `</div>`;
    }).join('');
    return rows || '<div class="q-empty">Waiting for fighters…</div>';
  }

  /**
   * Mirrors the server's deathblow gate (server/game.mjs: EXEC_RANGE / EXEC_DOT / EXEC_DY and the
   * idle-state requirement) so the red sigil and the armed attack button never lie: a bystander
   * who is not facing the broken foe — or is mid-swing, airborne out of reach, or too far —
   * gets no prompt and keeps slashing instead of accidentally stealing the kill.
   */
  private findExecTarget(self: PlayerSnap): { id: string; d: number } | null {
    if (self.state !== 'idle' || self.y > 0.06) return null;
    const aim = this.game.getAimYaw();
    const fx = Math.sin(aim), fz = Math.cos(aim);
    let best: { id: string; d: number } | null = null;
    let bestScore = Infinity;
    for (const [id, ent] of this.game.entities) {
      if (id === this.selfId) continue;
      const p = ent.last;
      if (p.spec === 1 || p.dead === 1 || p.state !== 'broken') continue;
      const dx = p.x - self.x, dz = p.z - self.z;
      const d = Math.hypot(dx, dz);
      if (d > EXEC_RANGE || Math.abs(p.y - self.y) > EXEC_DY) continue;
      const dot = d > 0.001 ? (dx * fx + dz * fz) / d : 1;
      if (dot < EXEC_DOT) continue; // outside the forward ±60° sector
      const score = d - dot;
      if (score < bestScore) { bestScore = score; best = { id, d }; }
    }
    return best;
  }

  // ── World-space nameplates ────────────────────────────────────────────────

  private makePlate(p: PlayerSnap): Plate {
    const root = document.createElement('div');
    root.className = 'nameplate';
    const name = document.createElement('div');
    name.className = 'np-name';
    const dot = document.createElement('i');
    dot.style.setProperty('--c', p.color);
    const nm = document.createElement('span');
    const tag = document.createElement('em');
    name.append(dot, nm, tag);

    const bars = document.createElement('div');
    bars.className = 'np-bars';
    const hpBar = document.createElement('div');
    hpBar.className = 'np-bar';
    const hp = document.createElement('div');
    hp.className = 'np-fill';
    hpBar.appendChild(hp);
    const postBar = document.createElement('div');
    postBar.className = 'np-post';
    const post = document.createElement('div');
    post.className = 'np-postf';
    postBar.appendChild(post);
    bars.append(hpBar, postBar);
    root.append(name, bars);

    return { root, nm, tag, hp, post, nameKey: '', hpW: -1, postW: -1, lastCls: '', tf: '', shown: true };
  }

  private updateMarkers() {
    const game = this.game;
    const container = $('world-markers');
    const w = window.innerWidth, h = window.innerHeight;
    const keep = new Set<string>();

    for (const [id, ent] of game.entities) {
      const p = ent.last;
      if (id === this.selfId || p.spec === 1 || p.dead === 1) continue;
      keep.add(id);

      let plate = this.plates.get(id);
      if (!plate) {
        plate = this.makePlate(p);
        this.plates.set(id, plate);
        container.appendChild(plate.root);
      }

      const tagText = p.bot ? 'BOT' : '';
      const nameKey = `${p.name}|${tagText}`;
      if (plate.nameKey !== nameKey) {
        plate.nameKey = nameKey;
        plate.nm.textContent = p.name;
        plate.tag.textContent = tagText;
        plate.tag.hidden = !tagText;
      }
      const hpW = Math.round(clamp(p.hp, 0, 100));
      if (plate.hpW !== hpW) { plate.hpW = hpW; plate.hp.style.width = `${hpW}%`; }
      const postW = Math.round(clamp(p.post, 0, 100));
      if (plate.postW !== postW) { plate.postW = postW; plate.post.style.width = `${postW}%`; }
      const cls = `nameplate${game.lockId === id ? ' locked' : ''}${p.state === 'broken' ? ' broken' : ''}`;
      if (plate.lastCls !== cls) { plate.lastCls = cls; plate.root.className = cls; }

      this.v.set(p.x, p.y + 2.3, p.z).project(game.camera);
      const visible = this.v.z > -1 && this.v.z < 1 && Math.abs(this.v.x) <= 1.05 && Math.abs(this.v.y) <= 1.08;
      if (visible) {
        const sx = (this.v.x * 0.5 + 0.5) * w;
        const sy = (-this.v.y * 0.5 + 0.5) * h;
        const tf = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
        if (plate.tf !== tf) { plate.tf = tf; plate.root.style.transform = tf; }
      }
      if (plate.shown !== visible) { plate.shown = visible; plate.root.style.display = visible ? '' : 'none'; }

      // deathblow dot: only while this foe's posture is broken, pinned over the torso and
      // hidden when it slips outside the view like the nameplate above it
      let dot = this.dots.get(id);
      const wantDot = p.state === 'broken';
      if (wantDot && !dot) {
        dot = document.createElement('div');
        dot.className = 'db-dot';
        dot.setAttribute('aria-hidden', 'true');
        dot.innerHTML = '<i></i>';
        this.dots.set(id, dot);
        container.appendChild(dot);
      } else if (!wantDot && dot) {
        dot.remove();
        this.dots.delete(id);
        dot = undefined;
      }
      if (dot) {
        this.v.set(p.x, p.y + 1.35, p.z).project(game.camera);
        const dv = this.v.z > -1 && this.v.z < 1 && Math.abs(this.v.x) <= 1.08 && Math.abs(this.v.y) <= 1.1;
        if (dv) {
          const dx = (this.v.x * 0.5 + 0.5) * w;
          const dy = (-this.v.y * 0.5 + 0.5) * h;
          dot.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) translate(-50%, -50%)`;
        }
        if (dot.style.display !== (dv ? '' : 'none')) dot.style.display = dv ? '' : 'none';
      }
    }

    for (const [id, plate] of this.plates) {
      if (!keep.has(id)) {
        plate.root.remove();
        this.plates.delete(id);
      }
    }
    for (const [id, dot] of this.dots) {
      if (!keep.has(id)) {
        dot.remove();
        this.dots.delete(id);
      }
    }
  }
}
