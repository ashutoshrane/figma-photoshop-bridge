import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { DEFAULT_PORT } from '../../protocol/src/index.ts';

/**
 * All bridge state lives under %APPDATA%. Nothing is written to Program Files, which is
 * what keeps the whole install admin-free.
 */
const root = path.join(
  process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
  'FigmaPhotoshopBridge',
);

export const config = {
  root,
  jsxDir: path.join(root, 'jsx'),
  jsxPath: path.join(root, 'jsx', 'FigmaBridgeSave.jsx'),
  jsxConfigPath: path.join(root, 'jsx-config.json'),
  workspaceRoot: path.join(root, 'workspace'),
  receiptsDir: path.join(root, 'receipts'),
  logsDir: path.join(root, 'logs'),
  manifestPath: path.join(root, 'manifest.json'),
  /** Which Photoshop we drive, plus anything else a human may want to override. */
  settingsPath: path.join(root, 'settings.json'),
  /** Written by the Photoshop-side JSX; how Node knows the save hook is healthy. */
  statusPath: path.join(root, 'status.json'),
  pidPath: path.join(root, 'bridge.pid'),
  port: Number(process.env.FPB_PORT ?? DEFAULT_PORT),
};

export function ensureDirs(): void {
  for (const d of [
    config.root,
    config.jsxDir,
    config.workspaceRoot,
    config.receiptsDir,
    config.logsDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export function assetDir(assetId: string): string {
  return path.join(config.workspaceRoot, assetId);
}

/** Photoshop/ExtendScript wants forward slashes; File("C:\...") escapes badly. */
export function toPsPath(p: string): string {
  return p.replace(/\\/g, '/');
}
