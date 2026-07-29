import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { locatePhotoshop } from './locate.ts';

export class PhotoshopLaunchError extends Error {
  code = 'PS_LAUNCH_FAILED' as const;
}

/**
 * Open a document in Photoshop.
 *
 * This is the entire Photoshop automation surface at runtime. It is deliberately the
 * dumbest possible mechanism: hand the executable a document path, exactly as Explorer
 * does when you double-click a .psd.
 *
 * Why not pass a .jsx script instead: that argument is undocumented and is frequently
 * DROPPED when Photoshop is already running (single-instance IPC handoff), which is the
 * common case. It fails silently with no exit code to detect. A document path uses the
 * ordinary shell-open route, which is built to reach the running instance — verified here
 * at 6/6 warm opens, and reopening an already-open document activates it rather than
 * duplicating it.
 */
export function openInPhotoshop(documentPath: string): void {
  const exe = locatePhotoshop();
  if (!exe) {
    throw new PhotoshopLaunchError(
      'Photoshop was not found. Set FPB_PHOTOSHOP_EXE to the full path of Photoshop.exe.',
    );
  }
  if (!fs.existsSync(documentPath)) {
    throw new PhotoshopLaunchError(`Document not found: ${documentPath}`);
  }

  // Backslashes matter: Photoshop silently ignores forward-slash paths on the command
  // line. path.resolve normalises them on Windows.
  const abs = path.resolve(documentPath);

  // No windowsHide — we WANT Photoshop visible, and hiding a spawned process is itself a
  // flagged pattern. detached + unref so the daemon never owns Photoshop's lifetime and
  // closing the bridge never closes the user's editor.
  const child = spawn(exe, [abs], { detached: true, stdio: 'ignore' });
  child.on('error', (err) => {
    console.error(`[photoshop] launch failed: ${err.message}`);
  });
  child.unref();
}
