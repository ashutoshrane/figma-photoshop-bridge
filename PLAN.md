# Architecture and measurements

Design notes for whoever maintains this. Everything here was measured on Windows 11 with
Photoshop 2022 (v23.0.1) and Node 25 — not taken from documentation.

## The problem

Figma has no "Edit Original". The workflow is export → download → edit → re-upload →
re-place, per image, every time. Figma has never shipped a fix (the feature request has
sat unanswered since Oct 2023). One commercial plugin does it — **Relay**, $9.99 — but it
is macOS only. Windows was unserved.

## Shape

```
Figma plugin  ──ws://127.0.0.1:8787──  Node daemon  ──file open──  Photoshop
```

The Figma plugin main thread has `figma.*` but **no fetch, WebSocket, or timers**; the UI
iframe has network and timers but no `figma.*`. All socket traffic lives in the iframe and
relays via `postMessage`. `Uint8Array` crosses that boundary natively.

Runtime state lives in `%APPDATA%\FigmaPhotoshopBridge\`: `jsx/`, `workspace/<assetId>/`,
`receipts/`, plus `settings.json`, `status.json`, `manifest.json`.

## Round trip

1. Plugin reads the fill: `figma.getImageByHash(paint.imageHash)` → `getBytesAsync()`
2. Bytes go over the WebSocket as a binary frame
3. Daemon writes `source.psd` with `ag-psd`, then `spawn(Photoshop.exe, [psdPath])`
4. User edits, presses Ctrl+S
5. Save hook writes a receipt (~1 ms) and returns
6. Daemon reads the flattened composite from the PSD, encodes, sends bytes back
7. Plugin calls `figma.createImage(bytes)` and swaps the fill

Job correlation is structural: `assetId` is the workspace folder name, so the hook derives
it from the saved file's own path. No PID matching, no heuristics.

---

## Performance: why the bridge renders, not Photoshop

The first version exported the PNG inside the save notifier. That froze Photoshop for ~5 s
on every Ctrl+S. Measured on a 1080×1080 single-layer RGB document:

| approach | time | note |
|---|---|---|
| `saveAs` PNG | 12810 ms | |
| Save-for-Web PNG | 4941 ms | 2.6× better, still freezes the UI |
| Save-for-Web JPEG | 244 ms | 20× better, but no alpha |
| **ag-psd composite + zlib in Node** | **133 ms** | **37×, and off Photoshop's thread** |

Findings behind that:

1. **Photoshop ignores `PNGSaveOptions.compression`.** Levels 0/1/5/9 all produced an
   identical 789 KB file in 11.8–14.5 s. There is no size-for-speed dial.
2. **Its PNG encoder is ~20× slower than its JPEG encoder** on identical content. Nothing
   about the document explains it.
3. **`exportSelectionAsFileTypePressed` is fast (40 ms) and async, but exports the selected
   LAYER, not the composite** — verified with a two-layer fixture. Document-level variants
   (`exportDocumentAsFileTypePressed`, `exportDocumentAs`, `exportAs`) all fail `-25920`.
4. **A PNG's IHDR colour type does not tell you if it has transparency.** Figma stores every
   fill as RGBA, so it is always 6. `src/alpha.ts` inflates the IDAT and scans actual alpha
   (6–28 ms). Without this, everything took the slow path.
5. **`ag-psd` needs no canvas** if you inject a plain-object `createImageData` via
   `initializeCanvas(fn, fn)` — so no native toolchain.

Consequence: **Maximize PSD Compatibility must be ON**, since it writes the composite the
bridge reads. The save hook sets it and repairs it, so a preference reset degrades one save
instead of erroring.

Measured end to end at 1988×2268: `ps-blocked 0–8 ms, bridge-render ~76+190 ms`.

---

## No PowerShell, no COM

The tool previously spawned, on every plugin connect, every edit, and every 10-second poll:

```
powershell.exe -ExecutionPolicy Bypass -Command "...[Convert]::FromBase64String('<blob>')..."
```

with a hidden window. That is close to a textbook malicious-loader signature
(MITRE T1059.001 + T1027), and enterprise EDR flagged the project. All of it is gone.

**What replaced each COM call:**

| was | now |
|---|---|
| Open image for edit | Node authors the PSD; `spawn(Photoshop.exe, [path])` |
| Register / unregister hook | `FigmaBridgeSetup.jsx` / `FigmaBridgeUninstall.jsx` |
| Version + hook health probe | JSX writes `status.json`; Node reads a file |
| `maximizeCompatibility` | set by the save hook itself |
| Open-document enumeration | deleted — cleanup runs at shutdown instead |
| Photoshop discovery (`reg query`) | `fs.readdir` over `Program Files\Adobe` |

**Why a document path, not a `.jsx` argument.** Passing a document is the ordinary
shell-open handoff and reaches a running instance reliably — verified 6/6 warm, and
reopening an already-open document activates rather than duplicates. Passing a *script* is
undocumented and frequently dropped when Photoshop is warm, failing silently. It is used
only for one-time setup, where a verification file and a manual fallback exist.

This also deleted work that only existed to fight COM: the already-open dedup loop
(Photoshop does it natively), `bringToFront()`, background-layer promotion
(`noBackground: true` handles it), and the `saveAs(asCopy=false)` rebind trick (the open
document *is* `source.psd` from the start).

**Rejected: Photoshop Remote Connections (TCP 49494).** It would mean "node.exe opens a
socket to a listening service, PBKDF2 handshake against a shared password, streams script
text" — a textbook C2 description, on an undocumented transport Adobe is removing.

Final process inventory: `Photoshop.exe <document>` per user-initiated edit; `node`,
`node`, `Photoshop.exe <setup.jsx>` at install only. See [SECURITY.md](SECURITY.md).

---

## Verified platform behaviours

Each cost real debugging time:

1. **`File.toString()` is not a filesystem path** — it returns `~/AppData/...`. Only
   `File.fsName` gives `C:\Users\...`. Comparing the wrong one makes the workspace guard
   reject everything, silently, with no exception.
2. **Photoshop rewrites the save extension to match the format.** Saving PNG to
   `out.1.png.tmp` produces `out.1.png.png`, so temp names must still end in `.png`.
3. **Notifiers do NOT fire for saves initiated from a script.** The round trip cannot be
   integration-tested by scripting a save — a human must press Ctrl+S.
4. **No save event fires for an unmodified document.** Fixtures must be dirtied first.
5. **ExtendScript `toUTCString()` is non-standard** and `Date.parse` rejects it; receipts
   carry epoch ms.
6. **A BOM breaks the JSX config parse** (`eval`), silently. Node never writes one — the
   old PowerShell installer needed explicit gymnastics for this.
7. **Node's strip-only TypeScript mode rejects constructor parameter properties.**
8. **`.ts` without a flag needs Node 22.18+**, not 22.6.
9. **Execution policy restricts script *files* only** — `-ExecutionPolicy Bypass` on a
   `-Command` invocation was always a no-op.
10. **Photoshop 2025 has an unresolved COM `DoJavaScript` regression** (`Illegal argument`),
    working on 2024 — independent reason COM had to go.
11. **Photoshop does not hold a file handle on an open PSD.** An exclusive-open probe
    reports "not in use" for a document being actively edited, so it cannot be used as an
    "is this open?" check. `EBUSY` only tells you a save is in flight.

## Guardrails

| case | handling |
|---|---|
| >4096 px | the hook downscales inside Photoshop; `createImage` caps there |
| Dims changed + `scaleMode==='CROP'` | `imageTransform` is normalised, so it shifts — prompt, default reset |
| Non-zero `filters` | Figma's adjustments would stack on the edit; reset by default |
| No-op save | `Image.hash` is content-derived — never gate on hash inequality; skip the fill write to keep undo clean |
| Node copy/paste | `pluginData` copies too; `assetOwnerNodeId` mismatch forks a new asset |
| Plugin closed mid-edit | only one plugin runs per file, so this is common — results queue in `manifest.json` |
| Hook not registered | `status.json` absent → plugin says so; `doctor.mjs` prints the fix |
| Multiple Photoshop installs | newest wins, recorded in `settings.json`, overridable |
