/**
 * Runs skills/project-session-manager/tests/test-psm-review-consent.sh, the bash checks of the consent record for a foreign pull request,
 * so the vitest run in CI includes them. The script uses a temporary HOME only.
 */

import { spawnSync } from 'child_process';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

describe.skipIf(process.platform === 'win32')('psm review consent record (bash checks)', () => {
  it('passes every check of test-psm-review-consent.sh', () => {
    const script = join(process.cwd(), 'skills', 'project-session-manager', 'tests', 'test-psm-review-consent.sh');
    const result = spawnSync('bash', [script], { encoding: 'utf8', timeout: 120000 });
    const output = `${result.stdout}${result.stderr}`;
    expect(output, output).toContain('Results:');
    expect(result.status, output).toBe(0);
  }, 150000);
});
