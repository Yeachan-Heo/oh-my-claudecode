import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';

const cryptoMock = vi.hoisted(() => ({ forcedUUID: undefined as string | undefined }));
const lockMock = vi.hoisted(() => ({ beforeLock: undefined as (() => void) | undefined }));
const fsMock = vi.hoisted(() => ({ partialPath: undefined as string | undefined }));
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomUUID: () => cryptoMock.forcedUUID ?? actual.randomUUID(),
  };
});
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const write = actual.writeFileSync as (...args: unknown[]) => void;
  return {
    ...actual,
    writeFileSync: (path: unknown, data: unknown, options?: unknown) => {
      const target = String(path);
      if (fsMock.partialPath && target.includes(fsMock.partialPath)) {
        fsMock.partialPath = undefined;
        write(path, `${process.pid}\n`);
        throw new Error('ENOSPC: partial lease write');
      }
      if (options === undefined) write(path, data);
      else write(path, data, options);
    },
  };
});
vi.mock('../../../lib/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/file-lock.js')>();
  return {
    ...actual,
    withFileLockSync: (
      lockPath: string,
      fn: () => unknown,
      opts: { timeoutMs?: number },
    ) => {
      const hook = lockMock.beforeLock;
      if (hook) hook();
      return actual.withFileLockSync(lockPath, fn, opts);
    },
  };
});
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

function linuxProcessStartId(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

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

interface FakePrForGraphql {
  number: number;
  title?: string;
  labels?: Array<{ name: string }>;
  mergeable?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: Array<{ conclusion?: string; state?: string }>;
  statusCheckRollupState?: string;
}

/** GraphQL stand-in for the takeover PR query: serves 100 PRs per page and follows the cursor. */
function fakeFleetGraphql(prs: FakePrForGraphql[]): GhRunner {
  return (args) => {
    if (args[0] !== 'api' || args[1] !== 'graphql') {
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    }
    const afterArg = args.find((arg) => arg.startsWith('after='));
    const offset = afterArg ? Number(afterArg.slice('after='.length).replace(/^page:/, '')) : 0;
    const page = prs.slice(offset, offset + 100);
    const next = offset + page.length;
    const hasNextPage = next < prs.length;
    return {
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage, endCursor: hasNextPage ? `page:${next}` : null },
              nodes: page.map((pr) => ({
                number: pr.number,
                title: pr.title ?? `PR ${pr.number}`,
                mergeable: pr.mergeable ?? 'MERGEABLE',
                mergeStateStatus: pr.mergeStateStatus ?? 'CLEAN',
                labels: { nodes: pr.labels ?? [{ name: FLEET_TAKEOVER_LABEL }] },
                commits: {
                  nodes: [{
                    commit: {
                      statusCheckRollup: {
                        state: pr.statusCheckRollupState ?? 'SUCCESS',
                        contexts: { nodes: (pr.statusCheckRollup ?? [{ conclusion: 'SUCCESS' }]).slice(0, 100) },
                      },
                    },
                  }],
                },
              })),
            },
          },
        },
      }),
    };
  };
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
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 2, lastRound: 2, takeover: true, needsHumanAt: null });
  });

  it('enrolls a PR when gh reports that a fleet label already exists', () => {
    const fake = fakeGh();
    // The label list is capped at 200 and can miss a label that exists, so the create call is what reports it.
    const gh: GhRunner = (args) => (args[0] === 'label' && args[1] === 'create'
      ? { status: 1, stdout: '', stderr: `label "${args[2]}" already exists` }
      : fake.runner(args));
    record(gh, 1, 'progress');
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 1, takeover: true });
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
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 9, needsHumanAt: expect.any(String) });
  });

  it('keeps a newer escalation label when stale cleanup races a rearm and re-escalation', () => {
    const fake = fakeGh();
    const settings = { maxRounds: 1, autoReleaseDays: 3 };
    let nested = false;
    const gh: GhRunner = (args) => {
      const result = fake.runner(args);
      if (!nested && args[0] === 'pr' && args[1] === 'view' && args.includes('comments')) {
        nested = true;
        rearmFleetPr({ stateDir, gh: fake.runner, settings, now: Date.now() + 1000, enabled: true }, 'o/r', 12);
        recordFleetRound(
          { stateDir, gh: fake.runner, settings, now: Date.now() + 2000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      }
      return result;
    };

    const entry = recordFleetRound(
      { stateDir, gh, settings, now: Date.now(), enabled: true },
      { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
    );

    expect(nested).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(entry.needsHumanAt).not.toBeNull();
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
  });

  it('reconciles a pending escalation left by an interrupted recorder', () => {
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    const state = readFleetState(stateDir);
    state.prs['o/r#12'] = {
      ...state.prs['o/r#12'],
      rounds: 8,
      escalationPending: true,
      escalationOwnerPid: 2_147_483_647,
      escalationPendingAt: new Date(at).toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));

    const entry = record(fake.runner, 9, 'progress', at + 1000);

    expect(entry.needsHumanAt).toBe(new Date(at).toISOString());
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 9, needsHumanAt: new Date(at).toISOString() });
  });

  it('recovers an abandoned escalation when a reused PID matches this process', () => {
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    const state = readFleetState(stateDir);
    state.prs['o/r#12'] = {
      ...state.prs['o/r#12'],
      rounds: 8,
      escalationPending: true,
      escalationOwnerPid: process.pid,
      escalationOwnerToken: 'previous-process-instance',
      escalationOwnerStart: '0',
      escalationPendingAt: new Date(at).toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));

    const entry = record(fake.runner, 9, 'progress', at + 1000);

    expect(entry.needsHumanAt).toBe(new Date(at).toISOString());
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('preserves a pending escalation owned by another live process', () => {
    const startId = linuxProcessStartId(process.ppid);
    if (!startId) return;
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    const state = readFleetState(stateDir);
    state.prs['o/r#12'] = {
      ...state.prs['o/r#12'],
      rounds: 8,
      escalationPending: true,
      escalationOwnerPid: process.ppid,
      escalationOwnerToken: 'other-live-process',
      escalationOwnerStart: startId,
      escalationPendingAt: new Date(at).toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    writeFileSync(join(stateDir, '.pr-fleet-escalation-other-live-process.lease'), `live\n`);

    const entry = record(fake.runner, 8, 'progress', at + 1000);

    expect(entry.needsHumanAt).toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['o/r#12'].escalationPending).toBe(true);
  });

  it('recovers a foreign pending escalation whose operation lease was released', () => {
    const startId = linuxProcessStartId(process.ppid);
    if (!startId) return;
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    const state = readFleetState(stateDir);
    state.prs['o/r#12'] = {
      ...state.prs['o/r#12'],
      rounds: 8,
      escalationPending: true,
      escalationOwnerPid: process.ppid,
      escalationOwnerToken: 'abandoned-foreign-process',
      escalationOwnerStart: startId,
      escalationPendingAt: new Date(at).toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));

    const entry = record(fake.runner, 9, 'progress', at + 1000);

    expect(entry.needsHumanAt).toBe(new Date(at).toISOString());
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('recovers a pending escalation whose foreign PID was reused', () => {
    const startId = linuxProcessStartId(process.ppid);
    if (!startId) return;
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    const state = readFleetState(stateDir);
    state.prs['o/r#12'] = {
      ...state.prs['o/r#12'],
      rounds: 8,
      escalationPending: true,
      escalationOwnerPid: process.ppid,
      escalationOwnerToken: 'old-live-process',
      escalationOwnerStart: '0',
      escalationPendingAt: new Date(at).toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));

    const entry = record(fake.runner, 9, 'progress', at + 1000);

    expect(entry.needsHumanAt).toBe(new Date(at).toISOString());
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('keeps the escalated record when normalized repository keys collide', () => {
    const at = Date.now();
    const day = 24 * 3600_000;
    mkdirSync(stateDir, { recursive: true });
    const base = {
      repo: 'Owner/Repo', pr: 12, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
      takeover: true, armedAt: new Date(at - 10 * day).toISOString(), releasedAt: null,
    };
    const escalated = { ...base, needsHumanAt: new Date(at - 4 * day).toISOString() };
    const inactive = {
      ...base, repo: 'owner/repo', rounds: 0, armedAt: new Date(at - 1000).toISOString(), needsHumanAt: null,
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'Owner/Repo#12': escalated,
      'owner/repo#12': inactive,
    } }));

    expect(readFleetState(stateDir).prs['owner/repo#12']).toMatchObject({ needsHumanAt: escalated.needsHumanAt });
  });

  it('prefers an active takeover over a released escalation on normalized key collision', () => {
    const at = Date.now();
    const day = 24 * 3600_000;
    mkdirSync(stateDir, { recursive: true });
    const base = {
      pr: 12, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0, armedAt: new Date(at - 20 * day).toISOString(),
    };
    const released = {
      ...base, repo: 'owner/repo', takeover: false,
      needsHumanAt: new Date(at - 10 * day).toISOString(), releasedAt: new Date(at - 5 * day).toISOString(),
    };
    const active = {
      ...base, repo: 'Owner/Repo', takeover: true,
      needsHumanAt: new Date(at - 4 * day).toISOString(), releasedAt: null,
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'owner/repo#12': released,
      'Owner/Repo#12': active,
    } }));

    expect(readFleetState(stateDir).prs['owner/repo#12']).toMatchObject({ takeover: true, needsHumanAt: active.needsHumanAt });
  });

  it('keeps the earlier completed escalation on equal-priority collisions in either order', () => {
    const at = Date.now();
    const day = 24 * 3600_000;
    mkdirSync(stateDir, { recursive: true });
    const base = {
      pr: 12, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0, takeover: true,
      armedAt: new Date(at - 10 * day).toISOString(), releasedAt: null,
    };
    const earlier = { ...base, repo: 'Owner/Repo', rounds: 10, needsHumanAt: new Date(at - 6 * day).toISOString() };
    const later = { ...base, repo: 'owner/repo', rounds: 20, needsHumanAt: new Date(at - 4 * day).toISOString() };
    const orders = [
      [['Owner/Repo#12', earlier], ['owner/repo#12', later]],
      [['owner/repo#12', later], ['Owner/Repo#12', earlier]],
    ];

    for (const entries of orders) {
      writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: Object.fromEntries(entries) }));
      expect(readFleetState(stateDir).prs['owner/repo#12']).toMatchObject({ needsHumanAt: earlier.needsHumanAt });
    }
  });

  it('falls back to higher rounds on equal-priority collisions in either order', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const base = {
      pr: 12, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0, takeover: true,
      armedAt: new Date(at).toISOString(), needsHumanAt: null, releasedAt: null,
    };
    const variants = [
      {},
      { escalationPending: true, escalationOwnerPid: 2_147_483_647, escalationPendingAt: new Date(at).toISOString() },
    ];

    for (const extra of variants) {
      const lower = { ...base, repo: 'Owner/Repo', rounds: 2, ...extra };
      const higher = { ...base, repo: 'owner/repo', rounds: 5, ...extra };
      const orders = [
        [['Owner/Repo#12', lower], ['owner/repo#12', higher]],
        [['owner/repo#12', higher], ['Owner/Repo#12', lower]],
      ];
      for (const entries of orders) {
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: Object.fromEntries(entries) }));
        expect(readFleetState(stateDir).prs['owner/repo#12']).toMatchObject({ rounds: 5 });
      }
    }
  });

  it('preserves an orphaned pending escalation when recorder recovery fails', () => {
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    const state = readFleetState(stateDir);
    state.prs['o/r#12'] = {
      ...state.prs['o/r#12'],
      rounds: 8,
      escalationPending: true,
      escalationOwnerPid: 2_147_483_647,
      escalationPendingAt: new Date(at).toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    const failing: GhRunner = (args) => (args[0] === 'pr' && args[1] === 'view'
      ? { status: 1, stdout: '', stderr: 'transient view failure' }
      : fake.runner(args));

    expect(() => record(failing, 9, 'progress', at + 1000)).toThrow(/transient view failure/);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({
      needsHumanAt: null,
      escalationPending: true,
      escalationPendingAt: new Date(at).toISOString(),
    });

    record(fake.runner, 10, 'progress', at + 2000);
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry.needsHumanAt).toBe(new Date(at).toISOString());
    expect(entry.escalationPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('claims recovery ownership so overlapping recoveries post one notification', () => {
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    const state = readFleetState(stateDir);
    state.prs['o/r#12'] = {
      ...state.prs['o/r#12'],
      rounds: 8,
      escalationPending: true,
      escalationOwnerPid: 2_147_483_647,
      escalationPendingAt: new Date(at).toISOString(),
    };
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    let nested = false;
    const gh: GhRunner = (args) => {
      if (!nested && args[0] === 'pr' && args[1] === 'comment') {
        nested = true;
        recordFleetRound(ctxWith(fake.runner, at + 500), { repo: 'o/r', pr: 12, round: 9, verdict: 'progress' });
      }
      return fake.runner(args);
    };

    recordFleetRound(ctxWith(gh, at + 1000), { repo: 'o/r', pr: 12, round: 10, verdict: 'progress' });

    expect(nested).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
  });

  it('keeps a rearm repair claim when an initial takeover edit fails after a concurrent escalation', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const arm = new Date(at).toISOString();
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#12': {
        repo: 'o/r', pr: 12, rounds: 0, lastRound: 0, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: arm, needsHumanAt: null, releasedAt: null, rearmPending: true,
      },
    } }));
    const fake = fakeGh(() => at + 3000);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL]));
    let stage: 'initialRemove' | 'takeoverAdd' | 'done' = 'initialRemove';
    const gh: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addTakeover = isEdit && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL);
      const removeNeeds = isEdit && args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (stage === 'initialRemove' && removeNeeds) {
        stage = 'takeoverAdd';
        const state = readFleetState(stateDir);
        state.prs['o/r#12'] = {
          ...state.prs['o/r#12'], rearmPending: false, rounds: 1, lastRound: 1,
          needsHumanAt: new Date(at + 1500).toISOString(),
        };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
        fake.labels.get(12)?.add(FLEET_NEEDS_HUMAN_LABEL);
      } else if (stage === 'takeoverAdd' && addTakeover) {
        stage = 'done';
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return fake.runner(args);
    };

    expect(() => record(gh, 1, 'progress', at + 1000)).toThrow(/502/);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({
      takeover: true, rearmPending: true,
    });
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);

    record(fake.runner, 1, 'progress', at + 2000);
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('revalidates a fresh escalation after superseded-restoration cleanup removal', () => {
    const at = Date.now();
    const fake = fakeGh(() => at + 4000);
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    let stage: 'idle' | 'cleanupRemove' | 'restorationAdd' | 'secondRemove' | 'done' = 'idle';
    const gh: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addNeeds = isEdit && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      const removeNeeds = isEdit && args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (stage === 'idle' && addNeeds) {
        stage = 'cleanupRemove';
        rearmFleetPr(ctxWith(fake.runner, at + 500), 'o/r', 12);
      } else if (stage === 'cleanupRemove' && removeNeeds) {
        stage = 'restorationAdd';
        recordFleetRound(
          { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 2000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      } else if (stage === 'restorationAdd' && addNeeds) {
        stage = 'secondRemove';
        rearmFleetPr(ctxWith(fake.runner, at + 2500), 'o/r', 12);
      } else if (stage === 'secondRemove' && removeNeeds) {
        stage = 'done';
        recordFleetRound(
          { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 3000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      }
      return fake.runner(args);
    };

    record(gh, 8, 'progress', at + 1000);

    expect(stage).toBe('done');
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('persists an enrollment repair when a concurrent release lands during the first label edit', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const fake = fakeGh();
    let raced = false;
    let failCleanup = true;
    const gh: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addTakeover = isEdit && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL);
      const removeTakeover = isEdit && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (!raced && addTakeover) {
        raced = true;
        const state = registry();
        state.prs['o/r#12'] = {
          repo: 'o/r', pr: 12, rounds: 1, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
          takeover: false, armedAt: new Date(at - 1000).toISOString(),
          needsHumanAt: new Date(at).toISOString(), releasedAt: new Date(at).toISOString(),
        };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
        fake.labels.set(12, new Set([FLEET_NEEDS_HUMAN_LABEL]));
      } else if (failCleanup && removeTakeover) {
        failCleanup = false;
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return fake.runner(args);
    };

    expect(() => record(gh, 1, 'progress', at)).toThrow(/502/);
    expect(raced).toBe(true);
    expect(registry().prs['o/r#12']).toMatchObject({ takeover: false, rearmPending: true });
    expect([...(fake.labels.get(12) ?? [])].sort()).toEqual([FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL].sort());

    record(fake.runner, 1, 'progress', at + 1000);
    expect(registry().prs['o/r#12'].takeover).toBe(false);
    expect(registry().prs['o/r#12'].rearmPending).toBeUndefined();
    expect([...(fake.labels.get(12) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('retains a repair after removeStaleNeedsHumanLabel loop exhaustion and recovers', () => {
    const at = Date.now();
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    let stage: 'idle' | 'failInitial' | 'exhaust' | 'done' = 'idle';
    let exhaustEdits = 0;
    const gh: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addNeeds = isEdit && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      const removeNeeds = isEdit && args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (stage === 'idle' && addNeeds) {
        stage = 'failInitial';
        rearmFleetPr(ctxWith(fake.runner, at + 500), 'o/r', 12);
      } else if (stage === 'failInitial' && removeNeeds) {
        stage = 'exhaust';
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      } else if (stage === 'exhaust' && (addNeeds || removeNeeds)) {
        exhaustEdits++;
        if (exhaustEdits >= 5) stage = 'done';
        const state = registry();
        const active = exhaustEdits % 2 === 1;
        state.prs['o/r#12'] = {
          ...state.prs['o/r#12'],
          needsHumanAt: active ? new Date(at + 5000 + exhaustEdits).toISOString() : null,
        };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
      }
      return fake.runner(args);
    };

    expect(() => record(gh, 8, 'progress', at + 1000)).toThrow(/did not converge/);
    expect(stage).toBe('done');
    expect(exhaustEdits).toBe(5);
    expect(registry().prs['o/r#12'].needsHumanAt).not.toBeNull();
    expect(registry().prs['o/r#12'].rearmPending).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);

    record(fake.runner, 1, 'progress', at + 6000);
    expect(registry().prs['o/r#12'].rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('keys handoff comment deduplication to the originating arm', () => {
    const at = Date.now();
    const fake = fakeGh(() => at + 1000);
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    let rearmed = false;
    const gh: GhRunner = (args) => {
      if (!rearmed && args[0] === 'pr' && args[1] === 'comment') {
        rearmed = true;
        rearmFleetPr(ctxWith(fake.runner, at + 500), 'o/r', 12);
      }
      return fake.runner(args);
    };

    const oldArm = readFleetState(stateDir).prs['o/r#12'].armToken;
    expect(oldArm).toBeDefined();
    record(gh, 8, 'progress', at);
    expect(rearmed).toBe(true);

    recordFleetRound(
      { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 10 * 24 * 60 * 60 * 1000, enabled: true },
      { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
    );

    const comments = (fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER));
    expect(comments).toHaveLength(2);
    expect(comments[0].body).toContain(`arm=${oldArm}`);
    const newArm = readFleetState(stateDir).prs['o/r#12'].armToken;
    expect(newArm).not.toBe(oldArm);
    expect(comments[1].body).toContain(`arm=${newArm}`);
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
  });

  it('reclaims an escalation claim after rollback times out in the same caller', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#12': {
        repo: 'o/r', pr: 12, rounds: 0, lastRound: 0, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(at).toISOString(), armToken: 'arm-1',
        needsHumanAt: null, releasedAt: null,
      },
    } }));
    const fake = fakeGh();
    const path = join(stateDir, 'pr-fleet.json');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    const failing: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        held = acquireFileLockSync(lockPathFor(path));
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return fake.runner(args);
    };
    const ctx = { stateDir, gh: failing, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at, enabled: true, stateLockTimeoutMs: 50 };

    try {
      expect(() => recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' }))
        .toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(held!);
    }
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ escalationPending: true, escalationOwnerPid: process.pid });

    recordFleetRound({ ...ctx, gh: fake.runner, now: at + 1000 }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry.escalationPending).toBeUndefined();
    expect(entry.needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
  });

  it('persists enrollment intent before adding the first takeover label', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const fake = fakeGh();
    const path = join(stateDir, 'pr-fleet.json');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    let locked = false;
    const gh: GhRunner = (args) => {
      const result = fake.runner(args);
      if (!locked && args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL)) {
        locked = true;
        held = acquireFileLockSync(lockPathFor(path));
      }
      return result;
    };
    const ctx = { stateDir, gh, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at, enabled: true, stateLockTimeoutMs: 50 };

    try {
      expect(() => recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' }))
        .toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(held!);
    }
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ takeover: true, rearmPending: true, rounds: 0 });
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);

    recordFleetRound({ ...ctx, gh: fake.runner, now: at + 1000 }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry.rearmPending).toBeUndefined();
    expect(entry.needsHumanAt).not.toBeNull();
  });

  it('cleans up failed escalation lease setup in both claim paths and recovers', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const leaseDir = join(stateDir, '.pr-fleet-escalation-lease-setup-fail.lease');
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#12': {
        repo: 'o/r', pr: 12, rounds: 0, lastRound: 0, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(at).toISOString(), armToken: 'arm-setup',
        needsHumanAt: null, releasedAt: null,
      },
    } }));
    mkdirSync(leaseDir);
    cryptoMock.forcedUUID = 'lease-setup-fail';
    try {
      const fake = fakeGh();
      const ctx = { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at, enabled: true };
      expect(() => recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' })).toThrow();
      expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ escalationPending: true, escalationOwnerToken: 'lease-setup-fail' });
      expect(existsSync(leaseDir)).toBe(true);
      rmSync(leaseDir, { recursive: true, force: true });
      cryptoMock.forcedUUID = undefined;

      recordFleetRound({ ...ctx, now: at + 1000 }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
      expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
      expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);

      const recoverState = readFleetState(stateDir);
      recoverState.prs['o/r#12'] = {
        ...recoverState.prs['o/r#12'],
        needsHumanAt: null,
        escalationPending: true,
        escalationOwnerPid: 2_147_483_647,
        escalationOwnerToken: 'dead-owner',
        escalationPendingAt: new Date(at + 2000).toISOString(),
      };
      writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(recoverState));
      mkdirSync(leaseDir);
      cryptoMock.forcedUUID = 'lease-setup-fail';
      expect(() => recordFleetRound(
        { ...ctx, now: at + 2000 }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
      )).toThrow();
      expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ escalationPending: true, escalationOwnerToken: 'lease-setup-fail' });
      rmSync(leaseDir, { recursive: true, force: true });
      cryptoMock.forcedUUID = undefined;

      recordFleetRound({ ...ctx, now: at + 3000 }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
      expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
      expect(readFleetState(stateDir).prs['o/r#12'].escalationPending).toBeUndefined();
    } finally {
      cryptoMock.forcedUUID = undefined;
      rmSync(leaseDir, { recursive: true, force: true });
    }
  });

  it('preserves a newer repair created while first enrollment finishes', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const fake = fakeGh();
    let raced = false;
    const gh: GhRunner = (args) => {
      const addTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      if (!raced && addTakeover) {
        raced = true;
        const state = readFleetState(stateDir);
        const entry = state.prs['o/r#12'];
        state.prs['o/r#12'] = {
          ...entry,
          rounds: 3,
          consecutiveFailures: 3,
          rearmPending: true,
        };
        delete state.prs['o/r#12'].enrollmentPendingToken;
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
        fake.labels.set(12, new Set([FLEET_NEEDS_HUMAN_LABEL]));
      }
      return fake.runner(args);
    };
    const ctx = { stateDir, gh, settings: { maxRounds: 8, autoReleaseDays: 3 }, now: at, enabled: true };

    const entry = recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });

    expect(raced).toBe(true);
    expect(entry.rearmPending).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);

    recordFleetRound({ ...ctx, gh: fake.runner, now: at + 1000 }, { repo: 'o/r', pr: 12, round: 4, verdict: 'progress' });
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('revalidates enrollment ownership inside the clearing transaction', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const fake = fakeGh();
    const path = join(stateDir, 'pr-fleet.json');
    let locks = 0;
    lockMock.beforeLock = () => {
      locks++;
      if (locks === 2) {
        const state = readFleetState(stateDir);
        state.prs['o/r#12'] = {
          ...state.prs['o/r#12'], rounds: 3, consecutiveFailures: 3, rearmPending: true,
        };
        delete state.prs['o/r#12'].enrollmentPendingToken;
        writeFileSync(path, JSON.stringify(state));
        fake.labels.set(12, new Set([FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL]));
      }
    };
    const ctx = { stateDir, gh: fake.runner, settings: { maxRounds: 8, autoReleaseDays: 3 }, now: at, enabled: true };
    try {
      recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    } finally {
      lockMock.beforeLock = undefined;
    }

    expect(locks).toBeGreaterThanOrEqual(2);
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBe(true);
    recordFleetRound({ ...ctx, gh: fake.runner, now: at + 1000 }, { repo: 'o/r', pr: 12, round: 4, verdict: 'progress' });
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
  });

  it('gives every rearm a distinct generation when ctx.now is reused', () => {
    const at = Date.now();
    const fake = fakeGh();
    const settings = { maxRounds: 1, autoReleaseDays: 3 };
    const ctx = { stateDir, gh: fake.runner, settings, now: at, enabled: true };

    recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    const firstArm = readFleetState(stateDir).prs['o/r#12'].armToken;
    rearmFleetPr(ctx, 'o/r', 12);
    const secondArm = readFleetState(stateDir).prs['o/r#12'].armToken;
    expect(secondArm).not.toBe(firstArm);
    recordFleetRound(ctx, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });

    const comments = (fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER));
    expect(comments).toHaveLength(2);
    expect(comments[0].body).toContain(`arm=${firstArm}`);
    expect(comments[1].body).toContain(`arm=${secondArm}`);
  });

  it('converges after rearm during stale-cleanup restoration and a failed compensating removal', () => {
    const at = Date.now();
    const fake = fakeGh(() => at + 3000);
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    let stage:
      | 'idle'
      | 'cleanupRemove'
      | 'restorationAdd'
      | 'failCompensating'
      | 'failCatch'
      | 'done' = 'idle';
    const gh: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addNeeds = isEdit && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      const removeNeeds = isEdit && args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (stage === 'idle' && addNeeds) {
        stage = 'cleanupRemove';
        rearmFleetPr(ctxWith(fake.runner, at + 500), 'o/r', 12);
      } else if (stage === 'cleanupRemove' && removeNeeds) {
        stage = 'restorationAdd';
        recordFleetRound(
          { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 2000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      } else if (stage === 'restorationAdd' && addNeeds) {
        stage = 'failCompensating';
        rearmFleetPr(ctxWith(fake.runner, at + 2500), 'o/r', 12);
      } else if (stage === 'failCompensating' && removeNeeds) {
        stage = 'failCatch';
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      } else if (stage === 'failCatch' && removeNeeds) {
        stage = 'done';
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return fake.runner(args);
    };

    expect(() => record(gh, 8, 'progress', at + 1000)).toThrow(/502/);
    expect(stage).toBe('done');
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);

    record(fake.runner, 1, 'progress', at + 3000);
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('restores a fresh escalation label removed by stale cleanup', () => {
    const at = Date.now();
    const fake = fakeGh(() => at + 3000);
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    let rearmed = false;
    let stage: 'idle' | 'cleanupRemove' | 'done' = 'idle';
    const gh: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addNeeds = isEdit && args.includes('--add-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      const removeNeeds = isEdit && args.includes('--remove-label') && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (!rearmed && addNeeds) {
        rearmed = true;
        rearmFleetPr(ctxWith(fake.runner, at + 500), 'o/r', 12);
        stage = 'cleanupRemove';
      } else if (stage === 'cleanupRemove' && removeNeeds) {
        stage = 'done';
        recordFleetRound(
          { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 2000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      }
      return fake.runner(args);
    };

    record(gh, 8, 'progress', at + 1000);

    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry.needsHumanAt).not.toBeNull();
    expect(entry.escalationPending).toBeUndefined();
    expect(entry.rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('persists cleanup intent when a rearm supersedes an escalation and cleanup fails', () => {
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    let rearmed = false;
    const gh: GhRunner = (args) => {
      const addNeeds = args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      const removeNeeds = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (!rearmed && addNeeds) {
        rearmed = true;
        rearmFleetPr(ctxWith(fake.runner, at + 500), 'o/r', 12);
      }
      if (rearmed && removeNeeds) return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      return fake.runner(args);
    };

    expect(() => record(gh, 8, 'progress', at + 1000)).toThrow(/502/);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({
      rounds: 0, takeover: true, needsHumanAt: null, rearmPending: true,
    });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);

    record(fake.runner, 1, 'progress', at + 2000);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
  });

  it('keeps a recovery intent when escalation rollback label removal fails', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    let viewFailed = false;
    const failing: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        viewFailed = true;
        return { status: 1, stdout: '', stderr: 'transient view failure' };
      }
      if (viewFailed && args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return fake.runner(args);
    };

    expect(() => record(failing, 8, 'progress')).toThrow(/502/);
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry).toMatchObject({ rounds: 8, needsHumanAt: null, rearmPending: true });
    expect(entry.escalationPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('undoes the stop label when escalation fails after adding it', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    const failing: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return { status: 1, stdout: '', stderr: 'transient view failure' };
      }
      return fake.runner(args);
    };

    expect(() => record(failing, 8, 'progress')).toThrow(/transient view failure/);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 8, needsHumanAt: null });

    record(fake.runner, 9, 'progress');
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('claims an escalation once when two round records overlap', () => {
    const fake = fakeGh();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress');
    let nested = false;
    const gh: GhRunner = (args) => {
      const result = fake.runner(args);
      // Round 9 starts while round 8 has already looked up whether a marker comment exists.
      if (!nested && args[0] === 'pr' && args[1] === 'view' && args.includes('comments')) {
        nested = true;
        record(fake.runner, 9, 'progress');
      }
      return result;
    };
    record(gh, 8, 'progress');

    expect((fake.comments.get(12) ?? []).filter((c) => c.body.includes(NEEDS_HUMAN_MARKER))).toHaveLength(1);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 9, needsHumanAt: expect.any(String) });
  });

  it('does not commit a stale escalation when the PR is rearmed during the label edit', () => {
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) record(fake.runner, round, 'progress', at);
    let rearmed = false;
    const gh: GhRunner = (args) => {
      const result = fake.runner(args);
      if (!rearmed && args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        rearmed = true;
        rearmFleetPr(ctxWith(fake.runner, at + 1000), 'o/r', 12);
      }
      return result;
    };
    recordFleetRound(ctxWith(gh, at), { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' });

    expect(rearmed).toBe(true);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ rounds: 0, takeover: true, needsHumanAt: null });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));

    // The rearmed PR can still escalate again once it really stops.
    for (let round = 1; round <= 8; round++) {
      recordFleetRound(ctxWith(fake.runner, at + 2000 + round), { repo: 'o/r', pr: 12, round, verdict: 'progress' });
    }
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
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

  it('refuses a registry entry missing required fields', () => {
    const fake = fakeGh();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#12': {
        repo: 'o/r', pr: 12, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date().toISOString(), needsHumanAt: null, releasedAt: null,
      },
    } }));

    expect(() => readFleetState(stateDir)).toThrow(FleetError);
    expect(() => record(fake.runner, 1, 'progress')).toThrow(FleetError);
    expect(fake.calls).toEqual([]);
  });

  it('rejects an array-valued registry instead of writing rounds into it', () => {
    const fake = fakeGh();
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, 'pr-fleet.json');
    writeFileSync(path, JSON.stringify({ version: 1, prs: [] }));
    expect(() => readFleetState(stateDir)).toThrow(FleetError);
    expect(() => record(fake.runner, 1, 'progress')).toThrow(FleetError);
    expect(fake.calls).toEqual([]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, prs: [] });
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

  it('finds and rearms a repo recorded with different casing', () => {
    const fake = fakeGh();
    const at = Date.now();
    recordFleetRound(ctxWith(fake.runner, at), { repo: 'Owner/Repo', pr: 12, round: 1, verdict: 'progress' });

    const entry = rearmFleetPr(ctxWith(fake.runner, at + 1000), 'owner/repo', 12);

    expect(entry).toMatchObject({ repo: 'Owner/Repo', pr: 12, rounds: 0, takeover: true });
    expect(readFleetState(stateDir).prs['owner/repo#12']).toBeDefined();
  });

  it('refuses a PR with no fleet record', () => {
    expect(() => rearmFleetPr(ctxWith(fakeGh().runner), 'o/r', 99)).toThrow(/no fleet record for o\/r#99/);
  });

  it('does not let an overlapping round re-add needs-human between rearm label edits', () => {
    const fake = fakeGh();
    const at = Date.now();
    for (let round = 1; round <= 7; round++) {
      recordFleetRound(ctxWith(fake.runner, at), { repo: 'o/r', pr: 12, round, verdict: 'progress' });
    }
    let nested = false;
    const gh: GhRunner = (args) => {
      const result = fake.runner(args);
      if (!nested && args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        nested = true;
        // A round 8 record finishes while rearm is removing the stop label.
        recordFleetRound(ctxWith(fake.runner, at + 500), { repo: 'o/r', pr: 12, round: 8, verdict: 'progress' });
      }
      return result;
    };
    rearmFleetPr(ctxWith(gh, at + 1000), 'o/r', 12);

    expect(nested).toBe(true);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry).toMatchObject({ takeover: true, needsHumanAt: null });
    expect(entry.rearmPending).toBeUndefined();
  });

  it('restores a fresh stop label when an older rearm removal finishes late', () => {
    const fake = fakeGh();
    const settings = { maxRounds: 1, autoReleaseDays: 3 };
    const at = Date.now();
    recordFleetRound({ stateDir, gh: fake.runner, settings, now: at, enabled: true }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    let raced = false;
    const slowRemoval: GhRunner = (args) => {
      if (!raced && args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        raced = true;
        // A second recorder reconciles the pending rearm and completes a fresh escalation before this removal lands.
        recordFleetRound(
          { stateDir, gh: fake.runner, settings, now: at + 1000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      }
      return fake.runner(args);
    };

    rearmFleetPr({ stateDir, gh: slowRemoval, settings, now: at + 2000, enabled: true }, 'o/r', 12);

    expect(raced).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
  });

  it('persists rearm intent when restoring the stop label fails', () => {
    const fake = fakeGh();
    const settings = { maxRounds: 1, autoReleaseDays: 3 };
    const at = Date.now();
    recordFleetRound({ stateDir, gh: fake.runner, settings, now: at, enabled: true }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    let firstRace = false;
    const runner: GhRunner = (args) => {
      const isRemoval = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      const isRestoreAdd = args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (!firstRace && isRemoval) {
        firstRace = true;
        recordFleetRound(
          { stateDir, gh: fake.runner, settings, now: at + 1000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      }
      if (isRestoreAdd) return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      return fake.runner(args);
    };

    expect(() => rearmFleetPr({ stateDir, gh: runner, settings, now: at + 2000, enabled: true }, 'o/r', 12)).toThrow(/502/);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ needsHumanAt: expect.any(String), rearmPending: true });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);

    recordFleetRound({ stateDir, gh: fake.runner, settings, now: at + 3000, enabled: true }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry.needsHumanAt).not.toBeNull();
    expect(entry.rearmPending).toBeUndefined();
  });

  it('revalidates the arm after restoring a stop label when a second rearm lands', () => {
    const fake = fakeGh();
    const settings = { maxRounds: 1, autoReleaseDays: 3 };
    const at = Date.now();
    recordFleetRound({ stateDir, gh: fake.runner, settings, now: at, enabled: true }, { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    let firstRace = false;
    let secondRace = false;
    const runner: GhRunner = (args) => {
      const isRemoval = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      const isRestoreAdd = args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (!firstRace && isRemoval) {
        firstRace = true;
        recordFleetRound(
          { stateDir, gh: fake.runner, settings, now: at + 1000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
      }
      if (!secondRace && isRestoreAdd) {
        secondRace = true;
        rearmFleetPr({ stateDir, gh: runner, settings, now: at + 3000, enabled: true }, 'o/r', 12);
      }
      return fake.runner(args);
    };

    rearmFleetPr({ stateDir, gh: runner, settings, now: at + 2000, enabled: true }, 'o/r', 12);

    expect(firstRace).toBe(true);
    expect(secondRace).toBe(true);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry).toMatchObject({ rounds: 0, takeover: true, needsHumanAt: null });
    expect(entry.rearmPending).toBeUndefined();
  });

  it('recovers a failed takeover-label edit on the next round', () => {
    const fake = fakeGh();
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#12': {
        repo: 'o/r', pr: 12, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: false, armedAt: new Date(at - 10 * 24 * 3600_000).toISOString(),
        needsHumanAt: new Date(at - 4 * 24 * 3600_000).toISOString(), releasedAt: new Date(at - 1000).toISOString(),
      },
    } }));
    fake.labels.set(12, new Set([FLEET_NEEDS_HUMAN_LABEL]));
    let failOnce = true;
    const failing: GhRunner = (args) => {
      if (failOnce && args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL)) {
        failOnce = false;
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return fake.runner(args);
    };

    expect(() => rearmFleetPr(ctxWith(failing, at), 'o/r', 12)).toThrow(/502/);
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ takeover: true, needsHumanAt: null, rounds: 0, rearmPending: true });
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);

    recordFleetRound(ctxWith(fake.runner, at + 1000), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    const entry = readFleetState(stateDir).prs['o/r#12'];
    expect(entry).toMatchObject({ rounds: 1, takeover: true });
    expect(entry.rearmPending).toBeUndefined();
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

  function listRunner(prs: FakePrForGraphql[], seen: string[][] = []): GhRunner {
    const graphql = fakeFleetGraphql(prs);
    return (args) => {
      seen.push(args);
      if (args[0] === 'api' && args[1] === 'graphql') return graphql(args);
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

  it('paginates past 200 PRs under takeover', () => {
    const prs = Array.from({ length: 205 }, (_, index) => pr(index + 1));
    const seen: string[][] = [];
    const rows = listFleetPrs(ctxWith(listRunner(prs, seen)), 'o/r');
    expect(rows.map((row) => row.pr)).toEqual(prs.map((item) => item.number));
    expect(seen.filter((args) => args[0] === 'api' && args[1] === 'graphql')).toHaveLength(3);
  });

  it('fails listing on GraphQL errors instead of returning a partial fleet', () => {
    const runner: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ errors: [{ message: 'rate limited' }] }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(runner), 'o/r')).toThrow(/rate limited/);
  });

  it('fails listing when the GraphQL connection is missing', () => {
    const runner: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ data: {} }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(runner), 'o/r')).toThrow(/cannot parse gh output for pr list o\/r/);
  });

  it('rejects missing or repeated pagination cursors', () => {
    const missing: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ data: { repository: { pullRequests: {
        pageInfo: { hasNextPage: true, endCursor: null }, nodes: [],
      } } } }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(missing), 'o/r')).toThrow(/pagination made no progress/);

    const repeated: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ data: { repository: { pullRequests: {
        pageInfo: { hasNextPage: true, endCursor: 'same' }, nodes: [],
      } } } }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(repeated), 'o/r')).toThrow(/pagination made no progress/);
  });

  it('classifies a failing check past the first 100 contexts from the rollup state', () => {
    writeRegistry({ 'o/r#9': { lastVerdict: 'progress' } });
    const contexts = Array.from({ length: 101 }, (_, index) => ({ conclusion: index === 100 ? 'FAILURE' : 'SUCCESS', state: '' }));
    const rows = listFleetPrs(ctxWith(listRunner([
      pr(9, { statusCheckRollup: contexts, statusCheckRollupState: 'FAILURE' }),
    ])), 'o/r');

    expect(rows.map((row) => [row.pr, row.state])).toEqual([[9, 'ci-red']]);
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
    const graphql = fakeFleetGraphql([...listed].map(([number, names]) => ({
      number,
      title: `PR ${number}`,
      labels: names.map((name) => ({ name })),
    })));
    return (args) => {
      log.push(args);
      const [cmd, sub] = args;
      const pr = Number(args[2]);
      if (cmd === 'api' && sub === 'graphql') return graphql(args);
      if (cmd === 'pr' && sub === 'view') {
        return ok(JSON.stringify({ labels: [...(live.get(pr) ?? new Set<string>())].map((name) => ({ name })) }));
      }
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

  function run(listed: Map<number, string[]>, live: Map<number, Set<string>>) {
    const log: string[][] = [];
    const ctx: FleetContext = { stateDir, gh: sweepRunner(listed, live, log), settings: SETTINGS, now: NOW, enabled: true };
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
    expect(readFleetState(stateDir).prs['o/r#51'].takeover).toBe(true);
  });

  it('skips a PR whose gh call fails and still releases the PR after it', () => {
    writeStopped({ 61: 5, 62: 4 });
    const listed = new Map([[61, BOTH], [62, BOTH]]);
    const live = new Map([[61, new Set(BOTH)], [62, new Set(BOTH)]]);
    const base = sweepRunner(listed, live, []);
    const runner: GhRunner = (args) => (args[0] === 'pr' && args[1] === 'view' && args[2] === '61'
      ? { status: 1, stdout: '', stderr: 'Could not resolve to a PullRequest' }
      : base(args));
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

  function writePendingEscalation(pr: number, pendingDaysAgo: number): void {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      [`o/r#${pr}`]: {
        repo: 'o/r', pr, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(), needsHumanAt: null, releasedAt: null,
        escalationPending: true, escalationOwnerPid: 2_147_483_647,
        escalationPendingAt: new Date(NOW - pendingDaysAgo * DAY).toISOString(),
      },
    } }));
  }

  function writePendingRearm(pr: number): void {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      [`o/r#${pr}`]: {
        repo: 'o/r', pr, rounds: 0, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW).toISOString(), needsHumanAt: null, releasedAt: null, rearmPending: true,
      },
    } }));
  }

  it('recovers a pending rearm for an auto-released PR even when both labels are gone', () => {
    const at = NOW + 1000;
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#99': {
        repo: 'o/r', pr: 99, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: false, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: new Date(NOW - DAY).toISOString(),
      },
    } }));
    const live = new Map([[99, new Set([FLEET_NEEDS_HUMAN_LABEL])]]);
    const base = sweepRunner(new Map(), live, []);
    const failing: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL)) {
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return base(args);
    };

    expect(() => rearmFleetPr(
      { stateDir, gh: failing, settings: SETTINGS, now: at, enabled: true }, 'o/r', 99,
    )).toThrow(/502/);
    expect(readFleetState(stateDir).prs['o/r#99']).toMatchObject({ takeover: true, needsHumanAt: null, rearmPending: true });
    expect(live.get(99)?.size).toBe(0);

    const outcomes = sweepFleetPrs({ stateDir, gh: base, settings: SETTINGS, now: NOW + 2000, enabled: true }, 'o/r');
    expect(outcomes).toEqual([]);
    expect([...(live.get(99) ?? [])]).toEqual([FLEET_TAKEOVER_LABEL]);
    expect(readFleetState(stateDir).prs['o/r#99'].rearmPending).toBeUndefined();
  });

  it('honors a newer release committed before stale-sweep compensation', () => {
    mkdirSync(stateDir, { recursive: true });
    const oldArm = new Date(NOW - 30 * DAY).toISOString();
    const oldNeeds = new Date(NOW - 4 * DAY).toISOString();
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#94': {
        repo: 'o/r', pr: 94, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: oldArm, needsHumanAt: oldNeeds, releasedAt: null,
      },
    } }));
    const live = new Map([[94, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[94, BOTH]]), live, []);
    let raced = false;
    const runner: GhRunner = (args) => {
      const removeTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      if (!raced && removeTakeover) {
        raced = true;
        const state = readFleetState(stateDir);
        state.prs['o/r#94'] = {
          ...state.prs['o/r#94'], takeover: false, releasedAt: new Date(NOW).toISOString(),
          armedAt: new Date(NOW + 1000).toISOString(), needsHumanAt: new Date(NOW + 500).toISOString(),
        };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(raced).toBe(true);
    expect(outcomes).toEqual([expect.objectContaining({ pr: 94, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#94'].takeover).toBe(false);
    expect(readFleetState(stateDir).prs['o/r#94'].rearmPending).toBeUndefined();
    expect([...(live.get(94) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('removes a takeover restored by stale-sweep compensation if a release lands during the edit', () => {
    mkdirSync(stateDir, { recursive: true });
    const oldArm = new Date(NOW - 30 * DAY).toISOString();
    const oldNeeds = new Date(NOW - 4 * DAY).toISOString();
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#95': {
        repo: 'o/r', pr: 95, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: oldArm, needsHumanAt: oldNeeds, releasedAt: null,
      },
    } }));
    const live = new Map([[95, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[95, BOTH]]), live, []);
    let stage: 'idle' | 'remove' | 'add' | 'done' = 'idle';
    const rewrite = (patch: Record<string, unknown>) => {
      const state = readFleetState(stateDir);
      state.prs['o/r#95'] = { ...state.prs['o/r#95'], ...patch } as FleetState['prs'][string];
      writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    };
    const runner: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addTakeover = isEdit && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL);
      const removeTakeover = isEdit && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (stage === 'idle' && removeTakeover) {
        stage = 'remove';
        rewrite({
          armedAt: new Date(NOW + 1000).toISOString(), needsHumanAt: new Date(NOW + 500).toISOString(),
          takeover: true, releasedAt: null,
        });
      } else if (stage === 'remove' && addTakeover) {
        stage = 'add';
        rewrite({ takeover: false, releasedAt: new Date(NOW + 2000).toISOString() });
      } else if (stage === 'add' && removeTakeover) {
        stage = 'done';
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(stage).toBe('done');
    expect(outcomes).toEqual([expect.objectContaining({ pr: 95, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#95'].takeover).toBe(false);
    expect(readFleetState(stateDir).prs['o/r#95'].rearmPending).toBeUndefined();
    expect([...(live.get(95) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('persists release intent before removal so a racing rearm survives a final write timeout', () => {
    writeStopped({ 91: 4 });
    const live = new Map([[91, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[91, BOTH]]), live, []);
    const healthy = sweepRunner(new Map(), live, []);
    const path = join(stateDir, 'pr-fleet.json');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    let raced = false;
    const runner: GhRunner = (args) => {
      const removeTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      if (!raced && removeTakeover) {
        raced = true;
        rearmFleetPr({ stateDir, gh: base, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r', 91);
        held = acquireFileLockSync(lockPathFor(path));
      }
      return base(args);
    };

    try {
      expect(() => sweepFleetPrs(
        { stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true, stateLockTimeoutMs: 50 }, 'o/r',
      )).toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(held!);
    }
    expect(raced).toBe(true);
    expect(readFleetState(stateDir).prs['o/r#91']).toMatchObject({ takeover: true, releasePending: true });
    expect(live.get(91)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);

    sweepFleetPrs({ stateDir, gh: healthy, settings: SETTINGS, now: NOW + 5000, enabled: true }, 'o/r');
    const recovered = readFleetState(stateDir).prs['o/r#91'];
    expect(recovered.takeover).toBe(true);
    expect(recovered.releasePending).toBeUndefined();
    expect(recovered.rearmPending).toBeUndefined();
    expect(live.get(91)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('reclaims a release claim whose lease owner exited and restores takeover', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#89': {
        repo: 'o/r', pr: 89, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW + 1000).toISOString(), armToken: 'arm-released',
        needsHumanAt: null, releasedAt: null, releasePending: true, releasePendingToken: 'dead-sweep',
      },
    } }));
    writeFileSync(join(stateDir, '.pr-fleet-release-dead-sweep.lease'), '2147483647\n0\n');
    const live = new Map([[89, new Set<string>()]]);
    const healthy = sweepRunner(new Map(), live, []);

    sweepFleetPrs({ stateDir, gh: healthy, settings: SETTINGS, now: NOW + 2000, enabled: true }, 'o/r');

    const recovered = readFleetState(stateDir).prs['o/r#89'];
    expect(recovered.takeover).toBe(true);
    expect(recovered.releasePending).toBeUndefined();
    expect(recovered.releasePendingToken).toBeUndefined();
    expect(live.get(89)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('leaves a reclaimable release claim when release-lease initialization fails', () => {
    writeStopped({ 86: 4 });
    const live = new Map([[86, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[86, BOTH]]), live, []);
    const healthy = sweepRunner(new Map(), live, []);
    const leaseDir = join(stateDir, '.pr-fleet-release-release-setup-fail.lease');
    mkdirSync(leaseDir, { recursive: true });
    cryptoMock.forcedUUID = 'release-setup-fail';
    try {
      expect(() => sweepFleetPrs(
        { stateDir, gh: base, settings: SETTINGS, now: NOW, enabled: true }, 'o/r',
      )).toThrow();
      expect(readFleetState(stateDir).prs['o/r#86']).toMatchObject({
        takeover: true, releasePending: true, releasePendingToken: 'release-setup-fail',
      });
      expect(live.get(86)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
      expect(live.get(86)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    } finally {
      rmSync(leaseDir, { recursive: true, force: true });
      cryptoMock.forcedUUID = undefined;
    }

    sweepFleetPrs({ stateDir, gh: healthy, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r');
    const recovered = readFleetState(stateDir).prs['o/r#86'];
    expect(recovered.takeover).toBe(true);
    expect(recovered.releasePending).toBeUndefined();
    expect(recovered.releasePendingToken).toBeUndefined();
    expect(live.get(86)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('does not clear a newer repair token during release recovery', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#83': {
        repo: 'o/r', pr: 83, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW).toISOString(), armToken: 'arm-repair-token',
        needsHumanAt: null, releasedAt: null, releasePending: true, releasePendingToken: 'dead-release',
      },
    } }));
    const live = new Map([[83, new Set<string>()]]);
    const base = sweepRunner(new Map(), live, []);
    let raced = false;
    let failCleanup = false;
    const runner: GhRunner = (args) => {
      const addTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      const removeNeeds = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (!raced && addTakeover) {
        raced = true;
        const state = readFleetState(stateDir);
        const entry = state.prs['o/r#83'];
        delete entry.rearmPending;
        delete entry.rearmPendingToken;
        delete entry.enrollmentPendingToken;
        state.prs['o/r#83'] = { ...entry, rearmPending: true, rearmPendingToken: 'newer-repair' };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
        live.get(83)?.add(FLEET_NEEDS_HUMAN_LABEL);
        failCleanup = true;
      } else if (failCleanup && removeNeeds) {
        failCleanup = false;
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return base(args);
    };

    sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r');

    const entry = readFleetState(stateDir).prs['o/r#83'];
    expect(entry.releasePending).toBeUndefined();
    expect(entry.rearmPending).toBe(true);
    expect(entry.rearmPendingToken).toBe('newer-repair');

    const healthy = sweepRunner(new Map(), live, []);
    sweepFleetPrs({ stateDir, gh: healthy, settings: SETTINGS, now: NOW + 2000, enabled: true }, 'o/r');
    expect(readFleetState(stateDir).prs['o/r#83'].rearmPending).toBeUndefined();
    expect(live.get(83)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(live.get(83)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
  });

  it('removes a partial release lease when lease initialization fails', () => {
    writeStopped({ 82: 4 });
    const live = new Map([[82, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[82, BOTH]]), live, []);
    const healthy = sweepRunner(new Map(), live, []);
    cryptoMock.forcedUUID = 'release-partial-fail';
    fsMock.partialPath = '.pr-fleet-release-release-partial-fail.lease';
    try {
      expect(() => sweepFleetPrs(
        { stateDir, gh: base, settings: SETTINGS, now: NOW, enabled: true }, 'o/r',
      )).toThrow(/ENOSPC/);
    } finally {
      cryptoMock.forcedUUID = undefined;
      fsMock.partialPath = undefined;
    }
    expect(existsSync(join(stateDir, '.pr-fleet-release-release-partial-fail.lease'))).toBe(false);
    expect(readFleetState(stateDir).prs['o/r#82']).toMatchObject({
      takeover: true, releasePending: true, releasePendingToken: 'release-partial-fail',
    });
    expect(live.get(82)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);

    sweepFleetPrs({ stateDir, gh: healthy, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r');
    const recovered = readFleetState(stateDir).prs['o/r#82'];
    expect(recovered.releasePending).toBeUndefined();
    expect(recovered.releasePendingToken).toBeUndefined();
    expect(live.get(82)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('reclaims a same-PID release lease whose stored process start is stale', () => {
    if (process.platform !== 'linux') return;
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#87': {
        repo: 'o/r', pr: 87, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW + 1000).toISOString(), armToken: 'arm-reused-pid',
        needsHumanAt: null, releasedAt: null, releasePending: true, releasePendingToken: 'reused-pid-sweep',
      },
    } }));
    writeFileSync(join(stateDir, '.pr-fleet-release-reused-pid-sweep.lease'), `${process.pid}\n0\n`);
    const live = new Map([[87, new Set<string>()]]);
    const healthy = sweepRunner(new Map(), live, []);

    sweepFleetPrs({ stateDir, gh: healthy, settings: SETTINGS, now: NOW + 2000, enabled: true }, 'o/r');

    const recovered = readFleetState(stateDir).prs['o/r#87'];
    expect(recovered.releasePending).toBeUndefined();
    expect(recovered.releasePendingToken).toBeUndefined();
    expect(live.get(87)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('refuses to overwrite another active sweep release claim', () => {
    writeStopped({ 88: 4 });
    const live = new Map([[88, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[88, BOTH]]), live, []);
    let nested = false;
    let nestedOutcomes: ReturnType<typeof sweepFleetPrs> = [];
    const runner: GhRunner = (args) => {
      const removeTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      if (!nested && removeTakeover) {
        nested = true;
        nestedOutcomes = sweepFleetPrs({ stateDir, gh: base, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');
      }
      return base(args);
    };

    const outer = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(nested).toBe(true);
    expect(outer).toEqual([expect.objectContaining({ pr: 88, action: 'released' })]);
    expect(nestedOutcomes).toEqual([expect.objectContaining({
      pr: 88, action: 'skipped', reason: expect.stringContaining('another sweep is releasing'),
    })]);
    const entry = readFleetState(stateDir).prs['o/r#88'];
    expect(entry.takeover).toBe(false);
    expect(entry.releasePending).toBeUndefined();
    expect(entry.releasePendingToken).toBeUndefined();
    expect([...(live.get(88) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('keeps a release claim active across an intervening rearm and record', () => {
    writeStopped({ 90: 4 });
    const live = new Map([[90, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[90, BOTH]]), live, []);
    const healthy = sweepRunner(new Map(), live, []);
    const path = join(stateDir, 'pr-fleet.json');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    let raced = false;
    const runner: GhRunner = (args) => {
      const removeTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      if (!raced && removeTakeover) {
        raced = true;
        rearmFleetPr({ stateDir, gh: base, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r', 90);
        recordFleetRound(
          { stateDir, gh: base, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: NOW + 2000, enabled: true },
          { repo: 'o/r', pr: 90, round: 1, verdict: 'progress' },
        );
        held = acquireFileLockSync(lockPathFor(path));
      }
      return base(args);
    };

    try {
      expect(() => sweepFleetPrs(
        { stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true, stateLockTimeoutMs: 50 }, 'o/r',
      )).toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(held!);
    }
    const racedEntry = readFleetState(stateDir).prs['o/r#90'];
    expect(racedEntry).toMatchObject({ takeover: true, releasePending: true });
    expect(racedEntry.releasePendingToken).toBeDefined();
    expect(racedEntry.needsHumanAt).not.toBeNull();
    expect(live.get(90)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);
    expect(live.get(90)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);

    sweepFleetPrs({ stateDir, gh: healthy, settings: SETTINGS, now: NOW + 5000, enabled: true }, 'o/r');
    const recovered = readFleetState(stateDir).prs['o/r#90'];
    expect(recovered.takeover).toBe(true);
    expect(recovered.releasePending).toBeUndefined();
    expect(recovered.releasePendingToken).toBeUndefined();
    expect(recovered.rearmPending).toBeUndefined();
    expect(live.get(90)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(live.get(90)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });

  it('retains a repair after takeover-label loop exhaustion and recovers on a healthy sweep', () => {
    mkdirSync(stateDir, { recursive: true });
    const oldArm = new Date(NOW - 30 * DAY).toISOString();
    const oldNeeds = new Date(NOW - 4 * DAY).toISOString();
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#92': {
        repo: 'o/r', pr: 92, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: oldArm, needsHumanAt: oldNeeds, releasedAt: null,
      },
    } }));
    const live = new Map([[92, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[92, BOTH]]), live, []);
    let addTakeovers = 0;
    let removeTakeovers = 0;
    const rewrite = (patch: Record<string, unknown>) => {
      const state = readFleetState(stateDir);
      state.prs['o/r#92'] = { ...state.prs['o/r#92'], ...patch } as FleetState['prs'][string];
      writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    };
    const runner: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addTakeover = isEdit && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL);
      const removeTakeover = isEdit && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (removeTakeovers === 0 && removeTakeover) {
        removeTakeovers++;
        // The original stale sweep removal crosses a newer escalation.
        rewrite({
          armedAt: new Date(NOW + 1000).toISOString(), needsHumanAt: new Date(NOW + 500).toISOString(),
          takeover: true, releasedAt: null,
        });
      } else if (addTakeovers === 0 && addTakeover) {
        addTakeovers++;
        rewrite({ takeover: false, releasedAt: new Date(NOW + 2000).toISOString() });
      } else if (removeTakeovers === 1 && removeTakeover) {
        removeTakeovers++;
        rewrite({
          takeover: true, armedAt: new Date(NOW + 3000).toISOString(),
          needsHumanAt: null, releasedAt: null, rearmPending: false,
        });
      } else if (addTakeovers === 1 && addTakeover) {
        addTakeovers++;
        rewrite({
          takeover: false, releasedAt: new Date(NOW + 4000).toISOString(),
          needsHumanAt: new Date(NOW + 3500).toISOString(), rearmPending: false,
        });
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(addTakeovers).toBe(2);
    expect(removeTakeovers).toBe(2);
    expect(outcomes).toEqual([expect.objectContaining({ pr: 92, action: 'skipped', reason: expect.stringContaining('did not converge') })]);
    expect(readFleetState(stateDir).prs['o/r#92']).toMatchObject({ takeover: false, rearmPending: true });
    expect(live.get(92)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);

    sweepFleetPrs({ stateDir, gh: base, settings: SETTINGS, now: NOW + 5000, enabled: true }, 'o/r');
    expect(readFleetState(stateDir).prs['o/r#92'].rearmPending).toBeUndefined();
    expect(readFleetState(stateDir).prs['o/r#92'].takeover).toBe(false);
    expect([...(live.get(92) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('restores takeover when a rearm lands during stale-sweep cleanup removal', () => {
    mkdirSync(stateDir, { recursive: true });
    const oldArm = new Date(NOW - 30 * DAY).toISOString();
    const oldNeeds = new Date(NOW - 4 * DAY).toISOString();
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#93': {
        repo: 'o/r', pr: 93, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: oldArm, needsHumanAt: oldNeeds, releasedAt: null,
      },
    } }));
    const live = new Map([[93, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[93, BOTH]]), live, []);
    let stage: 'idle' | 'remove' | 'add' | 'cleanup' | 'done' = 'idle';
    const rewrite = (patch: Record<string, unknown>) => {
      const state = readFleetState(stateDir);
      state.prs['o/r#93'] = { ...state.prs['o/r#93'], ...patch } as FleetState['prs'][string];
      writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    };
    const runner: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      const addTakeover = isEdit && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL);
      const removeTakeover = isEdit && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (stage === 'idle' && removeTakeover) {
        stage = 'remove';
        rewrite({
          armedAt: new Date(NOW + 1000).toISOString(), needsHumanAt: new Date(NOW + 500).toISOString(),
          takeover: true, releasedAt: null,
        });
      } else if (stage === 'remove' && addTakeover) {
        stage = 'add';
        rewrite({ takeover: false, releasedAt: new Date(NOW + 2000).toISOString() });
      } else if (stage === 'add' && removeTakeover) {
        stage = 'cleanup';
        rewrite({
          takeover: true, armedAt: new Date(NOW + 3000).toISOString(),
          needsHumanAt: null, releasedAt: null, rearmPending: false,
        });
      } else if (stage === 'cleanup' && addTakeover) {
        stage = 'done';
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(stage).toBe('done');
    expect(outcomes).toEqual([expect.objectContaining({ pr: 93, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#93']).toMatchObject({ takeover: true, needsHumanAt: null });
    expect(readFleetState(stateDir).prs['o/r#93'].rearmPending).toBeUndefined();
    expect(live.get(93)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('retains a repair claim when released takeover reconciliation is exhausted', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#89': {
        repo: 'o/r', pr: 89, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: false, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: new Date(NOW - DAY).toISOString(),
        rearmPending: true,
      },
    } }));
    const live = new Map([[89, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[89, BOTH]]), live, []);
    let addTakeovers = 0;
    let removeTakeovers = 0;
    const rewrite = (patch: Record<string, unknown>) => {
      const state = readFleetState(stateDir);
      state.prs['o/r#89'] = { ...state.prs['o/r#89'], ...patch } as FleetState['prs'][string];
      writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
    };
    const runner: GhRunner = (args) => {
      const isEdit = args[0] === 'pr' && args[1] === 'edit';
      if (isEdit && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL)) {
        addTakeovers++;
        if (addTakeovers === 2) {
          // A refresh appears while this re-add is in flight.
          rewrite({ takeover: false, releasedAt: new Date(NOW).toISOString(), rearmPending: true });
        }
      } else if (isEdit && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL)) {
        removeTakeovers++;
        if (removeTakeovers === 1) {
          // A rearm lands while the first removal is in flight.
          rewrite({
            takeover: true, armedAt: new Date(NOW + 1).toISOString(), releasedAt: null, rearmPending: false,
          });
        } else {
          // Another rearm lands while the final removal is in flight.
          rewrite({
            takeover: true, armedAt: new Date(NOW + 2).toISOString(), releasedAt: null, rearmPending: false,
          });
        }
      }
      return base(args);
    };

    sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(addTakeovers).toBe(2);
    expect(removeTakeovers).toBe(2);
    expect(readFleetState(stateDir).prs['o/r#89']).toMatchObject({ takeover: true, rearmPending: true });
    expect(live.get(89)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);

    recordFleetRound(
      { stateDir, gh: base, settings: SETTINGS, now: NOW + 3000, enabled: true },
      { repo: 'o/r', pr: 89, round: 1, verdict: 'progress' },
    );
    expect(readFleetState(stateDir).prs['o/r#89'].rearmPending).toBeUndefined();
    expect(live.get(89)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });

  it('keeps a repair claim when released-state takeover cleanup fails', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#88': {
        repo: 'o/r', pr: 88, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: null, rearmPending: true,
      },
    } }));
    const live = new Map([[88, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[88, BOTH]]), live, []);
    let released = false;
    let failRemove = true;
    const runner: GhRunner = (args) => {
      const addTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      const removeTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      if (!released && addTakeover) {
        released = true;
        const state = readFleetState(stateDir);
        state.prs['o/r#88'] = { ...state.prs['o/r#88'], takeover: false, releasedAt: new Date(NOW).toISOString() };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
        live.get(88)?.delete(FLEET_TAKEOVER_LABEL);
      }
      if (failRemove && removeTakeover) {
        failRemove = false;
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return base(args);
    };

    const first = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');
    expect(first).toEqual([expect.objectContaining({ pr: 88, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#88']).toMatchObject({ takeover: false, rearmPending: true });
    expect([...(live.get(88) ?? [])].sort()).toEqual([...BOTH].sort());

    const second = sweepFleetPrs({ stateDir, gh: base, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r');
    expect(second).toEqual([expect.objectContaining({ pr: 88, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#88'].rearmPending).toBeUndefined();
    expect([...(live.get(88) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('restores takeover when a rearm lands during released takeover cleanup', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#87': {
        repo: 'o/r', pr: 87, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: null, rearmPending: true,
      },
    } }));
    const live = new Map([[87, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[87, BOTH]]), live, []);
    let stage: 'releaseAdd' | 'cleanupRemove' | 'nested' | 'done' = 'releaseAdd';
    const runner: GhRunner = (args) => {
      const addTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      const removeTakeover = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_TAKEOVER_LABEL);
      if (stage === 'releaseAdd' && addTakeover) {
        stage = 'cleanupRemove';
        const state = readFleetState(stateDir);
        state.prs['o/r#87'] = { ...state.prs['o/r#87'], takeover: false, releasedAt: new Date(NOW).toISOString() };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
        live.get(87)?.delete(FLEET_TAKEOVER_LABEL);
      } else if (stage === 'cleanupRemove' && removeTakeover) {
        stage = 'nested';
        rearmFleetPr({ stateDir, gh: runner, settings: SETTINGS, now: NOW + 2000, enabled: true }, 'o/r', 87);
        stage = 'done';
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([]);
    const entry = readFleetState(stateDir).prs['o/r#87'];
    expect(entry).toMatchObject({ takeover: true, needsHumanAt: null });
    expect(entry.rearmPending).toBeUndefined();
    expect([...(live.get(87) ?? [])]).toEqual([FLEET_TAKEOVER_LABEL]);
  });

  it('removes a late takeover label when a sweep releases during rearm reconciliation', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#86': {
        repo: 'o/r', pr: 86, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(NOW - 30 * DAY).toISOString(),
        needsHumanAt: new Date(NOW - 4 * DAY).toISOString(), releasedAt: null, rearmPending: true,
      },
    } }));
    const live = new Map([[86, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[86, BOTH]]), live, []);
    let raced = false;
    const runner: GhRunner = (args) => {
      if (!raced && args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL)) {
        raced = true;
        const state = readFleetState(stateDir);
        state.prs['o/r#86'] = { ...state.prs['o/r#86'], takeover: false, releasedAt: new Date(NOW).toISOString() };
        writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify(state));
        live.get(86)?.delete(FLEET_TAKEOVER_LABEL);
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(raced).toBe(true);
    expect(outcomes).toEqual([expect.objectContaining({ pr: 86, action: 'skipped' })]);
    const entry = readFleetState(stateDir).prs['o/r#86'];
    expect(entry.takeover).toBe(false);
    expect(entry.rearmPending).toBeUndefined();
    expect([...(live.get(86) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('reconciles a pending rearm during a sweep', () => {
    writePendingRearm(97);
    const live = new Map([[97, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[97, BOTH]]), live, []);

    const outcomes = sweepFleetPrs({ stateDir, gh: base, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r');

    expect(outcomes).toEqual([]);
    expect([...(live.get(97) ?? [])]).toEqual([FLEET_TAKEOVER_LABEL]);
    const entry = readFleetState(stateDir).prs['o/r#97'];
    expect(entry.rearmPending).toBeUndefined();
    expect(entry).toMatchObject({ takeover: true, needsHumanAt: null });
  });

  it('keeps a pending rearm when its sweep label edit fails and reconciles next sweep', () => {
    writePendingRearm(98);
    const live = new Map([[98, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[98, BOTH]]), live, []);
    let failOnce = true;
    const flaky: GhRunner = (args) => {
      if (failOnce && args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        failOnce = false;
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return base(args);
    };

    const first = sweepFleetPrs({ stateDir, gh: flaky, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r');
    expect(first).toEqual([]);
    expect(readFleetState(stateDir).prs['o/r#98'].rearmPending).toBe(true);
    expect(live.get(98)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);

    const second = sweepFleetPrs({ stateDir, gh: base, settings: SETTINGS, now: NOW + 2000, enabled: true }, 'o/r');
    expect(second).toEqual([]);
    expect(readFleetState(stateDir).prs['o/r#98'].rearmPending).toBeUndefined();
    expect([...(live.get(98) ?? [])]).toEqual([FLEET_TAKEOVER_LABEL]);
  });

  it('reconciles an abandoned pending escalation during a sweep', () => {
    writePendingEscalation(95, 4);
    const live = new Map([[95, new Set(BOTH)]]);
    const { outcomes } = run(new Map([[95, BOTH]]), live);

    expect(outcomes).toEqual([expect.objectContaining({ pr: 95, action: 'released' })]);
    expect([...(live.get(95) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
    expect(readFleetState(stateDir).prs['o/r#95']).toMatchObject({ takeover: false, needsHumanAt: new Date(NOW - 4 * DAY).toISOString() });
  });

  it('keeps an abandoned escalation pending when sweep recovery fails', () => {
    writePendingEscalation(96, 4);
    const live = new Map([[96, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[96, BOTH]]), live, []);
    let failOnce = true;
    const flaky: GhRunner = (args) => {
      if (failOnce && args[0] === 'pr' && args[1] === 'view') {
        failOnce = false;
        return { status: 1, stdout: '', stderr: 'transient comment lookup failure' };
      }
      return base(args);
    };

    const first = sweepFleetPrs({ stateDir, gh: flaky, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');
    expect(first).toEqual([]);
    expect(readFleetState(stateDir).prs['o/r#96']).toMatchObject({
      needsHumanAt: null,
      escalationPending: true,
      escalationPendingAt: new Date(NOW - 4 * DAY).toISOString(),
    });
    expect(live.get(96)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);

    const second = sweepFleetPrs({ stateDir, gh: base, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r');
    expect(second).toEqual([expect.objectContaining({ pr: 96, action: 'released' })]);
    expect([...(live.get(96) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('persists rearm reconciliation when stale sweep label restoration fails', () => {
    writeStopped({ 83: 4 });
    const live = new Map([[83, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[83, BOTH]]), live, []);
    let rearmed = false;
    let failNextAdd = false;
    const runner: GhRunner = (args) => {
      const sweepRemoval = args[0] === 'pr' && args[1] === 'edit' && args[2] === '83'
        && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (!rearmed && sweepRemoval) {
        rearmed = true;
        rearmFleetPr({ stateDir, gh: runner, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r', 83);
        failNextAdd = true;
      }
      if (failNextAdd && args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
        && args.includes(FLEET_TAKEOVER_LABEL)) {
        failNextAdd = false;
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 83, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#83']).toMatchObject({ takeover: true, needsHumanAt: null, rearmPending: true });
    expect(live.get(83)?.has(FLEET_TAKEOVER_LABEL)).toBe(false);

    recordFleetRound({ stateDir, gh: base, settings: SETTINGS, now: NOW + 2000, enabled: true }, { repo: 'o/r', pr: 83, round: 1, verdict: 'progress' });
    expect(live.get(83)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
    expect(live.get(83)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(readFleetState(stateDir).prs['o/r#83'].rearmPending).toBeUndefined();
  });

  it('preserves an already-pending rearm during stale sweep compensation', () => {
    writeStopped({ 85: 4 });
    const live = new Map([[85, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[85, BOTH]]), live, []);
    const failingRemoval: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return base(args);
    };
    let raced = false;
    const runner: GhRunner = (args) => {
      const sweepRemoval = args[0] === 'pr' && args[1] === 'edit' && args[2] === '85'
        && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (!raced && sweepRemoval) {
        raced = true;
        expect(() => rearmFleetPr(
          { stateDir, gh: failingRemoval, settings: SETTINGS, now: NOW + 1000, enabled: true },
          'o/r', 85,
        )).toThrow(/502/);
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 85, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#85'].rearmPending).toBe(true);
    expect(live.get(85)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);

    recordFleetRound({ stateDir, gh: base, settings: SETTINGS, now: NOW + 2000, enabled: true }, { repo: 'o/r', pr: 85, round: 1, verdict: 'progress' });
    expect(readFleetState(stateDir).prs['o/r#85'].rearmPending).toBeUndefined();
    expect(live.get(85)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
  });

  it('does not clear a newer rearm pending flag from stale sweep compensation', () => {
    writeStopped({ 84: 4 });
    const live = new Map([[84, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[84, BOTH]]), live, []);
    const failingSecond: GhRunner = (args) => {
      if (args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL)) {
        return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      return base(args);
    };
    let stage: 'initial' | 'rearmA' | 'sweepComp' | 'done' = 'initial';
    const runner: GhRunner = (args) => {
      const sweepRemoval = args[0] === 'pr' && args[1] === 'edit' && args[2] === '84'
        && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      const compensationAdd = args[0] === 'pr' && args[1] === 'edit' && args[2] === '84'
        && args.includes('--add-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (stage === 'initial' && sweepRemoval) {
        stage = 'rearmA';
        rearmFleetPr({ stateDir, gh: runner, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r', 84);
        stage = 'sweepComp';
      } else if (stage === 'sweepComp' && compensationAdd) {
        stage = 'done';
        expect(() => rearmFleetPr(
          { stateDir, gh: failingSecond, settings: SETTINGS, now: NOW + 2000, enabled: true },
          'o/r', 84,
        )).toThrow(/502/);
      }
      return base(args);
    };

    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 84, action: 'skipped' })]);
    expect(readFleetState(stateDir).prs['o/r#84'].rearmPending).toBe(true);
  });

  it('fails the sweep without touching labels when a later page errors', () => {
    writeStopped({ 91: 4 });
    const live = new Map([[91, new Set(BOTH)]]);
    const log: string[][] = [];
    const base = sweepRunner(new Map([[91, BOTH]]), live, log);
    let page = 0;
    const runner: GhRunner = (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        page++;
        if (page === 1) {
          return { status: 0, stderr: '', stdout: JSON.stringify({ data: { repository: { pullRequests: {
            pageInfo: { hasNextPage: true, endCursor: 'page:1' },
            nodes: [{ number: 91, labels: { nodes: BOTH.map((name) => ({ name })) } }],
          } } } }) };
        }
        return { status: 0, stderr: '', stdout: JSON.stringify({ errors: [{ message: 'second page failed' }] }) };
      }
      return base(args);
    };

    expect(() => sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r'))
      .toThrow(/second page failed/);
    expect([...(live.get(91) ?? [])].sort()).toEqual([...BOTH].sort());
    expect(readFleetState(stateDir).prs['o/r#91'].takeover).toBe(true);
    expect(log.some((c) => c[0] === 'pr' && (c[1] === 'edit' || c[1] === 'comment'))).toBe(false);
  });

  it('finds sweep candidates past the first 200 PRs', () => {
    writeStopped({ 205: 4 });
    const listed = new Map<number, string[]>();
    for (let pr = 1; pr <= 205; pr++) listed.set(pr, [...BOTH]);
    const live = new Map([...listed.keys()].map((pr): [number, Set<string>] => [pr, new Set(BOTH)]));
    const { outcomes } = run(listed, live);

    expect(outcomes).toEqual([expect.objectContaining({ pr: 205, action: 'released' })]);
    expect([...(live.get(205) ?? [])]).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
  });

  it('keeps a rearm made while the sweep is posting its release comment', () => {
    writeStopped({ 81: 4 });
    const live = new Map([[81, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[81, BOTH]]), live, []);
    let rearmed = false;
    const runner: GhRunner = (args) => {
      const result = base(args);
      if (!rearmed && args[0] === 'pr' && args[1] === 'comment' && args[2] === '81') {
        rearmed = true;
        rearmFleetPr({ stateDir, gh: runner, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r', 81);
      }
      return result;
    };
    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 81, action: 'skipped' })]);
    expect([...(live.get(81) ?? [])]).toEqual([FLEET_TAKEOVER_LABEL]);
    expect(readFleetState(stateDir).prs['o/r#81']).toMatchObject({ takeover: true, needsHumanAt: null, rounds: 0 });
  });

  it('restores the takeover label when a rearm races the label removal', () => {
    writeStopped({ 82: 4 });
    const live = new Map([[82, new Set(BOTH)]]);
    const base = sweepRunner(new Map([[82, BOTH]]), live, []);
    let rearmed = false;
    const runner: GhRunner = (args) => {
      const sweepRemoval = args[0] === 'pr' && args[1] === 'edit' && args[2] === '82'
        && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL);
      if (!rearmed && sweepRemoval) {
        rearmed = true;
        // Rearm lands before this stale sweep's label removal reaches GitHub.
        rearmFleetPr({ stateDir, gh: runner, settings: SETTINGS, now: NOW + 1000, enabled: true }, 'o/r', 82);
      }
      return base(args);
    };
    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(rearmed).toBe(true);
    expect(outcomes).toEqual([expect.objectContaining({ pr: 82, action: 'skipped' })]);
    expect([...(live.get(82) ?? [])]).toEqual([FLEET_TAKEOVER_LABEL]);
    expect(readFleetState(stateDir).prs['o/r#82']).toMatchObject({ takeover: true, needsHumanAt: null, rounds: 0 });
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
    recordFleetRound({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, { repo: 'o/r', pr: 5, round: 1, verdict: 'progress' });

    expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual(['o/r#5', 'o/r#9']);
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
    const listPrs = fakeFleetGraphql([{ number: 7, title: 'PR 7', labels }]);
    const runner: GhRunner = (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') return listPrs(args);
      if (args[0] === 'pr' && args[1] === 'view') return ok(JSON.stringify({ labels }));
      if (args[0] === 'pr' && args[1] === 'edit') return ok();
      if (args[0] === 'pr' && args[1] === 'comment') {
        recordOtherPr();
        return ok();
      }
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
    const outcomes = sweepFleetPrs({ stateDir, gh: runner, settings: SETTINGS, now: NOW, enabled: true }, 'o/r');

    expect(outcomes).toEqual([expect.objectContaining({ pr: 7, action: 'released' })]);
    expect(Object.keys(readFleetState(stateDir).prs).sort()).toEqual(['o/r#7', 'o/r#9']);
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
