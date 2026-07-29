/**
 * IFRAME. Has WebSocket, fetch and timers, but NO figma.* -- everything that touches the
 * document is relayed to the main thread via parent.postMessage({pluginMessage: ...}).
 */
const PORT = 8787;
// Must be "localhost", not "127.0.0.1": Figma rejects raw IPs in manifest allowedDomains
// ("must be a valid URL"). The daemon binds to the IPv4 loopback; Chromium resolves
// localhost to both ::1 and 127.0.0.1 and falls back, so this reaches it either way.
const WS_URL = `ws://localhost:${PORT}/ws`;
const PROTOCOL_VERSION = 1;

const $ = (id: string) => document.getElementById(id)!;
const clientId = Math.random().toString(36).slice(2);

let fileKey = '';
let token: string | null = null;
let ws: WebSocket | null = null;
let backoff = 500;
let hbTimer: number | undefined;
let lastPong = 0;
let selectionOk = false;
let lastResult: any = null;
let lastBytes: Uint8Array | null = null;

function toMain(m: any) {
  parent.postMessage({ pluginMessage: m }, '*');
}

function setStatus(text: string, cls: 'ok' | 'warn' | 'bad' | 'idle') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${cls}`;
}

function log(line: string) {
  const el = $('log');
  const row = document.createElement('div');
  row.className = 'row';
  row.textContent = line;
  el.prepend(row);
  while (el.childElementCount > 40) el.lastElementChild!.remove();
}

function refreshButton() {
  const btn = $('edit') as HTMLButtonElement;
  btn.disabled = !(selectionOk && ws?.readyState === WebSocket.OPEN && token);
}

function send(m: any) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function connect() {
  ws = new WebSocket(WS_URL);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    backoff = 500;
    lastPong = Date.now();
    setStatus('Connected — checking…', 'warn');
    send({ t: 'hello', v: PROTOCOL_VERSION, fileKey, token: token ?? undefined, clientId });
    hbTimer = window.setInterval(() => {
      // A killed daemon on Windows often leaves the socket half-open and onclose never
      // fires. The heartbeat is what actually detects that.
      if (Date.now() - lastPong > 15000) {
        ws?.close();
        return;
      }
      send({ t: 'ping' });
    }, 5000);
  };

  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      // Binary frame == the PNG bytes for the job.result that just arrived.
      onBytes(new Uint8Array(e.data as ArrayBuffer));
      return;
    }
    handle(JSON.parse(e.data));
  };

  ws.onclose = () => {
    window.clearInterval(hbTimer);
    setStatus('Bridge offline — start the daemon', 'bad');
    refreshButton();
    backoff = Math.min(backoff * 1.7, 15000);
    window.setTimeout(connect, backoff + Math.random() * 300);
  };

  ws.onerror = () => ws?.close();
}

function handle(m: any) {
  switch (m.t) {
    case 'pong':
      lastPong = Date.now();
      break;

    case 'pair.required':
      setStatus('Enter the pairing code', 'warn');
      $('pair').style.display = 'block';
      refreshButton();
      break;

    case 'pair.ok':
      token = m.token;
      toMain({ t: 'ui.token', token: m.token });
      $('pair').style.display = 'none';
      log('Paired with bridge.');
      break;

    case 'hello.ok': {
      token = m.token;
      toMain({ t: 'ui.token', token: m.token });
      $('pair').style.display = 'none';
      if (!m.photoshop.found) {
        setStatus('Photoshop not found on this machine', 'bad');
      } else if (m.photoshop.notifier === 'missing') {
        setStatus('Save hook not registered — run -Register', 'bad');
      } else {
        setStatus('Ready', 'ok');
      }
      // Only the newest queued export per asset is worth applying; earlier ones are
      // superseded. Ask for it explicitly so it arrives with bytes, like a live save.
      const pending = (m.pending ?? []) as any[];
      if (pending.length) {
        const newest = pending[pending.length - 1];
        log(`Queued export from earlier (save ${newest.seq}) — applying.`);
        send({ t: 'redeliver', assetId: newest.assetId });
      }
      refreshButton();
      break;
    }

    case 'job.state':
      setStatus(m.detail ?? m.state, m.state === 'open' ? 'ok' : 'warn');
      break;

    case 'job.result':
      // Park it; the bytes arrive in the very next frame.
      log(`Save ${m.result.seq} received (${m.result.width}×${m.result.height}).`);
      lastResult = m.result;
      break;

    case 'error':
      setStatus(m.message, 'bad');
      log(`Error [${m.code}]: ${m.message}`);
      break;
  }
}

function onBytes(bytes: Uint8Array) {
  if (!lastResult) return; // orphan frame
  lastBytes = bytes;

  // A normalized crop rect shifts silently when pixel dimensions change, which reads as
  // corruption. Ask rather than guess; default to resetting.
  if (lastResult.dimsChanged && lastResult.scaleMode === 'CROP') {
    $('cropPrompt').style.display = 'block';
    log(`Size changed ${lastResult.originalWidth}×${lastResult.originalHeight} → ${lastResult.width}×${lastResult.height}.`);
    return;
  }
  if (lastResult.downscaled) log(`Resized to fit Figma's 4096px limit.`);
  apply(false);
}

function apply(resetCrop: boolean) {
  if (!lastResult || !lastBytes) return;
  toMain({ t: 'ui.apply', result: lastResult, bytes: lastBytes, resetCrop });
}

// --- wiring -----------------------------------------------------------------

onmessage = (event) => {
  const m = (event.data as any).pluginMessage;
  if (!m) return;

  switch (m.t) {
    case 'boot':
      fileKey = m.fileKey;
      token = m.token;
      connect();
      break;

    case 'selection':
      selectionOk = m.ok;
      $('sel').textContent = m.ok ? m.nodeName : m.reason;
      $('sel').className = m.ok ? 'sel ok' : 'sel';
      refreshButton();
      break;

    case 'edit.send':
      // Envelope first, then the raw bytes as a binary frame. The bridge correlates by
      // "next binary frame on this socket".
      send({ t: 'edit.start', jobId: m.jobId, asset: m.asset, source: m.source });
      send({ t: 'edit.bytes', jobId: m.jobId });
      if (ws?.readyState === WebSocket.OPEN) ws.send(m.bytes);
      log(`Sent ${m.source.nodeName} (${m.source.width}×${m.source.height}).`);
      break;

    case 'applied':
      setStatus(m.changed ? `Applied save ${m.seq}` : `Save ${m.seq} — no changes`, 'ok');
      send({ t: 'job.ack', jobId: m.jobId, seq: m.seq, result: m.changed ? 'applied' : 'skipped' });
      break;

    case 'local-error':
      setStatus(m.message, 'bad');
      log(m.message);
      break;
  }
};

$('edit').onclick = () => toMain({ t: 'ui.edit' });

$('pairBtn').onclick = () => {
  const code = ($('code') as HTMLInputElement).value.trim();
  if (code.length === 6) send({ t: 'pair', v: PROTOCOL_VERSION, fileKey, code });
};

$('keepCrop').onclick = () => {
  $('cropPrompt').style.display = 'none';
  apply(false);
};

$('resetCrop').onclick = () => {
  $('cropPrompt').style.display = 'none';
  apply(true);
};
