/**
 * Shared message contract between the Figma plugin, the bridge daemon, and (indirectly)
 * the Photoshop notifier script. Zero dependencies on purpose -- the plugin bundle and
 * the Node daemon both import this.
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 8787;

/** Written by FigmaBridgeSave.jsx, consumed by the bridge's receipts watcher. */
export interface Receipt {
  assetId: string;
  seq: number;
  /** Filename only, relative to the asset directory. */
  png: string;
  width: number;
  height: number;
  /** True when the .jsx had to shrink the export to fit Figma's 4096px ceiling. */
  downscaled: boolean;
  /** Epoch milliseconds. */
  ts: number;
}

export type JobState =
  | 'created'
  | 'launching'
  | 'open'
  | 'exported'
  | 'delivered'
  | 'failed'
  | 'cancelled';

export type ErrorCode =
  | 'PS_NOT_FOUND'
  | 'PS_COM_FAILED'
  | 'PS_LAUNCH_FAILED'
  | 'PS_TIMEOUT'
  | 'NOTIFIER_MISSING'
  | 'UNSUPPORTED_FORMAT'
  | 'TOO_LARGE'
  | 'CLOUD_DOC'
  | 'IO_BUSY'
  | 'BAD_TOKEN';

export type ScaleMode = 'FILL' | 'FIT' | 'CROP' | 'TILE';

export interface AssetRef {
  /** null on first edit; the bridge mints one and returns it. */
  assetId: string | null;
  fileKey: string;
  nodeId: string;
  fillIndex: number;
  /** Figma's Image.hash. A CONTENT hash -- diagnostic only, never a change signal. */
  originalHash: string;
}

export interface SourceDesc {
  width: number;
  height: number;
  mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'unknown';
  byteLength: number;
  scaleMode: ScaleMode;
  hasCropTransform: boolean;
  hasNonZeroFilters: boolean;
  nodeName: string;
}

export interface JobResult {
  jobId: string;
  assetId: string;
  seq: number;
  fileKey: string;
  nodeId: string;
  fillIndex: number;
  /** http://127.0.0.1:PORT/asset/<assetId>/<seq>.png?k=<token> */
  url: string;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  dimsChanged: boolean;
  /** Carried through from the source fill: the crop prompt is only relevant for CROP. */
  scaleMode: ScaleMode;
  downscaled: boolean;
  psdPath: string;
}

export type C2S =
  | { t: 'hello'; v: number; fileKey: string; token?: string; clientId: string }
  | { t: 'pair'; v: number; fileKey: string; code: string }
  | { t: 'edit.start'; jobId: string; asset: AssetRef; source: SourceDesc }
  | { t: 'edit.bytes'; jobId: string }
  | { t: 'edit.cancel'; jobId: string }
  | { t: 'job.ack'; jobId: string; seq: number; result: 'applied' | 'skipped' | 'error'; message?: string }
  /** Ask for a queued export to be re-sent with its bytes (job.result + binary frame). */
  | { t: 'redeliver'; assetId: string }
  | { t: 'ping' };

export type S2C =
  | {
      t: 'hello.ok';
      v: number;
      token: string;
      bridgeVersion: string;
      photoshop: { found: boolean; exe?: string; notifier: 'ok' | 'missing' | 'unknown' };
      pending: JobResult[];
    }
  | { t: 'pair.required' }
  | { t: 'pair.ok'; token: string }
  | { t: 'job.state'; jobId: string; state: JobState; detail?: string }
  | { t: 'job.result'; result: JobResult }
  | { t: 'error'; jobId?: string; code: ErrorCode; message: string }
  | { t: 'pong' };

