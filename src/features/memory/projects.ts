/**
 * Project registry: which projects memory may be read from, and whether the user allowed it. An entry holds the project
 * identifier, a name, its checkout paths and the consent flag, never memory content. The file is in the global OMC state,
 * is written under a file lock and atomically with mode 0600, and is never overwritten when it cannot be read.
 *
 * Identity: an entry is one repository storage. Its anchor is the inode and creation time of the git common directory, or of
 * the directory itself outside git, with the real path where it was last seen. Checkouts of one storage (the main checkout and
 * its worktrees) are the entry's paths and share its consent. Two clones are two storages, so each has its own consent, even
 * when they share a project identifier. The identifier is only a label. It is read from user-editable files and never proves
 * identity.
 *
 * Matching a directory: its storage must have the anchor of an entry. A recorded checkout path counts only while the directory
 * at that path still has the inode and creation time recorded for it. A moved checkout keeps its consent under the new path,
 * and a checkout that no longer exists is dropped from the entry. A path recorded by another entry leaves that entry when another
 * storage stands there now (git init, a new clone): the new storage starts without consent. A copy is refused: a storage still
 * alive at a path that does not lead to it, a linked worktree whose git link names another checkout that still exists, a
 * directory whose `.git` is a link or names another repository's git directory, or a second checkout that names a git directory not
 * called `.git` while the first checkout still names it. A repository moved with a link left at its old path
 * is not a copy: the link leads to the storage, so the storage keeps its consent.
 *
 * Consent is set and read per directory through resolveProject and grantProjectConsent. Removal goes by identifier.
 * Other stores key their records by projectStorageKey, which comes from the anchor and never from the identifier.
 *
 * Claude Code notes folders (`<config>/projects/<name>/memory`) are allowed by their folder name, in the same file under `notes`.
 * An allowance keeps the identity of its memory folder, so a folder that was replaced or linked does not inherit it.
 * See listNotesFolders and setNotesConsent.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { arrayOf, isNonEmptyString, isRecord } from '../../lib/stored-shape.js';
import { findGitMetadataDir, getGitTopLevel, getProjectIdentifier } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

/** Inode and creation time of a directory, as decimal strings. Neither is ever 0. */
export interface DirIdentity {
  readonly ino: string;
  readonly birthNs: string;
}

export interface ProjectPath extends DirIdentity {
  /** Real path of a checkout, with the identity the directory had when it was recorded. */
  readonly path: string;
}

/** A repository storage: its identity and the real path where it was last seen. */
export interface StorageAnchor extends DirIdentity {
  /** Real path of the storage: the git common directory, or the directory itself outside git. */
  readonly path: string;
}

export interface ProjectEntry {
  /** Project identifier. Clones of one repository share it; consent does not follow it. */
  readonly id: string;
  readonly name: string;
  readonly consent: boolean;
  /** Identity of the repository storage: the git common directory, or the directory itself outside git. */
  readonly anchor: StorageAnchor;
  /** Checkouts of this storage: the main checkout and its worktrees. */
  readonly paths: readonly ProjectPath[];
}

/** A Claude Code notes folder the user allowed: its memory folder, and the identity that memory folder had when it was allowed. */
interface NotesAllowance extends DirIdentity {
  readonly path: string;
}

interface ProjectRegistry {
  schemaVersion: 1;
  projects: ProjectEntry[];
  /** Notes folders the user allowed by name: `<config>/projects/<name>/memory`, each with the identity of its memory folder then. */
  notes: NotesAllowance[];
}

/** Thrown when the registry is damaged, or a directory cannot be identified or registered. The registry is left unchanged. */
export class ProjectRegistryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProjectRegistryError';
  }
}

const DECIMAL = /^[1-9]\d*$/;

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value);
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function isAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value);
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
// A checkout or storage anchor: decimal ino and birthNs, and an absolute path.
function identifiedPathOf(value: unknown): ProjectPath | null {
  if (!isRecord(value)) return null;
  const { ino, birthNs, path } = value;
  if (!isDecimal(ino) || !isDecimal(birthNs) || !isAbsolutePath(path)) return null;
  return { ino, birthNs, path };
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function entryOf(value: unknown): ProjectEntry | null {
  if (!isRecord(value)) return null;
  const { id, name, consent, anchor, paths } = value;
  if (!isNonEmptyString(id) || !isNonEmptyString(name) || typeof consent !== 'boolean') return null;
  const storage = identifiedPathOf(anchor);
  const checkouts = arrayOf(paths, identifiedPathOf);
  if (storage === null || checkouts === null) return null;
  return { id, name, consent, anchor: storage, paths: checkouts };
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function registryOf(value: unknown): ProjectRegistry | null {
  if (!isRecord(value) || value.schemaVersion !== 1) return null;
  const projects = arrayOf(value.projects, entryOf);
  // notes defaults to [] only when the key is absent.
  const notes = value.notes === undefined ? [] : arrayOf(value.notes, identifiedPathOf);
  if (projects === null || notes === null) return null;
  // One entry per storage.
  if (new Set(projects.map((project) => `${project.anchor.ino}:${project.anchor.birthNs}`)).size !== projects.length) return null;
  return { schemaVersion: 1, projects, notes };
}

const REGISTRY_FILE = 'projects.json';
const REGISTRY_LOCK_TIMEOUT_MS = 5000;

export function projectRegistryPath(): string {
  return getGlobalOmcStatePath('memory', REGISTRY_FILE);
}

interface ProjectDirectory {
  readonly root: string;
  readonly id: string;
  readonly name: string;
  readonly identity: DirIdentity;
  readonly anchor: StorageAnchor;
  /** True for a linked worktree: its git directory is a folder in the storage's `worktrees`, not the storage itself. */
  readonly linkedWorktree: boolean;
}

function sameIdentity(a: DirIdentity, b: DirIdentity): boolean {
  return a.ino === b.ino && a.birthNs === b.birthNs;
}

// The identity of a directory, or null when it is missing or its inode or creation time cannot be read.
function identityOf(directory: string): DirIdentity | null {
  try {
    const stats = statSync(directory, { bigint: true });
    if (!stats.isDirectory() || stats.ino === 0n || stats.birthtimeNs === 0n) return null;
    return { ino: stats.ino.toString(), birthNs: stats.birthtimeNs.toString() };
  } catch {
    return null;
  }
}

// True when the directory at `path` still has the identity recorded for it.
function stillAt(path: string, identity: DirIdentity): boolean {
  const now = identityOf(path);
  return now !== null && sameIdentity(now, identity);
}

// Git reads its repository from these variables before the current directory. A git hook exports them for its own checkout,
// so they would name that checkout here.
const GIT_REPOSITORY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
] as const;

// Runs `run` without the variables above, and restores them afterwards. Used for every git question about a directory.
function withoutGitRepositoryEnv<T>(run: () => T): T {
  const saved = GIT_REPOSITORY_ENV.map((key) => [key, process.env[key]] as const);
  for (const key of GIT_REPOSITORY_ENV) delete process.env[key];
  try {
    return run();
  } finally {
    for (const [key, value] of saved) {
      if (value !== undefined) process.env[key] = value;
    }
  }
}

// The common directory and the git directory of a checkout, as real paths.
interface GitDirectories {
  readonly commonDir: string;
  readonly gitDir: string;
}

// Git's common directory and git directory of a checkout, as absolute paths, or null when git cannot report them.
// Only `--git-common-dir` is used, without `--path-format`, which git before 2.31 does not know. Its relative output is resolved here.
function gitDirectories(root: string): GitDirectories | null {
  try {
    const [commonDir, gitDir] = execFileSync('git', ['rev-parse', '--git-common-dir', '--git-dir'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    })
      .split('\n')
      .map((line) => line.trim());
    if (!commonDir || !gitDir) return null;
    return {
      commonDir: realpathSync.native(resolve(root, commonDir)),
      gitDir: realpathSync.native(resolve(root, gitDir)),
    };
  } catch {
    return null;
  }
}

// A linked worktree names its checkout in `<git-dir>/gitdir`. When that checkout still exists, this directory is a copy of it.
// A name that no longer exists is a moved worktree, whose checkout keeps its consent.
function isWorktreeCopy(root: string, gitDir: string): boolean {
  let link: string;
  try {
    link = readFileSync(join(gitDir, 'gitdir'), 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new ProjectRegistryError(`git worktree link cannot be read: ${gitDir}`, { cause: error });
  }
  const target = resolve(gitDir, link);
  if (!existsSync(target)) return false;
  return realpathSync.native(target) !== realpathSync.native(join(root, '.git'));
}

const FOREIGN_STORAGE = "git storage is another repository's";

// The reason the `.git` entry of the checkout at `root` may not be used, or null when it is the checkout's own storage. A link can name
// any storage, so it is refused. A directory is its own storage unless it names a common directory of another repository (commondir).
// A file names a git directory that is the checkout's own when it is a submodule's or a --separate-git-dir's (not named `.git`), or a
// linked worktree's (in the `worktrees` folder of the common directory, with a `gitdir` file). A file that names another repository's
// `.git` borrows that storage. Whether another checkout still uses a git directory not named `.git` is decided by ownerIndex.
function gitLinkRefusal(root: string, dirs: GitDirectories): string | null {
  const stats = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (stats === undefined) return 'the .git entry is missing';
  if (stats.isSymbolicLink()) return 'the .git entry is a symbolic link';
  if (stats.isDirectory()) return dirs.gitDir === dirs.commonDir ? null : FOREIGN_STORAGE;
  if (!stats.isFile()) return 'the .git entry is neither a file nor a directory';
  const own =
    dirs.gitDir === dirs.commonDir
      ? basename(dirs.gitDir) !== '.git'
      : dirname(dirs.gitDir) === join(dirs.commonDir, 'worktrees') && existsSync(join(dirs.gitDir, 'gitdir'));
  return own ? null : FOREIGN_STORAGE;
}

// A bare repository has no working tree, so git finds no toplevel for it. A container holds one: its `.git` entry names it
// (`gitdir: ./.bare`). Null when there is no `.git` entry, git does not report a bare repository, or git cannot say.
function bareContainerDirs(real: string): GitDirectories | null {
  if (!existsSync(join(real, '.git'))) return null;
  try {
    const [isBare, gitDir] = execFileSync('git', ['rev-parse', '--is-bare-repository', '--git-dir'], {
      cwd: real,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).split(/\r?\n/, 2);
    if (isBare !== 'true' || !gitDir) return null;
    const bare = realpathSync.native(resolve(real, gitDir));
    return { commonDir: bare, gitDir: bare };
  } catch {
    return null;
  }
}

interface GitStorage {
  readonly root: string;
  readonly dirs: GitDirectories | null;
  /** Why the checkout is refused, or null when it may be used. */
  readonly refusal: string | null;
}

// The git storage of the checkout at `real`, a real path, with its refusal. This is the one rule for the registry and for reading
// notes: it throws nothing, and metadata that cannot be read is a refusal.
function checkGitStorage(real: string): GitStorage {
  const top = getGitTopLevel(real);
  const root = realpathSync.native(top ?? real);
  const dirs = top === null ? bareContainerDirs(real) : gitDirectories(root);
  return { root, dirs, refusal: gitRefusal(real, root, dirs) };
}

function gitRefusal(real: string, root: string, dirs: GitDirectories | null): string | null {
  try {
    if (dirs === null) {
      // Metadata that git cannot use must not make the directory a plain one, or the wrong storage would be recorded.
      // A `.git` entry that is a dangling link counts as metadata too.
      const plain =
        findGitMetadataDir(real) === null && lstatSync(join(real, '.git'), { throwIfNoEntry: false }) === undefined;
      return plain ? null : 'git repository cannot be identified';
    }
    if (isWorktreeCopy(root, dirs.gitDir)) return 'linked worktree is a copy of a checkout that still exists';
    return gitLinkRefusal(root, dirs);
  } catch {
    return 'git storage cannot be read';
  }
}

/**
 * True when the checkout of this directory must not use the git storage it names, so it is refused: it borrows another repository's
 * git directory, it is a copy of a linked worktree whose checkout still exists, or its git metadata cannot be read. A directory that
 * cannot be read is refused too. The registry and the reading of native memory notes both use this rule.
 */
export function borrowsForeignGitDir(directory: string): boolean {
  return withoutGitRepositoryEnv(() => {
    try {
      return checkGitStorage(realpathSync.native(resolve(directory))).refusal !== null;
    } catch {
      return true;
    }
  });
}

// The real path of a path, or null when it cannot be read.
function realPathOf(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

// Identifies the project a directory belongs to. Refuses a directory that does not exist, whose identity cannot be read, or whose
// git storage is refused (see checkGitStorage).
function projectDirectory(directory: string): ProjectDirectory {
  let real: string;
  try {
    real = realpathSync.native(resolve(directory));
  } catch {
    throw new ProjectRegistryError(`project directory cannot be read: ${directory}`);
  }
  if (!statSync(real).isDirectory()) {
    throw new ProjectRegistryError(`project path is not a directory: ${directory}`);
  }
  return withoutGitRepositoryEnv(() => {
    const { root, dirs, refusal } = checkGitStorage(real);
    if (refusal !== null) throw new ProjectRegistryError(`${refusal}; nothing is registered: ${root}`);
    const storagePath = dirs?.commonDir ?? root;
    const identity = identityOf(root);
    const storage = identityOf(storagePath);
    if (identity === null || storage === null) {
      throw new ProjectRegistryError(`project directory identity cannot be read: ${root}`);
    }
    return {
      root,
      id: getProjectIdentifier(root),
      name: basename(root) || root,
      identity,
      anchor: { ...storage, path: storagePath },
      linkedWorktree: dirs !== null && dirs.gitDir !== dirs.commonDir,
    };
  });
}

// True when the `.git` file of the checkout at `root` names the git directory `gitDir`, a real path. A file that cannot be read, or has
// no `gitdir:` line, counts as naming it: the checkout that is still there keeps its git directory.
function pointsAtGitDir(root: string, gitDir: string): boolean {
  try {
    if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })?.isFile()) return false;
    const link = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(root, '.git'), 'utf8'))?.[1];
    return link === undefined || realPathOf(resolve(root, link)) === gitDir;
  } catch {
    return true;
  }
}

// The index of the entry whose storage is this directory's storage, or -1. A storage that is still alive at a path that does not
// lead to it was not moved but copied, so that copy is refused. A link left at the old path leads to the storage, so it is no copy.
// A git directory not named `.git` may be named by a `.git` file of another checkout (--separate-git-dir): while the first checkout
// still lives there and names it, a second one is refused. A linked worktree is no such second checkout: the main checkout names the
// storage itself, and the worktree names a folder of it.
function ownerIndex(projects: readonly ProjectEntry[], directory: ProjectDirectory): number {
  const index = projects.findIndex((project) => sameIdentity(project.anchor, directory.anchor));
  if (index !== -1) {
    const { anchor, paths } = projects[index];
    if (stillAt(anchor.path, anchor) && realPathOf(anchor.path) !== directory.anchor.path) {
      throw new ProjectRegistryError(
        `the storage of this directory is still at ${anchor.path}; this copy is refused: ${directory.root}`,
      );
    }
    const first = directory.linkedWorktree
      ? undefined
      : paths.find(
          (checkout) =>
            checkout.path !== directory.root && isLive(checkout) && pointsAtGitDir(checkout.path, directory.anchor.path),
        );
    if (first !== undefined) {
      throw new ProjectRegistryError(
        `the git directory of this checkout is still used by the checkout at ${first.path}; this checkout is refused: ${directory.root}`,
      );
    }
  }
  return index;
}

// A checkout still counts only while its path is its own real path and the directory there has the identity recorded for it.
// A path that is now a link to another directory does not count: the directory it leads to is the checkout.
function isLive(checkout: ProjectPath): boolean {
  return realPathOf(checkout.path) === checkout.path && stillAt(checkout.path, checkout);
}

// The entry with this directory as a checkout. A project with no live checkout left has moved, so it takes the new name
// and the new storage path.
function withCheckout(project: ProjectEntry, directory: ProjectDirectory): ProjectEntry {
  const moved = project.paths.every((checkout) => !isLive(checkout));
  const kept = project.paths.filter((checkout) => checkout.path !== directory.root && isLive(checkout));
  return {
    ...project,
    name: moved ? directory.name : project.name,
    anchor: directory.anchor,
    paths: [...kept, { path: directory.root, ...directory.identity }],
  };
}

function readRegistry(): ProjectRegistry {
  const path = projectRegistryPath();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, projects: [], notes: [] };
    throw new ProjectRegistryError(`project registry cannot be read: ${path}`);
  }
  const damaged = new ProjectRegistryError(
    `project registry is damaged; it is left unchanged and grants no consent: ${path}`,
  );
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw damaged;
  }
  const registry = registryOf(json);
  if (registry === null) throw damaged;
  return registry;
}

// Runs mutate on the registry under the file lock and writes the registry back. A throw from mutate writes nothing.
// A failure to lock or write is reported as a ProjectRegistryError with its cause.
function mutateRegistry<T>(mutate: (registry: ProjectRegistry) => T): T {
  const path = projectRegistryPath();
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return withFileLockSync(
      lockPathFor(path),
      () => {
        const registry = readRegistry();
        const result = mutate(registry);
        atomicWriteJsonSync(path, registry, undefined, undefined, true);
        return result;
      },
      { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS },
    );
  } catch (error) {
    if (error instanceof ProjectRegistryError) throw error;
    throw new ProjectRegistryError(`project registry cannot be written: ${path}`, { cause: error });
  }
}

// Records the directory as a checkout of its entry, creating the entry without consent when it is new. Returns the index.
// A recorded path names one checkout. When another storage stands there now, the path leaves its old entry, and that entry
// goes once no checkout is left, so the new storage starts without consent.
function place(registry: ProjectRegistry, directory: ProjectDirectory): number {
  registry.projects = registry.projects.flatMap((project) => {
    if (sameIdentity(project.anchor, directory.anchor)) return [project];
    const paths = project.paths.filter((checkout) => checkout.path !== directory.root);
    return paths.length === 0 ? [] : [{ ...project, paths }];
  });
  const index = ownerIndex(registry.projects, directory);
  if (index === -1) {
    registry.projects.push({
      id: directory.id,
      name: directory.name,
      consent: false,
      anchor: directory.anchor,
      paths: [{ path: directory.root, ...directory.identity }],
    });
    return registry.projects.length - 1;
  }
  registry.projects[index] = withCheckout(registry.projects[index], directory);
  return index;
}

/** Registers the project a directory belongs to, without consent. A known checkout returns its entry. */
export function registerProject(directory: string): ProjectEntry {
  const project = projectDirectory(directory);
  return mutateRegistry((registry) => {
    const index = place(registry, project);
    return registry.projects[index];
  });
}

/**
 * The entry that applies to a directory, or null when the directory's storage is not registered.
 * Throws ProjectRegistryError when the directory is refused, for example as a copy of a checkout that still exists.
 */
export function resolveProject(directory: string): ProjectEntry | null {
  const project = projectDirectory(directory);
  const projects = readRegistry().projects;
  const index = ownerIndex(projects, project);
  return index === -1 ? null : withCheckout(projects[index], project);
}

/**
 * Stable key of the repository storage of an entry, built from the anchor recorded on disk. Two clones have two keys even when
 * they share an identifier. Checkouts of one storage and a moved directory keep the key.
 */
export function projectStorageKey(entry: ProjectEntry): string {
  return `${entry.anchor.ino}:${entry.anchor.birthNs}`;
}

export function listProjects(): ProjectEntry[] {
  return readRegistry().projects;
}

/**
 * A Claude Code notes folder: `<config>/projects/<name>/memory`, where Claude Code keeps the notes of one project folder. The user
 * allows it by its name, which also covers `-root` and a project that was removed from disk.
 */
export interface NotesFolder {
  /** Name of the folder under the projects folder, for example "-home-me-app" or "-root". */
  readonly name: string;
  /** The memory folder the notes are read from. */
  readonly memoryDir: string;
  /** True when the allowance applies: the memory folder is on disk, is not a link, and has the identity it had when allowed. */
  readonly consent: boolean;
  /** True when the registry holds an allowance for this memory folder, whether or not it still applies. Deny removes it. */
  readonly recorded: boolean;
  /** False when the memory folder is not on disk, for example a folder deleted since it was allowed. */
  readonly present: boolean;
  /** True when the folder or its memory folder is a symbolic link. Such a folder cannot be allowed. */
  readonly linked: boolean;
}

// The names Claude Code writes: ASCII letters, digits, `-`, and `_` from CLAUDE_CODE_PROJECT_DIR_NAME. A name outside this rule is never
// joined into a path, so no name can lead out of the projects folder.
const NOTES_NAME = /^[A-Za-z0-9_-]+$/;

// The projects folder of Claude Code, as a real path when it exists: a config directory named through a link, or with another
// spelling, is the same folder, and an allowance records this spelling.
function claudeProjectsDir(): string {
  const path = join(resolve(getClaudeConfigDir()), 'projects');
  return realPathOf(path) ?? path;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

// The names in the projects folder. A missing folder has none; one that cannot be read is an error, not an empty list.
function readdirNames(base: string): string[] {
  try {
    return readdirSync(base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new ProjectRegistryError(`Claude Code projects folder cannot be read: ${base}`, { cause: error });
  }
}

// The notes folder of one name under `base`. Its allowance applies only to the memory folder it was given for: a link or another
// folder with the same path has a different identity, or is a link, and does not inherit it.
function notesFolderAt(base: string, name: string, allowed: readonly NotesAllowance[]): NotesFolder {
  const folder = join(base, name);
  const memoryDir = join(folder, 'memory');
  const allowance = allowed.find((entry) => entry.path === memoryDir);
  const linked = lstatOrNull(folder)?.isSymbolicLink() === true || lstatOrNull(memoryDir)?.isSymbolicLink() === true;
  const identity = identityOf(memoryDir);
  return {
    name,
    memoryDir,
    consent: allowance !== undefined && !linked && identity !== null && sameIdentity(identity, allowance),
    recorded: allowance !== undefined,
    present: statOrNull(memoryDir)?.isDirectory() === true,
    linked,
  };
}

/**
 * The notes folders on disk and the ones allowed by name, in name order. Read only. An allowance whose folder is gone or was replaced
 * stays listed, without consent, until it is denied. The projects folder is `<CLAUDE_CONFIG_DIR>/projects`, or `~/.claude/projects`
 * without that variable.
 */
export function listNotesFolders(): NotesFolder[] {
  const base = claudeProjectsDir();
  const { notes } = readRegistry();
  const names = new Set(readdirNames(base));
  for (const allowance of notes) {
    if (dirname(dirname(allowance.path)) === base) names.add(basename(dirname(allowance.path)));
  }
  return [...names]
    .filter((name) => NOTES_NAME.test(name))
    .sort()
    .map((name) => notesFolderAt(base, name, notes))
    .filter((folder) => folder.present || folder.recorded);
}

/**
 * Allows or withdraws the notes of one Claude Code notes folder, by its name. Allowing refuses a folder that is not on disk, and a
 * folder or memory folder that is a symbolic link: the name would then lead to a folder the user did not pick. The allowance keeps
 * the identity of the memory folder, so a folder that is later replaced does not inherit it. Withdrawing removes the allowance even
 * when it no longer applies.
 */
export function setNotesConsent(name: string, consent: boolean): NotesFolder {
  if (!NOTES_NAME.test(name)) throw new ProjectRegistryError(`not the name of a Claude Code notes folder: ${name}`);
  const base = claudeProjectsDir();
  const memoryDir = join(base, name, 'memory');
  let identity: DirIdentity | null = null;
  if (consent) {
    const current = notesFolderAt(base, name, []);
    if (!current.present) throw new ProjectRegistryError(`no notes folder of that name is on disk: ${memoryDir}`);
    if (current.linked) throw new ProjectRegistryError(`the notes folder is a symbolic link, so it cannot be allowed: ${memoryDir}`);
    identity = identityOf(memoryDir);
    if (identity === null) throw new ProjectRegistryError(`notes folder identity cannot be read: ${memoryDir}`);
  }
  return mutateRegistry((registry) => {
    const others = registry.notes.filter((allowance) => allowance.path !== memoryDir);
    registry.notes = identity === null ? others : [...others, { path: memoryDir, ...identity }];
    return notesFolderAt(base, name, registry.notes);
  });
}

function setProjectConsent(directory: string, consent: boolean): ProjectEntry {
  const project = projectDirectory(directory);
  return mutateRegistry((registry) => {
    const index = place(registry, project);
    const updated: ProjectEntry = { ...registry.projects[index], consent };
    registry.projects[index] = updated;
    return updated;
  });
}

/** Allows memory from the project of this directory. Registers the directory first when it is new. */
export function grantProjectConsent(directory: string): ProjectEntry {
  return setProjectConsent(directory, true);
}

export function revokeProjectConsent(directory: string): ProjectEntry {
  return setProjectConsent(directory, false);
}

/**
 * Removes every entry with this project identifier, and their consent. Returns false when there is no such entry. Approvals are
 * not removed here: use removeProjectAndApprovals, which removes them too.
 */
export function removeProject(id: string): boolean {
  return mutateRegistry((registry) => {
    const before = registry.projects.length;
    registry.projects = registry.projects.filter((project) => project.id !== id);
    return registry.projects.length !== before;
  });
}

/** The project memory writes from a client go to, and the real path it was resolved to. `source` says what chose it. */
export interface ClientProject {
  /** Real path of the project root: the git top-level, or the directory itself outside git. Shown in the write preview. */
  readonly root: string;
  readonly id: string;
  readonly name: string;
  readonly source: 'env' | 'cwd';
}

export type ClientProjectResult =
  | { readonly ok: true; readonly project: ClientProject }
  | { readonly ok: false; readonly reason: string };

/**
 * The project that memory writes from this client belong to. When OMC_MEMORY_PROJECT is set, it names the project and must be an
 * absolute path to an existing directory; when it is unset, the working directory decides. A refusal carries its reason. Only the
 * environment and the working directory are read here, never memory content, so an entry cannot change the project.
 */
export function resolveClientProject(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): ClientProjectResult {
  const requested = env.OMC_MEMORY_PROJECT;
  if (requested === undefined) return clientProjectAt(cwd, 'cwd');
  if (requested === '') return refused('OMC_MEMORY_PROJECT is set but empty');
  return clientProjectAt(requested, 'env');
}

function refused(reason: string): ClientProjectResult {
  return { ok: false, reason };
}

// The reason a real path may not be a project, or null. The home directory and the filesystem root hold many unrelated files.
function unusableRoot(root: string): string | null {
  if (root === realPathOf(homedir())) return `the home directory is not a project: ${root}`;
  if (dirname(root) === root) return `the filesystem root is not a project: ${root}`;
  return null;
}

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function clientProjectAt(directory: string, source: ClientProject['source']): ClientProjectResult {
  if (!isAbsolute(directory)) return refused(`project path must be an absolute path: ${directory}`);
  const stats = statOrNull(directory);
  if (stats === null) return refused(`project directory does not exist or cannot be read: ${directory}`);
  if (!stats.isDirectory()) return refused(`project path is not a directory: ${directory}`);
  const real = realPathOf(directory);
  const early = real === null ? null : unusableRoot(real);
  if (early !== null) return refused(early);
  let project: ProjectDirectory;
  try {
    project = projectDirectory(directory);
  } catch (error) {
    if (error instanceof ProjectRegistryError) return refused(error.message);
    throw error;
  }
  const reason = unusableRoot(project.root);
  if (reason !== null) return refused(reason);
  return { ok: true, project: { root: project.root, id: project.id, name: project.name, source } };
}
