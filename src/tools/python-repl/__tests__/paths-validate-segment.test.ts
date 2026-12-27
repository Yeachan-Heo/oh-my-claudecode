import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { validatePathSegment } from '../paths.js';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { configurable: true, value });
}

function restorePlatform(): void {
  if (originalPlatform) {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
}

describe('validatePathSegment colon and control characters on Windows', () => {
  beforeEach(() => setPlatform('win32'));
  afterEach(restorePlatform);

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

describe('validatePathSegment colon and control characters off Windows', () => {
  beforeEach(() => setPlatform('linux'));
  afterEach(restorePlatform);

  it.each(['session:1', 'C:foo'])('accepts colon in %j as before', (segment) => {
    expect(() => validatePathSegment(segment, 'researchSessionID')).not.toThrow();
  });

  it.each(['session\u0001x', 'session\nx'])('accepts control character in %j as before', (segment) => {
    expect(() => validatePathSegment(segment, 'researchSessionID')).not.toThrow();
  });
});
