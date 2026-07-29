import * as fs from 'node:fs';
import * as path from 'node:path';
import { config } from '../config.ts';

/**
 * Find Photoshop.exe without touching the registry.
 *
 * The old implementation shelled out to `reg query`. That is a child process on a tool
 * whose whole point is now "the daemon spawns nothing but Photoshop", and it was also the
 * source of a real bug: App Paths could point at one install while the COM server pointed
 * at another, so we would launch one Photoshop and automate a different one. With COM gone
 * there is exactly one question — which executable do we launch — and the answer is
 * recorded in settings.json where a human can read and change it.
 *
 * Resolution order: env override, then the recorded choice, then a filesystem scan.
 * There is deliberately NO registry fallback: a fallback that fires rarely shows up in
 * security telemetry rarely, which is the worst possible shape for an unexplained event.
 */

export interface PhotoshopInstall {
  exe: string;
  label: string;
  year: number;
  beta: boolean;
}

let cached: string | null | undefined;

function candidateRoots(): string[] {
  const roots = new Set<string>();
  // ProgramW6432 is correct even if we are somehow running 32-bit.
  for (const v of [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
  ]) {
    if (v) roots.add(path.join(v, 'Adobe'));
  }
  roots.add('C:\\Program Files\\Adobe');
  // Adobe installs are commonly relocated to a second drive.
  for (const d of ['D', 'E', 'F']) roots.add(`${d}:\\Program Files\\Adobe`);
  return [...roots];
}

/** Every Photoshop install we can see, newest first. */
export function findInstalls(): PhotoshopInstall[] {
  const found: PhotoshopInstall[] = [];
  for (const root of candidateRoots()) {
    let entries: fs.Dirent[];
    try {
      if (!fs.existsSync(root)) continue;
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || !/^Adobe Photoshop\b/i.test(e.name)) continue;
      const exe = path.join(root, e.name, 'Photoshop.exe');
      if (!fs.existsSync(exe)) continue;
      if (found.some((f) => f.exe.toLowerCase() === exe.toLowerCase())) continue;
      found.push({
        exe,
        label: e.name,
        year: Number(e.name.match(/(\d{4})/)?.[1] ?? 0),
        beta: /beta/i.test(e.name),
      });
    }
  }
  // Newest wins; a "(Beta)" build loses to a real release of the same year.
  return found.sort((a, b) => b.year - a.year || Number(a.beta) - Number(b.beta));
}

function readSetting(): string | null {
  try {
    const s = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8'));
    return typeof s.photoshopExe === 'string' ? s.photoshopExe : null;
  } catch {
    return null;
  }
}

function writeSetting(exe: string): void {
  try {
    let s: Record<string, unknown> = {};
    try {
      s = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8'));
    } catch {}
    s.photoshopExe = exe;
    fs.writeFileSync(config.settingsPath, JSON.stringify(s, null, 2), 'utf8');
  } catch {
    // Not fatal — we just re-scan next time.
  }
}

export function locatePhotoshop(): string | null {
  if (cached !== undefined) return cached;

  const override = process.env.FPB_PHOTOSHOP_EXE;
  if (override && fs.existsSync(override)) {
    cached = override;
    return cached;
  }

  const recorded = readSetting();
  if (recorded && fs.existsSync(recorded)) {
    cached = recorded;
    return cached;
  }

  const installs = findInstalls();
  if (!installs.length) {
    cached = null;
    return cached;
  }

  // Record the choice so it is stable across runs and inspectable by a human. "Newest"
  // is only a guess at intent, and Photoshop is single-instance per machine, so someone
  // running 2021 while we launch 2025 needs a way to correct us.
  cached = installs[0].exe;
  writeSetting(cached);
  return cached;
}

/** For diagnostics: reset the memoised result so a changed setting takes effect. */
export function resetLocateCache(): void {
  cached = undefined;
}
