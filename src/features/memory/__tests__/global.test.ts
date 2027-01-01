import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { HISTORY_DIR } from '../../../hooks/wiki/history.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { createEntry, EntryChangedError, listEntries, readEntry, replaceEntry } from '../entries.js';
import { globalPreviewToken, globalWikiOf } from '../global.js';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_MEMORY_GUARD', 'OMC_STATE_DIR', 'OMC_WIKI_HISTORY'] as const;
const savedEnv = new Map<string, string | undefined>();

let base: string;
let home: string;
let omcHome: string;
let project: string;
/** The global library of the test OMC_HOME: the directory globalWikiDir names. */
let library: string;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-global-')));
  home = join(base, 'home');
  omcHome = join(base, 'omc-home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = omcHome;
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_MEMORY_GUARD;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_WIKI_HISTORY;
  project = join(base, 'project');
  mkdirSync(project, { recursive: true });
  library = join(omcHome, 'global-memory', 'wiki');
  clearWorktreeCache();
  // Only Date is faked: the tests name days in January 2027 and do not depend on the real date.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
});

afterEach(() => {
  vi.useRealTimers();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(base, { recursive: true, force: true });
});

describe('global library', () => {
  it('sits under OMC_HOME and names the project the writes come from', () => {
    const global = globalWikiOf(project);

    expect(global.wikiDir).toBe(library);
    expect(global.project).toBe(project);
  });

  it('refuses a directory that cannot identify a project, such as the home directory', () => {
    expect(() => globalWikiOf('')).toThrow('not an empty path');
    expect(() => globalWikiOf(home)).toThrow();
  });

  it('a preview token names the place and the text, and changes with either', () => {
    const draft = { title: 'Invoices', content: 'Net 14' };
    const token = globalPreviewToken(library, draft);

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(globalPreviewToken(library, { ...draft })).toBe(token);
    expect(globalPreviewToken(library, { ...draft, content: 'Net 30' })).not.toBe(token);
    expect(globalPreviewToken(library, { ...draft, title: 'Invoice terms' })).not.toBe(token);
    expect(globalPreviewToken(join(base, 'elsewhere'), draft)).not.toBe(token);
  });

  it('an entry written to the library is read from the library, and the project wiki stays empty', () => {
    const global = globalWikiOf(project);

    const ref = createEntry(global, { title: 'Invoices', body: 'Net 14', decidedOn: '2027-01-10' });

    expect(ref.path).toBe(join(library, ref.id));
    expect(existsSync(ref.path)).toBe(true);
    expect(listEntries(global).map(entry => entry.id)).toEqual([ref.id]);
    expect(listEntries(project)).toEqual([]);
    expect(existsSync(join(project, '.omc'))).toBe(false);
  });

  it('a library under another OMC_HOME is a separate library', () => {
    const global = globalWikiOf(project);
    createEntry(global, { title: 'Invoices', body: 'Net 14', decidedOn: '2027-01-10' });

    process.env.OMC_HOME = join(base, 'other-home');
    const other = globalWikiOf(project);

    expect(other.wikiDir).toBe(join(base, 'other-home', 'global-memory', 'wiki'));
    expect(listEntries(other)).toEqual([]);
    expect(listEntries(global)).toHaveLength(1);
  });

  it('a replacement keeps the old version in the library history and leaves the project wiki alone', () => {
    const global = globalWikiOf(project);
    const old = createEntry(global, { title: 'Invoices', body: 'Net 14', decidedOn: '2027-01-10' });
    const current = readEntry(global, old.id);
    if (current === null) throw new Error('the entry was not written');

    const next = replaceEntry(
      global,
      old.id,
      { title: 'Invoices revised', body: 'Net 30', decidedOn: '2027-01-15' },
      { expectedRevision: current.revision, expectedSha256: current.sha256, requestId: 'replace-invoices' },
    );

    expect(readEntry(global, old.id)).toMatchObject({ lifecycle: 'superseded', supersededBy: next.id });
    expect(readEntry(global, next.id)).toMatchObject({ lifecycle: 'active', validFrom: '2027-01-15' });
    expect(existsSync(join(library, HISTORY_DIR))).toBe(true);
    expect(existsSync(join(project, '.omc'))).toBe(false);
  });

  it('undo of a library replacement brings the old entry back', () => {
    const global = globalWikiOf(project);
    const old = createEntry(global, { title: 'Invoices', body: 'Net 14', decidedOn: '2027-01-10' });
    const current = readEntry(global, old.id);
    if (current === null) throw new Error('the entry was not written');
    replaceEntry(
      global,
      old.id,
      { title: 'Invoices revised', body: 'Net 30', decidedOn: '2027-01-15' },
      { expectedRevision: current.revision, expectedSha256: current.sha256, requestId: 'replace-invoices' },
    );

    runWikiLifecycle(global, { action: 'undo', target: 'replace-invoices', requestId: 'undo-invoices', reason: 'test' });

    expect(readEntry(global, old.id)).toMatchObject({ lifecycle: 'active' });
    expect(listEntries(global).filter(entry => entry.lifecycle === 'active').map(entry => entry.id)).toEqual([old.id]);
  });

  it('a replacement named with an old revision is refused and the library does not change', () => {
    const global = globalWikiOf(project);
    const old = createEntry(global, { title: 'Invoices', body: 'Net 14', decidedOn: '2027-01-10' });
    const current = readEntry(global, old.id);
    if (current === null) throw new Error('the entry was not written');

    expect(() => replaceEntry(
      global,
      old.id,
      { title: 'Invoices revised', body: 'Net 30', decidedOn: '2027-01-15' },
      { expectedRevision: current.revision + 1, expectedSha256: current.sha256, requestId: 'stale-invoices' },
    )).toThrow(EntryChangedError);

    expect(listEntries(global).map(entry => entry.id)).toEqual([old.id]);
    expect(readEntry(global, old.id)).toMatchObject({ lifecycle: 'active', revision: current.revision });
  });

  it('the blacklist of the project applies to an entry written to the library', () => {
    process.env.OMC_MEMORY_GUARD = '1';
    addBlacklistEntry(project, { pattern: 'vault-key', kind: 'substring', reason: 'test' });
    const global = globalWikiOf(project);

    expect(() => createEntry(global, { title: 'Vault', body: 'The vault-key is kept elsewhere', decidedOn: '2027-01-10' })).toThrow();
    expect(listEntries(global)).toEqual([]);
  });
});
