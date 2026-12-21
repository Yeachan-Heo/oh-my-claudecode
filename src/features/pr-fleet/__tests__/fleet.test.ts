import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import {
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  FleetError,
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

interface FakeComment {
  body: string;
  createdAt: string;
}

/**
 * Stateful stand-in for `gh`: it keeps labels and comments per PR and answers
 * only the calls the fleet makes. Every call is recorded for assertions.
 */
function fakeGh(clock: () => number = Date.now): { runner: GhRunner; calls: string[][]; labels: Map<number, Set<string>>; comments: Map<number, FakeComment[]> } {
  const calls: string[][] = [];
  const labels = new Map<number, Set<string>>();
  const comments = new Map<number, FakeComment[]>();
  const repoLabels = new Set<string>();
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const flag = (args: string[], name: string): string => args[args.indexOf(name) + 1];

  const runner: GhRunner = (args) => {
    calls.push(args);
    const [cmd, sub] = args;
    const pr = Number(args[2]);
    if (cmd === 'label' && sub === 'list') return ok(JSON.stringify([...repoLabels].map((name) => ({ name }))));
    if (cmd === 'label' && sub === 'create') {
      repoLabels.add(args[2]);
      return ok();
    }
    if (cmd === 'pr' && sub === 'edit') {
      const set = labels.get(pr) ?? new Set<string>();
      if (args.includes('--add-label')) set.add(flag(args, '--add-label'));
      if (args.includes('--remove-label')) set.delete(flag(args, '--remove-label'));
      labels.set(pr, set);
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
  return { runner, calls, labels, comments };
}

const SETTINGS = { maxRounds: 8, autoReleaseDays: 3 };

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
    return { stateDir, gh, settings: SETTINGS, now };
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
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 2, lastRound: 2, takeover: true, needsHumanAt: null });
  });

  it('escalates once after eight records: one needs-human edit and one marker comment', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 8; round++) record(fake.runner, round, 'progress');

    const needsEdits = fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL));
    expect(needsEdits).toHaveLength(1);
    const markerComments = (fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER));
    expect(markerComments).toHaveLength(1);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();

    record(fake.runner, 9, 'progress');
    expect(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL))).toHaveLength(1);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['o/r#12'].rounds).toBe(9);
  });

  it('escalates after three failed rounds in a row and a success resets the streak', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'failed');
    record(fake.runner, 2, 'failed');
    record(fake.runner, 3, 'ready');
    record(fake.runner, 4, 'blocked');
    record(fake.runner, 5, 'failed');
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).toBeNull();

    record(fake.runner, 6, 'failed');
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 6, consecutiveFailures: 3 });
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('does not repeat the comment when a marker comment was already written since the takeover', () => {
    const fake = fakeGh();
    const start = Date.now();
    record(fake.runner, 1, 'progress', start);
    // Simulate a registry that lost its escalation flag but kept the PR's comment.
    const state = registry();
    state.prs['o/r#12'] = { ...state.prs['o/r#12'], rounds: 7 };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    fake.comments.set(12, [{ body: NEEDS_HUMAN_MARKER, createdAt: new Date(start + 1000).toISOString() }]);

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

  it('refuses an array-shaped registry and malformed entries before recording a round', () => {
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, 'pr-fleet.json');
    for (const corrupt of [{ version: 1, prs: [] }, { version: 1, prs: { 'o/r#1': { repo: 'o/r' } } }]) {
      const text = JSON.stringify(corrupt);
      writeFileSync(path, text);
      const fake = fakeGh();
      expect(() => record(fake.runner, 1, 'progress')).toThrow(FleetError);
      expect(fake.calls).toEqual([]);
      expect(readFileSync(path, 'utf8')).toBe(text);
    }
  });

  it('records a round when a capped label listing omits an existing fleet label', () => {
    const repoLabels = new Set([
      ...Array.from({ length: 199 }, (_, i) => `older-${i}`),
      FLEET_TAKEOVER_LABEL,
      FLEET_NEEDS_HUMAN_LABEL,
    ]);
    const prLabels = new Set<string>();
    const calls: string[][] = [];
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const runner: GhRunner = (args) => {
      calls.push(args);
      if (args[0] === 'label' && args[1] === 'list') {
        // The repository has 201 labels while the listing is capped at 200 and omits needs-human.
        return ok(JSON.stringify([...repoLabels].slice(0, 200).map((name) => ({ name }))));
      }
      if (args[0] === 'label' && args[1] === 'create') {
        const name = args[2]!;
        if (repoLabels.has(name)) {
          return { status: 1, stdout: '', stderr: 'HTTP 422: Validation Failed - name already exists' };
        }
        repoLabels.add(name);
        return ok();
      }
      if (args[0] === 'pr' && args[1] === 'edit') {
        if (args.includes('--add-label')) prLabels.add(args[args.indexOf('--add-label') + 1]!);
        if (args.includes('--remove-label')) prLabels.delete(args[args.indexOf('--remove-label') + 1]!);
        return ok();
      }
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };

    recordFleetRound(ctxWith(runner), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });

    expect(registry().prs['o/r#12']).toMatchObject({ rounds: 1, takeover: true });
    expect(prLabels.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(calls.some((args) => args[0] === 'label' && args[1] === 'create' && args[2] === FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('surfaces a failed gh call and keeps the round recorded before an escalation error', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'edit' && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'forbidden' }
        : fake.runner(args);
    expect(() => record(failing, 8, 'progress')).toThrow(/forbidden/);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 8, needsHumanAt: null });

    record(fake.runner, 9, 'progress');
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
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
    return { stateDir, gh, settings: SETTINGS, now };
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
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 0, needsHumanAt: null, takeover: true });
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

  it('refuses a PR with no fleet record', () => {
    expect(() => rearmFleetPr(ctxWith(fakeGh().runner), 'o/r', 99)).toThrow(/no fleet record for o\/r#99/);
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
    return { stateDir, gh, settings: SETTINGS, now: Date.now() };
  }

  function writeRegistry(prs: Record<string, { lastVerdict: string }>): void {
    mkdirSync(stateDir, { recursive: true });
    const entries = Object.fromEntries(
      Object.entries(prs).map(([key, value]) => [
        key,
        {
          repo: 'o/r',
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
    labels: [{ name: FLEET_TAKEOVER_LABEL }],
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [{ conclusion: 'SUCCESS', state: '' }],
    ...extra,
  });

  function listRunner(prs: unknown[], seen: string[][] = []): GhRunner {
    return (args) => {
      seen.push(args);
      if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(prs), stderr: '' };
      if (args[0] === 'repo' && args[1] === 'view') return { status: 0, stdout: JSON.stringify({ nameWithOwner: 'o/r' }), stderr: '' };
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
  }

  it('gives one row per PR under takeover with its state', () => {
    writeRegistry({ 'o/r#1': { lastVerdict: 'progress' }, 'o/r#2': { lastVerdict: 'progress' }, 'o/r#3': { lastVerdict: 'progress' }, 'o/r#4': { lastVerdict: 'progress' } });
    const rows = listFleetPrs(ctxWith(listRunner([
      pr(1),
      pr(2, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      pr(3, { statusCheckRollup: [{ conclusion: 'FAILURE', state: '' }] }),
      pr(4, { labels: [{ name: FLEET_TAKEOVER_LABEL }, { name: FLEET_NEEDS_HUMAN_LABEL }] }),
    ])), 'o/r');
    expect(rows.map((r) => [r.pr, r.state])).toEqual([
      [1, 'working'],
      [2, 'conflicting'],
      [3, 'ci-red'],
      [4, 'needs-human'],
    ]);
    expect(rows[0]).toMatchObject({ repo: 'o/r', title: 'PR 1' });
  });

  it('marks a PR idle when babysit has no record of it or its last round waited', () => {
    writeRegistry({ 'o/r#6': { lastVerdict: 'waiting' } });
    const rows = listFleetPrs(ctxWith(listRunner([pr(5), pr(6)])), 'o/r');
    expect(rows.map((r) => [r.pr, r.state])).toEqual([
      [5, 'idle'],
      [6, 'idle'],
    ]);
  });

  it('reads the current repository when --repo is not given', () => {
    const seen: string[][] = [];
    expect(resolveFleetRepo(ctxWith(listRunner([], seen)))).toBe('o/r');
    expect(resolveFleetRepo(ctxWith(listRunner([], seen)), 'x/y')).toBe('x/y');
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
      prs[`o/r#${pr}`] = {
        repo: 'o/r',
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
   * `listed` is what `gh pr list` reports; `live` is what `gh pr view` and
   * `gh pr edit` see. They differ only to test the re-check before a change.
   */
  function sweepRunner(listed: Map<number, string[]>, live: Map<number, Set<string>>, log: string[][]): GhRunner {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    return (args) => {
      log.push(args);
      const [cmd, sub] = args;
      const pr = Number(args[2]);
      if (cmd === 'pr' && sub === 'list') {
        return ok(JSON.stringify([...listed].map(([number, names]) => ({ number, title: `PR ${number}`, labels: names.map((name) => ({ name })) }))));
      }
      if (cmd === 'pr' && sub === 'view') {
        return ok(JSON.stringify({ labels: [...(live.get(pr) ?? new Set<string>())].map((name) => ({ name })) }));
      }
      if (cmd === 'pr' && sub === 'edit') {
        const set = live.get(pr) ?? new Set<string>();
        if (args.includes('--remove-label')) set.delete(args[args.indexOf('--remove-label') + 1]);
        live.set(pr, set);
        return ok();
      }
      if (cmd === 'pr' && sub === 'comment') return ok();
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
  }

  const BOTH = [FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL];

  function run(listed: Map<number, string[]>, live: Map<number, Set<string>>) {
    const log: string[][] = [];
    const ctx: FleetContext = { stateDir, gh: sweepRunner(listed, live, log), settings: SETTINGS, now: NOW };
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
    expect(readFleetState(stateDir).prs['o/r#7'].takeover).toBe(false);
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

  it('persists the release even when the auto-release comment fails', () => {
    writeStopped({ 7: 4 });
    const live = new Map([[7, new Set(BOTH)]]);
    const log: string[][] = [];
    const base = sweepRunner(new Map([[7, BOTH]]), live, log);
    const gh: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'comment') {
        log.push(args);
        return { status: 1, stdout: '', stderr: 'HTTP 503: Service Unavailable' };
      }
      return base(args);
    };

    expect(() => sweepFleetPrs({ stateDir, gh, settings: SETTINGS, now: NOW }, 'o/r')).toThrow('comment');
    expect([...(live.get(7) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
    expect(readFleetState(stateDir).prs['o/r#7']).toMatchObject({
      takeover: false,
      releasedAt: new Date(NOW).toISOString(),
    });
  });

  it('never releases a PR without an escalation record', () => {
    writeStopped({});
    const live = new Map([[40, new Set(BOTH)]]);
    expect(run(new Map([[40, BOTH]]), live).outcomes).toEqual([]);
  });
});

describe('PR fleet registry under concurrent writers', () => {
  const DAY = 24 * 3600_000;
  const HOUR = 3600_000;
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
    state.prs['o/r#9'] = {
      repo: 'o/r', pr: 9, rounds: 1, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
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
    recordFleetRound({ stateDir, gh: runner, settings: SETTINGS, now: NOW }, { repo: 'o/r', pr: 5, round: 1, verdict: 'progress' });

    expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual(['o/r#5', 'o/r#9']);
  });

  it('fences a sweep release against a rearm and restores the takeover label it removed', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#7': {
        repo: 'o/r', pr: 7, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: null,
      },
    } }));
    const labels = new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]);
    let rearmed = false;
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const runner: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'list') {
        return ok(JSON.stringify([{ number: 7, title: 'PR 7', labels: [...labels].map((name) => ({ name })) }]));
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        return ok(JSON.stringify({ labels: [...labels].map((name) => ({ name })) }));
      }
      if (args[0] === 'pr' && args[1] === 'edit') {
        if (!rearmed && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL)) {
          // The rearm lands after the sweep read the labels but before it removed the takeover label.
          rearmed = true;
          rearmFleetPr({ stateDir, gh: runner, settings: SETTINGS, now: NOW + HOUR }, 'o/r', 7);
        }
        if (args.includes('--add-label')) labels.add(args[args.indexOf('--add-label') + 1]!);
        if (args.includes('--remove-label')) labels.delete(args[args.indexOf('--remove-label') + 1]!);
        return ok();
      }
      if (args[0] === 'pr' && args[1] === 'comment') return ok();
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 7, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#7']).toMatchObject({
      takeover: true,
      needsHumanAt: null,
      armedAt: new Date(NOW + HOUR).toISOString(),
    });
    expect(labels).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('keeps a PR another process recorded while a sweep was releasing a takeover', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#7': {
        repo: 'o/r', pr: 7, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: null,
      },
    } }));
    const labels = [{ name: FLEET_TAKEOVER_LABEL }, { name: FLEET_NEEDS_HUMAN_LABEL }];
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const runner: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'list') return ok(JSON.stringify([{ number: 7, title: 'PR 7', labels }]));
      if (args[0] === 'pr' && args[1] === 'view') return ok(JSON.stringify({ labels }));
      if (args[0] === 'pr' && args[1] === 'edit') return ok();
      if (args[0] === 'pr' && args[1] === 'comment') {
        recordOtherPr();
        return ok();
      }
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 7, action: 'released' })]);
    expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual(['o/r#7', 'o/r#9']);
  });

  /** Seven rounds, so the eighth record is the one that escalates. */
  function sevenRounds(fake: ReturnType<typeof fakeGh>): void {
    for (let round = 1; round <= 7; round++) {
      recordFleetRound({ stateDir, gh: fake.runner, settings: SETTINGS, now: NOW }, { repo: 'o/r', pr: 5, round, verdict: 'progress' });
    }
  }

  it('keeps a rearm another process made while an escalation was calling gh', () => {
    let clockMs = NOW;
    const fake = fakeGh(() => clockMs);
    sevenRounds(fake);
    let rearmed = false;
    const runner: GhRunner = (args) => {
      // The eighth record escalates; the rearm lands during its marker comment call, so that comment is stored after it.
      if (args[0] === 'pr' && args[1] === 'comment' && !rearmed) {
        rearmed = true;
        clockMs = NOW + HOUR;
        rearmFleetPr({ stateDir, gh: fake.runner, settings: SETTINGS, now: NOW + HOUR }, 'o/r', 5);
      }
      return fake.runner(args);
    };
    recordFleetRound({ stateDir, gh: runner, settings: SETTINGS, now: NOW }, { repo: 'o/r', pr: 5, round: 8, verdict: 'progress' });

    const armedAt = new Date(NOW + HOUR).toISOString();
    expect(readFleetState(stateDir).prs['o/r#5']).toMatchObject({ rounds: 0, takeover: true, needsHumanAt: null, armedAt });
    expect(fake.labels.get(5)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    // Accepted: the in-flight escalation's comment is created after the rearm, so it counts for the next escalation's check.
    const markers = (fake.comments.get(5) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER));
    expect(markers).toHaveLength(1);
    expect(Date.parse(markers[0].createdAt)).toBeGreaterThanOrEqual(Date.parse(armedAt));
  });

  it('removes omc:needs-human when a rearm lands between the escalation label add and its state write', () => {
    const fake = fakeGh(() => NOW);
    sevenRounds(fake);
    let rearmed = false;
    const runner: GhRunner = (args) => {
      // The rearm runs after the eighth record's escalation has been asked to add the label, so the add lands on a PR that is then armed.
      if (args[0] === 'pr' && args[1] === 'edit' && args.includes(FLEET_NEEDS_HUMAN_LABEL) && args.includes('--add-label') && !rearmed) {
        rearmed = true;
        rearmFleetPr({ stateDir, gh: fake.runner, settings: SETTINGS, now: NOW + HOUR }, 'o/r', 5);
      }
      return fake.runner(args);
    };
    recordFleetRound({ stateDir, gh: runner, settings: SETTINGS, now: NOW }, { repo: 'o/r', pr: 5, round: 8, verdict: 'progress' });

    expect(readFleetState(stateDir).prs['o/r#5']).toMatchObject({ rounds: 0, takeover: true, needsHumanAt: null });
    expect(fake.labels.get(5)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('keeps a round another process recorded while an escalation was calling gh', () => {
    const fake = fakeGh(() => NOW);
    sevenRounds(fake);
    let recorded = false;
    const runner: GhRunner = (args) => {
      // The eighth record escalates; the ninth round is recorded by another process during its marker comment call.
      if (args[0] === 'pr' && args[1] === 'comment' && !recorded) {
        recorded = true;
        recordFleetRound({ stateDir, gh: fake.runner, settings: SETTINGS, now: NOW }, { repo: 'o/r', pr: 5, round: 9, verdict: 'progress' });
      }
      return fake.runner(args);
    };
    // The outer record has a later clock: the escalation time written must be the nested record's, not this one's.
    recordFleetRound({ stateDir, gh: runner, settings: SETTINGS, now: NOW + HOUR }, { repo: 'o/r', pr: 5, round: 8, verdict: 'progress' });

    expect(readFleetState(stateDir).prs['o/r#5']).toMatchObject({
      rounds: 9,
      lastRound: 9,
      needsHumanAt: new Date(NOW).toISOString(),
    });
    // Accepted race: the outer escalation checked for a marker before the nested one stored its comment, so both post one.
    const needsEdits = fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL));
    expect(needsEdits).toHaveLength(2);
    expect((fake.comments.get(5) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
  });

  it('refuses a record while another process holds the registry lock, and writes nothing', () => {
    const path = join(stateDir, 'pr-fleet.json');
    const held = acquireFileLockSync(lockPathFor(path));
    expect(held).not.toBeNull();
    try {
      const gh = fakeGh(() => NOW);
      expect(() => recordFleetRound(
        { stateDir, gh: gh.runner, settings: SETTINGS, now: NOW, stateLockTimeoutMs: 50 },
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
