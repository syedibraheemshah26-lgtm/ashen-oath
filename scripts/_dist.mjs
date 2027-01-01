// One-off: run electron-builder portable packaging into a chosen output dir (avoids the stale
// locked staging file in release/win-unpacked.tmp). Usage: node scripts/_dist.mjs release-build
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { build } = require('electron-builder');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const out = process.argv[2] || 'release-build';
const config = {
  ...pkg.build,
  directories: { ...pkg.build.directories, output: out },
  win: { ...(pkg.build.win || {}), target: [{ target: 'portable', arch: ['x64'] }] },
};
console.log('packaging to', out, 'win.target', JSON.stringify(config.win.target));
await build({ config });
console.log('DONE');
