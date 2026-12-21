import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { fakeGh, SETTINGS } from './test-helpers.js';
import { FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL, NEEDS_HUMAN_MARKER, readFleetState, rearmFleetPr, recordFleetRound, type FleetContext } from '../index.js';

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
