import { describe, expect, it } from 'vitest';

import { validatePathSegment } from '../paths.js';

describe('validatePathSegment colon and control characters', () => {
  it.each(['CON:', 'NUL:stream', 'C:foo', 'session:1'])('rejects colon in %j', (segment) => {
    expect(() => validatePathSegment(segment, 'researchSessionID')).toThrow(/colon or control character/);
  });

  it.each(['session\u0001x', 'session\nx', 'session\tx', 'session\u001fx'])(
    'rejects control character in %j',
    (segment) => {
      expect(() => validatePathSegment(segment, 'researchSessionID')).toThrow(/colon or control character/);
    },
  );

  it('still accepts ordinary session identifiers', () => {
    expect(() => validatePathSegment('session-123', 'researchSessionID')).not.toThrow();
    expect(() => validatePathSegment('a1b2c3d4-e5f6', 'researchSessionID')).not.toThrow();
  });
});
