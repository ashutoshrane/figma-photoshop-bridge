// Figma <-> Photoshop bridge: save notifier.
//
// Registered against the Photoshop "save" event with the "saveSucceeded" stage:
//   app.notifiers.add('save', File(thisFile), 'saveSucceeded');
//
// This runs on EVERY save the user ever performs in Photoshop, forever. It must be
// completely inert for documents that do not live under the bridge workspace, and it
// must never throw a dialog. Both of those are load-bearing, not defensive polish.
//
// The name/description markers below are parsed out of the first 1000 bytes by Adobe's
// Script Events Manager (it does a literal search for `var begName = "` ... `" // endName`),
// so the exact shape matters for the manual-registration fallback path.

var begDesc = "$$$/JavaScripts/FigmaBridgeSave/Description=Exports a flattened PNG sidecar for images opened by the Figma-Photoshop bridge. Inert for all other documents." // endDesc
var begName = "$$$/JavaScripts/FigmaBridgeSave/MenuName=Figma Bridge - Export PNG On Save" // endName

$.localize = true;

(function () {
    var CONFIG_PATH = "~/AppData/Roaming/FigmaPhotoshopBridge/jsx-config.json";
    var MAX_EDGE = 4096; // figma.createImage() hard limit
    // Must match CURRENT_JSX_VERSION in packages/bridge/src/photoshop/status.ts
    var JSX_VERSION = 2;

    // --- guards ------------------------------------------------------------

    // Mirrors Adobe's own Save Extra JPEG.jsx. "Save a Copy" must not trigger a round
    // trip: the user's working document was not what changed.
    function usingAsACopy(desc) {
        if (!desc || desc.typename !== "ActionDescriptor") return false;
        var k = charIDToTypeID("Cpy ");
        return desc.hasKey(k) ? desc.getBoolean(k) : false;
    }

    // We register for saveSucceeded, but check anyway -- registration can be edited by
    // hand through the Script Events Manager GUI, and saveBegin fires before bytes exist.
    function isBeginSave(desc) {
        if (!desc || desc.typename !== "ActionDescriptor") return false;
        var k = stringIDToTypeID("saveStage");
        if (!desc.hasKey(k)) return false;
        return desc.getEnumerationValue(k) === stringIDToTypeID("saveBegin");
    }

    function readJson(path) {
        var f = new File(path);
        if (!f.exists) return null;
        if (!f.open("r")) return null;
        var txt = f.read();
        f.close();
        if (!txt) return null;
        // Strip a BOM defensively rather than trusting every future writer to omit one.
        // A leading U+FEFF is a syntax error to eval, and the failure is silent.
        if (txt.charCodeAt(0) === 0xFEFF) txt = txt.substring(1);
        return eval("(" + txt + ")"); // ExtendScript is ES3 -- no JSON global
    }

    function readConfig() {
        return readJson(CONFIG_PATH);
    }

    /**
     * Refresh status.json so the bridge can tell this hook is alive and current.
     * Replaces a COM probe the daemon used to run on every connect.
     */
    function writeStatus(maxCompatOk) {
        try {
            var f = new File(
                Folder.userData.fsName.replace(/\\/g, "/") + "/FigmaPhotoshopBridge/status.json"
            );
            if (f.open("w")) {
                f.write(
                    '{"psVersion":"' + app.version + '"' +
                    ',"notifierRegistered":true' +
                    ',"notifiersEnabled":' + (app.notifiersEnabled ? "true" : "false") +
                    ',"maximizeCompatibility":' + (maxCompatOk ? "true" : "false") +
                    ',"jsxVersion":' + JSX_VERSION +
                    ',"ts":' + new Date().getTime() + '}'
                );
                f.close();
            }
        } catch (e) {}
    }

    // Every guard in this script returns silently by design -- that is what keeps it inert
    // for unrelated documents. The cost is that a misfiring guard looks identical to
    // "nothing happened". Set "debug": true in jsx-config.json to trace the decisions.
    var DEBUG = false;
    function dbg(msg) {
        if (!DEBUG) return;
        try {
            var lf = new File(Folder.temp + "/figma-bridge-jsx.log");
            if (lf.open("a")) { lf.writeln("" + new Date() + "  [dbg] " + msg); lf.close(); }
        } catch (ignored) {}
    }

    function logError(e) {
        // Never surface a dialog. A modal here would interrupt every save the user makes,
        // and would also deadlock any COM DoJavaScript call the bridge has in flight.
        try {
            var lf = new File(Folder.temp + "/figma-bridge-jsx.log");
            if (lf.open("a")) {
                lf.writeln("" + new Date() + "  " + e);
                lf.close();
            }
        } catch (ignored) {}
    }

    // --- main --------------------------------------------------------------

    try {
        if (usingAsACopy(arguments[0])) return;
        if (isBeginSave(arguments[0])) return;
        if (app.documents.length === 0) return;

        var doc = app.activeDocument;

        // Cloud documents (.psdc) have an opaque identifier, not a filesystem path, so
        // our folder-name-derived assetId cannot work. Bail rather than guess.
        if (doc.fullName.cloudDocument) return;

        var cfg = readConfig();
        if (!cfg || !cfg.workspaceRoot || !cfg.receiptsDir) return;
        DEBUG = (cfg.debug === true);

        // Use fsName, NOT toString(). File.toString() returns a URI-style path that can
        // come back as "~/AppData/..." or "/c/Users/..." -- it will never prefix-match a
        // real Windows path, so the workspace guard below would silently reject everything.
        // fsName gives "C:\Users\...". Normalise separators for comparison.
        var full = String(doc.fullName.fsName).replace(/\\/g, "/");
        var root = String(cfg.workspaceRoot).replace(/\\/g, "/").replace(/\/+$/, "");

        dbg("save: full=" + full + " root=" + root);

        // THE critical guard: anything outside the bridge workspace is none of our business.
        if (full.toLowerCase().indexOf(root.toLowerCase() + "/") !== 0) {
            dbg("not in workspace -> inert");
            return;
        }

        var rel = full.substring(root.length + 1);
        var parts = rel.split("/");
        if (parts.length < 2) return; // expected <root>/<assetId>/source.psd
        var assetId = parts[0];
        var dir = root + "/" + assetId;

        // Monotonic per-asset sequence. Lets the bridge tell a fresh export from a replay,
        // and keeps every save addressable at a distinct URL.
        var seq = 1;
        var seqFile = new File(dir + "/seq.txt");
        if (seqFile.exists && seqFile.open("r")) {
            seq = (parseInt(seqFile.read(), 10) || 0) + 1;
            seqFile.close();
        }
        if (seqFile.open("w")) {
            seqFile.write(String(seq));
            seqFile.close();
        }

        // Duplicating the document is by far the most expensive thing this hook can do --
        // it is a full in-memory copy, on every save. We only need it when the export
        // requires transforming the image (non-RGB, >8bpc, or over Figma's 4096px cap).
        //
        // In the common case saveAs(png, opts, asCopy=true) writes a flattened PNG
        // straight from the user's document without modifying or rebinding it, and PNG
        // export preserves alpha. So: no duplicate, no flatten, no copy.
        var t0 = new Date().getTime();
        var w = doc.width.as("px");
        var h = doc.height.as("px");
        var downscaled = false;

        var needsTransform =
            doc.mode !== DocumentMode.RGB ||
            doc.bitsPerChannel !== BitsPerChannelType.EIGHT ||
            w > MAX_EDGE || h > MAX_EDGE;

        // Per-asset export settings, written by the bridge (it knows the original image
        // and whether it actually has transparent pixels).
        var fmt = "png";
        var quality = 92;
        var bridgeMode = false;
        try {
            var parsed = readJson(dir + "/export.json");
            if (parsed) {
                if (parsed.format) fmt = String(parsed.format);
                if (parsed.quality) quality = parsed.quality;
                bridgeMode = parsed.mode === "bridge";
            }
        } catch (e) {}

        // The bridge reads the flattened composite out of the .psd, which only exists when
        // "Maximize PSD Compatibility" is on. Rather than setting that once at install
        // time and hard-failing later if it changes, check it here and repair it: this
        // save falls back to the slower in-Photoshop export, and every save after it is
        // fast again. Self-healing beats a red error banner in Figma.
        var maxCompatOk = false;
        try {
            maxCompatOk = (app.preferences.maximizeCompatibility === QueryStateType.ALWAYS);
            if (!maxCompatOk) app.preferences.maximizeCompatibility = QueryStateType.ALWAYS;
        } catch (e) {}

        writeStatus(maxCompatOk);

        // Preferred path: do NOTHING here and let the bridge read the composite straight
        // out of the .psd Photoshop just wrote. Exporting from inside this notifier froze
        // Photoshop for ~4900ms on every save; the bridge does the same work in ~133ms,
        // in another process, while Photoshop stays responsive.
        //
        // Only viable when no pixel transform is required -- resizing and colour-mode
        // conversion still have to happen in Photoshop.
        if (!needsTransform && bridgeMode && maxCompatOk) {
            var receiptsDir0 = String(cfg.receiptsDir).replace(/\\/g, "/").replace(/\/+$/, "");
            var r0 = new File(receiptsDir0 + "/" + assetId + "." + seq + ".json");
            if (r0.open("w")) {
                r0.write(
                    '{"assetId":"' + assetId + '"' +
                    ',"seq":' + seq +
                    ',"via":"psd"' +
                    ',"png":"out.' + seq + '.png"' +
                    ',"width":' + w +
                    ',"height":' + h +
                    ',"downscaled":false' +
                    ',"exportMs":' + (new Date().getTime() - t0) +
                    ',"msSave":0,"msRename":0' +
                    ',"layers":' + doc.layers.length +
                    ',"bits":"' + doc.bitsPerChannel + '"' +
                    ',"mode":"' + doc.mode + '"' +
                    ',"transformed":false' +
                    ',"ts":' + new Date().getTime() + '}'
                );
                r0.close();
            }
            return;
        }

        var dup = null;
        var target = doc;
        if (needsTransform) {
            dup = doc.duplicate();
            target = dup;
        }

        try {
            if (needsTransform) {
                if (target.mode !== DocumentMode.RGB) target.changeMode(ChangeMode.RGB);
                if (target.bitsPerChannel !== BitsPerChannelType.EIGHT) {
                    target.bitsPerChannel = BitsPerChannelType.EIGHT;
                }
                if (w > MAX_EDGE || h > MAX_EDGE) {
                    var s = Math.min(MAX_EDGE / w, MAX_EDGE / h);
                    target.resizeImage(
                        UnitValue(Math.floor(w * s), "px"),
                        UnitValue(Math.floor(h * s), "px"),
                        null,
                        ResampleMethod.BICUBICSHARPER
                    );
                    w = target.width.as("px");
                    h = target.height.as("px");
                    downscaled = true;
                }
            }

            // Fallback path, used when the image needs a transform (resize / colour mode)
            // or when the bridge cannot read a composite. PNG only if the image really
            // has alpha -- Photoshop's PNG encoder is ~20x slower than its JPEG encoder
            // (4941ms vs 236ms at 1080x1080) and that cost lands on every Ctrl+S. JPEG is
            // safe here because each export re-encodes from the PSD, never from a
            // previous JPEG, so there is no generational loss.
            //
            // Save-for-Web rather than saveAs: measured 331ms vs 503ms for PNG, and it
            // normalises to sRGB, which is what Figma composites in.
            var opts = new ExportOptionsSaveForWeb();
            opts.includeProfile = false;
            if (fmt === "jpeg") {
                opts.format = SaveDocumentType.JPEG;
                opts.quality = quality;
            } else {
                opts.format = SaveDocumentType.PNG;
                opts.PNG8 = false;      // PNG-24: full colour + real alpha
                opts.transparency = true;
                opts.interlaced = false;
            }

            // Write to a temp name, then rename. The rename is what makes the consumer
            // safe: the final filename only ever appears fully-written.
            //
            // The temp name MUST still end in .png. Photoshop rewrites the extension to
            // match the save format, so "out.1.png.tmp" silently became "out.1.png.png"
            // and the rename then had nothing to act on. Keeping .png last leaves it alone.
            var finalName = "out." + seq + "." + (fmt === "jpeg" ? "jpg" : "png");
            var tmp = new File(dir + "/tmp-" + finalName);
            var done = new File(dir + "/" + finalName);
            if (done.exists) done.remove(); // rename() fails if the target exists

            var tSave = new Date().getTime();
            // exportDocument never rebinds or dirties the document.
            target.exportDocument(tmp, ExportType.SAVEFORWEB, opts);
            var msSave = new Date().getTime() - tSave;

            if (!tmp.exists) throw new Error("PNG export produced no file at " + tmp.fsName);

            var tRename = new Date().getTime();
            if (!tmp.rename(finalName)) {
                throw new Error("could not rename " + tmp.fsName + " -> " + finalName);
            }
            var msRename = new Date().getTime() - tRename;

            var elapsed = new Date().getTime() - t0;

            var receiptsDir = String(cfg.receiptsDir).replace(/\\/g, "/").replace(/\/+$/, "");
            var receipt = new File(receiptsDir + "/" + assetId + "." + seq + ".json");
            if (receipt.open("w")) {
                receipt.write(
                    '{"assetId":"' + assetId + '"' +
                    ',"seq":' + seq +
                    ',"png":"' + finalName + '"' +
                    ',"format":"' + fmt + '"' +
                    ',"width":' + w +
                    ',"height":' + h +
                    ',"downscaled":' + (downscaled ? "true" : "false") +
                    // Diagnostics: exportMs isolates time spent inside this hook from
                    // Photoshop's own PSD write, which happens before we are called.
                    ',"exportMs":' + elapsed +
                    ',"msSave":' + msSave +
                    ',"msRename":' + msRename +
                    ',"transformed":' + (needsTransform ? "true" : "false") +
                    ',"layers":' + doc.layers.length +
                    ',"bits":"' + doc.bitsPerChannel + '"' +
                    ',"mode":"' + doc.mode + '"' +
                    // Epoch ms, not toUTCString(): ExtendScript emits a non-standard
                    // "Tuesday, 28 Jul 2026 ..." form that Date.parse chokes on in Node.
                    ',"ts":' + new Date().getTime() + '}'
                );
                receipt.close();
            }
        } finally {
            // Only if we actually made one, but always if we did -- otherwise a throw
            // mid-export leaks an untitled document on every save.
            if (dup) dup.close(SaveOptions.DONOTSAVECHANGES);
        }
    } catch (e) {
        logError(e);
    }
})();
