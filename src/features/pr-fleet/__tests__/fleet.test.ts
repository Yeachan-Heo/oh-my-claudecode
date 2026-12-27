import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { getProcessStartIdentitySync } from '../../../platform/index.js';
import {
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  FleetError,
  canonicalRepo,
  fleetEnabled,
  listFleetPrs,
  NEEDS_HUMAN_MARKER,
  readFleetSettings,
  resolveFleetRepo,
  readFleetState,
  rearmFleetPr,
  recordFleetRound,
  sweepFleetPrs,
  AUTO_RELEASE_MARKER,
  type FleetContext,
  type FleetState,
} from '../index.js';

/** The gh arguments without `--hostname HOST`, so the fake answers an api call by its endpoint. */
function withoutHostname(args: string[]): string[] {
  const at = args.indexOf('--hostname');
  return at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
}

interface FakeComment {
  body: string;
  createdAt: string;
}

interface FakeTimelineEvent {
  event: 'labeled' | 'unlabeled';
  label: { name: string };
  created_at: string;
}

/**
 * Stateful stand-in for `gh`: it keeps labels and comments per PR and answers
 * only the calls the fleet makes. Every call is recorded for assertions.
 */
function fakeGh(clock: () => number = Date.now): {
  runner: GhRunner;
  calls: string[][];
  labels: Map<number, Set<string>>;
  comments: Map<number, FakeComment[]>;
  timeline: Map<number, FakeTimelineEvent[]>;
} {
  const calls: string[][] = [];
  const labels = new Map<number, Set<string>>();
  const comments = new Map<number, FakeComment[]>();
  const timeline = new Map<number, FakeTimelineEvent[]>();
  const repoLabels = new Set<string>();
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const flag = (args: string[], name: string): string => args[args.indexOf(name) + 1];

  const runner: GhRunner = (rawArgs) => {
    calls.push(rawArgs);
    return answer(withoutHostname(rawArgs));
  };
  const answer = (args: string[]): ReturnType<GhRunner> => {
    const [cmd, sub] = args;
    const pr = Number(args[2]);
    if (cmd === 'label' && sub === 'list') return ok(JSON.stringify([...repoLabels].map((name) => ({ name }))));
    if (cmd === 'label' && sub === 'create') {
      repoLabels.add(args[2]);
      return ok();
    }
    if (cmd === 'api' && sub === '--paginate') {
      const path = args[args.length - 1];
      const number = Number(/issues\/(\d+)\//.exec(path)?.[1]);
      if (path.includes('/timeline')) return ok(JSON.stringify([timeline.get(number) ?? []]));
      return ok(JSON.stringify([[...(labels.get(number) ?? new Set<string>())].map((name) => ({ name }))]));
    }
    if (cmd === 'pr' && sub === 'edit') {
      const set = labels.get(pr) ?? new Set<string>();
      const events = timeline.get(pr) ?? [];
      if (args.includes('--add-label')) {
        const name = flag(args, '--add-label');
        if (!set.has(name)) {
          set.add(name);
          events.push({ event: 'labeled', label: { name }, created_at: new Date(clock()).toISOString() });
        }
      }
      if (args.includes('--remove-label')) {
        const name = flag(args, '--remove-label');
        if (set.delete(name)) {
          events.push({ event: 'unlabeled', label: { name }, created_at: new Date(clock()).toISOString() });
        }
      }
      labels.set(pr, set);
      timeline.set(pr, events);
      return ok();
    }
    if (cmd === 'pr' && sub === 'comment') {
      const list = comments.get(pr) ?? [];
      list.push({ body: flag(args, '--body'), createdAt: new Date(clock()).toISOString() });
      comments.set(pr, list);
      return ok();
    }
    if (cmd === 'pr' && sub === 'view') {
      return ok(JSON.stringify({ comments: comments.get(pr) ?? [] }));
    }
    return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
  };
  return { runner, calls, labels, comments, timeline };
}

const SETTINGS = { maxRounds: 8, autoReleaseDays: 3 };

/** A shell's gh host, gh config or fleet settings would change every repo key and limit: each test starts without them. */
let savedEnv: NodeJS.ProcessEnv = {};

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (name === 'GH_HOST' || name === 'GH_CONFIG_DIR' || name.startsWith('OMC_FLEET')) delete process.env[name];
  }
});

afterEach(() => {
  for (const name of Object.keys(process.env)) {
    if (!(name in savedEnv)) delete process.env[name];
  }
  Object.assign(process.env, savedEnv);
});

/** Mirrors the per-PR effects lock path of the fleet module, so tests can hold or inspect the same lock. */
function effectsLockPath(stateDir: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return join(stateDir, 'pr-fleet-locks', `${digest}.lock`);
}

describe('PR fleet record', () => {
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ctxWith(gh: GhRunner, now = Date.now()): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now, enabled: true };
  }

  function record(gh: GhRunner, round: number, verdict: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed', now = Date.now()) {
    return recordFleetRound(ctxWith(gh, now), { repo: 'o/r', pr: 12, round, verdict });
  }

  function registry(): FleetState {
    return readFleetState(stateDir);
  }

  it('takes the PR over on the first record and creates the missing labels once', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'progress');
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    const creates = fake.calls.filter((c) => c[0] === 'label' && c[1] === 'create');
    expect(creates.map((c) => c[2])).toEqual([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]);

    record(fake.runner, 2, 'progress');
    expect(fake.calls.filter((c) => c[0] === 'label' && c[1] === 'create')).toHaveLength(2);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 2, lastRound: 2, takeover: true, needsHumanAt: null });
  });

  it('adopts a stop that GitHub records instead of starting a new round budget', () => {
    const fake = fakeGh();
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));

    const entry = record(fake.runner, 1, 'progress');

    expect(entry.needsHumanAt).not.toBeNull();
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 0, takeover: true });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('adopts a stop another state root recorded even when this one already has an entry', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'progress');
    fake.labels.get(12)?.add(FLEET_NEEDS_HUMAN_LABEL);

    const entry = record(fake.runner, 2, 'progress');

    expect(entry.needsHumanAt).not.toBeNull();
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rounds).toBe(1);
  });

  it('finishes a remote escalation that has the label but lost its comment', () => {
    const fake = fakeGh();
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));

    const entry = record(fake.runner, 1, 'progress');

    expect(entry.needsHumanAt).not.toBeNull();
    expect(entry.escalationApplied).toBe(true);
    expect((fake.comments.get(12) ?? []).some((comment) => comment.body.includes(NEEDS_HUMAN_MARKER))).toBe(true);
  });

  it('restarts the release countdown when adopting a stop from another root', () => {
    const fake = fakeGh();
    const startedAt = Date.now();
    // An old marker comment cannot date the current stop: a rearmed generation leaves one behind.
    fake.comments.set(12, [{ body: NEEDS_HUMAN_MARKER, createdAt: new Date(startedAt - 5 * 24 * 3600_000).toISOString() }]);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));

    const entry = record(fake.runner, 1, 'progress');

    expect(Date.parse(entry.needsHumanAt ?? '')).toBeGreaterThanOrEqual(startedAt - 1000);
    expect(entry.rounds).toBe(0);
  });

  it('posts the notification of a remote stop when only an earlier stop has a comment', () => {
    const fake = fakeGh();
    const stopAt = Date.now();
    // The earlier stop's comment predates the label GitHub shows now, so it is not this stop's notification.
    fake.comments.set(12, [{ body: `${NEEDS_HUMAN_MARKER}\n<!-- omc-fleet escalation:earlier -->`, createdAt: new Date(stopAt - 5 * 24 * 3600_000).toISOString() }]);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    fake.timeline.set(12, [{ event: 'labeled', label: { name: FLEET_NEEDS_HUMAN_LABEL }, created_at: new Date(stopAt - 1000).toISOString() }]);

    const entry = record(fake.runner, 1, 'progress', stopAt);

    expect(entry.escalationApplied).toBe(true);
    const notifications = (fake.comments.get(12) ?? []).filter((comment) => comment.body.includes(NEEDS_HUMAN_MARKER));
    expect(notifications).toHaveLength(2);
  });

  it('does not take an earlier stop comment for this stop when the local clock reads behind GitHub', () => {
    const base = Date.now();
    let github = base;
    const fake = fakeGh(() => github);
    for (let round = 1; round <= 8; round++) record(fake.runner, round, 'progress', base);
    // A person rearms at GitHub's time; the earlier stop's comment stays on the PR.
    github = base + 100_000;
    rearmFleetPr(ctxWith(fake.runner, base), 'o/r', 12);
    // This stop is labelled at GitHub's time, while the local clock still reads before the earlier comment.
    github = base + 200_000;
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'comment' ? { status: 1, stdout: '', stderr: 'comment forbidden' } : fake.runner(args);
    record(fake.runner, 1, 'blocked', base);
    record(fake.runner, 2, 'blocked', base);
    expect(() => record(failing, 3, 'blocked', base)).toThrow(/comment forbidden/);

    record(fake.runner, 4, 'progress', base);

    const notifications = (fake.comments.get(12) ?? []).filter((comment) => comment.body.includes(NEEDS_HUMAN_MARKER));
    expect(notifications).toHaveLength(2);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ escalationApplied: true });
  });

  it('restores omc:takeover when it adopts a remote stop on a PR that lacks it', () => {
    const fake = fakeGh();
    fake.labels.set(12, new Set([FLEET_NEEDS_HUMAN_LABEL]));

    const entry = record(fake.runner, 1, 'progress');

    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(entry).toMatchObject({ takeover: true, needsHumanAt: expect.any(String) });
  });

  it('restores a pending takeover when it adopts a newer remote stop', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const state = registry();
    state.prs['github.com/o/r#12'] = { ...state.prs['github.com/o/r#12'], restoreTakeover: true };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    // A release removed omc:takeover; another state root then escalated the PR.
    fake.labels.set(12, new Set([FLEET_NEEDS_HUMAN_LABEL]));

    const entry = record(fake.runner, 8, 'progress');

    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(entry).toMatchObject({ restoreTakeover: false, needsHumanAt: expect.any(String) });
  });

  it('follows a rearm another state root performed', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 8; round++) record(fake.runner, round, 'progress');
    // The person rearmed the PR from another state root: the label is gone, this registry still holds the stop.
    fake.labels.get(12)?.delete(FLEET_NEEDS_HUMAN_LABEL);

    const entry = record(fake.runner, 9, 'progress');

    expect(entry.needsHumanAt).toBeNull();
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 1, needsHumanAt: null });
  });

  it('follows a rearm that happened after its own completion write failed', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    const runner: GhRunner = (args) => {
      const result = fake.runner(args);
      // The label and comment land; only the registry write that marks them applied fails.
      if (!held && args[0] === 'pr' && args[1] === 'comment') {
        held = acquireFileLockSync(lockPathFor(join(stateDir, 'pr-fleet.json')));
      }
      return result;
    };
    try {
      expect(() => recordFleetRound({ ...ctxWith(runner), stateLockTimeoutMs: 20 }, { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' })).toThrow('Failed to acquire file lock');
    } finally {
      if (held) releaseFileLockSync(held);
    }
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ needsHumanAt: expect.any(String), escalationApplied: false });

    // A person rearms in another state root: the label goes, the comment stays.
    fake.labels.get(12)?.delete(FLEET_NEEDS_HUMAN_LABEL);

    const entry = record(fake.runner, 9, 'progress');
    expect(entry.needsHumanAt).toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rounds).toBe(1);
  });

  it('follows a rearm that happened after its label acknowledgement write failed', () => {
    let at = Date.UTC(2026, 11, 18, 12, 0, 0);
    const fake = fakeGh(() => at);
    const ctx = (gh: GhRunner, extra: Partial<FleetContext> = {}): FleetContext => ({ ...ctxWith(gh, at), ...extra });
    for (let round = 1; round <= 7; round++) {
      recordFleetRound(ctx(fake.runner), { repo: 'o/r', pr: 12, round, verdict: 'progress' });
    }
    let held: ReturnType<typeof acquireFileLockSync> = null;
    const runner: GhRunner = (args) => {
      const result = fake.runner(args);
      // The label add lands; only the registry write that acknowledges it fails.
      if (!held && args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        held = acquireFileLockSync(lockPathFor(join(stateDir, 'pr-fleet.json')));
      }
      return result;
    };
    try {
      expect(() => recordFleetRound(ctx(runner, { stateLockTimeoutMs: 20 }), { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' })).toThrow('Failed to acquire file lock');
    } finally {
      if (held) releaseFileLockSync(held);
    }
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ needsHumanAt: expect.any(String), escalationApplied: false });
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].labelApplied).not.toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.comments.get(12) ?? []).toHaveLength(0);

    // A person rearms in another state root: the label is removed, and GitHub records that transition.
    at += 60_000;
    fake.runner(['pr', 'edit', '12', '--repo', 'o/r', '--add-label', FLEET_TAKEOVER_LABEL]);
    fake.runner(['pr', 'edit', '12', '--repo', 'o/r', '--remove-label', FLEET_NEEDS_HUMAN_LABEL]);

    const entry = recordFleetRound(ctx(fake.runner), { repo: 'o/r', pr: 12, round: 9, verdict: 'progress' });

    expect(entry.needsHumanAt).toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rounds).toBe(1);
  });

  it('restores a pending takeover before a remote rearm clears its restore intent', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    // An interrupted release left its restore intent on disk and omc:takeover absent from GitHub.
    const state = registry();
    state.prs['github.com/o/r#12'] = {
      ...state.prs['github.com/o/r#12'],
      rounds: 8,
      needsHumanAt: new Date(Date.now() - 4 * 24 * 3600_000).toISOString(),
      labelApplied: true,
      restoreTakeover: true,
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    fake.labels.set(12, new Set());

    const entry = record(fake.runner, 9, 'progress');

    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(entry).toMatchObject({ needsHumanAt: null, restoreTakeover: false, rounds: 1 });
  });

  it('follows a rearm after its own notification failed', () => {
    const fake = fakeGh();
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'comment' ? { status: 1, stdout: '', stderr: 'comment forbidden' } : fake.runner(args);
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    expect(() => record(failing, 8, 'progress')).toThrow(/comment forbidden/);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ labelApplied: true, escalationApplied: false });

    // A person rearms in another state root: the label goes, and no comment ever marked the stop.
    fake.labels.get(12)?.delete(FLEET_NEEDS_HUMAN_LABEL);

    const entry = record(fake.runner, 9, 'progress');

    expect(entry.needsHumanAt).toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rounds).toBe(1);
  });

  it('does not post a second comment when another state root finished the notification', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'comment' ? { status: 1, stdout: '', stderr: 'comment forbidden' } : fake.runner(args);
    expect(() => record(failing, 8, 'progress')).toThrow(/comment forbidden/);
    expect(fake.comments.get(12) ?? []).toHaveLength(0);

    // Another state root finishes the notification under its own generation.
    fake.comments.set(12, [{ body: `${NEEDS_HUMAN_MARKER}\n<!-- omc-fleet escalation:elsewhere -->`, createdAt: new Date(Date.now() + 60_000).toISOString() }]);

    record(fake.runner, 9, 'progress');
    expect(fake.comments.get(12)).toHaveLength(1);
  });

  it('accepts its own notification when GitHub reports the comment time coarsely', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    const runner: GhRunner = (args) => {
      const result = fake.runner(args);
      // Hold the registry lock once the comment is posted, so the stop's completion write fails after the comment exists.
      if (!held && args[0] === 'pr' && args[1] === 'comment') {
        held = acquireFileLockSync(lockPathFor(join(stateDir, 'pr-fleet.json')));
      }
      return result;
    };
    try {
      expect(() => recordFleetRound({ ...ctxWith(runner), stateLockTimeoutMs: 20 }, { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' })).toThrow('Failed to acquire file lock');
    } finally {
      if (held) releaseFileLockSync(held);
    }
    expect(fake.comments.get(12)).toHaveLength(1);
    // The comment exists with this generation's marker, but its server timestamp is well behind the local stop time.
    fake.comments.set(12, (fake.comments.get(12) ?? []).map((comment) => ({ ...comment, createdAt: new Date(Date.now() - 5000).toISOString() })));

    record(fake.runner, 9, 'progress');
    expect(fake.comments.get(12)).toHaveLength(1);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ needsHumanAt: expect.any(String), escalationApplied: true });
  });

  it('retries a stop whose label add failed even when an older marker comment exists', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 8; round++) record(fake.runner, round, 'progress');
    rearmFleetPr(ctxWith(fake.runner), 'o/r', 12);
    // The previous generation's comment and label events are older than this stop, as real ones would be.
    const oldAt = new Date(Date.now() - 10_000).toISOString();
    fake.comments.set(12, (fake.comments.get(12) ?? []).map((comment) => ({ ...comment, createdAt: oldAt })));
    fake.timeline.set(12, (fake.timeline.get(12) ?? []).map((event) => ({ ...event, created_at: oldAt })));
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'forbidden' }
        : fake.runner(args);
    record(fake.runner, 1, 'blocked');
    record(fake.runner, 2, 'blocked');
    expect(() => record(failing, 3, 'blocked')).toThrow(/forbidden/);

    // The old generation's comment must not pass for this stop's notification: the retry adds the label and comments.
    record(fake.runner, 4, 'progress');

    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).not.toBeNull();
    expect((fake.comments.get(12) ?? []).filter((comment) => comment.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
  });

  it('does not take the previous stop for a new stop whose label add failed after a rearm', () => {
    let at = Date.UTC(2026, 11, 18, 12, 0, 0);
    const first = at;
    const fake = fakeGh(() => at);
    for (let round = 1; round <= 3; round++) record(fake.runner, round, 'failed', at);
    at += 60_000;
    rearmFleetPr(ctxWith(fake.runner, at), 'o/r', 12);
    at += 60_000;
    record(fake.runner, 4, 'failed', at);
    record(fake.runner, 5, 'failed', at);
    const failingAdd: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'HTTP 500: Server Error' }
        : fake.runner(args);
    expect(() => record(failingAdd, 6, 'failed', at)).toThrow(/gh pr edit failed/);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: new Date(at).toISOString(),
      escalationApplied: false,
      labelBaselineAt: new Date(first).toISOString(),
    });

    // The stop's label is still missing on GitHub: the retry must keep the stop and finish its escalation, not rearm it.
    at += 60_000;
    const entry = record(fake.runner, 7, 'progress', at);
    expect(entry.needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ escalationApplied: true, labelApplied: true });
    expect((fake.comments.get(12) ?? []).filter((comment) => comment.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
  });

  it('retries the escalation of an entry written before the label baseline instead of dropping its stop', () => {
    const at = Date.UTC(2026, 11, 18, 12, 0, 0);
    const stopAt = at - 2 * 3600_000;
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL]));
    // An older stop's label event sits on GitHub's timeline; the entry carries no baseline to tell it apart.
    fake.timeline.set(12, [{ event: 'labeled', label: { name: FLEET_NEEDS_HUMAN_LABEL }, created_at: new Date(stopAt - 1000).toISOString() }]);
    fake.comments.set(12, [{ body: NEEDS_HUMAN_MARKER, createdAt: new Date(stopAt).toISOString() }]);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({
      version: 1,
      prs: {
        'github.com/o/r#12': {
          repo: 'github.com/o/r',
          pr: 12,
          rounds: 8,
          lastRound: 8,
          lastVerdict: 'progress',
          consecutiveFailures: 0,
          takeover: true,
          armedAt: new Date(stopAt).toISOString(),
          needsHumanAt: new Date(stopAt).toISOString(),
          escalationApplied: false,
          releasedAt: null,
        },
      },
    }));

    const entry = record(fake.runner, 9, 'progress', at);

    expect(entry.needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ escalationApplied: true });
    expect((fake.comments.get(12) ?? []).filter((comment) => comment.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
  });

  it('recognises a rearm of a stop it imported from another root', () => {
    const fake = fakeGh();
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    fake.comments.set(12, [{ body: NEEDS_HUMAN_MARKER, createdAt: new Date(Date.now() - 5000).toISOString() }]);
    expect(record(fake.runner, 1, 'progress').needsHumanAt).not.toBeNull();

    // A person rearms from the original root: the label goes, the comment stays.
    fake.labels.get(12)?.delete(FLEET_NEEDS_HUMAN_LABEL);
    const entry = record(fake.runner, 2, 'progress');

    expect(entry.needsHumanAt).toBeNull();
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rounds).toBe(1);
  });

  it('enrolls a PR when gh reports that a fleet label already exists', () => {
    const fake = fakeGh();
    // The label list is capped at 200 and can miss a label that exists, so the create call is what reports it.
    const gh: GhRunner = (args) => (args[0] === 'label' && args[1] === 'create'
      ? { status: 1, stdout: '', stderr: `label "${args[2]}" already exists` }
      : fake.runner(args));
    record(gh, 1, 'progress');
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 1, takeover: true });
  });

  it('refuses to record or rearm while the switch is off, before any gh call', () => {
    const fake = fakeGh();
    const off: FleetContext = { stateDir, gh: fake.runner, settings: SETTINGS, now: Date.now(), enabled: false };
    expect(() => recordFleetRound(off, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' })).toThrow(/OMC_FLEET=1/);
    expect(() => rearmFleetPr(off, 'o/r', 12)).toThrow(/OMC_FLEET=1/);
    expect(fake.calls).toEqual([]);
    expect(existsSync(join(stateDir, 'pr-fleet.json'))).toBe(false);
  });

  it('escalates once after eight records: one needs-human edit and one marker comment', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 8; round++) record(fake.runner, round, 'progress');

    const needsEdits = fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL));
    expect(needsEdits).toHaveLength(1);
    const markerComments = (fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER));
    expect(markerComments).toHaveLength(1);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).not.toBeNull();

    record(fake.runner, 9, 'progress');
    expect(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL))).toHaveLength(1);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rounds).toBe(9);
  });

  it('escalates after three failed rounds in a row and a success resets the streak', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'failed');
    record(fake.runner, 2, 'failed');
    record(fake.runner, 3, 'ready');
    record(fake.runner, 4, 'blocked');
    record(fake.runner, 5, 'failed');
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).toBeNull();

    record(fake.runner, 6, 'failed');
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 6, consecutiveFailures: 3 });
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('does not repeat the comment when a marker comment already exists for this takeover', () => {
    const fake = fakeGh();
    const start = Date.now();
    record(fake.runner, 1, 'progress', start);
    // Simulate a registry that lost its escalation flag but kept the PR's comment.
    const state = registry();
    state.prs['github.com/o/r#12'] = { ...state.prs['github.com/o/r#12'], rounds: 7 };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    const generation = state.prs['github.com/o/r#12'].generation ?? '';
    fake.comments.set(12, [{ body: `${NEEDS_HUMAN_MARKER}\n<!-- omc-fleet escalation:${generation} -->`, createdAt: new Date(start + 1000).toISOString() }]);

    record(fake.runner, 8, 'progress', start + 2000);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.comments.get(12)).toHaveLength(1);
  });

  it('refuses a corrupt registry instead of resetting the round counts', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'progress');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), '{ not json');
    expect(() => record(fake.runner, 2, 'progress')).toThrow(FleetError);
  });

  it('refuses a registry whose prs is an array instead of a record', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'progress');
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: [] }));
    // An array accepts properties silently but JSON drops them: every later round would read rounds 1 again.
    expect(() => record(fake.runner, 2, 'progress')).toThrow(/unexpected shape/);
  });

  it('writes a full failure streak together with its stop, even when the escalation write then fails', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'blocked');
    record(fake.runner, 2, 'blocked');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    const runner: GhRunner = (args) => {
      const result = fake.runner(args);
      // Hold the registry lock when the escalation starts its GitHub calls, so only its completion write fails.
      if (!held && args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        held = acquireFileLockSync(lockPathFor(join(stateDir, 'pr-fleet.json')));
      }
      return result;
    };
    try {
      expect(() => recordFleetRound({ ...ctxWith(runner), stateLockTimeoutMs: 20 }, { repo: 'o/r', pr: 12, round: 3, verdict: 'blocked' })).toThrow('Failed to acquire file lock');
    } finally {
      if (held) releaseFileLockSync(held);
    }
    // The count and the stop were one write: the full streak is stored and cannot be reset by the next round.
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 3, consecutiveFailures: 3 });
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).not.toBeNull();

    const retried = record(fake.runner, 4, 'progress');
    expect(retried.needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('refuses a registry whose needsHumanAt is not a timestamp', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'progress');
    const state = JSON.parse(readFileSync(join(stateDir, 'pr-fleet.json'), 'utf8'));
    state.prs['github.com/o/r#12'].needsHumanAt = '';
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    // An empty string is neither null nor a date: the round check would never escalate and the CLI would never report.
    expect(() => record(fake.runner, 2, 'progress')).toThrow(FleetError);
  });

  it('surfaces a failed gh call but keeps the escalation recorded, so the next round still stops', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'edit' && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'forbidden' }
        : fake.runner(args);
    expect(() => record(failing, 8, 'progress')).toThrow(/forbidden/);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 8 });
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).not.toBeNull();

    // The escalation stands: a later progress round neither resets the streak nor hides the stop, and it finishes the
    // GitHub side that the failed call left undone.
    const retried = record(fake.runner, 9, 'progress');
    expect(retried.needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('keeps the escalation when its comment cannot be posted', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'comment' ? { status: 1, stdout: '', stderr: 'comment forbidden' } : fake.runner(args);

    expect(() => record(failing, 8, 'progress')).toThrow(/comment forbidden/);
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('ignores repository-letter case when it forms the registry key', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'progress');
    recordFleetRound(ctxWith(fake.runner), { repo: 'O/R', pr: 12, round: 2, verdict: 'progress' });

    const state = readFleetState(stateDir);
    expect(Object.keys(state.prs)).toEqual(['github.com/o/r#12']);
    expect(state.prs['github.com/o/r#12'].rounds).toBe(2);
    expect(() => rearmFleetPr(ctxWith(fake.runner), 'o/r', 12)).not.toThrow();
  });
});

describe('PR fleet rearm', () => {
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-rearm-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ctxWith(gh: GhRunner, now = Date.now()): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now, enabled: true };
  }

  function escalate(gh: GhRunner, now: number): void {
    for (let round = 1; round <= 8; round++) {
      recordFleetRound(ctxWith(gh, now), { repo: 'o/r', pr: 12, round, verdict: 'progress' });
    }
  }

  it('clears needs-human, restores takeover and resets the round counts', () => {
    const fake = fakeGh();
    escalate(fake.runner, Date.now());
    const entry = rearmFleetPr(ctxWith(fake.runner), 'o/r', 12);

    expect(entry).toMatchObject({ rounds: 0, consecutiveFailures: 0, takeover: true, needsHumanAt: null });
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 0, needsHumanAt: null, takeover: true });
    const removes = fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes('--remove-label') && c.includes(FLEET_NEEDS_HUMAN_LABEL));
    expect(removes).toHaveLength(1);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('tolerates a needs-human label that is already gone (404)', () => {
    const fake = fakeGh();
    escalate(fake.runner, Date.now());
    const gone: GhRunner = (args) =>
      args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' }
        : fake.runner(args);
    expect(() => rearmFleetPr(ctxWith(gone), 'o/r', 12)).not.toThrow();
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('a second escalation after a rearm posts a new comment, not the old one', () => {
    let at = Date.now();
    const fake = fakeGh(() => at);
    const first = at;
    escalate(fake.runner, first);
    at = first + 1000;
    rearmFleetPr(ctxWith(fake.runner, at), 'o/r', 12);
    at = first + 2000;
    escalate(fake.runner, at);

    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('refuses a rearm while another process changes the same PR', () => {
    const fake = fakeGh();
    recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    const held = acquireFileLockSync(effectsLockPath(stateDir, 'github.com/o/r#12'));
    expect(held).not.toBeNull();
    try {
      const ctx = { ...ctxWith(fake.runner), prLockTimeoutMs: 50 };
      expect(() => rearmFleetPr(ctx, 'o/r', 12)).toThrow(/another omc fleet process is changing github\.com\/o\/r#12/);
      expect(() => recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' })).toThrow(/another omc fleet process is changing github\.com\/o\/r#12/);
    } finally {
      releaseFileLockSync(held!);
    }
  });

  it('comments again after a rearm even when the old comment carries a later timestamp', () => {
    const fake = fakeGh();
    const start = Date.now();
    escalate(fake.runner, start);
    // The old escalation's comment can be written after the rearm's clock was read; the generation, not the clock,
    // decides whether it belongs to the current takeover.
    fake.comments.set(12, (fake.comments.get(12) ?? []).map((c) => ({ ...c, createdAt: new Date(start + 60_000).toISOString() })));

    rearmFleetPr(ctxWith(fake.runner, start + 1000), 'o/r', 12);
    escalate(fake.runner, start + 2000);

    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
  });

  it('keeps both labels when the needs-human removal fails after the takeover restore', () => {
    const fake = fakeGh();
    escalate(fake.runner, Date.now());
    const failing: GhRunner = (args) =>
      args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'forbidden' }
        : fake.runner(args);

    expect(() => rearmFleetPr(ctxWith(failing), 'o/r', 12)).toThrow(/forbidden/);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].needsHumanAt).not.toBeNull();
  });

  it('finishes a rearm whose final registry write failed', () => {
    const fake = fakeGh();
    escalate(fake.runner, Date.now());
    let held: ReturnType<typeof acquireFileLockSync> = null;
    const runner: GhRunner = (args) => {
      const result = fake.runner(args);
      // Hold the registry lock once the labels are already rearmed, so only the final write fails.
      if (!held && args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        held = acquireFileLockSync(lockPathFor(join(stateDir, 'pr-fleet.json')));
      }
      return result;
    };
    try {
      expect(() => rearmFleetPr({ ...ctxWith(runner), stateLockTimeoutMs: 20 }, 'o/r', 12)).toThrow('Failed to acquire file lock');
    } finally {
      if (held) releaseFileLockSync(held);
    }
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rearmPending).toBe(true);

    recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 1, needsHumanAt: null });
    expect(readFleetState(stateDir).prs['github.com/o/r#12'].rearmPending).toBe(false);
  });

  it('rearms a stop that only GitHub records', () => {
    const fake = fakeGh();
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));

    rearmFleetPr(ctxWith(fake.runner), 'o/r', 12);

    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 0, needsHumanAt: null, takeover: true });
  });

  it('adopts a newer stop instead of replaying a pending rearm', () => {
    const fake = fakeGh();
    escalate(fake.runner, Date.now());
    let held: ReturnType<typeof acquireFileLockSync> = null;
    const runner: GhRunner = (args) => {
      const result = fake.runner(args);
      if (!held && args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        held = acquireFileLockSync(lockPathFor(join(stateDir, 'pr-fleet.json')));
      }
      return result;
    };
    try {
      expect(() => rearmFleetPr({ ...ctxWith(runner), stateLockTimeoutMs: 20 }, 'o/r', 12)).toThrow('Failed to acquire file lock');
    } finally {
      if (held) releaseFileLockSync(held);
    }
    // Another state root escalated again after the interrupted rearm: the label is back on the PR.
    fake.labels.get(12)?.add(FLEET_NEEDS_HUMAN_LABEL);

    const adoptedAt = Date.now();
    const entry = recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });

    // The adopted stop starts its countdown here: the previous escalation date would let a sweep release it early.
    expect(Date.parse(entry.needsHumanAt ?? '')).toBeGreaterThanOrEqual(adoptedAt - 1000);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('refuses a PR with no fleet record', () => {
    expect(() => rearmFleetPr(ctxWith(fakeGh().runner), 'o/r', 99)).toThrow(/no fleet record for github\.com\/o\/r#99/);
  });
});

describe('PR fleet list', () => {
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-list-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ctxWith(gh: GhRunner): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now: Date.now(), enabled: true };
  }

  function writeRegistry(prs: Record<string, { lastVerdict?: string; needsHumanAt?: string | null }>): void {
    mkdirSync(stateDir, { recursive: true });
    const entries = Object.fromEntries(
      Object.entries(prs).map(([key, value]) => [
        key,
        {
          repo: key.slice(0, key.lastIndexOf('#')),
          pr: Number(key.split('#')[1]),
          rounds: 2,
          lastRound: 2,
          consecutiveFailures: 0,
          takeover: true,
          armedAt: new Date(0).toISOString(),
          needsHumanAt: null,
          releasedAt: null,
          ...value,
        },
      ]),
    );
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: entries }));
  }

  const pr = (number: number, extra: Record<string, unknown> = {}) => ({
    number,
    title: `PR ${number}`,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    ...extra,
  });

  /** Each entry of `pages` is one page of the paginated takeover query, as `--slurp` prints it. */
  /**
   * Each entry of `pages` is one page of the takeover query and each entry of `needsHuman` one page of the needs-human
   * label query, as `--slurp` prints them.
   */
  function pagedRunner(pages: unknown[][], seen: string[][] = [], needsHuman: unknown[][] = [[]]): GhRunner {
    return (rawArgs) => {
      const args = withoutHostname(rawArgs);
      seen.push(args);
      if (args[0] === 'repo' && args[1] === 'view') return { status: 0, stdout: JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' }), stderr: '' };
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((arg) => arg.startsWith('query=')) ?? '';
        const pagesToServe = query.includes(FLEET_NEEDS_HUMAN_LABEL) ? needsHuman : pages;
        return {
          status: 0,
          stdout: JSON.stringify(pagesToServe.map((nodes) => ({ data: { repository: { pullRequests: { nodes } } } }))),
          stderr: '',
        };
      }
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
  }

  function listRunner(prs: unknown[], seen: string[][] = []): GhRunner {
    return pagedRunner([prs], seen);
  }

  it('gives one row per PR under takeover with its state', () => {
    writeRegistry({
      'github.com/o/r#1': { lastVerdict: 'progress' },
      'github.com/o/r#2': { lastVerdict: 'progress' },
      'github.com/o/r#3': { lastVerdict: 'progress' },
      'github.com/o/r#4': { lastVerdict: 'progress', needsHumanAt: new Date(0).toISOString() },
    });
    const rows = listFleetPrs(ctxWith(listRunner([
      pr(1),
      pr(2, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      pr(3, { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } }),
      pr(4),
    ])), 'o/r');
    expect(rows.map((r) => [r.pr, r.state])).toEqual([
      [1, 'working'],
      [2, 'conflicting'],
      [3, 'ci-red'],
      [4, 'needs-human'],
    ]);
    expect(rows[0]).toMatchObject({ repo: 'github.com/o/r', title: 'PR 1' });
  });

  it('marks a PR idle when the fix loop has no record of it or its last round waited', () => {
    writeRegistry({ 'github.com/o/r#6': { lastVerdict: 'waiting' } });
    const rows = listFleetPrs(ctxWith(listRunner([pr(5), pr(6)])), 'o/r');
    expect(rows.map((r) => [r.pr, r.state])).toEqual([
      [5, 'idle'],
      [6, 'idle'],
    ]);
  });

  it('reports needs-human from the registry when the label write failed', () => {
    writeRegistry({ 'github.com/o/r#5': { lastVerdict: 'progress', needsHumanAt: new Date(0).toISOString() } });
    expect(listFleetPrs(ctxWith(listRunner([pr(5)])), 'o/r').map((r) => r.state)).toEqual(['needs-human']);
  });

  it('reports needs-human from the GitHub label when the local registry is empty', () => {
    const seen: string[][] = [];
    const rows = listFleetPrs(ctxWith(pagedRunner([[pr(7)]], seen, [[{ number: 7 }]])), 'o/r');
    expect(rows.map((r) => r.state)).toEqual(['needs-human']);

    const queries = seen.filter((args) => args[0] === 'api' && args[1] === 'graphql').map((args) => args.find((arg) => arg.startsWith('query=')) ?? '');
    expect(queries.some((query) => query.includes(`labels: ["${FLEET_NEEDS_HUMAN_LABEL}"]`))).toBe(true);
  });

  it('reads every page of the takeover query, so a PR past the first page is still listed', () => {
    const seen: string[][] = [];
    const rows = listFleetPrs(ctxWith(pagedRunner([[pr(1)], [pr(2)]], seen)), 'o/r');
    expect(rows.map((r) => r.pr)).toEqual([1, 2]);
    const query = seen.find((args) => args[0] === 'api' && args[1] === 'graphql');
    expect(query).toBeDefined();
    expect(query).toContain('--paginate');
    expect(query).toContain('--slurp');
    expect(query).toContain('owner=o');
    expect(query).toContain('name=r');
  });

  it('passes the repository name as a raw string, so a numeric name stays a string', () => {
    const seen: string[][] = [];
    listFleetPrs(ctxWith(pagedRunner([[]], seen)), 'o/123');
    const args = seen.find((a) => a[0] === 'api' && a[1] === 'graphql') ?? [];
    expect(args[args.indexOf('name=123') - 1]).toBe('-f');
    expect(args).not.toContain('-F');
  });

  it('refuses a --repo that is not owner/name instead of querying gh', () => {
    const seen: string[][] = [];
    expect(() => listFleetPrs(ctxWith(listRunner([], seen)), 'a/b/c/d')).toThrow(/OWNER\/REPO/);
    expect(seen).toEqual([]);
  });

  it('reads the current repository when --repo is not given', () => {
    const seen: string[][] = [];
    expect(resolveFleetRepo(ctxWith(listRunner([], seen)))).toBe('github.com/o/r');
    expect(resolveFleetRepo(ctxWith(listRunner([], seen)), 'x/y')).toBe('github.com/x/y');
    expect(seen).toHaveLength(1);
  });
});

describe('PR fleet sweep', () => {
  const DAY = 24 * 3600_000;
  const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-sweep-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Registry entries: stoppedDaysAgo is the age of the needs-human escalation. */
  function writeStopped(stopped: Record<number, number>): void {
    mkdirSync(stateDir, { recursive: true });
    const prs: Record<string, unknown> = {};
    for (const [pr, days] of Object.entries(stopped)) {
      prs[`github.com/o/r#${pr}`] = {
        repo: 'github.com/o/r',
        pr: Number(pr),
        rounds: 8,
        lastRound: 8,
        lastVerdict: 'progress',
        consecutiveFailures: 0,
        takeover: true,
        armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - days * DAY).toISOString(),
        releasedAt: null,
      };
    }
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs }));
  }

  /**
   * `listed` is what the takeover query reports (only numbers matter now), split into pages of `pageSize`; `live` is
   * the complete label set behind the REST label read and `gh pr edit`; `escalatedAt` dates each PR's newest
   * needs-human label event, defaulting to four days ago. They differ only to test the re-checks.
   */
  function sweepRunner(
    listed: Map<number, string[]>,
    live: Map<number, Set<string>>,
    log: string[][],
    pageSize = Infinity,
    escalatedAt: Map<number, string> = new Map(),
  ): GhRunner {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    return (rawArgs) => {
      const args = withoutHostname(rawArgs);
      log.push(args);
      const [cmd, sub] = args;
      if (cmd === 'api' && sub === 'graphql') {
        const nodes = [...listed.keys()].map((number, index) => ({ number, title: `PR ${number}`, page: index }));
        const pages: Array<typeof nodes> = [];
        for (const node of nodes) {
          const page = Math.floor(node.page / pageSize);
          (pages[page] ??= []).push(node);
        }
        // gh --slurp always prints at least one page, even when the connection is empty.
        if (pages.length === 0) pages.push([]);
        return ok(JSON.stringify(pages.map((pageNodes) => ({ data: { repository: { pullRequests: { nodes: pageNodes } } } }))));
      }
      if (cmd === 'api' && sub === '--paginate') {
        const path = args[args.length - 1];
        const number = Number(/issues\/(\d+)\//.exec(path)?.[1]);
        if (path.includes('/timeline')) {
          const createdAt = escalatedAt.get(number) ?? new Date(NOW - 4 * DAY).toISOString();
          return ok(JSON.stringify([[{ event: 'labeled', label: { name: FLEET_NEEDS_HUMAN_LABEL }, created_at: createdAt }]]));
        }
        return ok(JSON.stringify([[...(live.get(number) ?? new Set<string>())].map((name) => ({ name }))]));
      }
      const pr = Number(args[2]);
      if (cmd === 'pr' && sub === 'edit') {
        const set = live.get(pr) ?? new Set<string>();
        if (args.includes('--add-label')) set.add(args[args.indexOf('--add-label') + 1]);
        if (args.includes('--remove-label')) set.delete(args[args.indexOf('--remove-label') + 1]);
        live.set(pr, set);
        return ok();
      }
      if (cmd === 'pr' && sub === 'comment') return ok();
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
  }

  const BOTH = [FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL];

  function run(listed: Map<number, string[]>, live: Map<number, Set<string>>, pageSize?: number, escalatedAt?: Map<number, string>) {
    const log: string[][] = [];
    const ctx: FleetContext = { stateDir, gh: sweepRunner(listed, live, log, pageSize, escalatedAt), settings: SETTINGS, now: NOW, enabled: true };
    const outcomes = sweepFleetPrs(ctx, 'o/r');
    return { outcomes, log };
  }

  it('releases a PR stopped longer than the limit and keeps needs-human', () => {
    writeStopped({ 7: 4 });
    const live = new Map([[7, new Set(BOTH)]]);
    const { outcomes, log } = run(new Map([[7, BOTH]]), live);

    expect(outcomes).toEqual([expect.objectContaining({ pr: 7, action: 'released' })]);
    expect([...(live.get(7) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
    const comments = log.filter((c) => c[0] === 'pr' && c[1] === 'comment');
    expect(comments).toHaveLength(1);
    expect(comments[0].join('\n')).toContain(AUTO_RELEASE_MARKER);
    expect(readFleetState(stateDir).prs['github.com/o/r#7'].takeover).toBe(false);
  });

  it('leaves a PR stopped three days minus one hour alone', () => {
    writeStopped({ 8: 3 - 1 / 24 });
    const live = new Map([[8, new Set(BOTH)]]);
    const { outcomes, log } = run(new Map([[8, BOTH]]), live);

    expect(outcomes).toEqual([]);
    expect(log.some((c) => c[0] === 'pr' && (c[1] === 'edit' || c[1] === 'comment'))).toBe(false);
    expect([...(live.get(8) ?? [])].sort()).toEqual([...BOTH].sort());
  });

  it('releases at most three PRs per run, the longest stopped first', () => {
    writeStopped({ 21: 4, 22: 5, 23: 6, 24: 7 });
    const listed = new Map([21, 22, 23, 24].map((pr): [number, string[]] => [pr, BOTH]));
    const live = new Map([21, 22, 23, 24].map((pr): [number, Set<string>] => [pr, new Set(BOTH)]));
    const { outcomes } = run(listed, live);

    const released = outcomes.filter((o) => o.action === 'released').map((o) => o.pr);
    expect(released).toEqual([24, 23, 22]);
    expect(live.get(21)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('releases a stopped PR that only the second page of the takeover query reports', () => {
    writeStopped({ 42: 4 });
    const listed = new Map<number, string[]>([[41, []], [42, BOTH]]);
    const live = new Map([[42, new Set(BOTH)]]);

    const { outcomes } = run(listed, live, 1);

    expect(outcomes).toEqual([expect.objectContaining({ pr: 42, action: 'released' })]);
    expect(live.get(42)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);
  });

  it('skips a PR whose labels changed between the list and the change', () => {
    writeStopped({ 31: 4, 32: 4 });
    const listed = new Map([[31, BOTH], [32, BOTH]]);
    const live = new Map([[31, new Set([FLEET_NEEDS_HUMAN_LABEL])], [32, new Set(BOTH)]]);
    const { outcomes, log } = run(listed, live);

    expect(outcomes).toEqual([
      expect.objectContaining({ pr: 31, action: 'skipped' }),
      expect.objectContaining({ pr: 32, action: 'released' }),
    ]);
    expect(log.some((c) => c[0] === 'pr' && c[1] === 'edit' && c[2] === '31')).toBe(false);
  });

  it('skips a PR that was rearmed after the sweep had listed it', () => {
    writeStopped({ 91: 4 });
    const live = new Map([[91, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[91, BOTH]]), live, []);
    let rearmed = false;
    const runner: GhRunner = (args) => {
      // The rearm lands while this sweep is listing: the candidate is stale by the time its lock is taken.
      if (!rearmed && args[0] === 'api' && args.includes('graphql')) {
        rearmed = true;
        const path = join(stateDir, 'pr-fleet.json');
        const state = JSON.parse(readFileSync(path, 'utf8')) as FleetState;
        state.prs['github.com/o/r#91'] = { ...state.prs['github.com/o/r#91'], rounds: 0, needsHumanAt: null, armedAt: new Date(NOW).toISOString() };
        writeFileSync(path, JSON.stringify(state));
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 91, action: 'skipped' })]);
    expect(live.get(91)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('skips a takeover another state root escalated again, however old this registry says the stop is', () => {
    writeStopped({ 81: 4 });
    const live = new Map([[81, new Set(BOTH)]]);
    // This registry's stop is four days old, but GitHub applied the needs-human label a second ago.
    const { outcomes } = run(new Map([[81, BOTH]]), live, undefined, new Map([[81, new Date(NOW - 1000).toISOString()]]));

    expect(outcomes).toEqual([expect.objectContaining({ pr: 81, action: 'skipped' })]);
    expect(live.get(81)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('restores the takeover when a rearm interleaves with its release', () => {
    writeStopped({ 71: 4 });
    const live = new Map([[71, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[71, BOTH]]), live, []);
    let interleaved = false;
    const runner: GhRunner = (args) => {
      const result = base(args);
      // Another state root rearms right after this sweep removes the takeover label.
      if (!interleaved && args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL)) {
        interleaved = true;
        live.get(71)?.delete(FLEET_NEEDS_HUMAN_LABEL);
      }
      return result;
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 71, action: 'skipped' })]);
    expect(live.get(71)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(live.get(71)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
  });

  it('restores the takeover when a fresh escalation lands during its release', () => {
    writeStopped({ 91: 4 });
    const live = new Map([[91, new Set(BOTH)]]);
    const stoppedAt = new Map([[91, new Date(NOW - 4 * DAY).toISOString()]]);
    const base = sweepRunner(new Map([[91, BOTH]]), live, [], Infinity, stoppedAt);
    let escalated = false;
    const runner: GhRunner = (args) => {
      const result = base(args);
      // Another root escalates again while this sweep posts its release comment.
      if (!escalated && args[0] === 'pr' && args[1] === 'comment') {
        escalated = true;
        stoppedAt.set(91, new Date(NOW - 1000).toISOString());
      }
      return result;
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 91, action: 'skipped' })]);
    expect(live.get(91)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('restores the takeover when the release cannot verify its own result', () => {
    writeStopped({ 91: 4 });
    const live = new Map([[91, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[91, BOTH]]), live, []);
    let failed = false;
    const runner: GhRunner = (rawArgs) => {
      const args = withoutHostname(rawArgs);
      // The takeover is already removed when this verification read (the PR's label read) fails.
      if (!failed && args[0] === 'api' && args[1] === '--paginate' && args[args.length - 1].includes('/issues/91/labels') && live.get(91)?.has(FLEET_TAKEOVER_LABEL) === false) {
        failed = true;
        return { status: 1, stdout: '', stderr: 'transient' };
      }
      return base(rawArgs);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 91, action: 'skipped' })]);
    expect(live.get(91)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('finishes an interrupted release restoration from the registry', () => {
    writeStopped({ 81: 4 });
    const live = new Map([[81, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[81, BOTH]]), live, []);
    let interrupted = false;
    const runner: GhRunner = (args) => {
      const result = base(args);
      // The removal lands, then the process dies before it can verify or restore anything.
      if (!interrupted && args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL)) {
        interrupted = true;
        throw new Error('process interrupted');
      }
      return result;
    };

    expect(() => sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r')).toThrow('process interrupted');
    expect(live.get(81)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#81']).toMatchObject({ restoreTakeover: true, takeover: true });

    // The PR carries no takeover label, so the sweep's list cannot find it: the registry restores it first.
    const outcomes = sweepFleetPrs({ stateDir, gh: sweepRunner(new Map(), live, []), settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([]);
    expect(live.get(81)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#81']).toMatchObject({ restoreTakeover: false, takeover: true });
  });

  it('serializes interrupted release restoration with the PR lock', () => {
    writeStopped({ 81: 4, 83: 4 });
    const state = readFleetState(stateDir);
    for (const pr of [81, 83]) {
      state.prs[`github.com/o/r#${pr}`] = { ...state.prs[`github.com/o/r#${pr}`], labelApplied: true, restoreTakeover: true };
    }
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    const live = new Map([
      [81, new Set([FLEET_NEEDS_HUMAN_LABEL])],
      [83, new Set([FLEET_NEEDS_HUMAN_LABEL])],
    ]);
    const held = acquireFileLockSync(effectsLockPath(stateDir, 'github.com/o/r#81'));
    expect(held).not.toBeNull();
    try {
      const ctx: FleetContext = { stateDir, gh: sweepRunner(new Map(), live, []), settings: SETTINGS, now: NOW, enabled: true, prLockTimeoutMs: 20 };
      // The busy entry is skipped and reported; the sweep goes on and restores the other pending entry.
      expect(sweepFleetPrs(ctx, 'o/r')).toEqual([
        { pr: 81, action: 'skipped', reason: 'another omc fleet process is changing github.com/o/r#81; retry' },
      ]);
    } finally {
      releaseFileLockSync(held!);
    }
    expect(live.get(81)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#81'].restoreTakeover).toBe(true);
    expect(live.get(83)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#83'].restoreTakeover).toBe(false);

    // With the lock free, the next sweep finishes the skipped entry.
    const outcomes = sweepFleetPrs({ stateDir, gh: sweepRunner(new Map(), live, []), settings: SETTINGS, now: NOW, enabled: true }, 'o/r');
    expect(outcomes).toEqual([]);
    expect(live.get(81)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#81'].restoreTakeover).toBe(false);
  });

  it('stops waiting for a busy PR during an interrupted release after a short limit', () => {
    writeStopped({ 81: 4 });
    const state = readFleetState(stateDir);
    state.prs['github.com/o/r#81'] = { ...state.prs['github.com/o/r#81'], labelApplied: true, restoreTakeover: true };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    const live = new Map([[81, new Set([FLEET_NEEDS_HUMAN_LABEL])]]);
    const held = acquireFileLockSync(effectsLockPath(stateDir, 'github.com/o/r#81'));
    expect(held).not.toBeNull();
    const started = Date.now();
    try {
      // No prLockTimeoutMs override: the recovery must give up on its own short limit, not on the 180 s PR lock wait.
      const outcomes = sweepFleetPrs({ stateDir, gh: sweepRunner(new Map(), live, []), settings: SETTINGS, now: NOW, enabled: true }, 'o/r');
      expect(outcomes).toEqual([
        { pr: 81, action: 'skipped', reason: 'another omc fleet process is changing github.com/o/r#81; retry' },
      ]);
    } finally {
      releaseFileLockSync(held!);
    }
    expect(Date.now() - started).toBeLessThan(60_000);
  });

  it('re-reads the pending restoration under the PR lock before replaying it', async () => {
    writeStopped({ 82: 4 });
    const state = readFleetState(stateDir);
    state.prs['github.com/o/r#82'] = { ...state.prs['github.com/o/r#82'], labelApplied: true, restoreTakeover: true };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    const live = new Map([[82, new Set([FLEET_NEEDS_HUMAN_LABEL])]]);
    const log: string[][] = [];
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#82');
    const held = acquireFileLockSync(lockPath);
    expect(held).not.toBeNull();
    // Another sweep finishes the release and clears the intent while this sweep waits for the PR lock.
    const child = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      setTimeout(() => {
        const path = ${JSON.stringify(join(stateDir, 'pr-fleet.json'))};
        const state = JSON.parse(fs.readFileSync(path, 'utf8'));
        state.prs['github.com/o/r#82'].restoreTakeover = false;
        fs.writeFileSync(path, JSON.stringify(state));
        try { fs.unlinkSync(${JSON.stringify(lockPath)}); } catch {}
      }, 100);
    `], { stdio: 'ignore' });
    try {
      const outcomes = sweepFleetPrs({ stateDir, gh: sweepRunner(new Map(), live, log), settings: SETTINGS, now: NOW, enabled: true, prLockTimeoutMs: 5000 }, 'o/r');
      expect(outcomes).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      releaseFileLockSync(held!);
    }
    expect(live.get(82)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);
    expect(log.some((args) => args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label'))).toBe(false);
  });

  it('scopes interrupted release restoration to the requested repository', () => {
    mkdirSync(stateDir, { recursive: true });
    const old = new Date(NOW - 4 * DAY).toISOString();
    const entry = (repo: string, pr: number, extra: Record<string, unknown> = {}) => ({
      repo, pr, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
      takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(), needsHumanAt: old, releasedAt: null, ...extra,
    });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'github.com/o/a#81': entry('github.com/o/a', 81),
      'github.com/o/b#81': entry('github.com/o/b', 81, { restoreTakeover: true, labelApplied: true }),
    } }));
    const live = new Map<string, Set<string>>([
      ['o/a#81', new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL])],
      ['o/b#81', new Set([FLEET_NEEDS_HUMAN_LABEL])],
    ]);
    const log: string[][] = [];
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const runner: GhRunner = (rawArgs) => {
      const args = withoutHostname(rawArgs);
      log.push(args);
      const repoArg = args.includes('--repo') ? args[args.indexOf('--repo') + 1] : '';
      if (args[0] === 'api' && args[1] === 'graphql') {
        return ok(JSON.stringify([{ data: { repository: { pullRequests: { nodes: [{ number: 81, title: 'PR 81' }] } } } }]));
      }
      if (args[0] === 'api' && args[1] === '--paginate') {
        const path = args[args.length - 1];
        if (path.includes('/timeline')) {
          return ok(JSON.stringify([[{ event: 'labeled', label: { name: FLEET_NEEDS_HUMAN_LABEL }, created_at: old }]]));
        }
        const match = /repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/labels/.exec(path);
        const key = `${match?.[1]}/${match?.[2]}#${match?.[3]}`;
        return ok(JSON.stringify([[...(live.get(key) ?? [])].map((name) => ({ name }))]));
      }
      if (args[0] === 'pr' && args[1] === 'edit') {
        const key = `${repoArg.split('/').slice(-2).join('/')}#${args[2]}`;
        const set = live.get(key) ?? new Set<string>();
        if (args.includes('--add-label')) set.add(args[args.indexOf('--add-label') + 1]);
        if (args.includes('--remove-label')) set.delete(args[args.indexOf('--remove-label') + 1]);
        live.set(key, set);
        return ok();
      }
      if (args[0] === 'pr' && args[1] === 'comment') return ok();
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/a');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 81, action: 'released' })]);
    expect(log.some((args) => args.some((arg) => arg.includes('o/b')))).toBe(false);
    expect(live.get('o/b#81')?.has(FLEET_TAKEOVER_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/b#81'].restoreTakeover).toBe(true);
    expect(live.get('o/a#81')?.has(FLEET_TAKEOVER_LABEL)).toBe(false);
  });

  it('keeps omc:takeover when the comment cannot be posted, so the next sweep retries', () => {
    writeStopped({ 51: 4 });
    const live = new Map([[51, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[51, BOTH]]), live, []);
    const runner: GhRunner = (args) => (args[0] === 'pr' && args[1] === 'comment'
      ? { status: 1, stdout: '', stderr: 'API rate limit exceeded' }
      : base(args));
    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 51, action: 'skipped' })]);
    expect(live.get(51)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#51'].takeover).toBe(true);
  });

  it('skips a PR whose gh call fails and still releases the PR after it', () => {
    writeStopped({ 61: 5, 62: 4 });
    const listed = new Map([[61, BOTH], [62, BOTH]]);
    const live = new Map([[61, new Set(BOTH)], [62, new Set(BOTH)]]);
    const base = sweepRunner(listed, live, []);
    const runner: GhRunner = (rawArgs) => {
      const args = withoutHostname(rawArgs);
      return args[0] === 'api' && args[1] === '--paginate' && args[args.length - 1].includes('/issues/61/labels')
        ? { status: 1, stdout: '', stderr: 'Could not resolve to a PullRequest' }
        : base(rawArgs);
    };
    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([
      expect.objectContaining({ pr: 61, action: 'skipped' }),
      expect.objectContaining({ pr: 62, action: 'released' }),
    ]);
  });

  it('does nothing and calls no gh while the switch is off', () => {
    writeStopped({ 71: 4 });
    const live = new Map([[71, new Set(BOTH)]]);
    const log: string[][] = [];
    const ctx: FleetContext = { stateDir, gh: sweepRunner(new Map([[71, BOTH]]), live, log), settings: SETTINGS, now: NOW, enabled: false };

    expect(() => sweepFleetPrs(ctx, 'o/r')).toThrow(/OMC_FLEET=1/);
    expect(log).toEqual([]);
  });

  it('never releases a PR without an escalation record', () => {
    writeStopped({});
    const live = new Map([[40, new Set(BOTH)]]);
    expect(run(new Map([[40, BOTH]]), live).outcomes).toEqual([]);
  });
});

describe('PR fleet registry under concurrent writers', () => {
  const DAY = 24 * 3600_000;
  const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-concurrent-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Another `omc fleet` process records PR 9 while this process is between its read and its write. */
  function recordOtherPr(): void {
    const path = join(stateDir, 'pr-fleet.json');
    const state: FleetState = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as FleetState : { version: 1, prs: {} };
    state.prs['github.com/o/r#9'] = {
      repo: 'github.com/o/r', pr: 9, rounds: 1, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
      takeover: true, armedAt: new Date(NOW).toISOString(), needsHumanAt: null, releasedAt: null,
    };
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path, JSON.stringify(state));
  }

  it('keeps a PR another process recorded while this record was between its read and its write', () => {
    const gh = fakeGh(() => NOW);
    const runner: GhRunner = (args) => {
      // The first record of PR 5 adds the takeover label; the other process writes during that call.
      if (args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')) recordOtherPr();
      return gh.runner(args);
    };
    recordFleetRound({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, { repo: 'o/r', pr: 5, round: 1, verdict: 'progress' });

    expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual(['github.com/o/r#5', 'github.com/o/r#9']);
  });

  it('keeps a PR another process recorded while a sweep was releasing a takeover', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'github.com/o/r#7': {
        repo: 'github.com/o/r', pr: 7, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: null,
      },
    } }));
    const labels = [{ name: FLEET_TAKEOVER_LABEL }, { name: FLEET_NEEDS_HUMAN_LABEL }];
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const runner: GhRunner = (rawArgs) => {
      const args = withoutHostname(rawArgs);
      if (args[0] === 'api' && args[1] === 'graphql') {
        return ok(JSON.stringify([{ data: { repository: { pullRequests: { nodes: [{ number: 7, title: 'PR 7' }] } } } }]));
      }
      if (args[0] === 'api' && args[1] === '--paginate') {
        const path = args[args.length - 1];
        if (path.includes('/timeline')) {
          return ok(JSON.stringify([[{ event: 'labeled', label: { name: FLEET_NEEDS_HUMAN_LABEL }, created_at: new Date(NOW - 4 * DAY).toISOString() }]]));
        }
        return ok(JSON.stringify([labels]));
      }
      if (args[0] === 'pr' && args[1] === 'edit') return ok();
      if (args[0] === 'pr' && args[1] === 'comment') {
        recordOtherPr();
        return ok();
      }
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 7, action: 'released' })]);
    expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual(['github.com/o/r#7', 'github.com/o/r#9']);
  });

  it('refuses a record while another process holds the registry lock, and writes nothing', () => {
    const path = join(stateDir, 'pr-fleet.json');
    const held = acquireFileLockSync(lockPathFor(path));
    expect(held).not.toBeNull();
    try {
      const gh = fakeGh(() => NOW);
      expect(() => recordFleetRound(
        { stateDir, gh: gh.runner, settings: SETTINGS, now: NOW, enabled: true, stateLockTimeoutMs: 50 },
        { repo: 'o/r', pr: 6, round: 1, verdict: 'progress' },
      )).toThrow('Failed to acquire file lock');
    } finally {
      releaseFileLockSync(held!);
    }
    expect(existsSync(path)).toBe(false);
  });
});

describe('PR fleet settings and switch', () => {
  it('is off unless OMC_FLEET is exactly 1', () => {
    expect(fleetEnabled({})).toBe(false);
    expect(fleetEnabled({ OMC_FLEET: 'true' })).toBe(false);
    expect(fleetEnabled({ OMC_FLEET: '1' })).toBe(true);
  });

  it('takes the defaults when unset and refuses malformed values', () => {
    expect(readFleetSettings({})).toEqual({ maxRounds: 8, autoReleaseDays: 3 });
    expect(readFleetSettings({ OMC_FLEET_MAX_ROUNDS: '5', OMC_FLEET_AUTO_RELEASE_DAYS: '0.5' })).toEqual({ maxRounds: 5, autoReleaseDays: 0.5 });
    expect(() => readFleetSettings({ OMC_FLEET_MAX_ROUNDS: '2.5' })).toThrow(/OMC_FLEET_MAX_ROUNDS/);
    expect(() => readFleetSettings({ OMC_FLEET_AUTO_RELEASE_DAYS: 'soon' })).toThrow(/OMC_FLEET_AUTO_RELEASE_DAYS/);
  });
});

describe('PR fleet registry integrity and effects lock', () => {
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-integrity-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ctxWith(gh: GhRunner, now = Date.now()): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now, enabled: true };
  }

  function record(gh: GhRunner, round: number, verdict: 'progress' | 'waiting' = 'progress') {
    return recordFleetRound(ctxWith(gh), { repo: 'o/r', pr: 12, round, verdict });
  }

  /** Writes the registry exactly as given, so a test controls every field; returns the file content. */
  function writeRegistry(prs: Record<string, unknown>): string {
    mkdirSync(stateDir, { recursive: true });
    const raw = JSON.stringify({ version: 1, prs });
    writeFileSync(join(stateDir, 'pr-fleet.json'), raw);
    return raw;
  }

  function validEntry(pr: number) {
    return {
      repo: 'o/r', pr, rounds: 1, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
      takeover: true, armedAt: new Date().toISOString(), needsHumanAt: null, releasedAt: null,
    };
  }

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('fails closed when the existing registry cannot be inspected', () => {
    writeRegistry({});
    chmodSync(stateDir, 0o000);
    try {
      expect(() => readFleetState(stateDir)).toThrow(/cannot read/);
    } finally {
      chmodSync(stateDir, 0o755);
    }
  });

  it('refuses a registry entry that is missing required fields', () => {
    const fake = fakeGh();
    const raw = writeRegistry({ 'github.com/o/r#12': { repo: 'o/r', pr: 12 } });

    expect(() => readFleetState(stateDir)).toThrow(FleetError);
    expect(() => record(fake.runner, 1)).toThrow(/cannot read/);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(join(stateDir, 'pr-fleet.json'), 'utf8')).toBe(raw);
  });

  it('refuses a registry key that disagrees with its entry identity', () => {
    const fake = fakeGh();
    const raw = writeRegistry({ 'github.com/o/r#12': validEntry(13) });

    expect(() => readFleetState(stateDir)).toThrow(FleetError);
    expect(() => record(fake.runner, 1)).toThrow(/cannot read/);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(join(stateDir, 'pr-fleet.json'), 'utf8')).toBe(raw);
  });

  it('canonicalizes repository identities for registry and lock keys', () => {
    const fake = fakeGh();
    recordFleetRound(ctxWith(fake.runner), { repo: 'GitHub.com/O/R', pr: 12, round: 1, verdict: 'progress' });
    recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' });
    const state = readFleetState(stateDir);
    expect(Object.keys(state.prs)).toEqual(['github.com/o/r#12']);
    expect(state.prs['github.com/o/r#12']).toMatchObject({ repo: 'github.com/o/r', rounds: 2 });
    expect(fake.calls.filter((c) => c.includes('--repo')).every((c) => c[c.indexOf('--repo') + 1] === 'github.com/o/r')).toBe(true);

    const rearmed = rearmFleetPr(ctxWith(fake.runner), 'github.com/O/R', 12);
    expect(rearmed).toMatchObject({ repo: 'github.com/o/r', rounds: 0, rearmPending: false });
    expect(() => recordFleetRound(ctxWith(fake.runner), {
      repo: 'not-a-repo', pr: 12, round: 1, verdict: 'progress',
    })).toThrow(/OWNER\/REPO/);
  });

  it('resolves unqualified repos against GH_HOST while preserving explicit hosts', () => {
    const oldHost = process.env.GH_HOST;
    process.env.GH_HOST = 'git.corp.example';
    try {
      const fake = fakeGh();
      recordFleetRound(ctxWith(fake.runner), { repo: 'github.com/o/r', pr: 12, round: 1, verdict: 'progress' });
      recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
      expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual([
        'git.corp.example/o/r#12',
        'github.com/o/r#12',
      ]);
      const repos = fake.calls
        .filter((c) => c.includes('--repo'))
        .map((c) => c[c.indexOf('--repo') + 1]);
      expect(new Set(repos)).toEqual(new Set(['github.com/o/r', 'git.corp.example/o/r']));
    } finally {
      if (oldHost === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = oldHost;
    }
  });

  it('resolves a single configured gh host for unqualified repos', () => {
    const oldHost = process.env.GH_HOST;
    const oldConfigDir = process.env.GH_CONFIG_DIR;
    const cfgDir = join(root, 'gh-config');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'hosts.yml'), 'git.corp.example:8443:\n    git_protocol: https\n');
    delete process.env.GH_HOST;
    process.env.GH_CONFIG_DIR = cfgDir;
    try {
      const fake = fakeGh();
      recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
      expect(Object.keys(readFleetState(stateDir).prs)).toEqual(['git.corp.example:8443/o/r#12']);
      const repos = fake.calls
        .filter((c) => c.includes('--repo'))
        .map((c) => c[c.indexOf('--repo') + 1]);
      expect(repos.length).toBeGreaterThan(0);
      expect(repos.every((repo) => repo === 'git.corp.example:8443/o/r')).toBe(true);
    } finally {
      if (oldHost === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = oldHost;
      if (oldConfigDir === undefined) delete process.env.GH_CONFIG_DIR;
      else process.env.GH_CONFIG_DIR = oldConfigDir;
    }
  });

  it('trims GH_HOST and treats a blank GH_HOST as unset', () => {
    const oldHost = process.env.GH_HOST;
    const oldConfigDir = process.env.GH_CONFIG_DIR;
    const cfgDir = join(root, 'gh-config-empty');
    mkdirSync(cfgDir, { recursive: true });
    process.env.GH_CONFIG_DIR = cfgDir;
    try {
      process.env.GH_HOST = ' git.corp.example\n';
      recordFleetRound(ctxWith(fakeGh().runner), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
      process.env.GH_HOST = '   ';
      recordFleetRound(ctxWith(fakeGh().runner), { repo: 'o/r', pr: 13, round: 1, verdict: 'progress' });
      expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual(['git.corp.example/o/r#12', 'github.com/o/r#13']);
    } finally {
      if (oldHost === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = oldHost;
      if (oldConfigDir === undefined) delete process.env.GH_CONFIG_DIR;
      else process.env.GH_CONFIG_DIR = oldConfigDir;
    }
  });

  it('keeps the same owner/repo and number on two hosts as two registry entries', () => {
    const fake = fakeGh();
    recordFleetRound(ctxWith(fake.runner), { repo: 'github.com/o/r', pr: 12, round: 1, verdict: 'progress' });
    recordFleetRound(ctxWith(fake.runner), { repo: 'git.corp.example/o/r', pr: 12, round: 1, verdict: 'progress' });
    const state = readFleetState(stateDir);
    expect(Object.keys(state.prs).sort()).toEqual(['git.corp.example/o/r#12', 'github.com/o/r#12']);
    expect(state.prs['git.corp.example/o/r#12'].rounds).toBe(1);
    expect(state.prs['github.com/o/r#12'].rounds).toBe(1);
  });

  it('sends list and sweep gh api calls to the repository host', () => {
    const calls: string[][] = [];
    const runner: GhRunner = (args) => {
      calls.push(args);
      const stdout = args[0] === 'api' ? JSON.stringify([{ data: { repository: { pullRequests: { nodes: [] } } } }]) : '';
      return { status: 0, stdout, stderr: '' };
    };
    expect(listFleetPrs(ctxWith(runner), 'git.corp.example/o/r')).toEqual([]);
    expect(sweepFleetPrs(ctxWith(runner), 'git.corp.example/o/r')).toEqual([]);
    const apiCalls = calls.filter((c) => c[0] === 'api');
    expect(apiCalls.length).toBeGreaterThan(0);
    expect(apiCalls.every((c) => c[1] === '--hostname' && c[2] === 'git.corp.example')).toBe(true);
  });

  it('resolves the current repository with its host from gh repo view', () => {
    const runner: GhRunner = (args) => ({
      status: 0,
      stdout: args[0] === 'repo' ? JSON.stringify({ nameWithOwner: 'o/r', url: 'https://git.corp.example:8443/o/r' }) : '',
      stderr: '',
    });
    expect(resolveFleetRepo(ctxWith(runner))).toBe('git.corp.example:8443/o/r');
  });

  it('refuses invalid round inputs before gh calls or state writes', () => {
    const fake = fakeGh();
    expect(() => recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: -1, verdict: 'progress' })).toThrow(/invalid fleet round input/);
    expect(() => recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: Number.NaN, verdict: 'progress' })).toThrow(/invalid fleet round input/);
    expect(fake.calls).toEqual([]);
    expect(existsSync(join(stateDir, 'pr-fleet.json'))).toBe(false);
  });

  it('does not reclaim an effects lock while its tracked gh child is alive', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round);
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#12');
    const childPidFile = `${lockPath}.child`;
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, timestamp: 0 }));
    writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: getProcessStartIdentitySync(process.pid) }));
    const callsBefore = fake.calls.length;

    // The orphaned gh child still holds the lock, so the stop is not recorded and no label or comment is written.
    expect(() => recordFleetRound({ ...ctxWith(fake.runner), prLockTimeoutMs: 20 }, { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' })).toThrow(/another omc fleet process/);
    expect(fake.calls.slice(callsBefore)).toEqual([]);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 7, needsHumanAt: null });

    writeFileSync(childPidFile, JSON.stringify({ pid: 2147483647, start: 'dead' }));
    record(fake.runner, 8, 'waiting');
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ needsHumanAt: expect.any(String), escalationApplied: true });
  });

  it('does not reap a freshly created incomplete effects lock payload', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round);
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#12');
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(lockPath, '');

    expect(() => recordFleetRound({ ...ctxWith(fake.runner), prLockTimeoutMs: 20 }, { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' })).toThrow(/another omc fleet process/);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL) ?? false).toBe(false);

    rmSync(lockPath);
    record(fake.runner, 8, 'waiting');
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ needsHumanAt: expect.any(String), escalationApplied: true });
  });

  it('resumes a pending escalation after the previous owner died holding the effects lock', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round);
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#12');
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, timestamp: 0 }));
    const state = readFleetState(stateDir);
    state.prs['github.com/o/r#12'] = {
      ...state.prs['github.com/o/r#12'],
      rounds: 8,
      lastRound: 8,
      needsHumanAt: new Date().toISOString(),
      escalationApplied: false,
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));

    record(fake.runner, 9, 'waiting');
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ escalationApplied: true });
  });

  it('does not mistake GH_DEBUG diagnostics containing 404 for a missing label', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 8; round++) record(fake.runner, round);
    const failing: GhRunner = (args) =>
      args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? {
            status: 1,
            stdout: '',
            stderr: [
              '* Request at 2026-12-21T04:00:00Z',
              '* Request body: {"variables":{"pr_number":404}}',
              'HTTP 500: Internal Server Error',
            ].join('\n'),
          }
        : fake.runner(args);

    expect(() => rearmFleetPr(ctxWith(failing), 'o/r', 12)).toThrow(/gh pr edit failed/);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('treats an HTTP 404 on the label removal as an already removed label', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 8; round++) record(fake.runner, round);
    const missing: GhRunner = (args) =>
      args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'HTTP 404: Not Found (https://api.github.com/repos/o/r/issues/12)' }
        : fake.runner(args);

    expect(rearmFleetPr(ctxWith(missing), 'o/r', 12)).toMatchObject({ takeover: true, needsHumanAt: null });
  });
});

describe('PR fleet recovery of interrupted effects', () => {
  const T0 = 1_800_000_000_000;
  const DAY = 24 * 3600_000;
  const PR_REPO = 'github.com/o/r';
  const KEY = 'github.com/o/r#12';
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-recovery-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const iso = (ms: number): string => new Date(ms).toISOString();
  const isRemoveNeeds = (a: string[]): boolean => a.includes('--remove-label') && a.includes(FLEET_NEEDS_HUMAN_LABEL);
  const isAddNeeds = (a: string[]): boolean => a.includes('--add-label') && a.includes(FLEET_NEEDS_HUMAN_LABEL);
  const isAddTakeover = (a: string[]): boolean => a.includes('--add-label') && a.includes(FLEET_TAKEOVER_LABEL);
  const isComment = (a: string[]): boolean => a[0] === 'pr' && a[1] === 'comment';

  function ctxAt(gh: GhRunner, now: number, extra: Partial<FleetContext> = {}): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now, enabled: true, ...extra };
  }

  function registry(pr = 12) {
    return readFleetState(stateDir).prs[`${PR_REPO}#${pr}`];
  }

  /** Fails the gh calls that `match` selects; every other call goes to `base`. */
  function failWhere(base: GhRunner, match: (args: string[]) => boolean): GhRunner {
    return (rawArgs) => (match(withoutHostname(rawArgs)) ? { status: 1, stdout: '', stderr: 'HTTP 500: Server Error' } : base(rawArgs));
  }

  /** The fake plus the GraphQL listing that sweep and list read; the listed PRs follow the live labels. */
  function withListing(fake: ReturnType<typeof fakeGh>): GhRunner {
    return (rawArgs) => {
      const args = withoutHostname(rawArgs);
      if (args[0] !== 'api' || args[1] !== 'graphql') return fake.runner(rawArgs);
      const query = args.find((arg) => arg.startsWith('query=')) ?? '';
      const label = query.includes(FLEET_NEEDS_HUMAN_LABEL) ? FLEET_NEEDS_HUMAN_LABEL : FLEET_TAKEOVER_LABEL;
      const nodes = [...fake.labels.entries()]
        .filter(([, set]) => set.has(label))
        .map(([number]) => ({ number, title: `PR ${number}`, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', commits: { nodes: [] } }));
      return { status: 0, stdout: JSON.stringify([{ data: { repository: { pullRequests: { nodes } } } }]), stderr: '' };
    };
  }

  /** Three failed rounds in a row: the fix loop stops on the PR at `at`, and the escalation completes. */
  function stop(gh: GhRunner, pr: number, at: number): void {
    for (let round = 1; round <= 3; round++) {
      recordFleetRound(ctxAt(gh, at), { repo: PR_REPO, pr, round, verdict: 'failed' });
    }
  }

  /** A rearm that wrote its intent and then failed on the gh call that `failing` selects. */
  function interruptedRearm(fake: ReturnType<typeof fakeGh>, at: number, failing: (args: string[]) => boolean): void {
    expect(() => rearmFleetPr(ctxAt(failWhere(withListing(fake), failing), at), PR_REPO, 12)).toThrow(/gh pr edit failed/);
  }

  it.each<[string, (args: string[]) => boolean]>([
    ['the needs-human removal', isRemoveNeeds],
    ['the takeover restore', isAddTakeover],
  ])('finishes a rearm that failed on %s when GitHub dates the stop label before the rearm intent', (_name, failing) => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    at = T0 + 60_000;
    interruptedRearm(fake, at, failing);
    expect(registry()).toMatchObject({ rearmPending: true, needsHumanAt: iso(T0) });
    expect(registry().rearmIntentAt).toBe(iso(at));

    at = T0 + 120_000;
    const entry = recordFleetRound(ctxAt(fake.runner, at), { repo: PR_REPO, pr: 12, round: 1, verdict: 'progress' });
    expect(entry).toMatchObject({ rearmPending: false, rounds: 1, needsHumanAt: null, takeover: true });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('adopts a stop that GitHub labels again after a failed rearm instead of finishing the rearm', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    at = T0 + 60_000;
    interruptedRearm(fake, at, isRemoveNeeds);
    // Another state root removed the stop label and applied it again after the rearm's intent.
    at = T0 + 90_000;
    fake.runner(['pr', 'edit', '12', '--repo', PR_REPO, '--remove-label', FLEET_NEEDS_HUMAN_LABEL]);
    at = T0 + 100_000;
    fake.runner(['pr', 'edit', '12', '--repo', PR_REPO, '--add-label', FLEET_NEEDS_HUMAN_LABEL]);
    at = T0 + 120_000;

    const entry = recordFleetRound(ctxAt(fake.runner, at), { repo: PR_REPO, pr: 12, round: 1, verdict: 'progress' });
    expect(entry).toMatchObject({ rearmPending: false, needsHumanAt: iso(at) });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('finishes a stop whose takeover label landed before its registry write failed', () => {
    const fake = fakeGh(() => T0);
    mkdirSync(stateDir, { recursive: true });
    const held = acquireFileLockSync(lockPathFor(join(stateDir, 'pr-fleet.json')));
    expect(held).not.toBeNull();
    try {
      expect(() =>
        recordFleetRound({ ...ctxAt(fake.runner, T0), stateLockTimeoutMs: 20 }, { repo: PR_REPO, pr: 12, round: 1, verdict: 'progress' }),
      ).toThrow('Failed to acquire file lock');
    } finally {
      releaseFileLockSync(held!);
    }
    // The takeover label is on GitHub, but no registry entry was written for it.
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(registry()).toBeUndefined();

    recordFleetRound(ctxAt(fake.runner, T0 + 1000), { repo: PR_REPO, pr: 12, round: 2, verdict: 'progress' });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(registry()).toMatchObject({ rounds: 1, lastRound: 2, takeover: true });
  });

  it('finishes a pending rearm during a sweep even when both labels are gone, and does not release the PR', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    at = T0 + 60_000;
    interruptedRearm(fake, at, isRemoveNeeds);
    // The removal left the PR with no fleet label at all.
    fake.labels.set(12, new Set());

    const outcomes = sweepFleetPrs(ctxAt(withListing(fake), T0 + 4 * DAY), PR_REPO);
    expect(outcomes).toEqual([]);
    expect(registry()).toMatchObject({ rearmPending: false, needsHumanAt: null, takeover: true });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect((fake.comments.get(12) ?? []).some((c) => c.body.includes(AUTO_RELEASE_MARKER))).toBe(false);
  });

  it('reconciles a pending rearm during a sweep instead of auto-releasing the PR', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    at = T0 + 60_000;
    interruptedRearm(fake, at, isRemoveNeeds);

    const outcomes = sweepFleetPrs(ctxAt(withListing(fake), T0 + 4 * DAY), PR_REPO);
    expect(outcomes).toEqual([]);
    expect(registry()).toMatchObject({ rearmPending: false, needsHumanAt: null, takeover: true });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect((fake.comments.get(12) ?? []).some((c) => c.body.includes(AUTO_RELEASE_MARKER))).toBe(false);
  });

  it('keeps a pending rearm that failed in a sweep, does not release the PR, and finishes it on the next sweep', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    at = T0 + 60_000;
    interruptedRearm(fake, at, isRemoveNeeds);

    const first = sweepFleetPrs(ctxAt(failWhere(withListing(fake), isRemoveNeeds), T0 + 4 * DAY), PR_REPO);
    expect(first).toEqual([expect.objectContaining({ pr: 12, action: 'skipped', reason: expect.stringContaining('gh pr edit failed') })]);
    expect(registry()).toMatchObject({ rearmPending: true, needsHumanAt: iso(T0) });
    expect((fake.comments.get(12) ?? []).some((c) => c.body.includes(AUTO_RELEASE_MARKER))).toBe(false);

    const second = sweepFleetPrs(ctxAt(withListing(fake), T0 + 4 * DAY), PR_REPO);
    expect(second).toEqual([]);
    expect(registry()).toMatchObject({ rearmPending: false, needsHumanAt: null });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('does not release a PR whose rearm failed after the sweep listed it, and finishes the rearm later', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    const listing = withListing(fake);
    let raced = false;
    const racing: GhRunner = (rawArgs) => {
      const args = withoutHostname(rawArgs);
      // Another process rearms the PR after this sweep read its candidates, and the needs-human removal fails.
      if (!raced && args[0] === 'api' && args[1] === 'graphql') {
        raced = true;
        at = T0 + 60_000;
        interruptedRearm(fake, at, isRemoveNeeds);
      }
      return listing(rawArgs);
    };

    const outcomes = sweepFleetPrs(ctxAt(racing, T0 + 4 * DAY), PR_REPO);
    expect(raced).toBe(true);
    expect(outcomes).toEqual([expect.objectContaining({ pr: 12, action: 'skipped' })]);
    expect(registry()).toMatchObject({ rearmPending: true, needsHumanAt: iso(T0) });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect((fake.comments.get(12) ?? []).some((c) => c.body.includes(AUTO_RELEASE_MARKER))).toBe(false);

    expect(sweepFleetPrs(ctxAt(withListing(fake), T0 + 4 * DAY), PR_REPO)).toEqual([]);
    expect(registry()).toMatchObject({ rearmPending: false, needsHumanAt: null });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('does not finish a rearmed stop as a new stop when a sweep retries the label add of the new stop', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    at = T0 + 60_000;
    rearmFleetPr(ctxAt(fake.runner, at), PR_REPO, 12);
    at = T0 + 120_000;
    recordFleetRound(ctxAt(fake.runner, at), { repo: PR_REPO, pr: 12, round: 4, verdict: 'failed' });
    recordFleetRound(ctxAt(fake.runner, at), { repo: PR_REPO, pr: 12, round: 5, verdict: 'failed' });
    expect(() =>
      recordFleetRound(ctxAt(failWhere(withListing(fake), isAddNeeds), at), { repo: PR_REPO, pr: 12, round: 6, verdict: 'failed' }),
    ).toThrow(/gh pr edit failed/);
    expect(registry()).toMatchObject({ needsHumanAt: iso(at), escalationApplied: false, labelBaselineAt: iso(T0) });

    at = T0 + 4 * DAY;
    const outcomes = sweepFleetPrs(ctxAt(withListing(fake), at), PR_REPO);
    expect(outcomes.filter((o) => o.action === 'released')).toEqual([]);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(registry()).toMatchObject({ needsHumanAt: iso(T0 + 120_000), escalationApplied: true });
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
  });

  it('stops waiting for a busy PR during a pending rearm after a short limit', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    stop(fake.runner, 12, T0);
    at = T0 + 60_000;
    interruptedRearm(fake, at, isRemoveNeeds);
    const held = acquireFileLockSync(effectsLockPath(stateDir, KEY));
    expect(held).not.toBeNull();
    const started = Date.now();
    try {
      // No prLockTimeoutMs override: the pending rearm must give up on its own short limit, not on the 180 s PR lock wait.
      const outcomes = sweepFleetPrs(ctxAt(withListing(fake), T0 + 4 * DAY), PR_REPO);
      expect(outcomes).toEqual([
        { pr: 12, action: 'skipped', reason: 'another omc fleet process is changing github.com/o/r#12; retry' },
      ]);
    } finally {
      releaseFileLockSync(held!);
    }
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(registry()).toMatchObject({ rearmPending: true, needsHumanAt: iso(T0) });
  });

  it('finishes an escalation that failed before its label, without releasing the PR in that sweep', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 1, verdict: 'failed' });
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 2, verdict: 'failed' });
    expect(() =>
      recordFleetRound(ctxAt(failWhere(withListing(fake), isAddNeeds), T0), { repo: PR_REPO, pr: 12, round: 3, verdict: 'failed' }),
    ).toThrow(/gh pr edit failed/);
    expect(registry()).toMatchObject({ needsHumanAt: iso(T0), escalationApplied: false });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);

    at = T0 + 4 * DAY;
    const outcomes = sweepFleetPrs(ctxAt(withListing(fake), at), PR_REPO);
    expect(outcomes.filter((o) => o.action === 'released')).toEqual([]);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(registry()).toMatchObject({ escalationApplied: true, labelApplied: true, needsHumanAt: iso(T0) });
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
  });

  it('posts a failed escalation comment once, when a later sweep retries it', () => {
    let at = T0;
    const fake = fakeGh(() => at);
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 1, verdict: 'failed' });
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 2, verdict: 'failed' });
    expect(() =>
      recordFleetRound(ctxAt(failWhere(withListing(fake), isComment), T0), { repo: PR_REPO, pr: 12, round: 3, verdict: 'failed' }),
    ).toThrow(/gh pr comment failed/);
    expect(registry()).toMatchObject({ escalationApplied: false, labelApplied: true, needsHumanAt: iso(T0) });

    at = T0 + 4 * DAY;
    const failedSweep = sweepFleetPrs(ctxAt(failWhere(withListing(fake), isComment), at), PR_REPO);
    expect(failedSweep).toEqual([expect.objectContaining({ pr: 12, action: 'skipped' })]);
    expect(registry()).toMatchObject({ escalationApplied: false, needsHumanAt: iso(T0) });

    const outcomes = sweepFleetPrs(ctxAt(withListing(fake), at), PR_REPO);
    expect(outcomes.filter((o) => o.action === 'released')).toEqual([]);
    expect(registry()).toMatchObject({ escalationApplied: true });
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
  });

  const page = (cursor: string | null, hasNextPage = true) => ({
    data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage, endCursor: cursor } } } },
  });

  it.each<[string, unknown[], RegExp]>([
    ['a GraphQL error', [{ errors: [{ message: 'Something went wrong' }] }], /GraphQL error: Something went wrong/],
    ['no pullRequests connection', [{ data: { repository: null } }], /no pullRequests connection/],
    ['a next page without an end cursor', [page(null)], /next page without endCursor/],
    ['a repeated pagination cursor', [page('c1'), page('c1')], /pagination cursor repeated/],
  ])('fails the listing on %s instead of returning a partial fleet', (_name, pages, message) => {
    const runner: GhRunner = () => ({ status: 0, stdout: JSON.stringify(pages), stderr: '' });
    expect(() => listFleetPrs(ctxAt(runner, T0), PR_REPO)).toThrow(FleetError);
    expect(() => listFleetPrs(ctxAt(runner, T0), PR_REPO)).toThrow(message);
  });

  it('does not put omc:needs-human back when a sweep finds a stop whose label a person removed after a failed comment', () => {
    const fake = fakeGh(() => T0);
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 1, verdict: 'failed' });
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 2, verdict: 'failed' });
    expect(() =>
      recordFleetRound(ctxAt(failWhere(withListing(fake), isComment), T0), { repo: PR_REPO, pr: 12, round: 3, verdict: 'failed' }),
    ).toThrow(/gh pr comment failed/);
    expect(registry()).toMatchObject({ escalationApplied: false, labelApplied: true, needsHumanAt: iso(T0) });
    // A person removes omc:needs-human by hand: the stop is rearmed, so the sweep must not add the label back.
    fake.labels.get(12)?.delete(FLEET_NEEDS_HUMAN_LABEL);
    const addsBefore = fake.calls.filter(isAddNeeds).length;

    sweepFleetPrs(ctxAt(withListing(fake), T0 + 4 * DAY), PR_REPO);

    expect(fake.calls.filter(isAddNeeds)).toHaveLength(addsBefore);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(registry()).toMatchObject({ escalationApplied: false, needsHumanAt: null });
  });

  it('restores omc:takeover when a rearm follows a release that a person finished by removing omc:needs-human', () => {
    const fake = fakeGh(() => T0);
    stop(fake.runner, 12, T0);
    sweepFleetPrs(ctxAt(withListing(fake), T0 + 4 * DAY), PR_REPO);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_NEEDS_HUMAN_LABEL]));
    // The release removed omc:takeover; a person now removes omc:needs-human, so the PR carries no fleet label.
    fake.labels.get(12)?.delete(FLEET_NEEDS_HUMAN_LABEL);

    const entry = recordFleetRound(ctxAt(fake.runner, T0 + 5 * DAY), { repo: PR_REPO, pr: 12, round: 1, verdict: 'progress' });

    expect(entry).toMatchObject({ takeover: true, needsHumanAt: null });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('names the first stderr line of a refused sweep comment in the skip reason, without terminal controls', () => {
    const fake = fakeGh(() => T0);
    stop(fake.runner, 12, T0);
    const refused: GhRunner = (rawArgs) => (isComment(withoutHostname(rawArgs))
      ? { status: 1, stdout: '', stderr: '\x1b[31mHTTP 403: Resource not accessible by integration\x1b[0m\nsee the documentation' }
      : withListing(fake)(rawArgs));

    const outcomes = sweepFleetPrs(ctxAt(refused, T0 + 4 * DAY), PR_REPO);

    expect(outcomes).toEqual([expect.objectContaining({ pr: 12, action: 'skipped' })]);
    const reason = outcomes[0]?.reason ?? '';
    expect(reason).toContain('HTTP 403: Resource not accessible by integration');
    expect(reason).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  });

  it('reads every label, timeline and listing of a sweep from the repository host', () => {
    const fake = fakeGh(() => T0);
    const hostRepo = 'git.corp.example/o/r';
    for (let round = 1; round <= 3; round++) {
      recordFleetRound(ctxAt(fake.runner, T0), { repo: hostRepo, pr: 12, round, verdict: 'failed' });
    }
    const seen: string[][] = [];
    const recording: GhRunner = (rawArgs) => {
      seen.push(rawArgs);
      return withListing(fake)(rawArgs);
    };

    sweepFleetPrs(ctxAt(recording, T0 + 4 * DAY), hostRepo);

    const apiCalls = seen.filter((args) => args[0] === 'api');
    expect(apiCalls.length).toBeGreaterThan(0);
    for (const args of apiCalls) {
      expect(args[args.indexOf('--hostname') + 1]).toBe('git.corp.example');
    }
  });

  it('fails the sweep without touching labels when a later listing page errors', () => {
    const fake = fakeGh(() => T0);
    stop(fake.runner, 12, T0);
    const pagedError: GhRunner = (rawArgs) => {
      const args = withoutHostname(rawArgs);
      if (args[0] !== 'api' || args[1] !== 'graphql') return fake.runner(rawArgs);
      const first = { data: { repository: { pullRequests: { nodes: [{ number: 12, title: 'PR 12' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } } };
      return { status: 0, stdout: JSON.stringify([first, { errors: [{ message: 'Something went wrong' }] }]), stderr: '' };
    };
    const before = fake.calls.length;

    expect(() => sweepFleetPrs(ctxAt(pagedError, T0 + 4 * DAY), PR_REPO)).toThrow(/GraphQL error: Something went wrong/);
    expect(fake.calls.slice(before).filter((c) => c[0] === 'pr' && (c[1] === 'edit' || c[1] === 'comment'))).toEqual([]);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
  });

  it('reports a PR whose release fails and still releases the other stopped PRs', () => {
    const fake = fakeGh(() => T0);
    stop(fake.runner, 12, T0);
    stop(fake.runner, 13, T0);
    const commentOn12 = failWhere(withListing(fake), (a) => isComment(a) && a[2] === '12');

    const outcomes = sweepFleetPrs(ctxAt(commentOn12, T0 + 4 * DAY), PR_REPO);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ pr: 12, action: 'skipped' }),
      expect.objectContaining({ pr: 13, action: 'released' }),
    ]));
    expect(registry(13)).toMatchObject({ takeover: false, releasedAt: iso(T0 + 4 * DAY) });
  });

  it('refuses an unqualified repository when hosts.yml cannot be read, instead of assuming github.com', () => {
    const config = join(root, 'gh');
    // A directory where hosts.yml should be: it exists, but it cannot be read as a file.
    mkdirSync(join(config, 'hosts.yml'), { recursive: true });
    const saved = { dir: process.env.GH_CONFIG_DIR, host: process.env.GH_HOST };
    process.env.GH_CONFIG_DIR = config;
    delete process.env.GH_HOST;
    try {
      expect(() => canonicalRepo('o/r')).toThrow(FleetError);
      expect(() => canonicalRepo('o/r')).toThrow(/hosts\.yml/);
      expect(canonicalRepo('github.com/O/R')).toBe(PR_REPO);
    } finally {
      if (saved.dir === undefined) delete process.env.GH_CONFIG_DIR;
      else process.env.GH_CONFIG_DIR = saved.dir;
      if (saved.host === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = saved.host;
    }
  });

  it('rearms a PR recorded under another repository casing into the same registry key', () => {
    const fake = fakeGh(() => T0);
    for (let round = 1; round <= 3; round++) {
      recordFleetRound(ctxAt(fake.runner, T0), { repo: 'github.com/O/R', pr: 12, round, verdict: 'failed' });
    }
    const entry = rearmFleetPr(ctxAt(fake.runner, T0 + 60_000), 'github.com/o/r', 12);
    expect(entry).toMatchObject({ repo: PR_REPO, takeover: true, needsHumanAt: null, rounds: 0 });
    expect(Object.keys(readFleetState(stateDir).prs)).toEqual([KEY]);
  });

  it('refuses a registry entry that lacks a required field before any gh call', () => {
    mkdirSync(stateDir, { recursive: true });
    const entry = { repo: PR_REPO, pr: 12, lastRound: 0, lastVerdict: 'progress', consecutiveFailures: 0, takeover: true, armedAt: iso(T0), needsHumanAt: null, releasedAt: null };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: { [KEY]: entry } }));
    const fake = fakeGh(() => T0);

    expect(() => recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 1, verdict: 'progress' })).toThrow(/cannot read .*pr-fleet\.json/);
    expect(fake.calls).toEqual([]);
  });

  it('keeps an orphaned escalation pending while its retry fails, and finishes it on a later record', () => {
    const fake = fakeGh(() => T0);
    const addFails = failWhere(withListing(fake), isAddNeeds);
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 1, verdict: 'failed' });
    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 2, verdict: 'failed' });
    expect(() => recordFleetRound(ctxAt(addFails, T0), { repo: PR_REPO, pr: 12, round: 3, verdict: 'failed' })).toThrow(/gh pr edit failed/);
    expect(() => recordFleetRound(ctxAt(addFails, T0), { repo: PR_REPO, pr: 12, round: 4, verdict: 'failed' })).toThrow(/gh pr edit failed/);
    expect(registry()).toMatchObject({ needsHumanAt: iso(T0), escalationApplied: false });

    recordFleetRound(ctxAt(fake.runner, T0), { repo: PR_REPO, pr: 12, round: 5, verdict: 'progress' });
    expect(registry()).toMatchObject({ needsHumanAt: iso(T0), escalationApplied: true });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
  });
});
