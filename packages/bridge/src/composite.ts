import * as fs from 'node:fs';
import { readPsd, initializeCanvas } from 'ag-psd';
import { encodePng } from './png.ts';

/**
 * Extract Photoshop's own flattened composite from a .psd and re-encode it as PNG.
 *
 * This exists to keep image work off Photoshop's main thread. Exporting a PNG from inside
 * the save notifier froze Photoshop for ~4900ms on every Ctrl+S; reading the composite
 * here and encoding with zlib measures ~133ms, and Photoshop is free the instant the save
 * completes.
 *
 * It works because "Maximize PSD Compatibility" writes a fully-rendered flattened image
 * alongside the layer data. That composite is rendered by Photoshop, so smart objects,
 * adjustment layers, blend modes and layer effects are all already correct -- we are not
 * re-implementing Photoshop's compositor, just reading its output.
 *
 * Returns null when the PSD carries no composite (Maximize Compatibility off), so the
 * caller can fall back rather than silently shipping something wrong.
 */

let initialised = false;
function ensureInitialised(): void {
  if (initialised) return;
  // Only raw pixels are ever needed, so a plain object satisfies ag-psd. This avoids
  // node-canvas / @napi-rs/canvas and their native toolchain requirements entirely.
  initializeCanvas(
    () => {
      throw new Error('createCanvas unexpectedly required');
    },
    (width: number, height: number) =>
      ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as any,
  );
  initialised = true;
}

export interface CompositeResult {
  png: Buffer;
  width: number;
  height: number;
  parseMs: number;
  encodeMs: number;
}

export function compositeToPng(psdPath: string): CompositeResult | null {
  ensureInitialised();
  if (!fs.existsSync(psdPath)) return null;

  const buf = fs.readFileSync(psdPath);

  let t = Date.now();
  const doc = readPsd(buf, {
    useImageData: true,
    skipLayerImageData: true, // we only want the composite
    skipThumbnail: true,
  });
  const parseMs = Date.now() - t;

  const img = (doc as any).imageData as
    | { width: number; height: number; data: Uint8ClampedArray }
    | undefined;
  if (!img || !img.data || !img.data.length) return null;

  t = Date.now();
  // filter 1 (Sub) + level 3 measured as the best speed/size balance: 133ms end to end
  // versus 313ms at level 6 for only ~12% less data, over a loopback socket where size
  // is close to free.
  const png = encodePng(img.data, img.width, img.height, { filter: 1, level: 3 });
  const encodeMs = Date.now() - t;

  return { png, width: img.width, height: img.height, parseMs, encodeMs };
}
