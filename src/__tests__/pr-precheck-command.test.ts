/**
 * `omc pr-precheck <pr>`: reads the pull request through gh and prints the authority-surface assessment.
 * gh is a shell stub on PATH; it answers from files the test writes, so no network and no token are involved.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { prPrecheckCommand } from '../cli/commands/pr-precheck.js';

const GH_STUB = `#!/bin/sh
case "$1" in
  pr)
    case "$2" in
      view)
        if [ -n "$STUB_PR_FAIL" ]; then echo "GraphQL: not found" >&2; exit 1; fi
        cat "$STUB_DIR/pr.json" ;;
      diff) cat "$STUB_DIR/diff.txt" ;;
      *) echo "unexpected gh pr $2" >&2; exit 2 ;;
    esac ;;
  api)
    if [ -n "$STUB_API_FAIL" ]; then echo "HTTP 403" >&2; exit 1; fi
    echo "$STUB_PERMISSION" ;;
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
  writeFileSync(join(stubDir, 'pr.json'), JSON.stringify({
    headRefOid: 'abc123',
    title: 'Tidy docs',
    body: '',
    isCrossRepository: true,
    author: { login: 'alice' },
    url: 'https://github.com/owner/repo/pull/7',
  }));
  writeFileSync(join(stubDir, 'diff.txt'), WORKFLOW_DIFF);
});

afterEach(() => {
  for (const key of STUB_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  vi.restoreAllMocks();
});

function captureOutput(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  return lines;
}

describe('omc pr-precheck', () => {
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
});
