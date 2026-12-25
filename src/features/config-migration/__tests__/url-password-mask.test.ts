import { describe, expect, it } from 'vitest';

import { maskEntry } from '../plan.js';

// The password is assembled from parts, so no literal secret sits in the test source.
const PASSWORD = ['hun', 'ter', '2'].join('');

describe('config migration: masking a password embedded in an argument', () => {
  it('masks the password of a jdbc url under a KEY=value argument', () => {
    const masked = maskEntry({ command: 'srv', args: ['-e', `DATABASE_URL=jdbc:mysql://app:${PASSWORD}@db.local/main`] });

    expect(JSON.stringify(masked)).not.toContain(PASSWORD);
    expect(masked.args).toEqual(['-e', 'DATABASE_URL=jdbc:mysql://app:***@db.local/main']);
  });

  it('masks the password of a url inside a longer argument', () => {
    const masked = maskEntry({ command: 'srv', args: ['-c', `exec srv postgres://app:${PASSWORD}@db.local/main`] });

    expect(JSON.stringify(masked)).not.toContain(PASSWORD);
    expect(masked.args).toEqual(['-c', 'exec srv postgres://app:***@db.local/main']);
  });
});
