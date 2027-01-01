import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  await page.goto('http://localhost:5173/?debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(1500);
  await page.eval("(() => { const inp = __ashen.input; inp.requestLock = () => {}; const c = document.querySelector('.mode-card[data-mode=\\\"training\\\"]'); if (c) c.click(); return !!c; })()");
  await page.waitFor('!!__ashen.game.selfId && __ashen.game.mode === "play"', { timeout: 30000 });
  await sleep(1000);
  await page.eval("window.__snapLog = []; const ws = __ashen.net.ws; ws.addEventListener('message', (ev) => { try { const m = JSON.parse(ev.data); if (m.type === 'snap') __snapLog.push(+(m.t * 1000).toFixed(0)); } catch {} }); window.__force = setInterval(() => { const i = __ashen.input; if (!i.enabled) i.enabled = true; }, 30); void 0");
  const measure = async (label, ms) => {
    const a = await page.eval("(() => { __snapLog.length = 0; return performance.now(); })()");
    await sleep(ms);
    const r = await page.eval("(() => { const l = __snapLog.slice(); return { n: l.length, span: l.length ? l[l.length-1] - l[0] : 0, first: l[0], last: l[l.length-1], gaps: l.slice(1).map((v, i) => v - l[i]) }; })()");
    const gaps = r.gaps.slice().sort((x, y) => x - y);
    console.log(label, 'snaps', r.n, 'span_ms', r.span, 'gaps_ms min/med/max', gaps[0], gaps[Math.floor(gaps.length/2)], gaps[gaps.length-1], 'big>200ms', gaps.filter(g => g > 200).length);
  };
  await measure('IDLE', 4000);
  await page.keyDown('KeyW');
  await measure('RUN1', 4000);
  await measure('RUN2', 4000);
  await page.keyUp('KeyW');
  await measure('AFTER', 4000);
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
