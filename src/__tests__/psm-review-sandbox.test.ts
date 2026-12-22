/**
 * Runs skills/project-session-manager/tests/test-psm-review-sandbox.sh, the bash checks of the PSM review execution boundary,
 * so the vitest run in CI includes them. The script puts stubs for gh, tmux, omc and docker on PATH and uses temporary directories only.
 */

import { spawnSync } from 'child_process';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

describe('psm review execution boundary (bash checks)', () => {
  it('passes every check of test-psm-review-sandbox.sh', () => {
    const script = join(process.cwd(), 'skills', 'project-session-manager', 'tests', 'test-psm-review-sandbox.sh');
    const result = spawnSync('bash', [script], { encoding: 'utf8', timeout: 600000 });
    const output = `${result.stdout}${result.stderr}`;
    expect(output, output).toContain('Passed:');
    expect(result.status, output).toBe(0);
  }, 660000);
});
