// Ashen Oath — desktop self-updater.
//
// Watches the public GitHub Releases feed named in release.config.json ("githubRepo"). A newer
// release's portable exe is downloaded to the user-data folder in the background. From then on:
//   - "Restart & update" (in-game banner, or IPC) swaps the exe in and relaunches immediately;
//   - quitting the game normally swaps the exe in silently, so the next launch is already the new
//     version.
// The swap itself is a tiny detached cmd script: Windows will not let a running exe overwrite
// itself, so the script waits for the game to exit, moves the new file over the old one (retrying
// while the file is still locked) and deletes itself.
//
// No token is embedded: release assets are public, so nothing secret can be extracted from the app.
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'release.config.json'), 'utf8'));
  } catch {
    return {};
  }
}

export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = String(v).trim().replace(/^v/i, '').split('-', 2);
    return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

export function createUpdater() {
  const cfg = readConfig();
  const repo = String(cfg.githubRepo || '').trim();
  const exeAsset = cfg.exeAsset || 'Ashen-Oath-Portable.exe';

  const state = {
    phase: repo ? 'idle' : 'off',
    current: app.getVersion(),
    latest: null,
    progress: 0,
    error: null,
    url: repo ? 'https://github.com/' + repo + '/releases/latest' : null,
    canInstall: false,
  };

  let stagedFile = null;   // downloaded installer waiting to be swapped in
  let swapping = false;    // set once the swap script has been launched
  let busy = false;
  let timer = null;

  const emit = () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('updater:state', { ...state });
    }
  };

  /** Path of the outer portable exe (electron-builder sets PORTABLE_EXECUTABLE_FILE). */
  function portableTarget() {
    const p = process.env.PORTABLE_EXECUTABLE_FILE;
    return p && fs.existsSync(p) ? p : null;
  }

  async function fetchLatest() {
    const res = await fetch('https://api.github.com/repos/' + repo + '/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Ashen-Oath-Updater' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('GitHub answered ' + res.status);
    return res.json();
  }

  async function download(url, dest, asset) {
    const res = await fetch(url, { headers: { 'User-Agent': 'Ashen-Oath-Updater' }, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error('Download failed (' + res.status + ')');
    const total = Number(asset && asset.size) || Number(res.headers.get('content-length')) || 0;
    const part = dest + '.part';
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const hash = crypto.createHash('sha256');
    const reader = res.body.getReader();
    const out = fs.createWriteStream(part);
    const closed = new Promise((resolve, reject) => { out.on('close', resolve); out.on('error', reject); });
    let done = 0;
    let lastTick = 0;
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        done += value.length;
        hash.update(value);
        if (!out.write(value)) await new Promise((r) => out.once('drain', r));
        const now = Date.now();
        if (total && now - lastTick > 200) {
          lastTick = now;
          state.progress = Math.min(1, done / total);
          emit();
        }
      }
    } catch (err) {
      out.destroy();
      await fs.promises.rm(part, { force: true });
      throw err;
    }
    out.end();
    await closed;
    if (total && done !== total) {
      await fs.promises.rm(part, { force: true });
      throw new Error('The update download was cut short.');
    }
    // Newer GitHub releases carry a sha256 digest of every asset - verify it when present.
    const digest = String((asset && asset.digest) || '');
    if (digest.indexOf('sha256:') === 0) {
      const want = digest.slice('sha256:'.length).toLowerCase();
      const got = hash.digest('hex');
      if (want !== got) {
        await fs.promises.rm(part, { force: true });
        throw new Error('The downloaded update failed its checksum.');
      }
    }
    await fs.promises.rm(dest, { force: true });
    await fs.promises.rename(part, dest);
  }

  async function check(force = false) {
    if (!repo) { state.phase = 'off'; emit(); return { ...state }; }
    if (busy || swapping) return { ...state };
    if (!force && (state.phase === 'ready' || state.phase === 'downloading' || state.phase === 'installing')) return { ...state };
    busy = true;
    try {
      state.phase = 'checking';
      state.error = null;
      emit();
      const rel = await fetchLatest();
      if (!rel || !rel.tag_name || rel.draft) { state.phase = 'idle'; state.latest = null; emit(); return { ...state }; }
      const latest = String(rel.tag_name).replace(/^v/i, '');
      if (compareVersions(latest, state.current) <= 0) { state.phase = 'idle'; state.latest = null; emit(); return { ...state }; }

      state.latest = latest;
      state.url = rel.html_url || ('https://github.com/' + repo + '/releases/latest');
      const asset = Array.isArray(rel.assets) ? rel.assets.find((a) => a.name === exeAsset) : null;
      // Only a portable build can replace itself; dev runs (npm run app) just get the release link.
      const canSwap = !!portableTarget();
      state.canInstall = !!(asset && canSwap);
      if (!asset || !canSwap) {
        state.phase = 'available';
        emit();
        return { ...state };
      }

      state.phase = 'downloading';
      state.progress = 0;
      emit();
      const dest = path.join(app.getPath('userData'), 'updates', exeAsset);
      await download(asset.browser_download_url, dest, asset);
      stagedFile = dest;
      state.progress = 1;
      state.phase = 'ready';
      emit();
    } catch (err) {
      state.phase = 'error';
      state.error = err && err.message ? err.message : String(err);
    } finally {
      busy = false;
      emit();
    }
    return { ...state };
  }

  /** Launch the detached swap script. relaunch starts the game again once the file is replaced. */
  function launchSwap(relaunch) {
    const target = portableTarget();
    if (!stagedFile || !target || swapping) return false;
    swapping = true;
    state.phase = 'installing';
    emit();

    const script = path.join(app.getPath('temp'), 'ashen-oath-update-' + Date.now() + '.cmd');
    const lines = [
      '@echo off',
      'setlocal',
      'set "NEW=' + stagedFile + '"',
      'set "TARGET=' + target + '"',
      'for /l %%i in (1,1,90) do (',
      '  move /y "%NEW%" "%TARGET%" >nul 2>&1',
      '  if not errorlevel 1 goto done',
      '  ping -n 2 127.0.0.1 >nul',
      ')',
      'exit /b 1',
      ':done',
      ...(relaunch ? ['start "" "%TARGET%"'] : []),
      '(goto) 2>nul & del /f /q "%~f0" >nul 2>&1',
    ];
    try {
      fs.writeFileSync(script, lines.join('\r\n') + '\r\n', 'ascii');
      spawn('cmd.exe', ['/d', '/c', '"' + script + '"'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      }).unref();
      return true;
    } catch {
      swapping = false;
      state.phase = 'ready';
      emit();
      return false;
    }
  }

  ipcMain.handle('updater:get-state', () => ({ ...state }));
  ipcMain.handle('updater:check', () => { void check(true); return { ...state }; });
  ipcMain.handle('updater:install', (_event, relaunch) => {
    if (state.phase !== 'ready') return { ok: false, error: 'No update is staged.' };
    if (!launchSwap(!!relaunch)) return { ok: false, error: 'This build cannot replace itself.' };
    setTimeout(() => app.quit(), 300); // let the swap script start first
    return { ok: true };
  });
  ipcMain.handle('updater:open-release', () => {
    const url = state.url || (repo ? 'https://github.com/' + repo + '/releases/latest' : null);
    if (url) void shell.openExternal(url);
    return !!url;
  });

  return {
    state: () => ({ ...state }),
    check,
    /** Called once the game window exists: quiet check a few seconds after boot, then every 6 h. */
    start() {
      if (!repo) { emit(); return; }
      // Soon after the window opens, so a new release shows its download on the start-up screen.
      timer = setTimeout(() => { void check(true); }, 800);
      const every = setInterval(() => {
        if (state.phase === 'idle' || state.phase === 'error') void check(true);
      }, 6 * 60 * 60 * 1000);
      if (every.unref) every.unref();
    },
    /** On a normal quit with a staged update: swap silently, no relaunch (next launch is updated). */
    applyOnQuit() {
      if (stagedFile && !swapping && state.phase === 'ready') launchSwap(false);
    },
    stop() {
      if (timer) clearTimeout(timer);
    },
  };
}
