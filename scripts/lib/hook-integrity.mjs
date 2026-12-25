/* global process */
// Hook integrity (OMC_HOOK_INTEGRITY=warn|enforce). A baseline holds the SHA-256 of every code file under scripts/ of a plugin root,
// and of the hooks/ modules that hooks.json lists, at the version that stored it. scripts/run.cjs compares the target of each hook
// and every code file under scripts/ with the baseline before it starts; `omc hook-integrity verify` compares all of them. The baseline lives in integrityStateDir() (OMC_STATE_DIR, else `~/.omc`), not of the project, so one
// baseline serves every project of a user; it is written read-only (0444). It protects against a change to a file after the first
// start of a version; it does not stop a malicious package or a process that also rewrites the baseline outside a session.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { hardenWindowsExeSearch } from './windows-search.mjs';

export const HOOK_INTEGRITY_STATES = Object.freeze({
  verified: 'Verified',
  tampered: 'Tampered',
  noBaseline: 'NoBaseline',
  notInstalled: 'NotInstalled',
  orphanedHash: 'OrphanedHash',
});

// The directories scripts/run.cjs checks with the target of a hook: every code file under them, since a hook may load any of them.
const GATE_MODULE_DIRS = ['scripts'];
const CODE_FILE_RE = /\.(?:mjs|cjs|js)$/;
// A hook script named in a shell command (the form `/omc-setup` writes): the whole file name, then a space, a quote or the end.
const COMMAND_SCRIPT_RE = /"?\$\{CLAUDE_PLUGIN_ROOT\}"?\/(scripts\/[^\s"']+\.(?:mjs|cjs|js))(?=["'\s]|$)/g;

/** The mode of the switch OMC_HOOK_INTEGRITY: 'warn', 'enforce', or null when the check is off. Only the trimmed value counts. */
export function hookIntegrityMode(env = process.env) {
  const value = String(env?.OMC_HOOK_INTEGRITY ?? '').trim();
  return value === 'warn' || value === 'enforce' ? value : null;
}

/** The directory of the baseline records: OMC_STATE_DIR, else ~/.omc. Every store and read goes through it; run.cjs repeats this rule. */
export function integrityStateDir() {
  return process.env.OMC_STATE_DIR || join(homedir(), '.omc');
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

/** The hook scripts of hooks/hooks.json as plugin-relative path -> event: the commands (scripts/run.cjs excepted) and the modules key. */
function hookEvents(pluginRoot) {
  const events = new Map();
  const hooks = readJson(join(pluginRoot, 'hooks', 'hooks.json'));
  if (!hooks || typeof hooks !== 'object') return events;
  for (const [event, groups] of Object.entries(hooks.hooks ?? {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        for (const arg of Array.isArray(hook?.args) ? hook.args : []) {
          const match = /\$\{CLAUDE_PLUGIN_ROOT\}\/(scripts\/[^\s"']+\.(?:mjs|cjs|js))$/.exec(String(arg));
          if (match && match[1] !== 'scripts/run.cjs') events.set(match[1], event);
        }
        for (const match of String(hook?.command ?? '').matchAll(COMMAND_SCRIPT_RE)) {
          if (match[1] !== 'scripts/run.cjs') events.set(match[1], event);
        }
      }
    }
  }
  for (const module of Array.isArray(hooks.modules) ? hooks.modules : []) {
    const rel = String(module).replace(/^\.\//, '');
    if (/^[A-Za-z0-9._-]+\.mjs$/.test(rel)) events.set(`hooks/${rel}`, null);
  }
  return events;
}

/** The plugin-relative paths of the code files under `dir`, recursively, sorted. Symbolic links are not followed; a missing dir is []. */
function codeFilesUnder(pluginRoot, dir) {
  const found = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = readdirSync(join(pluginRoot, ...rel.split('/')), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && CODE_FILE_RE.test(entry.name)) found.push(child);
    }
  };
  walk(dir);
  return found.sort();
}

/**
 * The hook files of a plugin root, sorted by path: every code file under scripts/ (scripts/run.cjs included) and the hooks/ modules
 * that hooks.json lists. `event` is the event of the hook in hooks.json that runs the file, or null when no hook runs it.
 */
export function listHookFiles(pluginRoot) {
  const found = hookEvents(pluginRoot);
  for (const rel of codeFilesUnder(pluginRoot, 'scripts')) {
    if (!found.has(rel)) found.set(rel, null);
  }
  found.set('scripts/run.cjs', null);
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
 * The baseline of a plugin root as the checks read it, once per check: `stored` maps every path the baseline names to its hash, and
 * `current` is that map when the baseline is for this plugin version, or null. A root without a plugin manifest (a standalone hooks
 * directory) has no version to compare, so its baseline stays in force.
 */
function loadPattern(pluginRoot, stateRoot) {
  const baseline = readBaseline(stateRoot, pluginRoot);
  const version = pluginVersion(pluginRoot);
  const versionMatches = !version || baseline?.version === version;
  return {
    real: realpathSync(pluginRoot),
    stored: baseline?.files ?? {},
    current: baseline && versionMatches ? baseline.files : null,
  };
}

/**
 * The state of each plugin-relative path in `rels` against a pattern from loadPattern, in the same order (HOOK_INTEGRITY_STATES).
 * A missing file is NotInstalled. A symbolic link in place of a file is Tampered: its target is outside the baseline's reach.
 */
function checkFiles(pattern, rels) {
  return rels.map((rel) => {
    const abs = join(pattern.real, ...rel.split('/'));
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      return HOOK_INTEGRITY_STATES.notInstalled;
    }
    if (stat.isSymbolicLink()) return HOOK_INTEGRITY_STATES.tampered;
    if (!stat.isFile()) return HOOK_INTEGRITY_STATES.notInstalled;
    const expected = pattern.current?.[rel];
    if (expected === undefined) return HOOK_INTEGRITY_STATES.noBaseline;
    return sha256(readFileSync(abs)) === expected ? HOOK_INTEGRITY_STATES.verified : HOOK_INTEGRITY_STATES.tampered;
  });
}

/** The state of one plugin-relative file against the baseline (HOOK_INTEGRITY_STATES). Use checkFiles for several files at once. */
export function checkFile(pluginRoot, rel, stateRoot) {
  return checkFiles(loadPattern(pluginRoot, stateRoot), [rel])[0];
}

/**
 * Every hook file of the plugin root against its baseline, sorted by path: [{ rel, state }]. The files are the listHookFiles of a
 * plugin with a hooks.json, or the files the baseline names without one (a standalone install). A baseline entry always names its
 * file: a deleted one is NotInstalled. A file that exists but no listing names any more (a hooks/ module dropped from hooks.json)
 * is OrphanedHash.
 */
export function verifyHookIntegrity(pluginRoot, stateRoot) {
  const pattern = loadPattern(pluginRoot, stateRoot);
  const listed = existsSync(join(pluginRoot, 'hooks', 'hooks.json'))
    ? listHookFiles(pluginRoot).map((entry) => entry.rel)
    : Object.keys(pattern.stored);
  const isListed = new Set(listed);
  const rels = [...new Set([...listed, ...Object.keys(pattern.stored)])].sort();
  const states = checkFiles(pattern, rels);
  return rels.map((rel, i) => ({
    rel,
    state: !isListed.has(rel) && states[i] !== HOOK_INTEGRITY_STATES.notInstalled ? HOOK_INTEGRITY_STATES.orphanedHash : states[i],
  }));
}

/** The path of a plugin file relative to its root, with '/' separators, for a file inside the root; null otherwise. */
export function pluginRelativePath(pluginRoot, absolutePath) {
  const rel = relative(resolve(pluginRoot), resolve(absolutePath));
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..') return null;
  return rel.split(sep).join('/');
}

/**
 * The state of one hook target for scripts/run.cjs: { rel, event, state, tampered }. `event` is the event of the hook in hooks.json, or null.
 * The baseline's state root is the one of the plugin root, not of the working directory. A target outside the plugin root has state null.
 * The check reads the target and every code file of GATE_MODULE_DIRS once each; a tampered one makes the state Tampered, and `tampered`
 * is the plugin-relative path of the first tampered file (the target comes first), or null.
 */
export async function gateHookTarget(pluginRoot, targetPath) {
  const rel = pluginRelativePath(pluginRoot, targetPath);
  if (rel === null) return { rel: null, event: null, state: null, tampered: null };
  const pattern = loadPattern(pluginRoot, integrityStateDir());
  // A baseline entry under those directories counts as well: a file replaced by a symbolic link is listed by the baseline alone.
  const stored = Object.keys(pattern.stored).filter((key) => GATE_MODULE_DIRS.some((dir) => key.startsWith(`${dir}/`)));
  const rels = [...new Set([rel, ...GATE_MODULE_DIRS.flatMap((dir) => codeFilesUnder(pluginRoot, dir)), ...stored])];
  // `rels` starts with the target, so its state is the first one unless a file is tampered.
  const states = checkFiles(pattern, rels);
  const tamperedAt = states.indexOf(HOOK_INTEGRITY_STATES.tampered);
  return {
    rel,
    event: hookEvents(pluginRoot).get(rel) ?? null,
    state: tamperedAt === -1 ? states[0] : HOOK_INTEGRITY_STATES.tampered,
    tampered: tamperedAt === -1 ? null : rels[tamperedAt],
  };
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
