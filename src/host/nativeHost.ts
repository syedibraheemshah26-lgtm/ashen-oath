// Phone (Capacitor) host: starts the in-app game server and keeps the renderer's client talking
// to it through the loopback address, so the phone is a complete standalone copy of the game —
// Training works with no PC, and other phones/desktops on the same Wi-Fi can join this phone.
import { registerPlugin } from '@capacitor/core';

interface LanNetEvent { t: 'c' | 'd' | 'x'; id: number; s?: string }
interface LanServerPlugin {
  start(o: { port?: number }): Promise<{ port: number; lan?: string[] }>;
  stop(): Promise<void>;
  info(): Promise<{ running: boolean; port: number; lan?: string[] }>;
  setLobby(o: { json: string }): Promise<void>;
  send(o: { id: number; text: string }): Promise<void>;
  close(o: { id: number }): Promise<void>;
  addListener(ev: 'net', cb: (d: LanNetEvent) => void): Promise<{ remove: () => Promise<void> }>;
}

export const isNativeShell = !!(window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.();

/** Live state of the in-app host (host: '127.0.0.1:<port>' once running, null otherwise). */
export const nativeHost = {
  running: false,
  port: 0,
  /** Loopback address the phone's own client uses ('127.0.0.1:5199'). */
  host: null as string | null,
  /** LAN URLs friends on the same Wi-Fi open. */
  lan: [] as string[],
};

const HOST_PORT = 5199;

/** Start the in-app server on the phone. Resolves true when the phone is now hosting. */
export async function startNativeHost(): Promise<boolean> {
  if (!isNativeShell || nativeHost.running) return nativeHost.running;
  try {
    const LanServer = registerPlugin<LanServerPlugin>('LanServer');
    const info = await LanServer.start({ port: HOST_PORT });
    const port = Number(info?.port) || 0;
    if (!port) return false;

    // The simulation runs in a module Worker (built by Vite from src/host/hostWorker.ts).
    const worker = new Worker(new URL('./hostWorker.ts', import.meta.url), { type: 'module' });
    let lastLobby = 0;
    worker.onmessage = (ev: MessageEvent) => {
      const m = ev.data as { t: string; id?: number; s?: string; json?: string };
      if (!m || typeof m.t !== 'string') return;
      if (m.t === 's') LanServer.send({ id: m.id as number, text: String(m.s ?? '') }).catch(() => {});
      else if (m.t === 'x') LanServer.close({ id: m.id as number }).catch(() => {});
      else if (m.t === 'lobby') {
        const now = performance.now();
        if (now - lastLobby < 150) return; // the native cache only needs to be roughly fresh
        lastLobby = now;
        LanServer.setLobby({ json: String(m.json ?? '{}') }).catch(() => {});
      }
    };
    await LanServer.addListener('net', (d) => {
      if (!d || typeof d.id !== 'number') return;
      worker.postMessage({ t: d.t, id: d.id, s: d.s });
    });

    nativeHost.running = true;
    nativeHost.port = port;
    nativeHost.host = `127.0.0.1:${port}`;
    nativeHost.lan = Array.isArray(info.lan) ? info.lan : [];
    return true;
  } catch (err) {
    console.warn('[host] native host failed to start', err);
    return false;
  }
}
