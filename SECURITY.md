# Security review notes

Written for IT/security teams asked to validate this tool. It is an internal, in-house
utility — not third-party or downloaded software. Everything is plain-text source, roughly
80 KB across ~35 files, and is intended to be read.

## What it does

Lets a designer edit an image from Figma in Photoshop and have the result flow back into
Figma automatically — the "Edit in Photoshop" round trip Adobe XD had and Figma does not.

Three parts, all local:

| component | what it is |
|---|---|
| Figma plugin | runs inside Figma Desktop as a *development* plugin (not published) |
| Bridge daemon | a Node.js process the user starts manually |
| Photoshop hook | a `.jsx` registered through Photoshop's own Script Events Manager |

## The short version

**The running daemon spawns exactly one thing: `Photoshop.exe` with a document path** —
the same handoff as double-clicking a `.psd` in Explorer.

No `powershell.exe`. No `cmd.exe`. No `wscript`/`cscript`. No `reg.exe`, `tasklist` or
`wmic`. No base64 on any command line. No `-ExecutionPolicy` flag anywhere. No hidden
windows. No registry access. No scheduled task, service, Run key, or Startup shortcut.

Verify statically in ten seconds:

```
grep -rniE "powershell|encodedcommand|frombase64string|wscript|cscript|wmic|tasklist|executionpolicy" \
  packages/ scripts/ *.cmd
```

Every match is prose in a comment explaining what was removed. `child_process` is imported
in exactly three files: `packages/bridge/src/photoshop/launch.ts` (runtime — launches
Photoshop), and `scripts/install.mjs` / `scripts/uninstall.mjs` (install time only).

## Complete process inventory

| Command | When | Notes |
|---|---|---|
| `Photoshop.exe "<path>\source.psd"` | per edit, user-initiated | identical to double-clicking the file; visible window |
| `node <npm-cli.js> install` ×2 | install only | standard package install; tree stays `node → node`, no shell |
| `node esbuild.mjs` | install only | standard build |
| `Photoshop.exe "<path>\FigmaBridgeSetup.jsx"` | install only, once | registers the save hook |

Dynamic verification, for a full session (install → start → edit → save → stop):

- **Sysmon** EID 1, filter `ParentImage` ending `\node.exe` — expect `Photoshop.exe` only,
  plus `node.exe` during install.
- **Without Sysmon**: enable Audit Process Creation, Security log EID 4688, filter on
  `ParentProcessName` containing `node.exe`.
- **Process Monitor**: `Operation is Process Create`; and `RegSetValue` + `Path contains
  Run` to demonstrate zero persistence.

## Network behaviour

- Binds **`127.0.0.1` only** — check with `netstat -ano | findstr 8787`; never `0.0.0.0`.
- **Makes no outbound connections.** No telemetry, no update check, no cloud, no accounts.
  Images never leave the machine.
- Only client is the Figma plugin on the same machine, over `ws://localhost:8787`.
- Requests carry a random per-session token; unknown tokens are rejected.

Dependencies: `ws` (WebSocket), `chokidar` (file watching), `ag-psd` (pure-JS PSD
reader/writer). **No native modules, no compiled binaries.**

## What it writes

| path | purpose |
|---|---|
| `%APPDATA%\FigmaPhotoshopBridge\` | working files, logs, the `.jsx` hook, settings |
| Photoshop's notifier list | one "on save" script registration |
| `<repo>\packages\*\node_modules` | npm dependencies |

**Nothing in `Program Files`, nothing in `HKLM`, no administrator rights required.**

## History — what was removed, and why

This tool previously triggered an enterprise EDR alert. Three separate problems existed;
all were removed rather than disguised.

**1. Startup-folder shortcut.** An `-Autostart` option created
`%APPDATA%\...\Startup\Figma Photoshop Bridge.lnk`. Combined with an unsigned script run
under `-ExecutionPolicy Bypass`, that is the classic bypass-plus-persistence pattern.
**Removed.** There is no autostart option of any kind, and the installer deletes the old
shortcut if it finds one.

**2. Hidden execution.** A short-lived build launched the daemon via `wscript.exe` and a
`.vbs` wrapper so no console appeared. **Deleted.** Hidden `wscript` execution is a heavily
flagged pattern and gave defenders nothing to observe. The bridge now runs in a visible
console window.

**3. PowerShell — the worst of the three, and the one nobody had hit yet.** The *runtime*
path spawned, on every plugin connect, every edit, and every 10-second poll:

```
powershell.exe -ExecutionPolicy Bypass -Command "...[Convert]::FromBase64String('<blob>')..."
```

with a hidden window. Base64-decode inside a policy-bypassed PowerShell, on a timer, is
close to a textbook malicious-loader signature (MITRE T1059.001 + T1027).

**All PowerShell has been removed from the project.** The installer is Node, launched from
a `.cmd` (batch files are outside execution-policy scope entirely), so there is no
`-ExecutionPolicy Bypass` anywhere. Photoshop is driven by writing a `.psd` in Node and
opening it — no COM, no scripting, no interpreter.

Worth noting: the `-ExecutionPolicy Bypass` on those `-Command` invocations was **always a
no-op**. Execution policy restricts script *files* only; inline commands are explicitly
permitted even under `Restricted`. The flag bought nothing and cost a detection.

## Removing it

```
uninstall.cmd
```

Stops the daemon, removes the Photoshop hook, deletes any legacy Startup shortcut, and
clears `%APPDATA%\FigmaPhotoshopBridge`. The Figma plugin is removed from within Figma
(*Plugins → Development → Manage plugins in development*).

## Worth reviewing first

- `scripts/install.mjs` — everything the installer does
- `packages/bridge/src/photoshop/launch.ts` — the only runtime process spawn
- `packages/bridge/src/server.ts` — the listener, binding and token check
- `packages/photoshop-jsx/src/FigmaBridgeSave.jsx` — the Photoshop save hook

## Known limitations, stated plainly

- **Tested end to end on Photoshop 2022 (v23).** 2021 and 2025 are expected to work — the
  design deliberately avoids COM, which has an unresolved `DoJavaScript` regression on
  2025 — but neither has completed a verified round trip.
- The save hook runs on every save the user performs in Photoshop. It exits immediately for
  any document outside the bridge workspace; that check is the first thing it does.
- The tool sets one Photoshop preference, *Maximize PSD Compatibility*, because the bridge
  reads the flattened composite from the PSD. The uninstaller deliberately does not revert
  it, since it is a Photoshop setting rather than something this tool owns.
