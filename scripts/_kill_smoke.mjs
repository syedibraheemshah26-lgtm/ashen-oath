// Kill only the headless Chrome processes started by scripts/smoke.mjs (profile dir contains "ashen-smoke-").
import { execFileSync } from 'node:child_process';
let csv = '';
try {
  csv = execFileSync('wmic', ['process', 'where', "name='chrome.exe'", 'get', 'ProcessId,CommandLine', '/format:csv'], { encoding: 'latin1' });
} catch (e) {
  console.log('wmic failed:', e.message);
  process.exit(0);
}
let killed = 0;
for (const line of csv.split(/\r?\n/)) {
  if (!line.includes('ashen-smoke-')) continue;
  const parts = line.trim().split(',');
  const pid = Number(parts[parts.length - 1]);
  if (!Number.isInteger(pid) || pid <= 0) continue;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killed++;
  } catch { /* already gone */ }
}
console.log(`killed ${killed} smoke-chrome process(es)`);
