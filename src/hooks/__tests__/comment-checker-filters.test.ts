/**
 * Comment Checker Filter Tests
 *
 * The skip filters must match only the marker at the start of a comment,
 * or a whole word, so ordinary comments that contain 'when', 'region',
 * 'denotes' or 'preview' are still flagged.
 */

import { describe, it, expect } from 'vitest';
import { checkForComments } from '../comment-checker/index.js';

const CODE = 'const x = 1;\n';

describe('comment-checker filters: ordinary comments are still flagged', () => {
  it('flags a comment that contains the word "when" in the middle', () => {
    const result = checkForComments('a.ts', `// Clear cache when user logs out\n${CODE}`);
    expect(result.hasComments).toBe(true);
  });

  it('flags a comment that contains the word "region" in the middle', () => {
    const result = checkForComments('a.ts', `// Set AWS region to us-east-1\n${CODE}`);
    expect(result.hasComments).toBe(true);
  });

  it('flags comments whose words only contain NOTE or REVIEW as a substring', () => {
    const denotes = checkForComments('a.ts', `// Denotes the primary key\n${CODE}`);
    const preview = checkForComments('a.ts', `// Preview the dashboard layout\n${CODE}`);
    expect(denotes.hasComments).toBe(true);
    expect(preview.hasComments).toBe(true);
  });
});

describe('comment-checker filters: markers are still skipped', () => {
  it('skips a BDD comment that starts with a keyword', () => {
    const result = checkForComments('a.ts', `// given a logged-in user\n${CODE}`);
    expect(result.hasComments).toBe(false);
  });

  it('skips a TODO marker', () => {
    const result = checkForComments('a.ts', `// TODO: remove this\n${CODE}`);
    expect(result.hasComments).toBe(false);
  });

  it('skips a linter directive', () => {
    const result = checkForComments('a.ts', `// eslint-disable-next-line no-console\n${CODE}`);
    expect(result.hasComments).toBe(false);
  });

  it('skips a region directive', () => {
    const result = checkForComments('a.ts', `// #region helpers\n${CODE}`);
    expect(result.hasComments).toBe(false);
  });
});

describe('comment-checker filters: directives after a second delimiter or on a later line are skipped', () => {
  it('skips a noqa directive after a second # on the same line', () => {
    const result = checkForComments('a.py', 'x = f()  # legacy call  # noqa: E501\n');
    expect(result.hasComments).toBe(false);
  });

  it('skips an eslint directive on a later line of a block comment', () => {
    const result = checkForComments('a.ts', `/*\n * eslint-disable no-console\n */\n${CODE}`);
    expect(result.hasComments).toBe(false);
  });
});

describe('comment-checker filters: markers in other comment syntaxes are skipped', () => {
  it('skips a Python BDD comment that starts with # given', () => {
    const result = checkForComments('a.py', '# given a user\nx = 1\n');
    expect(result.hasComments).toBe(false);
  });

  it('skips a block comment directive', () => {
    const result = checkForComments('a.ts', `/* eslint-disable */\n${CODE}`);
    expect(result.hasComments).toBe(false);
  });

  it('skips a TODO marker with an @ prefix', () => {
    const result = checkForComments('a.ts', `// @todo: fix this\n${CODE}`);
    expect(result.hasComments).toBe(false);
  });
});

describe('comment-checker filters: region and NOTE match whole words', () => {
  it('flags a comment that starts with a word that only begins like region', () => {
    const result = checkForComments('a.ts', `// regional settings\n${CODE}`);
    expect(result.hasComments).toBe(true);
  });

  it('flags a comment that starts with a word that only begins like NOTE', () => {
    const result = checkForComments('a.ts', `// Notes for later\n${CODE}`);
    expect(result.hasComments).toBe(true);
  });
});
