/**
 * `omc hook-integrity verify [--json]` and `omc hook-integrity store`: the SHA-256 baseline of the hook scripts of the plugin
 * (scripts/lib/hook-integrity.mjs). verify prints one line per script: PASS (Verified), FAIL (Tampered), WARN (NoBaseline, or
 * OrphanedHash with the prefix `orphaned`) and SKIP (NotInstalled). It exits 1 when any script is tampered.
 */
import { existsSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { readBaseline, storeBaseline, verifyHookIntegrity } from '../../../scripts/lib/hook-integrity.mjs';

export interface HookIntegrityOptions {
  /** Plugin root; CLAUDE_PLUGIN_ROOT, then the package root, by default. */
  root?: string;
  /** Print the entries as JSON (verify only). */
  json?: boolean;
}

const LABELS: Record<string, string> = {
  Verified: 'PASS',
  Tampered: 'FAIL',
  NoBaseline: 'WARN',
  NotInstalled: 'SKIP',
};

function pluginRoot(options: HookIntegrityOptions): string {
  if (options.root) return resolve(options.root);
  if (process.env.CLAUDE_PLUGIN_ROOT) return resolve(process.env.CLAUDE_PLUGIN_ROOT);
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

/** Runs `omc hook-integrity verify`. Returns 1 when a script is tampered, 0 otherwise. */
export async function hookIntegrityVerifyCommand(options: HookIntegrityOptions = {}): Promise<number> {
  const root = pluginRoot(options);
  const stateRoot = await resolveOmcStateRoot(root);
  const entries = verifyHookIntegrity(root, stateRoot);
  if (options.json) {
    console.log(JSON.stringify(entries, null, 2));
  } else {
    for (const { rel, state } of entries) {
      if (state === 'OrphanedHash') console.log(`WARN orphaned ${rel}`);
      else console.log(`${LABELS[state] ?? 'WARN'} ${rel}`);
    }
  }
  return entries.some((entry) => entry.state === 'Tampered') ? 1 : 0;
}

/**
 * Runs `omc hook-integrity store`: writes the baseline of the plugin root, replacing an existing one. Returns 0, or 1 when a
 * directory without hooks.json (a standalone install) has no baseline whose file list it could keep.
 */
export async function hookIntegrityStoreCommand(options: HookIntegrityOptions = {}): Promise<number> {
  const root = pluginRoot(options);
  const stateRoot = await resolveOmcStateRoot(root);
  // Without hooks.json the files come from the baseline being replaced; an empty list would store a baseline that checks nothing.
  const kept = existsSync(join(root, 'hooks', 'hooks.json'))
    ? undefined
    : Object.keys(readBaseline(stateRoot, root)?.files ?? {});
  if (kept !== undefined && kept.length === 0) {
    console.error('omc hook-integrity store: no hooks.json in this directory and no baseline to take its file list from; nothing stored');
    return 1;
  }
  const file = storeBaseline(root, stateRoot, kept);
  console.log(`stored ${file}`);
  return 0;
}
