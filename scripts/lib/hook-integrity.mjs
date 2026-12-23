/* global process */
// Hook integrity (OMC_HOOK_INTEGRITY=warn|enforce). A baseline holds the SHA-256 of every hook script of a plugin root at the
// version that stored it. scripts/run.cjs compares the target of each hook with the baseline before it starts, and
// `omc hook-integrity verify` compares all of them. The baseline lives in the state root of the plugin root (`~/.omc` for an installed
// plugin), not of the project, so one baseline serves every project of a user; it is written read-only (0444). It protects against a change to a script after the first start of a version; it does not stop a
// malicious package or a process that also rewrites the baseline outside a session.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';
import { hardenWindowsExeSearch } from './windows-search.mjs';

export const HOOK_INTEGRITY_STATES = Object.freeze({
  verified: 'Verified',
  tampered: 'Tampered',
  noBaseline: 'NoBaseline',
  notInstalled: 'NotInstalled',
  orphanedHash: 'OrphanedHash',
});

/** The mode of the switch OMC_HOOK_INTEGRITY: 'warn', 'enforce', or null when the check is off. Only the trimmed value counts. */
export function hookIntegrityMode(env = process.env) {
  const value = String(env?.OMC_HOOK_INTEGRITY ?? '').trim();
  return value === 'warn' || value === 'enforce' ? value : null;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function pluginVersion(pluginRoot) {
  const manifest = readJson(join(pluginRoot, '.claude-plugin', 'plugin.json'));
  return typeof manifest?.version === 'string' ? manifest.version : '';
}

// A relative import in the forms the hooks use: static import, export from, a literal import() and require().
const LOCAL_IMPORT_RE = /(?:import\s+(?:[^'"()]+?\s+from\s+)?|import\s*\(|export\s+\*\s+from\s+|export\s+\{[^}]*\}\s+from\s+|require\s*\()\s*['"](\.[^'"]+)['"]/g;
// The directories a hook module may import from. An import that leaves them (dist/, node_modules/) names no file this check hashes.
const HOOK_MODULE_DIRS = new Set(['hooks', 'scripts']);

/**
 * The local modules imported by the given plugin-relative files, transitively: a relative import of a .mjs, .cjs or .js file inside
 * scripts/ or hooks/. `files` lists the given files and the modules that exist, sorted. `missing` lists the given files and the imports
 * that name no file, as { rel, from }: `from` is the importing file, or null for a given file. A missing import is not hashed.
 */
export function hookImportClosure(pluginRoot, entries) {
  const root = resolve(pluginRoot);
  const present = new Set();
  const missing = [];
  const seen = new Set();
  const pending = entries.map((rel) => ({ rel, from: null }));
  while (pending.length > 0) {
    const { rel, from } = pending.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = join(root, ...rel.split('/'));
    let source;
    try {
      source = readFileSync(abs, 'utf8');
    } catch {
      missing.push({ rel, from });
      continue;
    }
    present.add(rel);
    for (const match of source.matchAll(LOCAL_IMPORT_RE)) {
      const spec = match[1];
      if (!/\.(?:mjs|cjs|js)$/.test(spec)) continue;
      const target = pluginRelativePath(root, resolve(dirname(abs), spec));
      if (target === null || !HOOK_MODULE_DIRS.has(target.split('/')[0])) continue;
      pending.push({ rel: target, from: rel });
    }
  }
  return { files: [...present].sort(), missing };
}

/**
 * The hook scripts of a plugin root, sorted by path: the commands and modules of hooks/hooks.json, scripts/run.cjs, and every local
 * module they import (hookImportClosure). `event` is the event of the hook that runs the script, or null for a module, a helper and the runner.
 */
export function listHookFiles(pluginRoot) {
  const found = new Map();
  const hooks = readJson(join(pluginRoot, 'hooks', 'hooks.json'));
  if (hooks && typeof hooks === 'object') {
    for (const [event, groups] of Object.entries(hooks.hooks ?? {})) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          for (const arg of Array.isArray(hook?.args) ? hook.args : []) {
            const match = /\$\{CLAUDE_PLUGIN_ROOT\}\/(scripts\/[^\s"']+\.(?:mjs|cjs|js))$/.exec(String(arg));
            if (match && match[1] !== 'scripts/run.cjs') found.set(match[1], event);
          }
        }
      }
    }
    for (const module of Array.isArray(hooks.modules) ? hooks.modules : []) {
      const rel = String(module).replace(/^\.\//, '');
      if (/^[A-Za-z0-9._-]+\.mjs$/.test(rel)) found.set(`hooks/${rel}`, null);
    }
  }
  found.set('scripts/run.cjs', null);
  for (const rel of hookImportClosure(pluginRoot, [...found.keys()]).files) {
    if (!found.has(rel)) found.set(rel, null);
  }
  return [...found.keys()].sort().map((rel) => ({ rel, event: found.get(rel) }));
}

/** The baseline record for a plugin root, or null when none is stored: { version, files: { rel: sha256 } }. */
export function readBaseline(stateRoot, pluginRoot) {
  const record = readJson(baselinePath(stateRoot, pluginRoot));
  if (!record || typeof record !== 'object' || typeof record.files !== 'object' || record.files === null) return null;
  return { version: typeof record.version === 'string' ? record.version : '', files: record.files };
}

function baselinePath(stateRoot, pluginRoot) {
  const key = sha256(realpathSync(pluginRoot)).slice(0, 16);
  return join(stateRoot, 'hook-integrity', `${key}.json`);
}

/**
 * Stores the baseline of a plugin root: the hash of every file in `rels` (default: listHookFiles) that exists now. `version`
 * defaults to the version of the plugin manifest. The file is written atomically and then set to 0444.
 */
export function storeBaseline(
  pluginRoot,
  stateRoot,
  rels = listHookFiles(pluginRoot).map((entry) => entry.rel),
  version = pluginVersion(pluginRoot),
) {
  const real = realpathSync(pluginRoot);
  const files = {};
  for (const rel of rels) {
    const abs = join(real, ...rel.split('/'));
    if (existsSync(abs)) files[rel] = sha256(readFileSync(abs));
  }
  const file = baselinePath(stateRoot, pluginRoot);
  // A read-only baseline from an earlier store must be writable before the rename: Windows refuses to replace it otherwise.
  if (existsSync(file)) chmodSync(file, 0o644);
  atomicWriteFileSync(file, `${JSON.stringify({ version, files }, null, 2)}\n`);
  chmodSync(file, 0o444);
  return file;
}

/** Stores a baseline only when none exists or its version differs from the plugin version. Returns { stored }. */
export function ensureBaseline(pluginRoot, stateRoot) {
  const existing = readBaseline(stateRoot, pluginRoot);
  if (existing && existing.version === pluginVersion(pluginRoot)) return { stored: false };
  storeBaseline(pluginRoot, stateRoot);
  return { stored: true };
}

/**
 * The state of one hook script against the baseline (HOOK_INTEGRITY_STATES). `rel` is relative to the plugin root. A symbolic link
 * in place of the script is Tampered: its target is outside the baseline's reach. In a plugin root with a manifest, a baseline stored
 * by another version is no baseline, so the first SessionStart of the new version can store one.
 */
export function checkFile(pluginRoot, rel, stateRoot) {
  const abs = join(realpathSync(pluginRoot), ...rel.split('/'));
  let stat;
  try {
    stat = lstatSync(abs);
  } catch {
    return HOOK_INTEGRITY_STATES.notInstalled;
  }
  if (stat.isSymbolicLink()) return HOOK_INTEGRITY_STATES.tampered;
  if (!stat.isFile()) return HOOK_INTEGRITY_STATES.notInstalled;
  const baseline = readBaseline(stateRoot, pluginRoot);
  // A root without a plugin manifest (a standalone hooks directory) has no version to compare: its baseline stays in force.
  const current = pluginVersion(pluginRoot);
  const versionMatches = !current || baseline?.version === current;
  const expected = baseline && versionMatches ? baseline.files?.[rel] : undefined;
  if (expected === undefined) return HOOK_INTEGRITY_STATES.noBaseline;
  return sha256(readFileSync(abs)) === expected ? HOOK_INTEGRITY_STATES.verified : HOOK_INTEGRITY_STATES.tampered;
}

/**
 * Every hook script of the plugin root against its baseline, sorted by path: [{ rel, state }]. A script with no baseline is
 * NoBaseline; a baseline entry with no script in hooks.json is OrphanedHash; a listed script missing on disk is NotInstalled.
 * A directory without hooks.json (a standalone install) lists the files its baseline names.
 */
export function verifyHookIntegrity(pluginRoot, stateRoot) {
  const baseline = readBaseline(stateRoot, pluginRoot);
  const listed = existsSync(join(pluginRoot, 'hooks', 'hooks.json'))
    ? listHookFiles(pluginRoot).map((entry) => entry.rel)
    : Object.keys(baseline?.files ?? {});
  const orphaned = Object.keys(baseline?.files ?? {}).filter((rel) => !listed.includes(rel));
  return [...new Set([...listed, ...orphaned])].sort().map((rel) => ({
    rel,
    state: orphaned.includes(rel) ? HOOK_INTEGRITY_STATES.orphanedHash : checkFile(pluginRoot, rel, stateRoot),
  }));
}

/** The path of a plugin file relative to its root, with '/' separators, for a file inside the root; null otherwise. */
export function pluginRelativePath(pluginRoot, absolutePath) {
  const rel = relative(resolve(pluginRoot), resolve(absolutePath));
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..') return null;
  return rel.split(sep).join('/');
}

/**
 * The state of one hook target for scripts/run.cjs: { rel, event, state }. `event` is the event of the hook in hooks.json, or null.
 * The baseline's state root is the one of the plugin root, not of the working directory. A target outside the plugin root has state null.
 * A tampered local module the target imports (hookImportClosure) makes the state Tampered as well.
 */
export async function gateHookTarget(pluginRoot, targetPath) {
  const rel = pluginRelativePath(pluginRoot, targetPath);
  if (rel === null) return { rel: null, event: null, state: null };
  const stateRoot = await resolveOmcStateRoot(pluginRoot);
  const event = listHookFiles(pluginRoot).find((entry) => entry.rel === rel)?.event ?? null;
  let state = checkFile(pluginRoot, rel, stateRoot);
  if (state !== HOOK_INTEGRITY_STATES.tampered) {
    const modules = hookImportClosure(pluginRoot, [rel]).files.filter((dep) => dep !== rel);
    if (modules.some((dep) => checkFile(pluginRoot, dep, stateRoot) === HOOK_INTEGRITY_STATES.tampered)) {
      state = HOOK_INTEGRITY_STATES.tampered;
    }
  }
  return { rel, event, state };
}

// Entry point for scripts/run.cjs, which is synchronous and cannot import this ESM module: argv is --gate <pluginRoot> <targetPath>.
// The flag is required: the built CLI bundle (bridge/cli.cjs) also gets import.meta.url set to its own path, so without it every
// CLI command would run this gate. It prints one JSON line. A failure prints nothing and exits non-zero, so the runner runs the hook (fail-open).
if (process.argv[1] && process.argv[2] === '--gate' && import.meta.url === pathToFileURL(process.argv[1]).href) {
  hardenWindowsExeSearch();
  const [, pluginRoot, targetPath] = process.argv.slice(2);
  gateHookTarget(pluginRoot, targetPath).then(
    (verdict) => process.stdout.write(`${JSON.stringify(verdict)}\n`),
    () => process.exit(1),
  );
}
