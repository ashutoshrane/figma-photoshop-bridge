// Figma <-> Photoshop bridge: one-time setup.
//
// Run this ONCE, inside Photoshop, to register the save hook:
//     File > Scripts > Browse...  then pick this file
//
// The installer also tries to run it for you by launching Photoshop with this script as
// an argument. That works reliably when Photoshop is closed, but Photoshop silently drops
// the argument when it is already running, so this file exists as the dependable path.
//
// It is idempotent: running it twice is harmless.
//
// NOTE: there are deliberately no interpolated paths anywhere in this file. Everything is
// derived from Folder.userData (which is %APPDATA%), so nothing has to be escaped and no
// generator has to get quoting right.

var begDesc = "$$$/JavaScripts/FigmaBridgeSetup/Description=Registers the Figma bridge save hook. Run once." // endDesc
var begName = "$$$/JavaScripts/FigmaBridgeSetup/MenuName=Figma Bridge - Setup" // endName

$.localize = true;

(function () {
    // Must match CURRENT_JSX_VERSION in packages/bridge/src/photoshop/status.ts
    var JSX_VERSION = 2;

    var baseDir = Folder.userData.fsName.replace(/\\/g, "/") + "/FigmaPhotoshopBridge";
    var target = new File(baseDir + "/jsx/FigmaBridgeSave.jsx");
    var statusFile = new File(baseDir + "/status.json");

    function report(msg, ok) {
        try {
            if (statusFile.open("w")) {
                statusFile.write(
                    '{"psVersion":"' + app.version + '"' +
                    ',"notifierRegistered":' + (ok ? "true" : "false") +
                    ',"notifiersEnabled":' + (app.notifiersEnabled ? "true" : "false") +
                    ',"maximizeCompatibility":' +
                        (app.preferences.maximizeCompatibility === QueryStateType.ALWAYS ? "true" : "false") +
                    ',"jsxVersion":' + JSX_VERSION +
                    ',"ts":' + new Date().getTime() + '}'
                );
                statusFile.close();
            }
        } catch (e) {}
        alert("Figma bridge\n\n" + msg);
    }

    try {
        if (!target.exists) {
            report(
                "Setup failed: the save hook was not found at\n" + target.fsName +
                "\n\nRun the installer first, then run this script again.",
                false
            );
            return;
        }

        // Idempotent: drop any previous registration before adding ours.
        var removed = 0;
        for (var i = app.notifiers.length - 1; i >= 0; i--) {
            try {
                var f = decodeURI(app.notifiers[i].eventFile.toString());
                if (f.indexOf("FigmaBridgeSave.jsx") !== -1) {
                    app.notifiers[i].remove();
                    removed++;
                }
            } catch (e) {}
        }

        // "saveSucceeded", NOT "saveBegin": saveBegin is not dispatched when saving on
        // close, and fires before the bytes exist anyway.
        app.notifiers.add("save", target, "saveSucceeded");
        app.notifiersEnabled = true;

        // The bridge reads the flattened composite out of the PSD instead of asking
        // Photoshop to encode a PNG -- roughly 37x faster, and it keeps Photoshop
        // responsive. That composite only exists when this preference is on.
        try {
            app.preferences.maximizeCompatibility = QueryStateType.ALWAYS;
        } catch (e) {}

        report(
            "Setup complete.\n\n" +
            "Photoshop " + app.version + "\n" +
            "Save hook registered" + (removed ? " (replaced " + removed + " older entry)" : "") + "\n\n" +
            "You can close this and go back to Figma.",
            true
        );
    } catch (err) {
        report("Setup failed:\n" + err, false);
    }
})();
