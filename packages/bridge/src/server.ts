import * as http from 'node:http';
import * as fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from './config.ts';
import { store, assetFilePath, type AssetRecord } from './store.ts';
import { openForEdit } from './photoshop/open.ts';
import { locatePhotoshop } from './photoshop/locate.ts';
import { notifierHealth } from './photoshop/status.ts';
import { pngHasTransparency } from './alpha.ts';
import { compositeToPng } from './composite.ts';
import {
  PROTOCOL_VERSION,
  type C2S,
  type S2C,
  type JobResult,
  type Receipt,
} from '../../protocol/src/index.ts';

/** Six digits, shown once in the console. The plugin iframe cannot read our disk. */
const pairingCode = String(Math.floor(100000 + Math.random() * 900000));
const token = randomBytes(24).toString('hex');

interface Client {
  ws: WebSocket;
  fileKey: string;
  authed: boolean;
  /** Set between an `edit.start` envelope and the binary frame that follows it. */
  awaiting: { jobId: string; assetId: string | null; rec: Partial<AssetRecord>; at: number } | null;
}

const clients = new Set<Client>();
/** assetId -> the job currently open for it. */
const activeJobs = new Map<string, { jobId: string; fileKey: string }>();

function send(ws: WebSocket, msg: S2C): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/**
 * Does this image carry real transparency?
 *
 * This decides PNG vs JPEG for the return trip, and that choice is worth ~20x in export
 * time (measured: 4941ms PNG vs 236ms JPEG for the same 1080x1080 document). JPEG is
 * safe for opaque images because every export re-encodes from the lossless PSD master --
 * there is no generational loss across repeated saves.
 */
function hasAlpha(buf: Buffer): boolean {
  // Note: checking the IHDR colour type is NOT sufficient. Figma stores every image fill
  // as RGBA (colour type 6) whether or not any pixel is transparent, so the channel's
  // presence tells us nothing -- we have to look at the actual pixels.
  if (buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return pngHasTransparency(buf);
  }
  // GIF supports a transparent index; assume yes rather than silently flattening it.
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return true;
  // JPEG has no alpha channel at all.
  return false;
}

function sniffExt(buf: Buffer): string | null {
  if (buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  return null;
}

export function startServer() {
  const server = http.createServer(async (req, res) => {
    // The plugin iframe has a null origin, and Chrome gates public->private requests.
    // Desktop Figma needs none of this; it is here so the browser path and curl both work.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${config.port}`);

    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: PROTOCOL_VERSION, pid: process.pid }));
      return;
    }

    // /asset/<token>/<assetId>/<seq>.png
    //
    // The token lives in the PATH, not a query string. figma.createImageAsync() takes no
    // headers, and Figma's allowedDomains matcher rejected the "?k=..." form outright.
    const m = url.pathname.match(/^\/asset\/([a-f0-9]+)\/([\w-]+)\/(\d+)\.(png|jpg)$/);
    if (m) {
      if (m[1] !== token) {
        res.writeHead(401).end('bad token');
        return;
      }
      const p = assetFilePath(m[2], `out.${m[3]}.${m[4]}`, Number(m[3]));
      if (!fs.existsSync(p)) {
        res.writeHead(404).end('no such export');
        return;
      }
      const body = fs.readFileSync(p);
      res.writeHead(200, {
        'content-type': m[4] === 'jpg' ? 'image/jpeg' : 'image/png',
        'content-length': body.length,
      });
      res.end(body);
      return;
    }

    res.writeHead(404).end('not found');
  });

  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    const client: Client = { ws, fileKey: '', authed: false, awaiting: null };
    clients.add(client);

    ws.on('message', async (data, isBinary) => {
      try {
        if (isBinary) {
          await onBinary(client, data as Buffer);
          return;
        }
        const msg = JSON.parse(data.toString()) as C2S;
        await onJson(client, msg);
      } catch (err) {
        console.error('[ws]', (err as Error).message);
        send(ws, { t: 'error', code: 'PS_LAUNCH_FAILED', message: (err as Error).message });
      }
    });

    ws.on('close', () => clients.delete(client));
    ws.on('error', () => clients.delete(client));
  });

  // ws re-emits the HTTP server's errors on the WebSocketServer, so without this listener
  // an EADDRINUSE still crashes as an unhandled 'error' event despite the handler below.
  wss.on('error', () => {});

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      // Easy to hit once autostart is enabled and you also start one by hand.
      console.error(
        `\n  Port ${config.port} is already in use.\n` +
          `  The bridge is probably already running -- check http://localhost:${config.port}/health\n` +
          `  Use a different port with:  set FPB_PORT=8788 && node src/main.ts\n` +
          `  (a custom port must also be added to the plugin manifest's allowedDomains)\n`,
      );
      process.exit(1);
    }
    throw err;
  });

  server.listen(config.port, '127.0.0.1', () => {
    console.log(`\n  Figma <-> Photoshop bridge`);
    console.log(`  listening on 127.0.0.1:${config.port} (loopback only)\n`);
    if (process.env.FPB_STRICT) {
      console.log(`  PAIRING CODE:  ${pairingCode}`);
      console.log(`  Enter this in the Figma plugin once per file.\n`);
    } else {
      console.log(`  Open the plugin in Figma -- it will connect automatically.\n`);
    }
  });

  return { server, wss };
}

async function onJson(client: Client, msg: C2S): Promise<void> {
  const { ws } = client;

  if (msg.t === 'ping') {
    send(ws, { t: 'pong' });
    return;
  }

  if (msg.t === 'hello') {
    client.fileKey = msg.fileKey;
    if (msg.token !== token) {
      // Strict mode makes the user type the pairing code. It exists because the daemon
      // holds an open port, and any web page you have open can attempt a WebSocket to
      // localhost -- the token is what stops a drive-by page driving your bridge or
      // reading your exports. The plugin iframe is sandboxed and cannot read the token
      // off disk, which is why there is no way to hand it over automatically.
      //
      // Default is trust-on-first-connect: for a single-user local tool the exposure is
      // a loopback port on your own machine, and typing a code every restart is friction
      // that buys very little. Set FPB_STRICT=1 to require the code.
      if (process.env.FPB_STRICT) {
        send(ws, { t: 'pair.required' });
        return;
      }
      console.log(`[auth] issuing token to a new client (set FPB_STRICT=1 to require the pairing code)`);
    }
    client.authed = true;
    await sendHelloOk(client);
    return;
  }

  if (msg.t === 'pair') {
    if (msg.code !== pairingCode) {
      send(ws, { t: 'error', code: 'BAD_TOKEN', message: 'Incorrect pairing code.' });
      return;
    }
    client.fileKey = msg.fileKey;
    client.authed = true;
    send(ws, { t: 'pair.ok', token });
    await sendHelloOk(client);
    return;
  }

  if (!client.authed) {
    send(ws, { t: 'pair.required' });
    return;
  }

  if (msg.t === 'edit.start') {
    client.awaiting = {
      jobId: msg.jobId,
      assetId: msg.asset.assetId,
      rec: {
        fileKey: msg.asset.fileKey,
        nodeId: msg.asset.nodeId,
        fillIndex: msg.asset.fillIndex,
        originalWidth: msg.source.width,
        originalHeight: msg.source.height,
        scaleMode: msg.source.scaleMode,
      },
      at: Date.now(),
    };
    return;
  }

  if (msg.t === 'redeliver') {
    // hello.ok only advertises queued results; the bytes come through this path so the
    // plugin uses exactly the same code as a live save.
    const rec = store.get(msg.assetId);
    if (!rec?.pendingResult) return;
    send(ws, { t: 'job.result', result: rec.pendingResult });
    try {
      ws.send(fs.readFileSync(assetFilePath(msg.assetId, rec.lastFile, rec.pendingResult.seq)));
    } catch (err) {
      console.error('[redeliver]', (err as Error).message);
    }
    return;
  }

  if (msg.t === 'job.ack') {
    const job = [...activeJobs.entries()].find(([, v]) => v.jobId === msg.jobId);
    if (job) store.clearPending(job[0]);
    return;
  }

  if (msg.t === 'edit.cancel') {
    for (const [assetId, v] of activeJobs) if (v.jobId === msg.jobId) activeJobs.delete(assetId);
    return;
  }
}

async function sendHelloOk(client: Client): Promise<void> {
  const exe = locatePhotoshop();
  // Read from status.json instead of asking Photoshop over COM. Besides removing a
  // PowerShell spawn from every connect, this is more informative: the old probe returned
  // 'unknown' whenever Photoshop merely wasn't running, so a healthy hook and a missing
  // one were indistinguishable.
  const { health } = notifierHealth();
  const notifier: 'ok' | 'missing' | 'unknown' = health === 'stale' ? 'missing' : health;
  send(client.ws, {
    t: 'hello.ok',
    v: PROTOCOL_VERSION,
    token,
    bridgeVersion: '0.1.0',
    photoshop: { found: !!exe, exe: exe ?? undefined, notifier },
    pending: store.pendingFor(client.fileKey),
  });
}

/** The image bytes, arriving as the frame immediately after an `edit.start` envelope. */
async function onBinary(client: Client, buf: Buffer): Promise<void> {
  const pend = client.awaiting;
  client.awaiting = null;
  if (!pend) return; // orphan frame

  const ext = sniffExt(buf);
  if (!ext) {
    send(client.ws, {
      t: 'error',
      jobId: pend.jobId,
      code: 'UNSUPPORTED_FORMAT',
      message: 'Figma image fills must be PNG, JPEG or GIF.',
    });
    return;
  }

  const assetId = pend.assetId ?? randomUUID().replace(/-/g, '').slice(0, 12);
  const dir = `${config.workspaceRoot}\\${assetId}`;
  fs.mkdirSync(dir, { recursive: true });

  const sourceName = `original.${ext}`;
  const existing = store.get(assetId);

  // Tell the save hook which format to export. Written per asset so the decision follows
  // the image, and so the .jsx stays dumb -- it just reads a file.
  const alpha = hasAlpha(buf);
  fs.writeFileSync(
    `${dir}\\export.json`,
    JSON.stringify({ format: alpha ? 'png' : 'jpeg', quality: 92, mode: 'bridge' }),
  );
  // On re-edit the PSD is the working file; don't clobber it with Figma's flattened copy.
  if (!existing || !fs.existsSync(existing.psdPath)) {
    fs.writeFileSync(`${dir}\\${sourceName}`, buf);
  }

  store.put({
    assetId,
    fileKey: pend.rec.fileKey!,
    nodeId: pend.rec.nodeId!,
    fillIndex: pend.rec.fillIndex!,
    psdPath: `${dir}\\source.psd`,
    sourceName,
    originalWidth: pend.rec.originalWidth ?? 0,
    originalHeight: pend.rec.originalHeight ?? 0,
    scaleMode: pend.rec.scaleMode ?? 'FILL',
    seq: existing?.seq ?? 0,
    lastFile: existing?.lastFile ?? null,
    lastExportedAt: existing?.lastExportedAt ?? null,
    pendingResult: null,
  });

  activeJobs.set(assetId, { jobId: pend.jobId, fileKey: pend.rec.fileKey! });
  send(client.ws, { t: 'job.state', jobId: pend.jobId, state: 'launching', detail: 'Starting Photoshopâ€¦' });

  try {
    const r = openForEdit(assetId, sourceName);
    send(client.ws, {
      t: 'job.state',
      jobId: pend.jobId,
      state: 'open',
      detail: r.created ? 'Opened in Photoshop' : 'Reopened your working file',
    });
  } catch (err: any) {
    send(client.ws, {
      t: 'error',
      jobId: pend.jobId,
      code: err?.code ?? 'PS_LAUNCH_FAILED',
      message: err?.message ?? String(err),
    });
  }
}

/** Called by the receipts watcher. Delivers to a live plugin, or queues it. */
export function deliverExport(receipt: Receipt): void {
  const rec = store.get(receipt.assetId);
  if (!rec) {
    console.warn(`[deliver] no manifest entry for ${receipt.assetId}`);
    return;
  }
  const job = activeJobs.get(receipt.assetId);

  // The save hook wrote no image on purpose -- render it here, off Photoshop's main
  // thread, from the composite embedded in the .psd.
  if ((receipt as any).via === 'psd') {
    const built = compositeToPng(rec.psdPath);
    if (!built) {
      const msg =
        'Could not read a flattened composite from the PSD. Turn on ' +
        'Preferences > File Handling > Maximize PSD Compatibility (Always).';
      console.error(`[deliver] ${msg}`);
      const c = [...clients].find((x) => x.authed && x.fileKey === rec.fileKey);
      if (c) send(c.ws, { t: 'error', code: 'UNSUPPORTED_FORMAT', message: msg });
      return;
    }
    fs.writeFileSync(assetFilePath(receipt.assetId, receipt.png, receipt.seq), built.png);
    receipt.width = built.width;
    receipt.height = built.height;
    (receipt as any).renderMs = `${built.parseMs}+${built.encodeMs}`;
  }

  const result: JobResult = {
    jobId: job?.jobId ?? `orphan-${receipt.assetId}`,
    assetId: receipt.assetId,
    seq: receipt.seq,
    fileKey: rec.fileKey,
    nodeId: rec.nodeId,
    fillIndex: rec.fillIndex,
    // "localhost" rather than the IP: this URL is fetched by figma.createImageAsync, and
    // the host must match an entry in the manifest's allowedDomains, which cannot be an IP.
    url: `http://localhost:${config.port}/asset/${token}/${receipt.assetId}/${receipt.seq}.png`,
    width: receipt.width,
    height: receipt.height,
    originalWidth: rec.originalWidth,
    originalHeight: rec.originalHeight,
    dimsChanged: receipt.width !== rec.originalWidth || receipt.height !== rec.originalHeight,
    scaleMode: rec.scaleMode ?? 'FILL',
    downscaled: receipt.downscaled,
    psdPath: rec.psdPath,
  };

  store.patch(receipt.assetId, { seq: receipt.seq, lastFile: receipt.png, lastExportedAt: receipt.ts });

  const target = [...clients].find((c) => c.authed && c.fileKey === rec.fileKey);
  if (target) {
    send(target.ws, { t: 'job.result', result });
    // The bytes follow as a binary frame rather than being fetched from the /asset
    // endpoint. figma.createImageAsync() is subject to the manifest's allowedDomains,
    // and Figma's matcher rejects a localhost:PORT image URL no matter how it is
    // spelled -- while the WebSocket to the same origin is accepted. So we push the
    // PNG down the socket that already works and use figma.createImage(bytes) instead.
    try {
      const png = fs.readFileSync(assetFilePath(receipt.assetId, receipt.png, receipt.seq));
      target.ws.send(png);
      // Latency from "Photoshop finished writing the receipt" to "bytes on the wire".
      // Anything before that is Photoshop's own save + PNG encode.
      const lag = Date.now() - receipt.ts;
      const r = receipt as any;
      console.log(
        `[deliver] seq=${receipt.seq} ${receipt.width}x${receipt.height} ` +
          `${(png.length / 1024).toFixed(0)}KB  bridge-lag ${lag}ms  ` +
          (r.via === 'psd'
            ? `ps-blocked ${r.exportMs}ms  bridge-render ${r.renderMs}ms`
            : `ps-export ${r.exportMs}ms (encode ${r.msSave}ms)`) +
          `  layers=${r.layers}` +
          (r.transformed ? '  TRANSFORMED(dup+convert)' : ''),
      );
    } catch (err) {
      console.error(`[deliver] could not read export:`, (err as Error).message);
    }
  } else {
    store.patch(receipt.assetId, { pendingResult: result });
    console.log(`[deliver] seq=${receipt.seq} queued (no plugin connected for this file)`);
  }
}






/** assetIds with an edit in flight -- cleanup must never touch these. */
export function activeAssetIds(): string[] {
  return [...activeJobs.keys()];
}


