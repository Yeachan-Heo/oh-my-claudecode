import { existsSync } from 'fs';
import { resolveAnchoredProjectMemoryRoot } from '../../hooks/project-memory/root.js';
import {
  getMemoryPath,
  loadProjectMemory,
  saveProjectMemory,
  withProjectMemoryLock,
} from '../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import {
  listDirectives,
  removeDirectiveById,
  type DirectiveEntry,
} from '../../hooks/project-memory/directive-lifecycle.js';

export interface MemoryDirectivesOptions {
  json?: boolean;
  workingDirectory?: string;
}

interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

/**
 * Load the project memory of a directory. loadProjectMemory returns null for a missing file and for one it cannot parse,
 * so a file that exists but yields no memory is an error, not an empty list.
 */
async function loadDirectoryMemory(root: string): Promise<ProjectMemory | null> {
  const memory = await loadProjectMemory(root);
  const memoryPath = getMemoryPath(root);
  if (!memory && existsSync(memoryPath)) throw new Error(`project memory file is unreadable: ${memoryPath}`);
  return memory;
}

function formatDirectiveLine(entry: DirectiveEntry): string {
  return `${entry.id}  ${entry.active ? 'active ' : 'expired'}  ${entry.directive}`;
}

/**
 * List the directives of the project memory that applies to the working directory.
 * Uses the same root and entry shape as the project_memory_read MCP tool.
 */
export async function memoryDirectivesListCommand(
  options: MemoryDirectivesOptions,
  logger: LoggerLike = console,
): Promise<DirectiveEntry[]> {
  const root = resolveAnchoredProjectMemoryRoot(options.workingDirectory ?? process.cwd());
  const memory = await loadDirectoryMemory(root);
  const entries = listDirectives(memory?.userDirectives ?? [], Date.now());

  if (options.json) {
    logger.log(JSON.stringify(entries, null, 2));
  } else if (!memory) {
    logger.log('No project memory for this directory.');
  } else if (entries.length === 0) {
    logger.log('No directives.');
  } else {
    for (const entry of entries) logger.log(formatDirectiveLine(entry));
  }
  return entries;
}

/**
 * Remove one directive by id. Returns the process exit code: 0 on success, 1 on failure.
 */
export async function memoryDirectivesRemoveCommand(
  id: string,
  options: MemoryDirectivesOptions,
  logger: LoggerLike = console,
): Promise<number> {
  const root = resolveAnchoredProjectMemoryRoot(options.workingDirectory ?? process.cwd());
  try {
    await withProjectMemoryLock(root, async () => {
      const memory = await loadDirectoryMemory(root);
      if (!memory) throw new Error('project memory does not exist');
      memory.userDirectives = removeDirectiveById(memory.userDirectives, id);
      await saveProjectMemory(root, memory, { throwOnError: true });
    });
  } catch (error) {
    logger.error(`Error removing directive: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  logger.log(`Removed directive ${id}.`);
  return 0;
}
