import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from './config.ts';
import type { JobResult, ScaleMode } from '../../protocol/src/index.ts';

export interface AssetRecord {
  assetId: string;
  fileKey: string;
  nodeId: string;
  fillIndex: number;
  psdPath: string;
  sourceName: string;
  originalWidth: number;
  originalHeight: number;
  scaleMode: ScaleMode;
  seq: number;
  /** Filename of the most recent export. Not always .png -- opaque images export as JPEG. */
  lastFile: string | null;
  lastExportedAt: number | null;
  /** Set when an export completed with no plugin connected. Replayed on next hello. */
  pendingResult: JobResult | null;
}

interface ManifestShape {
  version: number;
  assets: Record<string, AssetRecord>;
}

let cache: ManifestShape | null = null;

function load(): ManifestShape {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8')) as ManifestShape;
  } catch {
    cache = { version: 1, assets: {} };
  }
  return cache;
}

/** Write to a temp file then rename -- a torn manifest would orphan every PSD on disk. */
function persist(): void {
  const m = load();
  const tmp = config.manifestPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2), 'utf8');
  fs.renameSync(tmp, config.manifestPath);
}

export const store = {
  get(assetId: string): AssetRecord | undefined {
    return load().assets[assetId];
  },

  put(rec: AssetRecord): void {
    load().assets[rec.assetId] = rec;
    persist();
  },

  patch(assetId: string, fields: Partial<AssetRecord>): AssetRecord | undefined {
    const m = load();
    const rec = m.assets[assetId];
    if (!rec) return undefined;
    Object.assign(rec, fields);
    persist();
    return rec;
  },

  /** Results queued while no plugin was connected for that file. */
  pendingFor(fileKey: string): JobResult[] {
    return Object.values(load().assets)
      .filter((a) => a.fileKey === fileKey && a.pendingResult)
      .map((a) => a.pendingResult!)
      // Only the newest export per asset is worth replaying; older ones are superseded.
      .sort((a, b) => a.seq - b.seq);
  },

  clearPending(assetId: string): void {
    this.patch(assetId, { pendingResult: null });
  },

  all(): AssetRecord[] {
    return Object.values(load().assets);
  },

  remove(assetId: string): void {
    const m = load();
    delete m.assets[assetId];
    persist();
  },
};

/** Resolve an export by filename. Falls back to the legacy out.<seq>.png convention. */
export function assetFilePath(assetId: string, file: string | null, seq: number): string {
  return path.join(config.workspaceRoot, assetId, file ?? `out.${seq}.png`);
}
