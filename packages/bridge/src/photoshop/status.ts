import * as fs from 'node:fs';
import { config } from '../config.ts';

/**
 * Health of the Photoshop side, read from a file the JSX writes.
 *
 * This replaces a COM call that ran on every WebSocket connect. Besides removing a
 * PowerShell spawn from the hot path, it is strictly more informative: the old probe
 * returned "unknown" whenever Photoshop simply wasn't running, so a correctly-installed
 * hook and a missing one looked identical.
 *
 * status.json is written by FigmaBridgeSetup.jsx at registration and refreshed by
 * FigmaBridgeSave.jsx on every save, so a stale timestamp is itself a signal.
 */

export interface PhotoshopStatus {
  psVersion?: string;
  notifierRegistered?: boolean;
  notifiersEnabled?: boolean;
  maximizeCompatibility?: boolean;
  jsxVersion?: number;
  ts?: number;
}

/** Bump when FigmaBridgeSave.jsx changes in a way that needs re-registration. */
export const CURRENT_JSX_VERSION = 2;

export type NotifierHealth = 'ok' | 'missing' | 'stale' | 'unknown';

export function readStatus(): PhotoshopStatus | null {
  try {
    return JSON.parse(fs.readFileSync(config.statusPath, 'utf8')) as PhotoshopStatus;
  } catch {
    return null;
  }
}

export function notifierHealth(): { health: NotifierHealth; status: PhotoshopStatus | null } {
  const status = readStatus();

  if (!status) {
    // Grace rule: a working install that predates status.json shouldn't be nagged. If the
    // hook has produced exports recently, it is plainly alive.
    return { health: recentlyProducedExports() ? 'ok' : 'missing', status: null };
  }
  if (!status.notifierRegistered || !status.notifiersEnabled) {
    return { health: 'missing', status };
  }
  if ((status.jsxVersion ?? 0) < CURRENT_JSX_VERSION) {
    return { health: 'stale', status };
  }
  return { health: 'ok', status };
}

/** Did any asset export within the last week? Cheap proxy for "the hook works". */
function recentlyProducedExports(): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8'));
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    return Object.values(manifest.assets ?? {}).some(
      (a: any) => typeof a.lastExportedAt === 'number' && a.lastExportedAt > weekAgo,
    );
  } catch {
    return false;
  }
}
