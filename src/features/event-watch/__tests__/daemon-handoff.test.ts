import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announceDaemonCode } from '../../../lib/daemon-code.js';
import { createJournal, ruleRunsFile } from '../../event-rules/journal.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';
import { isProcessAlive, runForeground, runningDaemon, startBackground, stopBackground } from '../daemon.js';
import { createGithubState, observeGithub, saveGithubHandoff, type GhExec } from '../github.js';
import type { WatchDeps, WatchOptions } from '../loop.js';
import { eventWatchDaemonFile, subscriptionStateFile } from '../paths.js';
import { createStatusState, observeGithubStatus, saveStatusHandoff } from '../statuspage.js';
import type { WatchEvent } from '../types.js';

// Counts the writes of a daemon record and makes the write numbered `failAt` throw; 0 makes none fail.
const recordWrites = vi.hoisted(() => ({ count: 0, failAt: 0 }));
vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (args[0].endsWith('daemon.json')) {
        recordWrites.count += 1;
        if (recordWrites.count === recordWrites.failAt) throw new Error('daemon record write failed');
      }
      return actual.atomicWriteFileSync(...args);
    },
  };
});

const REPO = 'owner/app';
const HANDOFF_FILE_NAME = 'github-handoff.json';
const STATUS_HANDOFF_FILE_NAME = 'status-handoff.json';

let home: string;

function handoffFile(): string {
  return getGlobalOmcStatePath('event-watch', HANDOFF_FILE_NAME);
}

function statusHandoffFile(): string {
  return getGlobalOmcStatePath('event-watch', STATUS_HANDOFF_FILE_NAME);
}

function pullRequest(state: string, closedAt: string | null): unknown[] {
  return [{ number: 7, state, title: 'Add thing', createdAt: '2026-12-18T10:00:00Z', updatedAt: '2026-12-31T09:00:00Z', closedAt }];
}

/** A gh stand-in that prints the given pull requests and no workflow runs. */
function ghWith(prs: unknown[]): GhExec {
  return async (args) => (args[0] === 'pr' ? JSON.stringify(prs) : '[]');
}

/** A status page stand-in whose Actions component has the given status. */
function statusFetch(status: string): typeof fetch {
  const body = { components: [{ name: 'Actions', status, updated_at: '2026-12-31T09:00:00Z' }] };
  return (async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
}

function collect(): { events: WatchEvent[]; emit: (event: WatchEvent) => Promise<'sent'> } {
  const events: WatchEvent[] = [];
  return {
    events,
    emit: async (event) => {
      events.push(event);
      return 'sent';
    },
  };
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-event-watch-handoff-')));
  process.env.OMC_HOME = home;
});

afterEach(() => {
  delete process.env.OMC_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe('event-watch GitHub state across a handoff', () => {
  it('reports exactly one github-pr when a pull request changed between the save and the load', async () => {
    const predecessor = createGithubState();
    await observeGithub(REPO, predecessor, collect().emit, ghWith(pullRequest('OPEN', null)));
    saveGithubHandoff();

    const successor = createGithubState();
    const { events, emit } = collect();
    const merged = ghWith(pullRequest('MERGED', '2026-12-31T09:00:00Z'));
    await observeGithub(REPO, successor, emit, merged);
    expect(events.map((event) => event.event)).toEqual(['github-pr']);
    expect(events[0].detail).toContain('MERGED');

    // The change is known now: the next poll of the successor reports nothing new.
    await observeGithub(REPO, successor, emit, merged);
    expect(events).toHaveLength(1);
    expect(existsSync(handoffFile())).toBe(false);
  });

  it('gives no events for a state saved more than ten minutes ago', async () => {
    const predecessor = createGithubState();
    await observeGithub(REPO, predecessor, collect().emit, ghWith(pullRequest('OPEN', null)));
    saveGithubHandoff();
    const saved = JSON.parse(readFileSync(handoffFile(), 'utf8')) as { savedAt: number };
    writeFileSync(handoffFile(), JSON.stringify({ ...saved, savedAt: Date.now() - 11 * 60_000 }));

    const successor = createGithubState();
    const { events, emit } = collect();
    await observeGithub(REPO, successor, emit, ghWith(pullRequest('MERGED', '2026-12-31T09:00:00Z')));
    expect(events).toEqual([]);
    expect(existsSync(handoffFile())).toBe(false);
  });

  it('gives no events and no error for a file that does not parse', async () => {
    mkdirSync(join(home, 'state', 'event-watch'), { recursive: true });
    writeFileSync(handoffFile(), '{not json');

    const successor = createGithubState();
    const { events, emit } = collect();
    await observeGithub(REPO, successor, emit, ghWith(pullRequest('MERGED', '2026-12-31T09:00:00Z')));
    expect(events).toEqual([]);
    expect(successor.started).toBe(true);
    expect(existsSync(handoffFile())).toBe(false);
  });

  it('ignores a state saved for another repository', async () => {
    const predecessor = createGithubState();
    await observeGithub(REPO, predecessor, collect().emit, ghWith(pullRequest('OPEN', null)));
    saveGithubHandoff();

    const successor = createGithubState();
    const { events, emit } = collect();
    await observeGithub('other/repo', successor, emit, ghWith(pullRequest('MERGED', '2026-12-31T09:00:00Z')));
    expect(events).toEqual([]);
  });
});

describe('event-watch GitHub Actions status across a handoff', () => {
  it('reports one github-status for a change made while the handoff runs', async () => {
    const predecessor = createStatusState();
    await observeGithubStatus(predecessor, collect().emit, statusFetch('operational'));
    saveStatusHandoff();
    expect(existsSync(statusHandoffFile())).toBe(true);

    const successor = createStatusState();
    const { events, emit } = collect();
    await observeGithubStatus(successor, emit, statusFetch('major_outage'));
    expect(events.map((event) => event.event)).toEqual(['github-status']);
    expect(events[0].detail).toContain('major_outage');
    expect(existsSync(statusHandoffFile())).toBe(false);

    // The change is known now: the next read of the successor reports nothing new.
    await observeGithubStatus(successor, emit, statusFetch('major_outage'));
    expect(events).toHaveLength(1);
  });
});

/**
 * A stand-in for `bridge/cli.cjs` of an installed omc. Loading it starts nothing; it writes `loading` at the install
 * root, and waits a second first when a `slow-load` file exists. Run as the entry point it ends with code 1 on SIGTERM,
 * as a terminated process does on Windows, records its pid, its arguments and the successor marker in started.json, then
 * either exits with an error a second later (when a `fail` file exists at the install root) or keeps running.
 */
const CLI_STUB = `const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const root = join(__dirname, '..');
if (require.main !== module) {
  writeFileSync(join(root, 'loading'), '');
  if (existsSync(join(root, 'slow-load'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
} else {
  process.on('SIGTERM', () => process.exit(1));
  writeFileSync(join(root, 'started.json'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), successor: process.env.OMC_DAEMON_SUCCESSOR ?? null }));
  if (existsSync(join(root, 'fail'))) setTimeout(() => process.exit(1), 1000);
  else setInterval(() => {}, 1000);
}
`;

/** Written as a detached process of its own: it records the environment that the service check reads. */
const ENV_STUB = [
  "const { writeFileSync } = require('node:fs');",
  "const { join } = require('node:path');",
  "writeFileSync(join(__dirname, 'env.json'), JSON.stringify({",
  '  detached: process.env.OMC_DAEMON_DETACHED ?? null,',
  '  service: process.env.OMC_SERVICE ?? null,',
  '  name: process.env.OMC_SERVICE_NAME ?? null,',
  '  launcher: process.env.OMC_SERVICE_LAUNCHER ?? null,',
  '  successor: process.env.OMC_DAEMON_SUCCESSOR ?? null,',
  '}));',
].join('\n');

const OPTIONS: WatchOptions = { gitRepos: [], intervalMs: 60_000, staleMs: 60_000, keywords: [] };
const DEPS: WatchDeps = { panes: () => null };
const WAIT_MS = 15_000;
const TEST_MS = 30_000;
/** The code check runs every 30 s and the rules collector every 60 s; the frozen clock is moved past both at once. */
const CODE_CHECK_LAPSE_MS = 31_000;
const RULES_LAPSE_MS = 61_000;

/** A rule runner that counts its calls and starts nothing: the handoff tests read the runs file, not the runner. */
function countingRules() {
  return { tick: vi.fn(() => Promise.resolve()), close: vi.fn(() => Promise.resolve()) };
}

/** Writes the copying row of a rule run, which leaves the run open until its done row is written. */
function openRuleRun(run: string): void {
  createJournal({ log: () => undefined }).write([
    {
      type: 'copying',
      at: new Date().toISOString(),
      run,
      watcher: { pid: process.ppid, start: null },
      ruleId: 'rule-1',
      rule: 'rule',
      key: `pr:${run}`,
      subject: '#7',
    },
  ]);
}

/** Writes the done row of a rule run, which closes it. */
function closeRuleRun(run: string): void {
  createJournal({ log: () => undefined }).write([{ type: 'done', at: new Date().toISOString(), run, end: 'ok', reason: null }]);
}

/** The env block of the user's settings.json in a directory of the test home, read by the service check. */
function writeSettingsEnv(configDir: string, env: Record<string, string>): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env }));
}

/** Freezes the clock at the real time, so the due checks of the daemon wait for advanceClock instead of real seconds. */
function freezeClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
}

function advanceClock(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

describe('background daemon handoff to newer installed code', () => {
  let newRoot: string;
  let savedEnv: Record<string, string | undefined>;
  let savedArgv: string[];

  function writeNewerRoot(version: string): void {
    mkdirSync(join(newRoot, 'bridge'), { recursive: true });
    writeFileSync(join(newRoot, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version }));
    writeFileSync(join(newRoot, 'bridge', 'cli.cjs'), CLI_STUB);
  }

  function startedPid(): number | null {
    const file = join(newRoot, 'started.json');
    if (!existsSync(file)) return null;
    return (JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid;
  }

  // The service flag and the settings are read when the modules load. The settings file holds OMC_RELAY=1 at that load and
  // OMC_RELAY=0 when the service check runs, so the run sees a settings change.
  async function loadServiceRunner(): Promise<typeof import('../daemon.js')> {
    const configDir = join(home, 'claude');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    writeSettingsEnv(configDir, { OMC_RELAY: '1' });
    process.env.OMC_SERVICE = '1';
    vi.resetModules();
    const fresh = await import('../daemon.js');
    writeSettingsEnv(configDir, { OMC_RELAY: '0' });
    return fresh;
  }

  beforeEach(() => {
    // realpath: the daemon compares the root it announces with the root it reads back.
    newRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-event-watch-new-')));
    savedEnv = {
      OMC_DAEMON_HANDOFF: process.env.OMC_DAEMON_HANDOFF,
      OMC_DAEMON_DETACHED: process.env.OMC_DAEMON_DETACHED,
      OMC_DAEMON_SUCCESSOR: process.env.OMC_DAEMON_SUCCESSOR,
      OMC_SERVICE: process.env.OMC_SERVICE,
      OMC_SERVICE_NAME: process.env.OMC_SERVICE_NAME,
      OMC_SERVICE_LAUNCHER: process.env.OMC_SERVICE_LAUNCHER,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    };
    process.env.OMC_DAEMON_HANDOFF = '1';
    delete process.env.OMC_DAEMON_DETACHED;
    delete process.env.OMC_DAEMON_SUCCESSOR;
    delete process.env.OMC_SERVICE;
    delete process.env.OMC_SERVICE_NAME;
    delete process.env.OMC_SERVICE_LAUNCHER;
    // The successor gets the arguments after the entry point, so the entry point is stood in by a fixed name.
    savedArgv = process.argv;
    process.argv = [process.execPath, 'omc-entry.cjs', 'event-watch', '--foreground'];
  });

  afterEach(() => {
    const pid = startedPid();
    if (pid !== null) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // The successor already exited.
      }
    }
    process.argv = savedArgv;
    vi.useRealTimers();
    recordWrites.failAt = 0;
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(newRoot, { recursive: true, force: true });
  });

  it('starts the newer code as successor and gives it the arguments and the record', async () => {
    writeNewerRoot('999.0.0');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const code = await runForeground(OPTIONS, DEPS);

    expect(code).toBe(0);
    expect(process.env.OMC_DAEMON_DETACHED).toBeUndefined();
    const started = JSON.parse(readFileSync(join(newRoot, 'started.json'), 'utf8')) as { pid: number; argv: string[] };
    expect(started.argv).toEqual(['event-watch', '--foreground']);
    expect(runningDaemon()).toMatchObject({ pid: started.pid, version: '999.0.0' });
  }, TEST_MS);

  it('saves the GitHub state for the successor before it starts', async () => {
    writeNewerRoot('999.0.6');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const code = await runForeground({ ...OPTIONS, github: REPO }, { panes: () => null, ghExec: ghWith(pullRequest('OPEN', null)) });

    expect(code).toBe(0);
    const saved = JSON.parse(readFileSync(handoffFile(), 'utf8')) as { repo: string };
    expect(saved.repo).toBe(REPO);
  }, TEST_MS);

  it('keeps this process and its record when the successor exits with an error', async () => {
    writeNewerRoot('999.0.1');
    writeFileSync(join(newRoot, 'fail'), '');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const run = runForeground(OPTIONS, DEPS);
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    // The record names the successor until it fails; then this process owns it again.
    await vi.waitFor(() => expect(runningDaemon()?.pid).toBe(process.pid), { timeout: WAIT_MS });

    // SIGINT ends a foreground run; the process emits it here, since a test cannot send it to itself safely.
    process.emit('SIGINT');
    expect(await run).toBe(0);
    expect(runningDaemon()).toBeNull();
  }, TEST_MS);

  it('removes the handoff files when the successor fails', async () => {
    writeNewerRoot('999.0.7');
    writeFileSync(join(newRoot, 'fail'), '');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const run = runForeground(
      { ...OPTIONS, github: REPO, githubStatus: true },
      { panes: () => null, ghExec: ghWith(pullRequest('OPEN', null)), fetchFn: statusFetch('operational') },
    );
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    // The successor fails a second after it starts, so the files it was handed are still there when it starts.
    expect(existsSync(handoffFile())).toBe(true);
    expect(existsSync(statusHandoffFile())).toBe(true);
    await vi.waitFor(() => expect(runningDaemon()?.pid).toBe(process.pid), { timeout: WAIT_MS });
    expect(existsSync(handoffFile())).toBe(false);
    expect(existsSync(statusHandoffFile())).toBe(false);

    process.emit('SIGINT');
    expect(await run).toBe(0);
  }, TEST_MS);

  it('ends a successor that came up during a stop, with its record and the handoff files', async () => {
    writeNewerRoot('999.0.8');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const run = runForeground({ ...OPTIONS, github: REPO }, { panes: () => null, ghExec: ghWith(pullRequest('OPEN', null)) });
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    const successor = startedPid() as number;
    // The stop comes while the handoff judges the successor. The successor is still running when the judgement ends.
    process.emit('SIGTERM');

    expect(await run).toBe(0);
    await vi.waitFor(() => expect(isProcessAlive(successor)).toBe(false), { timeout: WAIT_MS });
    expect(runningDaemon()).toBeNull();
    expect(existsSync(handoffFile())).toBe(false);
  }, TEST_MS);

  it('removes the handoff files when a stop ends the handoff', async () => {
    writeNewerRoot('999.0.9');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const run = runForeground({ ...OPTIONS, github: REPO }, { panes: () => null, ghExec: ghWith(pullRequest('OPEN', null)) });
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    expect(existsSync(handoffFile())).toBe(true);
    expect(stopBackground()).toBe('stopped');

    expect(await run).toBe(0);
    expect(runningDaemon()).toBeNull();
    expect(existsSync(handoffFile())).toBe(false);
  }, TEST_MS);

  it('keeps the collectors of this process when the successor fails', async () => {
    writeNewerRoot('999.0.5');
    writeFileSync(join(newRoot, 'fail'), '');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    let tail = 'idle';
    const notified: string[] = [];
    const deps: WatchDeps = {
      panes: () => [{ id: '%1', content: tail }],
      notify: async (event) => {
        notified.push(event);
        return { anySuccess: true };
      },
    };
    const run = runForeground({ ...OPTIONS, intervalMs: 500, staleMs: 3_600_000, keywords: ['error'] }, deps);
    // The first sample of the run is the baseline. The new line is seen at the next sample, which comes after the
    // successor has failed; the same watcher must still know the baseline, so the line is reported.
    tail = 'idle\nERROR boom';
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    await vi.waitFor(() => expect(runningDaemon()?.pid).toBe(process.pid), { timeout: WAIT_MS });
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    process.emit('SIGINT');
    expect(await run).toBe(0);
    expect(notified).toEqual(['tmux-keyword']);
  }, TEST_MS);

  it('does not look for newer code when OMC_DAEMON_DETACHED is not set', async () => {
    writeNewerRoot('999.0.2');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');

    const run = runForeground(OPTIONS, DEPS);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(startedPid()).toBeNull();

    process.emit('SIGINT');
    expect(await run).toBe(0);
  }, TEST_MS);

  it('closes the event rules runner at once when a stop comes during the first tick', async () => {
    let release: () => void = () => undefined;
    const firstTick = new Promise<void>((resolve) => {
      release = (): void => resolve();
    });
    const rules = { tick: vi.fn(() => firstTick), close: vi.fn(() => Promise.resolve()) };

    let ended = false;
    const run = runForeground(OPTIONS, { panes: () => null, rules }).finally(() => {
      ended = true;
    });
    let stopped = false;
    try {
      await vi.waitFor(() => expect(rules.tick).toHaveBeenCalledTimes(1), { timeout: WAIT_MS });
      stopped = true;
      process.emit('SIGINT');
      // The tick is still in progress: the runner is closed now, so no session the tick starts outlives the stop.
      await vi.waitFor(() => expect(rules.close).toHaveBeenCalledTimes(1), { timeout: WAIT_MS });
      // The run waits for the tick in progress before it ends.
      expect(ended).toBe(false);
    } finally {
      release();
      // Only when no stop was sent: a run whose first tick never started would wait for one.
      if (!stopped) process.emit('SIGINT');
    }
    expect(await run).toBe(0);
  }, TEST_MS);

  it('starts no successor when a stop comes during the code check', async () => {
    writeNewerRoot('999.0.3');
    writeFileSync(join(newRoot, 'slow-load'), '');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const run = runForeground(OPTIONS, DEPS);
    await vi.waitFor(() => expect(existsSync(join(newRoot, 'loading'))).toBe(true), { timeout: WAIT_MS });
    process.emit('SIGINT');

    expect(await run).toBe(0);
    expect(startedPid()).toBeNull();
    expect(runningDaemon()).toBeNull();
  }, TEST_MS);

  it('ends this process when a stop ends the successor with an error', async () => {
    writeNewerRoot('999.0.4');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const run = runForeground(OPTIONS, DEPS);
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    // The successor is still judged; the stop ends it with code 1, so the handoff sees a failed start.
    expect(stopBackground()).toBe('stopped');

    expect(await run).toBe(0);
    expect(runningDaemon()).toBeNull();
  }, TEST_MS);

  it('ends this process when it cannot take its own record back after the successor fails', async () => {
    writeNewerRoot('999.0.10');
    writeFileSync(join(newRoot, 'fail'), '');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';
    // Daemon record writes: this process's own at start, the successor's, then the restore of this process's record.
    recordWrites.count = 0;
    recordWrites.failAt = 3;

    let ended = false;
    const run = runForeground(OPTIONS, DEPS).finally(() => {
      ended = true;
    });
    try {
      // The run must end by itself: it may not go on watching without a record.
      await vi.waitFor(() => expect(ended).toBe(true), { timeout: WAIT_MS });
    } finally {
      // Only when the run did not end: a stop ends it, so the test does not leak a running watch.
      if (!ended) process.emit('SIGINT');
    }

    expect(await run).toBe(0);
    expect(recordWrites.count).toBe(3);
    expect(runningDaemon()).toBeNull();
    expect(existsSync(eventWatchDaemonFile())).toBe(false);
  }, TEST_MS);

  it('does not pass the service variables to a detached process', async () => {
    writeFileSync(join(newRoot, 'env.cjs'), ENV_STUB);
    process.env.OMC_SERVICE = '1';
    process.env.OMC_SERVICE_NAME = 'omc';
    process.env.OMC_SERVICE_LAUNCHER = 'launchctl';

    startBackground([join(newRoot, 'env.cjs')]);

    const envFile = join(newRoot, 'env.json');
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(envFile, 'utf8'))).toEqual({ detached: '1', service: null, name: null, launcher: null, successor: null });
    }, { timeout: WAIT_MS });
  }, TEST_MS);

  it('a successor keeps the subscription states of its predecessor and takes the marker out of the environment', async () => {
    const states = subscriptionStateFile();
    const before = JSON.stringify({ kept: { cursor: 1 } });
    mkdirSync(dirname(states), { recursive: true });
    writeFileSync(states, before);
    process.env.OMC_DAEMON_SUCCESSOR = '1';

    const run = runForeground(OPTIONS, DEPS);

    // Both happen before the first await of the run.
    expect(process.env.OMC_DAEMON_SUCCESSOR).toBeUndefined();
    expect(readFileSync(states, 'utf8')).toBe(before);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    process.emit('SIGINT');
    expect(await run).toBe(0);
  }, TEST_MS);

  it('a plain background start drops the subscription states of an earlier run', () => {
    const states = subscriptionStateFile();
    mkdirSync(dirname(states), { recursive: true });
    writeFileSync(states, JSON.stringify({ stale: { cursor: 1 } }));
    writeFileSync(join(newRoot, 'env.cjs'), ENV_STUB);

    startBackground([join(newRoot, 'env.cjs')]);

    expect(existsSync(states)).toBe(false);
  });

  it('the successor gets the marker from its predecessor, and a background start does not pass it on', async () => {
    writeNewerRoot('999.0.11');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    expect(await runForeground(OPTIONS, DEPS)).toBe(0);
    const started = JSON.parse(readFileSync(join(newRoot, 'started.json'), 'utf8')) as { successor: string | null };
    expect(started.successor).toBe('1');

    // The successor is the live daemon now; stop it, or the background start would find it running and spawn nothing.
    expect(stopBackground()).toBe('stopped');
    writeFileSync(join(newRoot, 'env.cjs'), ENV_STUB);
    startBackground([join(newRoot, 'env.cjs')]);
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(join(newRoot, 'env.json'), 'utf8'))).toMatchObject({ successor: null });
    }, { timeout: WAIT_MS });
  }, TEST_MS);

  it('does not start the newer code while a rule run is open, and starts it once the run has ended', async () => {
    writeNewerRoot('999.0.12');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';
    freezeClock();
    openRuleRun('run-open');

    const run = runForeground(OPTIONS, { panes: () => null, rules: countingRules() });
    // The first code check finds the run open: no load check and no successor while it is open.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(startedPid()).toBeNull();
    expect(existsSync(join(newRoot, 'loading'))).toBe(false);

    closeRuleRun('run-open');
    advanceClock(CODE_CHECK_LAPSE_MS);
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    expect(await run).toBe(0);
  }, TEST_MS);

  it('starts a rules-only successor with the same arguments and records the rules mode', async () => {
    process.argv = [process.execPath, 'omc-entry.cjs', 'event-watch', '--rules-only'];
    writeNewerRoot('999.0.13');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    expect(await runForeground({ ...OPTIONS, rulesOnly: true }, DEPS)).toBe(0);
    const started = JSON.parse(readFileSync(join(newRoot, 'started.json'), 'utf8')) as { argv: string[] };
    expect(started.argv).toEqual(['event-watch', '--rules-only']);
    expect(runningDaemon()).toMatchObject({ pid: startedPid(), rules: 'only' });
  }, TEST_MS);

  it('takes back its record with the rules mode when the successor fails', async () => {
    process.argv = [process.execPath, 'omc-entry.cjs', 'event-watch', '--rules-only'];
    writeNewerRoot('999.0.14');
    writeFileSync(join(newRoot, 'fail'), '');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';

    const run = runForeground({ ...OPTIONS, rulesOnly: true }, DEPS);
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    await vi.waitFor(() => expect(runningDaemon()?.pid).toBe(process.pid), { timeout: WAIT_MS });
    expect(runningDaemon()?.rules).toBe('only');

    process.emit('SIGINT');
    expect(await run).toBe(0);
  }, TEST_MS);

  it('keeps the event rules running after a successor that failed to start', async () => {
    writeNewerRoot('999.0.15');
    writeFileSync(join(newRoot, 'fail'), '');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';
    freezeClock();
    const rules = countingRules();

    const run = runForeground(OPTIONS, { panes: () => null, rules });
    await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
    await vi.waitFor(() => expect(runningDaemon()?.pid).toBe(process.pid), { timeout: WAIT_MS });
    // The handoff closed the runner, and the watcher opened it again with the same dependencies.
    expect(rules.close).toHaveBeenCalledTimes(1);
    advanceClock(RULES_LAPSE_MS);
    await vi.waitFor(() => expect(rules.tick).toHaveBeenCalledTimes(2), { timeout: WAIT_MS });

    process.emit('SIGINT');
    expect(await run).toBe(0);
  }, TEST_MS);

  it('waits while the rule runs file cannot be read, and logs the wait once per check', async () => {
    writeNewerRoot('999.0.16');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    process.env.OMC_DAEMON_DETACHED = '1';
    freezeClock();
    // A directory where the runs file is: reading it fails.
    mkdirSync(ruleRunsFile(), { recursive: true });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let ended = false;
    const run = runForeground(OPTIONS, { panes: () => null, rules: countingRules() }).finally(() => {
      ended = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(startedPid()).toBeNull();
      const waits = errors.mock.calls.filter(([line]) => String(line).includes('the code update waits'));
      expect(waits).toHaveLength(1);

      rmSync(ruleRunsFile(), { recursive: true, force: true });
      advanceClock(CODE_CHECK_LAPSE_MS);
      await vi.waitFor(() => expect(startedPid()).not.toBeNull(), { timeout: WAIT_MS });
      expect(await run).toBe(0);
    } finally {
      errors.mockRestore();
      rmSync(ruleRunsFile(), { recursive: true, force: true });
      // Only when the run did not end: a stop ends it, so a failed assertion does not leak a running watch.
      if (!ended) process.emit('SIGINT');
    }
  }, TEST_MS);

  it('exits with code 75 under the service without OMC_DAEMON_HANDOFF=1 when the settings change', async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    const service = await loadServiceRunner();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let ended = false;
    const run = service.runForeground(OPTIONS, DEPS).finally(() => {
      ended = true;
    });
    try {
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(75), { timeout: WAIT_MS });
      await run;
      expect(startedPid()).toBeNull();
      expect(errors).toHaveBeenCalledWith(
        expect.stringContaining('the OMC_* settings in settings.json changed; exiting with code 75'),
      );
    } finally {
      exit.mockRestore();
      errors.mockRestore();
      // Only when the run did not end: a stop ends it, so a failed assertion does not leak a running watch.
      if (!ended) process.emit('SIGINT');
    }
  }, TEST_MS);

  it('waits with the settings change while a rule run is open, and exits with code 75 once the run has ended', async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    freezeClock();
    openRuleRun('run-open');
    const service = await loadServiceRunner();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    let ended = false;
    const run = service.runForeground(OPTIONS, { panes: () => null, rules: countingRules() }).finally(() => {
      ended = true;
    });
    try {
      // The first code check finds the run open: no exit while it is open.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(exit).not.toHaveBeenCalled();
      expect(ended).toBe(false);

      closeRuleRun('run-open');
      advanceClock(CODE_CHECK_LAPSE_MS);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(75), { timeout: WAIT_MS });
      await run;
    } finally {
      exit.mockRestore();
      // Only when the run did not end: a stop ends it, so a failed assertion does not leak a running watch.
      if (!ended) process.emit('SIGINT');
    }
  }, TEST_MS);
});
