import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCorpus,
  defaultCorpusRun,
  listCorpora,
  primeCorpus,
  queryCorpus,
  rebuildCorpus,
} from '../../scripts/lib/observation-corpus.mjs';
import { closeEvents, insertObservation, openEvents } from '../../scripts/lib/observation-store.mjs';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';

const reply = (result: string) => ({ code: 0, stdout: JSON.stringify({ is_error: false, result }), stderr: '', error: null, timedOut: false });

// The flags that keep a corpus session free of tools, MCP servers and settings. Both calls must carry them as one block.
const NO_TOOLS_SESSION = ['--tools', '', '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--permission-mode', 'plan', '--output-format', 'json'];

function expectNoToolsSession(args: string[]) {
  const at = args.indexOf('--tools');
  expect(at).toBeGreaterThan(-1);
  expect(args.slice(at, at + NO_TOOLS_SESSION.length)).toEqual(NO_TOOLS_SESSION);
}

describe('default corpus model call', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-corpus-run-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('kills a call that runs past its time limit and reports it as timed out', async () => {
    const binary = join(root, 'slow-claude');
    writeFileSync(binary, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(binary, 0o755);

    const result = await defaultCorpusRun({ args: [], cwd: root, prompt: 'question', timeoutMs: 200, binary });

    expect(result.timedOut).toBe(true);
    expect(result.code).toBeNull();
  });
});

describe('observation corpora (knowledge agent)', () => {
  let root: string;
  let omcRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-corpus-'));
    omcRoot = join(root, '.omc');
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth uses jwt', narrative: 'short tokens', files: 'src/auth.ts', concepts: 'auth' });
      insertObservation(db, 's1', 2000, { type: 'bugfix', title: 'auth crash', narrative: 'null user', files: 'src/auth.ts', concepts: 'auth' });
      insertObservation(db, 's1', 3000, { type: 'decision', title: 'cache policy', narrative: 'lru', files: 'src/cache.ts', concepts: 'cache' });
    } finally {
      closeEvents(db);
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // The Jev log folder holds the off-record markers; each test points it at a folder of its own.
  const jevFolder = () => join(realpathSync.native(root), 'jev');

  function seedRow(session: string, title: string) {
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, session, 4000, { type: 'decision', title, narrative: 'x', files: 'x', concepts: 'x' });
    } finally {
      closeEvents(db);
    }
  }

  it('writes a corpus file that keeps only the rows of the filters', () => {
    const result = buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { query: 'auth', types: ['decision'], limit: 50 } });

    expect(result.count).toBe(1);
    const file = JSON.parse(readFileSync(join(omcRoot, 'corpora', 'auth.json'), 'utf8'));
    expect(file.observations.map((o: { title: string }) => o.title)).toEqual(['auth uses jwt']);
    expect(file.filters).toMatchObject({ query: 'auth', types: ['decision'], limit: 50 });
  });

  it('leaves the observations of an off-record session out of the corpus', () => {
    // The off-record lookup reads the home directory and the Jev log directory from the environment: point them at this test's root and restore them after.
    const home = realpathSync.native(root);
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_JEV_LOG_DIR: process.env.OMC_JEV_LOG_DIR };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.OMC_JEV_LOG_DIR;
    try {
      setOffRecord({ sessionId: 's-off', offRecord: true }, { OMC_OFF_RECORD: '1', HOME: home, USERPROFILE: home });
      const db = openEvents(omcRoot)!;
      try {
        insertObservation(db, 's-off', 1000, { type: 'decision', title: 'off record title', narrative: 'x', files: 'x', concepts: 'x' });
        insertObservation(db, 's-on', 2000, { type: 'decision', title: 'on record title', narrative: 'x', files: 'x', concepts: 'x' });
      } finally {
        closeEvents(db);
      }

      const result = buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });

      // The three rows seeded by beforeEach stay; only the off-record row is left out.
      expect(result.count).toBe(4);
      const text = readFileSync(join(omcRoot, 'corpora', 'auth.json'), 'utf8');
      expect(text).toContain('on record title');
      expect(text).not.toContain('off record title');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('reads the observations from the events root and writes the corpus under the corpora root', () => {
    const corporaRoot = join(root, 'memory', '.omc');

    const result = buildCorpus({ omcRoot: corporaRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });

    expect(result.count).toBe(3);
    expect(existsSync(join(corporaRoot, 'corpora', 'auth.json'))).toBe(true);
    expect(existsSync(join(omcRoot, 'corpora'))).toBe(false);
  });

  it('primes a corpus with a session that persists, in the corpus directory', async () => {
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });
    const runModel = vi.fn(async () => reply('primed'));

    const { sessionId } = await primeCorpus({ omcRoot, name: 'auth', runModel, sessionId: '11111111-2222-4333-8444-555555555555' });

    const call = runModel.mock.calls[0][0];
    expect(call.args).toEqual(expect.arrayContaining(['--session-id', sessionId, '--name', 'omc-corpus-auth']));
    expect(call.args).not.toContain('--no-session-persistence');
    expectNoToolsSession(call.args);
    expect(call.cwd).toBe(join(omcRoot, 'corpora', 'auth'));
    expect(JSON.parse(readFileSync(join(omcRoot, 'corpora', 'auth', 'metadata.json'), 'utf8')).session_id).toBe(sessionId);
  });

  it('answers a question by resuming the primed session', async () => {
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });
    await primeCorpus({ omcRoot, name: 'auth', runModel: async () => reply('ok'), sessionId: '11111111-2222-4333-8444-555555555555' });
    const runModel = vi.fn(async () => reply('because of tokens'));

    const result = await queryCorpus({ omcRoot, name: 'auth', question: 'why jwt?', runModel });

    expect(result.answer).toBe('because of tokens');
    expect(runModel.mock.calls[0][0].args).toEqual(expect.arrayContaining(['--resume', '11111111-2222-4333-8444-555555555555']));
    expectNoToolsSession(runModel.mock.calls[0][0].args);
  });

  it('reprimes once when claude reports that the session is gone, then answers', async () => {
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });
    await primeCorpus({ omcRoot, name: 'auth', runModel: async () => reply('ok'), sessionId: '11111111-2222-4333-8444-555555555555' });
    const runModel = vi.fn()
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'No conversation found with session ID: 11111111-2222-4333-8444-555555555555', error: null, timedOut: false })
      .mockResolvedValueOnce(reply('new session'))
      .mockResolvedValueOnce(reply('answer'));

    const result = await queryCorpus({ omcRoot, name: 'auth', question: 'why jwt?', runModel });

    expect(runModel).toHaveBeenCalledTimes(3);
    expect(runModel.mock.calls[1][0].args).toContain('--session-id');
    expect(result.reprimed).toBe(true);
    expect(result.answer).toBe('answer');
  });

  it('refuses a query on a corpus that was never primed', async () => {
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });

    await expect(queryCorpus({ omcRoot, name: 'auth', question: 'x', runModel: vi.fn() })).rejects.toThrow(/not primed/);
  });

  it('lists corpora with their row count and primed state', async () => {
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { query: 'auth', limit: 50 } });
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'cache', filters: { query: 'cache', limit: 50 } });
    await primeCorpus({ omcRoot, name: 'auth', runModel: async () => reply('ok'), sessionId: '11111111-2222-4333-8444-555555555555' });

    expect(listCorpora(omcRoot)).toEqual([
      { name: 'auth', count: 2, primed: true },
      { name: 'cache', count: 1, primed: false },
    ]);
  });

  it('rebuilds the file and primes a new session', async () => {
    const first = await rebuildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { query: 'auth', limit: 50 }, runModel: async () => reply('ok') });

    expect(first.count).toBe(2);
    expect(existsSync(join(omcRoot, 'corpora', 'auth', 'metadata.json'))).toBe(true);
  });

  it('rebuilds with the saved filters when no filter is given', async () => {
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { query: 'auth', limit: 50 } });

    const rebuilt = await rebuildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: {}, runModel: async () => reply('ok') });

    expect(rebuilt.count).toBe(2);
    expect(JSON.parse(readFileSync(join(omcRoot, 'corpora', 'auth.json'), 'utf8')).filters).toMatchObject({ query: 'auth', limit: 50 });
  });

  it('takes a bare end date to mean the whole day', () => {
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, 's2', Date.UTC(2026, 11, 22, 0, 0, 0), { type: 'decision', title: 'day start', narrative: 'x', files: 'x', concepts: 'x' });
      insertObservation(db, 's2', Date.UTC(2026, 11, 22, 23, 59, 59, 999), { type: 'decision', title: 'day end', narrative: 'x', files: 'x', concepts: 'x' });
      insertObservation(db, 's2', Date.UTC(2026, 11, 23, 0, 0, 0), { type: 'decision', title: 'next day', narrative: 'x', files: 'x', concepts: 'x' });
    } finally {
      closeEvents(db);
    }

    const result = buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'day', filters: { dateStart: '2026-12-22', dateEnd: '2026-12-22' } });

    expect(result.count).toBe(2);
    const file = JSON.parse(readFileSync(join(omcRoot, 'corpora', 'day.json'), 'utf8'));
    expect(file.observations.map((o: { title: string }) => o.title)).toEqual(['day end', 'day start']);
  });

  it('rejects a corpus name that is not a plain slug', () => {
    expect(() => buildCorpus({ omcRoot, eventsRoot: omcRoot, name: '../escape', filters: {} })).toThrow(TypeError);
  });

  it('does not send the observations of a session switched off-record after the corpus was built', async () => {
    const jev = jevFolder();
    vi.stubEnv('OMC_JEV_LOG_DIR', jev);
    seedRow('s-later', 'later off title');
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });
    setOffRecord({ sessionId: 's-later', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jev });
    const runModel = vi.fn(async () => reply('primed'));

    await primeCorpus({ omcRoot, name: 'auth', runModel, sessionId: '11111111-2222-4333-8444-555555555555' });

    const prompt = runModel.mock.calls[0][0].prompt;
    expect(prompt).toContain('auth uses jwt');
    expect(prompt).not.toContain('later off title');
  });

  it('sends no observation of any session when the folder of the off-record markers cannot be read', async () => {
    const jev = jevFolder();
    mkdirSync(jev, { recursive: true });
    vi.stubEnv('OMC_JEV_LOG_DIR', jev);
    seedRow('s-unreadable', 'unreadable marker title');
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });
    // A file where the marker folder belongs: no marker can be read, so every session counts as off-record.
    writeFileSync(join(jev, 'off-record'), '');
    const runModel = vi.fn(async () => reply('primed'));

    await primeCorpus({ omcRoot, name: 'auth', runModel, sessionId: '11111111-2222-4333-8444-555555555555' });

    const prompt = runModel.mock.calls[0][0].prompt;
    expect(prompt).not.toContain('auth uses jwt');
    expect(prompt).not.toContain('unreadable marker title');
    expect(prompt).toContain('"observations": []');
  });

  it('primes again before a question when a session of the corpus was switched off-record since priming', async () => {
    const jev = jevFolder();
    vi.stubEnv('OMC_JEV_LOG_DIR', jev);
    seedRow('s-later', 'later off title');
    buildCorpus({ omcRoot, eventsRoot: omcRoot, name: 'auth', filters: { limit: 50 } });
    await primeCorpus({ omcRoot, name: 'auth', runModel: async () => reply('ok'), sessionId: '11111111-2222-4333-8444-555555555555' });
    setOffRecord({ sessionId: 's-later', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jev });
    const runModel = vi.fn(async () => reply('because of tokens'));

    const result = await queryCorpus({ omcRoot, name: 'auth', question: 'why jwt?', runModel });

    // The session primed before the switch holds the row, and a resumed session sends its transcript again: the corpus is primed anew first.
    expect(result.reprimed).toBe(true);
    expect(result.answer).toBe('because of tokens');
    expect(runModel).toHaveBeenCalledTimes(2);
    const prime = runModel.mock.calls[0][0];
    const question = runModel.mock.calls[1][0];
    expect(prime.prompt).toContain('auth uses jwt');
    expect(prime.prompt).not.toContain('later off title');
    const primedId = prime.args[prime.args.indexOf('--session-id') + 1];
    expect(question.args).toEqual(expect.arrayContaining(['--resume', primedId]));
  });
});
