import { describe, expect, it } from 'vitest';
import { evaluateRoleBash } from '../../scripts/lib/role-bash-guard.mjs';

describe('read-only role bash guard', () => {
  it('find with a brace-expanded -delete is refused under the readonly profile', () => {
    expect(evaluateRoleBash('find . -delete', 'readonly').ok).toBe(false);
    expect(evaluateRoleBash('find . {-delete,-print}', 'readonly').ok).toBe(false);
  });
});
