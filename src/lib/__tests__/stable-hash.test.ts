/**
 * The stable JSON text and the sha256 digest shared by `omc capabilities` and `omc policy`.
 */

import { describe, expect, it } from 'vitest';
import { sha256, stableStringify } from '../stable-hash.js';

describe('stableStringify', () => {
  it('sorts object keys at every depth and keeps array order', () => {
    expect(stableStringify({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } })).toBe(
      [
        '{',
        '  "a": {',
        '    "c": null,',
        '    "d": [',
        '      {',
        '        "y": 2,',
        '        "z": 1',
        '      }',
        '    ]',
        '  },',
        '  "b": 1',
        '}',
      ].join('\n'),
    );
  });

  it('gives the same text for the same value with keys written in another order', () => {
    expect(stableStringify({ x: 1, y: [true] })).toBe(stableStringify({ y: [true], x: 1 }));
  });
});

describe('sha256', () => {
  it('is the hex digest of the UTF-8 text', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('stableStringify with code-unit key order', () => {
  it('sorts keys by UTF-16 code unit, so upper case comes first whatever the locale', () => {
    expect(stableStringify({ b: 1, B: 2, a: 3 }, 'code-unit')).toBe('{\n  "B": 2,\n  "a": 3,\n  "b": 1\n}');
  });
});
