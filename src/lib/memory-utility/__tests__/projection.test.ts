import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { lockPathFor } from '../../file-lock.js';
import { rebuildProjection, loadProjection, projectionPath, utilityEffects } from '../projection.js';
import { appendObservation, observationId } from '../observations.js';
import { OBSERVATION_SCHEMA } from '../types.js';

describe('memory utility projection file', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), 'utility-projection-'));
    // A git root keeps the state under the root itself; a non-git root would share $HOME/.omc.
    execFileSync('git', ['init', '-q'], { cwd: root });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ownerVerdict(memoryId: string, label: 'helpful' | 'harmful'): void {
    appendObservation(root, {
      schema: OBSERVATION_SCHEMA,
      observation_id: observationId(['owner', memoryId, label, Math.random()]),
      scope: 'item',
      memory_ids: [memoryId],
      label,
      evidence: 'owner_correction',
      created_at: '2026-12-18T10:00:00.000Z',
    });
  }

  it('reduces to no subjects and no effects before any observation', () => {
    expect(loadProjection(root).subjects).toEqual([]);
    expect(utilityEffects(root).size).toBe(0);
  });

  it('writes the projection copy on rebuild, and the reduction of the rows is the same', () => {
    ownerVerdict('wiki:deploy', 'harmful');
    const written = rebuildProjection(root);

    expect(loadProjection(root)).toEqual(written);
    expect(readFileSync(projectionPath(root), 'utf-8')).toContain('memory_utility_projection_v0');
  });

  it('attenuates an item the owner marked harmful, with the factor of its utility and confidence', () => {
    ownerVerdict('wiki:deploy', 'harmful');
    rebuildProjection(root);
    const effect = utilityEffects(root).get('wiki:deploy');

    expect(effect?.attenuated).toBe(true);
    expect(effect?.factor).toBeCloseTo(0.64, 10);
    expect(utilityEffects(root).has('wiki:other')).toBe(false);
  });

  it('leaves a helpful item at a factor above one and not attenuated', () => {
    ownerVerdict('wiki:deploy', 'helpful');
    rebuildProjection(root);
    const effect = utilityEffects(root).get('wiki:deploy');

    expect(effect?.attenuated).toBe(false);
    expect(effect?.factor).toBeGreaterThan(1);
  });

  it('reduces the rows, not the stored copy, when the copy is older, foreign or corrupt', () => {
    ownerVerdict('wiki:deploy', 'harmful');
    rebuildProjection(root);
    const path = projectionPath(root);
    const stored = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;

    // Older: a row written after the last rebuild.
    ownerVerdict('wiki:other', 'harmful');
    expect(loadProjection(root).subjects.map(subject => subject.key)).toEqual(['item:wiki:deploy', 'item:wiki:other']);
    expect(utilityEffects(root).get('wiki:other')?.attenuated).toBe(true);

    // Foreign: written by another reducer.
    writeFileSync(path, JSON.stringify({ ...stored, reducer_identity: 'another-reducer' }));
    expect(loadProjection(root).subjects).toHaveLength(2);
    expect(utilityEffects(root).get('wiki:deploy')?.attenuated).toBe(true);

    // Corrupt.
    writeFileSync(path, '{ not json');
    expect(loadProjection(root).subjects).toHaveLength(2);
    expect(utilityEffects(root).get('wiki:other')?.attenuated).toBe(true);
  });

  it('throws and leaves the copy alone while another rebuild holds its lock, and writes again once the lock is free', () => {
    ownerVerdict('wiki:deploy', 'harmful');
    ownerVerdict('wiki:other', 'harmful');
    const newer = rebuildProjection(root);
    const path = projectionPath(root);
    const before = readFileSync(path, 'utf-8');
    const lock = lockPathFor(path);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));

    expect(() => rebuildProjection(root)).toThrow('Failed to acquire file lock');
    expect(readFileSync(path, 'utf-8')).toBe(before);

    rmSync(lock);
    expect(rebuildProjection(root)).toEqual(newer);
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });
});
