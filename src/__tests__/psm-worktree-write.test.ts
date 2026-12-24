/**
 * Runs the bash regression suite for PSM context writes.
 *
 * review and fix write .psm/review.md, .psm/fix.md and .psm-session.json into a
 * worktree built from a pull request. The suite checks that a link or directory
 * planted there is never written through.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SUITE = join(__dirname, '../../skills/project-session-manager/tests/test-psm-worktree-write.sh');

describe('PSM worktree context writes', () => {
  it('writes plain files, replaces links, and refuses link or directory conflicts', () => {
    const result = spawnSync('bash', [SUITE], { encoding: 'utf-8' });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).not.toContain('FAIL:');
    expect(result.status).toBe(0);
  }, 60_000);
});
