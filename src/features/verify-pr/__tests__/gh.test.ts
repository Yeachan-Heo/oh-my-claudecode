import { describe, it, expect } from 'vitest';
import { assertRepo } from '../gh.js';

describe('verify-pr repository names', () => {
  it('accepts owner/name', () => {
    expect(assertRepo('octo/repo')).toBe('octo/repo');
    expect(assertRepo('octo/my.repo-1')).toBe('octo/my.repo-1');
  });

  it.each(['../..', 'octo/..', 'octo/.', '-octo/repo', 'octo/-repo', 'octo/repo.git', 'octo.x/repo', 'octo/repo/extra'])(
    'refuses %s',
    (repo) => {
      expect(() => assertRepo(repo)).toThrow(/owner\/name/);
    },
  );
});
