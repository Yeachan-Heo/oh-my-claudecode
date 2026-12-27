import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDaemonState, runPrWatchCycle, type PrWatchCycleContext } from '../daemon.js';
import type { GhRunner } from '../gh.js';
import { addWatch, claimPending, readRecord, recordPostedComments } from '../store.js';

const RATE_OK = JSON.stringify({ resources: { core: { remaining: 4000 }, graphql: { remaining: 4000 } } });
const RATE_LOW = JSON.stringify({ resources: { core: { remaining: 4000 }, graphql: { remaining: 50 } } });

interface Script {
  checks: string;
  comments: unknown[];
  rate: string;
  head: string;
  state?: string;
}

/** A gh stand-in: answers from the mutable script and records every call. */
function scriptedGh(script: Script) {
  const calls: string[] = [];
  const run = (async (args: string[]) => {
    const joined = args.join(' ');
    calls.push(joined);
    if (joined === 'api rate_limit') return { code: 0, stdout: script.rate, stderr: '' };
    if (joined.startsWith('pr view ')) {
      return { code: 0, stdout: JSON.stringify({ state: script.state ?? 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', reviewDecision: '', headRefOid: script.head }), stderr: '' };
    }
    if (joined.startsWith('pr checks ')) return { code: 0, stdout: script.checks, stderr: '' };
    if (joined.includes('/issues/') || joined.includes('/pulls/')) return { code: 0, stdout: JSON.stringify(script.comments), stderr: '' };
    throw new Error(`unexpected gh call: ${joined}`);
  }) as GhRunner;
  return { run, calls };
}

describe('runPrWatchCycle', () => {
  let root: string;
  let logged: Array<Record<string, unknown>>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-watch-cycle-'));
    logged = [];
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'https://github.com/acme/app/pull/12', cwd: '/w/app', nowMs: 1 }, root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function context(run: GhRunner, overrides: Partial<PrWatchCycleContext['config']> = {}): PrWatchCycleContext {
    return {
      root,
      config: { cycleMs: 60_000, limit: 30, budgetReserve: 200, ...overrides },
      runGh: run,
      headOf: async () => undefined,
      nowMs: () => 5_000_000,
      log: (entry) => { logged.push(entry); },
    };
  }

  it('turns a failing check into one pending ci_failure that mentions the PR number', async () => {
    const gh = scriptedGh({ checks: JSON.stringify([{ name: 'build', bucket: 'fail' }]), comments: [], rate: RATE_OK, head: 'abc123' });
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run), state);
    await runPrWatchCycle(context(gh.run), state);
    const events = claimPending('/w/app', 's1', root);
    expect(events.map((e) => e.kind)).toEqual(['ci_failure']);
    expect(events[0].summary).toContain('#12');
  });

  it('reads nothing from the PRs while the rate budget is under the reserve', async () => {
    const gh = scriptedGh({ checks: '[]', comments: [], rate: RATE_LOW, head: 'abc123' });
    const result = await runPrWatchCycle(context(gh.run), createDaemonState());
    expect(result.skipped).toBe('budget');
    expect(gh.calls.filter((c) => c.startsWith('pr view'))).toEqual([]);
    expect(logged.map((e) => e.event)).toEqual(['watch_budget_low']);
  });

  it('turns comments from other logins into one comments event and skips the session own comments', async () => {
    const comments = [
      { id: 1, html_url: 'https://github.com/acme/app/pull/12#issuecomment-1', user: { login: 'alice' }, body: 'first', updated_at: '2026-12-19T10:00:01Z' },
      { id: 2, html_url: 'https://github.com/acme/app/pull/12#issuecomment-2', user: { login: 'bob' }, body: 'second', updated_at: '2026-12-19T10:00:02Z' },
      { id: 3, html_url: 'https://github.com/acme/app/pull/12#issuecomment-3', user: { login: 'me' }, body: 'mine', updated_at: '2026-12-19T10:00:03Z' },
    ];
    recordPostedComments('https://github.com/acme/app/pull/12#issuecomment-3', root);
    const gh = scriptedGh({ checks: '[]', comments, rate: RATE_OK, head: 'abc123' });
    await runPrWatchCycle(context(gh.run), createDaemonState());
    const events = claimPending('/w/app', 's1', root);
    expect(events.map((e) => e.kind)).toEqual(['comments']);
    expect(events[0].summary).toContain('first');
    expect(events[0].summary).not.toContain('mine');
  });

  it('reads a closed PR again once it is reopened and added again', async () => {
    const script: Script = { checks: '[]', comments: [], rate: RATE_OK, head: 'abc123', state: 'CLOSED' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run), state);
    expect(readRecord('acme', 'app', 12, root)?.lastState).toBe('CLOSED');

    script.state = 'OPEN';
    script.checks = JSON.stringify([{ name: 'build', bucket: 'fail' }]);
    expect((await runPrWatchCycle(context(gh.run), state)).polled).toBe(0);
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'https://github.com/acme/app/pull/12', cwd: '/w/app', nowMs: 2 }, root);
    expect((await runPrWatchCycle(context(gh.run), state)).polled).toBe(1);
    expect(readRecord('acme', 'app', 12, root)?.lastState).toBe('OPEN');
    expect(claimPending('/w/app', 's1', root).map((event) => event.kind)).toEqual(['state_change', 'ci_failure']);
  });

  it('polls a rotating window when more PRs are watched than the limit', async () => {
    addWatch({ owner: 'acme', repo: 'app', number: 13, url: 'https://github.com/acme/app/pull/13', cwd: '/w/app', nowMs: 2 }, root);
    addWatch({ owner: 'acme', repo: 'app', number: 14, url: 'https://github.com/acme/app/pull/14', cwd: '/w/app', nowMs: 3 }, root);
    const gh = scriptedGh({ checks: '[]', comments: [], rate: RATE_OK, head: 'abc123' });
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run, { limit: 2 }), state);
    await runPrWatchCycle(context(gh.run, { limit: 2 }), state);
    const polled = new Set(gh.calls.filter((c) => c.startsWith('pr view ')).map((c) => c.split(' ')[2]));
    expect(polled.size).toBe(3);
    expect(readRecord('acme', 'app', 14, root)?.lastState).toBe('OPEN');
  });

  it('keeps the comment cursor between cycles so a comment is reported once', async () => {
    const at1 = '2026-12-19T10:00:01Z';
    const at2 = '2026-12-19T10:00:02Z';
    const comment = (id: number, body: string, updatedAt: string) => ({
      id,
      html_url: `https://github.com/acme/app/pull/12#issuecomment-${id}`,
      user: { login: 'alice' },
      body,
      updated_at: updatedAt,
    });
    const script = { checks: '[]', comments: [comment(1, 'first', at1)], rate: RATE_OK, head: 'abc123' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    const summaries: string[] = [];
    const cursors: Array<string | undefined> = [];
    for (let cycle = 1; cycle <= 4; cycle += 1) {
      if (cycle === 3) script.comments = [comment(1, 'first', at1), comment(2, 'second', at2)];
      await runPrWatchCycle(context(gh.run), state);
      summaries.push(...claimPending('/w/app', 's1', root).map((event) => event.summary));
      cursors.push(readRecord('acme', 'app', 12, root)?.commentCursor);
    }
    expect(summaries.filter((summary) => summary.includes('first'))).toHaveLength(1);
    expect(summaries.filter((summary) => summary.includes('second'))).toHaveLength(1);
    expect(cursors).toEqual([at1, at1, at2, at2]);
  });
});
