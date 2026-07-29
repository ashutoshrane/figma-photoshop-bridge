# Edit in Photoshop — for Figma (Windows)

Select an image in Figma → **Open in Photoshop** → edit → **Ctrl+S** → Figma updates.
The workflow Adobe XD had and Figma never shipped.

Everything runs on your machine. No accounts, no cloud, no image ever leaves the computer.

> **Figma receives a flattened image.** Layers cannot come back into Figma — its API
> accepts PNG/JPEG/GIF only and has no layered-image concept. XD had the same limitation.

---

## Requirements

- Windows, Photoshop 2021+ (tested end to end on 2022 / v23.0.1)
- **Figma Desktop app** — the browser version is not supported
- **Node 22.18+** (the daemon runs TypeScript directly, so there is no build step)

## Install

Double-click **`install.cmd`**.

It checks prerequisites, installs dependencies, builds the plugin, and registers the
Photoshop save hook. No admin rights; everything is written to `%APPDATA%`.

It is a batch file that calls Node — there is no PowerShell involved and nothing to
"bypass". See [SECURITY.md](SECURITY.md) if your IT team asks.

If it can't confirm the Photoshop hook automatically (Photoshop sometimes ignores the
request when it is already busy), it prints one manual step:

> Photoshop → **File → Scripts → Browse…** →
> `%APPDATA%\FigmaPhotoshopBridge\jsx\FigmaBridgeSetup.jsx`

Then in **Figma Desktop**: *Plugins → Development → Import plugin from manifest…* and pick
`packages/figma-plugin/manifest.json`. That step can't be scripted — Figma has no API for it.

## Use

1. Double-click **`start-bridge.cmd`** and leave the window open
2. Select an image layer in Figma, run the plugin, click **Open in Photoshop**
3. Edit, press **Ctrl+S** — Figma updates in about a quarter second
4. Keep saving; every save syncs

After the first edit, an **Edit in Photoshop** button appears in Figma's right-hand
properties panel whenever that layer is selected.

`stop-bridge.cmd` stops it, or just close the window.

## How it works

```
Figma plugin  ──ws://localhost:8787──  Node daemon  ──file open──  Photoshop
  main thread: figma.*                  ws + chokidar              FigmaBridgeSave.jsx
  iframe:      WebSocket                ag-psd + zlib              (save hook)
```

**Node does the image work, not Photoshop.** On "Open in Photoshop" the daemon writes
`source.psd` itself and hands Photoshop the file — the same handoff as double-clicking it.
On save, the hook writes a small receipt (~1 ms) and returns immediately; the daemon then
reads the flattened composite Photoshop embedded in the PSD and encodes the image in Node.

That split is worth roughly 37×: Photoshop's own PNG export took ~4900 ms on a 1080×1080
image with the UI frozen, versus ~133 ms here with Photoshop responsive.

Dependencies: `ws`, `chokidar`, `ag-psd`. No native modules.

> Requires *Preferences → File Handling → Maximize PSD Compatibility = Always*. That is
> what writes the composite the bridge reads. The save hook sets it automatically and
> repairs it if it ever gets turned off.

## Working files and cleanup

Each edited image gets `%APPDATA%\FigmaPhotoshopBridge\workspace\<assetId>\`:

| file | what it is |
|---|---|
| `source.psd` | the layered, editable document |
| `original.png` | the image Figma handed over, untouched |
| `out.<n>.png` | exports sent back to Figma, one per save |

These are ordinary PSDs — you can open `source.psd` straight from Explorer and saving it
still syncs, because the hook matches on file path.

**They are deleted when the bridge stops**, plus a startup sweep for anything left by a
crash. Assets touched in the last hour, and any with an edit in flight, are kept.

> **Layers do not survive stopping the bridge.** Re-editing later starts from a fresh flat
> PSD. Set `FPB_KEEP_PSD=1` to keep working files and preserve layers across sessions.

## Good to know

- **Only one Figma plugin runs at a time per file.** You'll need to close this one to run
  another; saves that happen meanwhile are queued and applied when you reopen it.
- **Images over 4096 px** are downscaled on the way back — a hard Figma limit.
- **Cropped fills**: if the pixel dimensions change, the crop rect shifts. The plugin asks
  whether to keep or reset it rather than guessing.
- **Figma image adjustments** (exposure, contrast…) are reset on write-back, otherwise
  they'd stack on top of what you just did in Photoshop.
- **Duplicated layers** get their own working file automatically.
- **Several Photoshop versions installed?** The newest is used. Override by editing
  `photoshopExe` in `%APPDATA%\FigmaPhotoshopBridge\settings.json`, or set
  `FPB_PHOTOSHOP_EXE`.

## Troubleshooting

```
node scripts\doctor.mjs      read-only health check
```

Save-hook log: `%TEMP%\figma-bridge-jsx.log`.

| symptom | cause |
|---|---|
| "Bridge offline" in the plugin | daemon not running → `start-bridge.cmd` |
| Saves do nothing | hook not registered → `doctor.mjs` prints the fix |
| Photoshop opens nothing | wrong version chosen → check `settings.json` |

Photoshop fires no save event for an *unmodified* document, nor for saves triggered by a
script — so make a visible change before testing.

## Giving it to a teammate

Zip the repo **excluding** `node_modules` and `packages/figma-plugin/dist` — the installer
regenerates both. They need Photoshop, Figma Desktop and Node 22.18+, then run
`install.cmd` and import the plugin.

Tell them: **PSDs are local.** The link between a Figma layer and its working file syncs
with the Figma file, but the `.psd` lives on whoever created it. A teammate editing your
layer gets a fresh PSD built from Figma's image — correct, but without your layers.

See [SECURITY.md](SECURITY.md) for IT/security review notes, and [PLAN.md](PLAN.md) for
architecture and measurements.
