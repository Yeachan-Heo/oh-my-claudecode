// The repo map block of the SessionStart context (opt-in: OMC_REPO_MAP_START=1). The block is read from the cache that the
// repo_map tool writes (src/tools/repo-map-tools.ts); this module never parses a source file. A cached file that changed or
// disappeared since it was cached is left out, and a detached child refreshes the cache for the next session.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { cleanHostText } from './context-text-sanitize.mjs';
import { BYTES_PER_TOKEN, orderByRank, recentGitFiles, renderBody } from './repo-map-core.mjs';

const CACHE_VERSION = 1; // Must match src/tools/repo-map-tools.ts.
const DEFAULT_BUDGET_TOKENS = 1024;
const MAX_BUDGET_TOKENS = 4096;
// The `<repo-map>` tags and the line breaks around the body.
const TAG_CHARS = 32;
const PATH_CHARS = 200;
const SIGNATURE_CHARS = 120;

function switchOn(value) {
  return ['1', 'true'].includes(String(value ?? '').trim().toLowerCase());
}

export function repoMapStartEnabled(env = process.env) {
  return switchOn(env.OMC_REPO_MAP_START);
}

// OMC_REPO_MAP_START_TOKENS: a positive integer up to the tool's maximum; any other value is the default.
export function repoMapStartTokens(env = process.env) {
  const parsed = Number((env.OMC_REPO_MAP_START_TOKENS || '').trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_BUDGET_TOKENS;
  return Math.min(parsed, MAX_BUDGET_TOKENS);
}

// Characters that the switch adds to the SessionStart budget: the map budget and its tags. Zero with the switch off.
export function repoMapStartBudgetChars(env = process.env) {
  return repoMapStartEnabled(env) ? repoMapStartTokens(env) * BYTES_PER_TOKEN + TAG_CHARS : 0;
}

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

// Starts a detached child that runs repo_map over the directory, which writes the cache for the next session. Returns false
// inside a background child, where nothing starts. The child's failure is silent: the block then keeps the older cache.
export function refreshRepoMapInBackground(directory, runtimeBase, { env = process.env, spawnFn = spawn } = {}) {
  if (env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  const toolUrl = pathToFileURL(join(runtimeBase, 'dist', 'tools', 'repo-map-tools.js')).href;
  const childSource = `import(${JSON.stringify(toolUrl)})\n`
    + `  .then(({ repoMapTool }) => repoMapTool.handler({ path: ${JSON.stringify(directory)} }))\n`
    + `  .catch(() => {});`;
  try {
    const child = spawnFn(process.execPath, ['--input-type=module', '-e', childSource], {
      cwd: directory,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
