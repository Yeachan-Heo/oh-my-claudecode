import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { rebuildProjection, loadProjection, projectionPath, utilityEffects } from '../projection.js';
import { appendObservation, observationId } from '../observations.js';
import { OBSERVATION_SCHEMA } from '../types.js';

describe('memory utility projection file', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'utility-projection-'));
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

  it('gives no projection and no effects before any observation', () => {
    expect(loadProjection(root)).toBeNull();
    expect(utilityEffects(root).size).toBe(0);
  });

  it('writes the projection on rebuild and reads it back', () => {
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

  it('rejects a stored projection that another reducer wrote, and rebuilds the effects from the rows', () => {
    ownerVerdict('wiki:deploy', 'harmful');
    rebuildProjection(root);
    const path = projectionPath(root);
    const stored = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...stored, reducer_identity: 'another-reducer' }));

    expect(loadProjection(root)).toBeNull();
    expect(utilityEffects(root).get('wiki:deploy')?.attenuated).toBe(true);
  });
});
