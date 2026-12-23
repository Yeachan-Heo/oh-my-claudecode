import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import {
  appendObservation,
  isUtilityObservation,
  observationId,
  observationsPath,
  readObservations,
  utilityEnabled,
} from '../observations.js';
import { OBSERVATION_SCHEMA, type UtilityObservation } from '../types.js';

function row(overrides: Partial<UtilityObservation> = {}): UtilityObservation {
  return {
    schema: OBSERVATION_SCHEMA,
    observation_id: 'obs-1',
    scope: 'item',
    memory_ids: ['wiki:deploy'],
    label: 'harmful',
    evidence: 'owner_correction',
    created_at: '2026-12-18T10:00:00.000Z',
    ...overrides,
  };
}

describe('memory utility observations', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), 'utility-observations-'));
    // A git root keeps the state under the root itself; a non-git root would share $HOME/.omc.
    execFileSync('git', ['init', '-q'], { cwd: root });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is on only with OMC_MEMORY_UTILITY=1', () => {
    expect(utilityEnabled({ OMC_MEMORY_UTILITY: '1' })).toBe(true);
    expect(utilityEnabled({ OMC_MEMORY_UTILITY: 'true' })).toBe(false);
    expect(utilityEnabled({})).toBe(false);
  });

  it('accepts item rows with one id and set rows with ids', () => {
    expect(isUtilityObservation(row())).toBe(true);
    expect(isUtilityObservation(row({
      scope: 'set',
      memory_ids: ['wiki:a', 'wiki:b'],
      label: 'helpful',
      evidence: 'deterministic_effect',
    }))).toBe(true);
  });

  it('rejects other schemas, labels, evidence tiers and id counts for the scope', () => {
    expect(isUtilityObservation({ ...row(), schema: 'other' })).toBe(false);
    expect(isUtilityObservation(row({ label: 'good' as never }))).toBe(false);
    expect(isUtilityObservation(row({ evidence: 'guess' as never }))).toBe(false);
    expect(isUtilityObservation(row({ memory_ids: ['wiki:a', 'wiki:b'] }))).toBe(false);
    expect(isUtilityObservation(row({ scope: 'set', memory_ids: [] }))).toBe(false);
    expect(isUtilityObservation(row({ scope: 'none' as never, memory_ids: [] }))).toBe(false);
    expect(isUtilityObservation(row({ evidence: 'insufficient' as never }))).toBe(false);
    expect(isUtilityObservation(row({ evidence: 'controlled_replay' as never }))).toBe(false);
    expect(isUtilityObservation(null)).toBe(false);
  });

  it('derives the observation id from its parts', () => {
    const id = observationId(['session-1', 1, ['wiki:a'], 'pass']);
    expect(observationId(['session-1', 1, ['wiki:a'], 'pass'])).toBe(id);
    expect(observationId(['session-1', 2, ['wiki:a'], 'pass'])).not.toBe(id);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('appends one JSON line per observation and skips damaged lines when reading', () => {
    appendObservation(root, row({ observation_id: 'o1' }));
    appendObservation(root, row({ observation_id: 'o2' }));
    const path = observationsPath(root);
    writeFileSync(path, `${readFileSync(path, 'utf-8')}not json\n${JSON.stringify({ schema: 'other' })}\n`);

    expect(readFileSync(path, 'utf-8').trim().split('\n')).toHaveLength(4);
    expect(readObservations(root).map(observation => observation.observation_id)).toEqual(['o1', 'o2']);
  });

  it('reads nothing when no observation was written', () => {
    expect(existsSync(observationsPath(root))).toBe(false);
    expect(readObservations(root)).toEqual([]);
  });
});
