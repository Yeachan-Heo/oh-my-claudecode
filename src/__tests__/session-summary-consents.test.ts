// Session summaries under the two switches (observer and auto memory) and under every pair of consents, and a summary written from a
// linked worktree that is removed afterwards. The project of every test is a git repository. Every home, config and state directory is
// temporary; each test builds its own environment, and the auto memory consent is written where `consent on|off` writes it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { autoMemoryDir, autoMemoryEnabled, storeLocationOf } from '../../scripts/lib/auto-memory-store.mjs';
import { memoryOmcRoot } from '../../scripts/lib/memory-root.mjs';
import { appendEvent, closeEvents, openEvents, sessionSummaryRows } from '../../scripts/lib/observation-store.mjs';
// @ts-expect-error the observer is a standalone JavaScript module without a declaration file
import { IDLE_CLOSE_MS, runObserver } from '../../scripts/lib/observer.mjs';
// @ts-expect-error the auto memory entry point is a standalone JavaScript module without a declaration file
import { runRebuild } from '../../scripts/auto-memory.mjs';

// The variables the tests set or remove. They are restored after every test.
const KEYS = [
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'OMC_STATE_DIR',
  'OMC_MEMORY',
  'OMC_OBSERVATIONS',
  'OMC_AUTO_MEMORY',
  'OMC_BACKGROUND_BACKEND',
  'OMC_CLAUDE_CHILD_BIN',
] as const;
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'OMC Test',
  GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
  GIT_COMMITTER_NAME: 'OMC Test',
  GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
};
const NOW = Date.UTC(2027, 0, 2, 10);
// Past the idle time of the observer: a session with no newer event is closed, so its partial batch is summarized.
const LATER = NOW + IDLE_CLOSE_MS * 2;
const SUMMARY_XML = '<observation><type>decision</type><title>t</title><narrative>n</narrative><files></files><concepts>c</concepts></observation>'
  + '<summary><investigated>looked</investigated><learned></learned><completed></completed><notes></notes></summary>';
const answer = (text: string) => ({
  code: 0,
  stdout: JSON.stringify({ type: 'result', is_error: false, result: text }),
  stderr: '',
  error: null,
  timedOut: false,
});

let base: string;
let project: string;
let omcRoot: string;
const saved = new Map<string, string | undefined>();

function git(args: string[]): void {
  execFileSync('git', args, { cwd: project, env: { ...process.env, ...GIT_IDENTITY }, stdio: 'ignore' });
}

/** The environment of one test: the process environment, with the observer and memory switches set as named. */
function envWith(memory: boolean, observer: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, OMC_JEV_LOG_DIR: join(base, 'jev') };
  if (memory) env.OMC_MEMORY = '1';
  if (observer) env.OMC_OBSERVATIONS = '1';
  return env;
}

/** Writes the auto memory consent of the project the way `consent on|off` does: its entry in the consent file of the config directory. */
function setConsent(on: boolean): void {
  const file = join(base, 'claude', '.omc', 'auto-memory-consent.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ [basename(autoMemoryDir('/omc', project))]: on }, null, 2));
}

/** Appends one tool call of a session to the events database of the checkout, which the observer reads. */
function recordCall(session: string, ts: number): void {
  const db = openEvents(omcRoot);
  if (db === null) throw new Error('the events database cannot be opened');
  try {
    appendEvent(db, { session, ts, tool: 'Bash', paths: null, command: 'ls', exit_code: 0, result_tail: '' });
  } finally {
    closeEvents(db);
  }
}

/** Writes an extract of a session into the auto memory store of the project, where the rebuild imports it under OMC_MEMORY=1. */
async function writeExtract(session: string, env: NodeJS.ProcessEnv): Promise<void> {
  const location = await storeLocationOf(project, env);
  if (location === null) throw new Error('the memory location of the project is refused');
  mkdirSync(join(location.dir, 'raw'), { recursive: true });
  writeFileSync(join(location.dir, 'raw', `${session}.md`), `extract of ${session}`);
}

/** The session summary rows of the store the summaries of the switch go to: the memory location of the project under OMC_MEMORY=1, else the state root. */
async function storedSummaries(memory: boolean): Promise<ReturnType<typeof sessionSummaryRows>> {
  const root = memory ? await memoryOmcRoot(project) : omcRoot;
  const db = root === null ? null : openEvents(root);
  if (db === null) return [];
  try {
    return sessionSummaryRows(db, { limit: 1000 });
  } finally {
    closeEvents(db);
  }
}

/** The producer of each stored session: a session has one producer, so one entry per session. */
function producersOf(rows: ReturnType<typeof sessionSummaryRows>): Record<string, string> {
  return Object.fromEntries(rows.map((row) => [row.session, row.producer]));
}

beforeEach(() => {
  for (const key of KEYS) saved.set(key, process.env[key]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-summary-consents-')));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = join(base, 'claude');
  process.env.OMC_STATE_DIR = join(base, 'state');
  // A missing binary: no test starts the real `claude` from PATH, and the child fails as a failed model call.
  process.env.OMC_CLAUDE_CHILD_BIN = join(base, 'no-such-claude');
  for (const key of ['CLAUDE_PLUGIN_ROOT', 'OMC_MEMORY', 'OMC_OBSERVATIONS', 'OMC_AUTO_MEMORY', 'OMC_BACKGROUND_BACKEND'] as const) {
    delete process.env[key];
  }
  project = join(base, 'project');
  mkdirSync(project, { recursive: true });
  git(['init', '-q']);
  git(['commit', '-q', '--allow-empty', '-m', 'initial']);
  omcRoot = join(base, 'omc');
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

describe('session summaries under the two switches and every pair of consents', () => {
  // [OMC_MEMORY=1, observer switch, auto memory consent]: all eight combinations, so every pair of the three consents appears.
  const CONSENTS: Array<[boolean, boolean, boolean]> = [
    [false, false, false],
    [false, false, true],
    [false, true, false],
    [false, true, true],
    [true, false, false],
    [true, false, true],
    [true, true, false],
    [true, true, true],
  ];

  it.each(CONSENTS)('OMC_MEMORY %s, observer %s, auto memory %s', async (memory, observer, auto) => {
    const env = envWith(memory, observer);
    recordCall('obs-sess', NOW);
    await writeExtract('auto-sess', env);
    setConsent(auto);

    const observed = await runObserver({ omcRoot, directory: project, env, now: LATER, runModel: async () => answer(SUMMARY_XML) });
    expect(observed.status).toBe(observer ? 'done' : 'off');

    const rebuilt = await runRebuild({ project, env, now: LATER });
    expect(rebuilt.status).toBe(auto ? 'ok' : 'off');
    // The extract is imported only when the rebuild runs and OMC_MEMORY=1 names the store it goes to.
    expect(rebuilt.imported).toBe(memory && auto ? 1 : undefined);

    // The observer summary goes to the store of the switch; the extract goes to the memory store only under OMC_MEMORY=1.
    const expected: Record<string, string> = {};
    if (observer) expected['obs-sess'] = 'observer';
    if (memory && auto) expected['auto-sess'] = 'extract';
    expect(producersOf(await storedSummaries(memory))).toEqual(expected);
  });
});

describe('the auto memory switch', () => {
  it('is off without consent, OMC_AUTO_MEMORY=1 turns it on, and OMC_AUTO_MEMORY=0 overrides a consent', () => {
    const env = envWith(false, false);
    expect(autoMemoryEnabled(env, project)).toBe(false);
    expect(autoMemoryEnabled({ ...env, OMC_AUTO_MEMORY: '1' }, project)).toBe(true);

    setConsent(true);
    expect(autoMemoryEnabled(env, project)).toBe(true);
    expect(autoMemoryEnabled({ ...env, OMC_AUTO_MEMORY: '0' }, project)).toBe(false);
  });

  it('a rebuild without consent reads and writes nothing, even with an extract in the store', async () => {
    const env = envWith(true, true);
    await writeExtract('auto-sess', env);
    recordCall('obs-sess', NOW);
    await runObserver({ omcRoot, directory: project, env, now: LATER, runModel: async () => answer(SUMMARY_XML) });

    expect(await runRebuild({ project, env, now: LATER })).toEqual({ status: 'off' });
    expect(producersOf(await storedSummaries(true))).toEqual({ 'obs-sess': 'observer' });
  });
});

describe('a summary written from a linked worktree', () => {
  it('stays with the project after the worktree is removed, and a session keeps one summary', async () => {
    const worktree = join(base, 'worktree');
    git(['worktree', 'add', '--detach', worktree]);
    const env = envWith(true, true);

    recordCall('wt-sess', NOW);
    const first = await runObserver({ omcRoot, directory: worktree, env, now: LATER, runModel: async () => answer(SUMMARY_XML) });
    expect(first.status).toBe('done');
    // The store of a linked worktree is the store of its repository.
    expect(await memoryOmcRoot(worktree)).toBe(await memoryOmcRoot(project));
    const written = await storedSummaries(true);
    expect(written).toEqual([expect.objectContaining({ session: 'wt-sess', producer: 'observer', checkout: worktree })]);

    git(['worktree', 'remove', '--force', worktree]);
    expect(existsSync(worktree)).toBe(false);

    // A later batch of the same session, and a new session, are summarized from the checkout after the removal.
    recordCall('wt-sess', NOW + 1000);
    recordCall('main-sess', NOW);
    const second = await runObserver({ omcRoot, directory: project, env, now: LATER + 1000, runModel: async () => answer(SUMMARY_XML) });
    expect(second.status).toBe('done');

    const rows = await storedSummaries(true);
    expect(rows.map((row) => row.session).sort()).toEqual(['main-sess', 'wt-sess']);
    const session = rows.filter((row) => row.session === 'wt-sess');
    expect(session).toHaveLength(1);
    expect(session[0].producer).toBe('observer');
    expect(session[0].batches).toHaveLength(2);
    expect(rows.find((row) => row.session === 'main-sess')).toMatchObject({ producer: 'observer', checkout: project });
  });
});
