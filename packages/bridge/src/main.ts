/**
 * Bridge daemon entry point.
 *
 *   node src/main.ts
 *
 * Keep this running while you work. It owns the persistent half of the system: the Figma
 * plugin can be closed and reopened freely (Figma only allows one plugin at a time, so
 * users WILL close it), and any export that lands meanwhile is queued and replayed.
 *
 * The only process this ever spawns is Photoshop, with a document path.
 */
import * as fs from 'node:fs';
import { ensureDirs, config } from './config.ts';
import { startServer, deliverExport, activeAssetIds } from './server.ts';
import { watchReceipts } from './watch/receipts.ts';
import { locatePhotoshop, findInstalls } from './photoshop/locate.ts';
import { cleanWorkspace, sweepStaleOnStartup } from './cleanup.ts';
import { notifierHealth } from './photoshop/status.ts';

ensureDirs();

const exe = locatePhotoshop();
if (exe) {
  const all = findInstalls();
  console.log(`photoshop: ${exe}${all.length > 1 ? `  (${all.length} installs found)` : ''}`);
} else {
  console.log('photoshop: NOT FOUND -- set FPB_PHOTOSHOP_EXE to Photoshop.exe');
}
console.log(`workspace: ${config.workspaceRoot}`);

const { health } = notifierHealth();
if (health !== 'ok') {
  console.log(`save hook: ${health.toUpperCase()} -- run: node scripts/doctor.mjs`);
}

sweepStaleOnStartup();

startServer();

watchReceipts(({ receipt }) => {
  deliverExport(receipt);
});

try {
  fs.writeFileSync(config.pidPath, String(process.pid), 'utf8');
} catch {}

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Synchronous on purpose: Node force-exits roughly 10s after SIGHUP, and closing the
  // console window is exactly the user saying "I'm done".
  try {
    cleanWorkspace(`bridge stopped (${signal})`, { activeIds: activeAssetIds() });
  } catch (err) {
    console.error('[cleanup]', (err as Error).message);
  }
  try {
    fs.rmSync(config.pidPath, { force: true });
  } catch {}
  console.log('bridge stopped.');
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// Raised on Windows when the console window is closed.
process.on('SIGHUP', () => shutdown('SIGHUP'));
