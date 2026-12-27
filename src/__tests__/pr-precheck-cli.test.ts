/**
 * `omc pr-precheck` as registered on the CLI program: the command name, the <pr> argument, --repo, --json and the exit code.
 * gh is a shell stub on PATH, as in pr-precheck-command.test.ts; the pull request is a workflow change by a read-only author, exit 3.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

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
        check_json "$@" || exit 1
        cat "$STUB_DIR/pr.json" ;;
      diff) cat "$STUB_DIR/diff.txt" ;;
      *) echo "unexpected gh pr $2" >&2; exit 2 ;;
    esac ;;
  api)
    case "$*" in
      *compare/*) cat "$STUB_DIR/diff.txt" ;;
      *pulls/*) cat "$STUB_DIR/pulls.json" ;;
      *) echo read ;;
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

let stubDir = '';
let previousPath: string | undefined;
let previousStubDir: string | undefined;
let previousSkipParse: string | undefined;

beforeAll(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'pr-precheck-cli-gh-'));
  mkdirSync(join(stubDir, 'bin'));
  writeFileSync(join(stubDir, 'bin', 'gh'), GH_STUB);
  chmodSync(join(stubDir, 'bin', 'gh'), 0o755);
  writeFileSync(join(stubDir, 'pr.json'), JSON.stringify({
    number: 7,
    headRefOid: 'abc123',
    changedFiles: 1,
    title: 'Add a workflow',
    body: '',
    isCrossRepository: false,
    author: { login: 'alice' },
    url: 'https://github.com/owner/repo/pull/7',
  }));
  writeFileSync(join(stubDir, 'pulls.json'), JSON.stringify({ base: { sha: 'def456' }, head: { sha: 'abc123' } }));
  writeFileSync(join(stubDir, 'diff.txt'), WORKFLOW_DIFF);
  previousPath = process.env.PATH;
  previousStubDir = process.env.STUB_DIR;
  previousSkipParse = process.env.OMC_CLI_SKIP_PARSE;
  process.env.PATH = `${join(stubDir, 'bin')}:${previousPath ?? ''}`;
  process.env.STUB_DIR = stubDir;
  // The CLI module parses process.argv when it is imported; the test parses its own argument list instead.
  process.env.OMC_CLI_SKIP_PARSE = '1';
});

afterAll(() => {
  process.env.PATH = previousPath;
  if (previousStubDir === undefined) delete process.env.STUB_DIR;
  else process.env.STUB_DIR = previousStubDir;
  if (previousSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = previousSkipParse;
  rmSync(stubDir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('omc pr-precheck command registration', () => {
  it('exits 3 with the JSON assessment on stdout for `pr-precheck 7 --repo owner/repo --json`', async () => {
    const { buildProgram } = await import('../cli/index.js');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await buildProgram().parseAsync(['node', 'omc', 'pr-precheck', '7', '--repo', 'owner/repo', '--json'], { from: 'node' });
      expect(exit).toHaveBeenCalledWith(3);
      const ghCalls = readFileSync(join(stubDir, 'gh.log'), 'utf8');
      expect(ghCalls).toContain('pr view 7 --repo owner/repo ');
      expect(ghCalls).toContain('api --hostname github.com repos/owner/repo/collaborators/alice/permission');
      expect(ghCalls).toContain('repos/owner/repo/compare/def456...abc123');
      expect(ghCalls).not.toContain('pr diff');
      expect(JSON.parse(lines.join('\n'))).toMatchObject({ decision: 'manual_required', head_sha: 'abc123' });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
