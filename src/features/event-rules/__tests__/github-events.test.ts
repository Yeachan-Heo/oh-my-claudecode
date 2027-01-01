import { describe, expect, it } from 'vitest';
import type { GhResult, GhRunner } from '../../pr-watch/gh.js';
import { createEventsState, eventsStateSchema, readRepoEvents, type EventsSince, type EventsState } from '../github-events.js';
import type { RuleEvent } from '../types.js';

const REPO = 'acme/shop';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const CI: RuleEvent[] = ['ci-passed', 'ci-failed'];
/** The gap a result needs between its first answer and its confirming answer. */
const CONFIRM = 60_000;

/** All-digit shas on purpose: they must reach GraphQL as strings. */
const sha = (n: number): string => String(n).padStart(40, '0');
const ago = (minutes: number): string => new Date(NOW - minutes * MIN).toISOString();

interface RunOptions {
  branch?: string;
  status?: string;
  fork?: boolean;
}

function run(n: number, minutes: number, options: RunOptions = {}): Record<string, unknown> {
  return {
    head_sha: sha(n),
    head_branch: options.branch ?? 'main',
    status: options.status ?? 'completed',
    updated_at: ago(minutes),
    html_url: `https://github.com/acme/shop/actions/runs/${n}`,
    display_title: `CI ${n}`,
    actor: { login: 'alice' },
    head_repository: { full_name: options.fork ? 'bob/shop' : REPO },
  };
}

function pull(number: number, minutes: number): Record<string, unknown> {
  return {
    number,
    title: `Change ${number}`,
    html_url: `https://github.com/acme/shop/pull/${number}`,
    updated_at: ago(minutes),
    merged_at: ago(minutes),
    merge_commit_sha: sha(number),
    base: { ref: 'main' },
    user: { login: 'alice' },
    labels: [],
  };
}

function issue(number: number, minutes: number, isPull = false): Record<string, unknown> {
  return {
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/acme/shop/issues/${number}`,
    created_at: ago(minutes),
    user: { login: 'alice' },
    labels: [],
    ...(isPull ? { pull_request: { url: `https://api.github.com/repos/acme/shop/pulls/${number}` } } : {}),
  };
}

/** What the fake GitHub holds. Lists are newest first, as the endpoints return them. */
interface World {
  core?: number;
  pulls?: Record<string, unknown>[];
  issues?: Record<string, unknown>[];
  runs?: Record<string, unknown>[];
  /** statusCheckRollup state by commit sha. A sha without an entry has no rollup. */
  rollups?: Record<string, string>;
}

type FakeGh = GhRunner & { readonly calls: string[] };

const ok = (payload: unknown): GhResult => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' });
const failed = (stderr: string): GhResult => ({ code: 1, stdout: '', stderr });

function pageOf<T>(items: T[], target: string): T[] {
  const page = Number(/[?&]page=(\d+)/.exec(target)?.[1] ?? 1);
  return items.slice((page - 1) * 100, page * 100);
}

/** Answers gh calls from a world; list endpoints are paged by per_page=100 and page. */
function github(world: World): (args: string[]) => GhResult {
  return (args) => {
    const target = args[1] ?? '';
    if (target === 'rate_limit') {
      return ok({ resources: { core: { remaining: world.core ?? 5000 }, graphql: { remaining: 5000 } } });
    }
    if (target === 'graphql') {
      const oid = args.find((arg) => arg.startsWith('oid='))?.slice('oid='.length) ?? '';
      const state = world.rollups?.[oid];
      return ok({ data: { repository: { object: { statusCheckRollup: state === undefined ? null : { state } } } } });
    }
    if (target.startsWith(`repos/${REPO}/pulls?`)) return ok(pageOf(world.pulls ?? [], target));
    if (target.startsWith(`repos/${REPO}/issues?`)) return ok(pageOf(world.issues ?? [], target));
    if (target.startsWith(`repos/${REPO}/actions/runs?`)) {
      return ok({ total_count: (world.runs ?? []).length, workflow_runs: pageOf(world.runs ?? [], target) });
    }
    return failed(`unexpected gh call: ${target}`);
  };
}

function fakeGh(route: (args: string[]) => GhResult): FakeGh {
  const calls: string[] = [];
  return Object.assign(async (args: string[]) => {
    calls.push(args.join(' '));
    return route(args);
  }, { calls });
}

function graphqlCalls(gh: FakeGh): number {
  return gh.calls.filter((call) => call.startsWith('api graphql ')).length;
}

function readWatch(gh: GhRunner, state: EventsState, now: number, kinds: RuleEvent[] = CI, since?: EventsSince) {
  return readRepoEvents(REPO, kinds, since ?? { list: now - DAY, ci: now - DAY }, state, gh, 'watch', () => now);
}

describe('CI groups in a watch read', () => {
  it('two completed runs with SUCCESS give one ci-passed, once a second answer confirms it', async () => {
    const gh = fakeGh(github({ runs: [run(1, 10), run(1, 12)], rollups: { [sha(1)]: 'SUCCESS' } }));
    const state = createEventsState();
    expect((await readWatch(gh, state, NOW)).events).toEqual([]);
    const result = await readWatch(gh, state, NOW + CONFIRM);
    expect(result.events.map((event) => [event.kind, event.key])).toEqual([['ci-passed', `ci:${sha(1)}:main:passed`]]);
    expect(graphqlCalls(gh)).toBe(2);
  });

  it('one run still in_progress gives no event and no GraphQL query', async () => {
    const gh = fakeGh(github({ runs: [run(2, 5, { status: 'in_progress' }), run(2, 6)], rollups: { [sha(2)]: 'SUCCESS' } }));
    const result = await readWatch(gh, createEventsState(), NOW);
    expect(result.events).toEqual([]);
    expect(graphqlCalls(gh)).toBe(0);
  });

  it('a run from a fork gives no event', async () => {
    const gh = fakeGh(github({ runs: [run(3, 5, { fork: true })], rollups: { [sha(3)]: 'SUCCESS' } }));
    const result = await readWatch(gh, createEventsState(), NOW);
    expect(result.events).toEqual([]);
    expect(graphqlCalls(gh)).toBe(0);
  });

  it('after confirmation, reads with no change make no GraphQL query', async () => {
    const state = createEventsState();
    const gh = fakeGh(github({ runs: [run(4, 10)], rollups: { [sha(4)]: 'SUCCESS' } }));
    const first = await readWatch(gh, state, NOW);
    const second = await readWatch(gh, state, NOW + CONFIRM);
    const third = await readWatch(gh, state, NOW + 2 * CONFIRM);
    const fourth = await readWatch(gh, state, NOW + 3 * CONFIRM);
    expect([first, second, third, fourth].map((result) => result.events.length)).toEqual([0, 1, 0, 0]);
    expect(graphqlCalls(gh)).toBe(2);
  });

  it('eleven groups: at most ten queries per read, confirmations of the oldest first, the eleventh last', async () => {
    const runs = Array.from({ length: 11 }, (_, i) => run(20 + i, 60 - i));
    const rollups = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [sha(20 + i), 'SUCCESS']));
    const gh = fakeGh(github({ runs, rollups }));
    const state = createEventsState();
    const first = await readWatch(gh, state, NOW);
    expect(graphqlCalls(gh)).toBe(10);
    expect(first.events).toEqual([]);
    const second = await readWatch(gh, state, NOW + CONFIRM);
    expect(graphqlCalls(gh)).toBe(20);
    expect(second.events).toHaveLength(10);
    const third = await readWatch(gh, state, NOW + 2 * CONFIRM);
    expect(graphqlCalls(gh)).toBe(21);
    expect(third.events).toEqual([]);
    const fourth = await readWatch(gh, state, NOW + 3 * CONFIRM);
    expect(graphqlCalls(gh)).toBe(22);
    expect(fourth.events.map((event) => event.sha)).toEqual([sha(30)]);
  });

  it('a group with updated_at before since.ci makes no GraphQL query', async () => {
    const gh = fakeGh(github({ runs: [run(50, 180)], rollups: { [sha(50)]: 'SUCCESS' } }));
    const result = await readWatch(gh, createEventsState(), NOW, CI, { list: NOW - DAY, ci: NOW - 60 * MIN });
    expect(result.events).toEqual([]);
    expect(graphqlCalls(gh)).toBe(0);
  });
});

describe('CI confirmation in a watch read', () => {
  it('a second answer 30 s after the first asks nothing and gives no event', async () => {
    const gh = fakeGh(github({ runs: [run(90, 10)], rollups: { [sha(90)]: 'SUCCESS' } }));
    const state = createEventsState();
    const first = await readWatch(gh, state, NOW);
    const second = await readWatch(gh, state, NOW + 30_000);
    expect(first.events).toEqual([]);
    expect(second.events).toEqual([]);
    expect(graphqlCalls(gh)).toBe(1);
  });

  it('a different answer on the second read restarts the wait and emits only the confirmed result', async () => {
    const world: World = { runs: [run(91, 10)], rollups: { [sha(91)]: 'FAILURE' } };
    const gh = fakeGh(github(world));
    const state = createEventsState();
    await readWatch(gh, state, NOW);
    world.rollups = { [sha(91)]: 'SUCCESS' };
    const second = await readWatch(gh, state, NOW + CONFIRM);
    expect(second.events).toEqual([]);
    const third = await readWatch(gh, state, NOW + 2 * CONFIRM);
    expect(third.events.map((event) => [event.kind, event.key])).toEqual([['ci-passed', `ci:${sha(91)}:main:passed`]]);
    expect(graphqlCalls(gh)).toBe(3);
  });

  it('state saved as JSON and read back with eventsStateSchema keeps the wait and the confirmation', async () => {
    const gh = fakeGh(github({ runs: [run(92, 10)], rollups: { [sha(92)]: 'SUCCESS' } }));
    const state = createEventsState();
    await readWatch(gh, state, NOW);
    const restored = eventsStateSchema.parse(JSON.parse(JSON.stringify(state)));
    const second = await readWatch(gh, restored, NOW + CONFIRM);
    expect(second.events.map((event) => event.kind)).toEqual(['ci-passed']);
    const saved = eventsStateSchema.parse(JSON.parse(JSON.stringify(restored)));
    const third = await readWatch(gh, saved, NOW + 2 * CONFIRM);
    expect(third.events).toEqual([]);
    expect(graphqlCalls(gh)).toBe(2);
  });
});

describe('CI timing in a watch read', () => {
  it('a run created 25 minutes before the read, in_progress and then completed, gives one ci-passed after confirmation', async () => {
    const world: World = { runs: [run(40, 25, { status: 'in_progress' })], rollups: { [sha(40)]: 'SUCCESS' } };
    const gh = fakeGh(github(world));
    const state = createEventsState();
    const first = await readWatch(gh, state, NOW - 10 * MIN);
    expect(first.events).toEqual([]);
    expect(graphqlCalls(gh)).toBe(0);
    world.runs = [run(40, 2)];
    const second = await readWatch(gh, state, NOW);
    expect(second.events).toEqual([]);
    const third = await readWatch(gh, state, NOW + CONFIRM);
    expect(third.events.map((event) => [event.kind, event.key])).toEqual([['ci-passed', `ci:${sha(40)}:main:passed`]]);
    expect(graphqlCalls(gh)).toBe(2);
  });

  it('a confirmed group is not asked again when another group completes', async () => {
    const world: World = {
      runs: [run(40, 25, { status: 'in_progress' }), run(41, 15)],
      rollups: { [sha(40)]: 'SUCCESS', [sha(41)]: 'SUCCESS' },
    };
    const gh = fakeGh(github(world));
    const state = createEventsState();
    await readWatch(gh, state, NOW - 10 * MIN);
    const confirmed = await readWatch(gh, state, NOW - 10 * MIN + CONFIRM);
    expect(confirmed.events.map((event) => event.sha)).toEqual([sha(41)]);
    expect(graphqlCalls(gh)).toBe(2);
    world.runs = [run(40, 2), run(41, 15)];
    const third = await readWatch(gh, state, NOW);
    expect(third.events).toEqual([]);
    expect(graphqlCalls(gh)).toBe(3);
    const fourth = await readWatch(gh, state, NOW + CONFIRM);
    expect(fourth.events.map((event) => event.sha)).toEqual([sha(40)]);
    expect(graphqlCalls(gh)).toBe(4);
  });

  it('a run from three hours ago re-run from red to green gives ci-failed, then ci-passed', async () => {
    const world: World = { runs: [run(60, 170)], rollups: { [sha(60)]: 'FAILURE' } };
    const gh = fakeGh(github(world));
    const state = createEventsState();
    expect((await readWatch(gh, state, NOW - 165 * MIN)).events).toEqual([]);
    const failed = await readWatch(gh, state, NOW - 164 * MIN);
    expect(failed.events.map((event) => event.kind)).toEqual(['ci-failed']);
    world.runs = [run(60, 1)];
    world.rollups = { [sha(60)]: 'SUCCESS' };
    expect((await readWatch(gh, state, NOW)).events).toEqual([]);
    const passed = await readWatch(gh, state, NOW + CONFIRM);
    expect(passed.events.map((event) => event.kind)).toEqual(['ci-passed']);
    expect(graphqlCalls(gh)).toBe(4);
  });

  it('a PENDING group is asked every five minutes, for two hours at most', async () => {
    const gh = fakeGh(github({ runs: [run(70, 10)], rollups: { [sha(70)]: 'PENDING' } }));
    const state = createEventsState();
    let emitted = 0;
    for (let minute = 0; minute <= 145; minute += 5) {
      emitted += (await readWatch(gh, state, NOW + minute * MIN)).events.length;
    }
    expect(emitted).toBe(0);
    expect(graphqlCalls(gh)).toBe(25);
  });
});

describe('pull requests and issues', () => {
  it('120 merges in the last 24 hours are all in the result, across two pages', async () => {
    const pulls = [...Array.from({ length: 120 }, (_, i) => pull(1000 - i, 10 + i)), pull(1, 25 * 60)];
    const gh = fakeGh(github({ pulls }));
    const result = await readWatch(gh, createEventsState(), NOW, ['pr-merged']);
    expect(result.events).toHaveLength(120);
    expect(result.truncated).toEqual([]);
    expect(result.events.at(-1)?.key).toBe(`pr:1000:merged:${ago(10)}`);
    expect(gh.calls.some((call) => call.includes('page=2'))).toBe(true);
    expect(gh.calls.some((call) => call.includes('page=3'))).toBe(false);
  });

  it('an issue with a pull_request field is skipped', async () => {
    const gh = fakeGh(github({ issues: [issue(7, 5), issue(8, 6, true)] }));
    const result = await readWatch(gh, createEventsState(), NOW, ['issue-opened']);
    expect(result.events.map((event) => [event.kind, event.number])).toEqual([['issue-opened', 7]]);
  });

  it('five full pages of pull requests report pr-merged as truncated', async () => {
    const pulls = Array.from({ length: 500 }, (_, i) => pull(5000 - i, 1 + i));
    const gh = fakeGh(github({ pulls }));
    const result = await readWatch(gh, createEventsState(), NOW, ['pr-merged']);
    expect(result.events).toHaveLength(500);
    expect(result.truncated).toEqual(['pr-merged']);
    expect(gh.calls.filter((call) => call.includes('pulls?')).length).toBe(5);
  });
});

/** The lower bound of the created filter on the runs query, as an ISO time. */
function runsFrom(gh: FakeGh): string {
  const call = gh.calls.find((entry) => entry.includes('actions/runs?')) ?? '';
  return decodeURIComponent(/created=([^&\s]+)/.exec(call)?.[1] ?? '').replace(/^>=/, '');
}

describe('CI runs query window', () => {
  it('starts at the CI cursor when the cursor is older than the 24 hour window', async () => {
    const cursor = NOW - 3 * DAY;
    const gh = fakeGh(github({ runs: [] }));
    await readRepoEvents(REPO, CI, { list: cursor, ci: cursor }, createEventsState(), gh, 'watch', () => NOW);
    expect(runsFrom(gh)).toBe(new Date(cursor).toISOString());
  });

  it('never starts after the CI cursor, even when the clock has moved on since the cursor was set', async () => {
    const cursor = NOW - DAY;
    const gh = fakeGh(github({ runs: [] }));
    await readRepoEvents(REPO, CI, { list: cursor, ci: cursor }, createEventsState(), gh, 'watch', () => NOW + MIN);
    expect(runsFrom(gh)).toBe(new Date(cursor).toISOString());
  });

  it('starts at the 24 hour window when the cursor is newer than the window', async () => {
    const cursor = NOW - MIN;
    const gh = fakeGh(github({ runs: [] }));
    await readRepoEvents(REPO, CI, { list: cursor, ci: cursor }, createEventsState(), gh, 'watch', () => NOW);
    expect(runsFrom(gh)).toBe(new Date(NOW - DAY).toISOString());
  });
});

describe('budget and errors', () => {
  it('a rate budget under 200 skips the read: no list and no GraphQL call', async () => {
    const gh = fakeGh(github({ core: 150, pulls: [pull(1, 5)], runs: [run(80, 5)], rollups: { [sha(80)]: 'SUCCESS' } }));
    const result = await readWatch(gh, createEventsState(), NOW, ['pr-merged', 'ci-passed']);
    expect(result).toEqual({ events: [], truncated: [], skipped: true });
    expect(gh.calls).toEqual(['api rate_limit']);
  });

  it('a budget above the reserve reads, and an empty result is not marked skipped', async () => {
    const gh = fakeGh(github({ pulls: [] }));
    const result = await readWatch(gh, createEventsState(), NOW, ['pr-merged']);
    expect(result).toEqual({ events: [], truncated: [], skipped: false });
    expect(gh.calls.some((call) => call.includes('pulls?'))).toBe(true);
  });

  it('a gh error on a list read rejects and leaves the state as it was', async () => {
    const state = createEventsState();
    const route = github({ runs: [run(81, 5)] });
    const gh = fakeGh((args) => (args[1]?.startsWith('repos/') ? failed('HTTP 500') : route(args)));
    await expect(readWatch(gh, state, NOW)).rejects.toThrow(/HTTP 500/);
    expect(state).toEqual(createEventsState());
  });
});

describe('preview', () => {
  it('reads one page with no time bound, and the newest 20 completed CI groups, and changes no state', async () => {
    const runs = Array.from({ length: 25 }, (_, i) => run(70 + i, 10 + i));
    const rollups = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [sha(70 + i), 'SUCCESS']));
    const gh = fakeGh(github({ pulls: [pull(1, 48 * 60)], runs, rollups }));
    const state = createEventsState();
    const result = await readRepoEvents(REPO, ['pr-merged', 'ci-passed'], { list: NOW - DAY, ci: NOW - DAY }, state, gh, 'preview', () => NOW);
    expect(result.skipped).toBe(false);
    expect(result.events.filter((event) => event.kind === 'pr-merged').map((event) => event.number)).toEqual([1]);
    const passed = result.events.filter((event) => event.kind === 'ci-passed');
    expect(new Set(passed.map((event) => event.sha))).toEqual(new Set(Array.from({ length: 20 }, (_, i) => sha(70 + i))));
    expect(graphqlCalls(gh)).toBe(20);
    expect(gh.calls.some((call) => call.includes('created=') || call.includes('rate_limit'))).toBe(false);
    expect(state).toEqual(createEventsState());
  });
});
