import * as THREE from 'three';
import type { ProjSnap, WeaponKind } from '../types';

// ── pixel textures ──────────────────────────────────────────────────────────
// Everything here is deliberately blocky: textures are tiny canvases with hard cells and nearest
// filtering, and particles are untextured square points, so all FX sit inside the pixel-art look.

/** 16×16 pixel-art radial glow (hard alpha steps, nearest-filtered). */
function glowTexture(): THREE.CanvasTexture {
  const n = 16;
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(n, n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const dx = (x + 0.5) / n - 0.5, dy = (y + 0.5) / n - 0.5;
      const d = Math.hypot(dx, dy) * 2;
      // quantise the falloff into a handful of chunky steps
      const a = d >= 1 ? 0 : Math.max(0, 1 - Math.floor(d * 5) / 5) * 0.92 + (d < 0.25 ? 0.25 : 0);
      const o = (y * n + x) * 4;
      img.data[o] = 255; img.data[o + 1] = 255; img.data[o + 2] = 255; img.data[o + 3] = Math.min(255, Math.round(a * 255));
    }
  }
  ctx.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  return t;
}

/** 32×32 pixel-art blood splats (4 variants) for ground decals. */
function splatTextures(): THREE.CanvasTexture[] {
  const out: THREE.CanvasTexture[] = [];
  const n = 32;
  for (let v = 0; v < 4; v++) {
    const c = document.createElement('canvas');
    c.width = c.height = n;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    const blobs = 5 + v * 2;
    for (let i = 0; i < blobs; i++) {
      const ang = (i / blobs) * Math.PI * 2 + v * 0.7 + (i % 2) * 0.3;
      const dist = (i === 0 ? 0 : 0.16 + ((i * 37 + v * 13) % 9) / 9 * 0.36) * n;
      const cx = n / 2 + Math.cos(ang) * dist;
      const cy = n / 2 + Math.sin(ang) * dist;
      const r = i === 0 ? 7 : 1.6 + ((i * 29 + v * 7) % 5) * 0.9;
      // draw as blocky squares: 2px cells
      for (let oy = -r; oy <= r; oy += 2) {
        for (let ox = -r; ox <= r; ox += 2) {
          if (ox * ox + oy * oy <= r * r) ctx.fillRect(Math.round((cx + ox) / 2) * 2, Math.round((cy + oy) / 2) * 2, 2, 2);
        }
      }
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.magFilter = THREE.NearestFilter;
    t.minFilter = THREE.NearestFilter;
    t.generateMipmaps = false;
    out.push(t);
  }
  return out;
}

// ── pooled square-pixel particle field ──────────────────────────────────────
// Two fixed-size fields (additive for sparks/fire/glow, normal-blend for blood/smoke/dust) drawn as
// a single THREE.Points each. Spawning never allocates: particles live in flat typed arrays and
// are recycled ring-buffer style, so a bazooka blast or a busy melee costs zero GC.

const PX_VERT = [
  'attribute vec3 aColor;',
  'attribute float aSize;',
  'attribute float aAlpha;',
  'uniform float uScale;',
  'varying vec3 vColor;',
  'varying float vAlpha;',
  'void main() {',
  '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
  '  gl_Position = projectionMatrix * mv;',
  '  float ps = aSize * uScale / max(0.25, -mv.z);',
  '  gl_PointSize = aAlpha > 0.001 ? clamp(ps, 1.0, 96.0) : 0.0;',
  '  vColor = aColor;',
  '  vAlpha = aAlpha;',
  '}',
].join('\n');

const PX_FRAG = [
  'varying vec3 vColor;',
  'varying float vAlpha;',
  'void main() {',
  '  // one hard-edged square = one pixel block',
  '  gl_FragColor = vec4(vColor, vAlpha);',
  '}',
].join('\n');

const PX_CAP_ADD = 640;
const PX_CAP_NORM = 420;

class PxField {
  readonly points: THREE.Points;
  private mat: THREE.ShaderMaterial;
  private aPos: THREE.BufferAttribute;
  private aCol: THREE.BufferAttribute;
  private aSiz: THREE.BufferAttribute;
  private aAlp: THREE.BufferAttribute;
  private pos: Float32Array;
  private col: Float32Array;
  private siz: Float32Array;
  private alp: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private age: Float32Array;
  private life: Float32Array;
  private size: Float32Array;
  private grav: Float32Array;
  private drag: Float32Array;
  private bounce: Float32Array;
  private grow: Float32Array;
  private base: Float32Array;
  private fadeIn: Uint8Array;
  private cap: number;
  private head = 0;
  private dirty = true;

  constructor(scene: THREE.Scene, cap: number, blending: THREE.Blending, order: number) {
    this.cap = cap;
    this.pos = new Float32Array(cap * 3);
    this.col = new Float32Array(cap * 3);
    this.siz = new Float32Array(cap);
    this.alp = new Float32Array(cap);
    this.vx = new Float32Array(cap); this.vy = new Float32Array(cap); this.vz = new Float32Array(cap);
    this.age = new Float32Array(cap); this.life = new Float32Array(cap); this.size = new Float32Array(cap);
    this.grav = new Float32Array(cap); this.drag = new Float32Array(cap); this.bounce = new Float32Array(cap); this.grow = new Float32Array(cap);
    this.base = new Float32Array(cap); this.fadeIn = new Uint8Array(cap);
    const geo = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aCol = new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage);
    this.aSiz = new THREE.BufferAttribute(this.siz, 1).setUsage(THREE.DynamicDrawUsage);
    this.aAlp = new THREE.BufferAttribute(this.alp, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.aPos);
    geo.setAttribute('aColor', this.aCol);
    geo.setAttribute('aSize', this.aSiz);
    geo.setAttribute('aAlpha', this.aAlp);
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: 400 } },
      vertexShader: PX_VERT,
      fragmentShader: PX_FRAG,
      transparent: true,
      depthWrite: false,
      blending,
    });
    this.points = new THREE.Points(geo, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = order;
    scene.add(this.points);
  }

  /** uScale = pixels-per-metre-at-1 m for the current view (see Effects.update). */
  setView(scale: number) { this.mat.uniforms.uScale.value = scale; }

  spawn(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number,
        r: number, g: number, b: number, gravity: number, drag: number, bounce: number, grow: number, alpha: number, fadeIn: number) {
    const i = this.head;
    this.head = (this.head + 1) % this.cap;
    const o = i * 3;
    this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
    this.col[o] = r; this.col[o + 1] = g; this.col[o + 2] = b;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.age[i] = 0; this.life[i] = life; this.size[i] = size;
    this.grav[i] = gravity; this.drag[i] = drag; this.bounce[i] = bounce; this.grow[i] = grow;
    this.base[i] = alpha; this.fadeIn[i] = fadeIn;
    this.siz[i] = size; this.alp[i] = fadeIn ? 0 : alpha;
    this.dirty = true;
  }

  update(dt: number) {
    let any = false;
    for (let i = 0; i < this.cap; i++) {
      const life = this.life[i];
      if (life <= 0) continue;
      any = true;
      const a = this.age[i] + dt;
      if (a >= life) {
        this.life[i] = 0; this.alp[i] = 0; this.siz[i] = 0;
        continue;
      }
      this.age[i] = a;
      const k = Math.max(0, 1 - this.drag[i] * dt);
      this.vx[i] *= k; this.vz[i] *= k;
      this.vy[i] -= this.grav[i] * dt;
      const o = i * 3;
      let x = this.pos[o] + this.vx[i] * dt;
      let y = this.pos[o + 1] + this.vy[i] * dt;
      let z = this.pos[o + 2] + this.vz[i] * dt;
      if (y < 0.04) {
        y = 0.04;
        if (this.bounce[i] > 0 && this.vy[i] < -1.0) {
          this.vy[i] = -this.vy[i] * this.bounce[i];
          this.vx[i] *= 0.55; this.vz[i] *= 0.55;
        } else { this.vy[i] = 0; this.vx[i] *= 0.3; this.vz[i] *= 0.3; }
      }
      this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
      const t = a / life;
      this.alp[i] = this.fadeIn[i] ? Math.min(1, t * 10) * (1 - t) * this.base[i] : (1 - t * t) * this.base[i];
      this.siz[i] = this.size[i] * (1 + this.grow[i] * t);
    }
    if (any || this.dirty) {
      this.aPos.needsUpdate = true; this.aCol.needsUpdate = true; this.aSiz.needsUpdate = true; this.aAlp.needsUpdate = true;
      this.dirty = false;
    }
  }

  clear() {
    this.life.fill(0); this.alp.fill(0); this.siz.fill(0);
    this.dirty = true;
  }
}

// ── sword trails ────────────────────────────────────────────────────────────
interface TrailSample { b: THREE.Vector3; t: THREE.Vector3; age: number; }
interface Trail {
  samples: TrailSample[];
  geometry: THREE.BufferGeometry;
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  color: THREE.Color;
  lastActive: number;
}
const MAX_TRAIL = 11;
const TRAIL_LIFE = 0.2;

// ── trick-shot assets (shared by every in-flight rocket) ────────────────────
interface RocketAssets {
  body: THREE.CylinderGeometry;
  nose: THREE.ConeGeometry;
  fin: THREE.BoxGeometry;
  band: THREE.CylinderGeometry;
  matBody: THREE.MeshStandardMaterial;
  matNose: THREE.MeshStandardMaterial;
  matFin: THREE.MeshStandardMaterial;
  matBand: THREE.MeshStandardMaterial;
}
let rocketAssets: RocketAssets | null = null;
function getRocketAssets(): RocketAssets {
  if (rocketAssets) return rocketAssets;
  rocketAssets = {
    body: new THREE.CylinderGeometry(0.1, 0.11, 0.9, 12),
    nose: new THREE.ConeGeometry(0.125, 0.34, 12),
    fin: new THREE.BoxGeometry(0.05, 0.24, 0.24),
    band: new THREE.CylinderGeometry(0.115, 0.115, 0.08, 12),
    matBody: new THREE.MeshStandardMaterial({ color: 0x58654a, roughness: 0.55, metalness: 0.45 }),
    matNose: new THREE.MeshStandardMaterial({ color: 0xe04b38, roughness: 0.4, metalness: 0.3, emissive: 0x260906 }),
    matFin: new THREE.MeshStandardMaterial({ color: 0x2b2f26, roughness: 0.7, metalness: 0.3 }),
    matBand: new THREE.MeshStandardMaterial({ color: 0xf2c14e, roughness: 0.4, metalness: 0.6 }),
  };
  return rocketAssets;
}

interface RocketFx {
  group: THREE.Group;
  glowMat: THREE.SpriteMaterial;
  pulseT: number;
  age: number;
  /** exhaust ribbon drawn in world space behind the rocket */
  trail: THREE.Line;
  trailPos: THREE.BufferAttribute;
  trailMat: THREE.LineBasicMaterial;
  ox: number; oy: number; oz: number;
  yaw: number; pitch: number;
}
interface TracerFx {
  line: THREE.Line;
  geo: THREE.BufferGeometry;
  posAttr: THREE.BufferAttribute;
  mat: THREE.LineBasicMaterial;
  head: THREE.Sprite;
  headMat: THREE.SpriteMaterial;
  seen: boolean;
  fade: number;
  /** first-seen point on the bullet's path (its trail grows from here) */
  ox: number; oy: number; oz: number;
  x: number; y: number; z: number;
  yaw: number; pitch: number;
}

interface FlashLight { light: THREE.PointLight; age: number; life: number; peak: number; }
interface PoolPulse { sprite: THREE.Sprite; mat: THREE.SpriteMaterial; active: boolean; age: number; life: number; from: number; to: number; alpha: number; }
interface PoolRing { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; active: boolean; age: number; life: number; from: number; to: number; alpha: number; }
interface PoolFloat { sprite: THREE.Sprite; mat: THREE.SpriteMaterial; active: boolean; age: number; life: number; y0: number; rise: number; sx: number; sy: number; }
interface PoolDecal { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; active: boolean; age: number; life: number; alpha: number; grow: number; }

const PULSE_POOL = 44;
const RING_POOL = 14;
const FLOAT_POOL = 22;
const DECAL_POOL = 28;
const ROCKET_POOL = 5;
const TRACER_POOL = 10;
const MAX_FLASH = 3;
const FLOAT_CACHE_MAX = 160;
const TRACER_LINGER = 0.24;
/** Streak length behind a bullet (m) — the tail follows the head instead of stretching to the muzzle. */
const TRACER_LEN = 3.4;
/** Exhaust ribbon length behind a rocket (m). */
const ROCKET_TRAIL = 4.2;

const TRICK_COLORS: Record<string, string> = {
  mallet: '#ff5fa2',
  pistol: '#ffd27a',
  bazooka: '#ff7a3c',
};

interface ShardOpts {
  speed?: number;
  life?: number;
  size?: number;
  /** upward bias added to the spray */
  up?: number;
  /** how much of the isotropic speed maps to the vertical axis */
  spread?: number;
  gravity?: number;
  drag?: number;
  bounce?: number;
  grow?: number;
  alpha?: number;
  fadeIn?: boolean;
  /** Restrict the spray to a cone around this horizontal unit direction. */
  dirX?: number;
  dirZ?: number;
  /** Cone half-width in radians (default 0.9). */
  cone?: number;
  /** Position jitter radius in metres (default 0.08). */
  jitter?: number;
  /** Random size factor span (default 0.5 -> sizes in [0.75, 1.25]x). */
  sizeVar?: number;
  /** Life factor span (default 0.35 -> lives in [0.65, 1.0]x). */
  lifeVar?: number;
  /** Fraction of spawns nudged outward horizontally from the origin (blasts). */
  shell?: boolean;
}

export class Effects {
  private scene: THREE.Scene;
  private glow: THREE.CanvasTexture;
  private splats: THREE.CanvasTexture[];
  private add: PxField;
  private norm: PxField;
  private pulses: PoolPulse[] = [];
  private rings: PoolRing[] = [];
  private floats: PoolFloat[] = [];
  private decals: PoolDecal[] = [];
  private floatTex = new Map<string, THREE.CanvasTexture>();
  private floatOrder: string[] = [];
  private flashPool: FlashLight[] = [];
  private trails = new Map<string, Trail>();
  private ringGeo = new THREE.RingGeometry(0.86, 1, 56);
  private projectiles: ProjSnap[] = [];
  /** In-flight rockets and bullet streaks (keyed by projectile id; read by the smoke tests). */
  private rockets = new Map<string, RocketFx>();
  private tracers = new Map<string, TracerFx>();
  private fadingTracers: TracerFx[] = [];
  private rocketPool: RocketFx[] = [];
  private tracerPool: TracerFx[] = [];
  private tmpColor = new THREE.Color();
  private decalN = 0;
  quality = 1;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.glow = glowTexture();
    this.splats = splatTextures();
    this.add = new PxField(scene, PX_CAP_ADD, THREE.AdditiveBlending, 12);
    this.norm = new PxField(scene, PX_CAP_NORM, THREE.NormalBlending, 11);

    for (let i = 0; i < PULSE_POOL; i++) {
      const mat = new THREE.SpriteMaterial({ map: this.glow, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      sprite.renderOrder = 10;
      this.scene.add(sprite);
      this.pulses.push({ sprite, mat, active: false, age: 0, life: 0, from: 1, to: 1, alpha: 0 });
    }
    for (let i = 0; i < RING_POOL; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
      const mesh = new THREE.Mesh(this.ringGeo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      mesh.renderOrder = 6;
      this.scene.add(mesh);
      this.rings.push({ mesh, mat, active: false, age: 0, life: 0, from: 1, to: 1, alpha: 0 });
    }
    for (let i = 0; i < FLOAT_POOL; i++) {
      const mat = new THREE.SpriteMaterial({ transparent: true, depthWrite: false, depthTest: false, toneMapped: false });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      sprite.renderOrder = 30;
      this.scene.add(sprite);
      this.floats.push({ sprite, mat, active: false, age: 0, life: 0, y0: 0, rise: 0, sx: 1, sy: 1 });
    }
    const decalGeo = new THREE.PlaneGeometry(1, 1);
    for (let i = 0; i < DECAL_POOL; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map: this.splats[i % this.splats.length], color: 0x8e0f1c, transparent: true, opacity: 0, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, toneMapped: false, side: THREE.DoubleSide, fog: false,
      });
      const mesh = new THREE.Mesh(decalGeo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      mesh.renderOrder = 3;
      this.scene.add(mesh);
      this.decals.push({ mesh, mat, active: false, age: 0, life: 0, alpha: 0, grow: 0.2 });
    }
  }

  // ── pooled primitives ─────────────────────────────────────────────────────

  private pulse(pos: THREE.Vector3, color: number | string, from: number, to: number, life: number, opacity = 0.95) {
    let slot: PoolPulse | null = null;
    let oldest = -1;
    for (const p of this.pulses) {
      if (!p.active) { slot = p; break; }
      const adv = p.age / p.life;
      if (adv > oldest) { oldest = adv; slot = p; }
    }
    if (!slot) return;
    slot.active = true; slot.age = 0; slot.life = Math.max(0.02, life); slot.from = from; slot.to = to; slot.alpha = opacity;
    slot.mat.color.set(color as THREE.ColorRepresentation);
    slot.mat.opacity = opacity;
    slot.sprite.position.copy(pos);
    slot.sprite.scale.setScalar(from);
    slot.sprite.visible = true;
  }

  /**
   * Pooled dynamic light burst. Muzzle flashes, rocket exhaust and blasts light the arena for real
   * (ground, walls, fighters) and fade out fast. The pool is tiny: three lights on full quality, one
   * on the lite path, reused oldest-first so there is never more than one allocation per slot.
   */
  private flashLight(pos: THREE.Vector3, color: number | string, peak: number, life: number, distance: number) {
    const max = this.quality < 0.5 ? 1 : MAX_FLASH;
    if (this.flashPool.length < MAX_FLASH) {
      const light = new THREE.PointLight(0xffffff, 0, distance, 1.8);
      light.castShadow = false;
      this.scene.add(light);
      this.flashPool.push({ light, age: 0, life: 0, peak: 0 });
    }
    const usable = Math.min(max, this.flashPool.length);
    let slot: FlashLight | null = null;
    for (let i = 0; i < usable; i++) {
      const f = this.flashPool[i];
      if (f.age >= f.life) { slot = f; break; }
      if (!slot || f.age / f.life > slot.age / slot.life) slot = f;
    }
    if (!slot) return;
    slot.light.position.copy(pos);
    slot.light.color.set(color as THREE.ColorRepresentation);
    slot.light.distance = distance;
    slot.light.intensity = peak;
    slot.age = 0;
    slot.life = life;
    slot.peak = peak;
  }

  private groundRing(pos: THREE.Vector3, color: number | string, from: number, to: number, life: number, opacity = 0.8) {
    let slot: PoolRing | null = null;
    let oldest = -1;
    for (const r of this.rings) {
      if (!r.active) { slot = r; break; }
      const adv = r.age / r.life;
      if (adv > oldest) { oldest = adv; slot = r; }
    }
    if (!slot) return;
    slot.active = true; slot.age = 0; slot.life = Math.max(0.02, life); slot.from = from; slot.to = to; slot.alpha = opacity;
    slot.mat.color.set(color as THREE.ColorRepresentation);
    slot.mat.opacity = opacity;
    slot.mesh.position.set(pos.x, 0.045, pos.z);
    slot.mesh.scale.setScalar(from);
    slot.mesh.visible = true;
  }

  private textTexture(text: string, color: string, big: boolean): THREE.CanvasTexture {
    const key = text + '|' + color + '|' + (big ? '1' : '0');
    const hit = this.floatTex.get(key);
    if (hit) return hit;
    const c = document.createElement('canvas');
    c.width = 512; c.height = 192;
    const ctx = c.getContext('2d')!;
    ctx.font = '900 ' + (big ? 104 : 76) + 'px "Cinzel", Georgia, serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 12; ctx.strokeStyle = 'rgba(5,6,12,0.92)';
    ctx.strokeText(text, 256, 100);
    ctx.fillStyle = color;
    ctx.shadowColor = color; ctx.shadowBlur = 18;
    ctx.fillText(text, 256, 100);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.floatTex.set(key, tex);
    this.floatOrder.push(key);
    // bounded cache: amounts are integers so the set is naturally small, but never let it grow forever
    while (this.floatOrder.length > FLOAT_CACHE_MAX) {
      const old = this.floatOrder.shift()!;
      const t = this.floatTex.get(old);
      if (t) { t.dispose(); this.floatTex.delete(old); }
    }
    return tex;
  }

  floatText(pos: THREE.Vector3, text: string, color: string, big = false) {
    let slot: PoolFloat | null = null;
    let oldest = -1;
    for (const f of this.floats) {
      if (!f.active) { slot = f; break; }
      const adv = f.age / f.life;
      if (adv > oldest) { oldest = adv; slot = f; }
    }
    if (!slot) return;
    const tex = this.textTexture(text, color, big);
    slot.active = true; slot.age = 0; slot.life = big ? 1.15 : 0.8;
    slot.y0 = pos.y; slot.rise = big ? 2.0 : 1.35;
    const scale = big ? 2.9 : 1.8;
    slot.sx = scale * 2.66; slot.sy = scale;
    slot.mat.map = tex;
    slot.mat.opacity = 1;
    slot.mat.needsUpdate = true;
    slot.sprite.position.copy(pos);
    slot.sprite.scale.set(slot.sx, slot.sy, 1);
    slot.sprite.visible = true;
  }

  /** Pooled blood splat on the floor. */
  private bloodDecal(x: number, z: number, radius: number, life = 7) {
    const i = this.decalN++ % this.decals.length;
    const d = this.decals[i];
    d.active = true; d.age = 0; d.life = life; d.alpha = 0.86; d.grow = 0.22;
    d.mat.map = this.splats[(this.decalN + i) % this.splats.length];
    d.mat.color.setHex(0x8a0d1a);
    d.mat.opacity = d.alpha;
    d.mesh.position.set(x, 0.035 + (i % 7) * 0.0008, z);
    d.mesh.rotation.z = (i * 2.399) % (Math.PI * 2);
    d.mesh.scale.set(radius, radius, 1);
    d.mesh.visible = true;
  }

  // ── pixel particle emitters ───────────────────────────────────────────────

  private shards(field: PxField, pos: THREE.Vector3, color: number | string, count: number, o: ShardOpts = {}) {
    const n = Math.round(count);
    if (n < 1) return;
    const c = this.tmpColor.set(color as THREE.ColorRepresentation);
    const speed = o.speed ?? 6;
    const life = o.life ?? 0.5;
    const size = o.size ?? 0.17;
    const up = o.up ?? 1.5;
    const spread = o.spread ?? 0.7;
    const gravity = o.gravity ?? 8;
    const drag = o.drag ?? 1.8;
    const bounce = o.bounce ?? 0.3;
    const grow = o.grow ?? -0.35;
    const alpha = o.alpha ?? 1;
    const fadeIn = o.fadeIn ? 1 : 0;
    const jit = o.jitter ?? 0.08;
    const svar = o.sizeVar ?? 0.5;
    const lvar = o.lifeVar ?? 0.35;
    const cone = o.cone ?? 0.9;
    const coneAng = o.dirX !== undefined && o.dirZ !== undefined ? Math.atan2(o.dirX, o.dirZ) : 0;
    for (let i = 0; i < n; i++) {
      const s = speed * (0.3 + Math.random() * 0.8);
      let vx: number, vy: number, vz: number;
      let ox = (Math.random() - 0.5) * 2 * jit, oy = (Math.random() - 0.5) * 2 * jit, oz = (Math.random() - 0.5) * 2 * jit;
      if (o.dirX !== undefined && o.dirZ !== undefined) {
        const ang = coneAng + (Math.random() - 0.5) * 2 * cone;
        vx = Math.sin(ang) * s;
        vz = Math.cos(ang) * s;
        vy = up * (0.25 + Math.random() * 0.9) + (Math.random() - 0.3) * s * 0.38;
      } else if (o.shell) {
        // outward burst: each block flies radially from the centre with a little scatter
        const th = Math.random() * Math.PI * 2;
        const ph = Math.acos(2 * Math.random() - 1);
        const rr = o.jitter ?? 0.3;
        ox = Math.sin(ph) * Math.cos(th) * rr; oy = Math.cos(ph) * rr * 0.7 + 0.25; oz = Math.sin(ph) * Math.sin(th) * rr;
        vx = Math.sin(ph) * Math.cos(th) * s;
        vy = Math.cos(ph) * s * spread + up * (0.4 + Math.random() * 0.8);
        vz = Math.sin(ph) * Math.sin(th) * s;
      } else {
        const th = Math.random() * Math.PI * 2;
        const ph = Math.acos(2 * Math.random() - 1);
        vx = Math.sin(ph) * Math.cos(th) * s;
        vy = Math.cos(ph) * s * spread + up * (0.4 + Math.random() * 0.8);
        vz = Math.sin(ph) * Math.sin(th) * s;
      }
      const lf = life * (1 - lvar * Math.random());
      const sz = size * (1 - svar * 0.5 + Math.random() * svar);
      field.spawn(pos.x + ox, Math.max(0.05, pos.y + oy), pos.z + oz, vx, vy, vz, lf, sz, c.r, c.g, c.b, gravity, drag, bounce, grow, alpha, fadeIn);
    }
  }

  /** Additive glowing pixel spray (hot sparks, fire). */
  private spawnSparks(pos: THREE.Vector3, color: number | string, count: number, opts: { speed?: number; life?: number; gravity?: number; size?: number; up?: number; spread?: number; opacity?: number } = {}) {
    const n = Math.max(1, Math.round(count * this.quality));
    this.shards(this.add, pos, color, n, {
      speed: opts.speed, life: opts.life, size: opts.size, up: opts.up, spread: opts.spread,
      gravity: opts.gravity ?? 8, drag: 1.8, alpha: opts.opacity ?? 1, bounce: 0.35, grow: -0.45,
    });
  }

  /** Pixel blood: chunky crimson blocks that arc, bounce and settle on the floor. */
  private blood(pos: THREE.Vector3, count: number, scale = 1, spread = 1) {
    const n = Math.max(3, Math.round(count * Math.max(0.55, this.quality)));
    for (let i = 0; i < n; i++) {
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      const s = (2.6 + Math.random() * 4.2) * scale;
      const vx = Math.sin(ph) * Math.cos(th) * s;
      const vz = Math.sin(ph) * Math.sin(th) * s;
      const vy = Math.abs(Math.cos(ph)) * s * 0.75 * spread + 0.9 + Math.random() * 1.6;
      const sz = (0.09 + Math.random() * 0.13) * (0.8 + 0.45 * scale);
      const life = 0.55 + Math.random() * 0.55;
      // alternate between bright arterial red and darker clotted tones
      const bright = Math.random() < 0.55;
      this.tmpColor.set(bright ? '#c8142a' : '#7d0b18');
      const c = this.tmpColor;
      const j = 0.1;
      this.norm.spawn(pos.x + (Math.random() - 0.5) * j, Math.max(0.06, pos.y + (Math.random() - 0.5) * j), pos.z + (Math.random() - 0.5) * j,
        vx, vy, vz, life, sz, c.r, c.g, c.b, 16, 1.1, 0.2, -0.15, 1, 0);
    }
  }

  /** Pixel smoke/dust puff (normal blend, grows and drifts up). */
  private smoke(pos: THREE.Vector3, color: number | string, count: number, o: { speed?: number; size?: number; life?: number; up?: number; grow?: number; alpha?: number; shell?: boolean; jitter?: number } = {}) {
    const n = Math.max(1, Math.round(count * Math.max(0.4, this.quality)));
    this.shards(this.norm, pos, color, n, {
      speed: o.speed ?? 2.2, life: o.life ?? 0.9, size: o.size ?? 0.42, up: o.up ?? 1.0, spread: 0.75,
      gravity: -0.6, drag: 1.6, bounce: 0, grow: o.grow ?? 0.9, alpha: o.alpha ?? 0.7, fadeIn: true,
      shell: o.shell, jitter: o.jitter ?? 0.2, sizeVar: 0.6, lifeVar: 0.45,
    });
  }

  // ── semantic bursts ───────────────────────────────────────────────────────

  deflect(pos: THREE.Vector3, heavy = false, color = '#ffe2a6', wp?: WeaponKind) {
    const q = Math.max(0.55, this.quality);
    const big = heavy || wp === 'bazooka';
    this.spawnSparks(pos, 0xfff2cf, (big ? 46 : 32) * q, { speed: big ? 9 : 7, life: 0.5, size: 0.2, up: 2.0 });
    this.spawnSparks(pos, color, (big ? 24 : 16) * q, { speed: 5, life: 0.42, size: 0.15, up: 1.2 });
    this.pulse(pos, 0xfff1d0, 0.7, big ? 6.6 : 4.6, 0.22, 1);
    this.pulse(pos, 0xffb85c, 0.4, big ? 10 : 7, 0.34, 0.5);
    this.pulse(pos, color, 0.6, 3.4, 0.3, 0.5);
    if (big) {
      // a deflected rocket/bullet scatters embers and a ring of sparks
      this.pulse(pos, 0xff8a4c, 0.5, 8.5, 0.42, 0.6);
      this.groundRing(pos, 0xffd9a0, 0.5, 5.5, 0.4, 0.7);
      this.flashLight(pos, 0xffe2b0, 38, 0.22, 14);
    }
  }

  block(pos: THREE.Vector3, wp?: WeaponKind) {
    const q = Math.max(0.55, this.quality);
    const big = wp === 'bazooka';
    this.spawnSparks(pos, 0xffb066, (big ? 30 : 14) * q, { speed: big ? 7.5 : 4.4, life: big ? 0.5 : 0.38, size: big ? 0.17 : 0.14, up: big ? 1.8 : 1.0 });
    this.pulse(pos, 0xffa050, 0.4, big ? 4.2 : 2.3, big ? 0.24 : 0.18, 0.7);
    if (big) {
      this.pulse(pos, 0xfff0cf, 0.4, 2.6, 0.14, 0.9);
      this.smoke(pos, '#5a514c', 7, { speed: 2.6, size: 0.36, life: 0.7, up: 0.9, alpha: 0.55 });
      this.groundRing(pos, 0xffb066, 0.4, 4.6, 0.36, 0.6);
    }
  }

  /**
   * Health-damage impact. Steel hits throw hot sparks plus pixel blood; a mallet thumps pink;
   * a flintlock bullet lands as a bright gunmetal-and-gold burst with a tight blood spray; the
   * bazooka's direct hit is mostly the blast itself, so it just sprays blood here.
   */
  hit(pos: THREE.Vector3, heavy = false, color = '#ff5a5a', wp: WeaponKind = 'sword') {
    const q = Math.max(0.55, this.quality);
    if (wp === 'bazooka') {
      this.blood(pos, 26, 1.35, 1.2);
      this.spawnSparks(pos, 0xff9a4a, 12 * q, { speed: 8, life: 0.45, size: 0.2, up: 2.2 });
      return;
    }
    if (wp === 'pistol') {
      this.pulse(pos, 0xfff1c8, 0.55, 2.9, 0.13, 1);
      this.pulse(pos, 0xffc46a, 0.3, 1.7, 0.2, 0.6);
      this.shards(this.add, pos, 0xffe6a8, Math.round(18 * q), { speed: 8.5, life: 0.32, size: 0.14, up: 0.9, gravity: 9, drag: 2.2, grow: -0.5 });
      this.shards(this.add, pos, '#ff9a3c', Math.round(8 * q), { speed: 4.5, life: 0.4, size: 0.11, up: 1.0 });
      this.smoke(pos, '#6a625c', 4, { speed: 1.6, size: 0.28, life: 0.5, up: 0.7, alpha: 0.45, jitter: 0.1 });
      this.blood(pos, 14, 1.0, 0.85);
      return;
    }
    if (wp === 'mallet') {
      this.shards(this.add, pos, 0xffd27a, Math.round((heavy ? 18 : 12) * q), { speed: heavy ? 7.5 : 5.4, life: 0.42, size: 0.16, up: 1.6 });
      this.pulse(pos, 0xff8fc0, 0.45, heavy ? 3.4 : 2.4, 0.18, 0.85);
      this.blood(pos, heavy ? 9 : 5, 0.75, 0.6);
      return;
    }
    // steel
    this.spawnSparks(pos, 0xff6b4a, (heavy ? 28 : 15) * q, { speed: heavy ? 8 : 5.6, life: 0.46, size: 0.16, up: 1.3 });
    this.spawnSparks(pos, color, (heavy ? 14 : 8) * q, { speed: 4.6, life: 0.5, size: 0.13, up: 1.5 });
    this.pulse(pos, 0xff5a3c, 0.4, heavy ? 3.8 : 2.6, 0.16, 0.78);
    this.blood(pos, heavy ? 28 : 15, heavy ? 1.15 : 0.9, heavy ? 1.0 : 0.72);
    if (heavy) this.bloodDecal(pos.x + (Math.random() - 0.5) * 0.5, pos.z + (Math.random() - 0.5) * 0.5, 1.1 + Math.random() * 0.5, 7);
  }

  deathblow(pos: THREE.Vector3, color = '#ff4b5f', gx?: number, gz?: number) {
    const q = Math.max(0.55, this.quality);
    // arterial spray in the victim's colour, then a heavy pixel blood splatter and a floor pool
    this.shards(this.add, pos, 0xff405c, Math.round(60 * q), { speed: 11, life: 0.85, size: 0.25, up: 2.8, grow: -0.5 });
    this.shards(this.add, pos, 0xffe3a8, Math.round(30 * q), { speed: 6.5, life: 0.65, size: 0.19, up: 2.1 });
    // the piercing thrust: a tight fan of dark blood thrown straight out from the wound, then
    // two fat wet bursts up the torso so the splatter reads as a real gush, not a puff
    this.blood(pos, 44, 1.7, 1.35);
    this.blood(pos.clone().setY(pos.y + 0.35), 30, 1.2, 1.05);
    this.tmpColor.set('#5e0812');
    for (let i = 0; i < Math.round(14 * q); i++) {
      const a = Math.random() * Math.PI * 2, sp = 1.6 + Math.random() * 3.2;
      this.norm.spawn(pos.x, pos.y + (Math.random() - 0.4) * 0.6, pos.z, Math.cos(a) * sp, 0.4 + Math.random() * 1.2, Math.sin(a) * sp,
        0.7 + Math.random() * 0.5, 0.12 + Math.random() * 0.1, 0.37, 0.03, 0.07, 14, 1.2, 0.2, 0.25, 0.92, 0);
    }
    this.bloodDecal(gx ?? pos.x, gz ?? pos.z, 2.4 + Math.random() * 0.6, 9);
    const ox = (gx ?? pos.x) + (Math.random() - 0.5) * 1.6, oz = (gz ?? pos.z) + (Math.random() - 0.5) * 1.6;
    this.bloodDecal(ox, oz, 0.9 + Math.random() * 0.5, 8);
    this.pulse(pos, 0xff3f5a, 0.8, 12.5, 0.4, 0.95);
    this.pulse(pos, 0xfff0cf, 0.6, 7, 0.25, 1);
    this.pulse(pos, color, 0.8, 7.5, 0.6, 0.6);
    this.groundRing(pos, 0xff4b5f, 0.8, 11, 0.7, 0.9);
    this.groundRing(pos, 0xffd0c0, 0.4, 5.5, 0.4, 0.7);
    this.flashLight(pos, 0xff5266, 40, 0.32, 16);
  }

  breakPosture(pos: THREE.Vector3, color = '#ffd27a') {
    const q = Math.max(0.55, this.quality);
    this.spawnSparks(pos, 0xffe6ae, 40 * q, { speed: 8, life: 0.75, size: 0.22, up: 2.4 });
    this.spawnSparks(pos, color, 20 * q, { speed: 5.5, life: 0.65, size: 0.17, up: 1.8 });
    this.pulse(pos, 0xffd68a, 0.7, 9, 0.36, 0.95);
    this.pulse(pos, color, 0.6, 6.5, 0.55, 0.65);
    this.groundRing(pos, 0xffd27a, 0.6, 8, 0.55, 0.75);
  }

  kill(pos: THREE.Vector3, color = '#ff6b6b', gx?: number, gz?: number) {
    const q = Math.max(0.55, this.quality);
    this.spawnSparks(pos, 0xffd9a0, 30 * q, { speed: 6.5, life: 0.9, size: 0.2, up: 2.8 });
    this.spawnSparks(pos, color, 26 * q, { speed: 7.5, life: 0.8, size: 0.2, up: 2.5 });
    this.blood(pos, 34, 1.3, 1.1);
    this.bloodDecal(gx ?? pos.x, gz ?? pos.z, 1.7 + Math.random() * 0.5, 9);
    this.pulse(pos, color, 0.7, 8, 0.5, 0.8);
    this.groundRing(pos, color, 0.7, 9, 0.6, 0.65);
  }

  heal(pos: THREE.Vector3, color = '#8ef0ae') {
    for (let i = 0; i < 3; i++) {
      const p = pos.clone();
      p.x += (Math.random() - 0.5) * 0.5;
      p.z += (Math.random() - 0.5) * 0.5;
      if (i === 2) p.y += 0.4;
      this.spawnSparks(p, color, 12, { speed: 1.4, life: 1.0, size: 0.16, up: 3.2, gravity: -2.5, spread: 0.4 });
    }
    this.pulse(pos, 0x9cf5b8, 0.5, 4.2, 0.45, 0.55);
    this.groundRing(pos, 0x8ef0ae, 0.5, 4.2, 0.65, 0.6);
  }

  /**
   * Sekiro-style resurrection: the fallen fighter spends a charge and rises again. A crimson
   * ring blossoms across the floor with two tighter shock rings inside it, embers well up in a
   * column around the body (blood-red at the base, gold mid, white-hot tips), dark smoke curls
   * off the legs, a spray of blood burns upward and the scene flashes red-gold for a beat.
   */
  resurrect(pos: THREE.Vector3, color = '#ffd27a') {
    const q = Math.max(0.55, this.quality);
    const base = new THREE.Vector3(pos.x, 0, pos.z);
    const torso = pos.clone().setY(pos.y + 1.05);
    // floor shock rings: wide crimson blossom, tighter colour ring, white-hot snap
    this.groundRing(base, 0xff2f4d, 0.7, 10, 0.95, 0.92);
    this.groundRing(base, color, 0.5, 6.4, 0.65, 0.82);
    this.groundRing(base, 0xffe7c2, 0.3, 3.2, 0.36, 0.95);
    // torso glows: crimson bloom, gold halo, white core
    this.pulse(torso, 0xff3350, 0.8, 8.2, 0.6, 0.72);
    this.pulse(torso, color, 0.6, 5.6, 0.5, 0.6);
    this.pulse(pos.clone().setY(pos.y + 1.3), 0xfff1d6, 0.55, 4.6, 0.4, 0.95);
    // upwelling ember column: three concentric shells, rising and widening
    for (let i = 0; i < 3; i++) {
      const shellR = 0.3 + i * 0.34;
      const n = Math.max(2, Math.round(10 * q));
      for (let k = 0; k < n; k++) {
        const a = Math.random() * Math.PI * 2;
        const r = shellR * (0.35 + Math.random() * 0.75);
        const x = pos.x + Math.cos(a) * r, z = pos.z + Math.sin(a) * r;
        const y = 0.12 + Math.random() * 0.55;
        const vy = 2.6 + Math.random() * 3.4 + i * 0.7;
        if (i === 2) this.tmpColor.setRGB(1, 0.93, 0.8);
        else if (i === 1) this.tmpColor.setRGB(1, 0.72, 0.38);
        else this.tmpColor.setRGB(1, 0.22, 0.3);
        const c = this.tmpColor;
        const push = 0.35 + r * 0.5;
        this.add.spawn(x, y, z, Math.cos(a) * push, vy, Math.sin(a) * push,
          0.75 + Math.random() * 0.6, 0.12 + Math.random() * 0.1, c.r, c.g, c.b, -1.5, 0.6, 0, -0.3, 1, 1);
      }
    }
    // dark smoke curling up around the legs, lit from below by the glow
    this.smoke(base.clone().setY(0.35), '#2c1a22', Math.round(11 * q), { speed: 1.9, size: 0.44, life: 1.05, up: 1.5, alpha: 0.58, shell: true, jitter: 0.55 });
    this.smoke(base.clone().setY(0.5), '#6b3a3f', Math.round(6 * q), { speed: 1.2, size: 0.34, life: 0.8, up: 1.8, alpha: 0.45, jitter: 0.3 });
    // blood knocked loose by the shock, burning away upward
    this.blood(torso, 18, 1.0, 1.2);
    // warm flashes so the world itself lights up red-gold for a beat
    this.flashLight(torso, 0xff4d5f, 48, 0.52, 18);
    this.flashLight(base.clone().setY(0.3), 0xffd27a, 28, 0.38, 12);
  }

  spawn(pos: THREE.Vector3, color = '#bcd0ff') {
    this.pulse(pos, color, 0.4, 5, 0.5, 0.5);
    this.groundRing(pos, color, 0.6, 5, 0.55, 0.5);
    this.spawnSparks(pos, 0xcfe0ff, 14, { speed: 2.2, life: 0.7, size: 0.14, up: 2.6, gravity: -1.2 });
  }

  dodgeDust(pos: THREE.Vector3, color = '#9fb7da') {
    this.shards(this.norm, pos, color, Math.round(9 * Math.max(0.5, this.quality)), { speed: 1.6, life: 0.42, size: 0.3, up: 0.6, gravity: 1.5, drag: 2.4, bounce: 0, grow: 0.8, alpha: 0.45, fadeIn: true, jitter: 0.15 });
  }

  /** Small low puff kicked up by a running footfall. `strength` scales count and speed. */
  footDust(pos: THREE.Vector3, strength = 1) {
    const q = Math.max(0.5, this.quality);
    this.shards(this.norm, pos, '#8b93ab', Math.max(1, Math.round(3 * q * strength)), { speed: 0.9 * strength, life: 0.34, size: 0.2, up: 0.55, gravity: 1.6, drag: 3, bounce: 0, grow: 1.1, alpha: 0.32 * Math.min(1, strength), fadeIn: true, jitter: 0.14 });
  }

  jumpDust(pos: THREE.Vector3) {
    this.shards(this.norm, pos, '#8e9dc4', Math.round(7 * Math.max(0.5, this.quality)), { speed: 1.4, life: 0.36, size: 0.26, up: 0.5, gravity: 1.8, drag: 2.4, bounce: 0, grow: 0.8, alpha: 0.42, fadeIn: true, jitter: 0.12 });
  }

  guardFlash(pos: THREE.Vector3, color = '#bcd0ff') {
    this.pulse(pos, color, 0.35, 1.7, 0.16, 0.55);
  }

  /** Bullet running out of range / striking the world: a small pixel dust puff and a few sparks. */
  impactDust(pos: THREE.Vector3, _kind: 'bullet' | 'rocket' = 'bullet', wp?: WeaponKind) {
    const q = Math.max(0.5, this.quality);
    const col = wp === 'pistol' ? '#cfc2a4' : '#a89c8a';
    this.smoke(pos, col, 6, { speed: 1.8, size: 0.26, life: 0.55, up: 0.8, alpha: 0.55, jitter: 0.08 });
    this.spawnSparks(pos, 0xffe0a0, 5 * q, { speed: 4.5, life: 0.24, size: 0.11, up: 0.8 });
  }

  // ── trick weapons ──────────────────────────────────────────────────────────

  /** Comic flourish when a heavy draw pulls a trick weapon out of the sleeve. */
  trickDraw(pos: THREE.Vector3, wp: WeaponKind) {
    const color = TRICK_COLORS[wp] ?? '#ffd27a';
    const k = wp === 'bazooka' ? 1.35 : 1;
    this.pulse(pos, color, 0.35, 3.1 * k, 0.36, 0.9);
    this.pulse(pos, 0xfff2d8, 0.2, 1.5 * k, 0.2, 0.95);
    this.spawnSparks(pos, color, 14 * k, { speed: 4.6 * k, life: 0.5, size: 0.17, up: 1.8 });
    this.groundRing(pos, color, 0.5, 3.4 * k, 0.45, 0.55);
    if (wp !== 'mallet') this.flashLight(pos, color, wp === 'bazooka' ? 46 : 28, 0.4, wp === 'bazooka' ? 15 : 10);
  }

  /**
   * Pixel-art muzzle flash: a hard square burst of fire pixels, hot core blocks and a short forward
   * cone of sparks along the barrel. Small for the flintlock, wide and long for the bazooka.
   */
  muzzleFlash(pos: THREE.Vector3, color = '#ffd27a', big = false, yaw = 0) {
    const qk = Math.max(0.55, this.quality);
    const dx = Math.sin(yaw), dz = Math.cos(yaw);
    // soft glow cores (pixel radial texture)
    this.pulse(pos, color, 0.3, big ? 4.2 : 1.9, big ? 0.18 : 0.12, 1);
    this.pulse(pos, 0xfff4d6, 0.2, big ? 2.3 : 1.2, big ? 0.12 : 0.09, 1);
    // chunky fire blocks bursting out of the barrel and a little forward
    const nFire = Math.round((big ? 30 : 13) * qk);
    this.shards(this.add, pos, color, nFire, { dirX: dx, dirZ: dz, cone: big ? 0.55 : 0.75, speed: big ? 7.5 : 5.2, life: big ? 0.3 : 0.2, size: big ? 0.34 : 0.2, up: 0.3, gravity: 0.5, drag: 4.5, bounce: 0, grow: -0.6, jitter: 0.12, sizeVar: 0.7 });
    this.shards(this.add, pos, 0xfff6dc, Math.round((big ? 16 : 8) * qk), { dirX: dx, dirZ: dz, cone: big ? 0.4 : 0.6, speed: big ? 11 : 7, life: big ? 0.26 : 0.17, size: big ? 0.2 : 0.13, up: 0.2, gravity: 1, drag: 3.5, bounce: 0, grow: -0.5, jitter: 0.06 });
    // forward streak sparks along the barrel line
    for (let i = 0; i < (big ? 8 : 4); i++) {
      const d = 0.4 + Math.random() * (big ? 1.6 : 0.8);
      this.tmpColor.set(color);
      const c = this.tmpColor;
      this.add.spawn(pos.x + dx * d, pos.y, pos.z + dz * d, dx * (big ? 15 : 11), (Math.random() - 0.5) * 0.8, dz * (big ? 15 : 11), 0.1 + Math.random() * 0.07, big ? 0.13 : 0.09, c.r, c.g, c.b, 0, 2, 0, -0.5, 1, 0);
    }
    if (big) {
      // smoke blanket rolling off the bazooka's back blast
      this.smoke(pos, '#7a716a', 10, { speed: 2.6, size: 0.5, life: 0.85, up: 0.7, alpha: 0.55, jitter: 0.2 });
      this.groundRing(pos, color, 0.4, 4.6, 0.32, 0.6);
    }
    // the barrel flash throws warm light onto the ground and anyone standing in front of it
    this.flashLight(pos, color, big ? 85 : 42, big ? 0.26 : 0.14, big ? 18 : 11);
  }

  /** Rubber-chicken squeak puff at the feet/hands when the mallet is drawn. */
  squeakPuff(pos: THREE.Vector3) {
    this.pulse(pos, 0xff8fc0, 0.25, 1.6, 0.25, 0.65);
    this.spawnSparks(pos, 0xffc2dd, 8, { speed: 2.2, life: 0.45, size: 0.15, up: 1.5, gravity: -1 });
  }

  /**
   * Pixelated bazooka blast sized to the server AoE radius r: a hard expanding fireball built
   * from big square fire blocks (white-hot -> yellow -> orange -> red -> smoke), flying embers,
   * ground rings and a real light bloom. Counts have a floor so the blast still reads at low quality.
   */
  rocketBoom(pos: THREE.Vector3, r: number, id?: string) {
    const k = Math.max(0.7, Math.min(1.6, r / 3.1));
    const qk = Math.max(0.5, this.quality);
    const core = pos.clone().setY(Math.max(0.55, pos.y));
    // layered glow cores (pixel radial)
    this.pulse(core, 0xfff6e0, 0.6, r * 3.0 * k, 0.2, 1);
    this.pulse(core, 0xffd27a, 0.8, r * 5.2 * k, 0.34, 0.95);
    this.pulse(core, 0xff7a3c, 1.0, r * 7.2 * k, 0.5, 0.75);
    this.pulse(core, 0x5a463c, 1.0, r * 8.6 * k, 0.95, 0.36);
    // fireball blocks: white-hot core, then yellow / orange / red shells flying outward
    const fb = { shell: true, spread: 0.62, gravity: -1.2, drag: 2.6, bounce: 0, grow: 0.35, lifeVar: 0.45, sizeVar: 0.7, jitter: 0.45 * k };
    this.shards(this.add, core, 0xfff3d0, Math.round(14 * k * qk) + 6, { ...fb, speed: r * 1.5, life: 0.3, size: 0.62 * k, up: 0.2, gravity: -1.5 });
    this.shards(this.add, core, 0xffc24a, Math.round(26 * k * qk) + 8, { ...fb, speed: r * 2.1, life: 0.42, size: 0.56 * k, up: 0.4 });
    this.shards(this.add, core, 0xff7a2e, Math.round(30 * k * qk) + 8, { ...fb, speed: r * 2.8, life: 0.55, size: 0.5 * k, up: 0.6, gravity: -0.4 });
    this.shards(this.add, core, 0xc8341c, Math.round(20 * k * qk) + 6, { ...fb, speed: r * 3.4, life: 0.6, size: 0.4 * k, up: 0.8, gravity: 1.5, grow: 0.2 });
    // embers: small fast sparks with gravity
    this.spawnSparks(core, 0xffd27a, 54 * k, { speed: 14 * k, life: 0.8, size: 0.2, up: 3.4 });
    this.spawnSparks(core, 0xff7a3c, 36 * k, { speed: 10 * k, life: 0.7, size: 0.17, up: 2.6 });
    // thick pixel smoke: dark, grows, drifts up and fades slowly
    const sm = { shell: true, grow: 1.15, fadeIn: true, lifeVar: 0.4, sizeVar: 0.6, jitter: 0.6 * k, gravity: -1.4, drag: 1.8, bounce: 0, up: 1.4 };
    this.shards(this.norm, core, 0x3a322e, Math.round(18 * k * qk) + 6, { ...sm, speed: r * 1.6, life: 1.25, size: 0.8 * k, alpha: 0.72 });
    this.shards(this.norm, core, 0x6a5c52, Math.round(14 * k * qk) + 4, { ...sm, speed: r * 2.2, life: 1.0, size: 0.62 * k, alpha: 0.6, up: 0.8 });
    // scorch: dirt and rock chips kicked up low
    this.shards(this.norm, core, 0x2c2622, Math.round(14 * k * qk) + 4, { speed: 6.5 * k, life: 0.85, size: 0.2, up: 2.6, gravity: 15, drag: 1.0, bounce: 0.25, grow: -0.2, alpha: 1, jitter: 0.3 * k });
    this.groundRing(core, 0xffb066, r * 0.5, r * 3.2, 0.55, 0.85);
    this.groundRing(core, 0xfff0cf, r * 0.3, r * 2.0, 0.32, 0.75);
    this.groundRing(core, 0x4a3f38, r * 0.8, r * 4.2, 0.9, 0.5);
    // a fireball bloom that washes the whole ring in orange before it dies down
    this.flashLight(core, 0xff9a55, 150 * k, 0.55, 26 * Math.min(1.4, k));
    void id;
  }

  // ── trick projectiles (positions come from the server snapshots) ───────────

  setProjectiles(projs: ProjSnap[] | undefined) {
    this.projectiles = projs ?? [];
  }

  private buildRocket(): RocketFx {
    const A = getRocketAssets();
    const group = new THREE.Group();
    const body = new THREE.Mesh(A.body, A.matBody);
    body.rotation.x = Math.PI / 2;
    group.add(body);
    const nose = new THREE.Mesh(A.nose, A.matNose);
    nose.rotation.x = Math.PI / 2;
    nose.position.z = 0.62;
    group.add(nose);
    const band = new THREE.Mesh(A.band, A.matBand);
    band.rotation.x = Math.PI / 2;
    band.position.z = 0.28;
    group.add(band);
    for (let i = 0; i < 4; i++) {
      const fin = new THREE.Mesh(A.fin, A.matFin);
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      fin.position.set(Math.cos(a) * 0.14, Math.sin(a) * 0.14, -0.36);
      fin.rotation.z = a - Math.PI / 2;
      group.add(fin);
    }
    const glowMat = new THREE.SpriteMaterial({ map: this.glow, color: 0xffa050, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const glow = new THREE.Sprite(glowMat);
    glow.position.z = -0.58;
    glow.scale.setScalar(1.5);
    group.add(glow);
    this.scene.add(group);
    // exhaust ribbon: a world-space line from the tail up to the nozzle, so the rocket's path stays
    // readable even when the particle smoke is thinned out (potato tier)
    const trailGeo = new THREE.BufferGeometry();
    const trailPos = new THREE.BufferAttribute(new Float32Array(6), 3).setUsage(THREE.DynamicDrawUsage);
    trailGeo.setAttribute('position', trailPos);
    const trailMat = new THREE.LineBasicMaterial({ color: 0xff9a48, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const trail = new THREE.Line(trailGeo, trailMat);
    trail.frustumCulled = false;
    trail.visible = false;
    this.scene.add(trail);
    return { group, glowMat, pulseT: 0, age: 0, trail, trailPos, trailMat, ox: 0, oy: 0, oz: 0, yaw: 0, pitch: 0 };
  }

  private acquireRocket(pr: ProjSnap): RocketFx {
    const r = this.rocketPool.pop() ?? this.buildRocket();
    if (!r.group.parent) this.scene.add(r.group);
    r.group.visible = true;
    r.age = 0; r.pulseT = 0;
    r.yaw = pr.yaw; r.pitch = pr.pitch ?? 0;
    const cp0 = Math.cos(r.pitch);
    r.ox = pr.x - Math.sin(pr.yaw) * cp0 * 0.9;
    r.oy = pr.y + Math.sin(r.pitch) * 0.9;
    r.oz = pr.z - Math.cos(pr.yaw) * cp0 * 0.9;
    r.trail.visible = true;
    r.trailMat.opacity = 0.85;
    this.placeRocketTrail(r, 1);
    return r;
  }

  /** Tail follows the rocket at a fixed length, growing out of the launch point. */
  private placeRocketTrail(r: RocketFx, lenFactor: number) {
    const p = r.group.position;
    const cp = Math.cos(r.pitch);
    const dx = Math.sin(r.yaw) * cp, dy = -Math.sin(r.pitch), dz = Math.cos(r.yaw) * cp;
    const along = Math.max(0, (p.x - r.ox) * dx + (p.y - r.oy) * dy + (p.z - r.oz) * dz);
    const tailD = Math.max(0, along - ROCKET_TRAIL * lenFactor);
    r.trailPos.setXYZ(0, r.ox + dx * tailD, r.oy + dy * tailD, r.oz + dz * tailD);
    r.trailPos.setXYZ(1, p.x - dx * 0.45, p.y - dy * 0.45, p.z - dz * 0.45);
    r.trailPos.needsUpdate = true;
  }

  private releaseRocket(r: RocketFx) {
    r.group.visible = false;
    r.group.removeFromParent();
    r.group.position.set(0, -999, 0);
    r.trail.visible = false;
    if (this.rocketPool.length < ROCKET_POOL) this.rocketPool.push(r);
  }

  private buildTracer(): TracerFx {
    const geo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(new Float32Array(6), 3).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', posAttr);
    const mat = new THREE.LineBasicMaterial({ color: 0xffe9a8, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const line = new THREE.Line(geo, mat);
    line.frustumCulled = false;
    line.visible = false;
    this.scene.add(line);
    const headMat = new THREE.SpriteMaterial({ map: this.glow, color: 0xffe2a0, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const head = new THREE.Sprite(headMat);
    head.scale.setScalar(0.9);
    head.visible = false;
    this.scene.add(head);
    return { line, geo, posAttr, mat, head, headMat, seen: true, fade: 0, ox: 0, oy: 0, oz: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  }

  private acquireTracer(pr: ProjSnap): TracerFx {
    const fx = this.tracerPool.pop() ?? this.buildTracer();
    fx.yaw = pr.yaw; fx.pitch = pr.pitch ?? 0;
    const cp0 = Math.cos(fx.pitch);
    // the streak's tail starts a little behind the first sample so the trail reads from the muzzle
    fx.ox = pr.x - Math.sin(fx.yaw) * cp0 * 0.6; fx.oy = pr.y + Math.sin(fx.pitch) * 0.6; fx.oz = pr.z - Math.cos(fx.yaw) * cp0 * 0.6;
    fx.x = pr.x; fx.y = pr.y; fx.z = pr.z;
    fx.seen = true; fx.fade = 0;
    fx.mat.opacity = 0.95; fx.headMat.opacity = 0.95;
    fx.head.scale.setScalar(0.9);
    fx.line.visible = true; fx.head.visible = true;
    this.placeTracer(fx);
    return fx;
  }

  private releaseTracer(fx: TracerFx) {
    fx.line.visible = false; fx.head.visible = false;
    if (this.tracerPool.length < TRACER_POOL) this.tracerPool.push(fx);
  }

  /** Streak from the head back TRACER_LEN·lenFactor along the shot line; clamped at the origin so
   *  it grows out of the muzzle instead of snapping in at full length. */
  private placeTracer(fx: TracerFx, lenFactor = 1) {
    const cp = Math.cos(fx.pitch);
    const dx = Math.sin(fx.yaw) * cp, dy = -Math.sin(fx.pitch), dz = Math.cos(fx.yaw) * cp;
    const along = Math.max(0, (fx.x - fx.ox) * dx + (fx.y - fx.oy) * dy + (fx.z - fx.oz) * dz);
    const tailD = Math.max(0, along - TRACER_LEN * lenFactor);
    fx.posAttr.setXYZ(0, fx.ox + dx * tailD, fx.oy + dy * tailD, fx.oz + dz * tailD);
    fx.posAttr.setXYZ(1, fx.x, fx.y, fx.z);
    fx.posAttr.needsUpdate = true;
    fx.head.position.set(fx.x, fx.y, fx.z);
  }

  private syncProjectiles(dt: number) {
    const liveRockets = new Set<string>();
    const liveTracers = new Set<string>();
    for (const pr of this.projectiles) {
      if (pr.k === 1) {
        liveRockets.add(pr.id);
        let r = this.rockets.get(pr.id);
        if (!r) { r = this.acquireRocket(pr); this.rockets.set(pr.id, r); }
        r.age += dt;
        r.group.position.set(pr.x, pr.y, pr.z);
        r.yaw = pr.yaw; r.pitch = pr.pitch ?? 0;
        this.placeRocketTrail(r, 1);
        r.trailMat.opacity = 0.72 + Math.sin(r.age * 36) * 0.14;
        // Euler XYZ: z-spin (roll) first, then yaw, then pitch so the rocket noses along its 3D ray.
        r.group.rotation.y = pr.yaw;
        r.group.rotation.z = r.age * 9;
        r.group.rotation.x = pr.pitch ?? 0;
        r.glowMat.opacity = 0.78 + Math.sin(r.age * 42) * 0.2;
        r.pulseT -= dt;
        if (r.pulseT <= 0) {
          r.pulseT = 0.028;
          const rp = pr.pitch ?? 0, rcp = Math.cos(rp), rsp = Math.sin(rp);
          const dx = Math.sin(pr.yaw) * rcp, dz = Math.cos(pr.yaw) * rcp, dy = -rsp;
          const tx = pr.x - dx * 0.62, ty = pr.y - dy * 0.62, tz = pr.z - dz * 0.62;
          const tail = this.vTmp.set(tx, ty, tz);
          // exhaust: fire pixels at the nozzle, grey pixel smoke puffs trailing behind, embers
          this.pulse(tail, 0xffa050, 0.4, 1.5, 0.16, 0.75);
          this.shards(this.add, tail, 0xffb050, Math.round(4 * Math.max(0.5, this.quality)) + 1, { dirX: -dx, dirZ: -dz, cone: 0.35, speed: 5.5, life: 0.26, size: 0.22, up: 0.3 - rsp * 2.2, gravity: -0.5, drag: 3, bounce: 0, grow: -0.5, jitter: 0.08 });
          this.shards(this.norm, tail, 0x6f6660, Math.round(2 * Math.max(0.5, this.quality)) + 1, { dirX: -dx, dirZ: -dz, cone: 0.5, speed: 2.2, life: 0.7, size: 0.34, up: 0.6 - rsp * 2, gravity: -0.9, drag: 2.2, bounce: 0, grow: 1.2, alpha: 0.5, fadeIn: true, jitter: 0.1 });
          if (Math.random() < 0.5) this.spawnSparks(tail, 0xffd27a, 2, { speed: 3.4, life: 0.4, size: 0.12, up: 0.6, gravity: 2 });
        }
      } else {
        liveTracers.add(pr.id);
        let t = this.tracers.get(pr.id);
        if (!t) {
          t = this.acquireTracer(pr);
          this.tracers.set(pr.id, t);
          // muzzle spark burst where the bullet first appears
          this.spawnSparks(this.vTmp.set(pr.x, pr.y, pr.z), 0xffe2a0, 6, { speed: 5, life: 0.25, size: 0.13, up: 0.6 });
        }
        t.seen = true;
        t.yaw = pr.yaw; t.pitch = pr.pitch ?? 0;
        t.x = pr.x; t.y = pr.y; t.z = pr.z;
        this.placeTracer(t, 1);
        // tiny hot pixel trail shed along the bullet's path so the streak reads on every frame
        this.tmpColor.set('#ffe6a8');
        const c = this.tmpColor;
        const bp = pr.pitch ?? 0, bcp = Math.cos(bp);
        const bx = Math.sin(pr.yaw) * bcp, bz = Math.cos(pr.yaw) * bcp, by = -Math.sin(bp);
        for (let i = 0; i < 2; i++) {
          const d = 0.15 + Math.random() * 1.1;
          this.add.spawn(pr.x - bx * d + (Math.random() - 0.5) * 0.08, pr.y - by * d + (Math.random() - 0.5) * 0.06, pr.z - bz * d + (Math.random() - 0.5) * 0.08,
            (Math.random() - 0.5) * 0.5, 0.15 + Math.random() * 0.3, (Math.random() - 0.5) * 0.5, 0.16 + Math.random() * 0.14, 0.13 + Math.random() * 0.05, c.r, c.g, c.b, -0.4, 1.5, 0, -0.4, 0.85, 0);
        }
      }
    }
    for (const [id, r] of this.rockets) {
      if (!liveRockets.has(id)) { this.releaseRocket(r); this.rockets.delete(id); }
    }
    for (const [id, t] of this.tracers) {
      if (liveTracers.has(id)) continue;
      // the streak lingers after the bullet's last snapshot (hit point / target) and fades out
      if (t.seen) { t.seen = false; t.fade = 0; this.fadingTracers.push(t); }
      this.tracers.delete(id);
    }
    for (let i = this.fadingTracers.length - 1; i >= 0; i--) {
      const t = this.fadingTracers[i];
      t.fade += dt;
      const a = Math.max(0, 1 - t.fade / TRACER_LINGER);
      t.mat.opacity = 0.95 * a;
      t.headMat.opacity = 0.95 * a;
      t.head.scale.setScalar(0.9 * (0.5 + 0.5 * a));
      this.placeTracer(t, a);
      if (a <= 0) {
        this.releaseTracer(t);
        this.fadingTracers.splice(i, 1);
      }
    }
  }

  // ── sword trails ───────────────────────────────────────────────────────────

  updateTrail(id: string, base: THREE.Vector3, tip: THREE.Vector3, color: string, active: boolean, dt: number) {
    let tr = this.trails.get(id);
    if (!tr) {
      if (!active) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_TRAIL * 2 * 3), 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(MAX_TRAIL * 2 * 3), 3));
      const indices: number[] = [];
      for (let i = 0; i < MAX_TRAIL - 1; i++) {
        const a = i * 2, b = i * 2 + 1, c = i * 2 + 2, d = i * 2 + 3;
        indices.push(a, b, c, b, d, c);
      }
      geometry.setIndex(indices);
      geometry.setDrawRange(0, 0);
      const mat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, fog: false });
      const mesh = new THREE.Mesh(geometry, mat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 5;
      this.scene.add(mesh);
      tr = { samples: [], geometry, mesh, mat, color: new THREE.Color(color).lerp(new THREE.Color(0xffffff), 0.25), lastActive: 0 };
      this.trails.set(id, tr);
    }

    // age samples
    for (const s of tr.samples) s.age += dt;
    while (tr.samples.length && tr.samples[tr.samples.length - 1].age > TRAIL_LIFE) tr.samples.pop();

    if (active) {
      tr.lastActive = 0;
      const newest = tr.samples[0];
      const moved = !newest || newest.t.distanceToSquared(tip) > 0.0004 || newest.b.distanceToSquared(base) > 0.0004;
      if (moved) {
        tr.samples.unshift({ b: base.clone(), t: tip.clone(), age: 0 });
        if (tr.samples.length > MAX_TRAIL) tr.samples.length = MAX_TRAIL;
      }
    }

    const n = tr.samples.length;
    if (n < 2) {
      tr.geometry.setDrawRange(0, 0);
      return;
    }
    const pos = tr.geometry.attributes.position as THREE.BufferAttribute;
    const col = tr.geometry.attributes.color as THREE.BufferAttribute;
    for (let i = 0; i < n; i++) {
      const s = tr.samples[i];
      pos.setXYZ(i * 2, s.b.x, s.b.y, s.b.z);
      pos.setXYZ(i * 2 + 1, s.t.x, s.t.y, s.t.z);
      const fade = Math.max(0, 1 - s.age / TRAIL_LIFE);
      const a = Math.pow(fade, 1.6) * 0.95;
      // brighter along the tip, dimmer near the guard
      col.setXYZ(i * 2, tr.color.r * a * 0.35, tr.color.g * a * 0.35, tr.color.b * a * 0.35);
      col.setXYZ(i * 2 + 1, tr.color.r * a, tr.color.g * a, tr.color.b * a);
    }
    pos.needsUpdate = true; col.needsUpdate = true;
    tr.geometry.setDrawRange(0, (n - 1) * 6);
  }

  removeTrail(id: string) {
    const tr = this.trails.get(id);
    if (!tr) return;
    tr.geometry.dispose();
    tr.mat.dispose();
    tr.mesh.removeFromParent();
    this.trails.delete(id);
  }

  private vTmp = new THREE.Vector3();

  clear() {
    for (const id of [...this.trails.keys()]) this.removeTrail(id);
    this.add.clear();
    this.norm.clear();
    for (const p of this.pulses) { p.active = false; p.sprite.visible = false; p.mat.opacity = 0; }
    for (const r of this.rings) { r.active = false; r.mesh.visible = false; r.mat.opacity = 0; }
    for (const f of this.floats) { f.active = false; f.sprite.visible = false; f.mat.opacity = 0; }
    for (const d of this.decals) { d.active = false; d.mesh.visible = false; d.mat.opacity = 0; }
    for (const f of this.flashPool) { f.age = 0; f.life = 0; f.peak = 0; f.light.intensity = 0; }
    for (const r of this.rockets.values()) this.releaseRocket(r);
    for (const t of this.tracers.values()) this.releaseTracer(t);
    for (const t of this.fadingTracers) this.releaseTracer(t);
    this.rockets.clear(); this.tracers.clear(); this.fadingTracers.length = 0; this.projectiles = [];
  }

  update(dt: number, camera: THREE.Camera, viewH = 0) {
    // pixel size of the particle field follows the render-target height and field of view
    const proj = (camera as THREE.PerspectiveCamera).projectionMatrix;
    const focal = proj && proj.elements ? proj.elements[5] : 2;
    const scale = Math.max(60, focal * Math.max(1, viewH) * 0.5);
    this.add.setView(scale);
    this.norm.setView(scale);

    // in-flight trick shots (rockets + bullet streaks)
    this.syncProjectiles(dt);
    this.add.update(dt);
    this.norm.update(dt);

    // dynamic flash lights: peak at spawn, then fall off quickly
    for (const f of this.flashPool) {
      if (f.age >= f.life) { if (f.light.intensity !== 0) f.light.intensity = 0; continue; }
      f.age += dt;
      const t = Math.min(1, f.age / f.life);
      f.light.intensity = t >= 1 ? 0 : f.peak * Math.pow(1 - t, 2.2);
    }
    // pulses (pooled glow sprites)
    for (const p of this.pulses) {
      if (!p.active) continue;
      p.age += dt;
      const t = Math.min(1, p.age / p.life);
      const s = p.from + (p.to - p.from) * (1 - Math.pow(1 - t, 3));
      p.sprite.scale.setScalar(s);
      p.mat.opacity = p.alpha * Math.pow(1 - t, 1.6);
      if (t >= 1) { p.active = false; p.sprite.visible = false; }
    }
    // ground rings
    for (const r of this.rings) {
      if (!r.active) continue;
      r.age += dt;
      const t = Math.min(1, r.age / r.life);
      r.mesh.scale.setScalar(r.from + (r.to - r.from) * (1 - Math.pow(1 - t, 2.4)));
      r.mat.opacity = r.alpha * Math.pow(1 - t, 1.5);
      if (t >= 1) { r.active = false; r.mesh.visible = false; }
    }
    // floating text
    for (const f of this.floats) {
      if (!f.active) continue;
      f.age += dt;
      const t = Math.min(1, f.age / f.life);
      f.sprite.position.y = f.y0 + f.rise * (1 - Math.pow(1 - t, 2.2));
      f.mat.opacity = t < 0.65 ? 1 : Math.max(0, 1 - (t - 0.65) / 0.35);
      if (t >= 1) { f.active = false; f.sprite.visible = false; }
    }
    // blood decals: hold, then dry out
    for (const d of this.decals) {
      if (!d.active) continue;
      d.age += dt;
      const t = Math.min(1, d.age / d.life);
      d.mat.opacity = d.alpha * Math.min(1, (1 - t) * 3);
      if (t >= 1) { d.active = false; d.mesh.visible = false; }
    }
  }
}
