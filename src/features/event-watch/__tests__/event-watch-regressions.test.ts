import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFileLockSync } from '../../../lib/file-lock.js';
import { isEventWatchEvent } from '../../../notifications/config.js';
import * as processUtils from '../../../platform/process-utils.js';
import { ruleRunsFile } from '../../event-rules/run.js';
import { stopBackground } from '../daemon.js';
import { emitWatchEvent } from '../emit.js';
import { createGithubState, githubWebhookEvent, observeGithub } from '../github.js';
import { eventWatchDaemonFile } from '../paths.js';
import { CLAIM_EXPIRY_MS, CLAIM_MAX_AGE_MS, claimEventId, recordEventDelivered, releaseEventId } from '../register.js';
import { FatalWatchError, type WatchEvent } from '../types.js';
import { runAdapter } from '../websocket.js';

vi.mock('../../../lib/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/file-lock.js')>();
  return { ...actual, withFileLockSync: vi.fn(actual.withFileLockSync) };
});

vi.mock('../../../platform/process-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../platform/process-utils.js')>();
  return {
    ...actual,
    getProcessStartIdentitySync: vi.fn(actual.getProcessStartIdentitySync),
    killProcessTreeSync: vi.fn(actual.killProcessTreeSync),
  };
});

/** Ids are unique per run: the claimed-ids file lives in the isolated state directory and persists across tests. */
function uniqueId(name: string): string {
  return `test:${name}:${process.pid}:${Date.now()}:${Math.random()}`;
}

function watchEvent(eventId: string, detail = 'deploy finished'): WatchEvent {
  return { event: 'github-pr', eventId, projectName: 'o/r', detail };
}

function prBody(action: string, state: string, merged: boolean, closedAt: string | null): Record<string, unknown> {
  return {
    action,
    repository: { full_name: 'o/r' },
    pull_request: { number: 7, title: 'title', state, merged, closed_at: closedAt },
  };
}

interface GhAnswers {
  prs?: unknown[];
  runs?: unknown[];
  view?: unknown;
}

/** A gh stand-in that answers from the object at call time, so a test can change what the next poll sees. */
function fakeGh(answers: GhAnswers): (args: string[]) => Promise<string> {
  return async (args: string[]): Promise<string> => {
    if (args[0] === 'pr') return JSON.stringify(answers.prs ?? []);
    if (args[0] === 'run' && args[1] === 'view') return JSON.stringify(answers.view ?? {});
    return JSON.stringify(answers.runs ?? []);
  };
}

function collectIds(): { ids: string[]; emit: (event: WatchEvent) => Promise<'sent'> } {
  const ids: string[] = [];
  return { ids, emit: async (event) => { ids.push(event.eventId); return 'sent'; } };
}

describe('emitWatchEvent delivery', () => {
  it('releases the id when nothing was delivered, so the next observation sends it', async () => {
    const id = uniqueId('release-on-failure');
    const results: unknown[] = [{ anySuccess: false }, { anySuccess: true }];
    const sent: string[] = [];
    const notifyFn = async (_event: unknown, data: { eventId: string }): Promise<unknown> => {
      sent.push(data.eventId);
      return results.shift() ?? null;
    };
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe('undelivered');
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe('sent');
    expect(sent).toEqual([id, id]);
  });

  it('releases the id when notify returns null (no platform sent it)', async () => {
    const id = uniqueId('release-on-null');
    const results: unknown[] = [null, { anySuccess: true }];
    const notifyFn = async (): Promise<unknown> => results.shift() ?? null;
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe('undelivered');
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe('sent');
  });

  it('keeps the id claimed after a delivery, so the same transition is not sent twice', async () => {
    const id = uniqueId('kept-after-success');
    let calls = 0;
    const notifyFn = async (): Promise<unknown> => {
      calls += 1;
      return { anySuccess: true };
    };
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe('sent');
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe('duplicate');
    expect(calls).toBe(1);
  });

  it('logs a repeated undelivered event once per event name, and again after a delivery', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const notDeliveredLines = (): number => errors.mock.calls.filter(([line]) => String(line).includes('not delivered')).length;
      const failing = async (): Promise<unknown> => ({ anySuccess: false });
      const succeeding = async (): Promise<unknown> => ({ anySuccess: true });

      expect(await emitWatchEvent(watchEvent(uniqueId('log-reset')), succeeding as never)).toBe('sent');
      expect(await emitWatchEvent(watchEvent(uniqueId('log-once-a')), failing as never)).toBe('undelivered');
      expect(await emitWatchEvent(watchEvent(uniqueId('log-once-b')), failing as never)).toBe('undelivered');
      expect(notDeliveredLines()).toBe(1);

      expect(await emitWatchEvent(watchEvent(uniqueId('log-reset-again')), succeeding as never)).toBe('sent');
      expect(await emitWatchEvent(watchEvent(uniqueId('log-after-delivery')), failing as never)).toBe('undelivered');
      expect(notDeliveredLines()).toBe(2);
    } finally {
      errors.mockRestore();
    }
  });

  it('masks NAME=value secrets in the text it sends', async () => {
    const id = uniqueId('keyshape');
    let sentText = '';
    const notifyFn = async (_event: unknown, data: { contextSummary: string }): Promise<unknown> => {
      sentText = data.contextSummary;
      return { anySuccess: true };
    };
    await emitWatchEvent(watchEvent(id, 'export API_KEY=abc123 failed'), notifyFn as never);
    expect(sentText).not.toContain('abc123');
  });

  it('waits up to 5 s for the claim lock instead of failing at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-claim-'));
    try {
      expect(claimEventId('test:claim-lock', dir)).toBe('claimed');
      expect(withFileLockSync).toHaveBeenCalledWith(join(dir, 'claimed-events.lock'), expect.any(Function), { timeoutMs: 5000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('event registry states, emit outcomes and observer freshness', () => {
  it('holds a claim for a send in progress as busy while its owner lives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-busy-'));
    try {
      const start = 1_000_000;
      expect(claimEventId('test:busy', dir, start)).toBe('claimed');
      expect(claimEventId('test:busy', dir, start + 60_000)).toBe('busy');
      expect(claimEventId('test:busy', dir, start + 2 * 60_000)).toBe('busy');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('frees a pending claim once it is two minutes old and its owner has died', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-dead-owner-'));
    try {
      const start = 1_000_000;
      // The pid of a process that has already exited: no live owner.
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      writeFileSync(join(dir, 'claimed-events.txt'), `pending\t${start}\t${dead}\t\ttest:dead-owner\n`);
      expect(claimEventId('test:dead-owner', dir, start + 60_000)).toBe('busy');
      expect(claimEventId('test:dead-owner', dir, start + 2 * 60_000)).toBe('claimed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an event that another process is sending as undelivered, without sending it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-inflight-'));
    try {
      expect(claimEventId('test:in-flight', dir)).toBe('claimed');
      let calls = 0;
      const notifyFn = async (): Promise<unknown> => {
        calls += 1;
        return { anySuccess: true };
      };
      expect(await emitWatchEvent(watchEvent('test:in-flight'), notifyFn as never, dir)).toBe('undelivered');
      expect(calls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts an event switched off in the configuration as handled, so it is not sent later', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-off-'));
    try {
      let calls = 0;
      const notifyFn = async (): Promise<unknown> => {
        calls += 1;
        return null;
      };
      const switchedOff = (): boolean => true;
      expect(await emitWatchEvent(watchEvent('test:switched-off'), notifyFn as never, dir, switchedOff)).toBe('disabled');
      expect(await emitWatchEvent(watchEvent('test:switched-off'), notifyFn as never, dir, switchedOff)).toBe('duplicate');
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not report an old pull request that comes back into the window unchanged', async () => {
    const old = new Date(Date.now() - 2 * 24 * 3_600_000).toISOString();
    const answers: GhAnswers = {
      prs: [{ number: 1, state: 'OPEN', title: 'a', createdAt: old, updatedAt: old, closedAt: null }],
    };
    const state = createGithubState();
    const { ids, emit } = collectIds();
    await observeGithub('o/r', state, emit, fakeGh(answers));
    answers.prs = [
      { number: 1, state: 'OPEN', title: 'a', createdAt: old, updatedAt: old, closedAt: null },
      { number: 3, state: 'MERGED', title: 'old merged', createdAt: old, updatedAt: old, closedAt: old },
    ];
    await observeGithub('o/r', state, emit, fakeGh(answers));
    expect(ids).toEqual([]);

    const closedAt = new Date().toISOString();
    answers.prs = [
      ...(answers.prs ?? []),
      { number: 9, state: 'CLOSED', title: 'new', createdAt: old, updatedAt: closedAt, closedAt },
    ];
    await observeGithub('o/r', state, emit, fakeGh(answers));
    expect(ids).toEqual([`gh:o/r:pr:9:CLOSED:${closedAt}`]);
  });

  it('keeps a finished run open until its end is delivered, and reads it by id once it has left the list', async () => {
    const started = '2026-12-22T10:00:00Z';
    const answers: GhAnswers = {
      runs: [{ databaseId: 9, status: 'in_progress', conclusion: '', startedAt: started }],
    };
    const state = createGithubState();
    const sent: string[] = [];
    const outcomes: Array<'sent' | 'undelivered'> = ['undelivered', 'sent'];
    const emit = async (event: WatchEvent): Promise<'sent' | 'undelivered'> => {
      sent.push(event.eventId);
      return outcomes.shift() ?? 'sent';
    };
    await observeGithub('o/r', state, emit, fakeGh(answers));
    answers.runs = [];
    answers.view = { databaseId: 9, status: 'completed', conclusion: 'success', startedAt: started };
    await observeGithub('o/r', state, emit, fakeGh(answers));
    await observeGithub('o/r', state, emit, fakeGh(answers));
    await observeGithub('o/r', state, emit, fakeGh(answers));
    const id = `gh:o/r:run:9:started:${started}:success`;
    expect(sent).toEqual([id, id]);
  });
});

describe('event ids and the GitHub observer', () => {
  it('reports a re-run of a finished workflow run as a new event, because its attempt started later', async () => {
    const answers: GhAnswers = {
      runs: [{ databaseId: 123, status: 'completed', conclusion: 'failure', startedAt: '2026-12-22T10:00:00Z' }],
    };
    const state = createGithubState();
    const { ids, emit } = collectIds();
    await observeGithub('o/r', state, emit, fakeGh(answers));
    answers.runs = [{ databaseId: 123, status: 'completed', conclusion: 'failure', startedAt: '2026-12-22T12:00:00Z' }];
    await observeGithub('o/r', state, emit, fakeGh(answers));
    expect(ids).toEqual(['gh:o/r:run:123:started:2026-12-22T12:00:00Z:failure']);
  });

  it('reads a run that was not finished and left the list by id, and reports its end', async () => {
    const started = '2026-12-22T10:00:00Z';
    const answers: GhAnswers = {
      runs: [{ databaseId: 9, status: 'in_progress', conclusion: '', startedAt: started }],
    };
    const state = createGithubState();
    const { ids, emit } = collectIds();
    await observeGithub('o/r', state, emit, fakeGh(answers));
    answers.runs = [];
    answers.view = { databaseId: 9, status: 'completed', conclusion: 'success', startedAt: started };
    await observeGithub('o/r', state, emit, fakeGh(answers));
    expect(ids).toEqual([`gh:o/r:run:9:started:${started}:success`]);
  });

  it('gives a reopened pull request the time it was reopened, so each reopening is its own event', async () => {
    const answers: GhAnswers = {
      prs: [{ number: 7, state: 'OPEN', title: 't', updatedAt: '2026-12-20T10:00:00Z', closedAt: null }],
    };
    const state = createGithubState();
    const { ids, emit } = collectIds();
    await observeGithub('o/r', state, emit, fakeGh(answers));
    answers.prs = [{ number: 7, state: 'CLOSED', title: 't', updatedAt: '2026-12-21T10:00:00Z', closedAt: '2026-12-21T10:00:00Z' }];
    await observeGithub('o/r', state, emit, fakeGh(answers));
    answers.prs = [{ number: 7, state: 'OPEN', title: 't', updatedAt: '2026-12-22T10:00:00Z', closedAt: null }];
    await observeGithub('o/r', state, emit, fakeGh(answers));
    answers.prs = [{ number: 7, state: 'CLOSED', title: 't', updatedAt: '2026-12-23T10:00:00Z', closedAt: '2026-12-23T10:00:00Z' }];
    await observeGithub('o/r', state, emit, fakeGh(answers));
    expect(ids).toEqual([
      'gh:o/r:pr:7:CLOSED:2026-12-21T10:00:00Z',
      'gh:o/r:pr:7:OPEN:2026-12-22T10:00:00Z',
      'gh:o/r:pr:7:CLOSED:2026-12-23T10:00:00Z',
    ]);
  });

  it('ends the watcher only when gh is missing or not logged in, and retries other failures', async () => {
    const emit = async (): Promise<'sent'> => 'sent';
    const missing = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    await expect(
      observeGithub('o/r', createGithubState(), emit, async () => {
        throw missing;
      }),
    ).rejects.toBeInstanceOf(FatalWatchError);
    const transient = Object.assign(new Error('HTTP 502'), { code: 1, stderr: 'HTTP 502' });
    const state = createGithubState();
    await expect(
      observeGithub('o/r', state, emit, async () => {
        throw transient;
      }),
    ).resolves.toBeUndefined();
    expect(state.started).toBe(false);
  });

  it('gives a closed pull request a closing-time id, and ignores pull_request actions that keep the state', () => {
    expect(githubWebhookEvent('pull_request', prBody('labeled', 'open', false, null))).toBeNull();
    expect(githubWebhookEvent('pull_request', prBody('synchronize', 'open', false, null))).toBeNull();
    const first = githubWebhookEvent('pull_request', prBody('closed', 'closed', true, '2026-12-22T10:00:00Z'));
    const second = githubWebhookEvent('pull_request', prBody('closed', 'closed', true, '2026-12-23T10:00:00Z'));
    expect(first?.eventId).toBe('gh:o/r:pr:7:MERGED:2026-12-22T10:00:00Z');
    expect(second?.eventId).not.toBe(first?.eventId);
  });

  it('gives a reopening from the webhook the id the polling observer uses, apart from the first opening', () => {
    const repository = { full_name: 'o/r' };
    const pullRequest = { number: 7, state: 'open', merged: false, title: 't', closed_at: null };
    const opened = githubWebhookEvent('pull_request', { action: 'opened', repository, pull_request: { ...pullRequest, updated_at: '2026-12-20T10:00:00Z' } });
    const reopened = githubWebhookEvent('pull_request', { action: 'reopened', repository, pull_request: { ...pullRequest, updated_at: '2026-12-22T10:00:00Z' } });
    expect(opened?.eventId).toBe('gh:o/r:pr:7:OPEN');
    expect(reopened?.eventId).toBe('gh:o/r:pr:7:OPEN:2026-12-22T10:00:00Z');
  });

  it('puts the start of the run attempt from a webhook into the id, matching the polling observer', () => {
    const event = githubWebhookEvent('workflow_run', {
      repository: { full_name: 'o/r' },
      workflow_run: { id: 123, status: 'completed', conclusion: 'failure', run_started_at: '2026-12-22T11:00:00Z' },
    });
    expect(event?.eventId).toBe('gh:o/r:run:123:started:2026-12-22T11:00:00Z:failure');
  });
});

describe('websocket adapter exit status', () => {
  it('gives the object only when the adapter exits with code 0 and prints a valid object', async () => {
    const ok = [process.execPath, '-e', 'process.stdout.write(JSON.stringify({ type: "gate", payload: { id: "prod" } }))'];
    expect(await runAdapter(ok, {})).toEqual({ ok: true, output: { type: 'gate', payload: { id: 'prod' } } });
    const failing = [process.execPath, '-e', 'process.stdout.write(JSON.stringify({ type: "gate", payload: 1 })); process.exit(1)'];
    expect(await runAdapter(failing, {})).toEqual({ ok: false, reason: 'exited with code 1' });
    const loud = [process.execPath, '-e', 'process.stdout.write("x".repeat(9000))'];
    expect(await runAdapter(loud, {})).toEqual({ ok: false, reason: 'printed more than 8192 bytes' });
  });

  it('gives the reason when the adapter does not finish within 10 s', async () => {
    const hang = [process.execPath, '-e', 'setTimeout(() => {}, 60000)'];
    expect(await runAdapter(hang, {})).toEqual({ ok: false, reason: 'did not finish within 10 s' });
  }, 20_000);
});

describe('claim memory and owner checks', () => {
  const start = 1_000_000;

  it('frees its own claim at the next claim after a failed release, and holds it again after that', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-release-fail-'));
    try {
      expect(claimEventId('test:release-fail', dir, start)).toBe('claimed');
      vi.mocked(withFileLockSync).mockImplementationOnce(() => {
        throw new Error('lock busy');
      });
      expect(() => releaseEventId('test:release-fail', dir, start)).toThrow('lock busy');
      expect(claimEventId('test:release-fail', dir, start + 1_000)).toBe('claimed');
      expect(claimEventId('test:release-fail', dir, start + 2_000)).toBe('busy');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an id as delivered at the next claim after its delivered record failed to write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-record-fail-'));
    try {
      expect(claimEventId('test:record-fail', dir, start)).toBe('claimed');
      vi.mocked(withFileLockSync).mockImplementationOnce(() => {
        throw new Error('lock busy');
      });
      expect(() => recordEventDelivered('test:record-fail', dir, start + 1_000)).toThrow('lock busy');
      expect(claimEventId('test:record-fail', dir, start + 2_000)).toBe('delivered');
      expect(claimEventId('test:record-fail', dir, start + 3_000)).toBe('delivered');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('frees a claim whose pid is alive again under another start identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-reused-pid-'));
    try {
      writeFileSync(join(dir, 'claimed-events.txt'), `pending\t${start}\t${process.pid}\tticks:1\ttest:reused-pid\n`);
      expect(claimEventId('test:reused-pid', dir, start + CLAIM_EXPIRY_MS - 1)).toBe('busy');
      expect(claimEventId('test:reused-pid', dir, start + CLAIM_EXPIRY_MS)).toBe('claimed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('holds a claim of a live owner for 24 h at most, then frees it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-max-age-'));
    try {
      expect(claimEventId('test:max-age', dir, start)).toBe('claimed');
      expect(claimEventId('test:max-age', dir, start + CLAIM_MAX_AGE_MS - 1)).toBe('busy');
      expect(claimEventId('test:max-age', dir, start + CLAIM_MAX_AGE_MS)).toBe('claimed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries the own start identity at most once a minute after a failed read', async () => {
    vi.resetModules();
    const freshProcessUtils = await import('../../../platform/process-utils.js');
    const fresh = await import('../register.js');
    const dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-identity-'));
    const file = join(dir, 'claimed-events.txt');
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
    const ownReads = (): number =>
      vi.mocked(freshProcessUtils.getProcessStartIdentitySync).mock.calls.filter(([pid]) => pid === process.pid).length;
    try {
      vi.mocked(freshProcessUtils.getProcessStartIdentitySync).mockReturnValueOnce(null);
      expect(fresh.claimEventId('test:identity-first', dir, start)).toBe('claimed');
      expect(readFileSync(file, 'utf8')).toBe(`pending\t${start}\t${process.pid}\t\ttest:identity-first\n`);
      // Within the minute the failed read is not repeated, so the identity stays unknown.
      now.mockReturnValue(10_000_000 + 59_999);
      expect(fresh.claimEventId('test:identity-second', dir, start)).toBe('claimed');
      expect(ownReads()).toBe(1);
      expect(readFileSync(file, 'utf8')).toMatch(new RegExp(`pending\\t${start}\\t${process.pid}\\t\\ttest:identity-second`));
      // A minute after the failed read it is read again and kept.
      now.mockReturnValue(10_000_000 + 60_000);
      expect(fresh.claimEventId('test:identity-third', dir, start)).toBe('claimed');
      expect(ownReads()).toBe(2);
      expect(readFileSync(file, 'utf8')).toMatch(new RegExp(`pending\\t${start}\\t${process.pid}\\t[^\\t\\n]+\\ttest:identity-third`));
    } finally {
      now.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stopBackground on Windows', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-event-watch-stop-'));
    previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  /** Runs `action` with process.platform reported as win32; the real value comes back afterwards. */
  function asWindows<T>(action: () => T): T {
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      return action();
    } finally {
      if (real !== undefined) Object.defineProperty(process, 'platform', real);
    }
  }

  /**
   * A node process that sleeps, started without a shell and with no inherited pipes. Its pid must be a live positive pid,
   * checked here, before a test uses it.
   */
  function sleeper(): number {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    child.unref();
    const pid = child.pid;
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0 || !processUtils.isProcessAlive(pid)) {
      throw new Error(`the sleeper did not start: pid ${String(pid)}`);
    }
    return pid;
  }

  /**
   * Kills the sleeper the way the Windows tree kill does, then makes its pid read as gone. A killed child stays a zombie until
   * its parent reaps it, and the stop must not depend on that. Returns the function that restores process.kill.
   */
  function killedAsWindowsTree(pid: number): () => void {
    const realKill = process.kill.bind(process);
    let killed = false;
    const kill = vi.spyOn(process, 'kill').mockImplementation((target: number, signal?: string | number) => {
      if (killed && target === pid && signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      return realKill(target, signal);
    });
    vi.mocked(processUtils.killProcessTreeSync).mockImplementationOnce((target: number) => {
      realKill(target, 'SIGKILL');
      killed = true;
      return true;
    });
    return () => kill.mockRestore();
  }

  function writeRecord(pid: number): void {
    mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
    writeFileSync(eventWatchDaemonFile(), JSON.stringify({ pid, startedAt: new Date().toISOString() }));
  }

  it('keeps the record and fails when the daemon is still alive after the kill', () => {
    const pid = sleeper();
    try {
      writeRecord(pid);
      vi.mocked(processUtils.killProcessTreeSync).mockImplementationOnce(() => false);
      expect(() => asWindows(() => stopBackground())).toThrow(/still running/);
      expect(existsSync(eventWatchDaemonFile())).toBe(true);
      expect(processUtils.isProcessAlive(pid)).toBe(true);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
  }, 10_000);

  it('removes the record once the daemon is gone', () => {
    const pid = sleeper();
    writeRecord(pid);
    const restore = killedAsWindowsTree(pid);
    try {
      expect(asWindows(() => stopBackground())).toBe('stopped');
      expect(existsSync(eventWatchDaemonFile())).toBe(false);
    } finally {
      restore();
    }
  }, 10_000);

  it('reports a run that only had a spawning row as failed, and closes it as spawned', () => {
    const pid = sleeper();
    writeRecord(pid);
    // The row comes after the record's start, so it belongs to this watcher.
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    const spawning = { type: 'spawning', at: new Date().toISOString(), run: 'run-1', ruleId: 'rule-1', rule: 'r', key: 'pr:7', subject: '#7' };
    writeFileSync(ruleRunsFile(), `${JSON.stringify(spawning)}\n`);
    const restore = killedAsWindowsTree(pid);
    try {
      expect(asWindows(() => stopBackground())).toBe('stopped');
      const rows = readFileSync(ruleRunsFile(), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows).toContainEqual(
        expect.objectContaining({ type: 'failed', ruleId: 'rule-1', key: 'pr:7', subject: '#7', reason: 'may not have started; it is not run again' }),
      );
      expect(rows).toContainEqual(expect.objectContaining({ type: 'done', run: 'run-1', spawned: true }));
    } finally {
      restore();
      rmSync(ruleRunsFile(), { force: true });
    }
  }, 10_000);

  it('says the watcher has stopped when the stop of its rule runs cannot be written', () => {
    const pid = sleeper();
    writeRecord(pid);
    // A directory where the rule file is: reading the open rows fails, so the stop cannot be written.
    mkdirSync(ruleRunsFile(), { recursive: true });
    const restore = killedAsWindowsTree(pid);
    try {
      expect(() => asWindows(() => stopBackground())).toThrow(/event-watch has stopped \(pid \d+\), but could not write the stop of/);
      expect(existsSync(eventWatchDaemonFile())).toBe(false);
    } finally {
      restore();
      rmSync(ruleRunsFile(), { recursive: true, force: true });
    }
  }, 10_000);
});

describe('event-watch chat replies', () => {
  it('marks event-watch events as ones that take no chat reply', () => {
    expect(isEventWatchEvent('github-pr')).toBe(true);
    expect(isEventWatchEvent('tmux-keyword')).toBe(true);
    expect(isEventWatchEvent('cron-output')).toBe(false);
  });
});
