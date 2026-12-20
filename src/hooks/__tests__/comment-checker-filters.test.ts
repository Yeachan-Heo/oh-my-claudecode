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
