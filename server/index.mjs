import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { GameServer, TICK_RATE } from './game.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 5173);
const HOST = process.env.HOST || '0.0.0.0';
const DEV = process.argv.includes('--dev');
const TEST = process.argv.includes('--test') || process.env.ASHEN_TEST === '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};

const game = new GameServer();
let vite = null;

async function serveStatic(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/' || pathname === '') pathname = '/index.html';

    let filePath = path.normalize(path.join(DIST, pathname));
    if (!filePath.startsWith(DIST)) {
      res.writeHead(403).end('Forbidden');
      return;
    }

    let stat = null;
    try { stat = await fsp.stat(filePath); } catch {}
    if (!stat || stat.isDirectory()) {
      // SPA fallback for extension-less paths
      if (!path.extname(pathname)) {
        filePath = path.join(DIST, 'index.html');
        try { stat = await fsp.stat(filePath); } catch { stat = null; }
      }
    }
    if (!stat) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[static]', err);
    res.writeHead(500).end('Internal server error');
  }
}

const CORS = {
  // The LAN join panel on another player's machine polls /api/health and /api/lobby cross-origin.
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/health' || url.pathname === '/api/lobby') {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
  }
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS });
    res.end(JSON.stringify({
      ok: true, name: 'Ashen Oath', tickRate: TICK_RATE, dev: DEV, test: TEST,
      rooms: ['ffa', 'duel', 'ffa-wait', 'duel-wait', 'training'],
      lan: localAddresses().map((ip) => `http://${ip}:${PORT}`),
    }));
    return;
  }
  if (url.pathname === '/api/lobby') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS });
    res.end(JSON.stringify(game.lobbyInfo()));
    return;
  }
  if (vite) {
    vite.middlewares(req, res, (err) => {
      if (err) {
        console.error('[vite]', err);
        res.writeHead(500).end('Dev server error');
      } else {
        res.writeHead(404).end('Not found');
      }
    });
  } else {
    await serveStatic(req, res);
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
game.attach(wss);

httpServer.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
  if (pathname === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  }
  // Anything else (Vite HMR) is handled by Vite's own upgrade listener.
});

if (DEV) {
  const { createServer } = await import('vite');
  vite = await createServer({
    root: ROOT,
    appType: 'spa',
    server: {
      middlewareMode: true,
      hmr: { server: httpServer },
      allowedHosts: true,
    },
  });
}

function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

// The host machine is also running the game client (often with a heavy browser in the background),
// so the simulation timer can end up scheduled behind rendering work and the 30 Hz tick stretches.
// Ask for above-normal process priority so ticks stay on time while the host plays. Best-effort:
// ignored where the OS does not allow it, and overridable with ASHEN_PRIORITY=normal.
if ((process.env.ASHEN_PRIORITY || '').toLowerCase() !== 'normal') {
  try {
    os.setPriority(0, os.constants.priority.PRIORITY_ABOVE_NORMAL);
  } catch {
    /* default scheduling priority */
  }
}

httpServer.listen(PORT, HOST, () => {
  console.log('');
  console.log('  ⚔  ASHEN OATH — Blade of the Falling Moon');
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const ip of localAddresses()) console.log(`  LAN:     http://${ip}:${PORT}`);
  console.log(`  Mode:    ${DEV ? 'development (Vite HMR)' : 'production (built files)'}${TEST ? ' · test hooks ON' : ''}`);
  console.log('  LAN play: everyone opens the LAN address above, then picks a mode.');
  console.log('');
});

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Set PORT=5174 and try again.`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

function shutdown() {
  console.log('\nShutting down…');
  game.stop();
  if (game.heartbeat) clearInterval(game.heartbeat);
  try { wss.close(); } catch {}
  try { httpServer.close(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
