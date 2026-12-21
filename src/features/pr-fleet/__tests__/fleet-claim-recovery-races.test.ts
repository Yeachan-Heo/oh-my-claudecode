import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { fakeGh, SETTINGS } from './test-helpers.js';
import {
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  readFleetState,
  rearmFleetPr,
  recordFleetRound,
  type FleetContext,
  type FleetEntry,
} from '../index.js';
import {
  activateEscalationToken,
  clearRearmPending,
  createRepairLease,
  deactivateEscalationToken,
  releaseRepairLease,
  writeFleetState,
} from '../state.js';

const cryptoMock = vi.hoisted(() => ({ forcedUUID: undefined as string | undefined }));
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomUUID: () => cryptoMock.forcedUUID ?? actual.randomUUID(),
  };
});

const fsMock = vi.hoisted(() => ({ partialPath: undefined as string | undefined }));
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

describe('PR fleet repair claim races', () => {
  const DAY = 24 * 3600_000;
  let root: string;
  let stateDir: string;
  let registryPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-claims-'));
    stateDir = join(root, 'state');
    registryPath = join(stateDir, 'pr-fleet.json');
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    cryptoMock.forcedUUID = undefined;
    fsMock.partialPath = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  function ctxWith(gh: GhRunner, now = Date.now(), stateLockTimeoutMs?: number): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now, enabled: true, stateLockTimeoutMs };
  }

  function entry(overrides: Partial<FleetEntry> = {}): FleetEntry {
    const at = Date.now();
    return {
      repo: 'o/r',
      pr: 12,
      rounds: 8,
      lastRound: 8,
      lastVerdict: 'progress',
      consecutiveFailures: 0,
      takeover: true,
      armedAt: new Date(at - 10 * DAY).toISOString(),
      armToken: 'arm-a',
      needsHumanAt: new Date(at - 4 * DAY).toISOString(),
      releasedAt: null,
      ...overrides,
    };
  }

  function writeEntry(value: FleetEntry): void {
    writeFleetState(stateDir, { version: 1, prs: { [`o/r#${value.pr}`]: value } });
  }

  function isRemoveNeeds(args: string[]): boolean {
    return args[0] === 'pr' && args[1] === 'edit' && args.includes('--remove-label')
      && args.includes(FLEET_NEEDS_HUMAN_LABEL);
  }

  function isAddNeeds(args: string[]): boolean {
    return args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
      && args.includes(FLEET_NEEDS_HUMAN_LABEL);
  }

  function isAddTakeover(args: string[]): boolean {
    return args[0] === 'pr' && args[1] === 'edit' && args.includes('--add-label')
      && args.includes(FLEET_TAKEOVER_LABEL);
  }

  it('preserves an earlier rearm repair claim across a second rearm and fresh escalation', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({ armToken: 'arm-old', escalationOwnerPid: 2_147_483_647 }));
    let held: ReturnType<typeof acquireFileLockSync> = null;
    let raced = false;
    const runner: GhRunner = (args) => {
      if (!raced && isRemoveNeeds(args)) {
        raced = true;
        // A second rearm lands, then the new arm completes a full fresh escalation before this removal returns.
        rearmFleetPr(ctxWith(fake.runner, at + 1000), 'o/r', 12);
        for (let round = 1; round <= SETTINGS.maxRounds; round++) {
          recordFleetRound(
            { stateDir, gh: fake.runner, settings: SETTINGS, now: at + 2000 + round, enabled: true },
            { repo: 'o/r', pr: 12, round, verdict: 'progress' },
          );
        }
        held = acquireFileLockSync(lockPathFor(registryPath));
        return fake.runner(args);
      }
      if (held && isAddTakeover(args)) {
        const lock = held;
        held = null;
        releaseFileLockSync(lock);
      }
      return fake.runner(args);
    };

    try {
      const result = rearmFleetPr(ctxWith(runner, at + 10_000, 50), 'o/r', 12);
      expect(result.needsHumanAt).not.toBeNull();
    } finally {
      if (held) releaseFileLockSync(held);
    }

    expect(raced).toBe(true);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    const current = readFleetState(stateDir).prs['o/r#12'];
    expect(current.needsHumanAt).not.toBeNull();
    expect(current.rearmPending).toBeUndefined();
  });

  it('retains every superseded escalation claim across rearms and recovers a delayed stop label', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    activateEscalationToken('live-a');
    try {
      writeEntry(entry({
        rounds: 8,
        armToken: 'arm-a',
        needsHumanAt: null,
        escalationPending: true,
        escalationOwnerPid: process.pid,
        escalationOwnerToken: 'live-a',
        escalationPendingAt: new Date(at - 1000).toISOString(),
      }));
      fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
      rearmFleetPr(ctxWith(fake.runner, at), 'o/r', 12);

      let bobEscalated = false;
      let rearmed = false;
      const runner: GhRunner = (args) => {
        if (!rearmed && isAddNeeds(args)) {
          rearmed = true;
          rearmFleetPr(ctxWith(fake.runner, at + 1000), 'o/r', 12);
        }
        return fake.runner(args);
      };
      recordFleetRound(
        { stateDir, gh: runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 2000, enabled: true },
        { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
      );
      bobEscalated = rearmed;
      expect(bobEscalated).toBe(true);

      const afterCleanup = readFleetState(stateDir).prs['o/r#12'];
      expect(afterCleanup.supersededEscalation).toBeUndefined();
      expect(afterCleanup.supersededEscalations?.map((claim) => claim.ownerToken)).toEqual(['live-a']);

      // Arm A's delayed stop-label addition lands after its process exits.
      fake.labels.get(12)?.add(FLEET_NEEDS_HUMAN_LABEL);
      deactivateEscalationToken('live-a');
      expect(afterCleanup.needsHumanAt).toBeNull();
      expect(afterCleanup.rearmPending).toBeUndefined();

      recordFleetRound(ctxWith(fake.runner, at + 3000), { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' });

      expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
      expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
      const recovered = readFleetState(stateDir).prs['o/r#12'];
      expect(recovered.supersededEscalation).toBeUndefined();
      expect(recovered.supersededEscalations).toBeUndefined();
      expect(recovered.needsHumanAt).toBeNull();
    } finally {
      deactivateEscalationToken('live-a');
    }
  });

  it('keeps its own repair claim while another recovery clears its lease and a fresh escalation intervenes', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    createRepairLease(stateDir, 'first-recovery');
    writeEntry(entry({
      rounds: 0,
      armToken: 'arm-current',
      needsHumanAt: null,
      rearmPending: true,
      rearmPendingToken: 'first-recovery',
      supersededEscalation: {
        ownerPid: 2_147_483_647,
        ownerToken: 'dead-owner',
        ownerStart: '0',
        pendingAt: new Date(at - 1000).toISOString(),
        arm: 'old-arm',
      },
    }));
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    let held: ReturnType<typeof acquireFileLockSync> = null;
    let handled = false;
    const runner: GhRunner = (args) => {
      if (!handled && isRemoveNeeds(args)) {
        handled = true;
        // The other recovery finishes and clears its own claim and the superseded escalation while this edit is in flight.
        clearRearmPending(ctxWith(fake.runner, at), 'o/r#12', 'first-recovery');
        releaseRepairLease(stateDir, 'first-recovery');
        const state = readFleetState(stateDir);
        delete state.prs['o/r#12'].supersededEscalation;
        delete state.prs['o/r#12'].supersededEscalations;
        writeFleetState(stateDir, state);
        // A fresh escalation completes before the delayed removal lands.
        recordFleetRound(
          { stateDir, gh: fake.runner, settings: { maxRounds: 1, autoReleaseDays: 3 }, now: at + 1000, enabled: true },
          { repo: 'o/r', pr: 12, round: 1, verdict: 'progress' },
        );
        held = acquireFileLockSync(lockPathFor(registryPath));
        return fake.runner(args);
      }
      if (held && isAddNeeds(args)) {
        const lock = held;
        held = null;
        releaseFileLockSync(lock);
      }
      return fake.runner(args);
    };

    try {
      recordFleetRound(
        { stateDir, gh: runner, settings: SETTINGS, now: at + 2000, enabled: true, stateLockTimeoutMs: 50 },
        { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' },
      );
    } finally {
      if (held) releaseFileLockSync(held);
    }

    expect(handled).toBe(true);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    const current = readFleetState(stateDir).prs['o/r#12'];
    expect(current.needsHumanAt).not.toBeNull();
    expect(current.rearmPending).toBeUndefined();
    expect(current.supersededEscalation).toBeUndefined();
    expect(current.supersededEscalations).toBeUndefined();
  });

  it('leaves labels and state untouched when repair lease initialization fails before a rearm persists', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({ armToken: 'arm-before' }));
    const leaseDir = join(stateDir, '.pr-fleet-repair-rearm-init-fail.lease');
    mkdirSync(leaseDir);
    cryptoMock.forcedUUID = 'rearm-init-fail';
    try {
      expect(() => rearmFleetPr(ctxWith(fake.runner, at), 'o/r', 12)).toThrow();
    } finally {
      rmSync(leaseDir, { recursive: true, force: true });
      cryptoMock.forcedUUID = undefined;
    }

    expect(fake.calls).toEqual([]);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    const unchanged = readFleetState(stateDir).prs['o/r#12'];
    expect(unchanged).toMatchObject({ armToken: 'arm-before', rounds: 8 });
    expect(unchanged.rearmPending).toBeUndefined();
    expect(unchanged.needsHumanAt).not.toBeNull();

    rearmFleetPr(ctxWith(fake.runner, at + 1000), 'o/r', 12);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
  });

  it('removes a partial repair lease when rearm lease initialization fails', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({ armToken: 'arm-before' }));
    cryptoMock.forcedUUID = 'rearm-partial-fail';
    fsMock.partialPath = '.pr-fleet-repair-rearm-partial-fail.lease';
    try {
      expect(() => rearmFleetPr(ctxWith(fake.runner, at), 'o/r', 12)).toThrow(/ENOSPC/);
    } finally {
      cryptoMock.forcedUUID = undefined;
      fsMock.partialPath = undefined;
    }

    expect(existsSync(join(stateDir, '.pr-fleet-repair-rearm-partial-fail.lease'))).toBe(false);
    expect(fake.calls).toEqual([]);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ armToken: 'arm-before' });
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();

    rearmFleetPr(ctxWith(fake.runner, at + 1000), 'o/r', 12);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('cleans up a rearm lease when persisting the new arm times out', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({ armToken: 'arm-before' }));
    const held = acquireFileLockSync(lockPathFor(registryPath));
    cryptoMock.forcedUUID = 'rearm-persist-fail';
    try {
      expect(() => rearmFleetPr(ctxWith(fake.runner, at, 50), 'o/r', 12)).toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(held!);
      cryptoMock.forcedUUID = undefined;
    }

    expect(existsSync(join(stateDir, '.pr-fleet-repair-rearm-persist-fail.lease'))).toBe(false);
    expect(fake.calls).toEqual([]);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({ armToken: 'arm-before' });
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();

    rearmFleetPr(ctxWith(fake.runner, at + 1000), 'o/r', 12);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
  });

  it('recovers a repair claim left by a failed repair-lease initialization during cleanup', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({
      rounds: 1,
      armToken: 'arm-current',
      needsHumanAt: null,
      supersededEscalation: {
        ownerPid: 2_147_483_647,
        ownerToken: 'dead-owner',
        ownerStart: '0',
        pendingAt: new Date(at - 1000).toISOString(),
        arm: 'old-arm',
      },
    }));
    const leaseDir = join(stateDir, '.pr-fleet-repair-mark-init-fail.lease');
    mkdirSync(leaseDir);
    cryptoMock.forcedUUID = 'mark-init-fail';
    try {
      expect(() => recordFleetRound(ctxWith(fake.runner, at), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' }))
        .toThrow();
    } finally {
      rmSync(leaseDir, { recursive: true, force: true });
      cryptoMock.forcedUUID = undefined;
    }

    expect(existsSync(join(stateDir, '.pr-fleet-repair-mark-init-fail.lease'))).toBe(false);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({
      rearmPending: true, rearmPendingToken: 'mark-init-fail',
    });

    recordFleetRound(ctxWith(fake.runner, at + 1000), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    const recovered = readFleetState(stateDir).prs['o/r#12'];
    expect(recovered.rearmPending).toBeUndefined();
    expect(recovered.supersededEscalation).toBeUndefined();
  });

  it('removes a partial repair lease left by cleanup initialization failure and recovers', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({
      rounds: 1,
      armToken: 'arm-current',
      needsHumanAt: null,
      supersededEscalation: {
        ownerPid: 2_147_483_647,
        ownerToken: 'dead-owner',
        ownerStart: '0',
        pendingAt: new Date(at - 1000).toISOString(),
        arm: 'old-arm',
      },
    }));
    cryptoMock.forcedUUID = 'mark-partial-fail';
    fsMock.partialPath = '.pr-fleet-repair-mark-partial-fail.lease';
    try {
      expect(() => recordFleetRound(ctxWith(fake.runner, at), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' }))
        .toThrow(/ENOSPC/);
    } finally {
      cryptoMock.forcedUUID = undefined;
      fsMock.partialPath = undefined;
    }

    expect(existsSync(join(stateDir, '.pr-fleet-repair-mark-partial-fail.lease'))).toBe(false);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({
      rearmPending: true, rearmPendingToken: 'mark-partial-fail',
    });

    recordFleetRound(ctxWith(fake.runner, at + 1000), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
  });

  it('recovers when adopting a persisted repair token fails lease initialization', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({
      rounds: 1,
      armToken: 'arm-current',
      needsHumanAt: null,
      rearmPending: true,
      rearmPendingToken: 'pending-token',
    }));
    const leaseDir = join(stateDir, '.pr-fleet-repair-pending-token.lease');
    mkdirSync(leaseDir);
    try {
      expect(() => recordFleetRound(ctxWith(fake.runner, at), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' }))
        .toThrow();
    } finally {
      rmSync(leaseDir, { recursive: true, force: true });
    }

    expect(existsSync(join(stateDir, '.pr-fleet-repair-pending-token.lease'))).toBe(false);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({
      rearmPending: true, rearmPendingToken: 'pending-token',
    });

    recordFleetRound(ctxWith(fake.runner, at + 1000), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
  });

  it('removes a partial lease when adopting a persisted repair token fails', () => {
    const at = Date.now();
    const fake = fakeGh(() => at);
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeEntry(entry({
      rounds: 1,
      armToken: 'arm-current',
      needsHumanAt: null,
      rearmPending: true,
      rearmPendingToken: 'pending-partial',
    }));
    fsMock.partialPath = '.pr-fleet-repair-pending-partial.lease';
    try {
      expect(() => recordFleetRound(ctxWith(fake.runner, at), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' }))
        .toThrow(/ENOSPC/);
    } finally {
      fsMock.partialPath = undefined;
    }

    expect(existsSync(join(stateDir, '.pr-fleet-repair-pending-partial.lease'))).toBe(false);
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12']).toMatchObject({
      rearmPending: true, rearmPendingToken: 'pending-partial',
    });

    recordFleetRound(ctxWith(fake.runner, at + 1000), { repo: 'o/r', pr: 12, round: 2, verdict: 'progress' });
    expect(fake.labels.get(12)).toEqual(new Set([FLEET_TAKEOVER_LABEL]));
    expect(readFleetState(stateDir).prs['o/r#12'].rearmPending).toBeUndefined();
  });
});
