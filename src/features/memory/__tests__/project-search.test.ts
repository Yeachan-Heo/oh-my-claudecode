/**
 * Search of other projects' memory: nothing is opened without consent, consented results are labelled and limited to two, a
 * missing checkout is skipped, a consented index is read without being changed, the mode all keeps only pages with every query word,
 * and without SQLite the pages of a consented project are ranked from their files, and a checkout whose memory location is refused
 * is skipped alone. Each test uses its own home and state root.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryIndexPath, refreshIndex, searchMemoryWiki } from '../../../hooks/wiki/memory-index.js';
import { readPageFile } from '../../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { wikiAddTool } from '../../../tools/wiki-tools.js';
import { mergeMemoryResults } from '../merge-results.js';
import { otherHitKey, searchConsentedProjects } from '../project-search.js';
import { grantProjectConsent, projectRegistryPath, resolveProject, revokeProjectConsent } from '../projects.js';

vi.mock('../../../hooks/wiki/memory-index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/memory-index.js')>();
  return { ...actual, searchMemoryWiki: vi.fn(actual.searchMemoryWiki) };
});

vi.mock('../../../hooks/wiki/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/storage.js')>();
  return { ...actual, readPageFile: vi.fn(actual.readPageFile) };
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
  vi.mocked(readPageFile).mockClear();
  refused.dir = '';
});

afterEach(() => {
  // Leave the project directory before it is removed: Windows cannot remove the current directory.
  process.chdir(originalCwd);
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
      vi.mocked(readPageFile).mockClear();

      const search = await searchConsentedProjects('rollout', { currentDirectory: current });

      expect(search).toEqual(NOTHING);
      expect(JSON.stringify(search)).not.toMatch(/foreign|Foreign|client/);
      expect(searchMemoryWiki).not.toHaveBeenCalled();
      expect(readPageFile).not.toHaveBeenCalled();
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
