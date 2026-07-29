/**
 * M1 walking skeleton -- exercises the whole Photoshop half of the bridge with no Figma
 * involved.
 *
 *   node src/poke.ts <image>            open a new asset for editing
 *   node src/poke.ts --asset <id>       reopen an existing asset (proves layer survival)
 *
 * Then edit in Photoshop and press Ctrl+S. Each save should print a new PNG within ~2s.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config, ensureDirs, assetDir } from './config.ts';
import { openForEdit } from './photoshop/open.ts';
import { notifierHealth } from './photoshop/status.ts';
import { locatePhotoshop, findInstalls } from './photoshop/locate.ts';
import { watchReceipts } from './watch/receipts.ts';

/** Magic-byte sniff. Figma stores the ORIGINAL upload, so this is not always a PNG. */
function sniff(buf: Buffer): { ext: string; mime: string } {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return { ext: 'png', mime: 'image/png' };
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8'))
    return { ext: 'gif', mime: 'image/gif' };
  return { ext: 'bin', mime: 'unknown' };
}

/** PNG dimensions straight from the IHDR chunk -- no decode, no native dependency. */
function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (buf.readUInt32BE(12) !== 0x49484452) return null; // "IHDR"
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function main() {
  ensureDirs();

  const args = process.argv.slice(2);
  let assetId: string;
  let sourceName = 'original.png';

  if (args[0] === '--asset') {
    assetId = args[1];
    if (!assetId || !fs.existsSync(assetDir(assetId))) {
      console.error(`No such asset: ${assetId}`);
      console.error(`Known assets: ${fs.readdirSync(config.workspaceRoot).join(', ') || '(none)'}`);
      process.exit(1);
    }
  } else {
    const input = args[0];
    if (!input) {
      console.error('usage: node src/poke.ts <image>   |   node src/poke.ts --asset <id>');
      process.exit(1);
    }
    const bytes = await fsp.readFile(input);
    const { ext, mime } = sniff(bytes);
    if (mime === 'unknown') {
      console.error(`Unsupported format. Figma image fills are PNG/JPEG/GIF only.`);
      process.exit(1);
    }
    const size = ext === 'png' ? pngSize(bytes) : null;

    assetId = randomUUID().replace(/-/g, '').slice(0, 12);
    await fsp.mkdir(assetDir(assetId), { recursive: true });
    sourceName = `original.${ext}`;
    await fsp.writeFile(path.join(assetDir(assetId), sourceName), bytes);

    console.log(`asset    ${assetId}`);
    console.log(`source   ${input} (${mime}, ${bytes.length} bytes${size ? `, ${size.width}x${size.height}` : ''})`);
  }

  // Start watching BEFORE Photoshop opens, so a very fast first save can't slip past.
  const t0 = Date.now();
  watchReceipts(({ receipt, pngPath }) => {
    const stat = fs.statSync(pngPath);
    console.log(
      `\n[+${((Date.now() - t0) / 1000).toFixed(1)}s] export seq=${receipt.seq}  ` +
        `${receipt.width}x${receipt.height}  ${stat.size} bytes` +
        `${receipt.downscaled ? '  (downscaled to fit 4096)' : ''}`,
    );
    console.log(`          ${pngPath}`);
  });

  const exe = locatePhotoshop();
  console.log(exe ? `photoshop  ${exe}` : 'photoshop  NOT FOUND');
  const { health, status } = notifierHealth();
  console.log(`save hook  ${health}${status?.psVersion ? ` (Photoshop ${status.psVersion})` : ''}`);
  if (health !== 'ok') {
    console.warn('  -> saves will produce nothing. Run: node scripts/doctor.mjs');
  }

  console.log('opening in photoshop...');
  const r = openForEdit(assetId, sourceName);
  console.log(`${r.created ? 'created' : 'reopened'}  ${r.detail}`);
  console.log(`\nEdit in Photoshop and press Ctrl+S. Ctrl+C here to stop.`);
  console.log(`Reopen later with:  node src/poke.ts --asset ${assetId}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

