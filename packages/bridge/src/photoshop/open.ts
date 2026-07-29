import * as fs from 'node:fs';
import * as path from 'node:path';
import { assetDir } from '../config.ts';
import { authorPsd } from './psd.ts';
import { openInPhotoshop } from './launch.ts';

export interface OpenResult {
  psdPath: string;
  /** True when we authored the PSD rather than reopening an existing one. */
  created: boolean;
  detail: string;
}

/**
 * Get the asset's working document open in Photoshop.
 *
 * First edit: Node authors source.psd from the bytes Figma sent, then hands the path to
 * Photoshop. Re-edit: the PSD already exists, so we skip straight to opening it — layers
 * and all, exactly as the user left it.
 *
 * There is no scripting here at all any more. Photoshop natively activates an
 * already-open document rather than opening it twice, and the file-open handoff brings it
 * to the front, so the ExtendScript that used to do both is gone.
 */
export function openForEdit(assetId: string, sourceFileName: string): OpenResult {
  const dir = assetDir(assetId);
  const psdPath = path.join(dir, 'source.psd');

  let created = false;
  let detail: string;

  if (fs.existsSync(psdPath)) {
    detail = 'Reopened your working file';
  } else {
    const raster = path.join(dir, sourceFileName);
    if (!fs.existsSync(raster)) {
      throw new Error(`Source image missing: ${raster}`);
    }
    const authored = authorPsd(dir, fs.readFileSync(raster));
    created = true;
    detail = `Prepared ${authored.width}x${authored.height} document in ${authored.ms}ms`;
  }

  openInPhotoshop(psdPath);
  return { psdPath, created, detail };
}
