/**
 * Stop the bridge daemon.
 *
 * Uses the pidfile the daemon writes, cross-checked against /health. The old version
 * enumerated every node.exe and matched command lines, which would happily kill an
 * unrelated project's daemon -- and inspecting other processes' command lines is itself a
 * flagged behaviour (MITRE T1057).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';

const appData = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'FigmaPhotoshopBridge');
const pidPath = path.join(appData, 'bridge.pid');
const port = Number(process.env.FPB_PORT ?? 8787);

const alive = await new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        resolve(null);
      }
    });
  });
  req.on('error', () => resolve(null));
  req.on('timeout', () => {
    req.destroy();
    resolve(null);
  });
});

if (!alive) {
  console.log('bridge is not running');
  process.exit(0);
}

let pid = alive.pid;
if (!pid) {
  try {
    pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
  } catch {}
}

if (!pid) {
  console.log('bridge is running but did not report a pid.');
  console.log('Close its console window to stop it.');
  process.exit(1);
}

try {
  // SIGTERM so the daemon runs its own shutdown (which cleans working files).
  process.kill(pid, 'SIGTERM');
  console.log(`stopped pid ${pid}`);
} catch (err) {
  console.error(`could not stop pid ${pid}: ${err.message}`);
  process.exit(1);
}
