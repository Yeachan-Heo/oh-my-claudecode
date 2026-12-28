/**
 * Project Memory MCP Tools
 *
 * Provides tools for reading and writing project memory.
 */
import { z } from 'zod';
import { getWorktreeProjectMemoryPath, ensureOmcDir, } from '../lib/worktree-paths.js';
import { loadProjectMemory, saveProjectMemory, withProjectMemoryLock, addDirective, } from '../hooks/project-memory/index.js';
import { guardLine, judgeMemoryWrite, settleChangedMemoryItems, settleMemoryWrite, } from '../lib/memory-guard/guard.js';
import { findMemoryItem, inputOf } from '../lib/memory-guard/items.js';
import { memoryRootOf } from '../hooks/project-memory/root.js';
import { memoryGuardEnabled } from '../lib/memory-guard/config.js';
import { activeDirectives, directiveId, listDirectives, removeDirectiveById, resolveExpiry, } from '../hooks/project-memory/directive-lifecycle.js';
import { mergeProjectMemory } from '../lib/project-memory-merge.js';
import { guardWikiRoot } from './wiki-root.js';
// ============================================================================
// project_memory_read - Read project memory
// ============================================================================
export const projectMemoryReadTool = {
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
                            type: 'text',
                            text: `Project memory does not exist.\nExpected path: ${getWorktreeProjectMemoryPath(root)}\n\nRun a session to auto-detect project environment, or use project_memory_write to create manually.`
                        }]
                };
            }
            if (section === 'all') {
                return {
                    content: [{
                            type: 'text',
                            text: `## Project Memory\n\nPath: ${getWorktreeProjectMemoryPath(root)}\n\n\`\`\`json\n${JSON.stringify(memory, null, 2)}\n\`\`\``
                        }]
                };
            }
            // Return specific section
            const sectionMap = {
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
                    : memory[key];
            return {
                content: [{
                        type: 'text',
                        text: `## Project Memory: ${section}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``
                    }]
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error reading project memory: ${error instanceof Error ? error.message : String(error)}`
                    }]
            };
        }
    }
};
// ============================================================================
// project_memory_write - Write project memory
// ============================================================================
export const projectMemoryWriteTool = {
    name: 'project_memory_write',
    description: 'Write/update project memory. Can replace entirely or merge with existing memory.',
    schema: {
        memory: z.record(z.string(), z.unknown()).describe('The memory object to write'),
        merge: z.boolean().optional().describe('If true, merge with existing memory (default: false = replace)'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        const { memory, merge = false, workingDirectory } = args;
        try {
            const root = memoryRootOf(workingDirectory);
            // Ensure .omc directory exists
            ensureOmcDir('', root);
            let decisions = [];
            await withProjectMemoryLock(root, async () => {
                let finalMemory;
                const previous = await loadProjectMemory(root);
                if (merge) {
                    const existing = await loadProjectMemory(root);
                    if (existing) {
                        finalMemory = mergeProjectMemory(existing, memory);
                    }
                    else {
                        finalMemory = memory;
                    }
                }
                else {
                    finalMemory = memory;
                }
                // The guard judges what the caller wrote, so the required fields the tool fills in are set after the settlement.
                // The wiki the guard judges against is the caller's worktree (a linked worktree keeps its own wiki); the notes and directives are the memory root's.
                const wikiRoot = memoryGuardEnabled() ? guardWikiRoot(workingDirectory) : root;
                decisions = await settleChangedMemoryItems(wikiRoot, root, previous, finalMemory);
                // Ensure required fields
                if (!finalMemory.version)
                    finalMemory.version = '1.0.0';
                if (!finalMemory.lastScanned)
                    finalMemory.lastScanned = Date.now();
                if (!finalMemory.projectRoot)
                    finalMemory.projectRoot = root;
                await saveProjectMemory(root, finalMemory);
            });
            return {
                content: [{
                        type: 'text',
                        text: `Successfully ${merge ? 'merged' : 'wrote'} project memory.\nPath: ${getWorktreeProjectMemoryPath(root)}${decisions.map(guardLine).join('')}`
                    }]
            };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error writing project memory: ${error instanceof Error ? error.message : String(error)}`
                    }]
            };
        }
    }
};
// ============================================================================
// project_memory_add_note - Add a custom note
// ============================================================================
export const projectMemoryAddNoteTool = {
    name: 'project_memory_add_note',
    description: 'Add a custom note to project memory. Notes are categorized and persisted across sessions.',
    schema: {
        category: z.string().max(50).describe('Note category (e.g., "build", "test", "deploy", "env", "architecture")'),
        content: z.string().max(1000).describe('Note content'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        const { category, content, workingDirectory } = args;
        try {
            const root = memoryRootOf(workingDirectory);
            return await withProjectMemoryLock(root, async () => {
                // Ensure memory exists
                const memory = await loadProjectMemory(root);
                if (!memory) {
                    return {
                        content: [{
                                type: 'text',
                                text: 'Project memory does not exist. Run a session first to auto-detect project environment.'
                            }]
                    };
                }
                const note = { timestamp: Date.now(), source: 'manual', category, content };
                memory.customNotes = Array.isArray(memory.customNotes) ? memory.customNotes : [];
                memory.customNotes.push(note);
                // Limit to 20 entries, as addCustomNote does
                if (memory.customNotes.length > 20) {
                    memory.customNotes = memory.customNotes.slice(-20);
                }
                const id = `note:${note.timestamp}`;
                const wikiRoot = memoryGuardEnabled() ? guardWikiRoot(workingDirectory) : root;
                const decision = await judgeMemoryWrite(wikiRoot, root, inputOf(note), memory, id);
                settleMemoryWrite(wikiRoot, memory, id, decision);
                await saveProjectMemory(root, memory);
                return {
                    content: [{
                            type: 'text',
                            text: `Successfully added note to project memory.\n\n- **Category:** ${category}\n- **Content:** ${content}${guardLine(decision)}`
                        }]
                };
            });
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error adding note: ${error instanceof Error ? error.message : String(error)}`
                    }]
            };
        }
    }
};
// ============================================================================
// project_memory_add_directive - Add a user directive
// ============================================================================
/** The expiry of a directive as text: an ISO time, or `never` when the directive has no numeric expiry. */
function formatExpiry(expiresAt) {
    return typeof expiresAt !== 'number' ? 'never' : new Date(expiresAt).toISOString();
}
export const projectMemoryAddDirectiveTool = {
    name: 'project_memory_add_directive',
    description: 'Add a user directive to project memory. Directives are instructions that persist across sessions and survive compaction.',
    schema: {
        directive: z.string().max(500).describe('The directive (e.g., "Always use TypeScript strict mode")'),
        context: z.string().max(500).optional().describe('Additional context for the directive'),
        priority: z.enum(['high', 'normal']).optional().describe('Priority level (default: normal)'),
        ttl: z.string().max(10).optional().describe('Lifetime counted from now: a whole number and s, m, h or d (e.g. "2h"). Cannot be combined with expiresAt'),
        expiresAt: z.number().int().positive().optional().describe('Absolute expiry in epoch milliseconds. Cannot be combined with ttl'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        const { directive, context = '', priority = 'normal', ttl, expiresAt, workingDirectory } = args;
        try {
            const root = memoryRootOf(workingDirectory);
            const expiry = resolveExpiry(expiresAt, ttl);
            return await withProjectMemoryLock(root, async () => {
                // Ensure memory exists
                const memory = await loadProjectMemory(root);
                if (!memory) {
                    return {
                        content: [{
                                type: 'text',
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
                                type: 'text',
                                text: `The directive is already in project memory, so it was not added again: ${existing.directive}\n\n- **Id:** ${directiveId(existing)}\n- **Expires:** ${formatExpiry(existing.expiresAt)}\n\nThe ttl or expiresAt of this call was not applied. To change the lifetime, remove the directive by its id and add it again.`
                            }]
                    };
                }
                const newDirective = {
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
                const decision = stored ? await judgeMemoryWrite(wikiRoot, root, inputOf(stored), memory, guardId) : null;
                settleMemoryWrite(wikiRoot, memory, guardId, decision);
                await saveProjectMemory(root, memory, { throwOnError: true });
                return {
                    content: [{
                            type: 'text',
                            text: `Successfully added directive to project memory.\n\n- **Directive:** ${directive}\n- **Id:** ${id}\n- **Expires:** ${formatExpiry(expiry)}\n- **Priority:** ${priority}\n- **Context:** ${context || '(none)'}${guardLine(decision)}`
                        }]
                };
            });
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error adding directive: ${error instanceof Error ? error.message : String(error)}`
                    }]
            };
        }
    }
};
// ============================================================================
// project_memory_remove_directive - Remove a user directive by id
// ============================================================================
export const projectMemoryRemoveDirectiveTool = {
    name: 'project_memory_remove_directive',
    description: 'Remove a user directive from project memory by the id listed in project_memory_read (section: directives).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    schema: {
        id: z.string().max(20).describe('Directive id (e.g. dir-1a2b3c4d)'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        const { id, workingDirectory } = args;
        try {
            const root = memoryRootOf(workingDirectory);
            return await withProjectMemoryLock(root, async () => {
                const memory = await loadProjectMemory(root);
                if (!memory) {
                    return {
                        content: [{
                                type: 'text',
                                text: 'Project memory does not exist. Run a session first to auto-detect project environment.'
                            }]
                    };
                }
                memory.userDirectives = removeDirectiveById(memory.userDirectives, id);
                await saveProjectMemory(root, memory, { throwOnError: true });
                return {
                    content: [{
                            type: 'text',
                            text: `Removed directive ${id} from project memory.`
                        }]
                };
            });
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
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
    projectMemoryAddNoteTool,
    projectMemoryAddDirectiveTool,
];
