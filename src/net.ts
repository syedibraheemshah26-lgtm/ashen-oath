import { normalizeMap, type MapId } from './game/maps';
import type { Mode, SidearmId, SnapMsg, WelcomeMsg, ErrorMsg, ArsenalMsg, TrainVariant, Difficulty } from './types';

/** Extra options sent along with `join`: training options, or LAN room filling (`wait` = no bots, wait for humans). */
export interface JoinOpts { train?: TrainVariant; difficulty?: Difficulty; fill?: 'bots' | 'wait'; }
export interface FfaRules { kills: number; time: number; }
export interface Loadout { gourds: number; ammo: Record<SidearmId, number>; }

type Handler<T> = (msg: T) => void;

const RECONNECT_MS = 1500;

/**
 * One WebSocket per tab. The socket stays open as a lightweight "lobby" connection from page load
 * so the menu Armory sees live changes; joining a room sends `join` on the same socket and
 * leaving sends `leave` without dropping the armory feed. A closed socket reconnects while wanted.
 */
export class Net {
  private ws: WebSocket | null = null;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private onWelcomeCb: Handler<WelcomeMsg> | null = null;
  private onSnapCb: Handler<SnapMsg> | null = null;
  private onErrorCb: Handler<ErrorMsg> | null = null;
  private onCloseCbs: Array<(wasClean: boolean) => void> = [];
  private onOpenCbs: Array<() => void> = [];
  private onArsenalCb: Handler<ArsenalMsg> | null = null;
  private onMapCb: ((map: MapId) => void) | null = null;
  private onResCb: ((n: number) => void) | null = null;
  private onFfaCb: ((r: FfaRules) => void) | null = null;
  private onLoadoutCb: ((l: Loadout) => void) | null = null;
  private onDuelRoundsCb: ((n: number) => void) | null = null;
  private pendingJoin: { name: string; mode: Mode; opts: JoinOpts; resolve: () => void; reject: (e: Error) => void; timer: number } | null = null;
  private pendingMap: MapId | null = null;
  private pendingRes: number | null = null;
  private pendingFfa: Partial<FfaRules> | null = null;
  private pendingDuelRounds: number | null = null;
  private lobbyWanted = false;
  joined = false;
  rtt = 0;
  /** Min-filtered (local receive time - server snapshot time): clock offset + smallest transit delay. */
  private snapOff: number | null = null;
  private snapOffAt = 0;
  /** Sidearms enabled for this lobby, mirrored from the server. */
  arsenal: SidearmId[] = [];
  /** Arena selected for this lobby, mirrored from the server. */
  map: MapId = 'courtyard';
  /** Resurrections per fighter for this lobby (0..3), mirrored from the server. */
  res = 0;
  /** FFA match rules for this lobby (kills to win, optional clock in seconds, 0 = none). */
  ffa: FfaRules = { kills: 12, time: 360 };
  /** Per-spawn loadout for this lobby: gourds (heal charges) and rounds per sidearm. */
  loadout: Loadout = { gourds: 3, ammo: { mallet: 2, pistol: 3, bazooka: 1 } };
  /** Duel series length for this lobby: 1 (single), 3 (best of 3) or 5 (best of 5). */
  duelRounds = 1;
  /** Remote LAN host ('host:port') chosen in the Join-server panel; null = the server this page was loaded from. */
  private serverTarget: string | null = null;
  /** Loopback address ('host:port') of the in-app server started by the phone shell; null elsewhere. */
  private localHost: string | null = null;

  /**
   * Tell the client where this device's own in-app server listens (phone shell). Used for the
   * socket and /api/* whenever no remote host is selected.
   */
  setLocalHost(host: string | null) {
    const next = host && host.trim() ? host.trim() : null;
    if (next === this.localHost) return;
    this.localHost = next;
    if (this.serverTarget) return; // a remote host is selected; the local one is not in use
    const ws = this.ws;
    this.ws = null;
    this.joined = false;
    this.failPending('Switched server.');
    if (this.pingTimer !== null) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (ws) {
      try { ws.onclose = null; ws.onmessage = null; ws.onopen = null; ws.close(); } catch {}
    }
    this.fireClose(true);
    if (this.lobbyWanted) this.ensureSocket();
  }

  /**
   * Point the lobby socket (and the `/api/*` fetches) at another machine's server, or back at the
   * local one with `null`. The current socket is dropped and reopened so the Armory feed, the lobby
   * list and joins all talk to the new host.
   */
  setServer(target: string | null) {
    const next = target && target.trim() ? target.trim() : null;
    if (next === this.serverTarget) return;
    this.serverTarget = next;
    const ws = this.ws;
    this.ws = null;
    this.joined = false;
    this.failPending('Switched server.');
    if (this.pingTimer !== null) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (ws) {
      try { ws.onclose = null; ws.onmessage = null; ws.onopen = null; ws.close(); } catch {}
    }
    this.fireClose(true);
    if (this.lobbyWanted) this.ensureSocket();
  }

  /** The host this client is joined to (null while hosting locally). */
  get remoteHost(): string | null { return this.serverTarget; }

  /** The host currently in use for HTTP + socket: remote choice, else the phone's in-app server, else same-origin. */
  private activeHost(): string | null {
    return this.serverTarget ?? this.localHost;
  }

  /** Absolute URL for a server endpoint on the active host (relative stays same-origin when hosting locally). */
  http(path: string): string {
    const t = this.activeHost();
    return t ? `http://${t}${path}` : path;
  }

  /** WebSocket URL for the active host. */
  wsUrl(): string {
    const t = this.activeHost();
    if (t) return `ws://${t}/ws`;
    return Net.url();
  }

  static url(): string {
    const params = new URLSearchParams(location.search);
    const override = params.get('server');
    if (override) return override;
    if (location.protocol === 'https:') return `wss://${location.host}/ws`;
    if (location.protocol === 'http:' || location.protocol === 'https:') return `ws://${location.host}/ws`;
    return 'ws://localhost:5173/ws';
  }

  /** Open (and keep) the lobby socket so the menu Armory reflects the server. */
  openLobby() {
    this.lobbyWanted = true;
    this.ensureSocket();
  }

  private ensureSocket(): WebSocket | null {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return this.ws;
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl());
    } catch {
      this.scheduleReconnect();
      return null;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.snapOff = null; // new connection: re-learn the server clock offset
      this.pingTimer = window.setInterval(() => this.ping(), 2000);
      this.ping();
      for (const cb of [...this.onOpenCbs]) cb();
      this.sendJoin(ws);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg: any;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      switch (msg.type) {
        case 'welcome':
          this.joined = true;
          this.resolvePending();
          this.onWelcomeCb?.(msg);
          break;
        case 'snap': {
          // Stamp the snapshot with the local clock time it was sampled on the server. `sample` is
          // the (clock offset + network/queue delay) between server sampling and this handler; its
          // running minimum is the offset plus the smallest delay, so t + off ≈ local sample time.
          const local = performance.now() / 1000;
          if (Number.isFinite(msg.t)) {
            const sample = local - msg.t;
            if (this.snapOff === null || sample < this.snapOff - 0.0005 || sample - this.snapOff > 0.5) {
              this.snapOff = sample;
            } else {
              const dt = Math.max(0, local - this.snapOffAt);
              this.snapOff += Math.min(dt, 0.1) * 0.004;
              if (sample < this.snapOff) this.snapOff = sample;
            }
            this.snapOffAt = local;
            msg.lt = msg.t + this.snapOff;
          }
          this.onSnapCb?.(msg);
          break;
        }
        case 'arsenal':
          this.arsenal = Array.isArray(msg.list) ? msg.list : [];
          this.onArsenalCb?.(msg);
          break;
        case 'map': {
          const m = normalizeMap(msg.map);
          this.map = m;
          if (this.pendingMap && this.pendingMap !== m) this.raw({ type: 'setMap', map: this.pendingMap });
          else this.pendingMap = null;
          this.onMapCb?.(m);
          break;
        }
        case 'res': {
          const n = Math.max(0, Math.min(3, Math.floor(Number(msg.n) || 0)));
          this.res = n;
          if (this.pendingRes !== null && this.pendingRes !== n) this.raw({ type: 'res', n: this.pendingRes });
          else this.pendingRes = null;
          this.onResCb?.(n);
          break;
        }
        case 'ffaRules': {
          const r: FfaRules = { kills: Math.max(3, Math.min(50, Math.floor(Number(msg.kills) || 12))), time: Math.max(0, Math.floor(Number(msg.time) || 0)) };
          this.ffa = r;
          if (this.pendingFfa && (this.pendingFfa.kills !== r.kills || this.pendingFfa.time !== r.time)) this.raw({ type: 'ffaRules', ...this.pendingFfa });
          else this.pendingFfa = null;
          this.onFfaCb?.(r);
          break;
        }
        case 'loadout': {
          const ammo = { mallet: 2, pistol: 3, bazooka: 1 } as Record<SidearmId, number>;
          for (const wp of ['mallet', 'pistol', 'bazooka'] as SidearmId[]) {
            const v = Math.floor(Number(msg.ammo?.[wp]));
            if (Number.isFinite(v) && v >= 1) ammo[wp] = v;
          }
          const g = Math.floor(Number(msg.gourds));
          this.loadout = { gourds: Number.isFinite(g) ? Math.max(0, Math.min(5, g)) : 3, ammo };
          this.onLoadoutCb?.(this.loadout);
          break;
        }
        case 'duelRounds': {
          const n = Number(msg.n);
          const v = n === 3 || n === 5 ? n : 1;
          this.duelRounds = v;
          if (this.pendingDuelRounds !== null && this.pendingDuelRounds !== v) this.raw({ type: 'duelRounds', n: this.pendingDuelRounds });
          else this.pendingDuelRounds = null;
          this.onDuelRoundsCb?.(v);
          break;
        }
        case 'pong':
          if (Number.isFinite(msg.t) && Number.isFinite(msg.c)) {
            const sample = Math.max(0, (performance.now() / 1000 - msg.c) * 1000);
            this.rtt = this.rtt ? this.rtt * 0.8 + sample * 0.2 : sample;
          }
          break;
        case 'error':
          this.onErrorCb?.(msg);
          if (this.pendingJoin) this.failPending(msg.message || 'Join failed');
          break;
      }
    };
    ws.onerror = () => { /* onclose follows and handles cleanup */ };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.joined = false;
      if (this.pingTimer !== null) { clearInterval(this.pingTimer); this.pingTimer = null; }
      this.failPending('Connection closed before joining.');
      this.fireClose(ev.wasClean);
      if (this.lobbyWanted) this.scheduleReconnect();
    };
    return ws;
  }

  private scheduleReconnect() {
    if (this.reconnectTimer !== null || !this.lobbyWanted) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.lobbyWanted) this.ensureSocket();
    }, RECONNECT_MS);
  }

  private sendJoin(ws: WebSocket) {
    if (!this.pendingJoin || ws.readyState !== WebSocket.OPEN) return;
    this.joined = false;
    const payload: Record<string, unknown> = { type: 'join', name: this.pendingJoin.name, mode: this.pendingJoin.mode };
    if (this.pendingJoin.opts.train) payload.train = this.pendingJoin.opts.train;
    if (this.pendingJoin.opts.difficulty) payload.difficulty = this.pendingJoin.opts.difficulty;
    if (this.pendingJoin.opts.fill) payload.fill = this.pendingJoin.opts.fill;
    ws.send(JSON.stringify(payload));
  }

  private resolvePending() {
    const p = this.pendingJoin;
    if (!p) return;
    this.pendingJoin = null;
    clearTimeout(p.timer);
    p.resolve();
  }

  private failPending(message: string) {
    const p = this.pendingJoin;
    if (!p) return;
    this.pendingJoin = null;
    clearTimeout(p.timer);
    p.reject(new Error(message));
  }

  /** Join a room over the lobby socket (opening it if needed). */
  connect(name: string, mode: Mode, opts: JoinOpts = {}): Promise<void> {
    this.lobbyWanted = true;
    if (this.joined) this.raw({ type: 'leave' });
    this.failPending('A new session replaced the previous join.');
    return new Promise((resolve, reject) => {
      const ws = this.ensureSocket();
      if (!ws) { reject(new Error('Could not reach the game server.')); return; }
      const timer = window.setTimeout(() => {
        if (this.pendingJoin && this.pendingJoin.timer === timer) this.failPending('Connection timed out.');
      }, 6000);
      this.pendingJoin = { name, mode, opts, resolve, reject, timer };
      if (ws.readyState === WebSocket.OPEN) this.sendJoin(ws);
    });
  }

  /** Leave the room but keep the lobby socket (and its Armory feed) alive. */
  leaveRoom() {
    this.joined = false;
    this.raw({ type: 'leave' });
  }

  /** Hard-close the socket (used when tearing the connection down for good). */
  disconnect() {
    this.lobbyWanted = false;
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pingTimer !== null) { clearInterval(this.pingTimer); this.pingTimer = null; }
    const ws = this.ws;
    this.ws = null;
    this.joined = false;
    this.failPending('Connection closed.');
    if (ws) {
      try { ws.onclose = null; ws.onmessage = null; ws.onopen = null; ws.close(); } catch {}
    }
  }

  onWelcome(cb: Handler<WelcomeMsg>) { this.onWelcomeCb = cb; }
  onSnap(cb: Handler<SnapMsg>) { this.onSnapCb = cb; }
  onError(cb: Handler<ErrorMsg>) { this.onErrorCb = cb; }
  /** Listeners are additive: the session handler and the menu's lobby widgets both subscribe. */
  onClose(cb: (wasClean: boolean) => void) { this.onCloseCbs.push(cb); }
  onOpen(cb: () => void) { this.onOpenCbs.push(cb); }
  private fireClose(wasClean: boolean) { for (const cb of [...this.onCloseCbs]) cb(wasClean); }
  onArsenal(cb: Handler<ArsenalMsg>) { this.onArsenalCb = cb; }
  onMap(cb: (map: MapId) => void) { this.onMapCb = cb; }
  onRes(cb: (n: number) => void) { this.onResCb = cb; }
  onFfaRules(cb: (r: FfaRules) => void) { this.onFfaCb = cb; }
  onLoadout(cb: (l: Loadout) => void) { this.onLoadoutCb = cb; }
  onDuelRounds(cb: (n: number) => void) { this.onDuelRoundsCb = cb; }

  raw(msg: unknown) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** Lobby-wide arena selection (allowed before joining; the server validates and broadcasts it). */
  setMap(map: MapId | string) {
    const m = normalizeMap(map);
    this.map = m;
    this.pendingMap = m;
    this.raw({ type: 'setMap', map: m });
  }

  /** Lobby-wide resurrection charges per fighter, clamped by the server to 0..3. */
  setRes(n: number) {
    const v = Math.max(0, Math.min(3, Math.floor(Number(n) || 0)));
    this.res = v;
    this.pendingRes = v;
    this.raw({ type: 'res', n: v });
  }

  /** FFA results: press "Play again" — the only way to take part in the after-match map vote. */
  sendReady() { this.raw({ type: 'ready' }); }

  /** FFA after-match map vote; the server ignores it unless you pressed Play again. */
  castVote(map: MapId | string) {
    this.raw({ type: 'vote', map: normalizeMap(map) });
  }

  /** Lobby-wide duel series length: 1 (single), 3 (best of 3) or 5 (best of 5). */
  setDuelRounds(n: number) {
    const v = n === 3 || n === 5 ? n : 1;
    this.pendingDuelRounds = v;
    this.duelRounds = v;
    this.raw({ type: 'duelRounds', n: v });
  }

  /** Lobby-wide FFA match rules (kills to win, optional clock in seconds). */
  setFfaRules(r: Partial<FfaRules>) {
    this.pendingFfa = { ...(this.pendingFfa ?? {}), ...r };
    this.ffa = { ...this.ffa, ...r };
    this.raw({ type: 'ffaRules', ...r });
  }

  /** Lobby-wide gourds (heal charges) per spawn, 0..5. */
  setGourds(n: number) {
    const v = Math.max(0, Math.min(5, Math.floor(Number(n) || 0)));
    this.loadout = { ...this.loadout, gourds: v };
    this.raw({ type: 'gourds', n: v });
  }

  /** Lobby-wide rounds per spawn for one sidearm. */
  setAmmo(wp: SidearmId, n: number) {
    const v = Math.max(1, Math.min(8, Math.floor(Number(n) || 1)));
    this.loadout = { ...this.loadout, ammo: { ...this.loadout.ammo, [wp]: v } };
    this.raw({ type: 'ammo', wp, n: v });
  }

  /** Armory toggle: a single sidearm id, or the 'all' / 'none' presets. */
  setArsenal(wp: SidearmId | 'all' | 'none', on = true) {
    this.raw({ type: 'arsenal', wp, on });
  }

  input(x: number, z: number, sprint: boolean, aimYaw: number, lock = false, pitch = 0, shotYaw = aimYaw) {
    // shotYaw: direction a firearm is converged on (muzzle → crosshair target); equals aimYaw unless a gun is out.
    this.raw({ type: 'input', x: Math.round(x * 1000) / 1000, z: Math.round(z * 1000) / 1000, sprint, aimYaw: Math.round(aimYaw * 1000) / 1000, lock, pitch: Math.round(pitch * 1000) / 1000, shotYaw: Math.round(shotYaw * 1000) / 1000 });
  }

  act(act: string, aimYaw?: number, wp?: SidearmId, x?: number, z?: number) {
    const msg: Record<string, unknown> = { type: 'act', act };
    if (aimYaw !== undefined) msg.aimYaw = aimYaw;
    if (wp) msg.wp = wp;
    // Step direction rides along with a dodge so the server steps the way the keys were held
    // right now instead of replaying the last 30 Hz movement packet.
    if (x !== undefined && z !== undefined) { msg.x = x; msg.z = z; }
    this.raw(msg);
  }

  chat(text: string) {
    this.raw({ type: 'chat', text });
  }

  leave() {
    this.leaveRoom();
  }

  private ping() {
    this.raw({ type: 'ping', t: performance.now() / 1000 });
  }
}
