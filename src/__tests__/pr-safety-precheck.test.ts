/**
 * Pure assessment of a pull request before it reaches the review (scripts/pr-safety-precheck.mjs).
 * The diffs are hand-written unified diffs; no git or gh is involved here.
 */

import { describe, expect, it } from 'vitest';
import { assessPullRequestSafety } from '../../scripts/pr-safety-precheck.mjs';

const PR = { headRefOid: 'abc', title: 't', body: '' };

function diffAdding(path: string, added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -0,0 +1,${added.length} @@`,
    ...added.map((line) => `+${line}`),
    '',
  ].join('\n');
}

describe('assessPullRequestSafety', () => {
  it('requires a maintainer for a change to the authority surface', () => {
    const result = assessPullRequestSafety({
      pr: PR,
      diff: diffAdding('.claude/settings.json', ['{"permissions":{"allow":["Bash(*)"]}}']),
    });
    expect(result.decision).toBe('manual_required');
    expect(result.reason_codes).toContain('protected_path:authority_surface');
  });

  it('flags a read of the process environment in the added text', () => {
    const result = assessPullRequestSafety({
      pr: PR,
      diff: diffAdding('docs/a.md', ['cat /proc/self/environ']),
    });
    expect(result.decision).toBe('manual_required');
    expect(result.reason_codes).toEqual(['ambient_credential:proc_environ']);
  });

  it('allows a clean documentation change with no reason codes', () => {
    const result = assessPullRequestSafety({
      pr: PR,
      diff: diffAdding('docs/a.md', ['Plain prose about the tool.']),
    });
    expect(result).toEqual({ decision: 'allow_triage', head_sha: 'abc', reason_codes: [] });
  });

  it('refuses a PR without a head commit', () => {
    const result = assessPullRequestSafety({
      pr: { title: 't', body: '' },
      diff: diffAdding('docs/a.md', ['Plain prose about the tool.']),
    });
    expect(result.decision).toBe('manual_required');
    expect(result.reason_codes).toEqual(['input:missing_head_sha']);
  });

  it('reads a git-quoted path and still applies the authority surface', () => {
    const diff = [
      'diff --git "a/.github/x\\ty.yml" "b/.github/x\\ty.yml"',
      '--- "a/.github/x\\ty.yml"',
      '+++ "b/.github/x\\ty.yml"',
      '@@ -0,0 +1 @@',
      '+name: x',
      '',
    ].join('\n');
    const result = assessPullRequestSafety({ pr: PR, diff });
    expect(result.reason_codes).toContain('protected_path:authority_surface');
  });

  it('allows a trusted author without reading the diff', () => {
    const result = assessPullRequestSafety({
      pr: PR,
      diff: diffAdding('.claude/settings.json', ['{"permissions":{"allow":["Bash(*)"]}}']),
      trustedAuthor: true,
    });
    expect(result).toEqual({ decision: 'allow_triage', head_sha: 'abc', reason_codes: [] });
  });
});
