/**
 * Project registry: which projects memory may be read from, and whether the user allowed it. An entry holds the project
 * identifier, a name, its checkout paths and the consent flag, never memory content. The file is in the global OMC state,
 * is written under a file lock and atomically with mode 0600, and is never overwritten when it cannot be read.
 *
 * Identity: an entry is one repository storage. Its anchor is the inode and creation time of the git common directory, or of
 * the directory itself outside git. Checkouts of one storage (the main checkout and its worktrees) are the entry's paths and
 * share its consent. Two clones are two storages, so each has its own consent, even when they share a project identifier.
 * The identifier is only a label. It is read from user-editable files and never proves identity.
 *
 * Matching a directory: its storage must have the anchor of an entry. A recorded checkout path counts only while the directory
 * at that path still has the inode and creation time recorded for it. A moved checkout keeps its consent under the new path,
 * and a checkout that no longer exists is dropped from the entry. A path recorded by another entry is a conflict, and the
 * directory is refused until that entry is removed.
 *
 * Consent is set and read per directory through resolveProject and grantProjectConsent. Removal goes by identifier.
 * Other stores key their records by projectStorageKey, which comes from the anchor and never from the identifier.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getGitTopLevel, getProjectIdentifier } from '../../lib/worktree-paths.js';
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

export interface ProjectEntry {
  /** Project identifier. Clones of one repository share it; consent does not follow it. */
  readonly id: string;
  readonly name: string;
  readonly consent: boolean;
  /** Identity of the repository storage: the git common directory, or the directory itself outside git. */
  readonly anchor: DirIdentity;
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

const entrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  consent: z.boolean(),
  anchor: identitySchema,
  paths: z.array(identitySchema.extend({ path: z.string().refine(isAbsolute, 'path must be absolute') })),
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
  readonly anchor: DirIdentity;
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

// The identity of the git common directory of a checkout, or null when git cannot report it.
function commonDirIdentity(root: string): DirIdentity | null {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 5000,
    }).trim();
    return identityOf(realpathSync.native(commonDir));
  } catch {
    return null;
  }
}

// Identifies the project a directory belongs to. Refuses a directory that does not exist or whose identity cannot be read.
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
  const top = getGitTopLevel(real);
  const root = realpathSync.native(top ?? real);
  const identity = identityOf(root);
  const anchor = top === null ? identity : commonDirIdentity(root);
  if (identity === null || anchor === null) {
    throw new ProjectRegistryError(`project directory identity cannot be read: ${root}`);
  }
  return { root, id: getProjectIdentifier(root), name: basename(root) || root, identity, anchor };
}

type Lookup =
  | { readonly kind: 'new' }
  | { readonly kind: 'found'; readonly index: number }
  | { readonly kind: 'conflict' };

function lookup(projects: readonly ProjectEntry[], directory: ProjectDirectory): Lookup {
  const index = projects.findIndex((project) => sameIdentity(project.anchor, directory.anchor));
  // Another entry that still records this path means a different directory stands here, so it is not refused silently.
  const claimed = projects.some(
    (project, i) => i !== index && project.paths.some((checkout) => checkout.path === directory.root),
  );
  if (claimed) return { kind: 'conflict' };
  return index === -1 ? { kind: 'new' } : { kind: 'found', index };
}

// A checkout still counts only while its directory has the identity recorded for it.
function isLive(checkout: ProjectPath): boolean {
  const now = identityOf(checkout.path);
  return now !== null && sameIdentity(now, checkout);
}

// The entry with this directory as a checkout. A project with no live checkout left has moved, so it takes the new name.
function withCheckout(project: ProjectEntry, directory: ProjectDirectory): ProjectEntry {
  const moved = project.paths.every((checkout) => !isLive(checkout));
  const kept = project.paths.filter((checkout) => checkout.path !== directory.root && isLive(checkout));
  return {
    ...project,
    name: moved ? directory.name : project.name,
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
function place(registry: ProjectRegistry, directory: ProjectDirectory): number {
  const found = lookup(registry.projects, directory);
  if (found.kind === 'conflict') {
    throw new ProjectRegistryError(
      `the registry holds another directory at ${directory.root}; remove that entry first`,
    );
  }
  if (found.kind === 'new') {
    registry.projects.push({
      id: directory.id,
      name: directory.name,
      consent: false,
      anchor: directory.anchor,
      paths: [{ path: directory.root, ...directory.identity }],
    });
    return registry.projects.length - 1;
  }
  registry.projects[found.index] = withCheckout(registry.projects[found.index], directory);
  return found.index;
}

/** Registers the project a directory belongs to, without consent. A known checkout returns its entry. */
export function registerProject(directory: string): ProjectEntry {
  const project = projectDirectory(directory);
  return mutateRegistry((registry) => registry.projects[place(registry, project)]);
}

/** The entry that applies to a directory, or null when the directory is not registered or its path belongs to another directory. */
export function resolveProject(directory: string): ProjectEntry | null {
  const project = projectDirectory(directory);
  const projects = readRegistry().projects;
  const found = lookup(projects, project);
  return found.kind === 'found' ? withCheckout(projects[found.index], project) : null;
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

/** Removes every entry with this project identifier, and their consent. Returns false when there is no such entry. */
export function removeProject(id: string): boolean {
  return mutateRegistry((registry) => {
    const before = registry.projects.length;
    registry.projects = registry.projects.filter((project) => project.id !== id);
    return registry.projects.length !== before;
  });
}
