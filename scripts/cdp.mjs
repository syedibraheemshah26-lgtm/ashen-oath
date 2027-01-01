// Minimal Chrome DevTools Protocol driver (no extra dependencies — reuses the `ws` package).
// Used by scripts/smoke.mjs to open the game in headless Chrome, interact with it, and take screenshots.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sweep profile folders / portable-exe unpack folders that earlier runs left in the OS temp dir.
// A crash or a locked file used to leave these behind for good (they are 30-120 MB each, and on this
// box that filled C:). Only folders older than `maxAgeMs` are touched, and anything still in use is skipped.
export function pruneStaleTempDirs({ maxAgeMs = 60 * 60 * 1000, dir = os.tmpdir() } = {}) {
  let removed = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  const now = Date.now();
  for (const name of names) {
    const isProfile = name.startsWith('ashen-smoke-') || name.startsWith('voxgen-');
    if (!isProfile && !/^[A-Za-z0-9]{27}$/.test(name)) continue; // 27-char random names = portable-exe unpack folders
    const full = path.join(dir, name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isDirectory() || now - st.mtimeMs < maxAgeMs) continue;
    if (!isProfile) {
      // Only remove the random-named folders when they really are an unpacked copy of this game.
      try {
        if (!fs.existsSync(path.join(full, 'Ashen Oath.exe')) && !fs.existsSync(path.join(full, 'resources', 'app.asar'))) continue;
      } catch { continue; }
    }
    try { fs.rmSync(full, { recursive: true, force: true, maxRetries: 1 }); removed++; } catch { /* still in use by a live process */ }
  }
  return removed;
}

const DEFAULT_CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

export class Browser {
  constructor({ width = 1440, height = 900, chromePath = DEFAULT_CHROME } = {}) {
    if (!chromePath) throw new Error('No Chrome/Edge executable found. Set CHROME_PATH.');
    this.chromePath = chromePath;
    this.width = width;
    this.height = height;
    this.port = 9300 + Math.floor(Math.random() * 500);
    try { pruneStaleTempDirs(); } catch { /* best effort */ }
    this.userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashen-smoke-'));
    this.proc = null;
  }

  async launch() {
    const headless = process.env.ASHEN_HEADED !== '1';
    const args = [
      ...(headless ? ['--headless=new'] : ['--window-position=30,30']),
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.userDir}`,
      `--window-size=${this.width},${this.height}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      // Keep the game loop, timers and WebSocket feed running at full rate in the hidden test window.
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--mute-audio',
      '--hide-scrollbars',
      '--autoplay-policy=no-user-gesture-required',
      // Software WebGL so the 3D scene renders on machines / sessions without a GPU.
      // ASHEN_ANGLE=default|d3d11|d3d11-warp|gl overrides the backend (probe real GPU availability).
      ...(process.env.ASHEN_ANGLE && process.env.ASHEN_ANGLE !== 'swiftshader'
        ? (process.env.ASHEN_ANGLE === 'default' ? [] : [`--use-angle=${process.env.ASHEN_ANGLE}`])
        : ['--use-angle=swiftshader']),
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      'about:blank',
    ];
    this.proc = spawn(this.chromePath, args, { stdio: 'ignore', windowsHide: true });
    // If this script exits normally, don't leave a headless Chrome behind.
    // (Never call taskkill synchronously: on this machine it can block forever and freeze the runner.)
    this._exitHandler = () => { try { this.proc?.kill(); } catch { /* ignore */ } };
    process.once('exit', this._exitHandler);
    const deadline = Date.now() + 20000;
    let version = null;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/json/version`);
        if (r.ok) { version = await r.json(); break; }
      } catch { /* not ready yet */ }
      await sleep(150);
    }
    if (!version) throw new Error('Chrome did not expose a DevTools endpoint in time.');
    this.browserWs = version.webSocketDebuggerUrl;
  }

  /** Open a new page target and return a connected Page. */
  async newPage(url = 'about:blank') {
    const r = await fetch(`http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    if (!r.ok) throw new Error(`Could not open tab: HTTP ${r.status}`);
    const info = await r.json();
    const page = new Page(info.webSocketDebuggerUrl, info.id, this);
    await page.connect();
    return page;
  }

  async close() {
    if (this._exitHandler) process.removeListener('exit', this._exitHandler);
    const pid = this.proc?.pid;
    if (pid) {
      // Kill the browser process first (fast), then ask Windows to sweep any leftover children
      // (GPU/renderer) in the background — never block on it.
      try { this.proc.kill(); } catch { /* ignore */ }
      if (process.platform === 'win32') {
        try {
          const sweeper = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, detached: true });
          sweeper.unref();
        } catch { /* ignore */ }
      }
    }
    await sleep(400);
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(this.userDir, { recursive: true, force: true, maxRetries: 1 }); break; } catch { await sleep(300); }
    }
  }
}

const KEYS = {
  KeyW: ['w', 87], KeyA: ['a', 65], KeyS: ['s', 83], KeyD: ['d', 68],
  KeyQ: ['q', 81], KeyR: ['r', 82], KeyF: ['f', 70], KeyJ: ['j', 74], KeyK: ['k', 75], KeyM: ['m', 77],
  Enter: ['Enter', 13], Escape: ['Escape', 27], Space: [' ', 32], Tab: ['Tab', 9],
  ShiftLeft: ['Shift', 16], ControlLeft: ['Control', 17],
};

export class Page {
  constructor(wsUrl, targetId, browser) {
    this.wsUrl = wsUrl;
    this.targetId = targetId;
    this.browser = browser;
    this.nextId = 1;
    this.pending = new Map();
    this.logs = [];
    this.exceptions = [];
    this.failedRequests = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) this.onEvent(msg.method, msg.params);
    });
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('Log.enable');
    await this.send('Network.enable');
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: this.browser.width, height: this.browser.height, deviceScaleFactor: 1, mobile: false,
    });
    // Tabs opened through /json/new start in the background, where Chrome throttles
    // requestAnimationFrame to ~1 fps. Make this the foreground tab so the game loop runs.
    await this.send('Page.bringToFront');
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  }

  onEvent(method, params) {
    if (method === 'Runtime.consoleAPICalled') {
      const text = params.args.map((a) => a.value ?? a.description ?? a.type).join(' ');
      this.logs.push({ type: params.type, text });
    } else if (method === 'Runtime.exceptionThrown') {
      const d = params.exceptionDetails;
      const desc = d.exception?.description || d.text || 'exception';
      this.exceptions.push(desc);
    } else if (method === 'Log.entryAdded') {
      const e = params.entry;
      if (e.level === 'error' || e.level === 'warning') this.logs.push({ type: `log:${e.level}`, text: `${e.text}${e.url ? ` (${e.url})` : ''}` });
    } else if (method === 'Network.loadingFailed') {
      if (!params.canceled) this.failedRequests.push(`${params.errorText} ${params.type}`);
    } else if (method === 'Page.javascriptDialogOpening') {
      this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async goto(url, { waitMs = 0 } = {}) {
    const loaded = new Promise((resolve) => {
      const handler = (raw) => {
        let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.method === 'Page.loadEventFired') { this.ws.off('message', handler); resolve(); }
      };
      this.ws.on('message', handler);
    });
    await this.send('Page.navigate', { url });
    await Promise.race([loaded, sleep(15000)]);
    if (waitMs) await sleep(waitMs);
  }

  async setViewport(width, height, { mobile = false } = {}) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await sleep(250);
  }

  /** Evaluate an expression in the page and return the value by value. */
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(`evaluate failed: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  /** Poll an expression until it returns truthy.
   *  Pass { failOn: 'expr' } to bail out early with that expression's (truthy) error text. */
  async waitFor(expression, { timeout = 10000, label = expression, failOn = null } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const ok = await this.eval(expression).catch(() => false);
      if (ok) return ok;
      if (failOn) {
        const bad = await this.eval(failOn).catch(() => false);
        if (bad) throw new Error(`waitFor(${label}) aborted: ${bad}`);
      }
      await sleep(60);
    }
    throw new Error(`waitFor timed out after ${timeout}ms: ${label}`);
  }

  async screenshot(name, { format = 'jpeg', quality = 72, fullPage = false } = {}) {
    const dir = path.resolve('artifacts/smoke');
    fs.mkdirSync(dir, { recursive: true });
    const params = { format, quality };
    if (fullPage) {
      const m = await this.send('Page.getLayoutMetrics');
      params.clip = { x: 0, y: 0, width: m.cssContentSize.width, height: m.cssContentSize.height, scale: 1 };
      params.captureBeyondViewport = true;
    }
    const { data } = await this.send('Page.captureScreenshot', params);
    const file = path.join(dir, `${name}.${format === 'jpeg' ? 'jpg' : format}`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  }

  // ── Input ──────────────────────────────────────────────────────────────────

  async keyDown(code) {
    const [key, vk] = KEYS[code] || [code, 0];
    // Enter goes out as a full keyDown with text so the browser performs the default action
    // (submitting the focused form / activating a focused button); rawKeyDown skips that.
    const enter = code === 'Enter';
    await this.send('Input.dispatchKeyEvent', {
      type: enter ? 'keyDown' : 'rawKeyDown', code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      ...(enter ? { text: '\r', unmodifiedText: '\r' } : {}),
    });
  }

  async keyUp(code) {
    const [key, vk] = KEYS[code] || [code, 0];
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }

  async press(code, { holdMs = 45 } = {}) {
    await this.keyDown(code);
    await sleep(holdMs);
    await this.keyUp(code);
  }

  async typeText(text) {
    await this.send('Input.insertText', { text });
  }

  /** Real (trusted) mouse click at viewport coordinates. */
  async clickAt(x, y, { button = 'left', clickCount = 1, modifiers = 0 } = {}) {
    const buttons = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount, modifiers });
    await sleep(30);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount, modifiers });
  }

  async mouseDown(x, y, button = 'left') {
    const buttons = button === 'right' ? 2 : 1;
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 1 });
  }

  async mouseUp(x, y, button = 'left') {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 });
  }

  async mouseMove(x, y, buttons = 0) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons });
  }

  /** Scroll a DOM element to the center of the viewport (for clicking below-the-fold buttons). */
  async centerOn(selector) {
    return this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
  }

  /** Trusted click on the center of the first element matching `selector`. */
  async click(selector) {
    const c = await this.centerOn(selector);
    if (!c) throw new Error(`click: no element for ${selector}`);
    await sleep(80);
    await this.clickAt(c.x, c.y);
    return c;
  }
}
