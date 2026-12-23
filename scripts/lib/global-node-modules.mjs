// The global node_modules that a process puts on its module search path before it loads @ast-grep/napi. The MCP server bundle
// does the same in its banner (`npm root -g` joins NODE_PATH, then Module._initPaths() reloads the search paths); the grep
// context hook and `omc doctor grep-context` reach this module instead. The Node install prefix is read without a process, and
// npm runs only when that prefix holds no @ast-grep/napi, with at most NPM_ROOT_MAX_MS.
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';

// npm root -g runs in the caller's process: it gets at most NPM_ROOT_MAX_MS, and never more than the caller says is left of its budget.
const NPM_ROOT_MAX_MS = 1000;
const NPM_ROOT_MIN_MS = 100;

// The global npm root, read once per process: '' when npm is not available, null once npm timed out (the caller then waits for npm at most once).
let globalRootCache;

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

// The global roots that a Node install gives npm without asking npm: the prefix above its binary (nvm and fnm keep their global
// packages there) and, on Windows, the default npm prefix under %APPDATA%.
export function nodeInstallGlobalRoots({ execPath = process.execPath, platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const roots = [join(dirname(execPath), 'node_modules')];
    if (env.APPDATA && isAbsolute(env.APPDATA)) roots.push(join(env.APPDATA, 'npm', 'node_modules'));
    return roots;
  }
  return [join(dirname(execPath), '..', 'lib', 'node_modules')];
}

export function hasAstGrepNapi(root) {
  return existsSync(join(root, '@ast-grep', 'napi', 'package.json'));
}

// True when @ast-grep/napi already resolves from this plugin's own module lookup.
function astGrepResolvesHere() {
  try {
    createRequire(import.meta.url).resolve('@ast-grep/napi');
    return true;
  } catch {
    return false;
  }
}

/**
 * Puts the global node_modules that holds @ast-grep/napi first on NODE_PATH, so a CommonJS require of it resolves, and returns that
 * root. Returns null, and changes nothing, when the package already resolves or no global root holds it. The install prefix is tried
 * first; npm root -g runs only when the install prefix holds no @ast-grep/napi, within timeoutMs.
 */
export function addGlobalNodeModulesToPath({
  timeoutMs = NPM_ROOT_MAX_MS,
  resolvable = astGrepResolvesHere,
  candidates = nodeInstallGlobalRoots(),
  npmRoot = npmGlobalRoot,
} = {}) {
  if (resolvable()) return null;
  let root = candidates.find((dir) => hasAstGrepNapi(dir)) ?? null;
  if (root === null) {
    const npmDir = npmRoot(timeoutMs);
    if (npmDir && hasAstGrepNapi(npmDir)) root = npmDir;
  }
  if (root === null) return null;
  const current = process.env.NODE_PATH ?? '';
  if (!current.split(delimiter).includes(root)) {
    process.env.NODE_PATH = current ? `${root}${delimiter}${current}` : root;
    Module._initPaths();
  }
  return root;
}
