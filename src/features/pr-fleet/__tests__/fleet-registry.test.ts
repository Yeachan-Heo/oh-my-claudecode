import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { fakeGh, fakeFleetGraphql, SETTINGS } from './test-helpers.js';
import { FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL, fleetEnabled, readFleetSettings, readFleetState, recordFleetRound, sweepFleetPrs, type FleetState } from '../index.js';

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
