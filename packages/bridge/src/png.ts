import * as zlib from 'node:zlib';

/**
 * Minimal PNG encoder built on Node's zlib.
 *
 * Exists because Photoshop's own PNG encoder is the single slowest thing in the round
 * trip -- ~4900ms for a 1080x1080 image, during which Photoshop's UI is frozen. Encoding
 * here instead moves that work off Photoshop's main thread entirely, and is an order of
 * magnitude faster besides.
 *
 * Only what we need: 8-bit RGBA, non-interlaced.
 */

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crc]);
}

export interface EncodeOptions {
  /** zlib level 0-9. Higher is smaller but slower; 6 is zlib's own default. */
  level?: number;
  /** PNG filter: 0 = None (fastest), 1 = Sub, 4 = Paeth (best ratio, slowest). */
  filter?: 0 | 1 | 4;
}

export function encodePng(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  opts: EncodeOptions = {},
): Buffer {
  const level = opts.level ?? 6;
  const filter = opts.filter ?? 1;
  const stride = width * 4;

  // PNG stores one filter-type byte per scanline, ahead of that line's pixels.
  const raw = Buffer.alloc((stride + 1) * height);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[p++] = filter;
    if (filter === 0) {
      raw.set(rgba.subarray(rowStart, rowStart + stride), p);
      p += stride;
    } else if (filter === 1) {
      // Sub: difference from the pixel to the left. Cheap, and markedly better than
      // None on photographic content.
      for (let x = 0; x < stride; x++) {
        const left = x >= 4 ? rgba[rowStart + x - 4] : 0;
        raw[p++] = (rgba[rowStart + x] - left) & 0xff;
      }
    } else {
      const prevStart = rowStart - stride;
      for (let x = 0; x < stride; x++) {
        const a = x >= 4 ? rgba[rowStart + x - 4] : 0;
        const b = y > 0 ? rgba[prevStart + x] : 0;
        const c = x >= 4 && y > 0 ? rgba[prevStart + x - 4] : 0;
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        raw[p++] = (rgba[rowStart + x] - pred) & 0xff;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
