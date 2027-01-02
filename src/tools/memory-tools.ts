/**
 * Project Memory MCP Tools
 *
 * Provides tools for reading and writing project memory.
 */

import { z } from 'zod';
import {
  getWorktreeProjectMemoryPath,
  ensureOmcDir,
} from '../lib/worktree-paths.js';
import {
  loadProjectMemory,
  saveProjectMemory,
  withProjectMemoryLock,
  addDirective,
  type ProjectMemory,
  type UserDirective,
} from '../hooks/project-memory/index.js';
import {
  guardLine,
  judgeMemoryWrite,
  settleChangedMemoryItems,
  settleMemoryWrite,
  type GuardDecision,
} from '../lib/memory-guard/guard.js';
import { findMemoryItem, inputOf } from '../lib/memory-guard/items.js';
import { memoryRootOf } from '../hooks/project-memory/root.js';
import { memoryGuardEnabled } from '../lib/memory-guard/config.js';
import {
  activeDirectives,
  directiveId,
  listDirectives,
  removeDirectiveById,
  resolveExpiry,
} from '../hooks/project-memory/directive-lifecycle.js';
import { mergeProjectMemory } from '../lib/project-memory-merge.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { approvableOf, type Approvable } from '../features/memory/approvable.js';
import { approveEntries } from '../features/memory/approvals.js';
import { consumeUserRequest } from '../features/memory/confirmation.js';
import { noteId } from '../hooks/project-memory/note-id.js';
import type { CustomNote } from '../hooks/project-memory/types.js';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { maskForStorage } from '../../scripts/lib/tool-output-redact.mjs';
import { guardWikiRoot } from './wiki-root.js';
import { ToolDefinition } from './types.js';

/** A memory location refused under OMC_MEMORY=1 is reported as an error with its reason. */
function isRefusal(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('Memory location refused: ');
}

/** The consent of the items one write stored: approved for automatic prompts, or not, and why the approval store refused. */
export interface WriteConsent {
  approved: boolean;
  approvalError?: string;
}

/**
 * Approves the items a write stored when the remember sign of the session is there. The sign is spent once for all of them, so a second
 * write in the same turn is not approved. Nothing is approved without a sign or without an item. The items are stored already, so a
 * failure of the approval store is returned, not thrown.
 */
export function approveWithSign(root: string, items: readonly Approvable[]): WriteConsent {
  if (items.length === 0) return { approved: false };
  try {
    if (!consumeUserRequest(root, process.env.CLAUDE_CODE_SESSION_ID)) return { approved: false };
    approveEntries(root, items);
    return { approved: true };
  } catch (error) {
    return { approved: false, approvalError: error instanceof Error ? error.message : String(error) };
  }
}

/** The reply line that says whether the stored items are approved, and why they wait or why the approval was not saved. */
function approvedLine(consent: WriteConsent): string {
  if (consent.approved) return '\n- **Approved:** yes';
  if (consent.approvalError === undefined) return '\n- **Approved:** no; it waits for approval';
  return `\n- **Approved:** no; the approval was not saved: ${consent.approvalError}`;
}

/** The notes of a memory, or none when there is no memory or it has no list. */
function notesOf(memory: ProjectMemory | null): CustomNote[] {
  return memory !== null && Array.isArray(memory.customNotes) ? memory.customNotes : [];
}

// ============================================================================
// project_memory_read - Read project memory
// ============================================================================

export const projectMemoryReadTool: ToolDefinition<{
  section: z.ZodOptional<z.ZodEnum<['all', 'techStack', 'build', 'conventions', 'structure', 'notes', 'directives']>>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'project_memory_read',
  description: 'Read the project memory. Can read the full memory or a specific section.',
  schema: {
    section: z.enum(['all', 'techStack', 'build', 'conventions', 'structure', 'notes', 'directives']).optional()
      .describe('Section to read (default: all)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    const { section = 'all', workingDirectory } = args;

    try {
      const root = memoryRootOf(workingDirectory);
      const memory = await loadProjectMemory(root);

      if (!memory) {
        return {
          content: [{
            type: 'text' as const,
            text: `Project memory does not exist.\nExpected path: ${getWorktreeProjectMemoryPath(root)}\n\nRun a session to auto-detect project environment, or use project_memory_write to create manually.`
          }]
        };
      }

      if (section === 'all') {
        return {
          content: [{
            type: 'text' as const,
            text: `## Project Memory\n\nPath: ${getWorktreeProjectMemoryPath(root)}\n\n\`\`\`json\n${JSON.stringify(memory, null, 2)}\n\`\`\``
          }]
        };
      }

      // Return specific section
      const sectionMap: Record<string, keyof ProjectMemory | 'notes' | 'directives'> = {
        techStack: 'techStack',
        build: 'build',
        conventions: 'conventions',
        structure: 'structure',
        notes: 'customNotes',
        directives: 'userDirectives',
      };

      const key = sectionMap[section];
      const data = section === 'directives' ? listDirectives(memory.userDirectives, Date.now())
                 : key === 'notes' ? memory.customNotes
                 : memory[key as keyof ProjectMemory];

      return {
        content: [{
          type: 'text' as const,
          text: `## Project Memory: ${section}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``
        }]
      };
    } catch (error) {
      return {
        isError: isRefusal(error) || undefined,
        content: [{
          type: 'text' as const,
          text: `Error reading project memory: ${error instanceof Error ? error.message : String(error)}`
        }]
      };
    }
  }
};

// ============================================================================
// project_memory_write - Write project memory
// ============================================================================

export const projectMemoryWriteTool: ToolDefinition<{
  memory: z.ZodRecord<z.ZodString, z.ZodUnknown>;
  merge: z.ZodOptional<z.ZodBoolean>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'project_memory_write',
  description: 'Write/update project memory. Can replace entirely or merge with existing memory.',
  schema: {
    memory: z.record(z.string(), z.unknown()).describe('The memory object to write'),
    merge: z.boolean().optional().describe('If true, merge with existing memory (default: false = replace)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    const { merge = false, workingDirectory } = args;
    const memory = maskForStorage(args.memory);

    try {
      const root = memoryRootOf(workingDirectory);

      // Ensure .omc directory exists
      ensureOmcDir('', root);

      let decisions: GuardDecision[] = [];
      let newNotes: CustomNote[] = [];
      await withProjectMemoryLock(root, async () => {
        let finalMemory: ProjectMemory;
        const previous = await loadProjectMemory(root);

        if (merge) {
          const existing = await loadProjectMemory(root);
          if (existing) {
            finalMemory = mergeProjectMemory(existing, memory as Partial<ProjectMemory>);
          } else {
            finalMemory = memory as unknown as ProjectMemory;
          }
        } else {
          finalMemory = memory as unknown as ProjectMemory;
        }

        // The guard judges what the caller wrote, so the required fields the tool fills in are set after the settlement.
        // The wiki the guard judges against is the caller's worktree (a linked worktree keeps its own wiki) without OMC_MEMORY=1;
        // with it both roots are the session root. The notes and directives are the memory root's.
        const wikiRoot = memoryGuardEnabled() ? guardWikiRoot(workingDirectory) : root;
        decisions = await settleChangedMemoryItems(wikiRoot, root, previous, finalMemory, workingDirectory);
        // A note the write adds is a note whose identifier the previous memory did not have: a changed note is a new one.
        const previousNotes = new Set(notesOf(previous).map(note => noteId(note)));
        newNotes = notesOf(finalMemory).filter(note => !previousNotes.has(noteId(note)));
        // Ensure required fields
        if (!finalMemory.version) finalMemory.version = '1.0.0';
        if (!finalMemory.lastScanned) finalMemory.lastScanned = Date.now();
        if (!finalMemory.projectRoot) finalMemory.projectRoot = root;
        await saveProjectMemory(root, finalMemory);
      });

      // With the memory switch the reply names the new notes and whether they are approved. The notes are stored: a failed approval is reported.
      const consent = memorySwitch('memory', process.env) && newNotes.length > 0
        ? approveWithSign(root, newNotes.map(note => approvableOf({ kind: 'note', note })))
        : null;
      return {
        content: [{
          type: 'text' as const,
          text: `Successfully ${merge ? 'merged' : 'wrote'} project memory.\nPath: ${getWorktreeProjectMemoryPath(root)}${decisions.map(guardLine).join('')}${consent === null ? '' : `\n- **New notes:** ${newNotes.length}${approvedLine(consent)}`}`
        }]
      };
    } catch (error) {
      return {
        isError: isRefusal(error) || undefined,
        content: [{
          type: 'text' as const,
          text: `Error writing project memory: ${error instanceof Error ? error.message : String(error)}`
        }]
      };
    }
  }
};

// ============================================================================
// project_memory_add_directive - Add a user directive
// ============================================================================

/** The expiry of a directive as text: an ISO time, or `never` when the directive has no numeric expiry. */
function formatExpiry(expiresAt: number | undefined): string {
  return typeof expiresAt !== 'number' ? 'never' : new Date(expiresAt).toISOString();
}

export const projectMemoryAddDirectiveTool: ToolDefinition<{
  directive: z.ZodString;
  context: z.ZodOptional<z.ZodString>;
  priority: z.ZodOptional<z.ZodEnum<['high', 'normal']>>;
  ttl: z.ZodOptional<z.ZodString>;
  expiresAt: z.ZodOptional<z.ZodNumber>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'project_memory_add_directive',
  description: 'Add a user directive to OMC project memory, for a rule that has an expiry or a priority. Other facts go to memory_save, or to Claude Code auto memory when memory_save is not available. A standing team rule goes to CLAUDE.md, only when the user agrees. If auto memory is off, use CLAUDE.md when the user agrees.',
  schema: {
    directive: z.string().max(500).describe('The directive (e.g., "Always use TypeScript strict mode")'),
    context: z.string().max(500).optional().describe('Additional context for the directive'),
    priority: z.enum(['high', 'normal']).optional().describe('Priority level (default: normal)'),
    ttl: z.string().max(10).optional().describe('Lifetime counted from now: a whole number and s, m, h or d (e.g. "2h"). Cannot be combined with expiresAt'),
    expiresAt: z.number().int().positive().optional().describe('Absolute expiry in epoch milliseconds. Cannot be combined with ttl'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    const { priority = 'normal', ttl, expiresAt, workingDirectory } = args;
    const directive = maskForStorage(args.directive);
    const context = maskForStorage(args.context ?? '');

    try {
      const root = memoryRootOf(workingDirectory);

      const expiry = resolveExpiry(expiresAt, ttl);

      return await withProjectMemoryLock(root, async () => {
        // Ensure memory exists
        const memory = await loadProjectMemory(root);
        if (!memory) {
          return {
            content: [{
              type: 'text' as const,
              text: 'Project memory does not exist. Run a session first to auto-detect project environment.'
            }]
          };
        }

        // addDirective keeps the older of two active directives with the same text: say so instead of reporting a success
        // that ignores the lifetime of this call.
        const existing = activeDirectives(memory.userDirectives ?? [], Date.now())
          .find((d) => d.directive.toLowerCase() === directive.toLowerCase());
        if (existing) {
          return {
            content: [{
              type: 'text' as const,
              text: `The directive is already in project memory, so it was not added again: ${existing.directive}\n\n- **Id:** ${directiveId(existing)}\n- **Expires:** ${formatExpiry(existing.expiresAt)}\n\nThe ttl or expiresAt of this call was not applied. To change the lifetime, remove the directive by its id and add it again.`
            }]
          };
        }

        const newDirective: UserDirective = {
          timestamp: Date.now(),
          directive,
          context,
          source: 'explicit',
          priority,
          expiresAt: expiry,
        };
        const id = directiveId(newDirective);

        memory.userDirectives = addDirective(memory.userDirectives, newDirective);
        // The memory guard keys a directive by its timestamp.
        const guardId = `directive:${newDirective.timestamp}`;
        const stored = findMemoryItem(memory, guardId);
        const wikiRoot = memoryGuardEnabled() ? guardWikiRoot(workingDirectory) : root;
        const decision = stored ? await judgeMemoryWrite(wikiRoot, root, inputOf(stored), memory, guardId, workingDirectory) : null;
        settleMemoryWrite(wikiRoot, memory, guardId, decision);
        await saveProjectMemory(root, memory, { throwOnError: true });

        // With the memory switch the reply names the place and whether the directive is approved. A directive the list dropped is
        // not stored, so it is neither approved nor named.
        const reported = memorySwitch('memory', process.env);
        const kept = (memory.userDirectives ?? []).find((listed) => directiveId(listed) === id);
        const consent = reported && kept !== undefined
          ? approveWithSign(root, [approvableOf({ kind: 'directive', directive: kept })])
          : null;
        const placeText = reported
          ? `\n- **Place:** ${getWorktreeProjectMemoryPath(root)}${consent === null ? '' : approvedLine(consent)}`
          : '';

        return {
          content: [{
            type: 'text' as const,
            text: `Successfully added directive to project memory.\n\n- **Directive:** ${directive}\n- **Id:** ${id}\n- **Expires:** ${formatExpiry(expiry)}\n- **Priority:** ${priority}\n- **Context:** ${context || '(none)'}${guardLine(decision)}${placeText}`
          }]
        };
      });
    } catch (error) {
      return {
        isError: isRefusal(error) || undefined,
        content: [{
          type: 'text' as const,
          text: `Error adding directive: ${error instanceof Error ? error.message : String(error)}`
        }]
      };
    }
  }
};

// ============================================================================
// project_memory_remove_directive - Remove a user directive by id
// ============================================================================

export const projectMemoryRemoveDirectiveTool: ToolDefinition<{
  id: z.ZodString;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'project_memory_remove_directive',
  description: 'Remove a user directive from project memory by the id listed in project_memory_read (section: directives).',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  schema: {
    id: z.string().max(20).describe('Directive id (e.g. dir-1a2b3c4d)'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    const { id, workingDirectory } = args;

    try {
      const root = memoryRootOf(workingDirectory);

      return await withProjectMemoryLock(root, async () => {
        const memory = await loadProjectMemory(root);
        if (!memory) {
          return {
            content: [{
              type: 'text' as const,
              text: 'Project memory does not exist. Run a session first to auto-detect project environment.'
            }]
          };
        }

        memory.userDirectives = removeDirectiveById(memory.userDirectives, id);
        await saveProjectMemory(root, memory, { throwOnError: true });

        return {
          content: [{
            type: 'text' as const,
            text: `Removed directive ${id} from project memory.`
          }]
        };
      });
    } catch (error) {
      return {
        isError: isRefusal(error) || undefined,
        content: [{
          type: 'text' as const,
          text: `Error removing directive: ${error instanceof Error ? error.message : String(error)}`
        }]
      };
    }
  }
};

/**
 * Memory tools of the default registry. projectMemoryRemoveDirectiveTool is not here: it is registered only by the
 * opt-in memory-directives group (see opt-in-tools.ts).
 */
export const memoryTools = [
  projectMemoryReadTool,
  projectMemoryWriteTool,
  projectMemoryAddDirectiveTool,
];
