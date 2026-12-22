import { describe, expect, it } from 'vitest';
import { isEventWatchEvent } from '../../../notifications/config.js';
import { emitWatchEvent } from '../emit.js';
import { createGithubState, githubWebhookEvent, observeGithub } from '../github.js';
import { FatalWatchError, type WatchEvent } from '../types.js';
import { runAdapter } from '../websocket.js';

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

describe('emitWatchEvent delivery', () => {
  it('releases the id when nothing was delivered, so the next observation sends it', async () => {
    const id = uniqueId('release-on-failure');
    const results: unknown[] = [{ anySuccess: false }, { anySuccess: true }];
    const sent: string[] = [];
    const notifyFn = async (_event: unknown, data: { eventId: string }): Promise<unknown> => {
      sent.push(data.eventId);
      return results.shift() ?? null;
    };
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe(false);
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe(true);
    expect(sent).toEqual([id, id]);
  });

  it('releases the id when notify returns null (no platform sent it)', async () => {
    const id = uniqueId('release-on-null');
    const results: unknown[] = [null, { anySuccess: true }];
    const notifyFn = async (): Promise<unknown> => results.shift() ?? null;
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe(false);
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe(true);
  });

  it('keeps the id claimed after a delivery, so the same transition is not sent twice', async () => {
    const id = uniqueId('kept-after-success');
    let calls = 0;
    const notifyFn = async (): Promise<unknown> => {
      calls += 1;
      return { anySuccess: true };
    };
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe(true);
    expect(await emitWatchEvent(watchEvent(id), notifyFn as never)).toBe(false);
    expect(calls).toBe(1);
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
});

describe('event ids and the GitHub observer', () => {
  it('reports a re-run of a finished workflow run as a new event with the attempt in its id', async () => {
    const state = createGithubState();
    const emitted: WatchEvent[] = [];
    let attempt = 1;
    const ghExec = async (args: string[]): Promise<string> =>
      args[0] === 'pr'
        ? '[]'
        : JSON.stringify([{ databaseId: 123, status: 'completed', conclusion: 'failure', attempt }]);
    const emit = async (event: WatchEvent): Promise<unknown> => {
      emitted.push(event);
      return true;
    };
    await observeGithub('o/r', state, emit, ghExec);
    attempt = 2;
    await observeGithub('o/r', state, emit, ghExec);
    expect(emitted.map((event) => event.eventId)).toEqual(['gh:o/r:run:123:attempt:2:failure']);
  });

  it('ends the watcher only when gh is missing or not logged in, and retries other failures', async () => {
    const emit = async (): Promise<unknown> => true;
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

  it('puts the run attempt from a webhook into the id, matching the polling observer', () => {
    const event = githubWebhookEvent('workflow_run', {
      repository: { full_name: 'o/r' },
      workflow_run: { id: 123, status: 'completed', conclusion: 'failure', run_attempt: 2 },
    });
    expect(event?.eventId).toBe('gh:o/r:run:123:attempt:2:failure');
  });
});

describe('websocket adapter exit status', () => {
  it('gives no output when the adapter exits with an error, prints too much, or prints a valid object and succeeds', async () => {
    const ok = [process.execPath, '-e', 'process.stdout.write(JSON.stringify({ type: "gate", payload: { id: "prod" } }))'];
    expect(await runAdapter(ok, {})).toEqual({ type: 'gate', payload: { id: 'prod' } });
    const failing = [process.execPath, '-e', 'process.stdout.write(JSON.stringify({ type: "gate", payload: 1 })); process.exit(1)'];
    expect(await runAdapter(failing, {})).toBeNull();
    const loud = [process.execPath, '-e', 'process.stdout.write("x".repeat(9000))'];
    expect(await runAdapter(loud, {})).toBeNull();
  });
});

describe('event-watch chat replies', () => {
  it('marks event-watch events as ones that take no chat reply', () => {
    expect(isEventWatchEvent('github-pr')).toBe(true);
    expect(isEventWatchEvent('tmux-keyword')).toBe(true);
    expect(isEventWatchEvent('cron-output')).toBe(false);
  });
});
