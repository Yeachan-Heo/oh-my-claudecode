/**
 * Wiki Session Hooks
 *
 * SessionStart: load wiki context, inject relevant pages, lazy index rebuild,
 *   feed project-memory into wiki environment.md
 * PreCompact: inject wiki summary for compaction survival
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';

import { getGitTopLevel, getOmcRoot, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { resolveSessionMemoryRoot } from '../project-memory/root.js';
import {
  getWikiDir,
  isPageFilename,
  readIndex,
  readPage,
  readAllPages,
  listPages,
  withWikiLock,
  writeEnvironmentUnsafe,
  updateIndexUnsafe,
} from './storage.js';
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
export function onSessionStart(data: { cwd?: string }): { additionalContext?: string } {
  try {
    const session = resolveSessionMemoryRoot(data.cwd || process.cwd());
    if (!session.ok) return {};
    const root = session.root;
    const wikiDir = getWikiDir(root);

    // Open conflicts cover project memory notes and directives too, so the notice does not depend on the wiki pages.
    // The memory root is the session root: openConflicts would otherwise re-anchor it, and under OMC_MEMORY=1 that is another directory.
    const conflicts = memoryGuardEnabled() ? openConflicts(root, root).length : 0;
    const conflictNotice = conflicts > 0 ? [`[Memory: ${conflicts} conflict${conflicts === 1 ? '' : 's'} waiting for review]`] : [];
    const notices = [
      ...conflictNotice,
      ...sharedLegacyNotice(root, session.sharedLegacy),
      ...worktreeLegacyNotice(root, data.cwd || process.cwd()),
    ];
    if (!existsSync(wikiDir)) {
      // No wiki yet, nothing to inject, but the notices still apply.
      return notices.length > 0 ? { additionalContext: notices.join('\n') } : {};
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
      return notices.length > 0 ? { additionalContext: notices.join('\n') } : {};
    }

    // Under OMC_MEMORY=1 the memory context of the session start lists the approved pages, so the index titles are not shown here.
    const indexLines = memorySwitch('memory', process.env)
      ? []
      : [
        '',
        // First 30 lines of index; with the recall hook on, also at most 4000 characters
        recallMode() === 'off' ? index.split('\n').slice(0, 30).join('\n') : capLabelIndex(index.split('\n').slice(0, 30).join('\n')),
      ];
    const summary = [
      `[LLM Wiki: ${pages.length} pages at .omc/wiki/]`,
      ...notices,
      '',
      'Use wiki_query to search, wiki_list to browse, wiki_read to view pages.',
      ...indexLines,
    ].join('\n');

    return { additionalContext: summary };
  } catch {
    return {};
  }
}

/**
 * PreCompact hook: inject wiki summary for compaction survival.
 */
export function onPreCompact(data: { cwd?: string }): { additionalContext?: string } {
  try {
    const session = resolveSessionMemoryRoot(data.cwd || process.cwd());
    if (!session.ok) return {};
    const root = session.root;
    const pages = listPages(root);

    if (pages.length === 0) return {};

    const allPages = readAllPages(root);
    const categories = [...new Set(allPages.map(p => p.frontmatter.category))];
    const latestUpdate = allPages
      .map(p => p.frontmatter.updated)
      .sort()
      .reverse()[0] || 'unknown';

    return {
      additionalContext: `[Wiki: ${pages.length} pages | categories: ${categories.join(', ')} | last updated: ${latestUpdate}]`,
    };
  } catch {
    return {};
  }
}

/** The wiki directory name in a .omc directory, as storage.ts writes it. */
const LEGACY_WIKI_DIR = 'wiki';
/** The notepad and the project memory file in a .omc directory, as their writers name them. */
const LEGACY_NOTEPAD_FILE = 'notepad.md';
const LEGACY_PROJECT_MEMORY_FILE = 'project-memory.json';
/** Markers of the legacy notices already shown, one per project and source directory. */
const LEGACY_NOTICE_DIR = 'legacy-wiki-notices';

/**
 * Returns `text` once for `key`: a marker in `source` records it, so a later session start stays silent. Nothing is moved or
 * copied. A marker that cannot be written leaves the session start unchanged.
 */
function noticeOnce(source: string, key: string, text: string): string[] {
  try {
    const marker = join(source, LEGACY_NOTICE_DIR, createHash('sha256').update(key).digest('hex').slice(0, 16));
    if (existsSync(marker)) return [];
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, key);
    return [text];
  } catch {
    return [];
  }
}

/** Whether a wiki directory holds at least one page. A directory that cannot be read holds none. */
function holdsPages(wikiDir: string): boolean {
  try {
    return existsSync(wikiDir) && readdirSync(wikiDir).some(isPageFilename);
  } catch {
    return false;
  }
}

/**
 * One line for a project outside git whose wiki pages from before OMC_MEMORY are still in the shared ~/.omc/wiki. The notice
 * is shown once per project. Nothing is moved or copied.
 */
function sharedLegacyNotice(root: string, sharedLegacy: string | null): string[] {
  if (sharedLegacy === null) return [];
  const gitRoot = getGitTopLevel(root);
  if (gitRoot !== null && resolve(gitRoot) === resolve(root)) return [];
  const legacyWiki = join(sharedLegacy, LEGACY_WIKI_DIR);
  if (!holdsPages(legacyWiki)) return [];
  return noticeOnce(
    sharedLegacy,
    root,
    `[Wiki: pages from before OMC_MEMORY are in ${legacyWiki}; this project does not read them. Nothing was moved.]`,
  );
}

/**
 * One line for a checkout whose .omc still holds wiki pages, a notepad or project memory from before OMC_MEMORY=1: the .omc that
 * the checkout used without the switch (getOmcRoot, which a submodule of a linked worktree climbs out of) is not the .omc the
 * session reads. The session reads the memory of its repository, so the line names those files and nothing is moved. The
 * notice is shown once per .omc and memory root.
 */
function worktreeLegacyNotice(root: string, cwd: string): string[] {
  if (!memorySwitch('memory', process.env)) return [];
  const checkout = getGitTopLevel(cwd);
  if (checkout === null) return [];
  const omcDir = getOmcRoot(checkout);
  if (canonicalDir(omcDir) === canonicalDir(memoryStateRoot(cwd))) return [];
  const held = holdsPages(join(omcDir, LEGACY_WIKI_DIR))
    || existsSync(join(omcDir, LEGACY_NOTEPAD_FILE))
    || existsSync(join(omcDir, LEGACY_PROJECT_MEMORY_FILE));
  if (!held) return [];
  return noticeOnce(
    omcDir,
    root,
    `[Memory: ${omcDir} holds wiki pages, a notepad or project memory from before OMC_MEMORY; this session reads the memory of ${root}. Nothing was moved.]`,
  );
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}

/**
 * Feed project-memory auto-detected facts into wiki environment.md.
 * Only updates if project-memory is newer than existing environment.md.
 */
function feedProjectMemory(root: string): void {
  try {
    // root is the session memory root (resolveSessionMemoryRoot), the same root project_memory_* writes to.
    const pmPath = getWorktreeProjectMemoryPath(root);
    if (!existsSync(pmPath)) return;

    const pm = JSON.parse(readFileSync(pmPath, 'utf-8'));
    if (!pm.lastScanned) return;

    const envSlug = 'environment.md';
    const existing = readPage(root, envSlug);

    // Skip if environment.md exists and is newer than project-memory
    if (existing) {
      const existingTime = new Date(existing.frontmatter.updated).getTime();
      const pmTime = new Date(pm.lastScanned).getTime();
      if (existingTime >= pmTime) return;
    }

    // Build environment content from project-memory
    const lines: string[] = ['\n# Project Environment\n'];

    if (pm.techStack) {
      const ts = pm.techStack;
      if (ts.languages?.length) {
        const names = ts.languages
          .map((l: any) => (typeof l === 'string' ? l : l?.name))
          .filter(Boolean)
          .join(', ');
        if (names) lines.push(`**Languages:** ${names}`);
      }
      if (ts.frameworks?.length) {
        const names = ts.frameworks
          .map((f: any) => (typeof f === 'string' ? f : f?.name))
          .filter(Boolean)
          .join(', ');
        if (names) lines.push(`**Frameworks:** ${names}`);
      }
      if (ts.packageManager) lines.push(`**Package Manager:** ${ts.packageManager}`);
      if (ts.runtime) lines.push(`**Runtime:** ${ts.runtime}`);
      lines.push('');
    }

    if (pm.build) {
      lines.push('## Build Commands');
      for (const [key, val] of Object.entries(pm.build)) {
        if (val) lines.push(`- **${key}:** \`${val}\``);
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
  } catch {
    // Silently fail — project-memory feeding is best-effort
  }
}
