import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(String(pkg.version)),
  },
  resolve: {
    alias: {
      // The phone host worker bundles server/game.mjs, which imports 'ws' only for `WebSocket.OPEN`.
      ws: fileURLToPath(new URL('./src/host/wsShim.ts', import.meta.url)),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
  },
});
