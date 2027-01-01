/**
 * The publish queue: entries on disk, the drain with its retries, and the hooks that queue a stored page or note.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writePage } from '../../../hooks/wiki/storage.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../../hooks/project-memory/types.js';
import { REGISTRY } from '../../../features/feature-panel/registry.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { setSecret } from '../../../../scripts/lib/secret-store.mjs';
import { drainPublishQueue, type PublishResult, type PublishSink } from '../drain.js';
import {
  PUBLISH_QUEUE_MAX,
  enabledSinks,
  enqueuePublish,
  listPublishQueue,
  publishQueueDir,
  type PublishEntry,
} from '../queue.js';

vi.mock('../drainer.js', async importOriginal => ({ ...(await importOriginal<typeof import('../drainer.js')>()), startPublishDrain: () => {} }));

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
