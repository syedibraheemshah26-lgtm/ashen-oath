// Android build: vite build -> cap sync android -> gradlew assembleRelease -> ./Ashen-Oath.apk
//
// Signed with the project key in build/ashen-oath.keystore (android/keystore.properties), so every
// future build (here or in GitHub Actions) installs straight over the previous one on a friend's
// phone. versionCode must keep going up for that to work: see scripts/set-version.mjs.
//
// Needs JDK 21 + Android SDK (platform 35, build-tools 35). Tools are found from JAVA_HOME /
// ANDROID_HOME, or from E:\AndroidDev on Windows (this machine's toolchain).
//
// Usage: node scripts/build-apk.mjs [--no-build]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = path.join(root, 'android');
const noBuild = process.argv.includes('--no-build');
const win = process.platform === 'win32';
const bin = (name) => (win ? name + '.cmd' : name);

const env = { ...process.env };
const pick = (cur, fallback) => (cur && fs.existsSync(cur) ? cur : (fs.existsSync(fallback) ? fallback : cur));
if (win) {
  env.JAVA_HOME = pick(env.JAVA_HOME, 'E:\\AndroidDev\\jdk');
  env.ANDROID_HOME = pick(env.ANDROID_HOME, 'E:\\AndroidDev\\sdk');
  env.GRADLE_USER_HOME = pick(env.GRADLE_USER_HOME, 'E:\\AndroidDev\\gradle-home');
}
if (!env.ANDROID_HOME && env.ANDROID_SDK_ROOT) env.ANDROID_HOME = env.ANDROID_SDK_ROOT;

function run(cmd, args, cwd) {
  console.log('> ' + cmd + ' ' + args.join(' ') + '   [' + path.relative(root, cwd) + ']');
  // shell:true on Windows is fine as long as the command itself has no spaces (gradle is run by
  // its bare name from inside android/ — an absolute path would break on "New folder (8)").
  execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: win, env });
}

if (!noBuild) run(bin('npx'), ['vite', 'build'], root);
run(bin('npx'), ['cap', 'sync', 'android'], root);
run(win ? 'gradlew.bat' : './gradlew', ['assembleRelease', '--console=plain'], androidDir);

const apk = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
if (!fs.existsSync(apk)) {
  console.error('APK missing at ' + apk);
  process.exit(1);
}
const dest = path.join(root, 'Ashen-Oath.apk');
fs.copyFileSync(apk, dest);
console.log('DONE  ' + dest + ' (' + (fs.statSync(dest).size / 1048576).toFixed(1) + ' MB)');
