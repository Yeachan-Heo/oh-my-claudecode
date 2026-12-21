import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { fakeFleetGraphql, SETTINGS } from './test-helpers.js';
import { FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL, readFleetState, rearmFleetPr, recordFleetRound, sweepFleetPrs, AUTO_RELEASE_MARKER, type FleetContext, type FleetState } from '../index.js';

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

describe('PR fleet sweep races', () => {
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
});
