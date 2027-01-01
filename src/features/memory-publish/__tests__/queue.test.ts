/**
 * The publish queue: entries on disk, the drain with its retries, and the hooks that queue a stored page or note.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writePage } from '../../../hooks/wiki/storage.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../../hooks/project-memory/types.js';
import { REGISTRY } from '../../../features/feature-panel/registry.js';
import { repoOf } from '../../../../scripts/lib/auto-check-config.mjs';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { setSecret } from '../../../../scripts/lib/secret-store.mjs';
import { safeRealpath } from '../../../lib/safe-realpath.js';
import { drainPublishQueue, type PublishResult, type PublishSink } from '../drain.js';
import {
  PUBLISH_QUEUE_MAX,
  drainMemorySwitch,
  enabledSinks,
  enqueuePublish,
  listPublishQueue,
  missingExcludedPaths,
  publishEnabled,
  publishExcludedBy,
  publishQueueDir,
  type PublishEntry,
} from '../queue.js';

vi.mock('../drainer.js', async importOriginal => ({ ...(await importOriginal<typeof import('../drainer.js')>()), startPublishDrain: () => {} }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync), lstatSync: vi.fn(actual.lstatSync) };
});
vi.mock('../../../lib/safe-realpath.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/safe-realpath.js')>();
  return { ...actual, safeRealpath: vi.fn(actual.safeRealpath) };
});

let project: string;

function entry(key: string, overrides: Partial<PublishEntry> = {}): Omit<PublishEntry, 'sinks'> {
  return {
    project,
    key,
    kind: 'wiki',
    title: `Title of ${key}`,
    body: `Body of ${key}`,
    tags: ['auth'],
    sources: ['session-1'],
    created: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

function fakeSink(name: PublishEntry['sinks'][number], results: PublishResult[] = []): PublishSink & { calls: string[] } {
  const calls: string[] = [];
  return {
    name,
    calls,
    async publish(item) {
      calls.push(item.key);
      return results.shift() ?? { kind: 'done' };
    },
  };
}

const noSleep = async (_ms: number): Promise<void> => {};

beforeEach(() => {
  project = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-publish-queue-')));
  // A git repository gives each fixture its own state root; a plain directory shares one with every other plain directory.
  execFileSync('git', ['init', '-q', project]);
  // The home directory and the secret store are read on publish: keep both inside the fixture, not in the developer's own home.
  const home = join(project, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OMC_HOME', join(project, 'omc-home'));
  vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
  vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', '/unused/vault');
  vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', '');
  vi.stubEnv('OMC_MEMORY', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

describe('publish queue hooks', () => {
  it('queues both stored wiki pages, one file each, for the sinks that are switched on', () => {
    writePage(project, { filename: 'auth.md', frontmatter: { title: 'Auth', tags: ['auth'], created: '2026-12-18T00:00:00.000Z', updated: '2026-12-18T00:00:00.000Z', sources: [], links: [], category: 'architecture', confidence: 'high', schemaVersion: 1 }, content: 'Tokens live in cookies.\n' });
    writePage(project, { filename: 'billing.md', frontmatter: { title: 'Billing', tags: [], created: '2026-12-18T00:00:00.000Z', updated: '2026-12-18T00:00:00.000Z', sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1 }, content: 'Invoices monthly.\n' });
    const names = listPublishQueue(project);
    expect(names).toHaveLength(2);
    const queued = names.map(name => JSON.parse(readFileSync(join(publishQueueDir(project), name), 'utf8')) as PublishEntry);
    expect(queued.map(item => item.key).sort()).toEqual(['auth.md', 'billing.md']);
    expect(queued[0].sinks).toEqual(['obsidian']);
  });

  it('writes no queue directory while publishing is off', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '');
    writePage(project, { filename: 'auth.md', frontmatter: { title: 'Auth', tags: [], created: '2026-12-18T00:00:00.000Z', updated: '2026-12-18T00:00:00.000Z', sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1 }, content: 'x\n' });
    expect(existsSync(publishQueueDir(project))).toBe(false);
  });

  it('skips an excluded project by path or by name', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', `other,${project}`);
    enqueuePublish(project, [entry('a.md')]);
    expect(existsSync(publishQueueDir(project))).toBe(false);
  });

  it('skips a linked worktree of an excluded project, and queues it while the project is not excluded', () => {
    const identity = { GIT_AUTHOR_NAME: 'omc', GIT_AUTHOR_EMAIL: 'omc@example.invalid', GIT_COMMITTER_NAME: 'omc', GIT_COMMITTER_EMAIL: 'omc@example.invalid' };
    execFileSync('git', ['-C', project, 'commit', '-q', '--allow-empty', '-m', 'init'], { env: { ...process.env, ...identity } });
    const linkedBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-publish-linked-')));
    try {
      const worktree = join(linkedBase, 'feature');
      execFileSync('git', ['-C', project, 'worktree', 'add', '-q', '-b', 'omc-publish-feature', worktree], { env: { ...process.env, ...identity } });

      // The exclusion names the main repository; the worktree has its own name and path.
      vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', basename(project));
      enqueuePublish(worktree, [entry('a.md', { project: worktree })]);
      expect(existsSync(publishQueueDir(worktree))).toBe(false);

      vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', 'other');
      enqueuePublish(worktree, [entry('a.md', { project: worktree })]);
      expect(listPublishQueue(worktree)).toHaveLength(1);
    } finally {
      rmSync(linkedBase, { recursive: true, force: true });
    }
  });

  it('queues a new project note and not a note that was already saved', async () => {
    const note = { timestamp: 1_700_000_000_000, source: 'manual' as const, category: 'decision', content: 'Use SQLite.' };
    const memory = { version: '1.0.0', projectRoot: project, lastScanned: Date.now(), customNotes: [note], userDirectives: [], hotPaths: [] } as unknown as ProjectMemory;
    await saveProjectMemory(project, memory);
    expect(listPublishQueue(project)).toHaveLength(1);
    const again = { ...memory, customNotes: [note, { ...note, content: 'Use Postgres.', timestamp: 1_700_000_100_000 }] } as ProjectMemory;
    await saveProjectMemory(project, again);
    const names = listPublishQueue(project);
    expect(names).toHaveLength(2);
    const last = JSON.parse(readFileSync(join(publishQueueDir(project), names[1]), 'utf8')) as PublishEntry;
    expect(last.kind).toBe('note');
    expect(last.body).toBe('Use Postgres.');
  });
});

describe('publish exclusion of linked worktrees and subfolders', () => {
  const identity = { GIT_AUTHOR_NAME: 'omc', GIT_AUTHOR_EMAIL: 'omc@example.invalid', GIT_COMMITTER_NAME: 'omc', GIT_COMMITTER_EMAIL: 'omc@example.invalid' };
  let linkedBase: string;
  let worktree: string;

  function git(...args: string[]): void {
    execFileSync('git', ['-C', project, ...args], { env: { ...process.env, ...identity }, windowsHide: true });
  }

  beforeEach(() => {
    mkdirSync(join(project, 'sub'));
    writeFileSync(join(project, 'sub', 'kept.txt'), 'kept\n');
    git('add', 'sub');
    git('commit', '-q', '-m', 'init');
    linkedBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-publish-worktree-')));
    worktree = join(linkedBase, 'feature');
    git('worktree', 'add', '-q', '-b', 'omc-publish-feature', worktree);
  });

  afterEach(() => {
    rmSync(linkedBase, { recursive: true, force: true });
  });

  it('excludes a subfolder by its full path in a linked worktree and in the main repository alike', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', join(project, 'sub'));
    expect(publishEnabled(join(worktree, 'sub'))).toBe(false);
    expect(publishEnabled(join(project, 'sub'))).toBe(false);
    expect(publishEnabled(worktree)).toBe(true);
    expect(publishEnabled(project)).toBe(true);
  });

  it('excludes a linked worktree by its full path, and with OMC_MEMORY=1 also the memory it shares with the main repository', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', worktree);
    expect(publishEnabled(worktree)).toBe(false);
    expect(publishEnabled(project)).toBe(true);
    vi.stubEnv('OMC_MEMORY', '1');
    expect(publishEnabled(project)).toBe(false);
  });

  it('holds back the shared queue in a drain from a linked worktree, and sends it once the worktree is not excluded', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    enqueuePublish(project, [entry('a.md')]);
    expect(listPublishQueue(worktree)).toHaveLength(1);

    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', worktree);
    const held = fakeSink('obsidian');
    await drainPublishQueue(worktree, [held], { sleep: noSleep, log: () => {} });
    expect(held.calls).toEqual([]);
    expect(listPublishQueue(project)).toHaveLength(1);

    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', 'other');
    const sink = fakeSink('obsidian');
    await drainPublishQueue(worktree, [sink], { sleep: noSleep, log: () => {} });
    expect(sink.calls).toEqual(['a.md']);
  });

  it('holds back a checkout whose link to its main repository cannot be read while the list has an entry', () => {
    rmSync(join(project, '.git', 'worktrees', 'feature'), { recursive: true, force: true });
    expect(repoOf(worktree).unresolved).toBe(true);
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', 'other');
    expect(publishEnabled(worktree)).toBe(false);
    expect(publishEnabled(project)).toBe(true);
  });

  it('publishes a checkout whose link cannot be read when the list is empty', () => {
    rmSync(join(project, '.git', 'worktrees', 'feature'), { recursive: true, force: true });
    expect(repoOf(worktree).unresolved).toBe(true);
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', '');
    expect(publishEnabled(worktree)).toBe(true);
    expect(publishEnabled(project)).toBe(true);
  });

  it('keeps the shared memory excluded by the full path of a checkout whose link cannot be read', () => {
    rmSync(join(project, '.git', 'worktrees', 'feature'), { recursive: true, force: true });
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', worktree);
    expect(publishEnabled(project)).toBe(false);
  });

  it('excludes a subfolder of a linked worktree when its main repository is named', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', basename(project));
    expect(publishEnabled(join(worktree, 'sub'))).toBe(false);
  });

  it('reads OMC_MEMORY with surrounding spaces as on, as the memory switch does', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', worktree);
    vi.stubEnv('OMC_MEMORY', '1 ');
    expect(publishEnabled(project)).toBe(false);
  });

  it('reads the link of a checkout named in another letter case only where the file system ignores the case', () => {
    const named = join(worktree, '.git').toUpperCase();
    const ignoresCase = existsSync(named);
    writeFileSync(join(project, '.git', 'worktrees', 'feature', 'gitdir'), `${named}\n`);
    expect(repoOf(worktree).unresolved).toBe(!ignoresCase);
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', basename(project));
    expect(publishEnabled(worktree)).toBe(false);
  });
});

describe('drainMemorySwitch', () => {
  it('takes OMC_MEMORY from settings.json when the shell does not set it, and not when the shell sets it', () => {
    const configDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-publish-config-')));
    try {
      writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_MEMORY: '1' } }));
      expect(drainMemorySwitch({}, configDir)).toBe('1');
      expect(drainMemorySwitch({ OMC_MEMORY: '' }, configDir)).toBeUndefined();
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe('OMC_MEMORY_PUBLISH_EXCLUDE', () => {
  let base: string;
  let secret: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'omc-publish-exclude-'));
    secret = join(base, 'work', 'secret');
    mkdirSync(secret, { recursive: true });
    vi.stubEnv('HOME', base);
    vi.stubEnv('USERPROFILE', base);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function enabledWith(exclude: string, root = secret): boolean {
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', exclude);
    return publishEnabled(root);
  }

  it('does not hold back a project for an entry that is a file, with OMC_MEMORY=1', () => {
    const file = join(base, 'note.txt');
    writeFileSync(file, 'x\n');
    vi.stubEnv('OMC_MEMORY', '1');
    expect(enabledWith(file)).toBe(true);
  });

  it('matches the exact path and the folder name', () => {
    expect(enabledWith(`other, ${secret}`)).toBe(false);
    expect(enabledWith('other, secret')).toBe(false);
  });

  it('ignores trailing separators of a path and of a name', () => {
    expect(enabledWith(`${secret}/`)).toBe(false);
    expect(enabledWith(`${secret}//`)).toBe(false);
    expect(enabledWith('secret/')).toBe(false);
  });

  it('expands a leading ~', () => {
    expect(enabledWith('~/work/secret')).toBe(false);
    expect(enabledWith('~/work/secret/')).toBe(false);
    expect(enabledWith('~', base)).toBe(false);
    expect(enabledWith('~/', base)).toBe(false);
  });

  it('matches through a symlink on either side', () => {
    const link = join(base, 'link');
    symlinkSync(secret, link, 'junction');
    expect(enabledWith(link)).toBe(false);
    expect(enabledWith('~/link/')).toBe(false);
    expect(enabledWith(secret, link)).toBe(false);
    // Both the name the project was opened by and the name of the real folder match.
    expect(enabledWith('link', link)).toBe(false);
    expect(enabledWith('secret', link)).toBe(false);
  });

  it('matches a relative path with the end of the project path, wherever the process runs', () => {
    expect(enabledWith('work/secret')).toBe(false);
    expect(enabledWith('./secret')).toBe(false);
    expect(enabledWith('../work/secret/')).toBe(false);
    expect(enabledWith('ork/secret')).toBe(true);
    expect(enabledWith('other/secret')).toBe(true);
  });

  it('keeps publishing on when no entry matches', () => {
    expect(enabledWith(`other, ${base}, ${join(base, 'work', 'secret-2')}, ${join(secret, 'sub')}, ~/secret, ecret, /, ., ..`)).toBe(true);
  });

  it('does not throw on a path that does not exist, and still reads the entries after it', () => {
    const missing = join(base, 'missing', 'project');
    expect(enabledWith(`${missing}, ~/missing/, ~nobody/x`)).toBe(true);
    expect(enabledWith(`${missing}, ${secret}/`)).toBe(false);
    expect(enabledWith(`${missing}/`, missing)).toBe(false);
  });

  it('resolves no path while publishing is off or the list is empty', () => {
    vi.mocked(safeRealpath).mockClear();
    expect(enabledWith(' , ')).toBe(true);
    vi.stubEnv('OMC_MEMORY_PUBLISH', '');
    expect(enabledWith(`${secret}/`)).toBe(false);
    expect(safeRealpath).not.toHaveBeenCalled();
  });

  it.each([
    ['one volume and file number: one folder under two real paths', [7n, 1n], [7n, 1n], false],
    ['one file number on two volumes: two folders', [7n, 1n], [8n, 1n], true],
    ['an unknown volume: the real paths differ', [0n, 1n], [0n, 1n], true],
    ['unknown file numbers: the real paths differ', [7n, 0n], [7n, 0n], true],
  ])('compares %s', (_name, project_, entry_, enabled) => {
    const other = join(base, 'mount');
    mkdirSync(other);
    const real = vi.mocked(statSync).getMockImplementation()!;
    vi.mocked(statSync).mockImplementation(((path: string, options: object) => {
      const id = path === secret ? project_ : path === other ? entry_ : undefined;
      return id === undefined ? real(path, options) : { dev: id[0], ino: id[1] };
    }) as unknown as typeof statSync);
    try {
      expect(enabledWith(other)).toBe(enabled);
    } finally {
      vi.mocked(statSync).mockImplementation(real);
    }
  });

  it('compares names by the folder listing where the volume has no file numbers', () => {
    const work = join(base, 'work');
    mkdirSync(join(work, 'public'));
    const real = vi.mocked(lstatSync).getMockImplementation()!;
    // Every name in any letter case exists, as on a volume that ignores case, and none has a file number.
    vi.mocked(lstatSync).mockImplementation(((path: string, options: object) => (
      dirname(path) === work ? { dev: 7n, ino: 0n } : real(path, options as { bigint: true })
    )) as unknown as typeof lstatSync);
    try {
      expect(enabledWith('public')).toBe(true);
      expect(enabledWith('work/public')).toBe(true);
      expect(enabledWith('SECRET')).toBe(false);
      if (!existsSync(join(work, 'Secret'))) {
        mkdirSync(join(work, 'Secret'));
        expect(enabledWith('Secret')).toBe(true);
      }
    } finally {
      vi.mocked(lstatSync).mockImplementation(real);
    }
  });

  it('counts the project as excluded when a path cannot be worked out', () => {
    const loop = join(base, 'loop');
    symlinkSync(loop, loop, 'junction');
    expect(enabledWith(loop)).toBe(false);
    expect(enabledWith(join(loop, 'project'))).toBe(false);
    // The real name of the project is not known here, so a name in the list may be it.
    expect(enabledWith('other', loop)).toBe(false);
  });

  it('does not report a path that cannot be worked out as missing', () => {
    const loop = join(base, 'loop');
    const missing = join(base, 'missing');
    symlinkSync(loop, loop, 'junction');
    writeFileSync(join(base, 'notes'), '');
    const belowFile = join(base, 'notes', 'secret');
    expect(missingExcludedPaths({ OMC_MEMORY_PUBLISH_EXCLUDE: `${loop}, ${missing}, ${belowFile}` })).toEqual([missing, belowFile]);
  });

  it('matches another letter case only where the file system does', () => {
    const caseSensitive = !existsSync(join(base, 'WORK'));
    for (const entry of ['Secret', 'Work/SECRET', join(base, 'work', 'Secret')]) expect(enabledWith(entry), entry).toBe(caseSensitive);
  });

  it('matches another Unicode form of a name only where the file system does', () => {
    const cafe = join(base, 'work', 'cafe\u0301');
    mkdirSync(cafe);
    const distinct = !existsSync(join(base, 'work', 'caf\u00e9'));
    for (const entry of ['caf\u00e9', 'work/caf\u00e9', join(base, 'work', 'caf\u00e9')]) expect(enabledWith(entry, cafe), entry).toBe(distinct);
    // The micro sign and the capital mu are one letter to a file system that ignores case, but not to toLowerCase().
    const micro = join(base, 'work', '\u00b5service');
    mkdirSync(micro);
    expect(enabledWith('\u039cSERVICE', micro)).toBe(!existsSync(join(base, 'work', '\u039cSERVICE')));
  });

  it.skipIf(process.platform === 'win32')('keeps a backslash as a part of a name', () => {
    const odd = join(base, 'work', '..\\secret');
    mkdirSync(odd);
    expect(enabledWith('..\\secret/', odd)).toBe(false);
    expect(enabledWith('..\\secret/')).toBe(true);
  });

  it('does not take a file or a broken symlink beside the project for a match', () => {
    writeFileSync(join(base, 'notes'), '');
    symlinkSync(join(base, 'missing'), join(base, 'work', 'gone'), 'junction');
    expect(enabledWith(`notes/secret, gone, ${join(base, 'notes', 'secret')}, ${join(base, 'work', 'gone')}`)).toBe(true);
  });

  it('does not follow a symlink beside the project', () => {
    const loop = join(base, 'work', 'loop');
    symlinkSync(loop, loop, 'junction');
    symlinkSync(secret, join(base, 'work', 'alias'), 'junction');
    expect(enabledWith('loop, loop/secret, alias')).toBe(true);
  });

  it('does not look up a relative path with more parts than the project path in the current directory', () => {
    const deep = [...secret.split(sep).map(() => 'up'), 'secret'].join(sep);
    mkdirSync(join(base, dirname(deep)), { recursive: true });
    symlinkSync(secret, join(base, deep), 'junction');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(base);
    try {
      expect(enabledWith(deep)).toBe(true);
    } finally {
      cwd.mockRestore();
    }
  });

  it('names the first matching entry as it was written, also while publishing is off', () => {
    const env = { OMC_MEMORY_PUBLISH_EXCLUDE: ` other, ./secret/ ,secret, ${secret}` };
    expect(publishExcludedBy(secret, env)).toBe('./secret/');
    expect(publishExcludedBy(join(base, 'work'), env)).toBeUndefined();
  });

  it('does not take a missing folder after a symlink and .. for the folder that the text names', () => {
    mkdirSync(join(base, 'elsewhere', 'other'), { recursive: true });
    symlinkSync(join(base, 'elsewhere', 'other'), join(base, 'work', 'link'), 'junction');
    // POSIX: the entry leads to elsewhere/secret, which does not exist. Windows drops `link\\..` from the text first.
    expect(enabledWith(`${base}/work/link/../secret`)).toBe(process.platform !== 'win32');
  });

  it('follows a symlink before the .. after it', () => {
    mkdirSync(join(base, 'work', 'other'));
    symlinkSync(join(base, 'work', 'other'), join(base, 'link'), 'junction');
    // POSIX goes up from the target of the link; Windows drops `link\\..` from the text first.
    const enabled = process.platform === 'win32';
    expect(enabledWith(`${base}/link/../secret`)).toBe(enabled);
    expect(enabledWith('~/link/../secret')).toBe(enabled);
  });

  it('expands ~ with the environment it was given', () => {
    const env = { OMC_MEMORY_PUBLISH: '1', OMC_MEMORY_PUBLISH_EXCLUDE: '~/secret', HOME: join(base, 'work'), USERPROFILE: join(base, 'work') };
    expect(publishEnabled(secret, env)).toBe(false);
  });
});

describe('enqueuePublish', () => {
  it('queues a sink list taken from the switches that are on', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
    expect(enabledSinks()).toEqual(['obsidian', 'gbrain']);
    enqueuePublish(project, [entry('a.md')]);
    const queued = JSON.parse(readFileSync(join(publishQueueDir(project), listPublishQueue(project)[0]), 'utf8')) as PublishEntry;
    expect(queued.sinks).toEqual(['obsidian', 'gbrain']);
  });

  it('does not queue a page imported from gbrain for gbrain, and still queues it for the other sinks', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
    enqueuePublish(project, [entry('imported.md', { sources: ['import:gbrain:0123456789ab'] }), entry('own.md')]);
    const queued = listPublishQueue(project).map(name => JSON.parse(readFileSync(join(publishQueueDir(project), name), 'utf8')) as PublishEntry);
    expect(Object.fromEntries(queued.map(item => [item.key, item.sinks]))).toEqual({ 'imported.md': ['obsidian'], 'own.md': ['obsidian', 'gbrain'] });
  });

  it('queues nothing for a gbrain page when gbrain is its only sink', () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', '');
    vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
    enqueuePublish(project, [entry('imported.md', { sources: ['import:gbrain:0123456789ab'] })]);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('keeps 50 entries written in parallel batches, one file per entry', () => {
    for (let batch = 0; batch < 5; batch++) {
      enqueuePublish(project, Array.from({ length: 10 }, (_, index) => entry(`page-${batch}-${index}.md`)));
    }
    expect(listPublishQueue(project)).toHaveLength(50);
  });

  it('drops the oldest entry past the cap and logs it', () => {
    enqueuePublish(project, Array.from({ length: PUBLISH_QUEUE_MAX + 1 }, (_, index) => entry(`page-${index}.md`)));
    expect(listPublishQueue(project)).toHaveLength(PUBLISH_QUEUE_MAX);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('dropped the oldest entry'));
  });

  it('keeps the write of the page when the queue cannot be written', () => {
    writeFileSync(join(project, '.omc'), 'not a directory');
    expect(() => enqueuePublish(project, [entry('a.md')])).not.toThrow();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not queue'));
  });
});

describe('switches read from settings.json', () => {
  let settingsEnv: typeof import('../../../cli/settings-env.js');
  let configRoot: string;

  beforeAll(async () => {
    configRoot = mkdtempSync(join(tmpdir(), 'omc-publish-settings-'));
    // Importing the module loads the real settings.json unless the skip flag is set; the test loads its own file.
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    settingsEnv = await import('../../../cli/settings-env.js');
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    rmSync(configRoot, { recursive: true, force: true });
  });

  /** The environment that omc builds from a settings.json whose `env` is `env`, starting from an empty shell. */
  function loadedFrom(name: string, env: Record<string, string>): NodeJS.ProcessEnv {
    const dir = join(configRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env }));
    const loaded: NodeJS.ProcessEnv = {};
    settingsEnv.loadSettingsSwitches({
      env: loaded, argv: ['node', 'omc', 'memory', 'publish'], configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
    });
    return loaded;
  }

  it('skips the excluded project and queues the same project when the exclude list is not set', () => {
    const switches = { OMC_MEMORY_PUBLISH: '1', OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT: '/unused/vault' };
    enqueuePublish(project, [entry('a.md')], loadedFrom('excluded', { ...switches, OMC_MEMORY_PUBLISH_EXCLUDE: project }));
    expect(existsSync(publishQueueDir(project))).toBe(false);

    enqueuePublish(project, [entry('a.md')], loadedFrom('included', switches));
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('queues nothing of a source session that is off-record when OMC_OFF_RECORD is set only in settings.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'omc-publish-marker-'));
    try {
      // The marker is where the session wrote it: the Jev state under HOME.
      setOffRecord({ sessionId: 'session-off', offRecord: true }, { OMC_OFF_RECORD: '1', HOME: home });
      // The environment of an omc command: its shell (HOME) and the switches that settings.json loads.
      const env = { HOME: home, ...loadedFrom('off-record', { OMC_MEMORY_PUBLISH: '1', OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT: '/unused/vault', OMC_OFF_RECORD: '1' }) };
      enqueuePublish(project, [entry('a.md', { sources: ['session-off'] })], env);
      expect(existsSync(publishQueueDir(project))).toBe(false);

      // Control: a source session that is on record is queued with the same settings.
      enqueuePublish(project, [entry('b.md', { sources: ['session-on'] })], env);
      expect(listPublishQueue(project)).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('stored secrets in a queued entry', () => {
  const value = 'invented-stored-value-4417';
  let omcHome: string;

  beforeEach(() => {
    omcHome = mkdtempSync(join(tmpdir(), 'omc-publish-secrets-'));
    vi.stubEnv('OMC_HOME', omcHome);
    // The store is read whatever the tool switches say: OMC_ENABLE_TOOLS is unset here.
    vi.stubEnv('OMC_ENABLE_TOOLS', '');
  });

  afterEach(() => {
    rmSync(omcHome, { recursive: true, force: true });
  });

  it('masks a stored value in the queued entry', () => {
    setSecret(join(omcHome, 'secrets'), { name: 'PUBLISH_TEST_VALUE', kind: 'protected', value });
    enqueuePublish(project, [entry('a.md', { body: `the token is ${value} in this note` })]);
    const text = readFileSync(join(publishQueueDir(project), listPublishQueue(project)[0]), 'utf8');
    expect(text).not.toContain(value);
    expect(text).toContain('[REDACTED]');
  });

  it('holds the entry while the secret store cannot be read', () => {
    mkdirSync(join(omcHome, 'secrets'), { recursive: true });
    writeFileSync(join(omcHome, 'secrets', 'store.json'), '{');
    enqueuePublish(project, [entry('a.md')]);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('keeps a queued entry while the secret store cannot be read, and sends it once the store reads again', async () => {
    setSecret(join(omcHome, 'secrets'), { name: 'PUBLISH_TEST_VALUE', kind: 'protected', value });
    enqueuePublish(project, [entry('a.md')]);
    const store = join(omcHome, 'secrets', 'store.json');
    const readable = readFileSync(store, 'utf8');
    writeFileSync(store, '{');
    const sink = fakeSink('obsidian');
    const report = await drainPublishQueue(project, [sink], { sleep: noSleep, log: () => {} });
    expect(sink.calls).toEqual([]);
    expect(report.stopped.obsidian).toBe('the secret store cannot be read');
    expect(listPublishQueue(project)).toHaveLength(1);

    writeFileSync(store, readable);
    await drainPublishQueue(project, [sink], { sleep: noSleep, log: () => {} });
    expect(sink.calls).toEqual(['a.md']);
    expect(listPublishQueue(project)).toEqual([]);
  });
});

describe('drainPublishQueue', () => {
  it.each([
    ['of an excluded project', 'sibling', 'sibling', 1],
    ['of a project whose folder is gone, while there is an exclude list', 'gone', 'other', 1],
    ['of a project whose folder is a file now, while there is an exclude list', 'file', 'other', 1],
    ['of a project whose folder is gone, without an exclude list', 'gone', ' , ', 0],
  ])('looks at the project of each entry in a shared queue: %s', async (_name, folder, exclude, left) => {
    enqueuePublish(project, [entry('a.md'), entry('b.md')]);
    mkdirSync(join(project, 'sibling'));
    writeFileSync(join(project, 'file'), '');
    const [name] = listPublishQueue(project);
    const file = join(publishQueueDir(project), name);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), project: join(project, folder) }));
    const sink = fakeSink('obsidian');
    await drainPublishQueue(project, [sink], { sleep: noSleep, log: () => {}, env: { OMC_MEMORY_PUBLISH_EXCLUDE: exclude } });
    expect(sink.calls).toEqual(left === 1 ? ['b.md'] : ['a.md', 'b.md']);
    expect(listPublishQueue(project)).toHaveLength(left);
  });

  it('keeps an entry whose project becomes excluded while a sink waits for its next attempt', async () => {
    enqueuePublish(project, [entry('a.md')]);
    const env: NodeJS.ProcessEnv = {};
    const sink = fakeSink('obsidian', [{ kind: 'retry', reason: 'busy' }]);
    const report = await drainPublishQueue(project, [sink], { sleep: async () => { env.OMC_MEMORY_PUBLISH_EXCLUDE = project; }, log: () => {}, env });
    expect(sink.calls).toEqual(['a.md']);
    expect(report).toEqual({ published: 0, skipped: 0, stopped: {}, held: [] });
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('writes a sink progress into the queue file during the pass, so the next pass finds it', async () => {
    enqueuePublish(project, [entry('a.md')]);
    const sink: PublishSink = {
      name: 'obsidian',
      async publish(_item, progress) {
        progress?.({ notionPage: 'page-9' });
        return { kind: 'stop', reason: 'paused for the test' };
      },
    };
    await drainPublishQueue(project, [sink], { sleep: noSleep, log: () => {} });
    const [name] = listPublishQueue(project);
    expect(JSON.parse(readFileSync(join(publishQueueDir(project), name), 'utf8')).notionPage).toBe('page-9');
  });

  it('publishes every entry once and empties the queue', async () => {
    enqueuePublish(project, [entry('a.md'), entry('b.md')]);
    const sink = fakeSink('obsidian');
    await drainPublishQueue(project, [sink], { sleep: noSleep });
    expect(sink.calls).toEqual(['a.md', 'b.md']);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('retries a failing sink with waits of 1 s and 2 s', async () => {
    enqueuePublish(project, [entry('a.md')]);
    const sink = fakeSink('obsidian', [{ kind: 'retry', reason: 'busy' }, { kind: 'retry', reason: 'busy' }]);
    const waits: number[] = [];
    await drainPublishQueue(project, [sink], { sleep: async ms => { waits.push(ms); } });
    expect(sink.calls).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('honours Retry-After, then stops the sink and keeps the entry queued once the retries are spent', async () => {
    enqueuePublish(project, [entry('a.md')]);
    const hint: PublishResult = { kind: 'retry', reason: 'slow', retryAfterMs: 0 };
    const sink = fakeSink('obsidian', Array.from({ length: 10 }, () => hint));
    const waits: number[] = [];
    const report = await drainPublishQueue(project, [sink], { sleep: async ms => { waits.push(ms); } });
    expect(sink.calls).toHaveLength(6);
    expect(waits).toEqual([0, 0, 0, 0, 0]);
    expect(report.stopped.obsidian).toContain('gave up on a.md after 5 retries');
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('stops a sink on a stop result and keeps its entries queued', async () => {
    enqueuePublish(project, [entry('a.md'), entry('b.md')]);
    const sink = fakeSink('obsidian', [{ kind: 'stop', reason: 'gbrain binary missing' }]);
    await drainPublishQueue(project, [sink], { sleep: noSleep });
    expect(sink.calls).toEqual(['a.md']);
    expect(listPublishQueue(project)).toHaveLength(2);
  });

  it('keeps an entry for a sink that was not given to this drain', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
    enqueuePublish(project, [entry('a.md')]);
    const sink = fakeSink('obsidian');
    await drainPublishQueue(project, [sink], { sleep: noSleep });
    expect(listPublishQueue(project)).toHaveLength(1);
    const remaining = JSON.parse(readFileSync(join(publishQueueDir(project), listPublishQueue(project)[0]), 'utf8')) as PublishEntry;
    expect(remaining.sinks).toEqual(['gbrain']);
  });

  it('removes an unreadable queue file and publishes the rest', async () => {
    enqueuePublish(project, [entry('a.md')]);
    writeFileSync(join(publishQueueDir(project), '9999999999999-000000000000.json'), '{not json');
    const sink = fakeSink('obsidian');
    await drainPublishQueue(project, [sink], { sleep: noSleep });
    expect(sink.calls).toEqual(['a.md']);
    expect(readdirSync(publishQueueDir(project))).toEqual([]);
  });
});
