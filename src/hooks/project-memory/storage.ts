/**
 * Project Memory Storage
 * Handles loading and saving project memory to the resolved project-memory.json path.
 */

import fs from 'fs/promises';
import path from 'path';
import type { ProjectMemory } from './types.js';
import { CACHE_EXPIRY_MS } from './constants.js';
import { atomicWriteJson } from '../../lib/atomic-write.js';
import { existsSync, realpathSync } from 'fs';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';
import { lockPathFor, withFileLock, type FileLockOptions } from '../../lib/file-lock.js';
import { enqueuePublish, projectNoteEntry, projectNoteKey, publishEnabled, type PublishEntry } from '../../features/memory-publish/queue.js';

/**
 * Get the path to the project memory file
 */
export function getMemoryPath(projectRoot: string): string {
  return getWorktreeProjectMemoryPath(projectRoot);
}

/**
 * Normalize persisted project memory into the current runtime shape.
 * Older/minimal project-memory.json files may not contain list fields that
 * read-only context and compaction paths iterate over.
 */
export function normalizeProjectMemory(memory: ProjectMemory): ProjectMemory {
  return {
    ...memory,
    customNotes: Array.isArray(memory.customNotes) ? memory.customNotes : [],
    userDirectives: Array.isArray(memory.userDirectives) ? memory.userDirectives : [],
    hotPaths: Array.isArray(memory.hotPaths) ? memory.hotPaths : [],
  };
}

/**
 * The file loadProjectMemory reads for a project: the per-directory file, or, outside git and without a
 * workspace marker while that file is missing, the legacy shared file under the state root.
 * Directories outside git used to share one <anchor>/.omc/project-memory.json; the shared file stays on disk.
 */
export function readableMemoryPath(projectRoot: string): string {
  const own = getMemoryPath(projectRoot);
  if (existsSync(own) || getGitTopLevel(projectRoot) || findWorkspaceRoot(projectRoot)) return own;
  const legacy = path.join(getOmcRoot(projectRoot), 'project-memory.json');
  return existsSync(legacy) ? legacy : own;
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
