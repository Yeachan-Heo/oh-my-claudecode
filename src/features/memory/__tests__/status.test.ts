import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Of } from '../../../hooks/memory-recall/candidates.js';
import { refreshIndex, memoryIndexPath } from '../../../hooks/wiki/memory-index.js';
import { WIKI_SCHEMA_VERSION } from '../../../hooks/wiki/types.js';
import { writePage, type WikiRoot } from '../../../hooks/wiki/storage.js';
import { memoryEgress } from '../../../lib/external-policy.js';
import { getProjectOmcDir } from '../../../lib/worktree-paths.js';
import { approvalStorePath, approveEntry, approveGlobalEntry } from '../approvals.js';
import { readEntry } from '../entries.js';
import { globalWikiOf } from '../global.js';
import { listProjects, projectRegistryPath, projectStorageKey, resolveProject } from '../projects.js';
import { memoryStatus, type MemoryStatus } from '../status.js';

// The variables the helpers read from the process environment. Each test starts without them and gets the old values back.
const SAVED_KEYS = [
  'HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_STATE_DIR', 'OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_TEST_SQLITE_NO_FTS5',
  'CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR',
] as const;
const SUMMARY = 'Deploy on Fridays only.';
const OTHER_SUMMARY = 'Use pnpm in this repository.';

// Every switch and runtime marker the status reads, passed as `env`. Tests start from this and change one thing.
const FULL_ENV: NodeJS.ProcessEnv = {
  OMC_MEMORY: '1',
  OMC_MEMORY_INDEX: '1',
  CLAUDE_PLUGIN_ROOT: '/plugin',
  CLAUDE_CODE_SESSION_ID: 'session-1',
};

let base = '';
let home = '';
let root = '';
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-memory-status-')));
  home = join(base, 'home');
  mkdirSync(home);
  for (const key of SAVED_KEYS) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc');
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_MEMORY;
  delete process.env.OMC_MEMORY_INDEX;
  delete process.env.OMC_TEST_SQLITE_NO_FTS5;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.OMC_CLAUDE_CONFIG_DIR;
  root = join(base, 'project');
  mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  root = realpathSync.native(root);
});

afterEach(() => {
  for (const key of SAVED_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

function page(filename: string, recall: boolean, summary: string): void {
  pageIn(root, filename, recall, summary);
}

/** A page of the global library, which every project reads. */
function libraryPage(filename: string, recall: boolean, summary: string): void {
  pageIn(globalWikiOf(root), filename, recall, summary);
}

function pageIn(wiki: WikiRoot, filename: string, recall: boolean, summary: string): void {
  writePage(wiki, {
    filename,
    frontmatter: {
      title: filename.replace(/\.md$/, ''),
      tags: [],
      created: '2026-01-02T00:00:00.000Z',
      updated: '2026-01-02T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'reference',
      confidence: 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
      recall,
      recall_summary: summary,
    },
    content: '\nBody of the page.\n',
  });
}

/** Approves a page as memory_save and `omc memory approve` do: with the sha256 of the whole file. */
function approvePage(filename: string): void {
  const entry = readEntry(root, filename);
  if (entry === null) throw new Error(`no entry ${filename}`);
  approveEntry(root, filename, entry.sha256);
}

/** Approves a page of the global library the same way, in the approvals of this computer. */
function approveLibraryPage(filename: string): void {
  const entry = readEntry(globalWikiOf(root), filename);
  if (entry === null) throw new Error(`no library entry ${filename}`);
  approveGlobalEntry(filename, entry.sha256);
}

function gapIds(status: MemoryStatus): string[] {
  return status.gaps.map((gap) => gap.id);
}

/** Every path under the base directory, relative to it, in a stable order. */
function listTree(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      out.push(relative(base, path));
      if (statSync(path).isDirectory()) walk(path);
    }
  };
  walk(base);
  return out;
}

describe('memoryStatus', () => {
  it('reports no gap when the switches, the runtime markers, the index and the approvals are all in place', async () => {
    page('deploy.md', true, SUMMARY);
    approvePage('deploy.md');
    await refreshIndex(root, memoryEgress(root, root));

    const status = memoryStatus(root, FULL_ENV);

    expect(status.gaps).toEqual([]);
    expect(status.indexPresent).toBe(true);
    expect(status.counts.waitingForConsent).toEqual([]);
    expect(status.counts.wikiPages).toBe(1);
  });

  it('without SQLite, names the index and search commands and the empty automatic recall as the effect', () => {
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';

    const status = memoryStatus(root, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'sqlite');
    expect(gap).toBeDefined();
    expect(gap?.detail).not.toBe('');
    expect(gap?.effect).toContain('omc memory search');
    expect(gap?.effect).toContain('automatic recall from the index finds nothing');
  });

  it('without the plugin, says the hooks do not run, and a blank CLAUDE_PLUGIN_ROOT counts as missing', () => {
    const unset = memoryStatus(root, { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: undefined });
    const blank = memoryStatus(root, { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: '   ' });

    for (const status of [unset, blank]) {
      const gap = status.gaps.find((item) => item.id === 'plugin');
      expect(gap?.effect).toContain('hooks do not run');
    }
    expect(gapIds(memoryStatus(root, FULL_ENV))).not.toContain('plugin');
  });

  it('counts the plugin as on when the user or the project settings enable it, and as off when they disable it', () => {
    const noVariable = { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: undefined };
    const user = join(home, '.claude', 'settings.json');
    mkdirSync(dirname(user), { recursive: true });
    writeFileSync(user, JSON.stringify({ enabledPlugins: { 'oh-my-claudecode@omc': true } }));
    expect(gapIds(memoryStatus(root, noVariable))).not.toContain('plugin');

    writeFileSync(user, JSON.stringify({ enabledPlugins: { 'oh-my-claudecode@omc': false } }));
    expect(memoryStatus(root, noVariable).gaps.find((item) => item.id === 'plugin')?.effect).toContain('hooks do not run');

    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'oh-my-claudecode@omc': true } }));
    expect(gapIds(memoryStatus(root, noVariable))).not.toContain('plugin');
  });

  it('does not say the hooks do not run when a settings file cannot be read', () => {
    const user = join(home, '.claude', 'settings.json');
    mkdirSync(dirname(user), { recursive: true });
    writeFileSync(user, '{ not json');

    const gap = memoryStatus(root, { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: undefined }).gaps.find((item) => item.id === 'plugin');
    expect(gap).toBeDefined();
    expect(gap?.effect).not.toContain('do not run');
  });

  it('without a session, says off-record cannot be matched and the remember mark is not set', () => {
    const status = memoryStatus(root, { ...FULL_ENV, CLAUDE_CODE_SESSION_ID: undefined });

    const gap = status.gaps.find((item) => item.id === 'session');
    expect(gap?.effect).toContain('Off-record set in an earlier turn cannot be matched to this run');
    expect(gap?.effect).toContain('omc: remember');
  });

  it('without an index, says recall finds nothing from it and names how it is built; the status creates no index', () => {
    const status = memoryStatus(root, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'index');
    expect(status.indexPresent).toBe(false);
    expect(gap?.effect).toContain('omc memory index');
    expect(existsSync(memoryIndexPath(root))).toBe(false);
  });

  it('with the memory switch off, reports only that switch', () => {
    const status = memoryStatus(root, { ...FULL_ENV, OMC_MEMORY: undefined, OMC_MEMORY_INDEX: undefined });

    expect(gapIds(status)).toEqual(['switch']);
  });

  it('a directory with no memory location, such as the home directory, has no wiki or index path and a location gap', () => {
    const status = memoryStatus(home, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'location');
    expect(gap?.detail).not.toBe('');
    expect(status.places.wiki).toBeNull();
    expect(status.places.index).toBeNull();
    expect(status.counts.waitingForConsent).toBeNull();
  });

  it('lists the wiki pages that no approval covers, and a page changed after its approval', () => {
    page('deploy.md', true, SUMMARY);
    page('pnpm.md', true, OTHER_SUMMARY);
    page('draft.md', false, 'Waits for approval like any other page.');
    approvePage('deploy.md');

    expect(memoryStatus(root, FULL_ENV).counts.waitingForConsent).toEqual(['draft.md', 'pnpm.md']);

    page('deploy.md', true, 'Deploy on Mondays only.');

    expect(memoryStatus(root, FULL_ENV).counts.waitingForConsent).toEqual(['deploy.md', 'draft.md', 'pnpm.md']);
  });

  it('lists the library pages that no approval covers, and a library page changed after its approval', () => {
    libraryPage('shared-deploy.md', true, SUMMARY);
    libraryPage('shared-draft.md', false, OTHER_SUMMARY);

    const before = memoryStatus(root, FULL_ENV);
    expect(before.counts.globalWikiPages).toBe(2);
    expect(before.counts.waitingForConsentGlobal).toEqual(['shared-deploy.md', 'shared-draft.md']);
    expect(before.counts.waitingForConsent).toEqual([]);

    approveLibraryPage('shared-deploy.md');
    expect(memoryStatus(root, FULL_ENV).counts.waitingForConsentGlobal).toEqual(['shared-draft.md']);

    libraryPage('shared-deploy.md', true, 'Deploy on Mondays only.');
    expect(memoryStatus(root, FULL_ENV).counts.waitingForConsentGlobal).toEqual(['shared-deploy.md', 'shared-draft.md']);
  });

  it('keeps the project pages and the library pages apart in the counts', () => {
    page('deploy.md', true, SUMMARY);
    libraryPage('shared-deploy.md', true, OTHER_SUMMARY);
    approveLibraryPage('shared-deploy.md');

    const status = memoryStatus(root, FULL_ENV);

    expect(status.counts.wikiPages).toBe(1);
    expect(status.counts.waitingForConsent).toEqual(['deploy.md']);
    expect(status.counts.globalWikiPages).toBe(1);
    expect(status.counts.waitingForConsentGlobal).toEqual([]);
  });

  it('an unreadable global library is a gap with its reason, its counts are unknown, and the project counts stay', () => {
    page('deploy.md', true, SUMMARY);
    const library = globalWikiOf(root).wikiDir;
    mkdirSync(dirname(library), { recursive: true });
    writeFileSync(library, 'not a directory');

    const status = memoryStatus(root, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'library');
    expect(gap?.detail).toContain(library);
    expect(gap?.effect).toContain('page count');
    expect(status.counts.globalWikiPages).toBeNull();
    expect(status.counts.waitingForConsentGlobal).toBeNull();
    expect(status.counts.wikiPages).toBe(1);
  });

  it('offers no library page and no library count when OMC_MEMORY is off', () => {
    libraryPage('shared-deploy.md', true, SUMMARY);

    const status = memoryStatus(root, { ...FULL_ENV, OMC_MEMORY: undefined });

    expect(status.counts.globalWikiPages).toBeNull();
    expect(status.counts.waitingForConsentGlobal).toEqual([]);
  });

  it('an unreadable approval store leaves both waiting lists unknown, and the library count still known', () => {
    page('deploy.md', true, SUMMARY);
    libraryPage('shared-deploy.md', true, OTHER_SUMMARY);
    mkdirSync(dirname(approvalStorePath()), { recursive: true });
    writeFileSync(approvalStorePath(), '{ not json');

    const status = memoryStatus(root, FULL_ENV);

    expect(gapIds(status)).toContain('approvals');
    expect(status.counts.waitingForConsent).toBeNull();
    expect(status.counts.waitingForConsentGlobal).toBeNull();
    expect(status.counts.globalWikiPages).toBe(1);
  });

  it('offers no page as waiting for consent when OMC_MEMORY is off', () => {
    page('deploy.md', true, SUMMARY);

    expect(memoryStatus(root, { ...FULL_ENV, OMC_MEMORY: undefined }).counts.waitingForConsent).toEqual([]);
  });

  it('reports the shared ~/.omc as skipped and does not read it as project memory', () => {
    const shared = getProjectOmcDir(home);
    mkdirSync(join(shared, 'wiki'), { recursive: true });
    writeFileSync(join(shared, 'wiki', 'old.md'), 'old shared page');

    const status = memoryStatus(root, FULL_ENV);

    expect(status.places.sharedLegacy).toBe(shared);
    expect(status.places.wiki).toBe(join(getProjectOmcDir(root), 'wiki'));
  });

  it('creates nothing on disk, even for a project with pages and no index, approvals or registry', () => {
    page('deploy.md', true, SUMMARY);
    const before = listTree();

    memoryStatus(root, FULL_ENV);
    memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_INDEX: undefined });

    expect(listTree()).toEqual(before);
  });

  it('never returns a storage key, a digest or entry text', () => {
    page('deploy.md', true, SUMMARY);
    page('pnpm.md', true, OTHER_SUMMARY);
    approvePage('pnpm.md');
    const project = resolveProject(root);
    if (project === null) throw new Error('the project is not registered');
    const storageKey = projectStorageKey(project);
    const digest = readEntry(root, 'deploy.md')?.sha256 ?? '';

    const text = JSON.stringify(memoryStatus(root, FULL_ENV));

    expect(text).not.toContain(storageKey);
    expect(digest).not.toBe('');
    expect(text).not.toContain(digest);
    expect(text).not.toContain(sha256Of(SUMMARY));
    expect(text).not.toContain(sha256Of(OTHER_SUMMARY));
    expect(text).not.toContain(SUMMARY);
    expect(text).not.toContain(OTHER_SUMMARY);
    expect(text).toContain('deploy.md');
  });

  it('an unreadable project registry is a gap, and the status is still returned', () => {
    mkdirSync(dirname(projectRegistryPath()), { recursive: true });
    writeFileSync(projectRegistryPath(), '{ not json');

    const status = memoryStatus(root, FULL_ENV);

    expect(gapIds(status)).toContain('registry');
    expect(status.counts.projects).toBeNull();
    expect(status.counts.consentedProjects).toBeNull();
  });

  it('counts the registered projects and those with consent', () => {
    page('deploy.md', true, SUMMARY);
    approvePage('deploy.md');

    const status = memoryStatus(root, FULL_ENV);

    expect(status.counts.projects).toBe(listProjects().length);
    expect(status.counts.projects).toBe(1);
    expect(status.counts.consentedProjects).toBe(0);
  });
});
