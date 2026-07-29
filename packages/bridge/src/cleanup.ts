import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from './config.ts';
import { store } from './store.ts';

/**
 * Delete working files so PSDs do not accumulate.
 *
 * Opt out with FPB_KEEP_PSD=1, which also preserves layers across sessions.
 *
 * The previous version polled `tasklist` every 10 seconds to notice Figma exiting, and
 * asked Photoshop over COM which documents were open before deleting anything. Both are
 * gone: the poll was the most suspicious thing in the process tree (a timed child process,
 * repeating forever), and the COM check has been replaced by changing WHEN cleanup runs
 * rather than how it decides.
 *
 * A note on an idea that looks right and is not: probing `source.psd` with an exclusive
 * open to test "is Photoshop using this?" does NOT work. Photoshop reads a PSD into memory
 * and closes the handle, so the probe succeeds for a document being actively edited and
 * would report it safe to delete. It is only useful for the narrower question of whether a
 * save is in flight right now, which is how EBUSY is used below.
 */

const STALE_MS = Number(process.env.FPB_STALE_HOURS ?? 24) * 60 * 60 * 1000;
const RECENT_MS = 60 * 60 * 1000;

export interface CleanupOptions {
  /** Only remove assets untouched for STALE_MS. Used on startup to catch crashes. */
  staleOnly?: boolean;
  /** assetIds with an edit in flight; never touched. */
  activeIds?: Iterable<string>;
}

export function cleanWorkspace(reason: string, opts: CleanupOptions = {}): void {
  if (process.env.FPB_KEEP_PSD) return;
  if (!fs.existsSync(config.workspaceRoot)) return;

  const active = new Set(opts.activeIds ?? []);
  const now = Date.now();
  let removed = 0;
  let skipped = 0;
  let bytes = 0;

  for (const entry of fs.readdirSync(config.workspaceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const dir = path.join(config.workspaceRoot, id);

    if (active.has(id)) {
      skipped++;
      continue;
    }

    let newest = 0;
    let size = 0;
    try {
      for (const f of fs.readdirSync(dir)) {
        const st = fs.statSync(path.join(dir, f));
        newest = Math.max(newest, st.mtimeMs);
        size += st.size;
      }
    } catch {
      continue;
    }

    if (opts.staleOnly && now - newest < STALE_MS) continue;
    if (!opts.staleOnly && now - newest < RECENT_MS) {
      // Touched in the last hour and the bridge is shutting down anyway -- leave it.
      skipped++;
      continue;
    }

    // Narrow but real: refuse to delete while Photoshop is mid-write on a save.
    const psd = path.join(dir, 'source.psd');
    if (fs.existsSync(psd)) {
      try {
        fs.closeSync(fs.openSync(psd, 'r+'));
      } catch (err: any) {
        if (err?.code === 'EBUSY' || err?.code === 'EPERM') {
          skipped++;
          continue;
        }
      }
    }

    try {
      fs.rmSync(dir, { recursive: true, force: true });
      store.remove(id);
      removed++;
      bytes += size;
    } catch (err) {
      console.warn(`[cleanup] could not remove ${id}: ${(err as Error).message}`);
      skipped++;
    }
  }

  if (removed || skipped) {
    console.log(
      `[cleanup] ${reason}: removed ${removed}, ${(bytes / 1024 / 1024).toFixed(1)} MB freed` +
        (skipped ? `, ${skipped} kept` : ''),
    );
  }
}

/** Catches anything left behind by a crash or a kill. */
export function sweepStaleOnStartup(): void {
  if (process.env.FPB_KEEP_PSD) {
    console.log('cleanup: disabled (FPB_KEEP_PSD) -- working files and layers are kept');
    return;
  }
  console.log(
    `cleanup: working files are removed when the bridge stops ` +
      `(FPB_KEEP_PSD=1 to keep layers between sessions)`,
  );
  cleanWorkspace('startup sweep', { staleOnly: true });
}
