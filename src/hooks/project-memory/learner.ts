/**
 * Project Memory Learner
 * Incrementally learns from PostToolUse events
 */

import { loadProjectMemory, readableMemoryPath, saveProjectMemory, withProjectMemoryLock } from './storage.js';
import { CustomNote } from './types.js';
import { hotPathRootOf, trackAccess } from './hot-path-tracker.js';
import { detectDirectivesFromMessage, addDirective } from './directive-detector.js';
import { hasPrivate, stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { withWriteOrigin } from '../../lib/write-origin.js';
import { resolve } from 'node:path';

/**
 * Per-projectRoot async mutex to prevent concurrent load-modify-save races.
 * Maps projectRoot -> promise chain tail.
 */
const writeMutexes = new Map<string, Promise<void>>();

/**
 * Acquire a promise-chain mutex for a projectRoot.
 * Chains the new operation onto the tail of the existing chain.
 * Times out after 5 seconds to prevent infinite blocking.
 */
function withMutex<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeMutexes.get(projectRoot) ?? Promise.resolve();
  const next = prev.then(() => fn());
  // Store the chain tail without the result so callers don't chain errors forward
  const tail = next.then(
    () => {},
    () => {}
  );
  writeMutexes.set(projectRoot, tail);
  return next;
}

/**
 * Runs `fn` with the session directory as the write origin, so the memory and publish writes it starts use that directory.
 * Without one the write origin is left as it is.
 */
function inSessionOrigin<T>(sessionDirectory: string | undefined, fn: () => T): T {
  return sessionDirectory === undefined ? fn() : withWriteOrigin(resolve(sessionDirectory), fn);
}

/**
 * Learn from tool output and update project memory
 *
 * @param toolName - Name of the tool that was executed
 * @param toolInput - Input parameters to the tool
 * @param toolOutput - Output from the tool
 * @param projectRoot - Project root directory
 * @param userMessage - Optional user message for directive detection
 * @param sessionDirectory - Directory the session runs in: the write origin of the memory and publish writes, and a linked worktree there is the base of the recorded file paths
 */
export async function learnFromToolOutput(
  toolName: string,
  toolInput: any,
  toolOutput: unknown,
  projectRoot: string,
  userMessage?: string,
  sessionDirectory?: string
): Promise<void> {
  return inSessionOrigin(sessionDirectory, () => withMutex(projectRoot, async () => {
    // Cross-process file lock for safe concurrent access
    await withProjectMemoryLock(projectRoot, async () => {
      // Learn from multiple tool types
      const memory = await loadProjectMemory(projectRoot);
      if (!memory) {
        return;
      }

      // OMC_PRIVATE_TAGS=1: private blocks never reach the memory. Paths of a tool call that carries one are not recorded.
      const privateTags = process.env.OMC_PRIVATE_TAGS === '1';
      const recordPaths = !(privateTags && hasPrivate(toolInput));
      let updated = false;

      // Track file accesses from Read/Edit/Write tools
      if (toolName === 'Read' || toolName === 'Edit' || toolName === 'Write') {
        const filePath = toolInput?.file_path || toolInput?.filePath;
        if (filePath && recordPaths) {
          memory.hotPaths = trackAccess(memory.hotPaths, filePath, hotPathRootOf(projectRoot, sessionDirectory), 'file');
          updated = true;
        }
      }

      // Track directory accesses from Glob/Grep
      if (toolName === 'Glob' || toolName === 'Grep') {
        const dirPath = toolInput?.path;
        if (dirPath && recordPaths) {
          memory.hotPaths = trackAccess(memory.hotPaths, dirPath, hotPathRootOf(projectRoot, sessionDirectory), 'directory');
          updated = true;
        }
      }

      // Detect directives from user messages
      const message = privateTags && userMessage ? stripPrivate(userMessage) : userMessage;
      if (message) {
        memory.userDirectives = Array.isArray(memory.userDirectives) ? memory.userDirectives : [];
        const detectedDirectives = detectDirectivesFromMessage(message);
        for (const directive of detectedDirectives) {
          memory.userDirectives = addDirective(memory.userDirectives, directive);
          updated = true;
        }
      }

      // Learn environment hints from Bash output without trusting commands as durable build/test facts
      if (toolName !== 'Bash') {
        if (updated) {
          await saveProjectMemory(projectRoot, memory);
        }
        return;
      }

      try {
        // A result that holds a private block is not learned from, with or without OMC_PRIVATE_TAGS: the block marks text
        // that must stay out of the memory, so the whole result is skipped rather than cut.
        const text = toolOutputText(toolOutput);
        const hints = hasPrivate(text) ? [] : extractEnvironmentHints(text);
        if (hints.length > 0) {
          memory.customNotes = Array.isArray(memory.customNotes) ? memory.customNotes : [];
          for (const hint of hints) {
            // Only add if not already present
            const exists = memory.customNotes.some(
              n => n.category === hint.category && n.content === hint.content
            );
            if (exists) continue;
            const notes = appendCustomNote(memory.customNotes, hint);
            if (notes !== null) {
              memory.customNotes = notes;
              updated = true;
            }
          }
        }

        // Save if updated
        if (updated) {
          await saveProjectMemory(projectRoot, memory);
        }
      } catch (error) {
        // Silently fail
        console.error('Error learning from tool output:', error);
      }
    });
  }));
}


/**
 * The text of a tool result: a string as it is, a Bash result object ({ stdout, stderr }) as its two text fields joined by a
 * line break. Any other shape has no text.
 */
function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output === null || typeof output !== 'object') return '';
  const { stdout, stderr } = output as { stdout?: unknown; stderr?: unknown };
  return [stdout, stderr].filter((part): part is string => typeof part === 'string').join('\n');
}

/** The number of custom notes project memory keeps. */
const CUSTOM_NOTE_LIMIT = 20;

/**
 * The number of manual notes a write must remove to fit the limit. Learned notes are dropped first, so only the manual notes
 * above the limit count. Zero when appendCustomNote keeps the note.
 */
export function manualNotesToRemove(notes: CustomNote[], note: CustomNote): number {
  const manual = [...notes, note].filter((item) => item.source !== 'learned').length;
  return Math.max(0, manual - CUSTOM_NOTE_LIMIT);
}

/**
 * The refusal shown when a write would have to drop manual notes, which are never dropped silently. It names the file that
 * holds the notes and the number of manual notes to remove from it.
 */
export function customNotesFullAdvice(memoryPath: string, toRemove: number): string {
  return `project memory keeps at most ${CUSTOM_NOTE_LIMIT} manual notes; remove ${toRemove} manual note${toRemove === 1 ? '' : 's'} from customNotes in ${memoryPath} and try again`;
}

/**
 * Appends a note and keeps the list within the limit by dropping the oldest learned notes first. A manual note is never
 * dropped: returns null when the list would still be over the limit, and the caller then refuses the write.
 */
export function appendCustomNote(notes: CustomNote[], note: CustomNote): CustomNote[] | null {
  const all = [...notes, note];
  let excess = all.length - CUSTOM_NOTE_LIMIT;
  const kept = all.filter((item) => {
    if (excess > 0 && item.source === 'learned') {
      excess -= 1;
      return false;
    }
    return true;
  });
  return excess > 0 ? null : kept;
}

/**
 * Extract environment hints from tool output
 * Returns custom notes to add to project memory
 */
function extractEnvironmentHints(output: string): CustomNote[] {
  const hints: CustomNote[] = [];
  const timestamp = Date.now();

  // Detect Node.js version
  const nodeMatch = output.match(/Node\.js\s+(v?\d+\.\d+\.\d+)/i);
  if (nodeMatch) {
    hints.push({
      timestamp,
      source: 'learned',
      category: 'runtime',
      content: `Node.js ${nodeMatch[1]}`,
    });
  }

  // Detect Python version
  const pythonMatch = output.match(/Python\s+(\d+\.\d+\.\d+)/i);
  if (pythonMatch) {
    hints.push({
      timestamp,
      source: 'learned',
      category: 'runtime',
      content: `Python ${pythonMatch[1]}`,
    });
  }

  // Detect Rust version
  const rustMatch = output.match(/rustc\s+(\d+\.\d+\.\d+)/i);
  if (rustMatch) {
    hints.push({
      timestamp,
      source: 'learned',
      category: 'runtime',
      content: `Rust ${rustMatch[1]}`,
    });
  }

  // Detect missing dependencies (common error patterns)
  if (output.includes('Cannot find module') || output.includes('ModuleNotFoundError')) {
    const moduleMatch = output.match(/Cannot find module ['"]([^'"]+)['"]/);
    if (moduleMatch) {
      hints.push({
        timestamp,
        source: 'learned',
        category: 'dependency',
        content: `Missing dependency: ${moduleMatch[1]}`,
      });
    }
  }

  // Detect environment variable requirements
  const envMatch = output.match(/(?:Missing|Required)\s+(?:environment\s+)?(?:variable|env):\s*([A-Z_][A-Z0-9_]*)/i);
  if (envMatch) {
    hints.push({
      timestamp,
      source: 'learned',
      category: 'env',
      content: `Requires env var: ${envMatch[1]}`,
    });
  }

  return hints;
}

/**
 * Manually add a custom note to project memory
 *
 * @param projectRoot - Project root directory
 * @param category - Note category (build, test, deploy, env, etc.)
 * @param content - Note content
 */
export async function addCustomNote(
  projectRoot: string,
  category: string,
  content: string
): Promise<void> {
  return withMutex(projectRoot, async () => {
    // Cross-process file lock for safe concurrent access
    await withProjectMemoryLock(projectRoot, async () => {
      try {
        const memory = await loadProjectMemory(projectRoot);
        if (!memory) {
          return;
        }

        const list = Array.isArray(memory.customNotes) ? memory.customNotes : [];
        const note: CustomNote = { timestamp: Date.now(), source: 'manual', category, content };
        const notes = appendCustomNote(list, note);
        if (notes === null) throw new Error(customNotesFullAdvice(readableMemoryPath(projectRoot), manualNotesToRemove(list, note)));
        memory.customNotes = notes;

        await saveProjectMemory(projectRoot, memory);
      } catch (error) {
        console.error('Error adding custom note:', error);
      }
    });
  });
}
