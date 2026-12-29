/**
 * Memory guard MCP tools. Registered only with OMC_MEMORY_GUARD=1.
 *
 * memory_conflicts lists the conflicts the write guard flagged and settles one of them.
 */
import { z } from 'zod';
import safeRegex from 'safe-regex';
import { resolveConflict } from '../lib/memory-guard/conflicts.js';
import { openConflicts } from '../lib/memory-guard/open-conflicts.js';
import { addBlacklistEntry, blacklistMatches, readBlacklist, removeBlacklistEntry, validatePattern, } from '../lib/memory-guard/blacklist.js';
import { candidateOf, isWikiId, memoryItemsOf, removeMemoryItem, wikiBody, wikiFilenameOf, wikiIdOf, } from '../lib/memory-guard/items.js';
import { deletePage, readAllPages } from '../hooks/wiki/storage.js';
import { loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from '../hooks/project-memory/storage.js';
import { memoryRootOf } from '../hooks/project-memory/root.js';
import { resolveWikiRoot } from './wiki-root.js';
/** The one open conflict partner of an id. Throws when there is none or more than one. */
function soleOtherSide(root, memoryRoot, id) {
    const partners = openConflicts(root, memoryRoot)
        .filter(conflict => conflict.a === id || conflict.b === id)
        .map(conflict => (conflict.a === id ? conflict.b : conflict.a));
    if (partners.length === 0)
        throw new Error(`no open conflict for ${id}`);
    if (partners.length > 1)
        throw new Error(`${id} has ${partners.length} open conflicts; give other`);
    return partners[0];
}
export const memoryConflictsTool = {
    name: 'memory_conflicts',
    description: 'List the memory conflicts flagged by the write guard, or resolve one. confirm keeps id and replaces the other side (a wiki page is superseded, a note or directive is removed). contract withdraws id and keeps the other side. revise rewrites id with content (a wiki page also needs a title for its replacement). allow keeps both sides for these exact texts.',
    schema: {
        action: z.enum(['list', 'resolve']).describe('list: the open conflicts; resolve: settle one conflict'),
        id: z.string().max(200).optional().describe('resolve: one side, wiki:<slug>, note:<timestamp> or directive:<timestamp>'),
        other: z.string().max(200).optional().describe('resolve: the other side (optional when id has exactly one open conflict)'),
        resolution: z.enum(['revise', 'contract', 'allow', 'confirm']).optional().describe('resolve: how to settle the conflict'),
        title: z.string().max(200).optional().describe('revise of a wiki page: title of the replacement page'),
        content: z.string().max(50_000).optional().describe('revise: the text that replaces the item'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        try {
            const resolved = resolveWikiRoot(args.workingDirectory);
            if (!resolved.ok) {
                return {
                    content: [{ type: 'text', text: `Error with memory conflicts: ${resolved.error.message}` }],
                    isError: true,
                };
            }
            const root = resolved.root;
            const memoryRoot = memoryRootOf(args.workingDirectory);
            if (args.action === 'list') {
                const open = openConflicts(root, memoryRoot);
                if (open.length === 0) {
                    return { content: [{ type: 'text', text: 'No open memory conflicts.' }] };
                }
                const lines = open.map(conflict => `- ${conflict.a} <-> ${conflict.b}`);
                return { content: [{ type: 'text', text: `Open memory conflicts: ${open.length}\n${lines.join('\n')}` }] };
            }
            if (args.id === undefined || args.resolution === undefined) {
                return {
                    content: [{ type: 'text', text: 'Error with memory conflicts: resolve needs id and resolution.' }],
                    isError: true,
                };
            }
            const other = args.other ?? soleOtherSide(root, memoryRoot, args.id);
            const text = await resolveConflict(root, {
                id: args.id,
                other,
                resolution: args.resolution,
                title: args.title,
                content: args.content,
            }, memoryRoot);
            return { content: [{ type: 'text', text }] };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error with memory conflicts: ${error instanceof Error ? error.message : String(error)}`,
                    }],
                isError: true,
            };
        }
    },
};
/** The stored wiki pages and memory items an entry matches, as ids. */
async function matchingItems(root, memoryRoot, entry) {
    const wiki = readAllPages(root)
        .filter(page => blacklistMatches(entry, `${page.frontmatter.title}\n${wikiBody(page.content)}`))
        .map(page => wikiIdOf(page.filename));
    const memory = await loadProjectMemory(memoryRoot);
    const items = memory
        ? memoryItemsOf(memory)
            .filter(({ id, item }) => {
            const candidate = candidateOf(id, item);
            return blacklistMatches(entry, `${candidate.title}\n${candidate.text}`);
        })
            .map(({ id }) => id)
        : [];
    return [...wiki, ...items];
}
/** Delete wiki pages (with their history) and remove notes and directives, by id. */
async function removeItems(root, memoryRoot, ids) {
    for (const id of ids.filter(isWikiId))
        deletePage(root, wikiFilenameOf(id));
    const memoryIds = ids.filter(id => !isWikiId(id));
    if (memoryIds.length === 0)
        return;
    await withProjectMemoryLock(memoryRoot, async () => {
        const memory = await loadProjectMemory(memoryRoot);
        if (!memory)
            return;
        for (const id of memoryIds)
            removeMemoryItem(memory, id);
        await saveProjectMemory(memoryRoot, memory);
    });
}
export const memoryBlacklistTool = {
    name: 'memory_blacklist',
    description: 'Keep patterns out of memory. add refuses every later memory write and restore whose text matches the pattern (substring, case-insensitive; or regex, at most 256 characters and safe-regex clean). sweep: true on add also deletes the stored wiki pages, notes and directives that match. list shows the entries; remove deletes one by id.',
    schema: {
        action: z.enum(['add', 'list', 'remove']).describe('add, list or remove an entry'),
        pattern: z.string().max(1000).optional().describe('add: the text or regex to refuse'),
        kind: z.enum(['substring', 'regex']).optional().describe('add: how pattern matches (default: substring)'),
        reason: z.string().max(500).optional().describe('add: why the text is refused'),
        id: z.string().max(40).optional().describe('remove: the entry id, bl-<8 hex digits>'),
        sweep: z.boolean().optional().describe('add: also delete the stored items that match'),
        workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
    },
    handler: async (args) => {
        try {
            // The wiki root of the call, resolved as the wiki tools resolve it: a directory of another repository is refused,
            // never read in its place. The blacklist file is shared by the worktrees of the repository (blacklistPath).
            const resolved = resolveWikiRoot(args.workingDirectory);
            if (!resolved.ok)
                throw resolved.error;
            const root = resolved.root;
            if (args.action === 'list') {
                const entries = readBlacklist(root);
                if (entries.length === 0)
                    return { content: [{ type: 'text', text: 'No blacklist entries.' }] };
                const lines = entries.map(entry => `- ${entry.id} ${entry.kind} ${JSON.stringify(entry.pattern)}${entry.reason ? ` (${entry.reason})` : ''}`);
                return { content: [{ type: 'text', text: lines.join('\n') }] };
            }
            if (args.action === 'remove') {
                if (args.id === undefined)
                    throw new Error('remove needs id');
                const removed = removeBlacklistEntry(root, args.id);
                return {
                    content: [{ type: 'text', text: removed ? `Removed ${args.id}.` : `No blacklist entry ${args.id}.` }],
                    isError: removed ? undefined : true,
                };
            }
            if (args.pattern === undefined)
                throw new Error('add needs pattern');
            const kind = args.kind ?? 'substring';
            if (kind === 'regex')
                assertSafeRegex(args.pattern);
            const entry = addBlacklistEntry(root, {
                pattern: args.pattern,
                kind,
                reason: args.reason ?? '',
            });
            let text = `Added blacklist entry ${entry.id} (${entry.kind}): ${JSON.stringify(entry.pattern)}`;
            if (args.sweep) {
                // The entry is stored before the sweep: a failed sweep is reported as such, and the entry stays.
                try {
                    const memoryRoot = memoryRootOf(args.workingDirectory);
                    const ids = await matchingItems(root, memoryRoot, entry);
                    await removeItems(root, memoryRoot, ids);
                    text += ids.length > 0 ? `\nSwept ${ids.length} stored items: ${ids.join(', ')}` : '\nSwept 0 stored items.';
                }
                catch (error) {
                    return {
                        content: [{
                                type: 'text',
                                text: `${text}\nEntry ${entry.id} is stored, but the sweep failed: ${error instanceof Error ? error.message : String(error)}`,
                            }],
                        isError: true,
                    };
                }
            }
            return { content: [{ type: 'text', text }] };
        }
        catch (error) {
            return {
                content: [{
                        type: 'text',
                        text: `Error with memory blacklist: ${error instanceof Error ? error.message : String(error)}`,
                    }],
                isError: true,
            };
        }
    },
};
/**
 * Throws when a regex pattern is invalid or can take exponential time. safe-regex runs here, when an entry is added: the bundled
 * server has the package, and the hook and the write checks never load it.
 */
function assertSafeRegex(pattern) {
    validatePattern(pattern, 'regex');
    if (!safeRegex(new RegExp(pattern, 'i'))) {
        throw new Error('regex pattern is unsafe: nested repetition can run in exponential time');
    }
}
/** The memory guard tools, for the server surface when OMC_MEMORY_GUARD=1. */
export const memoryGuardTools = [memoryConflictsTool, memoryBlacklistTool];
