import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  fleetEnabled,
  NEEDS_HUMAN_MARKER,
  readFleetSettings,
  readFleetState,
  rearmFleetPr,
  recordFleetRound,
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

const SETTINGS = { maxRounds: 8 };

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

  it('keeps a round recorded for the same PR while its escalation makes gh calls', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    let nested = false;
    const gh: GhRunner = (args) => {
      const result = fake.runner(args);
      // Another process records round 9 of this PR while the escalation's gh calls run outside the lock.
      if (!nested && args[0] === 'pr' && args[1] === 'edit' && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        nested = true;
        record(fake.runner, 9, 'progress');
      }
      return result;
    };
    record(gh, 8, 'progress');
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({ rounds: 9, needsHumanAt: expect.any(String) });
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

  it('does not repeat the comment when a marker comment was already written since the takeover', () => {
    const fake = fakeGh();
    const start = Date.now();
    record(fake.runner, 1, 'progress', start);
    // Simulate a registry that lost its escalation flag but kept the PR's comment.
    const state = registry();
    state.prs['github.com/o/r#12'] = { ...state.prs['github.com/o/r#12'], rounds: 7 };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    fake.comments.set(12, [{ body: NEEDS_HUMAN_MARKER, createdAt: new Date(start + 1000).toISOString() }]);

    record(fake.runner, 8, 'progress', start + 2000);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.comments.get(12)).toHaveLength(1);
  });

  it('retries a pending escalation without duplicating its arm-tagged comment', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 8; round++) record(fake.runner, round, 'progress');
    const completed = registry().prs['github.com/o/r#12'];
    expect(completed.needsHumanAt).not.toBeNull();
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);

    // Simulate exiting after posting the arm-tagged comment but before persisting needsHumanAt.
    const pending = registry();
    pending.prs['github.com/o/r#12'] = {
      ...pending.prs['github.com/o/r#12'],
      needsHumanAt: null,
      escalationPendingAt: new Date().toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(pending));
    const callCount = fake.calls.length;

    record(fake.runner, 9, 'waiting');
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(fake.calls.slice(callCount).some((c) => c[0] === 'pr' && c[1] === 'comment')).toBe(false);
    expect(registry().prs['github.com/o/r#12']).toMatchObject({
      armId: completed.armId,
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('fails closed when the existing registry cannot be inspected', () => {
    const path = join(stateDir, 'pr-fleet.json');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, prs: {} }));
    chmodSync(stateDir, 0o000);
    try {
      expect(() => readFleetState(stateDir)).toThrow(/cannot read/);
    } finally {
      chmodSync(stateDir, 0o755);
    }
  });

  it('refuses a corrupt registry instead of resetting the round counts', () => {
    const fake = fakeGh();
    record(fake.runner, 1, 'progress');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), '{ not json');
    expect(() => record(fake.runner, 2, 'progress')).toThrow(FleetError);
  });

  it('refuses an array-shaped registry instead of recording rounds that would vanish', () => {
    const fake = fakeGh();
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, 'pr-fleet.json');
    const raw = JSON.stringify({ version: 1, prs: [] });
    writeFileSync(path, raw);

    expect(() => readFleetState(stateDir)).toThrow(FleetError);
    expect(() => record(fake.runner, 1, 'progress')).toThrow(/cannot read/);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(raw);
  });

  it('refuses a registry entry that is missing required fields', () => {
    const fake = fakeGh();
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, 'pr-fleet.json');
    const raw = JSON.stringify({ version: 1, prs: { 'github.com/o/r#12': { repo: 'o/r', pr: 12 } } });
    writeFileSync(path, raw);

    expect(() => readFleetState(stateDir)).toThrow(FleetError);
    expect(() => record(fake.runner, 1, 'progress')).toThrow(/cannot read/);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(raw);
  });

  it('refuses a registry key that disagrees with its entry identity', () => {
    const fake = fakeGh();
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, 'pr-fleet.json');
    const raw = JSON.stringify({
      version: 1,
      prs: {
        'github.com/o/r#12': {
          repo: 'o/r', pr: 13, rounds: 1, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
          takeover: true, armId: 'arm-13', armedAt: new Date().toISOString(),
          needsHumanAt: null, escalationPendingAt: null, rearmPendingAt: null,
        },
      },
    });
    writeFileSync(path, raw);

    expect(() => readFleetState(stateDir)).toThrow(FleetError);
    expect(() => record(fake.runner, 1, 'progress')).toThrow(/cannot read/);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(raw);
  });

  it('refuses invalid round inputs before gh calls or state writes', () => {
    const fake = fakeGh();
    expect(() => recordFleetRound(ctxWith(fake.runner), {
      repo: 'o/r', pr: 12, round: -1, verdict: 'progress',
    })).toThrow(/invalid fleet round input/);
    expect(() => recordFleetRound(ctxWith(fake.runner), {
      repo: 'o/r', pr: 12, round: Number.NaN, verdict: 'progress',
    })).toThrow(/invalid fleet round input/);
    expect(fake.calls).toEqual([]);
    expect(existsSync(join(stateDir, 'pr-fleet.json'))).toBe(false);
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
    expect(rearmed).toMatchObject({ repo: 'github.com/o/r', rounds: 0, rearmPendingAt: null });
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

  it('marks escalation pending before its gh calls so a concurrent record cannot comment twice', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    let nestedState: FleetState | undefined;
    let nested = false;
    const gh: GhRunner = (args) => {
      if (!nested && args[0] === 'pr' && args[1] === 'edit' && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        nested = true;
        // Another process records while this escalation's gh calls run; pending work is already stored.
        record(fake.runner, 9, 'progress');
        nestedState = readFleetState(stateDir);
      }
      return fake.runner(args);
    };

    record(gh, 8, 'progress');
    expect(nestedState?.prs['github.com/o/r#12']).toMatchObject({ escalationPendingAt: expect.any(String), needsHumanAt: null });
    expect(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL))).toHaveLength(1);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 9,
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
  });

  it('does not reclaim an effects lock while its tracked gh child is alive', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#12');
    const childPidFile = `${lockPath}.child`;
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, timestamp: 0 }));
    writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: getProcessStartIdentitySync(process.pid) }));

    record(fake.runner, 8, 'progress');
    expect(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL))).toHaveLength(0);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: null,
      escalationPendingAt: expect.any(String),
    });

    writeFileSync(childPidFile, JSON.stringify({ pid: 2147483647, start: 'dead' }));
    record(fake.runner, 9, 'waiting');
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
  });

  it('reclaims an effects lock when the tracked child PID was reused by another process', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#12');
    const childPidFile = `${lockPath}.child`;
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, timestamp: 0 }));
    writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: 'unrelated-start-identity' }));

    record(fake.runner, 8, 'progress');
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
  });

  it('does not reap a freshly created incomplete effects lock payload', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#12');
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(lockPath, '');

    record(fake.runner, 8, 'progress');
    expect(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL))).toHaveLength(0);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: null,
      escalationPendingAt: expect.any(String),
    });

    rmSync(lockPath);
    record(fake.runner, 9, 'waiting');
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
  });

  it('resumes a pending escalation after the previous owner died holding the effects lock', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const lockPath = effectsLockPath(stateDir, 'github.com/o/r#12');
    mkdirSync(join(stateDir, 'pr-fleet-locks'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, timestamp: 0 }));
    const state = registry();
    state.prs['github.com/o/r#12'] = {
      ...state.prs['github.com/o/r#12'],
      rounds: 8,
      escalationPendingAt: new Date().toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));

    record(fake.runner, 9, 'waiting');
    expect(existsSync(lockPath)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 9,
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
  });

  it('keeps a pending failure-streak escalation when a later round resets the streak', () => {
    const fake = fakeGh();
    const failComment: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'comment'
        ? { status: 1, stdout: '', stderr: 'forbidden' }
        : fake.runner(args);
    record(fake.runner, 1, 'failed');
    record(fake.runner, 2, 'failed');
    expect(() => record(failComment, 3, 'failed')).toThrow(/forbidden/);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 3,
      consecutiveFailures: 3,
      needsHumanAt: null,
      escalationPendingAt: expect.any(String),
    });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(0);

    record(fake.runner, 4, 'waiting');
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 4,
      consecutiveFailures: 0,
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
  });

  it('surfaces a failed gh call and keeps the round recorded before an escalation error', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'edit' && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? { status: 1, stdout: '', stderr: 'forbidden' }
        : fake.runner(args);
    expect(() => record(failing, 8, 'progress')).toThrow(/forbidden/);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 8,
      needsHumanAt: null,
      escalationPendingAt: expect.any(String),
    });

    record(fake.runner, 9, 'progress');
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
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

  it('posts a fresh comment even when rearm time predates the old comment', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    escalate(fake.runner, at);
    // A rearm that waited for the old escalation carries an earlier ctx.now than the old marker comment.
    rearmFleetPr(ctxWith(fake.runner, at - 1000), 'o/r', 12);
    escalate(fake.runner, at);

    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(2);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('does not mistake GH_DEBUG diagnostics containing 404 for a missing label', () => {
    const fake = fakeGh();
    const now = Date.now();
    escalate(fake.runner, now);
    const failing: GhRunner = (args) =>
      args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL)
        ? {
            status: 1,
            stdout: '',
            stderr: [
              '* Request at 2026-12-21T04:00:00Z',
              '* Request to https://api.github.com/graphql',
              '* Request body: {"variables":{"pr_number":404}}',
              'HTTP 500: Internal Server Error',
            ].join('\n'),
          }
        : fake.runner(args);

    expect(() => rearmFleetPr(ctxWith(failing, now + 1000), 'o/r', 12)).toThrow(/gh pr edit failed/);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      needsHumanAt: expect.any(String),
      rearmPendingAt: expect.any(String),
    });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('persists rearm intent before label edits so a later record finishes a partial rearm', () => {
    const fake = fakeGh();
    escalate(fake.runner, Date.now());
    const failing: GhRunner = (args) =>
      args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL)
        ? { status: 1, stdout: '', stderr: 'forbidden' }
        : fake.runner(args);

    expect(() => rearmFleetPr(ctxWith(failing), 'o/r', 12)).toThrow(/forbidden/);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 8,
      needsHumanAt: expect.any(String),
      rearmPendingAt: expect.any(String),
    });

    recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 9, verdict: 'progress' });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 1,
      lastRound: 9,
      needsHumanAt: null,
      escalationPendingAt: null,
      rearmPendingAt: null,
    });
  });

  it('refuses a PR with no fleet record', () => {
    expect(() => rearmFleetPr(ctxWith(fakeGh().runner), 'o/r', 99)).toThrow(/no fleet record for github\.com\/o\/r#99/);
  });

  it('serializes rearm against an in-flight escalation for the same PR', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round, verdict: 'progress' });
    // Another process holds the per-PR effects lock while it escalates this PR.
    const held = acquireFileLockSync(effectsLockPath(stateDir, 'github.com/o/r#12'), { staleLockMs: 0 });
    expect(held).not.toBeNull();
    try {
      recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' });
      expect(fake.calls.filter((c) => c[0] === 'pr' && c[1] === 'edit' && c.includes(FLEET_NEEDS_HUMAN_LABEL))).toHaveLength(0);
      expect(() => rearmFleetPr(
        { ...ctxWith(fake.runner), stateLockTimeoutMs: 50 },
        'o/r',
        12,
      )).toThrow(/Failed to acquire file lock/);
      expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    } finally {
      releaseFileLockSync(held!);
    }

    recordFleetRound(ctxWith(fake.runner), { repo: 'o/r', pr: 12, round: 9, verdict: 'waiting' });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['github.com/o/r#12']).toMatchObject({
      rounds: 9,
      needsHumanAt: expect.any(String),
      escalationPendingAt: null,
    });
  });
});

describe('PR fleet registry under concurrent writers', () => {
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
      takeover: true, armId: 'arm-9', armedAt: new Date(NOW).toISOString(), needsHumanAt: null, escalationPendingAt: null, rearmPendingAt: null,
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
    expect(readFleetSettings({})).toEqual({ maxRounds: 8 });
    expect(readFleetSettings({ OMC_FLEET_MAX_ROUNDS: '5' })).toEqual({ maxRounds: 5 });
    expect(() => readFleetSettings({ OMC_FLEET_MAX_ROUNDS: '2.5' })).toThrow(/OMC_FLEET_MAX_ROUNDS/);
    expect(() => readFleetSettings({ OMC_FLEET_MAX_ROUNDS: 'soon' })).toThrow(/OMC_FLEET_MAX_ROUNDS/);
  });
});
