/**
 * Wiki Session Hooks
 *
 * SessionStart: load wiki context, inject relevant pages, lazy index rebuild,
 *   feed project-memory into wiki environment.md
 * PreCompact: inject wiki summary for compaction survival
 */
import { existsSync, readFileSync } from 'fs';
import { getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';
import { resolveAnchoredProjectMemoryRoot } from '../project-memory/root.js';
import { getWikiDir, readIndex, readPage, readAllPages, listPages, withWikiLock, writeEnvironmentUnsafe, updateIndexUnsafe, } from './storage.js';
import { WIKI_SCHEMA_VERSION } from './types.js';
import { memoryGuardEnabled } from '../../lib/memory-guard/config.js';
import { openConflicts } from '../../lib/memory-guard/open-conflicts.js';
import { recallMode } from '../memory-recall/gate.js';
import { capLabelIndex } from '../memory-recall/format.js';
/**
 * SessionStart hook: inject wiki context into session.
 *
 * 1. Read wiki index, rebuild if stale
 * 2. Feed project-memory into environment.md if newer
 * 3. Return context summary for injection
 */
export function onSessionStart(data) {
    try {
        const root = resolveAnchoredProjectMemoryRoot(data.cwd || process.cwd());
        const wikiDir = getWikiDir(root);
        // Open conflicts cover project memory notes and directives too, so the notice does not depend on the wiki pages.
        const conflicts = memoryGuardEnabled() ? openConflicts(root).length : 0;
        const conflictNotice = conflicts > 0 ? [`[Memory: ${conflicts} conflict${conflicts === 1 ? '' : 's'} waiting for review]`] : [];
        if (!existsSync(wikiDir)) {
            // No wiki yet, nothing to inject, but the conflict notice still applies.
            return conflictNotice.length > 0 ? { additionalContext: conflictNotice.join('\n') } : {};
        }
        // Lazy index rebuild
        const pages = listPages(root);
        if (pages.length > 0) {
            const indexContent = readIndex(root);
            if (!indexContent) {
                // Index missing — rebuild
                withWikiLock(root, () => { updateIndexUnsafe(root); });
            }
        }
        // Feed project-memory into wiki
        feedProjectMemory(root);
        // Build context summary
        const index = readIndex(root);
        if (!index || pages.length === 0) {
            return conflictNotice.length > 0 ? { additionalContext: conflictNotice.join('\n') } : {};
        }
        const summary = [
            `[LLM Wiki: ${pages.length} pages at .omc/wiki/]`,
            ...conflictNotice,
            '',
            'Use wiki_query to search, wiki_list to browse, wiki_read to view pages.',
            '',
            // First 30 lines of index; with the recall hook on, also at most 4000 characters
            recallMode() === 'off' ? index.split('\n').slice(0, 30).join('\n') : capLabelIndex(index.split('\n').slice(0, 30).join('\n')),
        ].join('\n');
        return { additionalContext: summary };
    }
    catch {
        return {};
    }
}
/**
 * PreCompact hook: inject wiki summary for compaction survival.
 */
export function onPreCompact(data) {
    try {
        const root = resolveAnchoredProjectMemoryRoot(data.cwd || process.cwd());
        const pages = listPages(root);
        if (pages.length === 0)
            return {};
        const allPages = readAllPages(root);
        const categories = [...new Set(allPages.map(p => p.frontmatter.category))];
        const latestUpdate = allPages
            .map(p => p.frontmatter.updated)
            .sort()
            .reverse()[0] || 'unknown';
        return {
            additionalContext: `[Wiki: ${pages.length} pages | categories: ${categories.join(', ')} | last updated: ${latestUpdate}]`,
        };
    }
    catch {
        return {};
    }
}
/**
 * Feed project-memory auto-detected facts into wiki environment.md.
 * Only updates if project-memory is newer than existing environment.md.
 */
function feedProjectMemory(root) {
    try {
        const pmPath = getWorktreeProjectMemoryPath(resolveAnchoredProjectMemoryRoot(root));
        if (!existsSync(pmPath))
            return;
        const pm = JSON.parse(readFileSync(pmPath, 'utf-8'));
        if (!pm.lastScanned)
            return;
        const envSlug = 'environment.md';
        const existing = readPage(root, envSlug);
        // Skip if environment.md exists and is newer than project-memory
        if (existing) {
            const existingTime = new Date(existing.frontmatter.updated).getTime();
            const pmTime = new Date(pm.lastScanned).getTime();
            if (existingTime >= pmTime)
                return;
        }
        // Build environment content from project-memory
        const lines = ['\n# Project Environment\n'];
        if (pm.techStack) {
            const ts = pm.techStack;
            if (ts.languages?.length) {
                const names = ts.languages
                    .map((l) => (typeof l === 'string' ? l : l?.name))
                    .filter(Boolean)
                    .join(', ');
                if (names)
                    lines.push(`**Languages:** ${names}`);
            }
            if (ts.frameworks?.length) {
                const names = ts.frameworks
                    .map((f) => (typeof f === 'string' ? f : f?.name))
                    .filter(Boolean)
                    .join(', ');
                if (names)
                    lines.push(`**Frameworks:** ${names}`);
            }
            if (ts.packageManager)
                lines.push(`**Package Manager:** ${ts.packageManager}`);
            if (ts.runtime)
                lines.push(`**Runtime:** ${ts.runtime}`);
            lines.push('');
        }
        if (pm.build) {
            lines.push('## Build Commands');
            for (const [key, val] of Object.entries(pm.build)) {
                if (val)
                    lines.push(`- **${key}:** \`${val}\``);
            }
            lines.push('');
        }
        const now = new Date().toISOString();
        withWikiLock(root, () => {
            writeEnvironmentUnsafe(root, {
                filename: envSlug,
                frontmatter: {
                    title: 'Project Environment',
                    tags: ['environment', 'auto-detected'],
                    created: existing?.frontmatter.created || now,
                    updated: now,
                    sources: ['project-memory-auto-detect'],
                    links: [],
                    category: 'environment',
                    confidence: 'high',
                    schemaVersion: WIKI_SCHEMA_VERSION,
                },
                content: lines.join('\n'),
            });
            updateIndexUnsafe(root);
        });
    }
    catch {
        // Silently fail — project-memory feeding is best-effort
    }
}
