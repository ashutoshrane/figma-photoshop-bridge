import * as fs from 'node:fs';
import * as path from 'node:path';
import { writePsdBuffer, initializeCanvas } from 'ag-psd';
import { decodePng } from '../alpha.ts';

/**
 * Author the working `source.psd` in Node, rather than asking Photoshop to convert the
 * image for us.
 *
 * This is what removes PowerShell from the runtime path. Previously the bridge sent
 * ExtendScript over COM to open the raster and `saveAs` it to PSD; now we write the PSD
 * directly and simply hand Photoshop a document to open — the same handoff as
 * double-clicking the file, which is reliable even against an already-running Photoshop.
 *
 * It also deletes work that only existed to fight COM: no background-layer promotion
 * (noBackground guarantees a normal layer), and no `saveAs(asCopy=false)` rebind trick
 * (the open document IS source.psd from the first moment, so the user's first Ctrl+S is
 * already a PSD save).
 */

let canvasReady = false;
function ensureCanvas(): void {
  if (canvasReady) return;
  // ag-psd only calls createCanvas when it has to rasterise. Supplying imageData for both
  // the layer and the composite, with generateThumbnail off, means it never does — so a
  // plain object stands in and we avoid node-canvas and its native toolchain entirely.
  initializeCanvas(
    () => {
      throw new Error('ag-psd unexpectedly required a real canvas');
    },
    (width: number, height: number) =>
      ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as any,
  );
  canvasReady = true;
}

export class PsdAuthorError extends Error {
  code = 'UNSUPPORTED_FORMAT' as const;
}

export interface AuthoredPsd {
  psdPath: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  ms: number;
}

/**
 * Write `<dir>/source.psd` from PNG bytes. Overwrites atomically via rename so a crash
 * mid-write can never leave Photoshop a truncated document to open.
 */
export function authorPsd(dir: string, png: Buffer): AuthoredPsd {
  ensureCanvas();
  const t0 = Date.now();

  const img = decodePng(png);
  if (!img) {
    throw new PsdAuthorError(
      'Could not decode that image. Expected an 8-bit, non-interlaced PNG.',
    );
  }

  const { width, height, rgba } = img;
  const imageData = { width, height, data: rgba } as any;

  const buf = writePsdBuffer(
    {
      width,
      height,
      children: [
        { name: 'Layer 0', top: 0, left: 0, right: width, bottom: height, imageData },
      ],
      // The composite is what Photoshop shows before it re-saves, and what Explorer uses
      // for thumbnails. Photoshop rewrites it on the first save.
      imageData,
      imageResources: {
        resolutionInfo: {
          horizontalResolution: 72,
          horizontalResolutionUnit: 'PPI',
          widthUnit: 'Inches',
          verticalResolution: 72,
          verticalResolutionUnit: 'PPI',
          heightUnit: 'Inches',
        },
        // Declare the document deliberately untagged. Without this, a Prepress colour
        // setup ("Missing Profiles: Ask When Opening") raises a modal the moment the
        // document opens, which would hang the user with no clue why.
        iccUntaggedProfile: true,
      },
    } as any,
    {
      // Guarantees a normal layer rather than an opaque Background, so the user can erase
      // to transparency immediately and alpha survives the round trip.
      noBackground: true,
      generateThumbnail: false,
      compress: true,
    } as any,
  );

  const psdPath = path.join(dir, 'source.psd');
  const tmp = psdPath + '.tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, psdPath);

  return { psdPath, width, height, hasAlpha: img.hasAlpha, ms: Date.now() - t0 };
}
