// Desktop build: tsc + vite + electron-builder (Windows portable exe) into a FRESH output folder
// (release-build-v<version>) so a stale locked staging folder from an earlier build can never
// block the run, then copies the result over ./Ashen Oath.exe.
//
// Usage: node scripts/dist.mjs [--no-build] [outDir]
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const out = args.find((a) => !a.startsWith('--')) || ('release-build-v' + pkg.version);

if (!noBuild) {
  console.log('> tsc --noEmit && vite build');
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vite', 'build'], { stdio: 'inherit', shell: process.platform === 'win32' });
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tsc', '--noEmit'], { stdio: 'inherit', shell: process.platform === 'win32' });
}

const { build } = require('electron-builder');
const config = {
  ...pkg.build,
  directories: { ...pkg.build.directories, output: out },
  win: { ...(pkg.build.win || {}), target: [{ target: 'portable', arch: ['x64'] }] },
};
console.log('packaging ' + pkg.name + ' ' + pkg.version + ' -> ' + out);
await build({ config });

const built = path.join(root, out, pkg.build.portable.artifactName || 'Ashen-Oath-Portable.exe');
if (!fs.existsSync(built)) {
  console.error('Expected ' + built + ' but it is missing.');
  process.exit(1);
}
fs.copyFileSync(built, path.join(root, 'Ashen Oath.exe'));
const mb = (fs.statSync(built).size / 1048576).toFixed(1);
console.log('DONE  ' + built + ' (' + mb + ' MB) -> Ashen Oath.exe');
