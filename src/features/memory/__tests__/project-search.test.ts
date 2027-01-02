/**
 * Search of other projects' memory: nothing is opened without consent, consented results are labelled and limited to two, a
 * missing checkout is skipped, a consented index is read without being changed, the mode all keeps only pages with every query word,
 * and without SQLite the pages of a consented project are ranked from their files, a checkout whose memory location is refused
 * is skipped alone, and each page is labelled with whether its owner approved its text. A page changed after indexing is shown with
 * its current text and labelled by that version's approval. A page that vanishes or changes between the two reads of one search is
 * skipped, or shown as the version it was read as. Each test uses its own home and state root.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../../hooks/wiki/history.js';
import { memoryIndexPath, refreshIndex, searchMemoryWiki } from '../../../hooks/wiki/memory-index.js';
import { approvalStorePath, approveEntry } from '../approvals.js';
import { getWikiDir, readAllPages } from '../../../hooks/wiki/storage.js';
import type { WikiPage } from '../../../hooks/wiki/types.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { wikiAddTool } from '../../../tools/wiki-tools.js';
import { mergeMemoryResults } from '../merge-results.js';
import { otherHitKey, searchConsentedProjects } from '../project-search.js';
import { grantProjectConsent, projectRegistryPath, resolveProject, revokeProjectConsent } from '../projects.js';

vi.mock('../../../hooks/wiki/memory-index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/memory-index.js')>();
  return { ...actual, searchMemoryWiki: vi.fn(actual.searchMemoryWiki) };
});

// The test hook runs after each read of the pages of a checkout, before the search reads the page files again.
const readHooks = vi.hoisted(() => ({
  afterRead: null as null | ((checkout: string, pages: WikiPage[]) => void),
}));

vi.mock('../../../hooks/wiki/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/storage.js')>();
  return {
    ...actual,
    readAllPages: vi.fn((checkout: string) => {
      const pages = actual.readAllPages(checkout);
      readHooks.afterRead?.(checkout, pages);
      return pages;
    }),
  };
});

// The checkout named by refused.dir has a refused memory location; every other directory keeps its real location.
const refused = vi.hoisted(() => ({ dir: '' }));

vi.mock('../../../lib/memory-location.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/memory-location.js')>();
  return {
    ...actual,
    resolveMemoryLocation: vi.fn((dir: string, env?: NodeJS.ProcessEnv) => {
      if (dir === refused.dir) return { ok: false as const, reason: 'refused by the test', transient: false };
      return actual.resolveMemoryLocation(dir, env);
    }),
  };
});

const SLOW = 60_000;
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'OMC_MEMORY',
  'OMC_MEMORY_INDEX',
  'OMC_MEMORY_SCOPE',
  'OMC_MEMORY_PROJECT',
  'OMC_EMBED_URL',
  'OMC_STATE_DIR',
  'OMC_TEST_SQLITE_NO_FTS5',
] as const;
const saved: Record<string, string | undefined> = {};
let base = '';
let originalCwd = '';

beforeEach(() => {
  originalCwd = process.cwd();
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-project-search-')));
  mkdirSync(join(base, 'home'));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = join(base, 'home');
  process.env.OMC_HOME = join(base, 'omc');
  process.env.OMC_MEMORY = '1';
  process.env.OMC_MEMORY_INDEX = '1';
  clearWorktreeCache();
  vi.mocked(searchMemoryWiki).mockClear();
  vi.mocked(readAllPages).mockClear();
  readHooks.afterRead = null;
  refused.dir = '';
});

afterEach(() => {
  // Leave the project directory before it is removed: Windows cannot remove the current directory.
  process.chdir(originalCwd);
  readHooks.afterRead = null;
  clearWorktreeCache();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

// Runs fn with dir as the process directory, as memory_save does: wiki_add takes its repository from the process directory, and a
// repository other than it is refused. The previous directory comes back even when fn throws.
async function inDirectory<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  clearWorktreeCache();
  try {
    return await fn();
  } finally {
    process.chdir(previous);
    clearWorktreeCache();
  }
}

// A git project with one wiki page, and its index built on disk. The page write must succeed: a refused write would leave no page.
async function project(name: string, title: string, content: string): Promise<string> {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const outcome = await inDirectory(dir, () => wikiAddTool.handler({ title, content, workingDirectory: dir }));
  expect(outcome.isError).toBeUndefined();
  expect(outcome.content[0]?.text).toMatch(/^Wiki page created: /);
  await refreshIndex(dir);
  return dir;
}

const NOTHING = { group: { scope: 'other-project', entries: [] }, otherProjectsSearched: false, hits: new Map() };

describe('searching consented projects', () => {
  it(
    'opens no index and no page of a project without consent',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const foreign = await project('foreign', 'Foreign rollout', 'Rollout of a foreign client.');
      const indexBefore = readFileSync(memoryIndexPath(foreign));
      vi.mocked(searchMemoryWiki).mockClear();
      vi.mocked(readAllPages).mockClear();

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search).toEqual(NOTHING);
      expect(JSON.stringify(search)).not.toMatch(/foreign|Foreign|client/);
      expect(searchMemoryWiki).not.toHaveBeenCalled();
      expect(readAllPages).not.toHaveBeenCalled();
      expect(readFileSync(memoryIndexPath(foreign)).equals(indexBefore)).toBe(true);
    },
    SLOW,
  );

  it(
    'shows no names and no counts once consent is revoked',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      revokeProjectConsent(alpha);
      vi.mocked(searchMemoryWiki).mockClear();

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search).toEqual(NOTHING);
      expect(searchMemoryWiki).not.toHaveBeenCalled();
    },
    SLOW,
  );

  it(
    'returns at most two consented results and leaves out the current project',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      const beta = await project('beta', 'Beta rollout', 'Beta rollout steps.');
      const gamma = await project('gamma', 'Gamma rollout', 'Gamma rollout steps.');
      for (const dir of [current, alpha, beta, gamma]) grantProjectConsent(dir);

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search.otherProjectsSearched).toBe(true);
      expect(search.group.scope).toBe('other-project');
      expect(search.group.entries).toHaveLength(2);
      const titles = search.group.entries.map((entry) => entry.title);
      expect(titles.every((title) => ['Alpha rollout', 'Beta rollout', 'Gamma rollout'].includes(title))).toBe(true);
      for (const entry of search.group.entries) {
        expect(entry).toMatchObject({ source: 'wiki', branch: null, state: 'active' });
        expect(entry.id).toMatch(/\.md$/);
        expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(['owner', 'agent', 'imported', 'team']).toContain(entry.origin);
      }
    },
    SLOW,
  );

  it(
    'searches the index read-only and leaves the foreign index unchanged',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      const index = memoryIndexPath(alpha);
      const before = readFileSync(index);

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(searchMemoryWiki).toHaveBeenCalledWith(alpha, 'rollout', expect.objectContaining({ readOnly: true, localOnly: true }));
      expect(search.otherProjectsSearched).toBe(true);
      expect(readFileSync(index).equals(before)).toBe(true);
      expect(existsSync(`${index}-journal`)).toBe(false);
    },
    SLOW,
  );

  it(
    'skips a consented folder that no longer exists and searches the others',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const gone = await project('gone', 'Gone rollout', 'Gone rollout steps.');
      const alive = await project('alive', 'Alive rollout', 'Alive rollout steps.');
      grantProjectConsent(gone);
      grantProjectConsent(alive);
      rmSync(gone, { recursive: true, force: true });

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search.otherProjectsSearched).toBe(true);
      expect(search.group.entries.map((entry) => entry.title)).toEqual(['Alive rollout']);
    },
    SLOW,
  );

  it(
    'reports nothing searched when the only consented folder no longer exists',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const gone = await project('gone', 'Gone rollout', 'Gone rollout steps.');
      grantProjectConsent(gone);
      rmSync(gone, { recursive: true, force: true });
      vi.mocked(searchMemoryWiki).mockClear();

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search).toEqual(NOTHING);
      expect(searchMemoryWiki).not.toHaveBeenCalled();
    },
    SLOW,
  );

  it(
    'labels a page of a consented project not-approved until its owner approves the text',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);

      const before = await searchConsentedProjects('rollout', { currentDirectory: current });
      const entry = before.group.entries[0];
      if (entry === undefined) throw new Error('the consented page was not found');
      expect(entry).toMatchObject({ title: 'Alpha rollout', approved: false });

      approveEntry(alpha, entry.id, entry.sha256);
      const after = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(after.group.entries).toEqual([expect.objectContaining({ id: entry.id, approved: true })]);
    },
    SLOW,
  );

  it(
    'labels a page changed after indexing not-approved and shows its current text',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      const before = await searchConsentedProjects('rollout', { currentDirectory: current });
      const entry = before.group.entries[0];
      if (entry === undefined) throw new Error('the consented page was not found');
      approveEntry(alpha, entry.id, entry.sha256);

      // The owner edits the page and the index is not refreshed: the text and the approval must both come from the edited file.
      appendFileSync(join(getWikiDir(alpha), entry.id), '\nEdited after indexing.\n');
      const after = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(after.group.entries).toEqual([expect.objectContaining({ id: entry.id, approved: false })]);
      expect(after.group.entries[0]?.sha256).not.toBe(entry.sha256);
      expect(after.hits.get(otherHitKey(resolveProject(alpha)?.id ?? '', entry.id))?.text).toContain('Edited after indexing.');
    },
    SLOW,
  );

  it(
    'skips a page whose file vanishes between the two reads of its search and keeps the others',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      const added = await inDirectory(alpha, () =>
        wikiAddTool.handler({ title: 'Alpha second rollout', content: 'Second rollout steps.', workingDirectory: alpha }));
      expect(added.isError).toBeUndefined();
      grantProjectConsent(alpha);
      process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
      let vanished = false;
      // Only alpha is consented here, so the one read of pages is alpha's.
      readHooks.afterRead = (_checkout, pages) => {
        const gone = pages.find((page) => page.frontmatter.title === 'Alpha rollout');
        if (gone === undefined) return;
        rmSync(join(getWikiDir(alpha), gone.filename));
        vanished = true;
      };

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(vanished).toBe(true);
      expect(search.otherProjectsSearched).toBe(true);
      expect(search.group.entries.map((entry) => entry.title)).toEqual(['Alpha second rollout']);
    },
    SLOW,
  );

  it(
    'shows a page edited between the two reads of its search as the version it was read as',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      const before = await searchConsentedProjects('rollout', { currentDirectory: current });
      const entry = before.group.entries[0];
      if (entry === undefined) throw new Error('the consented page was not found');
      approveEntry(alpha, entry.id, entry.sha256);
      const file = join(getWikiDir(alpha), entry.id);
      process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';
      let edited = false;
      // Only alpha is consented here, so the one read of pages is alpha's.
      readHooks.afterRead = () => {
        if (edited) return;
        appendFileSync(file, '\nEdited between the reads.\n');
        edited = true;
      };

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(edited).toBe(true);
      const [shown] = search.group.entries;
      expect(shown).toMatchObject({ id: entry.id, approved: false });
      expect(shown?.sha256).toBe(sha256Hex(readFileSync(file)));
      expect(search.hits.get(otherHitKey(resolveProject(alpha)?.id ?? '', entry.id))?.text).toContain('Edited between the reads.');
    },
    SLOW,
  );

  it(
    'labels a page approved when it is ranked from its file without an index',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      const before = await searchConsentedProjects('alpha rollout', { currentDirectory: current });
      const entry = before.group.entries[0];
      if (entry === undefined) throw new Error('the consented page was not found');
      approveEntry(alpha, entry.id, entry.sha256);
      process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';

      const search = await searchConsentedProjects('alpha rollout', { currentDirectory: current });

      expect(search.group.entries).toEqual([expect.objectContaining({ id: entry.id, approved: true })]);
    },
    SLOW,
  );

  it(
    'labels pages not-approved and still searches when the approval store is damaged',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      const before = await searchConsentedProjects('rollout', { currentDirectory: current });
      const entry = before.group.entries[0];
      if (entry === undefined) throw new Error('the consented page was not found');
      approveEntry(alpha, entry.id, entry.sha256);
      writeFileSync(approvalStorePath(), '{ not json', { mode: 0o600 });

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search.group.entries).toEqual([expect.objectContaining({ id: entry.id, approved: false })]);
    },
    SLOW,
  );

  it(
    'gives a result that mergeMemoryResults labels as another project',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      const alphaId = resolveProject(alpha)?.id;
      expect(alphaId).toBeDefined();

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });
      const merged = mergeMemoryResults([{ scope: 'project', entries: [] }, search.group], 10);

      expect(merged.map((result) => [result.scope, result.label, result.title])).toEqual([
        ['other-project', `project:${alphaId}`, 'Alpha rollout'],
      ]);
    },
    SLOW,
  );

  it(
    'ranks the pages of a consented project from their files when no index can be used',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';

      const search = await searchConsentedProjects('alpha rollout', { currentDirectory: current });

      expect(search.otherProjectsSearched).toBe(true);
      expect(search.group.entries.map((entry) => entry.title)).toEqual(['Alpha rollout']);
      const [entry] = search.group.entries;
      expect(search.hits.get(otherHitKey(resolveProject(alpha)?.id ?? '', entry.id))?.text).toContain('Alpha rollout steps.');
    },
    SLOW,
  );

  it(
    'gives the whole text of an indexed page of another project, not the index preview',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const tail = 'Final step: flush the cache.';
      const alpha = await project('alpha', 'Alpha rollout', `Alpha rollout steps. ${'Filler sentence. '.repeat(60)}${tail}`);
      grantProjectConsent(alpha);
      const alphaId = resolveProject(alpha)?.id ?? '';

      const search = await searchConsentedProjects('alpha rollout', { currentDirectory: current });

      const [entry] = search.group.entries;
      expect(entry).toBeDefined();
      expect(search.hits.get(otherHitKey(alphaId, entry.id))?.text).toContain(tail);
    },
    SLOW,
  );

  it(
    'keeps only the pages that hold every query word in mode all',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      const beta = await project('beta', 'Beta rollout', 'Beta rollout steps.');
      grantProjectConsent(alpha);
      grantProjectConsent(beta);

      const search = await searchConsentedProjects('alpha steps', { currentDirectory: current, mode: 'all' });

      expect(search.group.entries.map((entry) => entry.title)).toEqual(['Alpha rollout']);
    },
    SLOW,
  );

  it(
    'skips a consented checkout whose memory location is refused and still searches the others',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const refusedAlpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      const beta = await project('beta', 'Beta rollout', 'Beta rollout steps.');
      grantProjectConsent(refusedAlpha);
      grantProjectConsent(beta);
      refused.dir = refusedAlpha;

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search.otherProjectsSearched).toBe(true);
      expect(search.group.entries.map((entry) => entry.title)).toEqual(['Beta rollout']);
      expect(JSON.stringify(search)).not.toContain('Alpha rollout');
    },
    SLOW,
  );

  it(
    'ranks the pages of the other consented checkout from their files after a refused one',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const refusedAlpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      const beta = await project('beta', 'Beta rollout', 'Beta rollout steps.');
      grantProjectConsent(refusedAlpha);
      grantProjectConsent(beta);
      refused.dir = refusedAlpha;
      process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';

      const search = await searchConsentedProjects('beta rollout', { currentDirectory: current });

      expect(search.otherProjectsSearched).toBe(true);
      expect(search.group.entries.map((entry) => entry.title)).toEqual(['Beta rollout']);
      const [entry] = search.group.entries;
      expect(search.hits.get(otherHitKey(resolveProject(beta)?.id ?? '', entry.id))?.text).toContain('Beta rollout steps.');
    },
    SLOW,
  );

  it(
    'searches nothing when the current directory cannot be identified',
    async () => {
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      vi.mocked(searchMemoryWiki).mockClear();

      const search = await searchConsentedProjects('rollout', { currentDirectory: join(base, 'missing') });

      expect(search).toEqual(NOTHING);
      expect(searchMemoryWiki).not.toHaveBeenCalled();
    },
    SLOW,
  );

  it(
    'searches nothing when the registry is damaged, because damage grants no consent',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      writeFileSync(projectRegistryPath(), '{ not json', { mode: 0o600 });
      vi.mocked(searchMemoryWiki).mockClear();

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search).toEqual(NOTHING);
      expect(searchMemoryWiki).not.toHaveBeenCalled();
    },
    SLOW,
  );

  it(
    'searches nothing for a blank query',
    async () => {
      const current = await project('current', 'Current rollout', 'Rollout of the current project.');
      const alpha = await project('alpha', 'Alpha rollout', 'Alpha rollout steps.');
      grantProjectConsent(alpha);
      vi.mocked(searchMemoryWiki).mockClear();

      const search = await searchConsentedProjects('   ', { currentDirectory: current });

      expect(search).toEqual(NOTHING);
      expect(searchMemoryWiki).not.toHaveBeenCalled();
    },
    SLOW,
  );
});
