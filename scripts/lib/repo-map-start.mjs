// The repo map block of the SessionStart context (opt-in: OMC_REPO_MAP_START=1). The block is read from the cache that the
// repo_map tool writes (src/tools/repo-map-tools.ts); this module never parses a source file. A cached file that changed or
// disappeared since it was cached is left out, and a detached child refreshes the cache for the next session. The switch
// and the budget are in repo-map-config.mjs; session-start.mjs loads this module only with the switch on.
import { execSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { cleanHostText } from './context-text-sanitize.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { BYTES_PER_TOKEN, CACHE_VERSION, DEFAULT_BUDGET_TOKENS } from './repo-map-config.mjs';
import { orderByRank, recentGitFiles, renderBody } from './repo-map-core.mjs';

const PATH_CHARS = 200;
const SIGNATURE_CHARS = 120;
// A lock older than this belongs to a child that was killed before it removed the lock.
const REFRESH_LOCK_MS = 10 * 60_000;

// The cache file of a folder, named as repo_map names it: the first 16 hex characters of the sha256 of the folder path.
export function repoMapCachePath(stateRoot, directory) {
  const key = createHash('sha256').update(resolve(directory)).digest('hex').slice(0, 16);
  return join(stateRoot, 'state', 'repo-map', `${key}.json`);
}

function readCache(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed.version === CACHE_VERSION && parsed.files ? parsed.files : {};
  } catch {
    return {};
  }
}

// The cached files whose path, mtime and size still match the file on disk, with their text cleaned for the context.
function freshFiles(directory, cache) {
  const files = [];
  for (const [rel, entry] of Object.entries(cache)) {
    try {
      const stats = statSync(join(directory, rel));
      if (stats.mtimeMs !== entry.mtimeMs || stats.size !== entry.size) continue;
    } catch {
      continue;
    }
    files.push({
      rel: cleanHostText(rel, PATH_CHARS),
      defs: entry.defs.map((def) => ({ ...def, signature: cleanHostText(maskSecrets(def.signature), SIGNATURE_CHARS) })),
      refs: entry.refs,
    });
  }
  return files;
}

// The `<repo-map>` block for the directory, cut to the budget, or null when the cache holds no definitions for it.
export function repoMapStartBlock(directory, stateRoot, { budgetTokens = DEFAULT_BUDGET_TOKENS } = {}) {
  const files = freshFiles(directory, readCache(repoMapCachePath(stateRoot, directory)));
  const body = renderBody(orderByRank(files, new Set(recentGitFiles(directory))), budgetTokens * BYTES_PER_TOKEN);
  if (body.length === 0) return null;
  return { full: ['<repo-map>', ...body, '</repo-map>'].join('\n') };
}

// The block cut to at most maxChars: whole definition lines go from its end, and the closing tag stays. Null when no definition
// line is left.
export function cutRepoMapBlock(full, maxChars) {
  if (full.length <= maxChars) return full;
  const lines = full.split('\n');
  const close = lines.pop();
  while (lines.length > 1 && [...lines, close].join('\n').length > maxChars) lines.pop();
  return lines.length > 1 ? [...lines, close].join('\n') : null;
}

// The global npm root, read once per process the way the bundle's banner reads it: '' when npm is not available, null once npm timed
// out (the hook then waits for npm at most once).
let globalRootCache;
// npm root -g runs in the hook process: it gets at most NPM_ROOT_MAX_MS, and never more than the caller says is left of the budget.
const NPM_ROOT_MAX_MS = 1000;
const NPM_ROOT_MIN_MS = 100;

// '' when npm has no global root (npm missing or failing); null when npm did not answer in time. That timeout answer is kept for the
// process. null also when fewer than NPM_ROOT_MIN_MS are left for npm: that answer is not kept, so a later call with more budget may ask.
export function npmGlobalRoot(timeoutMs = NPM_ROOT_MAX_MS) {
  if (globalRootCache !== undefined) return globalRootCache;
  if (!(timeoutMs >= NPM_ROOT_MIN_MS)) return null;
  try {
    globalRootCache = execSync('npm root -g', { encoding: 'utf8', timeout: Math.min(timeoutMs, NPM_ROOT_MAX_MS), windowsHide: true }).trim();
  } catch (error) {
    globalRootCache = error?.code === 'ETIMEDOUT' ? null : '';
  }
  return globalRootCache;
}

// True when the refresh bundle's bare import of @ast-grep/napi resolves: from the bundle's own node_modules lookup, or in a
// NODE_PATH entry or the global npm root, which the bundle's banner puts on NODE_PATH. zod is inlined into the bundle.
export function astGrepResolves(runtimeBase, { env = process.env, globalRoot = npmGlobalRoot } = {}) {
  try {
    createRequire(join(runtimeBase, 'bridge', 'repo-map-refresh.cjs')).resolve('@ast-grep/napi');
    return true;
  } catch {
    // Not under the plugin root: the NODE_PATH entries and the global root below.
  }
  const hasNapi = (dir) => dir !== '' && existsSync(join(dir, '@ast-grep', 'napi', 'package.json'));
  if ((env.NODE_PATH ?? '').split(delimiter).some(hasNapi)) return true;
  // null while the global root is unknown: the caller then neither starts a refresh nor reports that the refresh is off.
  const root = globalRoot();
  return root === null ? null : hasNapi(root);
}

// One refresh child per folder at a time. False while a lock younger than REFRESH_LOCK_MS is held.
function takeRefreshLock(lock) {
  try {
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') return false;
  }
  try {
    if (Date.now() - statSync(lock).mtimeMs < REFRESH_LOCK_MS) return false;
    writeFileSync(lock, String(process.pid));
    return true;
  } catch {
    return false;
  }
}

// The folder the automatic refresh may map: a folder inside a git repository, never the home folder or a filesystem root.
export function refreshableFolder(directory) {
  if (!directory) return false;
  const folder = resolve(directory);
  if (folder === resolve(homedir()) || dirname(folder) === folder) return false;
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

// Starts a detached child that runs the refresh bundle (bridge/repo-map-refresh.cjs) over the directory. The bundle maps the
// folder with repo_map, which writes the cache for the next session, and removes the lock when it exits. Returns false inside
// a background child; when the bundle is missing from the plugin root; when @ast-grep/napi does not resolve (see
// astGrepResolves); and while another refresh of the folder holds the lock. The child's failure is silent: the block then
// keeps the older cache.
export function refreshRepoMapInBackground(directory, runtimeBase, { stateRoot, env = process.env, spawnFn = spawn, globalRoot } = {}) {
  if (env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  const bundle = join(runtimeBase, 'bridge', 'repo-map-refresh.cjs');
  if (!refreshableFolder(directory)) return false;
  if (!existsSync(bundle) || !astGrepResolves(runtimeBase, { env, globalRoot })) return false;
  const lock = `${repoMapCachePath(stateRoot, directory)}.lock`;
  const release = () => {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  };
  if (!takeRefreshLock(lock)) return false;
  try {
    const child = spawnFn(process.execPath, [bundle, directory, lock], {
      cwd: directory,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    // A spawn that fails (EMFILE, EAGAIN) arrives as this event; without a listener it would end the hook.
    child.on('error', release);
    // From here the lock names the child: the child removes the lock only while it still holds it.
    if (child.pid !== undefined) writeFileSync(lock, String(child.pid));
    child.unref();
    return true;
  } catch {
    release();
    return false;
  }
}
