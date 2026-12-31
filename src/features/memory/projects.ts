/**
 * Project registry: which projects memory may be read from, and whether the user allowed it. An entry holds the project
 * identifier, a name, a path and the consent flag, never memory content. The file is in the global OMC state, is written
 * under a file lock and atomically with mode 0600, and is never overwritten when it cannot be read.
 *
 * Identity: a project is named by getProjectIdentifier of its git top level, or of the directory itself outside git.
 * A directory outside git without a workspace marker is named from its own path, so two of them never share an identifier.
 * Checkouts of one repository (branches and worktrees) share one identifier, so they are one project.
 *
 * Matching a directory against a registered entry: the identifier must match. A recorded path that still exists is another
 * checkout of the same project. A recorded path that is gone means the project moved, and it keeps its consent under the
 * new path. A recorded path that is still the directory itself must have the same device and inode, so a different
 * directory created at that path is refused. A project outside git that moves gets a new identifier and needs consent again.
 *
 * Consent for a directory goes through resolveProject, which checks the directory as described above. findProject looks up
 * by identifier only and does not check any directory.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getGitTopLevel, getProjectIdentifier } from '../../lib/worktree-paths.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

export interface ProjectEntry {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly consent: boolean;
  /** Device of the project directory, as a decimal string. */
  readonly dev: string;
  /** Inode of the project directory, as a decimal string. Never 0. */
  readonly ino: string;
}

interface ProjectRegistry {
  schemaVersion: 1;
  projects: ProjectEntry[];
}

/** Thrown when the registry is damaged, or a directory cannot be identified or registered. The registry is left unchanged. */
export class ProjectRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectRegistryError';
  }
}

const entrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().refine(isAbsolute, 'path must be absolute'),
  consent: z.boolean(),
  dev: z.string().regex(/^\d+$/),
  ino: z.string().regex(/^[1-9]\d*$/),
});

const registrySchema = z
  .object({ schemaVersion: z.literal(1), projects: z.array(entrySchema) })
  .refine(
    (registry) => new Set(registry.projects.map((project) => project.id)).size === registry.projects.length,
    'project identifiers must be unique',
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
  readonly dev: string;
  readonly ino: string;
}

// Identifies the project a directory belongs to. Refuses a directory that does not exist or whose identity cannot be read.
function projectDirectory(directory: string): ProjectDirectory {
  let real: string;
  try {
    real = realpathSync(resolve(directory));
  } catch {
    throw new ProjectRegistryError(`project directory cannot be read: ${directory}`);
  }
  if (!statSync(real).isDirectory()) {
    throw new ProjectRegistryError(`project path is not a directory: ${directory}`);
  }
  const root = realpathSync(getGitTopLevel(real) ?? real);
  const stats = statSync(root, { bigint: true });
  if (stats.ino === 0n) {
    throw new ProjectRegistryError(`project directory identity cannot be read: ${root}`);
  }
  return {
    root,
    id: getProjectIdentifier(root),
    name: basename(root) || root,
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
  };
}

type Lookup =
  | { readonly kind: 'new' }
  | { readonly kind: 'found'; readonly index: number; readonly moved: boolean }
  | { readonly kind: 'conflict' };

function lookup(projects: readonly ProjectEntry[], directory: ProjectDirectory): Lookup {
  const index = projects.findIndex((project) => project.id === directory.id);
  if (index === -1) return { kind: 'new' };
  const entry = projects[index];
  if (entry.path === directory.root) {
    const sameDirectory = entry.dev === directory.dev && entry.ino === directory.ino;
    return sameDirectory ? { kind: 'found', index, moved: false } : { kind: 'conflict' };
  }
  // A recorded path that still exists is another checkout of the same project.
  return { kind: 'found', index, moved: !existsSync(entry.path) };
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
function mutateRegistry<T>(mutate: (registry: ProjectRegistry) => T): T {
  const path = projectRegistryPath();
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
}

/** Registers the project a directory belongs to, without consent. A known project returns its entry unchanged. */
export function registerProject(directory: string): ProjectEntry {
  const project = projectDirectory(directory);
  return mutateRegistry((registry) => {
    const found = lookup(registry.projects, project);
    if (found.kind === 'conflict') {
      throw new ProjectRegistryError(
        `the registry holds another directory for this project at ${project.root}; remove that entry first`,
      );
    }
    if (found.kind === 'new') {
      const entry: ProjectEntry = {
        id: project.id,
        name: project.name,
        path: project.root,
        consent: false,
        dev: project.dev,
        ino: project.ino,
      };
      registry.projects.push(entry);
      return entry;
    }
    const current = registry.projects[found.index];
    if (!found.moved) return current;
    const moved: ProjectEntry = { ...current, name: project.name, path: project.root, dev: project.dev, ino: project.ino };
    registry.projects[found.index] = moved;
    return moved;
  });
}

/** The entry that applies to a directory, or null when the directory is not registered or its entry belongs to another directory. */
export function resolveProject(directory: string): ProjectEntry | null {
  const project = projectDirectory(directory);
  const projects = readRegistry().projects;
  const found = lookup(projects, project);
  return found.kind === 'found' ? projects[found.index] : null;
}

export function listProjects(): ProjectEntry[] {
  return readRegistry().projects;
}

/** The entry with this identifier. Does not check any directory; see resolveProject. */
export function findProject(id: string): ProjectEntry | null {
  return readRegistry().projects.find((project) => project.id === id) ?? null;
}

function setProjectConsent(id: string, consent: boolean): ProjectEntry {
  return mutateRegistry((registry) => {
    const index = registry.projects.findIndex((project) => project.id === id);
    if (index === -1) throw new ProjectRegistryError(`no registered project with identifier ${id}`);
    const updated: ProjectEntry = { ...registry.projects[index], consent };
    registry.projects[index] = updated;
    return updated;
  });
}

export function grantProjectConsent(id: string): ProjectEntry {
  return setProjectConsent(id, true);
}

export function revokeProjectConsent(id: string): ProjectEntry {
  return setProjectConsent(id, false);
}

/** Removes the entry with this identifier, and its consent. Returns false when there is no such entry. */
export function removeProject(id: string): boolean {
  return mutateRegistry((registry) => {
    const before = registry.projects.length;
    registry.projects = registry.projects.filter((project) => project.id !== id);
    return registry.projects.length !== before;
  });
}
