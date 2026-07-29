/**
 * Image-fill helpers. MAIN THREAD ONLY -- this file touches figma.* and must never be
 * bundled into the UI iframe.
 */

const ZERO_FILTERS: ImageFilters = {
  exposure: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
  tint: 0,
  highlights: 0,
  shadows: 0,
};

const IDENTITY_TRANSFORM: Transform = [
  [1, 0, 0],
  [0, 1, 0],
];

export type FillableNode = SceneNode & { fills: ReadonlyArray<Paint> | typeof figma.mixed };

export function isFillable(node: BaseNode): node is FillableNode {
  return 'fills' in node;
}

export interface ImageFillInfo {
  fillIndex: number;
  paint: ImagePaint;
}

/** First visible image paint, topmost last -- that's the one the user sees. */
export function findImageFill(node: BaseNode): ImageFillInfo | null {
  if (!isFillable(node)) return null;
  const fills = node.fills;
  if (fills === figma.mixed) return null;
  for (let i = fills.length - 1; i >= 0; i--) {
    const p = fills[i];
    if (p.type === 'IMAGE' && p.imageHash && p.visible !== false) {
      return { fillIndex: i, paint: p };
    }
  }
  return null;
}

export function hasNonZeroFilters(paint: ImagePaint): boolean {
  const f = paint.filters;
  if (!f) return false;
  return (
    !!f.exposure || !!f.contrast || !!f.saturation ||
    !!f.temperature || !!f.tint || !!f.highlights || !!f.shadows
  );
}

export interface SwapOptions {
  /** Zero Figma's own image adjustments. They would stack on top of the Photoshop edit. */
  resetFilters: boolean;
  /** Reset the crop rect. Only meaningful when scaleMode === 'CROP'. */
  resetCropTransform: boolean;
}

export type SwapOutcome =
  | { ok: true; changed: boolean }
  | { ok: false; reason: 'MIXED_FILLS' | 'NOT_IMAGE_FILL' | 'NOT_FILLABLE' };

export function swapImageFill(
  node: BaseNode,
  fillIndex: number,
  newHash: string,
  opts: SwapOptions,
): SwapOutcome {
  if (!isFillable(node)) return { ok: false, reason: 'NOT_FILLABLE' };

  const fills = node.fills;
  if (fills === figma.mixed) return { ok: false, reason: 'MIXED_FILLS' };

  const current = fills[fillIndex];
  if (!current || current.type !== 'IMAGE') return { ok: false, reason: 'NOT_IMAGE_FILL' };

  // Image.hash is a CONTENT hash, so a no-op save in Photoshop returns the same hash.
  // Skipping the write here keeps the user's undo history free of empty entries.
  if (current.imageHash === newHash && !opts.resetFilters && !opts.resetCropTransform) {
    return { ok: true, changed: false };
  }

  // Paints are immutable and frozen: mutating fills[i].imageHash silently does nothing.
  // Clone the array, and spread the one paint we replace -- spreading (rather than
  // listing fields) preserves scaleMode, imageTransform, scalingFactor, rotation,
  // opacity, blendMode and visible, including any property Figma adds in future.
  // Built as one literal: ImagePaint's own properties are readonly, so assigning after
  // the spread does not typecheck (and would be lying about the paint being mutable).
  const next = fills.slice() as Paint[];
  const replacement: ImagePaint = {
    ...current,
    imageHash: newHash,
    ...(opts.resetFilters ? { filters: ZERO_FILTERS } : {}),
    ...(opts.resetCropTransform && current.scaleMode === 'CROP'
      ? { imageTransform: IDENTITY_TRANSFORM }
      : {}),
  };

  next[fillIndex] = replacement;
  (node as any).fills = next; // one reassignment == one undo entry
  return { ok: true, changed: true };
}
