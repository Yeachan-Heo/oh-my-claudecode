import { describe, expect, it } from 'vitest';
import { evaluateRoleBash } from '../../scripts/lib/role-bash-guard.mjs';

describe('read-only role bash guard', () => {
  it('find with a brace-expanded -delete is refused under the readonly profile', () => {
    expect(evaluateRoleBash('find . -delete', 'readonly').ok).toBe(false);
    expect(evaluateRoleBash('find . {-delete,-print}', 'readonly').ok).toBe(false);
  });

  it('a brace group without a comma is not expanded', () => {
    expect(evaluateRoleBash('find . {-delete}', 'readonly').reason ?? '').not.toMatch(/forbidden option -delete/);
  });

  it('a brace expansion that makes too many words is refused', () => {
    expect(evaluateRoleBash(`ls ${'{a,b}'.repeat(40)}`, 'readonly').ok).toBe(false);
  });
});
