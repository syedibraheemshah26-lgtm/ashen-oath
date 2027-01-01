import { Browser, sleep } from './cdp.mjs';
const browser = new Browser({ width: 1280, height: 720 });
await browser.launch();
let page;
try {
  page = await browser.newPage('about:blank');
  await page.goto('http://localhost:5173/?debug=1');
  await page.waitFor('!!window.__ashen', { timeout: 120000 });
  await sleep(1500);
  const info = await page.eval("(() => { const gl = __ashen.game.renderer.getContext(); const ext = gl.getExtension('WEBGL_debug_renderer_info'); return { renderer: ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL), vendor: ext && gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), autoLite: __ashen.game.autoLite, lite: __ashen.game.lite, hidden: document.hidden }; })()");
  console.log('INFO', process.env.ASHEN_ANGLE, JSON.stringify(info));
  const frames = await page.eval("new Promise((res) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 3000) requestAnimationFrame(f); else res({ n, ms: +(performance.now() - t0).toFixed(0), fps: +(n / ((performance.now() - t0) / 1000)).toFixed(1) }); }; requestAnimationFrame(f); })");
  console.log('rAF on menu:', JSON.stringify(frames));
} finally {
  try { await page?.ws?.close(); } catch {}
  await browser.close();
}
