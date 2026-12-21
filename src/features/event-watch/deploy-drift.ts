import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { WatchEmit } from './git.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;

/** Polling interval of the deploy-drift observer. */
export const DEPLOY_DRIFT_POLL_MS = 5 * 60_000;

/**
 * drift: the cached plugin and the checkout differ. in-sync: same version and
 * commit. unknown: not enough to tell; nothing is reported for it.
 */
export type DriftState = 'in-sync' | 'drift' | 'unknown';

interface VersionInfo {
  version: string | null;
  /** Read only when the cached directory is itself a git repository. */
  commit: string | null;
}

export interface DriftReport {
  state: DriftState;
  /** Identity of this pair of versions and commits; the event id is derived from it. */
  pair: string;
  cache: VersionInfo;
  checkout: VersionInfo;
}

/** Where the plugin cache keeps the installed oh-my-claudecode versions. */
export function pluginCacheRoot(): string {
  return join(getClaudeConfigDir(), 'plugins', 'cache', 'omc', 'oh-my-claudecode');
}

function readVersion(dir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

async function commitOf(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function semverParts(version: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareParts(a: number[], b: number[]): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The newest cached version, read from the package.json of each version directory. */
function newestCachedVersion(root: string): { version: string; dir: string } | null {
  if (!existsSync(root)) return null;
  let best: { version: string; dir: string; parts: number[] } | null = null;
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const version = readVersion(dir);
    const parts = version === null ? null : semverParts(version);
    if (version === null || parts === null) continue;
    if (best === null || compareParts(parts, best.parts) > 0) best = { version, dir, parts };
  }
  return best === null ? null : { version: best.version, dir: best.dir };
}

function driftState(cache: VersionInfo, checkout: VersionInfo): DriftState {
  if (cache.version === null || checkout.version === null) return 'unknown';
  if (cache.version !== checkout.version) return 'drift';
  if (cache.commit === null || checkout.commit === null) return 'unknown';
  return cache.commit === checkout.commit ? 'in-sync' : 'drift';
}

/** Compares the newest cached plugin with a checkout. Reads only; never changes either. */
export async function checkDeployDrift(checkout: string, cacheRoot: string = pluginCacheRoot()): Promise<DriftReport> {
  const cached = newestCachedVersion(cacheRoot);
  const cache: VersionInfo =
    cached === null
      ? { version: null, commit: null }
      : {
          version: cached.version,
          commit: existsSync(join(cached.dir, '.git')) ? await commitOf(cached.dir) : null,
        };
  const current: VersionInfo = { version: readVersion(checkout), commit: await commitOf(checkout) };
  const pair = `${cache.version ?? '-'}@${cache.commit ?? '-'}|${current.version ?? '-'}@${current.commit ?? '-'}`;
  return { state: driftState(cache, current), pair, cache, checkout: current };
}

function describeVersion(info: VersionInfo): string {
  const commit = info.commit === null ? '' : ` (${info.commit.slice(0, 7)})`;
  return `${info.version ?? 'unknown version'}${commit}`;
}

/** One check: a drift is reported once per pair of versions and commits. */
export async function observeDeployDrift(checkout: string, emit: WatchEmit, cacheRoot: string = pluginCacheRoot()): Promise<void> {
  const report = await checkDeployDrift(checkout, cacheRoot);
  if (report.state !== 'drift') return;
  await emit({
    event: 'deploy-drift',
    eventId: `deploy:${report.pair}`,
    projectName: basename(checkout),
    detail: `cached plugin ${describeVersion(report.cache)} differs from checkout ${describeVersion(report.checkout)}`,
  });
}
