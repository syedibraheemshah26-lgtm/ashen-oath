import * as THREE from 'three';
import type { PlayerSnap } from '../types';
import { loadVoxelSamurai, peekVoxelSamurai, VoxelRig, type VoxelAsset } from './voxelModel';

// Procedural, fully original low-poly ronin. No external models or textures.
// The rig faces +Z at yaw 0. Limb pivots are real groups so every animation is
// a matter of easing joint angles — which lets the server snapshot stay tiny.

interface Pose {
  visY: number; visX: number; visZ: number; visRotX: number; visRotY: number;
  torsoX: number; torsoY: number; torsoZ: number;
  headX: number; headY: number;
  shLx: number; shLy: number; shLz: number; elLx: number;
  shRx: number; shRy: number; shRz: number; elRx: number;
  legLx: number; legLz: number; kneeLx: number;
  legRx: number; legRz: number; kneeRx: number;
  swordX: number; swordY: number; swordZ: number;
}

const BASE: Pose = {
  visY: 0, visX: 0, visZ: 0, visRotX: 0, visRotY: 0,
  torsoX: 0.08, torsoY: 0.2, torsoZ: 0,
  headX: -0.04, headY: -0.15,
  shLx: -0.28, shLy: 0, shLz: -0.24, elLx: -0.95,
  shRx: -0.48, shRy: 0, shRz: 0.3, elRx: -1.18,
  legLx: -0.14, legLz: -0.05, kneeLx: 0.24,
  legRx: 0.18, legRz: 0.07, kneeRx: 0.22,
  swordX: 0.86, swordY: 0.15, swordZ: -0.26,
};

const TAU = Math.PI * 2;
/**
 * Wind-up → strike → settle curve for combo layers (torso twist / hip yaw, radians): ease out to
 * `wind` well before the hit, whip across to `through` just after it, then ease back to neutral.
 */
function swingTwist(u: number, hitU: number, wind: number, through: number): number {
  const a = Math.max(0.04, hitU * 0.8);
  const b = Math.min(0.95, hitU + 0.06);
  if (u <= a) return wind * ease(u / a);
  if (u <= b) return lerp(wind, through, ease((u - a) / (b - a)));
  return through * (1 - ease(clamp((u - b) / Math.max(0.1, 0.96 - b), 0, 1)));
}

const POSE_KEYS: (keyof Pose)[] = [
  'visY', 'visX', 'visZ', 'visRotX', 'visRotY',
  'torsoX', 'torsoY', 'torsoZ', 'headX', 'headY',
  'shLx', 'shLy', 'shLz', 'elLx', 'shRx', 'shRy', 'shRz', 'elRx',
  'legLx', 'legLz', 'kneeLx', 'legRx', 'legRz', 'kneeRx', 'swordX', 'swordY', 'swordZ',
];

// The rig faces +Z at yaw 0, so the character's own right is −X. All pose numbers below are
// authored in the mirror-space "right arm swings to +X" convention (the way they were tuned),
// and applyPose reflects the lateral axes so the sword arm (shR) ends up on the true right side.
const MIRROR_KEY: Partial<Record<keyof Pose, true>> = {
  visX: true, visRotY: true, torsoY: true, torsoZ: true, headY: true,
  shLy: true, shLz: true, shRy: true, shRz: true, legLz: true, legRz: true,
  swordY: true, swordZ: true,
};

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => t * t * (3 - 2 * t);
const easeOut = (t: number) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);

function pose(over: Partial<Pose>): Pose {
  return { ...BASE, ...over };
}

// ── Attack choreography ──────────────────────────────────────────────────────
// Each keyframe = fraction of total attack duration. u=hitU is the impact frame.

interface AttackKey { u: number; p: Pose; pitch?: number; }
interface AttackClip { hitU: number; keys: AttackKey[]; }

// First key of each light swing, pulled out so the previous swing can land on it. Chained attacks
// therefore end exactly where the next one begins and the blade never snaps back to neutral.
const L0_START = pose({ torsoY: 0.1, torsoX: 0.1, shRx: -0.6, elRx: -1.15, swordX: 0.95, swordZ: -0.3, swordY: 0.2, legLx: -0.26, kneeLx: 0.32, legRx: 0.24, kneeRx: 0.3 });
const L1_START = pose({ torsoY: -0.25, torsoX: 0.15, shRx: -0.7, elRx: -1.0, swordX: 1.3, swordZ: 0.55, legLx: -0.24, kneeLx: 0.3, legRx: 0.24, kneeRx: 0.28 });
const L2_START = pose({ torsoY: -0.1, torsoX: 0.16, shRx: -0.8, elRx: -1.1, swordX: 0.8, swordZ: 0.2, legLx: -0.24, kneeLx: 0.3, legRx: 0.24, kneeRx: 0.28 });

const ATK_CLIPS: Record<string, AttackClip> = {
  'light-0': {
    hitU: 0.15 / 0.43,
    keys: [
      { u: 0, p: L0_START },
      { u: 0.12, p: pose({ torsoY: 0.72, torsoX: 0.04, torsoZ: 0.1, visY: -0.04, shRx: -0.95, shRz: 0.62, elRx: -1.2, shLx: -0.55, elLx: -1.05, swordX: 0.25, swordZ: -1.05, swordY: 0.25, legLx: -0.3, kneeLx: 0.36, legRx: 0.26, kneeRx: 0.3, headY: -0.35 }) },
      { u: 0.34, p: pose({ torsoY: -0.5, torsoX: 0.18, torsoZ: -0.08, visY: -0.08, visX: 0.08, shRx: -1.15, shRz: 0.18, elRx: -0.55, shLx: 0.25, elLx: -0.7, swordX: 1.5, swordZ: 0.85, swordY: -0.25, legLx: -0.42, kneeLx: 0.42, legRx: 0.36, kneeRx: 0.28, legLz: -0.12, headY: 0.2 }) },
      { u: 0.52, p: pose({ torsoY: -0.72, torsoX: 0.22, visY: -0.07, visX: 0.05, shRx: -0.8, shRz: 0.05, elRx: -0.5, shLx: 0.35, elLx: -0.8, swordX: 1.85, swordZ: 1.25, swordY: -0.35, legLx: -0.4, kneeLx: 0.42, legRx: 0.34, kneeRx: 0.28 }) },
      { u: 0.8, p: pose({ torsoY: -0.15, torsoX: 0.14, shRx: -0.65, elRx: -0.95, swordX: 1.25, swordZ: 0.45, legLx: -0.24, kneeLx: 0.3, legRx: 0.24, kneeRx: 0.26 }) },
      { u: 1, p: L1_START },
    ],
  },
  'light-1': {
    hitU: 0.15 / 0.41,
    keys: [
      { u: 0, p: L1_START },
      { u: 0.12, p: pose({ torsoY: -0.62, torsoX: 0.12, torsoZ: -0.1, visY: -0.08, visX: -0.05, shRx: -0.5, shRz: 0.1, elRx: -0.7, shLx: -0.15, elLx: -1.1, swordX: 1.05, swordZ: 1.2, swordY: -0.4, legLx: -0.32, kneeLx: 0.36, legRx: 0.28, kneeRx: 0.3 }) },
      { u: 0.34, p: pose({ torsoY: 0.55, torsoX: 0.18, torsoZ: 0.08, visY: -0.08, visX: 0.1, shRx: -1.2, shRz: 0.85, elRx: -0.75, shLx: -0.5, elLx: -0.85, swordX: 1.65, swordZ: -1.15, swordY: 0.35, legLx: -0.42, kneeLx: 0.4, legRx: 0.34, kneeRx: 0.28, legRz: 0.12 }) },
      { u: 0.54, p: pose({ torsoY: 0.82, torsoX: 0.22, visY: -0.06, visX: 0.06, shRx: -0.75, shRz: 0.55, elRx: -0.55, shLx: -0.7, elLx: -0.7, swordX: 2.0, swordZ: -1.5, swordY: 0.45, legLx: -0.38, kneeLx: 0.38, legRx: 0.3, kneeRx: 0.28 }) },
      { u: 0.82, p: pose({ torsoY: 0.35, torsoX: 0.14, shRx: -0.6, elRx: -0.95, swordX: 1.25, swordZ: -0.4, legLx: -0.22, kneeLx: 0.28, legRx: 0.22, kneeRx: 0.26 }) },
      { u: 1, p: L2_START },
    ],
  },
  'light-2': {
    hitU: 0.22 / 0.58,
    keys: [
      { u: 0, p: L2_START },
      { u: 0.16, p: pose({ torsoY: 0.35, torsoX: -0.08, torsoZ: 0.06, visY: 0.06, visX: -0.12, headX: -0.25, shRx: -2.35, shRz: 0.35, elRx: -1.15, shLx: -1.45, shLz: -0.45, elLx: -1.1, swordX: 0.55, swordZ: 0.25, swordY: 0.1, legLx: -0.3, kneeLx: 0.34, legRx: 0.28, kneeRx: 0.3, legLz: -0.08 }) },
      { u: 0.38, p: pose({ torsoY: -0.35, torsoX: 0.36, torsoZ: -0.04, visY: -0.16, visX: 0.16, headX: 0.15, shRx: -0.75, shRz: 0.28, elRx: -0.35, shLx: -0.65, shLz: -0.2, elLx: -0.65, swordX: 2.05, swordZ: 0.35, swordY: 0, legLx: -0.58, kneeLx: 0.62, legRx: 0.46, kneeRx: 0.24 }) },
      { u: 0.6, p: pose({ torsoY: -0.4, torsoX: 0.46, visY: -0.2, visX: 0.18, shRx: -0.55, shRz: 0.25, elRx: -0.3, shLx: -0.55, elLx: -0.55, swordX: 2.35, swordZ: 0.4, legLx: -0.6, kneeLx: 0.7, legRx: 0.45, kneeRx: 0.2 }) },
      { u: 0.84, p: pose({ torsoY: 0.05, torsoX: 0.2, visY: -0.05, shRx: -0.65, elRx: -0.9, swordX: 1.35, swordZ: -0.05, legLx: -0.3, kneeLx: 0.36, legRx: 0.3, kneeRx: 0.26 }) },
      { u: 1, p: L0_START },
    ],
  },
  'heavy': {
    hitU: 0.37 / 0.82,
    keys: [
      { u: 0, p: pose({ torsoY: 0.1, torsoX: 0.12, shRx: -0.85, elRx: -1.25, swordX: 0.7, swordZ: 0.1 }) },
      { u: 0.34, p: pose({ torsoY: 0.62, torsoX: -0.12, torsoZ: 0.12, visY: 0.1, visX: -0.1, headX: -0.2, shRx: -2.55, shRz: 0.55, elRx: -1.45, shLx: -2.05, shLz: -0.5, elLx: -1.6, swordX: 0.35, swordZ: 0.55, swordY: 0.1, legLx: -0.18, kneeLx: 0.28, legRx: 0.32, kneeRx: 0.42 }) },
      { u: 0.48, p: pose({ torsoY: -0.45, torsoX: 0.5, torsoZ: -0.06, visY: -0.2, visX: 0.22, shRx: -0.85, shRz: 0.2, elRx: -0.4, shLx: -0.8, shLz: -0.15, elLx: -0.55, swordX: 2.1, swordZ: 0.15, legLx: -0.62, kneeLx: 0.66, legRx: 0.48, kneeRx: 0.22, headX: 0.15 }) },
      { u: 0.66, p: pose({ torsoY: -0.5, torsoX: 0.58, visY: -0.24, visX: 0.24, shRx: -0.6, shRz: 0.2, elRx: -0.3, shLx: -0.6, shLz: -0.1, elLx: -0.45, swordX: 2.45, swordZ: 0.15, legLx: -0.66, kneeLx: 0.74, legRx: 0.5, kneeRx: 0.2 }) },
      { u: 0.86, p: pose({ torsoY: 0.0, torsoX: 0.28, visY: -0.08, shRx: -0.7, elRx: -0.9, swordX: 1.5, swordZ: -0.05, legLx: -0.34, kneeLx: 0.4, legRx: 0.3, kneeRx: 0.28 }) },
      { u: 1, p: L0_START },
    ],
  },
};

// ── Trick-weapon choreography ────────────────────────────────────────────────
// A heavy draw can pull one of these out instead of the katana. The mallet reuses the
// sword-key grip convention; the guns are aimed with `pitch` on the weapon root (negative
// kicks the barrel up), independent of the arm, so the shot always lines up with the
// server's forward vector at the hit frame.

const TRICK_CLIPS: Record<string, AttackClip> = {
  mallet: {
    hitU: 0.55,
    keys: [
      { u: 0, p: pose({ torsoY: 0.12, torsoX: 0.1, shRx: -0.7, elRx: -1.15, swordX: 0.8, swordZ: -0.2 }) },
      { u: 0.18, p: pose({ torsoY: 0.38, torsoX: -0.1, torsoZ: 0.08, visY: 0.07, visX: -0.08, headX: -0.18, shRx: -2.55, shRz: 0.45, elRx: -1.35, shLx: -2.05, shLz: -0.4, elLx: -1.45, swordX: 0.35, swordZ: 0.45, swordY: 0.1, legLx: -0.18, kneeLx: 0.28, legRx: 0.3, kneeRx: 0.4 }) },
      { u: 0.38, p: pose({ torsoY: 0.46, torsoX: -0.18, torsoZ: 0.1, visY: 0.11, visX: -0.1, headX: -0.22, shRx: -2.7, shRz: 0.5, elRx: -1.42, shLx: -2.15, shLz: -0.45, elLx: -1.5, swordX: 0.22, swordZ: 0.5, swordY: 0.1, legLx: -0.16, kneeLx: 0.24, legRx: 0.32, kneeRx: 0.44 }) },
      { u: 0.55, p: pose({ torsoY: -0.35, torsoX: 0.5, torsoZ: -0.06, visY: -0.19, visX: 0.17, headX: 0.16, shRx: -0.8, shRz: 0.2, elRx: -0.32, shLx: -0.75, shLz: -0.15, elLx: -0.5, swordX: 2.25, swordZ: 0.15, swordY: 0, legLx: -0.62, kneeLx: 0.66, legRx: 0.48, kneeRx: 0.22 }) },
      { u: 0.68, p: pose({ torsoY: -0.42, torsoX: 0.6, visY: -0.23, visX: 0.2, shRx: -0.58, shRz: 0.18, elRx: -0.28, shLx: -0.6, shLz: -0.1, elLx: -0.42, swordX: 2.52, swordZ: 0.15, legLx: -0.68, kneeLx: 0.76, legRx: 0.5, kneeRx: 0.2 }) },
      { u: 0.86, p: pose({ torsoY: 0.0, torsoX: 0.28, visY: -0.08, shRx: -0.7, elRx: -0.9, swordX: 1.5, swordZ: -0.05, legLx: -0.34, kneeLx: 0.4, legRx: 0.3, kneeRx: 0.28 }) },
      { u: 1, p: pose({}) },
    ],
  },
  pistol: {
    hitU: 0.4 / 0.68,
    keys: [
      { u: 0, p: pose({ torsoY: 0.16, torsoX: 0.08, shRx: -0.85, elRx: -1.1, swordX: 0.7, swordZ: -0.15 }), pitch: 0.12 },
      { u: 0.22, p: pose({ torsoY: 0.3, torsoX: 0.04, headX: -0.02, headY: -0.2, visY: 0.02, shRx: -1.48, shRz: 0.14, elRx: -0.18, shLx: -0.35, elLx: -1.0, legLx: -0.24, kneeLx: 0.32, legRx: 0.2, kneeRx: 0.26 }), pitch: -0.06 },
      { u: 0.42, p: pose({ torsoY: 0.32, torsoX: 0.02, headX: -0.02, headY: -0.22, visY: 0.03, shRx: -1.55, shRz: 0.1, elRx: -0.08, shLx: -0.38, elLx: -0.95, legLx: -0.26, kneeLx: 0.34, legRx: 0.2, kneeRx: 0.26 }), pitch: -0.04 },
      { u: 0.59, p: pose({ torsoY: 0.22, torsoX: -0.1, torsoZ: -0.04, visY: 0.04, visZ: -0.06, headX: -0.12, headY: -0.15, shRx: -1.75, shRz: 0.14, elRx: -0.4, shLx: -0.3, elLx: -1.05, legLx: -0.26, kneeLx: 0.34, legRx: 0.22, kneeRx: 0.28 }), pitch: -0.34 },
      { u: 0.72, p: pose({ torsoY: 0.18, torsoX: -0.16, torsoZ: -0.05, visY: 0.05, visZ: -0.09, headX: -0.16, shRx: -1.85, shRz: 0.16, elRx: -0.55, shLx: -0.3, elLx: -1.05, legLx: -0.28, kneeLx: 0.36, legRx: 0.22, kneeRx: 0.3 }), pitch: -0.42 },
      { u: 0.86, p: pose({ torsoY: 0.24, torsoX: 0.06, visY: 0, visZ: -0.02, shRx: -1.0, shRz: 0.25, elRx: -0.9, shLx: -0.3, elLx: -1.0, swordX: 0.8, swordZ: -0.15 }), pitch: -0.1 },
      { u: 1, p: pose({}) },
    ],
  },
  bazooka: {
    hitU: 1.0 / 1.65,
    keys: [
      { u: 0, p: pose({ torsoY: 0.16, torsoX: 0.12, shRx: -0.9, elRx: -1.2, shLx: -0.5, elLx: -0.95, swordX: 0.75, swordZ: 0.1 }), pitch: 0.05 },
      { u: 0.12, p: pose({ torsoY: 0.26, torsoX: 0.3, visY: -0.06, headX: 0.06, shRx: -1.2, elRx: -1.0, shLx: -1.0, elLx: -0.9, swordX: 0.5, swordZ: 0.12 }), pitch: 0.16 },
      { u: 0.24, p: pose({ torsoY: 0.34, torsoX: 0.16, torsoZ: 0.06, visY: -0.1, headX: 0.06, headY: -0.3, shRx: -1.5, shRz: 0.2, elRx: -1.05, shLx: -1.25, shLz: -0.35, elLx: -0.95, swordX: 0.3, swordZ: 0.15, swordY: 0.1, legLx: -0.5, kneeLx: 0.6, legRx: 0.36, kneeRx: 0.5 }), pitch: -0.04 },
      { u: 0.42, p: pose({ torsoY: 0.36, torsoX: 0.14, torsoZ: 0.06, visY: -0.11, headX: 0.05, headY: -0.3, shRx: -1.52, shRz: 0.2, elRx: -1.04, shLx: -1.27, shLz: -0.35, elLx: -0.94, swordX: 0.3, swordZ: 0.15, swordY: 0.1, legLx: -0.5, kneeLx: 0.6, legRx: 0.36, kneeRx: 0.5 }), pitch: -0.03 },
      { u: 0.58, p: pose({ torsoY: 0.36, torsoX: 0.2, torsoZ: 0.06, visY: -0.12, headX: 0.07, headY: -0.3, shRx: -1.54, shRz: 0.2, elRx: -1.02, shLx: -1.28, shLz: -0.35, elLx: -0.93, swordX: 0.3, swordZ: 0.15, swordY: 0.1, legLx: -0.54, kneeLx: 0.64, legRx: 0.38, kneeRx: 0.52 }), pitch: -0.05 },
      { u: 0.61, p: pose({ torsoY: 0.26, torsoX: -0.06, torsoZ: 0.02, visY: -0.08, visZ: -0.12, headX: -0.1, headY: -0.22, shRx: -1.62, shRz: 0.18, elRx: -1.0, shLx: -1.3, shLz: -0.32, elLx: -0.85, swordX: 0.2, swordZ: 0.15, swordY: 0.1, legLx: -0.46, kneeLx: 0.56, legRx: 0.34, kneeRx: 0.48 }), pitch: -0.3 },
      { u: 0.69, p: pose({ torsoY: 0.22, torsoX: -0.14, torsoZ: 0, visY: -0.06, visZ: -0.18, headX: -0.14, headY: -0.2, shRx: -1.66, shRz: 0.19, elRx: -0.95, shLx: -1.3, shLz: -0.3, elLx: -0.85, swordX: 0.15, swordZ: 0.15, swordY: 0.1, legLx: -0.44, kneeLx: 0.54, legRx: 0.34, kneeRx: 0.46 }), pitch: -0.4 },
      { u: 0.8, p: pose({ torsoY: 0.3, torsoX: 0.08, torsoZ: 0.04, visY: -0.09, visZ: -0.06, headX: 0.02, headY: -0.28, shRx: -1.5, shRz: 0.2, elRx: -1.04, shLx: -1.25, shLz: -0.35, elLx: -0.93, swordX: 0.3, swordZ: 0.15, swordY: 0.1, legLx: -0.5, kneeLx: 0.6, legRx: 0.36, kneeRx: 0.5 }), pitch: -0.16 },
      { u: 0.92, p: pose({ torsoY: 0.25, torsoX: 0.16, visY: -0.04, headX: 0.04, shRx: -0.95, elRx: -1.0, shLx: -0.6, elLx: -0.9, swordX: 0.7, swordZ: 0.12 }), pitch: 0.08 },
      { u: 1, p: pose({}) },
    ],
  },
};

// ── Leap choreography ────────────────────────────────────────────────────────
// Airborne is not a server state (a leap only lifts snap.y), so the rig blends these two
// poses by vertical velocity: a tucked rising knee at launch, a wide leaping-descent at the end.

const J_RISE = pose({
  visY: 0.03, visRotX: 0.12, visRotY: 0.1,
  torsoX: 0.34, torsoY: 0.3, torsoZ: 0.08, headX: -0.22, headY: -0.05,
  shLx: -1.85, shLz: -0.7, elLx: -0.55,
  shRx: 0.55, shRz: 0.95, elRx: -0.65,
  legLx: -1.3, legLz: -0.14, kneeLx: 1.8,
  legRx: 0.3, legRz: 0.16, kneeRx: 1.4,
  swordX: 1.15, swordY: 0.15, swordZ: -0.95,
});

const J_FALL = pose({
  visY: 0.02, visRotX: -0.06, visRotY: 0.05,
  torsoX: 0.2, torsoY: 0.2, headX: -0.1, headY: -0.12,
  shLx: -0.95, shLz: -1.0, elLx: -0.6,
  shRx: -0.75, shRz: 0.85, elRx: -0.8,
  legLx: -0.62, legLz: -0.1, kneeLx: 0.62,
  legRx: 0.42, legRz: 0.12, kneeRx: 0.55,
  swordX: 1.4, swordY: 0.25, swordZ: -0.6,
});

function blendPose(a: Pose, b: Pose, t: number, out: Pose) {
  for (const k of POSE_KEYS) out[k] = lerp(a[k], b[k], t);
}

function samplePose(keys: AttackKey[], u: number, out: Pose) {
  let a = keys[0], b = keys[keys.length - 1];
  if (u <= a.u) { b = a; }
  else if (u >= b.u) { a = b; }
  else {
    for (let i = 0; i < keys.length - 1; i++) {
      if (u >= keys[i].u && u <= keys[i + 1].u) { a = keys[i]; b = keys[i + 1]; break; }
    }
  }
  const span = b.u - a.u || 1;
  let t = clamp((u - a.u) / span, 0, 1);
  t = ease(t);
  for (const k of POSE_KEYS) out[k] = lerp(a.p[k], b.p[k], t);
}

/** Weapon-root pitch (guns) sampled on the same eased curve as the body keys. */
function samplePitch(keys: AttackKey[], u: number): number {
  let a = keys[0], b = keys[keys.length - 1];
  if (u <= a.u) { b = a; }
  else if (u >= b.u) { a = b; }
  else {
    for (let i = 0; i < keys.length - 1; i++) {
      if (u >= keys[i].u && u <= keys[i + 1].u) { a = keys[i]; b = keys[i + 1]; break; }
    }
  }
  const span = b.u - a.u || 1;
  const t = ease(clamp((u - a.u) / span, 0, 1));
  return lerp(a.pitch ?? 0, b.pitch ?? 0, t);
}

// ── Shared materials ─────────────────────────────────────────────────────────

interface Mats {
  cloth: THREE.MeshStandardMaterial;
  armor: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  skin: THREE.MeshStandardMaterial;
  steel: THREE.MeshStandardMaterial;
  dark: THREE.MeshStandardMaterial;
  glow: THREE.MeshBasicMaterial;
  straw: THREE.MeshStandardMaterial;
  strawShade: THREE.MeshStandardMaterial;
  wood: THREE.MeshStandardMaterial;
}

const matCache = new Map<string, Mats>();
function getMats(color: string): Mats {
  let m = matCache.get(color);
  if (m) return m;
  m = {
    // Slightly lifted values so the ronin read against the dark courtyard: slate gi, steel-blue
    // armour, a pale mask face and a warm straw kasa, with the fighter's colour on the trim.
    cloth: new THREE.MeshStandardMaterial({ color: 0x2f3750, roughness: 0.86, metalness: 0.05 }),
    armor: new THREE.MeshStandardMaterial({ color: 0x6c7ea6, roughness: 0.5, metalness: 0.2 }),
    accent: new THREE.MeshStandardMaterial({ color, roughness: 0.5, metalness: 0.3, emissive: new THREE.Color(color).multiplyScalar(0.16) }),
    skin: new THREE.MeshStandardMaterial({ color: 0xe4d3bd, roughness: 0.78 }),
    steel: new THREE.MeshStandardMaterial({ color: 0xd9e1f0, roughness: 0.18, metalness: 0.95, emissive: 0x131a26 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x151722, roughness: 0.7, metalness: 0.2 }),
    glow: new THREE.MeshBasicMaterial({ color, toneMapped: false }),
    straw: new THREE.MeshStandardMaterial({ color: 0x8a6d45, roughness: 0.95 }),
    strawShade: new THREE.MeshStandardMaterial({ color: 0x5c4832, roughness: 0.95 }), // underside of the kasa
    wood: new THREE.MeshStandardMaterial({ color: 0x211921, roughness: 0.7 }),
  };
  matCache.set(color, m);
  return m;
}

// Shared bright materials for the comedy trick weapons — deliberately toy-like next to the
// muted ronin armour, so a mallet or bazooka reads instantly across the courtyard.
interface TrickMats {
  pink: THREE.MeshStandardMaterial;
  yellow: THREE.MeshStandardMaterial;
  cyan: THREE.MeshStandardMaterial;
  gunSteel: THREE.MeshStandardMaterial;
  gunGold: THREE.MeshStandardMaterial;
  gunWood: THREE.MeshStandardMaterial;
  gunRed: THREE.MeshStandardMaterial;
  flagWhite: THREE.MeshStandardMaterial;
  olive: THREE.MeshStandardMaterial;
  rocketRed: THREE.MeshStandardMaterial;
  rocketGlow: THREE.MeshBasicMaterial;
  dark: THREE.MeshStandardMaterial;
  flag: THREE.MeshBasicMaterial;
}
let trickMats: TrickMats | null = null;
function getTrickMats(): TrickMats {
  if (trickMats) return trickMats;
  // Comic "BANG!" placard that springs out of the flintlock's hammer.
  const fc = document.createElement('canvas');
  fc.width = 128; fc.height = 96;
  const fx = fc.getContext('2d')!;
  fx.fillStyle = '#d92f2f';
  fx.fillRect(0, 0, 128, 96);
  fx.fillStyle = '#ffd23f';
  fx.beginPath();
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    const rr = i % 2 === 0 ? 46 : 27;
    const px = 64 + Math.cos(a) * rr, py = 48 + Math.sin(a) * rr * 0.78;
    if (i === 0) fx.moveTo(px, py); else fx.lineTo(px, py);
  }
  fx.closePath();
  fx.fill();
  fx.fillStyle = '#1a1010';
  fx.font = '900 32px "Arial Black", Impact, sans-serif';
  fx.textAlign = 'center';
  fx.textBaseline = 'middle';
  fx.fillText('BANG!', 64, 50);
  const flagTex = new THREE.CanvasTexture(fc);
  flagTex.colorSpace = THREE.SRGBColorSpace;
  flagTex.magFilter = THREE.NearestFilter;
  trickMats = {
    flag: new THREE.MeshBasicMaterial({ map: flagTex, toneMapped: false }),
    pink: new THREE.MeshStandardMaterial({ color: 0xff5fa2, roughness: 0.42, metalness: 0.2, emissive: 0x3a0c22 }),
    yellow: new THREE.MeshStandardMaterial({ color: 0xffd23f, roughness: 0.45, metalness: 0.2, emissive: 0x332604 }),
    cyan: new THREE.MeshStandardMaterial({ color: 0x4fd8e8, roughness: 0.35, metalness: 0.35, emissive: 0x06262c }),
    gunSteel: new THREE.MeshStandardMaterial({ color: 0xd2d9e8, roughness: 0.22, metalness: 0.92, emissive: 0x141b26 }),
    gunGold: new THREE.MeshStandardMaterial({ color: 0xf2b84b, roughness: 0.3, metalness: 0.8, emissive: 0x2a1c03 }),
    gunWood: new THREE.MeshStandardMaterial({ color: 0x6b3f2a, roughness: 0.75, metalness: 0.05 }),
    gunRed: new THREE.MeshStandardMaterial({ color: 0xe14b3b, roughness: 0.5, metalness: 0.2, emissive: 0x2c0906 }),
    flagWhite: new THREE.MeshStandardMaterial({ color: 0xf5f1e6, roughness: 0.8, metalness: 0, emissive: 0x2a2822 }),
    olive: new THREE.MeshStandardMaterial({ color: 0x5b6a43, roughness: 0.55, metalness: 0.45 }),
    rocketRed: new THREE.MeshStandardMaterial({ color: 0xe04b38, roughness: 0.4, metalness: 0.3, emissive: 0x2a0805 }),
    rocketGlow: new THREE.MeshBasicMaterial({ color: 0xffb066, toneMapped: false }),
    dark: new THREE.MeshStandardMaterial({ color: 0x14161c, roughness: 0.65, metalness: 0.35 }),
  };
  return trickMats;
}

function mesh(geo: THREE.BufferGeometry, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = false;
  return m;
}

/** A mesh scaled off a shared unit sphere / capsule: rounded joints, pads, boots and mitts. */
function blob(geo: THREE.BufferGeometry, mat: THREE.Material, sx: number, sy: number, sz: number, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0): THREE.Mesh {
  const m = mesh(geo, mat, x, y, z);
  m.scale.set(sx, sy, sz);
  m.rotation.set(rx, ry, rz);
  return m;
}

/** A lathe profile: points are (radius, height) with height ascending, so normals face outward. */
function lathe(pts: [number, number][], seg = 14): THREE.LatheGeometry {
  return new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), seg);
}

// Rounded, slightly cartoon proportions: a soft gi jacket, flared hakama skirt, ball joints,
// mitten hands and a wide kasa. Everything is a shared geometry so a full fighter is cheap.
const GEO = {
  gi: lathe([[0.2, -0.12], [0.225, 0.0], [0.24, 0.14], [0.275, 0.31], [0.262, 0.43], [0.19, 0.52], [0.09, 0.57]]),
  breastplate: lathe([[0.262, 0.19], [0.3, 0.3], [0.292, 0.4], [0.225, 0.49], [0.16, 0.535]]),
  skirt: lathe([[0.3, -0.17], [0.275, -0.085], [0.235, 0.0]]),
  obi: new THREE.CylinderGeometry(0.228, 0.248, 0.15, 14),
  neck: new THREE.CylinderGeometry(0.075, 0.092, 0.16, 10),
  head: new THREE.SphereGeometry(0.198, 18, 14),
  face: new THREE.SphereGeometry(1, 14, 10),
  eye: new THREE.SphereGeometry(1, 10, 8),
  brow: new THREE.CapsuleGeometry(0.018, 0.085, 3, 6),
  // kasa: gentle curved cone with a turned-down rim
  hat: lathe([[0.5, -0.012], [0.445, 0.016], [0.3, 0.086], [0.165, 0.148], [0.058, 0.184], [0.0, 0.19]], 18),
  hatUnder: new THREE.CircleGeometry(0.48, 18),
  hatBand: new THREE.TorusGeometry(0.185, 0.028, 6, 16),
  topKnot: new THREE.SphereGeometry(0.05, 8, 6),
  scarfRing: new THREE.TorusGeometry(0.15, 0.05, 8, 16),
  scarfTail: new THREE.CapsuleGeometry(0.042, 0.34, 3, 7),
  trim: new THREE.CapsuleGeometry(0.028, 0.24, 3, 6),
  thigh: new THREE.CapsuleGeometry(0.108, 0.24, 4, 10),
  shin: new THREE.CapsuleGeometry(0.088, 0.24, 4, 8),
  greave: new THREE.CylinderGeometry(0.102, 0.09, 0.24, 10),
  foot: new THREE.CapsuleGeometry(0.062, 0.17, 4, 8),
  upperArm: new THREE.CapsuleGeometry(0.078, 0.19, 4, 8),
  forearm: new THREE.CapsuleGeometry(0.07, 0.17, 4, 8),
  bracer: new THREE.CylinderGeometry(0.086, 0.076, 0.17, 10),
  blade: new THREE.BoxGeometry(0.045, 1.06, 0.016),
  bladeEdge: new THREE.BoxGeometry(0.018, 1.06, 0.022),
  guard: new THREE.CylinderGeometry(0.085, 0.085, 0.022, 12),
  grip: new THREE.CylinderGeometry(0.026, 0.03, 0.3, 8),
  pommel: new THREE.SphereGeometry(0.038, 8, 6),
};
// unit shapes for blob()
const BALL = new THREE.SphereGeometry(1, 12, 9);
const JOINT = new THREE.SphereGeometry(1, 8, 6);

export class FighterRig {
  group = new THREE.Group();
  private visual = new THREE.Group();
  private torso = new THREE.Group();
  private head = new THREE.Group();
  private shL = new THREE.Group(); private elL = new THREE.Group(); private handL = new THREE.Group();
  private shR = new THREE.Group(); private elR = new THREE.Group(); private handR = new THREE.Group();
  private legL = new THREE.Group(); private kneeL = new THREE.Group();
  private legR = new THREE.Group(); private kneeR = new THREE.Group();
  private swordPivot = new THREE.Group();
  private trickRoot = new THREE.Group();
  // procedural body sits inside `visual` so the voxel model can replace it without hiding trick weapons
  private proc!: THREE.Group;
  /** Voxel samurai rig once the asset is mounted (public so the potato tier can swap its material). */
  vox: VoxelRig | null = null;
  /** Potato tier: mount the voxel rig with the unlit material. */
  private unlit: boolean;
  private voxPending = false;
  /** Action identity of the clip currently playing on the voxel rig (state + attack variant). */
  private voxKey = '';
  /** State clock from the previous snapshot (not the extrapolated one) for restart detection. */
  private voxSnapSt = -1;
  /** Rig-clock time when the sprint loop condition was last true (hysteresis against speed-estimate dips). */
  private sprintHoldT = -10;
  private lite: boolean;
  private disposed = false;
  private trickMallet = new THREE.Group();
  private trickPistol = new THREE.Group();
  private trickBazooka = new THREE.Group();
  // secondary-motion pieces: scarf tails, blinking eyes, landing squash
  private scarfA!: THREE.Group;
  private scarfB!: THREE.Group;
  private eyeL!: THREE.Mesh;
  private eyeR!: THREE.Mesh;
  private eyeOpen = 1;
  private readonly blinkSeed = Math.random() * 2.5;
  private mats: Mats;
  private accentColor: string;

  readOnly = false;
  private cur: Pose = { ...BASE };
  private target: Pose = { ...BASE };
  private attackPose: Pose = { ...BASE };
  private curPitch = 0;
  private targetPitch = 0;
  private walkPhase = 0;
  /** Increments on every half stride so the game layer can time footfall dust. */
  strideCount = 0;
  private prevX: number | null = null;
  private prevZ: number | null = null;
  private prevSnapAt = 0;
  /** Local (render) time of the previous update call — the clock the speed estimate must use. */
  private prevLocalNow = 0;
  private spdDx = 0;
  private spdDz = 0;
  private spdT = 0;
  private prevY: number | null = null;
  private vyEst = 0;
  private wasAir = false;
  private landT = 1;
  /** Smoothed world speed of this entity (m/s), used to pick locomotion clips. */
  moveSpeed = 0;
  /** Smoothed world velocity (m/s) of this entity, used to tell forward / backward / sideways guard steps apart. */
  private moveVx = 0;
  private moveVz = 0;
  // dodge direction in the character's own frame (m/s): +lateral = slide toward local +X, -forward = backstep
  private dodgeLat = 0;
  private dodgeFwd = 0;
  private lastState = 'idle';
  private stateTime = 0;
  private flash = 0;
  /** Seconds left of the deflect (K_Parry) reaction clip, and a counter so every deflect restarts it. */
  private parryT = 0;
  private parrySeq = 0;
  /** Seconds left of the ordinary-block recoil clip (K_Block), and a counter so every block restarts it. */
  private blockT = 0;
  private blockSeq = 0;
  /** Clip currently playing on the voxel mixer (drives crossfade length between clip families). */
  private voxName = '';
  private tmp = new THREE.Vector3();
  private tmpQ = new THREE.Quaternion();
  private tmpQ2 = new THREE.Quaternion();
  private baseFov = 1;

  // sword trail history lives in effects; rig exposes blade endpoints
  bladeBase = new THREE.Vector3();
  bladeTip = new THREE.Vector3();

  constructor(color: string, lite = false, unlit = false) {
    this.accentColor = color;
    this.lite = lite;
    this.unlit = unlit && lite;
    this.mats = getMats(color);
    this.group.add(this.visual);
    this.build();
    this.initVoxel();
  }

  /** Swap the procedural ronin for the rigged voxel samurai once the bundled model arrives. */
  private initVoxel() {
    if (this.voxPending || this.vox) return;
    // already cached (preloaded at boot or from an earlier fighter): mount synchronously so the
    // procedural stand-in is hidden before the first rendered frame — no old-model flash on spawn
    const cached = peekVoxelSamurai();
    if (cached) { this.mountVoxel(cached); return; }
    this.voxPending = true;
    void loadVoxelSamurai().then((asset) => {
      this.voxPending = false;
      if (asset && !this.disposed && !this.vox) this.mountVoxel(asset);
    });
  }

  private mountVoxel(asset: VoxelAsset) {
    this.vox = new VoxelRig(asset, this.accentColor, this.lite);
    this.vox.setUnlit(this.unlit);
    this.vox.setFlash(this.flash > 0 ? Math.min(1, this.flash) : 0);
    this.visual.add(this.vox.pivot);
    this.proc.visible = false;
    this.voxKey = '';
    this.voxSnapSt = -1;
  }

  /** Server windows of the five light attacks (ATTACKS.light dur); the authored K_Light clips keep
   *  their own lengths and are warped onto these, so contact still lands on the hit frame. */
  private static readonly LIGHT_CLIP = [0.62, 0.594, 0.756, 0.729, 0.999];
  /** Reaction clip lengths (seconds) the hit stagers below are warped against. */
  private static readonly HIT_CLIP = 0.32;
  private static readonly HITHEAVY_CLIP = 0.52;
  private static readonly DEFLECT_STAGGER_CLIP = 0.70;
  private static readonly GUARD_STAGGER_CLIP = 0.42;

  /**
   * Drive the voxel model's clips and pivot from the rig's current state. Every pose — stance,
   * locomotion, the katana string, deflect, hit reactions, dodge, deathblow — is an authored clip
   * (see voxelClips.ts); only the bundled sidearm tricks layer a torso twist on top of a GLB clip.
   */
  private updateVoxel(snap: PlayerSnap, st: number, sd: number, time: number, dt: number, isGuard: boolean, sprinting: boolean) {
    const vox = this.vox!;
    const state = snap.state;
    const trickWp = state === 'attack' && snap.kind === 'side' && snap.wp && snap.wp !== 'sword' ? snap.wp : null;
    const safeSd = Math.max(0.2, sd);
    const u = sd > 0 ? clamp(st / sd, 0, 1) : 0;
    const kind = snap.kind as string;
    // neutral stance: guard hold (blade raised) only while actually guarding, else the relaxed katana-low idle
    let name = isGuard ? 'K_Guard' : 'K_Idle';
    let once = false;
    let restart = false;
    let timeScale = 1;
    // torso twist layered over the bundled sidearm clips (the authored katana clips carry their own)
    let twist = 0;

    if (state === 'dead') {
      name = 'K_Death'; once = true; timeScale = clamp(1.6 / Math.max(0.5, sd), 0.9, 2.4);
    } else if (state === 'deathblow') {
      name = 'K_Deathblow'; once = true; timeScale = clamp(0.95 / safeSd, 0.7, 2.2);
    } else if (state === 'resurrect') {
      name = 'K_Resurrect'; once = true; timeScale = clamp(1.3 / safeSd, 0.55, 2.0);
    } else if (state === 'mikiri') {
      // Mikiri Counter: real Sekiro clip a200_511800 (K_Mikiri). Its stomp contact sits at 0.22 s
      // into the 1.38 s clip — the same instant as the server's MIKIRI_HIT — so the clip is simply
      // time-warped onto the 1.3 s server window and the foot lands on the blade.
      name = 'K_Mikiri'; once = true; timeScale = clamp(1.38 / safeSd, 0.6, 2.2);
    } else if (state === 'attack') {
      if (trickWp === 'mallet') {
        // overhead smash on the slash clip; contact (clip t≈0.96 s of 1.92 s) lands on the hit frame 0.55
        name = 'Sword_Attack'; once = true; timeScale = 0.96 / (0.55 * safeSd);
        twist = swingTwist(u, 0.55, -0.55, 0.55);
      } else if (trickWp) {
        // guns: a sharp thrust on the punch clip (contact ≈ 0.5 s), barrel following the aim pitch
        name = 'Punch_Jab'; once = true;
        timeScale = 0.5 / ((trickWp === 'bazooka' ? 1.0 : 0.6) * safeSd);
        twist = trickWp === 'bazooka' ? swingTwist(u, 0.6, -0.3, 0.25) : swingTwist(u, 0.36, 0.14, -0.22);
      } else if (kind === 'aerial') {
        name = 'K_Aerial'; once = true; timeScale = clamp(0.56 / safeSd, 0.55, 2.2);
      } else if (kind === 'heavy') {
        name = 'K_Heavy'; once = true; timeScale = clamp(0.84 / safeSd, 0.6, 2.2);
      } else if (kind === 'thrust') {
        name = 'K_Thrust'; once = true; timeScale = clamp(0.62 / safeSd, 0.6, 2.2);
      } else if (kind === 'art') {
        // the spin clip is 1.50 s long (full 360 pivot); warp it to the server window so the
        // slash (clip t = 0.485 s) lands on the server's art hit frame (0.22 of 0.68)
        name = 'K_Art'; once = true; timeScale = clamp(1.50 / safeSd, 0.6, 2.4);
      } else if (kind === 'perilous') {
        // perilous variants reuse attack clips over a longer server window; the timeScale is chosen
        // so the blade's contact instant of each clip lands on that variant's server hit frame
        // (sweep / grab hit at 0.36 / 0.40 of the window, perilous thrust at 0.42)
        const peril = snap.peril ?? 'thrust';
        if (peril === 'sweep') { name = 'K_Light5'; once = true; timeScale = clamp(0.28 / (0.36 * safeSd), 0.6, 2.2); }
        else if (peril === 'grab') { name = 'K_Thrust'; once = true; timeScale = clamp(0.24 / (0.40 * safeSd), 0.6, 2.2); }
        else { name = 'K_Thrust'; once = true; timeScale = clamp(0.24 / (0.42 * safeSd), 0.6, 2.2); }
      } else {
        // five-hit light string: each step is its own clip, timed so contact lands on the server hit frame
        const step = clamp(Math.round(snap.step), 0, 4);
        name = 'K_Light' + (step + 1); once = true;
        timeScale = clamp(FighterRig.LIGHT_CLIP[step] / safeSd, 0.6, 2.2);
      }
    } else if (state === 'broken') {
      name = 'K_Broken';
    } else if (state === 'hit') {
      // the server tags each stagger: a clean cut (light flinch), a heavy blow (drop to one knee),
      // the recoil of being deflected (blade flung wide), or a heavy blow merely blocked (guard
      // driven into the chest). Older snapshots without hk fall back to the clip length heuristic.
      const hk = snap.hk ?? (sd > 0.42 ? 'heavy' : 'light');
      if (hk === 'deflect') {
        name = 'K_Deflected'; once = true;
        timeScale = clamp(FighterRig.DEFLECT_STAGGER_CLIP / Math.max(0.2, sd), 0.7, 1.6);
      } else if (hk === 'guard') {
        name = 'K_BlockHeavy'; once = true;
        timeScale = clamp(FighterRig.GUARD_STAGGER_CLIP / Math.max(0.18, sd), 0.7, 1.6);
      } else if (hk === 'heavy') {
        name = 'K_HitHeavy'; once = true;
        timeScale = clamp(FighterRig.HITHEAVY_CLIP / Math.max(0.18, sd), 0.7, 1.6);
      } else {
        name = 'K_Hit'; once = true;
        timeScale = clamp(FighterRig.HIT_CLIP / Math.max(0.18, sd), 0.7, 1.6);
      }
    } else if (state === 'dodge') {
      // step dodges: forward roll, backstep, and left/right steps. The variant follows the direction
      // of the slide in the character's own frame (+lateral = local +X = toward the left).
      once = true;
      if (this.dodgeLat > 0.45) name = 'K_DodgeL';
      else if (this.dodgeLat < -0.45) name = 'K_DodgeR';
      else if (this.dodgeFwd < -0.5) name = 'K_DodgeB';
      else name = 'K_Dodge';
      // the 0.42 s dodge clip spread over the server's dodge window
      timeScale = clamp(0.42 / safeSd, 0.7, 1.9);
    } else if (state === 'heal') {
      name = 'K_Heal'; timeScale = clamp(1.0 / safeSd, 0.6, 2.0);
    } else if (this.parryT > 0 && state === 'idle') {
      // just deflected a blow: the deflect clip (K_Parry) plays once from the top, then the rig
      // falls back to guard / idle / locomotion. Works standing, guarding or walking.
      // (parryT is counted down in update() on the rig clock.)
      name = 'K_Parry'; once = true; timeScale = 1;
    } else if (this.blockT > 0 && state === 'idle' && snap.y <= 0.05 && this.landT >= 0.26) {
      // ordinary block: a blocked cut rocks the guard for a beat (K_Block) without the server
      // interrupting the fighter (state stays idle) — it overrides idle / guard-walk for 0.30 s,
      // while airborne, landing and the parry clip (clause above) keep precedence.
      name = 'K_Block'; once = true; timeScale = 1;
    } else if (snap.y > 0.05) {
      // rising: kick off (one-shot, holds the tuck); falling: loop the air tuck
      if (this.vyEst > 0.6) { name = 'K_Jump'; once = true; timeScale = 1.15; }
      else name = 'K_Air';
    } else if (this.landT < 0.26 && (state === 'idle' || state === 'heal')) {
      name = 'K_Land'; once = true;
    } else if (this.moveSpeed > 0.55) {
      // separate gaits: guard walk (guard held), jog, and the full sprint loop. The snapshot
      // carries the server's sprint flag (Shift held / bot chasing), so no speed guessing.
      const v = this.moveSpeed;
      // Sprint hysteresis: the 0.1 s snapshot speed estimate can dip for a frame right as sprinting
      // starts (or on a jittery snapshot). While Shift is held or the server still flags sprint,
      // keep the sprint loop for a short grace period instead of flickering to the walk clip.
      const sprintOn = snap.sprint === 1 || sprinting;
      const rawSprint = v > 3.4 && sprintOn;
      if (rawSprint) this.sprintHoldT = time;
      const isSprint = rawSprint || (sprintOn && time - this.sprintHoldT < 0.28);
      if (isGuard) {
        // Guard held: shuffle in the direction of travel. Velocity in the character's own frame —
        // forward = (sin yaw, cos yaw), local +X (the character's left) = (cos yaw, -sin yaw).
        // Sideways wins when the lateral part clearly outweighs the forward part; otherwise the step
        // reads as forward guard walk, or backward when it is heading behind the guard.
        const cy = Math.cos(snap.yaw), sy = Math.sin(snap.yaw);
        const fwd = this.moveVx * sy + this.moveVz * cy;
        const lat = this.moveVx * cy - this.moveVz * sy;
        if (Math.abs(lat) > Math.abs(fwd) + 0.4) name = lat > 0 ? 'K_GuardWalkL' : 'K_GuardWalkR';
        else if (fwd < -0.35) name = 'K_GuardWalkB';
        else name = 'K_GuardWalk';
        timeScale = clamp(v / 2.9, 0.65, 1.5);
      }
      else if (isSprint) { name = 'K_Sprint'; timeScale = clamp(v / 9.4, 0.65, 1.35); }
      else if (v > 3.4) { name = 'K_Run'; timeScale = clamp(v / 5.6, 0.6, 1.4); }
      else { name = 'K_Walk'; timeScale = clamp(v / 2.8, 0.7, 1.25); }
    }
    // A one-shot clip restarts when a different action starts (state / combo step / variant
    // changed) or when the authoritative state clock jumps back to the start (same move re-triggered,
    // e.g. hit-stun refreshed). The extrapolated clock keeps rising between snapshots, so it must
    // never be compared against the snapshot clock — that restarted every swing a frame later.
    const key = name + '|' + state + '|' + kind + '|' + Math.round(snap.step) + '|' + (snap.wp ?? '') + '|' + (snap.peril ?? '') + '|' + (snap.hk ?? '') + '|' + this.parrySeq + '|' + this.blockSeq;
    if (once) {
      if (key !== this.voxKey || snap.st < this.voxSnapSt - 1e-3) restart = true;
    }
    this.voxKey = key;
    this.voxSnapSt = snap.st;
    // Crossfade length: longer blends between the stance / locomotion / guard families so walking into a
    // block or a swing (and out of one) eases over instead of snapping; strikes and deflects keep a
    // shorter blend so their wind-up still reads crisply.
    const prevName = this.voxName;
    this.voxName = name;
    const toAction = once && (state === 'attack' || state === 'hit' || state === 'deathblow' || state === 'mikiri' || name === 'K_Parry' || name === 'K_Land' || name === 'K_Block' || name === 'K_BlockHeavy');
    const fromAction = prevName.startsWith('K_Light') || prevName === 'K_Heavy' || prevName === 'K_Thrust' || prevName === 'K_Art' || prevName === 'K_Aerial' || prevName === 'K_Mikiri' || prevName === 'K_Parry' || prevName === 'K_Block' || prevName === 'K_BlockHeavy' || prevName === 'K_Deflected';
    const fade = name === prevName || prevName === '' ? 0.07 : toAction ? 0.085 : fromAction ? 0.13 : 0.15;
    vox.play(name, { once, restart, timeScale, fade });
    vox.setTwist(twist);
    vox.update(dt);

    // pivot: identity. Every step dodge, sprint and other motion is baked into the clips
    // themselves — no hand-rolled somersaults or hops layered on top.
    const pv = vox.pivot;
    pv.position.y = vox.height;
    pv.rotation.set(0, 0, 0);
  }
  private build() {
    const M = this.mats;
    const proc = (this.proc = new THREE.Group());
    this.visual.add(proc);
    const visual = proc;

    // ── hips, hakama skirt and obi ──
    visual.add(blob(BALL, M.cloth, 0.25, 0.18, 0.2, 0, 0.97, 0));
    const skirt = mesh(GEO.skirt, M.cloth, 0, 1.04, 0);
    skirt.scale.z = 0.78; visual.add(skirt);
    const obi = mesh(GEO.obi, M.accent, 0, 1.085, 0);
    obi.scale.z = 0.78; visual.add(obi);
    visual.add(blob(BALL, M.accent, 0.13, 0.095, 0.085, 0, 1.09, -0.205)); // obi knot at the small of the back

    // ── legs ──
    // character right = −X (the rig faces +Z), so the sword arm mount lives at x = −0.37
    for (const [leg, knee, side] of [[this.legL, this.kneeL, 1], [this.legR, this.kneeR, -1]] as const) {
      leg.position.set(0.15 * side, 0.92, 0);
      leg.add(mesh(GEO.thigh, M.cloth, 0, -0.22, 0));
      knee.position.set(0, -0.44, 0);
      knee.add(blob(BALL, M.armor, 0.112, 0.105, 0.118, 0, 0, 0.03)); // round knee cap
      knee.add(mesh(GEO.shin, M.cloth, 0, -0.2, 0));
      knee.add(mesh(GEO.greave, M.armor, 0, -0.19, 0.012));
      knee.add(blob(JOINT, M.accent, 0.108, 0.03, 0.108, 0, -0.075, 0.008)); // shin tie
      knee.add(blob(GEO.foot, M.dark, 1, 1, 1, 0, -0.447, 0.07, Math.PI / 2, 0, 0)); // rounded tabi boot
      leg.add(knee);
      visual.add(leg);
    }

    // ── torso ──
    this.torso.position.set(0, 1.04, 0);
    visual.add(this.torso);
    const gi = mesh(GEO.gi, M.cloth, 0, 0, 0); gi.scale.z = 0.74; this.torso.add(gi);
    const plate = mesh(GEO.breastplate, M.armor, 0, 0, 0); plate.scale.z = 0.78; this.torso.add(plate);
    // kimono lapels in the fighter's colour, crossing at the throat
    for (const s of [-1, 1]) {
      const trim = mesh(GEO.trim, M.accent, s * 0.105, 0.43, 0.2);
      trim.rotation.z = s * 0.42;
      this.torso.add(trim);
    }
    // scarf ring where the neck meets the shoulders
    const scarf = mesh(GEO.scarfRing, M.accent, 0, 0.55, 0);
    scarf.rotation.x = Math.PI / 2; scarf.scale.set(1, 0.86, 1.3); this.torso.add(scarf);
    // two scarf tails streaming off the back of the neck (animated in animateExtras)
    this.scarfA = new THREE.Group();
    this.scarfA.position.set(0.07, 0.56, -0.11);
    this.scarfA.add(mesh(GEO.scarfTail, M.accent, 0.04, 0.21, 0));
    this.scarfB = new THREE.Group();
    this.scarfB.position.set(-0.07, 0.55, -0.11);
    const tailB = mesh(GEO.scarfTail, M.accent, -0.04, 0.17, 0);
    tailB.scale.set(0.9, 0.82, 0.9);
    this.scarfB.add(tailB);
    this.torso.add(this.scarfA, this.scarfB);

    // ── head ──
    this.head.position.set(0, 0.62, 0.02);
    this.torso.add(this.head);
    this.head.add(mesh(GEO.neck, M.cloth, 0, -0.04, 0));
    this.head.add(mesh(GEO.head, M.dark, 0, 0.14, 0)); // cloth-wrapped hood
    this.head.add(blob(GEO.face, M.skin, 0.17, 0.16, 0.15, 0, 0.125, 0.075)); // pale mask face
    // big paper-lantern eyes — they blink and go wide with the state (base scale lives in animateExtras)
    this.eyeL = blob(GEO.eye, M.glow, 0.05, 0.066, 0.03, -0.075, 0.145, 0.188); this.head.add(this.eyeL);
    this.eyeR = blob(GEO.eye, M.glow, 0.05, 0.066, 0.03, 0.075, 0.145, 0.188); this.head.add(this.eyeR);
    // slanted brows: permanently unimpressed
    const browL = mesh(GEO.brow, M.dark, -0.08, 0.224, 0.186); browL.rotation.z = -0.36; this.head.add(browL);
    const browR = mesh(GEO.brow, M.dark, 0.08, 0.224, 0.186); browR.rotation.z = 0.36; this.head.add(browR);
    // kasa: curved straw hat with a dark underside and a coloured crown band
    this.head.add(mesh(GEO.hat, M.straw, 0, 0.34, -0.005));
    const under = mesh(GEO.hatUnder, M.strawShade, 0, 0.346, -0.005);
    under.rotation.x = Math.PI / 2; under.castShadow = false; this.head.add(under);
    const band = mesh(GEO.hatBand, M.accent, 0, 0.477, -0.005);
    band.rotation.x = Math.PI / 2; this.head.add(band);
    this.head.add(mesh(GEO.topKnot, M.accent, 0, 0.543, -0.005));

    // ── arms ──
    // off-hand (+X side, the character's left)
    this.shL.position.set(0.37, 0.48, 0);
    this.torso.add(this.shL);
    this.shL.add(blob(BALL, M.armor, 0.15, 0.13, 0.165, 0.035, 0.04, 0)); // round shoulder pad
    this.shL.add(mesh(GEO.upperArm, M.cloth, 0, -0.165, 0));
    this.shL.add(blob(JOINT, M.accent, 0.088, 0.045, 0.088, 0, -0.075, 0)); // arm band
    this.elL.position.set(0, -0.33, 0);
    this.shL.add(this.elL);
    this.elL.add(blob(JOINT, M.cloth, 0.078, 0.078, 0.078, 0, 0, 0));
    this.elL.add(mesh(GEO.forearm, M.cloth, 0, -0.16, 0));
    this.elL.add(mesh(GEO.bracer, M.armor, 0, -0.18, 0));
    this.handL.position.set(0, -0.32, 0);
    this.elL.add(this.handL);
    this.handL.add(blob(BALL, M.dark, 0.085, 0.08, 0.09, 0, 0, 0)); // mitten fist

    // right (sword arm, −X side — the character's true right)
    this.shR.position.set(-0.37, 0.48, 0);
    this.torso.add(this.shR);
    this.shR.add(blob(BALL, M.armor, 0.165, 0.14, 0.175, -0.035, 0.045, 0));
    this.shR.add(blob(BALL, M.accent, 0.19, 0.055, 0.2, -0.05, 0.11, -0.01)); // layered pauldron crest
    this.shR.add(mesh(GEO.upperArm, M.cloth, 0, -0.165, 0));
    this.elR.position.set(0, -0.33, 0);
    this.shR.add(this.elR);
    this.elR.add(blob(JOINT, M.cloth, 0.078, 0.078, 0.078, 0, 0, 0));
    this.elR.add(mesh(GEO.forearm, M.cloth, 0, -0.16, 0));
    this.elR.add(mesh(GEO.bracer, M.armor, 0, -0.18, 0));
    this.handR.position.set(0, -0.32, 0);
    this.elR.add(this.handR);
    this.handR.add(blob(BALL, M.dark, 0.085, 0.08, 0.09, 0, 0, 0));

    // ── sword ──
    const sword = new THREE.Group();
    // grip sits around origin, blade extends +Y
    sword.add(mesh(GEO.grip, M.wood, 0, -0.02, 0));
    sword.add(mesh(GEO.pommel, M.accent, 0, -0.19, 0));
    const guard = mesh(GEO.guard, M.accent, 0, 0.14, 0); sword.add(guard);
    const blade = mesh(GEO.blade, M.steel, 0, 0.69, 0); sword.add(blade);
    const edge = mesh(GEO.bladeEdge, new THREE.MeshBasicMaterial({ color: new THREE.Color(this.accentColor).lerp(new THREE.Color(0xffffff), 0.45), toneMapped: false }), 0.026, 0.69, 0.012);
    edge.castShadow = false; sword.add(edge);
    const tip = mesh(new THREE.ConeGeometry(0.032, 0.16, 4), M.steel, 0, 1.3, 0); tip.rotation.y = Math.PI / 4; sword.add(tip);

    this.swordPivot = sword;
    visual.add(sword);
    this.swordPivot.position.set(0.45, 1.1, 0.35);

    // ── trick weapons (hidden until a heavy draw pulls one instead of the katana) ──
    const TM = getTrickMats();

    // Squeaky toy mallet — built like the sword: grip near origin, handle along +Y.
    this.trickMallet.add(mesh(new THREE.CylinderGeometry(0.045, 0.052, 0.92, 10), TM.pink, 0, 0.38, 0));
    this.trickMallet.add(mesh(new THREE.SphereGeometry(0.07, 10, 8), TM.cyan, 0, -0.11, 0)); // squeaker bulb
    const mHead = mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.5, 16), TM.yellow, 0, 0.98, 0);
    mHead.rotation.z = Math.PI / 2; this.trickMallet.add(mHead);
    for (const sx of [-1, 1]) {
      const cap = mesh(new THREE.CylinderGeometry(0.255, 0.255, 0.07, 16), TM.cyan, sx * 0.285, 0.98, 0);
      cap.rotation.z = Math.PI / 2; this.trickMallet.add(cap);
      const stripe = mesh(new THREE.CylinderGeometry(0.246, 0.246, 0.06, 16), TM.pink, sx * 0.105, 0.98, 0);
      stripe.rotation.z = Math.PI / 2; this.trickMallet.add(stripe);
    }
    this.trickMallet.add(mesh(new THREE.ConeGeometry(0.055, 0.14, 10), TM.cyan, 0.1, 1.28, 0)); // squeaker horn

    // Flintlock pop-gun — barrel along +Z, grip near origin, a "BANG!" placard on a pole.
    this.trickPistol.add(mesh(new THREE.BoxGeometry(0.09, 0.13, 0.36), TM.gunSteel, 0, 0.06, 0.14));
    const barrel = mesh(new THREE.CylinderGeometry(0.04, 0.046, 0.28, 10), TM.gunSteel, 0, 0.08, 0.43);
    barrel.rotation.x = Math.PI / 2; this.trickPistol.add(barrel);
    this.trickPistol.add(mesh(new THREE.TorusGeometry(0.064, 0.022, 8, 14), TM.gunGold, 0, 0.08, 0.575));
    const grip = mesh(new THREE.BoxGeometry(0.085, 0.25, 0.11), TM.gunWood, 0, -0.11, -0.03);
    grip.rotation.x = -0.28; this.trickPistol.add(grip);
    const hammer = mesh(new THREE.BoxGeometry(0.035, 0.1, 0.06), TM.gunGold, 0, 0.17, -0.05);
    hammer.rotation.x = -0.5; this.trickPistol.add(hammer);
    const trigger = mesh(new THREE.TorusGeometry(0.045, 0.012, 6, 10), TM.gunGold, 0, -0.02, 0.05);
    trigger.rotation.y = Math.PI / 2; this.trickPistol.add(trigger);
    this.trickPistol.add(mesh(new THREE.BoxGeometry(0.03, 0.035, 0.04), TM.gunRed, 0, 0.14, 0.31)); // front sight
    this.trickPistol.add(mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.72, 6), TM.gunSteel, 0.1, 0.4, -0.08));
    const flag = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.24, 0.4), [TM.flag, TM.flag, TM.gunRed, TM.gunRed, TM.gunRed, TM.gunRed]);
    flag.position.set(0.1, 0.66, 0.1); flag.castShadow = false; this.trickPistol.add(flag);

    // Bazooka — tube above the grip (grip is at the origin), everything pointing +Z.
    const tube = mesh(new THREE.CylinderGeometry(0.17, 0.17, 1.5, 14), TM.olive, 0, 0.24, 0.32);
    tube.rotation.x = Math.PI / 2; this.trickBazooka.add(tube);
    for (const [fz, flen] of [[-0.52, 0.16], [1.08, 0.14]] as const) {
      const flare = mesh(new THREE.CylinderGeometry(0.215, 0.215, flen, 14), TM.rocketRed, 0, 0.24, fz);
      flare.rotation.x = Math.PI / 2; this.trickBazooka.add(flare);
    }
    for (const bz of [0.02, 0.6]) {
      const band = mesh(new THREE.CylinderGeometry(0.178, 0.178, 0.07, 14), TM.gunGold, 0, 0.24, bz);
      band.rotation.x = Math.PI / 2; this.trickBazooka.add(band);
    }
    const exhaust = mesh(new THREE.CylinderGeometry(0.135, 0.135, 0.03, 14), TM.rocketGlow, 0, 0.24, -0.61);
    exhaust.rotation.x = Math.PI / 2; exhaust.castShadow = false; this.trickBazooka.add(exhaust);
    const warBody = mesh(new THREE.CylinderGeometry(0.105, 0.105, 0.3, 12), TM.gunSteel, 0, 0.24, 1.2);
    warBody.rotation.x = Math.PI / 2; this.trickBazooka.add(warBody);
    const warHead = mesh(new THREE.ConeGeometry(0.12, 0.34, 12), TM.rocketRed, 0, 0.24, 1.5);
    warHead.rotation.x = Math.PI / 2; this.trickBazooka.add(warHead);
    this.trickBazooka.add(mesh(new THREE.BoxGeometry(0.07, 0.2, 0.1), TM.dark, 0, -0.01, 0.04)); // rear grip
    this.trickBazooka.add(mesh(new THREE.BoxGeometry(0.055, 0.18, 0.08), TM.dark, 0, 0.0, 0.52)); // off-hand grip
    this.trickBazooka.add(mesh(new THREE.BoxGeometry(0.05, 0.11, 0.14), TM.dark, 0, 0.46, 0.34)); // sight

    this.trickRoot.add(this.trickMallet, this.trickPistol, this.trickBazooka);
    this.trickRoot.visible = false;
    this.visual.add(this.trickRoot);
  }

  /** Mark the local player (small visual differences intentionally minimal). */
  setLocal(local: boolean) {
    this.readOnly = local;
  }

  setFlash(amount: number) {
    this.flash = Math.max(this.flash, amount);
  }

  /** Potato tier switch: unlit voxel material (no-op for the procedural fallback). */
  setUnlit(on: boolean) {
    this.unlit = on && this.lite;
    this.vox?.setUnlit(this.unlit);
  }

  triggerParryFlash() {
    this.flash = Math.max(this.flash, 0.55);
    // play the deflect clip (K_Parry, 0.36 s) once from the top
    this.parryT = 0.36;
    this.parrySeq++;
  }

  /** Ordinary block of a light blow: rock the guard (K_Block, 0.30 s) once from the top. */
  triggerBlock() {
    this.blockT = 0.30;
    this.blockSeq++;
  }

  private applyPose(p: Pose) {
    const v = this.proc;
    const mx = (k: keyof Pose) => (MIRROR_KEY[k] ? -p[k] : p[k]);
    v.position.set(mx('visX'), p.visY, p.visZ);
    v.rotation.set(p.visRotX, mx('visRotY'), 0);
    this.torso.rotation.set(p.torsoX, mx('torsoY'), mx('torsoZ'));
    this.head.rotation.set(p.headX, mx('headY'), 0);
    this.shL.rotation.set(p.shLx, mx('shLy'), mx('shLz'));
    this.elL.rotation.x = p.elLx;
    this.shR.rotation.set(p.shRx, mx('shRy'), mx('shRz'));
    this.elR.rotation.x = p.elRx;
    this.legL.rotation.set(p.legLx, 0, mx('legLz'));
    this.kneeL.rotation.x = p.kneeLx;
    this.legR.rotation.set(p.legRx, 0, mx('legRz'));
    this.kneeR.rotation.x = p.kneeRx;
    this.swordPivot.rotation.set(p.swordX, mx('swordY'), mx('swordZ'));
  }

  /**
   * Secondary motion layered on top of the keyed pose: scarf tails that hang and ripple (and
   * stream out at a run), paper-lantern eyes that blink and go wide with the state, and a
   * little squash on the landing frame. None of this touches the snapshot — it is pure dressing.
   */
  private animateExtras(time: number, dt: number, state: string, guarding: boolean, sprinting: boolean) {
    const speed = clamp(this.moveSpeed / 6, 0, 1.4);
    // tails are children of the torso, pivot at the back of the scarf; rotation.x = −2.05 points
    // them down-and-back, and a smaller angle lets them stream out behind at speed
    const hang = 2.05 - speed * 0.55 - (sprinting ? 0.22 : 0) + (state === 'hit' ? 0.4 : 0);
    const flutter = 1 + speed * 0.9;
    this.scarfA.rotation.set(
      -hang + (Math.sin(time * 2.3 + this.blinkSeed) * 0.1 + Math.sin(time * 5.3) * 0.045) * flutter,
      0,
      0.24 + Math.sin(time * 3.1 + this.blinkSeed) * 0.15 * flutter,
    );
    this.scarfB.rotation.set(
      -(hang - 0.14) + (Math.sin(time * 2.3 + 1.1 + this.blinkSeed) * 0.11 + Math.sin(time * 4.7 + 0.8) * 0.05) * flutter,
      0,
      -0.28 + Math.sin(time * 3.7 + 0.6 + this.blinkSeed) * 0.16 * flutter,
    );

    // eyes: narrow when guarding or rolling, saucer-wide on a hit or when broken
    let want = 1;
    if (state === 'hit' || state === 'broken' || state === 'dead') want = 1.35;
    else if (state === 'dodge' || state === 'deathblow' || state === 'mikiri') want = 0.6;
    else if (state === 'attack') want = 0.8;
    else if (guarding) want = 0.72;
    // blink on a slow, slightly irregular cycle while standing around
    const period = 3.1 + this.blinkSeed * 0.8;
    const cyc = (time + this.blinkSeed * 1.7) % period;
    const blink = state === 'dead' || state === 'broken' ? 0 : cyc > period - 0.13 ? 0.1 : 1;
    const target = want * blink;
    this.eyeOpen = lerp(this.eyeOpen, target, 1 - Math.exp(-(blink < 0.5 ? 34 : 14) * dt));
    const wide = 1 + Math.max(0, want - 1) * 0.5;
    this.eyeL.scale.set(0.05 * wide, Math.max(0.007, 0.066 * this.eyeOpen), 0.03);
    this.eyeR.scale.set(0.05 * wide, Math.max(0.007, 0.066 * this.eyeOpen), 0.03);

    // squash and stretch: knees absorb a landing, idle gets a whisper of breathing
    let sy = 1, sxz = 1;
    if (this.landT < 0.24) {
      const k = 1 - ease(clamp(this.landT / 0.24, 0, 1));
      sy -= 0.075 * k; sxz += 0.05 * k;
    } else if (state === 'idle' && this.moveSpeed < 0.3 && !guarding) {
      sy += Math.sin(time * 1.9 + this.blinkSeed) * 0.012;
    }
    this.visual.scale.set(sxz, sy, sxz);
  }

  private computeStatePose(state: string, st: number, sd: number, kind: string, step: number, wp: string | undefined, time: number, moving: boolean, guarding: boolean, sprinting: boolean, air: boolean, vy: number, landT: number) {
    const t = this.target;
    Object.assign(t, BASE);
    this.targetPitch = 0;
    const u = sd > 0 ? clamp(st / sd, 0, 1) : 0;

    if (state === 'dead') {
      const fall = easeOut(clamp(st / 0.42, 0, 1));
      Object.assign(t, BASE, {
        visRotX: -fall * 1.48, visY: 0.2 * fall, visZ: -0.3 * fall,
        torsoX: -0.1, torsoY: 0.1, headX: 0.2,
        shLx: -0.4, shLz: -1.0, elLx: -0.3,
        shRx: -0.3, shRz: 1.0, elRx: -0.2,
        legLx: -0.28, legLz: -0.22, kneeLx: 0.25,
        legRx: 0.12, legRz: 0.28, kneeRx: 0.4,
        swordX: 1.45, swordZ: 0.6, swordY: 0.4,
      });
      return;
    }

    if (state === 'hit') {
      const k = Math.sin(Math.PI * clamp(u, 0, 1));
      Object.assign(t, BASE, {
        visZ: -0.16 * k, visY: -0.03 * k, visRotX: -0.12 * k,
        torsoX: 0.08 - 0.4 * k, torsoY: 0.28, torsoZ: 0.12 * k,
        headX: -0.32 * k, headY: -0.1,
        shLx: -0.35 - 0.5 * k, shLz: -0.5 - 0.35 * k, elLx: -0.8,
        shRx: -0.35 + 0.2 * k, shRz: 0.55 + 0.2 * k, elRx: -0.95,
        swordX: 0.7, swordZ: -0.45, swordY: 0.2,
        legLx: -0.2 - 0.12 * k, kneeLx: 0.3, legRx: 0.25 + 0.1 * k, kneeRx: 0.34,
      });
      return;
    }

    if (state === 'broken') {
      const down = easeOut(clamp(st / 0.22, 0, 1));
      const shake = Math.sin(time * 26) * 0.025;
      Object.assign(t, BASE, {
        visY: -0.34 * down, visX: shake, visZ: 0.04,
        torsoX: 0.62, torsoY: 0.12 + shake * 1.6, torsoZ: 0.05,
        headX: 0.35, headY: 0.1,
        shLx: -0.12, shLz: -0.36, elLx: -0.35,
        shRx: -0.18, shRz: 0.4, elRx: -0.45,
        legLx: -0.95, legLz: -0.12, kneeLx: 1.5,
        legRx: 0.35, legRz: 0.16, kneeRx: 1.45,
        swordX: 2.5, swordZ: -0.18, swordY: 0.1,
      });
      return;
    }

    if (state === 'dodge') {
      const k = Math.sin(Math.PI * clamp(u, 0, 1));
      const low = ease(clamp(st / 0.14, 0, 1));
      const lat = this.dodgeLat;
      const fwd = this.dodgeFwd;
      if (Math.abs(lat) > 0.45) {
        // side-step: low slide toward the dodge direction, leading leg reaching out, trailing leg
        // tucked under, body and head twisting into the slide while the katana trails behind
        const s = lat >= 0 ? 1 : -1;
        Object.assign(t, BASE, {
          visY: -0.2 * low - 0.06 * k, visX: -0.12 * s * low, visRotX: 0.12 * low, visRotY: -0.22 * s * low,
          torsoX: 0.36 + 0.2 * k, torsoY: -0.1 * s * low, torsoZ: 0.32 * s * low, headX: -0.2, headY: 0.3 * s * low,
          shLx: -0.3, shLz: -0.55, elLx: -0.85,
          shRx: 0.3, shRz: 0.5, elRx: -0.75,
          swordX: 1.5, swordY: 0.3 * s, swordZ: -0.5 * s,
          legLx: -0.34, legLz: -0.42 * s, kneeLx: 0.5,
          legRx: 0.42, legRz: -0.2 * s, kneeRx: 1.0,
        });
        // swap which leg leads when sliding toward local -X (the sword arm stays put)
        if (s < 0) {
          const lx = t.legLx, kl = t.kneeLx, lz = t.legLz;
          t.legLx = t.legRx; t.kneeLx = t.kneeRx; t.legLz = t.legRz;
          t.legRx = lx; t.kneeRx = kl; t.legRz = lz;
        }
        return;
      }
      if (fwd < -0.5) {
        // backstep: crouched hop away with the front leg lifted and the body leaning back
        Object.assign(t, BASE, {
          visY: -0.12 * low - 0.06 * k, visZ: -0.08 * k, visRotX: -0.12 * low,
          torsoX: 0.1 + 0.12 * k, torsoY: 0.08, headX: 0.14,
          shLx: -0.5, shLz: -0.5, elLx: -0.9,
          shRx: -0.45, shRz: 0.45, elRx: -0.85,
          swordX: 1.15, swordY: 0.1, swordZ: -0.35,
          legLx: -0.72, legLz: -0.1, kneeLx: 0.78,
          legRx: 0.3, legRz: 0.12, kneeRx: 0.6,
        });
        return;
      }
      Object.assign(t, BASE, {
        visY: -0.26 * low, torsoX: 0.55 + 0.25 * k, torsoY: 0.05, torsoZ: 0.2 * k,
        visRotX: 0.28 * low,
        headX: -0.25, headY: 0.05,
        shLx: 0.25, shLz: -0.65, elLx: -0.7,
        shRx: 0.2, shRz: 0.7, elRx: -0.6,
        swordX: 1.65, swordY: -0.35, swordZ: -0.4,
        legLx: -0.85, legLz: -0.1, kneeLx: 1.05,
        legRx: 0.55, legRz: 0.12, kneeRx: 0.95,
      });
      return;
    }

    if (state === 'heal') {
      Object.assign(t, BASE, {
        torsoX: 0.04, torsoY: 0.12, headX: -0.3,
        shLx: -1.65, shLz: -0.1, elLx: -1.9,
        shRx: -0.3, shRz: 0.35, elRx: -0.9,
        swordX: 1.15, swordZ: -0.3, swordY: 0.15,
        legLx: -0.1, kneeLx: 0.2, legRx: 0.12, kneeRx: 0.2,
      });
      return;
    }

    if (state === 'deathblow') {
      // wind-up thrust then a piercing lunge
      const hitPoint = 0.34 / 0.98;
      Object.assign(t, BASE, {
        torsoX: u < hitPoint ? 0.04 : 0.42, torsoY: u < hitPoint ? 0.55 : -0.25, torsoZ: 0.05,
        visY: u < hitPoint ? 0.05 : -0.14, visZ: u < hitPoint ? -0.08 : 0.16,
        headX: 0.05, headY: -0.1,
        shLx: -0.55, shLz: -0.3, elLx: -1.2,
        shRx: u < hitPoint ? -0.85 : -1.45, shRz: 0.25, elRx: u < hitPoint ? -1.5 : -0.12,
        swordX: u < hitPoint ? 0.45 : 1.58, swordY: 0.1, swordZ: 0.1,
        legLx: -0.55, kneeLx: 0.55, legRx: 0.48, kneeRx: 0.25,
      });
      return;
    }

    if (state === 'attack') {
      const trickWp = kind === 'side' && wp && wp !== 'sword' ? wp : null;
      const clip = (trickWp && TRICK_CLIPS[trickWp]) || ATK_CLIPS[kind === 'heavy' ? 'heavy' : `light-${clamp(step, 0, 2)}`];
      if (clip) {
        samplePose(clip.keys, u, this.attackPose);
        Object.assign(t, this.attackPose);
        if (trickWp) this.targetPitch = samplePitch(clip.keys, u);
        return;
      }
    }

    // airborne: tuck at launch, open up on the way down
    if (air) {
      const rise = clamp((vy + 1.5) / 7, 0, 1);
      blendPose(J_RISE, J_FALL, 1 - rise, t);
      return;
    }

    // idle / guard / locomotion
    if (guarding) {
      Object.assign(t, BASE, {
        visY: -0.07, torsoX: 0.14, torsoY: 0.32, headX: 0.02, headY: -0.25,
        shRx: -1.02, shRz: 0.42, elRx: -1.45,
        shLx: -0.92, shLz: -0.3, elLx: -1.32,
        swordX: 0.5, swordZ: -0.92, swordY: 0.28,
        legLx: -0.2, legLz: -0.09, kneeLx: 0.38, legRx: 0.24, legRz: 0.11, kneeRx: 0.36,
      });
    }

    // landing squash — knees absorb the fall for a beat after touchdown
    if (landT < 0.24 && state === 'idle') {
      const k = 1 - ease(clamp(landT / 0.24, 0, 1));
      t.visY -= 0.15 * k;
      t.torsoX += 0.26 * k;
      t.headX += 0.12 * k;
      t.legLx = lerp(t.legLx, -0.62, k); t.kneeLx = lerp(t.kneeLx, 1.05, k);
      t.legRx = lerp(t.legRx, -0.38, k); t.kneeRx = lerp(t.kneeRx, 0.92, k);
      t.shLz = lerp(t.shLz, -0.62, k); t.shRz = lerp(t.shRz, 0.55, k);
      t.swordX = lerp(t.swordX, 1.3, k);
    }

    if (moving) {
      const sp = clamp(this.moveSpeed / 5.2, 0, 1.5);
      const amp = 0.5 + sp * 0.22;
      const s = Math.sin(this.walkPhase), c = Math.cos(this.walkPhase);
      const bob = Math.abs(Math.sin(this.walkPhase)) * 0.045 * (0.7 + sp * 0.4);
      t.visY += bob - 0.02;
      t.torsoX += 0.04 + sp * 0.09;
      t.torsoY = guarding ? 0.32 : 0.12 + s * 0.08;
      t.torsoZ += s * 0.035;
      t.legLx = -s * (0.48 + amp * 0.25) - 0.08;
      t.legRx = s * (0.48 + amp * 0.25) + 0.08;
      t.kneeLx = 0.26 + Math.max(0, c) * 0.55 + sp * 0.1;
      t.kneeRx = 0.26 + Math.max(0, -c) * 0.55 + sp * 0.1;
      t.legLz = -0.04; t.legRz = 0.04;
      t.headY = -0.12 - s * 0.04;
      if (!guarding) {
        t.shRx = -0.42 - s * 0.16;
        t.shLx = -0.3 + s * 0.34;
        t.elLx = -0.9 - Math.max(0, s) * 0.25;
        t.swordX = 0.92 + s * 0.06;
        t.swordZ = -0.3;
        t.swordY = 0.15;
      }
    } else if (!guarding) {
      // quiet stance: slow breathing, a lazy weight shift from foot to foot, the sword tip bobbing
      const breath = Math.sin(time * 1.9);
      const shift = Math.sin(time * 0.8 + this.blinkSeed);
      t.visY += breath * 0.009;
      t.visX += shift * 0.02;
      t.torsoX += breath * 0.012;
      t.torsoZ += shift * 0.04;
      t.headY += breath * 0.02 + shift * 0.07;
      t.swordX += breath * 0.03 + shift * 0.035;
      t.shLx += breath * 0.03;
      t.shRx += breath * 0.03;
      t.kneeLx += (1 - shift) * 0.05;
      t.kneeRx += (1 + shift) * 0.05;
    }

    if (sprinting && moving && !guarding) {
      t.torsoX += 0.16;
      t.visY -= 0.035;
    }
  }

  /** Update from a snapshot. localNow and snapAt are performance.now()/1000 values. */
  update(snap: PlayerSnap, localNow: number, snapAt: number, dt: number, guarding: boolean, sprinting: boolean, time: number, realDt: number = dt) {
    this.group.position.set(snap.x, snap.y, snap.z);
    this.group.rotation.y = snap.yaw;

    if (snap.state === 'dodge' && this.lastState !== 'dodge') { this.dodgeLat = 0; this.dodgeFwd = 0; }
    // movement estimate in world units/second. The position handed in moves smoothly every render
    // frame (interpolated / predicted between snapshots), so the elapsed time has to be the local
    // frame delta too. Dividing a frame's movement by the ~33 ms snapshot spacing used to read half
    // speed at 60 fps and a quarter at 144 fps, which flickered walk/sprint clips and sped up the
    // wrong animations. Speed is accumulated over a ~0.1 s window so a single frame cannot spike it.
    const sdt = localNow - this.prevLocalNow;
    if (this.prevX !== null && this.prevZ !== null && sdt > 0.0005 && sdt < 0.45) {
      const dx = snap.x - this.prevX, dz = snap.z - this.prevZ;
      if (Math.hypot(dx, dz) > 6) {
        // teleport (respawn): restart the estimate from rest
        this.spdDx = 0; this.spdDz = 0; this.spdT = 0; this.moveSpeed = 0; this.moveVx = 0; this.moveVz = 0;
      } else {
        this.spdDx += dx; this.spdDz += dz; this.spdT += sdt;
        if (this.spdT >= 0.1) {
          const ivx = this.spdDx / this.spdT, ivz = this.spdDz / this.spdT;
          const inst = Math.hypot(ivx, ivz);
          const k = clamp(this.spdT * 9, 0, 1);
          const SPEED_CAP = 9.6; // headroom over the 9.4 m/s server sprint so the clip gets the true speed
          this.moveSpeed = lerp(this.moveSpeed, Math.min(inst, SPEED_CAP), k);
          const cap = inst > SPEED_CAP ? SPEED_CAP / inst : 1;
          this.moveVx = lerp(this.moveVx, ivx * cap, k);
          this.moveVz = lerp(this.moveVz, ivz * cap, k);
          this.spdDx = 0; this.spdDz = 0; this.spdT = 0;
        }
      }
      if (snap.state === 'dodge') {
        // character frame: forward = (sin yaw, cos yaw), local +X = (cos yaw, -sin yaw)
        const cy = Math.cos(snap.yaw), sy = Math.sin(snap.yaw);
        const a = clamp(1 - Math.exp(-18 * sdt), 0, 1);
        this.dodgeLat = lerp(this.dodgeLat, (dx * cy - dz * sy) / sdt, a);
        this.dodgeFwd = lerp(this.dodgeFwd, (dx * sy + dz * cy) / sdt, a);
      }
    }
    this.prevX = snap.x; this.prevZ = snap.z;
    this.prevSnapAt = snapAt;
    this.prevLocalNow = localNow;

    // state clock advances with snapshots, then extrapolates between them
    const st = snap.st + Math.max(0, localNow - snapAt);
    if (snap.state !== this.lastState) {
      this.lastState = snap.state;
      this.stateTime = 0;
      if (snap.state === 'hit') this.flash = 0.8;
    }
    this.stateTime += dt;

    const moving = this.moveSpeed > 0.55 && (snap.state === 'idle' || snap.state === 'heal');
    const isGuard = guarding && snap.state === 'idle';
    if (moving && (snap.state === 'idle')) {
      // Calm stride cadence: roughly 1.1 steps/s at a run, 1.4 at a sprint (was ~2.3 — the frantic
      // leg cycle was a big part of the "moving way too fast" feel).
      const prevPhase = this.walkPhase;
      this.walkPhase += dt * (3.6 + this.moveSpeed * 0.85) * (sprinting ? 1.05 : 1);
      if (Math.floor(this.walkPhase / Math.PI) !== Math.floor(prevPhase / Math.PI)) this.strideCount++;
    } else {
      // settle legs back to a natural stance when stopping
      this.walkPhase = lerp(this.walkPhase, Math.round(this.walkPhase / Math.PI) * Math.PI, clamp(dt * 8, 0, 1));
    }

    // vertical velocity estimate drives the leap blend and the landing squash
    if (this.prevY !== null && realDt > 0) {
      this.vyEst = lerp(this.vyEst, (snap.y - this.prevY) / realDt, clamp(realDt * 18, 0, 1));
    }
    this.prevY = snap.y;
    const air = snap.y > 0.05;
    if (!air && this.wasAir) this.landT = 0;
    this.wasAir = air;
    this.landT = Math.min(1, this.landT + dt);

    // TPS sidearm: the drawn tool stays in hand until it is holstered (or the fighter falls), not
    // only during the swing itself — during a side swing the attack's own weapon always wins.
    const eqSide = snap.eq === 'mallet' || snap.eq === 'pistol' || snap.eq === 'bazooka' ? snap.eq : null;
    const trickWp = snap.state === 'attack' && snap.kind === 'side' && snap.wp && snap.wp !== 'sword'
      ? snap.wp
      : eqSide && snap.state !== 'dead' && snap.state !== 'deathblow' && snap.state !== 'resurrect' ? eqSide : null;
    this.computeStatePose(snap.state, st, snap.sd, snap.kind, snap.step, snap.wp, time, moving, isGuard, sprinting, air, this.vyEst, this.landT);

    // ease joints toward the computed pose; attacks, hits and dodges track their keyframes
    // tightly so swings stay crisp, while idle eases softly
    const snappy = snap.state === 'attack' || snap.state === 'hit' || snap.state === 'dodge' || snap.state === 'deathblow' || snap.state === 'mikiri';
    const k = 1 - Math.exp(-(snappy ? 32 : 22) * dt);
    for (const key of POSE_KEYS) {
      const rate = key === 'visY' && snap.state === 'broken' ? 1 - Math.exp(-30 * dt) : k;
      this.cur[key] = lerp(this.cur[key], this.target[key], rate);
    }
    this.curPitch = lerp(this.curPitch, this.targetPitch, 1 - Math.exp(-18 * dt));
    if (this.vox) {
      // the voxel model carries its own transform; keep `visual` neutral so world-to-local maths holds.
      // The hidden procedural ronin is not posed at all (joint writes + scarf/eye work saved per frame).
      this.visual.position.set(0, 0, 0);
      this.visual.rotation.set(0, 0, 0);
      this.proc.visible = false;
      this.vox.pivot.visible = true;
      this.updateVoxel(snap, st, snap.sd, time, dt, isGuard, sprinting);
    } else {
      this.applyPose(this.cur);
      this.animateExtras(time, dt, snap.state, isGuard, sprinting);
      this.proc.visible = true;
    }

    // deflect reaction timer runs on the rig clock (same dt the mixer gets), so the 0.40 s
    // deflect clip plays out in full even through deflect hit-stop
    if (this.parryT > 0) this.parryT = Math.max(0, this.parryT - dt);
    if (this.blockT > 0) this.blockT = Math.max(0, this.blockT - dt);

    // hit flash on armor cloth/steel
    if (this.flash > 0) {
      this.flash = Math.max(0, this.flash - dt * 3.6);
      const e = this.flash;
      this.mats.armor.emissive.setRGB(e * 0.55, e * 0.08, e * 0.08);
      this.mats.cloth.emissive.setRGB(e * 0.3, e * 0.03, e * 0.03);
      this.mats.steel.emissive.setRGB(0.07 + e * 0.5, 0.1 + e * 0.45, 0.15 + e * 0.45);
    } else {
      this.mats.armor.emissive.setRGB(0, 0, 0);
      this.mats.cloth.emissive.setRGB(0, 0, 0);
      this.mats.steel.emissive.setRGB(0.07, 0.1, 0.15);
    }

    if (this.vox) this.vox.setFlash(this.flash > 0 ? Math.min(1, this.flash) : 0);

    // keep the active weapon gripped in the right hand while its orientation is scripted.
    // (getWorldPosition / localToWorld refresh only the bone's own ancestor chain, never the whole model.)
    let gotHand = false;
    if (this.vox) gotHand = this.vox.handWorld(this.tmp);
    if (!gotHand) this.handR.getWorldPosition(this.tmp);
    this.visual.worldToLocal(this.tmp);
    const hx = this.tmp.x, hy = this.tmp.y, hz = this.tmp.z;
    // grip point sits slightly inside the palm
    this.swordPivot.position.set(hx, hy, hz + 0.02);
    this.swordPivot.visible = !trickWp;
    this.trickRoot.visible = !!trickWp;
    if (this.vox) this.vox.setKatanaVisible(!trickWp);
    if (trickWp) {
      this.trickMallet.visible = trickWp === 'mallet';
      this.trickPistol.visible = trickWp === 'pistol';
      this.trickBazooka.visible = trickWp === 'bazooka';
      if (trickWp === 'mallet') {
        // Voxel: the handle lies along the weapon bone's blade direction (grip maps +Y onto the
        // measured base→tip axis), so the mallet head traces the same arc the katana would.
        // Procedural fallback: ride the scripted sword-swing rotation.
        this.trickRoot.position.set(hx, hy, hz + 0.02);
        if (this.vox && this.vox.handQuaternion(this.tmpQ2)) {
          this.group.getWorldQuaternion(this.tmpQ).invert().multiply(this.tmpQ2).multiply(this.vox.grip);
          this.trickRoot.quaternion.copy(this.tmpQ);
        } else {
          this.trickRoot.rotation.copy(this.swordPivot.rotation);
        }
      } else {
        // guns aim straight down the character's forward (+Z) from the hand; the trick clip's pitch
        // raises the barrel into the shot and kicks it up again on release
        this.trickRoot.position.set(hx, hy + 0.02, hz + 0.04);
        this.trickRoot.rotation.set(this.curPitch, 0, 0);
      }
    }

    // update world blade endpoints for trails and sparks (localToWorld refreshes the bone chain)
    const voxelBlade = this.vox && !trickWp ? this.vox.bladePoints(this.bladeBase, this.bladeTip) : false;
    if (!voxelBlade) {
      if (trickWp === 'mallet') {
        this.trickRoot.localToWorld(this.bladeBase.set(0, 0.2, 0));
        this.trickRoot.localToWorld(this.bladeTip.set(0, 1.34, 0));
      } else if (trickWp) {
        this.trickRoot.localToWorld(this.bladeBase.set(0, 0.08, 0.2));
        this.trickRoot.localToWorld(this.bladeTip.set(0, 0.08, 1.2));
      } else {
        this.swordPivot.localToWorld(this.bladeBase.set(0, 0.2, 0));
        this.swordPivot.localToWorld(this.bladeTip.set(0, 1.34, 0));
      }
    }
  }

  /** Blade endpoints in world space, computed after the latest update. */
  getBlade() {
    return { base: this.bladeBase, tip: this.bladeTip };
  }

  dispose() {
    this.disposed = true;
    if (this.vox) { this.vox.dispose(); this.vox = null; }
    this.group.removeFromParent();
    // geometries are shared; only unique materials created per rig (edge) would leak,
    // which is negligible, and bodies are reused by the renderer pool anyway.
  }
}
