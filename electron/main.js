// Ashen Oath — desktop shell.
//
// Electron's main process hosts the existing Node game server in-process (same origin as the
// page, so /api, /ws and LAN play work exactly as they do in a browser window) and then opens the
// built game in a chromeless window. Neighbours on the LAN can still join through the printed URL.
import { app, BrowserWindow, Menu, dialog, powerSaveBlocker } from 'electron';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createUpdater } from './updater.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PREFERRED_PORT = Number(process.env.ASHEN_PORT || 5173);
const HOST = process.env.ASHEN_HOST || '0.0.0.0';
const TITLE = 'Ashen Oath';

let mainWindow = null;
let serverPort = 0;
let sleepBlocker = null;
let updater = null;

// Keep the simulation and renderer running at full speed even if the window is covered.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// This machine renders WebGL in software (WARP). With vsync on, rAF callbacks are quantised to
// 60 Hz slots, so a frame that takes ~20 ms waits for a 33 ms slot. Letting frames run free keeps
// input/camera stepping at the pace the software renderer can actually sustain.
app.commandLine.appendSwitch('disable-gpu-vsync');
app.commandLine.appendSwitch('disable-frame-rate-limit');
app.setAppUserModelId('com.ashenoath.game');
app.setName(TITLE);

function canListen(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, HOST);
  });
}

async function pickPort() {
  for (let port = PREFERRED_PORT; port < PREFERRED_PORT + 20; port++) {
    if (await canListen(port)) return port;
  }
  return 0;
}

async function waitForServer(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return await res.json();
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function startServer() {
  const port = await pickPort();
  if (!port) throw new Error('No free port found between ' + PREFERRED_PORT + ' and ' + (PREFERRED_PORT + 19) + '.');
  serverPort = port;
  process.env.PORT = String(port);
  process.env.HOST = HOST;
  // The server reads PORT/HOST at module load, so it must be imported after they are set.
  await import(pathToFileURL(path.join(APP_ROOT, 'server', 'index.mjs')).href);
  const health = await waitForServer(port);
  if (!health) throw new Error('The local game server did not answer on port ' + port + '.');
  return health;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#060608',
    title: TITLE,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(APP_ROOT, 'electron', 'preload.cjs'),
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);

  // Links that try to leave the game (if any ever appear) open in the system browser instead.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      if (new URL(url).port !== String(serverPort)) event.preventDefault();
    } catch { event.preventDefault(); }
  });

  // F11 toggles borderless fullscreen; F12 toggles devtools for troubleshooting.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
      event.preventDefault();
    } else if (input.key === 'F12') {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  // ASHEN_DEBUG=1 adds ?debug=1, which exposes the game objects on window.__ashen for profiling.
  const debugQuery = process.env.ASHEN_DEBUG === '1' ? '?debug=1' : '';
  mainWindow.loadURL(`http://127.0.0.1:${serverPort}/${debugQuery}`);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      await startServer();
    } catch (err) {
      dialog.showErrorBox(TITLE, 'The game could not start its local server.\n\n' + (err && err.message ? err.message : String(err)));
      app.exit(1);
      return;
    }
    try { sleepBlocker = powerSaveBlocker.start('prevent-display-sleep'); } catch { /* optional */ }
    // Self-update: watches release.config.json -> githubRepo and stages a newer portable exe.
    try {
      updater = createUpdater();
      updater.start();
    } catch { updater = null; }
    createWindow();
  }).catch((err) => {
    dialog.showErrorBox(TITLE, String(err && err.stack ? err.stack : err));
    app.exit(1);
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    // A staged update is swapped in silently on a normal quit; the next launch is the new version.
    if (updater) { try { updater.applyOnQuit(); } catch { /* never block quitting */ } }
    if (sleepBlocker !== null) {
      try { powerSaveBlocker.stop(sleepBlocker); } catch { /* ignore */ }
      sleepBlocker = null;
    }
  });
}
