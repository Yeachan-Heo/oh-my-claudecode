import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { fakeGh, linuxProcessStartId, SETTINGS } from './test-helpers.js';
import { FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL, NEEDS_HUMAN_MARKER, readFleetState, rearmFleetPr, recordFleetRound, type FleetContext, type FleetState } from '../index.js';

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

  it('clears a preserved superseded escalation claim left by an abruptly exited recorder', () => {
    const at = Date.now();
    mkdirSync(stateDir, { recursive: true });
    const fake = fakeGh();
    fake.labels.set(12, new Set([FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]));
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: {
      'o/r#12': {
        repo: 'o/r', pr: 12, rounds: 1, lastRound: 1, lastVerdict: 'progress', consecutiveFailures: 0,
        takeover: true, armedAt: new Date(at).toISOString(), armToken: 'new-arm',
        needsHumanAt: null, releasedAt: null,
        supersededEscalation: {
          ownerPid: process.pid, ownerToken: 'gone-old-arm', ownerStart: '0',
          pendingAt: new Date(at - 1000).toISOString(), arm: 'old-arm',
        },
      },
    } }));

    const entry = record(fake.runner, 2, 'progress', at + 1000);

    expect(entry.supersededEscalation).toBeUndefined();
    expect(entry.needsHumanAt).toBeNull();
    expect(fake.labels.get(12)?.has(FLEET_NEEDS_HUMAN_LABEL)).toBe(false);
    expect(fake.labels.get(12)?.has(FLEET_TAKEOVER_LABEL)).toBe(true);
  });
});
