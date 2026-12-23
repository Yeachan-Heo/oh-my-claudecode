/**
 * `omc hook-integrity verify [--json]` and `omc hook-integrity store`: the SHA-256 baseline of the hook scripts of the plugin
 * (scripts/lib/hook-integrity.mjs). verify prints one line per script: PASS (Verified), FAIL (Tampered), WARN (NoBaseline, or
 * OrphanedHash with the prefix `orphaned`) and SKIP (NotInstalled). It exits 1 when any script is tampered, and also when there is
 * nothing to verify or no plugin root can be found.
 */
import { existsSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { readBaseline, storeBaseline, verifyHookIntegrity } from '../../../scripts/lib/hook-integrity.mjs';

export interface HookIntegrityOptions {
  /** Plugin root; CLAUDE_PLUGIN_ROOT, then the plugin root above this module (the built CLI sits in <plugin>/bridge), by default. */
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

/**
 * The first directory at or above `fromDir` that holds hooks/hooks.json, or null. The built CLI (bridge/cli.cjs) and the source
 * (src/cli/commands) both reach the plugin root this way, as libraryDir in moa.ts does.
 */
export function packagePluginRoot(fromDir: string): string | null {
  let dir = resolve(fromDir);
  for (;;) {
    if (existsSync(join(dir, 'hooks', 'hooks.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The plugin root above the module at `moduleUrl`: the built CLI sits in <plugin>/bridge, the source in src/cli/commands. */
export function defaultPluginRoot(moduleUrl: string): string | null {
  return packagePluginRoot(dirname(fileURLToPath(moduleUrl)));
}

function pluginRoot(options: HookIntegrityOptions): string | null {
  if (options.root) return resolve(options.root);
  if (process.env.CLAUDE_PLUGIN_ROOT) return resolve(process.env.CLAUDE_PLUGIN_ROOT);
  return defaultPluginRoot(import.meta.url);
}

const NO_PLUGIN_ROOT = 'omc hook-integrity: no plugin root found (pass --root or set CLAUDE_PLUGIN_ROOT)';

/** The plugin root, or null after a message: no root is found, or the root is not an existing path (--root or CLAUDE_PLUGIN_ROOT). */
function existingPluginRoot(options: HookIntegrityOptions): string | null {
  const root = pluginRoot(options);
  if (root === null) {
    console.error(NO_PLUGIN_ROOT);
    return null;
  }
  if (!existsSync(root)) {
    console.error(`omc hook-integrity: plugin root does not exist: ${root}`);
    return null;
  }
  return root;
}

/** Runs `omc hook-integrity verify`. Returns 1 when a script is tampered, when nothing is listed, or when no root is found. */
export async function hookIntegrityVerifyCommand(options: HookIntegrityOptions = {}): Promise<number> {
  const root = existingPluginRoot(options);
  if (root === null) return 1;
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
  if (entries.length === 0) {
    console.error(`omc hook-integrity verify: nothing to verify in ${root}: no hooks.json and no baseline`);
    return 1;
  }
  return entries.some((entry) => entry.state === 'Tampered') ? 1 : 0;
}

/**
 * Runs `omc hook-integrity store`: writes the baseline of the plugin root, replacing an existing one. Returns 0, or 1 when a
 * directory without hooks.json (a standalone install) has no baseline whose file list it could keep, or when no root is found.
 */
export async function hookIntegrityStoreCommand(options: HookIntegrityOptions = {}): Promise<number> {
  const root = existingPluginRoot(options);
  if (root === null) return 1;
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
