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

import { join, basename, dirname, relative, resolve, sep } from 'path';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'fs';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { homedir, tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { memorySwitch } from './memory-switch.cjs';

export function findWorkspaceRoot(directory, env = process.env) {
  if (env.OMC_DISABLE_MULTIREPO === '1') return null;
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

// The `.omc/config.json` of one directory. This is user-authored project config, not state, so OMC_STATE_DIR does not move it.
export function projectConfigFile(directory) {
  return join(directory, '.omc', 'config.json');
}

// The project config file of a repository: the workspace root's when a `.omc-workspace` marker holds the repository (multi-repo layout), else the repository's own.
export function sharedProjectConfigFile(repositoryRoot) {
  return projectConfigFile(findWorkspaceRoot(repositoryRoot) ?? repositoryRoot);
}

// The text of a regular file, opened without waiting for a writer: a FIFO, a device or a directory is refused (ENOTREG) and
// never read. A mirror of the fstat check of readRegularFile in scripts/lib/regular-file.mjs; the mapping of a refused open to
// ENOTREG is not mirrored, since every caller here treats any error alike. This copy is kept in atomic-write.mjs and
// state-root.mjs; keep both copies byte for byte.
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

export function workspaceIdentifier(workspaceRoot) {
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

/**
 * The primary worktree of the repository that `directory` belongs to, for any of its worktrees: one shared state root per
 * repository, so the questions of the agents are the same wherever the work runs. A directory outside git is its own.
 */
export function sharedProjectDir(directory) {
  const gitRoot = findGitRootFs(directory);
  return gitRoot === null ? resolve(directory) : primaryGitRoot(gitRoot);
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

// The top level git reports for a directory ({ top }, top null when git says none), and absent: true only when git cannot be
// spawned (ENOENT). A timeout or a non-zero exit leaves absent false. The limit is the caller's: the memory probes use 5000 ms,
// the state probe its own 2000 ms.
function gitTopLevelBySpawn(directory, timeoutMs) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: timeoutMs, env: gitEnv() }).trim() || null;
    return { top, absent: false };
  } catch (error) {
    return { top: null, absent: error?.code === 'ENOENT' };
  }
}

// Returns { root, gitAbsent }: the git root (or the filesystem root when git gave no top level) and whether git cannot be spawned.
function probeGitRoot(directory) {
  // The filesystem walk is the primary probe. The git spawn is a refinement
  // for exotic layouts only, and its failure must NEVER degrade the answer
  // to a HOME fallback: when git is absent from PATH, ENOENT used to be
  // swallowed as "not a repository" here, silently re-aiming every state
  // consumer (guardrails, watchdog, session restore) at ~/.omc.
  const fsRoot = findGitRootFs(directory);
  if (!fsRoot) return null;
  const { top, absent } = gitTopLevelBySpawn(directory, 2000);
  return { root: top || fsRoot, gitAbsent: absent };
}

// The project identifier of a repository outside a workspace: what `getProjectIdentifier` gives with OMC_DISABLE_MULTIREPO=1, the id under
// which the decision trail writer and the verification ledger keep the project's own state. Mirrors the non-workspace branch of
// src/lib/worktree-paths.ts (hash of the origin URL, or of the primary root; the name of the primary root).
export function repositoryIdentifierOf(directory) {
  const gitRoot = probeGitRoot(directory)?.root ?? resolve(directory);
  const primaryRoot = primaryGitRoot(gitRoot);
  let source = primaryRoot;
  try { source = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim() || primaryRoot; } catch {}
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return `${basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`;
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
    const drive = /^[a-zA-Z]:/.exec(resolve(homedir()))?.[0];
    if (drive) roots.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`);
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
 * The anchored .omc root of a directory inside a workspace or a git project, or null outside both. Synchronous, and it never
 * reads the plugin distribution: the synchronous callers (the tool pruning record) use it directly.
 *
 * @param {string} directory - Worktree root directory
 * @returns {string|null} Absolute path to the .omc root, or null when the directory is neither in a workspace nor in git
 */
export function anchoredOmcRootSync(directory) {
  const customDir = process.env.OMC_STATE_DIR;
  const workspaceRoot = findWorkspaceRoot(directory);
  if (customDir) {
    if (workspaceRoot) return join(customDir, workspaceIdentifier(workspaceRoot));
    const gitRoot = probeGitRoot(directory)?.root;
    if (!gitRoot) return null;
    const primaryRoot = primaryGitRoot(gitRoot);
    let source = primaryRoot;
    try { source = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim() || primaryRoot; } catch {}
    const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
    return join(customDir, `${basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`);
  }
  if (workspaceRoot && isSafeWorkspaceRoot(workspaceRoot)) return join(workspaceRoot, '.omc');
  const gitRoot = probeGitRoot(directory)?.root;
  if (!gitRoot) return null;
  return join(stateTopOf(gitRoot), '.omc');
}

// Mirror the canonical resolver: a Git submodule's state lives in the outermost superproject's .omc (resolveSuperprojectRoot),
// not the submodule checkout. Stopping one level up would split the state tree for a submodule of a submodule.
function stateTopOf(gitRoot) {
  return superprojectOf(gitRoot) ?? gitRoot;
}

/**
 * The project root that holds the .omc of a directory: the workspace root, or the git top (the superproject for a submodule).
 * Null outside both, where the state root is the home .omc.
 *
 * @param {string} directory - Directory the hook runs in
 * @returns {string | null} Absolute path of the project root, or null
 */
export function projectRootOf(directory) {
  const workspaceRoot = findWorkspaceRoot(directory);
  if (workspaceRoot && isSafeWorkspaceRoot(workspaceRoot)) return workspaceRoot;
  const gitRoot = probeGitRoot(directory)?.root;
  return gitRoot ? stateTopOf(gitRoot) : null;
}

/**
 * A file under the .omc state directory of one project directory itself, not under its anchored root. Only a reader of a file that an
 * older version wrote at that place uses it (tool pruning restore); nothing writes through it.
 *
 * @param {string} projectDir - Project directory
 * @param {...string} segments - Path segments below <projectDir>/.omc/state
 * @returns {string}
 */
export function projectOwnOmcStatePath(projectDir, ...segments) {
  return join(projectDir, '.omc', 'state', ...segments);
}

function resolveDistStateRoot(directory, mod) {
  const resolveRoot = process.env.OMC_STATE_DIR ? mod.getGitTopLevel : mod.getWorktreeRoot;
  return (typeof resolveRoot === 'function' ? resolveRoot(directory) : null) ?? directory;
}

// The URL of the built worktree-paths module projectIdentifierOf (owner-goals) loads: CLAUDE_PLUGIN_ROOT when it is set, otherwise
// the checkout this file sits in (scripts/lib/state-root.mjs -> ../../dist). resolveOmcStateRoot does not use it: it takes the built
// module from CLAUDE_PLUGIN_ROOT alone. An empty CLAUDE_PLUGIN_ROOT opts out, and so does a standalone install, which has no dist
// beside its scripts/lib. Returns '' when there is no module to load.
function builtWorktreePathsUrl() {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const distPath = pluginRoot ? join(pluginRoot, 'dist', 'lib', 'worktree-paths.js') : '';
  return distPath && existsSync(distPath) ? pathToFileURL(distPath).href : '';
}

/**
 * Resolve the .omc root directory, respecting OMC_STATE_DIR.
 *
 * @param {string} directory - Worktree root directory
 * @param {boolean} [inlineOnly] - Skip the built resolver: it asks git, and without git it answers with the home directory
 * @returns {Promise<string>} Absolute path to the .omc root
 */
export async function resolveOmcStateRoot(directory, inlineOnly = false) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot && !inlineOnly) {
    const distPath = join(pluginRoot, 'dist', 'lib', 'worktree-paths.js');
    if (existsSync(distPath)) {
      const mod = await import(pathToFileURL(distPath).href);
      return mod.getOmcRoot(resolveDistStateRoot(directory, mod));
    }
  }

  // Inline fallback: preserve the canonical non-git identity used by the
  // TypeScript resolver when the generated distribution is unavailable.
  const anchored = anchoredOmcRootSync(directory);
  if (anchored !== null) return anchored;
  const customDir = process.env.OMC_STATE_DIR;
  if (customDir) return join(customDir, 'non-git');
  const home = resolve(homedir());
  return join(home, '.omc');
}

/**
 * The root of the TDD guard's own files (<root>/tdd-guard: rules.json, instructions.md) for a directory. Inside a git repository or a
 * workspace the root is the state root of that project (resolveOmcStateRoot). Outside both there is no project to share, so the root is
 * the .omc of the directory itself, and two directories outside git never read one rules.json. It is never the home state root.
 *
 * @param {string} directory - Directory the hook runs in
 * @returns {Promise<string>} Absolute path of the root that holds tdd-guard/
 */
export async function resolveTddRulesRoot(directory) {
  const workspaceRoot = findWorkspaceRoot(directory);
  const inProject = (workspaceRoot && isSafeWorkspaceRoot(workspaceRoot)) || probeGitRoot(directory);
  return inProject ? resolveOmcStateRoot(directory) : join(directory, '.omc');
}

/**
 * The .omc root of a project for the files a hook writes: the resolved state root inside a git repository or a workspace
 * root, and <project>/.omc outside them. The resolved state root outside git is ~/.omc, which every such project would
 * share, so it is not used there. Matches projectOmcRoot in src/lib/worktree-paths.ts.
 *
 * @param {string} directory - Project directory
 * @returns {Promise<string>} Absolute path to the .omc root
 */
export async function projectOmcRoot(directory) {
  const workspaceRoot = findWorkspaceRoot(directory);
  const inWorkspace = workspaceRoot !== null && isSafeWorkspaceRoot(workspaceRoot);
  const probe = probeGitRoot(directory);
  if (!inWorkspace && !probe) return join(directory, '.omc');
  // The resolver is called with the repository top level: from a subdirectory, the dist getOmcRoot would otherwise return
  // <subdirectory>/.omc, which splits the state tree.
  const root = inWorkspace ? workspaceRoot : probe.root;
  // The built resolver finds a repository by running git. When git is not on PATH it sees none, and answers with the home
  // directory for a repository the filesystem walk above found; the inline resolver works from that walk. Only that case
  // (git cannot be spawned) uses the inline resolver. A timeout or a non-zero exit keeps the built resolver, so the state of
  // one repository stays in one tree.
  return resolveOmcStateRoot(root, !inWorkspace && probe.gitAbsent);
}

/**
 * The .omc directory that holds the memory of a directory under OMC_MEMORY=1, where the notepad lives: a mirror of
 * resolveMemoryLocation(dir).omcRoot in src/lib/memory-location.ts, which the standalone hooks cannot import. A linked worktree
 * shares the memory of its repository, a folder that is no repository has its own <folder>/.omc, and a home directory or a
 * filesystem root is refused.
 *
 * @param {string} directory - Directory the hook runs in
 * @returns {Promise<string|null>} Absolute path of the .omc root, or null when the location is refused
 */
export async function memoryOmcRoot(directory) {
  const location = memoryLocationOf(directory);
  if (location === null) return null;
  return location.project ? memoryProjectOmcRoot(location.projectRoot) : join(location.projectRoot, '.omc');
}

/**
 * The project root of the memory of a directory: a mirror of resolveMemoryLocation(dir).projectRoot in src/lib/memory-location.ts,
 * which the standalone hooks cannot import. It is the repository or workspace the directory is in (a linked worktree's repository),
 * or the directory itself outside them.
 *
 * @param {string} directory - Directory the hook runs in
 * @returns {string|null} Absolute path of the project root, or null when the location is refused
 */
export function memoryProjectRootOf(directory) {
  return memoryLocationOf(directory)?.projectRoot ?? null;
}

/**
 * The directories whose security switch applies, as policyDirsOf in src/lib/external-policy.ts: the working directory, its git top level, the
 * session anchor, the root, and under OMC_MEMORY=1 the memory project root when that location is not refused. Without repeats.
 *
 * @param {string} cwd - Working directory
 * @param {string} root - The memory root of the session
 * @returns {string[]} The policy directories
 */
export function policyDirsOf(cwd, root) {
  const dirs = [cwd, gitTopOf(cwd), sessionAnchorOf(cwd), root];
  if (memorySwitch('memory', process.env)) dirs.push(memoryProjectRootOf(cwd));
  return [...new Set(dirs.filter((dir) => typeof dir === 'string'))];
}

// The session anchor, as resolveSessionStateAnchor in src/lib/worktree-paths.ts: the git top level under OMC_STATE_DIR, else the worktree root
// (the outermost superproject of a submodule). The directory itself outside git.
function sessionAnchorOf(directory) {
  if (process.env.OMC_STATE_DIR) return gitTopOf(directory) ?? directory;
  const top = gitTopOf(directory);
  return top === null ? directory : stateTopOf(top);
}

/**
 * The checkout a directory works in, as checkoutIdentity in src/lib/memory-location.ts names it: `.` for the main worktree and outside git,
 * `worktrees/<name>` for a linked worktree, and for a submodule the identity of its outermost superproject. A repository that is not the
 * memory root's own gets a prefix `<its main checkout relative to the memory root, with />:`. Null when git cannot say about a directory in a
 * repository, or when the repository's root is not shared. A refused memory location gives the plain identity.
 *
 * @param {string} dir - Directory inside the checkout
 * @returns {string|null} The identity, or null
 */
export function checkoutIdentityOf(dir) {
  // git cannot say: null inside a repository (its .git is here or above), '.' outside git.
  const own = gitDirsOf(dir);
  if (own === null) return findGitRootFs(dir) === null ? '.' : null;
  // A bare repository or a container has no working tree of its own: its identity is its own git directory, with no prefix.
  const top = gitTopOf(dir);
  if (top === null) return identityOfDirs(own);
  const superproject = superprojectOf(dir);
  const dirs = superproject === null ? own : gitDirsOf(superproject);
  if (dirs === null) return null;
  const identity = identityOfDirs(dirs);
  const memoryRoot = memoryProjectRootOf(dir);
  if (memoryRoot === null) return identity;
  const shared = sharedRootOf(top);
  if (shared === null) return null;
  if (shared === memoryRoot) return identity;
  return `${relative(memoryRoot, shared).split(sep).join('/')}:${identity}`;
}

// The identity of a checkout from its git directories: `.` for the main worktree (its git directory is the common one), else the git directory
// relative to the common one, with '/' separators.
function identityOfDirs(dirs) {
  const gitPath = nativeRealpath(dirs.gitPath);
  const commonPath = nativeRealpath(dirs.commonPath);
  return gitPath === commonPath ? '.' : relative(commonPath, gitPath).split(sep).join('/');
}

// The memory location of a directory: its project root, and whether that root is a repository or workspace project (false when
// it is the directory itself). Null when refused: not a directory, a git root that cannot be read, a home directory or a filesystem root.
function memoryLocationOf(directory) {
  let dir;
  try {
    dir = realpathSync.native(resolve(directory));
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  const marker = findWorkspaceRoot(dir);
  const anchor = marker !== null && isSafeWorkspaceRoot(marker) ? marker : gitTopOf(dir);
  if (anchor !== null) {
    const shared = sharedRootOf(anchor);
    if (shared === null) return null;
    if (shared !== anchor && !existsSync(shared)) return null;
    if (!isHomeOrFilesystemRoot(shared)) return { projectRoot: shared, project: true };
  }
  const bare = anchor === null ? bareRepositoryOf(dir) : null;
  if (bare !== null) return { projectRoot: bare, project: true };
  if (isHomeOrFilesystemRoot(dir)) return null;
  return { projectRoot: dir, project: false };
}

// The .omc of a memory project, as omcRootOf in src/lib/memory-location.ts: getOmcRoot of the project itself, so a workspace inside a
// repository keeps its own .omc. A project with no working tree and no workspace (a bare repository) keeps its own .omc, or its
// identifier under OMC_STATE_DIR: getOmcRoot would fall back to the home directory there.
async function memoryProjectOmcRoot(project) {
  const workspace = findWorkspaceRoot(project);
  if (gitTopOf(project) === null && (workspace === null || !isSafeWorkspaceRoot(workspace))) {
    return process.env.OMC_STATE_DIR ? join(process.env.OMC_STATE_DIR, await projectIdentifierOf(project)) : join(project, '.omc');
  }
  const distUrl = builtWorktreePathsUrl();
  if (distUrl) return (await import(distUrl)).getOmcRoot(project);
  return anchoredOmcRootSync(project) ?? join(project, '.omc');
}

// The git top level of a directory as getGitTopLevel reports it (src/lib/worktree-paths.ts), in the native form of
// nativeRealpath: null outside a repository and when git cannot say. The 5000 ms limit is the memory probes' limit.
function gitTopOf(directory) {
  if (findGitRootFs(directory) === null) return null;
  const top = gitTopLevelBySpawn(directory, 5000).top;
  return top === null ? null : nativeRealpath(top);
}

// The realpath of src/lib/memory-location.ts (realpathSync.native), so both resolvers name the same memory root.
function nativeRealpath(path) {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

// The output of a git call run in `cwd` (5000 ms, as the probes of src/lib/memory-location.ts), or null when git fails.
function gitOutputOf(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: gitEnv() });
  } catch {
    return null;
  }
}

// The git directory and the common directory of the checkout at `cwd`, as absolute paths; null when git cannot say.
function gitDirsOf(cwd) {
  const output = gitOutputOf(cwd, ['rev-parse', '--git-dir', '--git-common-dir']);
  if (output === null) return null;
  const [gitDir, commonDir] = output.split(/\r?\n/, 2);
  if (gitDir === undefined || commonDir === undefined) return null;
  return { gitPath: resolve(cwd, gitDir), commonPath: resolve(cwd, commonDir) };
}

// True when the git directory is a bare repository. Mirrors isBareGitDir in src/lib/memory-location.ts.
function isBareGitDir(gitDir, cwd) {
  return gitOutputOf(cwd, ['--git-dir', gitDir, 'rev-parse', '--is-bare-repository'])?.trim() === 'true';
}

// The bare repository a directory is (the directory itself, or the one its .git file names). Mirrors bareRepositoryOf in
// src/lib/memory-location.ts.
function bareRepositoryOf(directory) {
  const dotGit = statSync(join(directory, '.git'), { throwIfNoEntry: false });
  if (dotGit?.isDirectory()) return null;
  if (dotGit === undefined && !(existsSync(join(directory, 'HEAD')) && existsSync(join(directory, 'objects')))) return null;
  const [isBare, gitDir] = gitOutputOf(directory, ['rev-parse', '--is-bare-repository', '--git-dir'])?.split(/\r?\n/, 2) ?? [];
  if (isBare !== 'true' || !gitDir) return null;
  return nativeRealpath(resolve(directory, gitDir));
}

// The outermost superproject of a checkout, or null. Mirrors resolveSuperprojectRoot in src/lib/worktree-paths.ts.
function superprojectOf(checkout) {
  let anchor = null;
  let cwd = checkout;
  for (let depth = 0; depth < 32; depth++) {
    const root = gitOutputOf(cwd, ['rev-parse', '--show-superproject-working-tree'])?.trim();
    if (!root) break;
    anchor = root;
    cwd = root;
  }
  return anchor;
}

// The project of a submodule checkout: the same path inside the main worktree of its superproject. Mirrors submoduleProjectOf in
// src/lib/memory-location.ts.
function submoduleProjectOf(checkout, gitDir) {
  const superproject = superprojectOf(checkout);
  if (superproject === null) return submoduleCheckoutOf(checkout, gitDir);
  const shared = sharedRootOf(superproject);
  if (shared === null) return null;
  return nativeRealpath(join(shared, relative(nativeRealpath(superproject), nativeRealpath(checkout))));
}

// The checkout of a submodule, from the git directory it shares with its linked worktrees (`.git/modules/<name>`): core.worktree,
// relative to that directory. Null when git cannot say.
function submoduleCheckoutOf(anchor, gitDir) {
  const worktree = gitOutputOf(anchor, ['--git-dir', gitDir, 'config', '--get', 'core.worktree'])?.trim();
  return worktree ? nativeRealpath(resolve(gitDir, worktree)) : null;
}

// The root that holds the memory of a git anchor. Mirrors sharedRootOf in src/lib/memory-location.ts: a linked worktree belongs to its
// repository, a bare repository or a container of one to the bare repository, a submodule (its own main checkout, or a linked worktree
// of its superproject) to its place in the main worktree of its superproject, and a linked worktree of a repository whose git directory
// lies outside its work tree (--separate-git-dir) to the main worktree that core.worktree names. Null when git cannot say or the
// location is refused.
function sharedRootOf(anchor) {
  // A linked worktree and a submodule have a .git file; a main worktree has a .git directory and needs no git call.
  if (statSync(join(anchor, '.git'), { throwIfNoEntry: false })?.isFile() !== true) return anchor;
  const dirs = gitDirsOf(anchor);
  if (dirs === null) return null;
  const gitPath = nativeRealpath(dirs.gitPath);
  const commonPath = nativeRealpath(dirs.commonPath);
  if (gitPath === commonPath) {
    if (superprojectOf(anchor) !== null) return submoduleProjectOf(anchor, commonPath);
    return isBareGitDir(commonPath, anchor) ? commonPath : anchor;
  }
  if (basename(commonPath) === '.git') return nativeRealpath(dirname(commonPath));
  if (isBareGitDir(commonPath, anchor)) return commonPath;
  return separateGitDirMainOf(anchor, gitPath, commonPath);
}

// The main worktree of a linked worktree whose repository keeps its git directory outside the work tree (--separate-git-dir). git does not
// know that location (`git worktree list` names the git directory), so the common directory's core.worktree decides. It is used only when it
// exists, names this git directory when run there, and the linked worktree's gitdir file names this .git file; otherwise null, which refuses
// the location (the reason text is in src/lib/memory-location.ts).
function separateGitDirMainOf(anchor, gitPath, commonPath) {
  const worktree = gitOutputOf(anchor, ['--git-dir', commonPath, 'config', '--get', 'core.worktree'])?.trim();
  if (!worktree) return null;
  const main = nativeRealpath(resolve(commonPath, worktree));
  if (!existsSync(main)) return null;
  const mainGitDir = gitOutputOf(main, ['rev-parse', '--git-dir'])?.trim();
  if (!mainGitDir || nativeRealpath(resolve(main, mainGitDir)) !== commonPath) return null;
  let back;
  try {
    back = readFileSync(join(gitPath, 'gitdir'), 'utf8').trim();
  } catch {
    return null;
  }
  return nativeRealpath(resolve(gitPath, back)) === nativeRealpath(join(anchor, '.git')) ? main : null;
}

function isHomeOrFilesystemRoot(path) {
  const real = nativeRealpath(path);
  return real === nativeRealpath(homedir()) || dirname(real) === real;
}

/**
 * Project identifier of a working tree: the name of its centralized OMC state directory (getProjectIdentifier in
 * src/lib/worktree-paths.ts). Delegates to the built module of the checkout (CLAUDE_PLUGIN_ROOT, else the dist beside this file); otherwise mirrors it, so a
 * standalone install (no dist) names the same directories.
 *
 * @param {string} directory - Worktree root directory
 * @param {NodeJS.ProcessEnv} [env] - Environment OMC_DISABLE_MULTIREPO is read from
 * @returns {Promise<string>} Project identifier, `<name>-<16 hex characters>`
 */
export async function projectIdentifierOf(directory, env = process.env) {
  const distUrl = builtWorktreePathsUrl();
  if (distUrl) {
    const mod = await import(distUrl);
    return mod.getProjectIdentifier(directory, env);
  }
  const workspaceRoot = findWorkspaceRoot(directory, env);
  if (workspaceRoot) return workspaceIdentifier(workspaceRoot);
  const primaryRoot = primaryGitRoot(resolve(directory));
  let source = primaryRoot;
  try {
    source = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env: gitEnv() }).trim() || primaryRoot;
  } catch {}
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return `${basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`;
}

/**
 * Resolve session-scoped state paths for a given directory, state name, and session ID.
 * Delegates to resolveSessionStatePaths() in dist/lib/worktree-paths.js.
 *
 * @param {string} directory - Worktree root directory
 * @param {string} stateName - State name (e.g., "ralph", "ultrawork")
 * @param {string} [sessionId] - Optional session identifier
 * @param {{fileName?: string, omcRoot?: string, hashInvalidSessionId?: boolean}} [options] - Optional exact JSON filename, explicit OMC root, or session ID hashing.
 * @returns {Promise<{readPath: string, writePath: string, sessionScopedPath: string|null, legacyPath: string}>} Unbranded paths
 */
export async function resolveSessionStatePathsForHook(directory, stateName, sessionId, options = {}) {
  // The guard's extended options are implemented by the inline resolver below so plugin checkouts with an older generated
  // dist/lib/worktree-paths.js and source-only/fallback runs agree on the same state path.
  const extendedOptions = options.omcRoot !== undefined || options.hashInvalidSessionId === true;
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const distPath = pluginRoot && !extendedOptions ? join(pluginRoot, 'dist', 'lib', 'worktree-paths.js') : '';
  if (distPath && existsSync(distPath)) {
    try {
      const mod = await import(pathToFileURL(distPath).href);
      const result = mod.resolveSessionStatePaths(
        stateName,
        sessionId,
        resolveDistStateRoot(directory, mod),
        options,
      );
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
  if (options.omcRoot !== undefined && (typeof options.omcRoot !== 'string' || options.omcRoot.trim() === '')) {
    throw new Error('Invalid omcRoot: must be a non-empty path');
  }
  const omcRoot = options.omcRoot !== undefined ? resolve(options.omcRoot) : await resolveOmcStateRoot(directory);
  return inlineSessionStatePaths(omcRoot, stateName, sessionId, options);
}

// The canonical layout of resolveSessionStatePaths (state/sessions/<session>/<fileName>), shared by the async hook
// adapter and the synchronous write-path helper below.
function inlineSessionStatePaths(omcRoot, stateName, sessionId, options) {
  const normalizedName = stateName.endsWith('-state') ? stateName : `${stateName}-state`;
  const fileName = options.fileName ?? `${normalizedName}.json`;
  if ((options.fileName !== undefined || options.omcRoot !== undefined)
    && (fileName.trim() !== fileName || !/^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(fileName))) {
    throw new Error(`Invalid session state filename: ${fileName}`);
  }
  const legacy = join(omcRoot, 'state', fileName);
  if (!sessionId) {
    return { readPath: legacy, writePath: legacy, sessionScopedPath: null, legacyPath: legacy };
  }
  let resolvedSessionId = sessionId;
  if (options.hashInvalidSessionId === true) {
    try {
      validateSessionId(resolvedSessionId);
    } catch {
      resolvedSessionId = createHash('sha256').update(String(resolvedSessionId)).digest('hex');
    }
  } else {
    validateSessionId(resolvedSessionId);
  }
  const sessionScoped = join(omcRoot, 'state', 'sessions', resolvedSessionId, fileName);
  // effectiveRead probes the session-scoped file first and falls back to the
  // legacy path when it does not exist yet (mirrors resolveSessionStatePaths).
  const readPath = existsSync(sessionScoped) ? sessionScoped : legacy;
  return { readPath, writePath: sessionScoped, sessionScopedPath: sessionScoped, legacyPath: legacy };
}

/**
 * Synchronous session-scoped write path for a hook that cannot await (the pressure ledger), with an explicit state root:
 * the canonical layout state/sessions/<session>/<fileName> of resolveSessionStatePaths, with the same session-id validation.
 *
 * @param {string} stateRoot - The resolved .omc state root
 * @param {string} stateName - State name (e.g., "pressure-output")
 * @param {string} sessionId - Session identifier
 * @param {{fileName?: string, hashInvalidSessionId?: boolean}} [options] - Optional exact JSON filename or session ID hashing.
 * @returns {string} Absolute write path of the session-scoped state file
 */
export function resolveSessionStateWritePathSync(stateRoot, stateName, sessionId, options = {}) {
  if (typeof stateRoot !== 'string' || stateRoot.trim() === '') {
    throw new Error('Invalid omcRoot: must be a non-empty path');
  }
  const omcRoot = resolve(stateRoot);
  return inlineSessionStatePaths(omcRoot, stateName, sessionId, { ...options, omcRoot }).writePath;
}

/**
 * The project-scoped OMC directory `<project>/.omc`, the committable exception to the state root (docs/CLAUDE.md). It is the
 * .mjs mirror of getProjectOmcDir (src/lib/worktree-paths.ts).
 * It ignores OMC_STATE_DIR and keeps a project without git in its own directory, unlike resolveOmcStateRoot.
 *
 * @param {string} project - Project root
 * @returns {string} The project's .omc directory
 */
export function projectOmcDir(project) {
  return join(resolve(project), '.omc');
}

/**
 * The project-scoped skills directory `<project>/.omc/skills`, a committable path under projectOmcDir.
 *
 * @param {string} project - Project memory root
 * @returns {string} The skills directory of the project
 */
export function projectSkillsDir(project) {
  return join(projectOmcDir(project), 'skills');
}

/**
 * The project's references file `<project>/.omc/references.json`, a file the repository carries (committed config, not state).
 *
 * @param {string} project - Project root
 * @returns {string} The project's references.json
 */
export function projectReferencesFile(project) {
  return join(projectOmcDir(project), 'references.json');
}

/**
 * The `.omc` directory in the user's home directory, `<home>/.omc`. It holds per-user files that stay there (the tool-policy trust
 * file, the packs and the user policies), so it is not workspace state and does not follow the state root.
 *
 * @param {string} [home] - Home directory
 * @returns {string} The user's `.omc` directory
 */
export function userOmcDir(home = homedir()) {
  return join(home, '.omc');
}

const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

function validateSessionId(sessionId) {
  if (!sessionId) throw new Error('Session ID cannot be empty');
  if (sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) {
    throw new Error(`Invalid session ID: path traversal not allowed (${sessionId})`);
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`Invalid session ID: must be alphanumeric with hyphens/underscores, max 256 chars (${sessionId})`);
  }
}
