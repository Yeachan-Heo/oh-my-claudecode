// Thin delegator → src/lib/worktree-paths.ts::resolveSessionStatePaths. DO NOT reimplement here.

/**
 * State Root Resolver (ESM)
 *
 * Single authoritative entry point for resolving the .omc root directory in
 * hook scripts, respecting the OMC_STATE_DIR environment variable.
 *
 * Delegates to getOmcRoot() from dist/lib/worktree-paths.js (the canonical
 * implementation) when CLAUDE_PLUGIN_ROOT is available. Falls back to inline
 * logic when dist is not built — this should never happen in production, but
 * provides a safe fallback during development or first-run scenarios.
 *
 * Inline fallback notes:
 *   - Uses directory path as hash source (not git remote URL). Matches
 *     canonical behavior for local-only repos; may differ for remote-backed
 *     repos when dist is missing — acceptable since dist is always present
 *     in production (CLAUDE_PLUGIN_ROOT is always set).
 */

import { join, basename, dirname, resolve, relative, isAbsolute, sep } from 'path';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } from 'fs';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { homedir, tmpdir } from 'os';
import { pathToFileURL } from 'url';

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
// never read. A mirror of the fstat check of readRegularFile in scripts/lib/regular-file.mjs; the mapping of a refused open to
// ENOTREG is not mirrored, since every caller here treats any error alike. The standalone hooks/lib copy set does not ship
// regular-file.mjs, so this function is duplicated in atomic-write.mjs and state-root.mjs; keep both copies byte for byte.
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

function findGitRootFs(directory) {
  // PATH-independent git-root discovery: walk up for a `.git` entry (a
  // directory for normal repos, a file for linked worktrees/submodules).
  // Mirrors `git rev-parse --show-toplevel` for every layout a hook can
  // realistically run in, without ever spawning git.
  let cursor = resolve(directory);
  while (true) {
    if (existsSync(join(cursor, '.git'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

/**
 * Resolve the project/worktree root from a possibly nested directory. Git
 * worktrees win over package markers so a monorepo subpackage does not stop
 * the walk; non-git workspaces use the .omc-workspace root, then the nearest
 * package manifest, and finally the directory itself.
 */
export function resolveProjectRoot(directory) {
  const gitRoot = findGitRootFs(directory);
  if (gitRoot) return gitRoot;
  const workspaceRoot = findWorkspaceRoot(directory);
  if (workspaceRoot && isSafeWorkspaceRoot(workspaceRoot)) return workspaceRoot;
  let cursor = resolve(directory);
  while (true) {
    if (['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'].some((marker) => existsSync(join(cursor, marker)))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return resolve(directory);
    cursor = parent;
  }
}

function probeGitRoot(directory) {
  // The filesystem walk is the primary probe. The git spawn is a refinement
  // for exotic layouts only, and its failure must NEVER degrade the answer
  // to a HOME fallback: when git is absent from PATH, ENOENT used to be
  // swallowed as "not a repository" here, silently re-aiming every state
  // consumer (guardrails, watchdog, session restore) at ~/.omc.
  const fsRoot = findGitRootFs(directory);
  if (!fsRoot) return null;
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim() || fsRoot;
  } catch {
    return fsRoot;
  }
}

const SENSITIVE_WORKSPACE_BASENAMES = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.gcloud', '.kube', 'ssh', '.pki',
  '.config', '.claude', '.claude.json', '.codex', '.gemini', '.cursor',
  '.vscode', '.ollama', '.docker', '.npm', '.cache', '.local',
  'desktop', 'documents', 'downloads', 'pictures', 'photos', 'music',
  'movies', 'videos', 'public', 'library',
]);

function isFilesystemRoot(dir) {
  return dirname(dir) === dir;
}

function isWithinPath(ancestor, candidate) {
  const rel = relative(ancestor, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function sensitiveAbsoluteRoots() {
  const roots = [];
  try { roots.push(resolve(tmpdir())); } catch {}
  if (process.platform === 'win32') {
    let home = null;
    try { home = resolve(homedir()); } catch {}
    roots.push('C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData');
    const drive = (home && /^[a-zA-Z]:/.exec(home))?.[0];
    if (drive) {
      roots.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`);
    }
  } else {
    roots.push('/var', '/usr', '/etc', '/opt', '/private/var');
  }
  return roots;
}

function isSafeWorkspaceRoot(workspaceRoot) {
  let candidate;
  try {
    candidate = resolve(workspaceRoot);
    try { candidate = realpathSync(candidate); } catch {}
  } catch {
    return false;
  }
  const home = (() => {
    try {
      const path = resolve(homedir());
      try { return realpathSync(path); } catch { return path; }
    } catch {
      return null;
    }
  })();
  let cursor = candidate;
  while (true) {
    const name = basename(cursor);
    const lowerName = name.toLowerCase();
    if (home && cursor === candidate && (cursor === home || (process.platform === 'win32' && cursor.toLowerCase() === home.toLowerCase()))) return false;
    if (name.startsWith('.') && name !== '.omc') return false;
    if (SENSITIVE_WORKSPACE_BASENAMES.has(lowerName)) return false;
    if (isFilesystemRoot(cursor)) break;
    cursor = dirname(cursor);
  }
  if (candidate === '/tmp' || candidate === '/private/tmp') return false;
  if (isFilesystemRoot(candidate)) return false;
  return !sensitiveAbsoluteRoots().some((root) => {
    let canonicalRoot = root;
    try { canonicalRoot = realpathSync(root); } catch {}
    const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    const normalizedRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
    return normalizedCandidate === normalizedRoot || isWithinPath(normalizedRoot, normalizedCandidate);
  });
}

/**
 * Resolve the project anchor shared by state-root and session-path resolution.
 */
function resolveStateAnchor(directory, resolveRoot) {
  const target = resolve(directory);
  const workspaceRoot = findWorkspaceRoot(target);
  if (workspaceRoot && (process.env.OMC_STATE_DIR || isSafeWorkspaceRoot(workspaceRoot))) return workspaceRoot;
  return typeof resolveRoot === 'function' ? resolveRoot(target) || target : target;
}

/**
 * Resolve the .omc root directory, respecting OMC_STATE_DIR.
 *
 * @param {string} directory - Worktree root directory
 * @returns {Promise<string>} Absolute path to the .omc root
 */
export async function resolveOmcStateRoot(directory) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) {
    const distPath = join(pluginRoot, 'dist', 'lib', 'worktree-paths.js');
    if (existsSync(distPath)) {
      const { getOmcRoot, getWorktreeRoot, getGitTopLevel } = await import(pathToFileURL(distPath).href);
      const resolveRoot = process.env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
      return getOmcRoot(resolveStateAnchor(directory, resolveRoot));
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
  if (gitRoot) {
    // Mirror the canonical resolver: a Git submodule's state lives in the
    // superproject's .omc, not the submodule checkout. The inline fallback
    // otherwise returns <superproject>/sub/.omc where getOmcRoot returns
    // <superproject>/.omc, splitting the state tree.
    let top = gitRoot;
    try {
      const superproject = execFileSync('git', ['rev-parse', '--show-superproject-working-tree'], { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim();
      if (superproject) top = superproject;
    } catch {}
    return join(top, '.omc');
  }
  const home = resolve(homedir());
  return join(home, '.omc');
}

/**
 * Resolve the pre-normalization plugin state root for legacy-cwd migration reads.
 * Only the plugin-delegated path can differ from resolveOmcStateRoot(); the
 * inline fallback already resolved the worktree root before normalization.
 */
export async function resolveLegacyOmcStateRoot(directory) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) {
    const distPath = join(pluginRoot, 'dist', 'lib', 'worktree-paths.js');
    if (existsSync(distPath)) {
      try {
        const { getOmcRoot } = await import(pathToFileURL(distPath).href);
        return getOmcRoot(resolve(directory));
      } catch {
        // Fall through to the normalized root.
      }
    }
  }
  return resolveOmcStateRoot(directory);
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
export async function resolveSessionStatePathsForHook(directory, stateName, sessionId, options = {}) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) {
    try {
      const { resolveSessionStatePaths, getWorktreeRoot, getGitTopLevel } = await import(
        pathToFileURL(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js')).href
      );
      const resolveRoot = process.env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
      const normalized = resolveStateAnchor(directory, resolveRoot);
      const result = resolveSessionStatePaths(stateName, sessionId, normalized, options);
      let legacyResult = null;
      const legacyDirectory = resolve(directory);
      if (legacyDirectory !== normalized) {
        try {
          legacyResult = resolveSessionStatePaths(stateName, sessionId, legacyDirectory, options);
        } catch {
          legacyResult = null;
        }
      }
      const readPath = (primary, fallback) => {
        if (primary && existsSync(primary)) return primary;
        if (fallback && existsSync(fallback)) return fallback;
        return primary;
      };
      const primarySession = result.sessionScoped || '';
      const legacySession = legacyResult?.sessionScoped || '';
      let effectiveRead;
      if (primarySession && existsSync(primarySession)) effectiveRead = primarySession;
      else if (legacySession && existsSync(legacySession)) effectiveRead = legacySession;
      else if (result.effectiveRead && existsSync(result.effectiveRead)) effectiveRead = result.effectiveRead;
      else if (legacyResult?.effectiveRead && existsSync(legacyResult.effectiveRead)) effectiveRead = legacyResult.effectiveRead;
      else effectiveRead = result.effectiveRead;
      let sessionScopedPath = null;
      if (primarySession) {
        if (existsSync(primarySession)) sessionScopedPath = primarySession;
        else if (legacySession && existsSync(legacySession)) sessionScopedPath = legacySession;
        else sessionScopedPath = primarySession;
      }
      return {
        readPath: effectiveRead,
        writePath: result.effectiveWrite,
        sessionScopedPath,
        legacyPath: readPath(result.legacy, legacyResult?.legacy),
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
  // The HOME session fallback only covers the standalone workspace-marker
  // relocation: a marker-rooted, non-git workspace whose pre-marker state
  // lived in ~/.omc. A configured OMC_STATE_DIR or a git repo already picked
  // its own store, so a leftover HOME file must never override it.
  const workspaceRoot = !process.env.OMC_STATE_DIR && !findGitRootFs(directory)
    ? findWorkspaceRoot(directory)
    : null;
  const legacyHomeSession = workspaceRoot && isSafeWorkspaceRoot(workspaceRoot)
    ? join(resolve(homedir()), '.omc', 'state', 'sessions', sessionId, fileName)
    : null;
  // effectiveRead probes the session-scoped file first, then an owner-matched
  // legacy HOME session file, and only then the unscoped legacy path.
  const readPath = existsSync(sessionScoped)
    ? sessionScoped
    : (legacyHomeSession && existsSync(legacyHomeSession) ? legacyHomeSession : legacy);
  const sessionScopedPath = existsSync(sessionScoped)
    ? sessionScoped
    : (legacyHomeSession && existsSync(legacyHomeSession) ? legacyHomeSession : sessionScoped);
  return { readPath, writePath: sessionScoped, sessionScopedPath, legacyPath: legacy };
}
