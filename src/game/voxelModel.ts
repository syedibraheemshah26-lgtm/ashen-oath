import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { voxelClipsFor } from './voxelClips';

// Voxel ronin fighter model.
//
// "Samurai in Red Armor" by Nikola — https://voxigen.io/en/community/258 — CC BY 4.0.
// Bundled locally in public/models so the game still plays on a LAN with no internet.
// The model ships with a humanoid rig and 11 clips; VoxelRig clones it per fighter,
// recolours the red armour to the fighter's accent colour and exposes the hand/sword bones.

export const VOXEL_MODEL_URL = '/models/voxel-ronin-samurai.glb';
/** The voxel model is 108 units tall; scaled so the samurai stands about 1.95 m. */
export const VOXEL_SCALE = 0.018;

export interface VoxelAsset {
  scene: THREE.Group;
  animations: THREE.AnimationClip[];
  /** Katana extremes in the sword-bone's local space, measured from the skinned vertices. */
  baseLocal: THREE.Vector3;
  tipLocal: THREE.Vector3;
}

let loadPromise: Promise<VoxelAsset | null> | null = null;
let loadedAsset: VoxelAsset | null = null;

/** The voxel asset if it has already finished loading, so freshly spawned rigs can skip the procedural stand-in. */
export function peekVoxelSamurai(): VoxelAsset | null {
  return loadedAsset;
}

/** Load the voxel samurai once per page. Resolves to null if the file can't be loaded. */
export function loadVoxelSamurai(): Promise<VoxelAsset | null> {
  if (!loadPromise) {
    loadPromise = new GLTFLoader()
      .loadAsync(VOXEL_MODEL_URL)
      .then((gltf) => {
        const scene = gltf.scene;
        mergeSkinnedPrimitives(scene);
        scene.updateMatrixWorld(true);
        const pts = measureBlade(scene);
        loadedAsset = {
          scene,
          animations: gltf.animations,
          baseLocal: pts.base,
          tipLocal: pts.tip,
        };
        return loadedAsset;
      })
      .catch((err) => {
        console.warn('[voxel] fighter model unavailable, using the procedural ronin instead:', err);
        return null;
      });
  }
  return loadPromise;
}

/**
 * The bundled GLB stores the samurai as 17 skinned primitives that each reference the full 57k
 * vertex buffer through their own index list. Drawing all of them costs 17 skinned draw calls per
 * fighter; on software WebGL that alone eats the frame. Compact every primitive down to the
 * vertices it actually uses, merge them into one geometry and keep a single SkinnedMesh.
 */
function compactIndexed(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const idx = src.getIndex();
  const pos = src.getAttribute('position');
  if (!idx || !pos) return src;
  const remap = new Int32Array(pos.count).fill(-1);
  const order: number[] = [];
  const newIndex = new Uint32Array(idx.count);
  for (let i = 0; i < idx.count; i++) {
    const v = idx.getX(i);
    let n = remap[v];
    if (n < 0) { n = order.length; remap[v] = n; order.push(v); }
    newIndex[i] = n;
  }
  const geo = new THREE.BufferGeometry();
  for (const name of Object.keys(src.attributes)) {
    const a = src.getAttribute(name);
    const size = a.itemSize;
    const out = new Float32Array(order.length * size);
    for (let i = 0; i < order.length; i++) {
      const v = order[i];
      for (let k = 0; k < size; k++) out[i * size + k] = a.getComponent(v, k);
    }
    geo.setAttribute(name, new THREE.BufferAttribute(out, size));
  }
  geo.setIndex(new THREE.BufferAttribute(newIndex, 1));
  return geo;
}

function mergeSkinnedPrimitives(scene: THREE.Object3D): void {
  const meshes: THREE.SkinnedMesh[] = [];
  scene.traverse((o) => { if ((o as THREE.SkinnedMesh).isSkinnedMesh) meshes.push(o as THREE.SkinnedMesh); });
  if (meshes.length < 2) return;
  const first = meshes[0];
  // only merge primitives that share the same attribute layout
  const names = Object.keys(first.geometry.attributes).sort().join(',');
  const geos: THREE.BufferGeometry[] = [];
  for (const m of meshes) {
    if (Object.keys(m.geometry.attributes).sort().join(',') !== names) return;
    geos.push(compactIndexed(m.geometry));
  }
  const merged = mergeGeometries(geos, false);
  if (!merged) return;
  for (const g of geos) g.dispose();
  const mesh = new THREE.SkinnedMesh(merged, first.material);
  mesh.name = first.name + '_merged';
  mesh.position.copy(first.position);
  mesh.quaternion.copy(first.quaternion);
  mesh.scale.copy(first.scale);
  mesh.bindMode = first.bindMode;
  mesh.bind(first.skeleton, first.bindMatrix.clone());
  const parent = first.parent ?? scene;
  const anchor = first;
  for (const m of meshes) m.removeFromParent();
  parent.add(mesh);
  void anchor;
}

/**
 * Work out where the katana starts and ends, in the sword bone's local space, by looking at
 * the skinned vertices that belong to the weapon hand. That keeps blade trails glued to the
 * real voxel blade whatever the clip is doing.
 */
function measureBlade(scene: THREE.Object3D): { base: THREE.Vector3; tip: THREE.Vector3 } {
  const fallback = { base: new THREE.Vector3(0, 2, 0), tip: new THREE.Vector3(0, 52, 0) };
  let skinned: THREE.SkinnedMesh | null = null;
  scene.traverse((o) => { if (!skinned && (o as THREE.SkinnedMesh).isSkinnedMesh) skinned = o as THREE.SkinnedMesh; });
  if (!skinned) return fallback;
  const mesh = skinned as THREE.SkinnedMesh;
  const bones = mesh.skeleton.bones;
  let propIdx = bones.findIndex((b) => /^prop/i.test(b.name));
  const handIdx = bones.findIndex((b) => /^hand_r$/i.test(b.name));
  if (propIdx < 0) propIdx = handIdx;
  if (propIdx < 0) return fallback;
  const owners = new Set<number>([propIdx]);
  if (handIdx >= 0) owners.add(handIdx);
  const toLocal = mesh.skeleton.boneInverses[propIdx];
  const v = new THREE.Vector3();
  let best = 0;
  const tip = new THREE.Vector3();
  const geos: THREE.BufferGeometry[] = [];
  mesh.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && m.geometry && (m as THREE.SkinnedMesh).isSkinnedMesh) geos.push(m.geometry); });
  for (const g of geos) {
    const p = g.getAttribute('position');
    const si = g.getAttribute('skinIndex');
    const sw = g.getAttribute('skinWeight');
    if (!p || !si || !sw) continue;
    for (let i = 0; i < p.count; i++) {
      // dominant bone of this vertex
      let bi = -1, bw = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        if (w > bw) { bw = w; bi = si.getComponent(i, k); }
      }
      if (!owners.has(bi) || bw < 0.5) continue;
      v.fromBufferAttribute(p, i).applyMatrix4(toLocal);
      const d = v.length();
      if (d > best) { best = d; tip.copy(v); }
    }
  }
  if (best < 8) return fallback;
  // start the trail a little way in from the grip so it doesn't start inside the fist
  const base = tip.clone().multiplyScalar(0.16);
  return { base, tip };
}

/**
 * A left/right mirror of a clip across the character's sagittal plane, generated in-engine so the
 * backhand cut uses the bundled model instead of any external animation. Quaternions reflect as
 * (x, y, z, w) -> (x, -y, -z, w) and translation x flips sign; the rig itself stays untouched,
 * so the right arm performs the mirrored motion.
 */
function mirrorClip(clip: THREE.AnimationClip, name: string): THREE.AnimationClip {
  const tracks = clip.tracks.map((tr) => {
    const src = tr.values;
    if (tr.name.endsWith('.quaternion')) {
      const out = new Float32Array(src.length);
      for (let i = 0; i + 3 < src.length; i += 4) {
        out[i] = src[i]; out[i + 1] = -src[i + 1]; out[i + 2] = -src[i + 2]; out[i + 3] = src[i + 3];
      }
      return new THREE.QuaternionKeyframeTrack(tr.name, tr.times, out);
    }
    if (tr.name.endsWith('.position')) {
      const out = new Float32Array(src.length);
      for (let i = 0; i + 2 < src.length; i += 3) {
        out[i] = -src[i]; out[i + 1] = src[i + 1]; out[i + 2] = src[i + 2];
      }
      return new THREE.VectorKeyframeTrack(tr.name, tr.times, out);
    }
    return tr.clone();
  });
  return new THREE.AnimationClip(name, clip.duration, tracks);
}

export interface VoxelPlayOptions {
  /** Speed multiplier for the clip. */
  timeScale?: number;
  /** Play once and hold the last frame (otherwise loop). */
  once?: boolean;
  /** Start this clip again even if it is already the active one. */
  restart?: boolean;
  /** Cross-fade duration in seconds. */
  fade?: number;
}

/** Potato-tier LOD: grid cell (in model units; one voxel = 1 unit) used when welding vertices. */
const LOD_CELL = 2;

/**
 * Potato-tier level of detail for the skinned voxel mesh. Every vertex is snapped to a coarser grid
 * (`cell` voxels) and welded to any other vertex that lands on the same spot with the same colour
 * and bone. Coplanar neighbouring voxel faces then share vertices, and triangles that collapse to a
 * line are dropped. Same skeleton, same clips, same look (just blockier) — but a fraction of the
 * triangles to skin, which is what a software rasteriser is bound by.
 */
function buildLodGeometry(src: THREE.BufferGeometry, cell: number): THREE.BufferGeometry | null {
  const idx = src.getIndex();
  const pos = src.getAttribute('position');
  if (!idx || !pos) return null;
  const nrm = src.getAttribute('normal');
  const col = src.getAttribute('color');
  const si = src.getAttribute('skinIndex');
  const sw = src.getAttribute('skinWeight');
  const vcount = pos.count;
  const remap = new Int32Array(vcount).fill(-1);
  const rep: number[] = [];
  const reps = new Map<string, number>();
  const mapVertex = (i: number): number => {
    const cached = remap[i];
    if (cached >= 0) return cached;
    const ix = Math.round(pos.getX(i) / cell), iy = Math.round(pos.getY(i) / cell), iz = Math.round(pos.getZ(i) / cell);
    const cr = col ? Math.round(col.getX(i) * 16) : 0;
    const cg = col ? Math.round(col.getY(i) * 16) : 0;
    const cb = col ? Math.round(col.getZ(i) * 16) : 0;
    const bone = si ? (si.getX(i) | 0) : 0;
    const key = ix + ',' + iy + ',' + iz + '|' + cr + ',' + cg + ',' + cb + '|' + bone;
    let n = reps.get(key);
    if (n === undefined) { n = rep.length; reps.set(key, n); rep.push(i); }
    remap[i] = n;
    return n;
  };
  const outIdx: number[] = [];
  const n = idx.count;
  for (let t = 0; t + 2 < n; t += 3) {
    const a = mapVertex(idx.getX(t)), b = mapVertex(idx.getX(t + 1)), c = mapVertex(idx.getX(t + 2));
    if (a === b || b === c || a === c) continue;
    outIdx.push(a, b, c);
  }
  if (!outIdx.length) return null;
  const nv = rep.length;
  const p = new Float32Array(nv * 3), nn = new Float32Array(nv * 3), cc = new Float32Array(nv * 3), sk = new Float32Array(nv * 4), swt = new Float32Array(nv * 4);
  for (let k = 0; k < nv; k++) {
    const i = rep[k];
    p[k * 3] = Math.round(pos.getX(i) / cell) * cell;
    p[k * 3 + 1] = Math.round(pos.getY(i) / cell) * cell;
    p[k * 3 + 2] = Math.round(pos.getZ(i) / cell) * cell;
    if (nrm) { nn[k * 3] = nrm.getX(i); nn[k * 3 + 1] = nrm.getY(i); nn[k * 3 + 2] = nrm.getZ(i); }
    if (col) { cc[k * 3] = col.getX(i); cc[k * 3 + 1] = col.getY(i); cc[k * 3 + 2] = col.getZ(i); }
    if (si) { sk[k * 4] = si.getX(i); sk[k * 4 + 1] = si.getY(i); sk[k * 4 + 2] = si.getZ(i); sk[k * 4 + 3] = si.getW(i); }
    if (sw) { swt[k * 4] = sw.getX(i); swt[k * 4 + 1] = sw.getY(i); swt[k * 4 + 2] = sw.getZ(i); swt[k * 4 + 3] = sw.getW(i); }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(p, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nn, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(cc, 3));
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(sk, 4));
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(swt, 4));
  geo.setIndex(new THREE.BufferAttribute(nv > 65535 ? new Uint32Array(outIdx) : new Uint16Array(outIdx), 1));
  geo.boundingSphere = src.boundingSphere ? src.boundingSphere.clone() : null;
  return geo;
}

/** One fighter's copy of the voxel samurai, with its own mixer, tinted material and bones. */
export class VoxelRig {
  /** Rotates around hip height — used for the dodge roll and the broken-posture wobble. */
  readonly pivot = new THREE.Group();
  readonly model: THREE.Group;
  readonly height = 0.95;
  private mixer: THREE.AnimationMixer;
  private clips = new Map<string, THREE.AnimationClip>();
  private actions = new Map<string, THREE.AnimationAction>();
  private current: THREE.AnimationAction | null = null;
  /** The lit material (always kept, so the potato swap can go back). */
  private readonly litMaterial: THREE.MeshStandardMaterial | THREE.MeshLambertMaterial;
  private material: THREE.MeshStandardMaterial | THREE.MeshLambertMaterial | THREE.MeshBasicMaterial;
  /** Lite only: unlit fallback (vertex colours × fog) swapped in on the potato tier to skip per-pixel lighting. */
  private unlitMaterial: THREE.MeshBasicMaterial | null = null;
  private unlit = false;
  private flashAmount = 0;
  /** The single merged skinned mesh, its full geometry and the lazily built potato LOD. */
  private skinned: THREE.SkinnedMesh | null = null;
  private fullGeo: THREE.BufferGeometry | null = null;
  private lodGeo: THREE.BufferGeometry | null = null;
  private handBone: THREE.Object3D | null = null;
  private propBone: THREE.Object3D | null = null;
  private baseLocal: THREE.Vector3;
  private tipLocal: THREE.Vector3;
  private currentTimeScale = 1;
  private showKatana = true;
  /** Orientation that lays a trick weapon's handle (+Y) along the katana blade inside the weapon bone. */
  readonly grip: THREE.Quaternion;
  /** Extra torso twist (radians, about each spine bone's local Y) layered after the mixer runs. */
  private twist = 0;
  private spine: THREE.Object3D[] = [];
  private twistQ = new THREE.Quaternion();
  private yAxis = new THREE.Vector3(0, 1, 0);

  constructor(asset: VoxelAsset, colorHex: string, lite = false) {
    this.model = cloneSkeleton(asset.scene) as THREE.Group;
    this.model.scale.setScalar(VOXEL_SCALE);
    this.model.position.y = -this.height;
    this.pivot.position.y = this.height;
    this.pivot.add(this.model);
    this.baseLocal = asset.baseLocal.clone();
    this.tipLocal = asset.tipLocal.clone();
    this.grip = new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      this.tipLocal.clone().sub(this.baseLocal).normalize(),
    );

    // one tinted material per fighter, recolouring the red armour vertices in place
    // lite (software WebGL) uses diffuse-only shading: no specular BRDF per pixel on the 126k skinned verts
    this.litMaterial = lite
      ? new THREE.MeshLambertMaterial({ vertexColors: true })
      : new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.06 });
    this.material = this.litMaterial;
    if (lite) {
      // Every voxel vertex is rigidly bound to exactly one bone (verified on the merged geometry),
      // but three's stock skinning path evaluates four bone matrices per vertex. On software WebGL
      // that vertex work is most of the frame, so lite uses a one-bone shader — same deformation.
      const oneBone = (shader: { vertexShader: string }) => {
        shader.vertexShader = shader.vertexShader
          .replace('#include <skinbase_vertex>', '#ifdef USE_SKINNING\n\tmat4 boneMatX = getBoneMatrix( skinIndex.x );\n#endif')
          .replace('#include <skinnormal_vertex>', '#ifdef USE_SKINNING\n\tmat4 skinMatrix = bindMatrixInverse * boneMatX * bindMatrix;\n\tobjectNormal = vec4( skinMatrix * vec4( objectNormal, 0.0 ) ).xyz;\n#endif')
          .replace('#include <skinning_vertex>', '#ifdef USE_SKINNING\n\tvec4 skinVertex = bindMatrix * vec4( transformed, 1.0 );\n\ttransformed = ( bindMatrixInverse * ( boneMatX * skinVertex ) ).xyz;\n#endif');
      };
      this.material.onBeforeCompile = oneBone;
      this.material.customProgramCacheKey = () => 'voxel-rig-1bone';
      // Potato tier: unlit vertex colours (still skinned, still fogged) — no light loops per fragment.
      const unlit = new THREE.MeshBasicMaterial({ vertexColors: true });
      unlit.onBeforeCompile = oneBone as never;
      unlit.customProgramCacheKey = () => 'voxel-rig-1bone-unlit';
      this.unlitMaterial = unlit;
    }
    this.recolor(asset.scene, colorHex);
    this.model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.material = this.material;
        m.castShadow = true;
        m.frustumCulled = false;
        if ((m as unknown as THREE.SkinnedMesh).isSkinnedMesh) { this.skinned = m as THREE.SkinnedMesh; this.fullGeo = m.geometry; }
      }
      if (!this.handBone && /^hand_r$/i.test(o.name)) this.handBone = o;
      if (!this.propBone && /^prop/i.test(o.name)) this.propBone = o;
      if (/^spine_0[23]$/i.test(o.name)) this.spine.push(o);
    });

    for (const clip of asset.animations) this.clips.set(clip.name, clip);
    // authored katana + movement clips (procedural, baked once per asset on the same skeleton)
    for (const clip of voxelClipsFor(asset)) this.clips.set(clip.name, clip);
    // in-engine mirrored clip: the bundled slash performed as a backhand (left-to-right) cut
    const slash = this.clips.get('Sword_Attack');
    if (slash) this.clips.set('Sword_Attack_M', mirrorClip(slash, 'Sword_Attack_M'));
    this.mixer = new THREE.AnimationMixer(this.model);
  }

  /**
   * Recolour the red-armour vertices to the fighter's accent colour, keeping the darker and
   * lighter voxel speckles so the armour still reads as voxel art. Skin, gold crest, greys and
   * blacks are left alone. The source geometry is shared and never modified: each fighter gets
   * thin geometry wrappers that reuse the shared vertex buffers with its own colour buffer.
   */
  private recolor(source: THREE.Object3D, colorHex: string) {
    const accent = new THREE.Color(colorHex);
    const srcMeshes: THREE.Mesh[] = [];
    source.traverse((o) => { if ((o as THREE.Mesh).isMesh) srcMeshes.push(o as THREE.Mesh); });
    const outMeshes: THREE.Mesh[] = [];
    this.model.traverse((o) => { if ((o as THREE.Mesh).isMesh) outMeshes.push(o as THREE.Mesh); });
    const converted = new Map<THREE.BufferAttribute | THREE.InterleavedBufferAttribute, THREE.BufferAttribute>();
    const n = Math.min(srcMeshes.length, outMeshes.length);
    for (let i = 0; i < n; i++) {
      const srcGeo = srcMeshes[i].geometry;
      const src = srcGeo.getAttribute('color');
      if (!src) continue;
      let tinted = converted.get(src);
      if (!tinted) {
        const data = new Float32Array(src.count * 3);
        for (let k = 0; k < src.count; k++) {
          const r = src.getComponent(k, 0);
          const g = src.getComponent(k, 1);
          const b = src.getComponent(k, 2);
          if (r - g > 0.22 && r - b > 0.25) {
            // red armour: map its brightness onto the accent colour
            const shade = Math.min(1, Math.max(0.3, (r - 0.35) / 0.4));
            const f = 0.5 + 0.62 * shade;
            data[k * 3] = Math.min(1, accent.r * f);
            data[k * 3 + 1] = Math.min(1, accent.g * f);
            data[k * 3 + 2] = Math.min(1, accent.b * f);
          } else {
            data[k * 3] = r; data[k * 3 + 1] = g; data[k * 3 + 2] = b;
          }
        }
        tinted = new THREE.BufferAttribute(data, 3);
        converted.set(src, tinted);
      }
      const geo = new THREE.BufferGeometry();
      for (const name of Object.keys(srcGeo.attributes)) {
        geo.setAttribute(name, name === 'color' ? tinted : srcGeo.getAttribute(name));
      }
      geo.setIndex(srcGeo.index);
      geo.boundingSphere = srcGeo.boundingSphere;
      geo.boundingBox = srcGeo.boundingBox;
      outMeshes[i].geometry = geo;
    }
  }

  /** Play (or keep playing) a clip. */
  play(name: string, opts: VoxelPlayOptions = {}) {
    const clip = this.clips.get(name);
    if (!clip) return;
    const { timeScale = 1, once = false, restart = false, fade = 0.07 } = opts;
    let action = this.actions.get(name);
    if (!action) {
      action = this.mixer.clipAction(clip);
      action.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, once ? 1 : Infinity);
      action.clampWhenFinished = once;
      action.timeScale = timeScale;
      this.actions.set(name, action);
    }
    const same = this.current === action;
    if (same && !restart) {
      action.timeScale = timeScale;
      this.currentTimeScale = timeScale;
      return;
    }
    if (same) {
      action.reset();
      action.timeScale = timeScale;
      action.play();
      this.currentTimeScale = timeScale;
      return;
    }
    if (this.current) this.current.fadeOut(fade);
    action.reset();
    action.timeScale = timeScale;
    action.fadeIn(fade).play();
    this.current = action;
    this.currentTimeScale = timeScale;
  }

  /**
   * Spine twist (radians) layered on top of the current clip: split across spine_02 / spine_03 so
   * the chest and shoulders lead the hips through combo wind-ups and follow-throughs.
   */
  setTwist(radians: number) {
    this.twist = radians;
  }

  update(dt: number) {
    this.mixer.update(dt);
    if (this.twist !== 0 && this.spine.length) {
      // the mixer rewrites every spine bone each frame, so this never accumulates
      this.twistQ.setFromAxisAngle(this.yAxis, this.twist / this.spine.length);
      for (const bone of this.spine) bone.quaternion.multiply(this.twistQ);
    }
  }

  /** Swap between the lit lite material and the unlit potato material (no-op on full quality). */
  setUnlit(on: boolean) {
    if (!this.unlitMaterial || on === this.unlit) return;
    this.unlit = on;
    this.material = on ? this.unlitMaterial : this.litMaterial;
    if (on && this.skinned && this.fullGeo && !this.lodGeo) {
      this.lodGeo = buildLodGeometry(this.fullGeo, LOD_CELL);
      if (this.lodGeo) {
        const tri = (this.lodGeo.getIndex()?.count ?? 0) / 3;
        const full = (this.fullGeo.getIndex()?.count ?? 0) / 3;
        console.info(`[Ashen Oath] Potato LOD: ${full} → ${tri} triangles per fighter (cell ${LOD_CELL})`);
      }
    }
    this.model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.material = this.material;
      if (m === this.skinned && this.fullGeo) m.geometry = (on && this.lodGeo) ? this.lodGeo : this.fullGeo;
    });
    this.applyFlash();
  }

  /** Hit flash on the whole model. */
  setFlash(amount: number) {
    this.flashAmount = amount;
    this.applyFlash();
  }

  private applyFlash() {
    const m = this.material;
    if ((m as THREE.MeshStandardMaterial).emissive) {
      (m as THREE.MeshStandardMaterial).emissive.setRGB(this.flashAmount * 0.6, this.flashAmount * 0.14, this.flashAmount * 0.1);
    } else {
      // Unlit path: no emissive channel, so brighten the whole vertex-colour output instead.
      const b = 1 + this.flashAmount * 1.6;
      m.color.setRGB(b, 1 + this.flashAmount * 0.35, 1 + this.flashAmount * 0.2);
    }
  }

  /** World position of the weapon hand (the sword-bone origin). Returns false if the rig lacks it. */
  handWorld(out: THREE.Vector3): boolean {
    const bone = this.propBone || this.handBone;
    if (!bone) return false;
    bone.getWorldPosition(out);
    return true;
  }

  /** World orientation of the weapon-hand bone, used to grip mallet/guns in voxel mode. */
  handQuaternion(out: THREE.Quaternion): boolean {
    const bone = this.propBone || this.handBone;
    if (!bone) return false;
    bone.getWorldQuaternion(out);
    return true;
  }

  /** Hide (or restore) the model's own katana by collapsing its weapon bone while a sidearm is drawn. */
  setKatanaVisible(visible: boolean) {
    if (!this.propBone || this.showKatana === visible) return;
    this.showKatana = visible;
    this.propBone.scale.setScalar(visible ? 1 : 1e-4);
  }

  /** Fill base/tip with the katana's world-space endpoints for trails. */
  bladePoints(base: THREE.Vector3, tip: THREE.Vector3): boolean {
    const bone = this.propBone || this.handBone;
    if (!bone) return false;
    base.copy(this.baseLocal);
    tip.copy(this.tipLocal);
    bone.localToWorld(base);
    bone.localToWorld(tip);
    return true;
  }

  dispose() {
    this.mixer.stopAllAction();
    this.pivot.removeFromParent();
    this.litMaterial.dispose();
    this.unlitMaterial?.dispose();
  }
}
