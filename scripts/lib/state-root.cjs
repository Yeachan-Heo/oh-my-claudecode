// Thin delegator → src/lib/worktree-paths.ts::resolveSessionStatePaths. DO NOT reimplement here.

/**
 * State Root Resolver (CJS)
 *
 * Single authoritative entry point for resolving the .omc root directory in
 * CJS hook scripts, respecting the OMC_STATE_DIR environment variable.
 *
 * See scripts/lib/state-root.mjs for full documentation.
 */

'use strict';

const { join, basename, dirname, resolve, sep } = require('path');
const { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } = require('fs');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const { homedir, tmpdir } = require('os');

function findWorkspaceRoot(directory) {
  if (process.env.OMC_DISABLE_MULTIREPO === '1') return null;
  const home = resolve(homedir());
  let cursor = resolve(directory);
  while (true) {
    if (cursor === home) return null;
    if (existsSync(join(cursor, '.omc-workspace'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

// The text of a regular file, opened without waiting for a writer: a FIFO, a device or a directory is refused (ENOTREG) and
// never read. A mirror of the fstat check of readRegularFile in regular-file.mjs, which this CJS module cannot import on every
// supported Node; the mapping of a refused open to ENOTREG is not mirrored, since every caller here treats any error alike.
function readRegularText(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
  try {
    if (!fstatSync(fd).isFile()) {
      const error = new Error(`${path} is not a regular file`);
      error.code = 'ENOTREG';
      throw error;
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function workspaceIdentifier(workspaceRoot) {
  try {
    const config = JSON.parse(readRegularText(join(workspaceRoot, '.omc-workspace')));
    if (typeof config.id === 'string' && config.id.trim()) {
      const safeId = config.id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      return `${safeId}-${createHash('sha256').update(safeId).digest('hex').slice(0, 16)}`;
    }
  } catch {}
  const hash = createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16);
  return `${basename(workspaceRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`;
}

// git localizes its error messages; probeGitRoot() classifies "not a git
// repository" by matching the English stderr, so every spawn forces the C
// locale. Without it a non-English shell turns a benign non-git directory
// into a thrown error (#4033, mirrors the src/lib/worktree-paths.ts fix).
function gitEnv() { return { ...process.env, LC_ALL: 'C' }; }

function primaryGitRoot(gitRoot) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim();
    if (basename(commonDir) === '.git' && !commonDir.includes('/.git/modules/')) return dirname(commonDir);
  } catch {}
  return gitRoot;
}

function probeGitRoot(directory) {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim() || null; }
  catch (error) { if (error?.code === 'ENOENT' || (error?.status === 128 && /not a git repository/i.test(String(error?.stderr ?? '')))) return null; throw error; }
}

const SENSITIVE_DIR_NAMES = new Set([
  'ssh', '.ssh', '.gnupg', '.aws', '.azure', '.gcloud', '.kube', '.pki', '.config', '.claude', '.claude.json', '.codex', '.gemini',
  '.cursor', '.vscode', '.ollama', '.docker', '.npm', '.cache', '.local',
  'desktop', 'documents', 'downloads', 'pictures', 'photos', 'music', 'movies', 'videos', 'public', 'library',
]);

// The temp directory and the system roots, as isSensitiveStateLocation in src/lib/worktree-paths.ts lists them.
function sensitiveAbsoluteRoots() {
  const roots = [resolve(tmpdir())];
  if (process.platform === 'win32') {
    roots.push('C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData');
    const drive = /^[a-zA-Z]:/.exec(resolve(homedir()));
    if (drive) roots.push(`${drive[0]}\\Windows`, `${drive[0]}\\Program Files`, `${drive[0]}\\Program Files (x86)`, `${drive[0]}\\ProgramData`);
  } else {
    // As sensitiveAbsoluteRoots in src/lib/worktree-paths.ts: /tmp subdirectories count only behind OMC_STATE_TMP_ROOTS_SENSITIVE=1.
    if (process.env.OMC_STATE_TMP_ROOTS_SENSITIVE === '1') roots.push('/tmp', '/private/tmp');
    roots.push('/var', '/usr', '/etc', '/opt', '/private/var');
  }
  return roots;
}

// Mirrors isSensitiveStateLocation in src/lib/worktree-paths.ts, realpath step included: the candidate, home and the roots are
// compared by their real paths, and a path that does not resolve keeps its lexical form. The walk up to the filesystem root ends
// it and does not refuse it: a workspace is unsafe at home, at the filesystem root, at /tmp or /private/tmp (whatever tmpdir()
// says), under a dot directory (except .omc), under a sensitive directory name, or under the temp directory or a system root.
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isSafeWorkspaceRoot(workspaceRoot) {
  const home = canonicalPath(homedir());
  const candidate = canonicalPath(workspaceRoot);
  if (candidate === home || dirname(candidate) === candidate) return false;
  if (candidate === '/tmp' || candidate === '/private/tmp') return false;
  let cursor = candidate;
  while (true) {
    const name = basename(cursor).toLowerCase();
    if ((name.startsWith('.') && name !== '.omc') || SENSITIVE_DIR_NAMES.has(name)) return false;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const fold = (path) => (process.platform === 'win32' ? path.toLowerCase() : path);
  const target = fold(candidate);
  return !sensitiveAbsoluteRoots().some((root) => {
    const base = fold(canonicalPath(root));
    return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
  });
}

/**
 * Resolve the .omc root directory, respecting OMC_STATE_DIR.
 *
 * @param {string} directory - Worktree root directory
 * @returns {Promise<string>} Absolute path to the .omc root
 */
async function resolveOmcStateRoot(directory) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) {
    const distPath = join(pluginRoot, 'dist', 'lib', 'worktree-paths.js');
    if (existsSync(distPath)) {
      const { pathToFileURL } = require('url');
      const { getOmcRoot, resolveSessionStateAnchor } = await import(pathToFileURL(distPath).href);
      return getOmcRoot(resolveSessionStateAnchor(directory));
    }
  }

  // Inline fallback: preserve the canonical non-git identity used by the
  // TypeScript resolver when the generated distribution is unavailable.
  const customDir = process.env.OMC_STATE_DIR;
  if (customDir) {
    const workspaceRoot = findWorkspaceRoot(directory);
    if (workspaceRoot) return join(customDir, workspaceIdentifier(workspaceRoot));
    const gitRoot = probeGitRoot(directory);
    if (!gitRoot) return join(customDir, 'non-git');
    const primaryRoot = primaryGitRoot(gitRoot);
    let source = primaryRoot;
    try { source = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim() || primaryRoot; } catch {}
    const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
    return join(customDir, `${basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`);
  }
  const workspaceRoot = findWorkspaceRoot(directory);
  if (workspaceRoot && isSafeWorkspaceRoot(workspaceRoot)) return join(workspaceRoot, '.omc');
  const gitRoot = probeGitRoot(directory);
  if (gitRoot) return join(gitRoot, '.omc');
  const home = resolve(homedir());
  return join(home, '.omc');
}

/**
 * Resolve session-scoped state paths for a given directory, state name, and session ID.
 * Delegates to resolveSessionStatePaths() in dist/lib/worktree-paths.js.
 *
 * @param {string} directory - Worktree root directory
 * @param {string} stateName - State name (e.g., "ralph", "ultrawork")
 * @param {string} [sessionId] - Optional session identifier
 * @param {{fileName?: string}} [options] - Optional exact JSON filename.
 * @returns {Promise<{readPath: string, writePath: string, sessionScopedPath: string|null, legacyPath: string}>} Unbranded paths
 */
async function resolveSessionStatePathsForHook(directory, stateName, sessionId, options = {}) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) {
    try {
      const { pathToFileURL } = require('url');
      const { resolveSessionStatePaths } = await import(
        pathToFileURL(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js')).href
      );
      const result = resolveSessionStatePaths(stateName, sessionId, directory, options);
      return {
        readPath: result.effectiveRead,
        writePath: result.effectiveWrite,
        sessionScopedPath: result.sessionScoped || null,
        legacyPath: result.legacy,
      };
    } catch {
      // dist not built or unavailable — fall through to inline fallback
    }
  }

  // Inline fallback: basic session-scoped path derivation (production always uses dist above)
  const omcRoot = await resolveOmcStateRoot(directory);
  if (options.fileName !== undefined
    && (options.fileName.trim() !== options.fileName || !/^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(options.fileName))) {
    throw new Error(`Invalid session state filename: ${options.fileName}`);
  }
  const normalizedName = stateName.endsWith('-state') ? stateName : `${stateName}-state`;
  const fileName = options.fileName ?? `${normalizedName}.json`;
  const legacy = join(omcRoot, 'state', options.fileName ?? `${normalizedName}.json`);
  if (!sessionId) {
    return { readPath: legacy, writePath: legacy, sessionScopedPath: null, legacyPath: legacy };
  }
  const sessionScoped = join(omcRoot, 'state', 'sessions', sessionId, fileName);
  // effectiveRead probes the session-scoped file first and falls back to the
  // legacy path when it does not exist yet (mirrors resolveSessionStatePaths).
  const readPath = existsSync(sessionScoped) ? sessionScoped : legacy;
  return { readPath, writePath: sessionScoped, sessionScopedPath: sessionScoped, legacyPath: legacy };
}

module.exports = { resolveOmcStateRoot, resolveSessionStatePathsForHook };
