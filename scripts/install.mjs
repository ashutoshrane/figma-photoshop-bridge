/**
 * Installer. Pure Node — no PowerShell, no execution policy, nothing to bypass.
 *
 *   install.cmd            (or: node scripts/install.mjs)
 *
 * There is deliberately no autostart option: an unsigned script plus a persistence entry
 * is the "bypass + persistence" pattern enterprise EDR flags, and nothing here needs to
 * survive a logout. Start the bridge with start-bridge.cmd when you want it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import * as os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const bridgeDir = path.join(repo, 'packages', 'bridge');
const pluginDir = path.join(repo, 'packages', 'figma-plugin');
const jsxSrcDir = path.join(repo, 'packages', 'photoshop-jsx', 'src');

const appData = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'FigmaPhotoshopBridge');
const jsxDir = path.join(appData, 'jsx');

const C = { cyan: '\x1b[36m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', dim: '\x1b[2m', off: '\x1b[0m' };
const step = (m) => console.log(`\n${C.cyan}== ${m}${C.off}`);
const ok = (m) => console.log(`   ${C.green}[ok]${C.off}   ${m}`);
const bad = (m) => console.log(`   ${C.red}[FAIL]${C.off} ${m}`);
const note = (m) => console.log(`   ${C.yellow}[note]${C.off} ${m}`);

let failed = false;

// ----------------------------------------------------------------- prerequisites

step('Checking prerequisites');

// We are Node, so there is nothing to shell out to in order to ask its version.
const [maj, min] = process.versions.node.split('.').map(Number);
// 22.18 is where Node runs .ts directly with no flag, which is why the daemon needs no
// build step. Earlier 22.x fails at startup with "Unknown file extension .ts".
if (maj < 22 || (maj === 22 && min < 18)) {
  bad(`Node ${process.versions.node} is too old. Need 22.18 or newer.`);
  failed = true;
} else {
  ok(`Node ${process.versions.node}`);
}

const { findInstalls } = await import(pathToFileURL(path.join(bridgeDir, 'src', 'photoshop', 'locate.ts')).href);
const installs = findInstalls();
if (!installs.length) {
  bad('Photoshop not found under any Program Files\\Adobe folder.');
  note('If it is installed elsewhere, set FPB_PHOTOSHOP_EXE to the full path of Photoshop.exe.');
  failed = true;
} else {
  for (const i of installs) ok(`${i.label}${i === installs[0] ? '  <- will be used' : ''}`);
  if (installs.length > 1) {
    note('Several versions installed. Override by editing photoshopExe in:');
    note(`  ${path.join(appData, 'settings.json')}`);
  }
}

const figma = path.join(process.env.LOCALAPPDATA ?? '', 'Figma', 'Figma.exe');
if (fs.existsSync(figma)) ok('Figma desktop app');
else note('Figma desktop app not found. The browser version is NOT supported.');

// Bind-test rather than enumerate: it answers the question we actually have, and spawns
// no process to do it.
const portFree = await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.once('listening', () => s.close(() => resolve(true)));
  s.listen(8787, '127.0.0.1');
});
if (portFree) ok('Port 8787 free');
else note('Port 8787 is in use. The bridge may already be running, or set FPB_PORT.');

if (failed) {
  console.log(`\n${C.red}Prerequisites missing - stopping.${C.off}\n`);
  process.exit(1);
}

// ----------------------------------------------------------------- dependencies

/** Run npm through its own JS entry point: the process tree stays node -> node. */
function npm(args, cwd) {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(cli)) {
    return spawnSync(process.execPath, [cli, ...args], { cwd, stdio: 'inherit' });
  }
  // nvm/volta layouts put npm elsewhere; fall back to the shim and say so.
  note('npm-cli.js not found next to node; using npm.cmd');
  return spawnSync('npm.cmd', args, { cwd, stdio: 'inherit', shell: false });
}

step('Installing dependencies');
for (const [dir, label] of [[bridgeDir, 'bridge'], [pluginDir, 'figma plugin']]) {
  const r = npm(['install', '--no-fund', '--no-audit', '--loglevel=error'], dir);
  if (r.status !== 0) {
    bad(`npm install failed in ${label}`);
    process.exit(1);
  }
  ok(label);
}

step('Building the Figma plugin');
// The build script IS `node esbuild.mjs`, so call it directly instead of via npm.
const build = spawnSync(process.execPath, ['esbuild.mjs'], { cwd: pluginDir, stdio: 'inherit' });
if (build.status !== 0) {
  bad('plugin build failed');
  process.exit(1);
}
ok('dist/code.js + dist/ui.html');

// ----------------------------------------------------------------- workspace

step('Creating the workspace');
const { ensureDirs, config } = await import(pathToFileURL(path.join(bridgeDir, 'src', 'config.ts')).href);
ensureDirs();
ok(appData);

for (const name of ['FigmaBridgeSave.jsx', 'FigmaBridgeSetup.jsx', 'FigmaBridgeUninstall.jsx']) {
  fs.copyFileSync(path.join(jsxSrcDir, name), path.join(jsxDir, name));
  ok(`copied ${name}`);
}

// Node never emits a BOM, which the old PowerShell installer had to work around
// explicitly -- the .jsx parses this with eval and a BOM is a silent syntax error.
fs.writeFileSync(
  config.jsxConfigPath,
  JSON.stringify(
    {
      workspaceRoot: config.workspaceRoot.replace(/\\/g, '/'),
      receiptsDir: config.receiptsDir.replace(/\\/g, '/'),
      version: 1,
      debug: process.argv.includes('--trace'),
    },
    null,
    2,
  ),
  'utf8',
);
ok('jsx-config.json');

// ----------------------------------------------------------------- legacy cleanup

const legacy = [
  path.join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Figma Photoshop Bridge.lnk'),
  ...['install.ps1', 'uninstall.ps1', 'bridge-setup.ps1', 'diagnose.ps1', 'start-hidden.vbs'].map((f) => path.join(here, f)),
];
const removed = legacy.filter((p) => fs.existsSync(p));
if (removed.length) {
  step('Removing files from previous versions');
  for (const p of removed) {
    try {
      fs.rmSync(p, { force: true });
      ok(`removed ${path.basename(p)}`);
    } catch {
      note(`could not remove ${p}`);
    }
  }
  note('PowerShell scripts and the autostart shortcut are gone: both were flagged by');
  note('enterprise security tooling. Nothing needs them any more.');
}

// ----------------------------------------------------------------- photoshop hook

step('Registering the Photoshop save hook');
const setupJsx = path.join(jsxDir, 'FigmaBridgeSetup.jsx');
const { locatePhotoshop } = await import(pathToFileURL(path.join(bridgeDir, 'src', 'photoshop', 'locate.ts')).href);
const exe = locatePhotoshop();

let hookOk = false;
if (exe) {
  try {
    fs.rmSync(config.statusPath, { force: true });
  } catch {}
  // Backslashes matter: Photoshop silently ignores forward-slash script paths.
  spawn(exe, [path.resolve(setupJsx)], { detached: true, stdio: 'ignore' }).unref();
  process.stdout.write('   waiting for Photoshop to confirm');
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    process.stdout.write('.');
    try {
      const s = JSON.parse(fs.readFileSync(config.statusPath, 'utf8'));
      if (s.notifierRegistered) {
        hookOk = true;
        console.log('');
        ok(`registered and verified (Photoshop ${s.psVersion})`);
        break;
      }
    } catch {}
  }
  if (!hookOk) console.log('');
}

if (!hookOk) {
  // Not an error. Photoshop drops the script argument when it is already running, which
  // is expected rather than exceptional -- and everything else already succeeded.
  note('Could not confirm automatically. Finish it by hand (about 20 seconds):');
  console.log('');
  console.log(`     1. Open Photoshop`);
  console.log(`     2. File > Scripts > Browse...`);
  console.log(`     3. Choose:  ${setupJsx}`);
  console.log('');
  note('Then check it worked with:  node scripts\\doctor.mjs');
}

// ----------------------------------------------------------------- done

console.log(`\n${C.cyan}--------------------------------------------------------${C.off}`);
console.log(`${C.cyan} Installed.${C.off}`);
console.log(`${C.cyan}--------------------------------------------------------${C.off}\n`);
console.log(` 1. Start the bridge -- double-click:`);
console.log(`      ${path.join(repo, 'start-bridge.cmd')}`);
console.log(`${C.dim}    Leave the window open while you work; close it to stop.${C.off}`);
console.log(`\n 2. In FIGMA DESKTOP:`);
console.log(`      Plugins -> Development -> Import plugin from manifest...`);
console.log(`      ${path.join(pluginDir, 'manifest.json')}`);
console.log(`\n Then select an image layer and run the plugin. It connects on its own.\n`);
console.log(`${C.dim} Check everything with:  node scripts\\doctor.mjs${C.off}\n`);
