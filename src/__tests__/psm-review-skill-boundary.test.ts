/**
 * Runs skills/project-session-manager/tests/test-psm-review-skill-boundary.sh, the bash checks of the PSM review steps
 * in SKILL.md and of `psm review` under OMC_PSM_REVIEW_SANDBOX. The suite works in a temporary directory with stubbed gh, tmux and claude.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SUITE = join(__dirname, '../../skills/project-session-manager/tests/test-psm-review-skill-boundary.sh');

describe.skipIf(process.platform === 'win32')('PSM review through SKILL.md under the sandbox switch', () => {
  it('passes every check of test-psm-review-skill-boundary.sh', () => {
    const result = spawnSync('bash', [SUITE], { encoding: 'utf-8', timeout: 120000 });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).not.toContain('FAIL:');
    expect(result.status, output).toBe(0);
  }, 150_000);
});
