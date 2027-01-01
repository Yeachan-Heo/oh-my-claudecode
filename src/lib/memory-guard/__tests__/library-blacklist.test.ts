import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { createEntry, listEntries, readEntry, replaceEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { localDay } from '../../../hooks/wiki/lifecycle.js';
import { clearWorktreeCache } from '../../worktree-paths.js';
import { addBlacklistEntry, assertNoBlacklistedField, assertNotBlacklistedInWiki, blacklistRootOf, type BlacklistEntry } from '../blacklist.js';

// Git before 2.31 refuses --path-format. The blacklist must still find the shared root of a linked worktree, so every git call
// in this file that passes that flag fails the way an old git does.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: (file: string, args: readonly string[], options: object) => {
      if (args.some(arg => arg.startsWith('--path-format'))) {
        throw new Error("error: unknown option `path-format=absolute'");
      }
      return Reflect.apply(actual.execFileSync, undefined, [file, args, options]);
    },
  };
});

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_MEMORY_GUARD', 'OMC_STATE_DIR', 'OMC_WIKI_HISTORY'] as const;
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'omc-test',
  GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
  GIT_COMMITTER_NAME: 'omc-test',
  GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
};
const LIBRARY_PHRASE = 'library-only phrase';
const PROJECT_PHRASE = 'project-only phrase';

function libraryEntry(id: string, pattern: string): BlacklistEntry {
  return { id, pattern, kind: 'substring', reason: 'test', createdAt: '2027-01-01T00:00:00.000Z' };
}

describe('blacklist of the global library', () => {
  const savedEnv = new Map<string, string | undefined>();
  let base: string;
  let home: string;
  let omcHome: string;
  let project: string;
  /** The library's own list, beside its wiki: global-memory/blacklist.json. */
  let libraryList: string;

  function writeLibraryList(entries: BlacklistEntry[]): void {
    mkdirSync(dirname(libraryList), { recursive: true });
    writeFileSync(libraryList, JSON.stringify(entries));
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'library-blacklist-')));
    home = join(base, 'home');
    omcHome = join(base, 'omc-home');
    mkdirSync(home, { recursive: true });
    project = join(base, 'project');
    mkdirSync(project, { recursive: true });
    libraryList = join(omcHome, 'global-memory', 'blacklist.json');
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = omcHome;
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_GUARD = '1';
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_WIKI_HISTORY;
    clearWorktreeCache();
  });

  afterEach(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
    clearWorktreeCache();
    rmSync(base, { recursive: true, force: true });
  });

  it('refuses a library write that the library list names, though the project list does not', () => {
    writeLibraryList([libraryEntry('bl-libonly01', LIBRARY_PHRASE)]);
    const global = globalWikiOf(project);

    expect(() => createEntry(global, { title: 'Notes', body: `The ${LIBRARY_PHRASE} holds.` })).toThrow(`BLACKLISTED:bl-libonly01 in ${libraryList}`);
    expect(listEntries(global)).toEqual([]);
  });

  it('names the library list file when a page field holds a text that the library list names', () => {
    writeLibraryList([libraryEntry('bl-libonly01', LIBRARY_PHRASE)]);

    expect(() => assertNoBlacklistedField(globalWikiOf(project), { content: `The ${LIBRARY_PHRASE} holds.` })).toThrow(`BLACKLISTED:bl-libonly01 in ${libraryList} field content.`);
  });

  it('refuses a library write that the list of its project names', () => {
    const entry = addBlacklistEntry(project, { pattern: PROJECT_PHRASE, kind: 'substring', reason: 'test' });
    const global = globalWikiOf(project);

    expect(() => createEntry(global, { title: 'Notes', body: `The ${PROJECT_PHRASE} holds.` })).toThrow(`BLACKLISTED:${entry.id}`);
    expect(listEntries(global)).toEqual([]);
  });

  it('a library write from a directory in no project is checked against the library list alone', () => {
    writeLibraryList([libraryEntry('bl-libonly01', LIBRARY_PHRASE)]);
    addBlacklistEntry(project, { pattern: PROJECT_PHRASE, kind: 'substring', reason: 'test' });
    const library = { wikiDir: globalWikiOf(project).wikiDir, project: null };

    expect(() => assertNotBlacklistedInWiki(library, [`The ${LIBRARY_PHRASE} holds.`])).toThrow(`BLACKLISTED:bl-libonly01 in ${libraryList}`);
    expect(() => assertNotBlacklistedInWiki(library, [`The ${PROJECT_PHRASE} holds.`])).not.toThrow();
  });

  it('writes a library entry that neither list names while both lists exist', () => {
    writeLibraryList([libraryEntry('bl-libonly01', LIBRARY_PHRASE)]);
    addBlacklistEntry(project, { pattern: PROJECT_PHRASE, kind: 'substring', reason: 'test' });
    const global = globalWikiOf(project);

    const ref = createEntry(global, { title: 'Notes', body: 'Ordinary text.' });

    expect(listEntries(global).map(entry => entry.id)).toEqual([ref.id]);
  });

  it('refuses a replacement whose text the library list names, and keeps the old entry active', () => {
    const global = globalWikiOf(project);
    const old = createEntry(global, { title: 'Invoices', body: 'Net 14' });
    writeLibraryList([libraryEntry('bl-libonly01', LIBRARY_PHRASE)]);
    const current = readEntry(global, old.id);
    if (current === null) throw new Error('the entry was not written');

    expect(() => replaceEntry(
      global,
      old.id,
      { title: 'Invoices revised', body: `Net 30, ${LIBRARY_PHRASE}`, decidedOn: localDay(new Date()) },
      { expectedRevision: current.revision, expectedSha256: current.sha256, requestId: 'replace-invoices' },
    )).toThrow('BLACKLISTED:bl-libonly01');

    expect(readEntry(global, old.id)).toMatchObject({ lifecycle: 'active', revision: current.revision });
    expect(listEntries(global).map(entry => entry.id)).toEqual([old.id]);
  });

  it('with the guard off, the library list does not refuse a write', () => {
    delete process.env.OMC_MEMORY_GUARD;
    writeLibraryList([libraryEntry('bl-libonly01', LIBRARY_PHRASE)]);
    const global = globalWikiOf(project);

    const ref = createEntry(global, { title: 'Notes', body: `The ${LIBRARY_PHRASE} holds.` });

    expect(listEntries(global).map(entry => entry.id)).toEqual([ref.id]);
  });

  it('a corrupt library list refuses the write and writes nothing', () => {
    mkdirSync(dirname(libraryList), { recursive: true });
    writeFileSync(libraryList, '{ not a list');
    const global = globalWikiOf(project);

    expect(() => createEntry(global, { title: 'Notes', body: 'Ordinary text.' })).toThrow('is not a JSON array');
    expect(listEntries(global)).toEqual([]);
  });
});

describe('blacklist of a linked worktree, with a git that does not know --path-format', () => {
  const savedEnv = new Map<string, string | undefined>();
  let base: string;
  let main: string;
  let linked: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'library-blacklist-linked-')));
    main = join(base, 'main');
    linked = join(base, 'linked');
    mkdirSync(main, { recursive: true });
    process.env.HOME = join(base, 'home');
    process.env.USERPROFILE = join(base, 'home');
    process.env.OMC_MEMORY_GUARD = '1';
    delete process.env.OMC_HOME;
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
    execFileSync('git', ['init', '-q'], { cwd: main, env: { ...process.env, ...GIT_IDENTITY } });
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: main, env: { ...process.env, ...GIT_IDENTITY } });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: main, env: { ...process.env, ...GIT_IDENTITY } });
  });

  afterEach(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
    clearWorktreeCache();
    rmSync(base, { recursive: true, force: true });
  });

  it('finds the main worktree as the shared root of the linked one', () => {
    expect(realpathSync.native(blacklistRootOf(linked))).toBe(main);
  });

  it.skipIf(process.platform === 'win32')('gives the same shared root to the repository reached through a link and to its linked worktree', () => {
    const through = join(base, 'through-link');
    symlinkSync(main, through, 'dir');

    expect(blacklistRootOf(through)).toBe(main);
    expect(blacklistRootOf(linked)).toBe(main);
  });

  it('a project list written from the main worktree refuses a write from the linked one', () => {
    addBlacklistEntry(main, { pattern: 'vault-key', kind: 'substring', reason: 'test' });

    expect(() => assertNotBlacklistedInWiki(linked, ['The vault-key is kept elsewhere'])).toThrow('BLACKLISTED:');
  });
});
