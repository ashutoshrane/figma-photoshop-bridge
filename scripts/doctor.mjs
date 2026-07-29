/**
 * Read-only health check. Changes nothing.
 *
 *   node scripts/doctor.mjs
 *
 * Replaces diagnose.ps1. Most of what that script did was untangling COM registration
 * across multiple Photoshop installs -- a problem that no longer exists, because the
 * bridge does not use COM and records which executable it launches.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import * as os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const bridgeDir = path.join(repo, 'packages', 'bridge');
const appData = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'FigmaPhotoshopBridge');

const C = { cyan: '\x1b[36m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', off: '\x1b[0m' };
const section = (m) => console.log(`\n${C.cyan}== ${m}${C.off}`);
const ok = (m) => console.log(`   ${C.green}[ok]${C.off}   ${m}`);
const bad = (m) => console.log(`   ${C.red}[FAIL]${C.off} ${m}`);
const note = (m) => console.log(`   ${C.yellow}[note]${C.off} ${m}`);

section('Environment');
ok(`Node ${process.versions.node}${Number(process.versions.node.split('.')[0]) < 22 ? '  (TOO OLD - need 22.18+)' : ''}`);
ok(`user ${process.env.USERNAME}`);

section('Photoshop');
// pathToFileURL, not a raw path: the ESM loader rejects Windows absolute paths ("c:" is
// not a supported URL scheme).
const { findInstalls, locatePhotoshop } = await import(
  pathToFileURL(path.join(bridgeDir, 'src', 'photoshop', 'locate.ts')).href,
);
const installs = findInstalls();
if (!installs.length) bad('no Photoshop install found under Program Files\\Adobe');
for (const i of installs) console.log(`   ${i.label.padEnd(30)} ${i.exe}`);
const exe = locatePhotoshop();
if (exe) ok(`will launch: ${exe}`);
else bad('none selected -- set FPB_PHOTOSHOP_EXE');
if (installs.length > 1) {
  note(`Several installed. Override photoshopExe in ${path.join(appData, 'settings.json')}`);
}

section('Save hook');
const { notifierHealth, CURRENT_JSX_VERSION } = await import(
  pathToFileURL(path.join(bridgeDir, 'src', 'photoshop', 'status.ts')).href,
);
const jsxInstalled = fs.existsSync(path.join(appData, 'jsx', 'FigmaBridgeSave.jsx'));
console.log(`   hook file installed: ${jsxInstalled}`);
console.log(`   jsx-config.json:     ${fs.existsSync(path.join(appData, 'jsx-config.json'))}`);
const { health, status } = notifierHealth();
if (health === 'ok') {
  ok(`registered${status?.psVersion ? ` (Photoshop ${status.psVersion})` : ''}`);
  if (status?.maximizeCompatibility === false) {
    note('Maximize PSD Compatibility is off; the next save turns it back on automatically.');
  }
} else if (health === 'stale') {
  note(`registered, but the hook is from an older version (${status?.jsxVersion} < ${CURRENT_JSX_VERSION})`);
  note('Re-run setup to update it.');
} else {
  bad('not registered -- saves will produce nothing');
  console.log('');
  console.log('   Fix it (about 20 seconds):');
  console.log('     1. Open Photoshop');
  console.log('     2. File > Scripts > Browse...');
  console.log(`     3. Choose:  ${path.join(appData, 'jsx', 'FigmaBridgeSetup.jsx')}`);
}

section('Bridge daemon');
const health2 = await new Promise((resolve) => {
  const req = net.connect(8787, '127.0.0.1');
  req.setTimeout(1500);
  req.on('connect', () => {
    req.end();
    resolve(true);
  });
  req.on('error', () => resolve(false));
  req.on('timeout', () => {
    req.destroy();
    resolve(false);
  });
});
if (health2) ok('listening on 127.0.0.1:8787');
else note('not running -- start it with start-bridge.cmd');

section('Workspace');
const ws = path.join(appData, 'workspace');
if (fs.existsSync(ws)) {
  const dirs = fs.readdirSync(ws, { withFileTypes: true }).filter((d) => d.isDirectory());
  let bytes = 0;
  for (const d of dirs) {
    for (const f of fs.readdirSync(path.join(ws, d.name))) {
      try {
        bytes += fs.statSync(path.join(ws, d.name, f)).size;
      } catch {}
    }
  }
  ok(`${dirs.length} asset(s), ${(bytes / 1024 / 1024).toFixed(1)} MB`);
} else {
  note('no workspace yet -- appears on the first edit');
}

console.log('\nNothing was modified.\n');
