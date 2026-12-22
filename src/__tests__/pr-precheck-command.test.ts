/**
 * `omc pr-precheck <pr>`: reads the pull request through gh and prints the authority-surface assessment.
 * gh is a shell stub on PATH; it answers from files the test writes, so no network and no token are involved.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { prPrecheckCommand } from '../cli/commands/pr-precheck.js';

const GH_STUB = `#!/bin/sh
echo "$*" >> "$STUB_DIR/gh.log"
# The --json fields gh 2.46.0 accepts on pr view. An unknown field fails the call, as it does there.
KNOWN_FIELDS=" additions assignees author autoMergeRequest baseRefName body changedFiles closed closedAt comments commits createdAt deletions files headRefName headRefOid headRepository headRepositoryOwner id isCrossRepository isDraft labels latestReviews maintainerCanModify mergeCommit mergeStateStatus mergeable mergedAt mergedBy milestone number potentialMergeCommit projectCards projectItems reactionGroups reviewDecision reviewRequests reviews state statusCheckRollup title updatedAt url "
check_json() {
  json=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "--json" ]; then json="$arg"; fi
    prev="$arg"
  done
  for field in $(echo "$json" | tr ',' ' '); do
    case "$KNOWN_FIELDS" in
      *" $field "*) ;;
      *) echo "Unknown JSON field: \\"$field\\"" >&2; return 1 ;;
    esac
  done
}
case "$1" in
  pr)
    case "$2" in
      view)
        if [ -n "$STUB_PR_FAIL" ]; then echo "GraphQL: not found" >&2; exit 1; fi
        check_json "$@" || exit 1
        cat "$STUB_DIR/pr.json" ;;
      diff) cat "$STUB_DIR/diff.txt" ;;
      *) echo "unexpected gh pr $2" >&2; exit 2 ;;
    esac ;;
  api)
    case "$*" in
      *compare/*) cat "$STUB_DIR/diff.txt" ;;
      *pulls/*) cat "$STUB_DIR/pulls.json" ;;
      *)
        if [ -n "$STUB_API_FAIL" ]; then echo "HTTP 403" >&2; exit 1; fi
        echo "$STUB_PERMISSION" ;;
    esac ;;
  *) echo "unexpected gh $1" >&2; exit 2 ;;
esac
`;

const WORKFLOW_DIFF = [
  'diff --git a/.github/workflows/x.yml b/.github/workflows/x.yml',
  '--- a/.github/workflows/x.yml',
  '+++ b/.github/workflows/x.yml',
  '@@ -0,0 +1 @@',
  '+on: push',
  '',
].join('\n');

const CLEAN_DIFF = [
  'diff --git a/docs/a.md b/docs/a.md',
  '--- a/docs/a.md',
  '+++ b/docs/a.md',
  '@@ -0,0 +1 @@',
  '+Plain prose about the tool.',
  '',
].join('\n');

let stubDir = '';
let previousPath: string | undefined;
let previousEnv: Record<string, string | undefined> = {};
const STUB_KEYS = ['STUB_DIR', 'STUB_PERMISSION', 'STUB_API_FAIL', 'STUB_PR_FAIL'];

beforeAll(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'pr-precheck-gh-'));
  mkdirSync(join(stubDir, 'bin'));
  writeFileSync(join(stubDir, 'bin', 'gh'), GH_STUB);
  chmodSync(join(stubDir, 'bin', 'gh'), 0o755);
  previousPath = process.env.PATH;
  process.env.PATH = `${join(stubDir, 'bin')}:${previousPath ?? ''}`;
});

afterAll(() => {
  process.env.PATH = previousPath;
  rmSync(stubDir, { recursive: true, force: true });
});

beforeEach(() => {
  previousEnv = Object.fromEntries(STUB_KEYS.map((key) => [key, process.env[key]]));
  process.env.STUB_DIR = stubDir;
  delete process.env.STUB_PERMISSION;
  delete process.env.STUB_API_FAIL;
  delete process.env.STUB_PR_FAIL;
  rmSync(join(stubDir, 'gh.log'), { force: true });
  writeFileSync(join(stubDir, 'pr.json'), JSON.stringify({
    number: 7,
    headRefOid: 'abc123',
    changedFiles: 1,
    title: 'Tidy docs',
    body: '',
    isCrossRepository: true,
    author: { login: 'alice' },
    url: 'https://github.com/owner/repo/pull/7',
  }));
  writeFileSync(join(stubDir, 'pulls.json'), JSON.stringify({ base: { sha: 'def456' }, head: { sha: 'abc123' } }));
  writeFileSync(join(stubDir, 'diff.txt'), WORKFLOW_DIFF);
});

afterEach(() => {
  for (const key of STUB_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  vi.restoreAllMocks();
});

// The arguments of every gh call this test made, one call per line.
function readGhLog(): string {
  return existsSync(join(stubDir, 'gh.log')) ? readFileSync(join(stubDir, 'gh.log'), 'utf8') : '';
}

function captureOutput(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  return lines;
}

describe.skipIf(process.platform === 'win32')('omc pr-precheck', () => {
  it('refuses a workflow change from an author with read access, exit 3', async () => {
    process.env.STUB_PERMISSION = 'read';
    const lines = captureOutput();
    const code = await prPrecheckCommand({ pr: '7', repo: 'owner/repo' });
    expect(code).toBe(3);
    expect(lines.join('\n')).toContain('protected_path:authority_surface');
    expect(lines.join('\n')).toContain('manual_required');
  });

  it('allows a write-access author without reading the diff, exit 0', async () => {
    process.env.STUB_PERMISSION = 'write';
    const lines = captureOutput();
    const code = await prPrecheckCommand({ pr: '7', repo: 'owner/repo', json: true });
    expect(code).toBe(0);
    expect(JSON.parse(lines.join('\n'))).toEqual({ decision: 'allow_triage', head_sha: 'abc123', reason_codes: [], cross_repository: true });
    expect(readGhLog()).not.toContain('pr diff');
    expect(readGhLog()).not.toContain('compare/');
  });

  it('refuses when the permission lookup fails, with input:metadata_unavailable', async () => {
    process.env.STUB_API_FAIL = '1';
    writeFileSync(join(stubDir, 'diff.txt'), CLEAN_DIFF);
    const lines = captureOutput();
    const code = await prPrecheckCommand({ pr: '7', repo: 'owner/repo', json: true });
    expect(code).toBe(3);
    expect(JSON.parse(lines.join('\n')).reason_codes).toEqual(['input:metadata_unavailable']);
  });

  it('takes the repository from the pull request URL when --repo is absent', async () => {
    process.env.STUB_PERMISSION = 'admin';
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '7' })).toBe(0);
    expect(lines.join('\n')).toContain('allow_triage');
  });

  it('exits 2 when gh cannot read the pull request', async () => {
    process.env.STUB_PR_FAIL = '1';
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '7', repo: 'owner/repo' })).toBe(2);
    expect(lines.join('\n')).toContain('gh pr view failed');
  });

  it('refuses a pull request reference or a repository that gh would read as a flag, exit 2', async () => {
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '--web', repo: 'owner/repo' })).toBe(2);
    expect(await prPrecheckCommand({ pr: '7', repo: '-R other/repo' })).toBe(2);
    expect(lines.join('\n')).toContain('Not a pull request reference');
    expect(lines.join('\n')).toContain('Not a repository');
  });

  it('stops a diff cut at the read limit with input:diff_truncated, exit 3', async () => {
    process.env.STUB_PERMISSION = 'read';
    const filler = `@@ -0,0 +1 @@\n+${'a'.repeat(1024 * 1024)}\n`;
    writeFileSync(join(stubDir, 'diff.txt'), `${CLEAN_DIFF}${filler}${WORKFLOW_DIFF}`);
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '7', repo: 'owner/repo', json: true })).toBe(3);
    const result = JSON.parse(lines.join('\n'));
    expect(result.reason_codes).toContain('input:diff_truncated');
    expect(result.reason_codes).not.toContain('protected_path:authority_surface');
  });

  it('reads the diff by compare on the two SHAs of the view, never by pr diff', async () => {
    process.env.STUB_PERMISSION = 'read';
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '7', repo: 'owner/repo', json: true })).toBe(3);
    expect(readGhLog()).toContain('repos/owner/repo/pulls/7');
    expect(readGhLog()).toContain('repos/owner/repo/compare/def456...abc123');
    expect(readGhLog()).toContain('Accept: application/vnd.github.v3.diff');
    expect(readGhLog()).not.toContain('pr diff');
    expect(JSON.parse(lines.join('\n')).head_sha).toBe('abc123');
  });

  it('treats a comparison of more than 300 files as an unavailable diff, exit 3', async () => {
    process.env.STUB_PERMISSION = 'read';
    const oneFile = (i: number) => `diff --git a/docs/${i}.md b/docs/${i}.md\n--- a/docs/${i}.md\n+++ b/docs/${i}.md\n@@ -0,0 +1 @@\n+Plain prose.\n`;
    writeFileSync(join(stubDir, 'diff.txt'), Array.from({ length: 301 }, (_, i) => oneFile(i)).join(''));
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '7', repo: 'owner/repo', json: true })).toBe(3);
    expect(JSON.parse(lines.join('\n')).reason_codes).toEqual(['input:diff_unavailable']);
  });

  it('treats a diff of 300 files as unavailable when changedFiles says 301, never allow_triage, exit 3', async () => {
    process.env.STUB_PERMISSION = 'read';
    const oneFile = (i: number) => `diff --git a/docs/${i}.md b/docs/${i}.md\n--- a/docs/${i}.md\n+++ b/docs/${i}.md\n@@ -0,0 +1 @@\n+Plain prose.\n`;
    writeFileSync(join(stubDir, 'diff.txt'), Array.from({ length: 300 }, (_, i) => oneFile(i)).join(''));
    writeFileSync(join(stubDir, 'pr.json'), JSON.stringify({
      number: 7,
      headRefOid: 'abc123',
      changedFiles: 301,
      title: 'Tidy docs',
      body: '',
      isCrossRepository: true,
      author: { login: 'alice' },
      url: 'https://github.com/owner/repo/pull/7',
    }));
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '7', repo: 'owner/repo', json: true })).toBe(3);
    expect(JSON.parse(lines.join('\n')).reason_codes).toEqual(['input:diff_unavailable']);
  });

  it('reads no diff when the head moved after the view, with input:diff_unavailable, exit 3', async () => {
    process.env.STUB_PERMISSION = 'read';
    writeFileSync(join(stubDir, 'pulls.json'), JSON.stringify({ base: { sha: 'def456' }, head: { sha: 'ffff99' } }));
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: '7', repo: 'owner/repo', json: true })).toBe(3);
    expect(JSON.parse(lines.join('\n')).reason_codes).toEqual(['input:diff_unavailable']);
    expect(readGhLog()).not.toContain('compare/');
  });

  it('reads the pull request of owner/repo#number with the number and --repo, as gh needs them', async () => {
    process.env.STUB_PERMISSION = 'admin';
    captureOutput();
    expect(await prPrecheckCommand({ pr: 'owner/repo#7' })).toBe(0);
    expect(readGhLog()).toContain('pr view 7 --repo owner/repo ');
  });

  it('refuses owner/repo#number with a different --repo, exit 2, before any gh call', async () => {
    const lines = captureOutput();
    expect(await prPrecheckCommand({ pr: 'owner/repo#7', repo: 'other/repo' })).toBe(2);
    expect(lines.join('\n')).toContain('does not match');
    expect(readGhLog()).toBe('');
  });

  it('reads the permission of the repository the pull request URL names, not the --repo one', async () => {
    process.env.STUB_PERMISSION = 'admin';
    writeFileSync(join(stubDir, 'pr.json'), JSON.stringify({
      headRefOid: 'abc123',
      title: 'Tidy docs',
      body: '',
      isCrossRepository: true,
      author: { login: 'mallory' },
      url: 'https://github.com/upstream/app/pull/7',
    }));
    captureOutput();
    expect(await prPrecheckCommand({ pr: 'https://github.com/upstream/app/pull/7', repo: 'mallory/app' })).toBe(0);
    expect(readGhLog()).toContain('api --hostname github.com repos/upstream/app/collaborators/mallory/permission');
  });

  it('asks the host the pull request URL names for the permission, on GitHub Enterprise too', async () => {
    process.env.STUB_PERMISSION = 'admin';
    writeFileSync(join(stubDir, 'pr.json'), JSON.stringify({
      headRefOid: 'abc123',
      title: 'Tidy docs',
      body: '',
      isCrossRepository: false,
      author: { login: 'alice' },
      url: 'https://ghes.example.com/upstream/app/pull/7',
    }));
    captureOutput();
    expect(await prPrecheckCommand({ pr: 'https://ghes.example.com/upstream/app/pull/7' })).toBe(0);
    expect(readGhLog()).toContain('api --hostname ghes.example.com repos/upstream/app/collaborators/alice/permission');
  });
});
