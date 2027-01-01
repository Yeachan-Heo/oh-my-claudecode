// The global node_modules that a process puts on its module search path before it loads @ast-grep/napi. The MCP server bundle
// does the same in its banner (`npm root -g` joins NODE_PATH, then Module._initPaths() reloads the search paths); the grep
// context hook and `omc doctor grep-context` reach this module instead. The Node install prefix is read without a process, then
// the root that held the package last time (kept in the grep context state directory). npm runs only when neither holds it.
import { execSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';

// The budget of npm root -g for the hook: at most this, unless a caller passes a larger cap to npmGlobalRoot.
const NPM_ROOT_MAX_MS = 1000;
const NPM_ROOT_MIN_MS = 100;

// The global npm root, read once per process: '' when npm is not available, null once npm timed out (the caller then waits for npm at most once).
let globalRootCache;

// '' when npm has no global root (npm missing or failing); null when npm did not answer in time. That timeout answer is kept for the
// process. The budget is timeoutMs, never more than capMs. null also when the budget is under NPM_ROOT_MIN_MS: that answer is not
// kept, so a later call with more budget may ask.
export function npmGlobalRoot(timeoutMs = NPM_ROOT_MAX_MS, capMs = NPM_ROOT_MAX_MS) {
  if (globalRootCache !== undefined) return globalRootCache;
  // Whole milliseconds: execSync rejects a fractional timeout, and the catch below would then keep '' for the process.
  const budget = Math.max(1, Math.floor(Math.min(timeoutMs, capMs)));
  if (!(budget >= NPM_ROOT_MIN_MS)) return null;
  try {
    globalRootCache = execSync('npm root -g', { encoding: 'utf8', timeout: budget, windowsHide: true }).trim();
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

// The state file of the root that held @ast-grep/napi when npm last named it. It lives in the grep context state directory of this user.
function rootMemoryFile() {
  const user = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return join(tmpdir(), `omc-grep-context-${user}`, 'napi-root.json');
}

// The directory is used only when it is a real directory owned by this user: another account must not steer NODE_PATH through it.
function trustedDirectory(dir, create) {
  try {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    return typeof process.getuid !== 'function' || info.uid === process.getuid();
  } catch {
    return false;
  }
}

function rememberedRoot(file) {
  if (!trustedDirectory(dirname(file), false)) return null;
  try {
    const { root } = JSON.parse(readFileSync(file, 'utf8'));
    return typeof root === 'string' && isAbsolute(root) ? root : null;
  } catch {
    return null;
  }
}

// Written through a temporary file and a rename. A failed write only means that the next process asks npm again.
function rememberRoot(file, root) {
  try {
    if (!trustedDirectory(dirname(file), true)) return;
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ root }), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // Only the memory is lost; the search still finds the package through npm.
  }
}

// What the last search that found no root looked at, for the message of `omc doctor grep-context`. '' after a search that found one.
let missingSearch = '';

/** The note on the last search that found no @ast-grep/napi: the roots it looked in and what npm answered. '' when none failed. */
export function globalSearchNote() {
  return missingSearch;
}

/**
 * Puts the global node_modules that holds @ast-grep/napi first on NODE_PATH, so a CommonJS require of it resolves, and returns that
 * root. Returns null, and changes nothing, when the package already resolves or no global root holds it. The order: the Node install
 * roots, then the remembered root (checked to still hold the package), then npm root -g, which gets timeoutMs and is asked only then.
 */
export function addGlobalNodeModulesToPath({
  timeoutMs = NPM_ROOT_MAX_MS,
  resolvable = astGrepResolvesHere,
  candidates = nodeInstallGlobalRoots(),
  npmRoot = (ms) => npmGlobalRoot(ms, ms),
  memoryFile = rootMemoryFile(),
} = {}) {
  if (resolvable()) return null;
  let root = candidates.find((dir) => hasAstGrepNapi(dir)) ?? null;
  if (root === null) {
    const remembered = rememberedRoot(memoryFile);
    if (remembered !== null && hasAstGrepNapi(remembered)) root = remembered;
  }
  let npm = 'not asked';
  if (root === null) {
    const npmDir = npmRoot(timeoutMs);
    if (npmDir === null) npm = `did not answer within ${timeoutMs} ms`;
    else if (npmDir === '') npm = 'no global root';
    else if (hasAstGrepNapi(npmDir)) {
      root = npmDir;
      rememberRoot(memoryFile, npmDir);
    } else npm = `${npmDir} (no @ast-grep/napi there)`;
  }
  if (root === null) {
    missingSearch = `looked in Node install roots ${candidates.join(', ') || 'none'}; npm root -g: ${npm}`;
    return null;
  }
  missingSearch = '';
  const current = process.env.NODE_PATH ?? '';
  if (!current.split(delimiter).includes(root)) {
    process.env.NODE_PATH = current ? `${root}${delimiter}${current}` : root;
    Module._initPaths();
  }
  return root;
}
