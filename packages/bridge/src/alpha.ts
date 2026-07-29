import * as zlib from 'node:zlib';

/**
 * Minimal PNG decoder.
 *
 * Two jobs, one pass:
 *  - decodePng() gives the raw RGBA needed to author a .psd with ag-psd
 *  - pngHasTransparency() decides PNG vs JPEG on the return trip
 *
 * Checking the IHDR colour type is not enough for the second question: Figma stores every
 * image fill as RGBA, so colour type is always 6 and says nothing about whether any pixel
 * is actually transparent. Only the pixels answer that.
 *
 * Pure Node — zlib is built in, so this needs no image library and no native module.
 */

export interface DecodedPng {
  width: number;
  height: number;
  /** Straight (non-premultiplied) 8-bit RGBA, row-major. */
  rgba: Uint8ClampedArray;
  /** True if any pixel is less than fully opaque. */
  hasAlpha: boolean;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function isPng(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

/**
 * Decode an 8-bit non-interlaced PNG. Returns null for anything else — the plugin
 * normalises to exactly this flavour before sending, so the unsupported cases are
 * genuinely unexpected rather than routine.
 */
export function decodePng(buf: Buffer): DecodedPng | null {
  if (!isPng(buf)) return null;

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colourType = buf[25];
  const interlace = buf[28];

  // Adam7 de-interleaving is not worth implementing for images we produce ourselves.
  if (interlace !== 0 || bitDepth !== 8) return null;

  const channels = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : colourType === 0 ? 1 : 0;
  if (channels === 0) return null; // palette (3) — normalised away upstream

  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(collectIdat(buf));
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;

  const rgba = new Uint8ClampedArray(width * height * 4);
  let hasAlpha = false;

  // PNG scanlines are filtered relative to the previous line, so they must be
  // reconstructed in order; there is no shortcut to reading pixels directly.
  let prev = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const line = Buffer.from(raw.subarray(pos, pos + stride));
    pos += stride;
    unfilter(filter, line, prev, channels);

    let o = y * width * 4;
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      let r: number, g: number, b: number, a: number;
      switch (channels) {
        case 4: r = line[s]; g = line[s + 1]; b = line[s + 2]; a = line[s + 3]; break;
        case 3: r = line[s]; g = line[s + 1]; b = line[s + 2]; a = 255; break;
        case 2: r = g = b = line[s]; a = line[s + 1]; break;
        default: r = g = b = line[s]; a = 255; break;
      }
      if (a < 255) hasAlpha = true;
      rgba[o++] = r;
      rgba[o++] = g;
      rgba[o++] = b;
      rgba[o++] = a;
    }
    prev = line;
  }

  return { width, height, rgba, hasAlpha };
}

/**
 * Cheaper transparency test that stops at the first non-opaque pixel.
 * Returns true when uncertain — a needlessly slow PNG export is much better than
 * silently flattening someone's cut-out onto black.
 */
export function pngHasTransparency(buf: Buffer): boolean {
  try {
    if (!isPng(buf)) return false;
    const colourType = buf[25];
    if (colourType !== 4 && colourType !== 6) return hasChunk(buf, 'tRNS');
    const decoded = decodePng(buf);
    return decoded ? decoded.hasAlpha : true;
  } catch {
    return true;
  }
}

function hasChunk(buf: Buffer, name: string): boolean {
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (type === name) return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    pos += 12 + len;
  }
  return false;
}

function collectIdat(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (type === 'IDAT') parts.push(buf.subarray(pos + 8, pos + 8 + len));
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  return Buffer.concat(parts);
}

/** In-place reconstruction of one scanline. Filter types per the PNG spec, section 9. */
function unfilter(filter: number, line: Buffer, prev: Buffer, bpp: number): void {
  const n = line.length;
  switch (filter) {
    case 0:
      return;
    case 1: // Sub
      for (let i = bpp; i < n; i++) line[i] = (line[i] + line[i - bpp]) & 0xff;
      return;
    case 2: // Up
      for (let i = 0; i < n; i++) line[i] = (line[i] + prev[i]) & 0xff;
      return;
    case 3: // Average
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? line[i - bpp] : 0;
        line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xff;
      }
      return;
    case 4: // Paeth
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? line[i - bpp] : 0;
        const up = prev[i];
        const upLeft = i >= bpp ? prev[i - bpp] : 0;
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        line[i] = (line[i] + pred) & 0xff;
      }
      return;
    default:
      throw new Error(`bad PNG filter ${filter}`);
  }
}
