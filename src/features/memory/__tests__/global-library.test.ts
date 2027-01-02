// The global library for a directory in no project (src/features/memory/global.ts): the home directory and a filesystem root have
// project null, and a write and a similarity search still work there. A folder outside git is its own project. A repository git
// cannot read is refused. Every directory is temporary, and the date is fixed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, parse } from 'path';
import { spawnSync } from 'child_process';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { createEntry, listEntries, readEntry } from '../entries.js';
import { globalWikiOf } from '../global.js';
import { findSimilar } from '../similar.js';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_MEMORY_GUARD', 'OMC_STATE_DIR'] as const;
const savedEnv = new Map<string, string | undefined>();

let base: string;
let home: string;
/** The global library of the test OMC_HOME: the directory globalWikiDir names. */
let library: string;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'global-library-')));
  home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_MEMORY_GUARD;
  delete process.env.OMC_STATE_DIR;
  library = join(base, 'omc-home', 'global-memory', 'wiki');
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

/** Writes an entry to the library of `dir`, reads it back, and checks that a draft with the same text finds it as a wiki entry. */
function writeAndFind(dir: string): void {
  const global = globalWikiOf(dir);
  const ref = createEntry(global, { title: 'Invoices', body: 'Net 14', decidedOn: '2027-01-10' });

  expect(ref.path).toBe(join(library, ref.id));
  expect(readEntry(global, ref.id)).toMatchObject({ title: 'Invoices', lifecycle: 'active' });
  expect(listEntries(global).map(entry => entry.id)).toEqual([ref.id]);
  expect(findSimilar(global, { title: 'Invoices', content: 'Net 14' })).toEqual([
    expect.objectContaining({ id: ref.id, source: 'wiki' }),
  ]);
}

describe('global library project of a directory: none for the home directory and a filesystem root, the project root or a refusal otherwise', () => {
  it('the home directory has no project, and the library takes a write and finds a similar entry', () => {
    const global = globalWikiOf(home);

    expect(global.project).toBeNull();
    expect(global.wikiDir).toBe(library);
    writeAndFind(home);
    expect(readdirSync(home)).toEqual([]);
  });

  it('a filesystem root has no project, and the library takes a write and finds a similar entry', () => {
    const root = parse(base).root;
    const hadOmc = existsSync(join(root, '.omc'));

    expect(globalWikiOf(root).project).toBeNull();
    writeAndFind(root);
    expect(existsSync(join(root, '.omc'))).toBe(hadOmc);
  });

  it('a folder outside git is its own project, and the library takes a write and finds a similar entry', () => {
    const plain = join(base, 'plain');
    mkdirSync(plain, { recursive: true });

    expect(globalWikiOf(plain).project).toBe(plain);
    writeAndFind(plain);
    expect(readdirSync(plain)).toEqual([]);
  });

  it('a git repository is still its own project', () => {
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' }).status).toBe(0);

    expect(globalWikiOf(repo).project).toBe(repo);
  });

  it('a repository git cannot read is refused', () => {
    const foreign = join(base, 'foreign');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, '.git'), 'gitdir: /nonexistent-global-library-gitdir\n');

    expect(() => globalWikiOf(foreign)).toThrow('git cannot read the repository');
  });
});
