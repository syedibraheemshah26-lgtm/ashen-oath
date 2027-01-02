/// <reference lib="webworker" />
// The authoritative game simulation (server/game.mjs), hosted inside the phone app.
//
// A phone cannot run Node, but it can run a browser Worker. The Android shell (LanServerPlugin)
// owns the real TCP/HTTP/WebSocket server; this worker owns the game logic and exchanges small
// JSON messages with the main thread, which relays them through the native plugin. The phone's
// own client connects to that same local server over 127.0.0.1, and other phones/desktops on the
// Wi-Fi connect to the phone's LAN address — exactly like the desktop exe's in-process server.
// @ts-ignore — plain JS module shared with the Node server (no .d.ts)
import { GameServer } from '../../server/game.mjs';

const post = (msg: unknown) => (self as unknown as Worker).postMessage(msg);

type Listener = (...args: unknown[]) => void;

/** Minimal ws-compatible socket over the native bridge. */
class HostSocket {
  readyState = 1; // OPEN
  isAlive = true;
  missedPongs = 0;
  private listeners = new Map<string, Listener[]>();
  constructor(private id: number) {}
  on(ev: string, fn: Listener) {
    const list = this.listeners.get(ev);
    if (list) list.push(fn);
    else this.listeners.set(ev, [fn]);
    return this;
  }
  emit(ev: string, ...args: unknown[]) {
    const list = this.listeners.get(ev);
    if (list) for (const fn of [...list]) fn(...args);
  }
  send(data: string) {
    if (this.readyState !== 1) return;
    post({ t: 's', id: this.id, s: data });
  }
  ping() {
    // The native shell answers real pings itself; mirror a pong so the game's idle check passes.
    setTimeout(() => { if (this.readyState === 1) { this.isAlive = true; this.emit('pong'); } }, 5);
  }
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    post({ t: 'x', id: this.id });
  }
  terminate() { this.close(); }
}

class HostWss {
  clients = new Set<HostSocket>();
  private byId = new Map<number, HostSocket>();
  private handlers: Listener[] = [];
  on(ev: string, fn: Listener) {
    if (ev === 'connection') this.handlers.push(fn);
    return this;
  }
  connect(id: number) {
    const sock = new HostSocket(id);
    this.clients.add(sock);
    this.byId.set(id, sock);
    for (const fn of [...this.handlers]) fn(sock);
  }
  data(id: number, text: string) {
    this.byId.get(id)?.emit('message', text);
  }
  drop(id: number) {
    const sock = this.byId.get(id);
    if (!sock) return;
    this.byId.delete(id);
    this.clients.delete(sock);
    sock.readyState = 3;
    sock.emit('close');
  }
}

const wss = new HostWss();
const game = new GameServer();
game.attach(wss);

// Feed the native HTTP layer a fresh lobby snapshot for /api/lobby (LAN joiners and the phone's
// own menu both read it).
setInterval(() => {
  try { post({ t: 'lobby', json: JSON.stringify(game.lobbyInfo()) }); } catch { /* ignore */ }
}, 400);

(self as unknown as Worker).onmessage = (ev: MessageEvent) => {
  const m = ev.data as { t: string; id?: number; s?: string };
  if (!m || typeof m.t !== 'string') return;
  try {
    if (m.t === 'c' && typeof m.id === 'number') wss.connect(m.id);
    else if (m.t === 'd' && typeof m.id === 'number') wss.data(m.id, String(m.s ?? ''));
    else if (m.t === 'x' && typeof m.id === 'number') wss.drop(m.id);
  } catch (err) {
    console.error('[host]', err);
  }
};
