/**
 * `omc hook-integrity verify [--json]` and `omc hook-integrity store`: the SHA-256 baseline of the hook scripts of the plugin
 * (scripts/lib/hook-integrity.mjs). verify prints one line per script: PASS (Verified), FAIL (Tampered), WARN (NoBaseline, or
 * OrphanedHash with the prefix `orphaned`) and SKIP (NotInstalled). It exits 1 when any script is tampered.
 */
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { storeBaseline, verifyHookIntegrity } from '../../../scripts/lib/hook-integrity.mjs';

export interface HookIntegrityOptions {
  /** Plugin root; CLAUDE_PLUGIN_ROOT, then the package root, by default. */
  root?: string;
  /** Directory whose state root holds the baseline; the current directory by default. */
  cwd?: string;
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
  const stateRoot = await resolveOmcStateRoot(resolve(options.cwd ?? process.cwd()));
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

/** Runs `omc hook-integrity store`: writes the baseline of the plugin root, replacing an existing one. Returns 0. */
export async function hookIntegrityStoreCommand(options: HookIntegrityOptions = {}): Promise<number> {
  const root = pluginRoot(options);
  const stateRoot = await resolveOmcStateRoot(resolve(options.cwd ?? process.cwd()));
  const file = storeBaseline(root, stateRoot);
  console.log(`stored ${file}`);
  return 0;
}
