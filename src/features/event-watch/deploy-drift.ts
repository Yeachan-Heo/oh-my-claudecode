import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { WatchEmit } from './git.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
/** The plugin's id in the installed-plugins registry. */
const PLUGIN_ID = 'oh-my-claudecode@omc';

/** Polling interval of the deploy-drift observer. */
export const DEPLOY_DRIFT_POLL_MS = 5 * 60_000;

/**
 * drift: the registered plugin and the checkout differ. in-sync: same version and
 * commit. unknown: the registry or the checkout does not say enough; nothing is reported for it.
 */
export type DriftState = 'in-sync' | 'drift' | 'unknown';

interface VersionInfo {
  version: string | null;
  commit: string | null;
}

export interface DriftReport {
  state: DriftState;
  /** Identity of this pair of versions and commits; the event id is derived from it. */
  pair: string;
  /** The plugin as the installed-plugins registry records it. */
  registered: VersionInfo;
  checkout: VersionInfo;
}

/** The installed-plugins registry the plugin manager keeps; it names the version and git commit of each plugin. */
export function installedPluginsFile(): string {
  return join(getClaudeConfigDir(), 'plugins', 'installed_plugins.json');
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

/** The plugin's version and git commit as the registry records them; null when the registry does not list it. */
function registeredPlugin(file: string): VersionInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { plugins?: Record<string, unknown> };
    const entries = parsed.plugins?.[PLUGIN_ID];
    if (!Array.isArray(entries)) return null;
    for (const entry of entries as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { version, gitCommitSha } = entry as { version?: unknown; gitCommitSha?: unknown };
      if (typeof version === 'string') {
        return { version, commit: typeof gitCommitSha === 'string' ? gitCommitSha : null };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function driftState(registered: VersionInfo, checkout: VersionInfo): DriftState {
  if (registered.version === null || checkout.version === null) return 'unknown';
  if (registered.version !== checkout.version) return 'drift';
  if (registered.commit === null || checkout.commit === null) return 'unknown';
  return registered.commit === checkout.commit ? 'in-sync' : 'drift';
}

/** Compares the registered plugin with a checkout. Reads only; never changes either. */
export async function checkDeployDrift(checkout: string, registry: string = installedPluginsFile()): Promise<DriftReport> {
  const registered: VersionInfo = registeredPlugin(registry) ?? { version: null, commit: null };
  const current: VersionInfo = { version: readVersion(checkout), commit: await commitOf(checkout) };
  const pair = `${registered.version ?? '-'}@${registered.commit ?? '-'}|${current.version ?? '-'}@${current.commit ?? '-'}`;
  return { state: driftState(registered, current), pair, registered, checkout: current };
}

function describeVersion(info: VersionInfo): string {
  const commit = info.commit === null ? '' : ` (${info.commit.slice(0, 7)})`;
  return `${info.version ?? 'unknown version'}${commit}`;
}

/** One check: a drift is reported once per pair of versions and commits. */
export async function observeDeployDrift(checkout: string, emit: WatchEmit, registry: string = installedPluginsFile()): Promise<void> {
  const report = await checkDeployDrift(checkout, registry);
  if (report.state !== 'drift') return;
  await emit({
    event: 'deploy-drift',
    eventId: `deploy:${report.pair}`,
    projectName: basename(checkout),
    detail: `registered plugin ${describeVersion(report.registered)} differs from checkout ${describeVersion(report.checkout)}`,
  });
}
