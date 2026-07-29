/**
 * MAIN THREAD. Has figma.* but NO fetch, NO WebSocket, NO setTimeout/setInterval.
 * All network work lives in the iframe (ui.ts) and is relayed over postMessage.
 */
import { findImageFill, hasNonZeroFilters, swapImageFill, isFillable } from './fills.ts';

const RELAUNCH = { edit: 'Open this image in Photoshop and sync changes back' };
const TOKEN_KEY = 'bridge-token';

const fileKey = (figma as any).fileKey ?? figma.root.id;

interface PendingJob {
  nodeId: string;
  fillIndex: number;
  scaleMode: string;
  hadFilters: boolean;
}
const jobs: Record<string, PendingJob> = {};

figma.showUI(__html__, { width: 340, height: 460, themeColors: true });

void (async () => {
  const token = (await figma.clientStorage.getAsync(TOKEN_KEY)) as string | undefined;
  figma.ui.postMessage({ t: 'boot', fileKey, token: token ?? null });
  reportSelection();
  // A relaunch-button click arrives as a command; act on it immediately.
  if (figma.command === 'edit') void startEdit();
})();

figma.on('selectionchange', reportSelection);

function reportSelection(): void {
  const sel = figma.currentPage.selection;
  if (sel.length !== 1) {
    figma.ui.postMessage({ t: 'selection', ok: false, reason: sel.length ? 'Select a single layer' : 'Select an image layer' });
    return;
  }
  const node = sel[0];
  const found = findImageFill(node);
  if (!found) {
    figma.ui.postMessage({
      t: 'selection',
      ok: false,
      reason: isFillable(node) ? 'That layer has no image fill' : 'That layer cannot hold an image',
    });
    return;
  }
  figma.ui.postMessage({
    t: 'selection',
    ok: true,
    nodeName: node.name,
    scaleMode: found.paint.scaleMode,
    hasFilters: hasNonZeroFilters(found.paint),
  });
}

async function startEdit(): Promise<void> {
  const sel = figma.currentPage.selection;
  if (sel.length !== 1) return;
  const node = sel[0];
  const found = findImageFill(node);
  if (!found) return;

  const image = figma.getImageByHash(found.paint.imageHash!);
  if (!image) {
    figma.ui.postMessage({ t: 'local-error', message: 'Could not read that image from the document.' });
    return;
  }

  const bytes = await image.getBytesAsync();
  const size = await image.getSizeAsync();

  // Identity lives on the node so it travels with the document and survives a bridge
  // reinstall. The bridge's manifest is only a local cache keyed by this id.
  let assetId = node.getPluginData('assetId') || null;
  const owner = node.getPluginData('assetOwnerNodeId');
  if (assetId && owner && owner !== node.id) {
    // This node is a copy/paste of the original: pluginData came along for the ride.
    // Fork rather than let two nodes fight over one working file.
    assetId = null;
  }

  const jobId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  jobs[jobId] = {
    nodeId: node.id,
    fillIndex: found.fillIndex,
    scaleMode: found.paint.scaleMode ?? 'FILL',
    hadFilters: hasNonZeroFilters(found.paint),
  };

  node.setRelaunchData(RELAUNCH);

  figma.ui.postMessage(
    {
      t: 'edit.send',
      jobId,
      asset: {
        assetId,
        fileKey,
        nodeId: node.id,
        fillIndex: found.fillIndex,
        originalHash: found.paint.imageHash,
      },
      source: {
        width: size.width,
        height: size.height,
        mime: 'image/png',
        byteLength: bytes.length,
        scaleMode: found.paint.scaleMode ?? 'FILL',
        hasCropTransform: found.paint.scaleMode === 'CROP',
        hasNonZeroFilters: hasNonZeroFilters(found.paint),
        nodeName: node.name,
      },
      bytes,
    },
    // Uint8Array is a supported transfer type across this boundary.
  );
}

async function applyResult(
  result: any,
  bytes: Uint8Array,
  opts: { resetFilters: boolean; resetCrop: boolean },
): Promise<void> {
  const node = await figma.getNodeByIdAsync(result.nodeId);
  if (!node) {
    figma.ui.postMessage({ t: 'local-error', message: 'That layer no longer exists.' });
    return;
  }

  let image: Image;
  try {
    // createImage(bytes), not createImageAsync(url): Figma's allowedDomains matcher
    // refuses a localhost:PORT image URL in any spelling, even though it accepts the
    // WebSocket to the same origin. So the daemon pushes the PNG over the socket and
    // we decode it here. Throws "Image is too large" above 4096px -- the Photoshop-side
    // downscale is what keeps us under that.
    image = figma.createImage(bytes);
  } catch (err) {
    figma.ui.postMessage({ t: 'local-error', message: `Figma rejected the image: ${String(err)}` });
    return;
  }

  const outcome = swapImageFill(node, result.fillIndex, image.hash, {
    resetFilters: opts.resetFilters,
    resetCropTransform: opts.resetCrop,
  });

  if (!outcome.ok) {
    figma.ui.postMessage({ t: 'local-error', message: `Could not update the fill (${outcome.reason}).` });
    return;
  }

  node.setPluginData('assetId', result.assetId);
  node.setPluginData('assetOwnerNodeId', node.id);
  node.setRelaunchData(RELAUNCH);

  figma.ui.postMessage({
    t: 'applied',
    jobId: result.jobId,
    seq: result.seq,
    changed: outcome.changed,
  });
  figma.notify(outcome.changed ? `Updated from Photoshop (save ${result.seq})` : 'No pixel changes in that save');
}

figma.ui.onmessage = async (msg: any) => {
  switch (msg.t) {
    case 'ui.edit':
      await startEdit();
      break;

    case 'ui.token':
      await figma.clientStorage.setAsync(TOKEN_KEY, msg.token);
      break;

    case 'ui.apply': {
      const job = jobs[msg.result.jobId];
      await applyResult(msg.result, msg.bytes, {
        // Figma's own adjustments would re-apply on top of the Photoshop edit.
        resetFilters: msg.resetFilters ?? job?.hadFilters ?? false,
        // A normalized crop rect silently shifts when pixel dimensions change.
        resetCrop: msg.resetCrop ?? false,
      });
      break;
    }

    case 'ui.close':
      figma.closePlugin();
      return; // closePlugin disables APIs but does not abort execution
  }
};
