import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

describe('omc check in the team and verify skills', () => {
  it('team reference says the lead runs omc check first when OMC_RALPH_VERIFY_REUSE=1 is set', () => {
    const reference = read('skills/team/reference.md');
    expect(reference).toContain(
      'With `OMC_RALPH_VERIFY_REUSE=1`, the lead runs `omc check` first; it reuses a pass of the same files. The full suite still runs once for the team.',
    );
  });

  it('verify skill says between rounds use omc check when OMC_RALPH_VERIFY_REUSE=1 is set', () => {
    const verify = read('skills/verify/SKILL.md');
    expect(verify).toContain(
      'With `OMC_RALPH_VERIFY_REUSE=1`, between rounds use `omc check`: it runs the checks related to the change and reuses a pass of the same files. It does not replace the `full run` before the final gate.',
    );
  });

  it('verify skill keeps the full run mandatory before the final gate', () => {
    expect(read('skills/verify/SKILL.md')).toContain('A `full run` of every check is mandatory before the final gate.');
  });
});
