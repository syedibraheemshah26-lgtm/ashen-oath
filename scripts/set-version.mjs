// Bumps the game version everywhere the builds and the self-updater look:
//   package.json             "version"          (also baked into the web bundle as __APP_VERSION__)
//   android/app/build.gradle versionName + versionCode (versionCode always goes up by one so the
//                            new APK installs over an older one on a friend's phone)
//   release.config.json      githubRepo          (optional --repo owner/name)
//
// Usage:  npm run set-version -- 0.2.0
//         npm run set-version -- 0.2.0 --repo yourname/ashen-oath
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const version = (args.find((a) => !a.startsWith('--')) || '').replace(/^v/i, '');
const repoIdx = args.indexOf('--repo');
const repo = repoIdx >= 0 ? args[repoIdx + 1] : null;

if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('Usage: node scripts/set-version.mjs <major.minor.patch> [--repo owner/name]');
  process.exit(1);
}

// package.json
const pkgPath = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const prev = pkg.version;
pkg.version = version;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
console.log('package.json: ' + prev + ' -> ' + version);

// android/app/build.gradle
const gradlePath = path.join(root, 'android', 'app', 'build.gradle');
if (fs.existsSync(gradlePath)) {
  let g = fs.readFileSync(gradlePath, 'utf8');
  const codeMatch = g.match(/versionCode\s+(\d+)/);
  const nextCode = codeMatch ? Number(codeMatch[1]) + 1 : 1;
  g = g.replace(/versionCode\s+\d+/, 'versionCode ' + nextCode);
  g = g.replace(/versionName\s+"[^"]*"/, 'versionName "' + version + '"');
  fs.writeFileSync(gradlePath, g);
  console.log('android: versionName ' + version + ', versionCode ' + nextCode);
}

// release.config.json
if (repo) {
  const cfgPath = path.join(root, 'release.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.githubRepo = repo;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  console.log('release.config.json: githubRepo = ' + repo);
}

console.log('\nNext:');
console.log('  1. npm run dist          (builds Ashen Oath.exe)');
console.log('  2. npm run dist:apk      (builds Ashen-Oath.apk)');
console.log('  3. commit, tag v' + version + ', push the tag -> GitHub builds and publishes the release');
console.log('  4. players on an older build pick it up automatically on the next start.');
