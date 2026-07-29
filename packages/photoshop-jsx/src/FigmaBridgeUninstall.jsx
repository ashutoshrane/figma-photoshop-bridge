// Figma <-> Photoshop bridge: remove the save hook.
//
// Run inside Photoshop:  File > Scripts > Browse...  then pick this file
//
// The uninstaller tries to run this for you. If it could not (Photoshop closed, or the
// script argument dropped by a running instance), running it by hand finishes the job.
//
// Not strictly required: the uninstaller deletes FigmaBridgeSave.jsx, and a notifier that
// points at a missing file is inert. This just leaves Photoshop tidy.

var begDesc = "$$$/JavaScripts/FigmaBridgeUninstall/Description=Removes the Figma bridge save hook." // endDesc
var begName = "$$$/JavaScripts/FigmaBridgeUninstall/MenuName=Figma Bridge - Uninstall" // endName

$.localize = true;

(function () {
    try {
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

        // Leave app.notifiersEnabled alone -- the user may have other event scripts, and
        // turning their events off as a side effect of uninstalling ours would be rude.

        var status = new File(
            Folder.userData.fsName.replace(/\\/g, "/") + "/FigmaPhotoshopBridge/status.json"
        );
        if (status.exists) status.remove();

        alert(
            "Figma bridge\n\n" +
            (removed
                ? "Removed " + removed + " save hook" + (removed === 1 ? "" : "s") + "."
                : "No save hook was registered.") +
            "\n\nPhotoshop preferences were left unchanged."
        );
    } catch (err) {
        alert("Figma bridge\n\nUninstall failed:\n" + err);
    }
})();
