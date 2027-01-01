import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { normalizeMap, type MapId } from './maps';

export { MAP_IDS, MAP_INFO, normalizeMap, mapName } from './maps';
export type { MapId } from './maps';

export const ARENA_RADIUS = 21.5;
export const OBSTACLE_POSITIONS = [
  { x: -8.5, z: -8.5 },
  { x: 8.5, z: -8.5 },
  { x: -8.5, z: 8.5 },
  { x: 8.5, z: 8.5 },
];

/** A voxel box: centre x,y,z, size sx,sy,sz, optional euler rotation. */
type Vox = [number, number, number, number, number, number, number?, number?, number?];

/** Merge many boxes into one draw call — the whole arena is built from these blocks. */
function voxelMesh(boxes: Vox[], mat: THREE.Material, cast = true): THREE.Mesh {
  const geos = boxes.map(([x, y, z, sx, sy, sz, rx = 0, ry = 0, rz = 0]) => {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    if (rx || ry || rz) g.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz)));
    g.translate(x, y, z);
    return g;
  });
  const merged = mergeGeometries(geos, false)!;
  for (const g of geos) g.dispose();
  const m = new THREE.Mesh(merged, mat);
  m.castShadow = cast;
  return m;
}

// ── textures ─────────────────────────────────────────────────────────────────

function canvasTexture(w: number, h: number, draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  draw(ctx, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Crisp, unfiltered canvas texture — every pixel stays a square. */
function pixelTexture(w: number, h: number, draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void) {
  const tex = canvasTexture(w, h, draw);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  return tex;
}

function makeGlowTexture() {
  return canvasTexture(64, 64, (ctx, w, h) => {
    const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.25, 'rgba(255,255,255,0.55)');
    g.addColorStop(0.55, 'rgba(255,255,255,0.14)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  });
}

function makePetalTexture() {
  return pixelTexture(16, 16, (ctx) => {
    ctx.clearRect(0, 0, 16, 16);
    // a blocky five-pixel petal: notch at the top, pointed at the bottom
    const rows = [
      '....##....',
      '...####...',
      '..#.##.#..',
      '..######..',
      '..######..',
      '...####...',
      '...####...',
      '....##....',
    ];
    for (let y = 0; y < rows.length; y++) {
      for (let x = 0; x < rows[y].length; x++) {
        if (rows[y][x] !== '#') continue;
        ctx.fillStyle = y < 2 ? '#fff0f6' : y < 5 ? '#ffb7d4' : '#f082b0';
        ctx.fillRect(x + 2, y + 4, 1, 1);
      }
    }
  });
}

/** Little square "pixels" scattered over the floor for wear and colour noise. */
function speckle(ctx: CanvasRenderingContext2D, w: number, h: number, n: number, cell: number, colors: string[], a0: number, a1: number, rMax = 0.5) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * w * rMax;
    ctx.globalAlpha = a0 + Math.random() * (a1 - a0);
    ctx.fillStyle = colors[(Math.random() * colors.length) | 0];
    ctx.fillRect(Math.round((w / 2 + Math.cos(a) * r) / cell) * cell, Math.round((h / 2 + Math.sin(a) * r) / cell) * cell, cell, cell);
  }
  ctx.globalAlpha = 1;
}

function drawPixelDisc(ctx: CanvasRenderingContext2D, w: number, h: number, palette: string[], craters: number, craterColor: string, stripes = false) {
  ctx.clearRect(0, 0, w, h);
  const c = w / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x + 0.5 - c) / c, dy = (y + 0.5 - c) / c;
      const d = dx * dx + dy * dy;
      if (d > 0.96) continue;
      let col = palette[(Math.floor(((dx * 0.7 + dy * 0.7) * 0.5 + 0.5) * palette.length)) % palette.length];
      if (stripes && dy > 0 && Math.floor((dy + 1) * 5) % 2 === 0) col = palette[palette.length - 1];
      ctx.fillStyle = col;
      ctx.fillRect(x, y, 1, 1);
    }
  }
  // blocky craters
  let s = 7 + Math.floor(c * 0.13);
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  for (let i = 0; i < craters; i++) {
    const a = rnd() * Math.PI * 2, rr = Math.sqrt(rnd()) * c * 0.62;
    const cx = Math.round((c + Math.cos(a) * rr) / 3) * 3, cy = Math.round((c + Math.sin(a) * rr) / 3) * 3;
    const sz = 3 + Math.floor(rnd() * 3) * 2;
    ctx.fillStyle = craterColor;
    ctx.fillRect(cx - sz / 2, cy - sz / 2 + 2, sz, sz);
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.fillRect(cx - sz / 2, cy - sz / 2, sz, 2);
  }
}

// ── floor textures (all pixel canvases, 256px over the 54m disc) ─────────────

function floorCourtyard() {
  return pixelTexture(256, 256, (ctx, w, h) => {
    const c = w / 2, R = w / 2 / 27;
    ctx.fillStyle = '#0f121c'; ctx.fillRect(0, 0, w, h);
    // blocky radial shading in 4px cells
    for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
      const d = Math.hypot(x + 2 - c, y + 2 - c) / (w * 0.5);
      const v = Math.max(0, 1 - d * 1.25) * 0.5 + Math.random() * 0.06;
      const r = Math.round(22 + v * 46), g = Math.round(26 + v * 48), b = Math.round(40 + v * 58);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(x, y, 4, 4);
    }
    // concentric stone courses
    const bands = [6.5, 11.5, 16.5, 21.5, 24.5, 27];
    ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = 2;
    for (const b of bands) { ctx.beginPath(); ctx.arc(c, c, b * R, 0, Math.PI * 2); ctx.stroke(); }
    // tile joints
    ctx.strokeStyle = 'rgba(0,0,0,0.38)'; ctx.lineWidth = 1;
    for (let b = 0; b < bands.length - 1; b++) {
      const n = Math.round((bands[b] + 2) * 4.5);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + (b % 2 ? Math.PI / n : 0);
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a) * bands[b] * R, c + Math.sin(a) * bands[b] * R);
        ctx.lineTo(c + Math.cos(a) * bands[b + 1] * R, c + Math.sin(a) * bands[b + 1] * R);
        ctx.stroke();
      }
    }
    // gold inlay rings (chunky)
    const ring = (r: number, width: number, color: string, dash?: number[]) => {
      ctx.save(); ctx.beginPath(); ctx.arc(c, c, r * R, 0, Math.PI * 2);
      ctx.strokeStyle = color; ctx.lineWidth = width; if (dash) ctx.setLineDash(dash); ctx.stroke(); ctx.restore();
    };
    ring(21.5, 5, '#d8a352');
    ring(21.0, 1.5, 'rgba(236,189,112,0.5)');
    ring(17.2, 2, 'rgba(236,189,112,0.35)', [12, 8]);
    ring(12.2, 2, 'rgba(236,189,112,0.4)');
    ring(7.3, 5, '#c99548');
    ring(6.6, 1.5, 'rgba(236,189,112,0.4)');
    ring(24.6, 2, 'rgba(236,189,112,0.3)', [4, 8]);
    // radial inlay spokes
    ctx.strokeStyle = 'rgba(236,189,112,0.3)'; ctx.lineWidth = 2;
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * 7.6 * R, c + Math.sin(a) * 7.6 * R);
      ctx.lineTo(c + Math.cos(a) * 12 * R, c + Math.sin(a) * 12 * R);
      ctx.moveTo(c + Math.cos(a + 0.26) * 12.4 * R, c + Math.sin(a + 0.26) * 12.4 * R);
      ctx.lineTo(c + Math.cos(a + 0.26) * 17 * R, c + Math.sin(a + 0.26) * 17 * R);
      ctx.stroke();
    }
    // central blossom sigil
    ctx.save(); ctx.translate(c, c);
    ctx.lineWidth = 4;
    for (let i = 0; i < 5; i++) {
      ctx.save(); ctx.rotate((i / 5) * Math.PI * 2 - Math.PI / 2);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(-2.2 * R, -1.3 * R, -1.3 * R, -4.3 * R, 0, -5.6 * R);
      ctx.bezierCurveTo(1.3 * R, -4.3 * R, 2.2 * R, -1.3 * R, 0, 0);
      ctx.closePath();
      ctx.fillStyle = 'rgba(240,199,124,0.16)'; ctx.fill();
      ctx.strokeStyle = 'rgba(240,199,124,0.75)'; ctx.stroke();
      ctx.restore();
    }
    ctx.beginPath(); ctx.arc(0, 0, 0.95 * R, 0, Math.PI * 2);
    ctx.fillStyle = '#0c0f18'; ctx.fill();
    ctx.strokeStyle = 'rgba(244,206,136,0.9)'; ctx.lineWidth = 4; ctx.stroke();
    ctx.restore();
    // cracks + scattered petals
    ctx.strokeStyle = 'rgba(0,0,0,0.4)';
    for (let i = 0; i < 18; i++) {
      let x = Math.round((c + (Math.random() - 0.5) * w * 0.85) / 4) * 4, y = Math.round((c + (Math.random() - 0.5) * h * 0.85) / 4) * 4;
      ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x, y);
      for (let k = 0; k < 4; k++) { x += Math.round((Math.random() - 0.5) * 9) * 4; y += Math.round((Math.random() - 0.5) * 9) * 4; ctx.lineTo(x, y); }
      ctx.stroke();
    }
    speckle(ctx, w, h, 140, 2, ['#e2789c', '#f0a0bc', '#c85a86'], 0.3, 0.6, 0.42);
    // darken rim
    speckle(ctx, w, h, 500, 4, ['#05060c'], 0.15, 0.4, 0.5);
  });
}

function floorShrine() {
  return pixelTexture(256, 256, (ctx, w, h) => {
    const c = w / 2, R = w / 2 / 27;
    ctx.fillStyle = '#1c2a1c'; ctx.fillRect(0, 0, w, h);
    // mossy earth in 4px cells
    for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
      const d = Math.hypot(x + 2 - c, y + 2 - c) / (w * 0.5);
      if (d > 0.94) continue;
      const n = Math.random();
      const base = 1 - d * 0.55;
      const g = n < 0.45 ? [36, 62, 34] : n < 0.75 ? [46, 72, 40] : n < 0.9 ? [58, 48, 32] : [28, 48, 30];
      ctx.fillStyle = `rgb(${Math.round(g[0] * base)},${Math.round(g[1] * base)},${Math.round(g[2] * base)})`;
      ctx.fillRect(x, y, 4, 4);
    }
    // pale stepping-stone ring + inner sparring circle
    ctx.strokeStyle = '#6e6a5c'; ctx.lineWidth = 7;
    ctx.beginPath(); ctx.arc(c, c, 21.5 * R, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = 'rgba(20,24,18,0.8)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(c, c, 22.2 * R, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.arc(c, c, 20.8 * R, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = '#585446';
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      const x = c + Math.cos(a) * 21.5 * R, y = c + Math.sin(a) * 21.5 * R;
      ctx.fillRect(Math.round(x / 4) * 4 - 1, Math.round(y / 4) * 4, 2, 2);
    }
    // worn dirt sparring patch in the middle
    for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
      const d = Math.hypot(x + 2 - c, y + 2 - c) / (w * 0.5) / 0.42;
      if (d > 1) continue;
      if (Math.random() < (1 - d) * 0.85) {
        ctx.fillStyle = Math.random() < 0.5 ? '#4e3f2c' : '#433627';
        ctx.fillRect(x, y, 4, 4);
      }
    }
    speckle(ctx, w, h, 160, 2, ['#7aa04a', '#96b85a', '#5a8a3c', '#d8c070'], 0.35, 0.7, 0.46);
    speckle(ctx, w, h, 420, 4, ['#0c140e'], 0.12, 0.3, 0.5);
  });
}

function floorSunset() {
  return pixelTexture(256, 256, (ctx, w, h) => {
    const c = w / 2, R = w / 2 / 27;
    ctx.fillStyle = '#8a6a4c'; ctx.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
      const d = Math.hypot(x + 2 - c, y + 2 - c) / (w * 0.5);
      if (d > 0.94) continue;
      const n = Math.random();
      const g = n < 0.5 ? [156, 118, 82] : n < 0.8 ? [140, 104, 72] : [172, 132, 92];
      const sh = 1 - d * 0.25;
      ctx.fillStyle = `rgb(${Math.round(g[0] * sh)},${Math.round(g[1] * sh)},${Math.round(g[2] * sh)})`;
      ctx.fillRect(x, y, 4, 4);
    }
    // wooden deck ring: radial planks between r 15 and 26
    for (let i = 0; i < 48; i++) {
      const a0 = (i / 48) * Math.PI * 2, a1 = ((i + 0.94) / 48) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(c, c, 26 * R, a0, a1); ctx.arc(c, c, 15 * R, a1, a0, true); ctx.closePath();
      const t = Math.random();
      ctx.fillStyle = t < 0.33 ? '#6a4a34' : t < 0.66 ? '#5c3f2c' : '#765238';
      ctx.fill();
      ctx.strokeStyle = 'rgba(20,10,8,0.7)'; ctx.lineWidth = 2; ctx.stroke();
    }
    ctx.strokeStyle = '#3a281c'; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(c, c, 15 * R, 0, Math.PI * 2); ctx.stroke();
    // wet sand edge with foam blocks
    for (let i = 0; i < 90; i++) {
      const a = Math.random() * Math.PI * 2, rr = (26.1 + Math.random() * 0.75) * R;
      ctx.fillStyle = Math.random() < 0.6 ? 'rgba(240,230,220,0.8)' : 'rgba(60,90,120,0.8)';
      ctx.fillRect(Math.round((c + Math.cos(a) * rr) / 4) * 4, Math.round((c + Math.sin(a) * rr) / 4) * 4, 4, 4);
    }
    speckle(ctx, w, h, 90, 2, ['#e8c090', '#c89868', '#fff0d8'], 0.4, 0.7, 0.24);
  });
}

function floorBlossom() {
  return pixelTexture(256, 256, (ctx, w, h) => {
    const c = w / 2, R = w / 2 / 27;
    for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
      const d = Math.hypot(x + 2 - c, y + 2 - c) / (w * 0.5);
      const n = Math.random();
      const g = n < 0.4 ? [74, 122, 62] : n < 0.72 ? [86, 138, 70] : n < 0.9 ? [64, 108, 56] : [104, 150, 80];
      const sh = 1 - Math.max(0, d - 0.55) * 0.6;
      ctx.fillStyle = `rgb(${Math.round(g[0] * sh)},${Math.round(g[1] * sh)},${Math.round(g[2] * sh)})`;
      ctx.fillRect(x, y, 4, 4);
    }
    // trodden earth ring where the duels happen + pale stone boundary
    ctx.strokeStyle = '#8a7a52'; ctx.lineWidth = 9;
    ctx.beginPath(); ctx.arc(c, c, 21.5 * R, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = 'rgba(230,220,190,0.65)'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(c, c, 21.5 * R, 0, Math.PI * 2); ctx.stroke();
    // scattered grass tufts & flowers (little pixel sprites)
    for (let i = 0; i < 260; i++) {
      const a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * 20.6 * R;
      const x = Math.round((c + Math.cos(a) * rr) / 2) * 2, y = Math.round((c + Math.sin(a) * rr) / 2) * 2;
      const t = Math.random();
      if (t < 0.55) { ctx.fillStyle = '#5a9a48'; ctx.fillRect(x, y, 2, 4); ctx.fillRect(x + 2, y + 2, 2, 2); }
      else if (t < 0.8) { ctx.fillStyle = ['#ffe6f2', '#ffb0d0', '#fff4c0'][i % 3]; ctx.fillRect(x, y, 2, 2); ctx.fillRect(x + 2, y + 2, 2, 2); }
      else { ctx.fillStyle = '#b8c470'; ctx.fillRect(x, y, 4, 2); }
    }
    // drifts of fallen petals
    speckle(ctx, w, h, 520, 2, ['#ffd0e2', '#ffa8c8', '#f48ab4', '#fff0f6'], 0.55, 0.95, 0.5);
  });
}

function floorDojo() {
  return pixelTexture(256, 256, (ctx, w, h) => {
    const c = w / 2, R = w / 2 / 27;
    ctx.fillStyle = '#3a2416'; ctx.fillRect(0, 0, w, h);
    // plank rows
    for (let y = 0; y < h; y += 16) {
      const tone = ['#5a3a22', '#4e3220', '#644026', '#553620', '#6a4428'][(y / 16) % 5];
      ctx.fillStyle = tone; ctx.fillRect(0, y + 1, w, 14);
      ctx.fillStyle = 'rgba(14,8,4,0.85)'; ctx.fillRect(0, y, w, 2);
      // staggered end joints
      const off = (y * 37) % w;
      ctx.fillStyle = 'rgba(14,8,4,0.75)';
      for (let x = off; x < w; x += 64) ctx.fillRect(x, y, 2, 16);
      // grain flecks
      ctx.fillStyle = 'rgba(255,200,150,0.05)';
      for (let k = 0; k < 4; k++) ctx.fillRect(Math.round(Math.random() * w), y + 3 + Math.round(Math.random() * 9), 8 + Math.round(Math.random() * 10), 1);
    }
    // dark lacquer border ring + central tatami square with gold trim
    ctx.strokeStyle = '#22140c'; ctx.lineWidth = 9;
    ctx.beginPath(); ctx.arc(c, c, 25.6 * R, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = '#8a8450';
    ctx.fillRect(c - 5.2 * R, c - 5.2 * R, 10.4 * R, 10.4 * R);
    for (let y = c - 5.2 * R; y < c + 5.2 * R; y += 4) for (let x = c - 5.2 * R; x < c + 5.2 * R; x += 4) {
      ctx.fillStyle = Math.random() < 0.5 ? 'rgba(160,154,92,0.5)' : 'rgba(110,104,58,0.5)';
      ctx.fillRect(x, y, 4, 4);
    }
    ctx.strokeStyle = '#d8a85a'; ctx.lineWidth = 4;
    ctx.strokeRect(c - 5.2 * R, c - 5.2 * R, 10.4 * R, 10.4 * R);
    // combat circle in the middle of the tatami
    ctx.strokeStyle = 'rgba(40,24,12,0.8)'; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(c, c, 4.6 * R, 0, Math.PI * 2); ctx.stroke();
    speckle(ctx, w, h, 300, 4, ['#1e120a'], 0.08, 0.25, 0.5);
  });
}

function shojiTexture() {
  const tex = pixelTexture(64, 64, (ctx, w, h) => {
    ctx.fillStyle = '#e8d8b8'; ctx.fillRect(0, 0, w, h);
    // paper panels with subtle shading blocks
    for (let y = 0; y < h; y += 8) for (let x = 0; x < w; x += 8) {
      ctx.fillStyle = Math.random() < 0.5 ? 'rgba(255,245,220,0.35)' : 'rgba(190,160,120,0.25)';
      ctx.fillRect(x, y, 8, 8);
    }
    // timber lattice
    ctx.fillStyle = '#3a2414';
    for (let x = 0; x <= w; x += 16) ctx.fillRect(x - 2, 0, 4, h);
    for (let y = 0; y <= h; y += 21) ctx.fillRect(0, y - 2, w, 4);
    ctx.fillStyle = '#24150c'; ctx.fillRect(0, 0, w, 6); ctx.fillRect(0, h - 8, w, 8);
  });
  tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 2);
  return tex;
}

// ── themes ───────────────────────────────────────────────────────────────────

interface Theme {
  fog: number; fogDensity: number; bg: number;
  skyTop: number; skyMid: number; skyBottom: number;
  hemiSky: number; hemiGround: number; hemiInt: number;
  ambient: number; ambientInt: number;
  keyColor: number; keyInt: number; keyPos: [number, number, number];
  rimColor: number; rimInt: number; rimPos: [number, number, number];
  exposure: number; boundary: number; outer: number;
  stars: number; camMaxRadius: number;
  glow: number; flameLight: number; fogGlow: boolean;
}

const THEMES: Record<MapId, Theme> = {
  courtyard: {
    fog: 0x0a0d1c, fogDensity: 0.0125, bg: 0x060812,
    skyTop: 0x03040d, skyMid: 0x15152e, skyBottom: 0x3a2038,
    hemiSky: 0x7d8bd8, hemiGround: 0x1a1218, hemiInt: 0.85,
    ambient: 0x343958, ambientInt: 0.55,
    keyColor: 0xa9baff, keyInt: 2.3, keyPos: [-18, 30, -26],
    rimColor: 0xff9a62, rimInt: 0.75, rimPos: [20, 10, 24],
    exposure: 1.08, boundary: 0xffc36b, outer: 0x6f7bd8,
    stars: 900, camMaxRadius: 0,
    glow: 0xffa64a, flameLight: 0xff7f38, fogGlow: false,
  },
  shrine: {
    fog: 0x0a1a1e, fogDensity: 0.014, bg: 0x050e12,
    skyTop: 0x03101c, skyMid: 0x0c2836, skyBottom: 0x1d4038,
    hemiSky: 0x7fb2c8, hemiGround: 0x142018, hemiInt: 0.8,
    ambient: 0x2a4640, ambientInt: 0.55,
    keyColor: 0xc2e2ff, keyInt: 2.1, keyPos: [-14, 34, -18],
    rimColor: 0xffb066, rimInt: 0.9, rimPos: [18, 9, 22],
    exposure: 1.06, boundary: 0x9be8b0, outer: 0x5a9a8a,
    stars: 520, camMaxRadius: 0,
    glow: 0xffb45c, flameLight: 0xff8a3c, fogGlow: false,
  },
  sunset: {
    fog: 0x3a1c2c, fogDensity: 0.0085, bg: 0x2a1220,
    skyTop: 0x1b1036, skyMid: 0x7a2e4a, skyBottom: 0xff9a4a,
    hemiSky: 0xffb27a, hemiGround: 0x2a1a2e, hemiInt: 0.8,
    ambient: 0x4a2a44, ambientInt: 0.45,
    keyColor: 0xffb070, keyInt: 2.5, keyPos: [-10, 16, -30],
    rimColor: 0x7a6aff, rimInt: 0.75, rimPos: [18, 12, 22],
    exposure: 1.1, boundary: 0xffd08a, outer: 0xff7a4a,
    stars: 140, camMaxRadius: 0,
    glow: 0xffb060, flameLight: 0xff7f38, fogGlow: false,
  },
  blossom: {
    fog: 0xf0bcd4, fogDensity: 0.0055, bg: 0xeab8d0,
    skyTop: 0x5a8fd8, skyMid: 0xf0a8c0, skyBottom: 0xffe4ee,
    hemiSky: 0xfff2f8, hemiGround: 0x4a5a3a, hemiInt: 1.0,
    ambient: 0x8a7a90, ambientInt: 0.45,
    keyColor: 0xfff2dc, keyInt: 2.1, keyPos: [-14, 30, 12],
    rimColor: 0xffd0a0, rimInt: 0.55, rimPos: [16, 8, -20],
    exposure: 1.0, boundary: 0xff8fc0, outer: 0xffd0e2,
    stars: 0, camMaxRadius: 0,
    glow: 0xffc0d8, flameLight: 0xff9a58, fogGlow: true,
  },
  dojo: {
    fog: 0x140d0a, fogDensity: 0.016, bg: 0x120c0a,
    skyTop: 0x120c0a, skyMid: 0x1a1210, skyBottom: 0x120c0a,
    hemiSky: 0xffd9b0, hemiGround: 0x2a1a14, hemiInt: 0.6,
    ambient: 0x6a4a3a, ambientInt: 0.5,
    keyColor: 0xffc890, keyInt: 1.7, keyPos: [-10, 22, 8],
    rimColor: 0xff8a50, rimInt: 0.65, rimPos: [16, 8, -18],
    exposure: 1.05, boundary: 0xffb86b, outer: 0xff8a4a,
    stars: 0, camMaxRadius: 25.0,
    glow: 0xffb060, flameLight: 0xff8a40, fogGlow: true,
  },
};

export interface ArenaHandle {
  update(dt: number, time: number): void;
  group: THREE.Group;
  dispose(): void;
  /** Player camera x/z clamp radius around the origin (0 = no clamp). */
  camMaxRadius: number;
  /** Post-processing exposure for this map. */
  exposure: number;
}

export interface ArenaOptions {
  /** Low-spec path (software rendering / `?lite=1`): no shadow pass, no extra point lights, fewer particles. */
  lite?: boolean;
  /** Potato tier (lite + auto-tune at its last steps): unlit basic materials, no fog-costly extras. Implies lite. */
  potato?: boolean;
  mapId?: MapId;
}

export function createArena(scene: THREE.Scene, opts: ArenaOptions = {}): ArenaHandle {
  const potato = !!opts.potato;
  const lite = !!opts.lite || potato;
  const mapId = normalizeMap(opts.mapId);
  const theme = THEMES[mapId];
  const group = new THREE.Group();
  scene.add(group);

  scene.fog = new THREE.FogExp2(theme.fog, theme.fogDensity);
  scene.background = new THREE.Color(theme.bg);

  const updaters: ((dt: number, time: number) => void)[] = [];
  const glowTex = makeGlowTexture();
  const petalTex = makePetalTexture();

  // Lite path: PBR materials cost far more per vertex/pixel on a software rasteriser than
  // Lambert, so every standard material in the map is built through this helper.
  const std = (p: THREE.MeshStandardMaterialParameters): THREE.Material => {
    if (potato) {
      // Potato tier: unlit basic materials (colour / map / vertex colours × fog only — no light loop
      // per pixel or vertex). emissive is folded into the base colour so torches/paper still glow.
      const { roughness: _r, metalness: _m, emissive, emissiveIntensity: _ei, ...rest } = p;
      const color = new THREE.Color(rest.color ?? 0xffffff);
      if (emissive !== undefined) color.add(new THREE.Color(emissive));
      return new THREE.MeshBasicMaterial({ ...rest, color });
    }
    if (!lite) return new THREE.MeshStandardMaterial(p);
    const { roughness: _roughness, metalness: _metalness, ...rest } = p;
    return new THREE.MeshLambertMaterial(rest);
  };

  // Additive glow sprites: drawn as individual THREE.Sprites on full quality, but collected and
  // drawn as ONE batched Points object on lite (25+ glow quads → a single draw call).
  type GlowEntry = { x: number; y: number; z: number; size: number; color: number; opacity: number };
  const glows: GlowEntry[] = [];
  function addGlowSprite(parent: THREE.Object3D, x: number, y: number, z: number, size: number, color: number, opacity: number, fog = true) {
    if (lite) {
      parent.updateWorldMatrix(true, false);
      const p = new THREE.Vector3(x, y, z).applyMatrix4(parent.matrixWorld);
      glows.push({ x: p.x, y: p.y, z: p.z, size, color, opacity });
      return;
    }
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, fog }));
    s.position.set(x, y, z);
    s.scale.set(size, size, 1);
    parent.add(s);
  }

  // ── sky dome (stepped colour bands) ──
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      top: { value: new THREE.Color(theme.skyTop) },
      mid: { value: new THREE.Color(theme.skyMid) },
      bottom: { value: new THREE.Color(theme.skyBottom) },
    },
    vertexShader: `varying vec3 vPos; void main(){ vPos = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      uniform vec3 top; uniform vec3 mid; uniform vec3 bottom; varying vec3 vPos;
      void main(){
        float h = clamp(vPos.y * 1.15 + 0.12, 0.0, 1.0);
        float q = (floor(h * 14.0) + 0.5) / 14.0;
        vec3 c = mix(bottom, mid, smoothstep(0.0, 0.32, q));
        c = mix(c, top, smoothstep(0.28, 0.9, q));
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(230, 24, 14), skyMat);
  sky.frustumCulled = false;
  group.add(sky);

  // ── stars ──
  let stars: THREE.Points | null = null;
  if (theme.stars > 0 && !potato) {
    const starGeo = new THREE.BufferGeometry();
    const starPos: number[] = [];
    const starCol: number[] = [];
    for (let i = 0; i < theme.stars; i++) {
      const a = Math.random() * Math.PI * 2;
      const e = Math.asin(0.06 + Math.random() * 0.94);
      const r = 210;
      starPos.push(Math.cos(a) * Math.cos(e) * r, Math.sin(e) * r, Math.sin(a) * Math.cos(e) * r);
      const b = 0.5 + Math.random() * 0.5;
      starCol.push(b, b * (0.92 + Math.random() * 0.08), b * (0.9 + Math.random() * 0.1));
    }
    starGeo.setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3));
    starGeo.setAttribute('color', new THREE.Float32BufferAttribute(starCol, 3));
    stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ size: 1.1, sizeAttenuation: true, vertexColors: true, transparent: true, opacity: 0.88, depthWrite: false, fog: false }));
    stars.frustumCulled = false;
    group.add(stars);
    const starMat = stars.material as THREE.PointsMaterial;
    updaters.push((_dt, time) => { starMat.opacity = 0.82 + Math.sin(time * 0.8) * 0.05; });
  }

  // ── pixel moon / sun: a blocky disc plane far behind the arena ──
  function addCelestial(kind: 'moon' | 'sun', x: number, y: number, z: number, size: number, halo: number, haloColor: number) {
    const tex = kind === 'moon'
      ? pixelTexture(40, 40, (ctx, w, h) => drawPixelDisc(ctx, w, h, ['#fff8e8', '#f4ecd8', '#e6dcc4', '#d4c9b0'], 7, 'rgba(150,140,120,0.55)'))
      : pixelTexture(40, 40, (ctx, w, h) => drawPixelDisc(ctx, w, h, ['#fff6c8', '#ffe08a', '#ffb85a', '#ff8a3c', '#ff6a34'], 0, '', true));
    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, alphaTest: 0.5, fog: false, toneMapped: false, depthWrite: false });
    const disc = new THREE.Mesh(new THREE.PlaneGeometry(size, size), mat);
    disc.position.set(x, y, z);
    disc.lookAt(0, 4.5, 0);
    group.add(disc);
    if (halo > 0) {
      addGlowSprite(group, x, y, z, size * halo, haloColor, kind === 'moon' ? 0.5 : 0.55, false);
      addGlowSprite(group, x, y, z, size * halo * 1.8, kind === 'moon' ? 0x8f7bd8 : 0xff6a4a, 0.26, false);
    }
    return disc;
  }

  // ── lights (all inside the group so dispose() cleans them up) ──
  // Software shading cost scales with the light count, so on lite the flat ambient and the warm
  // rim fill are folded into the hemisphere light: two lights instead of four, same overall tone.
  let hemiSky = theme.hemiSky, hemiGround = theme.hemiGround, hemiInt = theme.hemiInt;
  if (lite) {
    const rimW = theme.rimInt * 0.4;
    const total = theme.hemiInt + theme.ambientInt + rimW;
    const mixHex = (a: number, b: number, t: number) => new THREE.Color(a).lerp(new THREE.Color(b), t).getHex();
    const ambT = theme.ambientInt / total;
    hemiSky = mixHex(mixHex(hemiSky, theme.ambient, ambT), theme.rimColor, rimW / total);
    hemiGround = mixHex(hemiGround, theme.ambient, ambT);
    hemiInt = total;
  }
  const hemi = new THREE.HemisphereLight(hemiSky, hemiGround, hemiInt);
  group.add(hemi);
  if (!lite) {
    const ambient = new THREE.AmbientLight(theme.ambient, theme.ambientInt);
    group.add(ambient);
  }
  const key = new THREE.DirectionalLight(theme.keyColor, theme.keyInt);
  key.position.set(...theme.keyPos);
  key.castShadow = !lite;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.left = -30; key.shadow.camera.right = 30;
  key.shadow.camera.top = 30; key.shadow.camera.bottom = -30;
  key.shadow.camera.near = 1; key.shadow.camera.far = 100;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.03;
  group.add(key);
  group.add(key.target);
  if (!lite) {
    const rim = new THREE.DirectionalLight(theme.rimColor, theme.rimInt);
    rim.position.set(...theme.rimPos);
    group.add(rim);
  }

  // ── gameplay rings (common to every map) ──
  const boundaryMat = new THREE.MeshBasicMaterial({ color: theme.boundary, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
  const boundary = new THREE.Mesh(new THREE.RingGeometry(ARENA_RADIUS - 0.12, ARENA_RADIUS + 0.12, 128), boundaryMat);
  boundary.rotation.x = -Math.PI / 2; boundary.position.y = 0.015;
  group.add(boundary);
  const outerRing = new THREE.Mesh(new THREE.RingGeometry(26.45, 26.62, 128), new THREE.MeshBasicMaterial({ color: theme.outer, transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
  outerRing.rotation.x = -Math.PI / 2; outerRing.position.y = 0.02;
  group.add(outerRing);
  updaters.push((_dt, time) => {
    boundaryMat.opacity = 0.42 + Math.sin(time * 1.4) * 0.1;
    boundary.rotation.z = time * 0.02;
  });

  // ── shared materials ──
  const stoneMat = std({ color: mapId === 'shrine' ? 0x3a4438 : 0x2a2c3a, roughness: 0.92, metalness: 0.06 });
  const stoneDark = std({ color: mapId === 'dojo' ? 0x241a16 : 0x15161f, roughness: 0.95 });
  const bronze = std({ color: 0x3a2a22, roughness: 0.42, metalness: 0.8 });
  const ironMat = std({ color: 0x23242c, roughness: 0.5, metalness: 0.75 });
  const woodMat = std({ color: 0x5a3d28, roughness: 0.9 });
  const woodDark = std({ color: 0x2e2018, roughness: 0.92 });
  const vermilion = std({ color: mapId === 'sunset' ? 0x7e2a20 : 0x8f2622, roughness: 0.7, metalness: 0.05 });
  const black = std({ color: 0x131319, roughness: 0.6, metalness: 0.2 });

  const flames: { mesh: THREE.Mesh; light: THREE.PointLight; seed: number; inner: THREE.Mesh; base: number }[] = [];
  // Shared per-arena materials, so every brazier / lantern of the same kind lands in ONE batched
  // draw call instead of creating a private material per prop.
  const flameMat = new THREE.MeshBasicMaterial({ color: 0xff7b25, transparent: true, opacity: 0.72, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  const innerMat = new THREE.MeshBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  const emberMat = new THREE.MeshBasicMaterial({ color: 0xff5a1a, toneMapped: false });
  const lampBodyMat = new THREE.MeshBasicMaterial({ color: 0xffc06a, toneMapped: false });

  function addBrazier(x: number, z: number, seed: number, style: 'stone' | 'wood' | 'iron' = 'stone') {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    let flameY = 2.62, innerY = 2.42, glowY = 2.5, lightY = 2.7;
    if (style === 'stone') {
      const body = voxelMesh([
        [0, 0.16, 0, 2.1, 0.32, 2.1],
        [0, 0.44, 0, 1.66, 0.24, 1.66],
        [0, 0.72, 0, 1.3, 0.34, 1.3],
      ], stoneMat);
      body.receiveShadow = true; g.add(body);
      g.add(voxelMesh([[0, 0.62, 0, 1.5, 0.1, 1.5]], stoneDark));
      g.add(voxelMesh([[0, 1.3, 0, 0.8, 0.9, 0.8], [0, 1.66, 0, 1.06, 0.18, 1.06]], bronze));
      g.add(voxelMesh([[0, 1.84, 0, 1.5, 0.24, 1.5], [0, 2.02, 0, 1.72, 0.18, 1.72]], bronze));
    } else if (style === 'wood') {
      // torch post: square timber mast with a bracket and an iron fire basket
      g.add(voxelMesh([[0, 0.14, 0, 1.5, 0.28, 1.5], [0, 1.05, 0, 0.56, 1.7, 0.56], [0, 2.0, 0, 1.1, 0.16, 0.4], [0.42, 2.12, 0, 0.18, 0.3, 0.18], [-0.42, 2.12, 0, 0.18, 0.3, 0.18]], woodMat));
      g.add(voxelMesh([[0, 0.1, 0, 1.9, 0.2, 1.9]], stoneDark));
      g.add(voxelMesh([[0, 2.22, 0, 1.2, 0.2, 1.0], [0, 2.34, 0, 0.96, 0.1, 0.8]], ironMat));
      flameY = 2.86; innerY = 2.66; glowY = 2.74; lightY = 2.9;
    } else {
      // iron lantern stand: squat stepped base, thin stem, caged fire bowl
      g.add(voxelMesh([
        [0, 0.14, 0, 1.8, 0.28, 1.8], [0, 0.36, 0, 1.3, 0.18, 1.3], [0, 1.1, 0, 0.42, 1.3, 0.42],
        [0, 2.18, 0, 1.34, 0.16, 1.34], [0.6, 2.38, 0, 0.12, 0.3, 0.12], [-0.6, 2.38, 0, 0.12, 0.3, 0.12], [0, 2.38, 0.6, 0.12, 0.3, 0.12], [0, 2.38, -0.6, 0.12, 0.3, 0.12],
      ], ironMat));
      g.add(voxelMesh([[0, 2.04, 0, 1.05, 0.14, 1.05]], bronze));
    }
    g.add(voxelMesh([[0, 2.12, 0, 1.24, 0.06, 1.24]], emberMat, false));

    const flame = voxelMesh([
      [0, -0.42, 0, 0.62, 0.44, 0.62],
      [0.09, -0.1, -0.05, 0.46, 0.34, 0.46],
      [-0.07, 0.16, 0.06, 0.34, 0.3, 0.34],
      [0.03, 0.43, -0.03, 0.2, 0.3, 0.2],
      [0, 0.66, 0, 0.1, 0.16, 0.1],
    ], flameMat, false);
    flame.position.y = flameY; g.add(flame);
    const inner = voxelMesh([
      [0, -0.24, 0, 0.34, 0.32, 0.34],
      [0.03, 0.06, 0.02, 0.24, 0.28, 0.24],
      [0, 0.3, 0, 0.12, 0.18, 0.12],
    ], innerMat, false);
    inner.position.y = innerY; g.add(inner);

    addGlowSprite(g, 0, glowY, 0, 6.5, theme.glow, 0.55);

    const light = new THREE.PointLight(theme.flameLight, 46, 20, 1.8);
    light.position.set(0, lightY, 0);
    if (!lite) g.add(light); // ember glow sprites still sell the fire; the lights are the expensive part
    flames.push({ mesh: flame, light, seed, inner, base: 42 });
    group.add(g);
  }

  // shared across every torii / shrine rope so the static batcher merges them into one draw each
  const toriiPlaqueMat = std({ color: 0xc89a52, roughness: 0.5, metalness: 0.5, emissive: 0x4a2e10 });
  const ropeBeigeMat = std({ color: 0xb7a37e, roughness: 0.95 });
  const paperWhiteMat = std({ color: 0xe8e4da, roughness: 0.9 });

  function addTorii(x: number, z: number, ry: number, scale = 1) {
    const t = new THREE.Group();
    t.position.set(x, 0, z); t.rotation.y = ry; t.scale.setScalar(scale);
    t.add(voxelMesh([
      [-2.7, 3.95, 0, 0.74, 6.9, 0.74], [-2.7, 7.1, 0, 0.92, 0.3, 0.92],
      [2.7, 3.95, 0, 0.74, 6.9, 0.74], [2.7, 7.1, 0, 0.92, 0.3, 0.92],
    ], vermilion));
    t.add(voxelMesh([
      [-2.7, 0.18, 0, 1.3, 0.36, 1.3], [-2.7, 0.48, 0, 1.0, 0.28, 1.0],
      [2.7, 0.18, 0, 1.3, 0.36, 1.3], [2.7, 0.48, 0, 1.0, 0.28, 1.0],
    ], black));
    const lower = new THREE.Mesh(new THREE.BoxGeometry(6.6, 0.34, 0.42), vermilion); lower.position.y = 5.55; lower.castShadow = true; t.add(lower);
    const upper = new THREE.Mesh(new THREE.BoxGeometry(8.1, 0.46, 0.62), vermilion); upper.position.y = 7.25; upper.castShadow = true; t.add(upper);
    const cap = new THREE.Mesh(new THREE.BoxGeometry(8.8, 0.28, 0.86), black); cap.position.y = 7.62; cap.castShadow = true; t.add(cap);
    const capTop = new THREE.Mesh(new THREE.BoxGeometry(9.3, 0.12, 1.0), black); capTop.position.y = 7.82; t.add(capTop);
    const strut = new THREE.Mesh(new THREE.BoxGeometry(0.36, 1.4, 0.32), vermilion); strut.position.y = 6.42; t.add(strut);
    const plaque = new THREE.Mesh(new THREE.BoxGeometry(0.86, 1.12, 0.2), black); plaque.position.set(0, 6.5, 0.3); t.add(plaque);
    const plaqueInner = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.82, 0.04), toriiPlaqueMat); plaqueInner.position.set(0, 6.5, 0.41); t.add(plaqueInner);
    const ropeMat = ropeBeigeMat;
    t.add(voxelMesh([
      [0, 5.12, 0, 5.6, 0.2, 0.2],
      [-1.5, 5.02, 0, 0.28, 0.28, 0.28], [0, 5.02, 0, 0.28, 0.28, 0.28], [1.5, 5.02, 0, 0.28, 0.28, 0.28],
    ], ropeMat));
    const paperMat = paperWhiteMat;
    t.add(voxelMesh([
      [-1.5, 4.5, 0.08, 0.34, 0.8, 0.05], [-1.72, 4.02, 0.08, 0.34, 0.26, 0.05],
      [0, 4.5, 0.08, 0.34, 0.8, 0.05], [0, 4.02, 0.08, 0.34, 0.26, 0.05],
      [1.5, 4.5, 0.08, 0.34, 0.8, 0.05], [1.72, 4.02, 0.08, 0.34, 0.26, 0.05],
    ], paperMat, false));
    group.add(t);
  }

  /** Stone lantern post; `stone`/`dark` allow tinting per map, `ry` faces the centre by default. */
  function addLanternPost(x: number, z: number, ry: number, bodyMat: THREE.Material = stoneMat, darkMat: THREE.Material = stoneDark) {
    const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = ry;
    g.add(voxelMesh([[0, 0.75, 0, 0.36, 1.5, 0.36], [0, 2.16, 0, 0.72, 0.12, 0.72]], darkMat));
    g.add(voxelMesh([[0, 1.57, 0, 0.76, 0.14, 0.76]], bodyMat));
    g.add(voxelMesh([[0, 1.88, 0, 0.48, 0.5, 0.48]], lampBodyMat, false));
    g.add(voxelMesh([[0, 2.24, 0, 0.94, 0.14, 0.94], [0, 2.38, 0, 0.62, 0.14, 0.62], [0, 2.5, 0, 0.32, 0.12, 0.32]], bodyMat));
    addGlowSprite(g, 0, 1.9, 0, 3.2, 0xffa64a, 0.5);
    group.add(g);
  }

  // ── sakura tree factory ──
  const bark = std({ color: mapId === 'blossom' ? 0x3a2624 : 0x241a20, roughness: 0.95 });
  const blossomMats = mapId === 'blossom'
    ? [
        std({ color: 0xf7a8c8, roughness: 0.85, emissive: 0x4a1a2c }),
        std({ color: 0xffc6dc, roughness: 0.85, emissive: 0x521e32 }),
        std({ color: 0xe07aac, roughness: 0.86, emissive: 0x3a1224 }),
      ]
    : [
        std({ color: 0xe889b1, roughness: 0.82, emissive: 0x35101f }),
        std({ color: 0xf3a7c6, roughness: 0.82, emissive: 0x3d1424 }),
        std({ color: 0xc865a0, roughness: 0.85, emissive: 0x2a0c1c }),
      ];
  function addSakura(x: number, z: number, scale: number, seed: number) {
    const t = new THREE.Group(); t.position.set(x, -0.2, z); t.scale.setScalar(scale);
    t.add(voxelMesh([
      [0, 0.4, 0, 1.24, 0.8, 1.24], [0, 1.5, 0, 1.02, 1.5, 1.02], [0.18, 2.9, 0, 0.9, 1.4, 0.9], [0.34, 4.2, 0, 0.74, 1.3, 0.74], [0.5, 5.1, 0, 0.56, 1.0, 0.56],
      [0.95, 4.55, 0.3, 0.9, 0.38, 0.38], [1.66, 4.88, 0.4, 0.8, 0.34, 0.34], [2.3, 5.2, 0.5, 0.7, 0.3, 0.3],
      [-0.8, 4.82, -0.22, 0.9, 0.38, 0.38], [-1.52, 5.16, -0.32, 0.8, 0.34, 0.34], [-2.16, 5.5, -0.42, 0.7, 0.3, 0.3],
      [0.3, 5.5, -0.72, 0.34, 0.34, 0.8], [0.34, 5.82, -1.4, 0.3, 0.3, 0.7],
      [-0.24, 5.7, 0.72, 0.34, 0.34, 0.8], [-0.34, 6.02, 1.4, 0.3, 0.3, 0.7],
    ], bark));
    const blobs: [number, number, number, number][] = [
      [0.4, 7.3, 0, 2.5], [2.3, 6.5, 0.6, 2.0], [-2.0, 6.8, -0.4, 2.1], [0.6, 6.3, -2.0, 1.8],
      [-0.3, 6.4, 2.1, 1.9], [3.5, 6.0, -0.8, 1.4], [-3.4, 6.2, 0.8, 1.5],
    ];
    // lite: coarser blossom voxels (surface voxel count scales with 1/q²) — same canopy silhouette, half the tris
    const q = lite ? 0.96 : 0.66;
    const buckets: Vox[][] = [[], [], []];
    blobs.forEach(([bx, by, bz, br], bi) => {
      const n = Math.ceil(br / q);
      for (let ix = -n; ix <= n; ix++) for (let iy = -n; iy <= n; iy++) for (let iz = -n; iz <= n; iz++) {
        const dx = ix * q, dy = iy * q * 0.84, dz = iz * q;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const rnd = (a: number, b: number, c: number) => Math.abs(Math.sin(a * 12.9898 + b * 78.233 + c * 37.719 + seed * 4.1 + bi * 3.3));
        const h = rnd(ix, iy, iz);
        if (d > br * (0.8 + 0.24 * h)) continue;
        const size = q * (0.88 + 0.24 * rnd(iy, iz, ix));
        const ci = (bi + (h > 0.62 ? 1 : 0) + (iy > 0 ? 0 : 2)) % 3;
        buckets[ci].push([bx + dx, by + dy + (rnd(iz, ix, iy) - 0.5) * 0.16, bz + dz, size, size, size]);
      }
    });
    buckets.forEach((boxes, bi) => { if (boxes.length) t.add(voxelMesh(boxes, blossomMats[(bi + seed) % blossomMats.length])); });
    group.add(t);
  }

  // ── banners on poles ──
  const banners: THREE.Mesh[] = [];
  function addBanners(colors: number[], positions: [number, number, number][]) {
    positions.forEach(([bx, bz, ry], i) => {
      group.add(voxelMesh([[bx, 4.75, bz, 0.24, 9.5, 0.24, 0, 0, ry * 0.2]], black));
      const cloth = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 4.6), std({ color: colors[i % colors.length], roughness: 0.9, side: THREE.DoubleSide, emissive: 0x120408 }));
      cloth.position.set(bx + (i < 2 ? 0.78 : 0.1), 6.75, bz + (i < 2 ? 0 : 0.78));
      cloth.rotation.y = i < 2 ? 0 : Math.PI / 2;
      cloth.castShadow = true;
      cloth.userData.seed = i * 1.7;
      group.add(cloth);
      banners.push(cloth);
    });
  }

  // ── particle helpers ──
  function addFallers(count: number, cfg: { color: number; size: number; opacity: number; radius: number; windX: number; windZ: number; fall: [number, number]; sway: [number, number]; yMin?: number; yTop: [number, number]; opacityMap?: boolean }) {
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count * 4);
    const geo = new THREE.BufferGeometry();
    const reset = (i: number, initial: boolean) => {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * cfg.radius;
      pos[i * 3] = Math.cos(a) * r;
      pos[i * 3 + 1] = initial ? cfg.yTop[0] + Math.random() * (cfg.yTop[1] - cfg.yTop[0]) : cfg.yTop[0] + Math.random() * (cfg.yTop[1] - cfg.yTop[0]) * 0.35;
      pos[i * 3 + 2] = Math.sin(a) * r;
      seed[i * 4] = cfg.fall[0] + Math.random() * (cfg.fall[1] - cfg.fall[0]);
      seed[i * 4 + 1] = cfg.sway[0] + Math.random() * (cfg.sway[1] - cfg.sway[0]);
      seed[i * 4 + 2] = Math.random() * Math.PI * 2;
      seed[i * 4 + 3] = 0.4 + Math.random() * 0.9;
    };
    for (let i = 0; i < count; i++) reset(i, true);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({ map: petalTex, size: cfg.size, sizeAttenuation: true, transparent: true, alphaTest: 0.08, depthWrite: false, color: cfg.color, opacity: cfg.opacity });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    group.add(pts);
    const yMin = cfg.yMin ?? 0.05;
    const attr = geo.attributes.position as THREE.BufferAttribute;
    updaters.push((dt, time) => {
      for (let i = 0; i < count; i++) {
        const fall = seed[i * 4], amp = seed[i * 4 + 1], ph = seed[i * 4 + 2], sp = seed[i * 4 + 3];
        let x = pos[i * 3] + Math.sin(time * sp + ph) * amp * dt + cfg.windX * dt;
        let y = pos[i * 3 + 1] - fall * dt;
        let z = pos[i * 3 + 2] + Math.cos(time * sp * 0.8 + ph) * amp * dt + cfg.windZ * dt;
        if (y < yMin || Math.hypot(x, z) > cfg.radius + 2.5) {
          reset(i, false);
          x = pos[i * 3]; y = pos[i * 3 + 1]; z = pos[i * 3 + 2];
        } else {
          pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
        }
        attr.setXYZ(i, x, y, z);
      }
      attr.needsUpdate = true;
    });
  }

  function addRisers(count: number, cfg: { color: number; size: number; opacity: number; radius: number; rise: [number, number]; yBase: [number, number]; yMax: number; additive?: boolean; tex?: THREE.Texture }) {
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count * 3);
    const geo = new THREE.BufferGeometry();
    const reset = (i: number) => {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * cfg.radius;
      pos[i * 3] = Math.cos(a) * r;
      pos[i * 3 + 1] = cfg.yBase[0] + Math.random() * (cfg.yBase[1] - cfg.yBase[0]);
      pos[i * 3 + 2] = Math.sin(a) * r;
      seed[i * 3] = Math.random() * Math.PI * 2;
      seed[i * 3 + 1] = cfg.rise[0] + Math.random() * (cfg.rise[1] - cfg.rise[0]);
      seed[i * 3 + 2] = 0.4 + Math.random() * 0.8;
    };
    for (let i = 0; i < count; i++) reset(i);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({
      map: cfg.tex ?? glowTex, color: cfg.color, size: cfg.size, sizeAttenuation: true, transparent: true, opacity: cfg.opacity,
      blending: cfg.additive ? THREE.AdditiveBlending : THREE.NormalBlending, depthWrite: false, alphaTest: cfg.additive ? 0 : 0.05,
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    group.add(pts);
    const attr = geo.attributes.position as THREE.BufferAttribute;
    updaters.push((dt, time) => {
      for (let i = 0; i < count; i++) {
        const ph = seed[i * 3], rise = seed[i * 3 + 1], wob = seed[i * 3 + 2];
        let x = pos[i * 3] + Math.sin(time * wob + ph) * 0.35 * dt;
        let y = pos[i * 3 + 1] + rise * dt;
        let z = pos[i * 3 + 2] + Math.cos(time * wob * 0.7 + ph) * 0.35 * dt;
        if (y > cfg.yMax) { reset(i); x = pos[i * 3]; y = pos[i * 3 + 1]; z = pos[i * 3 + 2]; }
        else { pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z; }
        attr.setXYZ(i, x, y, z);
      }
      attr.needsUpdate = true;
    });
  }

  /** Fireflies / dust motes: hover in place and blink. */
  function addDrifters(count: number, cfg: { color: number; size: number; opacity: number; radius: number; y: [number, number]; additive?: boolean }) {
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count * 4);
    const geo = new THREE.BufferGeometry();
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2, r = 2 + Math.sqrt(Math.random()) * cfg.radius;
      pos[i * 3] = Math.cos(a) * r; pos[i * 3 + 1] = cfg.y[0] + Math.random() * (cfg.y[1] - cfg.y[0]); pos[i * 3 + 2] = Math.sin(a) * r;
      seed[i * 4] = Math.random() * Math.PI * 2; seed[i * 4 + 1] = 0.3 + Math.random() * 0.7; seed[i * 4 + 2] = 0.5 + Math.random() * 1.2; seed[i * 4 + 3] = Math.random() * Math.PI * 2;
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({ map: glowTex, color: cfg.color, size: cfg.size, sizeAttenuation: true, transparent: true, opacity: cfg.opacity, blending: cfg.additive === false ? THREE.NormalBlending : THREE.AdditiveBlending, depthWrite: false });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    group.add(pts);
    const attr = geo.attributes.position as THREE.BufferAttribute;
    updaters.push((dt, time) => {
      for (let i = 0; i < count; i++) {
        const ph = seed[i * 4], sp = seed[i * 4 + 1], rad = seed[i * 4 + 2], ph2 = seed[i * 4 + 3];
        const x = pos[i * 3] + Math.sin(time * sp + ph) * rad * dt;
        const z = pos[i * 3 + 2] + Math.cos(time * sp * 0.8 + ph2) * rad * dt;
        const y = Math.min(cfg.y[1], Math.max(cfg.y[0], pos[i * 3 + 1] + Math.sin(time * sp * 1.7 + ph2) * 0.4 * dt));
        pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
        attr.setXYZ(i, x, y, z);
      }
      attr.needsUpdate = true;
      mat.opacity = cfg.opacity * (0.82 + Math.sin(time * 1.3) * 0.12);
    });
  }

  function addMists(color: number, count: number, opacity: number, y: number, height: number, radius: number) {
    const mists: THREE.Sprite[] = [];
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + 0.4;
      const mist = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, transparent: true, opacity, depthWrite: false, fog: theme.fogGlow }));
      mist.position.set(Math.cos(a) * radius, y + (i % 3) * 0.5, Math.sin(a) * radius);
      mist.scale.set(radius * 1.9, height, 1);
      mist.userData.a = a; mist.userData.r = radius + (i % 3) * 2; mist.userData.speed = 0.03 + (i % 4) * 0.012;
      group.add(mist); mists.push(mist);
    }
    updaters.push((_dt, time) => {
      for (const m of mists) {
        const a = (m.userData.a as number) + time * (m.userData.speed as number);
        const r = m.userData.r as number;
        m.position.x = Math.cos(a) * r;
        m.position.z = Math.sin(a) * r;
        m.position.y = y + Math.sin(time * 0.3 + a) * 0.4;
      }
    });
  }

  // ── floor / surroundings ─────────────────────────────────────────────────
  function addPlatform(tex: THREE.Texture, sideColor: number, sideTop = 27, sideBottom = 27.9, depth = 1.45) {
    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(27, 96),
      std({ map: tex, roughness: 0.86, metalness: 0.08, color: 0xffffff })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    group.add(floor);
    const sideMat = std({ color: sideColor, roughness: 0.9, metalness: 0.05 });
    const side = new THREE.Mesh(new THREE.CylinderGeometry(sideTop, sideBottom, depth, 96, 1, true), sideMat);
    side.position.y = -depth / 2 + 0.005;
    group.add(side);
    const lip = new THREE.Mesh(new THREE.TorusGeometry(27, 0.16, 6, 96), std({ color: 0x4a4038, roughness: 0.55, metalness: 0.5 }));
    lip.rotation.x = Math.PI / 2; lip.position.y = 0.02; group.add(lip);
  }

  // ═════════════════════════ 1 · MOONLIT COURTYARD ═════════════════════════
  if (mapId === 'courtyard') {
    addCelestial('moon', -20, 40, -96, 27, 2.8, 0xbfd0ff);
    const water = new THREE.Mesh(new THREE.CircleGeometry(190, 48), std({ color: 0x050916, roughness: 0.22, metalness: 0.75 }));
    water.rotation.x = -Math.PI / 2; water.position.y = -1.55; group.add(water);
    addPlatform(floorCourtyard(), 0x0c0f19);
    OBSTACLE_POSITIONS.forEach((o, i) => addBrazier(o.x, o.z, i * 7.31 + 1.7, 'stone'));

    addTorii(0, -29, 0, 1.08);
    addTorii(-29, -5, Math.PI / 2, 0.95);
    addTorii(29, -5, -Math.PI / 2, 0.95);

    // pagoda silhouette
    {
      const pagodaMat = std({ color: 0x0b0c16, roughness: 0.9, metalness: 0.1 });
      const pagodaWindow = new THREE.MeshBasicMaterial({ color: 0xffb35c, toneMapped: false });
      const pag = new THREE.Group();
      pag.position.set(-22, -1.2, -46);
      let y = 0, w = 6.2;
      const vox: Vox[] = [];
      for (let i = 0; i < 5; i++) {
        vox.push([0, y + 1.1, 0, w * 0.72, 2.2, w * 0.72]);
        const s = w * 0.82;
        vox.push([0, y + 2.24, 0, s * 1.42, 0.28, s * 1.42], [0, y + 2.5, 0, s * 1.08, 0.28, s * 1.08], [0, y + 2.76, 0, s * 0.74, 0.28, s * 0.74], [0, y + 3.02, 0, s * 0.42, 0.28, s * 0.42]);
        if (i < 4) { const win = new THREE.Mesh(new THREE.PlaneGeometry(0.45, 0.7), pagodaWindow); win.position.set(0, y + 1.2, w * 0.36 + 0.02); pag.add(win); }
        y += 2.55; w *= 0.82;
      }
      vox.push([0, y + 0.3, 0, 0.34, 1.4, 0.34], [0, y + 1.3, 0, 0.24, 0.7, 0.24], [0, y + 1.8, 0, 0.42, 0.16, 0.42], [0, y + 2.1, 0, 0.3, 0.16, 0.3], [0, y + 2.45, 0, 0.2, 0.6, 0.2], [0, y + 2.85, 0, 0.12, 0.3, 0.12]);
      pag.add(voxelMesh(vox, pagodaMat, false));
      group.add(pag);
    }

    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2 + Math.PI / 20;
      const x = Math.cos(a) * 25.4, z = Math.sin(a) * 25.4;
      if (Math.abs(x) < 4.2 && z < -20) continue;
      addLanternPost(x, z, -a + Math.PI / 2);
    }

    addSakura(-23.5, 13.5, 1.1, 1);
    addSakura(23.5, 13.5, 1.0, 2);
    addSakura(-20.5, -19, 1.05, 3);
    addSakura(20.5, -19, 0.95, 4);

    addBanners([0x8f1f2e, 0x1c2b5e, 0xb58a3e, 0x6b1f55], [[-8.5, -24.8, 0.15], [8.5, -24.8, -0.15], [-24.5, 6.5, 0.2], [24.5, 6.5, -0.2]]);
    addMists(0x7f88c8, lite ? 3 : 7, 0.075, 1.3, 7, 15);
    addFallers(lite ? 80 : 280, { color: 0xffc4d9, size: 0.36, opacity: 0.95, radius: 29, windX: 0.35, windZ: 0.15, fall: [0.7, 1.85], sway: [0.4, 1.6], yTop: [13, 19] });
    addRisers(lite ? 24 : 90, { color: 0xffb066, size: 0.3, opacity: 0.8, radius: 23, rise: [0.2, 0.7], yBase: [0.3, 5.3], yMax: 7.5, additive: true });
  }

  // ═════════════════════════ 2 · FOREST SHRINE ═════════════════════════
  else if (mapId === 'shrine') {
    addCelestial('moon', 26, 44, -90, 21, 2.4, 0xcfe8ff);
    // forest floor beyond the platform
    const forestFloor = new THREE.Mesh(new THREE.CircleGeometry(120, 40), std({ color: 0x0e1c12, roughness: 1 }));
    forestFloor.rotation.x = -Math.PI / 2; forestFloor.position.y = -0.3; group.add(forestFloor);
    addPlatform(floorShrine(), 0x14201a, 27, 28.2, 1.5);
    OBSTACLE_POSITIONS.forEach((o, i) => addBrazier(o.x, o.z, i * 7.31 + 1.7, 'stone'));

    // ── stone stairs climbing to the shrine house behind −z ──
    const stairMat = std({ color: 0x5c6058, roughness: 0.95 });
    const stairDark = std({ color: 0x3c4038, roughness: 0.95 });
    const steps: Vox[] = [];
    const STEP_N = 12, STEP_D = 1.25, STEP_H = 0.3;
    for (let i = 0; i < STEP_N; i++) {
      const top = (i + 1) * STEP_H;
      const z = -27.2 - (i + 0.5) * STEP_D;
      const h = top + 0.8;
      steps.push([0, top - h / 2, z, 9.5, h, STEP_D + 0.04]);
    }
    group.add(voxelMesh(steps, stairMat));
    // stair side walls
    const baseY = STEP_N * STEP_H; // 3.6
    const baseZ = -27.2 - STEP_N * STEP_D; // -42.2
    group.add(voxelMesh([
      [-4.9, baseY / 2 - 0.1, -34.7, 0.7, baseY + 0.6, 15.4],
      [4.9, baseY / 2 - 0.1, -34.7, 0.7, baseY + 0.6, 15.4],
    ], stairDark));

    // ── shrine house ──
    const shrine = new THREE.Group();
    shrine.position.set(0, baseY, baseZ - 2.4);
    const shrineWood = std({ color: 0x4a2c1e, roughness: 0.9 });
    const shrineRoof = std({ color: 0x1c2228, roughness: 0.8, metalness: 0.1 });
    const shrineWhite = std({ color: 0xd8d0c0, roughness: 0.9 });
    // stone footing + wooden deck
    shrine.add(voxelMesh([
      [0, 0.2, 0, 14.5, 0.4, 9.5], [0, 0.5, 1.6, 12.6, 0.2, 6.6],
    ], stairMat));
    // veranda posts
    shrine.add(voxelMesh([
      [-6.2, 1.75, 4.7, 0.42, 2.5, 0.42], [-2.1, 1.75, 4.7, 0.42, 2.5, 0.42], [2.1, 1.75, 4.7, 0.42, 2.5, 0.42], [6.2, 1.75, 4.7, 0.42, 2.5, 0.42],
      [-6.2, 1.75, 1.7, 0.42, 2.5, 0.42], [6.2, 1.75, 1.7, 0.42, 2.5, 0.42],
    ], shrineWood));
    // walls with a doorway gap in the middle (front faces +z, toward the arena)
    shrine.add(voxelMesh([
      [-3.7, 2.05, 1.7, 4.6, 2.8, 0.5], [3.7, 2.05, 1.7, 4.6, 2.8, 0.5],
      [0, 3.2, 1.7, 2.9, 0.5, 0.5],
      [-5.9, 2.05, -1.6, 0.5, 2.8, 7.2], [5.9, 2.05, -1.6, 0.5, 2.8, 7.2],
      [0, 2.05, -4.9, 12.4, 2.8, 0.5],
    ], shrineWhite));
    // door frame
    shrine.add(voxelMesh([
      [-1.5, 2.05, 1.95, 0.3, 2.8, 0.36], [1.5, 2.05, 1.95, 0.3, 2.8, 0.36], [0, 3.46, 1.95, 3.4, 0.3, 0.42],
    ], shrineWood));
    // glowing doorway (emissive plane + glow sprite)
    const door = new THREE.Mesh(new THREE.PlaneGeometry(2.7, 2.6), new THREE.MeshBasicMaterial({ color: 0xffb85a, toneMapped: false }));
    door.position.set(0, 2.0, 2.16); shrine.add(door);
    addGlowSprite(shrine, 0, 2.0, 2.6, 9, 0xffa64a, 0.6);
    // stepped voxel roof
    const roof: Vox[] = [];
    let rw = 16.4;
    for (let i = 0; i < 6; i++) {
      roof.push([0, 3.5 + i * 0.42, -1.6, rw, 0.42, 12.4 - i * 1.02]);
      rw -= 1.9;
    }
    roof.push([0, 6.25, -1.6, 15.5, 0.34, 0.5]);
    shrine.add(voxelMesh(roof, shrineRoof));
    // a big shimenawa rope across the eave
    const ropeMat = ropeBeigeMat;
    shrine.add(voxelMesh([
      [-3.2, 3.62, 4.92, 0.5, 0.5, 0.5], [-2.4, 3.58, 4.92, 0.5, 0.5, 0.5], [-1.6, 3.56, 4.92, 0.5, 0.46, 0.5], [-0.8, 3.55, 4.92, 0.5, 0.46, 0.5], [0, 3.55, 4.92, 0.5, 0.46, 0.5], [0.8, 3.55, 4.92, 0.5, 0.46, 0.5], [1.6, 3.56, 4.92, 0.5, 0.46, 0.5], [2.4, 3.58, 4.92, 0.5, 0.5, 0.5], [3.2, 3.62, 4.92, 0.5, 0.5, 0.5],
    ], ropeMat));
    if (!lite) {
      const shrineLight = new THREE.PointLight(0xffa850, 60, 30, 1.6);
      shrineLight.position.set(0, 2.4, 4.8);
      shrine.add(shrineLight);
    }
    group.add(shrine);
    // flanking stone lanterns on the stairs
    addLanternPost(-6.4, -27.6, 0.3);
    addLanternPost(6.4, -27.6, -0.3);

    addTorii(0, -29.5, 0, 1.02);

    // ── perimeter stone lanterns (thin, along the platform rim) ──
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + Math.PI / 16;
      const x = Math.cos(a) * 25.3, z = Math.sin(a) * 25.3;
      if (Math.abs(x) < 6.6 && z < -18) continue;
      addLanternPost(x, z, -a + Math.PI / 2);
    }

    // ── voxel cedars ringing the clearing ──
    const trunkMat = std({ color: 0x3a281e, roughness: 0.95 });
    const cedarMats = [
      std({ color: 0x1c4230, roughness: 0.9 }),
      std({ color: 0x24523a, roughness: 0.9 }),
      std({ color: 0x163626, roughness: 0.9 }),
    ];
    function addCedar(x: number, z: number, height: number, seed: number) {
      const t = new THREE.Group(); t.position.set(x, -0.3, z);
      const trunkH = height * 0.42;
      t.add(voxelMesh([[0, trunkH / 2, 0, 1.1, trunkH, 1.1], [0, 0.4, 0, 1.7, 0.8, 1.7]], trunkMat));
      const layers = 6;
      const buckets: Vox[][] = [[], [], []];
      for (let i = 0; i < layers; i++) {
        const ly = trunkH * 0.7 + (i / layers) * height * 0.66;
        const w = (5.4 - i * 0.72) * (0.9 + ((seed * 13 + i * 7) % 10) / 50);
        const pieces = 3;
        for (let k = 0; k < pieces; k++) {
          const ox = (((seed + i * 3 + k * 5) % 7) - 3) * 0.42;
          const oz = (((seed * 2 + i * 5 + k * 3) % 7) - 3) * 0.42;
          buckets[(i + k + seed) % 3].push([ox, ly, oz, w - Math.abs(ox) * 0.6, 1.7, w - Math.abs(oz) * 0.6]);
        }
      }
      buckets.forEach((b, bi) => { if (b.length) t.add(voxelMesh(b, cedarMats[(bi + seed) % 3])); });
      group.add(t);
    }
    const CEDARS = 26;
    for (let i = 0; i < CEDARS; i++) {
      const a = (i / CEDARS) * Math.PI * 2 + 0.12;
      const r = 30.5 + ((i * 7) % 5) * 1.3;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (Math.abs(x) < 9 && z < -16) continue; // keep the shrine corridor open
      addCedar(x, z, 15 + ((i * 5) % 6) * 1.4, i + 1);
    }
    // two cedars framing the shrine
    addCedar(-11.5, -38, 19, 40);
    addCedar(11.5, -38, 20, 41);

    addBanners([0x2e5a48, 0xb58a3e], [[-24.5, 6.5, 0.2], [24.5, 6.5, -0.2]]);
    addMists(0x6f9a88, lite ? 3 : 6, 0.07, 1.0, 6, 15);
    addFallers(lite ? 40 : 110, { color: 0xc8a85a, size: 0.34, opacity: 0.9, radius: 29, windX: 0.25, windZ: 0.1, fall: [0.55, 1.2], sway: [0.5, 1.4], yTop: [10, 17] });
    addRisers(lite ? 18 : 60, { color: 0xffb050, size: 0.26, opacity: 0.75, radius: 23, rise: [0.15, 0.5], yBase: [0.4, 4.2], yMax: 6.5, additive: true });
    addDrifters(lite ? 14 : 50, { color: 0xd8ff8a, size: 0.42, opacity: 0.85, radius: 24, y: [0.7, 3.6] });
  }

  // ═════════════════════════ 3 · SUNSET SHORE ═════════════════════════
  else if (mapId === 'sunset') {
    // big low pixel sun sinking into the sea toward −z
    addCelestial('sun', 8, 9.5, -150, 54, 2.7, 0xff8a4a);
    const sea = new THREE.Mesh(new THREE.CircleGeometry(200, 56), std({ color: 0x1c3a5e, roughness: 0.28, metalness: 0.55 }));
    sea.rotation.x = -Math.PI / 2; sea.position.y = -1.05; group.add(sea);
    // sun glitter path on the water: flat additive strips
    const stripMat = new THREE.MeshBasicMaterial({ color: 0xffb060, transparent: true, opacity: 0.16, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
    for (let i = 0; i < 12; i++) {
      const strip = new THREE.Mesh(new THREE.PlaneGeometry(5 + (i % 3) * 3, 1.6 + (i % 2) * 1.2), stripMat);
      strip.rotation.x = -Math.PI / 2;
      strip.position.set(6 + ((i * 5) % 9) - 4, -1.0 + i * 0.012, -34 - i * 7);
      group.add(strip);
    }
    addPlatform(floorSunset(), 0x3a2a20, 27, 28.2, 1.4);
    OBSTACLE_POSITIONS.forEach((o, i) => addBrazier(o.x, o.z, i * 7.31 + 1.7, 'wood'));

    // pier planks running out to +x
    const pierMat = std({ color: 0x6a4a30, roughness: 0.92 });
    const pierDark = std({ color: 0x3a281c, roughness: 0.95 });
    const planks: Vox[] = [];
    for (let i = 0; i < 15; i++) {
      const x = 27.2 + i * 1.05;
      planks.push([x, 0.34 + ((i % 3) - 1) * 0.025, 0, 0.92, 0.22, 3.6]);
    }
    group.add(voxelMesh(planks, pierMat));
    const posts: Vox[] = [];
    for (let i = 0; i < 5; i++) {
      const x = 28 + i * 3.6;
      posts.push([x, -0.25, 1.6, 0.34, 2.0, 0.34], [x, -0.25, -1.6, 0.34, 2.0, 0.34], [x, 1.05, 1.74, 0.14, 0.7, 0.14], [x, 1.05, -1.74, 0.14, 0.7, 0.14]);
    }
    group.add(voxelMesh(posts, pierDark));
    addLanternPost(42.5, 1.9, -Math.PI / 2);

    // black rocks around the rim (leave the pier corridor open)
    const rockA = std({ color: 0x2e2a2c, roughness: 0.95 });
    const rockB = std({ color: 0x40383a, roughness: 0.95 });
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + 0.2;
      if (Math.abs(a) < 0.24 || Math.abs(a - Math.PI * 2) < 0.24) continue; // +x pier gap
      const r = 28 + ((i * 3) % 4) * 1.1;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const s = 1.4 + ((i * 7) % 5) * 0.35;
      const g = new THREE.Group(); g.position.set(x, -0.8, z); g.rotation.y = a + i;
      g.add(voxelMesh([[0, s * 0.4, 0, s * 2.2, s * 0.9, s * 1.8], [s * 0.3, s * 0.95, -s * 0.1, s * 1.3, s * 0.8, s * 1.2], [-s * 0.5, s * 0.6, s * 0.4, s * 1.0, s * 0.7, s * 1.0]], i % 2 ? rockA : rockB));
      group.add(g);
    }

    addTorii(0, -29.5, 0, 1.05);
    // bamboo / rope posts with hanging lanterns along the shore rim
    for (let i = 0; i < 8; i++) {
      const a = Math.PI * 0.42 + (i / 8) * Math.PI * 1.16;
      const r = 25.4;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (Math.abs(z) < 2.4 && x > 0) continue;
      addLanternPost(x, z, -a + Math.PI / 2);
    }
    // two leaning palms made of voxel segments
    const palmTrunk = std({ color: 0x4a3626, roughness: 0.95 });
    const palmLeaf = std({ color: 0x2e5a3a, roughness: 0.9 });
    function addPalm(x: number, z: number, lean: number, ry: number) {
      const t = new THREE.Group(); t.position.set(x, -0.4, z); t.rotation.y = ry;
      const trunk: Vox[] = [];
      for (let i = 0; i < 9; i++) trunk.push([lean * i * i * 0.035, 1.1 + i * 1.35, 0, 0.62 - i * 0.03, 1.4, 0.62 - i * 0.03]);
      t.add(voxelMesh(trunk, palmTrunk));
      const topX = lean * 8 * 8 * 0.035, topY = 1.1 + 8 * 1.35;
      const leaves: Vox[] = [];
      for (let k = 0; k < 6; k++) {
        const ang = (k / 6) * Math.PI * 2;
        for (let j = 0; j < 4; j++) {
          leaves.push([topX + Math.cos(ang) * (1.4 + j * 1.15), topY + 0.6 - j * j * 0.28, Math.sin(ang) * (1.4 + j * 1.15), 1.7, 0.26, 1.1, 0, -ang, 0]);
        }
      }
      t.add(voxelMesh(leaves, palmLeaf));
      group.add(t);
    }
    addPalm(-24.5, 8.5, 1.2, 0.4);
    addPalm(23.5, 13.5, -0.9, 2.2);
    addPalm(-21.5, -16, 0.8, 1.2);

    addBanners([0xc8562e, 0xe0a040], [[-8.5, -24.8, 0.15], [8.5, -24.8, -0.15]]);
    addMists(0xffc0a0, lite ? 2 : 4, 0.07, -0.2, 2.4, 22);
    addRisers(lite ? 24 : 90, { color: 0xffb066, size: 0.3, opacity: 0.85, radius: 23, rise: [0.3, 0.9], yBase: [0.4, 5.0], yMax: 7.5, additive: true });
  }

  // ═════════════════════════ 4 · BLOSSOM FIELD ═════════════════════════
  else if (mapId === 'blossom') {
    addCelestial('sun', 26, 46, -100, 20, 2.2, 0xfff0d8);
    // soft rolling meadow beyond the platform
    const meadow = new THREE.Mesh(new THREE.CircleGeometry(130, 40), std({ color: 0x4f803e, roughness: 1 }));
    meadow.rotation.x = -Math.PI / 2; meadow.position.y = -0.35; group.add(meadow);
    // distant hills (voxel terraces)
    const hillMat = std({ color: 0x5a8a58, roughness: 1 });
    const hillMat2 = std({ color: 0x6a9a68, roughness: 1 });
    group.add(voxelMesh([
      [0, 2.5, -96, 90, 22, 26], [-44, 4.5, -88, 46, 26, 22], [46, 3.5, -90, 52, 24, 22], [0, 12, -106, 46, 26, 18],
      [-78, 5, -50, 28, 28, 44], [80, 5, -52, 28, 28, 44],
    ], hillMat, false));
    group.add(voxelMesh([
      [-20, 6, -84, 30, 26, 14], [26, 6.5, -84, 30, 28, 14], [0, 16, -100, 22, 24, 12],
    ], hillMat2, false));
    addPlatform(floorBlossom(), 0x3a5a36, 27, 28, 1.2);
    OBSTACLE_POSITIONS.forEach((o, i) => addBrazier(o.x, o.z, i * 7.31 + 1.7, 'stone'));

    // 9 sakura trees ringing the field
    const trees: [number, number, number][] = [
      [-25.5, 11.5, 1.12], [25.5, 11.5, 1.05], [-23.5, -14, 1.08], [23.5, -14, 1.0],
      [-9.5, -28.5, 1.16], [9.5, -28.5, 1.1], [-28.5, -2, 0.98], [28.5, -1, 1.02], [0, 29.5, 1.2],
    ];
    trees.forEach(([x, z, s], i) => addSakura(x, z, s, i + 1));

    // pale stone lanterns between the trees
    const blossomLampBody = std({ color: 0x8a8a86, roughness: 0.9 });
    const blossomLampDark = std({ color: 0x5a5a58, roughness: 0.92 });
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2 + Math.PI / 10;
      const x = Math.cos(a) * 25.3, z = Math.sin(a) * 25.3;
      if (Math.abs(x) < 3 && z < -22) continue;
      addLanternPost(x, z, -a + Math.PI / 2, blossomLampBody, blossomLampDark);
    }
    // wooden training posts + straw targets outside the duel ring
    const postMat = std({ color: 0x5a4028, roughness: 0.92 });
    const strawMat = std({ color: 0xd8b878, roughness: 0.95 });
    for (const [px, pz, ry] of [[-16.5, 20.5, 0.6], [0, 23.2, 0], [16.5, 20.5, -0.6]] as const) {
      const g = new THREE.Group(); g.position.set(px, 0, pz); g.rotation.y = ry;
      g.add(voxelMesh([[0, 1.05, 0, 0.42, 2.1, 0.42], [0, 1.75, 0, 2.0, 0.22, 0.22], [0, 0.12, 0, 1.2, 0.24, 1.2]], postMat));
      g.add(voxelMesh([[0, 1.75, 0.15, 0.7, 0.8, 0.4], [0, 1.42, 0.15, 0.5, 0.3, 0.34]], strawMat));
      group.add(g);
    }

    addBanners([0xe86a9a, 0xf4b6cf, 0xfff0f6, 0xc85a8a], [[-8.5, -24.8, 0.15], [8.5, -24.8, -0.15], [-24.5, 6.5, 0.2], [24.5, 6.5, -0.2]]);
    addFallers(lite ? 90 : 420, { color: 0xffc8dc, size: 0.4, opacity: 0.96, radius: 30, windX: 0.55, windZ: 0.3, fall: [0.65, 1.6], sway: [0.5, 1.8], yTop: [12, 19] });
    addDrifters(lite ? 12 : 40, { color: 0xfff2c0, size: 0.4, opacity: 0.8, radius: 24, y: [0.8, 4.2] });
  }

  // ═════════════════════════ 5 · LANTERN DOJO ═════════════════════════
  else {
    addPlatform(floorDojo(), 0x1c120c, 27, 28, 1.4);
    OBSTACLE_POSITIONS.forEach((o, i) => addBrazier(o.x, o.z, i * 7.31 + 1.7, 'iron'));

    // octagonal hall: 8 shoji wall segments + ceiling + beams + posts + hanging lanterns
    const WALL_R = 25.4; // inner apothem
    const shojiMat = std({ map: shojiTexture(), roughness: 0.9, emissive: 0x4a3418, emissiveIntensity: 0.55 });
    const hallWood = std({ color: 0x2e1c12, roughness: 0.88 });
    const wallW = 2 * WALL_R * Math.tan(Math.PI / 8) + 0.6;
    for (let i = 0; i < 8; i++) {
      const a = (i + 0.5) * (Math.PI / 4);
      const wall = new THREE.Mesh(new THREE.BoxGeometry(wallW, 9.5, 0.6), shojiMat);
      wall.position.set(Math.sin(a) * (WALL_R + 0.3), 4.75, Math.cos(a) * (WALL_R + 0.3));
      wall.rotation.y = a;
      group.add(wall);
      // corner post
      const ca = (i) * (Math.PI / 4);
      const cr = WALL_R / Math.cos(Math.PI / 8);
      const post = voxelMesh([[0, 4.75, 0, 0.7, 9.5, 0.7]], hallWood);
      post.position.set(Math.sin(ca) * cr, 0, Math.cos(ca) * cr);
      post.rotation.y = ca;
      group.add(post);
      // lower wainscot rail on each wall
      const rail = voxelMesh([[0, 0.7, 0.42, wallW, 1.4, 0.24]], hallWood);
      rail.position.set(Math.sin(a) * WALL_R, 0, Math.cos(a) * WALL_R);
      rail.rotation.y = a;
      group.add(rail);
    }
    // ceiling slab + beams
    const ceiling = new THREE.Mesh(new THREE.BoxGeometry(62, 0.5, 62), std({ color: 0x1a100c, roughness: 0.95 }));
    ceiling.position.y = 9.75; group.add(ceiling);
    const beams: Vox[] = [];
    for (let i = -2; i <= 2; i++) {
      beams.push([0, 9.15, i * 7.5, 58, 0.5, 0.55], [i * 7.5, 9.2, 0, 0.55, 0.44, 58]);
    }
    beams.push([0, 9.0, 0, 9.5, 0.9, 0.9]);
    group.add(voxelMesh(beams, hallWood));

    // hanging paper lanterns (4 rows around the ring) with warm point lights on full quality
    const lanternBodyMat = new THREE.MeshBasicMaterial({ color: 0xffcf8a, toneMapped: false });
    const lanternCapMat = std({ color: 0x1c1210, roughness: 0.7 });
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      const r = 14.5;
      const lx = Math.cos(a) * r, lz = Math.sin(a) * r;
      const g = new THREE.Group(); g.position.set(lx, 0, lz);
      g.add(voxelMesh([[0, 8.0, 0, 0.14, 2.6, 0.14], [0, 5.95, 0, 0.9, 0.16, 0.9], [0, 4.85, 0, 0.7, 0.14, 0.7]], lanternCapMat));
      g.add(voxelMesh([[0, 5.4, 0, 0.86, 1.0, 0.86]], lanternBodyMat, false));
      g.add(voxelMesh([[0, 5.4, 0, 0.9, 0.1, 0.9]], lanternCapMat, false));
      addGlowSprite(g, 0, 5.4, 0, 5.5, 0xffb060, 0.55);
      if (!lite && i % 2 === 0) {
        const pl = new THREE.PointLight(0xffb060, 38, 26, 1.6);
        pl.position.set(0, 5.2, 0);
        g.add(pl);
      }
      group.add(g);
    }
    // a low table and weapon rack near the back wall for dressing
    const rack = new THREE.Group(); rack.position.set(0, 0, -22.5);
    rack.add(voxelMesh([[-3.2, 1.0, 0, 0.5, 2.0, 0.5], [3.2, 1.0, 0, 0.5, 2.0, 0.5], [0, 1.9, 0, 7.0, 0.3, 0.4], [0, 0.9, 0, 5.6, 0.22, 0.4]], hallWood));
    group.add(rack);

    addBanners([0x8f1f2e, 0xb58a3e], [[-24.2, 6.5, 0.2], [24.2, 6.5, -0.2]]);
    addDrifters(lite ? 16 : 70, { color: 0xffd9a0, size: 0.26, opacity: 0.55, radius: 23, y: [0.6, 7.5] });
  }

  // ── lite glow batch: every collected additive glow as a single draw call ──
  // Potato tier skips the additive glow batch: big screen-covering point sprites with blending are
  // pure fill-rate cost on a software rasteriser (they were most of the arena's frame time).
  if (lite && !potato && glows.length) {
    const n = glows.length;
    const gpos = new Float32Array(n * 3), gcol = new Float32Array(n * 3), gsize = new Float32Array(n), gop = new Float32Array(n);
    const c = new THREE.Color();
    glows.forEach((gl, i) => {
      gpos[i * 3] = gl.x; gpos[i * 3 + 1] = gl.y; gpos[i * 3 + 2] = gl.z;
      c.setHex(gl.color);
      gcol[i * 3] = c.r; gcol[i * 3 + 1] = c.g; gcol[i * 3 + 2] = c.b;
      gsize[i] = gl.size; gop[i] = gl.opacity;
    });
    const ggeo = new THREE.BufferGeometry();
    ggeo.setAttribute('position', new THREE.BufferAttribute(gpos, 3));
    ggeo.setAttribute('aColor', new THREE.BufferAttribute(gcol, 3));
    ggeo.setAttribute('aSize', new THREE.BufferAttribute(gsize, 1));
    ggeo.setAttribute('aOpacity', new THREE.BufferAttribute(gop, 1));
    const gmat = new THREE.ShaderMaterial({
      uniforms: { tMap: { value: glowTex }, uPx: { value: 300 } },
      vertexShader: /* glsl */ `
        attribute vec3 aColor; attribute float aSize; attribute float aOpacity;
        uniform float uPx;
        varying vec3 vColor; varying float vOpacity;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(aSize * uPx / max(0.5, -mv.z), 1.0, 1024.0);
          gl_Position = projectionMatrix * mv;
          vColor = aColor; vOpacity = aOpacity;
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMap;
        varying vec3 vColor; varying float vOpacity;
        void main() {
          float a = texture2D(tMap, gl_PointCoord).a;
          gl_FragColor = vec4(vColor * a * vOpacity, 1.0);
        }`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    });
    const gpts = new THREE.Points(ggeo, gmat);
    gpts.frustumCulled = false;
    // uPx converts a world-space glow diameter into render-target pixels for the current camera.
    gpts.onBeforeRender = (renderer, _scene, camera) => {
      const rt = renderer.getRenderTarget();
      const h = rt ? rt.height : renderer.domElement.height;
      const fov = ((camera as THREE.PerspectiveCamera).fov || 52) * Math.PI / 180;
      gmat.uniforms.uPx.value = h / (2 * Math.tan(fov / 2));
    };
    group.add(gpts);
    glows.length = 0;
  }

  // ── update ──
  // ── static batching ──
  // The map is authored as hundreds of small voxel meshes. Folding every static mesh that shares
  // a material into one draw call cuts ~500 draw calls down to a couple of dozen, which is the
  // difference between a slideshow and a playable frame rate on software WebGL.
  {
    const dynamic = new Set<THREE.Object3D>([boundary]);
    for (const f of flames) { dynamic.add(f.mesh); dynamic.add(f.inner); }
    for (const b of banners) dynamic.add(b);
    group.updateMatrixWorld(true);
    const buckets = new Map<string, THREE.Mesh[]>();
    group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || (m as unknown as THREE.SkinnedMesh).isSkinnedMesh || Array.isArray(m.material)) return;
      let p: THREE.Object3D | null = m;
      while (p && p !== group) { if (dynamic.has(p)) return; p = p.parent; }
      const geo = m.geometry;
      if (!geo || !geo.getAttribute('position')) return;
      const attrs = Object.keys(geo.attributes).sort().join(',');
      // lite renders without shadow maps, so shadow flags must not split a batch in two there
      const key = lite
        ? [m.material.uuid, attrs, m.renderOrder, geo.index ? 1 : 0].join('|')
        : [m.material.uuid, attrs, m.castShadow ? 1 : 0, m.receiveShadow ? 1 : 0, m.renderOrder, geo.index ? 1 : 0].join('|');
      const list = buckets.get(key);
      if (list) list.push(m); else buckets.set(key, [m]);
    });
    for (const list of buckets.values()) {
      if (list.length < 2) continue;
      const geos: THREE.BufferGeometry[] = [];
      for (const m of list) {
        const g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone();
        g.applyMatrix4(m.matrixWorld);
        geos.push(g);
      }
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      if (!merged) continue;
      const first = list[0];
      const mesh = new THREE.Mesh(merged, first.material);
      mesh.castShadow = first.castShadow;
      mesh.receiveShadow = first.receiveShadow;
      mesh.renderOrder = first.renderOrder;
      for (const m of list) { m.removeFromParent(); m.geometry.dispose(); }
      group.add(mesh);
    }
  }

  const update = (dt: number, time: number) => {
    for (const f of flames) {
      const s = f.seed;
      const fl = 0.82 + Math.sin(time * 11 + s) * 0.1 + Math.sin(time * 17.3 + s * 2.1) * 0.08 + Math.sin(time * 5.3 + s) * 0.06;
      f.mesh.scale.set(0.88 + Math.sin(time * 14 + s) * 0.08, fl, 0.88 + Math.cos(time * 12 + s) * 0.08);
      f.mesh.rotation.y = time * 1.8 + s;
      f.inner.scale.set(0.9 + Math.cos(time * 16 + s) * 0.1, 0.8 + Math.sin(time * 20 + s * 1.3) * 0.18, 0.9);
      f.inner.rotation.y = -time * 2.6 + s;
      f.light.intensity = f.base + Math.sin(time * 13 + s) * 7 + Math.sin(time * 23 + s * 3) * 4;
    }
    for (const cloth of banners) {
      const s = cloth.userData.seed as number;
      cloth.rotation.z = Math.sin(time * 1.1 + s) * 0.04;
      cloth.rotation.x = Math.sin(time * 1.6 + s * 2) * 0.035;
    }
    for (const u of updaters) u(dt, time);
  };

  // ── disposal: free every geometry, material and canvas texture this map created ──
  const dispose = () => {
    const mats = new Set<THREE.Material>();
    group.traverse((o) => {
      const any = o as THREE.Mesh & { material?: THREE.Material | THREE.Material[] };
      if (any.geometry) any.geometry.dispose();
      if (Array.isArray(any.material)) any.material.forEach((m) => mats.add(m));
      else if (any.material) mats.add(any.material);
    });
    for (const m of mats) {
      for (const key of ['map', 'emissiveMap', 'alphaMap', 'bumpMap', 'normalMap', 'roughnessMap'] as const) {
        const t = (m as unknown as Record<string, THREE.Texture | null>)[key];
        if (t && typeof t.dispose === 'function') t.dispose();
      }
      m.dispose();
    }
    glowTex.dispose();
    petalTex.dispose();
    group.removeFromParent();
    group.clear();
  };

  return { update, group, dispose, camMaxRadius: theme.camMaxRadius, exposure: theme.exposure };
}
