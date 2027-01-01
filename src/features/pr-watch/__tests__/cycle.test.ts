import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDaemonState, runPrWatchCycle, type PrWatchCycleContext } from '../daemon.js';
import type { GhRunner } from '../gh.js';
import { addWatch, claimPending, mutateRecord, readRecord, recordPostedComments, type PrKey } from '../store.js';

const RATE_OK = JSON.stringify({ resources: { core: { remaining: 4000 }, graphql: { remaining: 4000 } } });
const RATE_LOW = JSON.stringify({ resources: { core: { remaining: 4000 }, graphql: { remaining: 50 } } });
const GITHUB_12: PrKey = { host: 'github.com', owner: 'acme', repo: 'app', number: 12 };
const URL_12 = 'https://github.com/acme/app/pull/12';

interface Script {
  checks: string;
  /** Issue comments. Served in pages of 100, like the API, so a comment past the first page is reachable. */
  comments: unknown[];
  /** Reviews of the PR, served whole (the API has no since for them). */
  reviews?: unknown[];
  rate: string;
  /** A host whose rate_limit endpoint answers with an error (a GitHub Enterprise host with the endpoint disabled). */
  rateDisabledHost?: string;
  head: string;
  state?: string;
}

function stamp(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 19, 10) + seconds * 1000).toISOString();
}

function commentRow(id: number, login: string, body: string, updatedAt: string) {
  return { id, html_url: `https://github.com/acme/app/pull/12#issuecomment-${id}`, user: { login }, body, updated_at: updatedAt };
}

/** A gh stand-in: answers from the mutable script and records every call. */
function scriptedGh(script: Script) {
  const calls: string[] = [];
  const run = (async (args: string[]) => {
    const joined = args.join(' ');
    calls.push(joined);
    if (joined.endsWith(' rate_limit')) {
      if (script.rateDisabledHost && joined.includes(`--hostname ${script.rateDisabledHost} `)) {
        return { code: 1, stdout: '', stderr: 'HTTP 404' };
      }
      return { code: 0, stdout: script.rate, stderr: '' };
    }
    if (joined.startsWith('pr view ')) {
      return {
        code: 0,
        stdout: JSON.stringify({ state: script.state ?? 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', reviewDecision: '', headRefOid: script.head }),
        stderr: '',
      };
    }
    if (joined.startsWith('pr checks ')) return { code: 0, stdout: script.checks, stderr: '' };
    if (/\/issues\/\d+\/comments/.test(joined)) {
      // The API's since: only comments updated at or after the cursor.
      const from = decodeURIComponent(/since=([^&]+)/.exec(joined)?.[1] ?? '');
      const rows = script.comments.filter((row) => (row as { updated_at: string }).updated_at >= from);
      // Anchored on ? or &: a bare `page=` also matches inside `per_page=100`, which read every page as page 100.
      const page = Number(/[?&]page=(\d+)/.exec(joined)?.[1] ?? 1);
      return { code: 0, stdout: JSON.stringify(rows.slice((page - 1) * 100, page * 100)), stderr: '' };
    }
    if (/\/pulls\/\d+\/reviews/.test(joined)) return { code: 0, stdout: JSON.stringify(script.reviews ?? []), stderr: '' };
    if (/\/pulls\/\d+\/comments/.test(joined)) return { code: 0, stdout: '[]', stderr: '' };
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
    addWatch({ ...GITHUB_12, url: URL_12, cwd: '/w/app', nowMs: 1 }, root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function context(run: GhRunner, overrides: Partial<PrWatchCycleContext['config']> = {}, nowMs = 5_000_000): PrWatchCycleContext {
    return {
      root,
      config: { cycleMs: 60_000, limit: 30, budgetReserve: 200, ...overrides },
      runGh: run,
      headOf: async () => undefined,
      nowMs: () => nowMs,
      log: (entry) => { logged.push(entry); },
    };
  }

  it('does not deliver a review again after more comments than the kept keys', async () => {
    const script: Script = {
      checks: '[]',
      comments: [],
      reviews: [{ id: 9, html_url: `${URL_12}#pullrequestreview-9`, user: { login: 'alice' }, body: 'change this', state: 'CHANGES_REQUESTED', submitted_at: stamp(1) }],
      rate: RATE_OK,
      head: 'abc123',
    };
    const gh = scriptedGh(script);
    await runPrWatchCycle(context(gh.run), createDaemonState());
    expect(readRecord(GITHUB_12, root)?.pending).toHaveLength(1);
    script.comments = Array.from({ length: 2000 }, (_, i) => commentRow(100 + i, 'bob', `c${i}`, stamp(10 + i)));
    await runPrWatchCycle(context(gh.run), createDaemonState());
    mutateRecord(GITHUB_12, (record) => { record.pending = []; }, root);
    await runPrWatchCycle(context(gh.run), createDaemonState());
    expect(readRecord(GITHUB_12, root)?.pending).toEqual([]);
  });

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
      commentRow(1, 'alice', 'first', stamp(1)),
      commentRow(2, 'bob', 'second', stamp(2)),
      commentRow(3, 'me', 'mine', stamp(3)),
    ];
    recordPostedComments('https://github.com/acme/app/pull/12#issuecomment-3', root);
    const gh = scriptedGh({ checks: '[]', comments, rate: RATE_OK, head: 'abc123' });
    await runPrWatchCycle(context(gh.run), createDaemonState());
    const events = claimPending('/w/app', 's1', root);
    expect(events.map((e) => e.kind)).toEqual(['comments']);
    expect(events[0].summary).toContain('first');
    expect(events[0].summary).not.toContain('mine');
  });

  it('reads the comment cursor: a second cycle sends since= and gives no event for the same comments', async () => {
    const script: Script = { checks: '[]', comments: [commentRow(1, 'alice', 'first', stamp(1))], rate: RATE_OK, head: 'abc123' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run), state);
    expect(claimPending('/w/app', 's1', root).map((e) => e.kind)).toEqual(['comments']);
    await runPrWatchCycle(context(gh.run), state);
    expect(gh.calls.filter((c) => c.includes('/issues/12/comments') && c.includes('since='))).toHaveLength(1);
    expect(claimPending('/w/app', 's1', root)).toEqual([]);
  });

  it('gives only the comment that is new since the last cycle', async () => {
    const script: Script = { checks: '[]', comments: [commentRow(1, 'alice', 'first', stamp(1))], rate: RATE_OK, head: 'abc123' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run), state);
    claimPending('/w/app', 's1', root);
    script.comments.push(commentRow(2, 'bob', 'second', stamp(2)));
    await runPrWatchCycle(context(gh.run), state);
    const events = claimPending('/w/app', 's1', root);
    expect(events.map((e) => e.kind)).toEqual(['comments']);
    expect(events[0].summary).toContain('second');
    expect(events[0].summary).not.toContain('first');
  });

  it('does not wake the session when a comment already handled is edited', async () => {
    const script: Script = { checks: '[]', comments: [commentRow(1, 'bot', 'progress 1', stamp(1))], rate: RATE_OK, head: 'abc123' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run), state);
    expect(claimPending('/w/app', 's1', root)).toHaveLength(1);
    script.comments[0] = commentRow(1, 'bot', 'progress 2', stamp(300));
    await runPrWatchCycle(context(gh.run), state);
    expect(claimPending('/w/app', 's1', root)).toEqual([]);
  });

  it('reads every page of comments, so a comment past the first hundred is delivered', async () => {
    const comments = Array.from({ length: 101 }, (_, i) => commentRow(i + 1, 'bot', `note ${i + 1}`, stamp(i)));
    const gh = scriptedGh({ checks: '[]', comments, rate: RATE_OK, head: 'abc123' });
    await runPrWatchCycle(context(gh.run), createDaemonState());
    const events = claimPending('/w/app', 's1', root);
    expect(events).toHaveLength(1);
    expect(events[0].summary).toContain('101 new');
    expect(events[0].summary).toContain('issuecomment-101');
    expect(gh.calls.some((c) => c.includes('page=2'))).toBe(true);
  });

  it('takes the comment cursor from GitHub times: a local clock an hour ahead still reads a comment written later', async () => {
    const script: Script = { checks: '[]', comments: [commentRow(1, 'alice', 'first', stamp(1))], rate: RATE_OK, head: 'abc123' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    const localClock = Date.parse(stamp(3600));
    await runPrWatchCycle(context(gh.run, {}, localClock), state);
    expect(claimPending('/w/app', 's1', root).map((e) => e.summary)).toEqual([expect.stringContaining('first')]);
    script.comments.push(commentRow(2, 'bob', 'second', stamp(10)));
    await runPrWatchCycle(context(gh.run, {}, localClock), state);
    expect(claimPending('/w/app', 's1', root).map((e) => e.summary)).toEqual([expect.stringContaining('second')]);
    expect(gh.calls).toContain(`api --hostname github.com repos/acme/app/issues/12/comments?since=${encodeURIComponent(stamp(-59))}&per_page=100&page=1`);
  });

  it('reads reviews: changes requested with no text is an event; a text-less comment and a pending review are not', async () => {
    const review = (id: number, login: string, state: string, body: string) => ({
      id,
      html_url: `https://github.com/acme/app/pull/12#pullrequestreview-${id}`,
      user: { login },
      body,
      state,
      submitted_at: stamp(id),
    });
    const reviews = [
      review(201, 'carol', 'CHANGES_REQUESTED', ''),
      review(202, 'dave', 'COMMENTED', ''),
      review(203, 'erin', 'PENDING', 'draft'),
      review(204, 'frank', 'COMMENTED', 'looks good'),
    ];
    const gh = scriptedGh({ checks: '[]', comments: [], reviews, rate: RATE_OK, head: 'abc123' });
    await runPrWatchCycle(context(gh.run), createDaemonState());
    const events = claimPending('/w/app', 's1', root);
    expect(events.map((e) => e.kind)).toEqual(['comments']);
    expect(events[0].summary).toContain('carol');
    expect(events[0].summary).toContain('frank');
    expect(events[0].summary).not.toContain('dave');
    expect(events[0].summary).not.toContain('erin');
  });

  it('reads a closed PR again once it is reopened and added again', async () => {
    const script: Script = { checks: '[]', comments: [], rate: RATE_OK, head: 'abc123', state: 'CLOSED' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run), state);
    expect(readRecord(GITHUB_12, root)?.lastState).toBe('CLOSED');

    script.state = 'OPEN';
    script.checks = JSON.stringify([{ name: 'build', bucket: 'fail' }]);
    expect((await runPrWatchCycle(context(gh.run), state)).polled).toBe(0);
    addWatch({ ...GITHUB_12, url: URL_12, cwd: '/w/app', nowMs: 2 }, root);
    expect((await runPrWatchCycle(context(gh.run), state)).polled).toBe(1);
    expect(readRecord(GITHUB_12, root)?.lastState).toBe('OPEN');
    expect(claimPending('/w/app', 's1', root).map((event) => event.kind)).toEqual(['state_change', 'ci_failure']);
  });

  it('polls a rotating window when more PRs are watched than the limit', async () => {
    addWatch({ ...GITHUB_12, number: 13, url: 'https://github.com/acme/app/pull/13', cwd: '/w/app', nowMs: 2 }, root);
    addWatch({ ...GITHUB_12, number: 14, url: 'https://github.com/acme/app/pull/14', cwd: '/w/app', nowMs: 3 }, root);
    const gh = scriptedGh({ checks: '[]', comments: [], rate: RATE_OK, head: 'abc123' });
    const state = createDaemonState();
    await runPrWatchCycle(context(gh.run, { limit: 2 }), state);
    await runPrWatchCycle(context(gh.run, { limit: 2 }), state);
    const polled = new Set(gh.calls.filter((c) => c.startsWith('pr view ')).map((c) => c.split(' ')[2]));
    expect(polled.size).toBe(3);
    expect(readRecord({ ...GITHUB_12, number: 14 }, root)?.lastState).toBe('OPEN');
  });

  it('polls a GitHub Enterprise PR on its own host, and a host without rate_limit does not stop the cycle', async () => {
    addWatch({ host: 'ghe.example.com', owner: 'acme', repo: 'app', number: 7, url: 'https://ghe.example.com/acme/app/pull/7', cwd: '/w/app', nowMs: 2 }, root);
    const gh = scriptedGh({ checks: '[]', comments: [], rate: RATE_OK, rateDisabledHost: 'ghe.example.com', head: 'abc123' });
    const result = await runPrWatchCycle(context(gh.run), createDaemonState());
    expect(result.polled).toBe(2);
    expect(gh.calls).toContain('api --hostname ghe.example.com repos/acme/app/issues/7/comments?per_page=100&page=1');
    expect(gh.calls).toContain('api --hostname github.com repos/acme/app/issues/12/comments?per_page=100&page=1');
  });

  it('keeps the comment cursor between cycles so a comment is reported once', async () => {
    const script: Script = { checks: '[]', comments: [commentRow(1, 'alice', 'first', stamp(1))], rate: RATE_OK, head: 'abc123' };
    const gh = scriptedGh(script);
    const state = createDaemonState();
    const summaries: string[] = [];
    const cursors: Array<string | undefined> = [];
    for (let cycle = 1; cycle <= 4; cycle += 1) {
      if (cycle === 3) script.comments.push(commentRow(2, 'alice', 'second', stamp(2)));
      await runPrWatchCycle(context(gh.run), state);
      summaries.push(...claimPending('/w/app', 's1', root).map((event) => event.summary));
      cursors.push(readRecord(GITHUB_12, root)?.commentCursors.issues);
    }
    expect(summaries.filter((summary) => summary.includes('first'))).toHaveLength(1);
    expect(summaries.filter((summary) => summary.includes('second'))).toHaveLength(1);
    expect(cursors).toEqual([stamp(-59), stamp(-59), stamp(-58), stamp(-58)]);
  });

  it('reads a PR whose clone directory was removed: gh runs in the state root, no HEAD is read, and the merge is saved', async () => {
    const clone = realpathSync.native(mkdtempSync(join(tmpdir(), 'pr-watch-clone-')));
    rmSync(clone, { recursive: true, force: true });
    const key: PrKey = { ...GITHUB_12, number: 21 };
    addWatch({ ...key, url: 'https://github.com/acme/app/pull/21', cwd: clone, nowMs: 2 }, root);
    const gh = scriptedGh({ checks: '[]', comments: [], rate: RATE_OK, head: 'abc123', state: 'MERGED' });
    const cwds: Array<string | undefined> = [];
    // Like execFile, a cwd that does not exist fails the call.
    const run: GhRunner = async (args, options) => {
      cwds.push(options?.cwd);
      if (options?.cwd !== undefined && !existsSync(options.cwd)) throw new Error(`spawn gh ENOENT: ${options.cwd}`);
      return gh.run(args, options);
    };
    const heads: string[] = [];
    const cycle = { ...context(run), headOf: async (dir: string) => { heads.push(dir); return undefined; } };

    await runPrWatchCycle(cycle, createDaemonState());

    expect(logged.filter((entry) => entry.event === 'poll_failed')).toEqual([]);
    expect(heads).toEqual([]);
    expect(new Set(cwds)).toEqual(new Set([root]));
    expect(readRecord(key, root)?.lastState).toBe('MERGED');
  });

  it('reads a PR whose clone directory exists in that directory, with HEAD read from it', async () => {
    const clone = realpathSync.native(mkdtempSync(join(tmpdir(), 'pr-watch-clone-')));
    addWatch({ ...GITHUB_12, number: 22, url: 'https://github.com/acme/app/pull/22', cwd: clone, nowMs: 2 }, root);
    const gh = scriptedGh({ checks: '[]', comments: [], rate: RATE_OK, head: 'abc123' });
    const cwds: Array<string | undefined> = [];
    const run: GhRunner = (args, options) => {
      cwds.push(options?.cwd);
      return gh.run(args, options);
    };
    const heads: string[] = [];
    const cycle = { ...context(run), headOf: async (dir: string) => { heads.push(dir); return undefined; } };

    await runPrWatchCycle(cycle, createDaemonState());

    expect(heads).toEqual([clone]);
    expect(cwds).toContain(clone);
    rmSync(clone, { recursive: true, force: true });
  });

  it('still logs a real gh failure for a PR whose clone directory was removed', async () => {
    const clone = realpathSync.native(mkdtempSync(join(tmpdir(), 'pr-watch-clone-')));
    rmSync(clone, { recursive: true, force: true });
    const url = 'https://github.com/acme/app/pull/23';
    addWatch({ ...GITHUB_12, number: 23, url, cwd: clone, nowMs: 2 }, root);
    const gh = scriptedGh({ checks: '[]', comments: [], rate: RATE_OK, head: 'abc123' });
    const run: GhRunner = (args, options) => (args[0] === 'pr' && args[2] === url
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'boom' })
      : gh.run(args, options));

    await runPrWatchCycle(context(run), createDaemonState());

    expect(logged).toContainEqual(expect.objectContaining({ event: 'poll_failed', pr: url }));
  });
});
