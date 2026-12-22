import { describe, expect, it } from 'vitest';
import { serializeQuestions } from '../client.js';
import type { JevQuestions } from '../types.js';

describe('question serialization (#4091)', () => {
  it('sends score criteria as the ordered list the API requires', () => {
    const wire = serializeQuestions({
      staleness: {
        type: 'score',
        criteria: { fresh: 'Fresh — keep', aging: 'Aging', stale: 'Stale — prune candidate' },
      },
    });
    expect(wire.staleness.criteria).toEqual(['Fresh — keep', 'Aging', 'Stale — prune candidate']);
  });

  it('leaves choice and noul criteria as the named map', () => {
    const questions: JevQuestions = {
      route: { type: 'noul', criteria: { true: 'yes', false: 'no' } },
    };
    const wire = serializeQuestions(questions);
    expect(wire.route.criteria).toEqual({ true: 'yes', false: 'no' });
    expect(wire.route.type).toBe('noul');
  });
});
