/**
 * Runs skills/project-session-manager/tests/test-psm-review-precheck.sh, the bash checks of `psm review` with the PR precheck,
 * so the vitest run in CI includes them. The script puts stubs for gh and node on PATH and uses temporary directories only.
 */

import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

describe('psm review skill, PR precheck block', () => {
  it('prints the precheck result, stops on any exit code but 0 or an acknowledged 3, and checks the fetched head before the worktree', () => {
    const skill = readFileSync(join(process.cwd(), 'skills', 'project-session-manager', 'SKILL.md'), 'utf8');
    expect(skill).toContain('echo "precheck_rc=$precheck_rc"');
    expect(skill).toContain('echo "$precheck_json"');
    expect(skill).toContain('Any other exit code stops the review');
    const fetch = skill.indexOf('git fetch origin "pull/$pr_number/head:pr-$pr_number-review"');
    const worktree = skill.indexOf('git worktree add "$worktree_path" "pr-$pr_number-review"');
    expect(fetch).toBeGreaterThan(-1);
    expect(worktree).toBeGreaterThan(fetch);
    const check = skill.slice(fetch, worktree);
    expect(check).toContain('== "<head_sha>" ]]');
    expect(check).toContain('exit 1');
  });
});

describe.skipIf(process.platform === 'win32')('psm review with the PR precheck (bash checks)', () => {
  it('passes every check of test-psm-review-precheck.sh', () => {
    const script = join(process.cwd(), 'skills', 'project-session-manager', 'tests', 'test-psm-review-precheck.sh');
    const result = spawnSync('bash', [script], { encoding: 'utf8', timeout: 120000 });
    const output = `${result.stdout}${result.stderr}`;
    expect(output, output).toContain('Results:');
    expect(result.status, output).toBe(0);
  }, 150000);
});
