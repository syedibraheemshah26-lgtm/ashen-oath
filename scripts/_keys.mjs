import { SEKIRO_CLIPS } from '../src/game/sekiroClips.ts';
const want = { K_Walk: ['foot_r', 'thigh_r', 'calf_l', 'pelvis', 'spine_03'], K_Run: ['ball_r', 'thigh_r', 'spine_03', 'calf_r'] };
for (const c of SEKIRO_CLIPS) {
  const bones = want[c.name]; if (!bones) continue;
  console.log('=== ' + c.name + ' dur ' + c.dur + ' keys ' + c.keys.length);
  for (const b of bones) {
    console.log('  ' + b + ': ' + c.keys.map(k => { const v = k.p[b]; return v ? k.t.toFixed(3) + '[' + v.map(x => x.toFixed(0)).join(',') + ']' : k.t.toFixed(3) + '-'; }).join(' '));
  }
}