import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import chokidar from 'chokidar';
import type { Receipt } from '../../../protocol/src/index.ts';
import { config, assetDir } from '../config.ts';

/**
 * Photoshop releases file handles slightly AFTER the write settles, so chokidar's
 * awaitWriteFinish (which watches size stability) can fire while the handle is still
 * held. Retrying on EBUSY/EPERM is what actually makes reads reliable.
 *
 * ENOENT is included because a rename can briefly race the watcher event.
 */
export async function readWithRetry(p: string, tries = 7): Promise<string> {
  // Starts at 15ms rather than 100ms: the overwhelmingly common case is that the file is
  // readable on the first try, and when it isn't the handle frees in a few milliseconds.
  // Backing off from 100ms added a tenth of a second to every contended save for nothing.
  let delay = 15;
  for (let i = 0; i < tries; i++) {
    try {
      return await fs.readFile(p, 'utf8');
    } catch (err: any) {
      const retryable = err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'ENOENT';
      if (!retryable || i === tries - 1) throw err;
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }
  throw new Error('unreachable');
}

export interface ExportEvent {
  receipt: Receipt;
  pngPath: string;
}

/**
 * Watch ONLY the receipts directory -- small JSON files written last, after the PNG has
 * been renamed into place. Watching the workspace itself would mean racing Photoshop's
 * non-atomic PSD writes for no benefit.
 */
export function watchReceipts(onExport: (e: ExportEvent) => void | Promise<void>) {
  const watcher = chokidar.watch(config.receiptsDir, {
    // false on purpose: replay receipts that were written while the bridge was down.
    ignoreInitial: false,
    depth: 0,
    // No awaitWriteFinish. It costs a fixed stabilityThreshold delay on every save, and
    // buys nothing here: receipts are a few hundred bytes written and closed in one go,
    // and the PNG they point at was renamed into place *before* the receipt existed.
    // readWithRetry below covers the residual EBUSY race far more cheaply.
    awaitWriteFinish: false,
  });

  watcher.on('add', async (p: string) => {
    if (!p.endsWith('.json')) return;
    try {
      const receipt = JSON.parse(await readWithRetry(p)) as Receipt;
      const pngPath = path.join(assetDir(receipt.assetId), receipt.png);

      // via === 'psd' means Photoshop deliberately exported nothing and the bridge will
      // render the image itself from the .psd composite -- so there is no file to wait on.
      if ((receipt as any).via !== 'psd') {
        // Validate before announcing: a receipt naming a file that isn't there yet is
        // worse than a slightly later delivery.
        await fs.stat(pngPath);
      }

      await onExport({ receipt, pngPath });

      // Consume it, so a bridge restart doesn't re-deliver stale exports.
      await fs.rm(p, { force: true });
    } catch (err) {
      // Never let one malformed receipt kill the watcher for every other asset.
      console.error(`[receipts] ignoring ${path.basename(p)}:`, (err as Error).message);
    }
  });

  return watcher;
}
