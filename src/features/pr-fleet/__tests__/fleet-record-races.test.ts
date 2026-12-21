import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { fakeGh, SETTINGS } from './test-helpers.js';
import { FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL, FleetError, NEEDS_HUMAN_MARKER, readFleetState, rearmFleetPr, recordFleetRound, type FleetContext, type FleetState } from '../index.js';

const cryptoMock = vi.hoisted(() => ({ forcedUUID: undefined as string | undefined }));
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomUUID: () => cryptoMock.forcedUUID ?? actual.randomUUID(),
  };
});

const lockMock = vi.hoisted(() => ({ beforeLock: undefined as (() => void) | undefined }));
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

describe('PR fleet record races', () => {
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

  it('keeps a rearm repair lease through the initial removal lock timeout', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#12': {
        repo: 'o/r', pr: 12, rounds: 8, lastRound: 8, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(at - 10 * 86_400_000).toISOString(),
        needsHumanAt: new Date(at - 4 * 86_400_000).toISOString(), releasedAt: null,
      },
    } }));
    const fake = fakeGh();
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    const path = join(stateDir, 'pr-fleet.json');
    let held: ReturnType<typeof acquireFileLockSync> = null;
    let raced = false;
    const runner: GhRunner = (args) => {
      const removeNeeds = args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
        && args.includes(FLEET_NEEDS_HUMAN_LABEL);
      if (!raced && removeNeeds) {
        raced = true;
        recordFleetRound(
          { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 1000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
        held = acquireFileLockSync(lockPathFor(path));
      }
      return fake.runner(args);
    };

    try {
      expect(() => rearmFleetPr(
        { stateDir, gh: runner, settings: SETTINGS, now: at, enabled: true, stateLockTimeoutMs: 50 }, 'o/r', 12,
      )).toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(held!);
    }
    expect(raced).toBe(true);
    expect(readFleetState(stateDir).prs['o/r#12'].needsHumanAt).not.toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);

    record(fake.runner, 2, 'progress', at + 2000);
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(true);
  });
});
