import * as THREE from 'three';
import { createArena, ARENA_RADIUS, type ArenaHandle } from './arena';
import { normalizeMap, type MapId } from './maps';
import { Effects } from './effects';
import { FighterRig } from './fighter';
import { AudioEngine } from './audio';
import type { Input } from '../input';
import type { Net } from '../net';
import type { Mode, PlayerSnap, RoomState, ServerEvent, SidearmId, SnapMsg, WelcomeMsg } from '../types';

export type Feedback =
  | 'hit' | 'heavyHit' | 'parry' | 'block' | 'broken' | 'foeBroken'
  | 'hurt' | 'hurtHeavy' | 'deathblow' | 'kill' | 'death' | 'heal'
  | 'evade' | 'spawn' | 'stagger' | 'roundStart' | 'bazooka'
  | 'perilous' | 'resurrect' | 'resurrectFoe';

interface Entity {
  id: string;
  rig: FighterRig;
  prev: PlayerSnap;
  last: PlayerSnap;
  prevAt: number;
  lastAt: number;
  renderSnap: PlayerSnap;
}

// Five-hit light string: four cuts and a spinning finisher (contact times, mirrored from server ATTACKS.light).
const LIGHT_HIT = [0.189, 0.189, 0.27, 0.2565, 0.378];
// Lunge and duration tables the client predictor mirrors from server/game.mjs (ATTACKS / SIDEARMS).
const LIGHT_LUNGE = [
  { lunge: 0.7425, time: 0.216, dur: 0.62 },
  { lunge: 0.81, time: 0.216, dur: 0.594 },
  { lunge: 1.1475, time: 0.27, dur: 0.756 },
  { lunge: 1.1475, time: 0.27, dur: 0.729 },
  { lunge: 1.6875, time: 0.351, dur: 0.999 },
];
// Legacy alias of the thrust slot (tryAttack maps 'heavy' → 'thrust' on the server).
const HEAVY_LUNGE = { lunge: 2.97, time: 0.324, dur: 0.837, hit: 0.324 };
// Hold attack = charged thrust (long reach, unblockable); Guard + Attack = Combat Art (wide spin).
const THRUST_LUNGE = { lunge: 2.97, time: 0.324, dur: 0.837, hit: 0.324 };
const ART_LUNGE = { lunge: 2.025, time: 0.297, dur: 0.918, hit: 0.297 };
const AERIAL_LUNGE = { lunge: 1.8, time: 0.3, dur: 0.756, hit: 0.189 };
const PERIL_HIT = { thrust: 0.567, sweep: 0.486, grab: 0.54 };
type SwingKind = 'light' | 'heavy' | 'thrust' | 'art' | 'aerial' | 'perilous' | 'side' | '';
const SIDE_LUNGE = {
  mallet: { lunge: 0.95, time: 0.3, dur: 1.0 },
  pistol: { lunge: 0, time: 0.001, dur: 0.95 },
  bazooka: { lunge: 0, time: 0.001, dur: 1.65 },
};
const DODGE_DUR = 0.29;
const DODGE_CD = 0.46;
const DODGE_SPEED = 17.5;
const DODGE_DECAY = 0.62;
// Vertical prediction mirrors server/game.mjs tryJump / applyGravity so the jump arc is drawn
// every frame instead of stepping between snapshots (and so airborne dodge presses can be gated
// exactly like the server does).
const PRED_JUMP_VY = 9.2;
const PRED_GRAVITY = 26;
/** Server posture-break stun window (server/game.mjs BROKEN_MIN): a dodge pressed inside it is queued, not refused. */
const PRED_BROKEN_MIN = 2.0;
/** Fastest visual catch-up the reconciliation residual may add (m/s): large corrections glide instead of popping. */
const MAX_CORR_SPEED = 10;
const MAX_CORR_SPEED_Y = 6;
// Ground speeds (mirrored in server/game.mjs inputMove). Snappier than the old 4.5 / 6.3 m/s so
// the close shoulder camera reads as a quick duelist rather than a trudge.
const WALK_SPEED = 5.2;
const SPRINT_SPEED = 9.4;
const GUARD_SPEED = 2.8;
const HEAL_SPEED = 1.6;
// Follow-camera pitch at rest (it sits slightly above and looks down a little). Firearms aim
// level relative to this, so a player who never touches the mouse vertical aims straight ahead.
const AIM_PITCH_BASE = 0.27;
const AIM_PITCH_MIN = -1.05; // crosshair can rise this far above level (rad)
const AIM_PITCH_MAX = 0.95;  // ... and drop this far below it
/** Flintlock bullet speed (server SIDEARMS.pistol.speed) — used to lead a locked target. */
const GUN_LEAD_SPEED = 90;
/** Rocket flight speed (mirrors SIDEARMS.bazooka.speed in server/game.mjs) — used for lock-on lead. */
const ROCKET_LEAD_SPEED = 15;
/** How fast the predicted velocity eases toward the keys (1/s). The server applies keys instantly each
 *  tick; a high rate keeps the predictor within a couple of centimetres of it while still easing analog input. */
const MOVE_ACCEL = 55;
// Server-side collision constants the predictor mirrors (server/game.mjs: ARENA_RADIUS, PLAYER_RADIUS, OBSTACLES).
const PRED_PLAYER_RADIUS = 0.48;
const PRED_OBSTACLES = [
  { x: 8.5, z: 8.5, r: 1.05 }, { x: -8.5, z: 8.5, r: 1.05 },
  { x: 8.5, z: -8.5, r: 1.05 }, { x: -8.5, z: -8.5, r: 1.05 },
];
// Remote bodies are rendered a little in the past so the render cursor is always bracketed by two
// snapshots. The server nominally ticks at 30 Hz, but a busy host can stretch the gap to 80-180 ms;
// a fixed 40 ms delay made remote fighters stall at the extrapolation clamp and pop forward on
// every late snapshot. The buffer is sized from the measured snapshot spacing (≈2 gaps).
const INTERP_MIN = 0.06;
const INTERP_MAX = 0.2;
const INTERP_GAP_MULT = 2.2;

export type QualityId = 'auto' | 'low' | 'medium' | 'high';

/** Fullscreen post pass: low-res linear scene -> exposure -> ACES -> gamma -> 4x4 Bayer dither -> quantise. */
const POST_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
const POST_FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uExposure;
uniform vec2 uRes;
uniform float uLevels;
varying vec2 vUv;
float b2(vec2 p) {
  return p.x < 0.5 ? (p.y < 0.5 ? 0.0 : 2.0) : (p.y < 0.5 ? 3.0 : 1.0);
}
float bayer4(vec2 c) {
  vec2 p = floor(mod(c, 4.0));
  return (b2(floor(p * 0.5)) * 4.0 + b2(mod(p, 2.0))) / 16.0;
}
vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
void main() {
  vec3 c = texture2D(tDiffuse, vUv).rgb * uExposure;
  c = aces(c);
  c = clamp(c, 0.0, 1.0);
  c = pow(c, vec3(1.0 / 2.2));
  float th = (bayer4(vUv * uRes) + 0.167) * 0.94;
  float steps = uLevels - 1.0;
  c = floor(c * steps + th) / steps;
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

/** True when WebGL is backed by a CPU rasteriser (SwiftShader, llvmpipe, …), which cannot carry shadows + MSAA at 60 FPS. */
function detectSoftwareRenderer(): boolean {
  try {
    const probe = document.createElement('canvas');
    const gl = (probe.getContext('webgl2') || probe.getContext('webgl')) as WebGLRenderingContext | null;
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
  } catch {
    return false;
  }
}
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const normAngle = (a: number) => {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
};
const lerpAngle = (a: number, b: number, t: number) => a + normAngle(b - a) * t;

export class Game {
  readonly renderer: THREE.WebGLRenderer;
  /** Low-spec render path (no shadows, reduced arena detail & particles). */
  lite: boolean;
  /** Graphics preset chosen in Options ('auto' = full quality on a GPU, lite on a software renderer). */
  quality: QualityId = 'auto';
  private autoLite = false;
  private effectsScale = 1;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  arena: ArenaHandle;
  mapId: MapId = 'courtyard';
  readonly effects: Effects;

  // pixel-art pipeline
  private rt!: THREE.WebGLRenderTarget;
  private postScene = new THREE.Scene();
  private postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private postMat!: THREE.ShaderMaterial;
  pixelSize = 3;
  /** 0 = no screen shake, 1 = default. */
  shakeScale = 1;
  readonly input: Input;
  readonly net: Net;
  readonly audio: AudioEngine;

  mode: 'menu' | 'play' = 'menu';
  gameMode: Mode = 'ffa';
  /** Set by automated smoke tests on software renderers: simulation/camera/rigs keep ticking, only the WebGL draw is skipped. */
  skipRender = false;
  /** `?manual=1` — the rAF loop is disabled and step() must be called by an external driver. */
  readonly manual: boolean;
  selfId = '';
  room: RoomState | null = null;
  entities = new Map<string, Entity>();

  onFeedback: ((kind: Feedback, data?: number) => void) | null = null;
  onPauseRequest: (() => void) | null = null;

  // camera state
  private viewYaw = Math.PI;
  private pitch = AIM_PITCH_BASE;
  private specOrbit = 0;
  private lastLookAt = -10;
  private fov = 52;
  private fovKick = 0;
  private shake = 0;
  private hitStop = 0;
  private camPos = new THREE.Vector3(0, 6, 26);
  private camLook = new THREE.Vector3(0, 2.2, 0);
  private camReady = false;
  private aimBlend = 0;
  private aimP = new THREE.Vector3();
  private aimL = new THREE.Vector3();

  lockId: string | null = null;
  /** Seconds left of the one-shot camera framing turn when a lock is freshly taken (mouse look is free after). */
  lockFrameT = 0;
  /** 0 = free over-the-shoulder rig, 1 = centred lock-on rig (eased). */
  private lockBlend = 0;
  /** Game time of the last mouse-look movement; the locked camera only soft-follows once the mouse has rested. */
  lookMoveAt = -10;
  private autoLockDisabled = false;
  private lastCountdownSerial = '';
  /** Smoothed spacing between server snapshots (s) — sizes the remote interpolation buffer. */
  private snapGap = 1 / 30;
  /** Snapshot-timeline stamp (msg.lt) of the previous snapshot. */
  private lastSnapStamp = 0;
  /** How far behind local time remote bodies are rendered (snapshot timeline, seconds). */
  private interpDelay = 0.08;

  private raf = 0;
  private lastFrame = 0;
  private time = 0;
  private inputAcc = 0;
  private lastSentX = 999;
  private lastSentZ = 999;
  private lastSentSprint = false;
  private lastSentAim = 999;
  private lastSentPitch = 999;
  private lastSentShotYaw = 999;
  /** Locally toggled sidearm draw/holster not yet confirmed by a snapshot ({ wp: '' } = holstered). */
  private equipIntent: { wp: SidearmId | ''; until: number } | null = null;
  private lastSentLock = false;

  // Local prediction for the controlled fighter: the rig (and the camera that follows it) runs on
  // a locally integrated position instead of the 40 ms-lagged snapshot interpolation, so walking,
  // lunges and dodge slides answer the keys on the very next frame. Every snapshot rewinds the
  // predicted base onto the authoritative position and parks the visual difference in predErrX/Z,
  // which decays smoothly — the rendered fighter never jumps at snapshot boundaries.
  private predX = 0;
  private predZ = 0;
  private predVelX = 0;
  private predVelZ = 0;
  /** Player camera options (Options → Graphics). */
  baseFov = 62;
  camDistScale = 1;
  /** Multiplier on the particle/effect budget (0..1), set from Options → Graphics. */
  particlesScale = 1;
  /** Whether the high-quality path is allowed to render shadow maps. */
  shadows = true;
  /** Extra FOV readout for the speed effect. */
  speedBlend = 0;
  /** Sprint rush latch (0|1): set above 4.6 m/s sprint, cleared only below 2.8 m/s or on release. */
  private rushLatch = 0;
  /** Speed-line overlay latch for body.is-sprinting (same hysteresis as the rush FOV). */
  private sprintFxLatch = 0;
  private predYaw = 0;
  private predReady = false;
  /** Predicted vertical position/velocity (server gravity + jump press), with its own visual residual. */
  private predY = 0;
  private predVy = 0;
  private predErrY = 0;
  /** Local-clock time before which the server's dodge cooldown still refuses another dodge press. */
  private predDodgeReadyAt = 0;
  /** Snapshot-clock time the last locally predicted dodge press reaches the server. */
  private predDodgePressAt = 0;
  /** Snapshot-clock time a queued predicted jump fires (0 = none; server sees the press then). */
  private predJumpQueuedAt = 0;
  /** Snapshot-clock time the last predicted jump arc touches down (0 = no predicted arc yet). */
  private predLandAt = 0;
  /** Snapshot-clock time a predicted dodge/jump cancelled a snapshot-visible attack/heal/guard. */
  private predCancelAt = 0;
  /** Snapshot-clock end of the swing the local fighter is locked in (blocks walking while it plays). */
  private predSwingUntil = 0;
  /** Snapshot-clock start of that swing (so a stale sample only retires swings it could have seen). */
  private predSwingFrom = 0;
  /** True while the local fighter was dead/spectating: becoming live again is a respawn, not drift. */
  private predWasDead = false;
  /** Visual residual (old predicted render − newest authoritative position), decayed over time. */
  /** Predicted (uncorrected) self trajectory samples, for reconciling snapshots at their own sample time. */
  private predHist: { t: number; x: number; y: number; z: number }[] = [];
  private predErrX = 0;
  private predErrZ = 0;
  /** Wall-clock time the predictor was last advanced (snapshot arrival or previous frame). */
  private predAt = 0;
  /** Locally predicted lunge / dodge windows, credited the moment the key is pressed. */
  private predMoves: { start: number; dur: number; dx: number; dz: number; kind: 'lunge' | 'dodge'; dist: number }[] = [];
  /** Camera-relative move intent of this frame (−1..1 per axis), shared with the predictor and the dodge act. */
  private moveMx = 0;
  private moveMz = 0;

  // Adaptive auto-quality: frame-time budget accumulated over ~1.5 s windows.
  private degradeLevel = 0;
  /** Current canvas backing-store divisor (1 = full CSS resolution). */
  private outDiv = 1;
  /** Cumulative particle budget multiplier from the auto-tuner (1 = untouched). */
  private degradeFactor = 1;
  /** Potato tier active: unlit arena + fighters, canvas at pixel-art resolution (see adaptQuality). */
  private potato = false;
  /** Smoothed frames per second (shown in the HUD so the player can see what the tuner sees). */
  fps = 0;

  /** Short label of the active render tier for the HUD readout. */
  get tierLabel(): string {
    return this.potato ? 'POTATO' : this.lite ? 'LITE' : 'HIGH';
  }
  private frameAcc = 0;
  private frameCount = 0;

  // reusable vectors
  private v1 = new THREE.Vector3();
  private v2 = new THREE.Vector3();
  private v3 = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement, input: Input, net: Net, audio: AudioEngine) {
    this.input = input;
    this.net = net;
    this.audio = audio;

    // Quality: `?lite=1` forces the low-spec path, `?lite=0` forces full quality.
    // By default software renderers (no usable GPU) fall back to lite so the game stays playable.
    const params = new URLSearchParams(location.search);
    const qualityParam = params.get('lite');
    const autoLite = detectSoftwareRenderer();
    this.autoLite = autoLite;
    this.effectsScale = window.innerWidth < 900 ? 0.65 : 1;
    const lite = qualityParam === '1' || (qualityParam !== '0' && autoLite);
    this.lite = lite;
    // `?norender=1` skips only the WebGL draw (simulation, camera, rigs and HUD keep running).
    // `?manual=1` additionally disables the rAF loop so tests can drive step() from a timer.
    this.skipRender = params.has('norender') && params.get('norender') !== '0';
    this.manual = params.has('manual') && params.get('manual') !== '0';

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !lite, powerPreference: 'high-performance', alpha: false, stencil: false });
    // Pixel-art pipeline: the scene is drawn at low resolution into a render target and blown up
    // with nearest-neighbour sampling + an ordered-dither post pass, so the canvas backing store is 1:1 CSS pixels.
    this.renderer.setPixelRatio(1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.shadowMap.enabled = !lite && this.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const halfFloat = !!this.renderer.extensions.get('EXT_color_buffer_half_float') || !!this.renderer.extensions.get('EXT_color_buffer_float');
    this.rt = new THREE.WebGLRenderTarget(1, 1, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      // Software rasterisers (WARP/SwiftShader) are much slower blending into 16-bit float targets; the
      // pixel-art scene is clamped by the post pass anyway, so lite uses a plain 8-bit target.
      type: halfFloat && !lite ? THREE.HalfFloatType : THREE.UnsignedByteType,
    });
    this.postMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: this.rt.texture },
        uExposure: { value: 1.08 },
        uRes: { value: new THREE.Vector2(1, 1) },
        uLevels: { value: 22 },
      },
      vertexShader: POST_VERT,
      fragmentShader: POST_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.postMat);
    quad.frustumCulled = false;
    this.postScene.add(quad);

    this.camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.1, 500);
    this.arena = createArena(this.scene, { lite, mapId: this.mapId });
    this.postMat.uniforms.uExposure.value = this.arena.exposure;
    this.effects = new Effects(this.scene);
    this.effects.quality = lite ? 0.4 : this.effectsScale;
    // A CPU rasteriser starts one step down the ladder: fewer particles and the canvas already
    // locked to pixel-art resolution. Further steps (potato materials/chunkier pixels) follow
    // after a short frame-time window if the machine still cannot hold the target.
    if (autoLite && lite && this.quality === 'auto') {
      this.degradeLevel = 1;
      this.degradeFactor = 0.6;
      this.effects.quality = Math.max(0.12, this.baseEffectsQuality() * this.particlesScale * this.degradeFactor);
    }

    input.attachCanvas(canvas);
    this.resize();
    window.addEventListener('resize', () => this.resize());

    this.lastFrame = performance.now() / 1000;
    // Manual mode (scripts/smoke.mjs, `?manual=1`): no rAF loop, no WebGL draws; main.ts drives
    // step() from a timer so the game logic can be tested even where rAF is not delivered.
    if (this.manual) this.skipRender = true;
    else this.raf = requestAnimationFrame(this.frame);
  }

  /**
   * Canvas backing-store divisor on the lite path. The fullscreen post pass (texture + ACES +
   * dither + quantise on every output pixel) is the single most expensive step on a software
   * rasteriser, so lite renders the canvas at half (a third once auto-quality has degraded) of its
   * CSS size and lets the browser scale it up with nearest-neighbour sampling. The scene render
   * target is unaffected: its size still comes from pixelSize, so the pixel-art look is kept.
   */
  private outDivFor() {
    if (!this.lite) return 1;
    // Lite locks the canvas backing store to the scene's pixel-art resolution as soon as the
    // tuner has taken a step (and immediately on a CPU rasteriser, which starts at level 1). The
    // browser stretches that tiny canvas to the window with nearest-neighbour sampling, so the
    // fullscreen post pass and the present/composite step run at pixel-art size instead of at
    // half the window size — the post pass was the single most expensive step on WARP.
    if (this.potato || this.degradeLevel >= 1) return Math.max(1, Math.min(8, this.pixelSize | 0));
    return 2;
  }

  resize() {
    const w = Math.max(1, window.innerWidth), h = Math.max(1, window.innerHeight);
    const od = (this.outDiv = this.outDivFor());
    this.renderer.setSize(Math.max(1, Math.ceil(w / od)), Math.max(1, Math.ceil(h / od)), false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const px = Math.max(1, this.pixelSize | 0);
    const rw = Math.max(1, Math.floor(w / px)), rh = Math.max(1, Math.floor(h / px));
    this.rt.setSize(rw, rh);
    (this.postMat.uniforms.uRes.value as THREE.Vector2).set(rw, rh);
  }

  /** Size of one "pixel" in CSS pixels (2..6). */
  setPixelSize(n: number) {
    const v = Math.max(1, Math.min(8, Math.round(n) || 3));
    if (v === this.pixelSize) return;
    this.pixelSize = v;
    this.resize();
  }

  setExposure(e: number) {
    this.postMat.uniforms.uExposure.value = e;
  }

  /**
   * Graphics preset, applied live from Options.
   * low    — no shadows, lite arena, ~30 % particles
   * medium — no shadows, lite arena, ~65 % particles
   * high   — shadow-casting lights, full arena detail, all particles
   * auto   — high on a real GPU, low on a CPU rasteriser (SwiftShader / llvmpipe)
   */
  /** Base particle budget for the active preset, before the user's particles slider. */
  private baseEffectsQuality() {
    const q = this.quality;
    return q === 'low' ? 0.3 : q === 'medium' ? 0.65 : q === 'high' ? 1 : this.autoLite ? 0.4 : this.effectsScale;
  }

  /** Apply the particle slider on top of the active preset (1 = preset default). */
  setParticles(scale: number) {
    this.particlesScale = clamp(scale, 0, 1);
    // keep any runtime degradation the auto-tuner already applied
    this.effects.quality = Math.max(0.1, this.baseEffectsQuality() * this.particlesScale * (this.degradeFactor || 1));
  }

  /** Turn shadow maps on/off within the high-quality path. */
  setShadows(on: boolean) {
    this.shadows = !!on;
    this.renderer.shadowMap.enabled = !this.lite && this.shadows;
  }

  setQuality(q: QualityId) {
    this.quality = q;
    this.degradeLevel = 0;
    this.degradeFactor = 1;
    this.frameAcc = 0;
    this.frameCount = 0;
    this.lastFrame = performance.now() / 1000;
    const lite = q === 'low' || q === 'medium' ? true : q === 'high' ? false : this.autoLite;
    // A CPU rasteriser (or the explicit low preset) restarts one rung down the ladder: the tuner
    // then only has two steps left to shed instead of three.
    if (lite && (this.autoLite || q === 'low')) {
      this.degradeLevel = 1;
      this.degradeFactor = 0.6;
    }
    this.effects.quality = Math.max(0.1, this.baseEffectsQuality() * this.particlesScale * this.degradeFactor);
    if (lite !== this.lite || this.potato) {
      this.lite = lite;
      this.potato = false;
      this.renderer.shadowMap.enabled = !lite && this.shadows;
      this.rebuildArena();
      for (const e of this.entities.values()) e.rig.setUnlit(false);
    }
    this.resize();
  }

  /** Dispose and recreate the arena for the current map / lite / potato flags. */
  private rebuildArena() {
    const wasReady = this.camReady;
    this.arena.dispose();
    this.arena = createArena(this.scene, { lite: this.lite, potato: this.potato && this.lite, mapId: this.mapId });
    this.postMat.uniforms.uExposure.value = this.arena.exposure;
    this.camReady = wasReady;
  }

  /** Potato tier: unlit arena + unlit fighters. Turning it on also forces the lite path. */
  private setPotato(on: boolean) {
    if (on && !this.lite) {
      this.lite = true;
      this.renderer.shadowMap.enabled = false;
    }
    const v = on && this.lite;
    if (v === this.potato) return;
    this.potato = v;
    // CSS hook for software-composited tiers: full-window blended/animated overlays (#speedlines)
    // are a per-frame CPU compositing cost far beyond their worth on a machine without a GPU.
    document.body.classList.toggle('potato', v);
    this.rebuildArena();
    for (const e of this.entities.values()) e.rig.setUnlit(v);
  }

  /** Swap the arena environment (disposes the previous map's meshes/lights/textures). */
  setMap(mapId: MapId | string) {
    const id = normalizeMap(mapId);
    if (id === this.mapId) return;
    this.mapId = id;
    this.rebuildArena();
    this.camReady = false;
  }

  private render() {
    const r = this.renderer;
    if (this.potato) {
      // Potato tier: draw straight to the (pixel-art sized) canvas. On a software rasteriser the
      // extra render target + fullscreen post draw costs more than the whole scene, and the
      // nearest-neighbour CSS upscale already gives the chunky pixel look.
      r.setRenderTarget(null);
      r.render(this.scene, this.camera);
      return;
    }
    r.setRenderTarget(this.rt);
    r.render(this.scene, this.camera);
    r.setRenderTarget(null);
    r.render(this.postScene, this.postCam);
  }

  // ── Session lifecycle ─────────────────────────────────────────────────────

  onWelcome(msg: WelcomeMsg) {
    if (msg.map) this.setMap(msg.map);
    this.mode = 'play';
    this.predReady = false;
    this.lastSentX = 999; this.lastSentZ = 999; this.lastSentAim = 999; this.lastSentPitch = 999; this.lastSentShotYaw = 999; this.lastSentLock = false;
    this.predMoves.length = 0;
    this.predErrX = 0; this.predErrZ = 0; this.predErrY = 0;
    this.predY = 0; this.predVy = 0; this.predDodgeReadyAt = 0;
    this.predDodgePressAt = 0; this.predJumpQueuedAt = 0; this.predLandAt = 0;
    this.predCancelAt = 0; this.predSwingUntil = 0; this.predSwingFrom = 0; this.predWasDead = false;
    this.selfId = msg.id;
    this.gameMode = msg.mode;
    this.room = msg.room;
    this.aimBlend = 0;
    this.lockId = null;
    this.autoLockDisabled = false;
    this.lastSnapStamp = 0;
    this.snapGap = 1 / 30;
    this.interpDelay = 0.08;
    this.clearEntities();
    this.effects.clear();
    this.camReady = false;
    this.pitch = AIM_PITCH_BASE;
    this.specOrbit = 0;
    this.shake = 0;
    this.fovKick = 0;
    this.hitStop = 0;
    if (msg.mode === 'duel' && msg.you.spec === 1) {
      this.viewYaw = -Math.PI / 2;
    } else {
      this.viewYaw = msg.you.yaw;
    }
    this.lastLookAt = -10;
  }

  leaveToMenu() {
    this.mode = 'menu';
    this.predReady = false;
    this.selfId = '';
    this.lockId = null;
    this.room = null;
    this.clearEntities();
    this.effects.clear();
    this.camReady = false;
  }

  /**
   * Drop every fighter body (locals, bots, stale bodies from a previous room): remove the rig from
   * the scene and dispose it. Clearing the map alone left the old meshes rendered in place — frozen
   * look-alikes that stayed behind after a room change (training → duel) or a return to the menu.
   */
  private clearEntities() {
    for (const e of this.entities.values()) {
      this.effects.removeTrail(e.id);
      e.rig.dispose();
    }
    this.entities.clear();
  }

  // ── Snapshot ingestion ────────────────────────────────────────────────────

  applySnapshot(msg: SnapMsg) {
    const now = performance.now() / 1000;
    this.room = msg.room;
    this.effects.setProjectiles(msg.room.projs);

    // Snapshot timeline: msg.lt is the server sample time mapped into the local clock, so the
    // render cursor advances evenly even when packets arrive late or in bursts. The spacing
    // between samples sets how far behind the render cursor has to run to stay bracketed.
    const snapNow = Number.isFinite(msg.lt) ? (msg.lt as number) : now;
    if (this.lastSnapStamp > 0) {
      const gap = snapNow - this.lastSnapStamp;
      if (gap > 0.004 && gap < 0.4) this.snapGap = lerp(this.snapGap, gap, 0.15);
    }
    this.lastSnapStamp = snapNow;
    this.interpDelay = clamp(this.snapGap * INTERP_GAP_MULT, INTERP_MIN, INTERP_MAX);

    // duel auto-lock resets at the start of every new duel
    const serial = `${msg.room.phase}:${msg.room.roundMessage}:${msg.room.fighterIds.join(',')}`;
    if (msg.room.phase === 'countdown' && this.lastCountdownSerial !== serial) {
      this.lastCountdownSerial = serial;
      this.autoLockDisabled = false;
    }

    const seen = new Set<string>();
    const oldSelfPos = this.entities.get(this.selfId)?.last;

    for (const ps of msg.players) {
      seen.add(ps.id);
      const ent = this.entities.get(ps.id);
      if (!ent) {
        const rig = new FighterRig(ps.color, this.lite, this.potato && this.lite);
        rig.setLocal(ps.id === this.selfId);
        this.scene.add(rig.group);
        // place immediately at snapshot position to avoid a one-frame flash at origin
        rig.group.position.set(ps.x, ps.y, ps.z);
        rig.group.rotation.y = ps.yaw;
        this.entities.set(ps.id, { id: ps.id, rig, prev: ps, last: ps, prevAt: snapNow, lastAt: snapNow, renderSnap: ps });
        if (ps.id === this.selfId) {
          // keep camera jump-free when (re)spawning
          this.camPos.set(ps.x - Math.sin(this.viewYaw) * 4.3, 3.2 + ps.y, ps.z - Math.cos(this.viewYaw) * 4.3);
        }
      } else {
        const old = ent.last;
        // Respawns / round resets teleport the fighter: snap instead of sliding across the arena.
        const jumped = Math.hypot(ps.x - old.x, ps.z - old.z) > 4.5 || Math.abs(ps.y - old.y) > 3;
        ent.prev = jumped ? ps : old;
        ent.prevAt = jumped ? snapNow : ent.lastAt;
        ent.last = ps;
        // keep the timeline monotonic even if the server clock offset is corrected downwards
        ent.lastAt = Math.max(snapNow, ent.prevAt + 0.001);
        // Sword whooshes are driven by the server's `swing` event (see handleEvents), never
        // guessed from snapshots, so every whoosh lands exactly once on the swing that caused it.
      }
      if (ps.id === this.selfId) {
        // Reconcile against the moment the server actually sampled this snapshot, not the moment
        // the renderer got around to processing it (up to a whole slow frame later, during which
        // the predictor has already run ahead).
        // Use the true sample time (down to the retained prediction history) so a snapshot that
        // arrives after a long stall is reconciled against the path at the moment it was taken,
        // not against where the fighter is now. Older than that is dropped as stale in reconcileSelf.
        const snapAt = Number.isFinite(msg.lt) ? clamp(msg.lt as number, now - 2.0, now) : now;
        this.reconcileSelf(ps, now, snapAt);
      }
    }

    for (const [id, ent] of [...this.entities]) {
      if (!seen.has(id)) {
        ent.rig.dispose();
        this.effects.removeTrail(id);
        this.entities.delete(id);
        if (this.lockId === id) this.lockId = null;
      }
    }

    this.updateAutoLock(msg);

    if (msg.events) this.handleEvents(msg.events, msg.players);
  }

  private updateAutoLock(msg: SnapMsg) {
    if (this.mode !== 'play') return;
    const self = this.entities.get(this.selfId);
    if (!self) { this.lockId = null; return; }

    // drop locks on dead / vanished / spectating targets
    if (this.lockId) {
      const t = this.entities.get(this.lockId);
      if (!t || t.last.dead || t.last.spec) this.lockId = null;
    }

    if (this.gameMode === 'duel' && !self.last.spec && !this.autoLockDisabled) {
      const foeId = msg.room.fighterIds.find((id) => id !== this.selfId);
      const foe = foeId ? this.entities.get(foeId) : null;
      if (foe && !foe.last.dead && msg.room.phase !== 'ended' && msg.room.phase !== 'roundEnd') {
        if (this.lockId !== foe.id) this.lockFrameT = 0.35;
        this.lockId = foe.id;
      } else if (msg.room.phase === 'roundEnd' || msg.room.phase === 'ended') {
        this.lockId = null;
      }
    }
  }

  private posOf(id: string, fallback?: { x: number; z: number; y?: number }): THREE.Vector3 {
    const e = this.entities.get(id);
    if (e) return this.v3.set(e.last.x, e.last.y, e.last.z).clone();
    if (fallback) return new THREE.Vector3(fallback.x, fallback.y ?? 0, fallback.z);
    return new THREE.Vector3();
  }

  private selfPosOrZero(): { x: number; z: number } {
    const s = this.entities.get(this.selfId);
    return s ? s.last : { x: 0, z: 0 };
  }

  private handleEvents(events: ServerEvent[], players: PlayerSnap[]) {
    const self = this.selfPosOrZero();
    const distAt = (x: number, z: number) => Math.hypot(x - self.x, z - self.z);
    const colorOf = (id: string) => this.entities.get(id)?.last.color ?? '#ff6b6b';

    for (const ev of events) {
      switch (ev.type) {
        case 'swing': {
          // blade whoosh, fired the instant the server starts a sword swing (any fighter, self included)
          const d = distAt(ev.x, ev.z);
          if (ev.kind === 'light') this.audio.sfx('slash', d, ev.step);
          else this.audio.sfx('heavySwing', d);
          break;
        }
        case 'hit': {
          const p = new THREE.Vector3(ev.x, ev.y, ev.z);
          const wp = ev.wp ?? 'sword';
          this.effects.hit(p, ev.heavy, colorOf(ev.victim), wp);
          const d = distAt(ev.x, ev.z);
          if (wp === 'mallet') this.audio.sfx('bonk', d);
          else if (wp === 'pistol') this.audio.sfx('hit', d);
          else if (wp !== 'bazooka') this.audio.sfx(ev.heavy ? 'heavyHit' : 'hit', d); // bazooka blasts already play 'boom'
          const ent = this.entities.get(ev.victim);
          if (ent) ent.rig.setFlash(ev.heavy ? 1.0 : 0.8);
          // no floating damage numbers: the HUD bars, hit marker and blood carry the feedback
          if (wp === 'mallet') this.effects.squeakPuff(p);
          if (ev.attacker === this.selfId) {
            this.fovKick = Math.min(7, this.fovKick + (ev.heavy ? 3.6 : 1.9));
            this.addShake(ev.heavy ? 0.22 : 0.11);
            this.addHitStop(ev.heavy ? 0.095 : 0.05);
            this.onFeedback?.(ev.heavy ? 'heavyHit' : 'hit', ev.amount);
          }
          if (ev.victim === this.selfId) {
            this.addShake(ev.heavy ? 0.5 : 0.32);
            this.fovKick = Math.min(9, this.fovKick + (ev.heavy ? 4.2 : 2.4));
            this.addHitStop(ev.heavy ? 0.11 : 0.055);
            this.onFeedback?.(ev.heavy ? 'hurtHeavy' : 'hurt', ev.amount);
          }
          break;
        }
        case 'block': {
          const p = new THREE.Vector3(ev.x, ev.y, ev.z);
          this.effects.block(p, ev.wp);
          this.audio.sfx('block', distAt(ev.x, ev.z));
          // a blocked LIGHT blow only rocks the guard (K_Block recoil, no state change on the server);
          // a blocked heavy blow puts the defender into the server's guard-stagger state (K_BlockHeavy).
          if (!ev.heavy) this.entities.get(ev.defender)?.rig.triggerBlock();
          if (ev.defender === this.selfId) this.addShake(ev.wp === 'bazooka' ? 0.3 : 0.14);
          if (ev.attacker === this.selfId) this.addShake(0.08);
          break;
        }
        case 'deflect': {
          const p = new THREE.Vector3(ev.x, ev.y, ev.z);
          // A successful deflect is always the same hot gold spark (never the defender's colour):
          // it has to read as YOURS the instant the blades meet.
          this.effects.deflect(p, ev.heavy, '#ffd34d', ev.wp);
          const d = distAt(ev.x, ev.z);
          this.audio.sfx('deflect', d, ev.heavy ? 1 : 0);
          const defEnt = this.entities.get(ev.defender);
          if (defEnt) defEnt.rig.triggerParryFlash();
          const atkEnt = this.entities.get(ev.attacker);
          if (atkEnt) atkEnt.rig.setFlash(0.4);
          if (ev.defender === this.selfId) {
            this.addShake(ev.heavy ? 0.32 : 0.22);
            this.fovKick = Math.min(8, this.fovKick + 3.0);
            this.addHitStop(ev.heavy ? 0.105 : 0.075);
            this.onFeedback?.('parry', ev.heavy ? 1 : 0);
          }
          if (ev.attacker === this.selfId) {
            this.addShake(0.12);
            this.addHitStop(0.03);
            this.onFeedback?.('stagger');
          }
          break;
        }
        case 'perilous': {
          // red 危 warning + audio sting the moment an unblockable pierce starts (the attacker's own
          // client does not need to be warned about its own swing)
          if (ev.id === this.selfId) break;
          // the red 危 telegraph, audio sting and screen flash carry this — no floating label
          this.audio.sfx('perilous', distAt(ev.x, ev.z));
          this.onFeedback?.('perilous', ev.kind === 'sweep' ? 0 : ev.kind === 'grab' ? 1 : 2);
          const ent = this.entities.get(ev.id);
          if (ent) ent.rig.setFlash(0.6);
          if (distAt(ev.x, ev.z) < 5) this.addShake(0.06);
          break;
        }
        case 'mikiri': {
          const p = new THREE.Vector3(ev.x, ev.y, ev.z);
          this.effects.deflect(p, true, '#ffd34d', ev.wp ?? 'sword');
          this.audio.sfx('mikiri', distAt(ev.x, ev.z));
          const atk = this.entities.get(ev.attacker);
          if (atk) atk.rig.setFlash(0.8);
          if (ev.defender === this.selfId) {
            this.addShake(0.3);
            this.fovKick = Math.min(8, this.fovKick + 3.2);
            this.addHitStop(0.09);
            this.onFeedback?.('parry', 1);
          }
          if (ev.attacker === this.selfId) {
            this.addShake(0.3);
            this.addHitStop(0.05);
            this.onFeedback?.('stagger');
          }
          break;
        }
        case 'stomp': {
          const p = new THREE.Vector3(ev.x, ev.y, ev.z);
          this.effects.block(p, 'sword');
          this.effects.breakPosture(p, colorOf(ev.target));
          this.audio.sfx('heavyHit', distAt(ev.x, ev.z));
          this.audio.sfx('break', distAt(ev.x, ev.z));
          const tgt = this.entities.get(ev.target);
          if (tgt) tgt.rig.setFlash(0.75);
          if (ev.attacker === this.selfId || ev.target === this.selfId) {
            this.addShake(0.34);
            this.addHitStop(0.06);
          } else {
            this.addShake(clamp(0.28 - distAt(ev.x, ev.z) * 0.008, 0.03, 0.28));
          }
          break;
        }
        case 'sidearm': {
          const p = new THREE.Vector3(ev.x, ev.y + 1.15, ev.z);
          const arg = ev.wp === 'mallet' ? 0 : ev.wp === 'pistol' ? 1 : 2;
          this.audio.sfx('trick', distAt(ev.x, ev.z), arg);
          this.effects.trickDraw(p, ev.wp);
          if (ev.wp === 'mallet') this.effects.squeakPuff(p);
          const ent = this.entities.get(ev.id);
          if (ent) ent.rig.setFlash(ev.wp === 'bazooka' ? 0.5 : 0.3);
          if (ev.id === this.selfId) {
            this.addShake(ev.wp === 'bazooka' ? 0.14 : 0.05);
            if (ev.wp === 'bazooka') this.onFeedback?.('bazooka');
          }
          break;
        }
        case 'shoot': {
          const dx = Math.sin(ev.yaw), dz = Math.cos(ev.yaw);
          const p = new THREE.Vector3(ev.x + dx * 0.25, ev.y, ev.z + dz * 0.25);
          const isRocket = ev.kind === 'rocket';
          this.audio.sfx(isRocket ? 'rocket' : 'gunshot', distAt(ev.x, ev.z));
          this.effects.muzzleFlash(p, isRocket ? '#ff9a4a' : '#ffd27a', isRocket, ev.yaw);
          if (ev.owner === this.selfId) {
            this.addShake(isRocket ? 0.32 : 0.1);
            this.fovKick = Math.min(8, this.fovKick + (isRocket ? 4.5 : 1.2));
          }
          break;
        }
        case 'shotEnd': {
          // a bullet ran out of range or struck the world: puff dust/debris where it stopped
          this.effects.impactDust(new THREE.Vector3(ev.x, Math.max(ev.y, 0.15), ev.z), ev.kind, ev.wp);
          this.audio.sfx('block', distAt(ev.x, ev.z));
          break;
        }
        case 'boom': {
          const p = new THREE.Vector3(ev.x, Math.max(ev.y, 0.25), ev.z);
          const d = distAt(ev.x, ev.z);
          this.effects.rocketBoom(p, ev.r, ev.id);
          this.audio.sfx('boom', d);
          const prox = clamp(1 - d / Math.max(4, ev.r * 4), 0, 1);
          this.addShake(0.18 + prox * 0.5);
          if (ev.owner === this.selfId) this.fovKick = Math.min(9, this.fovKick + 3.2 * (0.4 + prox));
          break;
        }
        case 'postureBreak': {
          const p = new THREE.Vector3(ev.x, ev.y, ev.z);
          this.effects.breakPosture(p, colorOf(ev.id));
          this.audio.sfx('break', distAt(ev.x, ev.z));
          const ent = this.entities.get(ev.id);
          if (ent) ent.rig.setFlash(0.7);
          this.addShake(clamp(0.3 - distAt(ev.x, ev.z) * 0.008, 0.05, 0.3));
          if (ev.id === this.selfId) this.onFeedback?.('broken');
          else if (ev.by === this.selfId) this.onFeedback?.('foeBroken');
          break;
        }
        case 'deathblowHit': {
          const p = new THREE.Vector3(ev.x, ev.y + 1.2, ev.z);
          this.effects.deathblow(p, colorOf(ev.target), ev.x, ev.z);
          this.audio.sfx('deathblow', clamp(distAt(ev.x, ev.z), 0, 10));
          const ent = this.entities.get(ev.target);
          if (ent) ent.rig.setFlash(1);
          if (ev.attacker === this.selfId || ev.target === this.selfId) {
            this.addShake(0.55);
            this.fovKick = 8;
            this.addHitStop(0.14);
            this.onFeedback?.('deathblow', ev.amount);
          } else {
            this.addShake(clamp(0.35 - distAt(ev.x, ev.z) * 0.008, 0.04, 0.35));
          }
          break;
        }
        case 'kill': {
          const p = this.posOf(ev.victimId, { x: ev.x, z: ev.z, y: 1.1 });
          p.y += 1.1;
          this.effects.kill(p, colorOf(ev.victimId), ev.x, ev.z);
          this.audio.sfx('death', distAt(ev.x, ev.z));
          if (ev.killerId === this.selfId) this.onFeedback?.('kill');
          if (ev.victimId === this.selfId) {
            this.addShake(0.4);
            this.onFeedback?.('death');
          }
          break;
        }
        case 'heal': {
          const p = this.posOf(ev.id, { x: ev.x, z: ev.z, y: 0 });
          this.effects.heal(p.clone().add(new THREE.Vector3(0, 1.1, 0)));
          this.audio.sfx('heal', distAt(ev.x, ev.z));
          if (ev.id === this.selfId) this.onFeedback?.('heal', ev.amount);
          break;
        }
        case 'healStart': {
          if (ev.id === this.selfId) this.audio.sfx('healStart', 0);
          break;
        }
        case 'guard': {
          if (ev.id === this.selfId) {
            this.audio.sfx('guard', 0);
            const e = this.entities.get(ev.id);
            if (e) this.effects.guardFlash(e.rig.bladeTip.clone(), '#bcd0ff');
          }
          break;
        }
        case 'jump': {
          const p = this.posOf(ev.id);
          this.effects.jumpDust(p);
          if (ev.id === this.selfId) this.audio.sfx('jump', 0);
          else this.audio.sfx('jump', distAt(p.x, p.z));
          break;
        }
        case 'dodge': {
          const p = this.posOf(ev.id);
          this.effects.dodgeDust(p);
          this.audio.sfx('dodge', ev.id === this.selfId ? 0 : distAt(p.x, p.z));
          break;
        }
        case 'evade': {
          if (ev.id === this.selfId) this.onFeedback?.('evade');
          break;
        }
        case 'resurrect': {
          // Sekiro-style comeback: the fallen fighter spends a charge and rises at half vitality.
          const p = new THREE.Vector3(ev.x, ev.y, ev.z);
          const d = distAt(ev.x, ev.z);
          const isSelf = ev.id === this.selfId;
          this.effects.resurrect(p, colorOf(ev.id));
          this.audio.sfx('resurrect', isSelf ? 0 : Math.min(d, 20), isSelf ? 0 : 1);
          const ent = this.entities.get(ev.id);
          if (ent) ent.rig.setFlash(0.9);
          if (isSelf) {
            this.addShake(0.42);
            this.fovKick = 6;
            this.addHitStop(0.09);
            this.onFeedback?.('resurrect', ev.left);
          } else if (ev.by === this.selfId) {
            this.addShake(0.28);
            this.fovKick = 3;
            this.onFeedback?.('resurrectFoe', ev.left);
          } else {
            this.addShake(clamp(0.24 - d * 0.006, 0.03, 0.24));
          }
          break;
        }
        case 'spawn': {
          const p = this.posOf(ev.id);
          this.effects.spawn(p.clone().add(new THREE.Vector3(0, 0.9, 0)), colorOf(ev.id));
          this.audio.sfx('spawn', ev.id === this.selfId ? 0 : distAt(p.x, p.z));
          if (ev.id === this.selfId) {
            this.onFeedback?.('spawn');
            if (this.gameMode === 'ffa' || this.gameMode === 'training') {
              // fresh respawn protection — don't auto-lock the person who just killed you
              this.lockId = null;
            }
          }
          break;
        }
        case 'roundStart': {
          this.audio.sfx('start', 0);
          this.onFeedback?.('roundStart');
          break;
        }
        case 'duelCountdown': {
          this.autoLockDisabled = false;
          break;
        }
        case 'roundEnd':
        case 'duelEnd': {
          this.shake = 0;
          this.fovKick = 0;
          break;
        }
        case 'leave': {
          if (this.lockId === ev.id) this.lockId = null;
          break;
        }
      }
    }
    void players;
  }

  // ── Input ─────────────────────────────────────────────────────────────────

  private lookupAction(a: string): string {
    if (a === 'guardDown') return 'guard';
    if (a === 'guardUp') return 'unguard';
    return a;
  }

  private handleInput(dt: number, now: number) {
    if (this.mode !== 'play') { this.input.consumeActions(); this.input.consumeLook(); return; }
    const actions = this.input.consumeActions();
    const self = this.entities.get(this.selfId);
    const spectating = !self || self.last.spec === 1;
    // TPS: a drawn sidearm turns the attack control into the trigger for that tool (never a slash).
    const sideId = (v: string | undefined): SidearmId | null => (v === 'mallet' || v === 'pistol' || v === 'bazooka' ? v : null);
    let eqWp: SidearmId | null = spectating || !self ? null : sideId(self.last.eq);
    // A draw/holster just sent may not be in the snapshot yet (packets already in flight): trust the
    // local toggle until the server confirms it or a short beat passes, so the next press maps right.
    if (this.equipIntent && self) {
      if ((self.last.eq || '') === this.equipIntent.wp || now > this.equipIntent.until) this.equipIntent = null;
      else eqWp = sideId(this.equipIntent.wp);
    }
    this.input.autoFire = !!eqWp;

    // movement intent, relative to the camera (computed first: a dodge press carries the direction
    // the keys are held this very frame, not the last 30 Hz packet)
    const axes = this.input.moveAxes();
    const fx = Math.sin(this.viewYaw), fz = Math.cos(this.viewYaw);
    const rx = -Math.cos(this.viewYaw), rz = Math.sin(this.viewYaw);
    let mx = rx * axes.x + fx * axes.y;
    let mz = rz * axes.x + fz * axes.y;
    const m = Math.hypot(mx, mz);
    if (m > 1) { mx /= m; mz /= m; }
    if (spectating) { mx = 0; mz = 0; }
    this.moveMx = mx;
    this.moveMz = mz;
    const r3 = (v: number) => Math.round(v * 1000) / 1000;

    for (const a of actions) {
      if (a === 'pause') { this.onPauseRequest?.(); continue; }
      if (a === 'lock') { this.toggleLock(); this.audio.sfx('ui', 0); continue; }
      if (spectating) continue;
      const aim = this.getAimYaw();
      if (a.startsWith('use:')) {
        const wp = a.slice(4) as SidearmId;
        // Select-to-equip: the key only draws / holsters the tool; the attack control fires it.
        this.net.act('use', aim, wp);
        // Only a tool the lobby Armory has enabled can be drawn (an empty or disabled tool stays put).
        const allowed = (this.room?.arsenal ?? this.net.arsenal ?? []).includes(wp);
        if (self && allowed) {
          // optimistic toggle so the HUD and the next press react at once (the snapshot confirms)
          if (self.last.eq === wp) self.last.eq = '';
          else if ((self.last.ammo?.[wp] ?? 0) > 0) self.last.eq = wp;
          eqWp = sideId(self.last.eq);
          this.equipIntent = { wp: self.last.eq || '', until: now + 400 };
          this.input.autoFire = !!eqWp;
        }
        continue;
      }
      const act = this.lookupAction(a);
      if (act === 'dodge') {
        this.net.act(act, aim, undefined, r3(mx), r3(mz));
        // Only slide when the server would actually accept this press (cooldown, state, airborne,
        // heal/attack commitment). Predicting refused presses is what made mashed dodges teleport:
        // the client dashed 3.5 m, the snapshot said "still standing there" and reconciliation yanked
        // the fighter back. A press the server takes but we skipped is adopted from the snapshot.
        if (this.canPredictDodge(now, self)) {
          // mirror the server's step-direction fallback (held keys, else backstep away from the aim)
          let ddx = mx, ddz = mz;
          const dm = Math.hypot(ddx, ddz);
          if (dm < 0.15) { ddx = -Math.sin(aim) * 0.85; ddz = -Math.cos(aim) * 0.85; }
          else { ddx /= dm; ddz /= dm; }
          const startAt = now + this.inputLead();
          this.cancelPlansAt(startAt);
          this.predMoves.push({ start: startAt, dur: DODGE_DUR, dx: ddx, dz: ddz, kind: 'dodge', dist: 0 });
          if (this.predMoves.length > 6) this.predMoves.shift();
          // the server sets dodgeCdUntil = accept time + 0.46 on the snapshot clock
          this.predDodgeReadyAt = Math.max(this.predDodgeReadyAt, startAt + DODGE_CD);
          this.predDodgePressAt = startAt;
          if (self && !self.last.spec) this.predYaw = aim;
        }
      } else if (eqWp && (act === 'light' || act === 'heavy' || act === 'thrust' || act === 'art')) {
        // Trigger: fire the drawn sidearm (tap or hold on the attack control both land here).
        this.net.act('shoot', aim, eqWp);
        this.planAttack(now, 'side', 0, eqWp, aim, self);
      } else {
        this.net.act(act, aim);
        if (act === 'light') this.planAttack(now, 'light', 0, undefined, aim, self);
        else if (act === 'heavy') this.planAttack(now, 'heavy', 0, undefined, aim, self);
        else if (act === 'thrust') this.planAttack(now, 'thrust', 0, undefined, aim, self);
        else if (act === 'art') this.planAttack(now, 'art', 0, undefined, aim, self);
        else if (act === 'guard' && self && !self.last.spec) this.predYaw = aim;
        else if (act === 'jump' && this.canPredictJump(now, self)) {
          // launch the predicted arc (server: vy 9.2, y 0.02, gravity 26). On a real network the
          // server sees the press `lead` later, so schedule the launch on the same clock as the
          // snapshot timeline; locally it starts on this very frame.
          const lead = this.inputLead();
          this.cancelPlansAt(now + lead);
          this.predLandAt = now + lead + (2 * PRED_JUMP_VY) / PRED_GRAVITY;
          if (lead > 0.004) {
            this.predJumpQueuedAt = now + lead;
          } else {
            this.predJumpQueuedAt = 0;
            this.predVy = PRED_JUMP_VY;
            if (this.predY < 0.02) this.predY = 0.02;
          }
        }
      }
      // swing audio is NOT played on the press: the server's `swing` event fires when the swing
      // actually starts (including buffered follow-ups), so queued presses never double up.
    }

    // Movement packets go out the moment the intent changes (no 30 Hz gate in front of them) and
    // repeat at 10 Hz as a heartbeat, so a dropped packet never leaves the server on stale keys.
    this.inputAcc += dt;
    const aim = this.getAimYaw();
    const sprint = this.input.sprinting && !spectating;
    const lock = !!this.lockId;
    // Firearms get the converged shot direction (muzzle → whatever the crosshair ray is on, in yaw
    // and pitch); everything else just reports the camera pitch and faces where it looks.
    const gunOut = !!self && ((self.last.eq === 'pistol' || self.last.eq === 'bazooka') || (self.last.state === 'attack' && self.last.kind === 'side' && (self.last.wp === 'pistol' || self.last.wp === 'bazooka')));
    const shot = gunOut ? this.shotAim(aim, self!) : null;
    const pitch = shot ? shot.pitch : this.pitch;
    const shotYaw = shot ? shot.yaw : aim;
    const changed = mx !== this.lastSentX || mz !== this.lastSentZ || sprint !== this.lastSentSprint || lock !== this.lastSentLock || Math.abs(normAngle(aim - this.lastSentAim)) > 0.015 || Math.abs(pitch - this.lastSentPitch) > 0.01 || Math.abs(normAngle(shotYaw - this.lastSentShotYaw)) > 0.01;
    if (changed || this.inputAcc >= 0.1) {
      this.inputAcc = 0;
      this.lastSentX = mx; this.lastSentZ = mz; this.lastSentSprint = sprint; this.lastSentAim = aim; this.lastSentLock = lock; this.lastSentPitch = pitch; this.lastSentShotYaw = shotYaw;
      this.net.input(mx, mz, sprint, aim, lock, pitch, shotYaw);
    }
  }

  /**
   * Lead (s) between a local key press and the server acting on it, on the snapshot clock.
   * snapAt (msg.lt) is the server sample time mapped through the MINIMUM downlink delay, so a
   * press at local `now` is handled by the server at snapshot-clock `now + lead` (uplink + that
   * minimum downlink). Smooth RTT is the best estimate available; clamped so a bad spike can't
   * postpone prediction for long.
   */
  private inputLead(): number {
    return clamp((this.net.rtt || 0) / 1000, 0, 0.15);
  }

  /** Whether the server would let this swing be abandoned for a dodge / jump at press time. */
  private canCancelSwing(ent: Entity | undefined, now: number): boolean {
    if (!ent) return true;
    const s = ent.last;
    if (s.state !== 'attack') return true;
    const spec = this.swingSpec(s.kind, s.step, s.wp);
    if (!spec) return false;
    // snapshot fields are sampled at ent.lastAt; advance them to when the server handles the press
    const st = s.st + Math.max(0, now - ent.lastAt) + this.inputLead();
    // server canCancelAttack: free before the hitbox spawns, or in the recovery tail without a
    // buffered follow-up. The client cannot see the server's queue, so the tail is conservative.
    return st < spec.time || st >= spec.dur - 0.09;
  }

  /** Mirror of the server's tryDodge acceptance rules (cooldown + state + airborne). */
  private canPredictDodge(now: number, self: Entity | undefined): boolean {
    if (!self || self.last.spec) return false;
    const phase = this.room?.phase;
    if (phase !== 'live' && phase !== 'lobby') return false;
    const lead = this.inputLead();
    // The server checks its cooldown when the press lands (snapshot clock now + lead).
    if (now + lead < this.predDodgeReadyAt) return false;
    const s = self.last;
    // Snapshot state was sampled at self.lastAt: age it to the server's handling time so a stale
    // "dodge" that has already ended does not block prediction (and vice versa).
    const st = s.st + Math.max(0, now - self.lastAt) + lead;
    if (s.dead === 1 || s.state === 'dead' || s.state === 'resurrect' || s.state === 'mikiri') return false;
    if (s.state === 'dodge' && st < s.sd) return false;
    if (s.state === 'hit' && st < s.sd) return false;
    if (s.state === 'deathblow' && st < s.sd) return false;
    if (s.state === 'broken' && st < PRED_BROKEN_MIN - 0.03) return false;
    if (s.state === 'heal' && st < 0.72) return false; // server: now < p.healAt (start + 0.72)
    if (s.state === 'attack') {
      const spec = this.swingSpec(s.kind, s.step, s.wp);
      if (!spec) return false;
      if (!(st < spec.time || st >= spec.dur - 0.09)) return false;
    }
    // server refuses while p.y > 0.12: use the predicted arc; ignore a snapshot sampled while
    // airborne before our own predicted arc touched down (it is just stale, not a refusal)
    if (this.predY > 0.12) return false;
    if (s.y > 0.12 && self.lastAt > this.predLandAt + 0.05) return false;
    return true;
  }

  /** Mirror of the server's tryJump acceptance rules (used only to predict the vertical arc). */
  private canPredictJump(now: number, self: Entity | undefined): boolean {
    if (!self || self.last.spec) return false;
    const phase = this.room?.phase;
    if (phase !== 'live' && phase !== 'lobby') return false;
    const lead = this.inputLead();
    const s = self.last;
    const st = s.st + Math.max(0, now - self.lastAt) + lead;
    if (s.dead === 1 || s.state === 'dead' || s.state === 'resurrect') return false;
    if (s.state === 'broken') return false; // server tryJump always refuses while broken
    if (s.state === 'hit' && st < s.sd) return false;
    if (s.state === 'deathblow' && st < s.sd) return false;
    if (s.state === 'dodge' && st < s.sd) return false;
    if (s.state === 'mikiri' && st < s.sd) return false;
    if (s.state === 'heal' && st < 0.72) return false;
    if (s.state === 'attack') {
      const spec = this.swingSpec(s.kind, s.step, s.wp);
      if (!spec) return false;
      if (!(st < spec.time || st >= spec.dur - 0.09)) return false;
    }
    // ground jump only when standing on the floor (server air jump is a head stomp we don't predict)
    if (this.predY > 0.05 || this.predJumpQueuedAt > now) return false;
    if (s.y > 0.05 && self.lastAt > this.predLandAt + 0.05) return false;
    return true;
  }

  /** Truncate/remove attack plans when a predicted dodge or jump cancels the swing (server canCancelAttack). */
  private cancelPlansAt(at: number) {
    if (this.predSwingUntil > at) this.predSwingUntil = at;
    this.predCancelAt = Math.max(this.predCancelAt, at);
    for (let i = this.predMoves.length - 1; i >= 0; i--) {
      const m = this.predMoves[i];
      if (m.kind !== 'lunge') continue;
      if (m.start >= at - 0.001) { this.predMoves.splice(i, 1); continue; }
      if (m.start + m.dur > at) m.dur = Math.max(0.0001, at - m.start);
    }
  }

  /** Lunge / duration of whatever swing the snapshot says is currently playing. */
  private swingSpec(kind: string, step: number, wp?: string): { lunge: number; time: number; dur: number } | null {
    if (kind === 'heavy') return HEAVY_LUNGE;
    if (kind === 'thrust') return THRUST_LUNGE;
    if (kind === 'art') return ART_LUNGE;
    if (kind === 'aerial') return AERIAL_LUNGE;
    if (kind === 'perilous') return { lunge: 2.97, time: 0.54, dur: 1.053 };
    if (kind === 'side') return SIDE_LUNGE[(wp ?? 'mallet') as SidearmId] ?? null;
    return LIGHT_LUNGE[clamp(step, 0, LIGHT_LUNGE.length - 1)] ?? null;
  }

  /**
   * Optimistically schedule the lunge of an attack the instant its key is pressed. Mirrors the
   * server's buffering rules (one-slot buffer: a press at any point of a swing fires when that
   * swing finishes, light chains 0→1→2→3→4→0, heavy / charged thrust / Combat Art / a sidearm can
   * be woven in anywhere) so chained swings keep flowing between snapshots.
   */
  private planAttack(now: number, kind: 'light' | 'heavy' | 'thrust' | 'art' | 'side', step: number, wp: SidearmId | undefined, aim: number, self: Entity | undefined) {
    if (!self || self.last.spec) return;
    const last = self.last;
    if (last.state === 'dead' || last.state === 'hit' || last.state === 'dodge' || last.state === 'deathblow' || last.state === 'broken' || last.state === 'resurrect' || last.state === 'mikiri') return;
    let start = now;
    let spec: { lunge: number; time: number; dur: number } | null = null;
    const nextKind = kind;
    let nextStep = step;
    const nextWp = wp;

    if (last.state === 'attack') {
      const curSpec = this.swingSpec(last.kind, last.step, last.wp);
      if (!curSpec) return;
      start = self.lastAt + Math.max(0, curSpec.dur - last.st);
      // the follow-up is whatever was pressed, played from the end of the current swing
      if (kind === 'light' && last.kind === 'light') nextStep = last.step < LIGHT_LUNGE.length - 1 ? last.step + 1 : 0;
      else nextStep = 0;
    } else if (last.state === 'heal') {
      return; // gulp timing is server-owned; let the snapshot absorb it
    }
    // an airborne sword press becomes the dive-slash (carries the jump forward for 0.3 s)
    if (this.predY > 0.25 || (last.y ?? 0) > 0.25) spec = AERIAL_LUNGE;
    else if (nextKind === 'heavy') spec = HEAVY_LUNGE;
    else if (nextKind === 'thrust') spec = THRUST_LUNGE;
    else if (nextKind === 'art') spec = ART_LUNGE;
    else if (nextKind === 'side') spec = SIDE_LUNGE[(nextWp ?? 'pistol') as SidearmId];
    else spec = LIGHT_LUNGE[clamp(nextStep, 0, LIGHT_LUNGE.length - 1)];
    if (!spec) return;
    // the swing locks walking from its start until the end of its clip
    if (start + spec.dur > this.predSwingUntil) { this.predSwingUntil = start + spec.dur; this.predSwingFrom = start; }
    if (spec.lunge > 0) {
      // repeated presses while a swing plays target the same follow-up slot: never stack lunges
      const dup = this.predMoves.some((m) => m.kind === 'lunge' && Math.abs(m.start - start) < 0.03);
      if (!dup) {
        this.predMoves.push({ start, dur: spec.time, dx: Math.sin(aim), dz: Math.cos(aim), kind: 'lunge', dist: spec.lunge });
        if (this.predMoves.length > 6) this.predMoves.shift();
      }
    }
    if (start <= now + 0.02) this.predYaw = aim;
  }

  getAimYaw(): number {
    // Lock-on squares the body (and the camera) up on the target for every swing, firearms included:
    // a locked flintlock/bazooka shot aims at the target's chest (see shotAim).
    if (this.lockId) {
      const self = this.entities.get(this.selfId);
      const t = this.entities.get(this.lockId);
      if (self && t && !t.last.dead) {
        const dx = t.last.x - self.last.x, dz = t.last.z - self.last.z;
        if (Math.hypot(dx, dz) > 0.05) return Math.atan2(dx, dz);
      }
    }
    return this.viewYaw;
  }

  /**
   * Direction a firearm shot needs to land on whatever the crosshair is over: { yaw, pitch } with
   * pitch positive = down (the server's convention). The aim camera sits over the shoulder, so its
   * ray is the truth for the reticle: cast that ray against the other fighters' capsules, the
   * floor and a far limit, then aim from the muzzle (0.55 m ahead on the body yaw line at chest
   * height 1.15) at the first thing it meets. Both yaw and pitch converge, because the camera ray
   * runs 0.86 m to the right of the muzzle line — sending the camera pitch raw used to drag every
   * shot into the dirt about 4 m ahead, and firing parallel to the camera left every shot 0.86 m
   * left of the crosshair.
   */
  private shotAim(_aim: number, self: Entity): { yaw: number; pitch: number } {
    const rs = self.renderSnap;
    // Lock-on auto-aim: while a target is locked, the shot converges on their chest with a little
    // lead on a moving target, so it lands even when the reticle is not exactly on them.
    const lockEnt = this.lockId ? this.entities.get(this.lockId) : undefined;
    if (lockEnt && lockEnt.id !== self.id) {
      const q = lockEnt.renderSnap;
      if (q.dead !== 1 && q.spec !== 1) {
        const span = lockEnt.lastAt - lockEnt.prevAt;
        let vx = 0, vy = 0, vz = 0;
        if (span > 0.004) {
          const k = 1 / span;
          vx = (lockEnt.last.x - lockEnt.prev.x) * k;
          vz = (lockEnt.last.z - lockEnt.prev.z) * k;
          vy = (lockEnt.last.y - lockEnt.prev.y) * k;
          const sp = Math.hypot(vx, vz);
          if (sp > 12) { vx *= 12 / sp; vz *= 12 / sp; } // a blink/teleport must not fling the aim
          vy = clamp(vy, -12, 12);
        }
        const cty = q.y + 1.15, my = rs.y + 1.15;
        // Lead with the round's real flight speed (server/game.mjs SIDEARMS): the flintlock bullet
        // travels at 90 m/s, the bazooka rocket only at 15 m/s. Using the bullet speed for the
        // rocket under-led it by ~6x and the shot fell short of a moving target.
        const leadSpeed = (self.last.eq || self.last.wp) === 'bazooka' ? ROCKET_LEAD_SPEED : GUN_LEAD_SPEED;
        let yaw = Math.atan2(q.x - rs.x, q.z - rs.z), pitch = 0;
        for (let i = 0; i < 4; i++) {
          const mx = rs.x + Math.sin(yaw) * 0.55, mz = rs.z + Math.cos(yaw) * 0.55;
          const t = Math.hypot(q.x - mx, q.z - mz, cty - my) / leadSpeed;
          const lx = q.x + vx * t * 0.9, lz = q.z + vz * t * 0.9, ly = cty + vy * t * 0.5;
          const hd = Math.hypot(lx - mx, lz - mz);
          yaw = Math.atan2(lx - mx, lz - mz);
          pitch = clamp(Math.atan2(-(ly - my), hd), -1.1, 1.2);
        }
        return { yaw, pitch };
      }
    }
    // The crosshair ray is built from the camera's own yaw (viewYaw) and this.pitch — exactly the
    // ray updateCamera() aims along — never from a lock-on yaw the camera is not actually facing.
    const aim = this.viewYaw;
    const fx = Math.sin(aim), fz = Math.cos(aim);
    const rx = -fz, rz = fx;
    // The exact ray updateCamera aims along once the aim blend is in.
    const ap = clamp(this.pitch - AIM_PITCH_BASE, AIM_PITCH_MIN, AIM_PITCH_MAX);
    const cp = Math.cos(ap), sp = Math.sin(ap);
    const ad = 2.95, sh = 0.86;
    const ox = rs.x - fx * ad * cp + rx * sh, oy = rs.y + 1.8 + ad * sp, oz = rs.z - fz * ad * cp + rz * sh;
    const dx = fx * cp, dy = -sp, dz = fz * cp;
    let best = 90;
    const hit = (t: number) => { if (t > 0 && t < best) best = t; };
    const R = 0.7;
    const a = dx * dx + dz * dz;
    for (const ent of this.entities.values()) {
      if (ent.id === self.id) continue;
      const q = ent.renderSnap;
      if (q.dead === 1 || q.spec === 1) continue;
      const ex = q.x - ox, ez = q.z - oz;
      const b = ex * dx + ez * dz;
      const disc = b * b - a * (ex * ex + ez * ez - R * R);
      if (disc < 0 || a < 1e-8) continue;
      const sq = Math.sqrt(disc);
      let t0 = (b - sq) / a, t1 = (b + sq) / a;
      if (t1 <= 0) continue;
      const lo = q.y - 0.1, hi = q.y + 1.85;
      if (Math.abs(dy) > 1e-6) {
        let ya = (lo - oy) / dy, yb = (hi - oy) / dy;
        if (ya > yb) { const s = ya; ya = yb; yb = s; }
        t0 = Math.max(t0, ya); t1 = Math.min(t1, yb);
      } else if (oy < lo || oy > hi) continue;
      if (t1 < Math.max(t0, 0.05)) continue;
      hit(Math.max(t0, 0.05));
    }
    if (dy < -1e-6) hit(-oy / dy); // the floor
    const py = oy + dy * best, px = ox + dx * best, pz = oz + dz * best;
    const mx = rs.x + fx * 0.55, my = rs.y + 1.15, mz = rs.z + fz * 0.55;
    const hd = Math.hypot(px - mx, pz - mz);
    return { yaw: Math.atan2(px - mx, pz - mz), pitch: clamp(Math.atan2(-(py - my), hd), -1.1, 1.2) };
  }

  toggleLock() {
    if (this.mode !== 'play') return;
    const self = this.entities.get(this.selfId);
    if (!self || self.last.spec) return;

    if (this.gameMode === 'duel') {
      if (this.lockId) {
        this.lockId = null;
        this.autoLockDisabled = true;
      } else {
        this.autoLockDisabled = false;
        const foeId = this.room?.fighterIds.find((id) => id !== this.selfId) ?? null;
        if (foeId && this.lockId !== foeId) this.lockFrameT = 0.35;
        this.lockId = foeId;
      }
      return;
    }

    if (this.lockId) { this.lockId = null; return; }

    let bestId: string | null = null;
    let bestScore = Infinity;
    for (const [id, e] of this.entities) {
      if (id === this.selfId || e.last.dead || e.last.spec) continue;
      const dx = e.last.x - self.last.x, dz = e.last.z - self.last.z;
      const d = Math.hypot(dx, dz);
      if (d > 24) continue;
      const ang = Math.abs(normAngle(Math.atan2(dx, dz) - this.viewYaw));
      const score = ang * 4 + d * 0.085;
      if (score < bestScore) { bestScore = score; bestId = id; }
    }
    this.lockId = bestId;
    if (bestId) this.lockFrameT = 0.35;
  }

  /** Add camera trauma (0..1). The amplitude curve is applied in updateCamera; shakeScale is applied there once. */
  addShake(amount: number) {
    if (amount <= 0) return;
    this.shake = Math.min(1, this.shake + amount * 0.85);
  }

  /** Brief local hit-stop (slow-motion beat) after clean hits, deflects and deathblows. Off in the manual test driver. */
  addHitStop(seconds: number) {
    if (this.skipRender || this.manual) return;
    this.hitStop = Math.max(this.hitStop, seconds);
  }

  // ── Per-frame ─────────────────────────────────────────────────────────────

  private frame = () => {
    this.raf = requestAnimationFrame(this.frame);
    this.step();
  };

  /** Advance one frame: input → camera → rigs → arena → effects → draw. Called by the rAF loop or a manual driver. */
  step() {
    const now = performance.now() / 1000;
    // Up to 100 ms per frame is simulated in full: on a 10 FPS potato the world still runs at real
    // speed instead of slowing to a crawl, and input/camera steps stay proportional to wall time.
    const rawDt = now - this.lastFrame;
    const realDt = clamp(rawDt, 0.0001, 0.1);
    this.lastFrame = now;
    // Smoothed frame rate for the HUD readout (skip alt-tab gaps and hidden-tab wakes).
    if (rawDt > 0.0005 && rawDt < 1.2 && !document.hidden) {
      const inst = 1 / rawDt;
      this.fps = this.fps > 0 ? this.fps + (inst - this.fps) * 0.08 : inst;
    }
    // Hit-stop: for a few frames after a clean hit / deflect / deathblow the world runs at 8 % speed.
    // Purely client-side and skipped whenever rendering is off (manual test driver, smoke tests).
    let scale = 1;
    if (this.hitStop > 0) {
      this.hitStop = Math.max(0, this.hitStop - realDt);
      scale = 0.08;
    }
    const dt = realDt * scale;
    this.time += dt;

    this.handleInput(realDt, now);
    // Rigs are interpolated first so the camera can follow the same smooth render position.
    this.updateRigs(dt, now, realDt);
    this.updateCamera(dt, now);
    this.arena.update(dt, this.time);
    this.effects.update(dt, this.camera, this.rt.height || this.renderer.domElement.height || window.innerHeight);

    if (!this.skipRender) this.render();
    this.adaptQuality(rawDt);
  }

  /**
   * Frame-time auto-tuner: when frames stay slower than ~40 FPS for ~1.5 s, shed detail in steps
   * instead of letting the game crawl —
   *   1: fewer particles, chunkier pixels, canvas locked to pixel-art resolution
   *   2: lite arena, potato tier (unlit arena + fighters), another pixel
   *   3: last resort — chunkier pixels (up to 8) and the thinnest particle budget
   * Applies to `auto`, `low` and `medium`; the explicit `high` preset is never touched. The level
   * only resets when the preset is re-applied (no flapping back and forth).
   */
  private adaptQuality(rawDt: number) {
    if (this.quality === 'high' || this.manual || this.skipRender) return;
    // A hidden tab gets no rAF at all and alt-tabbing hands back one huge gap: neither is a real
    // frame time. Frames up to 1.2 s still count, so a machine crawling at 1-2 FPS (the one that needs
    // the steps most) keeps adapting instead of being ignored for being "too slow".
    if (document.hidden || rawDt < 0 || rawDt > 1.2) {
      this.frameAcc = 0;
      this.frameCount = 0;
      return;
    }
    this.frameAcc += rawDt;
    this.frameCount++;
    if (this.frameAcc < 1.5) return;
    const avg = this.frameAcc / this.frameCount;
    this.frameAcc = 0;
    this.frameCount = 0;
    if (avg <= 0.025 || this.degradeLevel >= 3) return;
    this.degradeLevel++;
    if (this.degradeLevel === 1) {
      this.degradeFactor = 0.6;
      this.effects.quality = Math.max(0.12, this.baseEffectsQuality() * this.particlesScale * this.degradeFactor);
      this.setPixelSize(Math.min(6, this.pixelSize + 1));
    } else if (this.degradeLevel === 2) {
      this.degradeFactor = 0.42;
      this.effects.quality = Math.max(0.12, this.baseEffectsQuality() * this.particlesScale * this.degradeFactor);
      this.setPotato(true);
      this.setPixelSize(Math.min(7, this.pixelSize + 1));
    } else {
      // last resort: chunkier pixels and the thinnest particle budget (cheap on CPU rasterisers)
      this.degradeFactor = 0.3;
      this.effects.quality = Math.max(0.1, this.baseEffectsQuality() * this.particlesScale * this.degradeFactor);
      this.setPixelSize(Math.min(8, this.pixelSize + 1));
    }
    if (this.outDiv !== this.outDivFor()) this.resize();
  }

  private updateCamera(dt: number, now: number) {
    const look = this.input.consumeLook();
    let desiredPos = this.v1;
    let desiredLook = this.v2;
    let targetFov = 52;
    let followRate = 2.2;

    if (this.mode === 'menu' || !this.selfId) {
      this.aimBlend = 0;
      const yaw = Math.PI + Math.sin(this.time * 0.045) * 0.55;
      // Close, low maps pull the menu camera inside their ring (the dojo walls, the blossom trees that
      // stand at r≈29 where the wide orbit would pass straight through a canopy).
      const tight = this.mapId === 'dojo' || this.mapId === 'blossom';
      const dist = tight ? 23 : 30;
      const pitch = this.mapId === 'dojo' ? 0.19 : tight ? 0.2 : 0.17;
      const center = this.v3.set(0, 2.3, 0);
      desiredLook.copy(center).add(new THREE.Vector3(0, 0.4, 0));
      desiredPos.set(
        center.x - Math.sin(yaw) * dist * Math.cos(pitch),
        center.y + dist * Math.sin(pitch),
        center.z - Math.cos(yaw) * dist * Math.cos(pitch)
      );
      targetFov = 50;
      followRate = 1.8;
    } else {
      const selfEnt = this.entities.get(this.selfId);
      if (!selfEnt) return;
      const self = selfEnt.last;
      const spectating = self.spec === 1;

      if (spectating) {
        // cinematic orbit around the duel
        this.aimBlend = 0;
        const fighters = (this.room?.fighterIds ?? [])
          .map((id) => this.entities.get(id))
          .filter((e): e is Entity => !!e && !e.last.dead);
        let cx = 0, cz = 0, cy = 1.3;
        if (fighters.length >= 2) {
          cx = (fighters[0].last.x + fighters[1].last.x) / 2;
          cz = (fighters[0].last.z + fighters[1].last.z) / 2;
          cy = 1.35 + (fighters[0].last.y + fighters[1].last.y) * 0.25;
          const dx = fighters[1].last.x - fighters[0].last.x;
          const dz = fighters[1].last.z - fighters[0].last.z;
          const dl = Math.hypot(dx, dz);
          if (dl > 0.1) this.lastSpectatorBase = Math.atan2(dz / dl, -dx / dl);
        } else if (fighters.length === 1) {
          cx = fighters[0].last.x; cz = fighters[0].last.z; cy = 1.4;
          this.lastSpectatorBase = -Math.PI / 2 + Math.sin(this.time * 0.12) * 0.55;
        }
        const baseYaw = this.lastSpectatorBase;
        if (Math.abs(look.dx) > 0.01) {
          this.specOrbit -= look.dx * 0.0024;
          this.lastLookAt = this.time;
        }
        this.specOrbit = clamp(this.specOrbit, -1.2, 1.2);
        if (this.time - this.lastLookAt > 2.2) this.specOrbit *= Math.exp(-0.9 * dt);
        const yaw = baseYaw + this.specOrbit;
        const dist = 12.6;
        const pitch = 0.31;
        desiredLook.set(cx, cy, cz);
        desiredPos.set(
          cx - Math.sin(yaw) * dist * Math.cos(pitch),
          cy + dist * Math.sin(pitch),
          cz - Math.cos(yaw) * dist * Math.cos(pitch)
        );
        targetFov = 54;
        followRate = 4.2;
      } else {
        // look controls
        const gunAiming = self.eq === 'pistol' || self.eq === 'bazooka' || (self.state === 'attack' && self.kind === 'side' && (self.wp === 'pistol' || self.wp === 'bazooka'));
        if (Math.abs(look.dx) > 0.001 || Math.abs(look.dy) > 0.001) this.lookMoveAt = this.time;
        const lockedEnt = this.lockId ? this.entities.get(this.lockId) : undefined;
        if (lockedEnt) {
          // Sekiro-style hard lock: for as long as the lock holds, the camera continuously frames
          // the target and the mouse no longer turns the view horizontally. Movement is
          // camera-relative (see handleInput), so holding left/right circles the locked target
          // while up/down closes in or backs away — the body turns into the move direction, the
          // camera stays on the foe.
          const desiredYaw = Math.atan2(lockedEnt.last.x - self.x, lockedEnt.last.z - self.z);
          this.viewYaw = lerpAngle(this.viewYaw, desiredYaw, 1 - Math.exp(-12 * dt));
          this.lockFrameT = 0;
          if (gunAiming) {
            // keep the reticle on the locked target's chest too, so screen centre agrees with the shot
            const q = lockedEnt.renderSnap;
            const d = Math.hypot(q.x - self.x, q.z - self.z) + 2.95;
            const want = clamp(Math.atan2(self.y + 1.8 - (q.y + 1.15), d), AIM_PITCH_MIN, AIM_PITCH_MAX);
            this.pitch = clamp(lerp(this.pitch, AIM_PITCH_BASE + want, 1 - Math.exp(-10 * dt)), -0.95, 1.2);
          }
        }
        if (Math.abs(look.dx) > 0.001 && !lockedEnt) {
          // Right vector of the camera basis is (-cos yaw, sin yaw), so turning the mouse right
          // (dx > 0) has to *decrease* yaw; "+= dx" turned the view left and felt inverted.
          this.viewYaw -= look.dx * 0.00245 * this.input.lookSens;
        }
        // Full vertical look range: from looking well up at the sky (-0.95 rad) to a high
        // over-the-head view (1.2 rad). Positive pitch lifts the camera; negative looks up.
        this.pitch = clamp(this.pitch + look.dy * 0.0021 * this.input.lookSens * (this.input.invertY ? -1 : 1), -0.95, 1.2);

        const dead = self.dead === 1;
        const malletSwing = self.state === 'attack' && self.kind === 'side' && self.wp === 'mallet';
        // Render-space position: the same interpolated point the rig is drawn at, so the camera
        // glides with the 30 Hz simulation instead of stepping with every snapshot.
        const rs = selfEnt.renderSnap;
        const fx = Math.sin(this.viewYaw), fz = Math.cos(this.viewYaw);
        const rx = -Math.cos(this.viewYaw), rz = Math.sin(this.viewYaw);

        // Close over-the-shoulder rig. Camera and look point share the same shoulder offset, so the
        // view direction stays exactly viewYaw (reticle, movement and attacks all agree).
        // Tight over-the-right-shoulder rig: close enough that footwork and swings fill the frame.
        // Locked on: ease the camera back onto the centre line (no shoulder offset) and a touch
        // further out, so the locked target sits in the middle of the frame ahead of the player.
        this.lockBlend = lerp(this.lockBlend, this.lockId && !dead ? 1 : 0, 1 - Math.exp(-8 * dt));
        const dist = (dead ? 7.6 : malletSwing ? 4.6 : 3.55 + 0.6 * this.lockBlend) * this.camDistScale;
        if (dead) this.pitch = lerp(this.pitch, 0.62, 1 - Math.exp(-2 * dt));
        const targetY = rs.y + (dead ? 0.85 : 1.5);
        const shoulder = dead ? 0 : 0.66 * (1 - this.lockBlend);
        desiredLook.set(rs.x + rx * shoulder, targetY + 0.12, rs.z + rz * shoulder);
        const horiz = dist * Math.cos(this.pitch);
        desiredPos.set(
          rs.x - fx * horiz + rx * shoulder,
          targetY + dist * Math.sin(this.pitch) + 0.28,
          rs.z - fz * horiz + rz * shoulder
        );
        if (desiredPos.y < 0.35) desiredPos.y = 0.35;
        targetFov = this.baseFov;
        // Speed rush: sprinting widens the lens a little. Hysteresis + gentle rates so a snapshot
        // that briefly reports another state, or a momentary dip in predicted speed, can never
        // pump the FOV on and off mid-sprint (that read as the camera jerking while running).
        const predSpeed = Math.hypot(this.predVelX, this.predVelZ);
        if (dead || !this.input.sprinting) this.rushLatch = 0;
        else if (self.state === 'idle' && predSpeed > 4.6) this.rushLatch = 1;
        else if (predSpeed < 2.8) this.rushLatch = 0;
        const rushTarget = this.rushLatch ? 1 : 0;
        const rushRate = rushTarget > this.speedBlend ? 3.2 : 4.5;
        this.speedBlend = lerp(this.speedBlend, rushTarget, 1 - Math.exp(-rushRate * dt));
        if (this.speedBlend > 0.001) targetFov += 3.6 * this.speedBlend;
        if (self.state === 'attack' && (self.kind === 'heavy' || self.kind === 'thrust' || self.kind === 'art' || self.kind === 'perilous')) targetFov += 1.5;
        followRate = 22;

        // Over-the-shoulder aiming camera for firearms: pull in, shift right, tighten FOV.
        // Kept parallel to the walking camera (same right-axis offset) so the reticle centre is
        // always the server-side aim yaw — bullets land where the crosshair points.
        // Over-the-shoulder aim stays up for as long as a firearm is drawn (and during any gun shot).
        const aiming = !dead && (self.eq === 'pistol' || self.eq === 'bazooka' || (self.state === 'attack' && self.kind === 'side' && (self.wp === 'pistol' || self.wp === 'bazooka')));
        this.aimBlend = lerp(this.aimBlend, aiming ? 1 : 0, 1 - Math.exp(-14 * dt));
        const b = this.aimBlend;
        if (b > 0.001) {
          // The aiming rig follows the mouse vertically too: pitch > 0 looks down, < 0 looks up,
          // and the camera's rest pitch counts as level (mouse untouched = aiming straight ahead).
          // The shot direction is converged onto this same ray in shotAim().
          const ap = clamp(this.pitch - AIM_PITCH_BASE, AIM_PITCH_MIN, AIM_PITCH_MAX), ad = 2.95, sh = 0.86;
          const cp = Math.cos(ap), sp = Math.sin(ap);
          this.aimP.set(
            rs.x - fx * ad * cp + rx * sh,
            rs.y + 1.5 + ad * sp + 0.3,
            rs.z - fz * ad * cp + rz * sh
          );
          // Aim down the exact ray the crosshair sits on (screen centre = camera forward).
          this.aimL.set(this.aimP.x + fx * cp * 14, this.aimP.y - sp * 14, this.aimP.z + fz * cp * 14);
          desiredPos.lerp(this.aimP, b);
          desiredLook.lerp(this.aimL, b);
          targetFov = lerp(targetFov, 46, b);
          followRate = lerp(followRate, 24, b);
        }
        const maxR = this.arena.camMaxRadius;
        if (maxR > 0) {
          const rr = Math.hypot(desiredPos.x, desiredPos.z);
          // Soft radial limit (tanh approaches maxR smoothly) so sprinting along the dojo rim
          // eases in instead of hitting a hard clamp that snapped the camera sideways.
          const soft = maxR * Math.tanh(rr / maxR);
          if (rr > 0.001 && soft < rr) { const s = soft / rr; desiredPos.x *= s; desiredPos.z *= s; }
        }
      }
    }

    // shake + fov kick — trauma decays every frame; the offset grows super-linearly so light taps
    // barely nudge the view while heavy hits and deathblows kick it hard. shakeScale applies once.
    this.fovKick = Math.max(0, this.fovKick - dt * 9);
    if (this.shake > 0) {
      this.shake = Math.max(0, this.shake - dt * (1.9 + this.shake * 2.4));
    }
    if (!this.camReady) {
      this.camPos.copy(desiredPos);
      this.camLook.copy(desiredLook);
      this.fov = targetFov;
      this.camReady = true;
    }
    const alpha = 1 - Math.exp(-followRate * dt);
    this.camPos.lerp(desiredPos, alpha);
    this.camLook.lerp(desiredLook, 1 - Math.exp(-followRate * 1.15 * dt));

    const k = this.shake * this.shakeScale;
    const amp = k > 0 ? (0.5 * k + 0.62 * k * k) : 0; // metres at the camera
    const sx = amp ? (Math.random() - 0.5) * 2 * amp : 0;
    const sy = amp ? (Math.random() - 0.5) * 2 * amp * 0.8 : 0;
    const sz = amp ? (Math.random() - 0.5) * 2 * amp * 0.45 : 0;
    this.camera.position.set(this.camPos.x + sx, this.camPos.y + sy, this.camPos.z + sz);
    this.camera.lookAt(this.camLook.x + sx * 0.7, this.camLook.y + sy * 0.7, this.camLook.z + sz * 0.4);
    if (k > 0) this.camera.rotateZ((Math.random() - 0.5) * 2 * k * k * 0.075);

    const wantedFov = targetFov + this.fovKick;
    this.fov = lerp(this.fov, wantedFov, 1 - Math.exp(-9 * dt));
    if (Math.abs(this.camera.fov - this.fov) > 0.01) {
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  private lastSpectatorBase = -Math.PI / 2;

  private updateRigs(dt: number, now: number, realDt = dt) {
    const renderAt = now - this.interpDelay;
    let selfAlive = false;

    for (const ent of this.entities.values()) {
      const isSelf = ent.id === this.selfId;
      const last = ent.last;
      // Remote bodies are drawn at the buffered render cursor; the local fighter is drawn where the
      // predictor says (alpha evaluated at local time). alpha is clamped to [0, 1.75]: inside the
      // buffer it interpolates between the last two snapshots, and if one arrives late the body
      // glides up to three quarters of a tick further along its last velocity instead of freezing.
      const at = isSelf && !last.spec ? now : renderAt;
      const span = ent.lastAt - ent.prevAt;
      const alpha = span > 0.0001 ? clamp((at - ent.prevAt) / span, 0, 1.75) : 1;
      const render: PlayerSnap = {
        ...last,
        x: lerp(ent.prev.x, last.x, alpha),
        y: lerp(ent.prev.y, last.y, alpha),
        z: lerp(ent.prev.z, last.z, alpha),
        yaw: lerpAngle(ent.prev.yaw, last.yaw, alpha),
      };
      if (isSelf && !last.spec) {
        // The local fighter is drawn where the predictor says, not where the last snapshot was.
        if (this.predictSelf(last, now)) {
          render.x = this.predX + this.predErrX;
          render.y = Math.max(0, this.predY + this.predErrY);
          render.z = this.predZ + this.predErrZ;
          render.yaw = this.predYaw;
        }
      }
      ent.renderSnap = render;

      const guard = last.guard === 1;
      const sprint = isSelf && this.input.sprinting && !last.spec;
      const stride0 = ent.rig.strideCount;
      ent.rig.update(render, at, ent.lastAt, dt, guard, sprint, this.time, realDt);
      // footfall dust: each half turn of the stride cycle puffs a little dust at the feet
      if (isSelf && ent.rig.strideCount !== stride0 && last.state === 'idle' && last.y < 0.05) {
        const back = 0.18;
        this.v3.set(render.x - Math.sin(render.yaw) * back, 0.06, render.z - Math.cos(render.yaw) * back);
        this.effects.footDust(this.v3, sprint ? 1.25 : 0.8);
      }
      if (isSelf) {
        // Latch the speed-line overlay with hysteresis on the predicted speed: rig.moveSpeed
        // hovers around the old 2.2 threshold while sprinting, which toggled the animated
        // overlay on and off mid-run and read as a camera/visual jerk.
        const sp = Math.hypot(this.predVelX, this.predVelZ);
        if (!sprint || last.state !== 'idle' || last.y >= 0.05 || sp < 2.8) this.sprintFxLatch = 0;
        else if (sp > 4.6) this.sprintFxLatch = 1;
        document.body.classList.toggle('is-sprinting', this.sprintFxLatch === 1);
      }

      // sword trail active window
      const st = last.st + Math.max(0, at - ent.lastAt);
      let active = false;
      if (last.state === 'attack') {
        // only the katana leaves a steel arc — sidearms have their own effects
        const sideSwing = last.kind === 'side';
        if (!sideSwing) {
          const hitT = last.kind === 'heavy' ? 0.37
            : last.kind === 'thrust' ? THRUST_LUNGE.hit
            : last.kind === 'art' ? ART_LUNGE.hit
            : last.kind === 'perilous' ? (PERIL_HIT[last.peril ?? 'thrust'] ?? 0.42)
            : LIGHT_HIT[clamp(last.step, 0, LIGHT_HIT.length - 1)];
          active = st > hitT - 0.085 && st < hitT + 0.165;
        }
      } else if (last.state === 'deathblow') {
        active = st > 0.26 && st < 0.52;
      }
      const blade = ent.rig.getBlade();
      this.effects.updateTrail(ent.id, blade.base, blade.tip, last.color, active, dt);
      if (isSelf) selfAlive = !last.dead;
    }
    void selfAlive;
  }

  /**
   * Offset-based client-side prediction for the local fighter.
   *
   * Every authoritative snapshot rewinds the predicted base onto the server position and stores
   * the difference between what was on screen and the new truth as `predErrX/Z`; that residual
   * decays exponentially, so corrections read as a quick glide instead of a jump. Between
   * snapshots the base is integrated locally in real wall time: walking (the server's speed
   * model, arena clamp and pillar push-out), attack lunges and dodge slides (planned at key press,
   * clipped to their real time windows) and facing (aim/lock/strafe/move direction).
   */
  private reconcileSelf(ps: PlayerSnap, now: number, snapAt = now) {
    const phase = this.room?.phase;
    const live = (phase === 'live' || phase === 'lobby') && ps.dead !== 1 && ps.state !== 'dead';
    if (!live) {
      this.predX = ps.x; this.predZ = ps.z; this.predYaw = ps.yaw;
      this.predY = ps.y || 0; this.predVy = 0; this.predErrY = 0;
      this.predErrX = 0; this.predErrZ = 0; this.predAt = now; this.predReady = true;
      this.predVelX = 0; this.predVelZ = 0;
      this.predMoves.length = 0;
      this.predHist.length = 0;
      this.predDodgeReadyAt = 0;
      this.predDodgePressAt = 0; this.predJumpQueuedAt = 0; this.predLandAt = 0;
      this.predCancelAt = 0; this.predSwingUntil = 0; this.predSwingFrom = 0;
      this.predWasDead = true;
      return;
    }
    if (!this.predReady) {
      this.predX = ps.x; this.predZ = ps.z; this.predYaw = ps.yaw;
      this.predY = ps.y || 0; this.predVy = 0; this.predErrY = 0;
      this.predErrX = 0; this.predErrZ = 0; this.predAt = now; this.predReady = true;
      this.predVelX = 0; this.predVelZ = 0;
      this.predHist.length = 0;
      this.predDodgeReadyAt = snapAt + (ps.cd ?? 0);
      this.predWasDead = false;
    } else if (this.predWasDead) {
      // Respawn after death / spectate: jump straight to the spawn point, never glide across the arena.
      this.predX = ps.x; this.predZ = ps.z; this.predYaw = ps.yaw;
      this.predY = ps.y || 0; this.predVy = 0; this.predErrY = 0;
      this.predErrX = 0; this.predErrZ = 0; this.predAt = now;
      this.predVelX = 0; this.predVelZ = 0;
      this.predHist.length = 0;
      this.predMoves.length = 0;
      this.predDodgeReadyAt = snapAt + (ps.cd ?? 0);
      this.predDodgePressAt = 0; this.predJumpQueuedAt = 0; this.predLandAt = 0;
      this.predCancelAt = 0; this.predSwingUntil = 0; this.predSwingFrom = 0;
      this.predWasDead = false;
    } else {
      // The snapshot carries the server's remaining dodge cooldown: snapAt + cd is the server's
      // cooldown expiry mapped onto the snapshot clock. Use it as the authority — but a snapshot
      // sampled BEFORE a locally predicted press can't know about that press yet, so keep the
      // local estimate until a newer sample confirms or refutes it.
      const cdLeft = ps.cd ?? 0;
      const snapReady = snapAt + cdLeft;
      const freshVsPress = snapAt >= this.predDodgePressAt - 0.001;
      // Align a dodge to the authoritative action clock BEFORE integrating, otherwise a dodge
      // planned at key-press time runs up to one server tick early (0.3-0.6 m of drift).
      if (ps.state === 'dodge') {
        const tStart = snapAt - ps.st;
        // Align the NEAREST locally planned dodge started at or before the sample; remove every
        // other dodge plan from the past (the server plays one dodge at a time, so anything else
        // is a phantom refused press that would slide on top of the real dash). Plans whose start
        // is newer than this sample are presses still in flight — leave them alone.
        let match: (typeof this.predMoves)[number] | null = null;
        let best = 0.35;
        for (const m of this.predMoves) {
          if (m.kind !== 'dodge') continue;
          if (m.start < snapAt - 1.2 || m.start > snapAt + 0.02) continue;
          const dd = Math.abs(m.start - tStart);
          if (dd < best) { best = dd; match = m; }
        }
        for (let i = this.predMoves.length - 1; i >= 0; i--) {
          const m = this.predMoves[i];
          if (m.kind === 'dodge' && m !== match && m.start <= snapAt + 0.02) this.predMoves.splice(i, 1);
        }
        if (match) {
          match.start = tStart; match.dur = DODGE_DUR;
        } else {
          // A dodge we did not predict ourselves (press inside the cooldown margin, posture-break
          // escape, ...): credit its slide from the server clock so it is still predicted.
          let dx = -Math.sin(ps.yaw), dz = -Math.cos(ps.yaw);
          const mag = Math.hypot(this.moveMx, this.moveMz);
          if (mag >= 0.15) { dx = this.moveMx / mag; dz = this.moveMz / mag; }
          // A dodge already under way when first seen: keep its plan start at/before the sample.
          this.predMoves.push({ start: tStart, dur: DODGE_DUR, dx, dz, kind: 'dodge', dist: 0 });
          if (this.predMoves.length > 6) this.predMoves.shift();
        }
        // cd started with this dodge: exact expiry = tStart + DODGE_CD (mapped).
        const ready = tStart + DODGE_CD;
        if (freshVsPress) this.predDodgeReadyAt = Math.max(ready, snapReady);
        else this.predDodgeReadyAt = Math.max(this.predDodgeReadyAt, ready);
        if (freshVsPress) this.predDodgePressAt = 0;
      } else if (ps.state === 'hit' || ps.state === 'broken' || ps.state === 'dead' || ps.state === 'mikiri') {
        this.predMoves.length = 0;
        this.predSwingUntil = 0; this.predSwingFrom = 0;
        if (freshVsPress) { this.predDodgeReadyAt = snapReady; this.predDodgePressAt = 0; }
      } else {
        // A sample that is newer than our press AND still shows plain idle with no cooldown
        // confirms the server refused the press — but only once it was taken well after the press
        // reaches the server. A sample caught in the few ms while the press is still in flight also
        // reads "idle, cd 0" and must not clear the local cooldown (that let a mashed second dodge
        // through as a phantom slide the server never played).
        const confirmsRefusal = cdLeft <= 0 && snapAt >= this.predDodgePressAt + 0.12;
        if (freshVsPress && confirmsRefusal) { this.predDodgeReadyAt = snapReady; this.predDodgePressAt = 0; }
        else if (cdLeft > 0 || snapReady > this.predDodgeReadyAt) this.predDodgeReadyAt = Math.max(this.predDodgeReadyAt, snapReady);
        // Not dodging: retire dodge plans that have run out (refused presses / finished steps).
        for (let i = this.predMoves.length - 1; i >= 0; i--) {
          const m = this.predMoves[i];
          if (m.kind === 'dodge' && m.start + DODGE_DUR + 0.25 < snapAt) this.predMoves.splice(i, 1);
        }
      }
      // Reconcile at the snapshot's own sample time `snapAt` (local clock). The predicted base is
      // re-anchored onto the server: base = server position at snapAt + the locally predicted
      // motion since then (the recorded path is shifted by the same amount). The drawn fighter
      // stays continuous because the anchor shift is parked in predErrX/Z, which fades out
      // smoothly, so a snapshot never pops the rig — and because the base is anchored on every
      // snapshot it cannot keep a permanent offset from the server. (The old code left the base
      // where the predictor had drifted to and re-applied the whole gap as a fast-fading visual
      // offset on every snapshot: a standing fighter slid back and forth half a metre at the
      // snapshot rate, which the rig read as running — walk/run clip flapping — with the camera
      // lurching along.)
      let px: number, pz: number, py: number;
      // A sample that is more than half a second old (huge stall / backlog) is no longer a useful
      // anchor: the fighter has moved a long way since, so correcting toward it would only pop.
      let tooStale = now - snapAt > 0.5;
      if (tooStale) {
        px = ps.x; pz = ps.z; py = ps.y || 0;
      } else if (snapAt >= this.predAt) {
        // No frame since the sample: advance the prediction to the sample instant.
        this.predictSelf(ps, snapAt);
        px = this.predX; pz = this.predZ; py = this.predY;
      } else {
        // The sample predates the last rendered frame: read the predicted path at that instant.
        const h = this.predSampleAt(snapAt);
        if (h) { px = h.x; pz = h.z; py = h.y; }
        else if (this.predHist.length && snapAt < this.predHist[0].t - 0.06) {
          // Older than any recorded path (huge network / frame stall): comparing it against
          // today's position would mistake minutes of motion for prediction error. Drop it.
          px = ps.x; pz = ps.z; py = ps.y || 0; tooStale = true;
        } else { px = this.predX; pz = this.predZ; py = this.predY; }
      }
      const dx = tooStale ? 0 : ps.x - px, dz = tooStale ? 0 : ps.z - pz;
      const dy = tooStale ? 0 : (ps.y || 0) - py;
      // Only an absurd disagreement (multi-arena teleport) snaps the base outright; every ordinary
      // correction is parked in the residual, which glides to the truth at a bounded speed. True
      // respawns were already handled above (predWasDead / non-live), so a 3 m correction after an
      // unpredicted dodge now glides instead of popping the fighter across the screen in one frame.
      if (Math.hypot(dx, dz) > 14) {
        this.predX = ps.x; this.predZ = ps.z; this.predErrX = 0; this.predErrZ = 0;
        this.predY = ps.y || 0; this.predVy = 0; this.predErrY = 0;
        this.predYaw = ps.yaw; this.predVelX = 0; this.predVelZ = 0;
        this.predAt = Math.max(this.predAt, snapAt);
        this.predHist.length = 0;
      } else {
        this.predX += dx; this.predZ += dz;
        this.predErrX -= dx; this.predErrZ -= dz;
        for (const h of this.predHist) { h.x += dx; h.z += dz; }
        // Vertical anchor: only a big mismatch (unpredicted launch/landing) snaps; arc drift glides.
        if (Math.abs(dy) > 2.5) {
          this.predY = ps.y || 0; this.predVy = 0; this.predErrY = 0;
          for (const h of this.predHist) h.y += dy;
        } else {
          this.predY += dy; this.predErrY -= dy;
          if (this.predY <= 0 && (ps.y || 0) <= 0.001) { this.predY = 0; this.predVy = 0; }
          for (const h of this.predHist) h.y += dy;
        }
      }
      // Facing is turned smoothly by the predictor itself; only a true half-turn correction snaps.
      if (Math.abs(normAngle(ps.yaw - this.predYaw)) > 2.4) this.predYaw = ps.yaw;
    }

    // Re-anchor planned lunges onto the authoritative attack clock. The snapshot knows exactly when
    // the swing the server is playing started (now − ps.st) and which move it is; a plan made at
    // key-press time (possibly early or late when the press was buffered) is snapped to that clock
    // rather than shoving the fighter on its own schedule, and a swing that never started loses its
    // plan so it can never fire a phantom forward hop.
    const cancelFresh = snapAt >= this.predCancelAt;
    if (ps.state === 'attack') {
      const spec = this.swingSpec(ps.kind, ps.step, ps.wp);
      const tStart = snapAt - ps.st;
      // Walk lock: the server blocks walking for the whole swing (until actionStart + actionDur).
      const endAt = tStart + (ps.sd > 0 ? ps.sd : spec?.dur ?? 0);
      if (cancelFresh) { this.predSwingUntil = endAt; this.predSwingFrom = tStart; }
      else if (endAt > this.predSwingUntil) { this.predSwingUntil = endAt; this.predSwingFrom = tStart; }
      if (spec) {
        let idx = -1, best = 0.24;
        for (let i = 0; i < this.predMoves.length; i++) {
          const m = this.predMoves[i];
          if (m.kind !== 'lunge') continue;
          if (m.start > snapAt + 0.02) continue; // press still in flight, newer than this sample
          const dd = Math.abs(m.start - tStart);
          if (dd < best) { best = dd; idx = i; }
        }
        if (idx >= 0) {
          const m = this.predMoves[idx];
          m.start = tStart; m.dur = spec.time; m.dist = spec.lunge;
          m.dx = Math.sin(ps.yaw); m.dz = Math.cos(ps.yaw);
        } else if (spec.lunge > 0 && ps.st < spec.time) {
          this.predMoves.push({ start: tStart, dur: spec.time, dx: Math.sin(ps.yaw), dz: Math.cos(ps.yaw), kind: 'lunge', dist: spec.lunge });
          if (this.predMoves.length > 6) this.predMoves.shift();
        }
      }
      for (let i = this.predMoves.length - 1; i >= 0; i--) {
        const m = this.predMoves[i];
        if (m.kind === 'lunge' && m.start <= snapAt + 0.02 && m.start < tStart - 0.24) this.predMoves.splice(i, 1);
      }
    } else {
      // Swing lock ends once a sample newer than the last predicted cancel shows no attack, provided
      // the sampled swing had already started when this snapshot was taken (a queued follow-up
      // pressed after the sample must survive until a newer snapshot sees it).
      if (cancelFresh && this.predSwingUntil > snapAt && this.predSwingFrom <= snapAt + 0.02) {
        this.predSwingUntil = snapAt; this.predSwingFrom = 0;
      }
      // Not attacking: retire lunge plans the server has already had time to see and did not start.
      // Compared against the SAMPLE time (not wall-clock now): a press newer than this snapshot may
      // still be in flight to the server, and dropping it used to make chained presses flicker.
      for (let i = this.predMoves.length - 1; i >= 0; i--) {
        const m = this.predMoves[i];
        if (m.kind === 'lunge' && m.start <= snapAt + 0.02 && m.start < snapAt - 0.06) this.predMoves.splice(i, 1);
      }
    }
  }

  /** Interpolated predicted (uncorrected) position at local time `t`, from the recorded path. */
  private predSampleAt(t: number): { x: number; y: number; z: number } | null {
    const h = this.predHist;
    if (!h.length) return null;
    if (t <= h[0].t) return t < h[0].t - 0.06 ? null : { x: h[0].x, y: h[0].y, z: h[0].z };
    for (let i = h.length - 1; i > 0; i--) {
      const a = h[i - 1], b = h[i];
      if (t >= a.t && t <= b.t) {
        const k = (t - a.t) / Math.max(1e-4, b.t - a.t);
        return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k };
      }
    }
    const l = h[h.length - 1];
    return { x: l.x, y: l.y, z: l.z };
  }

  /** Advance the local prediction to `now`. Returns true when the predicted position should be rendered. */
  private predictSelf(last: PlayerSnap, now: number): boolean {
    if (!this.predReady) return false;
    const phase = this.room?.phase;
    const live = (phase === 'live' || phase === 'lobby') && last.dead !== 1 && last.state !== 'dead';
    // Cap the per-frame catch-up at the same 100 ms the rest of the frame sim uses: after a long
    // hitch the fighter does not teleport half a second down the road in one frame; the snapshot
    // reconcile glides the difference instead.
    const step = clamp(now - this.predAt, 0, 0.1);
    const t0 = now - step;
    const t1 = now;
    this.predAt = now;
    if (!live) return false;
    if (step <= 0) return true;

    const state = last.state;
    const self = this.entities.get(this.selfId);
    const snapT = self ? self.lastAt : now;
    // The server only walks while its state is idle/heal. Model that state at t1 from the
    // snapshot (aged by the snapshot clock), overridden by our own predicted swings and dodges:
    // trusting the stale snapshot state made the client keep walking through a predicted dodge
    // (or a swing that a dodge had already cancelled), adding a full phantom stride per action.
    const swingBlocked = this.predSwingUntil > t1;
    let dodgeBlocked = false;
    for (const mv of this.predMoves) {
      if (mv.kind === 'dodge' && t1 >= mv.start && t1 < mv.start + mv.dur) { dodgeBlocked = true; break; }
    }
    // Snapshot busy window: timed actions hold their state until start + sd (sample time + sd - st).
    const snapCanceled = snapT < this.predCancelAt;
    let snapBusyUntil = last.sd > 0 ? snapT + Math.max(0, last.sd - last.st) : 0;
    const snapTimed = state === 'hit' || state === 'broken' || state === 'dead' ||
      state === 'deathblow' || state === 'dodge' || state === 'mikiri' || state === 'resurrect';
    const snapBlocked = (snapTimed && t1 < snapBusyUntil) ||
      (state === 'attack' && ((snapCanceled && t1 < this.predCancelAt) || (!snapCanceled && t1 < snapBusyUntil)));
    const snapHeal = state === 'heal' && t1 < snapBusyUntil && t1 < (snapCanceled ? this.predCancelAt : Infinity);
    const moving = !swingBlocked && !dodgeBlocked && !snapBlocked;
    const guard = last.guard === 1 && !swingBlocked && !dodgeBlocked;
    const mag = Math.hypot(this.moveMx, this.moveMz);

    // Smoothed local velocity: the predicted fighter accelerates/coasts over ~60 ms just like the
    // real input round-trip does on the server, so releasing the keys reads as a natural plant
    // instead of an instant freeze that the server's last few ticks then "snap" you through.
    let tvx = 0, tvz = 0;
    if (moving && mag > 0.02) {
      let speed = this.input.sprinting ? SPRINT_SPEED : WALK_SPEED;
      if (guard) speed = GUARD_SPEED;
      if (snapHeal) speed = HEAL_SPEED;
      if (this.predY > 0.02) speed *= 0.86;
      tvx = this.moveMx * speed;
      tvz = this.moveMz * speed;
    }
    const acc = 1 - Math.exp(-MOVE_ACCEL * step);
    this.predVelX += (tvx - this.predVelX) * acc;
    this.predVelZ += (tvz - this.predVelZ) * acc;
    if (Math.abs(this.predVelX) < 0.01) this.predVelX = 0;
    if (Math.abs(this.predVelZ) < 0.01) this.predVelZ = 0;
    this.predX += this.predVelX * step;
    this.predZ += this.predVelZ * step;

    // locally planned lunges and dodge slides that overlap this frame's wall-time window
    for (let i = this.predMoves.length - 1; i >= 0; i--) {
      const mv = this.predMoves[i];
      if (t1 > mv.start + mv.dur + 0.35) { this.predMoves.splice(i, 1); continue; }
      const a0 = Math.max(t0, mv.start), a1 = Math.min(t1, mv.start + mv.dur);
      if (a1 <= a0) continue;
      let dist: number;
      if (mv.kind === 'lunge') {
        dist = (mv.dist / mv.dur) * (a1 - a0);
      } else {
        const k = DODGE_DECAY / mv.dur;
        const e0 = a0 - mv.start, e1 = a1 - mv.start;
        dist = DODGE_SPEED * ((e1 - e0) - 0.5 * k * (e1 * e1 - e0 * e0));
        if (dist < 0) dist = 0;
      }
      this.predX += mv.dx * dist;
      this.predZ += mv.dz * dist;
    }

    // mirror the server's resolveArena(): arena clamp, then push out of the pillars
    const d = Math.hypot(this.predX, this.predZ);
    const limit = ARENA_RADIUS - PRED_PLAYER_RADIUS;
    if (d > limit) { const s = limit / d; this.predX *= s; this.predZ *= s; }
    for (const o of PRED_OBSTACLES) {
      const dx = this.predX - o.x, dz = this.predZ - o.z;
      const dd = Math.hypot(dx, dz);
      const min = o.r + PRED_PLAYER_RADIUS;
      if (dd < min && dd > 0.0001) {
        const s = min / dd;
        this.predX = o.x + dx * s;
        this.predZ = o.z + dz * s;
      }
    }

    // A queued jump press fires when the server would actually receive it.
    if (this.predJumpQueuedAt > 0 && t1 >= this.predJumpQueuedAt) {
      this.predJumpQueuedAt = 0;
      this.predVy = PRED_JUMP_VY;
      if (this.predY < 0.02) this.predY = 0.02;
    }

    // vertical arc: mirror the server's applyGravity / tryJump (vy 9.2, gravity 26)
    if (this.predY > 0 || this.predVy > 0) {
      this.predVy -= PRED_GRAVITY * step;
      this.predY += this.predVy * step;
      if (this.predY <= 0) { this.predY = 0; this.predVy = 0; }
    }

    // absorb residual drift (network jitter, server-side pushes) — relaxed walking, quick when busy,
    // but always capped in speed so a large correction glides instead of popping in one frame
    const decay = Math.exp(-(moving ? 12 : 22) * step);
    const maxD = MAX_CORR_SPEED * step;
    let cdx = this.predErrX * decay - this.predErrX;
    let cdz = this.predErrZ * decay - this.predErrZ;
    const cdl = Math.hypot(cdx, cdz);
    if (cdl > maxD && cdl > 1e-9) { const k = maxD / cdl; cdx *= k; cdz *= k; }
    this.predErrX += cdx; this.predErrZ += cdz;
    const maxDy = MAX_CORR_SPEED_Y * step;
    let cdy = this.predErrY * decay - this.predErrY;
    if (Math.abs(cdy) > maxDy) cdy = Math.sign(cdy) * maxDy;
    this.predErrY += cdy;
    if (Math.hypot(this.predErrX, this.predErrZ) < 0.002) { this.predErrX = 0; this.predErrZ = 0; }
    if (Math.abs(this.predErrY) < 0.002) this.predErrY = 0;

    // record the uncorrected path so a late-arriving snapshot can be reconciled at its sample time
    this.predHist.push({ t: t1, x: this.predX, y: this.predY, z: this.predZ });
    if (this.predHist.length > 260) this.predHist.shift();
    while (this.predHist.length > 2 && this.predHist[1].t < t1 - 2.0) this.predHist.shift();

    // facing: attacks/dodges/guard square up on the aim (which points at the locked target when there
    // is one); plain walking turns into the move direction. Lock-on only owns the camera: the body
    // still turns into the move direction, so you can circle or run away with your back to the foe.
    const aim = this.getAimYaw();
    let wantYaw = last.yaw;
    let yawRate = 12;
    if (state === 'attack' || state === 'dodge') { wantYaw = aim; yawRate = 28; }
    else if (guard) { wantYaw = aim; yawRate = 22; }
    else if (state === 'idle' && mag > 0.02) { wantYaw = Math.atan2(this.moveMx, this.moveMz); yawRate = 16; }
    this.predYaw = lerpAngle(this.predYaw, wantYaw, 1 - Math.exp(-yawRate * step));
    return true;
  }

  /** Approximate positions for minimap / debug. */
  getSelfState(): PlayerSnap | null {
    return this.entities.get(this.selfId)?.last ?? null;
  }

  getEntityPositions(): { id: string; x: number; z: number; color: string; bot: boolean; dead: boolean; name: string }[] {
    const out: { id: string; x: number; z: number; color: string; bot: boolean; dead: boolean; name: string }[] = [];
    for (const e of this.entities.values()) {
      out.push({ id: e.id, x: e.last.x, z: e.last.z, color: e.last.color, bot: e.last.bot, dead: !!e.last.dead, name: e.last.name });
    }
    return out;
  }

  setPausedVisual() {
    // no-op placeholder for future pause depth-of-field; kept for UI hooks
  }

  static arenaRadius = ARENA_RADIUS;
}
