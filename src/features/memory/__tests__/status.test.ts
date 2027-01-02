import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Of } from '../../../hooks/memory-recall/candidates.js';
import { inboxPathOf } from '../../../hooks/memory-capture/inbox.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { globalIndexPath, refreshIndex, memoryIndexPath } from '../../../hooks/wiki/memory-index.js';
import { WIKI_SCHEMA_VERSION } from '../../../hooks/wiki/types.js';
import { serializeClaim, type Claim } from '../../../hooks/wiki/claims.js';
import { getWikiDir, writePage, type WikiRoot } from '../../../hooks/wiki/storage.js';
import { memoryEgress } from '../../../lib/external-policy.js';
import { memoryStateRoot } from '../../../lib/memory-location.js';
import { getOmcRoot, getProjectOmcDir } from '../../../lib/worktree-paths.js';
import { projectMemoryRootOf } from '../../memory-bundle/collect.js';
import { publishQueueDir } from '../../memory-publish/queue.js';
import { approvableOf } from '../approvable.js';
import { approvalStorePath, approveEntry, approveGlobalEntry } from '../approvals.js';
import { readEntry } from '../entries.js';
import { globalWikiOf } from '../global.js';
import { listProjects, projectRegistryPath, projectStorageKey, resolveProject } from '../projects.js';
import { memoryStatus, type MemoryStatus } from '../status.js';
import { MEMORY_STORES, type MemoryStore } from '../stores.js';
import { transitionStorePath } from '../transition.js';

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

/** Writes a claim of the project to its claims folder, the way the wiki writes a claim record. */
function writeClaim(id: string, summary: string, extra: Partial<Claim['frontmatter']> = {}): Claim {
  const claim: Claim = {
    frontmatter: {
      format: 1,
      revision: 1,
      id,
      lifecycle: 'active',
      subject: 'deploy.md',
      claim_kind: 'fact',
      assertion_origin: 'source',
      evidence: ['e1'],
      recorded_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      recall_summary: summary,
      ...extra,
    },
    text: `${summary}.`,
  };
  const claimsDir = join(getWikiDir(root), 'claims');
  mkdirSync(claimsDir, { recursive: true });
  writeFileSync(join(claimsDir, `${id}.md`), serializeClaim(claim));
  return claim;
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

function projectMemory(overrides: Record<string, unknown>) {
  return {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: root,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
    ...overrides,
  } as never;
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

    const status = await memoryStatus(root, FULL_ENV);

    expect(status.gaps).toEqual([]);
    expect(status.indexPresent).toBe(true);
    expect(status.counts.waitingForConsent).toEqual([]);
    expect(status.counts.wikiPages).toBe(1);
  });

  it('without SQLite, names the index and search commands and the empty automatic recall as the effect', async () => {
    process.env.OMC_TEST_SQLITE_NO_FTS5 = '1';

    const status = await memoryStatus(root, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'sqlite');
    expect(gap).toBeDefined();
    expect(gap?.detail).not.toBe('');
    expect(gap?.effect).toContain('omc memory search');
    expect(gap?.effect).toContain('automatic recall from the index finds nothing');
  });

  it('without the plugin, says the hooks do not run, and a blank CLAUDE_PLUGIN_ROOT counts as missing', async () => {
    const unset = await memoryStatus(root, { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: undefined });
    const blank = await memoryStatus(root, { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: '   ' });

    for (const status of [unset, blank]) {
      const gap = status.gaps.find((item) => item.id === 'plugin');
      expect(gap?.effect).toContain('hooks do not run');
    }
    expect(gapIds(await memoryStatus(root, FULL_ENV))).not.toContain('plugin');
  });

  it('counts the plugin as on when the user or the project settings enable it, and as off when they disable it', async () => {
    const noVariable = { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: undefined };
    const user = join(home, '.claude', 'settings.json');
    mkdirSync(dirname(user), { recursive: true });
    writeFileSync(user, JSON.stringify({ enabledPlugins: { 'oh-my-claudecode@omc': true } }));
    expect(gapIds(await memoryStatus(root, noVariable))).not.toContain('plugin');

    writeFileSync(user, JSON.stringify({ enabledPlugins: { 'oh-my-claudecode@omc': false } }));
    expect((await memoryStatus(root, noVariable)).gaps.find((item) => item.id === 'plugin')?.effect).toContain('hooks do not run');

    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'oh-my-claudecode@omc': true } }));
    expect(gapIds(await memoryStatus(root, noVariable))).not.toContain('plugin');
  });

  it('does not say the hooks do not run when a settings file cannot be read', async () => {
    const user = join(home, '.claude', 'settings.json');
    mkdirSync(dirname(user), { recursive: true });
    writeFileSync(user, '{ not json');

    const gap = (await memoryStatus(root, { ...FULL_ENV, CLAUDE_PLUGIN_ROOT: undefined })).gaps.find((item) => item.id === 'plugin');
    expect(gap).toBeDefined();
    expect(gap?.effect).not.toContain('do not run');
  });

  it('without a session, says off-record cannot be matched and the remember mark is not set', async () => {
    const status = await memoryStatus(root, { ...FULL_ENV, CLAUDE_CODE_SESSION_ID: undefined });

    const gap = status.gaps.find((item) => item.id === 'session');
    expect(gap?.effect).toContain('Off-record set in an earlier turn cannot be matched to this run');
    expect(gap?.effect).toContain('omc: remember');
  });

  it('without an index, says recall finds nothing from it and names how it is built; the status creates no index', async () => {
    const status = await memoryStatus(root, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'index');
    expect(status.indexPresent).toBe(false);
    expect(gap?.effect).toContain('omc memory index');
    expect(existsSync(memoryIndexPath(root))).toBe(false);
  });

  it('gives the path and the size of the library index, and reports it absent while its file does not exist', async () => {
    libraryPage('shared.md', true, SUMMARY);

    expect((await memoryStatus(root, FULL_ENV)).libraryIndex).toEqual({ path: globalIndexPath(), present: false, bytes: null });
    expect(existsSync(globalIndexPath())).toBe(false);

    const content = 'library index bytes';
    mkdirSync(dirname(globalIndexPath()), { recursive: true });
    writeFileSync(globalIndexPath(), content);

    expect((await memoryStatus(root, FULL_ENV)).libraryIndex)
      .toEqual({ path: globalIndexPath(), present: true, bytes: Buffer.byteLength(content) });
  });

  it('with the memory switch off, reports only that switch', async () => {
    const status = await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY: undefined, OMC_MEMORY_INDEX: undefined });

    expect(gapIds(status)).toEqual(['switch']);
  });

  it('a directory with no memory location, such as the home directory, has no wiki or index path and a location gap', async () => {
    const status = await memoryStatus(home, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'location');
    expect(gap?.detail).not.toBe('');
    expect(status.places.wiki).toBeNull();
    expect(status.places.index).toBeNull();
    expect(status.counts.waitingForConsent).toBeNull();
  });

  it('lists the wiki pages that no approval covers, and a page changed after its approval', async () => {
    page('deploy.md', true, SUMMARY);
    page('pnpm.md', true, OTHER_SUMMARY);
    page('draft.md', false, 'Waits for approval like any other page.');
    approvePage('deploy.md');

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual(['draft.md', 'pnpm.md']);

    page('deploy.md', true, 'Deploy on Mondays only.');

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual(['deploy.md', 'draft.md', 'pnpm.md']);
  });

  it('counts the rules and the manual notes that no approval covers, by kind, and drops one once it is approved', async () => {
    const written = Date.now() - 60_000;
    const directive = { id: 'd1', timestamp: written, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high' };
    const note = { timestamp: written + 1, source: 'manual', category: 'deploy', content: 'Deploy notes fact' };
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive], customNotes: [note] }));

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual(['directive', 'note']);

    const approval = approvableOf({ kind: 'directive', directive: directive as never });
    approveEntry(root, approval.entryId, approval.sha256);

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual(['note']);
  });

  it('does not count an automatic note, which is shown without approval', async () => {
    await saveProjectMemory(root, projectMemory({
      customNotes: [{ timestamp: Date.now() - 60_000, source: 'learned', category: 'runtime', content: 'Node 20 is pinned' }],
    }));

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual([]);
  });

  it('counts the claims that no approval covers, and drops one once it is approved', async () => {
    const claim = writeClaim('11111111-1111-4111-8111-111111111111', 'Deploy is on Thursday');

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual(['claim']);

    const approval = approvableOf({ kind: 'claim', claim });
    approveEntry(root, approval.entryId, approval.sha256);

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual([]);
  });

  it('does not count a claim that has expired or that a contradiction disputes', async () => {
    writeClaim('22222222-2222-4222-8222-222222222222', 'Deploy was on Monday', { valid_until: '2000-01-01T00:00:00.000Z' });
    writeClaim('33333333-3333-4333-8333-333333333333', 'Deploy is on Thursday');
    writeClaim('44444444-4444-4444-8444-444444444444', 'Deploy is on Friday', {
      relation: 'contradicts',
      annotates: '33333333-3333-4333-8333-333333333333',
    });

    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsent).toEqual([]);
  });

  it('lists the library pages that no approval covers, and a library page changed after its approval', async () => {
    libraryPage('shared-deploy.md', true, SUMMARY);
    libraryPage('shared-draft.md', false, OTHER_SUMMARY);

    const before = await memoryStatus(root, FULL_ENV);
    expect(before.counts.globalWikiPages).toBe(2);
    expect(before.counts.waitingForConsentGlobal).toEqual(['shared-deploy.md', 'shared-draft.md']);
    expect(before.counts.waitingForConsent).toEqual([]);

    approveLibraryPage('shared-deploy.md');
    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsentGlobal).toEqual(['shared-draft.md']);

    libraryPage('shared-deploy.md', true, 'Deploy on Mondays only.');
    expect((await memoryStatus(root, FULL_ENV)).counts.waitingForConsentGlobal).toEqual(['shared-deploy.md', 'shared-draft.md']);
  });

  it('keeps the project pages and the library pages apart in the counts', async () => {
    page('deploy.md', true, SUMMARY);
    libraryPage('shared-deploy.md', true, OTHER_SUMMARY);
    approveLibraryPage('shared-deploy.md');

    const status = await memoryStatus(root, FULL_ENV);

    expect(status.counts.wikiPages).toBe(1);
    expect(status.counts.waitingForConsent).toEqual(['deploy.md']);
    expect(status.counts.globalWikiPages).toBe(1);
    expect(status.counts.waitingForConsentGlobal).toEqual([]);
  });

  it('an unreadable global library is a gap with its reason, its counts are unknown, and the project counts stay', async () => {
    page('deploy.md', true, SUMMARY);
    const library = globalWikiOf(root).wikiDir;
    mkdirSync(dirname(library), { recursive: true });
    writeFileSync(library, 'not a directory');

    const status = await memoryStatus(root, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'library');
    expect(gap?.detail).toContain(library);
    expect(gap?.effect).toContain('page count');
    expect(status.counts.globalWikiPages).toBeNull();
    expect(status.counts.waitingForConsentGlobal).toBeNull();
    expect(status.counts.wikiPages).toBe(1);
  });

  it('offers no library page and no library count when OMC_MEMORY is off', async () => {
    libraryPage('shared-deploy.md', true, SUMMARY);

    const status = await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY: undefined });

    expect(status.counts.globalWikiPages).toBeNull();
    expect(status.counts.waitingForConsentGlobal).toEqual([]);
  });

  it('an unreadable approval store leaves both waiting lists unknown, and the library count still known', async () => {
    page('deploy.md', true, SUMMARY);
    libraryPage('shared-deploy.md', true, OTHER_SUMMARY);
    mkdirSync(dirname(approvalStorePath()), { recursive: true });
    writeFileSync(approvalStorePath(), '{ not json');

    const status = await memoryStatus(root, FULL_ENV);

    expect(gapIds(status)).toContain('approvals');
    expect(status.counts.waitingForConsent).toBeNull();
    expect(status.counts.waitingForConsentGlobal).toBeNull();
    expect(status.counts.globalWikiPages).toBe(1);
  });

  it('a damaged not-reviewed list is a gap with its path and effect, and the status is still returned', async () => {
    page('deploy.md', true, SUMMARY);
    mkdirSync(dirname(transitionStorePath()), { recursive: true });
    writeFileSync(transitionStorePath(), '{ not json');

    const status = await memoryStatus(root, FULL_ENV);

    const gap = status.gaps.find((item) => item.id === 'not-reviewed');
    expect(gap?.detail).toContain(transitionStorePath());
    expect(gap?.effect).toContain('no rule or note');
    expect(status.counts.wikiPages).toBe(1);
  });

  it('offers no item as waiting for consent when OMC_MEMORY is off', async () => {
    page('deploy.md', true, SUMMARY);
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high' }],
    }));

    expect((await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY: undefined })).counts.waitingForConsent).toEqual([]);
  });

  it('reports the shared ~/.omc as skipped and does not read it as project memory', async () => {
    const shared = getProjectOmcDir(home);
    mkdirSync(join(shared, 'wiki'), { recursive: true });
    writeFileSync(join(shared, 'wiki', 'old.md'), 'old shared page');

    const status = await memoryStatus(root, FULL_ENV);

    expect(status.places.sharedLegacy).toBe(shared);
    expect(status.places.wiki).toBe(join(getProjectOmcDir(root), 'wiki'));
  });

  it('creates nothing on disk, even for a project with pages and no index, approvals or registry', async () => {
    page('deploy.md', true, SUMMARY);
    const before = listTree();

    await memoryStatus(root, FULL_ENV);
    await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_INDEX: undefined });

    expect(listTree()).toEqual(before);
  });

  it('never returns a storage key, a digest or entry text', async () => {
    page('deploy.md', true, SUMMARY);
    page('pnpm.md', true, OTHER_SUMMARY);
    approvePage('pnpm.md');
    const project = resolveProject(root);
    if (project === null) throw new Error('the project is not registered');
    const storageKey = projectStorageKey(project);
    const digest = readEntry(root, 'deploy.md')?.sha256 ?? '';

    const text = JSON.stringify(await memoryStatus(root, FULL_ENV));

    expect(text).not.toContain(storageKey);
    expect(digest).not.toBe('');
    expect(text).not.toContain(digest);
    expect(text).not.toContain(sha256Of(SUMMARY));
    expect(text).not.toContain(sha256Of(OTHER_SUMMARY));
    expect(text).not.toContain(SUMMARY);
    expect(text).not.toContain(OTHER_SUMMARY);
    expect(text).toContain('deploy.md');
  });

  it('an unreadable project registry is a gap, and the status is still returned', async () => {
    mkdirSync(dirname(projectRegistryPath()), { recursive: true });
    writeFileSync(projectRegistryPath(), '{ not json');

    const status = await memoryStatus(root, FULL_ENV);

    expect(gapIds(status)).toContain('registry');
    expect(status.counts.projects).toBeNull();
    expect(status.counts.consentedProjects).toBeNull();
  });

  it('counts the registered projects and those with consent', async () => {
    page('deploy.md', true, SUMMARY);
    approvePage('deploy.md');

    const status = await memoryStatus(root, FULL_ENV);

    expect(status.counts.projects).toBe(listProjects().length);
    expect(status.counts.projects).toBe(1);
    expect(status.counts.consentedProjects).toBe(0);
  });
});

describe('memoryStatus: the state of each store', () => {
  /** Adds a store to the register for one test; the returned function takes it out again. */
  function registerStore(store: MemoryStore): () => void {
    const register = MEMORY_STORES as MemoryStore[];
    register.push(store);
    return () => {
      register.splice(register.indexOf(store), 1);
    };
  }

  /** A store with the given places. Its rules are left out: only the places and the state matter to the status. */
  function storeAt(id: string, locate: (project: string) => string[]): MemoryStore {
    return {
      id,
      role: 'test store',
      scope: 'project',
      content: true,
      locate,
      writers: [],
      consent: { none: 'test store' },
      offRecord: { none: 'test store' },
      expiry: { none: 'test store' },
      recall: { kind: 'no', reason: 'test store' },
      purge: { kind: 'no', reason: 'test store' },
      backup: { kind: 'no', reason: 'test store' },
      sync: { kind: 'no', reason: 'test store' },
    };
  }

  function stateOf(status: MemoryStatus, id: string) {
    return status.stores.find((store) => store.id === id)?.state;
  }

  it('gives every store of the register a state, in the register order and with its scope', async () => {
    const status = await memoryStatus(root, FULL_ENV);

    expect(status.stores.map((store) => store.id)).toEqual(MEMORY_STORES.map((store) => store.id));
    expect(status.stores.map((store) => store.scope)).toEqual(MEMORY_STORES.map((store) => store.scope));
  });

  it('shows a store added to the register, with the entries of its folder, without a change to the status code', async () => {
    const folder = join(root, 'test-items');
    mkdirSync(folder);
    writeFileSync(join(folder, 'a.md'), 'first');
    writeFileSync(join(folder, 'b.md'), 'second');
    const unregister = registerStore(storeAt('test-items', () => [folder]));
    try {
      const status = await memoryStatus(root, FULL_ENV);

      expect(stateOf(status, 'test-items')).toEqual({ kind: 'present', items: 2, places: [folder] });
      expect(status.stores.length).toBe(MEMORY_STORES.length);
    } finally {
      unregister();
    }
    expect(stateOf(await memoryStatus(root, FULL_ENV), 'test-items')).toBeUndefined();
  });

  it('reports a store whose folder is empty, or whose place does not exist, as empty with its places', async () => {
    const folder = join(root, 'test-empty');
    const missing = join(root, 'test-missing');
    mkdirSync(folder);
    const unregister = registerStore(storeAt('test-empty', () => [folder, missing]));
    try {
      const status = await memoryStatus(root, FULL_ENV);

      expect(stateOf(status, 'test-empty')).toEqual({ kind: 'empty', places: [folder, missing] });
    } finally {
      unregister();
    }
  });

  it('names the reason a store cannot be read, and still reports the other stores', async () => {
    const unregister = registerStore(storeAt('test-damaged', () => {
      throw new Error('damaged store header');
    }));
    try {
      const status = await memoryStatus(root, FULL_ENV);

      expect(stateOf(status, 'test-damaged')).toEqual({ kind: 'unreadable', reason: 'damaged store header' });
      expect(stateOf(status, 'wiki')).toBeDefined();
    } finally {
      unregister();
    }
  });

  it('names the switch of a store that is off, and reads it only when the switch is 1', async () => {
    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_HISTORY: undefined }), 'claude-memory-history'))
      .toMatchObject({ kind: 'disabled', switch: 'OMC_MEMORY_HISTORY', content: { kind: 'empty' } });
    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_HISTORY: 'true' }), 'claude-memory-history'))
      .toMatchObject({ kind: 'disabled', switch: 'OMC_MEMORY_HISTORY' });
    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_HISTORY: '1' }), 'claude-memory-history')?.kind)
      .not.toBe('disabled');
  });

  it('names the OMC_MEMORY_UTILITY switch of the memory-utility store when it is off', async () => {
    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_UTILITY: undefined }), 'memory-utility'))
      .toMatchObject({ kind: 'disabled', switch: 'OMC_MEMORY_UTILITY' });
    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_UTILITY: '1' }), 'memory-utility')?.kind)
      .not.toBe('disabled');
  });

  it('a store whose switch is off names the switch and still reports the items it holds and where they are', async () => {
    const queue = publishQueueDir(root);
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, 'queued.md'), 'queued text');

    expect(stateOf(await memoryStatus(root, FULL_ENV), 'publish-queue')).toEqual({
      kind: 'disabled', switch: 'OMC_MEMORY_PUBLISH', content: { kind: 'present', items: 1, places: [queue] },
    });
    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_PUBLISH: '1' }), 'publish-queue'))
      .toEqual({ kind: 'present', items: 1, places: [queue] });
  });

  it('a damaged approvals.json is unreadable with its path, and its text is not part of the reason', async () => {
    const approvals = approvalStorePath();
    mkdirSync(dirname(approvals), { recursive: true });
    writeFileSync(approvals, '{"entryId": "private-entry-text"');

    const state = stateOf(await memoryStatus(root, FULL_ENV), 'approvals');

    expect(state).toEqual({ kind: 'unreadable', reason: `not valid JSON: ${approvals}` });
    expect(JSON.stringify(state)).not.toContain('private-entry-text');
  });

  it('a damaged memory.db is unreadable with its path, and a memory.db written by the index is present as one file', async () => {
    const db = memoryIndexPath(root);
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, 'not a database');

    expect(stateOf(await memoryStatus(root, FULL_ENV), 'memory-index'))
      .toEqual({ kind: 'unreadable', reason: `not a SQLite database: ${db}` });

    rmSync(db);
    page('deploy.md', true, SUMMARY);
    await refreshIndex(root, memoryEgress(root, root));

    expect(stateOf(await memoryStatus(root, FULL_ENV), 'memory-index'))
      .toEqual({ kind: 'present', items: 1, places: [db] });
  });

  it('an inbox.jsonl with a torn last line is present, since the readers pass over that line', async () => {
    const inbox = inboxPathOf(projectMemoryRootOf(root));
    mkdirSync(dirname(inbox), { recursive: true });
    writeFileSync(inbox, '{"text":"a"}\n{"text":"private-capture');

    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_CAPTURE: '1' }), 'memory-inbox'))
      .toMatchObject({ kind: 'present', items: 1 });
  });

  it('an inbox.jsonl with one bad line in the middle is present, since the readers pass over that line', async () => {
    const inbox = inboxPathOf(projectMemoryRootOf(root));
    mkdirSync(dirname(inbox), { recursive: true });
    writeFileSync(inbox, '{"text":"a"}\n{"text":"private-capture"\n{"text":"c"}\n');

    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_CAPTURE: '1' }), 'memory-inbox'))
      .toMatchObject({ kind: 'present', items: 1 });
  });

  it('a damaged inbox.jsonl with no valid line is unreadable with its path, and its lines are not quoted', async () => {
    const inbox = inboxPathOf(projectMemoryRootOf(root));
    mkdirSync(dirname(inbox), { recursive: true });
    writeFileSync(inbox, '{"text":"private-capture"\n{"text":"private-capture\n');

    expect(stateOf(await memoryStatus(root, { ...FULL_ENV, OMC_MEMORY_CAPTURE: '1' }), 'memory-inbox'))
      .toEqual({ kind: 'unreadable', reason: `not valid JSON lines: ${inbox}` });
  });

  it('an empty recall state file and an empty session summary are not reported as damaged', async () => {
    const recall = join(memoryStateRoot(root), 'state', 'memory-recall.json');
    const summary = join(getOmcRoot(root), 'state', 'session-summary-session-1.json');
    mkdirSync(dirname(recall), { recursive: true });
    mkdirSync(dirname(summary), { recursive: true });
    writeFileSync(recall, '');
    writeFileSync(summary, '');
    const status = await memoryStatus(root, FULL_ENV);

    expect(stateOf(status, 'recall-state')?.kind).not.toBe('unreadable');
    expect(stateOf(status, 'session-summaries')?.kind).not.toBe('unreadable');
  });

  it('a directory with no memory location has no place for its project stores, and they are not reported as unreadable', async () => {
    process.env.OMC_MEMORY = '1';

    const status = await memoryStatus(home, FULL_ENV);

    for (const id of ['wiki', 'notepad', 'project-memory']) {
      expect(stateOf(status, id)?.kind, id).toBe('no-location');
    }
    expect(stateOf(status, 'wiki')).toEqual({ kind: 'no-location', reason: expect.stringMatching(/^Memory location refused: /) });
  });

  it('gives each store its consent rule, or none with its reason, as the register has it', async () => {
    const status = await memoryStatus(root, FULL_ENV);

    expect(status.stores.map((store) => store.consent)).toEqual(MEMORY_STORES.map((store) => store.consent));
  });
});
