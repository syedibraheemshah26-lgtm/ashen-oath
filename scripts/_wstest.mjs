const ws = new WebSocket('ws://localhost:5173/ws');
let me = null; let t0 = 0; const log = [];
ws.onopen = () => { ws.send(JSON.stringify({ type: 'join', name: 'probe', mode: 'training', train: 'spar' })); };
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.type === 'welcome') { me = m.id; console.log('WELCOME', me, m.mode, 'train', m.train, JSON.stringify(m.you && { x: m.you.x, z: m.you.z, state: m.you.state })); }
  if (m.type === 'snap' && me) {
    const p = m.players.find((q) => q.id === me);
    if (p) log.push({ lt: +(performance.now() - t0).toFixed(0), st: +m.t.toFixed(2), x: +p.x.toFixed(2), z: +p.z.toFixed(2), state: p.state, hp: p.hp });
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await new Promise((r) => { ws.onopen === ws.onopen; const iv = setInterval(() => { if (me) { clearInterval(iv); r(); } }, 50); });
await sleep(1200);
t0 = performance.now();
console.log('--- input start at 0');
ws.send(JSON.stringify({ type: 'input', x: 0, z: 1, sprint: false, aimYaw: 0, lock: false, pitch: 0, shotYaw: 0 }));
await sleep(3000);
console.log('--- input zero at', (performance.now() - t0).toFixed(0));
ws.send(JSON.stringify({ type: 'input', x: 0, z: 0, sprint: false, aimYaw: 0, lock: false, pitch: 0, shotYaw: 0 }));
await sleep(1500);
let n = 0;
for (const s of log) { n++; if (n % 3 === 0 || s.state !== 'idle') console.log(JSON.stringify(s)); }
console.log('snaps', log.length, 'last', JSON.stringify(log[log.length - 1]));
process.exit(0);
