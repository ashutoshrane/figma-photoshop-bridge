/**
 * Remove the bridge completely. Pure Node, no admin rights.
 *
 *   uninstall.cmd          (or: node scripts/uninstall.mjs)
 *
 * Flags: --keep-files   keep %APPDATA%\FigmaPhotoshopBridge (your working PSDs)
 *        --keep-deps    keep node_modules and the built plugin
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const bridgeDir = path.join(repo, 'packages', 'bridge');
const appData = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'FigmaPhotoshopBridge');

const keepFiles = process.argv.includes('--keep-files');
const keepDeps = process.argv.includes('--keep-deps');

const C = { cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', off: '\x1b[0m' };
const step = (m) => console.log(`\n${C.cyan}== ${m}${C.off}`);
const ok = (m) => console.log(`   ${C.green}[ok]${C.off}   ${m}`);
const note = (m) => console.log(`   ${C.yellow}[note]${C.off} ${m}`);

step('Stopping the bridge');
// Inlined rather than importing stop.mjs: that module calls process.exit() when it is
// done, which would take the uninstaller down with it.
const port = Number(process.env.FPB_PORT ?? 8787);
const running = await new Promise((resolve) => {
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
if (running?.pid) {
  try {
    process.kill(running.pid, 'SIGTERM');
    ok(`stopped pid ${running.pid}`);
  } catch (err) {
    note(`could not stop pid ${running.pid}: ${err.message}`);
  }
} else {
  ok('not running');
}

step('Removing the Photoshop save hook');
const uninstallJsx = path.join(appData, 'jsx', 'FigmaBridgeUninstall.jsx');
let exe = null;
try {
  const locate = await import(pathToFileURL(path.join(bridgeDir, 'src', 'photoshop', 'locate.ts')).href);
  exe = locate.locatePhotoshop();
} catch (err) {
  note(`Photoshop lookup failed: ${err.message}`);
}

if (exe && fs.existsSync(uninstallJsx)) {
  spawn(exe, [path.resolve(uninstallJsx)], { detached: true, stdio: 'ignore' }).unref();
  ok('asked Photoshop to remove it');
  note('If Photoshop was already running it may have ignored that -- run this by hand:');
  note(`  File > Scripts > Browse... > ${uninstallJsx}`);
} else {
  note('Photoshop not found; remove the hook via File > Scripts > Script Events Manager');
}
// Belt and braces: a notifier pointing at a missing file is inert, so deleting the target
// disables the hook even if Photoshop never gets the message.
try {
  fs.rmSync(path.join(appData, 'jsx', 'FigmaBridgeSave.jsx'), { force: true });
  ok('deleted the hook script (an orphaned notifier does nothing)');
} catch {}

step('Working files');
if (keepFiles) {
  note(`kept ${appData}`);
} else if (fs.existsSync(appData)) {
  let bytes = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else
        try {
          bytes += fs.statSync(p).size;
        } catch {}
    }
  };
  try {
    walk(appData);
  } catch {}
  fs.rmSync(appData, { recursive: true, force: true });
  ok(`removed ${appData} (${(bytes / 1024 / 1024).toFixed(1)} MB)`);
} else {
  ok('already absent');
}

step('Build output');
if (keepDeps) {
  note('kept node_modules and dist');
} else {
  for (const rel of [
    'packages/bridge/node_modules',
    'packages/figma-plugin/node_modules',
    'packages/figma-plugin/dist',
  ]) {
    const p = path.join(repo, rel);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
      ok(`removed ${rel}`);
    }
  }
}

console.log(`\n${C.cyan}--------------------------------------------------------${C.off}`);
console.log(`${C.cyan} Removed.${C.off}`);
console.log(`${C.cyan}--------------------------------------------------------${C.off}\n`);
console.log(' Still to do by hand (no API for it):');
console.log('   Figma: Plugins > Development > Manage plugins in development > remove');
console.log('');
console.log(' Photoshop preferences were left alone -- "Maximize PSD Compatibility" is a');
console.log(' Photoshop setting, not something this tool owns.');
console.log('');
console.log(' Reinstall with:  install.cmd\n');

process.exit(0);

