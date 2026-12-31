/**
 * Project Memory Storage
 * Handles loading and saving project memory to the resolved project-memory.json path.
 */

import fs from 'fs/promises';
import path from 'path';
import type { BuildInfo, CodeConventions, FrameworkDetection, LanguageDetection, ProjectMemory, ProjectStructure, TechStack } from './types.js';
import { CACHE_EXPIRY_MS } from './constants.js';
import { atomicWriteJson } from '../../lib/atomic-write.js';
import { existsSync, realpathSync } from 'fs';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';
import { legacyProjectMemoryPath } from '../../lib/memory-location.js';
import { lockPathFor, withFileLock, type FileLockOptions } from '../../lib/file-lock.js';
import { enqueuePublish, projectNoteEntry, projectNoteKey, publishEnabled, type PublishEntry } from '../../features/memory-publish/queue.js';

/**
 * Get the path to the project memory file
 */
export function getMemoryPath(projectRoot: string): string {
  return getWorktreeProjectMemoryPath(projectRoot);
}

/**
 * Normalize persisted project memory into the current runtime shape. A memory that holds only some fields (for example a
 * partial project_memory_write) gets the default of every missing field, so the readers that iterate over them do not fail.
 * A language or a framework written as a plain name is taken as that name.
 */
export function normalizeProjectMemory(memory: ProjectMemory): ProjectMemory {
  const techStack = sectionOf<TechStack>(memory.techStack, { languages: [], frameworks: [], packageManager: null, runtime: null });
  const structure = sectionOf<ProjectStructure>(memory.structure, { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null });
  return {
    ...memory,
    techStack: {
      ...techStack,
      languages: entriesOf(techStack.languages).map(languageOf).filter(isPresent),
      frameworks: entriesOf(techStack.frameworks).map(frameworkOf).filter(isPresent),
    },
    build: sectionOf<BuildInfo>(memory.build, { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} }),
    conventions: sectionOf<CodeConventions>(memory.conventions, { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null }),
    structure: {
      ...structure,
      workspaces: stringsOf(structure.workspaces),
      mainDirectories: stringsOf(structure.mainDirectories),
    },
    customNotes: Array.isArray(memory.customNotes) ? memory.customNotes : [],
    userDirectives: Array.isArray(memory.userDirectives) ? memory.userDirectives : [],
    hotPaths: Array.isArray(memory.hotPaths) ? memory.hotPaths : [],
  };
}

/** The entries of a list field: an array as it is, none for a missing value, and a single value as a list of one. */
function entriesOf(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function stringsOf(value: unknown): string[] {
  return entriesOf(value).filter((entry): entry is string => typeof entry === 'string');
}

/**
 * A section of the memory with the defaults for the fields it lacks. Every field it holds is kept, whatever its type. A section that
 * is not an object is replaced by the defaults, so its text is never read as a list of characters.
 */
function sectionOf<T extends object>(value: unknown, defaults: T): T {
  return { ...structuredClone(defaults), ...(isRecord(value) ? value : {}) } as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPresent<T>(value: T | null): value is T {
  return value !== null;
}

/** A language is a name, or an object with a name; any other entry is dropped. */
function languageOf(value: unknown): LanguageDetection | null {
  if (typeof value === 'string') return { name: value, version: null, confidence: 'medium', markers: [] };
  if (!isRecord(value) || typeof value.name !== 'string') return null;
  const confidence = value.confidence;
  return {
    ...value,
    name: value.name,
    version: typeof value.version === 'string' ? value.version : null,
    confidence: confidence === 'high' || confidence === 'low' ? confidence : 'medium',
    markers: stringsOf(value.markers),
  };
}

const FRAMEWORK_CATEGORIES: readonly FrameworkDetection['category'][] = ['frontend', 'backend', 'fullstack', 'testing', 'build'];

/**
 * A framework is a name, or an object with a name. A name alone has no category, so it takes the last category of the
 * priority order in formatter.ts and ranks after the categorized frameworks.
 */
function frameworkOf(value: unknown): FrameworkDetection | null {
  if (typeof value === 'string') return { name: value, version: null, category: 'build' };
  if (!isRecord(value) || typeof value.name !== 'string') return null;
  const category = FRAMEWORK_CATEGORIES.find(known => known === value.category) ?? 'build';
  return { ...value, name: value.name, version: typeof value.version === 'string' ? value.version : null, category };
}

/**
 * The file loadProjectMemory reads for a project: the per-directory file. While it is missing, outside git and without a
 * workspace marker, the file a folder outside git had before (legacyProjectMemoryPath), then the legacy shared file under the
 * state root. Legacy files stay on disk; a save writes the per-directory file, so the folder moves on its first write.
 */
export function readableMemoryPath(projectRoot: string): string {
  const own = getMemoryPath(projectRoot);
  if (existsSync(own) || getGitTopLevel(projectRoot) || findWorkspaceRoot(projectRoot)) return own;
  const folder = legacyProjectMemoryPath(projectRoot);
  if (folder !== null) return folder;
  const shared = path.join(getOmcRoot(projectRoot), 'project-memory.json');
  return existsSync(shared) ? shared : own;
}

/**
 * Load project memory from disk
 * Returns null if file doesn't exist or is invalid
 */
export async function loadProjectMemory(projectRoot: string): Promise<ProjectMemory | null> {
  const memoryPath = readableMemoryPath(projectRoot);

  let content: string;
  try {
    content = await fs.readFile(memoryPath, 'utf-8');
  } catch (_error) {
    return null;
  }
  const memory = parseProjectMemory(content);
  // The shared file may name another project; adopt it only for the project it names.
  if (!memory || memoryPath === getMemoryPath(projectRoot)) return memory;
  return canonicalPath(String(memory.projectRoot)) === canonicalPath(projectRoot) ? memory : null;
}

/** Parse and validate persisted project memory. Returns null when invalid. */
function parseProjectMemory(content: string): ProjectMemory | null {
  try {
    const memory: ProjectMemory = JSON.parse(content);

    // Basic validation
    if (!memory.version || !memory.projectRoot || !memory.lastScanned) {
      return null;
    }

    return normalizeProjectMemory(memory);
  } catch (_error) {
    return null;
  }
}

function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Save project memory to disk
 * Creates .omc directory if it doesn't exist.
 * With options.throwOnError, a failed write rejects instead of being swallowed, so callers that report a mutation can
 * report the failure.
 */
export async function saveProjectMemory(
  projectRoot: string,
  memory: ProjectMemory,
  options: { throwOnError?: boolean } = {},
): Promise<void> {
  const memoryPath = getMemoryPath(projectRoot);
  const omcDir = path.dirname(memoryPath);

  try {
    // Ensure .omc directory exists
    await fs.mkdir(omcDir, { recursive: true });
    // Worked out before the write; a failure here drops only the publication, never the save.
    const added = await newPublishedEntries(projectRoot, memoryPath, memory);

    // Write memory file atomically to prevent corruption on crash
    await atomicWriteJson(memoryPath, memory);
    enqueuePublish(projectRoot, added);
  } catch (error) {
    if (options.throwOnError) throw error;
    // Silently fail - we don't want to break the session
    console.error('Failed to save project memory:', error);
  }
}

/**
 * Queue entries for the notes of `memory` that the file at `memoryPath` does not hold yet. An unreadable file holds none, and a memory
 * without a customNotes array has none to publish.
 */
async function newPublishedEntries(projectRoot: string, memoryPath: string, memory: ProjectMemory): Promise<Omit<PublishEntry, 'sinks'>[]> {
  if (!publishEnabled(projectRoot)) return [];
  try {
    const notes = Array.isArray(memory.customNotes) ? memory.customNotes : [];
    let held = new Set<string>();
    try {
      const previous = parseProjectMemory(await fs.readFile(memoryPath, 'utf-8'));
      held = new Set((previous?.customNotes ?? []).map(note => projectNoteKey(note)));
    } catch {
      // No file yet: every note is new.
    }
    return notes.filter(note => !held.has(projectNoteKey(note))).map(note => projectNoteEntry(projectRoot, note));
  } catch (error) {
    console.error('Failed to work out the project notes to publish:', error);
    return [];
  }
}

/** Default lock options for project memory operations */
const MEMORY_LOCK_OPTS: FileLockOptions = { timeoutMs: 5000 };

/**
 * Execute an async function while holding an exclusive lock on the project memory file.
 * Prevents concurrent read-modify-write races across processes.
 *
 * @param projectRoot Project root directory
 * @param fn Function to execute under lock
 * @returns The function's return value
 */
export async function withProjectMemoryLock<T>(
  projectRoot: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const memoryPath = getMemoryPath(projectRoot);
  return withFileLock(lockPathFor(memoryPath), fn, MEMORY_LOCK_OPTS);
}

/**
 * Check if the memory cache is stale and should be rescanned
 */
export function shouldRescan(memory: ProjectMemory): boolean {
  const now = Date.now();
  const age = now - memory.lastScanned;
  return age > CACHE_EXPIRY_MS;
}

/**
 * Delete the project memory file (force rescan)
 */
export async function deleteProjectMemory(projectRoot: string): Promise<void> {
  const memoryPath = getMemoryPath(projectRoot);

  try {
    await fs.unlink(memoryPath);
  } catch (_error) {
    // Ignore if file doesn't exist
  }
}
