import * as THREE from 'three';
import type { VoxelAsset } from './voxelModel';
import { SEKIRO_CLIPS } from './sekiroClips';

// ─────────────────────────────────────────────────────────────────────────────
// Procedural katana + movement clips for the voxel samurai.
//
// Clips are authored on the voxel ronin's own skeleton and baked, once per page, into ordinary
// THREE.AnimationClips (quaternion tracks + a pelvis position track + the bundled fist grip),
// so they play through the same mixer/action pipeline as the GLB clips and cross-fade freely.
//
// Authoring units — every bone takes a MODEL-SPACE delta euler in degrees: the rotation applied
// to that bone's rest orientation. Model space: +Y up, the character faces +Z, the character's
// left is +X.  +X pitches forward, +Y yaws left, +Z rolls right.
//   arms   rest pointing sideways; a lowered arm is z ≈ +76° (right) / −76° (left); from there
//          x < 0 raises it forward/up, and the elbow keeps the same z/y with a smaller x
//   legs   rest pointing down; thigh x < 0 swings the leg forward, calf x > 0 bends the knee back
//          (a foot left at 0 stays flat on the ground because deltas are absolute)
//   blade  rests pointing forward (+Z) out of the right hand; hand_r x = −90° points it up,
//          x = +90° points it down, y turns it left (+) or right (−)
// Two-handed grips are authored as an IK target for the sword hand: `r` is where the grip sits
// (model units: origin between the feet, y 0 is the ground), and the off hand takes the pommel
// `gap` units back down the blade. Elbow poles keep both elbows where a human would hold them.
// ─────────────────────────────────────────────────────────────────────────────

const D2R = Math.PI / 180;
const BLADE_REST = new THREE.Vector3(0.19, 0.08, 0.98).normalize();
/** Grip relative to the wrist in the hand's rest frame (right hand; the left hand mirrors x). */
const GRIP_R: V3 = [-7.72, -1.93, 0];
const GRIP_L: V3 = [7.72, -1.93, 0];
const UPPER_LEN = 16.4;
const FORE_LEN = 15.4;
/** The skeleton's torso is built around z ≈ -14; IK targets are authored around z = 0 (body centre). */
const BODY_Z = 13;

export type V3 = [number, number, number];
export type PoseDeg = Record<string, V3>;

type Ease = 'lin' | 'io' | 'in' | 'out' | 'in3' | 'out3';

interface Key {
  /** Time of this key from the start of the clip (seconds). */
  t: number;
  /** Easing of the segment that ARRIVES at this key (default 'io' smooth). */
  e?: Ease;
  /** How far the hips sink (model units, 1 unit ≈ 1.8 cm). */
  drop?: number;
  /** Hips pushed forward / sideways (model units). */
  fwd?: number;
  dx?: number;
  /** Sword-hand grip target for IK (model units). Omit to use the arm eulers from `p`. */
  r?: V3;
  /** Off-hand target; normally derived with `two()`. */
  l?: V3;
  /** Elbow hints (a point the elbow wants to point towards, relative to the shoulder). */
  poleR?: V3;
  poleL?: V3;
  /** Gap between the two hands on the hilt. */
  gap?: number;
  p: PoseDeg;
}

/** A clip definition: keyframes from t=0 to dur (seconds). */
export interface ClipDef {
  name: string;
  dur: number;
  keys: Key[];
}

const BONES = [
  'pelvis', 'spine_01', 'spine_02', 'spine_03', 'neck_01', 'head',
  'clavicle_l', 'upperarm_l', 'lowerarm_l', 'hand_l',
  'clavicle_r', 'upperarm_r', 'lowerarm_r', 'hand_r',
  'thigh_l', 'calf_l', 'foot_l', 'ball_l', 'thigh_r', 'calf_r', 'foot_r', 'ball_r',
  // propR (the sword socket) is a rigid child of hand_r: its local rotation never changes, the
  // blade follows the hand automatically
] as const;
const BONE_SET: ReadonlySet<string> = new Set(BONES);

const ZERO: V3 = [0, 0, 0];
const EASES: Record<Ease, (s: number) => number> = {
  lin: (s) => s,
  io: (s) => s * s * (3 - 2 * s),
  in: (s) => s * s,
  out: (s) => 1 - (1 - s) * (1 - s),
  in3: (s) => s * s * s,
  out3: (s) => 1 - (1 - s) * (1 - s) * (1 - s),
};
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

// ── rest pose of the skeleton ────────────────────────────────────────────────

interface Rest {
  world0: Map<string, THREE.Quaternion>;
  pos0: Map<string, THREE.Vector3>;
  parent: Map<string, string>;
  pelvisT0: THREE.Vector3;
}

function readRest(scene: THREE.Object3D): Rest {
  scene.updateMatrixWorld(true);
  const found = new Map<string, THREE.Object3D>();
  scene.traverse((o) => {
    if (o.name === 'root' || BONE_SET.has(o.name)) found.set(o.name, o);
  });
  const world0 = new Map<string, THREE.Quaternion>();
  const pos0 = new Map<string, THREE.Vector3>();
  const parent = new Map<string, string>();
  for (const [name, node] of found) {
    const chain: THREE.Object3D[] = [];
    for (let n: THREE.Object3D | null = node; n; n = n.parent) chain.push(n);
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    for (let i = chain.length - 1; i >= 0; i--) {
      const c = chain[i];
      p.add(c.position.clone().applyQuaternion(q));
      q.multiply(c.quaternion);
    }
    world0.set(name, q);
    pos0.set(name, p);
    const par = node.parent?.name ?? '';
    parent.set(name, name === 'root' ? '' : found.has(par) ? par : 'root');
  }
  const pelvisT0 = found.get('pelvis')!.position.clone();
  return { world0, pos0, parent, pelvisT0 };
}

// ── one frame: interpolate keyframes → bone quats + pelvis position ──────────

interface Frame {
  pose: PoseDeg;
  drop: number; fwd: number; dx: number;
  r: V3 | null; l: V3 | null;
  poleR: V3 | null; poleL: V3 | null;
  gap: number | null;
}

const lerp3 = (a: V3, b: V3, s: number): V3 => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s, a[2] + (b[2] - a[2]) * s];

function sampleFrame(keys: Key[], t: number): Frame {
  let i = 1;
  while (i < keys.length - 1 && keys[i].t < t) i++;
  const a = keys[i - 1], b = keys[i];
  const span = Math.max(1e-6, b.t - a.t);
  const s = EASES[b.e ?? 'io'](clamp01((t - a.t) / span));
  const pose: PoseDeg = {};
  for (const name of new Set([...Object.keys(a.p), ...Object.keys(b.p)])) {
    pose[name] = lerp3(a.p[name] ?? ZERO, b.p[name] ?? ZERO, s);
  }
  const num = (x: number | undefined, y: number | undefined) => (x ?? 0) + ((y ?? 0) - (x ?? 0)) * s;
  const vec = (x: V3 | undefined, y: V3 | undefined): V3 | null => {
    if (!x && !y) return null;
    if (!x) return y!;
    if (!y) return x;
    return lerp3(x, y, s);
  };
  return {
    pose,
    drop: num(a.drop, b.drop), fwd: num(a.fwd, b.fwd), dx: num(a.dx, b.dx),
    r: vec(a.r, b.r), l: vec(a.l, b.l), poleR: vec(a.poleR, b.poleR), poleL: vec(a.poleL, b.poleL),
    gap: a.gap === undefined && b.gap === undefined ? null : num(a.gap ?? 9.5, b.gap ?? 9.5),
  };
}

const _e = new THREE.Euler();
function degQ(e: V3): THREE.Quaternion {
  return new THREE.Quaternion().setFromEuler(_e.set(e[0] * D2R, e[1] * D2R, e[2] * D2R, 'XYZ'));
}

/** Rotate a rest-frame direction by a delta euler (degrees). */
function rotDir(e: V3, dir: THREE.Vector3): THREE.Vector3 {
  return dir.clone().applyQuaternion(degQ(e));
}

interface Solved {
  locals: Map<string, THREE.Quaternion>;
  pelvisPos: THREE.Vector3;
}

function solveFrame(fr: Frame, rest: Rest, out: Solved) {
  const eul: PoseDeg = { ...fr.pose };
  const A = new Map<string, THREE.Quaternion>();
  const W = new Map<string, THREE.Quaternion>();
  const P = new Map<string, THREE.Vector3>();
  const aOf = (n: string) => {
    let a = A.get(n);
    if (!a) { a = degQ(eul[n] ?? ZERO); A.set(n, a); }
    return a;
  };
  const wOf = (n: string) => {
    let w = W.get(n);
    if (!w) { w = aOf(n).clone().multiply(rest.world0.get(n)!); W.set(n, w); }
    return w;
  };
  const posOf = (n: string): THREE.Vector3 => {
    const had = P.get(n);
    if (had) return had;
    const p = new THREE.Vector3();
    if (n === 'root') p.copy(rest.pos0.get('root')!);
    else if (n === 'pelvis') p.copy(rest.pos0.get('pelvis')!).add(new THREE.Vector3(fr.dx, -fr.drop, fr.fwd));
    else {
      const par = rest.parent.get(n)!;
      const rel = wOf(par).clone().multiply(rest.world0.get(par)!.clone().invert());
      p.copy(rest.pos0.get(n)!).sub(rest.pos0.get(par)!).applyQuaternion(rel).add(posOf(par));
    }
    P.set(n, p);
    return p;
  };

  // two-bone arm IK: place the grip target, keep the elbow near the pole hint
  const ik = (side: 'r' | 'l', grip: V3, handE: V3, poleV: V3) => {
    const upName = side === 'r' ? 'upperarm_r' : 'upperarm_l';
    const foName = side === 'r' ? 'lowerarm_r' : 'lowerarm_l';
    const sgn = side === 'r' ? -1 : 1;
    const S = posOf(upName);
    const off = side === 'r' ? GRIP_R : GRIP_L;
    // grip targets are authored around the body centre line (z=0 = body centre); the skeleton's
    // torso sits at z ≈ -14, so shift the target back to model space before solving
    const wrist = new THREE.Vector3(grip[0], grip[1], grip[2] - BODY_Z).sub(new THREE.Vector3(off[0], off[1], off[2]).applyQuaternion(degQ(handE)));
    const dir = wrist.clone().sub(S);
    let d = dir.length();
    if (d < 1e-4) return;
    dir.multiplyScalar(1 / d);
    d = clamp(d, 4, UPPER_LEN + FORE_LEN - 0.3);
    const target = S.clone().addScaledVector(dir, d);
    const cosA = clamp((UPPER_LEN * UPPER_LEN + d * d - FORE_LEN * FORE_LEN) / (2 * UPPER_LEN * d), -1, 1);
    const alpha = Math.acos(cosA);
    const perp = new THREE.Vector3(poleV[0], poleV[1], poleV[2]).addScaledVector(dir, -new THREE.Vector3(poleV[0], poleV[1], poleV[2]).dot(dir));
    if (perp.lengthSq() < 1e-4) perp.set(0, -1, 0);
    perp.normalize();
    const u = dir.clone().multiplyScalar(Math.cos(alpha)).addScaledVector(perp, Math.sin(alpha));
    const elbow = S.clone().addScaledVector(u, UPPER_LEN);
    const f = target.clone().sub(elbow).normalize();
    const wu = u.multiplyScalar(sgn), wf = f.multiplyScalar(sgn);
    const z = Math.asin(clamp(wu.y, -1, 1));
    const y = Math.atan2(-wu.z, wu.x);
    let x = Math.atan2(wf.z, wf.y) - Math.atan2(wu.z, wu.y);
    if (x > Math.PI) x -= Math.PI * 2; else if (x < -Math.PI) x += Math.PI * 2;
    eul[upName] = [0, y / D2R, z / D2R];
    eul[foName] = [x / D2R, y / D2R, z / D2R];
    A.delete(upName); A.delete(foName);
    W.delete(upName); W.delete(foName);
  };
  if (fr.r) ik('r', fr.r, eul.hand_r ?? ZERO, fr.poleR ?? [-30, 40, -30]);
  if (fr.l) ik('l', fr.l, eul.hand_l ?? eul.hand_r ?? ZERO, fr.poleL ?? [30, 40, -30]);

  out.locals.clear();
  for (const name of BONES) {
    const w = wOf(name);
    const par = rest.parent.get(name)!;
    const wp = par === '' ? new THREE.Quaternion() : wOf(par);
    out.locals.set(name, wp.clone().invert().multiply(w));
  }
  // pelvis.position is a track local to the pelvis PARENT (the root bone, which in this rig is
  // rotated -90° about X): convert the model-space posed position into the root's local frame
  const rootInv = rest.world0.get('root')!.clone().invert();
  out.pelvisPos.copy(posOf('pelvis')).sub(rest.pos0.get('root')!).applyQuaternion(rootInv);
}

// ── baking ───────────────────────────────────────────────────────────────────

function bakeClip(def: { name: string; dur: number; keys: Key[] }, rest: Rest, extraTracks: THREE.KeyframeTrack[]): THREE.AnimationClip {
  const dur = def.dur;
  const tset: number[] = [];
  const N = Math.max(2, Math.ceil(dur * 32));
  for (let i = 0; i <= N; i++) tset.push((dur * i) / N);
  for (const k of def.keys) tset.push(clamp(k.t, 0, dur));
  const times = [...new Set(tset.map((t) => +t.toFixed(5)))].sort((a, b) => a - b);
  const vals = new Map<string, number[]>();
  for (const b of BONES) vals.set(b, []);
  const pvals: number[] = [];
  const out: Solved = { locals: new Map(), pelvisPos: new THREE.Vector3() };
  for (const t of times) {
    solveFrame(sampleFrame(def.keys, t), rest, out);
    for (const b of BONES) {
      const q = out.locals.get(b)!;
      vals.get(b)!.push(q.x, q.y, q.z, q.w);
    }
    pvals.push(out.pelvisPos.x, out.pelvisPos.y, out.pelvisPos.z);
  }
  const tracks: THREE.KeyframeTrack[] = [];
  for (const b of BONES) tracks.push(new THREE.QuaternionKeyframeTrack(b + '.quaternion', times, vals.get(b)!));
  tracks.push(new THREE.VectorKeyframeTrack('pelvis.position', times, pvals));
  tracks.push(...extraTracks);
  return new THREE.AnimationClip(def.name, dur, tracks);
}

// ── authoring helpers ────────────────────────────────────────────────────────

/** Direction the blade points for a given hand_r delta euler. */
function bladeDir(hand: V3): V3 {
  const d = rotDir(hand, BLADE_REST);
  return [d.x, d.y, d.z];
}
/** Where the off hand should sit for a two-handed grip on a sword whose grip is at `r`. */
function pommel(r: V3, hand: V3, gap = 9.5): V3 {
  const d = bladeDir(hand);
  return [r[0] - d[0] * gap, r[1] - d[1] * gap, r[2] - d[2] * gap];
}
/** Pose from parts, later parts overriding earlier ones. */
function P(...parts: PoseDeg[]): PoseDeg {
  return Object.assign({}, ...parts) as PoseDeg;
}
/** A two-handed key: grip target `r`, blade hand euler `hand`, off hand derived along the hilt. */
function two(t: number, r: V3, hand: V3, base: PoseDeg, opt: Partial<Key> = {}): Key {
  const gap = opt.gap ?? 9.5;
  const l = opt.l ?? pommel(r, hand, gap);
  return {
    t, e: opt.e, drop: opt.drop, fwd: opt.fwd, dx: opt.dx, r, l, gap,
    poleR: opt.poleR ?? [-26, 34, -34], poleL: opt.poleL ?? [30, 30, -26],
    p: P(base, opt.p ?? {}, { hand_r: hand, hand_l: hand }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Base poses
// ─────────────────────────────────────────────────────────────────────────────

// Combat stance (chudan): right foot leads, left trails, knees soft. Both legs have the same
// vertical extent (22.4·cos26 + 23.9·cos26) so both feet stay planted at drop ≈ 4.7 units.
const STANCE_LEGS: PoseDeg = {
  thigh_r: [-26, 0, -7], calf_r: [26, 0, 0], foot_r: [0, 0, 0],
  thigh_l: [26, 0, 9], calf_l: [26, 0, 0], foot_l: [0, 0, 0],
};
const STANCE_UP: PoseDeg = {
  pelvis: [2, 14, 0],
  spine_01: [5, -4, 0], spine_02: [4, -4, 0], spine_03: [3, -4, 0],
  neck_01: [-3, 2, 0], head: [-3, 0, 0],
};
const STANCE: PoseDeg = P(STANCE_LEGS, STANCE_UP);
const STANCE_DROP = 4.7;
const GUARD_POLE_R: V3 = [-26, 34, -34];
const GUARD_POLE_L: V3 = [30, 30, -26];
/** Blade hand for chudan: tip up and forward, wrists on the right of the hilt, blade rolling up the centre. */
const CHUDAN_HAND: V3 = [-52, 10, 180];
const CHUDAN_R: V3 = [-3.5, 58, 10];

// ─────────────────────────────────────────────────────────────────────────────
// Relaxed idle loop (2.8 s): katana held low at the right side, free left arm, slow breathing.
// ─────────────────────────────────────────────────────────────────────────────
const IDLE_BASE: PoseDeg = {
  pelvis: [1, -6, 0], spine_01: [3, 2, 0], spine_02: [2, 2, 0], spine_03: [2, 1, 0], neck_01: [-2, 0, 0], head: [-2, 2, 0],
  thigh_r: [-12, 0, -6], calf_r: [14, 0, 0], thigh_l: [14, 0, 8], calf_l: [12, 0, 0],
  upperarm_l: [2, 0, -74], lowerarm_l: [-12, 0, -68], hand_l: [0, 0, 0],
};
const idleKey = (t: number, br: number, sw: number): Key => mk(t, P(IDLE_BASE, {
  pelvis: [1 - br * 0.6, -6 + sw * 0.8, 0],
  spine_01: [3 + br * 1.4, 2 + sw * 1.0, 0], spine_02: [2 + br * 1.0, 2 + sw * 0.6, 0], spine_03: [2 + br * 0.7, 1 + sw * 0.4, 0],
  head: [-2 - br * 0.8, 2 - sw * 1.5, 0],
  upperarm_l: [2 - br * 0.8, 0, -74 - br * 0.6], lowerarm_l: [-12 - br * 1.2, 0, -68],
}), {
  e: 'io', drop: 1.9 + br * 0.5,
  r: [-15 + sw * 0.7, 44 + br * 0.9, 0.5 + sw * 0.6], poleR: [-22, 22, -38],
  p: { hand_r: [60 + br * 1.5, -58 + sw * 1.6, 0] },
});
const K_IDLE: ClipDef = {
  name: 'K_Idle', dur: 2.8,
  keys: [idleKey(0, 0, 0), idleKey(0.7, 1, 0.6), idleKey(1.4, 0, 0), idleKey(2.1, -0.8, -0.6), idleKey(2.8, 0, 0)],
};

// ─────────────────────────────────────────────────────────────────────────────
// Idle guard loop (2.4 s): slow breath + a small ready-sway so the stance never freezes
// ─────────────────────────────────────────────────────────────────────────────
const kGuard = (t: number, breath: number, sway: number): Key => two(t, [
  CHUDAN_R[0] + sway * 0.6, CHUDAN_R[1] + breath * 1.4, CHUDAN_R[2] + breath,
], [CHUDAN_HAND[0] + breath * 1.5, CHUDAN_HAND[1] - sway * 1.2, 180], P(STANCE_UP, STANCE_LEGS, {
  spine_01: [5 + breath * 1.6, -4 + sway, 0],
  spine_02: [4 + breath * 1.2, -4 + sway * 0.6, 0],
  head: [-3 - breath * 1.2, -sway * 1.2, 0],
  thigh_r: [-26 - breath * 1.5, 0, -7], calf_r: [26 + breath * 2, 0, 0],
  thigh_l: [26 + breath * 1.5, 0, 9], calf_l: [26 + breath * 2, 0, 0],
}), { drop: STANCE_DROP + 0.2 + breath * 0.9, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L });

const K_GUARD: ClipDef = {
  name: 'K_Guard', dur: 2.4,
  keys: [kGuard(0, 0, 0), kGuard(0.6, 1, 0.6), kGuard(1.2, 0, 0), kGuard(1.8, -0.8, -0.6), kGuard(2.4, 0, 0)],
};

// Guard-walk loop (0.72 s): a short, low, knees-soft shuffle while the chudan guard stays up.
// Feet alternate a small lift and reach, hips bob between steps, blade only sways a little.
const guardWalkKey = (t: number, p: number): Key => {
  const s = Math.sin(p), c = Math.cos(p), c2 = Math.cos(2 * p);
  return two(t,
    [CHUDAN_R[0] + 0.6 * s, CHUDAN_R[1] + 0.8 * c2, CHUDAN_R[2] + 0.7 * s],
    [CHUDAN_HAND[0] + 1.0 * c2, CHUDAN_HAND[1] - 1.2 * s, 180],
    P(STANCE_UP, {
      pelvis: [2, 14 + 3.5 * s, 0],
      spine_01: [6, -4 - 1.6 * s, 0], spine_02: [4, -4 - 1.0 * s, 0], spine_03: [3, -4 - 0.6 * s, 0],
      neck_01: [-3, 2, 0], head: [-3, 2.2 * s, 0],
      thigh_r: [-26 + 9 * s, 0, -7], calf_r: [26 + 16 * Math.max(0, -c), 0, 0], foot_r: [0, 0, 0],
      thigh_l: [26 - 9 * s, 0, 9], calf_l: [26 + 16 * Math.max(0, c), 0, 0], foot_l: [0, 0, 0],
    }),
    { e: 'lin', drop: 6.1 - 0.9 * c2, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L });
};
const K_GUARDWALK: ClipDef = {
  name: 'K_GuardWalk', dur: 0.72,
  keys: Array.from({ length: 9 }, (_, i) => guardWalkKey((0.72 * i) / 8, (i / 8) * Math.PI * 2)),
};

// Sideways and backward guard shuffles (0.72 s loops, same cadence and blade carry as K_GuardWalk so
// the four blend into each other while the guard stays up).
// Lateral: dir +1 = stepping toward the character's left (local +X), -1 = toward the right. The lead
// (travel-side) leg swings out wide with the knee lifted on the first half and plants at full reach;
// the trail leg is planted while the body closes on the lead, then lifts and gathers under the hips.
// The chest tilts into the step and the head stays level over the guard.
const guardSideKey = (t: number, p: number, dir: 1 | -1): Key => {
  const s = Math.sin(p), c = Math.cos(p), c2 = Math.cos(2 * p);
  const reach = (1 - c) / 2;            // 0 at loop start → 1 half-way → 0: stride opens, then gathers
  const liftLead = Math.max(0, s);      // first half: the lead leg is in the air
  const liftTrail = Math.max(0, -s);    // second half: the trail leg gathers
  const lead: 'l' | 'r' = dir > 0 ? 'l' : 'r';
  const trail: 'l' | 'r' = dir > 0 ? 'r' : 'l';
  // Thigh z is authored as outward abduction (away from the body's centre line), then signed per leg:
  // the left thigh abducts with z+, the right thigh with z-.
  const out = (deg: number, leg: 'l' | 'r') => (leg === 'l' ? deg : -deg);
  // Chudan stagger kept (right foot a little ahead, left behind); lifting a leg raises the knee.
  const baseX = (leg: 'l' | 'r') => (leg === 'r' ? -12 : 12);
  return two(t,
    [CHUDAN_R[0] + 0.6 * s, CHUDAN_R[1] + 0.8 * c2, CHUDAN_R[2] + 0.7 * s],
    [CHUDAN_HAND[0] + 1.0 * c2, CHUDAN_HAND[1] - 1.2 * s, 180],
    P(STANCE_UP, {
      pelvis: [2, 12 + 2.5 * s, -dir * 2.5],
      spine_01: [6, -4 - 1.2 * s, -dir * 4], spine_02: [4, -4 - 0.8 * s, -dir * 3], spine_03: [3, -4 - 0.4 * s, -dir * 2],
      neck_01: [-3, 2, dir * 3], head: [-3, 2.2 * s, dir * 4],
      ['thigh_' + lead]: [baseX(lead) - 14 * liftLead, 0, out(5 + 14 * reach, lead)],
      ['calf_' + lead]: [28 + 24 * liftLead, 0, 0],
      ['foot_' + lead]: [0, 0, 0],
      ['thigh_' + trail]: [baseX(trail) - 14 * liftTrail, 0, out(4 + 14 * reach, trail)],
      ['calf_' + trail]: [28 + 22 * liftTrail, 0, 0],
      ['foot_' + trail]: [0, 0, 0],
    }),
    { e: 'lin', drop: 5.6 - 0.9 * c2, dx: dir * 0.4 * s, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L });
};

// Backward: a back-pedal under the guard. The forward (right) foot picks up and pulls back under the
// hips first, then the rear (left) foot lifts and follows; the chest sits back away from the tip and
// the blade drifts up a touch so the point still faces the threat.
const guardBackKey = (t: number, p: number): Key => {
  const s = Math.sin(p), c = Math.cos(p), c2 = Math.cos(2 * p);
  return two(t,
    [CHUDAN_R[0] + 0.7 * s, CHUDAN_R[1] + 1.0 * c2, CHUDAN_R[2] + 0.7 * s],
    [CHUDAN_HAND[0] + 1.2 * c2, CHUDAN_HAND[1] - 1.4 * s, 180],
    P(STANCE_UP, {
      pelvis: [-4, 12 + 3 * s, 0],
      spine_01: [1, -3 - 1.4 * s, 0], spine_02: [0, -3 - 0.8 * s, 0], spine_03: [0, -3 - 0.5 * s, 0],
      neck_01: [-2, 2, 0], head: [3, 2 * s, 0],
      thigh_r: [-26 + 14 * s, 0, -7 - 2 * Math.max(0, s)], calf_r: [26 + 26 * Math.max(0, s), 0, 0], foot_r: [0, 0, 0],
      thigh_l: [26 + 14 * s, 0, 9 + 2 * Math.max(0, -s)], calf_l: [26 + 26 * Math.max(0, -s), 0, 0], foot_l: [0, 0, 0],
    }),
    { e: 'lin', drop: 6.1 - 0.9 * c2, fwd: -0.6, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L });
};

const K_GUARDWALK_L: ClipDef = {
  name: 'K_GuardWalkL', dur: 0.72,
  keys: Array.from({ length: 9 }, (_, i) => guardSideKey((0.72 * i) / 8, (i / 8) * Math.PI * 2, 1)),
};
const K_GUARDWALK_R: ClipDef = {
  name: 'K_GuardWalkR', dur: 0.72,
  keys: Array.from({ length: 9 }, (_, i) => guardSideKey((0.72 * i) / 8, (i / 8) * Math.PI * 2, -1)),
};
const K_GUARDWALK_B: ClipDef = {
  name: 'K_GuardWalkB', dur: 0.72,
  keys: Array.from({ length: 9 }, (_, i) => guardBackKey((0.72 * i) / 8, (i / 8) * Math.PI * 2)),
};

// ─────────────────────────────────────────────────────────────────────────────
// A helper for the one-shot katana strikes. Each strike is described by
//
//   ready  — grip / blade hand where the blade starts (usually where the last cut left it)
//   wind   — the coil (torso, hips, grip, blade hand) just before the cut
//   hit    — the contact pose, reached at the server's hit time
//   thru   — the follow-through just past contact
//   rest   — where the blade settles as the clip ends (the next strike's ready)
//
// and is expanded into keys: ready(0) → wind(0.55·hit) → hit(hit) → thru(hit + through) → rest(dur).
// The hit is the fastest segment (ease 'in3'), the wind-up eases out, and the settle flows back
// to guard. `pose` fields are merged over STANCE for every key unless overridden.
// ─────────────────────────────────────────────────────────────────────────────
interface Strike {
  name: string;
  dur: number;
  hit: number;
  /** Base body pose merged into every key (default STANCE). */
  base?: PoseDeg;
  /** Grip position + blade hand at each beat. */
  ready: { r: V3; hand: V3 };
  wind: { r: V3; hand: V3; e?: Ease; drop?: number; fwd?: number; dx?: number };
  hitP: { r: V3; hand: V3; drop?: number; fwd?: number; dx?: number };
  thru: { r: V3; hand: V3; drop?: number; fwd?: number; dx?: number };
  rest: { r: V3; hand: V3; drop?: number; fwd?: number; dx?: number };
  /** Per-beat body overrides (merged over base). */
  body?: Partial<Record<'ready' | 'wind' | 'hit' | 'thru' | 'rest', PoseDeg>>;
  poleR?: V3; poleL?: V3; gap?: number;
  /** Override the key times of the phases (defaults: wind 55 % of hit, thru hit + 0.10, rest dur). */
  times?: { wind?: number; thru?: number; rest?: number };
}

function strike(s: Strike): ClipDef {
  const base = s.base ?? STANCE;
  const tWind = s.times?.wind ?? s.hit * 0.58;
  const tThru = s.times?.thru ?? Math.min(s.dur - 0.06, s.hit + Math.max(0.07, (s.dur - s.hit) * 0.32));
  const tRest = s.times?.rest ?? s.dur;
  const gap = s.gap ?? 9.5;
  const mk = (t: number, beat: 'wind' | 'hit' | 'thru' | 'rest', b: { r: V3; hand: V3; drop?: number; fwd?: number; dx?: number; e?: Ease }): Key =>
    two(t, b.r, b.hand, P(base, s.body?.[beat] ?? {}), {
      e: b.e ?? (beat === 'hit' ? 'in3' : beat === 'rest' ? 'io' : 'out'),
      drop: b.drop ?? STANCE_DROP, fwd: b.fwd ?? 0, dx: b.dx ?? 0,
      poleR: s.poleR ?? GUARD_POLE_R, poleL: s.poleL ?? GUARD_POLE_L, gap,
    });
  return {
    name: s.name, dur: s.dur,
    keys: [
      mk(0, 'rest', { ...s.ready, e: 'lin', drop: s.rest.drop ?? STANCE_DROP, fwd: s.rest.fwd ?? 0, dx: s.rest.dx ?? 0 }),
      mk(tWind, 'wind', s.wind),
      mk(s.hit, 'hit', s.hitP),
      mk(tThru, 'thru', { ...s.thru, e: 'out' }),
      mk(tRest, 'rest', { ...s.rest, e: 'io' }),
    ],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Five-hit light string (alternating diagonal kesa-giri + horizontal sweeps, finisher spin cut)
// ─────────────────────────────────────────────────────────────────────────────

// L1 — right-to-left falling diagonal (kesa): coil up over the right shoulder, cut down-left.
const K_LIGHT1: ClipDef = strike({
  name: 'K_Light1', dur: 0.46, hit: 0.14,
  ready: { r: [-3.5, 58, 10], hand: CHUDAN_HAND },
  wind: {
    r: [-15, 90, -5], hand: [-140, -42, 180], drop: 4.2, fwd: -1.5, e: 'out3',
    // coil: torso yaws right, right shoulder lifts
  },
  hitP: { r: [3, 50, 27], hand: [52, 46, 180], drop: 7.5, fwd: 3.2 },
  thru: { r: [9, 42, 21], hand: [86, 72, 180], drop: 8.2, fwd: 3.4 },
  rest: { r: [3, 47, 17], hand: [70, 54, 180], drop: 6.4, fwd: 1.2 },
  body: {
    wind: {
      pelvis: [0, 26, 0], spine_01: [-2, -8, -3], spine_02: [-2, -8, -3], spine_03: [-2, -8, -3],
      head: [0, 8, 0], neck_01: [-2, 5, 0],
    },
    hit: {
      pelvis: [4, -8, 0], spine_01: [14, 14, 3], spine_02: [10, 14, 3], spine_03: [8, 12, 3],
      head: [-8, -14, 0], neck_01: [-4, -8, 0],
    },
    thru: {
      pelvis: [6, -16, 0], spine_01: [18, 18, 4], spine_02: [13, 18, 4], spine_03: [10, 15, 4],
      head: [-10, -18, 0], neck_01: [-5, -10, 0],
    },
    rest: {
      pelvis: [3, -2, 0], spine_01: [9, 6, 2], spine_02: [7, 6, 2], spine_03: [5, 5, 2],
      head: [-6, -6, 0], neck_01: [-3, -3, 0],
    },
  },
});

// L2 — backhand rising cut left-to-right: the sword is already low on the left; it comes back up.
const K_LIGHT2: ClipDef = strike({
  name: 'K_Light2', dur: 0.44, hit: 0.14,
  ready: { r: [3, 47, 17], hand: [70, 54, 180] },
  wind: {
    r: [17, 48, 22], hand: [62, 96, 180], drop: 5.2, fwd: 0.6, e: 'out3',
  },
  hitP: { r: [-4, 63, 30], hand: [-36, -30, 180], drop: 5.6, fwd: 3.0 },
  thru: { r: [-18, 80, 15], hand: [-96, -58, 180], drop: 4.6, fwd: 2.6 },
  rest: { r: [-13, 72, 4], hand: [-74, -36, 180], drop: 4.8, fwd: 0.8 },
  body: {
    wind: {
      pelvis: [2, -8, 0], spine_01: [6, 16, 2], spine_02: [5, 14, 2], spine_03: [4, 12, 2],
      head: [-4, -16, 0], neck_01: [-3, -8, 0],
    },
    hit: {
      pelvis: [3, 4, 0], spine_01: [8, -12, -2], spine_02: [6, -10, -2], spine_03: [5, -8, -2],
      head: [-5, 12, 0], neck_01: [-3, 6, 0],
    },
    thru: {
      pelvis: [2, 14, 0], spine_01: [5, -18, -3], spine_02: [4, -14, -3], spine_03: [3, -10, -3],
      head: [-4, 16, 0], neck_01: [-3, 8, 0],
    },
    rest: {
      pelvis: [2, 6, 0], spine_01: [6, -6, -1], spine_02: [5, -4, -1], spine_03: [4, -3, -1],
      head: [-4, 4, 0], neck_01: [-3, 2, 0],
    },
  },
});

// L3 — horizontal sweep right-to-left at chest height: blade flat, hips whip through.
const K_LIGHT3: ClipDef = strike({
  name: 'K_Light3', dur: 0.56, hit: 0.2,
  ready: { r: [-13, 72, 4], hand: [-74, -36, 180] },
  wind: {
    r: [-24, 68, 2], hand: [-88, -112, 180], drop: 5.4, fwd: -1.2, e: 'out3',
  },
  hitP: { r: [2, 60, 32], hand: [-86, 28, 180], drop: 6.8, fwd: 3.8 },
  thru: { r: [14, 56, 22], hand: [-80, 86, 180], drop: 7.2, fwd: 4.0 },
  rest: { r: [8, 57, 18], hand: [-78, 62, 180], drop: 5.8, fwd: 1.4 },
  body: {
    wind: {
      pelvis: [0, 34, 0], spine_01: [4, -14, -3], spine_02: [3, -12, -3], spine_03: [2, -10, -3],
      head: [-2, 14, 0], neck_01: [-2, 8, 0],
    },
    hit: {
      pelvis: [3, -10, 0], spine_01: [8, 18, 2], spine_02: [6, 16, 2], spine_03: [5, 14, 2],
      head: [-6, -18, 0], neck_01: [-3, -10, 0],
    },
    thru: {
      pelvis: [4, -20, 0], spine_01: [9, 22, 3], spine_02: [7, 20, 3], spine_03: [6, 16, 3],
      head: [-7, -22, 0], neck_01: [-4, -12, 0],
    },
    rest: {
      pelvis: [2, -4, 0], spine_01: [7, 6, 1], spine_02: [5, 6, 1], spine_03: [4, 4, 1],
      head: [-5, -6, 0], neck_01: [-3, -3, 0],
    },
  },
});

// L4 — backhand horizontal sweep left-to-right: blade travels back across the body.
const K_LIGHT4: ClipDef = strike({
  name: 'K_Light4', dur: 0.54, hit: 0.19,
  ready: { r: [8, 57, 18], hand: [-78, 62, 180] },
  wind: {
    r: [21, 60, 16], hand: [-82, 104, 180], drop: 5.6, fwd: 0.4, e: 'out3',
  },
  hitP: { r: [-5, 60, 31], hand: [-86, -28, 180], drop: 6.6, fwd: 3.6 },
  thru: { r: [-19, 62, 14], hand: [-88, -92, 180], drop: 6.0, fwd: 3.2 },
  rest: { r: [-17, 64, 3], hand: [-80, -76, 180], drop: 5.0, fwd: 1.0 },
  body: {
    wind: {
      pelvis: [2, -8, 0], spine_01: [6, 20, 3], spine_02: [5, 18, 3], spine_03: [4, 14, 3],
      head: [-4, -18, 0], neck_01: [-3, -9, 0],
    },
    hit: {
      pelvis: [3, 4, 0], spine_01: [8, -16, -2], spine_02: [6, -14, -2], spine_03: [5, -12, -2],
      head: [-6, 16, 0], neck_01: [-3, 8, 0],
    },
    thru: {
      pelvis: [2, 16, 0], spine_01: [6, -22, -3], spine_02: [5, -18, -3], spine_03: [4, -14, -3],
      head: [-5, 20, 0], neck_01: [-3, 10, 0],
    },
    rest: {
      pelvis: [2, 12, 0], spine_01: [7, -8, -2], spine_02: [6, -6, -2], spine_03: [5, -4, -2],
      head: [-4, 6, 0], neck_01: [-3, 3, 0],
    },
  },
});

// L5 — finisher: a full spinning cut. The body turns 360° (authored as intermediate pelvis-yaw
// keys every ≤ 60° so the baked quats carry the spin through, never the shortest arc), the sword
// trailing wide like a windmill, and lands square on the target with a deep crouch.
const SPIN_BASE: PoseDeg = P(STANCE_LEGS, {
  spine_01: [8, 4, 0], spine_02: [6, 4, 0], spine_03: [4, 4, 0], neck_01: [-3, 0, 0], head: [-4, 0, 0],
});
const spinKey = (t: number, yaw: number, r: V3, hand: V3, e: Ease, drop: number, fwd: number, lean: number): Key =>
  two(t, r, hand, P(SPIN_BASE, { pelvis: [lean, yaw, 0] }), {
    e, drop, fwd, dx: 0, poleR: [-34, 20, -20], poleL: [24, 24, -28],
  });
const K_LIGHT5: ClipDef = {
  name: 'K_Light5', dur: 0.74,
  keys: [
    // 0.00 ready (blade low right after L4)
    spinKey(0.0, 20, [-17, 64, 3], [-80, -76, 180], 'lin', 5.0, 0.0, 2),
    // 0.10 coil: sink, turn the shoulders right, blade sweeps wide behind
    spinKey(0.10, 46, [-24, 58, -14], [-70, -118, 180], 'out3', 7.0, -1.5, 0),
    // 0.18 spin starts (yaw passes 110°), blade horizontal trailing
    spinKey(0.18, 112, [-26, 60, -10], [-88, -84, 180], 'in', 7.4, 0.5, 2),
    // 0.24 yaw 200°, torso leaning into the turn, blade wide
    spinKey(0.24, 204, [-6, 62, 28], [-86, 74, 180], 'lin', 7.2, 1.6, 4),
    // 0.28 contact: yaw 360° (back to facing front), blade buried across the chest, low lunge
    spinKey(0.28, 360, [6, 56, 30], [-84, 22, 180], 'in3', 9.4, 4.2, 6),
    // 0.36 follow-through (yaw 395°), crouched, blade swung through to the left
    spinKey(0.36, 398, [15, 52, 20], [-80, 88, 180], 'out', 10.0, 4.6, 5),
    // 0.50 recover: yaw back to 380°, rising
    spinKey(0.50, 382, [6, 55, 16], [-76, 58, 180], 'io', 7.2, 2.0, 3),
    // 0.74 settle facing front again at guard (yaw 360 ≡ 0)
    spinKey(0.74, 360, [CHUDAN_R[0], CHUDAN_R[1], CHUDAN_R[2]], CHUDAN_HAND, 'io', STANCE_DROP, 0, 2),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Heavy: a slow two-handed overhead cleave (jodan → shomen-giri). Sinks, sword high behind
// the head, then drives straight down through the target with a deep stomp forward.
// ─────────────────────────────────────────────────────────────────────────────
const K_HEAVY: ClipDef = strike({
  name: 'K_Heavy', dur: 0.84, hit: 0.38,
  ready: { r: [-3.5, 58, 10], hand: CHUDAN_HAND },
  wind: {
    r: [-6, 94, -2], hand: [-152, 6, 180], drop: 3.4, fwd: -2.0, e: 'out3',
  },
  hitP: { r: [0, 42, 36], hand: [58, 2, 180], drop: 9.6, fwd: 4.6 },
  thru: { r: [0, 32, 32], hand: [80, 2, 180], drop: 10.4, fwd: 4.8 },
  rest: { r: [-2, 48, 20], hand: [40, 6, 180], drop: 7.0, fwd: 1.6 },
  body: {
    wind: {
      pelvis: [-4, 16, 0], spine_01: [-8, 0, 0], spine_02: [-6, 0, 0], spine_03: [-4, 0, 0],
      head: [2, 0, 0], neck_01: [0, 0, 0],
      thigh_r: [-18, 0, -7], calf_r: [22, 0, 0], thigh_l: [24, 0, 9], calf_l: [30, 0, 0],
    },
    hit: {
      pelvis: [8, 10, 0], spine_01: [16, 0, 0], spine_02: [12, 0, 0], spine_03: [10, 0, 0],
      head: [-12, 0, 0], neck_01: [-6, 0, 0],
      thigh_r: [-40, 0, -8], calf_r: [46, 0, 0], thigh_l: [30, 0, 10], calf_l: [34, 0, 0],
    },
    thru: {
      pelvis: [10, 8, 0], spine_01: [19, 0, 0], spine_02: [14, 0, 0], spine_03: [11, 0, 0],
      head: [-14, 0, 0], neck_01: [-7, 0, 0],
      thigh_r: [-42, 0, -8], calf_r: [50, 0, 0], thigh_l: [32, 0, 10], calf_l: [38, 0, 0],
    },
    rest: {
      pelvis: [4, 12, 0], spine_01: [10, 0, 0], spine_02: [8, 0, 0], spine_03: [6, 0, 0],
      head: [-7, 0, 0], neck_01: [-4, 0, 0],
      thigh_r: [-32, 0, -7], calf_r: [38, 0, 0], thigh_l: [28, 0, 9], calf_l: [32, 0, 0],
    },
  },
  times: { wind: 0.26, thru: 0.46 },
});

// ─────────────────────────────────────────────────────────────────────────────
// Charged thrust (hold attack): draw the blade back beside the hip, then a long driving stab
// with the hips and the lead foot. The reach is in the lunge — the blade ends far ahead of the body.
// ─────────────────────────────────────────────────────────────────────────────
const K_THRUST: ClipDef = strike({
  name: 'K_Thrust', dur: 0.62, hit: 0.24,
  ready: { r: [-3.5, 58, 10], hand: CHUDAN_HAND },
  wind: {
    r: [-13, 50, -8], hand: [8, 46, 180], drop: 6.6, fwd: -2.6, e: 'out3',
  },
  hitP: { r: [-5, 60, 40], hand: [4, 2, 180], drop: 8.6, fwd: 5.0 },
  thru: { r: [-5, 59, 42], hand: [4, 0, 180], drop: 9.0, fwd: 5.6 },
  rest: { r: [-4, 58, 20], hand: [-20, 4, 180], drop: 6.0, fwd: 1.6 },
  body: {
    wind: {
      pelvis: [2, 30, 0], spine_01: [6, -12, 0], spine_02: [5, -10, 0], spine_03: [4, -8, 0],
      head: [-3, 10, 0], neck_01: [-2, 6, 0],
      thigh_r: [-20, 0, -7], calf_r: [26, 0, 0], thigh_l: [28, 0, 9], calf_l: [32, 0, 0],
    },
    hit: {
      pelvis: [6, 6, 0], spine_01: [12, 10, 0], spine_02: [9, 10, 0], spine_03: [7, 8, 0],
      head: [-8, -10, 0], neck_01: [-4, -6, 0],
      thigh_r: [-44, 0, -8], calf_r: [40, 0, 0], thigh_l: [34, 0, 10], calf_l: [16, 0, 0],
    },
    thru: {
      pelvis: [7, 4, 0], spine_01: [14, 12, 0], spine_02: [10, 10, 0], spine_03: [8, 8, 0],
      head: [-9, -10, 0], neck_01: [-5, -6, 0],
      thigh_r: [-46, 0, -8], calf_r: [42, 0, 0], thigh_l: [36, 0, 10], calf_l: [12, 0, 0],
    },
    rest: {
      pelvis: [3, 12, 0], spine_01: [8, 2, 0], spine_02: [6, 2, 0], spine_03: [5, 2, 0],
      head: [-5, -2, 0], neck_01: [-3, 0, 0],
      thigh_r: [-34, 0, -7], calf_r: [36, 0, 0], thigh_l: [30, 0, 9], calf_l: [26, 0, 0],
    },
  },
  times: { wind: 0.15, thru: 0.31 },
});

// ─────────────────────────────────────────────────────────────────────────────
// Combat art (guard + attack): a rising dragon kick — the blade is flicked up overhead in a
// rising arc while the lead leg snaps a high front kick through the target, then lands.
// ─────────────────────────────────────────────────────────────────────────────
const K_ART: ClipDef = {
  name: 'K_Art', dur: 0.68,
  keys: [
    two(0.0, [-3.5, 58, 10], CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // 0.10 chamber: drop low, pull the blade back low on the right, knee lifts
    two(0.10, [-16, 44, 2], [46, 40, 180], P(STANCE, {
      pelvis: [0, 24, 0], spine_01: [4, -8, -2], spine_02: [3, -8, -2], spine_03: [2, -6, -2],
      thigh_r: [-58, 0, -8], calf_r: [96, 0, 0], foot_r: [24, 0, 0],
      thigh_l: [22, 0, 9], calf_l: [34, 0, 0], head: [-2, 8, 0],
    }), { e: 'out', drop: 6.0, fwd: -1.0, poleR: [-28, 20, -30], poleL: [26, 26, -26] }),
    // 0.22 strike: blade flicks up-forward, right leg snaps out in a high front kick
    two(0.22, [-4, 78, 26], [-128, -16, 180], P(STANCE, {
      pelvis: [-10, 4, 0], spine_01: [-6, 6, 0], spine_02: [-4, 6, 0], spine_03: [-3, 4, 0],
      thigh_r: [-104, 0, -6], calf_r: [8, 0, 0], foot_r: [34, 0, 0],
      thigh_l: [10, 0, 8], calf_l: [16, 0, 0], head: [4, -4, 0], neck_01: [2, -2, 0],
    }), { e: 'in3', drop: 2.0, fwd: 2.4, poleR: [-26, 30, -30], poleL: [28, 28, -24] }),
    // 0.34 hold the extension
    two(0.34, [-4, 78, 24], [-126, -14, 180], P(STANCE, {
      pelvis: [-9, 4, 0], spine_01: [-5, 6, 0], spine_02: [-4, 6, 0], spine_03: [-3, 4, 0],
      thigh_r: [-100, 0, -6], calf_r: [10, 0, 0], foot_r: [30, 0, 0],
      thigh_l: [10, 0, 8], calf_l: [18, 0, 0], head: [4, -4, 0], neck_01: [2, -2, 0],
    }), { e: 'io', drop: 2.4, fwd: 2.6, poleR: [-26, 30, -30], poleL: [28, 28, -24] }),
    // 0.50 recover: foot comes down, blade sweeps back toward guard
    two(0.50, [-8, 62, 14], [-40, 10, 180], P(STANCE, {
      pelvis: [2, 10, 0], spine_01: [5, 0, 0], spine_02: [4, 0, 0], spine_03: [3, 0, 0],
      thigh_r: [-36, 0, -7], calf_r: [34, 0, 0], thigh_l: [24, 0, 9], calf_l: [30, 0, 0],
    }), { e: 'io', drop: 6.6, fwd: 1.4, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.68, [-3.5, 58, 10], CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Jump attack (aerial slash): raised overhead in the air, then a diving diagonal cut that
// drives the blade down through a grounded target while the legs reach for the floor.
// ─────────────────────────────────────────────────────────────────────────────
const K_AERIAL: ClipDef = {
  name: 'K_Aerial', dur: 0.56,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, P(STANCE, {
      thigh_r: [-44, 0, -8], calf_r: [70, 0, 0], thigh_l: [16, 0, 9], calf_l: [46, 0, 0],
    }), { e: 'lin', drop: 2.4, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // 0.07 wind-up in the air: blade swings up behind the head, torso arches back, knees tuck
    two(0.07, [-6, 92, -4], [-150, 6, 180], P(STANCE_UP, {
      pelvis: [-6, 18, 0], spine_01: [-10, 0, 0], spine_02: [-8, 0, 0], spine_03: [-5, 0, 0],
      head: [4, 0, 0],
      thigh_r: [-50, 0, -8], calf_r: [78, 0, 0], thigh_l: [10, 0, 9], calf_l: [40, 0, 0],
    }), { e: 'out3', drop: 1.4, fwd: -1.0, poleR: [-24, 32, -34], poleL: [28, 30, -28] }),
    // 0.14 strike: the cut lands — torso snaps forward and down, blade drives through the target
    two(0.14, [0, 42, 38], [58, 2, 180], P(STANCE_UP, {
      pelvis: [10, 8, 0], spine_01: [20, 0, 0], spine_02: [14, 0, 0], spine_03: [10, 0, 0],
      head: [-14, 0, 0], neck_01: [-7, 0, 0],
      thigh_r: [-34, 0, -8], calf_r: [40, 0, 0], thigh_l: [20, 0, 9], calf_l: [34, 0, 0],
    }), { e: 'in3', drop: 8.6, fwd: 4.4, poleR: [-24, 30, -34], poleL: [26, 28, -28] }),
    // 0.24 follow-through: blade at the low-left, body deep in the cut, legs reaching for the ground
    two(0.24, [-2, 32, 34], [84, 4, 180], P(STANCE_UP, {
      pelvis: [12, 6, 0], spine_01: [24, 0, 0], spine_02: [16, 0, 0], spine_03: [11, 0, 0],
      head: [-16, 0, 0], neck_01: [-8, 0, 0],
      thigh_r: [-40, 0, -8], calf_r: [48, 0, 0], thigh_l: [26, 0, 9], calf_l: [40, 0, 0],
    }), { e: 'io', drop: 11.2, fwd: 4.6, poleR: [-24, 30, -34], poleL: [26, 28, -28] }),
    // 0.40 landing crouch, blade sweeping back toward chudan
    two(0.40, [-4, 48, 20], [40, 8, 180], P(STANCE_UP, {
      pelvis: [6, 10, 0], spine_01: [14, 0, 0], spine_02: [10, 0, 0], spine_03: [7, 0, 0],
      head: [-8, 0, 0], neck_01: [-4, 0, 0],
      thigh_r: [-48, 0, -8], calf_r: [62, 0, 0], thigh_l: [-10, 0, 10], calf_l: [58, 0, 0],
    }), { e: 'io', drop: 12.4, fwd: 1.6, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.56, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Locomotion: walk / run / sprint loops built from one analytic gait, plus jump / air / landing.
// The right hand carries the katana low at the side (IK), the left arm swings freely.
// ─────────────────────────────────────────────────────────────────────────────

function mk(t: number, base: PoseDeg, opt: Partial<Key> = {}): Key {
  return {
    t, e: opt.e ?? 'io', drop: opt.drop ?? 0, fwd: opt.fwd ?? 0, dx: opt.dx ?? 0,
    r: opt.r, l: opt.l, poleR: opt.poleR, poleL: opt.poleL, gap: opt.gap,
    p: P(base, opt.p ?? {}),
  };
}

interface Gait {
  /** Hip swing amplitude (deg). */
  A: number;
  /** Peak swing-phase knee bend (deg). */
  K: number;
  knee0: number;
  /** Forward lean, spread over pelvis + spine (deg). */
  lean: number;
  hipX: number;
  drop: number;
  /** Bob amplitude: drop = drop + bob·cos(2·phase) (negative bob = higher at mid-stance). */
  bob: number;
  hipYaw: number;
  twist: number;
  armLx: number; armLa: number; armLz: number; armLe: number; armLes: number;
  r: (s: number, c2: number) => V3;
  hand: V3;
}

const gaitKey = (t: number, p: number, g: Gait): Key => {
  const s = Math.sin(p), c = Math.cos(p), c2 = Math.cos(2 * p);
  // phase 0: left leg passing under the body moving forward, right leg pushing back
  const aL = g.A * s, aR = -g.A * s;
  const kL = g.K * Math.pow(Math.max(0, c), 1.4);
  const kR = g.K * Math.pow(Math.max(0, -c), 1.4);
  const base: PoseDeg = {
    pelvis: [g.hipX, g.hipYaw * s, 0],
    spine_01: [g.lean * 0.42, -g.twist * s, 0], spine_02: [g.lean * 0.34, -g.twist * s, 0], spine_03: [g.lean * 0.24, -g.twist * s, 0],
    neck_01: [-g.lean * 0.25, 0, 0], head: [-g.lean * 0.4, g.twist * 0.7 * s, 0],
    thigh_l: [-aL, 0, 4], calf_l: [g.knee0 + kL, 0, 0],
    thigh_r: [-aR, 0, -4], calf_r: [g.knee0 + kR, 0, 0],
    upperarm_l: [g.armLx + g.armLa * s, 0, -g.armLz], lowerarm_l: [g.armLe + g.armLes * Math.max(0, -s), 0, -g.armLz + 6],
    hand_r: g.hand,
  };
  return mk(t, base, { e: 'lin', drop: g.drop + g.bob * c2, r: g.r(s, c2), poleR: [-22, 26, -38] });
};

const GAIT_WALK: Gait = {
  A: 21, K: 30, knee0: 3, lean: 9, hipX: 1, drop: 3.8, bob: -1.1, hipYaw: 5, twist: 3,
  armLx: 2, armLa: 20, armLz: 72, armLe: -14, armLes: -10,
  r: (s, c2) => [-13 + 1.2 * s, 48 + 1.2 * c2, 1 + 5 * s], hand: [48, -56, 0],
};
const GAIT_RUN: Gait = {
  A: 40, K: 64, knee0: 8, lean: 17, hipX: 2, drop: 5.8, bob: -2.3, hipYaw: 8, twist: 6,
  armLx: -8, armLa: 46, armLz: 66, armLe: -66, armLes: -22,
  r: (s, c2) => [-12 + 2 * s, 51 + 2.4 * c2, 2 + 7 * s], hand: [60, -64, 0],
};
const GAIT_SPRINT: Gait = {
  A: 50, K: 80, knee0: 10, lean: 25, hipX: 3, drop: 6.6, bob: -2.8, hipYaw: 10, twist: 8,
  armLx: -16, armLa: 56, armLz: 60, armLe: -82, armLes: -20,
  r: (s, c2) => [-10 + 2 * s, 54 + 2.8 * c2, 6 + 9 * s], hand: [72, -74, 0],
};
const loopKeys = (g: Gait, dur: number): Key[] => {
  const n = 8;
  const keys: Key[] = [];
  for (let i = 0; i <= n; i++) keys.push(gaitKey((dur * i) / n, (i / n) * Math.PI * 2, g));
  return keys;
};
const K_WALK: ClipDef = { name: 'K_Walk', dur: 0.84, keys: loopKeys(GAIT_WALK, 0.84) };
const K_RUN: ClipDef = { name: 'K_Run', dur: 0.62, keys: loopKeys(GAIT_RUN, 0.62) };
const K_SPRINT: ClipDef = { name: 'K_Sprint', dur: 0.48, keys: loopKeys(GAIT_SPRINT, 0.48) };

// Air pose: lead (right) knee tucked up, trailing leg relaxed, left arm out for balance, blade
// held across the body. Loops gently so a long fall / a dodge hop never freezes.
const AIR_TUCK: PoseDeg = {
  pelvis: [7, 0, 0], spine_01: [8, 0, 0], spine_02: [6, 0, 0], spine_03: [4, 0, 0], neck_01: [-4, 0, 0], head: [-6, 0, 0],
  thigh_r: [-48, 0, -8], calf_r: [76, 0, 0], foot_r: [12, 0, 0],
  thigh_l: [12, 0, 9], calf_l: [44, 0, 0], foot_l: [12, 0, 0],
  upperarm_l: [-24, 0, -54], lowerarm_l: [-46, 0, -50],
};
const airKey = (t: number, ph: number, e: Ease = 'io'): Key => mk(t, AIR_TUCK, {
  e, drop: 2 + ph * 0.6, r: [-16, 66 - 2 * ph, 0], poleR: [-22, 24, -36],
  p: {
    thigh_r: [-48 - 4 * ph, 0, -8], calf_r: [76 + 5 * ph, 0, 0],
    thigh_l: [12 + 3 * ph, 0, 9], calf_l: [44 - 4 * ph, 0, 0],
    upperarm_l: [-24 + 3 * ph, 0, -54], lowerarm_l: [-46 - 4 * ph, 0, -50],
    hand_r: [22, -34, 0],
  },
});
const K_AIR: ClipDef = {
  name: 'K_Air', dur: 0.8,
  keys: [airKey(0, -1), airKey(0.2, 0), airKey(0.4, 1), airKey(0.6, 0), airKey(0.8, -1)],
};
const K_JUMP: ClipDef = {
  name: 'K_Jump', dur: 0.26,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // push-off: legs snap straight, body rises, blade lifts with the body
    mk(0.09, P(STANCE_UP, {
      thigh_r: [-6, 0, -7], calf_r: [4, 0, 0], thigh_l: [8, 0, 9], calf_l: [6, 0, 0],
      upperarm_l: [-30, 0, -52], lowerarm_l: [-40, 0, -50],
    }), { e: 'out3', drop: -1, r: [-9, 66, 12], p: { hand_r: [-30, 6, 180] }, poleR: [-24, 30, -34] }),
    airKey(0.26, 0, 'out'),
  ],
};
const LAND_POSE: PoseDeg = P(STANCE_UP, {
  spine_01: [20, 0, 0], spine_02: [14, 0, 0], spine_03: [10, 0, 0], neck_01: [-8, 0, 0], head: [-12, 0, 0],
  thigh_r: [-56, 0, -8], calf_r: [72, 0, 0], foot_r: [0, 0, 0],
  thigh_l: [-22, 0, 10], calf_l: [64, 0, 0], foot_l: [0, 0, 0],
});
const K_LAND: ClipDef = {
  name: 'K_Land', dur: 0.32,
  keys: [
    airKey(0.0, 0, 'lin'),
    two(0.07, [-6, 46, 14], [-24, 26, 180], LAND_POSE, { e: 'out3', drop: 14.5, fwd: 1.5, poleR: [-28, 26, -32], poleL: [28, 26, -28] }),
    two(0.17, [-5, 50, 12], [-34, 20, 180], P(LAND_POSE, {
      spine_01: [16, 0, 0], spine_02: [11, 0, 0], thigh_r: [-46, 0, -8], calf_r: [60, 0, 0], thigh_l: [-8, 0, 10], calf_l: [50, 0, 0],
    }), { e: 'io', drop: 11, fwd: 1, poleR: [-28, 26, -32], poleL: [28, 26, -28] }),
    two(0.32, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Defense: block recoil (a blow driven into the guard) and deflect (the blade snapped up and
// out to the right to knock the incoming cut aside, then pulled back to guard).
// ─────────────────────────────────────────────────────────────────────────────
const K_BLOCK: ClipDef = {
  name: 'K_Block', dur: 0.30,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.05, [-2, 68, -1], [-74, 30, 180], P(STANCE, {
      pelvis: [-4, 4, 0], spine_01: [-9, 0, 0], spine_02: [-6, 0, 0], spine_03: [-4, 0, 0], neck_01: [4, 0, 0], head: [6, 0, 0],
    }), { e: 'out3', drop: 6.5, fwd: -1.5, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.13, [-1, 64, -5], [-66, 28, 180], P(STANCE, {
      pelvis: [-6, 4, 0], spine_01: [-13, 0, 0], spine_02: [-9, 0, 0], spine_03: [-6, 0, 0], neck_01: [6, 0, 0], head: [8, 0, 0],
      thigh_r: [-32, 0, -7], calf_r: [34, 0, 0], thigh_l: [20, 0, 9], calf_l: [32, 0, 0],
    }), { e: 'out', drop: 8.2, fwd: -2.6, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.30, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

const K_PARRY: ClipDef = {
  name: 'K_Parry', dur: 0.36,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // contact: blade flicks up and out to the right, hips and shoulders turn into the knock
    two(0.05, [-7, 74, 9], [-96, -28, 180], P(STANCE, {
      pelvis: [2, -10, 0], spine_01: [4, -12, -4], spine_02: [3, -10, -4], spine_03: [2, -8, -4],
      neck_01: [-2, 6, 0], head: [-4, 10, 0],
    }), { e: 'out3', drop: 5.2, fwd: 0.8, poleR: [-28, 30, -30], poleL: [26, 26, -28] }),
    // follow-through: blade carries wide to the right, chest opens
    two(0.14, [-13, 80, 2], [-112, -54, 180], P(STANCE, {
      pelvis: [2, -18, 0], spine_01: [2, -16, -5], spine_02: [2, -13, -5], spine_03: [1, -10, -5],
      neck_01: [-2, 8, 0], head: [-4, 14, 0],
    }), { e: 'out', drop: 4.6, fwd: 0.2, poleR: [-30, 28, -28], poleL: [26, 26, -28] }),
    two(0.36, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// Heavy blow merely BLOCKED (not deflected): the guard is driven back into the chest, the torso
// hunches over the arms and a foot is dragged back, then the guard pushes out to chudan again.
// Plays while the server holds the blocker in its 0.30 s guard stagger.
const K_BLOCKHEAVY: ClipDef = {
  name: 'K_BlockHeavy', dur: 0.42,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // impact: arms collapse toward the chest, shoulders hunch, weight starts sliding back
    two(0.05, [-2, 62, 2], [-64, 22, 180], P(STANCE, {
      pelvis: [-6, -6, 0], spine_01: [-14, -4, 0], spine_02: [-10, -3, 0], spine_03: [-6, -2, 0], neck_01: [8, 2, 0], head: [12, 4, 0],
    }), { e: 'out3', drop: 5.5, fwd: -1.2, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // deepest: guard jammed against the body, knees braced, dragged back half a step
    two(0.14, [2, 60, -12], [-78, 34, 180], P(STANCE, {
      pelvis: [-10, -10, 0], spine_01: [-20, -6, 3], spine_02: [-14, -4, 3], spine_03: [-8, -3, 2], neck_01: [12, 0, 0], head: [16, 2, 0],
      thigh_r: [-44, 0, -8], calf_r: [40, 0, 0], thigh_l: [28, 0, 11], calf_l: [44, 0, 0],
    }), { e: 'out', drop: 10.5, fwd: -3.8, dx: -1.2, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // pushing the guard back out
    two(0.28, [-2, 62, 0], [-62, 18, 180], P(STANCE, {
      pelvis: [-4, -2, 0], spine_01: [-8, 0, 0], spine_02: [-5, 0, 0], spine_03: [-3, 0, 0], neck_01: [4, 0, 0], head: [6, 0, 0],
      thigh_r: [-30, 0, -8], calf_r: [32, 0, 0], thigh_l: [22, 0, 10], calf_l: [34, 0, 0],
    }), { e: 'io', drop: 7.4, fwd: -1.6, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.42, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// Deflected: the attacker's own cut is knocked off its line — the sword is flung wide to the right
// and down, the torso twists away from the parry, the free arm flies out for balance and the weight
// rocks onto the back foot before the guard is gathered again. Plays over the server's deflect
// stagger (0.45 s light cut / 0.60 s heavy blow), so the blade is well out of the fight line when a
// counter lands.
const K_DEFLECTED: ClipDef = {
  name: 'K_Deflected', dur: 0.70,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // impact: rebound snaps up and out to the right, chest already opening away
    two(0.07, [-26, 74, -8], [-104, -46, 180], P(STANCE, {
      pelvis: [2, -18, 0], spine_01: [4, -16, -5], spine_02: [3, -13, -5], spine_03: [2, -10, -4], neck_01: [-2, 8, 0], head: [-4, 14, 0],
      upperarm_l: [-50, -12, -58], lowerarm_l: [-36, 0, -52],
    }), { e: 'out3', drop: 6.0, fwd: -2.0, dx: -0.8, poleR: [-30, 26, -30], poleL: [26, 26, -28] }),
    // full recoil: blade carried far off-line and low, torso twisted away, weight on the back foot
    two(0.20, [-30, 66, -20], [-118, -66, 180], P(STANCE, {
      pelvis: [4, -26, 0], spine_01: [8, -20, -6], spine_02: [5, -16, -6], spine_03: [3, -12, -5], neck_01: [-4, 12, 0], head: [-6, 20, 0],
      thigh_r: [-40, 0, -9], calf_r: [38, 0, 0], thigh_l: [26, 0, 12], calf_l: [42, 0, 0],
      upperarm_l: [-42, -16, -54], lowerarm_l: [-30, 0, -46],
    }), { e: 'out', drop: 9.0, fwd: -3.2, dx: -1.2, poleR: [-30, 26, -30], poleL: [26, 26, -28] }),
    // gathering: torso unwinds, the blade drags back toward the centre line
    two(0.40, [-18, 60, -6], [-88, -10, 180], P(STANCE, {
      pelvis: [2, -12, 0], spine_01: [4, -8, -3], spine_02: [3, -6, -3], spine_03: [2, -4, -2], neck_01: [-2, 6, 0], head: [-2, 8, 0],
      thigh_r: [-32, 0, -8], calf_r: [30, 0, 0], thigh_l: [22, 0, 10], calf_l: [34, 0, 0],
    }), { e: 'io', drop: 7.0, fwd: -1.8, dx: -0.6, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // almost back in chudan
    two(0.56, [-6, 58, 8], [-60, 6, 180], P(STANCE, {
      pelvis: [2, -2, 0], spine_01: [4, -1, 0], spine_02: [3, -1, 0], spine_03: [2, -1, 0], neck_01: [-2, 1, 0], head: [-2, 2, 0],
    }), { e: 'io', drop: 5.5, fwd: -0.6, dx: -0.2, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.70, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Hit reactions: a light flinch (K_Hit) and a heavy stagger that drops to one knee (K_HitHeavy).
// ─────────────────────────────────────────────────────────────────────────────
const K_HIT: ClipDef = {
  name: 'K_Hit', dur: 0.32,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.05, [-19, 56, -4], [-12, -58, 180], P(STANCE, {
      pelvis: [-6, 16, 0], spine_01: [-16, 10, 4], spine_02: [-12, 8, 4], spine_03: [-8, 6, 3],
      neck_01: [8, -6, 0], head: [12, -10, 0],
      thigh_r: [-34, 0, -8], calf_r: [30, 0, 0], thigh_l: [18, 0, 10], calf_l: [34, 0, 0],
    }), { e: 'out3', drop: 7, fwd: -2.5, dx: -1, poleR: [-24, 24, -30], poleL: [30, 22, -28] }),
    two(0.14, [-18, 58, -2], [-4, -48, 180], P(STANCE, {
      pelvis: [-5, 12, 0], spine_01: [-12, 8, 3], spine_02: [-9, 6, 3], spine_03: [-6, 5, 2],
      neck_01: [6, -4, 0], head: [9, -8, 0],
      thigh_r: [-32, 0, -8], calf_r: [32, 0, 0], thigh_l: [16, 0, 10], calf_l: [34, 0, 0],
    }), { e: 'out', drop: 7.8, fwd: -3, dx: -1, poleR: [-24, 24, -30], poleL: [30, 22, -28] }),
    two(0.32, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

const KNEEL_LEGS: PoseDeg = {
  thigh_r: [-6, 0, -8], calf_r: [98, 0, 0], foot_r: [40, 0, 0], ball_r: [40, 0, 0],
  thigh_l: [-78, 0, 12], calf_l: [84, 0, 0], foot_l: [0, 0, 0],
};
const K_HITHEAVY: ClipDef = {
  name: 'K_HitHeavy', dur: 0.52,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // knocked back and doubled over
    two(0.07, [-20, 52, -4], [6, -64, 180], P(STANCE, {
      pelvis: [-10, 18, 0], spine_01: [-22, 12, 6], spine_02: [-16, 10, 5], spine_03: [-10, 8, 4],
      neck_01: [12, -8, 0], head: [16, -12, 0],
      thigh_r: [-40, 0, -8], calf_r: [36, 0, 0], thigh_l: [22, 0, 10], calf_l: [42, 0, 0],
    }), { e: 'out3', drop: 10, fwd: -3.6, dx: -1.5, poleR: [-24, 24, -30], poleL: [30, 22, -28] }),
    // drops to one knee, blade propped on the ground
    two(0.26, [-18, 34, 12], [66, -26, 0], P(STANCE, KNEEL_LEGS, {
      pelvis: [8, 8, 0], spine_01: [18, 4, 2], spine_02: [12, 2, 2], spine_03: [8, 0, 2], neck_01: [8, 0, 0], head: [14, 0, 0],
      upperarm_l: [-52, 0, -72], lowerarm_l: [-34, 0, -66],
    }), { e: 'out', drop: 27.5, fwd: -1.2, dx: -1, poleR: [-20, 20, -34] }),
    // pushes back up to guard
    two(0.40, [-12, 46, 10], [30, -20, 180], P(STANCE, {
      pelvis: [4, 6, 0], spine_01: [10, 2, 0], spine_02: [7, 2, 0], spine_03: [5, 1, 0],
      thigh_r: [-42, 0, -8], calf_r: [52, 0, 0], thigh_l: [-14, 0, 10], calf_l: [56, 0, 0],
    }), { e: 'io', drop: 14, fwd: 0.4, poleR: [-24, 26, -34] }),
    two(0.52, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// Posture broken: down on one knee, chest heaving, blade planted in the ground, waiting for the
// deathblow. 1.2 s loop.
const brokenKey = (t: number, br: number, wob: number): Key =>
  two(t, [-15 + wob, 30 + br * 0.6, 12], [68, -24, 0], P(STANCE, KNEEL_LEGS, {
    pelvis: [10 + br * 1.2, 6, 0], spine_01: [24 + br * 3, 3, wob], spine_02: [16 + br * 2.4, 2, wob], spine_03: [10 + br * 1.6, 1, wob],
    neck_01: [8 + br * 1.2, 0, 0], head: [16 + br * 2, 0, wob],
    upperarm_l: [-44, 0, -74], lowerarm_l: [-60 + br * 1.5, 0, -68], hand_l: [0, 0, 0],
  }), { drop: 27.6 + br * 1.1, fwd: -1, poleR: [-20, 20, -34] });
const K_BROKEN: ClipDef = {
  name: 'K_Broken', dur: 1.2,
  keys: [brokenKey(0, 0, 0), brokenKey(0.3, 1, 0.8), brokenKey(0.6, 0, 0), brokenKey(0.9, -0.8, -0.8), brokenKey(1.2, 0, 0)],
};

// ─────────────────────────────────────────────────────────────────────────────
// Evasion: tuck for the dodge roll (the roll itself is the rig pivot), and the backstep lean.
// ─────────────────────────────────────────────────────────────────────────────
const TUCK: PoseDeg = {
  pelvis: [26, 0, 0], spine_01: [32, 0, 0], spine_02: [26, 0, 0], spine_03: [18, 0, 0], neck_01: [8, 0, 0], head: [16, 0, 0],
  thigh_r: [-94, 0, -8], calf_r: [116, 0, 0], foot_r: [24, 0, 0],
  thigh_l: [-88, 0, 8], calf_l: [112, 0, 0], foot_l: [24, 0, 0],
  upperarm_l: [-54, 0, -64], lowerarm_l: [-88, 0, -60],
};
const tuckKey = (t: number, e: Ease, drop: number): Key => mk(t, TUCK, {
  e, drop, r: [-7, 42, 12], poleR: [-30, 20, -30], p: { hand_r: [34, -24, 180] },
});
const K_DODGE: ClipDef = {
  name: 'K_Dodge', dur: 0.36,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    tuckKey(0.10, 'out3', 36),
    tuckKey(0.24, 'lin', 38),
    two(0.36, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// Lateral step dodges (0.42 s): push off the far foot, sink and lean hard into the step with the
// near leg reaching wide, then gather the trailing foot under the guard again.
const K_DODGE_L: ClipDef = {
  name: 'K_DodgeL', dur: 0.42,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // dip and push off the right foot
    two(0.08, [-6, 56, 8], [-44, 8, 180], P(STANCE, {
      pelvis: [3, 10, 3], spine_01: [8, -2, 4], spine_02: [6, -2, 3], spine_03: [4, -1, 2], head: [-4, 0, -3],
      thigh_r: [2, 0, -4], calf_r: [24, 0, 0], thigh_l: [-10, 0, 30], calf_l: [38, 0, 0],
    }), { e: 'out3', drop: 9.5, dx: 0.4, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // slide left: chest tilts into the step, left leg planted wide, right leg trails
    two(0.20, [-9, 52, 14], [-36, 0, 180], P(STANCE, {
      pelvis: [1, 6, -9], spine_01: [4, 0, -12], spine_02: [3, 0, -10], spine_03: [2, 0, -8], neck_01: [-2, 0, 5], head: [-2, 2, 8],
      thigh_r: [-6, 0, -2], calf_r: [12, 0, 0], thigh_l: [2, 0, 36], calf_l: [42, 0, 0],
    }), { e: 'out', drop: 11.5, dx: 2.6, poleR: [-28, 28, -34], poleL: GUARD_POLE_L }),
    // gather: trailing foot pulls back under the hips
    two(0.32, [-2, 58, 8], [-48, 8, 180], P(STANCE, {
      pelvis: [2, 12, -3], spine_01: [6, -3, -4], spine_02: [4, -3, -3], spine_03: [3, -2, -2], head: [-3, 0, 2],
      thigh_r: [-16, 0, -6], calf_r: [26, 0, 0], thigh_l: [16, 0, 20], calf_l: [30, 0, 0],
    }), { e: 'io', drop: 8.2, dx: 1.0, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.42, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};
const K_DODGE_R: ClipDef = {
  name: 'K_DodgeR', dur: 0.42,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // dip and push off the left foot
    two(0.08, [-2, 60, 14], [-56, 14, 180], P(STANCE, {
      pelvis: [3, 16, -3], spine_01: [8, -5, -4], spine_02: [6, -4, -3], spine_03: [4, -3, -2], head: [-4, 0, 3],
      thigh_r: [-8, 0, -28], calf_r: [36, 0, 0], thigh_l: [20, 0, 4], calf_l: [22, 0, 0],
    }), { e: 'out3', drop: 9.5, dx: -0.4, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // slide right: chest tilts into the step, right leg planted wide, left leg trails
    two(0.20, [-6, 64, 16], [-66, 20, 180], P(STANCE, {
      pelvis: [1, 20, 9], spine_01: [4, -6, 12], spine_02: [3, -5, 10], spine_03: [2, -4, 8], neck_01: [-2, 2, -5], head: [-2, -2, -8],
      thigh_r: [-2, 0, -34], calf_r: [40, 0, 0], thigh_l: [10, 0, 4], calf_l: [12, 0, 0],
    }), { e: 'out', drop: 11.5, dx: -2.6, poleR: GUARD_POLE_R, poleL: [28, 30, -30] }),
    // gather: trailing foot pulls back under the hips
    two(0.32, [-4, 60, 12], [-56, 14, 180], P(STANCE, {
      pelvis: [2, 16, 3], spine_01: [6, -4, 4], spine_02: [4, -4, 3], spine_03: [3, -3, 2], head: [-3, 0, -2],
      thigh_r: [12, 0, -20], calf_r: [30, 0, 0], thigh_l: [-4, 0, 8], calf_l: [24, 0, 0],
    }), { e: 'io', drop: 8.2, dx: -1.0, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.42, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

const K_BACKSTEP: ClipDef = {
  name: 'K_Backstep', dur: 0.34,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // hop back: hips kick forward, chest leans back, blade stays up
    two(0.09, [-4, 66, 4], [-62, 16, 180], P(STANCE, {
      pelvis: [-16, 6, 0], spine_01: [-8, -2, 0], spine_02: [-6, -2, 0], spine_03: [-4, -1, 0], head: [8, 0, 0],
      thigh_r: [-40, 0, -8], calf_r: [58, 0, 0], thigh_l: [-14, 0, 10], calf_l: [50, 0, 0],
    }), { e: 'out3', drop: 6, fwd: -2, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.20, [-4, 62, 8], [-54, 12, 180], P(STANCE, {
      pelvis: [-10, 6, 0], spine_01: [-3, -2, 0], spine_02: [-2, -2, 0], spine_03: [-1, -1, 0],
      thigh_r: [-34, 0, -8], calf_r: [40, 0, 0], thigh_l: [-2, 0, 10], calf_l: [36, 0, 0],
    }), { e: 'io', drop: 8, fwd: -1, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(0.34, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};
// Backstep variant used by the dodge state, spread across the same 0.42 s dodge window.
const K_DODGE_B: ClipDef = {
  name: 'K_DodgeB', dur: 0.42,
  keys: K_BACKSTEP.keys.map((k) => ({ ...k, t: k.t * (0.42 / 0.34) })),
};

// ─────────────────────────────────────────────────────────────────────────────
// Deathblow (0.95 s): a driving two-handed thrust into the foe, a beat of contact, the blade
// torn back out and flicked clean.
// ─────────────────────────────────────────────────────────────────────────────
const K_DEATHBLOW: ClipDef = {
  name: 'K_Deathblow', dur: 0.95,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // coil: blade drawn back beside the right hip, hips turned right
    two(0.14, [-11, 58, 2], [2, 18, 180], P(STANCE, {
      pelvis: [2, 28, 0], spine_01: [6, -10, 0], spine_02: [5, -8, 0], spine_03: [4, -6, 0], head: [-4, 8, 0], neck_01: [-2, 4, 0],
      thigh_r: [-22, 0, -7], calf_r: [28, 0, 0], thigh_l: [28, 0, 9], calf_l: [34, 0, 0],
    }), { e: 'out3', drop: 6.4, fwd: -1.8, poleR: [-28, 24, -34], poleL: [26, 26, -28] }),
    // thrust: the whole body drives forward along the blade
    two(0.26, [-4, 60, 42], [4, 2, 180], P(STANCE, {
      pelvis: [8, 4, 0], spine_01: [14, 10, 0], spine_02: [10, 10, 0], spine_03: [8, 8, 0], head: [-10, -10, 0], neck_01: [-5, -6, 0],
      thigh_r: [-50, 0, -8], calf_r: [44, 0, 0], thigh_l: [38, 0, 10], calf_l: [10, 0, 0],
    }), { e: 'in3', drop: 9.4, fwd: 6.5, poleR: [-24, 26, -34], poleL: [24, 26, -28] }),
    // hold, leaning the weight in
    two(0.48, [-4, 59, 44], [4, 1, 180], P(STANCE, {
      pelvis: [9, 4, 0], spine_01: [16, 10, 0], spine_02: [12, 10, 0], spine_03: [9, 8, 0], head: [-11, -10, 0], neck_01: [-6, -6, 0],
      thigh_r: [-52, 0, -8], calf_r: [46, 0, 0], thigh_l: [40, 0, 10], calf_l: [8, 0, 0],
    }), { e: 'io', drop: 10, fwd: 7.2, poleR: [-24, 26, -34], poleL: [24, 26, -28] }),
    // rip the blade back out
    two(0.62, [-10, 60, 20], [0, 20, 180], P(STANCE, {
      pelvis: [4, 16, 0], spine_01: [8, -4, 0], spine_02: [6, -4, 0], spine_03: [5, -2, 0], head: [-5, 2, 0],
      thigh_r: [-38, 0, -7], calf_r: [42, 0, 0], thigh_l: [28, 0, 9], calf_l: [28, 0, 0],
    }), { e: 'out', drop: 7.4, fwd: 2.4, poleR: [-26, 26, -34], poleL: [26, 26, -28] }),
    // flick clean: blade swings out wide to the right, low
    two(0.74, [-19, 58, 10], [42, -58, 180], P(STANCE, {
      pelvis: [3, -12, 0], spine_01: [6, -10, -3], spine_02: [5, -8, -3], spine_03: [4, -6, -2], head: [-4, 8, 0],
    }), { e: 'out3', drop: 6.2, fwd: 1.2, poleR: [-28, 24, -32], poleL: [28, 24, -28] }),
    two(0.95, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Death (1.6 s): stagger, knees buckle, fall onto the back, settle. The pivot is tilted back by
// the rig while dying, so the clip only supplies the collapse in the body's own space.
// ─────────────────────────────────────────────────────────────────────────────
// Poses are absolute model-space deltas, so a whole-body lean is carried by EVERY bone of the
// chain: the torso bones all share the -80° lie-back, the legs lie out along +Z, the left arm
// falls to the side pointing at the feet.
const DEATH_LIE: PoseDeg = {
  pelvis: [-82, 8, 0],
  spine_01: [-78, 6, 2], spine_02: [-76, 6, 2], spine_03: [-74, 5, 2], neck_01: [-62, -4, 0], head: [-56, -8, 0],
  thigh_r: [-84, 0, -10], calf_r: [-80, 0, 0], foot_r: [-62, 0, 0], ball_r: [-62, 0, 0],
  thigh_l: [-78, 0, 14], calf_l: [-64, 0, 0], foot_l: [-48, 0, 0], ball_l: [-48, 0, 0],
  upperarm_l: [-4, -72, 0], lowerarm_l: [-2, -52, 0], hand_l: [0, -40, 0],
};
const K_DEATH: ClipDef = {
  name: 'K_Death', dur: 1.6,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    // struck: arches back, arms fly out
    two(0.16, [-24, 50, -6], [-10, -62, 180], P(STANCE, {
      pelvis: [-12, 14, 0], spine_01: [-20, 8, 5], spine_02: [-14, 6, 4], spine_03: [-9, 4, 3], neck_01: [12, -6, 0], head: [16, -8, 0],
      thigh_r: [-26, 0, -8], calf_r: [24, 0, 0], thigh_l: [20, 0, 10], calf_l: [30, 0, 0],
    }), { e: 'out3', drop: 5.5, fwd: -2.5, poleR: [-24, 24, -30], poleL: [30, 22, -28] }),
    // knees buckle
    mk(0.48, P(DEATH_LIE, {
      pelvis: [-36, 10, 0], spine_01: [-32, 6, 2], spine_02: [-28, 4, 2], spine_03: [-24, 2, 2], neck_01: [-12, 0, 0], head: [-6, 0, 0],
      thigh_r: [-54, 0, -10], calf_r: [84, 0, 0], foot_r: [20, 0, 0], ball_r: [20, 0, 0],
      thigh_l: [-34, 0, 12], calf_l: [74, 0, 0], foot_l: [16, 0, 0], ball_l: [16, 0, 0],
      upperarm_l: [-20, -30, -40], lowerarm_l: [-12, -24, -30], hand_l: [0, -10, 0],
    }), { e: 'io', drop: 26, fwd: -1.5, r: [-20, 44, -4], poleR: [-24, 20, -30], p: { hand_r: [30, -50, 0] } }),
    // hits the ground, small bounce of the limbs
    mk(0.92, P(DEATH_LIE, { upperarm_l: [-8, -64, 0], lowerarm_l: [-6, -44, 0], head: [-46, -8, 0] }), {
      e: 'in', drop: 40.4, fwd: -1.5, r: [-25, 6, -12], poleR: [-24, 10, -30], p: { hand_r: [26, -44, 0] },
    }),
    mk(1.08, P(DEATH_LIE, { head: [-52, -8, 0], neck_01: [-58, -6, 0], thigh_r: [-88, 0, -12], calf_r: [-88, 0, 0], upperarm_l: [2, -74, 0] }), {
      e: 'out', drop: 42.6, fwd: -1.5, r: [-27, 10, -14], poleR: [-24, 10, -30], p: { hand_r: [30, -46, 0] },
    }),
    mk(1.6, P(DEATH_LIE, { head: [-54, -10, 0] }), {
      e: 'io', drop: 41.2, fwd: -1.5, r: [-25, 5, -12], poleR: [-24, 10, -30], p: { hand_r: [26, -44, 0] },
    }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Heal (1.0 s): sword lowered to the side, left hand brings a gourd up to the mouth, head tips
// back for a swig, then back to guard.
// ─────────────────────────────────────────────────────────────────────────────
const HEAL_POLE_L: V3 = [10, -20, -40];
const healKey = (t: number, up: number, e: Ease, drop: number, r: V3, hand: V3): Key => two(t, r, hand, P(STANCE, {
  pelvis: [-1 * up, 0, 0], spine_01: [-2 - 4 * up, 0, 0], spine_02: [-2 - 3 * up, 0, 0], spine_03: [-1 - 2 * up, 0, 0],
  neck_01: [-3 - 8 * up, 0, 0], head: [-4 - 14 * up, 0, 0],
  upperarm_l: [0, 0, 0], lowerarm_l: [0, 0, 0],
}), {
  e, drop, poleR: [-22, 24, -38], poleL: HEAL_POLE_L,
  l: [3.5 - up * 0.5, 60 + up * 21, 4 + up * 2], p: { hand_l: [24 + up * 30, 0, 96] },
});
const K_HEAL: ClipDef = {
  name: 'K_Heal', dur: 1.0,
  keys: [
    two(0.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'lin', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    healKey(0.20, 0.55, 'out3', 4.4, [-15, 46, 4], [48, -56, 0]),
    healKey(0.40, 1, 'out', 4.2, [-15, 45, 4], [48, -56, 0]),
    healKey(0.66, 1, 'io', 4.4, [-15, 45, 4], [48, -56, 0]),
    healKey(0.84, 0.35, 'io', 4.8, [-12, 50, 6], [30, -30, 0]),
    two(1.0, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Resurrection (1.3 s): collapsed on one knee, head bowed and blade planted; a shudder as the
// fighter pushes up, a wide rising sweep of the blade as they straighten, then the guard snaps
// shut. The server grants half a bar of vitality and brief invulnerability when it ends.
// ─────────────────────────────────────────────────────────────────────────────
const K_RESURRECT: ClipDef = {
  name: 'K_Resurrect', dur: 1.3,
  keys: [
    // down on one knee, blade planted, left hand on the knee
    two(0.0, [-15, 30, 12], [68, -24, 0], P(STANCE, KNEEL_LEGS, {
      pelvis: [10, 6, 0], spine_01: [24, 3, 0], spine_02: [16, 2, 0], spine_03: [10, 1, 0], neck_01: [8, 0, 0], head: [16, 0, 0],
      upperarm_l: [-44, 0, -74], lowerarm_l: [-60, 0, -68], hand_l: [0, 0, 0],
    }), { e: 'lin', drop: 27.6, fwd: -1, poleR: [-20, 20, -34] }),
    // the breath catches: head lifts, weight rocks over the planted foot
    two(0.24, [-15, 34, 14], [58, -20, 0], P(STANCE, KNEEL_LEGS, {
      pelvis: [8, 6, 0], spine_01: [16, 2, 0], spine_02: [10, 2, 0], spine_03: [6, 1, 0], neck_01: [0, 0, 0], head: [-6, 0, 0],
      upperarm_l: [-46, 0, -72], lowerarm_l: [-52, 0, -66], hand_l: [0, 0, 0],
    }), { e: 'out3', drop: 25.5, fwd: -0.5, poleR: [-20, 20, -34] }),
    // pushes up out of the kneel, off hand swinging free, blade dragged up from the ground
    two(0.52, [-6, 48, 16], [24, 4, 180], P(STANCE, {
      pelvis: [6, 5, 0], spine_01: [12, 0, -2], spine_02: [8, 0, -2], spine_03: [5, 0, -1], neck_01: [-3, 0, 0], head: [-8, 0, 0],
      thigh_r: [-46, 0, -8], calf_r: [62, 0, 0], foot_r: [6, 0, 0], thigh_l: [-8, 0, 10], calf_l: [68, 0, 0], foot_l: [10, 0, 0],
      upperarm_l: [-18, 0, -44], lowerarm_l: [-42, 0, -50], hand_l: [0, 0, 0],
    }), { e: 'io', drop: 15.5, fwd: 0.4, poleR: [-26, 26, -34] }),
    // rises tall on a wide outward sweep of the blade, chest opening
    two(0.82, [-28, 56, 2], [36, -84, 180], P(STANCE, {
      pelvis: [2, -8, 0], spine_01: [0, -14, -3], spine_02: [0, -10, -2], spine_03: [0, -8, -2], neck_01: [0, 4, 0], head: [-2, 10, 0],
      thigh_r: [-20, 0, -7], calf_r: [22, 0, 0], thigh_l: [18, 0, 9], calf_l: [22, 0, 0],
      upperarm_l: [-24, 0, -46], lowerarm_l: [-50, 0, -48], hand_l: [0, 0, 0],
    }), { e: 'out3', drop: 6.0, fwd: 0.6, dx: 0.8, poleR: [-28, 24, -32] }),
    // blade sweeps back up over the centre and the guard snaps shut, slightly high
    two(1.06, [-4, 62, 10], [-62, 12, 180], P(STANCE, {
      pelvis: [2, 16, 0], spine_01: [4, -5, 0], spine_02: [3, -5, 0], spine_03: [2, -4, 0],
      thigh_r: [-28, 0, -7], calf_r: [28, 0, 0], thigh_l: [24, 0, 9], calf_l: [28, 0, 0],
    }), { e: 'in', drop: 3.8, fwd: 0.2, dx: 0.3, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
    two(1.3, CHUDAN_R, CHUDAN_HAND, STANCE, { e: 'io', drop: STANCE_DROP, poleR: GUARD_POLE_R, poleL: GUARD_POLE_L }),
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Registry: bake every clip once per skeleton (cached on the asset).
// The real Sekiro clips retargeted onto the voxel rig (sekiroClips.ts) take the place of the
// procedural clip with the same name (idle, guard, gait, dodges, parry, light 1-5, combat art,
// aerial, guard-walk, deathblow) EXCEPT K_Heavy and K_Thrust, which keep their authored version;
// whatever they do not cover (block, hit,
// broken, backstep, air/jump/land, death, heal, resurrect) stays procedural.
// ─────────────────────────────────────────────────────────────────────────────
const PROCEDURAL_CLIPS: ClipDef[] = [
  K_IDLE, K_GUARD, K_GUARDWALK, K_GUARDWALK_L, K_GUARDWALK_R, K_GUARDWALK_B,
  K_LIGHT1, K_LIGHT2, K_LIGHT3, K_LIGHT4, K_LIGHT5,
  K_HEAVY, K_THRUST, K_ART, K_AERIAL,
  K_WALK, K_RUN, K_SPRINT, K_AIR, K_JUMP, K_LAND,
  K_BLOCK, K_BLOCKHEAVY, K_PARRY, K_DEFLECTED, K_HIT, K_HITHEAVY, K_BROKEN,
  K_DODGE, K_DODGE_L, K_DODGE_R, K_DODGE_B, K_BACKSTEP,
  K_DEATHBLOW, K_DEATH, K_HEAL, K_RESURRECT,
];

/** Clips whose authored procedural version is kept even though sekiroClips.ts has an entry:
 *  the retargeted heavy cleave / charged thrust swung the whole body sideways (profile to the
 *  target, blade sweeping across instead of stabbing forward), so the authored two-handed IK
 *  versions (body square to +Z, blade forward / down-forward at the hit) play instead. */
const KEEP_AUTHORED = new Set(['K_Heavy', 'K_Thrust']);

const ALL_CLIPS: ClipDef[] = (() => {
  const byName = new Map<string, ClipDef>(PROCEDURAL_CLIPS.map((c) => [c.name, c]));
  for (const c of SEKIRO_CLIPS) {
    if (KEEP_AUTHORED.has(c.name)) continue;
    byName.set(c.name, c); // same name = replaces the procedural clip
  }
  return [...byName.values()];
})();

const clipCache = new WeakMap<VoxelAsset, THREE.AnimationClip[]>();

/** Bake (once per asset) and return every authored clip for the voxel samurai. */
export function voxelClipsFor(asset: VoxelAsset): THREE.AnimationClip[] {
  let list = clipCache.get(asset);
  if (list) return list;
  const rest = readRest(asset.scene);
  // copy the bundled fist grips (both hands closed on the hilt) from the idle clip so the sword
  // pose never depends on whatever the fingers were doing when an action faded out
  const idle = asset.animations.find((c) => c.name === 'Idle_A_Loop');
  const fingerTracks: THREE.KeyframeTrack[] = [];
  if (idle) {
    const times = [0];
    for (const tr of idle.tracks) {
      if (!/^(index|middle|ring|pinky|thumb)_0[123]_[rl]\.quaternion$/.test(tr.name)) continue;
      const q = new THREE.Quaternion().fromArray(tr.values, 0);
      fingerTracks.push(new THREE.QuaternionKeyframeTrack(tr.name, times, [q.x, q.y, q.z, q.w]));
    }
  }
  list = ALL_CLIPS.map((def) => bakeClip(def, rest, fingerTracks));
  clipCache.set(asset, list);
  return list;
}

/** Names of every authored clip (debug / tests). */
export const VOXEL_CLIP_NAMES: string[] = ALL_CLIPS.map((c) => c.name);

