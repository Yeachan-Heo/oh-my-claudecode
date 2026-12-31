import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announceDaemonCode } from '../../../lib/daemon-code.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';
import { runForeground, runningDaemon } from '../daemon.js';
import { createGithubState, observeGithub, saveGithubHandoff, type GhExec } from '../github.js';
import type { WatchDeps, WatchOptions } from '../loop.js';
import type { WatchEvent } from '../types.js';

const REPO = 'owner/app';
const HANDOFF_FILE_NAME = 'github-handoff.json';

let home: string;

function handoffFile(): string {
  return getGlobalOmcStatePath('event-watch', HANDOFF_FILE_NAME);
}

function pullRequest(state: string, closedAt: string | null): unknown[] {
  return [{ number: 7, state, title: 'Add thing', createdAt: '2026-12-18T10:00:00Z', updatedAt: '2026-12-31T09:00:00Z', closedAt }];
}

/** A gh stand-in that prints the given pull requests and no workflow runs. */
function ghWith(prs: unknown[]): GhExec {
  return async (args) => (args[0] === 'pr' ? JSON.stringify(prs) : '[]');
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
  home = mkdtempSync(join(tmpdir(), 'omc-event-watch-handoff-'));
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

/**
 * A stand-in for `bridge/cli.cjs` of an installed omc. Loading it starts nothing. Run as the entry point it records its
 * pid and arguments in started.json at the install root, then either exits with an error (when a `fail` file exists at the
 * install root) or keeps running.
 */
const CLI_STUB = `const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const root = join(__dirname, '..');
if (require.main === module) {
  writeFileSync(join(root, 'started.json'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }));
  if (existsSync(join(root, 'fail'))) process.exit(1);
  setInterval(() => {}, 1000);
}
`;

const OPTIONS: WatchOptions = { gitRepos: [], intervalMs: 60_000, staleMs: 60_000, keywords: [] };
const DEPS: WatchDeps = { panes: () => null };
const WAIT_MS = 15_000;
const TEST_MS = 30_000;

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

  beforeEach(() => {
    // realpath: the daemon compares the root it announces with the root it reads back.
    newRoot = realpathSync(mkdtempSync(join(tmpdir(), 'omc-event-watch-new-')));
    savedEnv = {
      OMC_DAEMON_HANDOFF: process.env.OMC_DAEMON_HANDOFF,
      OMC_DAEMON_DETACHED: process.env.OMC_DAEMON_DETACHED,
      OMC_SERVICE: process.env.OMC_SERVICE,
    };
    process.env.OMC_DAEMON_HANDOFF = '1';
    delete process.env.OMC_DAEMON_DETACHED;
    delete process.env.OMC_SERVICE;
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

  it('does not look for newer code when OMC_DAEMON_DETACHED is not set', async () => {
    writeNewerRoot('999.0.2');
    expect(announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');

    const run = runForeground(OPTIONS, DEPS);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(startedPid()).toBeNull();

    process.emit('SIGINT');
    expect(await run).toBe(0);
  }, TEST_MS);
});
