import { describe, expect, it } from 'vitest';
import { maskHighConfidenceSecrets } from '../../scripts/lib/jev-mask.mjs';

describe('high-confidence masking of environment assignments', () => {
  it('an exported credential assignment is masked', () => {
    const out = maskHighConfidenceSecrets('export API_TOKEN=abcd1234efgh5678\n');
    expect(out).not.toContain('abcd1234efgh5678');
  });

  it('an indented credential assignment is masked', () => {
    const out = maskHighConfidenceSecrets('  DB_PASSWORD=hunter2hunter2\n');
    expect(out).not.toContain('hunter2hunter2');
  });
});
