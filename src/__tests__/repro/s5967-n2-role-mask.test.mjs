// Audit positions D03923 (read-only role bash guard, brace-expanded find option) and D042-N2, D04163 (high-confidence masking of
// export and indented credential assignments).
import { describe, expect, it } from 'vitest';
import { evaluateRoleBash } from '../../../scripts/lib/role-bash-guard.mjs';
import { maskHighConfidenceSecrets } from '../../../scripts/lib/jev-mask.mjs';

describe('read-only role bash guard', () => {
  it('[D03923] find with a brace-expanded -delete is refused under the readonly profile', () => {
    expect(evaluateRoleBash('find . -delete', 'readonly').ok).toBe(false);
    expect(evaluateRoleBash('find . {-delete,-print}', 'readonly').ok).toBe(false);
  });
});

describe('high-confidence masking of environment assignments', () => {
  it('[D042-N2] an exported credential assignment is masked', () => {
    const out = maskHighConfidenceSecrets('export API_TOKEN=abcd1234efgh5678\n');
    expect(out).not.toContain('abcd1234efgh5678');
  });

  it('[D04163] an indented credential assignment is masked', () => {
    const out = maskHighConfidenceSecrets('  DB_PASSWORD=hunter2hunter2\n');
    expect(out).not.toContain('hunter2hunter2');
  });
});
