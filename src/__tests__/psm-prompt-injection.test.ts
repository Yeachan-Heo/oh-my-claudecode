/**
 * Runs skills/project-session-manager/tests/test-psm-prompt-injection.sh, the bash regression checks of PSM prompt delivery
 * (issue #2506), so the vitest run in CI includes them. The script uses temporary directories only.
 */

import { spawnSync } from 'child_process';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

describe('psm prompt injection (bash checks)', () => {
  it('passes every check of test-psm-prompt-injection.sh', () => {
    const script = join(process.cwd(), 'skills', 'project-session-manager', 'tests', 'test-psm-prompt-injection.sh');
    const result = spawnSync('bash', [script], { encoding: 'utf8', timeout: 600000 });
    const output = `${result.stdout}${result.stderr}`;
    expect(output, output).toMatch(/Results: \d+ passed, 0 failed/);
    expect(result.status, output).toBe(0);
  }, 660000);
});
