import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { fakeFleetGraphql, SETTINGS } from './test-helpers.js';
import { FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL, readFleetState, rearmFleetPr, recordFleetRound, sweepFleetPrs, type FleetContext, type FleetState } from '../index.js';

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
