// Ashen Oath — self-update.
//
// Every shipped build watches the project's public GitHub Releases feed (release.config.json →
// "githubRepo"). When a newer release is published the game either installs it itself:
//   · desktop (Electron): the main process (electron/updater.js) downloads the new portable exe in
//     the background, swaps it in on restart/quit and relaunches — this file only mirrors its state;
//   · Android (Capacitor): this file downloads the new APK and hands it to the native Updater
//     plugin, which opens the system installer (Android always asks the player to confirm);
//   · plain browser (dev / LAN join from a PC): it just offers the release page.
// No token is used anywhere in the client: the repo and its releases are public.

import cfg from '../release.config.json';

export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

export type UpdatePhase =
  | 'off'         // no githubRepo configured — feature idle
  | 'idle'        // checked, up to date
  | 'checking'
  | 'available'   // newer release exists
  | 'downloading'
  | 'ready'       // downloaded and staged (desktop)
  | 'installing'
  | 'error';

export interface UpdateState {
  phase: UpdatePhase;
  current: string;
  latest: string | null;
  progress: number;
  error: string | null;
  url: string | null;
  /** This platform can apply the update by itself; otherwise the button opens the release page. */
  canInstall: boolean;
}

export interface UpdateController {
  state(): UpdateState;
  check(): Promise<void>;
  install(relaunch?: boolean): Promise<void>;
}

interface GhAsset { name: string; browser_download_url: string; size?: number }
interface GhRelease {
  tag_name?: string;
  body?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GhAsset[];
}

interface CapacitorPlugin {
  install?: (opts: { url: string; version?: string }) => Promise<unknown>;
  /** Capacitor plugin listeners (UpdaterPlugin emits "progress" while the APK downloads). */
  addListener?: (event: string, cb: (data: { progress?: number }) => void) => unknown;
}
interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  Plugins?: Record<string, CapacitorPlugin>;
}

/** a > b → 1, a < b → -1, equal → 0. Accepts an optional leading "v". */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = String(v).trim().replace(/^v/i, '').split('-', 2);
    return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  // Same numbers: a release (1.2.0) is newer than a pre-release of it (1.2.0-beta.1).
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function fetchLatestRelease(): Promise<GhRelease | null> {
  const repo = String(cfg.githubRepo || '').trim();
  if (!repo) return null;
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) return null; // no published release yet
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const rel = (await res.json()) as GhRelease;
  if (rel.draft) return null;
  return rel;
}

export function startUpdater(onChange: (state: UpdateState) => void): UpdateController {
  const state: UpdateState = {
    phase: String(cfg.githubRepo || '').trim() ? 'idle' : 'off',
    current: APP_VERSION,
    latest: null,
    progress: 0,
    error: null,
    url: null,
    canInstall: false,
  };
  const emit = () => onChange({ ...state });

  // ── Desktop (Electron): the main process owns the whole lifecycle. ─────────────────────────
  const bridge = window.AshenOathUpdater;
  if (bridge) {
    const mirror = (s: Record<string, unknown>) => {
      if (typeof s.phase === 'string') state.phase = s.phase as UpdatePhase;
      if (typeof s.current === 'string') state.current = s.current;
      state.latest = typeof s.latest === 'string' ? s.latest : null;
      state.progress = typeof s.progress === 'number' ? s.progress : 0;
      state.error = typeof s.error === 'string' ? s.error : null;
      state.url = typeof s.url === 'string' ? s.url : null;
      state.canInstall = !!s.canInstall;
      emit();
    };
    bridge.onState(mirror);
    bridge
      .getState()
      .then(mirror)
      .catch(() => { /* bridge not ready — banner simply stays hidden */ });
    return {
      state: () => ({ ...state }),
      check: async () => { mirror(await bridge.check()); },
      install: async (relaunch = true) => {
        if (!state.canInstall) {
          await bridge.openRelease();
          return;
        }
        await bridge.install(relaunch);
      },
    };
  }

  // ── Android app shell / plain browser ──────────────────────────────────────────────────────
  const cap = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor;
  const native = !!cap?.isNativePlatform?.();
  const plugin = native ? cap?.Plugins?.Updater : undefined;
  const installFn = plugin?.install;
  let installUrl = '';
  // Live download progress from the native Updater plugin (the APK is fetched in Java).
  plugin?.addListener?.('progress', (d) => {
    if (state.phase !== 'downloading') return;
    const p = typeof d?.progress === 'number' ? d.progress : NaN;
    if (!Number.isFinite(p)) return;
    state.progress = Math.max(0, Math.min(1, p));
    emit();
  });

  async function check(): Promise<void> {
    if (!String(cfg.githubRepo || '').trim()) { state.phase = 'off'; emit(); return; }
    if (state.phase === 'downloading' || state.phase === 'installing') return;
    state.phase = 'checking';
    state.error = null;
    emit();
    try {
      const rel = await fetchLatestRelease();
      if (!rel || !rel.tag_name) { state.phase = 'idle'; emit(); return; }
      const latest = String(rel.tag_name).replace(/^v/i, '');
      if (compareVersions(latest, APP_VERSION) <= 0) { state.phase = 'idle'; state.latest = null; emit(); return; }
      const asset = (rel.assets || []).find((a) => a.name === cfg.apkAsset) || null;
      state.latest = latest;
      installUrl = asset ? asset.browser_download_url : (rel.html_url || `https://github.com/${cfg.githubRepo}/releases/latest`);
      state.url = installUrl;
      state.canInstall = !!(native && plugin && asset);
      state.phase = 'available';
      emit();
      // On the phone the update starts downloading on its own: the boot screen shows the bar moving
      // and the system installer appears the moment the APK is verified.
      if (state.canInstall) await install();
    } catch (err) {
      state.phase = 'error';
      state.error = errText(err);
      emit();
    }
  }

  async function install(): Promise<void> {
    if (state.phase !== 'available' || !installUrl) return;
    if (native && installFn && state.canInstall) {
      state.phase = 'downloading';
      state.progress = 0;
      state.error = null;
      emit();
      try {
        await installFn({ url: installUrl, version: state.latest || '' });
        state.progress = 1;
        state.phase = 'idle'; // the system installer is on screen now
        emit();
      } catch (err) {
        state.error = errText(err);
        // Still installable (e.g. the one-time "allow installs from this source" switch was opened):
        // back to "available" so the player can retry from the boot screen or the menu banner.
        state.phase = state.canInstall ? 'available' : 'error';
        state.progress = 0;
        emit();
      }
      return;
    }
    // Browser / LAN join from a PC: open the release page; the web build is always the latest.
    window.open(installUrl, '_blank', 'noopener');
  }

  return { state: () => ({ ...state }), check, install };
}
