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
 * alive at a path that does not lead to it, a linked worktree whose git link names another checkout that still exists, or a
 * directory whose `.git` is a link or names another repository's git directory. A repository moved with a link left at its old path
 * is not a copy: the link leads to the storage, so the storage keeps its consent.
 *
 * Consent is set and read per directory through resolveProject and grantProjectConsent. Removal goes by identifier.
 * Other stores key their records by projectStorageKey, which comes from the anchor and never from the identifier.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { findGitMetadataDir, getGitTopLevel, getProjectIdentifier } from '../../lib/worktree-paths.js';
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

interface ProjectRegistry {
  schemaVersion: 1;
  projects: ProjectEntry[];
}

/** Thrown when the registry is damaged, or a directory cannot be identified or registered. The registry is left unchanged. */
export class ProjectRegistryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProjectRegistryError';
  }
}

const DECIMAL = /^[1-9]\d*$/;
const identitySchema = z.object({ ino: z.string().regex(DECIMAL), birthNs: z.string().regex(DECIMAL) });
const absolutePath = z.string().refine(isAbsolute, 'path must be absolute');

const entrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  consent: z.boolean(),
  anchor: identitySchema.extend({ path: absolutePath }),
  paths: z.array(identitySchema.extend({ path: absolutePath })),
});

const registrySchema = z
  .object({ schemaVersion: z.literal(1), projects: z.array(entrySchema) })
  .refine(
    (registry) =>
      new Set(registry.projects.map((project) => `${project.anchor.ino}:${project.anchor.birthNs}`)).size ===
      registry.projects.length,
    'storages must be unique',
  );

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

// True when the checkout at `root` does not use a git storage of its own. Its `.git` may be a link, or a directory whose git directory
// is another one (a commondir file names the common one). A file names a git directory that is the checkout's own when it is a
// submodule's or a --separate-git-dir's (not named `.git`), or a linked worktree's (in the `worktrees` folder of the common directory,
// with a `gitdir` file). A file that names another repository's `.git` borrows that storage.
function borrowsGitDir(root: string, dirs: GitDirectories): boolean {
  const stats = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (stats === undefined || stats.isSymbolicLink()) return true;
  if (stats.isDirectory()) return dirs.gitDir !== dirs.commonDir;
  if (!stats.isFile()) return true;
  if (dirs.gitDir === dirs.commonDir) return basename(dirs.gitDir) === '.git';
  return dirname(dirs.gitDir) !== join(dirs.commonDir, 'worktrees') || !existsSync(join(dirs.gitDir, 'gitdir'));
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
  const dirs = top === null ? null : gitDirectories(root);
  return { root, dirs, refusal: gitRefusal(real, root, top, dirs) };
}

function gitRefusal(real: string, root: string, top: string | null, dirs: GitDirectories | null): string | null {
  try {
    // Metadata that git cannot use must not make the directory a plain one, or the wrong storage would be recorded.
    if (top === null ? findGitMetadataDir(real) !== null : dirs === null) return 'git repository cannot be identified';
    if (dirs === null) return null;
    if (isWorktreeCopy(root, dirs.gitDir)) return 'linked worktree is a copy of a checkout that still exists';
    if (borrowsGitDir(root, dirs)) return "git storage is another repository's";
    return null;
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
    };
  });
}

// The index of the entry whose storage is this directory's storage, or -1. A storage that is still alive at a path that does not
// lead to it was not moved but copied, so that copy is refused. A link left at the old path leads to the storage, so it is no copy.
function ownerIndex(projects: readonly ProjectEntry[], directory: ProjectDirectory): number {
  const index = projects.findIndex((project) => sameIdentity(project.anchor, directory.anchor));
  if (index !== -1) {
    const { anchor } = projects[index];
    if (stillAt(anchor.path, anchor) && realPathOf(anchor.path) !== directory.anchor.path) {
      throw new ProjectRegistryError(
        `the storage of this directory is still at ${anchor.path}; this copy is refused: ${directory.root}`,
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
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, projects: [] };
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
  const parsed = registrySchema.safeParse(json);
  if (!parsed.success) throw damaged;
  return parsed.data;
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
  return mutateRegistry((registry) => registry.projects[place(registry, project)]);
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
