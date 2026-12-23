import { describe, expect, it } from 'vitest';
import { rankFactor, reduceObservations, reducerIdentity, type UtilityProjection } from '../reducer.js';
import { OBSERVATION_SCHEMA, type UtilityObservation } from '../types.js';

function obs(id: string, overrides: Partial<UtilityObservation> = {}): UtilityObservation {
  return {
    schema: OBSERVATION_SCHEMA,
    observation_id: id,
    scope: 'item',
    memory_ids: ['wiki:deploy'],
    label: 'helpful',
    evidence: 'deterministic_effect',
    created_at: '2026-12-18T10:00:00.000Z',
    ...overrides,
  };
}

function itemOf(projection: UtilityProjection, id = 'wiki:deploy') {
  return projection.subjects.find(subject => subject.key === `item:${id}`);
}

describe('memory utility reducer', () => {
  // Pins the attenuation rule per tier at its boundary (utility -0.5, confidence 0.6). Whether one automatic
  // observation may attenuate is the owner's choice; these tests show what the rule does today.
  it('attenuates at the boundary for the owner tier, and at -0.5 and 0.6 for one deterministic effect', () => {
    expect(itemOf(reduceObservations([obs('o', { label: 'harmful', evidence: 'owner_correction' })]))?.attenuated).toBe(true);
    expect(itemOf(reduceObservations([obs('d', { label: 'harmful', evidence: 'deterministic_effect' })]))?.attenuated).toBe(true);
  });

  it('counts an exact replay once, whatever its created_at', () => {
    const projection = reduceObservations([obs('o1'), obs('o1', { created_at: '2026-12-18T11:00:00.000Z' })]);

    expect(itemOf(projection)?.support).toBe(1);
    expect(projection.review_required).toBe(false);
  });

  it('quarantines an id that comes with two different payloads and admits neither', () => {
    const projection = reduceObservations([
      obs('o1', { label: 'helpful' }),
      obs('o1', { label: 'harmful', evidence: 'owner_correction' }),
    ]);

    expect(projection.review_required).toBe(true);
    expect(itemOf(projection)).toBeUndefined();
  });

  it('lets the strongest evidence tier decide the direction', () => {
    const subject = itemOf(reduceObservations([
      obs('d', { label: 'helpful', evidence: 'deterministic_effect' }),
      obs('c', { label: 'harmful', evidence: 'owner_correction' }),
    ]));

    expect(subject?.label).toBe('harmful');
    expect(subject?.evidence).toBe('owner_correction');
    expect(subject?.utility).toBe(-0.8);
    expect(subject?.confidence).toBe(0.9);
    expect(subject?.attenuated).toBe(true);
    expect(subject?.review_required).toBe(false);
  });

  it('lets the latest owner verdict decide, so a later outdated attenuates an earlier helpful', () => {
    const helpfulThenOutdated = itemOf(reduceObservations([
      obs('h', { label: 'helpful', evidence: 'owner_correction' }),
      obs('x', { label: 'harmful', evidence: 'owner_correction' }),
    ]));
    const outdatedThenHelpful = itemOf(reduceObservations([
      obs('x', { label: 'harmful', evidence: 'owner_correction' }),
      obs('h', { label: 'helpful', evidence: 'owner_correction' }),
    ]));

    expect(helpfulThenOutdated?.label).toBe('harmful');
    expect(helpfulThenOutdated?.attenuated).toBe(true);
    expect(helpfulThenOutdated?.review_required).toBe(false);
    expect(outdatedThenHelpful?.label).toBe('helpful');
    expect(outdatedThenHelpful?.attenuated).toBe(false);
  });

  it('gives unknown and a review when two observations of one tier disagree', () => {
    const subject = itemOf(reduceObservations([obs('a', { label: 'helpful' }), obs('b', { label: 'harmful' })]));

    expect(subject?.label).toBe('unknown');
    expect(subject?.utility).toBe(0);
    expect(subject?.review_required).toBe(true);
    expect(subject?.attenuated).toBe(false);
  });

  it('never lets a weaker direction override an unknown top tier, and asks for a review', () => {
    const subject = itemOf(reduceObservations([
      obs('a', { label: 'unknown', evidence: 'owner_correction' }),
      obs('b', { label: 'harmful', evidence: 'deterministic_effect' }),
    ]));

    expect(subject?.label).toBe('unknown');
    expect(subject?.utility).toBe(0);
    expect(subject?.review_required).toBe(true);
  });

  it('keeps set evidence out of the item subjects', () => {
    const projection = reduceObservations([
      obs('s', {
        scope: 'set',
        memory_ids: ['wiki:deploy', 'wiki:other'],
        label: 'harmful',
        evidence: 'owner_correction',
      }),
    ]);

    expect(itemOf(projection)).toBeUndefined();
    const set = projection.subjects.find(subject => subject.kind === 'set');
    expect(set?.memory_ids).toEqual(['wiki:deploy', 'wiki:other']);
    expect(set?.attenuated).toBe(true);
  });

  it('maps utility and confidence to a rank factor bounded to 0.5 through 1.5', () => {
    expect(rankFactor(-0.8, 0.9)).toBeCloseTo(0.64, 10);
    expect(rankFactor(1, 1)).toBe(1.5);
    expect(rankFactor(-1, 1)).toBe(0.5);
    expect(rankFactor(0, 0.9)).toBe(1);
  });

  it('stamps the projection with the reducer identity', () => {
    expect(reducerIdentity()).toMatch(/^[0-9a-f]{64}$/);
    expect(reduceObservations([]).reducer_identity).toBe(reducerIdentity());
  });
});
