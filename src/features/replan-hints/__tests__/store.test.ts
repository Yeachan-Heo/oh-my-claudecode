import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addReplanHint,
  buildReplanHintsBlock,
  editReplanHint,
  listReplanHints,
  replanThresholdsFrom,
  retireReplanHint,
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

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'replan-hints-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeDecisions(rows: object[]): void {
    mkdirSync(join(cwd, '.omc', 'ultragoal'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'ultragoal', 'decisions.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  }

  it('refuses a manual hint without source_refs', () => {
    expect(() => addReplanHint(cwd, {
      hint_kind: 'prefer',
      summary: 'Prefer validated outcome evidence.',
      strength: 'medium',
      topic: 'outcome evidence',
    }, T0)).toThrow(/source_refs/);
  });

  it('lists an added hint until its expiry and drops it afterwards', () => {
    addReplanHint(cwd, {
      hint_kind: 'prefer',
      summary: 'Prefer validated outcome evidence.',
      strength: 'medium',
      topic: 'outcome evidence',
      source_refs: ['decision:manual-1'],
      expires_after_days: 1,
    }, T0);

    expect(listReplanHints(cwd, { now: new Date(T0.getTime() + DAY_MS - 1), thresholds })).toHaveLength(1);
    expect(listReplanHints(cwd, { now: new Date(T0.getTime() + DAY_MS), thresholds })).toEqual([]);
  });

  it('derives one prefer hint with its preview id from a human_reward row rated 4', () => {
    writeDecisions([humanReward('abc123', 4)]);

    const hints = listReplanHints(cwd, { now: T0, thresholds });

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

  it('derives an avoid hint at or below the avoid threshold and none between the thresholds', () => {
    writeDecisions([
      humanReward('low1', 2, 'docs-only churn'),
      humanReward('mid1', 3),
      { decision_kind: 'other', reward: 1, preview_id: 'other1', ts: T0.toISOString() },
    ]);

    const hints = listReplanHints(cwd, { now: T0, thresholds });

    expect(hints.map((hint) => [hint.id, hint.hint_kind])).toEqual([['decision:low1', 'avoid']]);
  });

  it('retires a derived hint and refuses an unknown id', () => {
    writeDecisions([humanReward('abc123', 4)]);

    retireReplanHint(cwd, 'decision:abc123', { now: T0, thresholds });

    expect(listReplanHints(cwd, { now: T0, thresholds })).toEqual([]);
    expect(() => retireReplanHint(cwd, 'decision:missing', { now: T0, thresholds })).toThrow(/unknown/i);
  });

  it('edits a manual hint and refuses to edit a derived one', () => {
    const hint = addReplanHint(cwd, {
      hint_kind: 'prefer',
      summary: 'Prefer evidence.',
      strength: 'low',
      topic: 'outcome evidence',
      source_refs: ['decision:manual-2'],
    }, T0);

    editReplanHint(cwd, hint.id, { summary: 'Prefer validated outcome evidence.', strength: 'high' }, { now: T0, thresholds });

    expect(listReplanHints(cwd, { now: T0, thresholds })[0]).toMatchObject({
      summary: 'Prefer validated outcome evidence.',
      strength: 'high',
    });
    writeDecisions([humanReward('abc123', 4)]);
    expect(() => editReplanHint(cwd, 'decision:abc123', { summary: 'changed' }, { now: T0, thresholds })).toThrow(/derived/i);
  });

  it('builds a block with at most three hints inside 600 bytes, and no block without hints', () => {
    const long = 'x'.repeat(198);
    for (let index = 0; index < 5; index++) {
      addReplanHint(cwd, {
        hint_kind: 'avoid',
        summary: `${long}${index}`,
        strength: 'high',
        topic: 'docs-only',
        source_refs: [`decision:manual-${index}`],
      }, T0);
    }

    const block = buildReplanHintsBlock(listReplanHints(cwd, { now: T0, thresholds }));

    expect(block.startsWith('[REPLAN HINTS]')).toBe(true);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(600);
    expect(block.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(2);
    expect(buildReplanHintsBlock([])).toBe('');
  });
});
