import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { ultragoalDecisionsPath } from '../../../ultragoal/artifacts.js';
import {
  addReplanHint,
  buildReplanHintsBlock,
  editReplanHint,
  listReplanHints,
  replanThresholdsFrom,
  retireReplanHint,
  type ReplanHintInput,
} from '../../../../scripts/lib/replan-hints.mjs';

const DAY_MS = 86_400_000;
const T0 = new Date('2026-12-01T00:00:00.000Z');
const thresholds = replanThresholdsFrom(undefined, undefined);

function humanReward(previewId: string, reward: number, reason = 'validated outcome evidence was clear') {
  return {
    decision_kind: 'human_reward',
    goal_id: 'G001-first',
    target_ref: T0.toISOString(),
    decision: 'rated',
    reward,
    reason_summary: reason,
    preview_id: previewId,
    ts: T0.toISOString(),
  };
}

describe('replan hints store', () => {
  let cwd: string;
  let omcRoot: string;

  beforeEach(() => {
    // A git repository under the home directory: its state root is <repo>/.omc, as the hook and ultragoal resolve it.
    cwd = mkdtempSync(join(homedir(), 'replan-hints-'));
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe', windowsHide: true });
    omcRoot = getOmcRoot(cwd);
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeDecisions(rows: object[], planId?: string): void {
    // The rows go to the file the reward apply writes (ultragoalDecisionsPath), not to the path under test.
    const path = ultragoalDecisionsPath(cwd, planId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  }

  it('refuses a manual hint without source_refs', () => {
    // source_refs is left out on purpose: the call must be refused for it. ReplanHintInput requires it, so only this literal is cast.
    expect(() => addReplanHint(omcRoot, {
      hint_kind: 'prefer',
      summary: 'Prefer validated outcome evidence.',
      strength: 'medium',
    } as ReplanHintInput, T0)).toThrow(/source_refs/);
  });

  it('lists an added hint until its expiry and drops it afterwards', () => {
    addReplanHint(omcRoot, {
      hint_kind: 'prefer',
      summary: 'Prefer validated outcome evidence.',
      strength: 'medium',
      source_refs: ['decision:manual-1'],
      expires_after_days: 1,
    }, T0);

    expect(listReplanHints(omcRoot, { now: new Date(T0.getTime() + DAY_MS - 1), thresholds })).toHaveLength(1);
    expect(listReplanHints(omcRoot, { now: new Date(T0.getTime() + DAY_MS), thresholds })).toEqual([]);
  });

  it('derives one prefer hint with its preview id from a human_reward row rated 4', () => {
    writeDecisions([humanReward('abc123', 4)]);

    const hints = listReplanHints(omcRoot, { now: T0, thresholds });

    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({
      id: 'decision:abc123',
      hint_kind: 'prefer',
      strength: 'medium',
      summary: 'validated outcome evidence was clear',
      source_refs: ['decision:abc123'],
      expires_after_days: 30,
      hard_gate: false,
    });
  });

  it('reads the decisions of the named plan only', () => {
    writeDecisions([humanReward('plan-a-1', 4)], 'plan-a');
    writeDecisions([humanReward('plan-b-1', 1)], 'plan-b');

    expect(listReplanHints(omcRoot, { now: T0, thresholds, planId: 'plan-a' }).map((hint) => hint.id)).toEqual(['decision:plan-a-1']);
    expect(listReplanHints(omcRoot, { now: T0, thresholds, planId: 'plan-b' }).map((hint) => hint.id)).toEqual(['decision:plan-b-1']);
    // Two plans and no legacy goals.json: no plan is picked, so no derived hint.
    expect(listReplanHints(omcRoot, { now: T0, thresholds })).toEqual([]);
  });

  it('reads the only plan of the repo when no plan id is given, as the hook does', () => {
    writeDecisions([humanReward('solo1', 4)], 'plan-a');

    expect(listReplanHints(omcRoot, { now: T0, thresholds }).map((hint) => hint.id)).toEqual(['decision:solo1']);
  });

  it('reads the rows the reward path writes when OMC_STATE_DIR moves the state root', () => {
    const stateDir = mkdtempSync(join(homedir(), 'replan-hints-state-'));
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    try {
      writeDecisions([humanReward('central1', 4)], 'plan-a');
      const central = getOmcRoot(cwd);
      expect(central.startsWith(stateDir)).toBe(true);
      expect(listReplanHints(central, { now: T0, thresholds, planId: 'plan-a' }).map((hint) => hint.id)).toEqual(['decision:central1']);
    } finally {
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('derives an avoid hint at or below the avoid threshold and none between the thresholds', () => {
    writeDecisions([
      humanReward('low1', 2, 'docs-only churn'),
      humanReward('mid1', 3),
      { decision_kind: 'other', reward: 1, preview_id: 'other1', ts: T0.toISOString() },
    ]);

    const hints = listReplanHints(omcRoot, { now: T0, thresholds });

    expect(hints.map((hint) => [hint.id, hint.hint_kind])).toEqual([['decision:low1', 'avoid']]);
  });

  it('derives no hint from a reward outside the 1 to 5 scale', () => {
    writeDecisions([humanReward('zero', 0), humanReward('six', 6), humanReward('neg', -1)]);

    expect(listReplanHints(omcRoot, { now: T0, thresholds })).toEqual([]);
  });

  it('retires a derived hint and refuses an unknown id', () => {
    writeDecisions([humanReward('abc123', 4)]);

    retireReplanHint(omcRoot, 'decision:abc123', { now: T0, thresholds });

    expect(listReplanHints(omcRoot, { now: T0, thresholds })).toEqual([]);
    expect(() => retireReplanHint(omcRoot, 'decision:missing', { now: T0, thresholds })).toThrow(/unknown/i);
  });

  it('edits a manual hint and refuses to edit a derived one', () => {
    const hint = addReplanHint(omcRoot, {
      hint_kind: 'prefer',
      summary: 'Prefer evidence.',
      strength: 'low',
      source_refs: ['decision:manual-2'],
    }, T0);

    editReplanHint(omcRoot, hint.id, { summary: 'Prefer validated outcome evidence.', strength: 'high' }, { now: T0, thresholds });

    expect(listReplanHints(omcRoot, { now: T0, thresholds })[0]).toMatchObject({
      summary: 'Prefer validated outcome evidence.',
      strength: 'high',
    });
    writeDecisions([humanReward('abc123', 4)]);
    expect(() => editReplanHint(omcRoot, 'decision:abc123', { summary: 'changed' }, { now: T0, thresholds })).toThrow(/derived/i);
  });

  it('builds a block with at most three hints inside 600 bytes, and no block without hints', () => {
    const long = 'x'.repeat(198);
    for (let index = 0; index < 5; index++) {
      addReplanHint(omcRoot, {
        hint_kind: 'avoid',
        summary: `${long}${index}`,
        strength: 'high',
        source_refs: [`decision:manual-${index}`],
      }, T0);
    }

    const block = buildReplanHintsBlock(listReplanHints(omcRoot, { now: T0, thresholds }));

    expect(block.startsWith('[REPLAN HINTS]')).toBe(true);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(600);
    expect(block.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(2);
    expect(buildReplanHintsBlock([])).toBe('');
  });

  it('skips a hint that does not fit the byte limit and keeps the hints after it', () => {
    addReplanHint(omcRoot, {
      hint_kind: 'avoid',
      summary: '界'.repeat(200),
      strength: 'high',
      source_refs: ['decision:wide'],
    }, T0);
    addReplanHint(omcRoot, {
      hint_kind: 'prefer',
      summary: 'Prefer evidence.',
      strength: 'medium',
      source_refs: ['decision:short'],
    }, T0);

    const block = buildReplanHintsBlock(listReplanHints(omcRoot, { now: T0, thresholds }));

    expect(block.split('\n').filter((line) => line.startsWith('- '))).toEqual([
      '- prefer (medium): Prefer evidence. [decision:short]',
    ]);
  });
});
