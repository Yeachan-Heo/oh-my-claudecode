// The repo map block of the SessionStart context (opt-in: OMC_REPO_MAP_START=1). The block is read from the cache that the
// repo_map tool writes (src/tools/repo-map-tools.ts); this module never parses a source file. A cached file that changed or
// disappeared since it was cached is left out, and a detached child refreshes the cache for the next session. The switch
// and the budget are in repo-map-config.mjs; session-start.mjs loads this module only with the switch on.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { cleanHostText } from './context-text-sanitize.mjs';
import { BYTES_PER_TOKEN, CACHE_VERSION, DEFAULT_BUDGET_TOKENS } from './repo-map-config.mjs';
import { orderByRank, recentGitFiles, renderBody } from './repo-map-core.mjs';

const PATH_CHARS = 200;
const SIGNATURE_CHARS = 120;
// The refresh child stops itself after this long. The tool's first pass is capped at 20 s, so this is a hard limit only.
const REFRESH_TIMEOUT_MS = 2 * 60_000;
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
      defs: entry.defs.map((def) => ({ ...def, signature: cleanHostText(def.signature, SIGNATURE_CHARS) })),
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

// The child imports dist/tools/repo-map-tools.js, whose bare imports (zod, @ast-grep/napi) resolve from the plugin root's
// node_modules. Without them the child would fail with no cache written, so the refresh is not started.
export function packagesResolve(runtimeBase) {
  try {
    const require = createRequire(join(runtimeBase, 'package.json'));
    require.resolve('zod');
    require.resolve('@ast-grep/napi');
    return true;
  } catch {
    return false;
  }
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

// Starts a detached child that runs repo_map over the directory, which writes the cache for the next session. Returns false
// inside a background child, where nothing starts; when the plugin root lacks the packages; and while another refresh of the
// folder holds the lock. The child's failure is silent: the block then keeps the older cache.
export function refreshRepoMapInBackground(directory, runtimeBase, { stateRoot, env = process.env, spawnFn = spawn } = {}) {
  if (env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  if (!packagesResolve(runtimeBase)) return false;
  const lock = `${repoMapCachePath(stateRoot, directory)}.lock`;
  const release = () => {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  };
  if (!takeRefreshLock(lock)) return false;
  const toolUrl = pathToFileURL(join(runtimeBase, 'dist', 'tools', 'repo-map-tools.js')).href;
  const childSource = [
    `import { unlinkSync } from 'node:fs';`,
    `const release = () => { try { unlinkSync(${JSON.stringify(lock)}); } catch { /* already gone */ } };`,
    `const stop = setTimeout(() => { release(); process.exit(0); }, ${REFRESH_TIMEOUT_MS});`,
    `stop.unref();`,
    `import(${JSON.stringify(toolUrl)})`,
    `  .then(({ repoMapTool }) => repoMapTool.handler({ path: ${JSON.stringify(directory)} }))`,
    `  .catch(() => {})`,
    `  .finally(() => { clearTimeout(stop); release(); });`,
  ].join('\n');
  try {
    const child = spawnFn(process.execPath, ['--input-type=module', '-e', childSource], {
      cwd: directory,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    // A spawn that fails (EMFILE, EAGAIN) arrives as this event; without a listener it would end the hook.
    child.on('error', release);
    child.unref();
    return true;
  } catch {
    release();
    return false;
  }
}
